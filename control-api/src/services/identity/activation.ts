import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Pool } from 'pg'
import { config } from '../../config.js'
import { type DbClient, type DbTransactionClient, withTransaction } from '../../db.js'
import { stableStringify } from '../../utils/stableStringify.js'
import { grantOpenChannelAgentsToNewUser } from '../directory/newUserChannelGrants.js'
import { gfsDesktopOperatorLinkService } from '../gfsDesktopOperatorLinkService.js'
import { plannedAddress } from '../identityMigration/classification.js'
import {
  type ApprovedAdmin,
  type Manifest,
  readAttestedState,
} from '../identityMigration/manifest.js'
import { databaseTime, sha256 } from '../identityMigration/shared.js'
import { type AccountChange, logAccountChange } from './accountChangeLog.js'
import { type ReviewedAddresses, isFoundAtSignIn } from './activationAddresses.js'
import { type ActivationReason, type Examination, examine } from './activationChecks.js'
import {
  type ActivationEvidence,
  digestOfEvidence,
  readEvidence,
  staleFields,
} from './activationEvidence.js'
import { type IdentityFloorReading, readIdentityFloor } from './authorityMode.js'
import { lockUserIdByBindingKey, publishCanonicalConstraints } from './canonicalConstraints.js'
import { recordDesignationEvent } from './designationEvent.js'
import { IdentityBusyError, lockPrincipals } from './principalLocks.js'

/**
 * Switches a deployment from the old administrator accounts to member accounts, in one
 * transaction: afterwards either everything of it is true or nothing.
 *
 * Whoever runs the installation starts it, with the database login of the migration
 * and while nobody else is connected. It calls nothing outside, and what it needs from
 * there is in the evidence.
 */

export type ActivationRequest = {
  /** The id under which the installation is known, see `--deployment` of the command. */
  deploymentId: string
  /** As it was read from the file. It is checked here. */
  evidence: unknown
  /** Does everything up to the COMMIT, and then takes it back. */
  dryRun?: boolean
}

type ReceiptId = { receiptId: string }

export type ActivationReceipt = ReceiptId & {
  deploymentId: string
  activatedAt: string
  administrators: (ApprovedAdmin & { generation: string })[]
  /** Members who had the mark of an administrator before, and are none. */
  clearedMarks: number
  disabledOldAccounts: number
  links: { adopted: number; revoked: number }
  revoked: RevokedCounts
  evidence: {
    digest: string
    manifestDigest: string
    attestationId: string
    registry: Omit<ActivationEvidence['registry'], 'observedAt'>
    handover: Omit<ActivationEvidence['handover'], 'observedAt'>
    openChannelAgentsDigest: string
    reviewedAddresses: string | null
  }
}

/** `passed`: made to the end and taken back. `not_run`: a reason came first. */
export type Trial = 'passed' | 'not_run' | 'refused'

export type ActivationResult =
  | { outcome: 'activated' | 'already'; receipt: Record<string, unknown> & ReceiptId }
  | {
      outcome: 'refused'
      reasons: ActivationReason[]
      addresses: ReviewedAddresses | null
      /** Whether the database has tried the writes. Without that the list may not be complete. */
      trial: Exclude<Trial, 'passed'>
    }
  | { outcome: 'ready'; trial: 'passed'; receipt: ActivationReceipt; addresses: ReviewedAddresses }

const STEPS = [
  'locks',
  'checks',
  'marks',
  'administrators',
  'links',
  'pending',
  'old_accounts',
  'designated',
  'record',
] as const
export type ActivationStep = (typeof STEPS)[number]

export type ActivationOptions = {
  /**
   * With one connection at most: a second one would be somebody else who is connected.
   * Nothing here may use the pool of the service for the same reason.
   */
  pool: Pool
  /**
   * Called as soon as the switch is written or may be, by this call or by an earlier
   * one. Whatever fails afterwards, only `--status` gives the answer.
   */
  onMayBeWritten?: () => void
  /** Lets a test stop after a step. */
  afterStep?: (step: ActivationStep, db: DbClient) => Promise<void>
  limits?: { tableLocksMs: number; overallMs: number }
}

const LIMITS = { tableLocksMs: 10_000, overallMs: 5 * 60_000 }
const LOCK_RETRY_MS = 100

