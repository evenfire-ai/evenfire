import type { LoginMethodsHttpAnswer, RedeemHttpAnswer } from './browserSignInModel.js'
import { config } from './config.js'
import { parseRetryAfterMs } from './gfs/watchProtocol.js'
import { ApiError, requestJson } from './httpClient.js'
import type { RenewalReply } from './session/sessionRenewal.js'
import {
  CatalogHideItem,
  CatalogSessionsQuery,
  DesktopEnvironmentDiscovery,
  DesktopReleasePolicy,
  ExternalChannelAccount,
  ExternalChannelTarget,
  LoginResult,
  PendingWorkflowApproval,
  RpcScope,
  SdkNotificationSummary,
  SessionMe,
  TeamAgents,
  TeamContexts,
  TeamDirectoryResult,
  TeamSummary,
  UpdateNotificationPreferencesInput,
  UserAgents,
  UserContexts,
  UserNotificationPreferences,
  WorkflowApprovalDecisionResult,
  WorkflowNotificationStreamEvent,
  WorkflowRecipeListResult,
  WorkflowRunArtifactsResult,
  WorkflowRunCompletedNotification,
  WorkflowRunsResult,
} from './types.js'
import { boundedErrorExcerpt } from './upstreamErrors.js'

function url(path: string): string {
  return `${config.externalRestApiBaseUrl.replace(/\/+$/, '')}${path}`
}

/** Ceiling for the `/desktop/environment` body: a few hundred bytes of JSON in practice. */
export const DESKTOP_ENVIRONMENT_MAX_BODY_BYTES = 64 * 1024

/**
 * Reads a body as UTF-8, failing once it passes `maxBytes`. It counts the bytes as they stream in
 * instead of trusting `content-length`, which a chunked response leaves out.
 */
async function readTextWithinLimit(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      const error = new Error(`response body exceeds ${maxBytes} bytes`)
      error.name = 'ResponseTooLargeError'
      throw error
    }
    chunks.push(value)
  }
  // TextDecoder strips a leading BOM like response.text() does; Buffer#toString would keep it and
  // make JSON.parse reject an otherwise valid body.
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/** `path` on an explicit REST URL, the one a read or an attempt was bound to. */
function urlAt(restBaseUrl: string, path: string): string {
  return `${restBaseUrl.replace(/\/+$/, '')}${path}`
}

/**
 * Asks a sign-in for a session that can be renewed. A server that cannot give one answers 426, and
 * the app does not fall back to the old kind.
 */
const SESSION_CONTRACT_HEADER = { 'x-evenfire-session-contract': 'v2' } as const

/** Ceiling for the body of a session renewal: a token takes about 1 KB. */
const SESSION_RENEWAL_MAX_BODY_BYTES = 64 * 1024

