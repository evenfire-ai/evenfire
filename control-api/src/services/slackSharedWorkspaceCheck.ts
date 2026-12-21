import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { ccCredentialsSecretName } from '../routes/admin/communicationChannelSpecHelpers.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'
import { slackAuthTest } from './slackAuthTest.js'
import { hasSlackProviderEnabled } from './workflowApprovalMediumSlackVerificationService.js'

/**
 * One Slack app per External channel: the check of a channel save and the
 * startup report.
 *
 * Several of our Slack apps can sit in one Slack workspace; each bot decides
 * whether a message is addressed to it from a mention of its own bot user and
 * from its channel's thread state. Two External channels that use the same
 * Slack app share one bot user and one app configuration, whose event request
 * URL names one channel, so Slack delivers the app's events to one of them
 * only; the save refuses that. The app of a channel
 * is the bot `user_id` Slack's `auth.test` returns for the channel's bot token;
 * its workspace is the `team_id`. The stored `slackSettings.workspaceId` is not
 * used: it is filled in only after a conversation is verified, and it can be
 * absent or stale.
 *
 * Checked before anything is written (`checkSlackAppPerChannel`): every create
 * and every credentials PUT whose request carries `slack-bot-token`, whatever
 * the stored or the new spec says. The token is compared with every other
 * channel of the same namespace that holds a bot token, whatever its spec; a
 * channel holds the bot token of the Secret that its stored
 * `spec.credentialsSecretRef` names, and a Slack channel without that reference
 * the one of `cc-<name>-credentials` (`heldSecretName`). A create or a spec PUT that attaches a
 * credentials Secret the stored channel did not reference is checked too, with
 * the bot token that Secret holds (`checkAttachedSlackApp`). Any other spec PUT
 * makes no Slack call. A create or a PUT of a channel must carry a `spec` object (422
 * otherwise): a PUT with no `spec` would replace the stored spec, and with it
 * that reference, by nothing.
 *
 * Sharings these checks do not see:
 * - a token stored before this check existed, or by anything other than a
 *   channel create or a credentials PUT (for example kubectl or GitOps);
 * - a Slack channel stored outside the namespace of the channel being saved;
 * - two saves at the same moment.
 * Such a sharing, or one older than the check, is reported once per start, in
 * the log (`runSlackSharedWorkspaceStartupCheck`), once both channels are Slack
 * channels. The report refuses nothing, and the save check goes on as before:
 * while two channels of one namespace hold tokens of one app, a later create
 * or credentials PUT in that namespace that sends a token of that app is
 * compared like any other and gets `shared` (409), for either of the two
 * channels, once Slack has identified both tokens. A save that sends no bot
 * token and attaches no Secret is not refused because of the sharing.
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
 * The `slack-bot-token` of a credentials Secret. Null when there is no Secret
 * name, the Secret does not exist, or it holds no token. Any other read failure
 * is thrown. The Secret of a Slack channel is named through
 * `slackChannelSecretName`: the name the spec stores, else
 * `cc-<name>-credentials`.
 */
