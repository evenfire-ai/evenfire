import { safeErrorLogMessage } from '../http/errorHandler.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { ccCredentialsSecretName } from '../routes/admin/communicationChannelSpecHelpers.js'
import { slackAuthTest } from './slackAuthTest.js'
import { hasSlackProviderEnabled } from './workflowApprovalMediumSlackVerificationService.js'

/**
 * One Slack app per External channel: the check of a channel save and the
 * startup report.
 *
 * Several of our Slack apps can sit in one Slack workspace; each bot decides
 * whether a message is addressed to it from a mention of its own bot user and
 * from its channel's thread state. Two External channels that use the same
 * Slack app share one bot user, so a mention of it addresses both, and the
 * save refuses that. The app of a channel
 * is the bot `user_id` Slack's `auth.test` returns for the channel's bot token;
 * its workspace is the `team_id`. The stored `slackSettings.workspaceId` is not
 * used: it is filled in only after a conversation is verified, and it can be
 * absent or stale.
 *
 * A create with credentials and a spec PUT are checked before they write
 * (`checkSlackAppPerChannel`). The credential routes are not checked, so a
 * sharing made there, or one older than the check, is reported once per start,
 * in the log (`runSlackSharedWorkspaceStartupCheck`).
 */

export const slackSharedWorkspaceLogger = rootLogger.child({ module: 'slack-shared-workspace' })
const log = slackSharedWorkspaceLogger

