import { type Request, type Response, Router } from 'express'
import { z } from 'zod'
import {
  buildRebuildRegisterResponse,
  buildRebuildStatusResponse,
  buildUnknownNonceError,
  isValidHostRef,
  isValidNonce,
} from '@clerum/session-catalog-contract'
import { requireInternalControlJwt } from '../../../middleware/internalControlJwt.js'
import { mcpHostHttpMetrics } from '../../../middleware/mcpHostHttpMetrics.js'
import { rootLogger } from '../../../observability/logger.js'
import {
  type SessionCatalogRebuildDeps,
  readSessionCatalogRebuildStatus,
  registerSessionCatalogRebuild,
} from '../../../services/sessionCatalog/rebuildService.js'

export const SESSION_CATALOG_REBUILDS_PATH = '/auth/session-catalog/rebuilds'

const LOG_MODULE = 'session-catalog'
const fallbackLog = rootLogger.child({ module: LOG_MODULE })

function requestLog(req: Request) {
  return req.log?.child({ module: LOG_MODULE }) ?? fallbackLog
}

const hostRefSchema = z.string().refine(isValidHostRef)
const registerSchema = z.object({ hostRef: hostRefSchema, nonce: z.string().refine(isValidNonce) })
const statusQuerySchema = z.object({ hostRef: hostRefSchema })

// Only HCC registers and reads rebuilds: WRC provisions recipes and has no
// business with the 1st-party Host catalog.
function requireHccIssuer(req: Request, res: Response, route: string): boolean {
  const provisioner = req.internalControl!
  if (provisioner.iss === 'hcc') return true
  req.log?.info(
    {
      event: 'auth_denied',
      reason: 'issuer_not_allowed',
      route,
      iss: provisioner.iss,
      sub: provisioner.sub,
    },
    `non-hcc issuer on ${SESSION_CATALOG_REBUILDS_PATH}`
  )
  res.status(403).json({ error: 'issuer_not_allowed' })
  return false
}

/**
 * HCC's side of the session catalog rebuild: it registers the nonce it saw on
 * the Host annotation and reads the latest rebuild on every reconcile while it
 * is not terminal. control-api wakes the Host and writes the result
 * annotation; HCC never does either.
 */
export function createAuthSessionCatalogRebuildsRoutes(deps: SessionCatalogRebuildDeps): Router {
  const router = Router()

  router.post(
    SESSION_CATALOG_REBUILDS_PATH,
    mcpHostHttpMetrics('auth_session_catalog_rebuilds_register'),
    requireInternalControlJwt,
    (req, res, next) => {
      void (async () => {
        try {
          if (!requireHccIssuer(req, res, 'auth_session_catalog_rebuilds_register')) return
          const parsed = registerSchema.safeParse(req.body)
          if (!parsed.success) {
            res.status(400).json({ error: 'invalid_rebuild_request' })
            return
          }
          const { hostRef, nonce } = parsed.data
          const outcome = await registerSessionCatalogRebuild(hostRef, nonce, {
            ...deps,
            log: requestLog(req),
          })
          requestLog(req).info(
            {
              event: 'session_catalog_rebuild_registered',
              hostRef,
              nonce,
              created: outcome.created,
            },
            'session catalog rebuild registered'
          )
          res
            .status(outcome.created ? 201 : 200)
            .json(buildRebuildRegisterResponse({ status: outcome.status, latest: outcome.latest }))
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.get(
    SESSION_CATALOG_REBUILDS_PATH,
    mcpHostHttpMetrics('auth_session_catalog_rebuilds_status'),
    requireInternalControlJwt,
    (req, res, next) => {
      void (async () => {
        try {
          if (!requireHccIssuer(req, res, 'auth_session_catalog_rebuilds_status')) return
          const parsed = statusQuerySchema.safeParse({ hostRef: req.query.hostRef })
          if (!parsed.success) {
            res.status(400).json({ error: 'invalid_rebuild_request' })
            return
          }
          const status = await readSessionCatalogRebuildStatus(parsed.data.hostRef, {
            ...deps,
            log: requestLog(req),
          })
          if (!status) {
            res.status(404).json(buildUnknownNonceError())
            return
          }
          res.status(200).json(buildRebuildStatusResponse(status))
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  return router
}
