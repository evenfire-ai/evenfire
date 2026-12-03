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
import type { TraceContextV1 } from './traceContext'
import { Message, ProviderIdentity } from './types'
import type { Attachment, ProviderTargetIdentity } from './types'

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
  threadId?: string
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
 * mcp-host statuses a later attempt of the same create or provider message
 * authorization can get past: rate limiting and an unavailable or unreachable
 * Host. Every other non-ok status is definitive.
 */
const RETRYABLE_HOST_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504])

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
  /** "completed" for normal responses, "waiting_approval" when a tool needs user approval, "pending" when polling for a result. */
  status?: 'completed' | 'waiting_approval' | 'pending'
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
 * Result of an approve or deny call. `outcomeUnknown` is true only when the
 * call threw (unreachable mcp-host, a dropped connection, an unparsable body),
 * so mcp-host may have applied the decision; an answer with `success: false`
 * is a known failure.
 */
export type ToolApprovalDecisionResult =
  | { success: true }
  | { success: false; error?: string; outcomeUnknown: boolean }

function toolApprovalDecisionResult(body: {
  success?: boolean
  error?: string
}): ToolApprovalDecisionResult {
  if (body.success === true) return { success: true }
  return {
    success: false,
    ...(body.error !== undefined ? { error: body.error } : {}),
    outcomeUnknown: false,
  }
}

/**
 * Codes the Slack link-session confirm chain returns when it refuses a code
 * before consuming the nonce. control-api returns them from
 * `confirmMediumLinkSessionFromReader`
 * (`control-api/src/services/workflowApprovalMediumLinkSessionService.ts`) and
 * from the route's `validateSession` closure
 * (`control-api/src/routes/mcp-host/user-approval-requests.routes.ts`), and
 * mcp-host passes each one through as a 409. Any other non-ok answer (a
 * control-api 5xx, a dynamic error text, mcp-host's own texts and statuses)
 * leaves the outcome unknown. Codes the chain returns only for another medium
 * are not here: channel-reader always confirms with `medium: 'slack'`.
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
  ])
)

export type TeamsLinkSessionConfirmResponse =
  | {
      ok: true
      account?: unknown
      replyInThreads?: boolean | null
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
 * RPC Client for communicating with mcp-host.
 */