type CommunicationChannel = {
  metadata?: { name?: string; namespace?: string }
  spec?: Record<string, unknown>
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isNotFound(err: unknown): boolean {
  const e = err as {
    statusCode?: number
    code?: number
    httpStatus?: number
    response?: { statusCode?: number; status?: number }
  }
  return (
    (e?.statusCode ??
      e?.httpStatus ??
      e?.code ??
      e?.response?.statusCode ??
      e?.response?.status) === 404
  )
}

/**
 * The `slack-bot-token` of a channel's credentials Secret. Null when the
 * Secret does not exist or holds no token. Any other read failure is thrown.
 * Every caller passes `slackChannelSecretName`: the name the spec stores,
 * else `cc-<name>-credentials`.
 */
async function readSlackBotToken(
  gateway: K8sGateway,
  secretName: string,
  namespace: string
): Promise<string | null> {
  let secret: { data?: Record<string, string> }
  try {
    secret = (await gateway.getSecret(secretName, namespace)) as typeof secret
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
  const encoded = secret.data?.['slack-bot-token']
  if (!encoded) return null
  return nonEmptyString(Buffer.from(encoded, 'base64').toString('utf8'))
}

function credentialsSecretRefName(spec: Record<string, unknown> | undefined): string | null {
  return nonEmptyString(recordValue(spec?.credentialsSecretRef)?.name)
}

/**
 * The credentials Secret of the Slack CommunicationChannel named `name`:
 * `spec.credentialsSecretRef.name`, else `cc-<name>-credentials`, the Secret
 * the External channel sender resolve reads (`externalChannelIdentityService`)
 * and the one a channel without a ref (applied through GitOps) uses. Every
 * Slack bot token read of this module names its Secret through this helper,
 * and so must any other save-time Slack check, so that a channel without a
 * ref is read and not skipped as tokenless.
 */
export function slackChannelSecretName(
  spec: Record<string, unknown> | undefined,
  name: string
): string {
  return credentialsSecretRefName(spec) ?? ccCredentialsSecretName(name)
}

function isSlackChannel(spec: Record<string, unknown> | undefined): boolean {
  return hasSlackProviderEnabled({ spec } as Parameters<typeof hasSlackProviderEnabled>[0])
}

export type SlackChannel = {
  ref: string
  name: string
  namespace: string
  spec: Record<string, unknown>
}

/** The Slack channels of a CommunicationChannel list, in every namespace. */
export function slackChannelsOf(channels: unknown[]): SlackChannel[] {
  const slack: SlackChannel[] = []
  for (const raw of channels) {
    const channel = raw as CommunicationChannel
    const name = nonEmptyString(channel.metadata?.name)
    const namespace = nonEmptyString(channel.metadata?.namespace)
    if (!name || !namespace || !isSlackChannel(channel.spec)) continue
    slack.push({ ref: `${namespace}/${name}`, name, namespace, spec: channel.spec ?? {} })
  }
  return slack
}

/**
 * The workspace of a channel's bot token and the bot user it authenticates
 * as, or why it is not known. The user id identifies the Slack app: channels
 * that share one bot token are one app.
 * - `noToken`: the Secret is absent or holds no bot token
 *   (`slack_bot_token_missing`);
 * - `rejected`: Slack's own verdict on the token, an `ok: false` answer whose
 *   error is in `TOKEN_VERDICT_ERRORS`;
 * - `noAnswer`: every other `ok: false` answer (`timeout`, `http_<status>`,
 *   any other Slack error) and a success without a team id
 *   (`missing_team_id`) or a bot user id (`missing_user_id`).
 */
export type SlackChannelBotIdentity =
  | { channelRef: string; teamId: string; userId: string }
  | {
      channelRef: string
      verdict: 'noToken' | 'rejected' | 'noAnswer'
      providerError: string
    }

/** The `auth.test` read the helper uses: `slackAuthTest`, or a cache in front of it. */
export type SlackBotAuthTest = (
  botToken: string
) => Promise<
  { ok: true; teamId: string | null; userId: string | null } | { ok: false; providerError: string }
>

/**
 * The bot identity of one Slack CommunicationChannel: one Secret read and one
 * call of `authTest` with its bot token. The Secret is the one
 * `spec.credentialsSecretRef.name` names, else `cc-<name>-credentials`, as the
 * External channel sender resolve reads it. A Secret read that fails other
 * than with a 404, and an error `authTest` throws (a network failure before
 * Slack answered), propagate to the caller for this channel.
 */
export async function readSlackChannelBotIdentity(
  gateway: K8sGateway,
  channel: SlackChannel,
  authTest: SlackBotAuthTest
): Promise<SlackChannelBotIdentity> {
  const channelRef = channel.ref
  const secretName = slackChannelSecretName(channel.spec, channel.name)
  const token = await readSlackBotToken(gateway, secretName, channel.namespace)
  if (!token) {
    return { channelRef, verdict: 'noToken', providerError: 'slack_bot_token_missing' }
  }
  const result = await authTest(token)
  if (!result.ok) {
    const verdict = TOKEN_VERDICT_ERRORS.has(result.providerError) ? 'rejected' : 'noAnswer'
    return { channelRef, verdict, providerError: result.providerError }
  }
  if (!result.teamId) {
    return { channelRef, verdict: 'noAnswer', providerError: 'missing_team_id' }
  }
  if (!result.userId) {
    return { channelRef, verdict: 'noAnswer', providerError: 'missing_user_id' }
  }
  return { channelRef, teamId: result.teamId, userId: result.userId }
}

function storedWorkspaceId(spec: Record<string, unknown>): string | null {
  const settingsWorkspace = nonEmptyString(recordValue(spec.slackSettings)?.workspaceId)
  if (settingsWorkspace) return settingsWorkspace
  for (const group of Array.isArray(spec.slack) ? spec.slack : []) {
    const workspaceId = nonEmptyString(recordValue(group)?.workspaceId)
    if (workspaceId) return workspaceId
  }
  return null
}

/**
 * Startup report of the one-app-per-channel rule on the stored state, over
 * every namespace. It only writes log lines and never rejects: start it
 * without awaiting it. `auth.test` runs once per Slack channel. Each pair of
 * channels whose tokens authenticate as the same bot user is one error line
 * that names both channels. No line carries a token or a bot user id.
 */
export async function runSlackSharedWorkspaceStartupCheck(gateway: K8sGateway): Promise<void> {
  let channels: unknown[]
  try {
    channels = await gateway.listResource('communicationchannels', '*')
  } catch (err) {
    log.error(
      { event: 'slack_shared_workspace_startup_list_failed', err: safeErrorLogMessage(err) },
      'Slack shared-workspace check skipped: listing CommunicationChannels failed'
    )
    return
  }
  const slackChannels = slackChannelsOf(channels)
  let unreadableChannels = 0
  let workspaceMismatches = 0
  const byApp = new Map<string, Array<{ channel: SlackChannel; teamId: string }>>()

  for (const channel of slackChannels) {
    let workspace: SlackChannelBotIdentity
    try {
      workspace = await readSlackChannelBotIdentity(gateway, channel, slackAuthTest)
    } catch (err) {
      unreadableChannels += 1
      log.error(
        {
          event: 'slack_shared_workspace_startup_channel_unreadable',
          channel: channel.ref,
          err: safeErrorLogMessage(err),
        },
        'Slack shared-workspace check could not read the workspace of a channel'
      )
      continue
    }
    if ('verdict' in workspace) {
      unreadableChannels += 1
      log.error(
        {
          event: 'slack_shared_workspace_startup_auth_test_failed',
          channel: channel.ref,
          providerError: workspace.providerError,
        },
        'Slack shared-workspace check could not read the workspace of a channel'
      )
      continue
    }
    const stored = storedWorkspaceId(channel.spec)
    if (stored && stored !== workspace.teamId) {
      workspaceMismatches += 1
      log.error(
        {
          event: 'slack_shared_workspace_startup_workspace_mismatch',
          channel: channel.ref,
          storedWorkspaceId: stored,
          workspace: workspace.teamId,
        },
        'Slack channel stores another workspace than its bot token belongs to'
      )
    }
    byApp.set(workspace.userId, [
      ...(byApp.get(workspace.userId) ?? []),
      { channel, teamId: workspace.teamId },
    ])
  }

  let sharedAppPairs = 0
  for (const members of byApp.values()) {
    for (let first = 0; first < members.length; first += 1) {
      for (let second = first + 1; second < members.length; second += 1) {
        const a = members[first]!
        const b = members[second]!
        sharedAppPairs += 1
        log.error(
          {
            event: 'slack_shared_app',
            channels: [a.channel.ref, b.channel.ref],
            workspaces: [...new Set([a.teamId, b.teamId])],
          },
          'Two External channels use the same Slack app: give one of them the bot token of another Slack app'
        )
      }
    }
  }

  log.info(
    {
      event: 'slack_shared_workspace_startup_check',
      slackChannels: slackChannels.length,
      unreadableChannels,
      sharedAppPairs,
      workspaceMismatches,
    },
    'Slack shared-workspace check finished'
  )
}

/**
 * The `auth.test` errors that are Slack's verdict on the token itself: the
 * token is missing, invalid, expired, revoked, of a type the method refuses, or
 * belongs to a deleted bot or workspace (Slack's `auth.test` error table,
 * https://docs.slack.dev/reference/methods/auth.test). Any other error
 * (`internal_error`, `fatal_error`, `service_unavailable`, `ratelimited`, a
 * workspace migration, and errors the table does not list) says nothing about
 * which app the token belongs to. The `readableExternalBots` save check
 * (`slackReadableExternalBotsCheck.ts`) reads the same set as Slack's verdict
 * on the token of its `users.info` calls.
 */
export const TOKEN_VERDICT_ERRORS: ReadonlySet<string> = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'not_allowed_token_type',
])

