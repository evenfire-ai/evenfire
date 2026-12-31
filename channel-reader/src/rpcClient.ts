/**
 * HTTP client for sending messages to mcp-host.
 */
import { config } from './config'
import type {
  FetchDeliveriesResponse,
  NotificationDelivery,
  NotificationDeliveryMedium,
} from './notificationDeliveryClient'
import { logCaughtError } from './safeLog'
import type {
  SlackChannelContextV1,
  SlackContextSendersRequest,
  SlackContextSendersResult,
} from './slackContextRead'
import type { SlackMention } from './slackNames'
import type {
  TeamsChannelContextV1,
  TeamsContextSendersRequest,
  TeamsContextSendersResult,
} from './teamsContextTypes'
import type { TraceContextV1 } from './traceContext'
import { Message, ProviderIdentity } from './types'
import type {
  Attachment,
  ChannelAttachmentIngestError,
  ChannelAttachmentIngestMetadataV1,
  ChannelAttachmentReceiptV1,
  ProviderMessageCopy,
  ProviderTargetIdentity,
  UnresolvedNoticeReason,
} from './types'

/**
 * Message payload sent to mcp-host.
 */
export interface OutgoingMessage {
  content: string
  channelType: 'telegram' | 'email' | 'slack' | 'teams'
  channelId: string
  sender: string
  timestamp: string
  messageId: string
  hostRef: string
  /** Session partition (`Message.threadId`). */
  threadId?: string
  /**
   * Reply target for workflow notifications (`Message.replyToMessageId`); `null`
   * means top-level. Sent for Slack and for Teams personal and group chats
   * (`replyThreadIdField`); absent means mcp-host uses `threadId`.
   */
  replyThreadId?: string | null
  channelAttachmentIds?: string[]
  attachmentIngestErrors?: ChannelAttachmentIngestError[]
  /**
   * Slack and Teams only, when the hand-off read its conversation, and a Teams 1:1
   * message with quotes: what the model is shown of it.
   */
  channelContext?: SlackChannelContextV1 | TeamsChannelContextV1
  /** The sender's label (`Message.senderName`); on Teams only beside `channelContext`. */
  senderName?: string
  /** Slack only: `content` with its mentions as names, when it differs (`Message.readableContent`). */
  readableContent?: string
  /** Slack only: what the mentions of `readableContent` are, when it has any by name (`Message.mentions`). */
  mentions?: SlackMention[]
  metadata?: Record<string, unknown>
  providerIdentity?: ProviderIdentity
  traceContext?: TraceContextV1
}

/**
 * Structured error returned by mcp-host when an LLM call fails.
 * Mirrors the TaskError shape from mcp-host/src/queue/types.ts.
 */
export interface TaskError {
  code: string
  message: string
  retryable: boolean
  provider: string
}

/**
 * Response from mcp-host.
 */
export interface ShellCardDescriptor {
  channelCommandOffered: boolean
  desktopCommandOffered: boolean
}

export type ShellAction = 'once' | 'command' | 'shell'

export interface MessageResponse {
  success: boolean
  /** "completed" for normal responses, "waiting_approval" when a tool needs user approval, "pending" when polling for a result, "failed"/"cancelled" for terminal failures. */
  status?: 'completed' | 'waiting_approval' | 'pending' | 'failed' | 'cancelled'
  response?: string
  attachments?: Attachment[]
  error?: TaskError
  model?: string
  taskId?: string
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
  /** Present when status is "waiting_approval". */
  approval?: {
    taskId: string
    requestId: string
    userId: string
    notification: string
    /**
     * Present and false when this card cannot store a lasting grant. Absent
     * means the card may. The Host is the authority; channel buttons follow it.
     */
    alwaysApproveAllowed?: false
    /** Present on an auto shell card. Absent means today's approve / always / deny buttons. */
    shellCard?: ShellCardDescriptor
  }
}

/**
 * mcp-host's answer to a tool approval or denial, as the approve and deny
 * routes send it. `code` is `approval_not_pending` when the request can no
 * longer be decided (unknown, no longer waiting, or expired), and
 * `denial_not_saved` when the denied call was cancelled and its request
 * consumed, but the denial could not be stored. `outcomeUnknown` is true only
 * when the call threw (unreachable mcp-host, a dropped connection, an
 * unparsable body), so mcp-host may have applied the decision; an answer with
 * `success: false` is a known failure.
 */
export type ApprovalDecisionResult =
  | { success: true }
  | { success: false; error?: string; code?: string; outcomeUnknown: boolean }

/** Normalizes a parsed approve or deny answer: its outcome is known. */
function approvalDecisionResult(body: {
  success?: boolean
  error?: string
  code?: string
}): ApprovalDecisionResult {
  if (body.success === true) return { success: true }
  return {
    success: false,
    ...(body.error !== undefined ? { error: body.error } : {}),
    ...(body.code !== undefined ? { code: body.code } : {}),
    outcomeUnknown: false,
  }
}

export interface WorkflowApprovalDecisionPayload {
  approvalRequestId: string
  decision: 'approve' | 'deny'
  providerIdentity: ProviderIdentity
  note?: string | null
}

export interface WorkflowApprovalDecisionResponse {
  success: boolean
  duplicate?: boolean
  status?: string
  run?: Record<string, unknown> | null
  error?: string
}

export interface WorkflowApprovalResolvePayload {
  recipeName: string
  providerIdentity: ProviderIdentity
}

export interface WorkflowApprovalResolveResponse {
  approvalRequestId?: string
  error?: string
}

