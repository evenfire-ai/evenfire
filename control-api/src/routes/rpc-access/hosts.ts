import { type NextFunction, type Response, Router } from 'express'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import { K8sGateway } from '../../k8s.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import {
  type HostAccessAuthedRequest,
  requireValidHostAccessToken,
} from '../../middleware/rpcAccessAuth.js'
import { authorizeRpcHostAccess } from '../../services/access/rpcHostAccessAuthorizer.js'
import {
  type HostLifecycleView,
  WAKE_REQUESTED_ANNOTATION,
  wakeHost,
} from '../../services/hostWakeAction.js'
import { denyHostAccess } from './users.js'

export { WAKE_REQUESTED_ANNOTATION }

type WakeResponse = Response<unknown, { host: HostLifecycleView }>

/**
 * Lets the request on only when the user reaches the Host now and the Host is
 * enabled. The Host it read is the one to wake, so a wake reads it once.
 */
function authorizeWake(gateway: K8sGateway) {
  return async (
    req: HostAccessAuthedRequest,
    res: WakeResponse,
    next: NextFunction
  ): Promise<void> => {
    try {
      const claims = req.resourceAuth ?? req.rpcAuth
      if (!claims) {
        denyHostAccess(req, res, 'claims_missing')
        return
      }
      const hostRef = String(req.params.hostRef || '').trim()
      const authorization = await authorizeRpcHostAccess(gateway, claims, claims.sub, hostRef, pool)
      if (!authorization.authorized) {
        denyHostAccess(req, res, authorization.reason)
        return
      }
      res.locals.host = authorization.host
      next()
    } catch (error) {
      next(error)
    }
  }
}

export function createRpcAccessHostsRouter(gateway: K8sGateway): Router {
  const router = Router()
  router.post(
    '/rpc/hosts/:hostRef/wake',
    requireValidHostAccessToken(['host:wake:write']),
    // Before the limit, which is one per Host for every user: someone without
    // access must not use up the wakes of those who have it.
    authorizeWake(gateway),
    rateLimitMiddleware({
      bucketType: 'host_wake',
      maxPerMinute: config.hostWakeRlPerMin,
      getBucketKey: req => {
        const hostRef = String(req.params?.hostRef || '').trim()
        return hostRef ? `host-wake:${hostRef}` : null
      },
      onBackendUnavailable: 'process-memory',
    }),
    async (req, res: WakeResponse, next) => {
      const hostRef = String(req.params.hostRef || '').trim()
      try {
        const result = await wakeHost(gateway, hostRef, res.locals.host)
        if (result.kind === 'unknown') {
          res.status(404).json({ status: 'unknown' })
          return
        }
        if (result.kind === 'not-stateless') {
          res.status(409).json({ status: 'not-stateless' })
          return
        }
        req.log?.info(
          {
            event: 'host_wake_requested',
            hostRef: hostRef.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 253),
            result: result.kind,
            wakeGeneration: result.wakeGeneration,
          },
          'host wake requested'
        )
        if (result.kind === 'active') {
          res.status(200).json({
            status: 'active',
            ...(result.wakeGeneration !== null ? { wakeGeneration: result.wakeGeneration } : {}),
          })
          return
        }
        res.status(202).json({
          status: 'wake-requested',
          wakeGeneration: result.wakeGeneration,
        })
      } catch (error) {
        next(error)
      }
    }
  )
  return router
}