/**
 * Slack's answer about one bot token, for the save check. `rejected` is Slack's
 * own verdict on the token: `ok: false` with one of `TOKEN_VERDICT_ERRORS`.
 * `noAnswer` is every case without that verdict: a timeout, an HTTP failure or
 * a body that is not a JSON object (`http_<status>`), a network failure, any
 * other Slack error, and a success without a bot user id.
 */
type TokenApp =
  | { kind: 'app'; userId: string }
  | { kind: 'rejected'; providerError: string }
  | { kind: 'noAnswer'; providerError: string }

async function appOfToken(botToken: string): Promise<TokenApp> {
  let result: Awaited<ReturnType<typeof slackAuthTest>>
  try {
    result = await slackAuthTest(botToken)
  } catch (err) {
    // A network failure before Slack answered: Slack gave no verdict on the
    // token. The caller logs it and the save is answered 503, never accepted.
    return { kind: 'noAnswer', providerError: safeErrorLogMessage(err) }
  }
  if (!result.ok) {
    const verdict = TOKEN_VERDICT_ERRORS.has(result.providerError)
    return { kind: verdict ? 'rejected' : 'noAnswer', providerError: result.providerError }
  }
  if (!result.userId) return { kind: 'noAnswer', providerError: 'missing_user_id' }
  return { kind: 'app', userId: result.userId }
}

export type SlackAppPerChannelVerdict =
  /** The saved channel is not a Slack channel, or it has no bot token. */
  | { kind: 'notChecked' }
  | { kind: 'unique' }
  /** Other Slack channels (`<namespace>/<name>`) whose token is the same app. */
  | { kind: 'shared'; conflictingChannels: string[] }
  /** Slack rejected the saved channel's own token, with this error. */
  | { kind: 'ownTokenRejected'; providerError: string }
  /** Slack gave no verdict on the saved channel's token or another channel's. */
  | { kind: 'slackUnavailable' }

/**
 * Where the save check finds the saved channel's bot token: the request's
 * credentials on a create, or on a spec PUT the Secret the resulting spec
 * names, else `cc-<name>-credentials` (read only for a Slack channel).
 */