async function readSlackBotToken(
  gateway: K8sGateway,
  secretName: string | null,
  namespace: string
): Promise<string | null> {
  if (!secretName) return null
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

/**
 * The Secret whose bot token the save check compares for another channel. Only
 * a Slack channel falls back to `cc-<name>-credentials`: on any other channel
 * without a reference that Secret is a leftover, which is checked when a save
 * attaches it (`checkAttachedSlackApp`).
 */
function heldSecretName(channel: SlackChannel): string | null {
  return isSlackChannel(channel.spec)
    ? slackChannelSecretName(channel.spec, channel.name)
    : credentialsSecretRefName(channel.spec)
}

/**
 * Every channel of a CommunicationChannel list that has a name and a
 * namespace, whatever its spec: the candidates of the save check.
 */
function namedChannelsOf(channels: unknown[]): SlackChannel[] {
  const named: SlackChannel[] = []
  for (const raw of channels) {
    const channel = raw as CommunicationChannel
    const name = nonEmptyString(channel.metadata?.name)
    const namespace = nonEmptyString(channel.metadata?.namespace)
    if (!name || !namespace) continue
    named.push({ ref: `${namespace}/${name}`, name, namespace, spec: channel.spec ?? {} })
  }
  return named
}

/**
 * The Slack channels of a CommunicationChannel list, in every namespace the
 * list holds: the channels of the startup report.
 */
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
 * every namespace the wildcard list reads, over Slack channels only. It
 * reports the sharings the save check does not see (the list is in the header
 * of this file), once both channels are Slack channels. A namespace whose list
 * request fails is left out without a log line. It only writes log lines and
 * never rejects: start it without awaiting it. `auth.test` runs once per Slack
 * channel. Each pair of channels whose tokens authenticate as the same bot
 * user is one error line that names both channels. No line carries a token or
 * a bot user id.
 */
export async function runSlackSharedWorkspaceStartupCheck(gateway: K8sGateway): Promise<void> {
  let channels: unknown[]
  try {
    channels = await gateway.listResource('communicationchannels', '*')
  } catch (err) {
    log.error(
      {
        event: 'slack_shared_workspace_startup_list_failed',
        errorName: err instanceof Error ? err.name : typeof err,
      },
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
          errorName: err instanceof Error ? err.name : typeof err,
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
 * The `auth.test` errors that are a verdict on the token itself: Slack's token
 * errors (the token is missing, invalid, expired, revoked, of a type the method
 * refuses, or belongs to a deleted bot or workspace; Slack's `auth.test` error
 * table, https://docs.slack.dev/reference/methods/auth.test), plus
 * `invalid_token_format`, which is control-api's own verdict: the request
 * header layer refused the token, so it cannot be sent whatever Slack would
 * answer. Any other error (`internal_error`, `fatal_error`,
 * `service_unavailable`, `ratelimited`, a workspace migration, and errors the
 * table does not list) says nothing about which app the token belongs to.
 */
const TOKEN_VERDICT_ERRORS: ReadonlySet<string> = new Set([
  'invalid_token_format',
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'not_allowed_token_type',
])

/**
 * What is known about one bot token, for the save check. `rejected` is a
 * verdict on the token: `ok: false` with one of `TOKEN_VERDICT_ERRORS`, which
 * includes `invalid_token_format` (the header layer refused the token, so no
 * request was sent). `noAnswer` is every case without that verdict: a timeout,
 * an HTTP failure or a body that is not a JSON object (`http_<status>`), a
 * network failure (logged as `network_error` with the error's class in
 * `errorName`), any other Slack error, and a success without a bot user id.
 * `errorName` is null when no error was thrown.
 */
type TokenApp =
  | { kind: 'app'; userId: string }
  | { kind: 'rejected'; providerError: string }
  | { kind: 'noAnswer'; providerError: string; errorName: string | null }

async function appOfToken(botToken: string): Promise<TokenApp> {
  let result: Awaited<ReturnType<typeof slackAuthTest>>
  try {
    result = await slackAuthTest(botToken)
  } catch (err) {
    // A network failure before Slack answered: Slack gave no verdict on the
    // token. The caller logs its class and the save is answered 503, never
    // accepted.
    return {
      kind: 'noAnswer',
      providerError: 'network_error',
      errorName: err instanceof Error ? err.name : typeof err,
    }
  }
  if (!result.ok) {
    const verdict = TOKEN_VERDICT_ERRORS.has(result.providerError)
    return verdict
      ? { kind: 'rejected', providerError: result.providerError }
      : { kind: 'noAnswer', providerError: result.providerError, errorName: null }
  }
  if (!result.userId) {
    return { kind: 'noAnswer', providerError: 'missing_user_id', errorName: null }
  }
  return { kind: 'app', userId: result.userId }
}

/**
 * What the save check knows about another channel: the answer for its stored
 * token, or `unreadable` when its credentials Secret could not be read for
 * another reason than a missing Secret (`errorName` is the error's class;
 * `status` is the numeric status code of the Kubernetes error, or null when
 * the error carries none).
 */
type CandidateRead = TokenApp | { kind: 'unreadable'; errorName: string; status: number | null }

export type SlackAppPerChannelVerdict =
  | { kind: 'unique' }
  /**
   * Other channels (`<namespace>/<name>`), Slack channels or not, whose stored
   * token is the same app.
   */
  | { kind: 'shared'; conflictingChannels: string[] }
  /** Slack rejected the saved channel's own token, with this error. */
  | { kind: 'ownTokenRejected'; providerError: string }
  /**
   * Slack gave no verdict on the saved channel's token or another channel's,
   * the other channels could not be listed, or another channel's credentials
   * Secret could not be read. `unansweredChannels` names those other channels
   * (`<namespace>/<name>`); it is empty when the saved token itself got no
   * verdict or the list failed.
   */
  | { kind: 'slackUnavailable'; unansweredChannels: string[] }

/**
 * One Slack app per External channel, checked before a create or a credentials
 * PUT whose request carries `slack-bot-token` writes anything, whatever the
 * stored or the new spec says. `saved` names the channel being saved and
 * `botToken` is the request's token, or the token of the Secret the save
 * attaches (`checkAttachedSlackApp`). The other channels are listed from
 * `saved.namespace` only, and every one of them that holds a bot token, whatever
 * its spec, is compared by the bot user that token authenticates as. Another
 * channel whose token Slack rejects, or a Slack channel that has no token,
 * cannot be in use: it is skipped and logged. A channel that is not a Slack
 * channel and holds no token is dropped without a log line. When the list request
 * fails (logged by error name only), when another channel's credentials Secret
 * cannot be read for another reason than a missing Secret (logged as
 * `slack_app_check_secret_unreadable`, with the error name and, when the
 * Kubernetes error carries one, its numeric status code; never its message),
 * or when Slack gives no verdict on the saved token or on another channel's
 * token, and no other channel was found with the same app, the save is not
 * decided (`slackUnavailable`, which names the other channels without an answer).
 */
export async function checkSlackAppPerChannel(
  gateway: K8sGateway,
  saved: { namespace: string; name: string },
  botToken: string
): Promise<SlackAppPerChannelVerdict> {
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
        ...(own.errorName === null ? {} : { errorName: own.errorName }),
      },
      'Slack gave no answer for a bot token while a channel save was checked'
    )
    return { kind: 'slackUnavailable', unansweredChannels: [] }
  }

  let channels: unknown[]
  try {
    channels = await gateway.listResource('communicationchannels', saved.namespace)
  } catch (err) {
    log.warn(
      {
        event: 'slack_app_check_channel_list_failed',
        channel: savedRef,
        savedChannel: savedRef,
        errorName: err instanceof Error ? err.name : typeof err,
      },
      'Channel save check could not list the other channels'
    )
    return { kind: 'slackUnavailable', unansweredChannels: [] }
  }
  const others = namedChannelsOf(channels).filter(channel => channel.ref !== savedRef)
  const answers = await Promise.all(
    others.map(async channel => {
      let token: string | null
      try {
        token = await readSlackBotToken(gateway, heldSecretName(channel), channel.namespace)
      } catch (err) {
        // The Secret could not be read for another reason than a missing
        // Secret: no verdict for this channel. Only the error's class and its
        // numeric status code, when it carries one, are kept.
        const unreadable: CandidateRead = {
          kind: 'unreadable',
          errorName: err instanceof Error ? err.name : typeof err,
          status: extractK8sStatus(err),
        }
        return { channel, app: unreadable }
      }
      if (!token) {
        // A channel that is not a Slack channel and holds no token has nothing
        // to compare; a Slack channel without a token is skipped and logged.
        if (!isSlackChannel(channel.spec)) return null
        const missing: CandidateRead = {
          kind: 'rejected',
          providerError: 'slack_bot_token_missing',
        }
        return { channel, app: missing }
      }
      const app: CandidateRead = await appOfToken(token)
      return { channel, app }
    })
  )

  const conflictingChannels: string[] = []
  const unansweredChannels: string[] = []
  for (const answer of answers) {
    if (!answer) continue
    const { channel, app } = answer
    if (app.kind === 'unreadable') {
      unansweredChannels.push(channel.ref)
      log.warn(
        {
          event: 'slack_app_check_secret_unreadable',
          channel: channel.ref,
          savedChannel: savedRef,
          errorName: app.errorName,
          ...(app.status === null ? {} : { status: app.status }),
        },
        'Channel save check could not read the credentials Secret of another channel'
      )
      continue
    }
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
        'Channel save check skipped another channel: its bot token is missing or Slack rejected it'
      )
      continue
    }
    unansweredChannels.push(channel.ref)
    log.warn(
      {
        event: 'slack_app_check_slack_unavailable',
        channel: channel.ref,
        savedChannel: savedRef,
        providerError: app.providerError,
        ...(app.errorName === null ? {} : { errorName: app.errorName }),
      },
      'Slack gave no answer for a bot token while a channel save was checked'
    )
  }
  if (conflictingChannels.length > 0) return { kind: 'shared', conflictingChannels }
  if (unansweredChannels.length > 0) return { kind: 'slackUnavailable', unansweredChannels }
  return { kind: 'unique' }
}

/**
 * The same check for a save that sends no token but attaches a credentials
 * Secret: `spec` (the one to be written) references a Secret that
 * `previousSpec` (null on a create) does not. The Secret can already hold a
 * Slack bot token that no channel was using, so it was compared with nothing.
 * Every other save answers `unique` with no Secret read and no Slack call. A
 * token Slack rejects is refused only when `spec` is a Slack channel: on any
 * other channel it is not in use.
 */
export async function checkAttachedSlackApp(
  gateway: K8sGateway,
  saved: { namespace: string; name: string },
  spec: Record<string, unknown>,
  previousSpec: Record<string, unknown> | null
): Promise<SlackAppPerChannelVerdict> {
  const secretName = credentialsSecretRefName(spec)
  if (!secretName || secretName === credentialsSecretRefName(previousSpec ?? undefined)) {
    return { kind: 'unique' }
  }
  const botToken = await readSlackBotToken(gateway, secretName, saved.namespace)
  if (!botToken) return { kind: 'unique' }
  const verdict = await checkSlackAppPerChannel(gateway, saved, botToken)
  if (verdict.kind === 'ownTokenRejected' && !isSlackChannel(spec)) return { kind: 'unique' }
  return verdict
}
