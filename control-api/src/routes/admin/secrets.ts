import { Router } from 'express'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { createHash } from 'node:crypto'
import { PROVIDER_CREDENTIAL_SLOTS } from '@clerum/llm-providers'
import { EVENFIRE_REGISTRY_PULL_SECRET_NAME } from '@clerum/workflow-runtime-core'
import { config } from '../../config.js'
import type { DbTransactionClient } from '../../db.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { extractK8sError } from '../../http/k8sError.js'
import { enforceNamespace } from '../../http/namespaceAudit.js'
import { isValidDNSSubdomain } from '../../http/rfc1123.js'
import { K8sGateway, extractHttpStatus } from '../../k8s.js'
import { CalendarMinuteRateLimitStore } from '../../middleware/calendarMinuteRateLimitStore.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { rateLimitMiddleware } from '../../middleware/rateLimitMiddleware.js'
import { rootLogger } from '../../observability/logger.js'
import {
  OWNER_RECIPE_LABEL_KEY,
  SHARED_LABEL_KEY,
  type SecretOwnership,
  parseSecretOwnership,
} from '../../secretOwnership.js'
import { adminRoute, withEffectCheck, writeAsAdmin } from '../../services/identity/adminEffect.js'
import { isAdminRefusal } from '../../services/identity/adminRefusal.js'
import { KubernetesWriteUnknownError } from '../../services/identity/adminWriteLimit.js'
import {
  type McpSecretRollbackPermit,
  type McpSecretRollbackPermitClaim,
  type McpSecretRollbackPermitClaimBinding,
  type McpSecretRollbackPermitLookup,
  claimMcpSecretRollbackPermit,
  finalizeMcpSecretRollbackPermitClaim,
  issueMcpSecretRollbackPermit,
  releaseMcpSecretRollbackPermitClaim,
} from '../../services/mcpSecretRollbackPermitService.js'
import { invalidSecretDataKeyReason } from '../../services/secretKeys.js'
import { findSecretReferenceState } from '../../services/secretReferenceService.js'
import {
  RECIPE_SECRET_LABEL_KEY,
  RECIPE_SECRET_LABEL_VALUE,
  secretIdentityPreconditions,
} from '../../services/secretRepository.js'
import { toPublicDeleteSecretSummary, toPublicSecretSummary } from '../../services/secretService.js'
import { SecretPreconditions, SecretUpsertRequest } from '../../types.js'
import { listHostSecrets } from './hostSecrets.js'
import { isLlmHostSecret } from './llmSecretIdentity.js'

const logger = rootLogger

export type McpSecretRollbackPermitStore = {
  issue(input: McpSecretRollbackPermit): Promise<void>
  claim(
    input: McpSecretRollbackPermitLookup,
    db?: DbTransactionClient
  ): Promise<McpSecretRollbackPermitClaim | null>
  release(input: McpSecretRollbackPermitClaimBinding): Promise<void>
  finalize(input: McpSecretRollbackPermitClaimBinding): Promise<void>
}

const defaultMcpSecretRollbackPermitStore: McpSecretRollbackPermitStore = {
  issue: issueMcpSecretRollbackPermit,
  claim: claimMcpSecretRollbackPermit,
  release: releaseMcpSecretRollbackPermitClaim,
  finalize: finalizeMcpSecretRollbackPermitClaim,
}

/**
 * Edge counter in front of the `admin_mcp_secret_delete` ledger. An admin
 * principal is counted on the calendar minute, like the ledger, so the edge
 * cannot stay exhausted after the ledger has reset. The anonymous fallback
 * carries the `:ip:` marker, which keeps the first-hit window of the other
 * source-IP safeguards.
 */
export function createMcpSecretDeleteEdgeRateLimit() {
  return rateLimit({
    windowMs: 60_000,
    store: new CalendarMinuteRateLimitStore(),
    limit: config.adminConnectorDeleteEdgePerMin,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Keyed on `sub`, not `jti`: `signAdminToken` mints a fresh `jti` on every
    // login (utils/auth/adminAuthToken.ts:21), so a per-`jti` budget resets each
    // time the same admin re-authenticates. `sub` is the stable principal, which
    // is what the sibling admin buckets use (registry.ts:4420, :4556) and what
    // pluginWorkloadSdkRateLimits.ts:63-66 already did.
    keyGenerator: req => {
      const adminSub = (req as UiAuthedRequest).adminAuth?.sub
      return adminSub
        ? `admin-session:${createHash('sha256').update(adminSub).digest('hex')}`
        : `admin-mcp-secret-delete-edge:ip:${ipKeyGenerator(req.ip ?? '127.0.0.1')}`
    },
  })
}

const mcpSecretDeleteEdgeRateLimit = createMcpSecretDeleteEdgeRateLimit()

const mcpSecretDeleteRateLimit = rateLimitMiddleware({
  bucketType: 'admin_mcp_secret_delete',
  maxPerMinute: config.adminConnectorDeletePerMin,
  // Same reasoning as mcpSecretDeleteEdgeRateLimit: the stable principal, so
  // re-authenticating does not hand the caller a fresh delete budget.
  getBucketKey: req => {
    const adminSub = (req as UiAuthedRequest).adminAuth?.sub
    const caller = adminSub || req.ip || 'unknown-admin'
    return `admin-mcp-secret-delete:${createHash('sha256').update(caller).digest('hex')}`
  },
  // Required by RateLimitEnforcerOptions since dev made the choice explicit; the
  // union has no fail-open member, so both modes still enforce.
  //
  // 'process-memory', not 'closed': this is an admin-authenticated surface that
  // already sits behind the in-process edge limiter, which
  // caps it whether or not Postgres can count. 'closed' answers 503, which would
  // deny an operator the ability to delete a Secret precisely during a Postgres
  // outage — when removing a compromised Secret matters most. The two 'closed'
  // callers in the repo are the external GFS surfaces (#764), where an
  // uncountable request from an untrusted caller is refused instead of admitted
  // unmetered; that reasoning does not transfer to an authenticated admin route.
  onBackendUnavailable: 'process-memory',
})

// The bedrock credential-slot keys and the vertex service-account key, derived
// from the shared provider package (never hardcoded here) so the write-side
// gate cannot drift from the UI's client-side gate (spec R4.5.3).
const BEDROCK_CREDENTIAL_KEYS: readonly string[] = PROVIDER_CREDENTIAL_SLOTS.bedrock.map(
  slot => slot.dataKey
)
const VERTEX_SERVICE_ACCOUNT_KEY: string = PROVIDER_CREDENTIAL_SLOTS.vertex[0].dataKey

// `evenfire-registry-pull` is control-api's own image-pull credential, self-provisioned
// into every platform workload namespace (registryPullSecretService). The mcp-secret and
// recipe-secret routes below write into that SAME set of namespaces, so the name is
// reachable from here — and the damage is not recoverable in place: the provisioner's
// first invariant is "never write a Secret we do not own", so an operator who deletes the
// platform Secret and creates an `Opaque` one under the reserved name makes every
// private-image install into that namespace fail with `foreign_secret_unusable`, forever.
// Reserve the name on the write and delete surfaces, exactly as the recipe surfaces do
// (`isPlatformManagedWorkflowSecretName` in routes/admin/recipes.ts).
function isPlatformManagedSecretName(name: unknown): boolean {
  return typeof name === 'string' && name.trim() === EVENFIRE_REGISTRY_PULL_SECRET_NAME
}

const PLATFORM_MANAGED_SECRET_ERROR =
  `Secret "${EVENFIRE_REGISTRY_PULL_SECRET_NAME}" is platform-managed (the evenfire ` +
  'registry image-pull credential) and cannot be created, modified, or deleted here'

/**
 * A data-only merge is allowed to compose with another owner updating a
 * disjoint key. UID still fences delete/recreate, while resourceVersion is
 * deliberately omitted so the merge-patch remains multi-owner safe.
 */