export interface WorkflowResultRequestPayload {
  workflowName?: string
  workflowRunId?: string
  artifactName?: string
  providerIdentity: ProviderIdentity
  source: {
    channelType: 'telegram' | 'slack' | 'teams'
    channelId: string
    sender: string
    messageId: string
    timestamp: string
    threadId?: string
    /** Same rule as `OutgoingMessage.replyThreadId`. */
    replyThreadId?: string | null
  }
}

export type TelegramConfirmResponse =
  | {
      ok: true
      accountId: string
      userEmail?: string
    }
  | {
      ok?: false
      error?: string
    }

export type SlackLinkSessionConfirmResponse =
  | {
      ok: true
      account?: unknown
    }
  | {
      ok?: false
      error?: string
    }

/**
 * Codes the Slack link-session confirm chain returns when it refuses a code
 * before consuming the nonce. Sixteen are `{ ok: false, error }` answers of
 * control-api: from `confirmMediumLinkSessionFromReader`
 * (`control-api/src/services/workflowApprovalMediumLinkSessionService.ts`),
 * from the route's `validateSession` closure, and from the route's own checks
 * before the session is read
 * (`control-api/src/routes/mcp-host/user-approval-requests.routes.ts`). Two,
 * `rate_limit_unavailable` and `Too Many Requests`, are bodies of control-api's
 * rate limit middleware (`control-api/src/middleware/rateLimitMiddleware.ts`)
 * that carry no `ok` field; mcp-host's enrollment client keeps `body.error`
 * whenever `body.ok` is not true, so they arrive as codes too. mcp-host passes
 * each one through as a 409. Any other non-ok answer (any other control-api 5xx, a
 * dynamic error text, mcp-host's own texts and statuses) leaves the outcome
 * unknown. Codes the chain returns only for another medium are not here:
 * channel-reader always confirms with `medium: 'slack'`. The tests of
 * control-api and channel-reader compare this set and the Teams one with
 * `tests/contracts/link-session-refusal-codes.json`.
 */
export const SLACK_LINK_SESSION_REFUSAL_CODES: ReadonlySet<string> = Object.freeze(
  new Set([
    'slack_workspace_id_required',
    'provider_channel_id_required',
    'communication_channel_ref_required',
    'invalid_nonce',
    'link_session_not_found',
    'link_session_consumed',
    'link_session_expired',
    'link_session_workspace_mismatch',
    'link_session_channel_mismatch',
    'medium_identity_already_bound',
    'invalid_communication_channel_ref',
    'slack_target_not_ready',
    'slack_target_not_found',
    'communication_channel_not_found',
    'channel_host_not_allowed',
    'link_session_rate_limited',
    'rate_limit_unavailable',
    'Too Many Requests',
  ])
)

/**
 * The same codes for a Teams confirm: the ones that name Slack are replaced by
 * their Teams counterparts, and `invalid_provider_directory_user_id` and
 * `teams_directory_id_missing` are added. As for Slack, any other non-ok answer
 * leaves the outcome unknown.
 */
export const TEAMS_LINK_SESSION_REFUSAL_CODES: ReadonlySet<string> = Object.freeze(
  new Set([
    'teams_tenant_id_required',
    'invalid_provider_directory_user_id',
    'teams_directory_id_missing',
    'provider_channel_id_required',
    'communication_channel_ref_required',
    'invalid_nonce',
    'link_session_not_found',
    'link_session_consumed',
    'link_session_expired',
    'link_session_workspace_mismatch',
    'link_session_channel_mismatch',
    'medium_identity_already_bound',
    'invalid_communication_channel_ref',
    'teams_target_not_ready',
    'teams_target_not_found',
    'communication_channel_not_found',
    'channel_host_not_allowed',
    'link_session_rate_limited',
    'rate_limit_unavailable',
    'Too Many Requests',
  ])
)

export type TeamsLinkSessionConfirmResponse =
  | {
      ok: true
      account?: unknown
    }
  | {
      ok?: false
      error?: string
    }

export interface ChannelReaderRuntimeSource {
  channelType: 'telegram' | 'email' | 'slack' | 'teams'
  channelId: string
  sender: string
}

/**
 * The origin of a cron result as mcp-host returns it: the runtime source of
 * the turn that created the job, plus that turn's provider target when it had
 * one (mcp-host copies it into the job origin).
 */
export interface CronResultOrigin extends ChannelReaderRuntimeSource {
  providerTarget?: ProviderTargetIdentity
  /** Teams `serviceUrl` of the turn that created the job, returned by the Host. */
  serviceUrl?: string | null
}

export interface RPCClientOptions {
  sleep?: (ms: number) => Promise<void>
  drainRetryMaxMs?: number
  drainRetryBaseDelayMs?: number
  drainRetryMaxDelayMs?: number
  /** Per-attempt bound on one attachment ingest POST (R1-M4). */
  ingestAttemptTimeoutMs?: number
}

const DEFAULT_DRAIN_RETRY_MAX_MS = 30_000
/**
 * Per-attempt timeout of the attachment ingest POST. 60 s, not the 15 s of the
 * other RPC calls: the body can be up to 20 MiB and mcp-host writes, hashes and
 * inserts it before answering.
 */
export const CHANNEL_ATTACHMENT_INGEST_ATTEMPT_TIMEOUT_MS = 60_000
const DEFAULT_DRAIN_RETRY_BASE_DELAY_MS = 500
const DEFAULT_DRAIN_RETRY_MAX_DELAY_MS = 5_000
/**
 * Bound of the encoded `x-clerum-attachment-meta` header. mcp-host keeps Node's
 * default 16 KiB limit for all request headers together, so the metadata header
 * gets 8 KiB and the other headers keep room (R1-L19). Matches mcp-host's
 * `CHANNEL_ATTACHMENT_META_MAX_ENCODED_BYTES`.
 */
