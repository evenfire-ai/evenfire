import { type DbClient, pool } from '../../db.js'
import { actingMember } from '../identity/adminActor.js'
import {
  lockUserIdByBindingKey,
  lowercasesToAnotherMailbox,
} from '../identity/canonicalConstraints.js'
import {
  type OpenChannelAgentsInput,
  grantOpenChannelAgentsToNewUser,
} from './newUserChannelGrants.js'
import { type InviteRole, normalizeTeamRoleInput } from './types.js'

export const INVITATION_TTL_HOURS = 7 * 24
const PASSWORD_RESET_INVITATION_TTL_HOURS = 48

export type InvitationRow = {
  id: string
  team_id: string | null
  invitee_name: string | null
  email: string
  role: InviteRole
  token: string
  status: string
  purpose: InvitationPurpose
  created_at: Date
  expires_at: Date
  accepted_at: Date | null
  accepted_user_id: string | null
  team_name: string | null
}

export type InvitationPurpose = 'member_invitation' | 'password_reset' | 'admin_desktop_access'

export type InvitationTeamAssignment = {
  teamId: string
  role: InviteRole
}

export type InvitationTeamRow = {
  team_id: string
  team_name: string
  role: InviteRole
}

export type InvitationUserRow = {
  id: string
  email: string
  name: string | null
  picture: string | null
  password_hash: string | null
  lifecycle_state?: 'active' | 'retired' | string | null
  lifecycle_version?: number | string | null
}

export type InvitationWithTeams = {
  invitation: InvitationRow
  teams: InvitationTeamRow[]
}

export type InvitationForTeamsInput = {
  inviteeName: string
  email: string
  teamAssignments?: readonly InvitationTeamAssignment[]
  purpose?: InvitationPurpose
  fallbackRole?: InviteRole
}

export function normalizeInvitationPurpose(purpose?: InvitationPurpose): InvitationPurpose {
  if (purpose === 'password_reset') return 'password_reset'
  if (purpose === 'admin_desktop_access') return 'admin_desktop_access'
  return 'member_invitation'
}

export async function getInvitationRecordByToken(
  db: Pick<DbClient, 'query'>,
  token: string,
  options: { lock?: boolean } = {}
): Promise<InvitationRow | null> {
  const result = await db.query(
    `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose, i.created_at, i.expires_at, i.accepted_at,
            i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE i.token = $1
      LIMIT 1
      ${options.lock ? 'FOR UPDATE OF i' : ''}`,
    [token]
  )
  return (result.rows[0] as InvitationRow | undefined) || null
}

export async function getInvitationRecordByTokenOrId(
  db: Pick<DbClient, 'query'>,
  token: string,
  invitationId: string,
  options: { lock?: boolean } = {}
): Promise<InvitationRow | null> {
  const normalizedToken = token.trim()
  const normalizedInvitationId = invitationId.trim()
  if (!normalizedToken && !normalizedInvitationId) {
    return null
  }

  const result = await db.query(
    `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose, i.created_at, i.expires_at, i.accepted_at,
            i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE ($1 <> '' AND $2 = '' AND i.token = $1)
         OR ($1 = '' AND $2 <> '' AND i.id::text = $2)
         OR ($1 <> '' AND $2 <> '' AND i.token = $1 AND i.id::text = $2)
      ORDER BY i.created_at DESC
      LIMIT 1
      ${options.lock ? 'FOR UPDATE OF i' : ''}`,
    [normalizedToken, normalizedInvitationId]
  )

  return (result.rows[0] as InvitationRow | undefined) || null
}

export async function getInvitationRecordById(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  options: { lock?: boolean } = {}
): Promise<InvitationRow | null> {
  return (await invitationById<InvitationRow>(db, invitationId, '', options)) ?? null
}

