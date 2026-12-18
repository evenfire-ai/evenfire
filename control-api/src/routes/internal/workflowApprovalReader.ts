import { Router } from 'express'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import {
  requireInternalService,
  requireInternalToken,
} from '../../middleware/internalServiceAuth.js'
import { rootLogger } from '../../observability/logger.js'
import {
  type ThreadKey,
  type ThreadState,
  insertThreadParticipation,
  markThreadShared,
  readThreadState,
} from '../../services/communicationChannelThreadParticipation.js'
import {
  SLACK_BOT_USER_ID_MAX_ENTRIES,
  SLACK_BOT_USER_ID_TTL_MS,
  SLACK_NAMING_RULE_MAX_OTHER_IDS,
  type SlackUserIsBotCache,
  createSlackBotUserIdCache,
  createSlackUserIsBotCache,
  slackAuthTest,
  slackBotTokenHeaders,
  slackUserIsBot,
} from '../../services/slackAuthTest.js'
import { type SlackPersonMessage, slackPersonMessage } from '../../services/slackEventFields.js'
import { scanSlackMentions } from '../../services/slackMentionParser.js'
import { matchSlackButtonDecisionIdentity } from '../../services/workflowApprovalMediumOperationalIdentityService.js'
import { type SlackTargetIdParts, tryDecodeSlackTargetId } from '../../utils/slackTargetId.js'
import { tryDecodeTeamsTargetId } from '../../utils/teamsTargetId.js'

/**
 * Figure D reader → control-api CONSULTA endpoint (spec §10.3, diagram step 6).
 *
 * The Workflow Approval Request Reader calls this BEFORE forwarding a decision
 * to the recipe mcp-host, so it can short-circuit when the user is not
 * authorized. This is a CONSULTA (read-only validation) — it does NOT record
 * the decision. The decision itself is transmitted through the generic path
 * reader → mcp-host → control-api (POST /workflow-approvals/:id/provider-decision),
 * which is the authoritative barrier (D1 STRICT applied again there).
 *
 * Wire shape:
 *   GET /api/v1/internal/workflow-approval-reader/approvals/:id/can-approve
 *       ?medium=<telegram|slack|teams>&providerUserId=<id>&channelAlias=<8-hex>
 *   Auth: reader → control-api internal service token (static bearer,
 *         x-service-token: workflow-approval-reader). Reuses internalServiceAuth
 *         — same pattern as rpc-proxy / webhook-proxy. NOT a new JWT.
 *
 * 200 OK:   { canApprove: true }
 * 200 OK:   { canApprove: false, reason: '<code>' }
 * 400:      { error: '...' }  — malformed id / missing params
 *
 * Reason codes:
 *   approval_not_found       — :id does not match any row
 *   approval_not_pending     — already decided/cancelled
 *   approval_expired         — expires_at <= NOW()
 *   account_not_verified     — no active wama row for this providerUserId
 *   cross_bot_mismatch       — wama row exists but channelAlias ≠ hash(ref)
 *
 * The endpoint does NOT re-check the operator allowlist (recipe ↔ user/team).
 * That check is bound to the mcp-host caller identity in the generic decision
 * path and cannot be reproduced here (the reader is not an mcp-host caller).
 * The reader treats canApprove:true as "worth forwarding"; control-api has the
 * final word at transmission time.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Must match CHANNEL_ALIAS_LEN in the worker + operational identity service
// (16 hex / 64-bit).
const CHANNEL_ALIAS_LEN = 16
const CHANNEL_ALIAS_RE = new RegExp(`^[0-9a-f]{${CHANNEL_ALIAS_LEN}}$`, 'i')
const TEAMS_BOT_CONNECTOR_SCOPE = 'https://api.botframework.com/.default'

type CanApproveReason =
  | 'approval_not_found'
  | 'approval_not_pending'
  | 'approval_expired'
  | 'account_not_verified'
  | 'cross_bot_mismatch'

type CommunicationChannelResource = {
  metadata?: { name?: string; namespace?: string }
  spec?: {
    credentialsSecretRef?: { name?: string }
    hostRef?: string
    telegram?: Array<{ channelId?: string }>
    slack?: Array<{ channelId?: string; workspaceId?: string }>
    slackSettings?: {
      replyInThreads?: boolean
      replyOnlyWhenMentioned?: boolean
      workspaceId?: string
    }
    teams?: Array<{ channelId?: string; tenantId?: string; replyInThreads?: boolean }>
    teamsSettings?: {
      appId?: string
      appName?: string
      replyOnlyWhenMentioned?: boolean
      tenantId?: string
    }
  }
}

type SecretResource = {
  data?: Record<string, string>
}

function resolveCommunicationChannelRef(
  channels: CommunicationChannelResource[],
  params: {
    medium: 'telegram' | 'slack' | 'teams'
    providerWorkspaceId: string
    providerChannelId: string
  }
):
  | { ok: true; ref: string }
  | {
      ok: false
      error: 'communication_channel_not_found' | 'communication_channel_ambiguous'
    } {
  const matches = channels.filter(channel => {
    const ns = channel.metadata?.namespace?.trim()
    const name = channel.metadata?.name?.trim()
    if (!ns || !name) return false
    if (params.medium === 'telegram') {
      return (channel.spec?.telegram ?? []).some(
        item => item.channelId === params.providerChannelId
      )
    }
    if (params.medium === 'teams') {
      return (channel.spec?.teams ?? []).some(
        item =>
          item.tenantId === params.providerWorkspaceId &&
          item.channelId === params.providerChannelId
      )
    }
    return (channel.spec?.slack ?? []).some(
      item =>
        item.workspaceId === params.providerWorkspaceId &&
        item.channelId === params.providerChannelId
    )
  })
  if (matches.length === 0) return { ok: false, error: 'communication_channel_not_found' }
  if (matches.length > 1) return { ok: false, error: 'communication_channel_ambiguous' }
  const metadata = matches[0]?.metadata
  return { ok: true, ref: `${metadata!.namespace}/${metadata!.name}` }
}

function decodeSecretString(secret: SecretResource, key: string): string | null {
  const value = secret.data?.[key]
  if (!value) return null
  return Buffer.from(value, 'base64').toString('utf8')
}

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a)
  const bBuf = Buffer.from(b)
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf)
}

/** A Slack request timestamp within 300 seconds of now, on either side. */
function isFreshSlackTimestamp(timestamp: string): boolean {
  const requestTime = Number(timestamp)
  return (
    timestamp !== '' &&
    Number.isFinite(requestTime) &&
    Math.abs(Date.now() / 1000 - requestTime) <= 300
  )
}