function tokenIn(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    return isRecord(parsed) && typeof parsed.token === 'string' ? parsed.token : undefined
  } catch {
    // The caller takes a 200 without a token for a failed renewal.
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parsePendingWorkflowApproval(value: unknown): PendingWorkflowApproval | null {
  if (!isRecord(value)) return null
  const payload = isRecord(value.payload) ? value.payload : null
  const target = isRecord(value.target) ? value.target : null
  if (
    typeof value.id !== 'string' ||
    typeof value.recipeNamespace !== 'string' ||
    typeof value.recipeName !== 'string' ||
    typeof value.requestedAt !== 'string' ||
    typeof value.expiresAt !== 'string' ||
    !payload ||
    typeof payload.message !== 'string' ||
    !target
  ) {
    return null
  }

  const correlation = isRecord(value.correlation)
    ? {
        ...(typeof value.correlation.taskId === 'string'
          ? { taskId: value.correlation.taskId }
          : {}),
        ...(typeof value.correlation.stepId === 'string'
          ? { stepId: value.correlation.stepId }
          : {}),
      }
    : null

  return {
    id: value.id,
    recipeNamespace: value.recipeNamespace,
    recipeName: value.recipeName,
    requestedAt: value.requestedAt,
    expiresAt: value.expiresAt,
    payload: {
      message: payload.message,
      ...(Array.isArray(payload.options)
        ? { options: payload.options.map(option => String(option)) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(payload, 'metadata')
        ? { metadata: payload.metadata }
        : {}),
    },
    correlation,
    target: {
      userId: typeof target.userId === 'string' ? target.userId : null,
      teamId: typeof target.teamId === 'string' ? target.teamId : null,
      teamName: typeof target.teamName === 'string' ? target.teamName : null,
    },
  }
}

function parseWorkflowRunCompletedNotification(
  value: unknown
): WorkflowRunCompletedNotification | null {
  if (!isRecord(value)) return null
  const target = isRecord(value.target) ? value.target : null
  if (
    typeof value.workflowRunId !== 'string' ||
    typeof value.approvalRequestId !== 'string' ||
    typeof value.recipeNamespace !== 'string' ||
    typeof value.recipeName !== 'string' ||
    !['Succeeded', 'Failed', 'Canceled'].includes(String(value.phase || '')) ||
    typeof value.completedAt !== 'string' ||
    !target
  ) {
    return null
  }

  return {
    workflowRunId: value.workflowRunId,
    approvalRequestId: value.approvalRequestId,
    recipeNamespace: value.recipeNamespace,
    recipeName: value.recipeName,
    phase: value.phase as WorkflowRunCompletedNotification['phase'],
    completedAt: value.completedAt,
    message: typeof value.message === 'string' ? value.message : null,
    target: {
      userId: typeof target.userId === 'string' ? target.userId : null,
      teamId: typeof target.teamId === 'string' ? target.teamId : null,
      teamName: typeof target.teamName === 'string' ? target.teamName : null,
    },
  }
}

function parseSdkNotificationSummary(value: unknown): SdkNotificationSummary | null {
  if (!isRecord(value)) return null
  const actionRef = isRecord(value.actionRef)
    ? {
        type: String(value.actionRef.type || ''),
        id: String(value.actionRef.id || ''),
        ...(typeof value.actionRef.urlRef === 'string' ? { urlRef: value.actionRef.urlRef } : {}),
      }
    : null
  if (
    typeof value.notificationId !== 'string' ||
    value.origin !== 'plugin_workload_sdk' ||
    typeof value.recipeNamespace !== 'string' ||
    typeof value.recipeName !== 'string' ||
    typeof value.callerRef !== 'string' ||
    typeof value.eventType !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.body !== 'string'
  ) {
    return null
  }
  const data =
    isRecord(value.data) && !Array.isArray(value.data)
      ? (value.data as Record<string, unknown>)
      : {}
  return {
    notificationId: value.notificationId,
    origin: 'plugin_workload_sdk',
    recipeNamespace: value.recipeNamespace,
    recipeName: value.recipeName,
    callerRef: value.callerRef,
    eventType: value.eventType,
    title: value.title,
    body: value.body,
    data,
    actionRef: actionRef && actionRef.type && actionRef.id ? actionRef : null,
    deliveryPolicyRef: typeof value.deliveryPolicyRef === 'string' ? value.deliveryPolicyRef : null,
  }
}

function parseWorkflowNotificationStreamEvent(
  value: unknown
): WorkflowNotificationStreamEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  if (value.type === 'notification.snapshot') {
    if (!Array.isArray(value.items) || typeof value.observedAt !== 'string') return null
    const items = value.items.map(parsePendingWorkflowApproval)
    if (items.some(item => item === null)) return null
    return {
      type: 'notification.snapshot',
      items: items as PendingWorkflowApproval[],
      cursor: typeof value.cursor === 'string' ? value.cursor : null,
      observedAt: value.observedAt,
    }
  }
  if (value.type === 'approval.requested') {
    const approval = parsePendingWorkflowApproval(value.approval)
    if (
      !approval ||
      typeof value.id !== 'string' ||
      typeof value.cursor !== 'string' ||
      typeof value.observedAt !== 'string'
    ) {
      return null
    }
    return {
      type: 'approval.requested',
      id: value.id,
      cursor: value.cursor,
      approval,
      observedAt: value.observedAt,
    }
  }
  if (value.type === 'approval.updated') {
    const status = typeof value.status === 'string' ? value.status : ''
    if (
      typeof value.id !== 'string' ||
      typeof value.cursor !== 'string' ||
      typeof value.approvalRequestId !== 'string' ||
      typeof value.observedAt !== 'string' ||
      !['approved', 'denied', 'cancelled', 'expired', 'consumed'].includes(status)
    ) {
      return null
    }
    return {
      type: 'approval.updated',
      id: value.id,
      cursor: value.cursor,
      approvalRequestId: value.approvalRequestId,
      status: status as 'approved' | 'denied' | 'cancelled' | 'expired' | 'consumed',
      observedAt: value.observedAt,
    }
  }
  if (value.type === 'workflow.run.completed') {
    const workflowRun = parseWorkflowRunCompletedNotification(value.workflowRun)
    if (
      !workflowRun ||
      typeof value.id !== 'string' ||
      typeof value.cursor !== 'string' ||
      typeof value.observedAt !== 'string'
    ) {
      return null
    }
    return {
      type: 'workflow.run.completed',
      id: value.id,
      cursor: value.cursor,
      workflowRun,
      observedAt: value.observedAt,
    }
  }
  if (value.type === 'sdk.notification') {
    const notification = parseSdkNotificationSummary(value.notification)
    if (
      !notification ||
      typeof value.id !== 'string' ||
      typeof value.cursor !== 'string' ||
      typeof value.observedAt !== 'string'
    ) {
      return null
    }
    return {
      type: 'sdk.notification',
      id: value.id,
      cursor: value.cursor,
      notification,
      observedAt: value.observedAt,
    }
  }
  if (value.type === 'heartbeat' && typeof value.observedAt === 'string') {
    return { type: 'heartbeat', observedAt: value.observedAt }
  }
  if (
    value.type === 'stream.closing' &&
    typeof value.reason === 'string' &&
    typeof value.observedAt === 'string'
  ) {
    return { type: 'stream.closing', reason: value.reason, observedAt: value.observedAt }
  }
  return null
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch (error) {
    return error instanceof Error
      ? `Failed to read error body: ${error.message}`
      : 'Failed to read error body'
  }
}

/** The sign-in markers, wherever a response body printed them. */
const UNVETTED_SIGN_IN_MARKERS =
  /(?:^|\s)(?:httpStatus|retryAfterSeconds|signInTransport|signInSession)=\S*/g

function vettedRetryAfterSeconds(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null
  const seconds = Number(value)
  return Number.isSafeInteger(seconds) ? seconds : null
}

/**
 * Only the message crosses IPC to the sign-in screen, which reads the marker at its end
 * (lib/signInFailure.ts). Every failure of the credential call gets one, so text from a
 * response body can never be in that position. A failure with no HTTP answer gets its
 * own token so the screen can tell it from a server answer.
 */
function markedPasswordLoginFailure(error: unknown): Error {
  const message = (error instanceof Error ? error.message : String(error)).replace(
    UNVETTED_SIGN_IN_MARKERS,
    ''
  )
  if (!(error instanceof ApiError)) {
    return new Error(`${message} signInTransport=noResponse`, { cause: error })
  }
  const seconds = error.status === 429 ? vettedRetryAfterSeconds(error.retryAfter) : null
  const wait = seconds === null ? '' : ` retryAfterSeconds=${seconds}`
  return new ApiError(
    `${message} httpStatus=${error.status}${wait}`,
    error.status,
    error.bodyText,
    error.retryAfter
  )
}

/**
 * Longest wait a catalog 429 hands the renderer. A larger `Retry-After` is still
 * a valid header, but a delay above 2^31-1 ms makes `setTimeout` fire at once,
 * which would turn the renderer's retry timer into a tight loop.
 */
export const CATALOG_RETRY_AFTER_MAX_MS = 5 * 60_000

const UNVETTED_CATALOG_MARKERS = /(?:^|\s)catalogRetryAfterMs=\S*/g

/**
 * Only the message of a catalog failure crosses IPC. The renderer reads the
 * `catalogRetryAfterMs` marker at its end, so any marker text a response body
 * printed is removed first and only a vetted `Retry-After` of a 429 adds one.
 */
function markedCatalogFailure(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error
  const message = error.message.replace(UNVETTED_CATALOG_MARKERS, '')
  const waitMs = error.status === 429 ? catalogRetryAfterWaitMs(error.retryAfter) : null
  const wait = waitMs === null ? '' : ` catalogRetryAfterMs=${waitMs}`
  return new ApiError(`${message}${wait}`, error.status, error.bodyText, error.retryAfter)
}

/**
 * A positive delta-seconds `Retry-After`, capped. Unlike the sign-in marker, a
 * value too large for an exact integer is still a long wait: it gets the cap,
 * not the renderer's short floor for a 429 without one.
 */
function catalogRetryAfterWaitMs(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null
  return Math.min(Number(value) * 1000, CATALOG_RETRY_AFTER_MAX_MS)
}

export class AuthClient {
  async health(): Promise<{ status: string }> {
    return requestJson<{ status: string }>('GET', url('/health'))
  }

  /**
   * Health check against an EXPLICIT external-rest-api base URL rather than the
   * active `config` one. Used to probe a candidate backend (e.g. localhost)
   * without mutating the active runtime config. Pass a short-lived `signal`
   * (e.g. `AbortSignal.timeout(...)`) to keep the probe snappy — the app-wide
   * timeout still applies as an upper bound via `withTimeout`.
   */
  async healthAt(baseUrl: string, signal?: AbortSignal): Promise<{ status: string }> {
    const normalized = baseUrl.replace(/\/+$/, '')
    return requestJson<{ status: string }>('GET', `${normalized}/health`, { signal })
  }

  async getDesktopEnvironment(): Promise<DesktopEnvironmentDiscovery> {
    return requestJson<DesktopEnvironmentDiscovery>('GET', url('/api/v1/desktop/environment'))
  }

  /**
   * Reads `/desktop/environment` from an explicit REST base instead of the active one, so a caller
   * can attribute the answer to the REST it asked. Redirects are refused, because the body must come
   * from that REST. The timeout signal also bounds reading the body: a server that sends headers and
   * then stalls cannot hold the request past it. The body is capped at
   * `DESKTOP_ENVIRONMENT_MAX_BODY_BYTES`, because the caller has no session with that REST yet.
   */
  async getDesktopEnvironmentAt(
    restBaseUrl: string,
    options: { timeoutMs: number }
  ): Promise<DesktopEnvironmentDiscovery> {
    const signal = AbortSignal.timeout(options.timeoutMs)
    const response = await fetch(`${restBaseUrl.replace(/\/+$/, '')}/api/v1/desktop/environment`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal,
    })
    const raw = await readTextWithinLimit(response, DESKTOP_ENVIRONMENT_MAX_BODY_BYTES)
    if (!response.ok) {
      throw new ApiError(`desktop environment returned ${response.status}`, response.status, '')
    }
    return JSON.parse(raw) as DesktopEnvironmentDiscovery
  }

  async getDesktopReleasePolicy(token: string): Promise<DesktopReleasePolicy> {
    return requestJson<DesktopReleasePolicy>('GET', url('/api/v1/desktop/release'), { token })
  }

  async passwordLogin(email: string, password: string): Promise<LoginResult> {
    try {
      return await requestJson<LoginResult>('POST', url('/api/v1/auth/password-login'), {
        body: { email, password },
        headers: SESSION_CONTRACT_HEADER,
      })
    } catch (error) {
      throw markedPasswordLoginFailure(error)
    }
  }

  /**
   * `GET /api/v1/auth/methods` at `restBaseUrl`, the REST URL the read was bound to, never the
   * live `url()`. It sends no token and is not retried. The answer is a plain
   * `LoginMethodsHttpAnswer`, never an `ApiError`:
   * - a success whose body is a JSON object is `{ status: 200, body }`. An empty body reaches
   *   the model as `{}`, as `requestJson` reads it, which lists no method: "isn't set up
   *   correctly", with Retry;
   * - a 404 is `{ status: 404 }`: a server older than the endpoint, which shows the password form
   *   (design §10.1);
   * - everything else is `{ status: 'unreachable' }`: "Can't reach this environment", with Retry,
   *   no form and no guess. That is a 503 (`methods_unavailable`) or any other 5xx; any other
   *   4xx, such as 400, 401, 403 or 429, most likely an access proxy's page, which a retry can
   *   clear; a network failure or a timeout; and a success whose body is not JSON, or is JSON but
   *   not an object.
   */
  async getLoginMethodsAt(restBaseUrl: string): Promise<LoginMethodsHttpAnswer> {
    let body: unknown
    try {
      body = await requestJson<unknown>('GET', urlAt(restBaseUrl, '/api/v1/auth/methods'))
    } catch (error) {
      // Every failure is an answer the login screen shows, so it is returned, not thrown. It is
      // not logged: a network error's cause can name the host (D18).
      return error instanceof ApiError && error.status === 404
        ? { status: 404 }
        : { status: 'unreachable' }
    }
    return isRecord(body) ? { status: 200, body } : { status: 'unreachable' }
  }

  /**
   * `POST /api/v1/oidc/desktop-sign-in/redeem` at `restBaseUrl`, the attempt's bound REST URL,
   * never the live `url()`. It is sent once and never repeated: the code is single
   * use. The answer is a plain `RedeemHttpAnswer`, never an `ApiError`:
   * - a success is `{ status: 200, body }`, the parsed body, which the caller checks;
   * - an HTTP error is `{ status, bodyText }`, which `mapRedeemAnswer` reads;
   * - no answer is `{ status: 'unreachable' }`: a network failure, a timeout, or a success whose
   *   body is not JSON.
   */
  async redeemDesktopSignInAt(
    restBaseUrl: string,
    body: Readonly<{ code: string; codeVerifier: string }>
  ): Promise<RedeemHttpAnswer> {
    try {
      const answer = await requestJson<unknown>(
        'POST',
        urlAt(restBaseUrl, '/api/v1/oidc/desktop-sign-in/redeem'),
        {
          body: { code: body.code, codeVerifier: body.codeVerifier },
          headers: SESSION_CONTRACT_HEADER,
        }
      )
      return { status: 200, body: answer }
    } catch (error) {
      // Every failure is an end state the caller maps (§5.2), so it is returned, not thrown. It
      // is not logged: a body or a network error's cause can carry a token or a host (D18).
      return error instanceof ApiError
        ? { status: error.status, bodyText: error.bodyText }
        : { status: 'unreachable' }
    }
  }

  async getMe(
    sessionToken: string,
    restBaseUrl: string = config.externalRestApiBaseUrl,
    signal?: AbortSignal
  ): Promise<SessionMe> {
    return requestJson<SessionMe>('GET', urlAt(restBaseUrl, '/api/v1/me'), {
      token: sessionToken,
      signal,
    })
  }

  /**
   * Asks for the token that replaces `sessionToken`. Answers with any HTTP status, and rejects when
   * there was no whole answer: the server may have replaced the token then.
   */
  async renewSession(
    sessionToken: string,
    restBaseUrl: string,
    signal: AbortSignal
  ): Promise<RenewalReply> {
    const response = await fetch(urlAt(restBaseUrl, '/api/v1/auth/session/renew'), {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionToken}` },
      // A followed redirect would carry the session token to another place.
      redirect: 'error',
      signal,
    })
    const text = await readTextWithinLimit(response, SESSION_RENEWAL_MAX_BODY_BYTES)
    return {
      status: response.status,
      token: response.status === 200 ? tokenIn(text) : undefined,
      retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after'), Date.now()),
    }
  }

  /**
   * Asks the server to end the session of `sessionToken`, which may have expired. Answers with any
   * HTTP status, and a 200 does not mean that there was a session to end.
   */
  async logoutAt(sessionToken: string, restBaseUrl: string, signal: AbortSignal): Promise<number> {
    const response = await fetch(urlAt(restBaseUrl, '/api/v1/auth/logout'), {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionToken}` },
      // A followed redirect would carry the session token to another place.
      redirect: 'error',
      signal,
    })
    void response.body?.cancel().catch(() => undefined)
    return response.status
  }

  async listTeams(sessionToken: string): Promise<{ currentTeamId: string; items: TeamSummary[] }> {
    return requestJson<{ currentTeamId: string; items: TeamSummary[] }>(
      'GET',
      url('/api/v1/me/teams'),
      {
        token: sessionToken,
      }
    )
  }

  async getInitialTeamDirectory(sessionToken: string): Promise<TeamDirectoryResult> {
    return requestJson<TeamDirectoryResult>('GET', url('/api/v1/me/teams/directory'), {
      token: sessionToken,
    })
  }

  async switchTeam(
    sessionToken: string,
    teamId: string
  ): Promise<{ token: string; team: TeamSummary }> {
    return requestJson<{ token: string; team: TeamSummary }>(
      'POST',
      url('/api/v1/me/switch-team'),
      {
        token: sessionToken,
        body: { teamId },
      }
    )
  }

  async getMyContexts(sessionToken: string): Promise<UserContexts> {
    return requestJson<UserContexts>('GET', url('/api/v1/me/contexts'), { token: sessionToken })
  }

  async getMyAgents(sessionToken: string): Promise<UserAgents> {
    return requestJson<UserAgents>('GET', url('/api/v1/me/agents'), { token: sessionToken })
  }

  /** One page of the caller's session catalog; the raw body is parsed by the caller. */
  async listMySessions(sessionToken: string, query: CatalogSessionsQuery): Promise<unknown> {
    const params = new URLSearchParams()
    if (query.agent) params.set('agent', query.agent)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.cursor) params.set('cursor', query.cursor)
    const search = params.toString()
    try {
      return await requestJson<unknown>(
        'GET',
        url(`/api/v1/me/sessions${search ? `?${search}` : ''}`),
        { token: sessionToken }
      )
    } catch (error) {
      throw markedCatalogFailure(error)
    }
  }

  async hideMySessions(sessionToken: string, items: CatalogHideItem[]): Promise<unknown> {
    try {
      return await requestJson<unknown>('POST', url('/api/v1/me/sessions/hidden'), {
        token: sessionToken,
        body: { items },
      })
    } catch (error) {
      throw markedCatalogFailure(error)
    }
  }

  async getTeamContexts(sessionToken: string): Promise<TeamContexts> {
    return requestJson<TeamContexts>('GET', url('/api/v1/team/contexts'), { token: sessionToken })
  }

  async getTeamAgents(sessionToken: string): Promise<TeamAgents> {
    return requestJson<TeamAgents>('GET', url('/api/v1/team/agents'), { token: sessionToken })
  }

  async listPendingWorkflowApprovals(
    sessionToken: string,
    limit = 20
  ): Promise<{ items: PendingWorkflowApproval[] }> {
    const query = new URLSearchParams({ limit: String(limit) })
    return requestJson<{ items: PendingWorkflowApproval[] }>(
      'GET',
      url(`/api/v1/workflow-approvals?${query.toString()}`),
      { token: sessionToken }
    )
  }

  async decideWorkflowApproval(
    sessionToken: string,
    approvalId: string,
    decision: 'approve' | 'deny',
    note?: string
  ): Promise<WorkflowApprovalDecisionResult> {
    return requestJson<WorkflowApprovalDecisionResult>(
      'POST',
      url(`/api/v1/workflow-approvals/${encodeURIComponent(approvalId)}/decide`),
      {
        token: sessionToken,
        body: note ? { decision, note } : { decision },
      }
    )
  }

  async acknowledgeNotificationDelivery(
    sessionToken: string,
    notificationId: string
  ): Promise<{ ok: boolean; status: string }> {
    return requestJson<{ ok: boolean; status: string }>(
      'POST',
      url(`/api/v1/notifications/${encodeURIComponent(notificationId)}/ack`),
      { token: sessionToken }
    )
  }

  async getNotificationPreferences(sessionToken: string): Promise<UserNotificationPreferences> {
    return requestJson<UserNotificationPreferences>(
      'GET',
      url('/api/v1/me/notification-preferences'),
      { token: sessionToken }
    )
  }

  async listExternalChannelTargets(
    sessionToken: string
  ): Promise<{ items: ExternalChannelTarget[] }> {
    return requestJson<{ items: ExternalChannelTarget[] }>(
      'GET',
      url('/api/v1/workflow-approval-mediums/targets'),
      { token: sessionToken }
    )
  }

  async listExternalChannelAccounts(
    sessionToken: string
  ): Promise<{ items: ExternalChannelAccount[] }> {
    return requestJson<{ items: ExternalChannelAccount[] }>(
      'GET',
      url('/api/v1/workflow-approval-mediums'),
      { token: sessionToken }
    )
  }

  async updateNotificationPreferences(
    sessionToken: string,
    body: UpdateNotificationPreferencesInput
  ): Promise<UserNotificationPreferences> {
    return requestJson<UserNotificationPreferences>(
      'PUT',
      url('/api/v1/me/notification-preferences'),
      { token: sessionToken, body }
    )
  }

  async openWorkflowNotificationStream(
    sessionToken: string,
    onEvent: (event: WorkflowNotificationStreamEvent) => void,
    signal: AbortSignal
  ): Promise<void> {
    const response = await fetch(url('/api/v1/notifications/stream'), {
      method: 'GET',
      headers: {
        accept: 'application/x-ndjson',
        authorization: `Bearer ${sessionToken}`,
      },
      signal,
    })
    if (!response.ok) {
      const body = await readErrorBody(response)
      throw new ApiError(
        `Notification stream failed (${response.status}): ${boundedErrorExcerpt(body) || response.statusText}`,
        response.status,
        body
      )
    }
    if (!response.body) {
      throw new Error('Notification stream missing response body')
    }

    onEvent({ type: 'open' })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const processChunk = (chunk: string) => {
      buffer += chunk
      while (true) {
        const newline = buffer.indexOf('\n')
        if (newline === -1) break
        const rawLine = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!rawLine) continue
        try {
          const parsed = parseWorkflowNotificationStreamEvent(JSON.parse(rawLine) as unknown)
          if (parsed) {
            onEvent(parsed)
          } else {
            onEvent({ type: 'error', message: 'Invalid notification stream payload' })
          }
        } catch {
          onEvent({ type: 'error', message: 'Invalid notification stream JSON' })
        }
      }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      processChunk(decoder.decode(value, { stream: true }))
    }
    const trailing = decoder.decode()
    if (trailing) processChunk(trailing)
  }

  async listWorkflows(sessionToken: string): Promise<WorkflowRecipeListResult> {
    return requestJson<WorkflowRecipeListResult>('GET', url('/api/v1/workflows'), {
      token: sessionToken,
    })
  }

  async readWorkflow(sessionToken: string, ns: string, name: string): Promise<unknown> {
    return requestJson<unknown>(
      'GET',
      url(`/api/v1/workflows/${encodeURIComponent(ns)}/${encodeURIComponent(name)}`),
      { token: sessionToken }
    )
  }

  async getWorkflowHealth(sessionToken: string, ns: string, name: string): Promise<unknown> {
    return requestJson<unknown>(
      'GET',
      url(`/api/v1/workflows/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/health`),
      { token: sessionToken }
    )
  }

  async triggerWorkflow(
    sessionToken: string,
    ns: string,
    name: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<unknown> {
    return requestJson<unknown>(
      'POST',
      url(`/api/v1/workflows/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/trigger`),
      {
        token: sessionToken,
        body,
        headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      }
    )
  }

  async listWorkflowRuns(
    sessionToken: string,
    ns: string,
    name: string,
    limit?: number
  ): Promise<WorkflowRunsResult> {
    const query = new URLSearchParams()
    if (limit) query.set('limit', String(limit))
    const qs = query.toString()
    return requestJson<WorkflowRunsResult>(
      'GET',
      url(
        `/api/v1/workflows/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/runs${qs ? `?${qs}` : ''}`
      ),
      { token: sessionToken }
    )
  }

  async listWorkflowRunArtifacts(
    sessionToken: string,
    ns: string,
    name: string,
    runId: string
  ): Promise<WorkflowRunArtifactsResult> {
    return requestJson<WorkflowRunArtifactsResult>(
      'GET',
      url(
        `/api/v1/workflows/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}/artifacts`
      ),
      { token: sessionToken }
    )
  }

  async downloadWorkflowRunArtifact(
    sessionToken: string,
    ns: string,
    name: string,
    runId: string,
    artifactName: string
  ): Promise<Buffer> {
    const response = await fetch(
      url(
        `/api/v1/workflows/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactName)}/download`
      ),
      {
        method: 'GET',
        headers: { authorization: `Bearer ${sessionToken}` },
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      }
    )
    if (!response.ok) {
      const body = await readErrorBody(response)
      throw new ApiError(
        `Download workflow artifact failed (${response.status}): ${boundedErrorExcerpt(body) || response.statusText}`,
        response.status,
        body
      )
    }
    return Buffer.from(await response.arrayBuffer())
  }

  async issueRpcToken(
    sessionToken: string,
    scopes: RpcScope[],
    hostRefs?: string[]
  ): Promise<{
    token: string
    accessScope: 'team' | 'user'
    teamId: string | null
    scopes: RpcScope[]
    hostRefs: string[]
    expiresInSeconds: number
  }> {
    return requestJson('POST', url('/api/v1/rpc/token'), {
      token: sessionToken,
      body: {
        scopes,
        hostRefs: hostRefs && hostRefs.length ? hostRefs : undefined,
      },
    })
  }
}
