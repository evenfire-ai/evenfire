import { Router } from 'express'
import { z } from 'zod'
import { pool } from '../../db.js'
import {
  type ExternalAuthedRequest,
  handleExternalSessionBackendFailure,
  requireExternalSessionRateLimitContext,
} from '../../middleware/externalSessionAuth.js'
import { requireAuthenticatedExternalUserRateLimitContext } from '../../middleware/externalUserRateLimitPolicy.js'
import {
  accessResourceSchema,
  isResourceAccessAllowed,
} from '../../services/access/resourceAccess.js'
import { runExternalSessionDatabaseOperation } from '../../services/auth/sessionDatabaseFailure.js'
import { issueResourceAccessToken } from '../../utils/auth/resourceAccessToken.js'
import { externalSessionClient } from './auth.js'

// Strict: a request that names more than one resource is refused, not narrowed.
const requestSchema = z.strictObject({ resource: accessResourceSchema })

export function createExternalResourceTokenRouter(): Router {
  const router = Router()

  router.post(
    '/external/rpc/resource-token',
    requireExternalSessionRateLimitContext({ purpose: 'protected', client: externalSessionClient }),
    requireAuthenticatedExternalUserRateLimitContext,
    async (req: ExternalAuthedRequest, res, next) => {
      try {
        const request = requestSchema.safeParse(req.body)
        if (!request.success) return res.status(400).json({ error: 'invalid_resource' })
        const { resource } = request.data

        const session = req.externalSessionAuthentication!.authorityContext
        if (session.contract !== 'v2') {
          return res.status(403).json({ error: 'session_v2_required' })
        }

        const allowed = await runExternalSessionDatabaseOperation(() =>
          isResourceAccessAllowed(pool, session.userId, resource)
        )
        // Also the answer for a resource that does not exist: the route must not
        // tell which names are taken.
        if (!allowed) return res.status(403).json({ error: 'resource_access_denied' })

        res.setHeader('Cache-Control', 'no-store')
        return res
          .status(200)
          .json(
            issueResourceAccessToken(
              { sub: session.userId, sid: session.sid, sv: session.sessionVersion },
              resource
            )
          )
      } catch (error) {
        return handleExternalSessionBackendFailure(error, req, res, next)
      }
    }
  )

  return router
}
