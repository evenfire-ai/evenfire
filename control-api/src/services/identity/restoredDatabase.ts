import type { Pool } from 'pg'
import { type DbClient, type DbTransactionClient, withTransaction } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { databaseTime } from '../identityMigration/shared.js'
import { enqueueApprovalUpdatedNotification } from '../notificationEmitter.js'
import { appendControlApiPermissionEventsInTransaction } from '../tracing/controlApiPermissionEvents.js'
import { computeNextFire } from '../workflowScheduleWorkerService.js'
import { type AccountChange, logAccountChange } from './accountChangeLog.js'
import { inSnapshot, reasonsOf, takeLocks } from './activation.js'
import { type ActivationReason, isSchemaCurrent, readOpenConnections } from './activationChecks.js'
import { type ActivationStatus, readActivationStatus } from './activationStatus.js'
import { GENERATION_GUARD } from './canonicalConstraints.js'

/**
 * What a control database needs after a backup was restored, before anybody gets
 * access. The database is as it was at the backup, so everything that has ended since is
 * open again: a session, an invitation, a password reset, a workflow run.
 *
 * Whoever runs the installation starts it, with the database login of the migration and
 * while nobody else is connected. It calls nothing outside.
 */

const logger = rootLogger.child({ module: 'restored-database' })

/** It names people by id, and never has a value that somebody typed. */
export type RestoredDatabaseReason =
  | ActivationReason
  /** What is there does not fit together, see `--status` of the switch. */
  | { code: 'record_inconsistent'; missing: string[]; unexpected: string[] }
  /** Member accounts administer, so the release floor has to go on saying so. */
  | { code: 'unified_accounts'; receiptId: string | null }

type Refusal = { outcome: 'refused'; reasons: RestoredDatabaseReason[] }

const refused = (reasons: RestoredDatabaseReason[]): Refusal => ({ outcome: 'refused', reasons })

type Options = {
  /**
   * With one connection at most: a second one would be somebody else who is connected.
   * Nothing here may use the pool of the service for the same reason.
   */
  pool: Pool
  limits?: { tableLocksMs: number; overallMs: number }
}

const LIMITS = { tableLocksMs: 10_000, overallMs: 5 * 60_000 }

/** What is against any work on this database, and where it stands if that can be read. */
async function examine(
  db: DbClient,
  deploymentId: string
): Promise<{ reasons: RestoredDatabaseReason[]; status: ActivationStatus | null }> {
  if (!(await isSchemaCurrent(db))) {
    return { reasons: [{ code: 'schema_not_current' }], status: null }
  }
  const status = await readActivationStatus(db, deploymentId)
  const reasons: RestoredDatabaseReason[] = []
  if (status.mode === null) reasons.push({ code: 'record_missing' })
  // Old accounts have an id there only if somebody wrote one. It still has to be this one.
  if (status.missing.includes('deployment_id')) {
    reasons.push({ code: 'deployment_mismatch', field: 'record' })
  }
  const connections = await readOpenConnections(db)
  if (connections.length > 0) reasons.push({ code: 'connections_open', connections })
  return { reasons, status }
}

// ── May the release floor lose its identity keys ────────────────────────────

export type ReactivationCheck =
  | Refusal
  | {
      outcome: 'ready'
      /** From before the switch, or from before the first setup with member accounts. */
      state: 'legacy' | 'setup_pending'
      /** Of the record, where old accounts may have none. */
      deploymentId: string | null
    }

/** Why somebody may already rely on member accounts to administer, or null. */
function relianceOf(status: ActivationStatus): RestoredDatabaseReason | null {
  const isPending = status.setupState === 'setup_pending'
  const unexpected = [...status.unexpected]
  if (isPending && status.receiptId !== null) unexpected.push('receipt')
  if (isPending && status.administrators.length > 0) unexpected.push('administrators')
  if (status.missing.length + unexpected.length > 0) {
    return { code: 'record_inconsistent', missing: status.missing, unexpected }
  }
  return status.mode === 'legacy' || isPending
    ? null
    : { code: 'unified_accounts', receiptId: status.receiptId }
}

/**
 * Whether this database is from before anybody administered with a member account. Only
 * then may the release floor stop saying that they do. It writes nothing.
 */
