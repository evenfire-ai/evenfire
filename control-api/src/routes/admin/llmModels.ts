import { type Request, type Response, Router } from 'express'
import { z } from 'zod'
import {
  type DbTransactionClient,
  advisoryLockModelName,
  boundCarrierTransactionIdleTimeout,
  withTransaction,
} from '../../db.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { rootLogger } from '../../observability/logger.js'
import { llmAllowlistConfigMapWriteFailuresTotal } from '../../observability/metrics.js'
import { actingAdmin, adminActorText } from '../../services/identity/adminActor.js'
import { adminRoute, beforeAdminEffect, writeAsAdmin } from '../../services/identity/adminEffect.js'
import {
  LlmAllowedModelConflictError,
  acknowledgeAttention,
  attentionAckSchema,
  attentionUnackSchema,
  createAllowedModel,
  createLlmAllowedModelSchema,
  deleteAllowedModel,
  getAllowedModel,
  listAllowedModels,
  listAttentionCandidates,
  unacknowledgeAttention,
  updateAllowedModel,
  updateLlmAllowedModelSchema,
} from '../../services/llmAllowedModels.js'
import { computeAttention } from '../../services/llmAttention.js'
import { catalogPruneFromGateway } from '../../services/llmCatalogPrune.js'
import {
  CatalogPublishAfterCommitError,
  getLastCatalogSyncRun,
  syncDiscoveredModels,
} from '../../services/llmCatalogSync.js'
import {
  consumerNamespacesFromConfig,
  modelConsumerSourcesFromGateway,
} from '../../services/llmModelConsumers.js'
import {
  type ModelImpact,
  computeModelImpact,
  modelImpactHasReferences,
  modelImpactSourcesFromGateway,
  modelImpactSourcesFromGatewayTx,
} from '../../services/llmModelImpact.js'

// The reductor lost the availability-reduction race: a live Host/grant reference
// to the pair was enumerated UNDER the advisory lock, so disabling/removing it
// would strand that reference (INV-1). Thrown from inside the carrier transaction
// so it ROLLS BACK (the mutation never persists) and mapped to the same
// 409 `model_in_use` body the gate has always returned.
class ModelInUseError extends Error {
  constructor(readonly impact: ModelImpact) {
    super('model_in_use')
    this.name = 'ModelInUseError'
  }
}

// The 409 message is unchanged (mini-spec §6: the response shape is byte-stable).
const MODEL_IN_USE_MESSAGE =
  'this model is still referenced by one or more Hosts or grants; retry with ?force=true to disable/remove it and leave those references pointing at a disabled/removed model'

// `id` is a UUID column; a malformed id would otherwise reach Postgres and
// raise 22P02 (→ 500). Treat a non-UUID id as a missing row (404).
const idSchema = z.string().uuid()
function isValidId(id: string): boolean {
  return idSchema.safeParse(id).success
}

function sendZodError(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: 'invalid_request',
    details: error.issues.map(issue => ({
      field: issue.path.join('.') || '(root)',
      message: issue.message,
    })),
  })
}

function handleServiceError(res: Response, error: unknown): boolean {
  if (error instanceof LlmAllowedModelConflictError) {
    res.status(409).json({ error: 'conflict', message: error.message })
    return true
  }
  return false
}

// `?force=true` opts the operator past the availability-reduction gate (Fase 3).
// Only the exact string `true` counts; absent / `false` / garbage / a repeated
// param (array) all read as NOT forced — fail-safe toward SHOWING the impact.
function isForced(req: Request): boolean {
  return req.query.force === 'true'
}

// Same exact-match rule as `?force`: only `includeAcknowledged=1` asks for the
// acknowledged items too.
function includesAcknowledged(req: Request): boolean {
  return req.query.includeAcknowledged === '1'
}