export class RPCClient {
  private readonly baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
    console.log(`[RPC] Client initialized with URL: ${this.baseUrl}`)
  }

  getBaseUrl(): string {
    return this.baseUrl
  }

  private runtimeHeaders(source?: ChannelReaderRuntimeSource): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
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
   * Send a message to mcp-host for processing.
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
      metadata: message.rawData,
      ...(message.providerIdentity ? { providerIdentity: message.providerIdentity } : {}),
      ...(options?.traceContext ? { traceContext: options.traceContext } : {}),
    }

    console.log(`[RPC] Sending message to mcp-host: ${message.messageId}`)

    try {
      const query = options?.async ? '?async=true' : ''
      const response = await fetch(`${this.baseUrl}/v1/runtime/messages${query}`, {
        method: 'POST',
        headers: this.runtimeHeaders(message),
        body: JSON.stringify(payload),
        // An async create only enqueues the task, so it answers quickly; bound
        // it like the other runtime calls. A synchronous create waits for the
        // whole run and gets no timeout.
        ...(options?.async === true ? { signal: AbortSignal.timeout(15_000) } : {}),
      })

      if (!response.ok) {
        const error: TaskError = {
          code: `HOST_HTTP_${response.status}`,
          message: `HTTP ${response.status}: ${response.statusText}`,
          retryable: RETRYABLE_HOST_HTTP_STATUSES.has(response.status),
          provider: 'unknown',
        }
        console.error(`[RPC] Message processing failed: ${error.message}`)
        return { success: false, error }
      }

      const result = (await response.json()) as MessageResponse

      if (result.success) {
        if (result.status === 'waiting_approval') {
          console.log(`[RPC] Tool approval needed (request: ${result.approval?.requestId})`)
        } else {
          console.log(`[RPC] Message processed successfully by ${result.model}`)
        }
      } else {
        console.error(
          `[RPC] Message processing failed: ${result.error?.message ?? 'unknown error'}`
        )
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

  async cancelTask(taskId: string, message: Message): Promise<void> {
    try {
      const response = await fetch(
        `${this.baseUrl}/v1/runtime/tasks/${encodeURIComponent(taskId)}/cancel`,
        {
          method: 'POST',
          headers: this.runtimeHeaders(message),
          signal: AbortSignal.timeout(15_000),
        }
      )
      if (response.status === 204 || response.status === 404) return
      throw new Error(`HTTP ${response.status}`)
    } catch (error) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'task_cancel_failed',
          taskId,
          code: error instanceof Error ? error.message : 'unknown',
        })
      )
      throw error
    }
  }

  async authorizeProviderMessage(
    identity: ProviderIdentity
  ): Promise<{ authorized: boolean; reason?: 'unresolved' | 'error' }> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/provider-messages/authorize`, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: this.runtimeHeaders({
          channelType: identity.medium,
          channelId: identity.providerChannelId,
          sender: identity.providerUserId,
        }),
        body: JSON.stringify({ providerIdentity: identity }),
      })
      if (!response.ok) {
        // Rate limiting or an unavailable Host leaves the authorization
        // undecided: the caller may retry. Every other non-ok status is
        // definitive, as it is for the create (RETRYABLE_HOST_HTTP_STATUSES).
        if (RETRYABLE_HOST_HTTP_STATUSES.has(response.status)) {
          return { authorized: false, reason: 'error' }
        }
        console.warn(
          JSON.stringify({
            level: 'warn',
            msg: 'provider_authorization_refused',
            status: response.status,
          })
        )
        return { authorized: false }
      }
      const body = (await response.json()) as { authorized?: unknown; reason?: unknown }
      if (body.authorized === true) return { authorized: true }
      return body.reason === 'unresolved' || body.reason === 'error'
        ? { authorized: false, reason: body.reason }
        : { authorized: false }
    } catch (error) {
      // A throw, the timeout or an unparsable 200 body leaves it undecided too.
      logCaughtError('warn', 'provider_authorization_failed', error)
      return { authorized: false, reason: 'error' }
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
  ): Promise<ToolApprovalDecisionResult> {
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
      return toolApprovalDecisionResult(
        (await response.json()) as { success?: boolean; error?: string }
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
  ): Promise<ToolApprovalDecisionResult> {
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
      return toolApprovalDecisionResult(
        (await response.json()) as { success?: boolean; error?: string }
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
    providerWorkspaceId: string
    providerChannelId: string
    providerChannelType?: string | null
    providerChannelTitle?: string | null
    providerTeamId?: string | null
    providerTeamsChannelId?: string | null
    serviceUrl?: string | null
    providerTarget: ProviderTargetIdentity
  }): Promise<
    { ok: true; account?: unknown; replyInThreads?: boolean | null } | { ok: false; error: string }
  > {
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
        ...(body.replyInThreads !== undefined ? { replyInThreads: body.replyInThreads } : {}),
      }
    }
    return {
      ok: false,
      error:
        body && typeof body === 'object' && 'error' in body && body.error
          ? String(body.error)
          : `teams_verification_failed_${response.status}`,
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
      throw new Error(`Failed to get task result: ${response.status}`)
    }
    return response.json() as Promise<MessageResponse>
  }

  /**
   * Get pending cron task results for delivery.
   */
  async getCronResults(): Promise<
    Array<{
      id: string
      origin: ChannelReaderRuntimeSource
      response: string
      attachments?: Attachment[]
      cronJobId: string
      cronJobName: string
      timestamp: string
      status?: 'completed'
    }>
  > {
    try {
      const response = await fetch(`${this.baseUrl}/v1/runtime/cron/results`, {
        method: 'GET',
        headers: this.runtimeHeaders(),
      })
      if (!response.ok) return []
      const data = (await response.json()) as {
        results: Array<{
          id: string
          origin: ChannelReaderRuntimeSource
          response: string
          attachments?: Attachment[]
          cronJobId: string
          cronJobName: string
          timestamp: string
          status?: 'completed'
        }>
      }
      return data.results || []
    } catch {
      // Silent — cron results are best-effort
      return []
    }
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
