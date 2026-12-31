import { type Request, type Response, Router } from 'express'
import { config } from '../../config.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import { rootLogger } from '../../observability/logger.js'
import { type AdminEffect, adminRoute, writeAsAdmin } from '../../services/identity/adminEffect.js'
import {
  type AttestInput,
  attestManifest,
  showManifest,
} from '../../services/identityMigration/manifest.js'
import {
  type ActorProof,
  IdentityMigrationError,
  type IdentityMigrationErrorCode,
  type ResolveInput,
  classifyAll,
  listPlans,
  resolvePlan,
} from '../../services/identityMigration/planStore.js'
import {
  RegistryStatusError,
  type RegistryStatusErrorCode,
  readRegistryStatus,
} from '../../services/identityMigration/registryConnection.js'

const logger = rootLogger.child({ module: 'identity-migration' })

const STATUS: Record<IdentityMigrationErrorCode | RegistryStatusErrorCode, number> = {
  idempotency_key_required: 400,
  invalid_idempotency_key: 400,
  invalid_resolution: 400,
  invalid_attestation: 400,
  reserved_user_id: 400,
  target_not_a_match: 400,
  member_not_shown: 400,
  member_still_active: 400,
  nothing_to_decide: 400,
  actor_not_current: 401,
  plan_not_found: 404,
  plan_revision_conflict: 409,
  observation_stale: 409,
  schema_not_complete: 409,
  registry_connected: 409,
  registry_not_connected: 409,
  registry_evidence_unverified: 409,
  not_self_hosted: 409,
  registry_url_not_configured: 409,
  registry_signing_material_unavailable: 409,
  idempotency_key_reused: 409,
  stored_plan_unreadable: 500,
  registry_status_unavailable: 502,
  identity_migration_busy: 503,
  migration_closed: 409,
}

const keyOf = (req: Request) => req.header('Idempotency-Key') ?? ''

type Answer = (actor: ActorProof, req: Request, res: Response) => Promise<unknown>

const handle = (action: string, effect: AdminEffect, answer: Answer) =>
  adminRoute(effect, async (req, res, next) => {
    const claims = (req as UiAuthedRequest).adminAuth
    if (!claims) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const actor = {
      adminId: claims.sub,
      sessionVersion: claims.sessionVersion ?? 0,
      jti: claims.jti,
      exp: claims.exp,
    }
    try {
      // Only a member account has a proof, and none administers before the switch.
      if (claims.proof) throw new IdentityMigrationError('migration_closed')
      res.status(200).json(await answer(actor, req, res))
    } catch (error) {
      if (!(error instanceof IdentityMigrationError || error instanceof RegistryStatusError)) {
        next(error)
        return
      }
      const detail = error instanceof IdentityMigrationError ? error.detail : {}
      logger.warn(
        { event: 'identity_migration_refused', action, code: error.code, actor: actor.adminId },
        'identity migration request refused'
      )
      res.status(STATUS[error.code]).json({ error: error.code, ...detail })
    }
  })

/**
 * So many calls a minute for one administrator. Only for reads: a link on another
 * site can make a browser send one. It cannot send a write, which needs a cookie
 * that browsers keep back there, and a header that no other origin may set. A
 * script that records hundreds of decisions is not slowed down.
 */
const limitFor = (bucketType: string, maxPerMinute: number) =>
  rateLimitMiddleware({
    bucketType,
    maxPerMinute,
    getBucketKey: req => {
      const adminId = (req as UiAuthedRequest).adminAuth?.sub
      return adminId ? `${bucketType}:${adminId}` : null
    },
    onBackendUnavailable: 'process-memory',
  })

/** Every call asks the Registry. */
const registryStatusLimit = limitFor(
  'identity_migration_registry_status',
  config.adminRegistryConnectStatusPerMin
)

/** Each of these works through all administrators and members, which takes seconds. */
const fullReadLimit = limitFor('identity_migration_full_read', 30)

/**
 * Prepares the move of administrators into the member accounts: what was found
 * about each one, what people decided and checked, and whether that is enough.
 * None of this changes an account. Once member accounts administer, the move is
 * over and every route here answers 409 `migration_closed`.
 *
 * The list of plans has the addresses of the administrator and of the members
 * in question, because whoever decides has to see whose accounts they are.
 * Nothing else here returns an address, and nothing logs one.
 */
export function createAdminIdentityMigrationRouter(): Router {
  const router = Router()

  router.get(
    '/admin/identity-migration/plans',
    fullReadLimit,
    handle('read', 'read', async (_actor, _req, res) => {
      res.setHeader('Cache-Control', 'private, no-store')
      return listPlans()
    })
  )

  router.post(
    '/admin/identity-migration/classify',
    handle('classify', 'database', (actor, req) =>
      writeAsAdmin(req, () => classifyAll(actor, keyOf(req)))
    )
  )

  router.post(
    '/admin/identity-migration/plans/:legacyAdminId/resolve',
    handle('resolve', 'database', (actor, req) => {
      const { legacyAdminId } = req.params
      // The body may repeat the administrator of the path, but not name another one.
      const { legacyAdminId: named = legacyAdminId } = req.body ?? {}
      if (named !== legacyAdminId) {
        throw new IdentityMigrationError('invalid_resolution', { field: 'legacyAdminId' })
      }
      // Nothing else is known about the body here. resolvePlan checks every field.
      const input = { ...req.body, legacyAdminId, idempotencyKey: keyOf(req) } as ResolveInput
      return writeAsAdmin(req, () => resolvePlan(actor, input))
    })
  )

  router.get(
    '/admin/identity-migration/manifest',
    fullReadLimit,
    handle('manifest', 'read', async (_actor, _req, res) => {
      res.setHeader('Cache-Control', 'private, no-store')
      return showManifest()
    })
  )

  router.post(
    '/admin/identity-migration/attest',
    handle('attest', 'database', (actor, req) =>
      // Nothing is known about the body here. attestManifest checks every field.
      writeAsAdmin(req, () =>
        attestManifest(actor, { ...req.body, idempotencyKey: keyOf(req) } as AttestInput)
      )
    )
  )

  router.get(
    '/admin/identity-migration/registry-status',
    registryStatusLimit,
    handle('registry_status', 'read', async (_actor, _req, res) => {
      res.setHeader('Cache-Control', 'private, no-store')
      return readRegistryStatus()
    })
  )

  return router
}
