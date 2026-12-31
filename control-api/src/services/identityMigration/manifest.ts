import { randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import { IDENTITY_MIGRATION_FOUNDATION_MIGRATION } from '../../migrations/identityMigrationFoundation.js'
import { rootLogger } from '../../observability/logger.js'
import { loadOidcProviderConfiguration } from '../../oidc/configuration.js'
import { stableStringify } from '../../utils/stableStringify.js'
import { type Attestation, attestationSchema, leftOutFacts, openFacts } from './attestation.js'
import {
  type ActorProof,
  type EffectivePlan,
  IDENTITY_MIGRATION_LIMITS,
  IdentityMigrationError,
  type Limits,
  type Receipt,
  fingerprintOf,
  inSnapshot,
  isTakenUserId,
  keyHashOf,
  lockAllPlans,
  readEffectivePlans,
  record,
  withinLimits,
} from './planStore.js'
import { readRegistryConnection } from './registryConnection.js'
import {
  REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
  type RegistryEvidenceResult,
  type RegistryExpectation,
  isRecent,
  verifyRegistryEvidence,
} from './registryEvidence.js'
import { databaseTime, fieldOf, sha256 } from './shared.js'
import type { Blocker } from './types.js'

const logger = rootLogger.child({ module: 'identity-migration' })

/** An administrator who can be moved, and the member account that they get. */
export type ApprovedAdmin = {
  legacyAdminId: string
  userId: string
  /** `absent_user`: the account does not exist yet, and `userId` is the id reserved for it. */
  branch: 'existing_user' | 'absent_user'
}

export type ManifestBlocker = {
  /** Null for what concerns the installation and not one administrator. */
  legacyAdminId: string | null
  code:
    | Blocker
    /** No plan is stored, it cannot be read, or it is not what a classification finds now. */
    | 'NO_CURRENT_PLAN'
    /** Nobody has attested, or the newest attestation is for another digest or older than 15 minutes. */
    | 'NO_CURRENT_ATTESTATION'
    /** The attestation lacks a field of this release, or states something that has to be settled first. */
    | 'ATTESTATION_INCOMPLETE'
    | 'SCHEMA_NOT_COMPLETE'
    /** There is no active administrator, so nobody could administer afterwards. */
    | 'NO_ADMINISTRATOR'
    /** `registry.cause` in the manifest says why. */
    | 'REGISTRY_EVIDENCE_UNVERIFIED'
}

/**
 * What the database has of the schema that the migration
 * `0174_identity_migration_foundation` creates. RECORD_DRIFT: the record of the
 * migration says one thing and the schema another.
 */
export type SchemaShape = 'ABSENT' | 'PARTIAL' | 'RECORD_DRIFT' | 'COMPLETE'

/** What the database of Control API alone can say. */
export type LocalReadiness = {
  /** See `digestOf`. */
  digest: string
  approved: ApprovedAdmin[]
  /**
   * The revision of every stored plan, also of disabled and deleted
   * administrators, whose access to the Registry can still work.
   */
  planRevisions: Record<string, number>
  schemaShape: SchemaShape
  blockers: ManifestBlocker[]
}

/**
 * What the later switch will revoke, as counts of what can still be used now.
 * They block nothing. An open invitation of an administrator and the Desktop
 * invitation that was sent with it are two.
 */
export type PendingCounts = {
  administratorInvitations: number
  memberResets: number
  administratorResets: number
  emailChanges: number
  /** The active links between a Desktop operator and an administrator. */
  operatorLinks: number
}

/**
 * Whether the preparation is complete, worked out at the time of the read and
 * stored nowhere. It says nothing about the access that administrators have in
 * the Registry: that stays OPEN here, and the later switch has to settle it.
 */
export type Manifest = LocalReadiness & {
  status: 'READY_FOR_REVALIDATION' | 'BLOCKED'
  registryContainment: 'OPEN'
  registry: RegistryEvidenceResult
  pending: PendingCounts
  /**
   * The newest attestation. `current`: it was given for this digest, and not more
   * than 15 minutes ago. `openFields` names what in it is missing or does not let
   * anybody go on yet, and `notApplicable` has the reason for every field that has
   * one in place of a fact.
   */
  attestation: {
    id: string
    recordedAt: string
    current: boolean
    openFields: string[]
    notApplicable: Record<string, string>
  } | null
}

// ── Schema ──────────────────────────────────────────────────────────────────

/** Every column that the migration creates, as PostgreSQL prints its type and default. */
const COLUMNS: Record<string, Record<string, string>> = {
  users: {
    is_administrator: 'boolean not null default false',
    admin_authority_generation: 'bigint not null default 1',
  },
  identity_migration_plans: {
    legacy_admin_id: 'uuid not null',
    proposed_user_id: 'uuid not null',
    observed_target_user_id: 'uuid',
    revision: 'bigint not null',
    classification: 'text not null',
    blockers: "text[] not null default '{}'::text[]",
    contenders: 'jsonb not null',
    observed_session_version: 'bigint not null',
    observed_target_admin_generation: 'bigint',
    observed_target_password_generation: 'bigint',
    observed_target_lifecycle_version: 'bigint',
    source_credential_class: 'text not null',
    target_credential_class: 'text',
    credential_evidence: 'jsonb not null',
    observation_digest: 'text not null',
    resolution: 'jsonb',
    created_at: 'timestamp with time zone not null default now()',
    updated_at: 'timestamp with time zone not null default now()',
  },
  identity_migration_journal: {
    id: 'uuid not null default gen_random_uuid()',
    operation_id: 'uuid not null',
    action: 'text not null',
    outcome: 'text not null',
    legacy_admin_id: 'uuid',
    target_user_id: 'uuid',
    prior_revision: 'bigint',
    new_revision: 'bigint',
    observation_digest: 'text not null',
    detail: 'jsonb not null',
    actor_control_admin_id: 'uuid not null',
    actor_session_version: 'bigint not null',
    idempotency_key_hash: 'text not null',
    intent_fingerprint: 'text not null',
    recorded_at: 'timestamp with time zone not null default now()',
  },
}

/**
 * Compares the catalog with the migration. It reads pg_catalog and not
 * information_schema, which leaves out what the role has no right on. A CHECK
 * counts only when it reads like the one of the migration, a trigger only while
 * it is enabled, and an index only when it is valid.
 */
async function readSchemaShape(db: DbClient): Promise<SchemaShape> {
  const recorded = await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
    IDENTITY_MIGRATION_FOUNDATION_MIGRATION,
  ])
  const columns = await db.query(
    `SELECT c.relname AS "table", a.attname AS "column",
            format_type(a.atttypid, a.atttypmod)
              || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
              || COALESCE(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS definition
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.oid = ANY (SELECT to_regclass('public.' || name) FROM unnest($1::text[]) name)
        AND a.attnum > 0 AND NOT a.attisdropped`,
    [Object.keys(COLUMNS)]
  )
  const guards = await db.query(
    `SELECT EXISTS (
              SELECT 1 FROM pg_constraint
               WHERE conrelid = to_regclass('public.users')
                 AND conname = 'users_admin_authority_generation_positive'
                 AND regexp_replace(pg_get_constraintdef(oid), '\\s+', '', 'g')
                     = 'CHECK((admin_authority_generation>0))'
            ) AS "isPositive",
            EXISTS (
              SELECT 1 FROM pg_trigger
               WHERE tgrelid = to_regclass('public.users')
                 AND tgname = 'users_admin_generation_monotonic' AND tgenabled = 'O'
            ) AS "isMonotonic",
            EXISTS (
              SELECT 1 FROM pg_index
               WHERE indexrelid = to_regclass('public.idx_imj_single_row_idempotency_key')
                 AND indisunique AND indisvalid
            ) AS "isSingleRow"`
  )
  const found = new Map(
    (columns.rows as { table: string; column: string; definition: string }[]).map(row => [
      `${row.table}.${row.column}`,
      // After some ways of adding a column the same number is printed as a text.
      row.definition.replace("'1'::bigint", '1'),
    ])
  )
  const expected = Object.entries(COLUMNS).flatMap(([table, definitions]) =>
    Object.entries(definitions).map(([column, definition]) => ({
      name: `${table}.${column}`,
      definition,
    }))
  )
  const hasGuard = Object.values(guards.rows[0] as Record<string, boolean>)
  const isAbsent = !hasGuard.some(Boolean) && !expected.some(({ name }) => found.has(name))
  const isComplete =
    hasGuard.every(Boolean) &&
    expected.every(({ name, definition }) => found.get(name) === definition)
  if (recorded.rows.length > 0) return isComplete ? 'COMPLETE' : 'RECORD_DRIFT'
  if (isComplete) return 'RECORD_DRIFT'
  return isAbsent ? 'ABSENT' : 'PARTIAL'
}