export async function checkReactivation(
  deploymentId: string,
  { pool, limits = LIMITS }: Options
): Promise<ReactivationCheck> {
  const signal = AbortSignal.timeout(limits.overallMs)
  try {
    return await inSnapshot(pool, signal, async (db): Promise<ReactivationCheck> => {
      const { reasons, status } = await examine(db, deploymentId)
      // Of a record that is gone or of another installation there is no more to say.
      if (status && reasons.every(({ code }) => code === 'connections_open')) {
        const reliance = relianceOf(status)
        if (reliance) reasons.push(reliance)
      }
      if (!status || reasons.length > 0) return refused(reasons)
      const state = status.mode === 'legacy' ? 'legacy' : 'setup_pending'
      return { outcome: 'ready', state, deploymentId: status.deploymentId }
    })
  } catch (error) {
    const reasons = reasonsOf(error, signal)
    if (reasons === null) throw error
    return refused(reasons)
  }
}

// ── What a reopening ends ───────────────────────────────────────────────────

/**
 * Every table that it writes or decides by. TABLE_LOCKS of the switch says why there are
 * two modes.
 */
export const REOPENING_LOCKS = [
  { mode: 'ACCESS EXCLUSIVE', tables: ['identity_authority', 'control_admin_users'] },
  {
    mode: 'EXCLUSIVE',
    tables: [
      'users',
      // Say that the database is the one of this release.
      'schema_migrations',
      'password_admission_rollout_state',
      'external_user_sessions',
      'external_user_session_security_epochs',
      'invitations',
      'control_admin_invitations',
      'control_admin_password_reset_requests',
      'control_admin_email_change_requests',
      'oidc_desktop_sign_in_codes',
      'oidc_protocol_attempts',
      'codex_subscription_oauth_states',
      'grok_subscription_oauth_states',
      'workflow_approval_medium_challenges',
      'workflow_run_steps',
      'workflow_runs',
      'workflow_approval_requests',
      'workflow_schedules',
      'password_verification_work',
      'password_identifier_state',
      'administrative_events',
      // Get rows from the triggers of the tables above, or with a cancelled approval.
      'governed_event_stream',
      'entity_change_outbox',
      'notification_deliveries',
    ],
  },
] as const

/**
 * Everything open that gives somebody an account, a session, a password or an address.
 * Each gets the state that the product has for one that was taken back.
 */
const OPEN_ITEMS = {
  memberSessions: [
    `UPDATE external_user_sessions
        SET revoked_at = now(), revocation_reason = 'database_restore',
            session_version = session_version + 1
      WHERE revoked_at IS NULL`,
  ],
  // Of every purpose, so the password resets of members are among them.
  invitations: [`UPDATE invitations SET status = 'revoked' WHERE status IN ('draft', 'pending')`],
  administratorInvitations: [
    `UPDATE control_admin_invitations SET status = 'revoked' WHERE status IN ('pending', 'opened')`,
  ],
  administratorResets: [
    `UPDATE control_admin_password_reset_requests SET status = 'revoked' WHERE status = 'pending'`,
  ],
  addressChanges: [
    `UPDATE control_admin_email_change_requests SET status = 'revoked' WHERE status = 'pending'`,
  ],
  desktopSignInCodes: ['DELETE FROM oidc_desktop_sign_in_codes'],
  providerSignIns: [
    `UPDATE oidc_protocol_attempts
        SET status = CASE status WHEN 'pending' THEN 'cancelled' ELSE 'failed' END,
            finished_at = now(), pkce_verifier_encrypted = NULL, nonce_encrypted = NULL
      WHERE status IN ('pending', 'redeeming')`,
  ],
  // Of an account at a model provider that the installation is being connected with.
  subscriptionSignIns: [
    `UPDATE codex_subscription_oauth_states SET status = 'cancelled', cancelled_at = now()
      WHERE status = 'pending'`,
    `UPDATE grok_subscription_oauth_states SET status = 'cancelled', cancelled_at = now()
      WHERE status = 'pending'`,
  ],
  channelLinkCodes: [
    `UPDATE workflow_approval_medium_challenges
        SET consumed_at = now(), expires_at = LEAST(expires_at, now())
      WHERE consumed_at IS NULL`,
  ],
} satisfies Record<string, string[]>

const countOf = async (db: DbClient, text: string, values?: unknown[]) =>
  (await db.query(text, values)).rowCount ?? 0

async function endOpenItems(db: DbClient): Promise<Record<keyof typeof OPEN_ITEMS, number>> {
  const ended = {} as Record<keyof typeof OPEN_ITEMS, number>
  for (const [name, statements] of Object.entries(OPEN_ITEMS)) {
    let count = 0
    for (const text of statements) count += await countOf(db, text)
    ended[name as keyof typeof OPEN_ITEMS] = count
  }
  return ended
}

