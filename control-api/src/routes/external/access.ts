import { Router } from 'express'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import type { K8sGateway } from '../../k8s.js'
import { createExternalClientRateLimiters } from '../../middleware/externalClientIdentity.js'
import {
  type ExternalAuthedRequest,
  markAuthorityUnavailable,
  requireValidExternalSessionToken,
} from '../../middleware/externalSessionAuth.js'
import { rootLogger } from '../../observability/logger.js'
import { readAccessCatalog } from '../../services/access/accessCatalog.js'
import { parseCatalogSections } from '../../services/access/catalogSections.js'
import { isReadTimeout } from '../../services/access/readDeadline.js'
import { userAccessCapabilityManifest } from '../../services/access/userAccessPolicy.js'
import { resolveEffectiveUserAccessPolicy } from '../../services/access/userAccessRuntimePolicy.js'
import {
  ExternalSessionBackendUnavailableError,
  externalSessionDatabaseFailure,
  isExternalSessionBackendUnavailableError,
} from '../../services/auth/sessionDatabaseFailure.js'

export function createExternalAccessRouter(gateway: K8sGateway): Router {
  const router = Router()
  const externalAccessRateLimits = createExternalClientRateLimiters(
    'users',
    config.approvalRlExternalClientIpPerMin,
    config.approvalRlExternalEdgePerMin
  )
  router.use('/external/access', ...externalAccessRateLimits)

  router.get(
    '/external/access/capabilities',
    requireValidExternalSessionToken,
    asyncHandler(async (req: ExternalAuthedRequest, res) => {
      const policy = await resolveEffectiveUserAccessPolicy()
      res.status(200).json({
        contractVersion: '2',
        currentSessionContract: req.externalAuth!.sessionContract ?? 'v1',
        ...userAccessCapabilityManifest(policy),
      })
    })
  )

  router.get(
    '/external/access/catalog',
    requireValidExternalSessionToken,
    asyncHandler(async (req: ExternalAuthedRequest, res) => {
      const sections = parseCatalogSections(req.query.sections)
      if (!sections) {
        res.status(400).json({ error: 'invalid_sections' })
        return
      }
      try {
        const catalog = await readAccessCatalog({
          db: pool,
          gateway,
          userId: req.externalAuth!.userId,
          sections,
          log: req.log ?? rootLogger,
        })
        res.status(200).json(catalog)
      } catch (error) {
        const failure = isReadTimeout(error)
          ? new ExternalSessionBackendUnavailableError(error)
          : externalSessionDatabaseFailure(error)
        if (!isExternalSessionBackendUnavailableError(failure)) throw error
        markAuthorityUnavailable(req, res, failure, 'external_access_catalog_authority_unavailable')
        res.status(503).json({ error: 'authority_unavailable' })
      }
    })
  )

  return router
}