class ActivationRefusedError extends Error {
  constructor(
    readonly reasons: ActivationReason[],
    readonly addresses: ReviewedAddresses | null = null
  ) {
    super('activation refused')
    this.name = 'ActivationRefusedError'
  }
}

/** Ends the transaction of a dry run, so that nothing of it is kept. */
class TrialPassedError extends Error {
  constructor(readonly result: Extract<ActivationResult, { outcome: 'ready' }>) {
    super('the trial passed')
    this.name = 'TrialPassedError'
  }
}

const refuse = (reason: ActivationReason): never => {
  throw new ActivationRefusedError([reason])
}

// ── Locks ───────────────────────────────────────────────────────────────────

/**
 * Every table that the switch writes or decides by. Nobody else can be in the middle
 * of a change of one, and nothing that was read here is different at the COMMIT.
 *
 * - ACCESS EXCLUSIVE keeps readers out as well. A sign-in or a write of an
 *   administrator reads who administers, and an old account, in its transaction: it has
 *   to wait and then find the new state. The rule on the old accounts needs the lock too.
 * - EXCLUSIVE lets others read. Unlike SHARE ROW EXCLUSIVE it does not let them lock a
 *   row: whoever holds one and then wants to change it would wait for the switch while
 *   the switch waits for the row.
 */
export const TABLE_LOCKS = [
  { mode: 'ACCESS EXCLUSIVE', tables: ['identity_authority', 'control_admin_users'] },
  {
    mode: 'EXCLUSIVE',
    tables: [
      'users',
      // Say that the database is the one of this release.
      'schema_migrations',
      'password_admission_rollout_state',
      // What the manifest is read from.
      'identity_migration_plans',
      'identity_migration_journal',
      'user_oidc_links',
      'desktop_user_retirement_operations',
      'registry_connection',
      'gfs_resources',
      // Read there, and changed by the switch.
      'gfs_desktop_operator_links',
      'control_admin_invitations',
      'invitations',
      'control_admin_password_reset_requests',
      'control_admin_email_change_requests',
      // Decides whether a password is being checked.
      'password_verification_work',
      // Gets rows.
      'identity_admin_mappings',
      'profiles',
      'user_agents',
      'user_contexts',
      'administrative_events',
      // Get rows from the triggers of the tables above.
      'governed_event_stream',
      'entity_change_outbox',
      'password_identifier_state',
    ],
  },
] as const

type TableLocks = readonly { mode: string; tables: readonly string[] }[]

const isCode = (error: unknown, ...codes: string[]) =>
  codes.includes(String((error as { code?: unknown } | null)?.code))

/**
 * Takes all the tables at once or none. The transactions of the service do not agree on
 * an order: a write of an administrator has the row of a user and then reads who
 * administers, and a sign-in does it the other way round. Any fixed order would be a
 * deadlock with one of them. This never waits while it has a table, so it cannot be
 * part of one.
 */
async function lockTables(db: DbClient, limitMs: number, locks: TableLocks): Promise<void> {
  const until = Date.now() + limitMs
  for (;;) {
    await db.query('SAVEPOINT all_tables')
    let table = ''
    try {
      for (const { mode, tables } of locks) {
        for (table of tables) await db.query(`LOCK TABLE public.${table} IN ${mode} MODE NOWAIT`)
      }
      await db.query('RELEASE SAVEPOINT all_tables')
      return
    } catch (error) {
      if (!isCode(error, '55P03')) throw error
      await db.query('ROLLBACK TO SAVEPOINT all_tables')
      if (Date.now() >= until) refuse({ code: 'busy', waitedFor: table })
      await sleep(LOCK_RETRY_MS)
    }
  }
}

/**
 * The population lock comes first: everybody who takes it does so before any other
 * lock, so whoever has it waits for nothing that is held here. It is taken while
 * nothing else is.
 */
export async function takeLocks(
  db: DbTransactionClient,
  limitMs: number,
  locks: TableLocks
): Promise<void> {
  await lockPrincipals(db, { population: true, userIds: [] })
  await db.query(
    `SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`
  )
  await lockTables(db, limitMs, locks)
}

// ── What is written ─────────────────────────────────────────────────────────

type Operator = { namespace: 'deployment_operator'; reason: string }
type Moved = ApprovedAdmin & { generation: string }

