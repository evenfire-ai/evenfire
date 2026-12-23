import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'
import { slackAuthTest } from './slackAuthTest.js'
import {
  TOKEN_VERDICT_ERRORS,
  readSlackBotToken,
  slackChannelSecretName,
} from './slackSharedWorkspaceCheck.js'

export const slackEmailPermissionForOpeningLogger = rootLogger.child({
  module: 'slack-email-permission-for-opening',
})
const log = slackEmailPermissionForOpeningLogger

const SLACK_EMAIL_SCOPE = 'users:read.email'

export type SlackEmailPermissionVerdict =
  | { kind: 'granted' }
  /** The scopes header lacks the scope, or Slack sent no scopes header. */
  | { kind: 'missing' }
  /** The request's credentials or the channel's Secret hold no Slack bot token. */
  | { kind: 'noToken' }
  /** Slack rejected the token itself (`TOKEN_VERDICT_ERRORS`). */
  | { kind: 'tokenRejected'; providerError: string }
  /** The Secret could not be read, or Slack gave no verdict on the token. */
  | { kind: 'unavailable' }

/**
 * Whether the Slack app of a channel that a save opens to everyone holds
 * `users:read.email`. In an open channel people are linked by their Slack
 * email, which Slack does not return without that scope. The caller decides
 * which saves open a channel and asks before it writes anything.
 *
 * `credentials` are the validated ones of a create that sends them. Without
 * them the token is the one in the Secret that `spec`, the spec to be written,
 * names. One `auth.test` call, no cache. No log line carries the token or an
 * error message.
 */
export async function checkSlackEmailPermissionForOpening(
  gateway: K8sGateway,
  saved: { namespace: string; name: string },
  spec: Record<string, unknown>,
  credentials?: Record<string, string>
): Promise<SlackEmailPermissionVerdict> {
  const channel = `${saved.namespace}/${saved.name}`

  let botToken: string | null | undefined
  if (credentials) {
    botToken = credentials['slack-bot-token']
  } else {
    try {
      botToken = await readSlackBotToken(
        gateway,
        slackChannelSecretName(spec, saved.name),
        saved.namespace
      )
    } catch (err) {
      const status = extractK8sStatus(err)
      log.warn(
        {
          event: 'slack_email_permission_check_secret_unreadable',
          channel,
          errorName: err instanceof Error ? err.name : typeof err,
          ...(status === null ? {} : { status }),
        },
        'Email permission check could not read the credentials Secret of the channel being saved'
      )
      return { kind: 'unavailable' }
    }
  }
  if (!botToken) return { kind: 'noToken' }

  let auth: Awaited<ReturnType<typeof slackAuthTest>>
  try {
    auth = await slackAuthTest(botToken)
  } catch (err) {
    // A network failure before Slack answered.
    log.warn(
      {
        event: 'slack_email_permission_check_slack_unavailable',
        channel,
        providerError: 'network_error',
        errorName: err instanceof Error ? err.name : typeof err,
      },
      'Slack gave no answer while the email permission of a channel save was checked'
    )
    return { kind: 'unavailable' }
  }
  if (!auth.ok) {
    const { providerError } = auth
    if (TOKEN_VERDICT_ERRORS.has(providerError)) {
      log.warn(
        { event: 'slack_email_permission_check_token_rejected', channel, providerError },
        'Slack rejected the bot token of a channel being opened to everyone'
      )
      return { kind: 'tokenRejected', providerError }
    }
    log.warn(
      { event: 'slack_email_permission_check_slack_unavailable', channel, providerError },
      'Slack gave no answer while the email permission of a channel save was checked'
    )
    return { kind: 'unavailable' }
  }
  return auth.scopes?.includes(SLACK_EMAIL_SCOPE) ? { kind: 'granted' } : { kind: 'missing' }
}