// ── What the database says ──────────────────────────────────────────────────

/** One administrator, as the digest covers them. */
type PlanDigest = {
  legacyAdminId: string
  /** Null, like the next one, for an administrator without a plan. */
  revision: number | null
  /** The observation digest that the plan was stored with. */
  recordedDigest: string | null
  /**
   * The one that a classification finds now. Null without a plan, for a deleted
   * administrator, and for everybody if one of the plans cannot be read.
   */
  foundDigest: string | null
}

/**
 * SHA-256 over what an attestation is given for:
 *
 *     identity-migration-readiness-v1:{"approved":[{"branch":...,"legacyAdminId":...,
 *     "userId":...}],"plans":[{"foundDigest":...,"legacyAdminId":...,"recordedDigest":...,
 *     "revision":...}],"schemaShape":...}
 *
 * The text is UTF-8 JSON without spaces, with the keys of every object sorted by
 * name. Both lists are sorted by the id of the administrator. `approved` is the
 * list in the manifest. `plans` has every administrator, also disabled ones and
 * those without a plan, and every plan of a deleted one. What is missing is
 * `null`. Any change of this form needs a new version in the prefix.
 *
 * There is no time in it, and nothing of the attestation, of the Registry or of
 * the pending items. So it stays the same while the evidence gets old, and
 * whoever reads the same data later gets the same digest.
 */
