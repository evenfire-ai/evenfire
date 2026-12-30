import { NextFunction, Request, Response } from 'express'
import type {
  AuthorizedActionV2,
  BoundActionV2,
  HostMessageAdmissionRetryContext,
} from '../actionAuthorityV2.js'
import { verifyRpcToken } from '../authToken.js'
import { config } from '../config.js'
import { hostRpcRoutePreflight } from '../hostRpcPreflight.js'
import type { HostRpcPreflight } from '../hostRpcPreflight.js'
import {
  type AccessResource,
  type ResourceAccessClaims,
  tokenDeclaresResource,
  verifyResourceAccessToken,
} from '../resourceAccessToken.js'
import {
  authorizeBoundRequestV2,
  authorizePreparedBoundRequestV2,
  bindBoundRequestV2,
} from '../routeActionBindingV2.js'
import { respondUserTokenRefused } from '../services/controlApiRefusal.js'
import { RpcAccessClaims, RpcScope } from '../types.js'
import {
  type UserDelegationV2Claims,
  tokenDeclaresV2,
  verifyUserDelegationV2,
} from '../userDelegationV2.js'
import { validateHostRef } from './hostRefValidation.js'
import { jsonBody } from './jsonBody.js'

export type AuthedRequest = Request & {
  auth?: RpcAccessClaims
  /** Set when the request came with a token for one resource, which is the one of the route. */
  resourceAccess?: ResourceAccessClaims
  userDelegationV2?: UserDelegationV2Claims
  /** Locally bound action retained only while a staged Host-RPC preflight runs. */
  boundActionV2?: BoundActionV2
  /** Canonically parsed Spec 65 request, retained across remote checkpoint. */
  hostRpcPreflight?: HostRpcPreflight
  authorizedActionV2?: AuthorizedActionV2
  deferHostV2Checkpoint?: boolean
  /** Per-inbound-request receipt; never pass this into shared wake coordination. */
  hostMessageAdmissionRetryContext?: HostMessageAdmissionRetryContext
}

export function extractAuthToken(req: Request): string {
  const raw = String(req.headers.authorization || '').trim()
  if (/^bearer\s+/i.test(raw)) {
    return raw.replace(/^bearer\s+/i, '').trim()
  }
  return ''
}

/**
 * Whether the route is about the resource of the token. A route that names no
 * resource admits no such token.
 */
function isRouteForResource(req: Request, resource: AccessResource): boolean {
  const { hostRef, recipeNs, recipeName, mcpServerName } = req.params
  const path = String(req.route?.path)
  if (hostRef !== undefined) {
    // control-api wakes a Host by a scope, and this token has none.
    return !path.endsWith('/wake') && resource.kind === 'host' && resource.ref === hostRef
  }
  if (recipeName !== undefined) {
    // Only a delegation v2 reconnects, so another token would not help either.
    return (
      !path.endsWith('/reconnect') &&
      resource.kind === 'recipe' &&
      resource.namespace === recipeNs &&
      resource.name === recipeName
    )
  }
  // The account of an MCP server belongs to the user: a token for any Host says who it is.
  return mcpServerName !== undefined && resource.kind === 'host'
}

export function requireRpcAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = extractAuthToken(req)
  if (!token || token.length > config.maxTokenLength) {
    respondUserTokenRefused(res, 'invalid_token')
    return
  }

  if (tokenDeclaresV2(token)) {
    const delegation = verifyUserDelegationV2(token)
    if (!delegation) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    req.userDelegationV2 = delegation
    // Deliberately authority-empty compatibility projection. Existing handlers
    // consume only the common subject/expiry fields; v2 authorization happens
    // in authorizeBoundRequestV2 below, never through legacy RpcScope values.
    req.auth = {
      sub: delegation.sub,
      typ: 'user',
      accessScope: 'user',
      teamId: null,
      scopes: [],
      hostRefs: [delegation.resource.logicalId],
      jti: delegation.jti,
      iat: delegation.iat,
      exp: delegation.exp,
    }
    next()
    return
  }

  if (tokenDeclaresResource(token)) {
    const claims = verifyResourceAccessToken(token)
    if (!claims) {
      respondUserTokenRefused(res, 'invalid_token')
      return
    }
    if (!isRouteForResource(req, claims.res)) {
      res.status(403).json({ error: 'resource_mismatch' })
      return
    }
    req.resourceAccess = claims
    // The token carries no permission, so nothing that asks for a scope, such as
    // waking a Host, may find one here.
    req.auth = {
      sub: claims.sub,
      typ: 'user',
      accessScope: 'user',
      teamId: null,
      scopes: [],
      hostRefs: claims.res.kind === 'host' ? [claims.res.ref] : [],
      jti: claims.jti,
      iat: claims.iat,
      exp: claims.exp,
    }
    next()
    return
  }

  const claims = verifyRpcToken(token)
  if (!claims) {
    respondUserTokenRefused(res, 'invalid_token')
    return
  }
  if (claims.typ !== 'user') {
    res.status(403).json({ error: 'Forbidden: user token required' })
    return
  }

  req.auth = claims
  next()
}