async function invitationById<Row>(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  moreColumns: string,
  options: { lock?: boolean }
): Promise<Row | undefined> {
  const normalizedInvitationId = invitationId.trim()
  if (!normalizedInvitationId) return undefined

  const result = await db.query(
    `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose, i.created_at, i.expires_at, i.accepted_at,
            i.accepted_user_id,
            t.name AS team_name${moreColumns}
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE i.id::text = $1
      LIMIT 1
      ${options.lock ? 'FOR UPDATE OF i' : ''}`,
    [normalizedInvitationId]
  )
  return result.rows[0] as Row | undefined
}

/**
 * Whom a password reset is for, and the state of their account that it is for. The
 * database raises the generations when the password, the address, the rights or the
 * state of the account change, so a reset from before such a change can be told from
 * one of now. Both are decimal text: a number loses digits above 2^53.
 */
export type PasswordResetSubject = {
  userId: string
  passwordGeneration: string
  adminGeneration: string
}

/** Kept apart from the invitation, whose columns go to clients. */
export type PasswordResetRecord = {
  invitation: InvitationRow
  /** Null for a reset that names nobody, as those of the old accounts. */
  subject: PasswordResetSubject | null
  /** The database has recorded unified accounts, or has lost its record. */
  notRecordedAsLegacy: boolean
}

export async function getPasswordResetById(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  options: { lock?: boolean } = {}
): Promise<PasswordResetRecord | null> {
  const row = await invitationById<
    InvitationRow & {
      subject_user_id?: string | null
      subject_password_generation?: string | null
      subject_admin_generation?: string | null
      not_recorded_as_legacy?: boolean
    }
  >(
    db,
    invitationId,
    `,
            i.subject_user_id::text AS subject_user_id,
            i.subject_password_generation::text AS subject_password_generation,
            i.subject_admin_generation::text AS subject_admin_generation,
            (SELECT mode FROM identity_authority) IS DISTINCT FROM 'legacy'
              AS not_recorded_as_legacy`,
    options
  )
  if (!row) return null
  const {
    subject_user_id: userId,
    subject_password_generation: passwordGeneration,
    subject_admin_generation: adminGeneration,
    not_recorded_as_legacy: notRecordedAsLegacy = false,
    ...invitation
  } = row
  // A constraint of the table keeps the three together.
  const subject =
    userId && passwordGeneration && adminGeneration
      ? { userId, passwordGeneration, adminGeneration }
      : null
  return { invitation, subject, notRecordedAsLegacy }
}

/** What a reset for this account stores now, or null when it is not active. */
export async function passwordResetSubjectOf(
  db: Pick<DbClient, 'query'>,
  userId: string,
  options: { lock?: boolean } = {}
): Promise<PasswordResetSubject | null> {
  const result = await db.query(
    `SELECT id::text AS "userId",
            password_auth_generation::text AS "passwordGeneration",
            admin_authority_generation::text AS "adminGeneration"
       FROM users
      WHERE id = $1
        AND lifecycle_state = 'active'
      ${options.lock ? 'FOR NO KEY UPDATE' : ''}`,
    [userId]
  )
  return (result.rows[0] as PasswordResetSubject | undefined) ?? null
}

/** Whether the reset is still for this account in this state. */
export const isPasswordResetFor = (
  subject: PasswordResetSubject | null,
  account: PasswordResetSubject | null
): boolean =>
  subject !== null &&
  account !== null &&
  subject.userId === account.userId &&
  subject.passwordGeneration === account.passwordGeneration &&
  subject.adminGeneration === account.adminGeneration

export async function lockPasswordResetUser(
  db: Pick<DbClient, 'query'>,
  email: string
): Promise<InvitationUserRow | null> {
  const result = await db.query(
    `SELECT id, email, name, picture, password_hash, lifecycle_state, lifecycle_version
       FROM users
      WHERE email = $1
      LIMIT 1
      FOR NO KEY UPDATE`,
    [email]
  )
  return (result.rows[0] as InvitationUserRow | undefined) ?? null
}

/**
 * Locks the authoritative user row inside the transaction that is about to
 * write the password. A passwordless invited user is represented by
 * `users.password_hash IS NULL`: the column is nullable and
 * `ensureInvitationUser` inserts only email and name.
 */