function digestOf(approved: ApprovedAdmin[], plans: PlanDigest[], schemaShape: SchemaShape) {
  return sha256(
    `identity-migration-readiness-v1:${stableStringify({ approved, plans, schemaShape })}`
  )
}

type StoredPlan = { id: string; revision: string; digest: string; isReservedIdTaken: boolean }

/** If one of the stored plans cannot be read, none is known, and `unreadable` says whose it is. */
async function readPlans(db: DbClient): Promise<{
  plans: Map<string, EffectivePlan>
  unreadable: { legacyAdminId: string | null } | null
}> {
  try {
    const plans = await readEffectivePlans(db)
    return { plans: new Map(plans.map(plan => [plan.legacyAdminId, plan])), unreadable: null }
  } catch (error) {
    // Every other failure is not about a plan, and there is no report then.
    if (!(error instanceof IdentityMigrationError) || error.code !== 'stored_plan_unreadable') {
      throw error
    }
    return { plans: new Map(), unreadable: { legacyAdminId: error.detail.legacyAdminId ?? null } }
  }
}

/** Null unless the stored plan is what a classification finds now, and names one account. */
function approvedAccountOf(plan: EffectivePlan, isReservedIdTaken: boolean): ApprovedAdmin | null {
  const { legacyAdminId, proposedUserId, fresh } = plan
  if (!plan.effective) return null
  if (fresh.classification === 'absent_user') {
    return isReservedIdTaken
      ? null
      : { legacyAdminId, userId: proposedUserId, branch: 'absent_user' }
  }
  return fresh.classification === 'existing_user' && fresh.targetUserId !== null
    ? { legacyAdminId, userId: fresh.targetUserId, branch: 'existing_user' }
    : null
}

/**
 * What the database says about the administrators, their plans and the schema.
 *
 * The caller owns the transaction, and it has to be one REPEATABLE READ
 * transaction. Locks on the accounts and the plans do not replace that: the
 * links, the provider sign-ins, the deleted members, the journal and the
 * connection to the Registry are read as well, each with a statement of its own.
 * Nothing is written.
 */