/**
 * Whether the request may do what `scope` stands for. Reaching a resource is
 * being let into all its operations, so its token needs none.
 */
export function admitsScope(req: AuthedRequest, scope: RpcScope): boolean {
  return req.resourceAccess !== undefined || (req.auth?.scopes.includes(scope) ?? false)
}

export function requireScope(scope: RpcScope, options: { deferHostV2Checkpoint?: boolean } = {}) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (req.userDelegationV2) {
      if (options.deferHostV2Checkpoint) {
        // Spec 61 Host-ref routes complete their exact local binding and W1
        // inside the route's established validation point before checkpoint I/O.
        req.deferHostV2Checkpoint = true
        next()
        return
      }
      void authorizeBoundRequestV2(req, res, next)
      return
    }
    if (!admitsScope(req, scope)) {
      res.status(403).json({ error: 'Forbidden: missing scope' })
      return
    }
    next()
  }
}

/** Local-only scope/binding stage for the Spec 65 preflight routes. */
export function bindHostRpcScope(scope: RpcScope) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (req.userDelegationV2) {
      if (bindBoundRequestV2(req, res)) next()
      return
    }
    if (!admitsScope(req, scope)) {
      res.status(403).json({ error: 'Forbidden: missing scope' })
      return
    }
    next()
  }
}

/** Run the remote action checkpoint after canonical Spec 65 route preflight. */
export function checkpointBoundHostRpcAction(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!req.userDelegationV2) return next()
  void authorizePreparedBoundRequestV2(req, res, next)
}

/** Spec 65 routes only: auth was already run, then local scope/binding, preflight, checkpoint. */
export function requireHostRpcPreflightScope(scope: RpcScope) {
  const bindScope = bindHostRpcScope(scope)
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    bindScope(req, res, error => {
      if (error) return next(error)
      runHostRpcPreflightCheckpoint(req, res, next)
    })
  }
}

/**
 * Preserve legacy scope-before-body precedence while v2 keeps parser-before-binding precedence.
 * Both variants run the same canonical preflight, W1, and checkpoint stages afterward.
 */
export function requireHostRpcJsonBodyPreflightScope(scope: RpcScope) {
  const bindScope = bindHostRpcScope(scope)
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const bindThenPreflight = (): void => {
      bindScope(req, res, error => {
        if (error) return next(error)
        runHostRpcPreflightCheckpoint(req, res, next)
      })
    }
    if (req.userDelegationV2) {
      jsonBody(req, res, error => {
        if (error) return next(error)
        bindThenPreflight()
      })
      return
    }
    bindScope(req, res, error => {
      if (error) return next(error)
      jsonBody(req, res, parseError => {
        if (parseError) return next(parseError)
        runHostRpcPreflightCheckpoint(req, res, next)
      })
    })
  }
}

/** W1 path for Spec 61 routes outside the Spec 65 admission class (artifacts). */
export function requireHostRefCheckpointScope(scope: RpcScope) {
  const bindScope = bindHostRpcScope(scope)
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    bindScope(req, res, error => {
      if (error) return next(error)
      if (!validateHostRef(req, res)) return
      checkpointBoundHostRpcAction(req, res, next)
    })
  }
}

/** W1 after a route-specific deterministic validator, before the remote checkpoint. */
export function runHostRefCheckpoint(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!validateHostRef(req, res)) return
  checkpointBoundHostRpcAction(req, res, next)
}

export function runHostRpcPreflightCheckpoint(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): void {
  hostRpcRoutePreflight(req, res, error => {
    if (error) return next(error)
    if (!validateHostRef(req, res)) return
    checkpointBoundHostRpcAction(req, res, next)
  })
}

export function requireV2SessionSearch(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!req.userDelegationV2) {
    res.status(403).json({ error: 'User delegation v2 required for session search' })
    return
  }
  next()
}

/**
 * Public rpc-proxy requests cannot supply trusted edge authorization context.
 * Strip the entire namespace before any route can inspect or forward it.
 */
export function stripInboundTrustedEdgeHeaders(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  for (const name of Object.keys(req.headers)) {
    if (name.toLowerCase().startsWith('x-clerum-edge-')) delete req.headers[name]
  }
  next()
}