const MAX_ATTACHMENT_META_HEADER_BYTES = 8 * 1024

export class TaskResultHttpError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'TaskResultHttpError'
    this.status = status
    if (code !== undefined) {
      this.code = code
    }
  }
}

function isHostDrainingResponseBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const record = body as Record<string, unknown>
  if (record.code === 'host_draining' || record.error === 'host_draining') return true
  if (record.error && typeof record.error === 'object') {
    const nested = record.error as Record<string, unknown>
    if (nested.code === 'host_draining') return true
  }
  return false
}

/**
 * The `replyThreadId` field of the mcp-host payloads: the reply target of
 * workflow notifications (`Message.replyToMessageId`, `null` = top-level). Sent
 * for Slack and for Teams personal and group chats, which have no session
 * thread. A Teams channel replies in its session thread, so mcp-host uses
 * `threadId` there; Telegram and email send no key either.
 */
export function replyThreadIdField(
  message: Message
): { replyThreadId: string | null } | Record<string, never> {
  if (
    message.channelType === 'slack' ||
    (message.channelType === 'teams' && message.providerIdentity?.providerChannelType !== 'channel')
  ) {
    return { replyThreadId: message.replyToMessageId ?? null }
  }
  return {}
}

function isStructuredErrorMessageResponse(body: unknown): body is MessageResponse {
  if (!body || typeof body !== 'object') return false
  const record = body as Record<string, unknown>
  if (record.success !== false) return false
  if (!record.error || typeof record.error !== 'object') return false
  const errObj = record.error as Record<string, unknown>
  return typeof errObj.code === 'string' && errObj.code.trim().length > 0
}

/**
 * RPC Client for communicating with mcp-host.
 */
export class RPCClient {
  private readonly baseUrl: string
  private readonly sleepImpl: (ms: number) => Promise<void>
  private readonly drainRetryMaxMs: number
  private readonly drainRetryBaseDelayMs: number
  private readonly drainRetryMaxDelayMs: number
  private readonly ingestAttemptTimeoutMs: number

  constructor(baseUrl: string, options: RPCClientOptions = {}) {
    this.baseUrl = baseUrl
    this.sleepImpl = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.drainRetryMaxMs = options.drainRetryMaxMs ?? DEFAULT_DRAIN_RETRY_MAX_MS
    this.drainRetryBaseDelayMs = options.drainRetryBaseDelayMs ?? DEFAULT_DRAIN_RETRY_BASE_DELAY_MS
    this.drainRetryMaxDelayMs = options.drainRetryMaxDelayMs ?? DEFAULT_DRAIN_RETRY_MAX_DELAY_MS
    this.ingestAttemptTimeoutMs =
      options.ingestAttemptTimeoutMs ?? CHANNEL_ATTACHMENT_INGEST_ATTEMPT_TIMEOUT_MS
    console.log(`[RPC] Client initialized with URL: ${this.baseUrl}`)
  }

  getBaseUrl(): string {
    return this.baseUrl
  }