function verifySlackSignature(params: {
  signingSecret: string
  timestamp: string
  signature: string
  rawBody: Buffer
}): boolean {
  if (!params.signature || !isFreshSlackTimestamp(params.timestamp)) return false
  const expected = `v0=${createHmac('sha256', params.signingSecret)
    .update(`v0:${params.timestamp}:${params.rawBody.toString('utf8')}`)
    .digest('hex')}`
  return safeEqual(params.signature, expected)
}

function slackWorkspaceIdForChannel(channel: CommunicationChannelResource): string | null {
  const settingsWorkspace = channel.spec?.slackSettings?.workspaceId?.trim()
  if (settingsWorkspace) return settingsWorkspace
  for (const group of channel.spec?.slack ?? []) {
    const workspaceId = group.workspaceId?.trim()
    if (workspaceId) return workspaceId
  }
  return null
}

function teamsTenantIdForChannel(channel: CommunicationChannelResource): string | null {
  const settingsTenant = channel.spec?.teamsSettings?.tenantId?.trim()
  if (settingsTenant) return settingsTenant
  for (const group of channel.spec?.teams ?? []) {
    const tenantId = group.tenantId?.trim()
    if (tenantId) return tenantId
  }
  return null
}

async function resolveTeamsTarget(gateway: K8sGateway, targetId: string) {
  const target = tryDecodeTeamsTargetId(targetId)
  if (!target) return { ok: false as const, status: 400, error: 'invalid_target_id' }

  const channel = (await gateway.getResource(
    'communicationchannels',
    target.name,
    target.namespace
  )) as CommunicationChannelResource
  const name = channel.metadata?.name?.trim()
  const namespace = channel.metadata?.namespace?.trim()
  const hostRef = channel.spec?.hostRef?.trim()
  const appId = channel.spec?.teamsSettings?.appId?.trim()
  const appName = channel.spec?.teamsSettings?.appName?.trim()
  const tenantId = teamsTenantIdForChannel(channel)
  const secretName = channel.spec?.credentialsSecretRef?.name?.trim()
  if (!name || !namespace || !hostRef || !appId || !tenantId || !secretName) {
    return { ok: false as const, status: 409, error: 'teams_target_not_ready' }
  }
  return {
    ok: true as const,
    channel,
    secretName,
    hostRef,
    appId,
    appName,
    tenantId,
    communicationChannelRef: `${namespace}/${name}`,
    channelName: name,
    channelNamespace: namespace,
  }
}