/**
 * Takes the mark from everybody who has one without being approved. Before the switch
 * no mark means anything, so nobody has looked at who has one.
 */
async function clearMarks(
  db: DbTransactionClient,
  approved: ApprovedAdmin[]
): Promise<{ userId: string; generation: string }[]> {
  const cleared = await db.query(
    `UPDATE users
        SET is_administrator = false,
            admin_authority_generation = admin_authority_generation + 1,
            updated_at = now()
      WHERE is_administrator AND id <> ALL ($1::uuid[])
      RETURNING id::text AS "userId", admin_authority_generation::text AS generation`,
    [approved.map(({ userId }) => userId)]
  )
  return cleared.rows as { userId: string; generation: string }[]
}

/**
 * The generation of each administrator: one above every number that a session, a plan or
 * a record of the preparation has ever had for them. So nothing that was issued before
 * can look like it was issued for the new authority.
 */
async function readGenerations(
  db: DbClient,
  approved: ApprovedAdmin[]
): Promise<Map<string, string>> {
  const found = await db.query(
    `SELECT a.id::text AS id,
            (1 + GREATEST(
              a.session_version,
              u.admin_authority_generation,
              p.observed_session_version,
              p.observed_target_admin_generation,
              (SELECT max(GREATEST((j.detail->>'observedSessionVersion')::bigint,
                                   (j.detail->>'targetAdminGeneration')::bigint))
                 FROM identity_migration_journal j WHERE j.legacy_admin_id = a.id),
              (SELECT max(j.actor_session_version)
                 FROM identity_migration_journal j WHERE j.actor_control_admin_id = a.id)
            ))::text AS generation
       FROM unnest($1::uuid[], $2::uuid[]) AS approved(legacy_admin_id, user_id)
       JOIN control_admin_users a ON a.id = approved.legacy_admin_id
  LEFT JOIN users u ON u.id = approved.user_id
  LEFT JOIN identity_migration_plans p ON p.legacy_admin_id = a.id`,
    [approved.map(({ legacyAdminId }) => legacyAdminId), approved.map(({ userId }) => userId)]
  )
  return new Map(
    (found.rows as { id: string; generation: string }[]).map(row => [row.id, row.generation])
  )
}

/**
 * The account for somebody who has none: their address, their name and their password,
 * and the agents that every new member gets.
 */
async function insertAdministrator(
  db: DbTransactionClient,
  { legacyAdminId, userId, generation }: Moved,
  evidence: ActivationEvidence,
  operator: Operator
): Promise<number> {
  const old = await db.query('SELECT email FROM control_admin_users WHERE id = $1::uuid', [
    legacyAdminId,
  ])
  const inserted = await db.query(
    `INSERT INTO users
       (id, email, name, password_hash, password_set_at, is_administrator,
        admin_authority_generation)
     SELECT $2::uuid, $3, username, password_hash, now(), true, $4::bigint
       FROM control_admin_users
      WHERE id = $1::uuid`,
    [legacyAdminId, userId, plannedAddress(old.rows[0] as { email: string }), generation]
  )
  await db.query(
    `INSERT INTO profiles (user_id, display_name)
     SELECT $2::uuid, username FROM control_admin_users WHERE id = $1::uuid`,
    [legacyAdminId, userId]
  )
  await grantOpenChannelAgentsToNewUser({
    db,
    userId,
    operatorSub: operator,
    openChannelAgents: evidence.openChannelAgents.agents,
  })
  return inserted.rowCount ?? 0
}

/** The id that the Registry knows somebody by, if its evidence says that it still does. */
function registrySubjectOf(legacyAdminId: string, { registry }: Manifest): string | null {
  if (registry.trust !== 'CORROBORATED') return null
  const subject = registry.facts.subjects.find(({ sub }) => sub === legacyAdminId)
  return subject?.accounts.some(({ binding }) => binding === 'bound') ? legacyAdminId : null
}