  private runtimeHeaders(
    source?: ChannelReaderRuntimeSource,
    contentType: string = 'application/json'
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'x-clerum-edge-caller': 'channel-reader',
      'x-clerum-edge-host-ref': config.hostRef,
    }
    if (source) {
      headers['x-clerum-edge-channel-type'] = source.channelType
      headers['x-clerum-edge-channel-id'] = source.channelId
      headers['x-clerum-edge-sender'] = source.sender
    }
    return headers
  }

  /**
   * Stream raw attachment bytes to mcp-host's PVC-backed intake endpoint.
   * Retries HTTP 503 `host_draining` with bounded exponential backoff up to 30 s.
   * Each attempt is bounded by `ingestAttemptTimeoutMs` (default 60 s); a timed-out
   * attempt returns the retryable `ingest_timeout` code.
   * Fails closed on HTTP 404 (older mcp-host during rolling upgrade).
   */
  async ingestChannelAttachment(
    metadata: ChannelAttachmentIngestMetadataV1,
    body: Buffer | Uint8Array | ReadableStream<Uint8Array>
  ): Promise<ChannelAttachmentReceiptV1> {
    const encodedMeta = Buffer.from(JSON.stringify(metadata), 'utf8').toString('base64url')
    if (Buffer.byteLength(encodedMeta, 'utf8') > MAX_ATTACHMENT_META_HEADER_BYTES) {
      return {
        ok: false,
        error: {
          code: 'attachment_metadata_too_large',
          message: 'Attachment metadata header exceeded the 8 KiB limit.',
          retryable: false,
        },
      }
    }

    const headers: Record<string, string> = {
      ...this.runtimeHeaders(
        {
          channelType: metadata.channelType,
          channelId: metadata.channelId,
          sender: metadata.sender,
        },
        'application/octet-stream'
      ),
      'x-clerum-attachment-meta': encodedMeta,
    }

    const isRetryableBody = body instanceof Uint8Array || Buffer.isBuffer(body)
    const startedAt = Date.now()
    let attempt = 0

    for (;;) {
      attempt += 1
      try {
        const requestInit: RequestInit & { duplex?: 'half' } = {
          method: 'POST',
          headers,
          body: body as RequestInit['body'],
          signal: AbortSignal.timeout(this.ingestAttemptTimeoutMs),
          ...(isRetryableBody ? {} : { duplex: 'half' as const }),
        }
        const response = await fetch(
          `${this.baseUrl}/v1/runtime/channel-attachments/ingest`,
          requestInit
        )
        const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null

        if (response.status === 404) {
          return {
            ok: false,
            error: {
              code: 'host_attachment_ingest_unsupported',
              message:
                'Attachment upload is temporarily unavailable while the host is upgrading. Please try again shortly.',
              retryable: false,
            },
          }
        }

        if (response.status === 503 && isHostDrainingResponseBody(parsed)) {
          const elapsed = Date.now() - startedAt
          const delayMs = Math.min(
            this.drainRetryBaseDelayMs * Math.pow(2, attempt - 1),
            this.drainRetryMaxDelayMs
          )
          if (isRetryableBody && elapsed + delayMs <= this.drainRetryMaxMs) {
            console.warn(
              `[RPC] Attachment ingest hit 503 host_draining (attempt ${attempt}); retrying in ${delayMs}ms`
            )
            await this.sleepImpl(delayMs)
            continue
          }
          return {
            ok: false,
            error: {
              code: 'host_draining',
              message: 'The assistant host is restarting. Please resend your attachment shortly.',
              retryable: true,
            },
          }
        }

        if (
          response.ok &&
          parsed &&
          parsed.ok === true &&
          typeof parsed.attachmentId === 'string' &&
          parsed.attachmentId.trim()
        ) {
          return parsed as unknown as ChannelAttachmentReceiptV1
        }

        if (parsed && parsed.ok === false && parsed.error && typeof parsed.error === 'object') {
          const errObj = parsed.error as Record<string, unknown>
          return {
            ok: false,
            error: {
              code:
                typeof errObj.code === 'string' ? errObj.code : `ingest_http_${response.status}`,
              message:
                typeof errObj.message === 'string'
                  ? errObj.message
                  : `Attachment ingest failed (HTTP ${response.status})`,
              retryable:
                typeof errObj.retryable === 'boolean' ? errObj.retryable : response.status >= 500,
            },
          }
        }

        return {
          ok: false,
          error: {
            code:
              typeof parsed?.code === 'string'
                ? parsed.code
                : typeof parsed?.error === 'string'
                  ? parsed.error
                  : `ingest_http_${response.status}`,
            message:
              typeof parsed?.message === 'string'
                ? parsed.message
                : `Attachment ingest failed (HTTP ${response.status}: ${response.statusText})`,
            retryable: response.status >= 500,
          },
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          console.error(
            `[RPC] Attachment ingest timed out after ${this.ingestAttemptTimeoutMs}ms (attempt ${attempt})`
          )
          return {
            ok: false,
            error: {
              code: 'ingest_timeout',
              message: 'The assistant host did not accept the attachment in time.',
              retryable: true,
            },
          }
        }
        logCaughtError('error', 'attachment_ingest_network_error', error)
        return {
          ok: false,
          error: {
            code: 'ingest_network_error',
            message: error instanceof Error ? error.message : 'Unknown error',
            retryable: true,
          },
        }
      }
    }
  }

  /**
   * Send a message to mcp-host for processing.
   * Retries HTTP 503 `host_draining` with bounded exponential backoff up to 30 s.
   */
  async sendMessage(
    message: Message,
    options?: { async?: boolean; traceContext?: TraceContextV1 }
  ): Promise<MessageResponse> {
    const payload: OutgoingMessage = {
      content: message.content,
      channelType: message.channelType,
      channelId: message.channelId,
      sender: message.sender,
      timestamp: message.timestamp.toISOString(),
      messageId: message.messageId,
      hostRef: config.hostRef,
      threadId: message.threadId,
      ...replyThreadIdField(message),
      ...(message.channelAttachmentIds && message.channelAttachmentIds.length > 0
        ? { channelAttachmentIds: message.channelAttachmentIds }
        : {}),
      ...(message.attachmentIngestErrors && message.attachmentIngestErrors.length > 0
        ? { attachmentIngestErrors: message.attachmentIngestErrors }
        : {}),
      ...(message.channelContext ? { channelContext: message.channelContext } : {}),
      ...(message.teamsContext ? { channelContext: message.teamsContext } : {}),
      ...(message.senderName ? { senderName: message.senderName } : {}),
      ...(message.readableContent ? { readableContent: message.readableContent } : {}),
      ...(message.mentions && message.mentions.length > 0 ? { mentions: message.mentions } : {}),
      metadata: message.rawData,
      ...(message.providerIdentity ? { providerIdentity: message.providerIdentity } : {}),
      ...(options?.traceContext ? { traceContext: options.traceContext } : {}),
    }

    console.log(`[RPC] Sending ${message.channelType} message to mcp-host`)

    const query = options?.async ? '?async=true' : ''
    const startedAt = Date.now()
    let attempt = 0

    for (;;) {
      attempt += 1
      try {
        const response = await fetch(`${this.baseUrl}/v1/runtime/messages${query}`, {
          method: 'POST',
          headers: this.runtimeHeaders(message),
          body: JSON.stringify(payload),
          // An async create only enqueues the task, so it answers quickly; bound
          // each attempt like the other runtime calls, so that a Host that does
          // not answer does not block the conversation's queue. The Host may
          // still run a create that timed out here (#1918). A synchronous create
          // waits for the whole run and gets no timeout.
          ...(options?.async === true ? { signal: AbortSignal.timeout(15_000) } : {}),
        })

        if (response.status === 503) {
          const parsed503 = (await response.json().catch(() => null)) as unknown
          if (isHostDrainingResponseBody(parsed503)) {
            const elapsed = Date.now() - startedAt
            const delayMs = Math.min(
              this.drainRetryBaseDelayMs * Math.pow(2, attempt - 1),
              this.drainRetryMaxDelayMs
            )
            if (elapsed + delayMs <= this.drainRetryMaxMs) {
              console.warn(
                `[RPC] sendMessage hit 503 host_draining (attempt ${attempt}); retrying in ${delayMs}ms`
              )
              await this.sleepImpl(delayMs)
              continue
            }
            return {
              success: false,
              error: {
                code: 'host_draining',
                message: 'The assistant host is restarting. Please try again in a moment.',
                retryable: true,
                provider: 'mcp-host',
              },
            }
          }
          if (isStructuredErrorMessageResponse(parsed503)) {
            return parsed503
          }
          throw new Error(`HTTP ${response.status}: ${response.statusText}`)
        }

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`)
        }

        const result = (await response.json()) as MessageResponse

        if (result.success) {
          if (result.status === 'waiting_approval') {
            console.log(`[RPC] Tool approval needed (request: ${result.approval?.requestId})`)
          } else {
            console.log(`[RPC] Message processed successfully by ${result.model}`)
          }
        } else {
          logCaughtError('error', 'create_refused', result.error?.message || 'no error message', {
            channelType: message.channelType,
            errorCode: result.error?.code ?? null,
          })
        }

        return result
      } catch (error) {
        logCaughtError('error', 'rpc_send_failed', error)
        return {
          success: false,
          error: {
            code: 'LLM_API_CALL_FAILED',
            message: error instanceof Error ? error.message : 'Unknown error',
            retryable: true,
            provider: 'unknown',
          },
        }
      }
    }
  }

  /**
   * Ask mcp-host whether this sender may use the agent here. `noticeReason` says
   * why an 'unresolved' sender was refused. It is absent when mcp-host sends
   * none, as older versions do, or a value this version does not know.
   * `message` is the copy an operator sees when the sender is refused; `null` sends
   * none.
   */
  async authorizeProviderMessage(
    identity: ProviderIdentity,
    message: ProviderMessageCopy | null
  ): Promise<{
    authorized: boolean
    reason?: 'unresolved' | 'error'
    noticeReason?: UnresolvedNoticeReason
  }> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/provider-messages/authorize`, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders({
          channelType: identity.medium,
          channelId: identity.providerChannelId,
          sender: identity.providerUserId,
        }),
        body: JSON.stringify({ providerIdentity: identity, ...(message ? { message } : {}) }),
      })
      if (!response.ok) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            msg: 'provider_authorization_not_ok',
            medium: identity.medium,
            status: response.status,
          })
        )
        return { authorized: false, reason: 'error' }
      }
      const body = (await response.json()) as {
        authorized?: unknown
        reason?: unknown
        noticeReason?: unknown
      } | null
      if (!body || typeof body !== 'object') {
        console.warn(
          JSON.stringify({
            level: 'warn',
            msg: 'provider_authorization_body_undecided',
            medium: identity.medium,
            status: response.status,
          })
        )
        return { authorized: false, reason: 'error' }
      }
      if (body.authorized === true) return { authorized: true }
      if (body.reason === 'unresolved') {
        const { noticeReason } = body
        return noticeReason === 'no_match' || noticeReason === 'missing_channel_grant'
          ? { authorized: false, reason: 'unresolved', noticeReason }
          : { authorized: false, reason: 'unresolved' }
      }
      console.warn(
        JSON.stringify({
          level: 'warn',
          msg: 'provider_authorization_body_undecided',
          medium: identity.medium,
          status: response.status,
        })
      )
      return { authorized: false, reason: 'error' }
    } catch (error) {
      logCaughtError('warn', 'provider_authorization_failed', error)
      return { authorized: false, reason: 'error' }
    }
  }

  /**
   * Ask mcp-host which of the senders of a Slack context read are included
   * (PR11 X5). Only ids go out; the answer is checked by the caller
   * (`parseSlackContextSendersAnswer`). HTTP 404 means a Host that predates
   * the route (`host_upgrading`); any other non-2xx answer, an unreadable body,
   * a network error or the timeout is `sender_check_unavailable`.
   */
  async contextSenders(request: SlackContextSendersRequest): Promise<SlackContextSendersResult> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/provider-messages/context-senders`, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders(),
        body: JSON.stringify({
          providerTarget: request.providerTarget,
          providerWorkspaceId: request.providerWorkspaceId,
          senderIds: request.senderIds,
        }),
      })
      if (response.status === 404) {
        return {
          ok: false,
          reason: 'host_upgrading',
          error: new Error(`HTTP ${response.status}: context-senders route not found`),
        }
      }
      if (!response.ok) {
        return {
          ok: false,
          reason: 'sender_check_unavailable',
          error: new Error(`HTTP ${response.status}: context-senders refused`),
        }
      }
      return { ok: true, answer: (await response.json()) as unknown }
    } catch (error) {
      return { ok: false, reason: 'sender_check_unavailable', error }
    }
  }

  /**
   * Ask mcp-host which people and apps of a Teams context read are included. The
   * same rules as `contextSenders`; the time limit is what the read has left.
   */
  async teamsContextSenders(
    request: TeamsContextSendersRequest,
    timeoutMs: number
  ): Promise<TeamsContextSendersResult> {
    try {
      const response = await fetch(
        `${this.baseUrl}/v1/runtime/provider-messages/teams-context-senders`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
          headers: this.runtimeHeaders(),
          body: JSON.stringify({
            providerTarget: request.providerTarget,
            providerWorkspaceId: request.providerWorkspaceId,
            userIds: request.userIds,
            applicationIds: request.applicationIds,
          }),
        }
      )
      if (response.status === 404) {
        return {
          ok: false,
          reason: 'host_upgrading',
          error: new Error(`HTTP ${response.status}: teams-context-senders route not found`),
        }
      }
      if (!response.ok) {
        return {
          ok: false,
          reason: 'sender_check_unavailable',
          error: new Error(`HTTP ${response.status}: teams-context-senders refused`),
        }
      }
      return { ok: true, answer: (await response.json()) as unknown }
    } catch (error) {
      return { ok: false, reason: 'sender_check_unavailable', error }
    }
  }

  /**
   * Send an approval decision to mcp-host.
   */
  async sendApproval(
    userId: string,
    requestId: string,
    alwaysApprove: boolean,
    channelType: string,
    channelId: string,
    options?: { shellAction?: ShellAction }
  ): Promise<ApprovalDecisionResult> {
    console.log(`[RPC] Sending approval for request ${requestId}`)
    const shellAction = options?.shellAction
    const forwardedShellAction =
      shellAction === 'once' || shellAction === 'command' || shellAction === 'shell'
        ? shellAction
        : undefined
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/approvals/approve`, {
        method: 'POST',
        headers: this.runtimeHeaders({
          channelType: channelType as ChannelReaderRuntimeSource['channelType'],
          channelId,
          sender: userId,
        }),
        body: JSON.stringify({
          userId,
          requestId,
          alwaysApprove,
          channelType,
          channelId,
          ...(forwardedShellAction ? { shellAction: forwardedShellAction } : {}),
        }),
      })
      return approvalDecisionResult(
        (await response.json()) as { success?: boolean; error?: string; code?: string }
      )
    } catch (error) {
      logCaughtError('error', 'rpc_approval_failed', error)
      // The call threw: mcp-host may or may not have applied the approval.
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        outcomeUnknown: true,
      }
    }
  }

  /**
   * Send a denial decision to mcp-host.
   */
  async sendDenial(
    userId: string,
    requestId: string,
    channelType: string,
    channelId: string
  ): Promise<ApprovalDecisionResult> {
    console.log(`[RPC] Sending denial for request ${requestId}`)
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/approvals/deny`, {
        method: 'POST',
        headers: this.runtimeHeaders({
          channelType: channelType as ChannelReaderRuntimeSource['channelType'],
          channelId,
          sender: userId,
        }),
        body: JSON.stringify({
          userId,
          requestId,
          channelType,
          channelId,
        }),
      })
      return approvalDecisionResult(
        (await response.json()) as { success?: boolean; error?: string; code?: string }
      )
    } catch (error) {
      logCaughtError('error', 'rpc_denial_failed', error)
      // The call threw: mcp-host may or may not have applied the denial.
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        outcomeUnknown: true,
      }
    }
  }

  /**
   * Send a provider-originated workflow approval decision to mcp-host.
   */
  async sendWorkflowApprovalDecision(
    decision: WorkflowApprovalDecisionPayload
  ): Promise<WorkflowApprovalDecisionResponse> {
    console.log(`[RPC] Sending workflow approval decision for ${decision.approvalRequestId}`)
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/workflow-approvals/decide`, {
        method: 'POST',
        headers: this.runtimeHeaders({
          channelType: decision.providerIdentity.medium,
          channelId: decision.providerIdentity.providerChannelId,
          sender: decision.providerIdentity.providerUserId,
        }),
        body: JSON.stringify(decision),
      })
      const body = (await response.json().catch(() => ({}))) as WorkflowApprovalDecisionResponse
      if (!response.ok) {
        return {
          success: false,
          error: body.error ?? `HTTP ${response.status}: ${response.statusText}`,
        }
      }
      return body
    } catch (error) {
      logCaughtError('error', 'rpc_workflow_decision_failed', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  async resolveWorkflowApproval(
    payload: WorkflowApprovalResolvePayload
  ): Promise<{ approvalRequestId: string } | null> {
    console.log(`[RPC] Resolving workflow approval for ${payload.recipeName}`)
    const response = await fetch(`${this.baseUrl}/v1/runtime/workflow-approvals/resolve`, {
      method: 'POST',
      headers: this.runtimeHeaders({
        channelType: payload.providerIdentity.medium,
        channelId: payload.providerIdentity.providerChannelId,
        sender: payload.providerIdentity.providerUserId,
      }),
      body: JSON.stringify(payload),
    })
    const body = (await response.json().catch(() => ({}))) as WorkflowApprovalResolveResponse
    if (response.status === 404) return null
    if (!response.ok) {
      throw new Error(body.error ?? `pending workflow approval resolve failed (${response.status})`)
    }
    return typeof body.approvalRequestId === 'string' && body.approvalRequestId.trim()
      ? { approvalRequestId: body.approvalRequestId }
      : null
  }

  async downloadWorkflowResult(message: Message, workflowName: string): Promise<MessageResponse> {
    return this.requestWorkflowResult(message, { workflowName })
  }

  async downloadWorkflowResultByRun(
    message: Message,
    workflowRunId: string,
    artifactName?: string
  ): Promise<MessageResponse> {
    return this.requestWorkflowResult(message, {
      workflowRunId,
      ...(artifactName?.trim() ? { artifactName: artifactName.trim() } : {}),
    })
  }

  private async requestWorkflowResult(
    message: Message,
    result: Pick<WorkflowResultRequestPayload, 'workflowName' | 'workflowRunId' | 'artifactName'>
  ): Promise<MessageResponse> {
    if (!message.providerIdentity || message.channelType === 'email') {
      return {
        success: false,
        error: {
          code: 'WORKFLOW_RESULT_UNAUTHORIZED',
          message: 'Provider identity is required to download workflow results',
          retryable: false,
          provider: 'unknown',
        },
      }
    }

    const payload: WorkflowResultRequestPayload = {
      ...result,
      providerIdentity: message.providerIdentity,
      source: {
        channelType: message.channelType,
        channelId: message.channelId,
        sender: message.sender,
        messageId: message.messageId,
        timestamp: message.timestamp.toISOString(),
        threadId: message.threadId,
        ...replyThreadIdField(message),
      },
    }

    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/workflow-results/latest`, {
        method: 'POST',
        headers: this.runtimeHeaders(message),
        body: JSON.stringify(payload),
      })
      const body = (await response.json().catch(() => ({}))) as MessageResponse & {
        error?: unknown
      }
      if (!response.ok) {
        return {
          success: false,
          error:
            body.error && typeof body.error === 'object'
              ? body.error
              : {
                  code: 'WORKFLOW_RESULT_UNAVAILABLE',
                  message:
                    typeof body.error === 'string'
                      ? body.error
                      : `Workflow result download failed (${response.status})`,
                  retryable: response.status >= 500,
                  provider: 'unknown',
                },
        }
      }
      return body
    } catch (error) {
      logCaughtError('error', 'rpc_workflow_download_failed', error)
      return {
        success: false,
        error: {
          code: 'WORKFLOW_RESULT_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Unknown error',
          retryable: true,
          provider: 'unknown',
        },
      }
    }
  }

  async fetchDeliveries(params: {
    medium: NotificationDeliveryMedium
    providerChannelIds: string[]
    providerWorkspaceId?: string | null
    communicationChannelRef?: string | null
    hostRef: string
    limit: number
  }): Promise<NotificationDelivery[]> {
    const response = await fetch(
      `${this.baseUrl}/v1/runtime/workflow-approval-notifications/claim`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders(),
        body: JSON.stringify(params),
      }
    )
    const body = (await response.json().catch(() => ({}))) as FetchDeliveriesResponse & {
      error?: string
    }
    if (!response.ok) {
      throw new Error(body.error ?? `notification delivery fetch failed (${response.status})`)
    }
    return Array.isArray(body.deliveries) ? body.deliveries : []
  }

  async acknowledge(
    id: string,
    params: {
      medium: NotificationDeliveryMedium
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId?: string | null
      hostRef: string
    }
  ): Promise<void> {
    await this.postNotificationDeliveryTerminal(id, 'ack', params)
  }

  async fail(
    id: string,
    params: {
      medium: NotificationDeliveryMedium
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId?: string | null
      hostRef: string
    }
  ): Promise<void> {
    await this.postNotificationDeliveryTerminal(id, 'fail', params)
  }

  private async postNotificationDeliveryTerminal(
    id: string,
    action: 'ack' | 'fail',
    params: {
      medium: NotificationDeliveryMedium
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId?: string | null
      hostRef: string
    }
  ): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/v1/runtime/workflow-approval-notifications/deliveries/${encodeURIComponent(id)}/${action}`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders({
          channelType: params.medium,
          channelId: params.providerChannelId,
          sender: params.providerUserId,
        }),
        body: JSON.stringify(params),
      }
    )
    if (!response.ok && response.status !== 404) {
      const body = (await response.json().catch(() => ({}))) as { error?: string }
      throw new Error(body.error ?? `notification delivery ${action} failed (${response.status})`)
    }
  }

  async confirmTelegramChallenge(params: {
    code: string
    providerUserId: string
    providerChannelId: string
    providerChannelType: string
    providerChannelTitle?: string | null
    providerChannelHandle?: string | null
    providerTarget: {
      hostRef: string
      communicationChannelNamespace: string
      communicationChannelName: string
      providerBotId?: string | null
      providerBotUsername?: string | null
    }
    providerTargets?: Array<{
      hostRef: string
      communicationChannelNamespace: string
      communicationChannelName: string
      providerBotId?: string | null
      providerBotUsername?: string | null
    }>
  }): Promise<{ ok: true; accountId: string; userEmail?: string } | { ok: false; error: string }> {
    const response = await fetch(
      `${this.baseUrl}/v1/runtime/workflow-approval-mediums/telegram/challenges/confirm-provider-event`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders({
          channelType: 'telegram',
          channelId: params.providerChannelId,
          sender: params.providerUserId,
        }),
        body: JSON.stringify(params),
      }
    )
    const body = (await response.json().catch(() => ({}))) as TelegramConfirmResponse
    if (response.ok && body.ok && body.accountId) {
      return {
        ok: true,
        accountId: body.accountId,
        ...(body.userEmail ? { userEmail: body.userEmail } : {}),
      }
    }
    return {
      ok: false,
      error:
        body && typeof body === 'object' && 'error' in body && body.error
          ? String(body.error)
          : `telegram_verification_failed_${response.status}`,
    }
  }

  async confirmSlackLinkSession(params: {
    nonce: string
    providerUserId: string
    providerWorkspaceId: string
    providerChannelId: string
    providerChannelType?: string | null
    providerChannelTitle?: string | null
    providerTarget: ProviderTargetIdentity
  }): Promise<{ ok: true; account?: unknown } | { ok: false; error: string; refused: boolean }> {
    const communicationChannelRef =
      params.providerTarget.communicationChannelNamespace &&
      params.providerTarget.communicationChannelName
        ? `${params.providerTarget.communicationChannelNamespace}/${params.providerTarget.communicationChannelName}`
        : ''
    const response = await fetch(
      `${this.baseUrl}/v1/runtime/workflow-approval-mediums/link-sessions/confirm`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders({
          channelType: 'slack',
          channelId: params.providerChannelId,
          sender: params.providerUserId,
        }),
        body: JSON.stringify({
          nonce: params.nonce,
          medium: 'slack',
          providerUserId: params.providerUserId,
          providerWorkspaceId: params.providerWorkspaceId,
          providerChannelId: params.providerChannelId,
          providerChannelType: params.providerChannelType ?? null,
          providerChannelTitle: params.providerChannelTitle ?? null,
          communicationChannelRef,
        }),
      }
    )
    const body = (await response.json().catch(() => ({}))) as SlackLinkSessionConfirmResponse
    if (response.ok && body.ok) {
      return {
        ok: true,
        ...(body.account !== undefined ? { account: body.account } : {}),
      }
    }
    const error =
      body && typeof body === 'object' && 'error' in body && body.error
        ? String(body.error)
        : `slack_verification_failed_${response.status}`
    return {
      ok: false,
      error,
      // A refusal is a 409 carrying one of the chain's refusal codes; mcp-host
      // answers every refused confirm with 409, whatever control-api's status.
      refused: response.status === 409 && SLACK_LINK_SESSION_REFUSAL_CODES.has(error),
    }
  }

  async confirmTeamsLinkSession(params: {
    nonce: string
    providerUserId: string
    providerDirectoryUserId?: string | null
    providerWorkspaceId: string
    providerChannelId: string
    providerChannelType?: string | null
    providerChannelTitle?: string | null
    providerTeamId?: string | null
    providerTeamsChannelId?: string | null
    serviceUrl?: string | null
    providerTarget: ProviderTargetIdentity
  }): Promise<{ ok: true; account?: unknown } | { ok: false; error: string; refused: boolean }> {
    const communicationChannelRef =
      params.providerTarget.communicationChannelNamespace &&
      params.providerTarget.communicationChannelName
        ? `${params.providerTarget.communicationChannelNamespace}/${params.providerTarget.communicationChannelName}`
        : ''
    const response = await fetch(
      `${this.baseUrl}/v1/runtime/workflow-approval-mediums/link-sessions/confirm`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders({
          channelType: 'teams',
          channelId: params.providerChannelId,
          sender: params.providerUserId,
        }),
        body: JSON.stringify({
          nonce: params.nonce,
          medium: 'teams',
          providerUserId: params.providerUserId,
          ...(params.providerDirectoryUserId
            ? { providerDirectoryUserId: params.providerDirectoryUserId }
            : {}),
          providerWorkspaceId: params.providerWorkspaceId,
          providerChannelId: params.providerChannelId,
          providerChannelType: params.providerChannelType ?? null,
          providerChannelTitle: params.providerChannelTitle ?? null,
          providerTeamId: params.providerTeamId ?? null,
          providerTeamsChannelId: params.providerTeamsChannelId ?? null,
          serviceUrl: params.serviceUrl ?? null,
          communicationChannelRef,
        }),
      }
    )
    const body = (await response.json().catch(() => ({}))) as TeamsLinkSessionConfirmResponse
    if (response.ok && body.ok) {
      return {
        ok: true,
        ...(body.account !== undefined ? { account: body.account } : {}),
      }
    }
    const error =
      body && typeof body === 'object' && 'error' in body && body.error
        ? String(body.error)
        : `teams_verification_failed_${response.status}`
    return {
      ok: false,
      error,
      // As for Slack: a refusal is a 409 carrying one of the chain's refusal codes.
      refused: response.status === 409 && TEAMS_LINK_SESSION_REFUSAL_CODES.has(error),
    }
  }

  /**
   * Get the result of a task (async message or approval flow).
   */
  async getTaskResult(
    taskId: string,
    source?: ChannelReaderRuntimeSource
  ): Promise<MessageResponse> {
    const response = await fetch(
      `${this.baseUrl}/v1/runtime/tasks/${encodeURIComponent(taskId)}/result`,
      {
        method: 'GET',
        headers: this.runtimeHeaders(source),
      }
    )
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
      const code =
        typeof body?.code === 'string'
          ? body.code
          : typeof body?.error === 'string'
            ? body.error
            : body?.error &&
                typeof body.error === 'object' &&
                typeof (body.error as Record<string, unknown>).code === 'string'
              ? ((body.error as Record<string, unknown>).code as string)
              : undefined
      throw new TaskResultHttpError(
        response.status,
        `Failed to get task result: ${response.status}`,
        code
      )
    }
    return response.json() as Promise<MessageResponse>
  }

  /**
   * Get pending cron task results for delivery. Rejects when the request
   * fails, mcp-host answers non-2xx, the body is not JSON, or the body has no
   * `results` array.
   */
  async getCronResults(): Promise<
    Array<{
      id: string
      origin: CronResultOrigin
      response: string
      attachments?: Attachment[]
      cronJobId: string
      cronJobName: string
      timestamp: string
      status?: 'completed'
    }>
  > {
    const response = await fetch(`${this.baseUrl}/v1/runtime/cron/results`, {
      method: 'GET',
      headers: this.runtimeHeaders(),
    })
    if (!response.ok) throw new Error(`cron results read failed: HTTP ${response.status}`)
    const data = (await response.json()) as { results?: unknown } | null
    if (!Array.isArray(data?.results)) {
      throw new Error('cron results read failed: malformed response body')
    }
    return data.results
  }

  /**
   * Acknowledge delivery of a cron result.
   */
  async acknowledgeCronResult(taskId: string, source: ChannelReaderRuntimeSource): Promise<void> {
    const response = await fetch(`${this.baseUrl}/v1/runtime/cron/results/${taskId}`, {
      method: 'DELETE',
      headers: this.runtimeHeaders(source),
    })
    if (!response.ok) {
      throw new Error(`Failed to acknowledge cron result: ${response.status}`)
    }
  }

  /**
   * Check if mcp-host is healthy.
   */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/health`, {
        method: 'GET',
      })
      return response.ok
    } catch {
      return false
    }
  }
}
