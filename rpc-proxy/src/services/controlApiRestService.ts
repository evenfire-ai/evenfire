import { createMessageRetryHostWakeRequest } from '@clerum/action-context-contracts'
import { type AuthorizedActionV2, actionAuthorityCheckpointRequest } from '../actionAuthorityV2.js'
import { config } from '../config.js'
import { ResolvedServerConnection } from '../types.js'
import {
  CONTROL_API_HOST_EDGE_ASSERTION_MISSING_ERROR,
  CONTROL_API_SERVICE_CREDENTIAL_REJECTED_ERROR,
  type HostAccessDenial,
  type HostAccessDenialCode,
  hostAccessDenialCodeForReason,
  hostAccessDenied,
} from './hostAccessDenial.js'

export type UserAllowedServers = {
  userId: string
  contextIds: string[]
  servers: Array<{ name: string; url: string }>
}

type UserAllowedHost = {
  userId: string
  hostRef: string
  url: string
  bindingStatus?: 'recorded' | 'unavailable'
  edgeAssertion: string
}

/**
 * A V1 Host connection together with the edge assertion control-api signed for
 * this user, Host and RPC token. The resolver moves the assertion into the
 * Host request headers; it is never part of the connection the routes see.
 */
export type ResolvedHostConnection = ResolvedServerConnection & { edgeAssertion: string }

const INTERNAL_SERVICE_AUTH_REFUSAL_HEADER = 'x-internal-service-auth-refusal'
const INTERNAL_SERVICE_CREDENTIAL_REJECTED = 'service_credential_rejected'

export class ControlApiServiceCredentialRejectedError extends Error {
  constructor() {
    super('Control API rejected the rpc-proxy service credential')
    this.name = CONTROL_API_SERVICE_CREDENTIAL_REJECTED_ERROR
  }
}

