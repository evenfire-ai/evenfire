import type { ReaderConfig } from './config.js'
import type { TeamsSenderIdentity } from './decisionHandler.js'
import { fetchAndReadWithTimeout, fetchWithTimeout, timeoutErrorName } from './httpTimeout.js'
import { readerLogger } from './logger.js'

const log = readerLogger.child({ module: 'control-api-client' })

/** The `outcome` of a `slack_verify_duration` record. */
type SlackVerifyOutcome = 'ok' | 'refused_target' | 'refused' | 'deadline' | 'timeout' | 'error'

export type CanApproveResult = {
  canApprove: boolean
  reason?: string
}

export type ChannelRefResult =
  | { ok: true; communicationChannelRef: string }
  | { ok: false; error: string }

/**
 * Whether control-api must read the target bot's Slack user id for this request.
 * Only a payload that the reader matches against the bot's mentions needs it.
 */
export type SlackBotIdentityRequest = 'required' | 'not_required'

/**
 * The receiving bot's state in the message's thread, as control-api reads it from the
 * thread participation table: `none` (no row), `sole` (its row, no sharing), `shared`.
 */
export type ThreadState = 'none' | 'sole' | 'shared'
export type SlackThreadState = ThreadState
const THREAD_STATES: ReadonlySet<string> = new Set(['none', 'sole', 'shared'])

function isThreadState(value: unknown): value is ThreadState {
  return typeof value === 'string' && THREAD_STATES.has(value)
}

/**
 * The verified target. `botUserId` is the target bot's Slack user id, the id inside
 * its `<@…>` mentions: a string when the request asked for it (`required`), `null`
 * when it did not (`not_required`). `threadState` is the bot's state in the message's
 * thread: present when the request sent `opensThread` (every `required` request), `null`
 * otherwise. For a top-level message the state is the one of the thread that message
 * starts (its own `ts` is the root), so it can be `sole`; the reader never admits a
 * top-level message by its thread state. The stored `replyOnlyWhenMentioned` that
 * control-api still sends is not read.
 */
export type SlackTargetVerificationResult<
  BotUserId extends string | null = string | null,
  ThreadState extends SlackThreadState | null = SlackThreadState | null,
> =
  | {
      ok: true
      hostRef: string
      communicationChannelRef: string
      providerWorkspaceId: string
      replyInThreads?: boolean
      channelName: string
      channelNamespace: string
      botUserId: BotUserId
      threadState: ThreadState
    }
  | { ok: false; status?: number; error: string }

export type TeamsTargetResolveResult =
  | {
      ok: true
      hostRef: string
      communicationChannelRef: string
      providerWorkspaceId: string
      appId: string
      appName?: string
      tenantId: string
      channelName: string
      channelNamespace: string
    }
  | { ok: false; status?: number; error: string }

export type SlackTargetMessageResult =
  | { ok: true; ts?: string | null }
  | { ok: false; status?: number; error: string }
export type TeamsTargetMessageResult =
  | { ok: true; id?: string | null }
  | { ok: false; status?: number; error: string }

type SlackBlock = Record<string, unknown>

/**
 * Figure D consulta (spec §10.3, diagram step 6): the reader asks control-api
 * whether (providerUserId, channelAlias) may approve the given request, BEFORE
 * forwarding the decision to the recipe mcp-host. This is a read-only
 * validation — it never records the decision. The authoritative barrier is the
 * D1 STRICT filter applied again at transmission time.
 *
 * Returns `null` when the consulta endpoint is not configured (no token/baseUrl
 * in the reader config). Callers treat null as "skip consulta, forward to
 * mcp-host" — transmission-time D1 STRICT remains the safety net.
 *
 * On any failure (non-2xx, timeout, network) the result is fail-safe:
 * `{ canApprove: false, reason: '...' }`. Better to not forward than to forward
 * without validation; the user can retry once control-api recovers.
 */