/**
 * Added to a version that a session or a file token has to match. One would not do: the
 * version after the one of the backup may have been given out before the restore, for
 * example with a new password, and would be valid again. This is more than anybody can
 * have used up in between, and `session_version`, an INTEGER, still has room for about
 * 2,000 restores.
 */
const VERSION_STEP = 1_000_000

/**
 * Raises what the file tokens of members have to match: `lifecycle_version`, and
 * `admin_authority_generation` for those who administer. In every row, and before the
 * switch as well: who was made an administrator after the backup is none here, and if
 * they are made one again, their token of that time must not match.
 *
 * `users_admin_generation_guard` lets nobody write the generation, and this is the one
 * exception, because the guard can only go on from the number of the backup. Nobody else
 * is connected or can write `users`, which is locked, and only the owner of the table can
 * switch the guard off. After an interruption it is on again with the transaction.
 */
async function raiseVersionsOfMembers(db: DbClient): Promise<void> {
  const guard = await db.query(
    `SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'public.users'::regclass AND tgname = $1 AND tgenabled <> 'D'`,
    [GENERATION_GUARD]
  )
  // Old accounts have none. One that somebody has switched off stays off, and the answer
  // says that it is missing.
  const isOn = guard.rows.length > 0
  if (isOn) await db.query(`ALTER TABLE public.users DISABLE TRIGGER ${GENERATION_GUARD}`)
  await db.query(
    `UPDATE users
        SET lifecycle_version = lifecycle_version + ${VERSION_STEP},
            admin_authority_generation = admin_authority_generation + ${VERSION_STEP},
            updated_at = now()`
  )
  if (isOn) await db.query(`ALTER TABLE public.users ENABLE TRIGGER ${GENERATION_GUARD}`)
}

/**
 * Refuses every session that was issued until `at`, whether or not the database knows of
 * it. The restored database does not have those that were issued after the backup.
 */
async function endAllSessions(db: DbClient, mode: ActivationStatus['mode'], at: Date) {
  if (mode === 'canonical') {
    await db.query('UPDATE identity_authority SET sessions_valid_after = $1, updated_at = now()', [
      at,
    ])
  } else {
    await db.query(
      `UPDATE control_admin_users
          SET session_version = session_version + ${VERSION_STEP}, updated_at = now()`
    )
  }
  await raiseVersionsOfMembers(db)
  await db.query(
    `INSERT INTO external_user_session_security_epochs (user_id, valid_after, reason, updated_at)
     SELECT id, $1, 'database_restore', now() FROM users
     ON CONFLICT (user_id) DO UPDATE
       SET valid_after = EXCLUDED.valid_after, reason = EXCLUDED.reason,
           updated_at = EXCLUDED.updated_at`,
    [at]
  )
}

const OPEN_RUN = `('Pending', 'Running', 'AuthorizationPaused')`

/**
 * Nobody knows any more which rights a run had, so none goes on. Only the rows change:
 * one that is still in the cluster is ended there by whoever calls this.
 */
async function cancelWorkflows(db: DbClient) {
  // The later steps of a run that has failed are open for good, and stay as they are.
  const workflowSteps = await countOf(
    db,
    `UPDATE workflow_run_steps s
        SET phase = 'Canceled', completed_at = now()
       FROM workflow_runs r
      WHERE r.run_id = s.run_id AND r.phase IN ${OPEN_RUN} AND s.phase IN ('Pending', 'Running')`
  )
  const workflowRuns = await countOf(
    db,
    `UPDATE workflow_runs SET phase = 'Canceled', completed_at = now(), updated_at = now()
      WHERE phase IN ${OPEN_RUN}`
  )
  const cancelled = await db.query(
    `UPDATE workflow_approval_requests
        SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'database-restore'
      WHERE status IN ('pending', 'approved')
      RETURNING id::text AS "approvalRequestId", recipe_namespace AS "recipeNamespace",
                recipe_name AS "recipeName", target_user_id::text AS "targetUserId",
                target_team_id::text AS "targetTeamId"`
  )
  type Cancelled = Omit<Parameters<typeof enqueueApprovalUpdatedNotification>[1], 'status'>
  for (const approval of cancelled.rows as Cancelled[]) {
    await enqueueApprovalUpdatedNotification(db, { ...approval, status: 'cancelled' })
  }
  return { workflowRuns, workflowSteps, workflowApprovals: cancelled.rows.length }
}

/**
 * Without this every schedule whose time came since the backup would start a run as soon
 * as the service is back, and one after the other for all the times that it missed.
 */
