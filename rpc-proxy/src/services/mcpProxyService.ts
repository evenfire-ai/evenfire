import jwt from 'jsonwebtoken'
import { HOST_EDGE_ASSERTION_HEADER } from '@clerum/action-context-contracts'
import type { AuthorizedActionV2 } from '../actionAuthorityV2.js'
import { config } from '../config.js'
import { ResolvedServerConnection } from '../types.js'
import {
  type DirectRunBindingRequest,
  type ResolvedHostConnection,
  type UserAllowedServers,
  fetchHostConnectionFromControlApi,
  fetchUserAllowedServersFromControlApi,
} from './controlApiRestService.js'
import {
  type HostAuthorityUnavailable,
  type HostResolveRefusal,
  isHostResolveRefusal,
} from './hostAccessDenial.js'
import {
  describeErrorForLog,
  isUpstreamTimeoutError,
  sanitizeHostRefForLog,
} from './wakeAndHold.js'

export { validateRpcRequest, forwardRpcToServer } from './mcpRpcService.js'
export {
  forwardHostActivity,
  forwardHostHealth,
  type HostActivityEvent,
  type HostActivitySnapshot,
  type HostRuntimeMessageRequest,
  forwardHostMessageToHost,
  forwardHostStatus,
  forwardTaskResultFromHost,
  forwardCancelToHost,
  UpstreamHostError,
  type CancelUpstreamResult,
  type HostRuntimeHealth,
  type HostRuntimeStatus,
} from './mcpHostRestService.js'

type CacheEntry = {
  data: UserAllowedServers
  cachedAt: number
}

const userServerCache = new Map<string, CacheEntry>()

async function getCachedUserAllowedServers(
  userId: string,
  rpcAccessToken: string
): Promise<UserAllowedServers> {
  const cached = userServerCache.get(userId)
  const now = Date.now()
  if (cached && now - cached.cachedAt <= config.controlApiCacheTtlMs) {
    return cached.data
  }

  const data = await fetchUserAllowedServersFromControlApi(userId, rpcAccessToken)
  userServerCache.set(userId, { data, cachedAt: now })
  return data
}

export async function listAllowedServersForUser(
  userId: string,
  rpcAccessToken: string
): Promise<{ userId: string; contextIds: string[]; servers: string[] }> {
  const data = await getCachedUserAllowedServers(userId, rpcAccessToken)
  return {
    userId,
    contextIds: data.contextIds,
    servers: data.servers.map(server => server.name),
  }
}

export async function resolveServerConnectionForUser(
  userId: string,
  serverName: string,
  rpcAccessToken: string,
  authorizedActionV2?: AuthorizedActionV2
): Promise<ResolvedServerConnection | null> {
  if (authorizedActionV2) {
    const destination = authorizedActionV2.checkpoint.destination
    const expectedRef = `${config.mcpServerNamespace}/${serverName}`
    if (!destination || destination.kind !== 'mcp_server' || destination.ref !== expectedRef) {
      throw new Error('Invalid v2 MCP destination binding')
    }
    return { name: serverName, url: destination.url, headers: {} }
  }
  const data = await getCachedUserAllowedServers(userId, rpcAccessToken)
  const server = data.servers.find(entry => entry.name === serverName)
  if (!server) return null
  return {
    name: server.name,
    url: server.url,
    headers: {},
  }
}

/**
 * The edge assertion of a V2 checkpoint whose destination is a Host.
 * `authorizeActionV2` refuses such a checkpoint without one, so a missing
 * assertion here is a broken invariant and throws.
 */
export function v2HostEdgeAssertion(authorizedActionV2: AuthorizedActionV2): string {
  if (authorizedActionV2.hostEdgeAssertion === null) {
    throw new Error('V2 Host checkpoint carries no edge assertion')
  }
  return authorizedActionV2.hostEdgeAssertion
}

/**
 * The one caller of the V1 control-api Host-access client, at the first
 * resolve and at the re-resolve, and the only place that catches what the
 * client throws: a timeout becomes the `timeout` refusal, anything else
 * `request_failed`. Every unavailable outcome, thrown or returned, writes
 * exactly one warn line, the operator's only view of the cause (the client
 * answer carries none). That includes a 401 the service gate marked as a
 * refusal of rpc-proxy's own credential (`service_credential_rejected`).
 * Denials and rejections are not logged: a 401 about the user's token is the
 * normal expired-token path.
 */
