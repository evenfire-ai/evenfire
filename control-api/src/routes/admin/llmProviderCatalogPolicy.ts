import { type Request, type Response, Router } from 'express'
import { z } from 'zod'
import { pool } from '../../db.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { rootLogger } from '../../observability/logger.js'
import {
  actingAdmin,
  adminActorOfText,
  adminActorText,
  resolveActorLabel,
} from '../../services/identity/adminActor.js'
import { adminRoute, writeAsAdmin } from '../../services/identity/adminEffect.js'
import {
  CatalogPolicyLockTimeoutError,
  type ProviderCatalogPolicy,
  isCatalogPolicyProvider,
  listProviderCatalogPolicy,
  setProviderAutoEnable,
  setProviderAutoEnableInTransaction,
} from '../../services/llmProviderCatalogSettings.js'

// `null` resets the provider to its code default; the key itself is required
// so an empty body cannot be read as a reset.
const setCatalogPolicySchema = z.object({ auto_enable: z.boolean().nullable() }).strict()

/** Sent verbatim; control-ui's tests read them from the generated wire contract. */
export const CATALOG_SYNC_IN_PROGRESS_STATUS = 503
export const CATALOG_SYNC_IN_PROGRESS_BODY = {
  error: 'catalog_sync_in_progress',
  message: 'a catalog sync is running and holds the policy lock; nothing was saved — retry shortly',
} as const

export const CATALOG_POLICY_NOT_FOUND_STATUS = 404
export const CATALOG_POLICY_NOT_FOUND_BODY = {
  error: 'not_found',
  message: 'provider has no catalog auto-enable policy',
} as const

const fallbackLog = rootLogger.child({ module: 'admin-llm-provider-catalog-policy' })

function sendZodError(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: 'invalid_request',
    details: error.issues.map(issue => ({
      field: issue.path.join('.') || '(root)',
      message: issue.message,
    })),
  })
}

/**
 * Adds the name of who last changed each policy, for member administrators. The name is
 * read after a change is stored, so a failure only leaves it out.
 */
async function withEditorNames(
  req: UiAuthedRequest,
  policies: ProviderCatalogPolicy[]
): Promise<Array<ProviderCatalogPolicy & { updated_by_name?: string | null }>> {
  if (!req.adminAuth?.proof) return policies
  const editors = new Set(policies.flatMap(policy => policy.updated_by ?? []))
  const names = new Map(
    await Promise.all(
      [...editors].map(async editor => {
        try {
          return [editor, await resolveActorLabel(pool, adminActorOfText(editor))] as const
        } catch (error) {
          const log = req.log ?? fallbackLog
          log.warn(
            {
              event: 'llm_provider_catalog_policy_editor_unnamed',
              editor,
              reason: safeErrorLogMessage(error),
            },
            'the name of who changed a catalog policy could not be read'
          )
          return [editor, null] as const
        }
      })
    )
  )
  return policies.map(policy => ({
    ...policy,
    updated_by_name: (policy.updated_by && names.get(policy.updated_by)) || null,
  }))
}

// Inherits the `/admin/*` control-ui admin auth gate (app.ts). The policy only
// decides whether NEWLY discovered models start enabled; existing rows and the
// runtime ConfigMap are untouched, so no re-materialization follows a toggle.
export function createAdminLlmProviderCatalogPolicyRouter(): Router {
  const router = Router()

  router.get(
    '/admin/llm-providers/catalog-policy',
    asyncHandler(async (req: Request, res: Response) => {
      const providers = await withEditorNames(req, await listProviderCatalogPolicy())
      res.status(200).json({ providers })
    })
  )

  router.put(
    '/admin/llm-providers/:provider/catalog-policy',
    adminRoute('database', async (req: Request, res: Response) => {
      const provider = req.params.provider
      if (!isCatalogPolicyProvider(provider)) {
        res.status(CATALOG_POLICY_NOT_FOUND_STATUS).json(CATALOG_POLICY_NOT_FOUND_BODY)
        return
      }
      const parsed = setCatalogPolicySchema.safeParse(req.body)
      if (!parsed.success) {
        sendZodError(res, parsed.error)
        return
      }
      const { adminAuth } = req as UiAuthedRequest
      const actor = adminAuth?.sub ? adminActorText(actingAdmin(adminAuth)) : 'admin'
      const log = req.log ?? fallbackLog
      let outcome
      try {
        const autoEnable = parsed.data.auto_enable
        outcome = await writeAsAdmin(req, db =>
          db
            ? setProviderAutoEnableInTransaction(db, provider, autoEnable, actor)
            : setProviderAutoEnable(provider, autoEnable, actor)
        )
      } catch (error) {
        if (error instanceof CatalogPolicyLockTimeoutError) {
          log.warn(
            { event: 'llm_provider_catalog_policy_lock_timeout', provider, actor },
            'catalog policy toggle timed out waiting for a running catalog sync'
          )
          res.status(CATALOG_SYNC_IN_PROGRESS_STATUS).json(CATALOG_SYNC_IN_PROGRESS_BODY)
          return
        }
        throw error
      }
      log.info(
        {
          event: 'llm_provider_catalog_policy_changed',
          provider,
          actor,
          previousAutoEnable: outcome.previousAutoEnable,
          autoEnable: outcome.policy.auto_enable,
          // Tells a reset (false) apart from setting the default explicitly.
          previousOverridden: outcome.previousOverridden,
          overridden: outcome.policy.overridden,
        },
        'llm provider catalog auto-enable policy changed'
      )
      const [policy] = await withEditorNames(req, [outcome.policy])
      res.status(200).json(policy)
    })
  )

  return router
}