export async function readLocalReadiness(db: DbClient): Promise<LocalReadiness> {
  const schemaShape = await readSchemaShape(db)
  if (schemaShape !== 'COMPLETE') {
    // Without all the columns the accounts cannot be read either.
    return {
      digest: digestOf([], [], schemaShape),
      approved: [],
      planRevisions: {},
      schemaShape,
      blockers: [{ legacyAdminId: null, code: 'SCHEMA_NOT_COMPLETE' }],
    }
  }
  const admins = await db.query(
    'SELECT id::text AS id, status FROM control_admin_users ORDER BY id'
  )
  const stored = await db.query(
    `SELECT p.legacy_admin_id::text AS id, p.revision::text AS revision,
            p.observation_digest AS digest,
            ${isTakenUserId('p.proposed_user_id')} AS "isReservedIdTaken"
       FROM identity_migration_plans p
      ORDER BY p.legacy_admin_id`
  )
  const known = admins.rows as { id: string; status: string }[]
  const rows = new Map((stored.rows as StoredPlan[]).map(row => [row.id, row]))
  const { plans, unreadable } = await readPlans(db)

  const approved: ApprovedAdmin[] = []
  const blockers: ManifestBlocker[] = []
  for (const { id: legacyAdminId, status } of known) {
    if (unreadable) break
    const plan = plans.get(legacyAdminId)
    if (!plan) {
      // A disabled administrator too: nobody has looked at their accounts yet.
      blockers.push({ legacyAdminId, code: 'NO_CURRENT_PLAN' })
    } else if (status === 'active') {
      const account = approvedAccountOf(plan, rows.get(legacyAdminId)?.isReservedIdTaken !== false)
      const codes =
        plan.fresh.blockers.length > 0 ? plan.fresh.blockers : ['NO_CURRENT_PLAN' as const]
      if (account) approved.push(account)
      else blockers.push(...codes.map(code => ({ legacyAdminId, code })))
    }
  }
  if (unreadable) blockers.push({ ...unreadable, code: 'NO_CURRENT_PLAN' })
  if (!known.some(({ status }) => status === 'active')) {
    blockers.push({ legacyAdminId: null, code: 'NO_ADMINISTRATOR' })
  }

  const ids = [...new Set([...known.map(({ id }) => id), ...rows.keys()])].sort()
  const digests = ids.map((legacyAdminId): PlanDigest => {
    const row = rows.get(legacyAdminId)
    return {
      legacyAdminId,
      revision: row ? Number(row.revision) : null,
      recordedDigest: row?.digest ?? null,
      foundDigest: plans.get(legacyAdminId)?.fresh.digest ?? null,
    }
  })
  return {
    digest: digestOf(approved, digests, schemaShape),
    approved,
    planRevisions: Object.fromEntries(
      [...rows.values()].map(({ id, revision }) => [id, Number(revision)])
    ),
    schemaShape,
    blockers,
  }
}

async function readPending(db: DbClient, now: Date): Promise<PendingCounts> {
  const found = await db.query(
    `SELECT ((SELECT count(*) FROM control_admin_invitations
               WHERE status IN ('pending', 'opened') AND expires_at > $1)
             + (SELECT count(*) FROM invitations
                 WHERE purpose = 'admin_desktop_access' AND status IN ('draft', 'pending')
                   AND expires_at > $1))::int AS "administratorInvitations",
            (SELECT count(*) FROM invitations
              WHERE purpose = 'password_reset' AND status IN ('draft', 'pending')
                AND expires_at > $1)::int AS "memberResets",
            (SELECT count(*) FROM control_admin_password_reset_requests
              WHERE status = 'pending' AND expires_at > $1)::int AS "administratorResets",
            (SELECT count(*) FROM control_admin_email_change_requests
              WHERE status = 'pending' AND expires_at > $1)::int AS "emailChanges",
            (SELECT count(*) FROM gfs_desktop_operator_links
              WHERE state = 'active')::int AS "operatorLinks"`,
    [now]
  )
  return found.rows[0] as PendingCounts
}

// ── The Registry ────────────────────────────────────────────────────────────

/**
 * What evidence has to fit now, from the connection itself and never from what
 * was attested. It has to have the plans of all administrators and no others.
 */
export async function readRegistryExpectation(
  db: DbClient,
  planRevisions: Record<string, number>,
  corroboration: unknown
): Promise<RegistryExpectation> {
  const connected = await readRegistryConnection(db)
  if (connected.connection === 'none') return connected
  return {
    ...connected,
    affectedSubs: Object.keys(planRevisions),
    templateDigest: REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
    planRevisions,
    corroboration,
  }
}

// ── The manifest ────────────────────────────────────────────────────────────

type StoredAttestation = {
  id: string
  recordedAt: Date
  outcome: string
  digest: string
  attestation: unknown
  /** Whether this one or any before it has evidence from the Registry. */
  hadRegistryEvidence: boolean
}

