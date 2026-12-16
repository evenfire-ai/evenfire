import type { NextFunction, Response } from 'express'
import { randomBytes } from 'node:crypto'
import {
  type ActionOperationId,
  type CanonicalActionTarget,
  type HostMessageAdmissionCheckpointContext,
  actionOperationScope,
  canonicalActionTargetJson,
  classifyMcpCallerOperation,
  hashActionTarget,
  validateActionOperationTarget,
} from '@clerum/action-context-contracts'
import {
  ActionAuthorityCheckpointError,
  type AuthorizedActionV2,
  type BoundActionV2,
  authorizeActionV2,
} from './actionAuthorityV2.js'
import { config } from './config.js'
import type { AuthedRequest } from './middleware/auth.js'
import type { UserDelegationV2Claims } from './userDelegationV2.js'

export class RouteActionBindingError extends Error {
  constructor(readonly code: 'invalid_binding' | 'unsupported_route') {
    super(code)
    this.name = 'RouteActionBindingError'
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function requiredString(value: unknown): string {
  const parsed = stringValue(value)
  if (!parsed) throw new RouteActionBindingError('invalid_binding')
  return parsed
}

function canonicalHostRef(routeHostRef: unknown): {
  routeHostRef: string
  authorityHostRef: string
} {
  const routeValue = requiredString(routeHostRef)
  if (routeValue.includes('/') || routeValue.includes('\\')) {
    throw new RouteActionBindingError('invalid_binding')
  }
  return { routeHostRef: routeValue, authorityHostRef: `${config.hostNamespace}/${routeValue}` }
}

function routePath(req: AuthedRequest): string {
  const path = (req.route as { path?: unknown } | undefined)?.path
  if (typeof path !== 'string') throw new RouteActionBindingError('unsupported_route')
  return path
}

function targetForHostRead(req: AuthedRequest): {
  operationId: 'host.status.read' | 'host.health.read'
  target: Record<string, string>
} | null {
  const path = routePath(req)
  const { authorityHostRef } = canonicalHostRef(req.params.hostRef)
  if (path === '/rpc/hosts/:hostRef/status' || path === '/rpc/hosts/:hostRef/status/stream') {
    return { operationId: 'host.status.read', target: { hostRef: authorityHostRef } }
  }
  if (path === '/rpc/hosts/:hostRef/health') {
    return { operationId: 'host.health.read', target: { hostRef: authorityHostRef } }
  }
  return null
}

function candidateForRequest(req: AuthedRequest): {
  operationId: ActionOperationId
  target: unknown
} {
  const path = routePath(req)
  const method = req.method.toUpperCase()

  if (req.params.recipeNs !== undefined || req.params.recipeName !== undefined) {
    const target = {
      recipeNamespace: requiredString(req.params.recipeNs),
      recipeName: requiredString(req.params.recipeName),
    }
    if (
      method === 'POST' &&
      (path === '/sandbox-ui/:recipeNs/:recipeName/oauth/authorize-url' ||
        path === '/sandbox-ui/:recipeNs/:recipeName/oauth/token')
    ) {
      return {
        operationId: 'sandbox.oauth.vend',
        target: { ...target, oauthClientId: requiredString(record(req.body).oauthClientId) },
      }
    }
    if (method === 'DELETE' && path === '/sandbox-ui/:recipeNs/:recipeName/oauth/grant') {
      return {
        operationId: 'sandbox.oauth.disconnect',
        target: { ...target, oauthClientId: requiredString(record(req.body).oauthClientId) },
      }
    }
    if (method === 'POST' && path === '/sandbox-ui/:recipeNs/:recipeName/session') {
      return { operationId: 'sandbox.open', target }
    }
    if (
      (method === 'POST' && path === '/sandbox-ui/:recipeNs/:recipeName/reconnect') ||
      path === '/sandbox-ui/:recipeNs/:recipeName/view/*'
    ) {
      return { operationId: 'sandbox.reconnect', target }
    }
    throw new RouteActionBindingError('unsupported_route')
  }

  if (method === 'POST' && path === '/rpc/:serverName') {
    const body = record(req.body)
    if (body.jsonrpc !== '2.0') throw new RouteActionBindingError('invalid_binding')
    const classified = classifyMcpCallerOperation({
      serverNamespace: config.mcpServerNamespace,
      serverName: req.params.serverName,
      method: body.method,
      params: body.params,
    })
    if (classified.status !== 'classified') throw new RouteActionBindingError('invalid_binding')
    return { operationId: classified.operationId, target: classified.target }
  }

  if (req.params.hostRef !== undefined) {
    const host = canonicalHostRef(req.params.hostRef)
    if (method === 'POST' && path === '/desktop/:hostRef/session') {
      return { operationId: 'remote_desktop.open', target: { hostRef: host.authorityHostRef } }
    }
    if (
      (method === 'POST' && path === '/desktop/:hostRef/reconnect') ||
      path === '/desktop/:hostRef/view/*'
    ) {
      return {
        operationId: 'remote_desktop.reconnect',
        target: { hostRef: host.authorityHostRef },
      }
    }
    const hostRead = targetForHostRead(req)
    if (hostRead) return hostRead

    if (method === 'POST' && path === '/rpc/hosts/:hostRef/messages') {
      const body = record(req.body)
      return {
        operationId: 'chat.message.invoke',
        target: {
          hostRef: host.authorityHostRef,
          channelType: 'rpc',
          channelId: host.routeHostRef,
          messageId: requiredString(body.messageId),
        },
      }
    }
    if (method === 'POST' && path === '/rpc/hosts/:hostRef/wake') {
      return {
        operationId: 'host.wake',
        target: {
          hostRef: host.authorityHostRef,
          wakeReason: requiredString(record(req.body).wakeReason),
        },
      }
    }
    if (method === 'POST' && path === '/rpc/hosts/:hostRef/questions/answer') {
      const body = record(req.body)
      return {
        operationId: 'task.manage',
        target: {
          hostRef: host.authorityHostRef,
          taskId: requiredString(body.taskId),
          action: 'answer',
          approvalRequestId: requiredString(body.toolCallId ?? body.requestId),
        },
      }
    }
    if (
      method === 'POST' &&
      (path === '/rpc/hosts/:hostRef/approvals/approve' ||
        path === '/rpc/hosts/:hostRef/approvals/deny')
    ) {
      const body = record(req.body)
      return {
        operationId: 'task.manage',
        target: {
          hostRef: host.authorityHostRef,
          taskId: requiredString(body.taskId),
          action: path.endsWith('/approve') ? 'approve' : 'deny',
          approvalRequestId: requiredString(body.toolCallId ?? body.requestId),
        },
      }
    }
    if (method === 'POST' && path === '/rpc/hosts/:hostRef/tasks/:taskId/cancel') {
      return {
        operationId: 'task.manage',
        target: {
          hostRef: host.authorityHostRef,
          taskId: requiredString(req.params.taskId),
          action: 'cancel',
        },
      }
    }
    if (
      method === 'GET' &&
      (path === '/rpc/hosts/:hostRef/tasks/:taskId/result' ||
        path === '/rpc/hosts/:hostRef/tasks/:taskId/progress/stream')
    ) {
      return {
        operationId: 'task.read',
        target: { hostRef: host.authorityHostRef, taskId: requiredString(req.params.taskId) },
      }
    }
    if (method === 'GET' && path === '/rpc/hosts/:hostRef/sessions/search') {
      return {
        operationId: 'session.read',
        target: { hostRef: host.authorityHostRef },
      }
    }
    if (method === 'GET' && path === '/rpc/hosts/:hostRef/sessions') {
      const agent = stringValue(req.query.agent)
      return {
        operationId: 'session.read',
        target: { hostRef: host.authorityHostRef, ...(agent ? { agent } : {}) },
      }
    }
    if (method === 'PATCH' && path === '/rpc/hosts/:hostRef/sessions/:agent/:chatId/name') {
      return {
        operationId: 'session.manage',
        target: {
          hostRef: host.authorityHostRef,
          agent: requiredString(req.params.agent),
          chatId: requiredString(req.params.chatId),
          action: 'rename',
        },
      }
    }
    if (
      method === 'GET' &&
      (path === '/rpc/hosts/:hostRef/sessions/:agent/:chatId/messages' ||
        path === '/rpc/hosts/:hostRef/sessions/:agent/:chatId/context-breakdown')
    ) {
      return {
        operationId: 'session.read',
        target: {
          hostRef: host.authorityHostRef,
          agent: requiredString(req.params.agent),
          chatId: requiredString(req.params.chatId),
        },
      }
    }
    if (method === 'GET' && path === '/rpc/hosts/:hostRef/models') {
      return {
        operationId: 'model.read',
        target: {
          hostRef: host.authorityHostRef,
          agent: requiredString(req.query.agent),
          chatId: requiredString(req.query.chatId),
        },
      }
    }
    if (method === 'POST' && path === '/rpc/hosts/:hostRef/model') {
      const body = record(req.body)
      return {
        operationId: 'model.select',
        target: {
          hostRef: host.authorityHostRef,
          agent: requiredString(body.agent),
          chatId: requiredString(body.chatId),
          provider: requiredString(body.provider),
          model: requiredString(body.model),
        },
      }
    }
    if (
      method === 'GET' &&
      (path === '/rpc/hosts/:hostRef/activity' || path === '/rpc/hosts/:hostRef/activity/stream')
    ) {
      const visibility = req.query.visibility === 'host_all' ? 'host_all' : 'caller_path'
      return {
        operationId: visibility === 'host_all' ? 'host.activity.read_all' : 'host.activity.read',
        target: { hostRef: host.authorityHostRef, visibility },
      }
    }
  }

  // Discovery and later PR 2 partitions are intentionally not made v2-capable
  // by this adapter. In particular, a catalog token is not action authority.
  throw new RouteActionBindingError('unsupported_route')
}

export function bindRouteActionV2(
  req: AuthedRequest,
  claims: UserDelegationV2Claims
): BoundActionV2 {
  const candidate = candidateForRequest(req)
  if (
    !claims.operationIds.includes(candidate.operationId) ||
    !claims.scopes.includes(actionOperationScope(candidate.operationId))
  ) {
    throw new RouteActionBindingError('invalid_binding')
  }
  let target: CanonicalActionTarget
  try {
    target = validateActionOperationTarget({
      operationId: candidate.operationId,
      resource: claims.resource,
      operationTarget: candidate.target,
    })
  } catch {
    throw new RouteActionBindingError('invalid_binding')
  }
  const signedTarget = claims.targets[candidate.operationId]
  const signedHash = claims.targetHashes[candidate.operationId]
  const targetHash = hashActionTarget(target)
  if (
    signedHash !== targetHash ||
    canonicalActionTargetJson(signedTarget) !== canonicalActionTargetJson(target)
  ) {
    throw new RouteActionBindingError('invalid_binding')
  }
  return Object.freeze({ operationId: candidate.operationId, target, targetHash })
}

const UNAVAILABLE_V2_DERIVED_VIEW_OPERATIONS = new Set([
  'sandbox.open',
  'sandbox.reconnect',
  'remote_desktop.open',
  'remote_desktop.reconnect',
])

/**
 * Keeps v2 derived-view work unavailable until a consumer-frequency policy is
 * approved. Authentication must run first; exact local binding still wins
 * over this capability gate, and legacy callers pass through unchanged.
 */
export function rejectUnadmittedV2DerivedView(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): void {
  const claims = req.userDelegationV2
  if (!claims) {
    next()
    return
  }

  try {
    const bound = bindRouteActionV2(req, claims)
    if (!UNAVAILABLE_V2_DERIVED_VIEW_OPERATIONS.has(bound.operationId)) {
      res.status(400).json({ error: 'invalid_binding' })
      return
    }
  } catch (error) {
    if (error instanceof RouteActionBindingError) {
      res.status(400).json({ error: 'invalid_binding' })
      return
    }
    res.status(503).json({ error: 'authority_unavailable' })
    return
  }

  res.status(503).json({ error: 'authority_unavailable' })
}

export function sendCheckpointError(res: Response, error: ActionAuthorityCheckpointError): void {
  if (error.rateLimit) {
    for (const [name, value] of Object.entries(error.rateLimit.headers)) {
      if (value) res.setHeader(name, value)
    }
  }
  res.status(error.status).json({
    error: error.code,
    ...(error.rateLimit ? { retryAfterSeconds: error.rateLimit.retryAfterSeconds } : {}),
    ...(error.currentAuthorizationRevision
      ? { currentAuthorizationRevision: error.currentAuthorizationRevision }
      : {}),
  })
}

export async function authorizeBoundRequestV2(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
  options: {
    authorize?: (
      claims: UserDelegationV2Claims,
      bound: BoundActionV2,
      options?: {
        hostMessageAdmission?: HostMessageAdmissionCheckpointContext
        onHostMessageAdmissionReceipt?: (receipt: string) => void
      }
    ) => Promise<AuthorizedActionV2>
  } = {}
): Promise<void> {
  if (!bindBoundRequestV2(req, res)) return
  await authorizePreparedBoundRequestV2(req, res, next, options)
}

/** Perform the existing exact local binding phase without contacting Control API. */
export function bindBoundRequestV2(req: AuthedRequest, res: Response): boolean {
  const claims = req.userDelegationV2
  if (!claims) {
    res.status(401).json({ error: 'Unauthorized' })
    return false
  }
  try {
    req.boundActionV2 = bindRouteActionV2(req, claims)
  } catch (error) {
    if (error instanceof RouteActionBindingError) {
      res.status(400).json({ error: 'invalid_binding' })
      return false
    }
    res.status(503).json({ error: 'authority_unavailable' })
    return false
  }
  return true
}

/** Execute the existing remote checkpoint for a locally bound action. */
export async function authorizePreparedBoundRequestV2(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
  options: {
    authorize?: (
      claims: UserDelegationV2Claims,
      bound: BoundActionV2,
      options?: {
        hostMessageAdmission?: HostMessageAdmissionCheckpointContext
        onHostMessageAdmissionReceipt?: (receipt: string) => void
      }
    ) => Promise<AuthorizedActionV2>
  } = {}
): Promise<void> {
  const claims = req.userDelegationV2
  const bound = req.boundActionV2
  if (!claims || !bound) {
    res.status(400).json({ error: 'invalid_binding' })
    return
  }
  req.boundActionV2 = bound
  if (bound.operationId === 'chat.message.invoke' && !req.hostMessageAdmissionRetryContext) {
    req.hostMessageAdmissionRetryContext = {
      sendNonce: randomBytes(32).toString('base64url'),
      delegationExpiresAt: claims.exp,
    }
  }
  const authorized = await authorizeBoundActionV2(req, res, options.authorize)
  if (authorized) next()
}

/** Performs only the pure exact local route/delegation binding for a staged Host-ref route. */
export function bindDeferredHostRouteActionV2(req: AuthedRequest, res: Response): boolean {
  const claims = req.userDelegationV2
  if (!claims) return true
  if (req.boundActionV2) return true

  let bound: BoundActionV2
  try {
    if (!req.deferHostV2Checkpoint) throw new RouteActionBindingError('invalid_binding')
    bound = bindRouteActionV2(req, claims)
  } catch (error) {
    if (error instanceof RouteActionBindingError) {
      res.status(400).json({ error: 'invalid_binding' })
    } else {
      res.status(503).json({ error: 'authority_unavailable' })
    }
    return false
  }

  req.boundActionV2 = bound
  return true
}

/** Runs the existing remote checkpoint only after the route's local gates pass. */
export async function authorizeDeferredHostRouteActionV2(
  req: AuthedRequest,
  res: Response
): Promise<boolean> {
  if (!req.userDelegationV2) return true
  if (!req.boundActionV2 && !bindDeferredHostRouteActionV2(req, res)) return false
  return authorizeBoundActionV2(req, res)
}

async function authorizeBoundActionV2(
  req: AuthedRequest,
  res: Response,
  authorize: (
    claims: UserDelegationV2Claims,
    bound: BoundActionV2,
    options?: {
      hostMessageAdmission?: HostMessageAdmissionCheckpointContext
      onHostMessageAdmissionReceipt?: (receipt: string) => void
    }
  ) => Promise<AuthorizedActionV2> = authorizeActionV2
): Promise<boolean> {
  const claims = req.userDelegationV2
  const bound = req.boundActionV2
  if (!claims || !bound) {
    res.status(401).json({ error: 'Unauthorized' })
    return false
  }
  if (bound.operationId === 'chat.message.invoke' && !req.hostMessageAdmissionRetryContext) {
    req.hostMessageAdmissionRetryContext = {
      sendNonce: randomBytes(32).toString('base64url'),
      delegationExpiresAt: claims.exp,
    }
  }
  const admissionContext = req.hostMessageAdmissionRetryContext
  try {
    req.authorizedActionV2 = await authorize(
      claims,
      bound,
      admissionContext
        ? {
            hostMessageAdmission: admissionContext,
            onHostMessageAdmissionReceipt: receipt => {
              req.hostMessageAdmissionRetryContext = Object.freeze({
                ...admissionContext,
                receipt,
              })
            },
          }
        : undefined
    )
    return true
  } catch (error) {
    if (error instanceof ActionAuthorityCheckpointError) {
      sendCheckpointError(res, error)
    } else {
      res.status(503).json({ error: 'authority_unavailable' })
    }
    return false
  }
}

export function trustedEdgeActionContextHeader(req: AuthedRequest): string | undefined {
  return req.authorizedActionV2?.trustedEdgeHeader
}

export function runtimeHostEdgeContext(
  req: AuthedRequest,
  extra: {
    requestId?: string
    directRunBinding?: {
      runId: string
      sessionId: string
      origin: 'direct_chat' | 'channel_event' | 'api'
    }
  } = {}
): {
  accessScope?: 'team' | 'user'
  teamId?: string | null
  requestId?: string
  directRunBinding?: {
    runId: string
    sessionId: string
    origin: 'direct_chat' | 'channel_event' | 'api'
  }
  authorizedActionV2?: AuthorizedActionV2
} {
  const authorized = req.authorizedActionV2
  // A checkpointed V2 action selects the authenticated path. Never downgrade
  // because its destination is missing or malformed; the resolver fails closed.
  if (authorized) return { ...extra, authorizedActionV2: authorized }
  if (req.userDelegationV2) throw new RouteActionBindingError('invalid_binding')
  return {
    ...extra,
    teamId: req.auth?.teamId ?? null,
  }
}