function controlApiHeaders(rpcAccessToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${config.controlApiServiceToken}`,
    'x-service-token': config.controlApiServiceName,
    'x-rpc-access-token': rpcAccessToken,
  }
}

function controlApiBaseUrl(): string {
  return config.controlApiBaseUrl.replace(/\/+$/, '')
}

// Shared upstream deadline for every control-api call in this file. Without it a
// hung control-api pins the proxy socket indefinitely (the sibling host rail in
// mcpHostRestService.ts already bounds its fetches at the same budget).
// AbortSignal.timeout throws a TimeoutError, which the app error handler maps to
// a 504 via isUpstreamTimeoutError — never a silent 500 or an unbounded wait.
function upstreamAbortSignal(): AbortSignal {
  return AbortSignal.timeout(config.upstreamTimeoutMs)
}

export type DirectRunBindingRequest = {
  runId: string
  sessionId: string
  origin: 'direct_chat' | 'channel_event' | 'api'
}

export class ControlApiHostAccessRejectedError extends Error {
  /**
   * Set for a 403 only: whether control-api's denial reason proves the access
   * was removed from the user. Absent for 401/409, which are not authorization
   * denials of the Host.
   */
  readonly denialCode: HostAccessDenialCode | null
  constructor(
    readonly status: number,
    denialCode: HostAccessDenialCode | null = null
  ) {
    super(`Control API rejected host access (${status})`)
    this.name = 'ControlApiHostAccessRejectedError'
    this.denialCode = denialCode
  }
}

/**
 * control-api authorized the Host (200) but issued no edge assertion: control-api
 * is older than rpc-proxy. The Host refuses rpc-proxy traffic without one, so the
 * request cannot proceed; routes answer it as 503 `authority_unavailable`
 * (`respondControlApiAuthorityUnavailable`), never with this message.
 */
export class ControlApiHostEdgeAssertionMissingError extends Error {
  constructor() {
    super('Control API MCP host response has no edge assertion')
    this.name = CONTROL_API_HOST_EDGE_ASSERTION_MISSING_ERROR
  }
}

// Typed rejection for the connectors read-model, mirroring the host rail above.
// A generic Error collapses to 500 in the app error handler, which the desktop
// reads as non-refreshable — so an expired/rotated rpc access token (401) would
// never trigger a token refresh and the panel would stay broken. Carrying the
// status lets the route map 401/403 to a real status the client can act on.
export class ControlApiConnectorsRejectedError extends Error {
  constructor(readonly status: 401 | 403) {
    super(`Control API rejected connectors read (${status})`)
    this.name = 'ControlApiConnectorsRejectedError'
  }
}

export async function fetchUserAllowedServersFromControlApi(
  userId: string,
  rpcAccessToken: string
): Promise<UserAllowedServers> {
  const response = await fetch(
    `${controlApiBaseUrl()}/rpc/access/users/${encodeURIComponent(userId)}/mcp-servers`,
    {
      method: 'GET',
      headers: controlApiHeaders(rpcAccessToken),
      signal: upstreamAbortSignal(),
    }
  )

  if (!response.ok) {
    throw new Error(`Control API MCP server lookup failed (${response.status})`)
  }

  const parsed = (await response.json()) as Partial<UserAllowedServers>
  const contextIds = Array.isArray(parsed.contextIds)
    ? parsed.contextIds
        .map(String)
        .map(v => v.trim())
        .filter(Boolean)
    : []
  const servers = Array.isArray(parsed.servers)
    ? parsed.servers
        .filter((entry): entry is { name: string; url: string } => {
          return Boolean(
            entry &&
            typeof entry === 'object' &&
            typeof (entry as { name?: unknown }).name === 'string' &&
            typeof (entry as { url?: unknown }).url === 'string'
          )
        })
        .map(entry => ({ name: entry.name.trim(), url: entry.url.trim() }))
        .filter(entry => entry.name.length > 0 && entry.url.length > 0)
    : []

  return {
    userId,
    contextIds,
    servers,
  }
}

export type UserConnector = {
  name: string
  provider?: string
  authKind?: 'static' | 'oauth-user' | 'oauth-context'
  grantScope?: 'user' | 'context'
  status: 'authorized' | 'requires_setup' | 'no_oauth'
}

export type UserAgentConnectors = {
  name: string
  contextRef: string | null
  connectors: UserConnector[]
}

export type UserConnectorsResponse = {
  userId: string
  agents: UserAgentConnectors[]
}

const CONNECTOR_STATUSES = new Set(['authorized', 'requires_setup', 'no_oauth'])
const CONNECTOR_AUTH_KINDS = new Set(['static', 'oauth-user', 'oauth-context'])
const CONNECTOR_GRANT_SCOPES = new Set(['user', 'context'])

function sanitizeConnector(raw: unknown): UserConnector | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  const status = entry.status
  if (!name || typeof status !== 'string' || !CONNECTOR_STATUSES.has(status)) return null
  const connector: UserConnector = { name, status: status as UserConnector['status'] }
  if (typeof entry.provider === 'string' && entry.provider.trim()) {
    connector.provider = entry.provider.trim()
  }
  if (typeof entry.authKind === 'string' && CONNECTOR_AUTH_KINDS.has(entry.authKind)) {
    connector.authKind = entry.authKind as UserConnector['authKind']
  }
  if (typeof entry.grantScope === 'string' && CONNECTOR_GRANT_SCOPES.has(entry.grantScope)) {
    connector.grantScope = entry.grantScope as UserConnector['grantScope']
  }
  return connector
}

function sanitizeAgentConnectors(raw: unknown): UserAgentConnectors | null {
  if (!raw || typeof raw !== 'object') return null
  const agent = raw as Record<string, unknown>
  const name = typeof agent.name === 'string' ? agent.name.trim() : ''
  if (!name) return null
  const contextRef =
    typeof agent.contextRef === 'string' && agent.contextRef.trim() ? agent.contextRef.trim() : null
  const connectors = Array.isArray(agent.connectors)
    ? agent.connectors
        .map(sanitizeConnector)
        .filter((entry): entry is UserConnector => entry !== null)
    : []
  return { name, contextRef, connectors }
}

/**
 * Fetch the proactive connectors read-model for a user (spec 11 U1). Projects
 * the control-api payload down to the declared, NON-SECRET shape and drops any
 * unexpected field — the inventory never transports `auth`/`secretRef`/tokens.
 * Deliberately UNCACHED: the tri-state must reflect a just-completed
 * connect/disconnect, unlike the server catalog (`fetchUserAllowedServers…`).
 */
export async function fetchUserConnectorsFromControlApi(
  userId: string,
  rpcAccessToken: string
): Promise<UserConnectorsResponse> {
  const response = await fetch(
    `${controlApiBaseUrl()}/rpc/access/users/${encodeURIComponent(userId)}/mcp-connectors`,
    {
      method: 'GET',
      headers: controlApiHeaders(rpcAccessToken),
      signal: upstreamAbortSignal(),
    }
  )

  if (response.status === 401 || response.status === 403) {
    throw new ControlApiConnectorsRejectedError(response.status)
  }
  if (!response.ok) {
    throw new Error(`Control API MCP connectors lookup failed (${response.status})`)
  }

  const parsed = (await response.json()) as Partial<UserConnectorsResponse>
  const agents = Array.isArray(parsed.agents)
    ? parsed.agents
        .map(sanitizeAgentConnectors)
        .filter((agent): agent is UserAgentConnectors => agent !== null)
    : []

  return { userId, agents }
}

export async function fetchHostConnectionFromControlApi(
  userId: string,
  hostRef: string,
  rpcAccessToken: string,
  options: {
    directRunBinding?: DirectRunBindingRequest
    fetchImpl?: typeof fetch
  } = {}
): Promise<ResolvedHostConnection | HostAccessDenial> {
  const directRunBinding = options.directRunBinding
  const response = await (options.fetchImpl ?? fetch)(
    `${controlApiBaseUrl()}/rpc/access/users/${encodeURIComponent(userId)}/mcp-hosts/${encodeURIComponent(hostRef)}`,
    {
      method: directRunBinding ? 'POST' : 'GET',
      headers: {
        ...controlApiHeaders(rpcAccessToken),
        ...(directRunBinding ? { 'content-type': 'application/json' } : {}),
      },
      ...(directRunBinding ? { body: JSON.stringify(directRunBinding) } : {}),
      signal: upstreamAbortSignal(),
    }
  )

  if (!directRunBinding && response.status === 403) {
    return hostAccessDenied(await readHostAccessDenialCode(response))
  }
  if (!directRunBinding && response.status === 404) {
    await drainBody(response)
    return hostAccessDenied('host_access_denied')
  }
  if (response.status === 403) {
    throw new ControlApiHostAccessRejectedError(403, await readHostAccessDenialCode(response))
  }
  if (response.status === 401) {
    const refusedServiceCredential =
      response.headers.get(INTERNAL_SERVICE_AUTH_REFUSAL_HEADER) ===
      INTERNAL_SERVICE_CREDENTIAL_REJECTED
    await drainBody(response)
    if (refusedServiceCredential) throw new ControlApiServiceCredentialRejectedError()
    throw new ControlApiHostAccessRejectedError(401)
  }
  if (response.status === 409) {
    await drainBody(response)
    throw new ControlApiHostAccessRejectedError(409)
  }
  if (!response.ok) {
    await drainBody(response)
    throw new Error(`Control API MCP host lookup failed (${response.status})`)
  }

  const parsed = (await response.json()) as Partial<UserAllowedHost>
  if (parsed.userId !== userId) {
    return hostAccessDenied('host_access_denied')
  }
  const url = typeof parsed.url === 'string' ? parsed.url.trim() : ''
  const resolvedHostRef = typeof parsed.hostRef === 'string' ? parsed.hostRef.trim() : ''
  if (!url || !resolvedHostRef || resolvedHostRef !== hostRef) {
    return hostAccessDenied('host_access_denied')
  }
  const attributionBindingStatus = directRunBinding ? parsed.bindingStatus : undefined
  if (
    directRunBinding &&
    attributionBindingStatus !== 'recorded' &&
    attributionBindingStatus !== 'unavailable'
  ) {
    throw new Error('Control API MCP host binding response was invalid')
  }
  // The Host accepts rpc-proxy traffic only with this assertion: a control-api
  // that does not issue one cannot authorize a Host request.
  const edgeAssertion = parsed.edgeAssertion
  if (typeof edgeAssertion !== 'string' || edgeAssertion === '') {
    throw new ControlApiHostEdgeAssertionMissingError()
  }

  return {
    name: resolvedHostRef,
    url,
    headers: {},
    ...(attributionBindingStatus ? { attributionBindingStatus } : {}),
    edgeAssertion,
  }
}

/**
 * Discriminated view of the control-api wake endpoint contract (Stage 4.1):
 *   200 {status:'active'[, wakeGeneration]}  running or drain-cancelled
 *   202 {status:'wake-requested', ...}       wake recorded, pod not up yet
 *   404 {status:'unknown'}                   Host CR absent
 *   409 {status:'not-stateless'}             lifecycle kill-switch off
 *   429 {error, retryAfterSeconds}           per-host wake rate limit
 *   401/403                                  rpc access token rejected
 * V2: 404/409 carry either an authority answer
 * (`{status: 'not_found'|'access_path_stale', code}`) or the wake answer
 * (`{status: 'unknown'|'not-stateless'}`); the body decides.
 */
export type HostWakeApiResponse =
  | { kind: 'active'; wakeGeneration: number | null }
  | { kind: 'wake-requested'; wakeGeneration: number | null }
  | { kind: 'not-stateless' }
  | { kind: 'unknown' }
  | { kind: 'rate-limited'; retryAfterSeconds: number }
  | { kind: 'auth'; status: number }
  | { kind: 'authority'; status: 400 | 403 | 404 | 409 | 503; code: string }

/**
 * control-api reports the denial reason in the `x-host-access-denial-reason`
 * response header; its 403 body is the fixed `{"error":"Forbidden"}` and is never
 * parsed. An absent or unknown header yields the non-revoking code: an
 * unreadable reason can never prove the access was removed.
 */
async function readHostAccessDenialCode(response: Response): Promise<HostAccessDenialCode> {
  const reason = response.headers.get('x-host-access-denial-reason')
  await drainBody(response)
  return hostAccessDenialCodeForReason(reason)
}

async function drainBody(response: Response): Promise<void> {
  try {
    await response.arrayBuffer()
  } catch {
    /* draining is best effort; the status code already carries the answer */
  }
}

export async function requestHostWakeFromControlApi(
  hostRef: string,
  rpcAccessToken: string,
  options: { authorizedActionV2?: AuthorizedActionV2; wakeReason?: string } = {}
): Promise<HostWakeApiResponse> {
  const v2 = options.authorizedActionV2
  let v2Body: string | undefined
  if (v2) {
    if (v2.claims.exp * 1000 <= Date.now()) {
      return { kind: 'authority', status: 403, code: 'forbidden' }
    }
    if (v2.bound.operationId === 'chat.message.invoke') {
      if (options.wakeReason !== undefined && options.wakeReason !== 'message_retry') {
        throw new Error('Invalid derived message wake reason')
      }
      v2Body = JSON.stringify(
        createMessageRetryHostWakeRequest(actionAuthorityCheckpointRequest(v2.claims, v2.bound))
      )
    } else {
      v2Body = JSON.stringify({
        binding: actionAuthorityCheckpointRequest(v2.claims, v2.bound),
        wakeReason: options.wakeReason ?? 'explicit',
      })
    }
  }
  const response = await fetch(
    v2
      ? `${controlApiBaseUrl()}/internal/action-authority/hosts/${encodeURIComponent(hostRef)}/wake`
      : `${controlApiBaseUrl()}/rpc/hosts/${encodeURIComponent(hostRef)}/wake`,
    {
      method: 'POST',
      headers: v2
        ? {
            authorization: `Bearer ${config.controlApiServiceToken}`,
            'content-type': 'application/json',
            'x-service-token': config.controlApiServiceName,
          }
        : controlApiHeaders(rpcAccessToken),
      ...(v2
        ? {
            body: v2Body,
          }
        : {}),
      signal: upstreamAbortSignal(),
    }
  )

  if (v2 && [400, 403, 404, 409, 503].includes(response.status)) {
    let parsed: unknown
    try {
      parsed = await response.json()
    } catch {
      throw new Error('Control API v2 host wake returned an invalid authority response')
    }
    const value = parsed as { status?: unknown; code?: unknown }
    // The wake answers after the authority check passed share these statuses
    // with authority refusals; each is accepted only on its own status.
    if (response.status === 404 && value.status === 'unknown') return { kind: 'unknown' }
    if (response.status === 409 && value.status === 'not-stateless') {
      return { kind: 'not-stateless' }
    }
    if (
      ![
        'invalid_binding',
        'denied',
        'not_found',
        'access_path_stale',
        'authority_unavailable',
      ].includes(String(value.status)) ||
      typeof value.code !== 'string'
    ) {
      throw new Error('Control API v2 host wake returned an invalid authority response')
    }
    return {
      kind: 'authority',
      status: response.status as 400 | 403 | 404 | 409 | 503,
      code: value.code,
    }
  }

  if (response.status === 401 || response.status === 403) {
    await drainBody(response)
    return { kind: 'auth', status: response.status }
  }
  if (response.status === 404) {
    await drainBody(response)
    return { kind: 'unknown' }
  }
  if (response.status === 409) {
    await drainBody(response)
    return { kind: 'not-stateless' }
  }
  if (response.status === 429) {
    const headerSeconds = Number(response.headers.get('retry-after'))
    let bodySeconds = Number.NaN
    try {
      const parsed = (await response.json()) as { retryAfterSeconds?: unknown }
      if (typeof parsed?.retryAfterSeconds === 'number') bodySeconds = parsed.retryAfterSeconds
    } catch {
      /* header below is the authoritative fallback; a missing pair fails loud */
    }
    const retryAfterSeconds =
      Number.isFinite(headerSeconds) && headerSeconds > 0 ? headerSeconds : bodySeconds
    if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) {
      throw new Error('Control API host wake returned 429 without a usable Retry-After')
    }
    return { kind: 'rate-limited', retryAfterSeconds }
  }
  if (response.status === 200 || response.status === 202) {
    const parsed = (await response.json()) as { status?: unknown; wakeGeneration?: unknown }
    const wakeGeneration = typeof parsed?.wakeGeneration === 'number' ? parsed.wakeGeneration : null
    if (response.status === 200 && parsed?.status === 'active') {
      return { kind: 'active', wakeGeneration }
    }
    if (response.status === 202 && parsed?.status === 'wake-requested') {
      return { kind: 'wake-requested', wakeGeneration }
    }
    throw new Error(`Control API host wake returned unexpected body for status ${response.status}`)
  }
  await drainBody(response)
  throw new Error(`Control API host wake failed (${response.status})`)
}