function secretUidPrecondition(raw: unknown): SecretPreconditions | null {
  const identity = secretIdentityPreconditions(raw)
  return identity ? { uid: identity.uid } : null
}

function requestSecretPreconditions(raw: unknown): SecretPreconditions | null {
  const body = (raw ?? {}) as { uid?: unknown; resourceVersion?: unknown }
  if (typeof body.uid !== 'string' || !body.uid.trim()) return null
  if (typeof body.resourceVersion !== 'string' || !body.resourceVersion.trim()) return null
  return { uid: body.uid, resourceVersion: body.resourceVersion }
}

function isLegacyMcpSecretDeleteBody(raw: unknown): boolean {
  return (
    raw === undefined ||
    raw === null ||
    (typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0)
  )
}

// Every 428 below is reached by a request that could not be fenced, and the
// operator's remedy is the same in all of them: load the current state and
// retry. The remedy travels in `message` because the client that most needs it
// is the one that cannot render the code — a browser tab still running a UI
// bundle from before this contract existed sends a bodyless delete, and its
// error formatter prefers a `message` field over the raw `error` code. Newer
// bundles map the code themselves and ignore this string, so it is additive.
const SECRET_IDENTITY_PRECONDITION_REMEDY =
  'This page is out of date and the Secret was not changed. Reload the page, review the current state, and try again.'

// The plaintext data being written, merging base64 `data` and plaintext
// `stringData` (stringData wins, matching Kubernetes Secret semantics).
function effectiveSecretData(body: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const data = (body as { data?: unknown }).data
  if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (typeof value === 'string') {
        out[key] = Buffer.from(value, 'base64').toString('utf8')
      }
    }
  }
  const stringData = (body as { stringData?: unknown }).stringData
  if (stringData && typeof stringData === 'object') {
    for (const [key, value] of Object.entries(stringData as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value
    }
  }
  return out
}

type FallbackCredentialReference = {
  hostName: string
  credentialSlot: string
}

type SecretSnapshot = {
  data?: Record<string, string>
  stringData?: Record<string, string>
  metadata?: { labels?: Record<string, string> }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/**
 * Find credential slots actively consumed by Host fallback policies for one
 * Secret. This reads the producer-shaped Host CRs, rather than inferring
 * ownership from Secret labels or names: multiple Hosts may intentionally
 * share the same LLM Secret.
 */
function listFallbackCredentialReferences(
  hosts: unknown[],
  secretName: string
): FallbackCredentialReference[] {
  const references: FallbackCredentialReference[] = []
  for (const host of hosts) {
    const resource = asRecord(host)
    const metadata = asRecord(resource?.metadata)
    const spec = asRecord(resource?.spec)
    if (typeof spec?.secretRef !== 'string' || spec.secretRef.trim() !== secretName) continue

    const policy = asRecord(spec.llmPolicy)
    if (!Array.isArray(policy?.fallbacks)) continue
    for (const fallback of policy.fallbacks) {
      const entry = asRecord(fallback)
      const credentialSlot =
        typeof entry?.credentialSlot === 'string' ? entry.credentialSlot.trim() : ''
      if (!credentialSlot) continue
      references.push({
        hostName:
          typeof metadata?.name === 'string' && metadata.name.trim()
            ? metadata.name.trim()
            : '(unnamed Host)',
        credentialSlot,
      })
    }
  }
  return references
}

async function findFallbackCredentialReferences(
  gateway: K8sGateway,
  secretName: string
): Promise<FallbackCredentialReference[]> {
  // Do not use the gateway's '*' aggregation here: that path intentionally
  // swallows namespace LIST errors, which would turn an incomplete reference
  // scan into an unsafe green write. A failed authoritative scan rejects the
  // mutation through asyncHandler instead.
  const hosts = await gateway.listResource('hosts', config.hostsNamespace)
  return listFallbackCredentialReferences(hosts, secretName)
}

/** Who made a change, for its event. The events of an old account stay as they were. */
function startedBy(req: UiAuthedRequest): { admin?: string } {
  return req.adminAuth?.proof ? { admin: req.adminAuth.sub } : {}
}

function auditErrorFields(err: unknown): { name: string; message: string } {
  const k8sErr = extractK8sError(err)
  return {
    name: err instanceof Error ? err.name : typeof err,
    message: k8sErr?.message ?? (err instanceof Error ? err.message : String(err)),
  }
}

function secretWriteKeys(body: unknown): Set<string> {
  const keys = new Set<string>()
  const record = asRecord(body)
  for (const field of ['data', 'stringData']) {
    const values = asRecord(record?.[field])
    if (!values) continue
    for (const key of Object.keys(values)) keys.add(key)
  }
  return keys
}

function secretStoredKeys(secret: unknown): Set<string> {
  const keys = new Set<string>()
  const record = asRecord(secret)
  for (const field of ['data', 'stringData']) {
    const values = asRecord(record?.[field])
    if (!values) continue
    for (const key of Object.keys(values)) keys.add(key)
  }
  return keys
}

function fallbackCredentialProtectionError(
  secretName: string,
  references: FallbackCredentialReference[]
): string {
  const details = references
    .map(reference => `"${reference.credentialSlot}" on Host "${reference.hostName}"`)
    .join(', ')
  const slots = Array.from(
    new Set(references.map(reference => `"${reference.credentialSlot}"`))
  ).join(', ')
  return `Cannot remove ${slots} from Secret "${secretName}": an active fallback still references ${details}. Update the fallback configuration first.`
}

// Slot-aware validation for the LLM credential slots, mirroring the client-side
// `validateLlmSecretData` in control-ui (spec R4.5.3). Only enforced when the
// write payload targets an LLM host Secret — everything else passes through the
// generic contract untouched. Returns an error message or null.
export function validateLlmSecretSlots(body: unknown): string | null {
  // Scope: the slot-aware contract fires for an LLM host Secret identified by
  // EITHER the host-secret label (per-host Secrets minted by the wizard) OR a
  // name in LLM_SECRET_NAMES (the shared `chatllm-api-keys` Secret WRC uses).
  // A per-host-NAMED Secret can no longer bypass the bedrock/vertex gate, and a
  // generic Secret with a stray `aws-access-key-id` is still not our concern.
  const b = body as { name?: unknown; labels?: Record<string, string> | null }
  if (!isLlmHostSecret({ name: b.name, labels: b.labels })) return null
  const data = effectiveSecretData(body)
  const has = (key: string): boolean => typeof data[key] === 'string' && data[key].trim().length > 0

  // Bedrock: the access-key pair must be written together (no half state).
  const bedrockPresent = BEDROCK_CREDENTIAL_KEYS.filter(has)
  if (bedrockPresent.length > 0 && bedrockPresent.length < BEDROCK_CREDENTIAL_KEYS.length) {
    const missing = BEDROCK_CREDENTIAL_KEYS.filter(key => !has(key))
    return `Amazon Bedrock requires both credentials in a single write; missing: ${missing.join(', ')}.`
  }

  // Vertex: the service-account JSON must parse and carry client_email +
  // private_key before it is stored.
  if (has(VERTEX_SERVICE_ACCOUNT_KEY)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(data[VERTEX_SERVICE_ACCOUNT_KEY])
    } catch {
      return `${VERTEX_SERVICE_ACCOUNT_KEY} must be valid JSON.`
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return `${VERTEX_SERVICE_ACCOUNT_KEY} must be a service account JSON object.`
    }
    const record = parsed as Record<string, unknown>
    const missing = ['client_email', 'private_key'].filter(field => {
      const value = record[field]
      return typeof value !== 'string' || value.trim().length === 0
    })
    if (missing.length > 0) {
      return `${VERTEX_SERVICE_ACCOUNT_KEY} must contain ${missing.join(' and ')}.`
    }
  }

  return null
}