/** One statement writes each account: the mark, the generation and, for a new one, the password. */
async function moveAdministrators(
  db: DbTransactionClient,
  manifest: Manifest,
  evidence: ActivationEvidence,
  operator: Operator
): Promise<Moved[]> {
  const generations = await readGenerations(db, manifest.approved)
  const moved: Moved[] = []
  for (const approved of manifest.approved) {
    const person = { ...approved, generation: generations.get(approved.legacyAdminId)! }
    const written =
      person.branch === 'absent_user'
        ? await insertAdministrator(db, person, evidence, operator)
        : (
            await db.query(
              `UPDATE users
                  SET is_administrator = true,
                      admin_authority_generation = $2::bigint,
                      updated_at = now()
                WHERE id = $1::uuid AND lifecycle_state = 'active'`,
              [person.userId, person.generation]
            )
          ).rowCount
    if (written !== 1) throw new Error(`the account ${person.userId} was not written`)
    await db.query(
      `INSERT INTO identity_admin_mappings (legacy_admin_id, user_id, registry_subject)
       VALUES ($1::uuid, $2::uuid, $3)`,
      [person.legacyAdminId, person.userId, registrySubjectOf(person.legacyAdminId, manifest)]
    )
    moved.push(person)
  }
  return moved
}

type RevokedCounts = {
  administratorInvitations: number
  desktopInvitations: number
  administratorResets: number
  addressChanges: number
  memberResets: number
}

/**
 * Ends what was sent out for the old accounts: invitations of administrators with the
 * silent Desktop invitation of each, password resets and address changes of
 * administrators, and password resets of members that do not say whose they are. An
 * invitation of a member stays valid.
 */
async function revokePending(db: DbTransactionClient): Promise<RevokedCounts> {
  const revoke = async (table: string, condition: string) =>
    (await db.query(`UPDATE ${table} SET status = 'revoked' WHERE ${condition}`)).rowCount ?? 0
  return {
    administratorInvitations: await revoke(
      'control_admin_invitations',
      `status IN ('pending', 'opened')`
    ),
    desktopInvitations: await revoke(
      'invitations',
      `purpose = 'admin_desktop_access' AND status IN ('draft', 'pending')`
    ),
    administratorResets: await revoke(
      'control_admin_password_reset_requests',
      `status = 'pending'`
    ),
    addressChanges: await revoke('control_admin_email_change_requests', `status = 'pending'`),
    memberResets: await revoke(
      'invitations',
      `purpose = 'password_reset' AND status IN ('draft', 'pending') AND subject_user_id IS NULL`
    ),
  }
}

/** Ends the old accounts, and puts the rules of unified accounts in force. */
async function endOldAccounts(db: DbTransactionClient): Promise<number> {
  const disabled = await db.query(
    `UPDATE control_admin_users
        SET status = 'disabled', session_version = session_version + 1, updated_at = now()
      WHERE status <> 'disabled'`
  )
  await publishCanonicalConstraints(db)
  return disabled.rowCount ?? 0
}

/**
 * Looks at the result instead of relying on the statements before: the administrators
 * are exactly the approved people, and with the rules in force each of them is found at
 * a sign-in.
 */
async function verifyAdministrators(db: DbTransactionClient, moved: Moved[]): Promise<void> {
  const found = await db.query(
    `SELECT id::text AS "userId", email, lifecycle_state = 'active' AS active
       FROM users
      WHERE is_administrator
      ORDER BY id`
  )
  const administrators = found.rows as { userId: string; email: string; active: boolean }[]
  const ids = new Set(administrators.filter(({ active }) => active).map(({ userId }) => userId))
  const approved = new Set(moved.map(({ userId }) => userId))
  const missing = [...approved].filter(id => !ids.has(id)).sort()
  const unexpected = administrators.map(({ userId }) => userId).filter(id => !approved.has(id))
  if (approved.size === 0 || missing.length > 0 || unexpected.length > 0) {
    refuse({ code: 'designated_set_differs', missing, unexpected })
  }
  for (const account of administrators) {
    if (await isFoundAtSignIn(db, account, lockUserIdByBindingKey)) continue
    const { legacyAdminId } = moved.find(({ userId }) => userId === account.userId)!
    refuse({ code: 'administrator_address_unusable', legacyAdminId, userId: account.userId })
  }
}

async function writeRecord(db: DbTransactionClient, receipt: ActivationReceipt): Promise<void> {
  const written = await db.query(
    `UPDATE identity_authority
        SET mode = 'canonical',
            setup_state = 'initialized',
            deployment_id = $1,
            activation_receipt = $2::jsonb,
            sessions_valid_after = $3::timestamptz,
            updated_at = now()
      WHERE mode = 'legacy'`,
    [receipt.deploymentId, JSON.stringify(receipt), receipt.activatedAt]
  )
  if (written.rowCount !== 1) throw new Error('the record of who administers was not written')
}

