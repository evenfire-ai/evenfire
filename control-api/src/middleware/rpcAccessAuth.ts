import { NextFunction, Request, Response } from 'express'
import { RpcAccessClaims, RpcScope } from '../profileTypes.js'
import {
  type ResourceAccessClaims,
  verifyResourceAccessToken,
} from '../utils/auth/resourceAccessToken.js'
import { verifyRpcAccessToken } from '../utils/auth/rpcAuthToken.js'

type RpcAuthedRequest = Request & {
  rpcAuth?: RpcAccessClaims
}

/** Either token of `requireValidHostAccessToken`. */
export type HostAccessAuthedRequest = RpcAuthedRequest & { resourceAuth?: ResourceAccessClaims }

type RpcTokenMatchFailure = 'claims_missing' | 'subject_mismatch' | 'host_claim_missing'
type RpcTokenMatchFailureHandler = (
  req: RpcAuthedRequest,
  res: Response,
  reason: RpcTokenMatchFailure
) => void

export function extractRpcAccessToken(req: Request): string {
  return String(req.header('x-rpc-access-token') || '').trim()
}

/**
 * The one writer of a 401 about the user's own token or session. The code is what
 * tells it from every other 401 that this service can answer (its service gate,
 * or one of the Kubernetes API that the error handler relays): rpc-proxy asks the
 * user for another token only when it is there.
 */
export function refuseUserToken(res: Response, code: 'invalid_token' | 'session_not_live'): void {
  res.status(401).json({ error: 'Unauthorized', code })
}

/** A token for one resource, or else an RPC access token with one of `scopes`. */
export function requireValidHostAccessToken(scopes: RpcScope[]) {
  const requireRpcAccessToken = requireValidRpcAccessTokenAny(scopes)
  return (req: HostAccessAuthedRequest, res: Response, next: NextFunction): void => {
    const claims = verifyResourceAccessToken(extractRpcAccessToken(req))
    if (!claims) {
      requireRpcAccessToken(req, res, next)
      return
    }
    req.resourceAuth = claims
    next()
  }
}

export function requireValidRpcAccessToken(scope: RpcScope = 'mcp:servers:list') {
  return (req: RpcAuthedRequest, res: Response, next: NextFunction): void => {
    const token = extractRpcAccessToken(req)
    if (!token || token.length > 4096) {
      refuseUserToken(res, 'invalid_token')
      return
    }

    const claims = verifyRpcAccessToken(token)
    if (!claims || claims.typ !== 'user') {
      refuseUserToken(res, 'invalid_token')
      return
    }
    if (!claims.scopes.includes(scope)) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }

    req.rpcAuth = claims
    next()
  }
}

export function requireValidRpcAccessTokenAny(scopes: RpcScope[]) {
  return (req: RpcAuthedRequest, res: Response, next: NextFunction): void => {
    const token = extractRpcAccessToken(req)
    if (!token || token.length > 4096) {
      refuseUserToken(res, 'invalid_token')
      return
    }

    const claims = verifyRpcAccessToken(token)
    if (!claims || claims.typ !== 'user') {
      refuseUserToken(res, 'invalid_token')
      return
    }
    if (!scopes.some(scope => claims.scopes.includes(scope))) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }

    req.rpcAuth = claims
    next()
  }
}

export function requireRpcTokenUserMatch(
  paramName = 'userId',
  onFailure?: RpcTokenMatchFailureHandler
) {
  return (req: RpcAuthedRequest, res: Response, next: NextFunction): void => {
    const claims = req.rpcAuth
    const userId = String(req.params?.[paramName] || '').trim()
    if (!claims || !userId || claims.sub !== userId) {
      const reason: RpcTokenMatchFailure = claims ? 'subject_mismatch' : 'claims_missing'
      if (onFailure) {
        onFailure(req, res, reason)
        return
      }
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    next()
  }
}

export function requireRpcTokenHostMatch(
  paramName = 'hostRef',
  onFailure?: RpcTokenMatchFailureHandler
) {
  return (req: RpcAuthedRequest, res: Response, next: NextFunction): void => {
    const claims = req.rpcAuth
    const hostRef = String(req.params?.[paramName] || '').trim()
    if (!claims || !hostRef || !claims.hostRefs.includes(hostRef)) {
      const reason: RpcTokenMatchFailure = claims ? 'host_claim_missing' : 'claims_missing'
      if (onFailure) {
        onFailure(req, res, reason)
        return
      }
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    next()
  }
}