async function resolveV1HostConnection(
  userId: string,
  hostRef: string,
  rpcAccessToken: string,
  phase: 'resolve' | 're-resolve',
  options: { directRunBinding?: DirectRunBindingRequest; timeoutMs?: number }
): Promise<ResolvedHostConnection | HostResolveRefusal> {
  let resolved: ResolvedHostConnection | HostResolveRefusal
  try {
    resolved = await fetchHostConnectionFromControlApi(userId, hostRef, rpcAccessToken, options)
  } catch (error) {
    const refusal: HostAuthorityUnavailable = {
      unavailable: true,
      cause: isUpstreamTimeoutError(error) ? 'timeout' : 'request_failed',
    }
    logHostResolveUnavailable(hostRef, phase, refusal, { error })
    return refusal
  }
  if ('unavailable' in resolved) logHostResolveUnavailable(hostRef, phase, resolved, null)
  return resolved
}

function logHostResolveUnavailable(
  hostRef: string,
  phase: 'resolve' | 're-resolve',
  refusal: HostAuthorityUnavailable,
  caught: { error: unknown } | null
): void {
  const host = sanitizeHostRefForLog(hostRef)
  if (refusal.cause === 'edge_assertion_missing') {
    console.warn(
      `[RPC_PROXY] control-api answered the host resolve without an edge assertion; upgrade control-api before RPC Proxy phase=${phase} host=${host}`
    )
    return
  }
  const status = refusal.cause === 'http_status' ? ` status=${refusal.status}` : ''
  const error = caught ? ` error=${describeErrorForLog(caught.error)}` : ''
  console.warn(
    `[RPC_PROXY] control-api host resolve unavailable phase=${phase} host=${host} cause=${refusal.cause}${status}${error}`
  )
}

export async function resolveHostConnectionForUser(
  userId: string,
  hostRef: string,
  rpcAccessToken: string,
  edgeContext?: {
    requestId?: string
    directRunBinding?: DirectRunBindingRequest
    authorizedActionV2?: AuthorizedActionV2
  }
): Promise<ResolvedServerConnection | HostResolveRefusal> {
  const expectedRef = `${config.hostNamespace}/${hostRef}`
  const authorizedActionV2 = edgeContext?.authorizedActionV2
  const destination = authorizedActionV2?.checkpoint.destination
  let host: ResolvedServerConnection
  if (authorizedActionV2) {
    if (destination?.kind !== 'host' || destination.ref !== expectedRef) {
      throw new Error('Invalid v2 host destination binding')
    }
    host = {
      name: hostRef,
      url: destination.url,
      headers: { [HOST_EDGE_ASSERTION_HEADER]: v2HostEdgeAssertion(authorizedActionV2) },
      attributionBindingStatus: undefined,
    }
  } else {
    const resolved = await resolveV1HostConnection(userId, hostRef, rpcAccessToken, 'resolve', {
      directRunBinding: edgeContext?.directRunBinding,
    })
    if (isHostResolveRefusal(resolved)) return resolved
    const { edgeAssertion, ...connection } = resolved
    host = {
      ...connection,
      headers: { ...connection.headers, [HOST_EDGE_ASSERTION_HEADER]: edgeAssertion },
      accessConfirmedAtMs: Date.now(),
    }
  }

  const headers: Record<string, string> = {
    ...host.headers,
    'x-clerum-edge-caller': 'rpc-proxy',
    'x-clerum-edge-host-ref': hostRef,
  }
  delete headers.authorization
  if (authorizedActionV2) {
    headers['x-clerum-edge-action-context'] = authorizedActionV2.trustedEdgeHeader
  } else {
    headers['x-clerum-edge-user-id'] = userId
    // No team header, whatever the team of the RPC token: control-api signs the
    // assertion without a team and the Host refuses a header that differs.
    headers['x-clerum-edge-access-scope'] = 'user'
  }
  if (edgeContext?.requestId) headers['x-clerum-edge-request-id'] = edgeContext.requestId

  return {
    ...host,
    headers,
  }
}