export async function lockInvitationUserForPasswordSetup(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<InvitationUserRow | null> {
  const result = await db.query(
    `SELECT id, email, name, picture, password_hash, lifecycle_state, lifecycle_version
       FROM users
      WHERE id = $1
      LIMIT 1
      FOR NO KEY UPDATE`,
    [userId]
  )
  return (result.rows[0] as InvitationUserRow | undefined) ?? null
}

/**
 * The account of an address, locked: the one with exactly this address, or else
 * the one that the unique key of unified accounts gives it to.
 */
async function lockInvitationUserByEmail(
  db: Pick<DbClient, 'query'>,
  email: string
): Promise<InvitationUserRow | null> {
  const exact = await db.query(
    `SELECT id, email, name, picture, password_hash, lifecycle_state, lifecycle_version
       FROM users
      WHERE email = $1
      LIMIT 1
      FOR NO KEY UPDATE`,
    [email]
  )
  if (exact.rows[0]) return exact.rows[0] as InvitationUserRow
  const userId = await lockUserIdByBindingKey(db, email)
  return userId === undefined ? null : lockInvitationUserForPasswordSetup(db, userId)
}

/**
 * SQL condition: `invitation` (an `invitations` alias) is an accepted one and
 * `account` (a `users` alias) is the account that accepted it. The address does
 * not count. Every acceptance records its account, and the deletion of the
 * account empties the column, so an accepted invitation that names no account
 * belongs to nobody. It tells that an account without a password can still be
 * sent a password setup.
 */
export function acceptedInvitationOfAccountSql(invitation: string, account: string): string {
  return `(
    ${invitation}.status = 'accepted'
    AND ${invitation}.accepted_user_id = ${account}.id
  )`
}

/**
 * Returns the invitation user for `email`, locked for the rest of the
 * caller's transaction, and makes sure it has a profile row.
 *
 * The existing user is read `FOR NO KEY UPDATE`; a user this call inserts is
 * already held by the inserting transaction. The profile insert therefore runs
 * with the user lock held, in the same users -> profiles order as
 * `provisionMemberFromAdmin`. The reverse order deadlocks: provisioning holds
 * the user row lock and its `INSERT INTO profiles ... ON CONFLICT (user_id)`
 * waits on this transaction's uncommitted `profiles(user_id)` key, while this
 * transaction waits on the user row lock that provisioning holds. The profile
 * insert's foreign-key KEY SHARE lock on the user is not the conflict: it does
 * not conflict with the NO KEY UPDATE lock that provisioning takes.
 *
 * A user this call inserts also gets the agents of the channels open to
 * everyone, so a caller that rolls the insert back rolls those grants back too.
 */
export async function ensureInvitationUser(
  db: Pick<DbClient, 'query'>,
  openChannelAgents: OpenChannelAgentsInput,
  email: string,
  inviteeName: string | null
): Promise<InvitationUserRow> {
  const normalizedEmail = email.trim().toLowerCase()
  const normalizedInviteeName = String(inviteeName || '').trim() || null
  if (await lowercasesToAnotherMailbox(db, email)) {
    throw new Error('Failed to resolve invitation user')
  }

  // Before the insert, and not only after a conflict: the password trigger of
  // `users` runs first, and would end a lock after failed sign-ins.
  let user = await lockInvitationUserByEmail(db, normalizedEmail)
  let created = false
  if (!user) {
    const inserted = await db.query(
      `INSERT INTO users(email, name)
       VALUES($1, $2)
       ON CONFLICT DO NOTHING
       RETURNING id, email, name, picture, password_hash, lifecycle_state, lifecycle_version`,
      [normalizedEmail, normalizedInviteeName]
    )
    user = (inserted.rows[0] as InvitationUserRow | undefined) || null
    created = user !== null
    // A parallel transaction created the account first. A conflict on another
    // key of `users` ends here too, and one with the account of another mailbox:
    // then nobody has the address.
    if (!user) user = await lockInvitationUserByEmail(db, normalizedEmail)
  }
  if (!user) throw new Error('Failed to resolve invitation user')

  await db.query(
    `INSERT INTO profiles(user_id, display_name)
     VALUES($1, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [user.id, user.name || null]
  )
  if (created) {
    await grantOpenChannelAgentsToNewUser({
      db,
      userId: user.id,
      operatorSub: actingMember(user.id),
      openChannelAgents,
    })
  }

  return user
}

export function invitationUserIsRetired(user: InvitationUserRow): boolean {
  return user.lifecycle_state === 'retired'
}

export function normalizeInvitationTeamAssignments(
  assignments: readonly InvitationTeamAssignment[] | null | undefined
): InvitationTeamAssignment[] {
  const byTeamId = new Map<string, InviteRole>()
  for (const assignment of assignments || []) {
    const teamId = String(assignment?.teamId || '').trim()
    const role = normalizeTeamRoleInput(assignment?.role)
    if (!teamId || !role) continue
    byTeamId.set(teamId, role)
  }
  return Array.from(byTeamId.entries()).map(([teamId, role]) => ({ teamId, role }))
}

export async function loadInvitationTeams(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  fallback?: Pick<InvitationRow, 'team_id' | 'team_name' | 'role'>
): Promise<InvitationTeamRow[]> {
  const result = await db.query(
    `SELECT it.team_id, t.name AS team_name, it.role
       FROM invitation_teams it
       JOIN teams t ON t.id = it.team_id
      WHERE it.invitation_id = $1
      ORDER BY CASE WHEN it.team_id = $2::uuid THEN 0 ELSE 1 END, t.name ASC`,
    [invitationId, fallback?.team_id || null]
  )
  const rows = result.rows as InvitationTeamRow[]
  if (rows.length > 0) return rows
  if (fallback?.team_id) {
    return [
      {
        team_id: fallback.team_id,
        team_name: fallback.team_name || 'Team',
        role: fallback.role,
      },
    ]
  }
  return []
}

export async function insertInvitationTeams(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  assignments: readonly InvitationTeamAssignment[]
): Promise<void> {
  if (assignments.length === 0) return
  await db.query(
    `INSERT INTO invitation_teams(invitation_id, team_id, role)
     SELECT $1::uuid, item.team_id::uuid, item.role
       FROM jsonb_to_recordset($2::jsonb) AS item(team_id text, role text)
     ON CONFLICT (invitation_id, team_id)
     DO UPDATE SET role = EXCLUDED.role`,
    [
      invitationId,
      JSON.stringify(assignments.map(item => ({ team_id: item.teamId, role: item.role }))),
    ]
  )
}

export function invitationResponse(
  invitation: InvitationRow,
  user: InvitationUserRow | null,
  teams: InvitationTeamRow[] = []
): {
  id: string
  teamId: string | null
  teamName: string | null
  teams: Array<{ id: string; name: string; role: InviteRole }>
  email: string
  role: InviteRole
  purpose: InvitationPurpose
  status: string
  expiresAt: string
  acceptedAt: string | null
  userId: string | null
  passwordPending: boolean
  authGeneration: number | null
  lifecycleState: string | null
} {
  const primaryTeam = teams[0] || null
  return {
    id: invitation.id,
    teamId: primaryTeam?.team_id || invitation.team_id,
    teamName: primaryTeam?.team_name || invitation.team_name,
    teams: teams.map(team => ({
      id: team.team_id,
      name: team.team_name,
      role: team.role,
    })),
    email: invitation.email,
    role: primaryTeam?.role || invitation.role,
    purpose: invitation.purpose,
    status: invitation.status,
    expiresAt: invitation.expires_at.toISOString(),
    acceptedAt: invitation.accepted_at ? invitation.accepted_at.toISOString() : null,
    userId: invitation.accepted_user_id || user?.id || null,
    passwordPending: !user?.password_hash,
    authGeneration:
      user?.lifecycle_version === undefined || user.lifecycle_version === null
        ? null
        : Number(user.lifecycle_version),
    lifecycleState: user?.lifecycle_state ?? null,
  }
}

export async function insertInvitationForTeams(
  db: Pick<DbClient, 'query'>,
  input: InvitationForTeamsInput & { status: 'draft' | 'pending'; subject?: PasswordResetSubject }
): Promise<InvitationWithTeams> {
  const { subject } = input
  const normalizedAssignments = normalizeInvitationTeamAssignments(input.teamAssignments)
  const primaryAssignment = normalizedAssignments[0] || null
  const fallbackRole =
    normalizeTeamRoleInput(input.fallbackRole) || primaryAssignment?.role || 'member'
  const purpose = normalizeInvitationPurpose(input.purpose)
  const ttlHours =
    purpose === 'password_reset' ? PASSWORD_RESET_INVITATION_TTL_HOURS : INVITATION_TTL_HOURS
  const invited = await db.query(
    `WITH inserted AS (
       INSERT INTO invitations(team_id, invitee_name, email, role, token, status, purpose, expires_at${
         subject ? ', subject_user_id, subject_password_generation, subject_admin_generation' : ''
       })
       VALUES($1, $2, $3, $4, gen_random_uuid()::text, $5, $6, NOW() + ($7::text || ' hours')::interval${
         subject ? ', $8, $9, $10' : ''
       })
       RETURNING id, team_id, invitee_name, email, role, token, status, purpose, created_at, expires_at, accepted_at, accepted_user_id
     )
     SELECT inserted.id,
            inserted.team_id,
            inserted.invitee_name,
            inserted.email,
            inserted.role,
            inserted.token,
            inserted.status,
            inserted.purpose,
            inserted.created_at,
            inserted.expires_at,
            inserted.accepted_at,
            inserted.accepted_user_id,
            t.name AS team_name
       FROM inserted
  LEFT JOIN teams t ON t.id = inserted.team_id`,
    [
      primaryAssignment?.teamId || null,
      input.inviteeName.trim(),
      input.email.trim().toLowerCase(),
      primaryAssignment?.role || fallbackRole,
      input.status,
      purpose,
      String(ttlHours),
      ...(subject ? [subject.userId, subject.passwordGeneration, subject.adminGeneration] : []),
    ]
  )
  const invitation = invited.rows[0] as InvitationRow
  await insertInvitationTeams(db, invitation.id, normalizedAssignments)
  return {
    invitation,
    teams: await loadInvitationTeams(db, invitation.id, invitation),
  }
}

export function invitationForTeamsResponse(invitation: InvitationRow, teams: InvitationTeamRow[]) {
  return {
    ...invitation,
    teams: teams.map(team => ({
      id: team.team_id,
      name: team.team_name,
      role: team.role,
    })),
  }
}

const DRAFT_INVITATION_CLEANUP_HOURS = 24

export async function cleanupStaleDraftInvitations(): Promise<void> {
  await pool.query(
    `DELETE FROM invitations
      WHERE status = 'draft'
        AND created_at < NOW() - ($1::text || ' hours')::interval`,
    [String(DRAFT_INVITATION_CLEANUP_HOURS)]
  )
}

export type GenericInvitationPurpose = Exclude<InvitationPurpose, 'password_reset'>
export type GenericInvitationForTeamsInput = Omit<InvitationForTeamsInput, 'purpose'> & {
  purpose?: GenericInvitationPurpose
}

export async function activateDraftInvitation(
  db: Pick<DbClient, 'query'>,
  invitationId: string
): Promise<InvitationRow | undefined> {
  const activated = await db.query(
    `UPDATE invitations
        SET status = 'pending'
      WHERE id = $1
        AND status = 'draft'
      RETURNING id, team_id, invitee_name, email, role, token, status, purpose, created_at, expires_at, accepted_at, accepted_user_id`,
    [invitationId]
  )
  return activated.rows[0] as InvitationRow | undefined
}
