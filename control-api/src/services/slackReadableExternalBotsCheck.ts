import { safeErrorLogMessage } from '../http/errorHandler.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { slackUserBotVerdict } from './slackAuthTest.js'
import {
  type SavedSlackBotToken,
  TOKEN_VERDICT_ERRORS,
  readSavedSlackBotToken,
} from './slackSharedWorkspaceCheck.js'
import { hasSlackProviderEnabled } from './workflowApprovalMediumSlackVerificationService.js'

/**
 * The save check of `spec.slackSettings.readableExternalBots`: every listed id
 * must be a bot user that the channel's Slack app can see. The format check
 * (`U…`/`W…`, unique, at most 50) is the validator's; this check asks Slack
 * (`users.info`, scope `users:read`) with the channel's bot token, on every
 * create and spec PUT that goes through the admin resources route, before
 * anything is written. A list written directly to the CRD is not checked
 * here; channel-reader reads a listed id's post only when it carries `bot_id`.
 */

export const slackReadableExternalBotsLogger = rootLogger.child({
  module: 'slack-readable-external-bots-check',
})
const log = slackReadableExternalBotsLogger

export type SlackReadableExternalBotsVerdict =
  /** Not a Slack channel, no id listed, or no bot token (logged). */
  | { kind: 'notChecked' }
  | { kind: 'allBots' }
  /** Ids that are not bot users: `is_bot` false, or Slack does not show the user. */
  | { kind: 'notBots'; ids: string[] }
  /** Slack's verdict on the token or its scopes (`missing_scope`, `TOKEN_VERDICT_ERRORS`). */
  | { kind: 'slackRefused'; providerError: string }
  /** No verdict: `timeout`, `http_<status>`, a network failure, any other Slack error. */
  | { kind: 'slackUnavailable'; providerError: string }

type IdAnswer =
  | { kind: 'bot' }
  | { kind: 'notBot' }
  | { kind: 'refused'; providerError: string }
  | { kind: 'unavailable'; providerError: string }

/** The provider error a network failure is answered with; its message is only logged. */
const NETWORK_ERROR = 'network_error'

function readableExternalBotsOf(spec: Record<string, unknown>): string[] {
  const slackSettings = spec.slackSettings
  if (!slackSettings || typeof slackSettings !== 'object' || Array.isArray(slackSettings)) return []
  const list = (slackSettings as Record<string, unknown>).readableExternalBots
  // The validator has already refused anything but a list of id strings.
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []
}

async function answerFor(botToken: string, userId: string, channel: string): Promise<IdAnswer> {
  let result: Awaited<ReturnType<typeof slackUserBotVerdict>>
  try {
    result = await slackUserBotVerdict(botToken, userId)
  } catch (err) {
    // A network failure before Slack answered: no verdict on the user. The
    // save is answered 503, never accepted.
    log.warn(
      {
        event: 'slack_readable_external_bots_check_network_error',
        channel,
        userId,
        err: safeErrorLogMessage(err),
      },
      'users.info failed before Slack answered while a channel save checked its readable external bots'
    )
    return { kind: 'unavailable', providerError: NETWORK_ERROR }
  }
  if (result.ok) return { kind: result.verdict === 'bot' ? 'bot' : 'notBot' }
  if (result.providerError === 'missing_scope' || TOKEN_VERDICT_ERRORS.has(result.providerError)) {
    return { kind: 'refused', providerError: result.providerError }
  }
  return { kind: 'unavailable', providerError: result.providerError }
}

/**
 * Checks every id of the resulting spec's `readableExternalBots` with one
 * concurrent `users.info` call per id, on every save (no diff against the
 * stored list). `saved` is the channel as the save would leave it, and
 * `savedToken` where its bot token is found (`readSavedSlackBotToken`).
 * When answers disagree, the verdict is, in order: `slackRefused` (Slack's
 * verdict on the token makes the per-id answers meaningless), `notBots`, then
 * `slackUnavailable`. Every one of the three refuses the save. A Kubernetes
 * read failure is thrown. Logs carry the channel ref, ids and provider error
 * codes only.
 */
export async function checkSlackReadableExternalBots(
  gateway: K8sGateway,
  saved: { namespace: string; name: string; spec: Record<string, unknown> },
  savedToken: SavedSlackBotToken
): Promise<SlackReadableExternalBotsVerdict> {
  if (
    !hasSlackProviderEnabled({ spec: saved.spec } as Parameters<typeof hasSlackProviderEnabled>[0])
  ) {
    return { kind: 'notChecked' }
  }
  const ids = readableExternalBotsOf(saved.spec)
  if (ids.length === 0) return { kind: 'notChecked' }
  const channel = `${saved.namespace}/${saved.name}`
  const botToken = await readSavedSlackBotToken(gateway, saved, savedToken)
  if (!botToken) {
    log.warn(
      { event: 'slack_readable_external_bots_check_skipped', channel, ids },
      'Channel save did not check its readable external bots: the channel has no bot token'
    )
    return { kind: 'notChecked' }
  }

  const answers = await Promise.all(
    ids.map(async userId => ({ userId, answer: await answerFor(botToken, userId, channel) }))
  )
  const refused = answers.find(entry => entry.answer.kind === 'refused')
  if (refused && refused.answer.kind === 'refused') {
    log.warn(
      {
        event: 'slack_readable_external_bots_check_refused',
        channel,
        userId: refused.userId,
        providerError: refused.answer.providerError,
      },
      "Slack refused the readable external bots check with the channel's bot token"
    )
    return { kind: 'slackRefused', providerError: refused.answer.providerError }
  }
  const notBots = answers.filter(entry => entry.answer.kind === 'notBot').map(entry => entry.userId)
  if (notBots.length > 0) {
    log.warn(
      { event: 'slack_readable_external_bots_not_bots', channel, ids: notBots },
      'Channel save lists readable external bots that are not bot users'
    )
    return { kind: 'notBots', ids: notBots }
  }
  const unavailable = answers.find(entry => entry.answer.kind === 'unavailable')
  if (unavailable && unavailable.answer.kind === 'unavailable') {
    log.warn(
      {
        event: 'slack_readable_external_bots_check_unavailable',
        channel,
        userId: unavailable.userId,
        providerError: unavailable.answer.providerError,
      },
      'Slack gave no answer while a channel save checked its readable external bots'
    )
    return { kind: 'slackUnavailable', providerError: unavailable.answer.providerError }
  }
  return { kind: 'allBots' }
}