// Admin identity for the audit row. Auth is enforced upstream by the control-ui
// auth gate. The row has one text column, so it holds the UUID of an old
// administrator account and `canonical_admin:<uuid>` for a member account. Fall
// back defensively so a mutation is never silently unattributed.
function actorOf(req: Request): string {
  const { adminAuth } = req as UiAuthedRequest
  return adminAuth?.sub ? adminActorText(actingAdmin(adminAuth)) : 'admin'
}

const log = rootLogger.child({ module: 'admin-llm-models' })

export function createAdminLlmModelsRouter(gateway: K8sGateway): Router {
  const router = Router()

  // The commit of a mutation is its point of no return: what follows only completes
  // it and is not checked, the retries of the writer included.
  //
  // Anti-drift (spec §3-R3.4 / V7): after a committed mutation, re-materialize
  // the `clerum-llm-allowed-models` ConfigMap so runtime consumers see the
  // change without a redeploy. The write is best-effort (outside the PG txn)
  // with a short retry inside the writer; a persistent failure is loud — 503
  // to the operator + metric. The row is already committed, so the next
  // mutation or the boot reconcile converges. Returns true if a 503 was sent.
  async function materializeOrFail(res: Response): Promise<boolean> {
    try {
      await gateway.llmAllowedModelsConfigMap().materialize()
      return false
    } catch (err) {
      llmAllowlistConfigMapWriteFailuresTotal.inc({ phase: 'mutation' })
      log.error(
        {
          event: 'llm_allowlist_configmap_write_failed',
          phase: 'mutation',
          err: safeErrorLogMessage(err),
        },
        'llm allowed-models ConfigMap write failed after mutation'
      )
      res.status(503).json({
        error: 'configmap_write_failed',
        message:
          'the allowlist was saved but the ConfigMap could not be updated; runtime propagation is delayed — retry or it will reconcile on the next change/boot',
      })
      return true
    }
  }

  // The exact set of namespaces a Host or a WorkflowRecipe can occupy (see
  // `consumerNamespacesFromConfig`), passed explicitly (not the `'*'` sentinel)
  // so the impact enumeration LISTs each namespace fail-loud instead of
  // swallowing per-namespace LIST errors — see llmModelImpact.ts.
  const consumerNamespaces = consumerNamespacesFromConfig()
  const { hostNamespaces } = consumerNamespaces

  // Live references to a `(provider, model)` pair, enumerated from the real
  // producers (K8s Host LIST + grant SQL). The `?force`/attention seam shares
  // this single module (regla D4).
  const impactSources = modelImpactSourcesFromGateway(gateway, hostNamespaces)

  // Every consumer of a pair (the impact references plus prompt targets,
  // WorkflowRecipes and all-models Hosts), for the attention feed.
  const consumerSources = modelConsumerSourcesFromGateway(gateway, consumerNamespaces)

  // The on-demand sync runs the same prune as the cron, so both behave alike.
  const catalogPrune = catalogPruneFromGateway(gateway)

  // Availability-reduction gate (Fase 3), now SERIALIZED (R1-H3 fase 1). A DELETE
  // (always), a PUT that flips `enabled` true→false, or a PUT that RENAMES an
  // enabled pair (its old identity leaves the ConfigMap on re-materialize) yanks
  // the model out of the runtime allowlist ConfigMap. The caller computes the
  // impact over whichever pair leaves — the OLD one on rename.
  //
  // The whole gate runs inside a carrier transaction that HOLDS the per-model-name
  // advisory lock across the impact read AND the mutation, so a concurrent host
  // create/update cannot slip a reference in between (INV-1). Grants are read on
  // the transaction client; Hosts are LISTed LIVE from K8s under the lock. If any
  // Host/grant still references the pair, a `ModelInUseError` rolls the
  // transaction back — nothing is mutated — and the caller answers 409 WITH the
  // impact body. `?force=true` never reaches here (the caller mutates without the
  // lock, deliberately renouncing INV-1 — mini-spec §6).
  //
  // The administrator is checked right before the mutation, on this client and
  // without a lock: the LIST before it can take longer than their row may stay
  // locked. A demotion that commits after the check counts as later.
  async function gatedReduce<T>(
    req: Request,
    provider: string,
    model: string,
    mutate: (db: DbTransactionClient) => Promise<T>
  ): Promise<T> {
    return withTransaction(async db => {
      // Bound the idle-in-transaction tenancy first: the lock is held across a
      // live K8s LIST, during which the connection is idle-in-transaction.
      await boundCarrierTransactionIdleTimeout(db)
      await advisoryLockModelName(db, model)
      const impact = await computeModelImpact(
        provider,
        model,
        modelImpactSourcesFromGatewayTx(gateway, hostNamespaces, db)
      )
      if (modelImpactHasReferences(impact)) throw new ModelInUseError(impact)
      await beforeAdminEffect(req, db)
      return mutate(db)
    })
  }

  // The same mutation without the gate. Both declare what gatedReduce does, so the
  // check comes twice here: once for the declaration, once inside of the write.
  async function plainMutation<T>(
    req: Request,
    mutate: (db: DbTransactionClient) => Promise<T>
  ): Promise<T> {
    await beforeAdminEffect(req)
    return writeAsAdmin(req, db => (db ? mutate(db) : withTransaction(mutate)))
  }

  // Map a caught `ModelInUseError` to the stable 409 body; return true when it was
  // handled so the caller stops. Non-`ModelInUseError` errors are left to the
  // caller's existing `handleServiceError` / rethrow path.
  function sentModelInUse(res: Response, error: unknown): boolean {
    if (!(error instanceof ModelInUseError)) return false
    res.status(409).json({
      error: 'model_in_use',
      message: MODEL_IN_USE_MESSAGE,
      impact: error.impact,
    })
    return true
  }

  // ── Operator attention feed ─────────────────────────────────────────────────
  // Enabled stale or deprecated models that somebody uses, minus those the
  // operator already reviewed (see llmAttention.ts). Fail-loud: a failed LIST
  // or query propagates → asyncHandler → 500, never a partial feed. The ack
  // routes inherit the same `/admin/*` control-ui admin auth gate (app.ts).
  router.get(
    '/admin/attention',
    asyncHandler(async (req: Request, res: Response) => {
      const rows = await listAttentionCandidates()
      const report = await computeAttention(rows, consumerSources, {
        includeAcknowledged: includesAcknowledged(req),
      })
      res.status(200).json(report)
    })
  )

  // Acknowledge an attention item with the `episode` and `consumerKeys` the feed
  // returned for it. A 409 means the episode moved on, the model is no longer
  // enabled, or it no longer meets the kind's condition (back in the catalog, no
  // longer deprecated) since the operator loaded the feed: nothing is
  // acknowledged and the client reloads. The keys are stored as sent, not checked against the live
  // consumers: checking would need K8s LISTs on this route. A client that sends
  // the keys the feed showed gets the item back when a consumer outside them
  // appears; a hand-made request can list keys of consumers that do not exist
  // yet, and those will not reopen it. Only an admin can call this route.
  router.post(
    '/admin/attention/ack',
    adminRoute('database', async (req: Request, res: Response) => {
      const parsed = attentionAckSchema.safeParse(req.body)
      if (!parsed.success) {
        sendZodError(res, parsed.error)
        return
      }
      const acknowledge = (db: DbTransactionClient) =>
        acknowledgeAttention(parsed.data, actorOf(req), db)
      const entry = await writeAsAdmin(req, db =>
        db ? acknowledge(db) : withTransaction(acknowledge)
      )
      if (!entry) {
        res.status(409).json({
          error: 'attention_episode_changed',
          message:
            'the model changed since this attention item was loaded (new episode, or no longer enabled); reload the feed',
        })
        return
      }
      res.status(200).json({
        provider: parsed.data.provider,
        model: parsed.data.model,
        kind: parsed.data.kind,
        ...entry,
      })
    })
  )

  // Undo an acknowledgement. Idempotent: 204 whether or not one was stored.
  router.delete(
    '/admin/attention/ack',
    adminRoute('database', async (req: Request, res: Response) => {
      const parsed = attentionUnackSchema.safeParse(req.body)
      if (!parsed.success) {
        sendZodError(res, parsed.error)
        return
      }
      const undo = (db: DbTransactionClient) =>
        unacknowledgeAttention(parsed.data, actorOf(req), db)
      await writeAsAdmin(req, db => (db ? undo(db) : withTransaction(undo)))
      res.status(204).end()
    })
  )

  // ── Discovery (F2, spec 09 §2 + §8-F2) ──────────────────────────────────────
  // On-demand catalog sync from the public models.dev catalog into
  // `llm_allowed_models` as `source='discovery'` rows for operator curation,
  // disabled unless auto-enable allows them on insert (llmCatalogSync.ts header). The fixed two-segment `discovery/*` paths cannot be captured by
  // the single-segment `/:id` param route regardless of order, but they are
  // registered before it anyway for clarity. The cron and the boot sync run the
  // same service (llmCatalogSyncCron.ts). These routes inherit the same
  // control-ui admin auth gate as the rest of `/admin/*` (app.ts).
  //
  // The sync owns the publication decision: after its commit it compares the
  // ConfigMap with what Postgres projects and writes only on a difference. The
  // route hands it the same gateway writer every mutation route uses. A failed
  // write comes back wrapped in CatalogPublishAfterCommitError; the route throws
  // the K8s error itself, so the error handler answers as for any K8s write: a
  // 4xx is forwarded with the apiserver's status message, anything else is a
  // 500. The DB commit is already durable either way, and the sync's publish
  // retry converges.
  router.post(
    '/admin/llm-models/discovery/sync',
    adminRoute('database', async (req: Request, res: Response) => {
      let result: Awaited<ReturnType<typeof syncDiscoveredModels>>
      try {
        result = await syncDiscoveredModels({
          materializer: gateway.llmAllowedModelsConfigMap(),
          prune: catalogPrune,
          admin: { startedBy: actorOf(req), write: run => writeAsAdmin(req, run) },
        })
      } catch (err) {
        // The response maps the publish failure itself, as before the sync
        // wrapped it to tell its re-running callers that the rows committed.
        throw err instanceof CatalogPublishAfterCommitError ? err.cause : err
      }
      res.status(200).json(result)
    })
  )

  router.get(
    '/admin/llm-models/discovery/status',
    asyncHandler(async (_req: Request, res: Response) => {
      const lastRun = await getLastCatalogSyncRun()
      res.status(200).json({ lastRun })
    })
  )

  router.get(
    '/admin/llm-models',
    asyncHandler(async (_req: Request, res: Response) => {
      const rows = await listAllowedModels()
      res.status(200).json({ rows })
    })
  )

  router.get(
    '/admin/llm-models/:id',
    asyncHandler(async (req: Request, res: Response) => {
      if (!isValidId(req.params.id)) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const model = await getAllowedModel(req.params.id)
      if (!model) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      res.status(200).json(model)
    })
  )

  router.post(
    '/admin/llm-models',
    adminRoute('database', async (req: Request, res: Response) => {
      const parsed = createLlmAllowedModelSchema.safeParse(req.body)
      if (!parsed.success) {
        sendZodError(res, parsed.error)
        return
      }
      let model
      try {
        model = await writeAsAdmin(req, db =>
          db
            ? createAllowedModel(parsed.data, actorOf(req), db)
            : createAllowedModel(parsed.data, actorOf(req))
        )
      } catch (error) {
        if (handleServiceError(res, error)) return
        throw error
      }
      if (await materializeOrFail(res)) return
      res.status(201).json(model)
    })
  )

  router.put(
    '/admin/llm-models/:id',
    adminRoute('outside', async (req: Request, res: Response) => {
      if (!isValidId(req.params.id)) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const parsed = updateLlmAllowedModelSchema.safeParse(req.body)
      if (!parsed.success) {
        sendZodError(res, parsed.error)
        return
      }
      // Read the stored row FIRST: needed both to 404 a missing row and to
      // classify whether this write pulls the PUBLISHED `(provider, model)` pair
      // out of the runtime ConfigMap and can strand references. Two mutations do
      // that, both only while the row is currently enabled (an already-disabled
      // pair is not in the ConfigMap, so nothing can be stranded — case 4):
      //   (a) DISABLE — `enabled` true→false; the pair leaves the allowlist.
      //   (b) RENAME  — the identity `(provider, model)` changes while the row
      //       stays enabled; re-materialization regroups from the CURRENT rows
      //       (`listEnabledGroupedByProvider`), so the OLD pair vanishes from the
      //       ConfigMap exactly like a disable, silently invalidating any
      //       Host/grant that referenced it. The impact is computed over the OLD
      //       pair (`existing.provider`/`existing.model`) — that is what would be
      //       stranded — and answered with the same 409+impact body and `?force`
      //       escape as disable/delete.
      // RENAME compares VALUES, not key-presence: the admin UI form resubmits
      // `provider` and `model` on every PUT even when unchanged, so a presence
      // check would false-positive every toggle/metadata edit.
      const existing = await getAllowedModel(req.params.id)
      if (!existing) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const disables = parsed.data.enabled === false
      const renamed =
        (parsed.data.provider !== undefined && parsed.data.provider !== existing.provider) ||
        (parsed.data.model !== undefined && parsed.data.model !== existing.model)
      const oldPairLeavesConfigMap = existing.enabled === true && (disables || renamed)
      // Serialize the mutation only when the gate actually runs: the OLD pair
      // leaves the ConfigMap AND this is not a `?force` override. A metadata edit
      // that keeps the pair in the ConfigMap strands nothing, so it takes no
      // advisory lock. It still runs in its own transaction: the row read above
      // is unlocked, so whether this write renames (and must tombstone the old
      // pair atomically) is only known against the row the service locks.
      const runGate = oldPairLeavesConfigMap && !isForced(req)
      const mutate = (db: DbTransactionClient) =>
        updateAllowedModel(req.params.id, parsed.data, actorOf(req), db)
      let model
      try {
        model = runGate
          ? await gatedReduce(req, existing.provider, existing.model, mutate)
          : await plainMutation(req, mutate)
      } catch (error) {
        if (sentModelInUse(res, error)) return
        if (handleServiceError(res, error)) return
        throw error
      }
      if (!model) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      if (await materializeOrFail(res)) return
      res.status(200).json(model)
    })
  )

  router.delete(
    '/admin/llm-models/:id',
    adminRoute('outside', async (req: Request, res: Response) => {
      if (!isValidId(req.params.id)) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      // Read the stored row first so we know the `(provider, model)` whose impact
      // to compute AND can 404 a missing row before any destructive work. A
      // DELETE always removes the model, so the gate runs unconditionally (unless
      // `?force`). This handler now shares the router's `handleServiceError`
      // path for consistency with POST/PUT.
      const existing = await getAllowedModel(req.params.id)
      if (!existing) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      // A DELETE always removes the pair, so the gate runs unconditionally unless
      // `?force`. When it runs, the impact read + the delete are serialized under
      // the per-model-name advisory lock (INV-1); `?force` deletes without the
      // lock (renounces INV-1, mini-spec §6) but still in a transaction, so the
      // delete and its catalog tombstone commit together.
      const mutate = (db: DbTransactionClient) =>
        deleteAllowedModel(req.params.id, actorOf(req), db)
      let deleted
      try {
        deleted = isForced(req)
          ? await plainMutation(req, mutate)
          : await gatedReduce(req, existing.provider, existing.model, mutate)
      } catch (error) {
        if (sentModelInUse(res, error)) return
        if (handleServiceError(res, error)) return
        throw error
      }
      if (!deleted) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      if (await materializeOrFail(res)) return
      res.status(204).end()
    })
  )

  return router
}