/** The last thing before the COMMIT: everything has to be as recent as it was at the start. */
async function requireStillRecent(
  db: DbTransactionClient,
  manifest: Manifest,
  evidence: ActivationEvidence
): Promise<void> {
  const now = await databaseTime(db)
  const fields = staleFields(evidence, now)
  // What the manifest was read from is locked, so only its age can be different.
  const { blockers } = await readAttestedState(db, manifest, now)
  if (blockers.length > 0) fields.push('manifest')
  if (fields.length > 0) refuse({ code: 'evidence_stale', fields })
}

// ── The switch ──────────────────────────────────────────────────────────────

type Prepared = {
  request: ActivationRequest
  evidence: ActivationEvidence
  floor: IdentityFloorReading
}

/**
 * An installation without a floor has the empty directory of the volume. Without the
 * directory the floor was not mounted here, and nobody knows what it says.
 */
const readMountedFloor = async (dir: string): Promise<IdentityFloorReading> =>
  existsSync(dir) ? readIdentityFloor(dir) : 'unreadable'

const examineNow = async (db: DbClient, { request, evidence, floor }: Prepared) =>
  examine(db, {
    deploymentId: request.deploymentId,
    evidence,
    floor,
    now: await databaseTime(db),
  })

type Ready = { manifest: Manifest; addresses: ReviewedAddresses }

/** What the examination found when nothing is in the way, or the refusal. */
function requireReady(found: Exclude<Examination, { state: 'activated' }>): Ready {
  const { reasons, manifest, addresses } = found
  if (reasons.length > 0 || !manifest || !addresses) {
    throw new ActivationRefusedError(reasons, addresses)
  }
  return { manifest, addresses }
}

type Switched = {
  result: ActivationResult
  changes: AccountChange[]
}

async function switchInTransaction(
  db: DbTransactionClient,
  prepared: Prepared,
  { afterStep = async () => {}, limits = LIMITS }: ActivationOptions,
  onWrites: () => void
): Promise<Switched> {
  const { request, evidence } = prepared
  await takeLocks(db, limits.tableLocksMs, TABLE_LOCKS)
  await afterStep('locks', db)

  // Again, because somebody may have come and gone since the first time. From here on
  // nothing that was read can change.
  const examined = await examineNow(db, prepared)
  if (examined.state === 'activated') {
    return { result: { outcome: 'already', receipt: examined.receipt }, changes: [] }
  }
  const { manifest, addresses } = requireReady(examined)
  await afterStep('checks', db)

  onWrites()
  const receiptId = randomUUID()
  const operator: Operator = {
    namespace: 'deployment_operator',
    reason: `Switch to member accounts, receipt ${receiptId}`,
  }
  const cleared = await clearMarks(db, manifest.approved)
  await afterStep('marks', db)
  const moved = await moveAdministrators(db, manifest, evidence, operator)
  await afterStep('administrators', db)
  const links = await gfsDesktopOperatorLinkService.settleForMemberAccountsInTransaction(db, {
    people: moved.map(({ legacyAdminId, userId }) => ({ controlAdminId: legacyAdminId, userId })),
    operator,
  })
  await afterStep('links', db)
  const revoked = await revokePending(db)
  await afterStep('pending', db)
  const disabledOldAccounts = await endOldAccounts(db)
  await afterStep('old_accounts', db)
  await verifyAdministrators(db, moved)
  await afterStep('designated', db)

  const event = { operator, requestId: null, detail: 'activation' } as const
  for (const { userId } of moved) {
    await recordDesignationEvent(db, { ...event, userId, promoted: true })
  }
  for (const { userId } of cleared) {
    await recordDesignationEvent(db, { ...event, userId, promoted: false })
  }
  const { observedAt: _registry, ...registry } = evidence.registry
  const { observedAt: _handover, ...handover } = evidence.handover
  const receipt: ActivationReceipt = {
    receiptId,
    deploymentId: request.deploymentId,
    activatedAt: (await databaseTime(db)).toISOString(),
    administrators: moved,
    clearedMarks: cleared.length,
    disabledOldAccounts,
    links,
    revoked,
    evidence: {
      digest: digestOfEvidence(evidence),
      manifestDigest: manifest.digest,
      attestationId: manifest.attestation!.id,
      registry,
      handover,
      openChannelAgentsDigest: sha256(stableStringify(evidence.openChannelAgents.agents)),
      reviewedAddresses: evidence.reviewedAddresses ?? null,
    },
  }
  await writeRecord(db, receipt)
  // Some rules are checked only at the COMMIT. A trial that never gets there needs them now.
  await db.query('SET CONSTRAINTS ALL IMMEDIATE')
  await afterStep('record', db)
  await requireStillRecent(db, manifest, evidence)
  if (request.dryRun) {
    throw new TrialPassedError({ outcome: 'ready', trial: 'passed', receipt, addresses })
  }

  const change = { actorKind: 'deployment_operator', actorId: null } as const
  return {
    result: { outcome: 'activated', receipt },
    changes: [
      ...moved.map(({ userId, generation }) => ({
        ...change,
        action: 'activation' as const,
        userId,
        generation,
      })),
      ...cleared.map(({ userId, generation }) => ({
        ...change,
        action: 'demote' as const,
        userId,
        generation,
      })),
    ],
  }
}

