import { createHash, randomUUID } from 'node:crypto'
import { type DbClient, pool, withTransaction } from '../../db.js'
import { revokeAllUserSessions } from '../auth/userSessionService.js'
import {
  type ControlApiPermissionChange,
  appendControlApiPermissionEventsInTransaction,
} from '../tracing/controlApiPermissionEvents.js'
import { revokeMemberAccessInTransaction } from './memberAccessReset.js'
import { type TeamRole, normalizeTeamRoleInput } from './types.js'

export type RestoreTeam = { teamId: string; role: TeamRole }

export type RestoreRemovedMemberInput =
  | {
      via: 'control_ui'
      controlAdminId: string
      userId: string
      reason: string
      lifecycleVersion: number
      teams: RestoreTeam[]
      idempotencyKey: string
      requestId: string | null
    }
  | { via: 'invitation'; userId: string; restoreOperationId: string; invitationId: string }

export type RestoreRemovedMemberResult = {
  userId: string
  operationId: string
  lifecycleVersion: number
  replayed: boolean
}

export type UserRestorationErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'not_removed'
  | 'restore_conflict'
  | 'idempotency_conflict'

export class UserRestorationError extends Error {
  constructor(
    readonly code: UserRestorationErrorCode,
    message: string = code
  ) {
    super(message)
    this.name = 'UserRestorationError'
  }
}

export type RemovedMember = {
  id: string
  email: string
  name: string | null
  displayName: string | null
  removedAt: string
  removedByType: 'control_admin' | 'platform_user'
  lifecycleVersion: number
  previousTeams: Array<{ teamId: string; teamName: string; role: TeamRole }>
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VERSION_PATTERN = /^[1-9]\d*$/
const RESTORE_OPERATION = 'restore_removed_member'

function requireUuid(value: unknown, field: string): string {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!UUID_PATTERN.test(normalized)) {
    throw new UserRestorationError('invalid_input', `${field} must be a UUID`)
  }
  return normalized
}

function requireReason(value: unknown): string {
  const normalized = String(value ?? '').trim()
  if (!normalized || normalized.length > 512) {
    throw new UserRestorationError(
      'invalid_input',
      'reason is required and must be at most 512 characters'
    )
  }
  return normalized
}

function requireIdempotencyKey(value: unknown): string {
  const normalized = String(value ?? '').trim()
  if (!normalized || normalized.length > 256 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new UserRestorationError(
      'invalid_input',
      'Idempotency-Key is required and must be a printable value of at most 256 characters'
    )
  }
  return normalized
}

function normalizeRequestId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const normalized = value.trim()
  if (!normalized) return null
  if (normalized.length > 256 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new UserRestorationError(
      'invalid_input',
      'requestId must be a printable value of at most 256 characters'
    )
  }
  return normalized
}

/** The version a Control UI request saw, as the request carries it. */
function requireRequestedVersion(value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new UserRestorationError('invalid_input', 'lifecycleVersion must be a positive integer')
  }
  return String(value)
}

/**
 * A stored `users.lifecycle_version` (BIGINT, so pg returns a string), as
 * canonical digits. The column is CHECKed positive, so anything else is a
 * corrupt read and refuses the restore.
 */
function storedVersion(value: unknown): string {
  const normalized = typeof value === 'number' ? String(value) : String(value ?? '')
  if (!VERSION_PATTERN.test(normalized) || !Number.isSafeInteger(Number(normalized))) {
    throw new UserRestorationError('restore_conflict', 'user lifecycle version is invalid')
  }
  return normalized
}