/**
 * Allowance for the whole-second `exp` and for the Host verifying the assertion
 * with no clock tolerance. Same value as the hold's RPC token margin
 * (`TOKEN_EXP_SAFETY_MARGIN_MS` in wakeAndHold.ts, which does not export it).
 */
const EDGE_ASSERTION_EXP_SAFETY_MARGIN_MS = 2_000

/**
 * When a V1 edge assertion ends. It is decoded without verification: rpc-proxy
 * does not hold the Host's key. control-api always issues a JWT with a numeric
 * `exp`, so an assertion without one is a broken invariant and throws.
 */
function edgeAssertionExpMs(assertion: string | undefined): number {
  const payload = assertion === undefined ? null : jwt.decode(assertion)
  const exp = payload !== null && typeof payload === 'object' ? payload.exp : undefined
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw new Error('Held edge assertion has no readable exp')
  }
  return exp * 1000
}

/**
 * Whether a held V1 edge assertion is close enough to its `exp` that a stream
 * must stop polling the Host with it: `exp` is at most `upstreamTimeoutMs` plus
 * the safety margin away. A poll never outlives `upstreamTimeoutMs`, so an
 * assertion outside that window is still valid when the Host checks it. Throws
 * for an assertion without a readable `exp`.
 */
export function isHeldEdgeAssertionNearExpiry(
  assertion: string | undefined,
  nowMs: number
): boolean {
  return (
    edgeAssertionExpMs(assertion) - nowMs <=
    config.upstreamTimeoutMs + EDGE_ASSERTION_EXP_SAFETY_MARGIN_MS
  )
}

/** How long an answer that the user reaches the Host lets a held request go to it. */
const ACCESS_CONFIRMATION_MAX_AGE_MS = 5_000

/**
 * Asks control-api again whether the user reaches the Host, unless its last
 * answer that they do arrived at most ACCESS_CONFIRMATION_MAX_AGE_MS ago: null
 * then means that the held request may go to the Host now. The age counts from
 * the arrival, so an answer always covers the attempt that waited for it,
 * however slow control-api is.
 *
 * It asks again too when the held assertion is about to end, which is when the
 * token ends: the client must learn that from control-api, as `invalid_token`,
 * and not from a Host that refuses the assertion. The margin leaves out the
 * upstream timeout, which can be half the life of a token and would make every
 * retry of that half ask.
 *
 * It asks with the GET form, which records no direct run, and with the caller's
 * token. Every refusal is returned: a verdict, which the route answers as it
 * does at its first resolve, or an unavailable authority, which says nothing
 * about the access. A connection whose URL differs from the first resolve throws.
 *
 * On success it rewrites the assertion header in place, synchronously after the
 * await, because the route's forwarders read `host.headers` on the retry.
 */
export async function refreshV1HostConnection(
  host: ResolvedServerConnection,
  userId: string,
  hostRef: string,
  rpcAccessToken: string,
  timeoutMs: number
): Promise<HostResolveRefusal | null> {
  if (
    host.accessConfirmedAtMs !== undefined &&
    Date.now() - host.accessConfirmedAtMs <= ACCESS_CONFIRMATION_MAX_AGE_MS &&
    edgeAssertionExpMs(host.headers[HOST_EDGE_ASSERTION_HEADER]) - Date.now() >
      EDGE_ASSERTION_EXP_SAFETY_MARGIN_MS
  ) {
    return null
  }
  const resolved = await resolveV1HostConnection(userId, hostRef, rpcAccessToken, 're-resolve', {
    timeoutMs,
  })
  if (isHostResolveRefusal(resolved)) return resolved
  if (resolved.url !== host.url) {
    throw new Error('Control API returned a different Host URL on re-resolve')
  }
  // The token ended while the answer was on its way, and the assertion with it.
  if (edgeAssertionExpMs(resolved.edgeAssertion) <= Date.now()) {
    return { rejected: true, status: 401, code: 'invalid_token' }
  }
  host.headers[HOST_EDGE_ASSERTION_HEADER] = resolved.edgeAssertion
  host.accessConfirmedAtMs = Date.now()
  return null
}