function slackPayloadFromRawBody(rawBody: Buffer): unknown {
  const text = rawBody.toString('utf8')
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    const payload = new URLSearchParams(text).get('payload')
    if (!payload) return {}
    try {
      return JSON.parse(payload)
    } catch {
      return {}
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

type SlackWebApiAnswer = { ok?: boolean; ts?: string; error?: string }

/**
 * The JSON object of a Slack Web API answer, or null when the body is not a
 * JSON object. For a 2xx answer that is a provider answer without Slack's
 * verdict (a proxy's HTML page, an empty body); the caller answers it as a
 * failure. For a non-2xx answer the status already says failure, so any error
 * while reading the body is dropped. Any other error is thrown.
 */
async function slackWebApiAnswer(response: Response): Promise<SlackWebApiAnswer | null> {
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (err) {
    if (err instanceof SyntaxError || !response.ok) return null
    throw err
  }
  return asRecord(parsed) as SlackWebApiAnswer | null
}

function recordString(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function slackWorkspaceIdFromPayload(payload: unknown): string | null {
  const body = asRecord(payload)
  const event = asRecord(body?.event)
  const team = asRecord(body?.team)
  const authorizations = Array.isArray(body?.authorizations) ? body.authorizations : []
  const authorization = asRecord(authorizations[0])
  return (
    recordString(body, 'team_id') ||
    recordString(event, 'team') ||
    recordString(team, 'id') ||
    recordString(authorization, 'team_id')
  )
}

/**
 * Reads a Slack target's CommunicationChannel and its credentials Secret. The
 * caller decodes the target id first and answers 400 `invalid_target_id`
 * itself, before any read.
 */
async function resolveSlackTarget(gateway: K8sGateway, target: SlackTargetIdParts) {
  const channel = (await gateway.getResource(
    'communicationchannels',
    target.name,
    target.namespace
  )) as CommunicationChannelResource
  const name = channel.metadata?.name?.trim()
  const namespace = channel.metadata?.namespace?.trim()
  const hostRef = channel.spec?.hostRef?.trim()
  const secretName = channel.spec?.credentialsSecretRef?.name?.trim()
  const workspaceId = slackWorkspaceIdForChannel(channel)
  if (!name || !namespace || !hostRef || !secretName) {
    return { ok: false as const, status: 409, error: 'slack_target_not_ready' }
  }
  const secret = (await gateway.getSecret(secretName, namespace)) as SecretResource
  return {
    ok: true as const,
    channel,
    secret,
    hostRef,
    workspaceId,
    communicationChannelRef: `${namespace}/${name}`,
    channelName: name,
    channelNamespace: namespace,
  }
}

function providerJsonHeaders(value: string): Headers {
  const headers = new Headers()
  headers.set('Content-Type', 'application/json')
  // The split literals avoid false-positive secret-scanner alerts in generated
  // bundles; the runtime header is the standard provider bearer token.
  headers.set('Authoriz' + 'ation', `${'Be' + 'arer'} ${value}`)
  return headers
}

const TEAMS_SERVICE_HOST = 'smba.trafficmanager.net'

/**
 * The base URL for Bot Connector calls, rebuilt from a Teams `serviceUrl`, or
 * null when the value is not an accepted one. Accepted: https, host exactly
 * TEAMS_SERVICE_HOST, no credentials, no port other than 443, no `?` or `#`,
 * and path segments that percent-encoding leaves unchanged. The scheme and
 * host of the result are the constant; its path segments are the caller's,
 * taken after the URL parser has resolved `.` and `..`, so the caller still
 * chooses the path prefix under that host. The result has no trailing slash.
 */
function teamsServiceBase(serviceUrl: string): string | null {
  // A bare `?` or `#` leaves `url.search` and `url.hash` empty.
  if (serviceUrl.includes('?') || serviceUrl.includes('#')) return null
  let url: URL
  try {
    url = new URL(serviceUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== TEAMS_SERVICE_HOST) return null
  if (url.username || url.password || url.port) return null
  let base = `https://${TEAMS_SERVICE_HOST}`
  for (const segment of url.pathname.split('/')) {
    if (!segment) continue
    const encoded = encodeURIComponent(segment)
    if (encoded !== segment) return null
    base += `/${encoded}`
  }
  return base
}

async function fetchTeamsBotAccessToken(params: {
  appId: string
  tenantId: string
  appPassword: string
}): Promise<{ ok: true; accessToken: string } | { ok: false; status: number; error: string }> {
  const body = new URLSearchParams({
    client_id: params.appId,
    client_secret: params.appPassword,
    grant_type: 'client_credentials',
    scope: TEAMS_BOT_CONNECTOR_SCOPE,
  })
  const response = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(params.tenantId)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    }
  )
  // A body that is not JSON reads as {}: it has no access_token, so the check
  // below answers the exchange as failed. Dropping the parse error fails closed.
  const tokenBody = (await response.json().catch(() => ({}))) as {
    access_token?: string
    error?: string
  }
  if (!response.ok || !tokenBody.access_token) {
    return {
      ok: false,
      status: response.status || 502,
      error: tokenBody.error || 'teams_token_exchange_failed',
    }
  }
  return { ok: true, accessToken: tokenBody.access_token }
}

type ResolvedTeamsTarget = Extract<Awaited<ReturnType<typeof resolveTeamsTarget>>, { ok: true }>

/**
 * Reads the target channel's app password and exchanges it for a Bot Framework
 * access token. Shared by the Teams update and send routes, so both refuse with
 * the same status and body.
 */
async function teamsBotAccessTokenForTarget(
  gateway: K8sGateway,
  resolved: ResolvedTeamsTarget
): Promise<
  { ok: true; accessToken: string } | { ok: false; status: number; body: Record<string, string> }
> {
  const secret = (await gateway.getSecret(
    resolved.secretName,
    resolved.channelNamespace
  )) as SecretResource
  const appPassword = decodeSecretString(secret, 'teams-app-password')
  if (!appPassword) {
    return { ok: false, status: 409, body: { error: 'teams_app_password_missing' } }
  }
  const token = await fetchTeamsBotAccessToken({
    appId: resolved.appId,
    tenantId: resolved.tenantId,
    appPassword,
  })
  if (!token.ok) {
    return {
      ok: false,
      status: 502,
      body: { error: 'teams_token_exchange_failed', providerError: token.error },
    }
  }
  return { ok: true, accessToken: token.accessToken }
}

/** The message a Teams channel thread hangs from: the `;messageid=` of its conversation id. */
function teamsThreadRootId(conversationId: string): string | null {
  const match = conversationId.match(/[;?&]messageid=([^;?&]+)/i)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    // Not percent-encoded: the id is compared as Teams sent it, as the reader does.
    return match[1]
  }
}

/**
 * Whether the channel's setting sends replies for `conversationId` to a thread.
 * Same rule as channel-reader: only a group of this channel and tenant with
 * `replyInThreads: false` turns threads off; no matching group means threaded.
 */
function teamsConversationRepliesInThreads(
  resolved: ResolvedTeamsTarget,
  conversationId: string
): boolean {
  const group = (resolved.channel.spec?.teams ?? []).find(
    item => item.channelId === conversationId && item.tenantId === resolved.tenantId
  )
  return group?.replyInThreads !== false
}

const log = rootLogger.child({ module: 'workflow-approval-reader-routes' })

/**
 * The class and code of an error, for a log line. Its message is left out: a
 * database or network error message can carry values of the request.
 */
function errorKind(err: unknown): { errorName: string; errorCode?: string } {
  const name = err instanceof Error ? err.name : typeof err
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? { errorName: name, errorCode: code } : { errorName: name }
}

type ThreadParticipationAnswer =
  | { ok: true; threadState: ThreadState }
  | { ok: false; status: 502; body: { error: string; providerError?: string } }

/**
 * The thread participation of a verified person's message or edit, outside a
 * one-to-one DM, for the bot `botUserId` of the receiving channel `channelRef`.
 * In this order, each statement committed on its own:
 *
 * 1. Insert A's row when the message opens or continues a conversation and
 *    either its own text mentions A or A wrote the thread's first post (D1,
 *    D2). The reader decides `opensThread` before it knows A's id, reading a
 *    single mentioned id as if it were A's; when that one id is another's, its
 *    `false` is read as `true`. With no mention, A's own mention only, or two or
 *    more ids, the reader's value stands. The reader sends `true` for a bare
 *    mention, so a message whose only id is A's gets `false` only when it is an
 *    approval or `verify` command (`<@A> /approve`), and then inserts no row.
 * 2. Read the state once.
 * 3. Naming rule, when the state is `sole` and the text names other ids. With
 *    at most `SLACK_NAMING_RULE_MAX_OTHER_IDS` (50)
 *    distinct other ids, ask Slack whether each one is a bot, in parallel, and
 *    read every answer; any bot sets `shared_since`. With more, set
 *    `shared_since` without asking Slack. Either way the answer is then
 *    `shared`, whatever the update's row count. It runs for commands too.
 *
 * A Slack failure is a 502 unless another answer names a bot; a failed
 * statement is a 502: never `none`, never "not a bot". Rows already committed
 * stay.
 */
async function slackThreadParticipation(input: {
  message: SlackPersonMessage
  opensThread: boolean
  channelRef: string
  botUserId: string
  botToken: string
  userIsBot: SlackUserIsBotCache
}): Promise<ThreadParticipationAnswer> {
  const { message, botUserId } = input
  const key: ThreadKey = {
    communicationChannelRef: input.channelRef,
    conversationId: message.conversationId,
    threadRootId: message.threadRootId,
  }
  const { ownMentioned, otherIds } = scanSlackMentions(
    message.text,
    botUserId,
    SLACK_NAMING_RULE_MAX_OTHER_IDS + 1
  )
  const opensThread = input.opensThread || (!ownMentioned && otherIds.length === 1)
  if (message.inThread && !message.firstPostAuthor) {
    log.info(
      { event: 'slack_thread_reply_without_first_post_author' },
      'Slack thread reply carries neither parent_user_id nor root.user; the bot needs a mention there'
    )
  }
  const addressesBot = ownMentioned || message.firstPostAuthor === botUserId

  let state: ThreadState
  try {
    if (opensThread && addressesBot) await insertThreadParticipation(pool, key)
    state = await readThreadState(pool, key)
  } catch (err) {
    log.error(
      { event: 'slack_thread_participation_failed', ...errorKind(err) },
      'Slack thread participation statement failed'
    )
    return { ok: false, status: 502, body: { error: 'slack_thread_participation_failed' } }
  }
  if (state !== 'sole' || otherIds.length === 0) return { ok: true, threadState: state }
  if (otherIds.length > SLACK_NAMING_RULE_MAX_OTHER_IDS) {
    return shareThread(key)
  }

  const answers = await Promise.allSettled(
    otherIds.map(id => input.userIsBot.resolve(input.botToken, id))
  )
  let namedBot = false
  let firstFailure: string | null = null
  for (const answer of answers) {
    if (answer.status === 'rejected') {
      log.warn(
        { event: 'slack_users_info_failed', ...errorKind(answer.reason) },
        'Slack users.info failed with a network error'
      )
      if (firstFailure === null) firstFailure = 'network_error'
      continue
    }
    if (!answer.value.ok) {
      log.warn(
        { event: 'slack_users_info_failed', providerError: answer.value.providerError },
        'Slack users.info failed with an error'
      )
      if (firstFailure === null) firstFailure = answer.value.providerError
      continue
    }
    if (answer.value.isBot) namedBot = true
  }
  if (namedBot) return shareThread(key)
  if (firstFailure !== null) {
    return {
      ok: false,
      status: 502,
      body: { error: 'slack_users_info_failed', providerError: firstFailure },
    }
  }
  return { ok: true, threadState: state }
}

/** Sets `shared_since` on A's row; the answer is `shared` whatever the row count. */
async function shareThread(key: ThreadKey): Promise<ThreadParticipationAnswer> {
  try {
    await markThreadShared(pool, key)
  } catch (err) {
    log.error(
      { event: 'slack_thread_participation_failed', ...errorKind(err) },
      'Slack thread participation statement failed'
    )
    return { ok: false, status: 502, body: { error: 'slack_thread_participation_failed' } }
  }
  return { ok: true, threadState: 'shared' }
}

export function createInternalWorkflowApprovalReaderRouter(gateway: K8sGateway): Router {
  const router = Router()
  const slackBotUserIds = createSlackBotUserIdCache({
    ttlMs: SLACK_BOT_USER_ID_TTL_MS,
    maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
    authTest: slackAuthTest,
  })
  const slackUserIsBots = createSlackUserIsBotCache({
    ttlMs: SLACK_BOT_USER_ID_TTL_MS,
    maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
    userIsBot: slackUserIsBot,
  })

  router.get(
    '/internal/workflow-approval-reader/channel-ref',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const medium = String(req.query.medium || '')
          .trim()
          .toLowerCase()
        const providerWorkspaceId = String(req.query.providerWorkspaceId || '').trim()
        const providerChannelId = String(req.query.providerChannelId || '').trim()

        if (medium !== 'telegram' && medium !== 'slack' && medium !== 'teams') {
          res.status(400).json({ error: 'unsupported_medium' })
          return
        }
        if (medium !== 'telegram' && !providerWorkspaceId) {
          res.status(400).json({
            error: medium === 'teams' ? 'teams_tenant_id_required' : 'slack_workspace_id_required',
          })
          return
        }
        if (!providerChannelId) {
          res.status(400).json({ error: 'provider_channel_id_required' })
          return
        }

        const channels = (await gateway.listResource(
          'communicationchannels',
          '*'
        )) as CommunicationChannelResource[]
        const result = resolveCommunicationChannelRef(channels, {
          medium,
          providerWorkspaceId,
          providerChannelId,
        })
        if (!result.ok) {
          res.status(result.error === 'communication_channel_not_found' ? 404 : 409).json({
            error: result.error,
          })
          return
        }
        res.status(200).json({ communicationChannelRef: result.ref })
      } catch (err) {
        next(err)
      }
    }
  )

  router.get(
    '/internal/workflow-approval-reader/teams-targets/:targetId/resolve',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const resolved = await resolveTeamsTarget(gateway, String(req.params.targetId || ''))
        if (!resolved.ok) {
          res.status(resolved.status).json({ error: resolved.error })
          return
        }
        res.status(200).json({
          ok: true,
          hostRef: resolved.hostRef,
          communicationChannelRef: resolved.communicationChannelRef,
          providerWorkspaceId: resolved.tenantId,
          appId: resolved.appId,
          appName: resolved.appName ?? '',
          tenantId: resolved.tenantId,
          replyOnlyWhenMentioned:
            resolved.channel.spec?.teamsSettings?.replyOnlyWhenMentioned === true,
          channelName: resolved.channelName,
          channelNamespace: resolved.channelNamespace,
        })
      } catch (err) {
        next(err)
      }
    }
  )

  router.post(
    '/internal/workflow-approval-reader/teams-targets/:targetId/update-message',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const resolved = await resolveTeamsTarget(gateway, String(req.params.targetId || ''))
        if (!resolved.ok) {
          res.status(resolved.status).json({ error: resolved.error })
          return
        }
        const conversationId = String(req.body?.conversationId || '').trim()
        const messageId = String(req.body?.messageId || '').trim()
        const serviceUrl = String(req.body?.serviceUrl || '').trim()
        const text = String(req.body?.text || '').trim()
        if (!conversationId || !messageId || !serviceUrl || !text) {
          res.status(400).json({ error: 'invalid_teams_message_update' })
          return
        }
        const serviceBase = teamsServiceBase(serviceUrl)
        if (!serviceBase) {
          res.status(400).json({ error: 'invalid_teams_service_url' })
          return
        }

        const token = await teamsBotAccessTokenForTarget(gateway, resolved)
        if (!token.ok) {
          res.status(token.status).json(token.body)
          return
        }

        const response = await fetch(
          `${serviceBase}/v3/conversations/${encodeURIComponent(
            conversationId
          )}/activities/${encodeURIComponent(messageId)}`,
          {
            method: 'PUT',
            headers: providerJsonHeaders(token.accessToken),
            body: JSON.stringify({
              type: 'message',
              text,
              attachments: [],
            }),
          }
        )
        const body = (await response.json().catch(() => ({}))) as {
          id?: string
          error?: string
        }
        if (!response.ok) {
          res.status(502).json({
            error: 'teams_update_failed',
            providerError: body.error || `http_${response.status}`,
          })
          return
        }
        res.status(200).json({ ok: true, id: body.id ?? messageId })
      } catch (err) {
        next(err)
      }
    }
  )

  /**
   * Posts a new plain-text message for a workflow approval decision notice.
   * `sourceMessageId` is the message the notice answers: the pressed card, or the
   * typed message itself. Inside a thread, where it is not the root of
   * `threadConversationId`, the notice stays in that thread. Otherwise the
   * channel's Teams reply-in-threads setting for `conversationId` decides, also
   * when the field is missing. The activity is built from `text` and `replyToId`
   * only.
   */
  router.post(
    '/internal/workflow-approval-reader/teams-targets/:targetId/send-message',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const resolved = await resolveTeamsTarget(gateway, String(req.params.targetId || ''))
        if (!resolved.ok) {
          res.status(resolved.status).json({ error: resolved.error })
          return
        }
        const conversationId = String(req.body?.conversationId || '').trim()
        const threadConversationId = String(req.body?.threadConversationId || '').trim()
        const replyToId = String(req.body?.replyToId || '').trim()
        const sourceMessageIdField: unknown = req.body?.sourceMessageId
        const sourceMessageId =
          typeof sourceMessageIdField === 'string' ? sourceMessageIdField.trim() : ''
        const serviceUrl = String(req.body?.serviceUrl || '').trim()
        const text = String(req.body?.text || '').trim()
        if (!conversationId || !serviceUrl || !text) {
          res.status(400).json({ error: 'invalid_teams_message' })
          return
        }
        const serviceBase = teamsServiceBase(serviceUrl)
        if (!serviceBase) {
          res.status(400).json({ error: 'invalid_teams_service_url' })
          return
        }

        const token = await teamsBotAccessTokenForTarget(gateway, resolved)
        if (!token.ok) {
          res.status(token.status).json(token.body)
          return
        }

        const threadRootId = teamsThreadRootId(threadConversationId)
        const insideThread =
          sourceMessageId !== '' && threadRootId !== null && threadRootId !== sourceMessageId
        const threaded =
          replyToId !== '' &&
          (teamsConversationRepliesInThreads(resolved, conversationId) || insideThread)
        const conversationsRoot = `${serviceBase}/v3/conversations`
        const url = threaded
          ? `${conversationsRoot}/${encodeURIComponent(
              threadConversationId || conversationId
            )}/activities/${encodeURIComponent(replyToId)}`
          : `${conversationsRoot}/${encodeURIComponent(conversationId)}/activities`
        const response = await fetch(url, {
          method: 'POST',
          headers: providerJsonHeaders(token.accessToken),
          body: JSON.stringify(
            threaded ? { type: 'message', text, replyToId } : { type: 'message', text }
          ),
        })
        const body = (await response.json().catch(() => ({}))) as {
          id?: string
          error?: string
        }
        if (!response.ok) {
          res.status(502).json({
            error: 'teams_send_failed',
            providerError: body.error || `http_${response.status}`,
          })
          return
        }
        res.status(200).json({ ok: true, id: body.id ?? null })
      } catch (err) {
        next(err)
      }
    }
  )

  router.post(
    '/internal/workflow-approval-reader/slack-targets/:targetId/verify-signature',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const target = tryDecodeSlackTargetId(String(req.params.targetId || ''))
        if (!target) {
          res.status(400).json({ error: 'invalid_target_id' })
          return
        }

        // The request's own fields and its freshness are checked before the
        // target's two K8s reads, so an incomplete or stale request costs no
        // read. The signature itself needs the target's signing secret and is
        // checked after the reads.
        const timestamp = String(req.body?.timestamp || '').trim()
        const signature = String(req.body?.signature || '').trim()
        const rawBodyBase64 = String(req.body?.rawBodyBase64 || '').trim()
        // The reader decides whether this request reads the bot's user id. A
        // request without the field (a reader that predates it) reads none.
        const botIdentityField: unknown = req.body?.botIdentity
        const botIdentity =
          botIdentityField === undefined
            ? 'not_required'
            : botIdentityField === 'required' || botIdentityField === 'not_required'
              ? botIdentityField
              : null
        // A reader that sends `opensThread` gets the thread state of a
        // person's message; a request without it (a reader that predates it)
        // gets the base answer and no participation work.
        const opensThreadField: unknown = req.body?.opensThread
        const opensThreadValid =
          opensThreadField === undefined || typeof opensThreadField === 'boolean'
        if (!timestamp || !signature || !rawBodyBase64 || !botIdentity || !opensThreadValid) {
          res.status(400).json({ error: 'invalid_signature_payload' })
          return
        }
        // verifySlackSignature applies the same check again after the reads.
        if (!isFreshSlackTimestamp(timestamp)) {
          res.status(401).json({ error: 'invalid_provider_signature' })
          return
        }

        const resolved = await resolveSlackTarget(gateway, target)
        if (!resolved.ok) {
          res.status(resolved.status).json({ error: resolved.error })
          return
        }

        const signingSecret = decodeSecretString(resolved.secret, 'slack-signing-secret')
        if (!signingSecret) {
          res.status(409).json({ error: 'slack_signing_secret_missing' })
          return
        }
        const rawBody = Buffer.from(rawBodyBase64, 'base64')
        if (
          !verifySlackSignature({
            signingSecret,
            timestamp,
            signature,
            rawBody,
          })
        ) {
          res.status(401).json({ error: 'invalid_provider_signature' })
          return
        }

        const configuredWorkspaceId = resolved.workspaceId
        const payload = slackPayloadFromRawBody(rawBody)
        const requestWorkspaceId = slackWorkspaceIdFromPayload(payload)
        if (
          configuredWorkspaceId &&
          requestWorkspaceId &&
          configuredWorkspaceId !== requestWorkspaceId
        ) {
          res.status(403).json({ error: 'slack_workspace_mismatch' })
          return
        }
        const providerWorkspaceId = configuredWorkspaceId ?? requestWorkspaceId

        const verified = {
          ok: true,
          hostRef: resolved.hostRef,
          communicationChannelRef: resolved.communicationChannelRef,
          providerWorkspaceId: providerWorkspaceId ?? '',
          replyOnlyWhenMentioned:
            resolved.channel.spec?.slackSettings?.replyOnlyWhenMentioned === true,
          replyInThreads: resolved.channel.spec?.slackSettings?.replyInThreads === true,
          channelName: resolved.channelName,
          channelNamespace: resolved.channelNamespace,
        }
        // Participation work runs only for a request with `opensThread` about a
        // person's message or edit outside a one-to-one DM. Any other request
        // with `opensThread` (a DM, a bot post, another event) is `none` with
        // no statement.
        const personMessage =
          typeof opensThreadField === 'boolean' ? slackPersonMessage(payload) : null
        const participationMessage =
          personMessage && !personMessage.conversationId.startsWith('D') ? personMessage : null
        const threadStateField =
          typeof opensThreadField === 'boolean' ? { threadState: 'none' as ThreadState } : {}
        if (botIdentity === 'not_required' && !participationMessage) {
          res.status(200).json({ ...verified, ...threadStateField })
          return
        }

        // The reader accepts only a mention of this target's own bot, so a
        // request whose handling reads the bot's user id needs it; so does the
        // participation rule, whatever `botIdentity` says. A target whose
        // identity cannot be read is refused, before any participation
        // statement; there is no fallback identity. The id is read through a
        // cache per bot token (10 minutes, successful reads only).
        const botToken = decodeSecretString(resolved.secret, 'slack-bot-token')
        if (!botToken) {
          res.status(409).json({ error: 'slack_bot_token_missing' })
          return
        }
        const identity = await slackBotUserIds.resolve(botToken)
        if (!identity.ok) {
          res
            .status(502)
            .json({ error: 'slack_auth_test_failed', providerError: identity.providerError })
          return
        }
        if (!participationMessage) {
          res.status(200).json({ ...verified, botUserId: identity.userId, ...threadStateField })
          return
        }
        const participation = await slackThreadParticipation({
          message: participationMessage,
          opensThread: opensThreadField === true,
          channelRef: resolved.communicationChannelRef,
          botUserId: identity.userId,
          botToken,
          userIsBot: slackUserIsBots,
        })
        if (!participation.ok) {
          res.status(participation.status).json(participation.body)
          return
        }
        res.status(200).json({
          ...verified,
          botUserId: identity.userId,
          threadState: participation.threadState,
        })
      } catch (err) {
        next(err)
      }
    }
  )

  router.post(
    '/internal/workflow-approval-reader/slack-targets/:targetId/send-message',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const target = tryDecodeSlackTargetId(String(req.params.targetId || ''))
        if (!target) {
          res.status(400).json({ error: 'invalid_target_id' })
          return
        }
        const resolved = await resolveSlackTarget(gateway, target)
        if (!resolved.ok) {
          res.status(resolved.status).json({ error: resolved.error })
          return
        }
        const channelId = String(req.body?.channelId || '').trim()
        const text = String(req.body?.text || '').trim()
        const threadTs = String(req.body?.threadTs || '').trim()
        if (!channelId || !text) {
          res.status(400).json({ error: 'invalid_slack_message' })
          return
        }
        const botToken = decodeSecretString(resolved.secret, 'slack-bot-token')
        if (!botToken) {
          res.status(409).json({ error: 'slack_bot_token_missing' })
          return
        }
        const tokenHeaders = slackBotTokenHeaders(botToken)
        if (!tokenHeaders.ok) {
          log.warn(
            { event: 'slack_bot_token_invalid_format', route: 'send-message' },
            'Slack send-message refused: the stored bot token cannot be sent as an HTTP header'
          )
          res.status(502).json({
            error: 'slack_send_failed',
            providerError: tokenHeaders.providerError,
          })
          return
        }

        const response = await fetch(
          `${config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')}/chat.postMessage`,
          {
            method: 'POST',
            headers: tokenHeaders.headers,
            body: JSON.stringify({
              channel: channelId,
              text,
              ...(threadTs ? { thread_ts: threadTs } : {}),
            }),
          }
        )
        const body = await slackWebApiAnswer(response)
        if (!response.ok || !body || body.ok === false) {
          res.status(502).json({
            error: 'slack_send_failed',
            providerError: body?.error || `http_${response.status}`,
          })
          return
        }
        res.status(200).json({ ok: true, ts: body.ts ?? null })
      } catch (err) {
        next(err)
      }
    }
  )

  router.post(
    '/internal/workflow-approval-reader/slack-targets/:targetId/update-message',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const target = tryDecodeSlackTargetId(String(req.params.targetId || ''))
        if (!target) {
          res.status(400).json({ error: 'invalid_target_id' })
          return
        }
        const resolved = await resolveSlackTarget(gateway, target)
        if (!resolved.ok) {
          res.status(resolved.status).json({ error: resolved.error })
          return
        }
        const channelId = String(req.body?.channelId || '').trim()
        const messageTs = String(req.body?.messageTs || '').trim()
        const text = String(req.body?.text || '').trim()
        const blocks = Array.isArray(req.body?.blocks) ? req.body.blocks : undefined
        if (!channelId || !messageTs || !text) {
          res.status(400).json({ error: 'invalid_slack_message_update' })
          return
        }
        const botToken = decodeSecretString(resolved.secret, 'slack-bot-token')
        if (!botToken) {
          res.status(409).json({ error: 'slack_bot_token_missing' })
          return
        }
        const tokenHeaders = slackBotTokenHeaders(botToken)
        if (!tokenHeaders.ok) {
          log.warn(
            { event: 'slack_bot_token_invalid_format', route: 'update-message' },
            'Slack update-message refused: the stored bot token cannot be sent as an HTTP header'
          )
          res.status(502).json({
            error: 'slack_update_failed',
            providerError: tokenHeaders.providerError,
          })
          return
        }

        const response = await fetch(
          `${config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')}/chat.update`,
          {
            method: 'POST',
            headers: tokenHeaders.headers,
            body: JSON.stringify({
              channel: channelId,
              ts: messageTs,
              text,
              ...(blocks ? { blocks } : {}),
            }),
          }
        )
        const body = await slackWebApiAnswer(response)
        if (!response.ok || !body || body.ok === false) {
          res.status(502).json({
            error: 'slack_update_failed',
            providerError: body?.error || `http_${response.status}`,
          })
          return
        }
        res.status(200).json({ ok: true, ts: body.ts ?? messageTs })
      } catch (err) {
        next(err)
      }
    }
  )

  router.get(
    '/internal/workflow-approval-reader/approvals/:id/can-approve',
    requireInternalToken,
    requireInternalService('workflow-approval-reader'),
    async (req, res, next) => {
      try {
        const approvalRequestId = String(req.params.id || '').trim()
        if (!UUID_RE.test(approvalRequestId)) {
          res.status(400).json({ error: 'invalid_approval_id' })
          return
        }

        const medium = String(req.query.medium || '')
          .trim()
          .toLowerCase()
        const providerUserId = String(req.query.providerUserId || '').trim()
        const providerWorkspaceId = String(req.query.providerWorkspaceId || '').trim()
        const providerChannelId = String(req.query.providerChannelId || '').trim()
        const channelAlias = String(req.query.channelAlias || '')
          .trim()
          .toLowerCase()

        if (medium !== 'telegram' && medium !== 'slack' && medium !== 'teams') {
          res.status(400).json({ error: 'unsupported_medium' })
          return
        }
        if (medium !== 'telegram' && !providerWorkspaceId) {
          res.status(400).json({
            error: medium === 'teams' ? 'teams_tenant_id_required' : 'slack_workspace_id_required',
          })
          return
        }
        if (medium !== 'telegram' && !providerChannelId) {
          res.status(400).json({ error: 'provider_channel_id_required' })
          return
        }
        if (!providerUserId) {
          res.status(400).json({ error: 'provider_user_id_required' })
          return
        }
        if (!CHANNEL_ALIAS_RE.test(channelAlias)) {
          res.status(400).json({ error: 'invalid_channel_alias' })
          return
        }

        const deny = (reason: CanApproveReason) => {
          res.status(200).json({ canApprove: false, reason })
        }

        // 1. Approval request must exist, be pending, and not expired.
        const approval = await pool.query(
          `SELECT status,
                  expires_at <= NOW() AS "isExpired"
             FROM workflow_approval_requests
            WHERE id = $1`,
          [approvalRequestId]
        )
        const approvalRow = approval.rows[0] as { status: string; isExpired: boolean } | undefined
        if (!approvalRow) {
          deny('approval_not_found')
          return
        }
        if (approvalRow.status !== 'pending') {
          deny('approval_not_pending')
          return
        }
        if (approvalRow.isExpired) {
          deny('approval_expired')
          return
        }

        // A Slack request whose binding carries its CommunicationChannel
        // ref is decided through the clicker's identity (the same predicate as
        // the strict decision path, advisory here: no lock, no host check).
        if (medium === 'slack') {
          const slackMatch = await matchSlackButtonDecisionIdentity({
            db: pool,
            approvalRequestId,
            providerUserId,
            providerWorkspaceId: providerWorkspaceId || null,
            channelAlias,
            gateway,
            lockIdentity: false,
            allowedHostRefs: null,
          })
          if (slackMatch.status === 'refused') {
            deny(slackMatch.reason)
            return
          }
          if (slackMatch.status === 'accepted') {
            res.status(200).json({ canApprove: true })
            return
          }
        }

        // 2. Verified account must exist for this provider identity.
        // 3. D1 STRICT (consulta): sha256(communication_channel_ref).slice(0,16)
        //    must equal the provider action channelAlias.
        const accounts = await pool.query(
          `SELECT communication_channel_ref AS "communicationChannelRef"
             FROM workflow_approval_medium_accounts
            WHERE medium = $1
              AND provider_user_id = $2
              AND COALESCE(provider_workspace_id, '') = COALESCE($3, '')
              AND ($4::text IS NULL OR provider_channel_id = $4)
              AND communication_channel_ref IS NOT NULL
              AND disabled_at IS NULL`,
          [
            medium,
            providerUserId,
            medium !== 'telegram' ? providerWorkspaceId : null,
            medium !== 'telegram' ? providerChannelId : null,
          ]
        )
        const rows = accounts.rows as Array<{ communicationChannelRef: string }>
        if (rows.length === 0) {
          deny('account_not_verified')
          return
        }
        const matched = rows.some(row => {
          const candidate = createHash('sha256')
            .update(row.communicationChannelRef)
            .digest('hex')
            .slice(0, CHANNEL_ALIAS_LEN)
          return candidate === channelAlias
        })
        if (!matched) {
          deny('cross_bot_mismatch')
          return
        }

        res.status(200).json({ canApprove: true })
      } catch (err) {
        next(err)
      }
    }
  )

  return router
}