export function createAdminSecretsRouter(
  gateway: K8sGateway,
  rollbackPermits: McpSecretRollbackPermitStore = defaultMcpSecretRollbackPermitStore
): Router {
  const router = Router()

  router.get(
    '/admin/secrets',
    enforceNamespace(config.secretsNamespace),
    asyncHandler(async (_req, res) => {
      res.status(200).json({ items: await listHostSecrets(gateway) })
    })
  )

  router.post(
    '/admin/secrets',
    enforceNamespace(config.secretsNamespace),
    adminRoute('outside', async (req, res) => {
      const llmSlotError = validateLlmSecretSlots(req.body)
      if (llmSlotError) {
        res.status(400).json({ error: llmSlotError })
        return
      }
      const body = {
        ...(req.body as SecretUpsertRequest),
        namespace: config.secretsNamespace,
      } as SecretUpsertRequest
      const created = await withEffectCheck(req, check =>
        check ? gateway.createSecret(body, undefined, check) : gateway.createSecret(body)
      )
      res.status(201).json(toPublicSecretSummary(created))
    })
  )

  router.put(
    '/admin/secrets',
    enforceNamespace(config.secretsNamespace),
    adminRoute('outside', async (req, res) => {
      // Opt-in merge semantics (spec R4 FIX 2b): with `merge: true` the update is
      // a server-side read-then-replace that OVERLAYS the sent keys onto the
      // existing Secret's keys (preserving keys the caller didn't send — e.g.
      // other providers' credentials on the shared LLM Secret). Without the flag
      // the default stays FULL-REPLACE so existing callers are unaffected.
      // `removeKeys` (merge-only) is the delete-a-slot half of partial edit:
      // an operator retiring a provider from the fallback chain drops that
      // provider's credential slot without resending — or wiping — the others.
      const merge = (req.body as { merge?: unknown }).merge === true
      const name = (req.body as { name?: unknown }).name

      if (merge) {
        if (typeof name !== 'string' || !name.trim()) {
          res.status(400).json({ error: 'name is required' })
          return
        }
        const existing = (await gateway
          .getSecret(name.trim(), config.secretsNamespace)
          .catch(() => null)) as {
          data?: Record<string, string>
          stringData?: Record<string, string>
          metadata?: { labels?: Record<string, string> }
        } | null
        if (!existing) {
          res.status(404).json({ error: 'Secret not found' })
          return
        }
        // Label authority for LLM-host identity is the EXISTING Secret, never the
        // caller's body — so a caller cannot flip validation on/off by (not)
        // echoing the label. Both the slot gate and the bedrock atomic-retirement
        // below key off this.
        const existingLabels = existing.metadata?.labels
        const llmHost = isLlmHostSecret({ name: name.trim(), labels: existingLabels })

        // Overlay incoming keys (base64-encoded) onto the existing base64 data.
        // Empty values are skipped: blanking is not deletion (removeKeys is the
        // deletion path), so a stray empty field can never wipe a stored value.
        //
        // NOTE: read-then-replace is used instead of `SecretService.mergeSecret`
        // (RFC 7396 merge-patch, race-free) because that needs the
        // `secrets: patch` RBAC verb, which is not granted on this namespace's
        // Role. If it ever is, prefer mergeSecret here — it removes the
        // read/replace race window.
        const mergedData: Record<string, string> = { ...(existing.data || {}) }
        for (const [k, v] of Object.entries(effectiveSecretData(req.body))) {
          if (v.trim().length === 0) continue
          mergedData[k] = Buffer.from(v, 'utf8').toString('base64')
        }

        // removeKeys: retire named data keys. Only the named keys are dropped;
        // every other key is left untouched (write-safe partial delete).
        const rawRemove = (req.body as { removeKeys?: unknown }).removeKeys
        const removeList = Array.isArray(rawRemove)
          ? rawRemove.filter((k): k is string => typeof k === 'string' && k.length > 0)
          : []

        if (removeList.length > 0) {
          const references = await findFallbackCredentialReferences(gateway, name.trim())
          const blocked = references.filter(reference =>
            removeList.includes(reference.credentialSlot)
          )
          if (blocked.length > 0) {
            res.status(409).json({
              error: fallbackCredentialProtectionError(name.trim(), blocked),
            })
            return
          }
        }

        for (const k of removeList) {
          delete mergedData[k]
        }

        // Atomic Bedrock retirement (contract): the access-key pair is atomic on
        // the way OUT as well as in. If a removal drops one half of the pair, the
        // lone sibling is dead weight that would otherwise trip the paired-slot
        // gate below — so we retire the WHOLE pair. This keeps the Secret in a
        // valid slot state and matches the "retire a provider's slot" intent; the
        // names-only response makes the extra removal visible to the operator.
        // NOTE: a single request that both re-adds one Bedrock key (via data) AND
        // lists its sibling in removeKeys is contradictory — retirement wins and
        // BOTH keys are dropped. Callers rotating the pair should send both keys
        // in `data` (and not in removeKeys).
        if (llmHost && removeList.some(k => BEDROCK_CREDENTIAL_KEYS.includes(k))) {
          for (const k of BEDROCK_CREDENTIAL_KEYS) delete mergedData[k]
        }

        // A partial edit must never leave an empty Secret behind (mirror the
        // recipe-secrets removeKeys guard). Deleting the Secret is DELETE's job.
        if (Object.keys(mergedData).length === 0) {
          res.status(400).json({ error: 'secret must retain at least one key' })
          return
        }

        // Validate slot-aware rules over the EFFECTIVE merged+pruned result, so a
        // bedrock pair completed across existing+sent keys passes, and an
        // incomplete pair after the merge still 400s. Pass the existing labels so
        // a per-host labeled Secret is validated even when the body omits them.
        const llmSlotError = validateLlmSecretSlots({
          name: name.trim(),
          data: mergedData,
          labels: existingLabels,
        })
        if (llmSlotError) {
          res.status(400).json({ error: llmSlotError })
          return
        }
        const merged = {
          name: name.trim(),
          namespace: config.secretsNamespace,
          type: (req.body as { type?: string }).type,
          data: mergedData,
        } as SecretUpsertRequest
        const updated = await withEffectCheck(req, check =>
          check
            ? gateway.updateSecret(merged, undefined, undefined, check)
            : gateway.updateSecret(merged)
        )
        // Never echo the k8s Secret object here: the merged Secret carries the
        // base64 VALUES of every stored key — including keys the caller did NOT
        // send (other providers' credentials). The R4 contract is names-only
        // everywhere, so the response returns only the resulting key names.
        res.status(200).json(toPublicSecretSummary(updated))
        return
      }

      // Full-replace path. secretService.updateSecret re-attaches the EXISTING
      // Secret's labels when the body omits them, so a label-less full-replace of
      // a per-host labeled LLM Secret would otherwise skip the slot gate yet still
      // be stored as an LLM host Secret (landing e.g. a half-Bedrock pair). Mirror
      // the merge path: derive LLM-host identity from the existing labels too.
      // This read is validation-only — the write body is unchanged, and NO data
      // is merged (full-replace stays a passthrough). `chatllm-api-keys` is
      // matched by name, so this only affects per-host labeled Secrets.
      const replaceName = (req.body as { name?: unknown }).name
      let existingReplace: SecretSnapshot | null = null
      if (typeof replaceName === 'string' && replaceName.trim()) {
        try {
          existingReplace = (await gateway.getSecret(
            replaceName.trim(),
            config.secretsNamespace
          )) as SecretSnapshot
        } catch (err) {
          if (extractHttpStatus(err) !== 404) throw err
        }
      }
      const existingReplaceLabels = existingReplace?.metadata?.labels
      const bodyLabels = (req.body as { labels?: Record<string, string> }).labels

      if (existingReplace && typeof replaceName === 'string' && replaceName.trim()) {
        const storedKeys = secretStoredKeys(existingReplace)
        const incomingKeys = secretWriteKeys(req.body)
        const references = await findFallbackCredentialReferences(gateway, replaceName.trim())
        const blocked = references.filter(
          reference =>
            storedKeys.has(reference.credentialSlot) && !incomingKeys.has(reference.credentialSlot)
        )
        if (blocked.length > 0) {
          res.status(409).json({
            error: fallbackCredentialProtectionError(replaceName.trim(), blocked),
          })
          return
        }
      }

      const llmSlotError = validateLlmSecretSlots({
        ...(req.body as Record<string, unknown>),
        labels: bodyLabels || existingReplaceLabels,
      })
      if (llmSlotError) {
        res.status(400).json({ error: llmSlotError })
        return
      }
      const body = {
        ...(req.body as SecretUpsertRequest),
        namespace: config.secretsNamespace,
      } as SecretUpsertRequest
      const updated = await withEffectCheck(req, check =>
        check ? gateway.updateSecret(body, undefined, undefined, check) : gateway.updateSecret(body)
      )
      res.status(200).json(toPublicSecretSummary(updated))
    })
  )

  router.delete(
    '/admin/secrets/:name',
    enforceNamespace(config.secretsNamespace),
    adminRoute('outside', async (req, res) => {
      const name = req.params.name.trim()
      const references = await findFallbackCredentialReferences(gateway, name)
      if (references.length > 0) {
        res.status(409).json({
          error: fallbackCredentialProtectionError(name, references),
        })
        return
      }
      const deleted = await withEffectCheck(req, check =>
        check
          ? gateway.deleteSecret(name, config.secretsNamespace, undefined, check)
          : gateway.deleteSecret(name, config.secretsNamespace)
      )
      res.status(200).json(toPublicDeleteSecretSummary(deleted))
    })
  )

  // ── MCP Server Secrets ──────────────────────────────────────────────────────
  // List MCP Server Secrets as NAMES + KEYS only — never values (E-16.1). The
  // OAuth install-from-UI "reference an existing Secret" mode uses this to check
  // that the Secret and the id/secret keys exist BEFORE the operator submits, so
  // the wizard never writes a CR whose clientIdRef/clientSecretRef dangle. The
  // server-side install saga re-verifies existence at submit; this is the UI's
  // pre-check. Values are structurally impossible here: listSecrets projects only
  // metadata + key names, and this route forwards only name + keys + the
  // uid/resourceVersion identity the UI needs for compare-and-delete.
  router.get(
    '/admin/mcp-secrets',
    enforceNamespace(config.mcpServersNamespace),
    asyncHandler(async (_req, res) => {
      const rows = await gateway.listSecrets(config.mcpServersNamespace)
      const items = rows.map(row => {
        const record = asRecord(row)
        const metadata = asRecord(record?.metadata)
        const name = typeof metadata?.name === 'string' ? metadata.name : ''
        const uid = typeof metadata?.uid === 'string' ? metadata.uid : undefined
        const resourceVersion =
          typeof metadata?.resourceVersion === 'string' ? metadata.resourceVersion : undefined
        const keys = Array.isArray(record?.keys)
          ? (record.keys as unknown[]).filter((k): k is string => typeof k === 'string')
          : []
        return {
          name,
          keys,
          ...(uid ? { uid } : {}),
          ...(resourceVersion ? { resourceVersion } : {}),
        }
      })
      res.status(200).json({ items })
    })
  )

  // Create an Opaque K8s Secret in the mcp-server namespace.
  // Used by the Control UI when the operator provides secret values inline
  // in the Create MCP Server form.
  //
  // Body: { name: string, data: Record<string, string> }
  //   - name:      Kubernetes Secret name (RFC 1123)
  //   - data:      key-value pairs (plain text, stored via stringData)
  //
  // Namespace is set server-side to `config.mcpServersNamespace`.
  // Any caller-supplied namespace is silently ignored and logged as a security event.

  // The created Secret is the point of no return: the permit to take it back is
  // stored without another check of the administrator.
  router.post(
    '/admin/mcp-secrets',
    enforceNamespace(config.mcpServersNamespace),
    adminRoute('outside', async (req, res) => {
      const { name, data } = req.body as {
        name?: string
        data?: Record<string, string>
      }

      // Validate required fields
      if (!name || typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required' })
        return
      }
      if (!isValidDNSSubdomain(name.trim())) {
        res.status(400).json({
          error: 'Invalid secret name: must be lowercase alphanumeric and hyphens, max 253 chars',
        })
        return
      }
      if (isPlatformManagedSecretName(name)) {
        res.status(400).json({ error: PLATFORM_MANAGED_SECRET_ERROR })
        return
      }
      if (!data || typeof data !== 'object' || Object.keys(data).length === 0) {
        res
          .status(400)
          .json({ error: 'data is required and must contain at least one key-value pair' })
        return
      }

      // Reject invalid Secret keys and non-string values up front so creating a
      // Secret with a key the apiserver refuses returns a clear 400 instead of
      // the opaque 500 (mirrors the rotation guard on the PUT route).
      for (const [key, val] of Object.entries(data)) {
        const keyError = invalidSecretDataKeyReason(key)
        if (keyError) {
          res.status(400).json({ error: keyError })
          return
        }
        if (typeof val !== 'string') {
          res.status(400).json({ error: `data["${key}"] must be a string` })
          return
        }
      }

      const targetNs = config.mcpServersNamespace
      const secretReq: SecretUpsertRequest = {
        name: name.trim(),
        namespace: targetNs,
        type: 'Opaque',
        stringData: data,
      }

      // Key NAMES are safe to log; values never are. Emit after the write
      // succeeds (a create that happened must never go unlogged) and on the
      // failed write path so operators can still reconstruct the attempt.
      const createdKeys = Object.keys(data).sort((a, b) => a.localeCompare(b))
      let created: Awaited<ReturnType<typeof gateway.createSecret>>
      try {
        created = await withEffectCheck(req, check =>
          check
            ? gateway.createSecret(secretReq, undefined, check)
            : gateway.createSecret(secretReq)
        )
      } catch (err) {
        if (err instanceof KubernetesWriteUnknownError) {
          // The Secret may exist, and then it has no permit to take it back.
          logger.warn(
            {
              module: 'admin-secrets',
              event: 'mcp-secret-create-unknown',
              name: name.trim(),
              namespace: targetNs,
              createdKeys,
              ...startedBy(req),
            },
            'MCP Secret create got no answer in time'
          )
          throw err
        }
        logger.warn(
          {
            module: 'admin-secrets',
            event: 'mcp-secret-create-failed',
            name: name.trim(),
            namespace: targetNs,
            createdKeys,
            err: auditErrorFields(err),
          },
          'MCP Secret create failed'
        )
        throw err
      }

      // The Secret now exists in the cluster. Log it before any fail-closed
      // return below, so a 503 on identity or permit persistence never hides a
      // write that actually landed.
      logger.info(
        {
          module: 'admin-secrets',
          event: 'mcp-secret-created',
          name: name.trim(),
          namespace: targetNs,
          createdKeys,
          ...startedBy(req),
        },
        'MCP Secret created'
      )

      const identity = secretIdentityPreconditions(created)
      const completeIdentity =
        identity?.uid && identity.resourceVersion
          ? { uid: identity.uid, resourceVersion: identity.resourceVersion }
          : null
      if (!completeIdentity) {
        // The Secret exists in the cluster; only its identity is missing. Echo
        // what IS known so the operator can name the object that needs repair —
        // the sibling permit-unavailable 503 below does the same.
        //
        // The code is create-specific on purpose. The shared
        // `secret_identity_unavailable` reads as "we could not verify the
        // Secret you are acting on", which is true on a delete and misleading
        // here: the Secret was created a moment ago and is still in the
        // cluster, so the operator's next step is removing it, not reviewing
        // it. Only this route emits the create variant.
        res.status(503).json({
          error: 'mcp_secret_identity_unavailable_after_create',
          outcome: 'repair_required',
          created: { name: name.trim(), namespace: targetNs },
          message: `Secret "${name.trim()}" was created but the server could not read back its identity, so the connector was not completed. Remove that Secret in "${targetNs}" before retrying.`,
        })
        return
      }
      const rollbackPermit: McpSecretRollbackPermit = {
        sessionJti: (req as UiAuthedRequest).adminAuth?.jti ?? '',
        name: secretReq.name,
        namespace: targetNs,
        uid: completeIdentity.uid,
        resourceVersion: completeIdentity.resourceVersion,
      }
      try {
        await rollbackPermits.issue(rollbackPermit)
      } catch (err) {
        logger.error(
          {
            err,
            module: 'admin-secrets',
            event: 'mcp-secret-create-rollback-permit-repair-required',
            name: secretReq.name,
            namespace: targetNs,
            // The Secret is now an orphan: created, but with no permit that
            // would let its own session roll it back. Identity is what
            // distinguishes it from a hand-applied Secret of the same name, so
            // it belongs in the line an operator reads when repairing. Both
            // fields are apiserver metadata, never Secret data.
            uid: completeIdentity.uid,
            resourceVersion: completeIdentity.resourceVersion,
            ...startedBy(req),
          },
          'MCP Secret create could not persist its rollback permit'
        )
        res.status(503).json({
          error: 'mcp_secret_rollback_permit_unavailable',
          outcome: 'repair_required',
          created: {
            name: secretReq.name,
            namespace: targetNs,
            uid: completeIdentity.uid,
            resourceVersion: completeIdentity.resourceVersion,
          },
        })
        return
      }
      res.status(201).json({
        name: name.trim(),
        namespace: targetNs,
        uid: completeIdentity.uid,
        resourceVersion: completeIdentity.resourceVersion,
        created: true,
      })
    })
  )

  // Rotate credentials on an EXISTING MCP Server Secret (issue #223).
  //
  // Body: { data: Record<string, string> } — only the keys the operator means
  // to rotate. Keys sent here are added or replaced; every other key on the
  // Secret survives untouched, because one connector Secret can hold several
  // credentials and rotating one must not wipe the rest. The merge is a
  // server-side RFC 7396 merge-patch (atomic, no read/replace race), which is
  // why this namespace's Role grants `secrets: patch`.
  //
  // Restarting the connector is NOT this route's job: HCC watches Secrets and
  // rolls the affected Deployments through the credentials-revision annotation.
  // `affectedConnectors` names the McpServers that reference this Secret, so
  // the UI can tell the operator exactly what is about to restart.
  //
  // The response is names-only. No secret value is ever echoed back — not in
  // plaintext, not in base64, and not as a hash of the values.
  //
  // Namespace is always `config.mcpServersNamespace`; any caller-supplied
  // namespace is ignored.
  router.put(
    '/admin/mcp-secrets/:name',
    enforceNamespace(config.mcpServersNamespace),
    adminRoute('outside', async (req, res) => {
      const name = (req.params.name || '').trim()
      const { data } = req.body as { data?: Record<string, string> }

      if (!name) {
        res.status(400).json({ error: 'name is required' })
        return
      }
      if (!isValidDNSSubdomain(name)) {
        res.status(400).json({
          error: 'Invalid secret name: must be lowercase alphanumeric and hyphens, max 253 chars',
        })
        return
      }
      // The reserved name is guarded on POST and DELETE below; without it here the merge
      // path was the way through. The recipe-secret label check further down does NOT cover
      // it — the platform Secret carries `clerum.io/managed-by`, not the recipe label, so it
      // passes that gate — and `mergeSecret` replaces any key it is given, including
      // `.dockerconfigjson`. That is every private image pull in this namespace, broken by
      // a route whose whole job is to refuse this name.
      if (isPlatformManagedSecretName(name)) {
        res.status(400).json({ error: PLATFORM_MANAGED_SECRET_ERROR })
        return
      }
      if (!data || typeof data !== 'object' || Object.keys(data).length === 0) {
        res
          .status(400)
          .json({ error: 'data is required and must contain at least one key-value pair' })
        return
      }
      for (const [key, val] of Object.entries(data)) {
        const keyError = invalidSecretDataKeyReason(key)
        if (keyError) {
          res.status(400).json({ error: keyError })
          return
        }
        if (typeof val !== 'string') {
          res.status(400).json({ error: `data["${key}"] must be a string` })
          return
        }
        // A blank value is an operator slip, not a delete instruction: this
        // route writes the keys the operator chose to rotate, and retiring a
        // key is DELETE's job. Skipping it silently would report a rotation
        // that never happened.
        if (!val.trim()) {
          res.status(400).json({ error: `data["${key}"] must not be empty` })
          return
        }
      }

      const targetNs = config.mcpServersNamespace

      // Rotation targets a Secret that already exists — creating one is POST's
      // job. Read it first so a missing Secret is a 404 instead of a silent
      // upsert, and so the ownership guard below sees the stored labels.
      let existing: {
        metadata?: {
          labels?: Record<string, string>
          annotations?: Record<string, string>
          uid?: string
          resourceVersion?: string
        }
        data?: Record<string, string>
      }
      try {
        existing = (await gateway.getSecret(name, targetNs)) as typeof existing
      } catch (err) {
        if (extractHttpStatus(err) === 404) {
          res.status(404).json({ error: `Secret "${name}" not found in ${targetNs}` })
          return
        }
        // 403 (Role missing the verb), 5xx, timeouts: propagate. Dressing them
        // up as 404 would tell the operator "no such credential" when the truth
        // is that the API server refused the read.
        throw err
      }

      // `mcp-server` is a shared namespace: WorkflowRecipe Secrets live here too
      // (see RECIPE_SECRET_NAMESPACES below) behind their own ownership gate.
      // Without this guard, rotating through the connector route would be a way
      // around that gate.
      if (existing.metadata?.labels?.[RECIPE_SECRET_LABEL_KEY] === RECIPE_SECRET_LABEL_VALUE) {
        res.status(409).json({
          error: `Secret "${name}" is owned by a WorkflowRecipe; rotate it through /admin/recipe-secrets`,
        })
        return
      }

      const precondition = secretUidPrecondition(existing)
      if (!precondition) {
        res.status(503).json({ error: 'secret_identity_unavailable', outcome: 'repair_required' })
        return
      }
      const merged = await withEffectCheck(req, (...check) =>
        gateway.mergeSecret(
          { name, namespace: targetNs, stringData: data },
          // Public rotation has no metadata capability; the optional constraints
          // parameter precedes the UID fence in the gateway contract.
          undefined,
          precondition,
          ...check
        )
      )

      // The credential IS rotated at this point. Emit the audit record NOW,
      // before anything that could throw — a rotation that actually happened
      // must never go unlogged just because a later, secondary step failed.
      // Key NAMES are safe to log; values never are.
      logger.info(
        {
          module: 'admin-secrets',
          event: 'mcp-secret-rotated',
          name,
          namespace: targetNs,
          rotatedKeys: Object.keys(data).sort((a, b) => a.localeCompare(b)),
          ...startedBy(req),
        },
        'MCP Secret rotated'
      )

      // affectedConnectors is a best-effort convenience for the UI ("who
      // restarts"), NOT part of the rotation's success. The Secret is already
      // written and HCC will roll the affected Deployments regardless. So a
      // failure to LIST connectors must not turn a successful rotation into a
      // 500 that would make the operator think the credential is unchanged (and
      // possibly re-rotate). Fail loud in the log, then return the rotation as
      // the success it is, with an empty list the UI renders as "unknown".
      let affectedConnectors: string[] = []
      try {
        affectedConnectors = (await gateway.listResource('mcpservers', targetNs))
          .filter(
            item =>
              (item as { spec?: { envSecret?: { name?: string } } }).spec?.envSecret?.name === name
          )
          .map(item => (item as { metadata?: { name?: string } }).metadata?.name)
          .filter((connector): connector is string => typeof connector === 'string')
          .sort((a, b) => a.localeCompare(b))
      } catch (err) {
        logger.warn(
          {
            module: 'admin-secrets',
            event: 'mcp-secret-rotated-affected-connectors-unavailable',
            name,
            namespace: targetNs,
            err: {
              name: err instanceof Error ? err.name : typeof err,
              message: err instanceof Error ? err.message : String(err),
            },
          },
          'Affected connectors unavailable after MCP Secret rotation'
        )
      }

      const summary = toPublicSecretSummary(merged, name, targetNs)
      const mergedIdentity = secretIdentityPreconditions(merged)
      if (!mergedIdentity) {
        res.status(503).json({ error: 'secret_identity_unavailable', outcome: 'repair_required' })
        return
      }
      res.status(200).json({
        ...summary,
        uid: mergedIdentity.uid,
        resourceVersion: mergedIdentity.resourceVersion,
        affectedConnectors,
      })
    })
  )

  // Delete an MCP Server Secret. Used by the Control UI as a best-effort
  // rollback when CRD creation fails after the Secret was already created
  // (see PR-A / A2 — Secret-first + CRD-second transactional create).
  //
  // The deleted Secret is the point of no return. The administrator is checked
  // before the claim of a permit and before the deletion. A claim is released or
  // finalized without a check, also after a refusal.
  router.delete(
    '/admin/mcp-secrets/:name',
    enforceNamespace(config.mcpServersNamespace),
    mcpSecretDeleteEdgeRateLimit,
    mcpSecretDeleteRateLimit,
    // Only a delete without an identity claims a permit in the database as well.
    adminRoute('outside', async (req, res) => {
      if (isPlatformManagedSecretName(req.params.name)) {
        res.status(400).json({ error: PLATFORM_MANAGED_SECRET_ERROR })
        return
      }
      const name = req.params.name.trim()
      const requestedPrecondition = requestSecretPreconditions(req.body)
      let deletePrecondition: SecretPreconditions | null = requestedPrecondition
      let rollbackClaim: McpSecretRollbackPermitClaimBinding | null = null
      const settleRollbackClaim = async (mode: 'release' | 'finalize'): Promise<void> => {
        if (!rollbackClaim) return
        const binding = rollbackClaim
        rollbackClaim = null
        try {
          await rollbackPermits[mode](binding)
        } catch (err) {
          logger.warn(
            {
              err,
              module: 'admin-secrets',
              event: `mcp-secret-delete-rollback-claim-${mode}-failed`,
              name,
              namespace: config.mcpServersNamespace,
              ...startedBy(req),
            },
            `MCP Secret rollback claim could not ${mode}`
          )
        }
      }
      if (requestedPrecondition) {
        // Current clients send the identity returned by POST and retain the
        // established compare-and-delete contract.
      } else {
        // Only a body that carries no caller-supplied field can use the
        // short-lived server-side permit issued during this admin session's
        // successful create. Any other body must use the complete identity
        // contract.
        //
        // "No field" is what reaches this check, not what the client sent:
        // enforceNamespace (registered on this route above) deletes a
        // top-level `namespace` before the handler runs, so `{"namespace":…}`
        // arrives as `{}` and also takes the permit path. That grants nothing
        // — the namespace is server-determined, and the permit is bound to
        // this session's JTI, the name, and the configured namespace — but the
        // admitted set is wider than "the historical empty body" alone.
        if (!isLegacyMcpSecretDeleteBody(req.body)) {
          res.status(428).json({
            error: 'secret_identity_precondition_required',
            message: SECRET_IDENTITY_PRECONDITION_REMEDY,
          })
          return
        }
        const sessionJti = (req as UiAuthedRequest).adminAuth?.jti ?? ''
        if (!sessionJti) {
          res.status(428).json({
            error: 'secret_identity_precondition_required',
            message: SECRET_IDENTITY_PRECONDITION_REMEDY,
          })
          return
        }
        try {
          const lookup = { sessionJti, name, namespace: config.mcpServersNamespace }
          const claimed = await writeAsAdmin(req, db =>
            db ? rollbackPermits.claim(lookup, db) : rollbackPermits.claim(lookup)
          )
          deletePrecondition = claimed
            ? { uid: claimed.uid, resourceVersion: claimed.resourceVersion }
            : null
          if (claimed) {
            rollbackClaim = {
              sessionJti,
              name,
              namespace: config.mcpServersNamespace,
              claimToken: claimed.claimToken,
            }
          }
        } catch (err) {
          if (isAdminRefusal(err)) throw err
          logger.error(
            {
              err,
              module: 'admin-secrets',
              event: 'mcp-secret-delete-rollback-permit-unavailable',
              name,
              namespace: config.mcpServersNamespace,
            },
            'MCP Secret delete could not read its rollback permit'
          )
          res.status(503).json({
            error: 'mcp_secret_rollback_permit_unavailable',
            outcome: 'repair_required',
          })
          return
        }
        if (!deletePrecondition?.uid || !deletePrecondition.resourceVersion) {
          // A claim taken above is held until something settles it. This is the
          // only exit that can be reached with a claim in hand and no delete
          // attempted, so release it here rather than letting the lease expire:
          // the permit stays usable for the caller's retry instead of answering
          // 428 for the rest of the lease.
          await settleRollbackClaim('release')
          res.status(428).json({
            error: 'secret_identity_precondition_required',
            message: SECRET_IDENTITY_PRECONDITION_REMEDY,
          })
          return
        }
      }
      let existing: {
        metadata?: { labels?: Record<string, string>; uid?: string; resourceVersion?: string }
      } | null
      try {
        existing = (await gateway.getSecret(name, config.mcpServersNamespace)) as typeof existing
      } catch (err) {
        if (extractHttpStatus(err) === 404) {
          await settleRollbackClaim('finalize')
          res.status(404).json({ error: `Secret "${name}" not found` })
          return
        }
        await settleRollbackClaim('release')
        throw err
      }
      if (!existing) {
        await settleRollbackClaim('finalize')
        res.status(404).json({ error: `Secret "${name}" not found` })
        return
      }
      const currentPrecondition = secretIdentityPreconditions(existing)
      if (!currentPrecondition) {
        await settleRollbackClaim('release')
        res.status(503).json({ error: 'secret_identity_unavailable', outcome: 'repair_required' })
        return
      }
      if (!deletePrecondition) {
        res.status(428).json({
          error: 'secret_identity_precondition_required',
          message: SECRET_IDENTITY_PRECONDITION_REMEDY,
        })
        return
      }
      if (
        currentPrecondition.uid !== deletePrecondition.uid ||
        currentPrecondition.resourceVersion !== deletePrecondition.resourceVersion
      ) {
        await settleRollbackClaim('finalize')
        res.status(409).json({ error: 'secret_identity_changed', outcome: 'repair_required' })
        return
      }
      if (existing.metadata?.labels?.[RECIPE_SECRET_LABEL_KEY] === RECIPE_SECRET_LABEL_VALUE) {
        await settleRollbackClaim('release')
        res.status(409).json({
          error: `Secret "${name}" is owned by a WorkflowRecipe; delete it through /admin/recipe-secrets`,
        })
        return
      }
      const referenceState = await findSecretReferenceState(
        gateway,
        name,
        config.mcpServersNamespace
      )
      if (referenceState === 'referenced') {
        await settleRollbackClaim('release')
        res.status(409).json({ error: 'mcp_secret_in_use', outcome: 'repair_required' })
        return
      }
      if (referenceState === 'unknown') {
        await settleRollbackClaim('release')
        res
          .status(503)
          .json({ error: 'mcp_secret_reference_check_unavailable', outcome: 'repair_required' })
        return
      }
      if (rollbackClaim) {
        logger.warn(
          {
            module: 'admin-secrets',
            event: 'mcp-secret-delete-legacy-server-side-permit',
            name,
            namespace: config.mcpServersNamespace,
            preconditionSource: 'server-side-permit',
          },
          'MCP Secret delete used a server-side rollback permit'
        )
      }
      const precondition = deletePrecondition
      try {
        const deleted = await withEffectCheck(req, (...check) =>
          gateway.deleteSecret(name, config.mcpServersNamespace, precondition, ...check)
        )
        await settleRollbackClaim('finalize')
        res.status(200).json(toPublicDeleteSecretSummary(deleted))
      } catch (err) {
        if (extractHttpStatus(err) === 409) {
          await settleRollbackClaim('finalize')
          res.status(409).json({ error: 'secret_identity_changed', outcome: 'repair_required' })
          return
        }
        // Also when nobody knows whether the Secret is gone. The permit names it by uid
        // and version, so a repetition deletes nothing else, or finds nothing.
        await settleRollbackClaim('release')
        throw err
      }
    })
  )

  // ── WorkflowRecipe Secrets ──────────────────────────────────────────────────
  // K8s Secrets in the `sandbox-recipes` namespace referenced by
  // WorkflowRecipe `workloads[].envSecret`. Tagged with the
  // `clerum.io/recipe-secret=true` label so list/filter excludes service-account
  // tokens, coordinator tokens, and other unrelated secrets in the namespace.
  //
  // Every recipe Secret also carries exactly ONE ownership label:
  //   - `clerum.io/shared=true` — any recipe may reference it via envSecret.
  //   - `clerum.io/owner-recipe=<recipe-name>` — only that recipe may reference
  //     it. WRC's reconciler refuses projection for any other recipe; the
  //     boundary holds even against malicious third-party recipe authors.

  const RECIPE_SECRET_NAMESPACES = new Set([
    config.sandboxNamespace,
    config.mcpServersNamespace,
    config.sandboxUiNamespace,
  ])
  // Issue #637 — the ownership READ predicate (OWNER_RECIPE_LABEL_KEY,
  // SHARED_LABEL_KEY, SecretOwnership, parseSecretOwnership) is imported from the
  // single source of truth (@clerum/workflow-runtime-core via ../../secretOwnership)
  // so the label WRITE path here cannot drift from the WRC read gate. The
  // write-side helpers below (ownershipLabels / parseOwnershipFromBody) are
  // control-api-specific and stay local.

  function ownershipLabels(ownership: SecretOwnership): Record<string, string> {
    switch (ownership.kind) {
      case 'shared':
        return { [SHARED_LABEL_KEY]: 'true' }
      case 'owner-recipe':
        return { [OWNER_RECIPE_LABEL_KEY]: ownership.recipeName }
      case 'unlabeled':
        return {}
    }
  }

  // Parse + validate the ownership descriptor a POST body carries.
  // Returns either the descriptor or a 400-shape error.
  function parseOwnershipFromBody(
    body: unknown
  ):
    | { ok: true; ownership: Exclude<SecretOwnership, { kind: 'unlabeled' }> }
    | { ok: false; error: string } {
    const o = (body as { ownership?: unknown }).ownership
    if (!o || typeof o !== 'object') {
      return {
        ok: false,
        error: 'ownership is required: { kind: "shared" } or { kind: "owner-recipe", recipeName }',
      }
    }
    const kind = (o as { kind?: unknown }).kind
    if (kind === 'shared') {
      return { ok: true, ownership: { kind: 'shared' } }
    }
    if (kind === 'owner-recipe') {
      const recipeName = (o as { recipeName?: unknown }).recipeName
      if (typeof recipeName !== 'string' || !recipeName.trim()) {
        return { ok: false, error: 'ownership.recipeName is required when kind="owner-recipe"' }
      }
      return { ok: true, ownership: { kind: 'owner-recipe', recipeName: recipeName.trim() } }
    }
    return { ok: false, error: 'ownership.kind must be "shared" or "owner-recipe"' }
  }

  function parseRecipeSecretTargetNamespace(
    body: unknown
  ): { ok: true; namespace: string } | { ok: false; error: string } {
    const raw = (body as { targetNamespace?: unknown }).targetNamespace
    const namespace =
      typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : config.sandboxNamespace
    if (!RECIPE_SECRET_NAMESPACES.has(namespace)) {
      return {
        ok: false,
        error: `targetNamespace must be one of: ${[...RECIPE_SECRET_NAMESPACES].join(', ')}`,
      }
    }
    return { ok: true, namespace }
  }

  async function listRecipeSecretsForNamespace(namespace: string): Promise<{
    namespace: string
    items: unknown[]
  }> {
    try {
      return { namespace, items: await gateway.listSecrets(namespace) }
    } catch (err) {
      if (namespace === config.sandboxNamespace) throw err

      const statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : undefined
      logger.warn(
        {
          module: 'admin-secrets',
          event: 'recipe-secret-namespace-list-degraded',
          namespace,
          statusCode,
        },
        'Recipe Secret namespace listing degraded'
      )
      return { namespace, items: [] }
    }
  }

  async function recipeExists(recipeName: string): Promise<boolean> {
    try {
      const items = (await gateway.listResource(
        'workflowrecipes',
        config.sandboxNamespace
      )) as Array<{ metadata?: { name?: string } }>
      return items.some(r => r.metadata?.name === recipeName)
    } catch (err) {
      // The ownership claim cannot be validated when the source of truth is
      // unavailable. Fail closed before creating a Secret rather than treating
      // an apiserver failure as proof that the recipe exists.
      throw err
    }
  }

  /**
   * Read a Secret for an identity-fenced mutation, mapping ONLY a 404 to
   * `null`. Every other read failure (403, 5xx, timeout) propagates: the
   * recipe-secret PUT/DELETE fence compares the live UID/RV against the
   * caller's, and collapsing an apiserver outage into "not found" would tell
   * the operator the Secret is gone while it still exists — the same false
   * proof `recipeExists` used to hand out before this PR made it fail closed.
   */
  async function readSecretOrNotFound(name: string, namespace: string): Promise<unknown | null> {
    try {
      return await gateway.getSecret(name, namespace)
    } catch (err) {
      if (extractHttpStatus(err) === 404) return null
      throw err
    }
  }

  async function getRecipeSecret(
    name: string,
    namespace = config.sandboxNamespace
  ): Promise<Record<string, unknown> | null> {
    const existing = await readSecretOrNotFound(name, namespace)
    if (!existing) return null
    const labels = ((existing as { metadata?: { labels?: Record<string, string> } }).metadata
      ?.labels || {}) as Record<string, string>
    return labels[RECIPE_SECRET_LABEL_KEY] === RECIPE_SECRET_LABEL_VALUE
      ? (existing as Record<string, unknown>)
      : null
  }

  router.get(
    '/admin/recipe-secrets',
    enforceNamespace(config.sandboxNamespace),
    asyncHandler(async (_req, res) => {
      const namespaceItems = await Promise.all(
        [...RECIPE_SECRET_NAMESPACES].map(namespace => listRecipeSecretsForNamespace(namespace))
      )
      const rows = namespaceItems.flatMap(({ namespace, items }) =>
        items
          .filter(item => {
            const labels = ((item as { metadata?: { labels?: Record<string, string> } }).metadata
              ?.labels || {}) as Record<string, string>
            return String(labels[RECIPE_SECRET_LABEL_KEY] || '') === RECIPE_SECRET_LABEL_VALUE
          })
          .map(item => {
            const metadata = (
              item as {
                metadata?: {
                  name?: string
                  labels?: Record<string, string>
                  uid?: string
                  resourceVersion?: string
                }
              }
            ).metadata
            const name = String(metadata?.name || '').trim()
            const keys = Array.isArray((item as { keys?: string[] }).keys)
              ? (item as { keys: string[] }).keys
              : []
            const ownership = parseSecretOwnership(metadata?.labels || {})
            const identity = secretIdentityPreconditions(item)
            return {
              name,
              namespace,
              keys,
              ownership,
              ...(identity ?? {}),
            }
          })
          .filter(row => row.name.length > 0)
      )
      res.status(200).json({ items: rows })
    })
  )

  router.post(
    '/admin/recipe-secrets',
    enforceNamespace(config.sandboxNamespace),
    adminRoute('outside', async (req, res) => {
      const { name, data } = req.body as {
        name?: string
        data?: Record<string, string>
      }

      if (!name || typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required' })
        return
      }
      if (!isValidDNSSubdomain(name.trim())) {
        res.status(400).json({
          error: 'Invalid secret name: must be lowercase alphanumeric and hyphens, max 253 chars',
        })
        return
      }
      if (isPlatformManagedSecretName(name)) {
        res.status(400).json({ error: PLATFORM_MANAGED_SECRET_ERROR })
        return
      }
      if (!data || typeof data !== 'object' || Object.keys(data).length === 0) {
        res
          .status(400)
          .json({ error: 'data is required and must contain at least one key-value pair' })
        return
      }
      for (const [key, val] of Object.entries(data)) {
        const keyError = invalidSecretDataKeyReason(key)
        if (keyError) {
          res.status(400).json({ error: keyError })
          return
        }
        if (typeof val !== 'string') {
          res.status(400).json({ error: `data["${key}"] must be a string` })
          return
        }
      }

      const ownershipParse = parseOwnershipFromBody(req.body)
      if (!ownershipParse.ok) {
        res.status(400).json({ error: ownershipParse.error })
        return
      }
      const ownership = ownershipParse.ownership
      if (ownership.kind === 'owner-recipe' && !(await recipeExists(ownership.recipeName))) {
        res.status(400).json({
          error: `ownership.recipeName "${ownership.recipeName}" does not match any WorkflowRecipe in namespace "${config.sandboxNamespace}"`,
        })
        return
      }
      const namespaceParse = parseRecipeSecretTargetNamespace(req.body)
      if (!namespaceParse.ok) {
        res.status(400).json({ error: namespaceParse.error })
        return
      }
      const targetNamespace = namespaceParse.namespace

      const secretReq: SecretUpsertRequest = {
        name: name.trim(),
        namespace: targetNamespace,
        type: 'Opaque',
        labels: {
          [RECIPE_SECRET_LABEL_KEY]: RECIPE_SECRET_LABEL_VALUE,
          ...ownershipLabels(ownership),
        },
        stringData: data,
      }

      const created = await withEffectCheck(req, check =>
        check ? gateway.createSecret(secretReq, undefined, check) : gateway.createSecret(secretReq)
      )
      const identity = secretIdentityPreconditions(created)
      if (!identity) {
        res.status(503).json({ error: 'secret_identity_unavailable', outcome: 'repair_required' })
        return
      }
      res.status(201).json({
        name: name.trim(),
        namespace: targetNamespace,
        ownership,
        ...identity,
        created: true,
      })
    })
  )

  router.put(
    '/admin/recipe-secrets',
    enforceNamespace(config.sandboxNamespace),
    adminRoute('outside', async (req, res) => {
      const { name, data, removeKeys } = req.body as {
        name?: string
        data?: Record<string, string>
        removeKeys?: string[]
      }

      if (!name || typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required' })
        return
      }
      const dataEntries = data && typeof data === 'object' ? Object.entries(data) : []
      const removeList = Array.isArray(removeKeys)
        ? removeKeys.filter(k => typeof k === 'string' && k.length > 0)
        : []
      if (dataEntries.length === 0 && removeList.length === 0) {
        res.status(400).json({ error: 'data or removeKeys is required' })
        return
      }
      for (const [key, val] of dataEntries) {
        const keyError = invalidSecretDataKeyReason(key)
        if (keyError) {
          res.status(400).json({ error: keyError })
          return
        }
        if (typeof val !== 'string') {
          res.status(400).json({ error: `data["${key}"] must be a string` })
          return
        }
      }
      const namespaceParse = parseRecipeSecretTargetNamespace(req.body)
      if (!namespaceParse.ok) {
        res.status(400).json({ error: namespaceParse.error })
        return
      }
      const targetNamespace = namespaceParse.namespace

      // Guardrail: refuse to mutate a workflow Secret that isn't a recipe
      // secret. Without this, the name alone could target coordinator tokens or
      // mcp-host/runtime auth Secrets that share an allowed namespace.
      const existing = (await readSecretOrNotFound(name.trim(), targetNamespace)) as {
        metadata?: {
          labels?: Record<string, string>
          uid?: string
          resourceVersion?: string
        }
        data?: Record<string, string>
      } | null
      const existingLabels = (existing && existing.metadata?.labels) || {}
      if (existingLabels[RECIPE_SECRET_LABEL_KEY] !== RECIPE_SECRET_LABEL_VALUE) {
        res.status(404).json({ error: 'Recipe secret not found' })
        return
      }
      const precondition = secretIdentityPreconditions(existing)
      if (!precondition) {
        res.status(503).json({ error: 'secret_identity_unavailable', outcome: 'repair_required' })
        return
      }

      // Merge semantics: overlay incoming keys onto existing data; drop keys
      // listed in removeKeys. Lets callers update one value without resending
      // every other key (and without us ever returning the existing values).
      const existingData = (existing && existing.data) || {}
      const mergedData: Record<string, string> = { ...existingData }
      for (const [k, v] of dataEntries) {
        mergedData[k] = Buffer.from(v, 'utf8').toString('base64')
      }
      for (const k of removeList) {
        delete mergedData[k]
      }

      if (Object.keys(mergedData).length === 0) {
        res.status(400).json({ error: 'secret must retain at least one key' })
        return
      }

      const preservedOwnership = parseSecretOwnership(existingLabels)
      const secretReq: SecretUpsertRequest = {
        name: name.trim(),
        namespace: targetNamespace,
        type: 'Opaque',
        labels: {
          [RECIPE_SECRET_LABEL_KEY]: RECIPE_SECRET_LABEL_VALUE,
          ...ownershipLabels(preservedOwnership),
        },
        data: mergedData,
      }

      const updated = await withEffectCheck(req, check =>
        check
          ? gateway.updateSecret(secretReq, precondition, undefined, check)
          : gateway.updateSecret(secretReq, precondition)
      )
      res.status(200).json(toPublicSecretSummary(updated))
    })
  )

  router.delete(
    '/admin/recipe-secrets/:name',
    enforceNamespace(config.sandboxNamespace),
    adminRoute('outside', async (req, res) => {
      const name = req.params.name
      const namespaceParse = parseRecipeSecretTargetNamespace(req.query)
      if (!namespaceParse.ok) {
        res.status(400).json({ error: namespaceParse.error })
        return
      }
      const targetNamespace = namespaceParse.namespace
      const existing = await getRecipeSecret(name, targetNamespace)
      if (!existing) {
        res.status(404).json({ error: 'Recipe secret not found' })
        return
      }
      const requestedPrecondition = requestSecretPreconditions(req.body)
      if (!requestedPrecondition) {
        res.status(428).json({
          error: 'secret_identity_precondition_required',
          message: SECRET_IDENTITY_PRECONDITION_REMEDY,
        })
        return
      }
      const currentPrecondition = secretIdentityPreconditions(existing)
      if (!currentPrecondition) {
        res.status(503).json({ error: 'secret_identity_unavailable', outcome: 'repair_required' })
        return
      }
      if (
        currentPrecondition.uid !== requestedPrecondition.uid ||
        currentPrecondition.resourceVersion !== requestedPrecondition.resourceVersion
      ) {
        res.status(409).json({ error: 'secret_identity_changed', outcome: 'repair_required' })
        return
      }
      const deleted = await withEffectCheck(req, (...check) =>
        gateway.deleteSecret(name, targetNamespace, requestedPrecondition, ...check)
      )
      res.status(200).json(toPublicDeleteSecretSummary(deleted))
    })
  )

  return router
}