export type SavedSlackBotToken =
  | { source: 'request'; value: string | null }
  | { source: 'storedSecret' }

/**
 * The bot token of the channel being saved: the request's value, or the
 * `slack-bot-token` of the Secret `slackChannelSecretName` names for the
 * resulting spec. Null when there is none. A Kubernetes read failure other
 * than a 404 is thrown. Callers: `checkSlackAppPerChannel` and
 * `checkSlackReadableExternalBots`, each after deciding the channel is one it
 * checks.
 */
export async function readSavedSlackBotToken(
  gateway: K8sGateway,
  saved: { namespace: string; name: string; spec: Record<string, unknown> },
  savedToken: SavedSlackBotToken
): Promise<string | null> {
  if (savedToken.source === 'request') return savedToken.value
  return readSlackBotToken(gateway, slackChannelSecretName(saved.spec, saved.name), saved.namespace)
}

/**
 * One Slack app per External channel, checked before a create or a spec PUT
 * writes anything. `saved` is the channel as the save would leave it (the
 * resulting spec) and `botToken` its resulting bot token: the request's on a
 * create with credentials, the stored Secret's on a spec PUT. A missing token
 * leaves nothing to compare (`notChecked`). Every other Slack
 * channel, in every namespace, is compared by the bot user its stored token
 * authenticates as. Another channel whose token Slack rejects, or that has no
 * token, cannot be in use: it is skipped and logged. When Slack gives no
 * verdict on the saved token or on another channel's token, and no other
 * channel was found with the same app, the save is not decided
 * (`slackUnavailable`). A Kubernetes read failure is thrown.
 */
export async function checkSlackAppPerChannel(
  gateway: K8sGateway,
  saved: { namespace: string; name: string; spec: Record<string, unknown> },
  savedToken: SavedSlackBotToken
): Promise<SlackAppPerChannelVerdict> {
  if (!isSlackChannel(saved.spec)) return { kind: 'notChecked' }
  const botToken = await readSavedSlackBotToken(gateway, saved, savedToken)
  if (!botToken) return { kind: 'notChecked' }
  const savedRef = `${saved.namespace}/${saved.name}`

  const own = await appOfToken(botToken)
  if (own.kind === 'rejected') {
    log.warn(
      {
        event: 'slack_app_check_own_token_rejected',
        channel: savedRef,
        providerError: own.providerError,
      },
      'Slack rejected the bot token of the channel being saved'
    )
    return { kind: 'ownTokenRejected', providerError: own.providerError }
  }
  if (own.kind === 'noAnswer') {
    log.warn(
      {
        event: 'slack_app_check_slack_unavailable',
        channel: savedRef,
        savedChannel: savedRef,
        providerError: own.providerError,
      },
      'Slack gave no answer for a bot token while a channel save was checked'
    )
    return { kind: 'slackUnavailable' }
  }

  const others = slackChannelsOf(await gateway.listResource('communicationchannels', '*')).filter(
    channel => channel.ref !== savedRef
  )
  const answers = await Promise.all(
    others.map(async channel => {
      const token = await readSlackBotToken(
        gateway,
        slackChannelSecretName(channel.spec, channel.name),
        channel.namespace
      )
      const app: TokenApp = token
        ? await appOfToken(token)
        : { kind: 'rejected', providerError: 'slack_bot_token_missing' }
      return { channel, app }
    })
  )

  const conflictingChannels: string[] = []
  let unavailable = false
  for (const { channel, app } of answers) {
    if (app.kind === 'app') {
      if (app.userId === own.userId) conflictingChannels.push(channel.ref)
      continue
    }
    if (app.kind === 'rejected') {
      log.warn(
        {
          event: 'slack_app_check_channel_skipped',
          channel: channel.ref,
          savedChannel: savedRef,
          providerError: app.providerError,
        },
        'Channel save check skipped another Slack channel: its bot token is missing or Slack rejected it'
      )
      continue
    }
    unavailable = true
    log.warn(
      {
        event: 'slack_app_check_slack_unavailable',
        channel: channel.ref,
        savedChannel: savedRef,
        providerError: app.providerError,
      },
      'Slack gave no answer for a bot token while a channel save was checked'
    )
  }
  if (conflictingChannels.length > 0) return { kind: 'shared', conflictingChannels }
  if (unavailable) return { kind: 'slackUnavailable' }
  return { kind: 'unique' }
}