/** The newest one, whatever it says. An older one never counts again, also if it fits better. */
async function readAttestation(db: DbClient): Promise<StoredAttestation | null> {
  const found = await db.query(
    `SELECT operation_id::text AS id, recorded_at AS "recordedAt", outcome,
            observation_digest AS digest, detail->'attestation' AS attestation,
            EXISTS (SELECT FROM identity_migration_journal AS earlier
                     WHERE earlier.action = 'attest'
                       AND earlier.detail->'attestation'->'registry' ? 'transcript')
              AS "hadRegistryEvidence"
       FROM identity_migration_journal
      WHERE action = 'attest'
      ORDER BY recorded_at DESC, id DESC
      LIMIT 1`
  )
  return (found.rows[0] as StoredAttestation | undefined) ?? null
}

/**
 * Whether the Global File System holds or held a file. Only its controller stores
 * files, while Control API makes folders in it as well.
 */
async function hasStoredFiles(db: DbClient): Promise<boolean> {
  const found = await db.query(
    `SELECT EXISTS (SELECT FROM gfs_resources WHERE kind = 'file') AS "hasFiles"`
  )
  return (found.rows as { hasFiles: boolean }[])[0]?.hasFiles !== false
}

/**
 * Whether members can sign in through an OIDC provider here. Settings that cannot
 * be read count as yes while the switch for members is set, because then nobody
 * knows. Without the switch no member can, whatever else is wrong.
 */
function hasMemberSignIn(): boolean {
  if (!process.env.CONTROL_API_OIDC_MEMBER_SIGN_IN?.trim()) return false
  try {
    const provider = loadOidcProviderConfiguration(process.env, config.oauthEncryptionKey)
    return provider?.memberSignIn != null
  } catch (error) {
    logger.warn(
      {
        event: 'identity_migration_oidc_configuration_unreadable',
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
      },
      'the settings of the OIDC provider cannot be read'
    )
    return true
  }
}

/**
 * Whether the preparation is complete at `now`. The caller owns the
 * transaction, as for `readLocalReadiness`. Whatever is missing, unknown or too
 * old is a blocker, and a failed read is an error: neither is ever READY.
 */
export async function readManifest(db: DbClient, now: Date): Promise<Manifest> {
  const local = await readLocalReadiness(db)
  return { ...local, ...(await readAttestedState(db, local, now)) }
}

/**
 * The part of the manifest that gets old by itself: what was attested for `local`, and
 * the evidence from the Registry. Whoever holds the locks on all that `local` was read
 * from asks for this alone to find out whether the manifest is still ready.
 */
export async function readAttestedState(
  db: DbClient,
  local: LocalReadiness,
  now: Date
): Promise<Omit<Manifest, Exclude<keyof LocalReadiness, 'blockers'>>> {
  const newest = local.schemaShape === 'COMPLETE' ? await readAttestation(db) : null
  const recordedAt = newest?.recordedAt.toISOString() ?? ''
  // What an administrator has checked gets old like the evidence from the Registry.
  const current =
    newest?.outcome === 'RECORDED' && newest.digest === local.digest && isRecent(recordedAt, now)
  // A release that asks for more than the one that recorded it finds it incomplete.
  const parsed = attestationSchema.safeParse(newest?.attestation)
  const facts = parsed.success ? parsed.data : null
  const unreadable = parsed.error?.issues.map(issue => fieldOf(issue).split('.')[0]!) ?? []

  const evidence = facts && 'transcript' in facts.registry ? facts.registry : null
  const expected = await readRegistryExpectation(db, local.planRevisions, evidence?.corroboration)
  const registry = verifyRegistryEvidence(evidence?.transcript, expected, now)
  const openFields = facts
    ? openFacts(facts, {
        connection: expected.connection,
        hasStoredFiles: await hasStoredFiles(db),
        hasMemberSignIn: hasMemberSignIn(),
        hadRegistryEvidence: newest?.hadRegistryEvidence !== false,
      })
    : [...new Set(unreadable)]

  const blockers = [...local.blockers]
  const block = (code: ManifestBlocker['code']) => blockers.push({ legacyAdminId: null, code })
  if (!current) block('NO_CURRENT_ATTESTATION')
  else if (!facts || openFields.length > 0) block('ATTESTATION_INCOMPLETE')
  if (registry.trust === 'REGISTRY_EVIDENCE_UNVERIFIED') block('REGISTRY_EVIDENCE_UNVERIFIED')

  return {
    blockers,
    // Without anybody approved there is a blocker as well. This does not rely on it.
    status:
      blockers.length === 0 && local.approved.length > 0 ? 'READY_FOR_REVALIDATION' : 'BLOCKED',
    registryContainment: 'OPEN',
    registry,
    pending: await readPending(db, now),
    attestation: newest && {
      id: newest.id,
      recordedAt,
      current,
      openFields,
      notApplicable: facts ? leftOutFacts(facts) : {},
    },
  }
}