function requireTeams(value: unknown): RestoreTeam[] {
  if (!Array.isArray(value)) {
    throw new UserRestorationError('invalid_input', 'teams must be an array')
  }
  const seen = new Set<string>()
  const teams = value.map(entry => {
    const team = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    const teamId = requireUuid(team.teamId, 'teams[].teamId')
    const role = normalizeTeamRoleInput(team.role)
    if (!role) {
      throw new UserRestorationError('invalid_input', 'teams[].role is not a team role')
    }
    if (seen.has(teamId)) {
      throw new UserRestorationError('invalid_input', 'teams must not name a team twice')
    }
    seen.add(teamId)
    return { teamId, role }
  })
  return teams.sort((a, b) => a.teamId.localeCompare(b.teamId))
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

type ControlUiRequest = {
  via: 'control_ui'
  controlAdminId: string
  userId: string
  reason: string
  lifecycleVersion: string
  teams: RestoreTeam[]
  idempotencyKeyHash: string
  requestFingerprint: string
  requestId: string | null
}

type InvitationRequest = {
  via: 'invitation'
  userId: string
  restoreOperationId: string
  invitationId: string
}

function normalizeRestoreInput(
  input: RestoreRemovedMemberInput
): ControlUiRequest | InvitationRequest {
  if (!input || typeof input !== 'object') {
    throw new UserRestorationError('invalid_input', 'restore input is required')
  }
  if (input.via === 'invitation') {
    return {
      via: 'invitation',
      userId: requireUuid(input.userId, 'userId'),
      restoreOperationId: requireUuid(input.restoreOperationId, 'restoreOperationId'),
      invitationId: requireUuid(input.invitationId, 'invitationId'),
    }
  }
  if (input.via !== 'control_ui') {
    throw new UserRestorationError('invalid_input', 'restore route is not supported')
  }
  const controlAdminId = requireUuid(input.controlAdminId, 'controlAdminId')
  const userId = requireUuid(input.userId, 'userId')
  const reason = requireReason(input.reason)
  const lifecycleVersion = requireRequestedVersion(input.lifecycleVersion)
  const teams = requireTeams(input.teams)
  const idempotencyKeyHash = sha256(requireIdempotencyKey(input.idempotencyKey))
  const requestId = normalizeRequestId(input.requestId)
  // The same scheme as retireDesktopUser: the request id is not part of the
  // fingerprint, so a client retry with a new request id still replays.
  const requestFingerprint = sha256(
    JSON.stringify({
      operation: RESTORE_OPERATION,
      controlAdminId,
      userId,
      reason,
      lifecycleVersion: Number(lifecycleVersion),
      teams,
      idempotencyKeyHash,
    })
  )
  return {
    via: 'control_ui',
    controlAdminId,
    userId,
    reason,
    lifecycleVersion,
    teams,
    idempotencyKeyHash,
    requestFingerprint,
    requestId,
  }
}

type LockedUser = {
  id: string
  email: string
  lifecycleState: string
  lifecycleVersion: string
  retirementOperationId: string | null
}

async function lockUser(db: Pick<DbClient, 'query'>, userId: string): Promise<LockedUser> {
  const result = await db.query(
    `SELECT id::text AS id,
            email,
            lifecycle_state,
            lifecycle_version,
            retirement_operation_id::text AS retirement_operation_id
       FROM users
      WHERE id = $1::uuid
      FOR UPDATE`,
    [userId]
  )
  const row = result.rows[0] as
    | {
        id: string
        email: unknown
        lifecycle_state: unknown
        lifecycle_version: unknown
        retirement_operation_id: string | null
      }
    | undefined
  if (!row) throw new UserRestorationError('not_found', 'user does not exist')
  return {
    id: row.id,
    email: typeof row.email === 'string' ? row.email : '',
    lifecycleState: String(row.lifecycle_state),
    lifecycleVersion: storedVersion(row.lifecycle_version),
    retirementOperationId: row.retirement_operation_id,
  }
}

/**
 * The first result of an earlier Control UI restore with the same key, or
 * null. Read after the user lock, so a concurrent duplicate waits for the
 * first request and then finds its record.
 */
async function findControlUiReplay(
  db: Pick<DbClient, 'query'>,
  request: ControlUiRequest
): Promise<RestoreRemovedMemberResult | null> {
  const result = await db.query(
    `SELECT id::text AS id, request_fingerprint, status, restored_lifecycle_version
       FROM user_restoration_operations
      WHERE via = 'control_ui'
        AND actor_control_admin_id = $1::uuid
        AND target_user_id = $2::uuid
        AND idempotency_key_hash = $3
      FOR UPDATE`,
    [request.controlAdminId, request.userId, request.idempotencyKeyHash]
  )
  const row = result.rows[0] as
    | {
        id: string
        request_fingerprint: string
        status: string
        restored_lifecycle_version: unknown
      }
    | undefined
  if (!row) return null
  if (row.request_fingerprint !== request.requestFingerprint) {
    throw new UserRestorationError(
      'idempotency_conflict',
      'Idempotency-Key was reused with a different restore request'
    )
  }
  // A Control UI record is only ever written completed (one transaction).
  if (row.status !== 'completed') {
    throw new UserRestorationError('restore_conflict', 'restore operation is not completed')
  }
  return {
    userId: request.userId,
    operationId: row.id,
    lifecycleVersion: Number(storedVersion(row.restored_lifecycle_version)),
    replayed: true,
  }
}

/**
 * Teams chosen in the Restore dialog must all still exist. `FOR KEY SHARE`, in
 * id order, keeps them from being deleted before the membership upsert, as
 * the OIDC new-member team check does.
 */
async function requireExistingTeams(
  db: Pick<DbClient, 'query'>,
  teams: readonly RestoreTeam[]
): Promise<void> {
  if (teams.length === 0) return
  const found = await db.query(
    `SELECT id FROM teams WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE`,
    [teams.map(team => team.teamId)]
  )
  if ((found.rowCount ?? 0) !== teams.length) {
    throw new UserRestorationError('invalid_input', 'a chosen team does not exist')
  }
}

type QualifyingRecord = {
  id: string
  invitationId: string
  actorControlAdminId: string
  reason: string
  retiredLifecycleVersion: string
}

/**
 * The bound values of a qualifying-restore predicate, each as SQL text (a
 * placeholder with its cast), never user input.
 */
type QualifyingRestoreBinds = { userId: string; lifecycleVersion: string; email: string }

/*
 * The qualifying-restore predicate (spec §5.6), defined once. It has three
 * parts, one per row, so the locked lookup can take the rows one at a time
 * in lock order while the unlocked lookups test all three at once. `alias`
 * is the table name or alias, never user input.
 */

/** The member: retired, at the bound version, with the bound address. */
function qualifyingUserSql(alias: string, binds: QualifyingRestoreBinds): string {
  return `${alias}.id = ${binds.userId}
        AND ${alias}.lifecycle_state = 'retired'
        AND ${alias}.lifecycle_version = ${binds.lifecycleVersion}
        AND lower(${alias}.email) = lower(${binds.email})`
}

/** The restore invitation: a pending, unexpired member invitation to the address. */
function qualifyingInvitationSql(
  alias: string,
  binds: Pick<QualifyingRestoreBinds, 'email'>
): string {
  return `${alias}.purpose = 'member_invitation'
        AND ${alias}.status = 'pending'
        AND ${alias}.expires_at > now()
        AND lower(${alias}.email) = lower(${binds.email})`
}

/**
 * The record: a pending invitation restore of the member, bound to the
 * version, confirmed by a Control admin who is still active. A disabled
 * admin's confirmation no longer restores. The admin row is read, not
 * locked: the replace-inviter hand-over locks the admin row before user
 * rows, the reverse of this lookup's order.
 */
function qualifyingRecordSql(
  alias: string,
  binds: Pick<QualifyingRestoreBinds, 'userId' | 'lifecycleVersion'>
): string {
  return `${alias}.target_user_id = ${binds.userId}
        AND ${alias}.via = 'invitation'
        AND ${alias}.status = 'pending'
        AND ${alias}.retired_lifecycle_version = ${binds.lifecycleVersion}
        AND EXISTS (
          SELECT 1
            FROM control_admin_users confirming_admin
           WHERE confirming_admin.id = ${alias}.actor_control_admin_id
             AND confirming_admin.status = 'active'
        )`
}

/**
 * The pending restore record that qualifies for this retired user and
 * invitation (spec §5.6), or null. The caller holds the user row lock. The
 * invitation is locked next and the record last, the order the invitation
 * acceptance paths take (user, then invitation).
 *
 * The record binds to `lifecycleVersion`: a record written for an earlier
 * removal never qualifies for a later one.
 */
async function lockQualifyingRecord(
  db: Pick<DbClient, 'query'>,
  input: {
    userId: string
    lifecycleVersion: string
    email: string
    invitationId: string
    recordId?: string
  }
): Promise<QualifyingRecord | null> {
  const userBinds = { userId: '$1::uuid', lifecycleVersion: '$2::bigint', email: '$3' }
  const user = await db.query(
    `SELECT 1
       FROM users
      WHERE ${qualifyingUserSql('users', userBinds)}`,
    [input.userId, input.lifecycleVersion, input.email]
  )
  if ((user.rowCount ?? 0) === 0) return null
  const invitation = await db.query(
    `SELECT id
       FROM invitations
      WHERE id = $1::uuid
        AND ${qualifyingInvitationSql('invitations', { email: '$2' })}
      FOR UPDATE`,
    [input.invitationId, input.email]
  )
  if ((invitation.rowCount ?? 0) === 0) return null
  const recordBinds = { userId: '$2::uuid', lifecycleVersion: '$3::bigint' }
  const record = await db.query(
    `SELECT id::text AS id,
            invitation_id::text AS invitation_id,
            actor_control_admin_id::text AS actor_control_admin_id,
            reason,
            retired_lifecycle_version
       FROM user_restoration_operations
      WHERE invitation_id = $1::uuid
        AND ${qualifyingRecordSql('user_restoration_operations', recordBinds)}
        AND ($4::uuid IS NULL OR id = $4::uuid)
      FOR UPDATE`,
    [input.invitationId, input.userId, input.lifecycleVersion, input.recordId ?? null]
  )
  const row = record.rows[0] as
    | {
        id: string
        invitation_id: string
        actor_control_admin_id: string
        reason: string
        retired_lifecycle_version: unknown
      }
    | undefined
  if (!row) return null
  return {
    id: row.id,
    invitationId: row.invitation_id,
    actorControlAdminId: row.actor_control_admin_id,
    reason: row.reason,
    retiredLifecycleVersion: storedVersion(row.retired_lifecycle_version),
  }
}

/** Runs inside the caller's transaction (spec §5.2). */
export async function restoreRemovedMember(
  db: DbClient,
  input: RestoreRemovedMemberInput
): Promise<RestoreRemovedMemberResult> {
  const request = normalizeRestoreInput(input)

  // 1. The user row, locked. A Control UI replay is answered before the
  // lifecycle checks: after the first restore the row is active.
  const user = await lockUser(db, request.userId)
  if (request.via === 'control_ui') {
    const replay = await findControlUiReplay(db, request)
    if (replay) return replay
  }
  if (user.lifecycleState !== 'retired') {
    throw new UserRestorationError('not_removed', 'user is not removed')
  }

  // 2. The binding to the retired version, and every refusal, before any write.
  let actorControlAdminId: string
  let reason: string
  let recordId: string
  let boundVersion: string
  let teams: RestoreTeam[]
  let invitationId: string | null = null
  if (request.via === 'control_ui') {
    if (request.lifecycleVersion !== user.lifecycleVersion) {
      throw new UserRestorationError(
        'restore_conflict',
        'the member changed since the restore was requested'
      )
    }
    await requireExistingTeams(db, request.teams)
    actorControlAdminId = request.controlAdminId
    reason = request.reason
    recordId = randomUUID()
    boundVersion = request.lifecycleVersion
    teams = request.teams
  } else {
    const record = await lockQualifyingRecord(db, {
      userId: request.userId,
      lifecycleVersion: user.lifecycleVersion,
      email: user.email,
      invitationId: request.invitationId,
      recordId: request.restoreOperationId,
    })
    if (!record) {
      throw new UserRestorationError(
        'restore_conflict',
        'the restore record no longer qualifies for this member'
      )
    }
    actorControlAdminId = record.actorControlAdminId
    reason = record.reason
    recordId = record.id
    // The record's own binding guards the users update below.
    boundVersion = record.retiredLifecycleVersion
    // The invitation's acceptance writes its teams in the same transaction.
    teams = []
    invitationId = record.invitationId
  }
  // users_lifecycle_state_check requires both on a retired row; fail closed
  // because the reset matches pending invitations by this address.
  if (!user.retirementOperationId || !user.email.trim()) {
    throw new UserRestorationError(
      'restore_conflict',
      'the removed member has no retirement operation or email'
    )
  }
  const retirementOperationId = user.retirementOperationId

  // 3-4. The reset, sparing only the restore invitation.
  await revokeMemberAccessInTransaction(db, {
    userId: request.userId,
    email: user.email,
    actor: { kind: 'control_admin', controlAdminId: actorControlAdminId },
    requestId: request.via === 'control_ui' ? request.requestId : null,
    ...(invitationId ? { keepInvitationId: invitationId } : {}),
  })

  // 5. The same row, active again, at a new generation and without a password.
  const restored = await db.query(
    `UPDATE users
        SET lifecycle_state = 'active',
            retired_at = NULL,
            retirement_reason = NULL,
            retired_by_type = NULL,
            retired_by_control_admin_id = NULL,
            retired_by_desktop_user_id = NULL,
            retirement_request_id = NULL,
            retirement_operation_id = NULL,
            lifecycle_version = lifecycle_version + 1,
            password_hash = NULL,
            updated_at = NOW()
      WHERE id = $1::uuid
        AND lifecycle_state = 'retired'
        AND lifecycle_version = $2::bigint
    RETURNING lifecycle_version`,
    [request.userId, boundVersion]
  )
  if ((restored.rowCount ?? 0) !== 1) {
    throw new UserRestorationError('restore_conflict', 'the member changed during the restore')
  }
  const restoredVersion = storedVersion(
    (restored.rows[0] as { lifecycle_version?: unknown } | undefined)?.lifecycle_version
  )

  // 6. Every v2 session. An admin restores someone else, so no actor context;
  // the new version makes the revocation assert, not bump, the generation.
  await revokeAllUserSessions(request.userId, 'member_restored', db, undefined, restoredVersion)

  // 7. The chosen teams, over the rows the reset marked deleted.
  if (teams.length > 0) {
    await db.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       SELECT chosen.team_id, $1::uuid, chosen.role, 'active'
         FROM unnest($2::uuid[], $3::text[]) AS chosen(team_id, role)
       ON CONFLICT (team_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, status = 'active', updated_at = NOW()`,
      [request.userId, teams.map(team => team.teamId), teams.map(team => team.role)]
    )
  }

  // 8. The record, completed.
  if (request.via === 'control_ui') {
    await db.query(
      `INSERT INTO user_restoration_operations (
         id, target_user_id, actor_control_admin_id, reason, via,
         retired_lifecycle_version, retirement_operation_id, teams, status,
         restored_lifecycle_version, idempotency_key_hash, request_fingerprint,
         request_id, completed_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, 'control_ui',
         $5::bigint, $6::uuid, $7::jsonb, 'completed',
         $8::bigint, $9, $10,
         $11, NOW()
       )`,
      [
        recordId,
        request.userId,
        actorControlAdminId,
        reason,
        boundVersion,
        retirementOperationId,
        JSON.stringify(teams),
        restoredVersion,
        request.idempotencyKeyHash,
        request.requestFingerprint,
        request.requestId,
      ]
    )
  } else {
    const completed = await db.query(
      `UPDATE user_restoration_operations
          SET status = 'completed',
              restored_lifecycle_version = $2::bigint,
              completed_at = NOW()
        WHERE id = $1::uuid
          AND status = 'pending'`,
      [recordId, restoredVersion]
    )
    if ((completed.rowCount ?? 0) !== 1) {
      throw new UserRestorationError(
        'restore_conflict',
        'the restore record changed during the restore'
      )
    }
  }

  const subject = { kind: 'user', id: request.userId } as const
  const changes: ControlApiPermissionChange[] = teams.map(team => ({
    action: 'grant',
    resourceClass: 'team_membership',
    resourceRef: `team_membership:${team.teamId}:role:${team.role}`,
    subject,
    teamId: team.teamId,
    status: 'membership_restored',
  }))
  changes.push({
    action: 'grant',
    resourceClass: 'user_account',
    resourceRef: `user_account:${request.userId}`,
    subject,
    status: 'restored',
    detailRef: [
      'event:member.restored',
      `via:${request.via}`,
      'actor_type:control_admin',
      `actor_control_admin_id:${actorControlAdminId}`,
      `retirement_operation_id:${retirementOperationId}`,
      invitationId ? `invitation_id:${invitationId}` : null,
      `reason:${reason}`,
    ]
      .filter(Boolean)
      .join(';'),
  })
  // The restore record id is the operation id: the reset appended its own
  // events under a fresh one, and event ids restart per operation.
  await appendControlApiPermissionEventsInTransaction(db, {
    operatorSub: actorControlAdminId,
    operatorKind: 'control_admin',
    operationId: recordId,
    requestId: request.via === 'control_ui' ? request.requestId : null,
    changes,
  })

  return {
    userId: request.userId,
    operationId: recordId,
    lifecycleVersion: Number(restoredVersion),
    replayed: false,
  }
}

/** Control UI entry: own transaction, idempotent (spec §5.2 "Idempotency"). */
export async function restoreRemovedMemberFromControlUi(
  input: Extract<RestoreRemovedMemberInput, { via: 'control_ui' }>
): Promise<RestoreRemovedMemberResult> {
  if (input?.via !== 'control_ui') {
    throw new UserRestorationError('invalid_input', 'restore route is not supported')
  }
  // Refuse malformed input before a connection is taken.
  normalizeRestoreInput(input)
  return withTransaction(db => restoreRemovedMember(db, input))
}

type QualifyingRestoreQuery = {
  userId: string
  lifecycleVersion: unknown
  email: string
}

function normalizeQualifyingQuery(input: QualifyingRestoreQuery) {
  return {
    userId: requireUuid(input.userId, 'userId'),
    lifecycleVersion: storedVersion(input.lifecycleVersion),
    email: String(input.email ?? ''),
  }
}

/**
 * The invitations of this member's qualifying restores (spec §5.6), read
 * without a lock, newest invitation first; with `invitationId`, only that
 * invitation's.
 */
async function unlockedQualifyingInvitations(
  db: Pick<DbClient, 'query'>,
  query: ReturnType<typeof normalizeQualifyingQuery>,
  invitationId: string | null
): Promise<string[]> {
  const binds = { userId: '$1::uuid', lifecycleVersion: '$2::bigint', email: '$3' }
  const result = await db.query(
    `SELECT r.invitation_id::text AS invitation_id
       FROM user_restoration_operations r
       JOIN users u ON u.id = r.target_user_id
       JOIN invitations i ON i.id = r.invitation_id
      WHERE ${qualifyingRecordSql('r', binds)}
        AND ($4::uuid IS NULL OR r.invitation_id = $4::uuid)
        AND ${qualifyingUserSql('u', binds)}
        AND ${qualifyingInvitationSql('i', binds)}
      ORDER BY i.created_at DESC, i.id DESC`,
    [query.userId, query.lifecycleVersion, query.email, invitationId]
  )
  return (result.rows as Array<{ invitation_id: string }>).map(row => row.invitation_id)
}

/**
 * Whether a pending restore of this removed member qualifies (spec §5.6),
 * read without a lock; with `invitationId`, a restore of that invitation. A
 * sign-in asks this first, so a refusal takes no invitation or record lock;
 * `findQualifyingRestore` and `findNewestQualifyingRestore` then decide the
 * same predicate under the locks.
 */
export async function hasPendingQualifyingRestore(
  db: Pick<DbClient, 'query'>,
  input: QualifyingRestoreQuery & { invitationId: string | null }
): Promise<boolean> {
  const query = normalizeQualifyingQuery(input)
  const invitationId =
    input.invitationId === null ? null : requireUuid(input.invitationId, 'invitationId')
  return (await unlockedQualifyingInvitations(db, query, invitationId)).length > 0
}

/**
 * A pending restore record that qualifies for this retired user and
 * invitation (spec §5.6), locked FOR UPDATE; null otherwise.
 *
 * Precondition: the caller already holds the `users` row lock (`FOR UPDATE`
 * or `FOR NO KEY UPDATE`) in the transaction of `db`. The user check here
 * reads the row without a lock, and the lock order user, then invitation,
 * then record depends on the caller having taken the user first.
 */
export async function findQualifyingRestore(
  db: Pick<DbClient, 'query'>,
  input: QualifyingRestoreQuery & { invitationId: string }
): Promise<{ id: string; invitationId: string } | null> {
  const query = normalizeQualifyingQuery(input)
  const record = await lockQualifyingRecord(db, {
    ...query,
    invitationId: requireUuid(input.invitationId, 'invitationId'),
  })
  return record ? { id: record.id, invitationId: record.invitationId } : null
}

/**
 * The newest qualifying restore of this retired user, any invitation, for a
 * plain sign-in (spec §5.6): the one whose invitation was created last.
 *
 * Precondition: as for `findQualifyingRestore`, the caller already holds the
 * `users` row lock in the transaction of `db`; each candidate's invitation
 * and record are locked after it.
 */
export async function findNewestQualifyingRestore(
  db: Pick<DbClient, 'query'>,
  input: QualifyingRestoreQuery
): Promise<{ id: string; invitationId: string } | null> {
  const query = normalizeQualifyingQuery(input)
  // Unlocked candidates, newest invitation first; each is then locked and
  // checked again in the invitation-then-record order.
  for (const invitationId of await unlockedQualifyingInvitations(db, query, null)) {
    const record = await lockQualifyingRecord(db, { ...query, invitationId })
    if (record) return { id: record.id, invitationId: record.invitationId }
  }
  return null
}

/**
 * SQL condition (spec §7, #1219): the accepted invitation `invitation` (a
 * table alias) of the user `userId` (a SQL expression) counts for the
 * password setup resend and its pending flag, and for login's membership heal
 * and invitation link, only if it was accepted after
 * the user's latest completed restore, or is that restore's own invitation,
 * accepted in the restore's transaction. With no completed restore every
 * accepted invitation counts; after one, an accepted invitation without an
 * `accepted_at` never does. Both arguments are SQL text, never user input.
 */
export function acceptedSinceLatestRestoreSql(invitation: string, userId: string): string {
  return `NOT EXISTS (
                   SELECT 1
                     FROM user_restoration_operations completed_restore
                    WHERE completed_restore.target_user_id = ${userId}
                      AND completed_restore.status = 'completed'
                      AND completed_restore.invitation_id IS DISTINCT FROM ${invitation}.id
                      AND (
                        ${invitation}.accepted_at IS NULL
                        OR completed_restore.completed_at >= ${invitation}.accepted_at
                      )
                 )`
}

/**
 * Inserts a pending invitation-restore record (spec §5.5); caller's transaction.
 *
 * The user row is read `FOR UPDATE`, so the version and retirement the record
 * binds to stay current until the caller commits: no retirement, restore or
 * other `lifecycle_version` write can land in between.
 */
export async function insertPendingInvitationRestore(
  db: Pick<DbClient, 'query'>,
  input: {
    controlAdminId: string
    userId: string
    reason: string
    invitationId: string
    teams: RestoreTeam[]
  }
): Promise<{ id: string }> {
  const controlAdminId = requireUuid(input.controlAdminId, 'controlAdminId')
  const userId = requireUuid(input.userId, 'userId')
  const reason = requireReason(input.reason)
  const invitationId = requireUuid(input.invitationId, 'invitationId')
  const teams = requireTeams(input.teams)
  const user = await lockUser(db, userId)
  if (user.lifecycleState !== 'retired') {
    throw new UserRestorationError('not_removed', 'user is not removed')
  }
  if (!user.retirementOperationId) {
    throw new UserRestorationError(
      'restore_conflict',
      'the removed member has no retirement operation'
    )
  }
  const inserted = await db.query(
    `INSERT INTO user_restoration_operations (
       target_user_id, actor_control_admin_id, reason, via, invitation_id,
       retired_lifecycle_version, retirement_operation_id, teams, status
     )
     VALUES ($1::uuid, $2::uuid, $3, 'invitation', $4::uuid, $5::bigint, $6::uuid, $7::jsonb, 'pending')
     RETURNING id::text AS id`,
    [
      userId,
      controlAdminId,
      reason,
      invitationId,
      user.lifecycleVersion,
      user.retirementOperationId,
      JSON.stringify(teams),
    ]
  )
  const id = (inserted.rows[0] as { id?: string } | undefined)?.id
  if (!id) throw new Error('restore record insert did not return a row')
  return { id }
}

type RemovedMemberRow = {
  id: string
  email: string
  name: string | null
  display_name: string | null
  retired_at: Date | string
  retired_by_type: string
  lifecycle_version: unknown
  previous_teams: unknown
}

/** users_lifecycle_state_check allows only these two on a retired row. */
function removedByType(value: string): RemovedMember['removedByType'] {
  if (value === 'control_admin' || value === 'platform_user') return value
  throw new Error(`unexpected users.retired_by_type: ${value}`)
}

/** team_members.role is CHECKed to the three team roles. */
function previousTeamRole(value: unknown): TeamRole {
  const role = normalizeTeamRoleInput(value)
  if (!role) throw new Error(`unexpected team_members.role: ${String(value)}`)
  return role
}

/**
 * Removed members for Control UI (spec §5.4 GET): retired users, newest
 * removal first, at most 100, searched like the user list.
 *
 * Previous teams are the memberships the removal reset (`deleted` with
 * `updated_at = retired_at`: both are written in the removal transaction) or,
 * for a member removed before removal reset access, the rows still `active`.
 * A membership removed earlier, and a team that no longer exists, are left
 * out.
 */
export async function listRemovedMembers(q: string): Promise<RemovedMember[]> {
  const query = String(q ?? '').trim()
  const result = await pool.query(
    `SELECT u.id::text AS id,
            u.email,
            u.name,
            p.display_name,
            u.retired_at,
            u.retired_by_type,
            u.lifecycle_version,
            COALESCE((
              SELECT jsonb_agg(
                       jsonb_build_object('teamId', t.id::text, 'teamName', t.name, 'role', tm.role)
                       ORDER BY t.name, t.id
                     )
                FROM team_members tm
                JOIN teams t ON t.id = tm.team_id
               WHERE tm.user_id = u.id
                 AND (
                   (tm.status = 'deleted' AND tm.updated_at = u.retired_at)
                   OR tm.status = 'active'
                 )
            ), '[]'::jsonb) AS previous_teams
       FROM users u
  LEFT JOIN profiles p ON p.user_id = u.id
      WHERE u.lifecycle_state = 'retired'
        AND (
          $1 = ''
          OR u.email ILIKE $2
          OR COALESCE(u.name, '') ILIKE $2
          OR COALESCE(p.display_name, '') ILIKE $2
          OR u.id::text = $1
        )
   ORDER BY u.retired_at DESC, u.id
      LIMIT 100`,
    [query, `%${query}%`]
  )
  return (result.rows as RemovedMemberRow[]).map(row => {
    // COALESCE makes the column a JSON array on every row.
    if (!Array.isArray(row.previous_teams)) {
      throw new Error('removed member previous teams are not an array')
    }
    return {
      id: row.id,
      email: row.email,
      name: row.name ?? null,
      displayName: row.display_name ?? null,
      removedAt: new Date(row.retired_at).toISOString(),
      removedByType: removedByType(row.retired_by_type),
      lifecycleVersion: Number(storedVersion(row.lifecycle_version)),
      previousTeams: row.previous_teams.map(team => {
        const value = team as { teamId: string; teamName: string; role: unknown }
        return {
          teamId: value.teamId,
          teamName: value.teamName,
          role: previousTeamRole(value.role),
        }
      }),
    }
  })
}
