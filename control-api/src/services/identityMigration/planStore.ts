import { randomUUID } from 'node:crypto'
import { setImmediate as othersHadTheirTurn } from 'node:timers/promises'
import { z } from 'zod'
import { type DbClient, withTransaction } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { stableStringify } from '../../utils/stableStringify.js'
import { LegacyAdminAuthorityError } from '../identity/authorityMode.js'
import { currentAuthority } from '../identity/currentAuthority.js'
import { classifyAdmin, resolutionToStore } from './classification.js'
import { UnreadablePlanError, observeSources } from './observation.js'
import { fieldOf, lostConnection, sha256 } from './shared.js'
import type {
  AdminClassification,
  AdminFact,
  Contender,
  CredentialFact,
  PlanFact,
  SourceObservation,
  StoredResolution,
} from './types.js'

const logger = rootLogger.child({ module: 'identity-migration' })

/** The session of the administrator who asks. */
export type ActorProof = {
  adminId: string
  sessionVersion: number
  jti: string
  /** Seconds since 1970, as in the session token. */
  exp: number
}

/**
 * What was recorded, and nothing about now: an account may have changed since,
 * even before the COMMIT. `readEffectivePlans` says whether a plan can be used.
 */
export type Receipt = {
  operationId: string
  status: 'RECORDED'
  /** The revision that each plan had after this operation, by administrator. */
  revisions: Record<string, number>
  /** True when an earlier request with this key recorded it. */
  replayed: boolean
}

export type ResolveInput = {
  legacyAdminId: string
  /** The member that the decision is about. Null for a member who was removed or retired. */
  targetUserId: string | null
  /** More members who are somebody else. See `StoredResolution`. */
  distinctUserIds?: string[]
  observedDigest: string
  observedRevision: number
  disposition: StoredResolution['disposition']
  corroboration: StoredResolution['corroboration']
  reason: string
  idempotencyKey: string
}

export type EffectivePlan = PlanFact & {
  /** What a classification finds now, with the stored decision. */
  fresh: AdminClassification
  /** Whether the plan names an account, or a new one, and is still what a classification finds. */
  effective: boolean
}

export type IdentityMigrationErrorCode =
  | 'idempotency_key_required'
  | 'invalid_idempotency_key'
  | 'invalid_resolution'
  | 'invalid_attestation'
  | 'reserved_user_id'
  | 'target_not_a_match'
  | 'member_not_shown'
  | 'member_still_active'
  | 'nothing_to_decide'
  | 'actor_not_current'
  | 'plan_not_found'
  | 'plan_revision_conflict'
  | 'observation_stale'
  | 'schema_not_complete'
  | 'registry_connected'
  | 'registry_not_connected'
  | 'registry_evidence_unverified'
  | 'idempotency_key_reused'
  | 'stored_plan_unreadable'
  | 'identity_migration_busy'
  /** Member accounts administer, so nobody has to be moved any more. */
  | 'migration_closed'

/**
 * A refusal, after which nothing is recorded. Only `identity_migration_busy` can
 * also come after a COMMIT whose answer was lost. Whoever sends the request again
 * with the same key gets its receipt then.
 */
export class IdentityMigrationError extends Error {
  constructor(
    readonly code: IdentityMigrationErrorCode,
    /** Names the field, the administrator or the cause that is in the way, never a value. */
    readonly detail: { field?: string; legacyAdminId?: string; cause?: string } = {}
  ) {
    super(code)
    this.name = 'IdentityMigrationError'
  }
}

/** For one request. The limits in the database hold for each statement. */
export const IDENTITY_MIGRATION_LIMITS = { attempts: 3, overallMs: 60_000 }
export type Limits = typeof IDENTITY_MIGRATION_LIMITS

const BOUND_STATEMENTS = `SELECT set_config('lock_timeout', '10s', true),
                                 set_config('statement_timeout', '15s', true)`

class LostAttemptError extends Error {
  constructor(
    readonly reason: 'plan_moved' | 'no_connection' | 'connection_lost' | 'commit_without_answer'
  ) {
    super(reason)
  }
}

/**
 * Failures that another attempt can get past: serialization, deadlock, lock
 * timeout, statement timeout, and a unique index that another request won. The
 * next attempt starts with the receipts, so the loser of a race for one key
 * finds what the winner recorded.
 */
const LOST_ATTEMPTS = new Set(['40001', '40P01', '55P03', '57014', '23505'])