export async function canApprove(
  cfg: ReaderConfig,
  params: {
    approvalRequestId: string
    medium: string
    providerUserId: string
    providerDirectoryUserId?: string | null
    providerWorkspaceId?: string | null
    providerChannelId?: string | null
    channelAlias: string
  }
): Promise<CanApproveResult | null> {
  if (!cfg.controlApiBaseUrl || !cfg.controlApiToken) {
    return null
  }
  const base = cfg.controlApiBaseUrl.replace(/\/+$/, '')
  const url = new URL(
    `/api/v1/internal/workflow-approval-reader/approvals/${encodeURIComponent(params.approvalRequestId)}/can-approve`,
    base
  )
  url.searchParams.set('medium', params.medium)
  url.searchParams.set('providerUserId', params.providerUserId)
  if (params.providerDirectoryUserId)
    url.searchParams.set('providerDirectoryUserId', params.providerDirectoryUserId)
  if (params.providerWorkspaceId)
    url.searchParams.set('providerWorkspaceId', params.providerWorkspaceId)
  if (params.providerChannelId) url.searchParams.set('providerChannelId', params.providerChannelId)
  url.searchParams.set('channelAlias', params.channelAlias)

  let response: Response
  try {
    response = await fetchWithTimeout(
      url.toString(),
      {
        method: 'GET',
        headers: {
          'x-service-token': 'workflow-approval-reader',
          Authorization: `Bearer ${cfg.controlApiToken}`,
        },
      },
      cfg.controlApiTimeoutMs
    )
  } catch (err) {
    log.error('control-api can-approve consulta error', {
      error: timeoutErrorName(err),
      approvalRequestId: params.approvalRequestId,
    })
    return { canApprove: false, reason: 'consulta_error' }
  }

  // An unparseable body reads as {}: canApprove is then not true, so the consulta refuses.
  const body = (await response.json().catch(() => ({}))) as Partial<CanApproveResult>
  if (!response.ok) {
    log.warn('control-api can-approve consulta non-2xx', {
      status: response.status,
      approvalRequestId: params.approvalRequestId,
    })
    return { canApprove: false, reason: 'consulta_failed' }
  }
  return {
    canApprove: body.canApprove === true,
    ...(body.reason ? { reason: body.reason } : {}),
  }
}

export async function resolveCommunicationChannelRef(
  cfg: ReaderConfig,
  params: {
    medium: string
    providerWorkspaceId?: string | null
    providerChannelId?: string | null
  }
): Promise<ChannelRefResult | null> {
  if (!cfg.controlApiBaseUrl || !cfg.controlApiToken) return null
  const base = cfg.controlApiBaseUrl.replace(/\/+$/, '')
  const url = new URL('/api/v1/internal/workflow-approval-reader/channel-ref', base)
  url.searchParams.set('medium', params.medium)
  if (params.providerWorkspaceId)
    url.searchParams.set('providerWorkspaceId', params.providerWorkspaceId)
  if (params.providerChannelId) url.searchParams.set('providerChannelId', params.providerChannelId)

  let response: Response
  try {
    response = await fetchWithTimeout(
      url.toString(),
      {
        method: 'GET',
        headers: {
          'x-service-token': 'workflow-approval-reader',
          Authorization: `Bearer ${cfg.controlApiToken}`,
        },
      },
      cfg.controlApiTimeoutMs
    )
  } catch (err) {
    log.error('control-api channel-ref resolve error', {
      error: timeoutErrorName(err),
      medium: params.medium,
    })
    return { ok: false, error: 'channel_ref_resolve_error' }
  }

  // An unparseable body reads as {}: it has no communicationChannelRef, so the resolve fails.
  const body = (await response.json().catch(() => ({}))) as {
    communicationChannelRef?: string
    error?: string
  }
  if (!response.ok) {
    log.warn('control-api channel-ref resolve non-2xx', {
      status: response.status,
      medium: params.medium,
      error: body.error,
    })
    return { ok: false, error: body.error ?? 'channel_ref_resolve_failed' }
  }
  const ref = body.communicationChannelRef?.trim()
  return ref
    ? { ok: true, communicationChannelRef: ref }
    : { ok: false, error: 'channel_ref_missing' }
}

type SlackTargetVerificationParams = {
  targetId: string
  timestamp: string
  signature: string
  rawBody: Buffer
  botIdentity: SlackBotIdentityRequest
  /**
   * Whether the message opens or continues a conversation (false for an inline approval
   * command and a `verify` command; true for a message that is only a mention). Sent with
   * every `required` request, never with a `not_required` one.
   */
  opensThread?: boolean
  /**
   * The longest the verification may take, response body read included. A value of 0
   * or less sends no request and returns the timeout result.
   */
  waitMs: number
}