async function moveOverdueSchedules(db: DbClient, now: Date): Promise<number> {
  const overdue = await db.query(
    `SELECT schedule_id::text AS id, cron_expression AS cron, timezone
       FROM workflow_schedules
      WHERE enabled AND next_fire_at <= $1
      ORDER BY schedule_id`,
    [now]
  )
  let moved = 0
  for (const { id, cron, timezone } of overdue.rows as Record<
    'id' | 'cron' | 'timezone',
    string
  >[]) {
    let next: Date
    try {
      next = computeNextFire(cron, timezone, now)
    } catch {
      // The service starts no run for it either, and switches it off. The message of the
      // parser is left out, because it quotes what somebody typed.
      logger.warn(
        { event: 'restored_schedule_unreadable', scheduleId: id },
        'The next time of a schedule cannot be read, so it was left as it is'
      )
      continue
    }
    moved += await countOf(
      db,
      'UPDATE workflow_schedules SET next_fire_at = $2, updated_at = now() WHERE schedule_id = $1',
      [id, next]
    )
  }
  return moved
}

/**
 * Ends the password checks that were going on at the backup. Nobody will finish them, and
 * the first would block every password sign-in, each of the others the one person that it
 * is for (docs/how-to/password-work-ownership-recovery.md). `uncertain` stands there for a
 * check of which nobody knows whether the password was right.
 */
async function endPasswordChecks(db: DbClient): Promise<number> {
  await db.query('SET LOCAL synchronous_commit = on')
  const work = await db.query(
    `DELETE FROM password_verification_work
     RETURNING operation_id::text AS "operationId", owner_instance::text AS "ownerInstance",
               owner_host AS "ownerHost", owner_pid AS "ownerPid", acquired_at AS "acquiredAt"`
  )
  for (const owner of work.rows as object[]) {
    logger.warn(
      { event: 'restored_password_work_cleared', ...owner },
      'A password check of before the backup was abandoned'
    )
  }
  const checks = await countOf(
    db,
    `SELECT ended.operation_id
       FROM password_identifier_state s,
            LATERAL password_reconcile_running_admission(
              s.identifier_key, s.instance, s.revision, s.provisional_operation,
              s.provisional_epoch, s.provisional_owner_instance, s.provisional_owner_host,
              s.provisional_owner_pid, 'uncertain') ended
      WHERE s.provisional_phase = 'running'`
  )
  return work.rows.length + checks
}

// ── The reopening ───────────────────────────────────────────────────────────

export type ReopeningRequest = {
  /** The id under which the installation is known, see `--deployment` of the command. */
  deploymentId: string
  /** Goes into the administrative history. */
  reason: string
  /** Adds names and addresses to the lists of people. */
  withNames: boolean
}

type Person = { id: string; state: string; name?: string; email?: string }

/**
 * What the command does not do. A run that is cancelled in the database only goes on in
 * the cluster with its old rights, and the service that starts and ends runs would write
 * into the same rows.
 */
const LEFT_TO_CALLER = {
  workflowRecipes: 'must_not_run_during_this_command',
  runObjects: 'go_on_until_deleted',
  runObjectLabel: 'clerum.io/workflow-run-id',
} as const

export type ReopeningResult =
  | Refusal
  | {
      outcome: 'reopened'
      /** No session of an administrator or a member from before this is valid. */
      sessionsEndedAt: string
      /** As it is now. The record of old accounts may have no deployment id. */
      database: Omit<ActivationStatus, 'status' | 'administrators'>
      /** What was open until now. A second call counts only what came after the first. */
      ended: Record<string, number>
      /** Schedules whose time had passed. They go on with their next time. */
      movedSchedules: number
      leftToCaller: typeof LEFT_TO_CALLER
      administrators: Person[]
      /** With member accounts, everybody who does not administer. */
      members: Person[]
    }

export type ReopeningOptions = Options & {
  /**
   * Called as soon as the changes are written or may be. Whatever fails afterwards, the
   * same call again is right.
   */
  onMayBeWritten?: () => void
  /** Lets a test stop after a step. */
  afterStep?: (step: ReopeningStep, db: DbClient) => Promise<void>
}

export const REOPENING_STEPS = [
  'locks',
  'sessions',
  'open_items',
  'workflows',
  'schedules',
  'password_checks',
  'event',
] as const
export type ReopeningStep = (typeof REOPENING_STEPS)[number]