export const inSnapshot = <T>(
  pool: Pool,
  signal: AbortSignal,
  work: (db: DbClient) => Promise<T>
) =>
  withTransaction(
    async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await db.query(
        `SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`
      )
      return work(db)
    },
    pool,
    { signal }
  )

/** The refusal that an error stands for, or null when it is a failure. */
export function reasonsOf(error: unknown, signal: AbortSignal): ActivationReason[] | null {
  if (error instanceof ActivationRefusedError) return error.reasons
  if (signal.aborted) return [{ code: 'timed_out' }]
  if (error instanceof IdentityBusyError) {
    return [{ code: 'busy', waitedFor: 'the lock on all administrators' }]
  }
  if (isCode(error, '55P03', '40P01')) return [{ code: 'busy', waitedFor: 'a lock' }]
  return null
}

/**
 * Makes the switch, or says everything that is against it. It looks without a lock
 * first, so that a refusal disturbs nobody, and once more under the locks.
 *
 * Throws for a failure, after which nothing is written, and for a connection that was
 * lost at COMMIT, after `onMayBeWritten` was called.
 */
export async function activateUnifiedIdentity(
  request: ActivationRequest,
  options: ActivationOptions
): Promise<ActivationResult> {
  const { pool, limits = LIMITS, onMayBeWritten = () => {} } = options
  const read = readEvidence(request.evidence)
  if ('invalidField' in read) {
    return {
      outcome: 'refused',
      reasons: [{ code: 'evidence_invalid', field: read.invalidField }],
      addresses: null,
      trial: 'not_run',
    }
  }
  const signal = AbortSignal.timeout(limits.overallMs)
  let trial: Exclude<Trial, 'passed'> = 'not_run'
  let isUnknown = false
  let written: AccountChange[] = []
  try {
    const prepared: Prepared = {
      request,
      evidence: read.evidence,
      floor: await readMountedFloor(config.identityFloorDir),
    }
    const first = await inSnapshot(pool, signal, db => examineNow(db, prepared))
    if (first.state === 'activated') {
      onMayBeWritten()
      return { outcome: 'already', receipt: first.receipt }
    }
    requireReady(first)

    const { result, changes } = await withTransaction(
      async db => {
        const switched = await switchInTransaction(db, prepared, options, () => {
          trial = 'refused'
        })
        written = switched.changes
        return switched
      },
      pool,
      {
        signal,
        onCommitAcknowledged: onMayBeWritten,
        onCommitOutcomeUnknown: () => {
          isUnknown = true
          for (const change of written) logAccountChange({ ...change, outcome: 'unknown' })
          onMayBeWritten()
        },
      }
    )
    for (const change of changes) logAccountChange(change)
    return result
  } catch (error) {
    if (error instanceof TrialPassedError) return error.result
    // Nobody knows whether it was written, so this must not be told as a refusal.
    if (isUnknown) throw error
    const reasons = reasonsOf(error, signal)
    if (reasons === null) throw error
    const addresses = error instanceof ActivationRefusedError ? error.addresses : null
    return { outcome: 'refused', reasons, addresses, trial }
  }
}