/**
 * Asks control-api to check a Slack request's signature against the target's signing
 * secret. `botIdentity` is sent in the body: with `required` control-api also reads the
 * bot's user id and the result carries it; with `not_required` it does not, and the
 * result carries `botUserId: null`. A `required` request also sends `opensThread`, and
 * the answer must carry `threadState`: without a known one the result is 502
 * `slack_thread_state_missing`, never `none`.
 */
export function verifySlackTargetSignature(
  cfg: ReaderConfig,
  params: SlackTargetVerificationParams & { botIdentity: 'required'; opensThread: boolean }
): Promise<SlackTargetVerificationResult<string, SlackThreadState>>
export function verifySlackTargetSignature(
  cfg: ReaderConfig,
  params: SlackTargetVerificationParams & { botIdentity: 'not_required'; opensThread?: undefined }
): Promise<SlackTargetVerificationResult<null, null>>
export async function verifySlackTargetSignature(
  cfg: ReaderConfig,
  params: SlackTargetVerificationParams
): Promise<SlackTargetVerificationResult> {
  if (!cfg.controlApiBaseUrl || !cfg.controlApiToken) {
    return { ok: false, status: 503, error: 'control_api_not_configured' }
  }
  // P-504: one duration record per verify call that passed the configured check. The
  // `finally` covers the URL build, so a throw there is recorded with `outcome: error`.
  const startedAt = Date.now()
  let outcome: SlackVerifyOutcome = 'error'
  let refusal: { status: number; error?: string } | null = null
  try {
    const base = cfg.controlApiBaseUrl.replace(/\/+$/, '')
    const url = new URL(
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(params.targetId)}/verify-signature`,
      base
    )

    if (params.waitMs <= 0) {
      log.error('control-api slack target signature verify error', {
        error: 'slack_ack_deadline',
        targetId: params.targetId,
      })
      outcome = 'deadline'
      return { ok: false, status: 504, error: 'slack_target_verify_error' }
    }

    type VerifyBody = Partial<Extract<SlackTargetVerificationResult, { ok: true }>> & {
      error?: string
      providerError?: string
    }
    let response: Response
    let body: VerifyBody
    try {
      ;({ response, body } = await fetchAndReadWithTimeout(
        url.toString(),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-service-token': 'workflow-approval-reader',
            Authorization: `Bearer ${cfg.controlApiToken}`,
          },
          body: JSON.stringify({
            timestamp: params.timestamp,
            signature: params.signature,
            rawBodyBase64: params.rawBody.toString('base64'),
            botIdentity: params.botIdentity,
            ...(params.opensThread !== undefined ? { opensThread: params.opensThread } : {}),
          }),
        },
        params.waitMs,
        async (received, signal) => ({
          response: received,
          // A body that is not JSON reads as empty, as before; an abort of the body read
          // is the timeout and reaches the catch below.
          body: (await received.json().catch(err => {
            if (signal.aborted) throw err
            return {}
          })) as VerifyBody,
        })
      ))
    } catch (err) {
      if (timeoutErrorName(err) === 'AbortError') outcome = 'timeout'
      log.error('control-api slack target signature verify error', {
        error: timeoutErrorName(err),
        targetId: params.targetId,
      })
      return { ok: false, status: 504, error: 'slack_target_verify_error' }
    }
    if (!response.ok || body.ok !== true) {
      log.warn('control-api slack target signature verify non-2xx', {
        status: response.status,
        targetId: params.targetId,
        error: body.error,
        providerError: body.providerError,
      })
      outcome = 'refused'
      refusal = { status: response.status }
      return {
        ok: false,
        status: response.status,
        error: body.error ?? 'slack_target_verify_failed',
      }
    }

    const target = {
      hostRef: readString(body.hostRef),
      communicationChannelRef: readString(body.communicationChannelRef),
      providerWorkspaceId: readString(body.providerWorkspaceId),
      replyInThreads: body.replyInThreads === true,
      channelName: readString(body.channelName),
      channelNamespace: readString(body.channelNamespace),
    }
    // Checked before the identity request is looked at, so every Slack payload needs them.
    const incomplete = refuseIncompleteTarget(
      'control-api slack target signature verify',
      params.targetId,
      {
        hostRef: target.hostRef,
        communicationChannelRef: target.communicationChannelRef,
      }
    )
    if (incomplete) {
      outcome = 'refused_target'
      refusal = { status: incomplete.status, error: incomplete.error }
      return incomplete
    }

    // A request that did not ask for the identity does not read one, whatever the body holds.
    if (params.botIdentity === 'not_required') {
      outcome = 'ok'
      return { ok: true, ...target, botUserId: null, threadState: null }
    }

    // The mention checks compare against this id. Without it the reader cannot tell
    // which mentions address this target, so it refuses instead of guessing.
    const botUserId = typeof body.botUserId === 'string' ? body.botUserId.trim() : ''
    if (!botUserId) {
      log.error('control-api slack target signature verify returned no bot user id', {
        targetId: params.targetId,
      })
      outcome = 'refused_target'
      refusal = { status: 502, error: 'slack_bot_user_id_missing' }
      return { ok: false, status: 502, error: 'slack_bot_user_id_missing' }
    }

    // The gate reads the thread state for every message it sent `opensThread` for. A
    // control-api that does not answer it (one older than the reader) or answers an
    // unknown value is refused: reading it as `none` would drop messages silently.
    let threadState: SlackThreadState | null = null
    if (params.opensThread !== undefined) {
      const answered = body.threadState
      if (!isThreadState(answered)) {
        log.error('control-api slack target signature verify returned no thread state', {
          targetId: params.targetId,
        })
        outcome = 'refused_target'
        refusal = { status: 502, error: 'slack_thread_state_missing' }
        return { ok: false, status: 502, error: 'slack_thread_state_missing' }
      }
      threadState = answered
    }

    outcome = 'ok'
    return { ok: true, ...target, botUserId, threadState }
  } finally {
    log.info('slack_verify_duration', {
      targetId: params.targetId,
      botIdentity: params.botIdentity,
      outcome,
      durationMs: Date.now() - startedAt,
      waitMs: params.waitMs,
      ...refusal,
    })
  }
}

export async function resolveTeamsTarget(
  cfg: ReaderConfig,
  params: {
    targetId: string
  }
): Promise<TeamsTargetResolveResult> {
  if (!cfg.controlApiBaseUrl || !cfg.controlApiToken) {
    return { ok: false, status: 503, error: 'control_api_not_configured' }
  }
  const base = cfg.controlApiBaseUrl.replace(/\/+$/, '')
  const url = new URL(
    `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(params.targetId)}/resolve`,
    base
  )

  let response: Response
  try {
    response = await fetchWithTimeout(
      url.toString(),
      {
        method: 'GET',
        headers: {
          'x-service-token': 'workflow-approval-reader',
          Authorization: `Bearer ${cfg.controlApiToken}`,
        },
      },
      cfg.controlApiTimeoutMs
    )
  } catch (err) {
    log.error('control-api teams target resolve error', {
      error: timeoutErrorName(err),
      targetId: params.targetId,
    })
    return { ok: false, status: 504, error: 'teams_target_resolve_error' }
  }

  // An unparseable body reads as {}: ok is then not true, so the request is refused below (the log line says non-2xx for a 2xx without ok too).
  const body = (await response.json().catch(() => ({}))) as Partial<
    Extract<TeamsTargetResolveResult, { ok: true }>
  > & { error?: string }
  if (!response.ok || body.ok !== true) {
    log.warn('control-api teams target resolve non-2xx', {
      status: response.status,
      targetId: params.targetId,
      error: body.error,
    })
    return {
      ok: false,
      status: response.status,
      error: body.error ?? 'teams_target_resolve_failed',
    }
  }

  const target = {
    hostRef: readString(body.hostRef),
    communicationChannelRef: readString(body.communicationChannelRef),
    providerWorkspaceId: readString(body.providerWorkspaceId),
    appId: readString(body.appId),
    appName: readString(body.appName),
    tenantId: readString(body.tenantId),
    channelName: readString(body.channelName),
    channelNamespace: readString(body.channelNamespace),
  }
  // `appId` is not checked here. control-api answers an empty one with `409 teams_target_not_ready`;
  // a 200 without one is refused by this package's handler with `409 teams_app_id_missing`.
  const incomplete = refuseIncompleteTarget('control-api teams target resolve', params.targetId, {
    hostRef: target.hostRef,
    communicationChannelRef: target.communicationChannelRef,
    providerWorkspaceId: target.providerWorkspaceId,
  })
  if (incomplete) return incomplete

  return { ok: true, ...target }
}

export type TeamsThreadParticipationResult =
  | { ok: true; threadState: ThreadState }
  | { ok: false; error: string }

/**
 * Tells control-api whom a channel message names and who sent it, and reads the bot's
 * state in its thread.
 * `waitMs` is what is left of the request's own time; the exchange, its body included,
 * takes no longer than that or `controlApiTimeoutMs`. A value of 0 or less sends no
 * request. A refusal, a timeout and an answer without a known `threadState` are failures,
 * never `none`. Each failure is logged here, once, without any id of the message or its
 * sender.
 */
export async function recordTeamsThreadParticipation(
  cfg: ReaderConfig,
  params: {
    targetId: string
    channelId: string
    rootId: string
    teamGroupId: string | null
    namesThisBot: boolean
    namesAnotherBot: boolean
    opensThread: boolean
    sender: TeamsSenderIdentity
    waitMs: number
  }
): Promise<TeamsThreadParticipationResult> {
  const failure = (error: string, status?: number): { ok: false; error: string } => {
    log.error('control-api teams thread participation failed', {
      targetId: params.targetId,
      error,
      ...(status === undefined ? {} : { status }),
    })
    return { ok: false, error }
  }
  if (!cfg.controlApiBaseUrl || !cfg.controlApiToken) return failure('control_api_not_configured')
  const timeoutMs = Math.min(cfg.controlApiTimeoutMs, params.waitMs)
  if (timeoutMs <= 0) return failure('teams_thread_state_deadline')
  const url = new URL(
    `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(params.targetId)}/thread-participation`,
    cfg.controlApiBaseUrl.replace(/\/+$/, '')
  )
  try {
    return await fetchAndReadWithTimeout<TeamsThreadParticipationResult>(
      url.toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-service-token': 'workflow-approval-reader',
          Authorization: `Bearer ${cfg.controlApiToken}`,
        },
        body: JSON.stringify({
          channelId: params.channelId,
          rootId: params.rootId,
          teamGroupId: params.teamGroupId,
          namesThisBot: params.namesThisBot,
          namesAnotherBot: params.namesAnotherBot,
          opensThread: params.opensThread,
          sender: params.sender,
        }),
      },
      timeoutMs,
      async (response, signal) => {
        // A body that is not JSON reads as empty, so it has no thread state and fails
        // below; an abort of the body read is the timeout and reaches the catch.
        const body = (await response.json().catch(err => {
          if (signal.aborted) throw err
          return {}
        })) as { threadState?: unknown; error?: unknown } | null
        if (!response.ok) {
          return failure(
            readString(body?.error) || 'teams_thread_participation_refused',
            response.status
          )
        }
        const threadState = body?.threadState
        if (!isThreadState(threadState)) {
          return failure('teams_thread_state_missing', response.status)
        }
        return { ok: true, threadState }
      }
    )
  } catch (err) {
    return failure(timeoutErrorName(err))
  }
}

/** A response field as a trimmed string; anything that is not a string reads as empty. */
function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Refuses a control-api 200 whose target lacks a field the reader acts on. The ref is
 * checked first and keeps its own code; every other field shares one code. The missing
 * field names go to the log only.
 *
 * This is hardening against a control-api that breaks its own contract: its routes never
 * send such a 200. A Slack target without `hostRef` or a credentials Secret is answered
 * `409 slack_target_not_ready`, a Teams target without a tenant `409 teams_target_not_ready`,
 * and the ref is always built.
 */
function refuseIncompleteTarget(
  operation: string,
  targetId: string,
  required: Record<string, string>
): { ok: false; status: 502; error: string } | null {
  const missing = Object.keys(required).filter(field => !required[field])
  if (missing.length === 0) return null
  log.error(`${operation} returned an incomplete target`, { targetId, missing })
  return {
    ok: false,
    status: 502,
    error: missing.includes('communicationChannelRef')
      ? 'channel_ref_missing'
      : 'control_api_target_incomplete',
  }
}

async function postProviderTargetProxy(
  cfg: ReaderConfig,
  provider: 'slack' | 'teams',
  path: string,
  body: Record<string, unknown>
): Promise<SlackTargetMessageResult | TeamsTargetMessageResult> {
  if (!cfg.controlApiBaseUrl || !cfg.controlApiToken) {
    return { ok: false, status: 503, error: 'control_api_not_configured' }
  }
  const base = cfg.controlApiBaseUrl.replace(/\/+$/, '')
  const url = new URL(path, base)

  let response: Response
  try {
    response = await fetchWithTimeout(
      url.toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-service-token': 'workflow-approval-reader',
          Authorization: `Bearer ${cfg.controlApiToken}`,
        },
        body: JSON.stringify(body),
      },
      cfg.controlApiTimeoutMs
    )
  } catch (err) {
    log.warn(`control-api ${provider} target proxy error`, {
      error: timeoutErrorName(err),
      path,
    })
    return { ok: false, status: 504, error: `${provider}_target_proxy_error` }
  }

  const responseBody = (await response.json().catch(() => ({}))) as {
    ok?: boolean
    ts?: string | null
    id?: string | null
    error?: string
    providerError?: string
  }
  if (!response.ok || responseBody.ok === false) {
    log.warn(`control-api ${provider} target proxy non-2xx`, {
      status: response.status,
      path,
      error: responseBody.error,
      providerError: responseBody.providerError,
    })
    return {
      ok: false,
      status: response.status,
      error: responseBody.error ?? `${provider}_target_proxy_failed`,
    }
  }
  return { ok: true, ts: responseBody.ts ?? null, id: responseBody.id ?? null }
}

/**
 * Posts a notice in Slack through control-api, which marks it with its kind for the
 * later reads of the conversation. A control-api from before `noticeKind` ignores the
 * field and marks every notice as an approval decision.
 */
export function sendSlackTargetMessage(
  cfg: ReaderConfig,
  params: {
    targetId: string
    channelId: string
    text: string
    threadTs?: string | null
    /** `sender_notice`: about a message that did not reach the agent. */
    noticeKind: 'approval_decision' | 'sender_notice'
  }
): Promise<SlackTargetMessageResult> {
  return postProviderTargetProxy(
    cfg,
    'slack',
    `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
      params.targetId
    )}/send-message`,
    {
      channelId: params.channelId,
      text: params.text,
      ...(params.threadTs ? { threadTs: params.threadTs } : {}),
      noticeKind: params.noticeKind,
    }
  ) as Promise<SlackTargetMessageResult>
}

export function updateSlackTargetMessage(
  cfg: ReaderConfig,
  params: {
    targetId: string
    channelId: string
    messageTs: string
    text: string
    blocks?: SlackBlock[]
  }
): Promise<SlackTargetMessageResult> {
  return postProviderTargetProxy(
    cfg,
    'slack',
    `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
      params.targetId
    )}/update-message`,
    {
      channelId: params.channelId,
      messageTs: params.messageTs,
      text: params.text,
      ...(params.blocks ? { blocks: params.blocks } : {}),
    }
  ) as Promise<SlackTargetMessageResult>
}

/**
 * Posts a new plain-text Teams message through control-api. control-api decides
 * whether it replies to `replyToId` in `threadConversationId` or posts at the top
 * level of `conversationId`: a 1:1 or group chat always gets a reply, a channel
 * message stays in the thread when `sourceMessageId` is inside one, and any other
 * follows the channel's reply-in-threads setting. An empty `sourceMessageId` (a
 * press that names no card) is left out of the body.
 */
export function sendTeamsTargetMessage(
  cfg: ReaderConfig,
  params: {
    targetId: string
    conversationId: string
    threadConversationId?: string | null
    replyToId?: string | null
    sourceMessageId: string
    serviceUrl: string
    text: string
  }
): Promise<TeamsTargetMessageResult> {
  return postProviderTargetProxy(
    cfg,
    'teams',
    `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
      params.targetId
    )}/send-message`,
    {
      conversationId: params.conversationId,
      ...(params.threadConversationId ? { threadConversationId: params.threadConversationId } : {}),
      ...(params.replyToId ? { replyToId: params.replyToId } : {}),
      ...(params.sourceMessageId ? { sourceMessageId: params.sourceMessageId } : {}),
      serviceUrl: params.serviceUrl,
      text: params.text,
    }
  ) as Promise<TeamsTargetMessageResult>
}

export function updateTeamsTargetMessage(
  cfg: ReaderConfig,
  params: {
    targetId: string
    conversationId: string
    messageId: string
    serviceUrl: string
    text: string
  }
): Promise<TeamsTargetMessageResult> {
  return postProviderTargetProxy(
    cfg,
    'teams',
    `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
      params.targetId
    )}/update-message`,
    {
      conversationId: params.conversationId,
      messageId: params.messageId,
      serviceUrl: params.serviceUrl,
      text: params.text,
    }
  ) as Promise<TeamsTargetMessageResult>
}