/** The manifest for a request, with its own snapshot. */
export const showManifest = (limits: Limits = IDENTITY_MIGRATION_LIMITS): Promise<Manifest> =>
  withinLimits(limits, signal =>
    inSnapshot(signal, async db => readManifest(db, await databaseTime(db)))
  )

// ── Attesting ───────────────────────────────────────────────────────────────

export type AttestInput = Attestation & { idempotencyKey: string }

/** What in the statement does not fit the connection that this installation has at `now`. */
function checkRegistry(facts: Attestation, expected: RegistryExpectation, now: Date): void {
  const isConnected = expected.connection !== 'none'
  if (!('transcript' in facts.registry)) {
    if (isConnected) throw new IdentityMigrationError('registry_connected')
    return
  }
  if (!isConnected) throw new IdentityMigrationError('registry_not_connected')
  const evidence = verifyRegistryEvidence(facts.registry.transcript, expected, now)
  if (evidence.trust === 'REGISTRY_EVIDENCE_UNVERIFIED') {
    const { cause } = evidence
    throw new IdentityMigrationError('registry_evidence_unverified', { cause })
  }
}

/**
 * Records what an administrator states about this installation, for the digest
 * of the manifest that they have read. It has to be the digest of now, and what
 * is stated about the Registry has to be true now. A check that failed is
 * recorded like one that passed. The receipt says that it was recorded, and
 * nothing about whether the installation is ready: only the manifest does.
 *
 * It is one row in the journal, which nobody can change afterwards.
 */
export async function attestManifest(
  actor: ActorProof,
  { idempotencyKey, ...input }: AttestInput,
  limits: Limits = IDENTITY_MIGRATION_LIMITS
): Promise<Receipt> {
  const action = 'attest'
  const keyHash = keyHashOf(idempotencyKey)
  const parsed = attestationSchema.safeParse(input)
  if (!parsed.success) {
    const field = fieldOf(parsed.error.issues[0]!)
    throw new IdentityMigrationError('invalid_attestation', { field })
  }
  const facts = parsed.data
  const corroboration = 'transcript' in facts.registry ? facts.registry.corroboration : undefined
  const intentFingerprint = fingerprintOf({ action, ...facts })
  return record(
    { actor, action, keyHash, intentFingerprint },
    async db => {
      const local = await readLocalReadiness(db)
      return {
        local,
        expected: await readRegistryExpectation(db, local.planRevisions, corroboration),
        now: await databaseTime(db),
      }
    },
    async ({ local, expected, now }) => {
      const { digest, schemaShape, planRevisions, approved, blockers } = local
      if (schemaShape !== 'COMPLETE') throw new IdentityMigrationError('schema_not_complete')
      if (facts.observedDigest !== digest) throw new IdentityMigrationError('observation_stale')
      checkRegistry(facts, expected, now)
      return async db => {
        await lockAllPlans(db, planRevisions)
        const operationId = randomUUID()
        // The locks put two attestations in an order, and the time has to follow it.
        await db.query(
          `INSERT INTO identity_migration_journal
             (operation_id, action, outcome, observation_digest, detail, actor_control_admin_id,
              actor_session_version, idempotency_key_hash, intent_fingerprint, recorded_at)
           VALUES ($1, $2, 'RECORDED', $3, $4, $5, $6, $7, $8, clock_timestamp())`,
          [
            operationId,
            action,
            digest,
            JSON.stringify({ attestation: facts, planRevisions, approved, blockers }),
            actor.adminId,
            actor.sessionVersion,
            keyHash,
            intentFingerprint,
          ]
        )
        return { operationId, status: 'RECORDED', revisions: planRevisions, replayed: false }
      }
    },
    limits
  )
}
