import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { pool } from '../db.js'
import { isAccessAllowed } from '../services/access/membershipGrants.js'
import {
  type AccessResource,
  type LiveResourceAccess,
  checkLiveResourceAccess,
  isSameResource,
} from '../services/access/resourceAccess.js'
import {
  type ResourceAccessClaims,
  verifyResourceAccessToken,
} from '../utils/auth/resourceAccessToken.js'
import { extractRpcAccessToken, refuseUserToken } from './rpcAccessAuth.js'

type ResourceTokenRequest = Request & { resourceToken?: ResourceAccessClaims }

/** What a route is about, read from the request before anything else looks at it. */
export interface ResourceTokenTarget {
  /** The user the caller names. Undefined when it names none: the token says who it is. */
  userId: unknown
  /** `any_host`: a token for any Host will do, and the access to that Host is not asked for. */
  resource: { kind: 'recipe'; namespace: unknown; name: unknown } | 'any_host'
}

export const denyRecipeAccess = (res: Response): void => {
  res.status(403).json({ error: 'recipe_acl_denied', code: 'recipe_acl_denied' })
}

/** Whether `live` lets the user into a recipe. When it does not, it has answered. */
export function admitsLiveRecipeAccess(live: LiveResourceAccess, res: Response): boolean {
  if (!live.sessionLive) {
    refuseUserToken(res, 'session_not_live')
    return false
  }
  if (!isAccessAllowed(live.access)) {
    denyRecipeAccess(res)
    return false
  }
  return true
}

/**
 * For a route that rpc-proxy calls on behalf of a user: when it relays the
 * user's resource token, the request goes on only if the token is for `target`,
 * its session is live and, for a recipe, the user still reaches it. Without the
 * header the route decides alone.
 */
export function admitResourceToken(target: (req: Request) => ResourceTokenTarget): RequestHandler {
  return async (req: ResourceTokenRequest, res: Response, next: NextFunction): Promise<void> => {
    if (req.header('x-rpc-access-token') === undefined) {
      next()
      return
    }
    const claims = verifyResourceAccessToken(extractRpcAccessToken(req))
    if (!claims) {
      refuseUserToken(res, 'invalid_token')
      return
    }
    const { userId, resource } = target(req)
    const isForTarget =
      (userId === undefined || userId === claims.sub) &&
      (resource === 'any_host'
        ? claims.res.kind === 'host'
        : isSameResource(claims.res, resource as AccessResource))
    if (!isForTarget) {
      req.log?.warn({ event: 'resource_token_mismatch' }, 'resource token is not for this request')
      res.status(403).json({ error: 'resource_mismatch', code: 'resource_mismatch' })
      return
    }
    try {
      const live = await checkLiveResourceAccess(pool, claims, claims.res)
      if (resource === 'any_host') {
        if (!live.sessionLive) {
          refuseUserToken(res, 'session_not_live')
          return
        }
      } else if (!admitsLiveRecipeAccess(live, res)) {
        return
      }
    } catch (error) {
      next(error)
      return
    }
    req.resourceToken = claims
    next()
  }
}

/** Whether `admitResourceToken` let this request in by its token. */
export const hasResourceToken = (req: Request): boolean =>
  (req as ResourceTokenRequest).resourceToken !== undefined