function lostAttempt(error: unknown): string | null {
  if (error instanceof LostAttemptError) return error.reason
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && LOST_ATTEMPTS.has(code) ? code : null
}

/** Runs attempts, each with its own observation, until one gets through or the limits are used up. */
export async function withinLimits<T>(
  limits: Limits,
  attempt: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Error('out of time')), limits.overallMs)
  // A transaction notices the signal only once it has a connection.
  const expired = new Promise<never>((_resolve, reject) => {
    deadline.signal.addEventListener('abort', () => reject(deadline.signal.reason), { once: true })
  })
  try {
    for (let count = 1; ; count += 1) {
      try {
        return await Promise.race([attempt(deadline.signal), expired])
      } catch (error) {
        const isLate = deadline.signal.aborted && error === deadline.signal.reason
        const cause = isLate ? 'out_of_time' : lostAttempt(error)
        if (cause === null) throw error
        logger.warn(
          { event: 'identity_migration_attempt_lost', attempt: count, cause },
          'identity migration attempt lost'
        )
        // Such a COMMIT may still be under way. Another attempt that is refused
        // meanwhile would say that nothing is recorded, and be wrong.
        const isOpen = cause === 'commit_without_answer'
        if (isOpen || deadline.signal.aborted || count >= limits.attempts) {
          throw new IdentityMigrationError('identity_migration_busy')
        }
      }
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * One transaction of an attempt. Each attempt has two, and they never overlap.
 * `withoutAnswer` says what a COMMIT that nobody answers means for this one.
 */
async function inTransaction<T>(
  signal: AbortSignal,
  work: (db: DbClient) => Promise<T>,
  withoutAnswer: LostAttemptError['reason'] = 'commit_without_answer'
): Promise<T> {
  let isWithoutAnswer = false
  try {
    return await withTransaction(work, undefined, {
      signal,
      onCommitOutcomeUnknown: () => {
        isWithoutAnswer = true
      },
    })
  } catch (error) {
    if (isWithoutAnswer) throw new LostAttemptError(withoutAnswer)
    // No COMMIT was sent, so nothing of this transaction is recorded.
    const reason = lostConnection(error)
    if (reason !== null) throw new LostAttemptError(reason)
    throw error
  }
}

// ── What a plan stores ──────────────────────────────────────────────────────

/** Everything in a plan that a classification decides, in the form in which the row is read. */
type PlanContent = {
  observedTargetUserId: string | null
  classification: AdminClassification['classification']
  blockers: string[]
  contenders: Contender[]
  observedSessionVersion: string
  targetAdminGeneration: string | null
  targetPasswordGeneration: string | null
  targetLifecycleVersion: string | null
  sourceCredentialClass: string
  targetCredentialClass: string | null
  credentialEvidence: {
    source: Omit<CredentialFact, 'class'>
    target: Omit<CredentialFact, 'class'> | null
  }
  observationDigest: string
  resolution: StoredResolution | null
}

const PLAN_CONTENT = `
  SELECT legacy_admin_id::text AS "legacyAdminId",
         observed_target_user_id::text AS "observedTargetUserId", classification, blockers,
         contenders, observed_session_version::text AS "observedSessionVersion",
         observed_target_admin_generation::text AS "targetAdminGeneration",
         observed_target_password_generation::text AS "targetPasswordGeneration",
         observed_target_lifecycle_version::text AS "targetLifecycleVersion",
         source_credential_class AS "sourceCredentialClass",
         target_credential_class AS "targetCredentialClass",
         credential_evidence AS "credentialEvidence", observation_digest AS "observationDigest",
         resolution
    FROM identity_migration_plans`

/** Whatever the order of the keys, because JSONB does not keep it. */
const isSame = (one: unknown, other: unknown) => stableStringify(one) === stableStringify(other)

function evidenceOf({ class: _class, ...evidence }: CredentialFact) {
  return evidence
}

function contentOf(
  admin: AdminFact,
  result: AdminClassification,
  resolution: StoredResolution | null,
  sources: SourceObservation
): PlanContent {
  const target = sources.users.find(user => user.id === result.targetUserId)
  return {
    observedTargetUserId: result.targetUserId,
    classification: result.classification,
    blockers: result.blockers,
    contenders: result.contenders,
    observedSessionVersion: String(admin.sessionVersion),
    targetAdminGeneration: target?.adminAuthorityGeneration ?? null,
    targetPasswordGeneration: target?.passwordAuthGeneration ?? null,
    targetLifecycleVersion: target?.lifecycleVersion ?? null,
    sourceCredentialClass: result.source,
    targetCredentialClass: result.target,
    credentialEvidence: {
      source: evidenceOf(admin.credential),
      // Without a class the member's password was not judged.
      target: target && result.target !== null ? evidenceOf(target.credential) : null,
    },
    observationDigest: result.digest,
    resolution: resolutionToStore(resolution, result.digest),
  }
}

// ── Observing ───────────────────────────────────────────────────────────────

type Snapshot = {
  sources: SourceObservation
  /** The plans as they are stored, by administrator. */
  stored: Map<string, PlanContent>
}

/** Everything that is read about accounts and plans. The caller owns the snapshot transaction. */
async function readSnapshot(db: DbClient): Promise<Snapshot> {
  let sources: SourceObservation
  try {
    sources = await observeSources(db)
  } catch (error) {
    if (!(error instanceof UnreadablePlanError)) throw error
    // One such plan stops everybody, since the plans are classified together.
    const { legacyAdminId } = error
    logger.error(
      { event: 'identity_migration_plan_unreadable', legacyAdminId, problem: error.message },
      'a stored identity migration plan cannot be read'
    )
    throw new IdentityMigrationError('stored_plan_unreadable', { legacyAdminId })
  }
  const plans = await db.query(PLAN_CONTENT)
  return {
    sources,
    stored: new Map(
      (plans.rows as (PlanContent & { legacyAdminId: string })[]).map(
        ({ legacyAdminId, ...content }) => [legacyAdminId, content]
      )
    ),
  }
}

/** A table and a column that do not exist. */
const NOT_MIGRATED = new Set(['42P01', '42703'])

/** One snapshot for all statements, no row lock, and nothing that could write. */
export const inSnapshot = <T>(
  signal: AbortSignal,
  work: (db: DbClient) => Promise<T>
): Promise<T> =>
  inTransaction(
    signal,
    async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await db.query(BOUND_STATEMENTS)
      try {
        return await work(db)
      } catch (error) {
        if (!NOT_MIGRATED.has((error as { code?: string } | null)?.code ?? '')) throw error
        // The message has the name of what is missing, and no value.
        logger.error(
          {
            event: 'identity_migration_schema_not_complete',
            problem: (error as { message?: string }).message,
          },
          'the database lacks something that the identity migration reads'
        )
        throw new IdentityMigrationError('schema_not_complete')
      }
    },
    // It wrote nothing, so there is nothing that a next attempt could get wrong.
    'connection_lost'
  )

/** The plan of an administrator who still exists. */
type LivePlan = { admin: AdminFact; plan: PlanFact; content: PlanContent }

/** The plan of a deleted administrator stays in the table and is left out here: it moves nobody. */
function livePlansOf({ sources, stored }: Snapshot): LivePlan[] {
  return sources.plans.flatMap(plan => {
    const admin = sources.admins.find(candidate => candidate.id === plan.legacyAdminId)
    return admin ? [{ admin, plan, content: stored.get(admin.id)! }] : []
  })
}

/**
 * Classifies one administrator after whatever else waits in this process. With
 * thousands of members each takes some milliseconds, and all of them in one go
 * would keep the service from answering anybody, and the limit from ending them.
 */
async function classifyInTurn(
  adminId: string,
  sources: SourceObservation,
  signal?: AbortSignal
): Promise<AdminClassification> {
  await othersHadTheirTurn()
  signal?.throwIfAborted()
  return classifyAdmin(adminId, sources)
}

async function effectivePlanOf(
  { admin, plan, content }: LivePlan,
  sources: SourceObservation,
  signal?: AbortSignal
): Promise<EffectivePlan> {
  const fresh = await classifyInTurn(admin.id, sources, signal)
  const isUsable = ['existing_user', 'absent_user'].includes(fresh.classification)
  return {
    ...plan,
    fresh,
    // An equal digest is not enough: conflicts with other plans, and members
    // whom only the plan remembers, are not in it.
    effective: isUsable && isSame(content, contentOf(admin, fresh, plan.resolution, sources)),
  }
}

const KEEP_ALIVE_MS = 1000

/**
 * Every stored plan with what a classification finds now. The caller owns the
 * transaction, which has to be REPEATABLE READ. An administrator without a plan
 * is not in the list.
 *
 * Other requests get their turn in between, while the transaction stays open.
 * None of them can use its connection. PostgreSQL ends a transaction that sends
 * nothing for some seconds, so this sends a statement now and then.
 */
export async function readEffectivePlans(db: DbClient): Promise<EffectivePlan[]> {
  const snapshot = await readSnapshot(db)
  const plans: EffectivePlan[] = []
  let lastStatement = Date.now()
  for (const live of livePlansOf(snapshot)) {
    plans.push(await effectivePlanOf(live, snapshot.sources))
    if (Date.now() - lastStatement >= KEEP_ALIVE_MS) {
      await db.query('SELECT 1')
      lastStatement = Date.now()
    }
  }
  return plans
}

/**
 * The members that a decision about this administrator may name: all whom a
 * classification shows without the stored decision. With it some are missing,
 * and nobody could correct a decision that is wrong about them.
 */
async function membersOf(
  adminId: string,
  sources: SourceObservation,
  signal: AbortSignal
): Promise<Contender[]> {
  const plans = sources.plans.map(plan =>
    plan.legacyAdminId === adminId ? { ...plan, resolution: null } : plan
  )
  return (await classifyInTurn(adminId, { ...sources, plans }, signal)).contenders
}

/** A plan with what a person needs to decide: whose accounts these are. */
export type PlanView = EffectivePlan & {
  administrator: { username: string; email: string | null; status: string }
  /** The members that a decision may name. The address is null for one who was deleted. */
  members: (Contender & { email: string | null })[]
}

export type PlanList = {
  items: PlanView[]
  /** The administrators whom no classification has seen yet, also disabled ones. */
  withoutPlan: string[]
}

export function listPlans(limits: Limits = IDENTITY_MIGRATION_LIMITS): Promise<PlanList> {
  return withinLimits(limits, async signal => {
    const snapshot = await inSnapshot(signal, readSnapshot)
    const { sources } = snapshot
    const items: PlanView[] = []
    for (const live of livePlansOf(snapshot)) {
      const { id, username, email, status } = live.admin
      const plan = await effectivePlanOf(live, sources, signal)
      // Without a decision this was the classification that membersOf makes, and
      // with thousands of members one more for everybody takes seconds.
      const members =
        plan.resolution === null ? plan.fresh.contenders : await membersOf(id, sources, signal)
      items.push({
        ...plan,
        administrator: { username, email, status },
        members: members.map(member => ({
          ...member,
          email: sources.users.find(user => user.id === member.userId)?.email ?? null,
        })),
      })
    }
    const withoutPlan = sources.admins.map(({ id }) => id).filter(id => !snapshot.stored.has(id))
    return { items, withoutPlan: withoutPlan.sort() }
  })
}

// ── Recording ───────────────────────────────────────────────────────────────

export type Operation = {
  actor: ActorProof
  action: 'classify' | 'resolve' | 'attest'
  keyHash: string
  /** Tells this request from another one with the same key. */
  intentFingerprint: string
}

export function keyHashOf(idempotencyKey: string): string {
  const key = idempotencyKey.trim()
  if (key === '') throw new IdentityMigrationError('idempotency_key_required')
  if (key.length > 256) throw new IdentityMigrationError('invalid_idempotency_key')
  return sha256(key)
}

export const fingerprintOf = (intent: { action: Operation['action']; [part: string]: unknown }) =>
  sha256(`identity-migration-intent-v1:${stableStringify(intent)}`)

/**
 * What an earlier request with this key recorded. The unique indexes hold for
 * one actor and action. Two requests of different ones that arrive together with
 * one key can therefore both be recorded, and each then finds its own.
 */
async function findReceipt(db: DbClient, operation: Operation): Promise<Receipt | null> {
  const found = await db.query(
    `SELECT operation_id::text AS "operationId", legacy_admin_id::text AS "legacyAdminId",
            new_revision::text AS "newRevision", detail->'planRevisions' AS "planRevisions",
            intent_fingerprint AS "intentFingerprint", actor_control_admin_id::text AS "actorId"
       FROM identity_migration_journal
      WHERE idempotency_key_hash = $1`,
    [operation.keyHash]
  )
  const rows = found.rows as {
    operationId: string
    /** Null for an attestation. Its one row has all revisions in its detail. */
    legacyAdminId: string | null
    newRevision: string
    planRevisions: Record<string, number>
    intentFingerprint: string
    actorId: string
  }[]
  if (rows.length === 0) return null
  const own = rows.filter(
    row =>
      row.actorId === operation.actor.adminId &&
      row.intentFingerprint === operation.intentFingerprint
  )
  if (own.length === 0) throw new IdentityMigrationError('idempotency_key_reused')
  return {
    operationId: own[0]!.operationId,
    status: 'RECORDED',
    revisions: Object.fromEntries(
      own.flatMap(({ legacyAdminId, newRevision, planRevisions }) =>
        legacyAdminId === null
          ? Object.entries(planRevisions)
          : [[legacyAdminId, Number(newRevision)]]
      )
    ),
    replayed: true,
  }
}

/**
 * Locks the row of the actor, so that nobody disables or deletes them or raises
 * their session version between this check and the COMMIT. A logout does not
 * touch this row: see `requireSession`. It is the only row of an account that a
 * write locks, and it comes first, so a writer of accounts can never wait for a
 * write that waits for them.
 */
async function lockActor(db: DbClient, actor: ActorProof): Promise<void> {
  const found = await db.query(
    `SELECT status, session_version AS "sessionVersion"
       FROM control_admin_users
      WHERE id = $1::uuid
      FOR SHARE`,
    [actor.adminId]
  )
  const row = found.rows[0] as { status: string; sessionVersion: number } | undefined
  if (row?.status !== 'active' || row.sessionVersion !== actor.sessionVersion) {
    throw new IdentityMigrationError('actor_not_current')
  }
}

/**
 * Whether the session has not expired and nobody has logged out of it. This is
 * a statement of its own, so that it sees what was committed during a wait.
 * now() would not do: it stands still from the start of the transaction.
 *
 * No lock covers this. A session that ends between the last check and the COMMIT
 * still gets its write recorded.
 */
async function requireSession(db: DbClient, actor: ActorProof): Promise<void> {
  const found = await db.query(
    `SELECT to_timestamp($1::double precision) > clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM control_admin_revoked_tokens WHERE jti = $2)
            AS "isCurrent"`,
    [actor.exp, actor.jti]
  )
  if (!(found.rows[0] as { isCurrent: boolean }).isCurrent) {
    throw new IdentityMigrationError('actor_not_current')
  }
}

/**
 * Nothing is recorded any more once member accounts administer. The routes refuse
 * a member account before. This is for a request of an old account that was let in
 * and then waited while the deployment was switched.
 */
async function requireOldAccounts(db: DbClient): Promise<void> {
  const { mode } = await currentAuthority(db)
  if (mode === 'canonical') throw new IdentityMigrationError('migration_closed')
  if (mode === 'unverifiable') throw new LegacyAdminAuthorityError('authority_unverifiable')
}

/** What an operation found out about one administrator. */
type Finding = {
  admin: AdminFact
  /** The plan in the snapshot, or null for an administrator without one. */
  plan: PlanFact | null
  content: PlanContent
  /** False when the plan already says all this. It is not written then. */
  isNew: boolean
}

/**
 * Locks every plan and compares the revisions with those of the observation. A
 * statement about all of them must not be recorded while one of them changes.
 */
export async function lockAllPlans(db: DbClient, observed: Record<string, number>): Promise<void> {
  const found = await db.query(
    `SELECT legacy_admin_id::text AS id, revision::text AS revision
       FROM identity_migration_plans
      ORDER BY legacy_admin_id
      FOR UPDATE`
  )
  const rows = found.rows as { id: string; revision: string }[]
  if (
    rows.length !== Object.keys(observed).length ||
    rows.some(({ id, revision }) => observed[id] !== Number(revision))
  ) {
    throw new LostAttemptError('plan_moved')
  }
}

/** Compares the revisions with those of the observation. The locks are taken in the order of the ids. */
async function lockPlans(db: DbClient, findings: Finding[]): Promise<void> {
  const found = await db.query(
    `SELECT legacy_admin_id::text AS id, revision::text AS revision
       FROM identity_migration_plans
      WHERE legacy_admin_id = ANY($1::uuid[])
      ORDER BY legacy_admin_id
      FOR UPDATE`,
    [findings.map(({ admin }) => admin.id)]
  )
  const revisions = new Map(
    (found.rows as { id: string; revision: string }[]).map(row => [row.id, Number(row.revision)])
  )
  if (findings.some(({ admin, plan }) => revisions.get(admin.id) !== plan?.revision)) {
    throw new LostAttemptError('plan_moved')
  }
}

/**
 * SQL for whether a member has or had an id. Deleting a member does not free the
 * id: old records still name it, and another person must not appear in them.
 * `id` is SQL as well, so pass a parameter or a column and never a value.
 */
export const isTakenUserId = (id: string): string =>
  `(EXISTS (SELECT 1 FROM users WHERE users.id = ${id})
    OR EXISTS (SELECT 1 FROM desktop_user_retirement_operations
                WHERE target_user_id = ${id}))`

/** An id that no member has or had. One that another plan reserved fails on the unique index. */
async function reserveUserId(db: DbClient): Promise<string> {
  for (;;) {
    const id = randomUUID()
    const found = await db.query(`SELECT ${isTakenUserId('$1::uuid')} AS "isTaken"`, [id])
    if (!(found.rows[0] as { isTaken: boolean }).isTaken) return id
  }
}

const CONTENT_COLUMNS = `observed_target_user_id, classification, blockers, contenders,
  observed_session_version, observed_target_admin_generation, observed_target_password_generation,
  observed_target_lifecycle_version, source_credential_class, target_credential_class,
  credential_evidence, observation_digest, resolution`
const CONTENT_VALUES = '$4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16'

/** Writes one plan, and returns the id that is reserved in it. */
async function writePlan(
  db: DbClient,
  { admin, plan, content }: Finding,
  revision: number
): Promise<string> {
  // The table takes such a row, so the check is here.
  if (content.classification === 'existing_user' && content.observedTargetUserId === null) {
    throw new Error(`administrator ${admin.id} has an existing account without naming it`)
  }
  const proposedUserId = plan?.proposedUserId ?? (await reserveUserId(db))
  await db.query(
    plan === null
      ? `INSERT INTO identity_migration_plans
           (legacy_admin_id, proposed_user_id, revision, ${CONTENT_COLUMNS})
         VALUES ($1, $2, $3, ${CONTENT_VALUES})`
      : `UPDATE identity_migration_plans
            SET proposed_user_id = $2, revision = $3, updated_at = now(),
                (${CONTENT_COLUMNS}) = ROW(${CONTENT_VALUES})
          WHERE legacy_admin_id = $1`,
    [
      admin.id,
      proposedUserId,
      revision,
      content.observedTargetUserId,
      content.classification,
      content.blockers,
      JSON.stringify(content.contenders),
      content.observedSessionVersion,
      content.targetAdminGeneration,
      content.targetPasswordGeneration,
      content.targetLifecycleVersion,
      content.sourceCredentialClass,
      content.targetCredentialClass,
      JSON.stringify(content.credentialEvidence),
      content.observationDigest,
      content.resolution === null ? null : JSON.stringify(content.resolution),
    ]
  )
  return proposedUserId
}

/** Writes the plans that change, and one journal row for every finding. */
async function writeFindings(
  db: DbClient,
  { actor, action, keyHash, intentFingerprint }: Operation,
  findings: Finding[]
): Promise<Receipt> {
  const operationId = randomUUID()
  const revisions: Record<string, number> = {}
  for (const finding of findings) {
    const { admin, plan, content, isNew } = finding
    const prior = plan?.revision ?? 0
    const revision = isNew ? prior + 1 : prior
    const proposedUserId = isNew ? await writePlan(db, finding, revision) : plan!.proposedUserId
    const { observedTargetUserId, observationDigest, ...detail } = content
    await db.query(
      `INSERT INTO identity_migration_journal
         (operation_id, action, outcome, legacy_admin_id, target_user_id, prior_revision,
          new_revision, observation_digest, detail, actor_control_admin_id, actor_session_version,
          idempotency_key_hash, intent_fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        operationId,
        action,
        isNew ? 'RECORDED' : 'UNCHANGED',
        admin.id,
        observedTargetUserId,
        plan?.revision ?? null,
        revision,
        observationDigest,
        JSON.stringify({ proposedUserId, ...detail }),
        actor.adminId,
        actor.sessionVersion,
        keyHash,
        intentFingerprint,
      ]
    )
    revisions[admin.id] = revision
  }
  return { operationId, status: 'RECORDED', revisions, replayed: false }
}

/**
 * Records one operation, or returns what an earlier request with its key
 * recorded. `observe` reads in one snapshot. `examine` works out from that what
 * to write, while no transaction is open, and what it refuses is not tried again.
 *
 * The write takes these steps in this order: ask whether old accounts still
 * administer, look for a receipt, lock and check the actor, compare the revisions
 * with those of the snapshot, write the plans and their journal rows, and check the
 * session once more, because it may have ended while the write waited for a plan. If
 * a plan moved, the snapshot is thrown away and the next attempt takes a new one: a
 * newer revision is never put under an older observation. The fourth and the fifth
 * step are the function that `examine` returns.
 */
export function record<T extends object>(
  operation: Operation,
  observe: (db: DbClient) => Promise<T>,
  examine: (observed: T, signal: AbortSignal) => Promise<(db: DbClient) => Promise<Receipt>>,
  limits: Limits
): Promise<Receipt> {
  const { actor, action } = operation
  return withinLimits(limits, async signal => {
    // The receipt comes first here as well. What it recorded has made the
    // observation of a repeated request out of date, and that is no refusal.
    const { earlier: known, observed } = await inSnapshot(signal, async db => {
      await requireOldAccounts(db)
      const earlier = await findReceipt(db, operation)
      return earlier ? { earlier, observed: null } : { earlier, observed: await observe(db) }
    })
    if (known) return known
    const write = await examine(observed, signal)

    const receipt = await inTransaction(signal, async db => {
      await db.query(BOUND_STATEMENTS)
      await requireOldAccounts(db)
      const earlier = await findReceipt(db, operation)
      if (earlier) return earlier
      await lockActor(db, actor)
      await requireSession(db, actor)
      const written = await write(db)
      await requireSession(db, actor)
      return written
    })
    if (!receipt.replayed) {
      logger.info(
        {
          event: 'identity_migration_recorded',
          action,
          operationId: receipt.operationId,
          actor: actor.adminId,
        },
        'identity migration operation recorded'
      )
    }
    return receipt
  })
}

/** Records what an operation found out about administrators, and their plans. */
const recordFindings = (
  operation: Operation,
  examine: (snapshot: Snapshot, signal: AbortSignal) => Promise<Finding[]>,
  limits: Limits
): Promise<Receipt> =>
  record(
    operation,
    readSnapshot,
    async (snapshot, signal) => {
      const findings = await examine(snapshot, signal)
      return async db => {
        await lockPlans(db, findings)
        return writeFindings(db, operation, findings)
      }
    },
    limits
  )

/**
 * Classifies every administrator. The first time also reserves the id of the
 * account that each would get. A plan that stays as it is keeps its revision:
 * a higher one says that somebody was found again, and that can cost another
 * decision. The receipt covers these plans too, with an `UNCHANGED` journal row.
 */
export async function classifyAll(
  actor: ActorProof,
  idempotencyKey: string,
  limits: Limits = IDENTITY_MIGRATION_LIMITS
): Promise<Receipt> {
  const action = 'classify'
  const keyHash = keyHashOf(idempotencyKey)
  return recordFindings(
    { actor, action, keyHash, intentFingerprint: fingerprintOf({ action }) },
    async ({ sources, stored }, signal) => {
      const findings: Finding[] = []
      for (const admin of sources.admins) {
        const plan = sources.plans.find(({ legacyAdminId }) => legacyAdminId === admin.id) ?? null
        const result = await classifyInTurn(admin.id, sources, signal)
        const content = contentOf(admin, result, plan?.resolution ?? null, sources)
        findings.push({ admin, plan, content, isNew: !isSame(content, stored.get(admin.id)) })
      }
      // In the order of the ids, or two first classifications could wait for each other's plans.
      return findings.sort((one, other) => (one.admin.id < other.admin.id ? -1 : 1))
    },
    limits
  )
}

// ── Deciding ────────────────────────────────────────────────────────────────

const accountId = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)

/**
 * A text that a person wrote. It needs a letter or a digit that shows, since
 * spaces and invisible characters say nothing. A text that is `<...>` as a whole
 * is the place in a template that nobody filled in. JSONB takes neither a NUL nor
 * half of a surrogate pair.
 */
export const writtenText = z
  .string()
  .trim()
  .max(512)
  .regex(/(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}]/u)
  .regex(/^(?!<[^<>]*>$)/)
  .regex(/^[^\0\p{Cs}]*$/u)

const resolveInput = z.strictObject({
  legacyAdminId: accountId,
  targetUserId: accountId.nullable(),
  distinctUserIds: z.array(accountId).max(100).optional(),
  observedDigest: z.string().regex(/^[0-9a-f]{64}$/),
  observedRevision: z.int().positive(),
  disposition: z.enum(['same_person', 'distinct_person']),
  corroboration: z.strictObject({
    identityRecord: writtenText,
    controlOfBothAccounts: writtenText,
  }),
  reason: writtenText,
  idempotencyKey: z.string(),
}) satisfies z.ZodType<ResolveInput>

const invalidField = (field: string) => new IdentityMigrationError('invalid_resolution', { field })

/** What can be checked without looking at the accounts. */
function checkedInput(input: ResolveInput) {
  const parsed = resolveInput.safeParse(input)
  if (!parsed.success) throw invalidField(fieldOf(parsed.error.issues[0]!))
  const { idempotencyKey: _key, distinctUserIds = [], ...decision } = parsed.data
  if (decision.targetUserId === null) {
    if (decision.disposition === 'same_person') throw invalidField('targetUserId')
  } else if (distinctUserIds.includes(decision.targetUserId)) {
    throw invalidField('distinctUserIds')
  }
  return { ...decision, distinctUserIds: [...new Set(distinctUserIds)].sort() }
}
type Decision = ReturnType<typeof checkedInput>

/** Refuses a decision about somebody other than the members that its administrator is shown. */
function checkMembers(
  { disposition, targetUserId, distinctUserIds }: Decision,
  plan: PlanFact,
  shown: AdminClassification,
  members: Contender[]
): void {
  const find = (id: string | null) => members.find(member => member.userId === id)
  const named = targetUserId === null ? distinctUserIds : [targetUserId, ...distinctUserIds]
  if (named.includes(plan.proposedUserId)) throw new IdentityMigrationError('reserved_user_id')
  if (disposition === 'same_person' && !find(targetUserId)?.matchedBy.length) {
    throw new IdentityMigrationError('target_not_a_match')
  }
  if (!named.every(find)) throw new IdentityMigrationError('member_not_shown')
  if (targetUserId !== null) return
  // Null allows a new account in place of the member shown, who has to be gone.
  if (find(shown.targetUserId)?.lifecycleState === 'active') {
    throw new IdentityMigrationError('member_still_active')
  }
  if (shown.targetUserId === null && distinctUserIds.length === 0) {
    throw new IdentityMigrationError('nothing_to_decide')
  }
}

/** Classifies the administrator with the decision, if it still fits what is found now. */
async function applyDecision(
  decision: Decision,
  snapshot: Snapshot,
  signal: AbortSignal
): Promise<Finding> {
  const { sources } = snapshot
  const live = livePlansOf(snapshot).find(({ admin }) => admin.id === decision.legacyAdminId)
  if (!live) throw new IdentityMigrationError('plan_not_found')
  const { admin, plan, content: stored } = live
  if (plan.revision !== decision.observedRevision) {
    throw new IdentityMigrationError('plan_revision_conflict')
  }
  // The digest does not cover members whom only the plan remembers, so they
  // have to be as the plan has them.
  const shown = await classifyInTurn(admin.id, sources, signal)
  if (
    shown.digest !== decision.observedDigest ||
    shown.targetUserId !== stored.observedTargetUserId ||
    !isSame(shown.contenders, stored.contenders)
  ) {
    throw new IdentityMigrationError('observation_stale')
  }
  checkMembers(decision, plan, shown, await membersOf(admin.id, sources, signal))

  const target = sources.users.find(user => user.id === decision.targetUserId)
  const { legacyAdminId: _id, ...said } = decision
  const resolution: StoredResolution = {
    ...said,
    observedTargetUserId: shown.targetUserId,
    targetGenerations: target
      ? {
          lifecycleVersion: target.lifecycleVersion,
          passwordAuthGeneration: target.passwordAuthGeneration,
          adminAuthorityGeneration: target.adminAuthorityGeneration,
        }
      : null,
  }
  const plans = sources.plans.map(other => (other === plan ? { ...plan, resolution } : other))
  const result = await classifyInTurn(admin.id, { ...sources, plans }, signal)
  return { admin, plan, content: contentOf(admin, result, resolution, sources), isNew: true }
}

/** Stores a person's decision about one administrator, who may also be disabled. */
export async function resolvePlan(
  actor: ActorProof,
  input: ResolveInput,
  limits: Limits = IDENTITY_MIGRATION_LIMITS
): Promise<Receipt> {
  const action = 'resolve'
  const keyHash = keyHashOf(input.idempotencyKey)
  const decision = checkedInput(input)
  return recordFindings(
    { actor, action, keyHash, intentFingerprint: fingerprintOf({ action, ...decision }) },
    async (snapshot, signal) => [await applyDecision(decision, snapshot, signal)],
    limits
  )
}