/** Names and addresses are not even read when nobody has asked for them. */
async function listPeople(db: DbClient, mode: ActivationStatus['mode'], withNames: boolean) {
  const read = async (state: string, name: string, from: string) => {
    const named = withNames ? `, ${name} AS name, email` : ''
    const found = await db.query(
      `SELECT id::text AS id, ${state} AS state${named} FROM ${from} ORDER BY lower(email), id`
    )
    return found.rows as Person[]
  }
  const members = (where: string) => read('lifecycle_state', 'name', `users WHERE ${where}`)
  return mode === 'canonical'
    ? {
        administrators: await members('is_administrator'),
        members: await members('NOT is_administrator'),
      }
    : {
        administrators: await read('status', 'username', 'control_admin_users'),
        members: await members('true'),
      }
}

async function reopenInTransaction(
  db: DbTransactionClient,
  { deploymentId, reason, withNames }: ReopeningRequest,
  { afterStep = async () => {}, limits = LIMITS }: ReopeningOptions
): Promise<ReopeningResult> {
  await takeLocks(db, limits.tableLocksMs, REOPENING_LOCKS)
  await afterStep('locks', db)
  // Again, because somebody may have come since the first time.
  const { reasons, status } = await examine(db, deploymentId)
  if (!status || reasons.length > 0) return refused(reasons)
  const { mode } = status
  // Not the time of the transaction: it began before it had the locks.
  const now = await databaseTime(db)

  await endAllSessions(db, mode, now)
  await afterStep('sessions', db)
  const openItems = await endOpenItems(db)
  await afterStep('open_items', db)
  const workflows = await cancelWorkflows(db)
  await afterStep('workflows', db)
  const movedSchedules = await moveOverdueSchedules(db, now)
  await afterStep('schedules', db)
  const passwordChecks = await endPasswordChecks(db)
  await afterStep('password_checks', db)
  await appendControlApiPermissionEventsInTransaction(db, {
    operatorSub: { namespace: 'deployment_operator', reason },
    requestId: null,
    changes: [
      {
        action: 'revoke',
        resourceClass: 'restored_database',
        resourceRef: `deployment:${deploymentId}`,
        subject: { kind: 'service', id: null },
        status: 'reopened',
      },
    ],
  })
  await afterStep('event', db)

  const {
    status: _status,
    administrators: _ids,
    ...database
  } = await readActivationStatus(db, deploymentId)
  return {
    outcome: 'reopened',
    sessionsEndedAt: now.toISOString(),
    database,
    ended: { ...openItems, ...workflows, passwordChecks },
    movedSchedules,
    leftToCaller: LEFT_TO_CALLER,
    ...(await listPeople(db, mode, withNames)),
  }
}

/** In the log, where whoever looks for changes after a backup finds the restore as well. */
const LOGGED: AccountChange = {
  action: 'database_restore',
  userId: null,
  actorKind: 'deployment_operator',
  actorId: null,
  generation: null,
}

/**
 * Ends everything that the backup has brought back open, in one transaction, or says what
 * is against it. It looks without a lock first, so that a refusal disturbs nobody.
 *
 * Throws for a failure, after which nothing is written, and for a connection that was
 * lost at COMMIT, after `onMayBeWritten` was called.
 */
export async function reopenRestoredDatabase(
  request: ReopeningRequest,
  options: ReopeningOptions
): Promise<ReopeningResult> {
  const { pool, limits = LIMITS, onMayBeWritten = () => {} } = options
  const signal = AbortSignal.timeout(limits.overallMs)
  let hasWritten = false
  let isUnknown = false
  try {
    const first = await inSnapshot(pool, signal, db => examine(db, request.deploymentId))
    if (first.reasons.length > 0) return refused(first.reasons)
    const result = await withTransaction(
      async db => {
        const reopened = await reopenInTransaction(db, request, options)
        hasWritten = reopened.outcome === 'reopened'
        return reopened
      },
      pool,
      {
        signal,
        // A refusal under the locks commits as well, with nothing in it.
        onCommitAcknowledged: () => {
          if (hasWritten) onMayBeWritten()
        },
        onCommitOutcomeUnknown: () => {
          if (!hasWritten) return
          isUnknown = true
          logAccountChange({ ...LOGGED, outcome: 'unknown' })
          onMayBeWritten()
        },
      }
    )
    if (hasWritten) logAccountChange(LOGGED)
    return result
  } catch (error) {
    // Nobody knows whether it was written, so this must not be told as a refusal.
    if (isUnknown) throw error
    const reasons = reasonsOf(error, signal)
    if (reasons === null) throw error
    return refused(reasons)
  }
}
