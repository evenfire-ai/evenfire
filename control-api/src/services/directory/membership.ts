import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../../db.js'
import { hasUnifiedAccounts, sameBindingKey, storedAddressOf } from '../identity/accountBinding.js'
import type { ActingAdmin } from '../identity/adminActor.js'
import type { EffectCheck } from '../identity/adminEffect.js'
import { cachedIdentityFloor } from '../identity/authorityMode.js'
import { currentAuthority } from '../identity/currentAuthority.js'
import { readPerson } from '../identity/designationRules.js'
import { IdentityBusyError, busyAfterLockWait, lockPrincipals } from '../identity/principalLocks.js'
import { registerAndSendInvitation } from '../invitationFlowRegistrationService.js'
import { appendControlApiPermissionEventsInTransaction } from '../tracing/controlApiPermissionEvents.js'
import {
  type InvitationForTeamsInput,
  type InvitationPurpose,
  type InvitationRow,
  type InvitationTeamAssignment,
  type InvitationTeamRow,
  type InvitationUserRow,
  type InvitationWithTeams,
  acceptedInvitationOfAccountSql,
  activateDraftInvitation,
  cleanupStaleDraftInvitations,
  ensureInvitationUser,
  getInvitationRecordById,
  getInvitationRecordByToken,
  getInvitationRecordByTokenOrId,
  insertInvitationForTeams,
  invitationForTeamsResponse,
  invitationResponse,
  loadInvitationTeams,
  normalizeInvitationPurpose,
  normalizeInvitationTeamAssignments,
  passwordResetSubjectOf,
} from './invitationStore.js'
import { hasOidcLink } from './login.js'
import { lockMemberAccessWriters } from './memberAccessEnd.js'
import { MemberRemovalBusyError, removalError, removalLocks } from './memberRemovalBusy.js'
import type { OpenChannelAgents, OpenChannelAgentsInput } from './newUserChannelGrants.js'
import { sendResetInvitation } from './passwordResetInvitations.js'
import { isProtectedAdministrator } from './teamInvitationLimit.js'
import type { InviteRole, TeamRole } from './types.js'
import {
  normalizeChannels,
  normalizeTeamRoleInput,
  roleCanDeleteMembers,
  roleCanInviteMembers,
} from './types.js'
import {
  DesktopUserRetirementError,
  logRetirement,
  readRetirementReceipt,
  retireDesktopUser,
} from './users.js'

export {
  setInvitationPasswordForEmail,
  setInvitationPasswordForUser,
  updateUserPassword,
} from './memberPassword.js'
export { withPasswordWorkLease as withMemberPasswordWorkLease } from '../auth/passwordWorkOwnership.js'
export type { MemberPasswordWorkLease } from '../auth/passwordWorkOwnership.js'
export { requestProfilePasswordReset } from './passwordResetInvitations.js'

export { INVITATION_TTL_HOURS } from './invitationStore.js'
export type { InvitationPurpose, InvitationTeamAssignment } from './invitationStore.js'

const DRAFT_INVITATION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const USER_LOCK_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
let draftInvitationCleanupTimer: ReturnType<typeof setInterval> | null = null

export function startDraftInvitationCleanup(intervalMs = DRAFT_INVITATION_CLEANUP_INTERVAL_MS) {
  if (draftInvitationCleanupTimer) return
  cleanupStaleDraftInvitations().catch(() => undefined)
  draftInvitationCleanupTimer = setInterval(() => {
    cleanupStaleDraftInvitations().catch(() => undefined)
  }, intervalMs)
  draftInvitationCleanupTimer.unref?.()
}

export function stopDraftInvitationCleanup() {
  if (!draftInvitationCleanupTimer) return
  clearInterval(draftInvitationCleanupTimer)
  draftInvitationCleanupTimer = null
}

async function loadInvitationTeamsByInvitationIds(
  db: Pick<DbClient, 'query'>,
  invitationIds: readonly string[],
  managerUserId?: string
): Promise<Map<string, InvitationTeamRow[]>> {
  const byInvitationId = new Map<string, InvitationTeamRow[]>()
  if (invitationIds.length === 0) return byInvitationId

  const result = await db.query(
    `SELECT it.invitation_id, it.team_id, t.name AS team_name, it.role
       FROM invitation_teams it
       JOIN teams t ON t.id = it.team_id
  LEFT JOIN team_members manager
         ON manager.team_id = it.team_id
        AND manager.user_id::text = $2
        AND manager.status = 'active'
        AND manager.role IN ('admin', 'inviter')
      WHERE it.invitation_id = ANY($1::uuid[])
        AND ($2 = '' OR manager.user_id IS NOT NULL)
      ORDER BY it.invitation_id ASC, t.name ASC`,
    [invitationIds, managerUserId?.trim() || '']
  )
  for (const row of result.rows as Array<InvitationTeamRow & { invitation_id: string }>) {
    const rows = byInvitationId.get(row.invitation_id) || []
    rows.push({
      team_id: row.team_id,
      team_name: row.team_name,
      role: row.role,
    })
    byInvitationId.set(row.invitation_id, rows)
  }
  return byInvitationId
}

async function invitationListResponse(
  rows: Array<InvitationRow & { assignment_count?: unknown }>,
  managerUserId?: string
) {
  const teamsByInvitationId = await loadInvitationTeamsByInvitationIds(
    pool,
    rows.map(row => row.id),
    managerUserId
  )
  return rows.map(row => {
    const { token: _secretCapability, ...safeInvitation } = row
    const managerSafeInvitation = managerUserId
      ? (() => {
          const {
            team_id: _hiddenPrimaryTeamId,
            team_name: _hiddenPrimaryTeamName,
            role: _hiddenPrimaryRole,
            assignment_count: _internalAssignmentCount,
            ...safeManagerFields
          } = safeInvitation
          return safeManagerFields
        })()
      : safeInvitation
    return {
      ...managerSafeInvitation,
      teams: (teamsByInvitationId.get(row.id) || []).map(team => ({
        id: team.team_id,
        name: team.team_name,
        role: team.role,
      })),
    }
  })
}

/**
 * How an acceptance writes the invitation's team memberships.
 * - `upsert`: the invitee accepted this invitation themselves (invitation link,
 *   password login), or an OIDC sign-in created the account in this same
 *   transaction, so it has no earlier memberships to protect. The invited role
 *   replaces an existing one and a removed membership becomes active again.
 * - `insert_only`: OIDC sign-in of an EXISTING account, which applies the
 *   invitation without the invitee choosing it. A membership is added only for
 *   a team where the user has no team_members row in any status; an existing
 *   row, including a removed one, is never changed, so an invitation can
 *   neither demote nor restore a member. The acceptance reports a team that
 *   kept its row as `existing_membership`.
 */
export type InvitationMembershipWrite = 'upsert' | 'insert_only'

/**
 * What acceptPendingMembershipInvitation did.
 * - `accepted`: the invitation was consumed and its memberships written.
 * - `not_pending`: no pending row matched; nothing was written.
 * - `existing_membership` (`insert_only` only): the invitation was consumed and
 *   the new teams were added, but at least one of its teams already had a
 *   team_members row, which was left as it was. A caller that must not accept
 *   such an invitation rolls back to a savepoint taken before the call.
 */
export type PendingInvitationAcceptance = 'accepted' | 'not_pending' | 'existing_membership'

/**
 * Writes the invitation's team memberships and returns how many of its teams
 * kept an existing team_members row unchanged: none for `upsert`, which writes
 * every team; for `insert_only`, every team the insert skipped.
 */
async function applyInvitationMemberships(
  db: Pick<DbClient, 'query'>,
  invitation: InvitationRow,
  userId: string,
  write: InvitationMembershipWrite
): Promise<number> {
  const teams = await loadInvitationTeams(db, invitation.id, invitation)
  if (teams.length === 0) return 0

  const values = [
    JSON.stringify(teams.map(team => ({ team_id: team.team_id, role: team.role }))),
    userId,
  ]
  if (write === 'insert_only') {
    // Counted from the rows this insert wrote, not from an earlier read, so a
    // row that a concurrent transaction committed first also counts as kept.
    const inserted = await db.query(
      `INSERT INTO team_members(team_id, user_id, role, status)
       SELECT item.team_id::uuid, $2::uuid, item.role, 'active'
         FROM jsonb_to_recordset($1::jsonb) AS item(team_id text, role text)
       ON CONFLICT (team_id, user_id) DO NOTHING
       RETURNING team_id`,
      values
    )
    return teams.length - (inserted.rowCount ?? 0)
  }
  await db.query(
    `INSERT INTO team_members(team_id, user_id, role, status)
     SELECT item.team_id::uuid, $2::uuid, item.role, 'active'
       FROM jsonb_to_recordset($1::jsonb) AS item(team_id text, role text)
     ON CONFLICT (team_id, user_id)
     DO UPDATE SET role = EXCLUDED.role, status = 'active', updated_at = NOW()`,
    values
  )
  return 0
}

/**
 * The single-use transition of a pending invitation. Its predicates are the
 * last guard against consuming a revoked, expired or password-reset row, so
 * they hold even when a caller skipped its own refusals. The memberships are
 * written as `membershipWrite` says, `upsert` unless the caller asks otherwise.
 */
export async function acceptPendingMembershipInvitation(
  db: Pick<DbClient, 'query'>,
  invitation: InvitationRow,
  userId: string,
  options: Readonly<{ membershipWrite?: InvitationMembershipWrite }> = {}
): Promise<PendingInvitationAcceptance> {
  const consumed = await db.query(
    `UPDATE invitations
        SET status = 'accepted',
            accepted_at = NOW(),
            accepted_user_id = $2
      WHERE id = $1
        AND status = 'pending'
        AND purpose <> 'password_reset'
        AND expires_at > NOW()
  RETURNING id`,
    [invitation.id, userId]
  )
  if ((consumed.rowCount ?? 0) === 0) return 'not_pending'
  const kept = await applyInvitationMemberships(
    db,
    invitation,
    userId,
    options.membershipWrite ?? 'upsert'
  )
  return kept === 0 ? 'accepted' : 'existing_membership'
}

/**
 * Applies an invitation acceptance after the caller locked the invitation row.
 *
 * Pending invitations take the single-use transition. An already accepted
 * invitation owned by the same user is replayed without any invitation or
 * membership write, so a retried acceptance cannot create a second membership
 * or move the acceptance timestamp. The replay is signalled to the caller
 * because a replayed acceptance must not issue a user session: only the
 * transaction that consumed a pending invitation proves the capability. A
 * different user never inherits an accepted invitation, and one that names no
 * account is not replayed for anybody.
 */
async function applyInvitationAcceptance(
  db: Pick<DbClient, 'query'>,
  invitation: InvitationRow,
  userId: string
): Promise<{ error: 'forbidden' } | { error: 'not_pending' } | { replay: true } | null> {
  if (invitation.status === 'accepted') {
    if (!invitation.accepted_user_id) return { error: 'not_pending' as const }
    if (invitation.accepted_user_id !== userId) return { error: 'forbidden' as const }
    return { replay: true as const }
  }
  // An upsert acceptance is either accepted or not pending.
  if ((await acceptPendingMembershipInvitation(db, invitation, userId)) !== 'accepted') {
    return { error: 'not_pending' as const }
  }
  return null
}

export async function findMembership(userId: string, teamId: string) {
  const result = await pool.query(
    `SELECT tm.team_id, tm.role, t.name AS team_name
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
       JOIN users u ON u.id = tm.user_id
      WHERE tm.user_id = $1
        AND tm.team_id = $2
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
      LIMIT 1`,
    [userId, teamId]
  )
  return (
    (result.rows[0] as { team_id: string; role: TeamRole; team_name: string } | undefined) || null
  )
}

/**
 * What somebody learns about themselves. `isAdministrator` is only there when it is true,
 * and only here: no list and no answer about other people contains it. Profile UI hides the
 * administration of teams by it. That is no protection: the role in a team still counts here.
 */
export async function getMe(userId: string, teamId: string) {
  const result = await pool.query(
    `SELECT u.id, u.email, u.name, u.picture,
            tm.role, t.id AS team_id, t.name AS team_name,
            p.display_name, p.channels
       FROM users u
  LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.team_id::text = $2 AND tm.status = 'active'
  LEFT JOIN teams t ON t.id = tm.team_id
  LEFT JOIN profiles p ON p.user_id = u.id
      WHERE u.id = $1
        AND u.lifecycle_state = 'active'
      LIMIT 1`,
    [userId, teamId]
  )

  const row = result.rows[0] as
    | {
        id: string
        email: string
        name: string | null
        picture: string | null
        role: TeamRole | null
        team_id: string | null
        team_name: string | null
        display_name: string | null
        channels: unknown
      }
    | undefined

  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    picture: row.picture,
    teamId: row.team_id || null,
    teamName: row.team_name || null,
    role: row.role || null,
    ...((await isProtectedAdministrator(pool, row.id)) ? { isAdministrator: true as const } : {}),
    profile: {
      displayName: row.display_name || row.name || row.email,
      channels: normalizeChannels(row.channels),
    },
  }
}

export async function updateProfile(userId: string, displayName: string, channelsInput: unknown) {
  const channels = normalizeChannels(channelsInput)
  const updated = await pool.query(
    `INSERT INTO profiles(user_id, display_name, channels)
     VALUES($1, $2, $3::jsonb)
     ON CONFLICT (user_id)
     DO UPDATE SET
       display_name = EXCLUDED.display_name,
       channels = EXCLUDED.channels,
       updated_at = NOW()
     RETURNING user_id, display_name, channels`,
    [userId, displayName || null, JSON.stringify(channels)]
  )
  const row = updated.rows[0] as { user_id: string; display_name: string | null; channels: unknown }
  return {
    userId: row.user_id,
    displayName: row.display_name,
    channels: normalizeChannels(row.channels),
  }
}

export async function listMembers(teamId: string) {
  const result = await pool.query(
    `SELECT u.id, u.email, u.name, tm.role, tm.status
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
   ORDER BY u.email ASC`,
    [teamId]
  )
  return result.rows
}

export async function findMemberRole(teamId: string, userId: string) {
  const result = await pool.query(
    `SELECT tm.role
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND tm.user_id = $2
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
      LIMIT 1`,
    [teamId, userId]
  )
  return (result.rows[0] as { role: TeamRole } | undefined) || null
}

export async function updateMemberRole(
  teamId: string,
  userId: string,
  role: TeamRole,
  operatorSub: ActingAdmin,
  db?: DbTransactionClient
) {
  const run = async (db: DbTransactionClient) => {
    const before = await db.query(
      `SELECT role
         FROM team_members
        WHERE team_id = $1
          AND user_id = $2
          AND status = 'active'
        FOR UPDATE`,
      [teamId, userId]
    )
    const previousRole = (before.rows[0] as { role: TeamRole } | undefined)?.role ?? null
    const result = await db.query(
      `UPDATE team_members
          SET role = $3,
              updated_at = NOW()
        WHERE team_id = $1
          AND user_id = $2
          AND status = 'active'
      RETURNING team_id, user_id, role, status`,
      [teamId, userId, role]
    )
    if ((result.rowCount ?? 0) > 0 && previousRole && previousRole !== role) {
      await appendControlApiPermissionEventsInTransaction(db, {
        operatorSub,
        changes: [
          {
            action: 'revoke',
            resourceClass: 'team_membership',
            resourceRef: `team_membership:${teamId}:role:${previousRole}`,
            subject: { kind: 'user', id: userId },
            teamId,
            status: 'role_replaced',
          },
          {
            action: 'grant',
            resourceClass: 'team_membership',
            resourceRef: `team_membership:${teamId}:role:${role}`,
            subject: { kind: 'user', id: userId },
            teamId,
            status: 'role_assigned',
          },
        ],
      })
    }
    return result.rows[0]
  }
  return db ? run(db) : withTransaction(run)
}

export async function addMemberToTeam(
  teamId: string,
  userId: string,
  operatorSub: ActingAdmin,
  role: TeamRole = 'member',
  db?: DbTransactionClient
) {
  const run = async (db: DbTransactionClient) => {
    const before = await db.query(
      `SELECT role, status
         FROM team_members
        WHERE team_id = $1 AND user_id = $2
        FOR UPDATE`,
      [teamId, userId]
    )
    const previous = before.rows[0] as { role: TeamRole; status: string } | undefined
    const result = await db.query(
      `INSERT INTO team_members(team_id, user_id, role, status)
       VALUES($1, $2, $3, 'active')
       ON CONFLICT (team_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, status = 'active', updated_at = NOW()
       RETURNING team_id, user_id, role, status`,
      [teamId, userId, role]
    )
    const changes = []
    if (previous?.status === 'active' && previous.role !== role) {
      changes.push({
        action: 'revoke' as const,
        resourceClass: 'team_membership',
        resourceRef: `team_membership:${teamId}:role:${previous.role}`,
        subject: { kind: 'user' as const, id: userId },
        teamId,
        status: 'role_replaced',
      })
    }
    if (!previous || previous.status !== 'active' || previous.role !== role) {
      changes.push({
        action: 'grant' as const,
        resourceClass: 'team_membership',
        resourceRef: `team_membership:${teamId}:role:${role}`,
        subject: { kind: 'user' as const, id: userId },
        teamId,
        status: previous?.status === 'active' ? 'role_assigned' : 'membership_activated',
      })
    }
    await appendControlApiPermissionEventsInTransaction(db, { operatorSub, changes })
    return result.rows[0]
  }
  return db ? run(db) : withTransaction(run)
}

/** An invitation as an answer. Only the service that sends the mail gets its token. */
export function invitationWithoutToken<T extends object>(
  invitation: T & { token?: unknown }
): Omit<T, 'token'> {
  const { token: _secretCapability, ...safeInvitation } = invitation
  return safeInvitation
}

async function deliverAndActivateInvitation(
  inserted: InvitationWithTeams,
  purpose: InvitationPurpose,
  beforeMail?: EffectCheck
) {
  await registerAndSendInvitation(
    inserted.invitation.email,
    inserted.invitation.token,
    inserted.teams.length > 0
      ? inserted.teams.map(team => team.team_name).join(', ')
      : inserted.invitation.team_name,
    inserted.invitation.created_at.toISOString(),
    inserted.invitation.expires_at.toISOString(),
    {
      purpose,
      teamNames: inserted.teams.map(team => team.team_name),
      check: beforeMail,
    }
  )

  const pending = await activateDraftInvitation(pool, inserted.invitation.id)
  if (!pending) {
    throw new Error('Failed to activate invitation after registration')
  }
  return invitationForTeamsResponse(
    {
      ...pending,
      team_name: inserted.invitation.team_name,
    },
    inserted.teams
  )
}

/**
 * For an administrator who is a member account: `store` runs the insert in the
 * transaction that has checked them, `beforeMail` checks them again.
 */
export type InvitationAsAdmin = {
  store: <T>(insert: (db: DbTransactionClient) => Promise<T>) => Promise<T>
  beforeMail: EffectCheck
}

async function createInvitationForTeamsRecord(
  input: InvitationForTeamsInput,
  options: { sendEmail: boolean },
  asAdmin?: InvitationAsAdmin
) {
  cleanupStaleDraftInvitations().catch(() => undefined)
  const purpose = normalizeInvitationPurpose(input.purpose)
  const store = asAdmin?.store ?? withTransaction
  const inserted = await store(async db =>
    insertInvitationForTeams(db, {
      ...input,
      purpose,
      status: options.sendEmail ? 'draft' : 'pending',
    })
  )

  if (!options.sendEmail) {
    return invitationForTeamsResponse(inserted.invitation, inserted.teams)
  }

  return deliverAndActivateInvitation(inserted, purpose, asAdmin?.beforeMail)
}

export async function createInvitation(
  teamId: string | null | undefined,
  inviteeName: string,
  email: string,
  role: InviteRole,
  asAdmin?: InvitationAsAdmin
) {
  const normalizedRole = normalizeTeamRoleInput(role) || 'member'
  const normalizedTeamId = String(teamId || '').trim()
  return createInvitationForTeams(
    {
      inviteeName,
      email,
      purpose: 'member_invitation',
      teamAssignments: normalizedTeamId ? [{ teamId: normalizedTeamId, role: normalizedRole }] : [],
      fallbackRole: normalizedRole,
    },
    asAdmin
  )
}

export async function createInvitationForTeams(
  input: {
    inviteeName: string
    email: string
    teamAssignments?: readonly InvitationTeamAssignment[]
    purpose?: InvitationPurpose
    fallbackRole?: InviteRole
  },
  asAdmin?: InvitationAsAdmin
) {
  return createInvitationForTeamsRecord(input, { sendEmail: true }, asAdmin)
}

export async function createSilentInvitationForTeams(input: {
  inviteeName: string
  email: string
  teamAssignments?: readonly InvitationTeamAssignment[]
  fallbackRole?: InviteRole
  purpose?: InvitationPurpose
}) {
  return createInvitationForTeamsRecord(input, { sendEmail: false })
}

export async function getPendingMemberInvitationForEmail(email: string) {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) return null
  const result = await pool.query(
    `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE lower(i.email) = lower($1)
        AND i.status = 'pending'
        AND i.purpose = 'admin_desktop_access'
        AND i.expires_at > NOW()
      ORDER BY i.created_at DESC
      LIMIT 1`,
    [normalizedEmail]
  )
  const invitation = result.rows[0] as InvitationRow | undefined
  if (!invitation) return null
  const teams = await loadInvitationTeams(pool, invitation.id, invitation)
  return invitationResponse(invitation, null, teams)
}

/**
 * Sends a password setup to an account that accepted an invitation and has no
 * password yet: a new invitation to the account's current address.
 *
 * The new invitation names no team, so accepting it writes no membership: a
 * role changed or a membership removed since the first acceptance stays as it
 * is. A team without any team_members row is not added here either; the next
 * password login does that for a person without an active team, from the
 * invitations with teams that they accepted (currentMemberMembership in
 * login.ts).
 *
 * The account is read with a share lock in the transaction that inserts the
 * invitation. A removal, a new address or a new password of the account is
 * therefore either seen here or finds the invitation.
 *
 * With unified accounts no invitation gives an administrator a password
 * (isProtectedAdministrator). They get the mail of a password reset instead.
 *
 * `asAdmin` is there for an administrator who is a member account.
 */
export async function createPasswordSetupInvitationForUser(
  userId: string,
  asAdmin?: InvitationAsAdmin
) {
  const normalizedUserId = userId.trim()
  if (!normalizedUserId) {
    return { error: 'not_found' as const }
  }

  const store = asAdmin?.store ?? withTransaction
  const prepared = await store(async db => {
    const userResult = await db.query(
      `SELECT id, email, password_hash
         FROM users
        WHERE id = $1
          AND lifecycle_state = 'active'
          FOR SHARE`,
      [normalizedUserId]
    )
    const user = userResult.rows[0] as
      | { id: string; email: string; password_hash: string | null }
      | undefined
    if (!user) {
      return { error: 'not_found' as const }
    }
    if (user.password_hash) {
      return { error: 'password_already_set' as const }
    }
    // An OIDC-linked account gets no password setup from the invitations it
    // accepted (see hasOidcLink).
    if (await hasOidcLink(db, user.id)) {
      return { error: 'oidc_linked' as const }
    }

    const invitationResult = await db.query(
      `SELECT i.invitee_name
         FROM invitations i
         JOIN users u ON u.id = $1
        WHERE ${acceptedInvitationOfAccountSql('i', 'u')}
        ORDER BY i.accepted_at DESC NULLS LAST, i.created_at DESC
        LIMIT 1`,
      [user.id]
    )
    const acceptedInvitation = invitationResult.rows[0] as
      | Pick<InvitationRow, 'invitee_name'>
      | undefined
    if (!acceptedInvitation) {
      return { error: 'no_accepted_invitation' as const }
    }

    const administrator =
      (await hasUnifiedAccounts(db)) && (await readPerson(db, user.id))?.isAdministrator
    const subject = administrator ? await passwordResetSubjectOf(db, user.id, { lock: true }) : null
    const inserted = await insertInvitationForTeams(db, {
      inviteeName: acceptedInvitation.invitee_name || user.email.split('@')[0] || user.email,
      email: user.email,
      teamAssignments: [],
      purpose: subject ? 'password_reset' : 'member_invitation',
      status: 'draft',
      subject: subject ?? undefined,
    })
    return { inserted, subject }
  })
  if ('error' in prepared) return prepared

  const { inserted, subject } = prepared
  const created = subject
    ? await sendResetInvitation(inserted, subject, asAdmin?.beforeMail)
    : await deliverAndActivateInvitation(inserted, 'member_invitation', asAdmin?.beforeMail)
  return {
    sent: true as const,
    id: created.id,
    email: created.email,
    teamId: created.team_id,
  }
}

export async function softDeleteMember(
  teamId: string,
  userId: string,
  operatorSub: ActingAdmin,
  db?: DbTransactionClient
) {
  const run = async (db: DbTransactionClient) => {
    const result = await db.query(
      `UPDATE team_members
          SET status = 'deleted',
              updated_at = NOW()
        WHERE team_id = $1
          AND user_id = $2
          AND status = 'active'
      RETURNING team_id, user_id, role, status`,
      [teamId, userId]
    )
    const deleted =
      (result.rows[0] as
        | { team_id: string; user_id: string; role: TeamRole; status: string }
        | undefined) ?? null
    if (deleted) {
      await appendControlApiPermissionEventsInTransaction(db, {
        operatorSub,
        changes: [
          {
            action: 'revoke',
            resourceClass: 'team_membership',
            resourceRef: `team_membership:${teamId}:role:${deleted.role}`,
            subject: { kind: 'user', id: userId },
            teamId,
            status: 'membership_removed',
          },
        ],
      })
    }
    return deleted
  }
  return db ? run(db) : withTransaction(run)
}

/** The open invitations of a member, whose address is `email`. */
export async function listPendingInvitations(email: string) {
  const toThisMember = (await hasUnifiedAccounts())
    ? sameBindingKey('i.email', '$1')
    : 'i.email = $1'
  const result = await pool.query(
    `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE ${toThisMember}
        AND i.status = 'pending'
        AND i.purpose = 'member_invitation'
        AND i.expires_at > NOW()
      ORDER BY i.created_at DESC`,
    [email.toLowerCase()]
  )
  return invitationListResponse(result.rows as InvitationRow[])
}

export async function listPendingInvitationsForTeam(teamId: string) {
  const result = await pool.query(
    `SELECT DISTINCT i.id, i.team_id, i.invitee_name, i.email, i.role, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
  LEFT JOIN invitation_teams it ON it.invitation_id = i.id
      WHERE (i.team_id = $1 OR it.team_id = $1)
        AND i.status = 'pending'
        AND i.purpose = 'member_invitation'
        AND i.expires_at > NOW()
      ORDER BY i.created_at ASC`,
    [teamId]
  )
  return invitationListResponse(result.rows as InvitationRow[])
}

export async function listAllPendingInvitationsAdmin() {
  const result = await pool.query(
    `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE i.status = 'pending'
        AND i.purpose = 'member_invitation'
        AND i.expires_at > NOW()
      ORDER BY COALESCE(t.name, '') ASC, i.created_at ASC`
  )
  return invitationListResponse(result.rows as InvitationRow[])
}

/** `beforeMail` checks an administrator who is a member account. */
export async function resendInvitation(
  teamId: string | null | undefined,
  invitationId: string,
  beforeMail?: EffectCheck
) {
  const normalizedTeamId = String(teamId || '').trim()
  const result = await pool.query(
    `SELECT DISTINCT i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
  LEFT JOIN invitation_teams it ON it.invitation_id = i.id
      WHERE i.id = $1
        AND (
          ($2 = '' AND i.team_id IS NULL)
          OR i.team_id::text = $2
          OR it.team_id::text = $2
        )
        AND i.status = 'pending'
        AND i.expires_at > NOW()
      LIMIT 1`,
    [invitationId.trim(), normalizedTeamId]
  )

  const invitation = (result.rows[0] as InvitationRow | undefined) || null
  if (!invitation) {
    return null
  }
  const teams = await loadInvitationTeams(pool, invitation.id, invitation)

  await registerAndSendInvitation(
    invitation.email,
    invitation.token,
    teams.length > 0 ? teams.map(team => team.team_name).join(', ') : invitation.team_name,
    new Date().toISOString(),
    invitation.expires_at.toISOString(),
    {
      purpose: invitation.purpose,
      teamNames: teams.map(team => team.team_name),
      check: beforeMail,
    }
  )

  return {
    id: invitation.id,
    email: invitation.email,
  }
}

export async function revokePendingInvitation(
  teamId: string | null | undefined,
  invitationId: string,
  db: Pick<DbClient, 'query'> = pool
) {
  const normalizedTeamId = String(teamId || '').trim()
  const result = await db.query(
    `UPDATE invitations
        SET status = 'revoked'
      WHERE id = $1
        AND (
          ($2 = '' AND team_id IS NULL)
          OR team_id::text = $2
          OR EXISTS (
            SELECT 1
              FROM invitation_teams it
             WHERE it.invitation_id = invitations.id
               AND it.team_id::text = $2
          )
        )
        AND status = 'pending'
      RETURNING id, email`,
    [invitationId.trim(), normalizedTeamId]
  )
  return (result.rows[0] as { id: string; email: string } | undefined) || null
}

/**
 * What the page of an invitation link shows: the invitation and its account. An
 * accepted invitation shows only the account that accepted it, and an open one
 * the account of its address.
 */
export async function getInvitationByToken(token: string) {
  const invitation = await getInvitationRecordByToken(pool, token.trim())
  if (!invitation) return null
  if (invitation.status === 'draft' || invitation.status === 'revoked') return null
  if (invitation.status === 'pending' && invitation.expires_at.getTime() <= Date.now()) {
    return null
  }
  const account = `SELECT id, email, name, picture, password_hash, lifecycle_state, lifecycle_version
                     FROM users`
  let user: InvitationUserRow | null = null
  if (invitation.accepted_user_id) {
    const result = await pool.query(`${account} WHERE id = $1 LIMIT 1`, [
      invitation.accepted_user_id,
    ])
    user = (result.rows[0] as InvitationUserRow | undefined) ?? null
  } else if (invitation.status !== 'accepted') {
    const result = await pool.query(`${account} WHERE email = $1 LIMIT 1`, [
      await storedAddressOf(invitation.email.toLowerCase()),
    ])
    user = (result.rows[0] as InvitationUserRow | undefined) ?? null
  }
  const teams = await loadInvitationTeams(pool, invitation.id, invitation)
  return invitationResponse(invitation, user, teams)
}

type InvitationAcceptanceLookup =
  | { by: 'token_or_id'; token: string; invitationId: string }
  | { by: 'id'; invitationId: string }

type InvitationAcceptanceRefusal = 'not_found' | 'forbidden' | 'not_pending' | 'expired'

function readInvitationForAcceptance(
  db: Pick<DbClient, 'query'>,
  lookup: InvitationAcceptanceLookup,
  lock: boolean
): Promise<InvitationRow | null> {
  return lookup.by === 'id'
    ? getInvitationRecordById(db, lookup.invitationId, { lock })
    : getInvitationRecordByTokenOrId(db, lookup.token, lookup.invitationId, { lock })
}

function invitationAcceptanceRefusal(
  invitation: InvitationRow,
  email: string,
  unifiedAccounts: boolean
): InvitationAcceptanceRefusal | null {
  // With unified accounts outer spaces are no part of an address.
  const spelled = (address: string) => (unifiedAccounts ? address.trim() : address).toLowerCase()
  if (spelled(invitation.email) !== spelled(email)) return 'forbidden'
  if (invitation.purpose === 'password_reset') return 'not_pending'
  if (invitation.status === 'revoked' || invitation.status === 'draft') return 'not_pending'
  if (invitation.status === 'pending' && invitation.expires_at.getTime() <= Date.now()) {
    return 'expired'
  }
  return null
}

/** Taken before an acceptance can insert the invitee; see acceptInvitationInTransaction. */
const ACCEPTANCE_USER_SAVEPOINT = 'invitation_acceptance_user'

/**
 * Accepts an invitation for `email` inside the caller's transaction.
 *
 * Lock order: the user row, then the invitation, then that user's
 * team_members. Every transaction that writes an invitation and a user of the
 * same person takes the user first (user deletion with its ON DELETE SET NULL
 * on invitations.accepted_user_id, password reset, first password setup,
 * managed resend and revoke), so acceptance must not hold the
 * invitation row while it waits for the user. The unlocked first read only
 * spares the user insert on an obviously refused call: every refusal is
 * decided again on the locked invitation row, and the lifecycle decision, the
 * response and session issuance use the locked user row.
 *
 * Every refusal decided after ensureInvitationUser rolls back to a savepoint
 * taken before it, so the user, profile and agent rows inserted for a refused call
 * are not committed with the refusal (#1541). Both callers run inside a
 * transaction. An error propagates with the savepoint still open; the caller's
 * transaction is then rolled back whole.
 */
async function acceptInvitationInTransaction(
  db: Pick<DbClient, 'query'>,
  openChannelAgents: OpenChannelAgentsInput,
  email: string,
  lookup: InvitationAcceptanceLookup
) {
  const candidate = await readInvitationForAcceptance(db, lookup, false)
  if (!candidate) return { error: 'not_found' as const }
  const unifiedAccounts = await hasUnifiedAccounts(db)
  const candidateRefusal = invitationAcceptanceRefusal(candidate, email, unifiedAccounts)
  if (candidateRefusal) return { error: candidateRefusal }

  await db.query(`SAVEPOINT ${ACCEPTANCE_USER_SAVEPOINT}`)
  const refused = async <E extends string>(error: E) => {
    await db.query(`ROLLBACK TO SAVEPOINT ${ACCEPTANCE_USER_SAVEPOINT}`)
    await db.query(`RELEASE SAVEPOINT ${ACCEPTANCE_USER_SAVEPOINT}`)
    return { error }
  }

  // ensureInvitationUser locks the user before the profile insert (users ->
  // profiles, the order provisionMemberFromAdmin uses). This by-id read re-locks the row
  // this transaction already holds and stays the authoritative lifecycle read.
  // Someone already used an accepted invitation. If that user was deleted since,
  // the user created here gets no agents, and the refusal below undoes it:
  // nobody invited the person again.
  const ensured = await ensureInvitationUser(
    db,
    candidate.status === 'accepted' ? [] : openChannelAgents,
    candidate.email,
    candidate.invitee_name
  )
  const locked = await db.query(
    `SELECT id, email, name, picture, password_hash, lifecycle_state, lifecycle_version FROM users WHERE id = $1 FOR NO KEY UPDATE`,
    [ensured.id]
  )
  const user = locked.rows[0] as InvitationUserRow | undefined
  if (!user) return refused('not_found' as const)
  // A retirement that committed while this transaction waited on the lock wins
  // before any invitation or membership write.
  if (user.lifecycle_state !== 'active') return refused('user_retired' as const)

  const invitation = await readInvitationForAcceptance(db, lookup, true)
  if (!invitation) return refused('not_found' as const)
  const refusal = invitationAcceptanceRefusal(invitation, email, unifiedAccounts)
  if (refusal) return refused(refusal)

  const acceptance = await applyInvitationAcceptance(db, invitation, user.id)
  if (acceptance && 'error' in acceptance) return refused(acceptance.error)
  // Both are a success without a session. Only the second has added something.
  const usedBefore = acceptance?.replay === true
  const signInRequired = !usedBefore && (await isProtectedAdministrator(db, user.id))

  const refreshed = await getInvitationRecordByToken(db, invitation.token)
  if (!refreshed) return refused('not_found' as const)
  const teams = await loadInvitationTeams(db, refreshed.id, refreshed)
  const payload = invitationResponse(refreshed, user, teams)
  await db.query(`RELEASE SAVEPOINT ${ACCEPTANCE_USER_SAVEPOINT}`)

  return {
    data: {
      accepted: true as const,
      ...payload,
      userId: user.id,
      ...(usedBefore || signInRequired ? { replay: true as const } : {}),
      ...(signInRequired ? { signInRequired: true as const } : {}),
    },
    // Session issuance reuses this locked row instead of locking it again.
    lockedUser: {
      lifecycleState: user.lifecycle_state,
      lifecycleVersion: user.lifecycle_version,
    },
  }
}

export async function acceptInvitationForEmailInTransaction(
  db: Pick<DbClient, 'query'>,
  openChannelAgents: OpenChannelAgentsInput,
  email: string,
  token: string,
  invitationId = ''
) {
  return acceptInvitationInTransaction(db, openChannelAgents, email, {
    by: 'token_or_id',
    token,
    invitationId,
  })
}

export async function acceptInvitationForEmail(
  openChannelAgents: OpenChannelAgentsInput,
  email: string,
  token: string,
  invitationId = ''
) {
  return withTransaction(db =>
    acceptInvitationForEmailInTransaction(db, openChannelAgents, email, token, invitationId)
  )
}

export async function acceptInvitationById(
  openChannelAgents: OpenChannelAgents,
  email: string,
  invitationId: string
) {
  return withTransaction(db =>
    acceptInvitationInTransaction(db, openChannelAgents, email, { by: 'id', invitationId })
  )
}

export const DIRECTORY_SEARCH_MAX_QUERY_LENGTH = 100

function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`)
}

export async function searchDirectory(teamId: string, q: string) {
  const query = q.trim()
  if (!query) return { items: [] }
  const pattern = `%${escapeLikeLiteral(query)}%`

  const result = await pool.query(
    `SELECT u.id, u.email, u.name, p.display_name
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
  LEFT JOIN profiles p ON p.user_id = u.id
      WHERE tm.team_id = $1
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
        AND (
          u.email ILIKE $2 ESCAPE '\\'
          OR COALESCE(u.name, '') ILIKE $2 ESCAPE '\\'
          OR COALESCE(p.display_name, '') ILIKE $2 ESCAPE '\\'
        )
   ORDER BY LOWER(COALESCE(NULLIF(p.display_name, ''), NULLIF(u.name, ''), u.email)) ASC,
            u.id ASC
      LIMIT 25`,
    [teamId, pattern]
  )
  return { items: result.rows }
}

export async function listManageableTeamsForUser(userId: string) {
  const result = await pool.query(
    `SELECT t.id, t.name, tm.role
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
       JOIN users u ON u.id = tm.user_id
      WHERE tm.user_id = $1
        AND tm.status = 'active'
        AND tm.role IN ('admin', 'inviter')
        AND u.lifecycle_state = 'active'
      ORDER BY t.name ASC`,
    [userId.trim()]
  )
  return (result.rows as Array<{ id: string; name: string; role: TeamRole }>).map(row => ({
    id: row.id,
    name: row.name,
    role: row.role,
    canAssignLeader: roleCanDeleteMembers(row.role),
  }))
}

export async function listManagedMembersForUser(userId: string, targetUserId?: string) {
  const normalizedUserId = userId.trim()
  const normalizedTargetUserId = String(targetUserId || '').trim()
  const result = normalizedTargetUserId
    ? await pool.query(
        `WITH managed_teams AS (
         SELECT tm.team_id, tm.role AS manager_role, t.name AS team_name
             FROM team_members tm
             JOIN teams t ON t.id = tm.team_id
             JOIN users manager ON manager.id = tm.user_id
            WHERE tm.user_id = $1
              AND tm.status = 'active'
              AND tm.role IN ('admin', 'inviter')
              AND manager.lifecycle_state = 'active'
         ),
         eligible_target AS (
           SELECT 1
             FROM managed_teams mt
             JOIN team_members target_visible
               ON target_visible.team_id = mt.team_id
              AND target_visible.user_id::text = $2
              AND target_visible.status = 'active'
            LIMIT 1
         )
         SELECT u.id,
                u.email,
                u.name,
                u.picture,
                p.display_name,
                EXISTS (
                  SELECT 1
                    FROM invitations i
                   WHERE ${acceptedInvitationOfAccountSql('i', 'u')}
                     AND u.password_hash IS NULL
                     -- Password setup resend refuses an OIDC-linked account.
                     AND NOT EXISTS (SELECT 1 FROM user_oidc_links l WHERE l.user_id = u.id)
                ) AS password_pending_from_accepted_invitation,
                jsonb_agg(
                  jsonb_build_object(
                    'id', t.id,
                    'name', t.name,
                    'role', target_tm.role,
                    'managerRole', COALESCE(mt.manager_role, 'member')
                  )
                  ORDER BY t.name ASC
                ) AS teams
           FROM users u
           JOIN team_members target_tm ON target_tm.user_id = u.id AND target_tm.status = 'active'
           JOIN teams t ON t.id = target_tm.team_id
           JOIN managed_teams mt ON mt.team_id = target_tm.team_id
      LEFT JOIN profiles p ON p.user_id = u.id
          WHERE u.id::text = $2
            AND u.lifecycle_state = 'active'
            AND EXISTS (SELECT 1 FROM eligible_target)
       GROUP BY u.id, u.email, u.name, u.picture, p.display_name
       ORDER BY COALESCE(p.display_name, u.name, u.email) ASC`,
        [normalizedUserId, normalizedTargetUserId]
      )
    : await pool.query(
        `WITH managed_teams AS (
           SELECT tm.team_id, tm.role AS manager_role, t.name AS team_name
             FROM team_members tm
             JOIN teams t ON t.id = tm.team_id
             JOIN users manager ON manager.id = tm.user_id
            WHERE tm.user_id = $1
              AND tm.status = 'active'
              AND tm.role IN ('admin', 'inviter')
              AND manager.lifecycle_state = 'active'
         ),
         visible_users AS (
           SELECT DISTINCT target_tm.user_id
             FROM managed_teams mt
             JOIN team_members target_tm
               ON target_tm.team_id = mt.team_id
              AND target_tm.status = 'active'
             JOIN users visible ON visible.id = target_tm.user_id
              AND visible.lifecycle_state = 'active'
         )
         SELECT u.id,
                u.email,
                u.name,
                u.picture,
                p.display_name,
                EXISTS (
                  SELECT 1
                    FROM invitations i
                   WHERE ${acceptedInvitationOfAccountSql('i', 'u')}
                     AND u.password_hash IS NULL
                     -- Password setup resend refuses an OIDC-linked account.
                     AND NOT EXISTS (SELECT 1 FROM user_oidc_links l WHERE l.user_id = u.id)
                ) AS password_pending_from_accepted_invitation,
                jsonb_agg(
                  jsonb_build_object(
                    'id', t.id,
                    'name', t.name,
                    'role', target_tm.role,
                    'managerRole', COALESCE(mt.manager_role, 'member')
                  )
                  ORDER BY t.name ASC
                ) AS teams
           FROM visible_users vu
           JOIN team_members target_tm
             ON target_tm.user_id = vu.user_id
            AND target_tm.status = 'active'
           JOIN managed_teams mt ON mt.team_id = target_tm.team_id
           JOIN teams t ON t.id = target_tm.team_id
           JOIN users u ON u.id = target_tm.user_id
      LEFT JOIN profiles p ON p.user_id = u.id
       GROUP BY u.id, u.email, u.name, u.picture, p.display_name
       ORDER BY COALESCE(p.display_name, u.name, u.email) ASC`,
        [normalizedUserId]
      )
  return result.rows.map(row => ({
    id: String((row as { id: string }).id),
    email: String((row as { email: string }).email),
    name: ((row as { name?: string | null }).name ?? null) as string | null,
    picture: ((row as { picture?: string | null }).picture ?? null) as string | null,
    displayName: ((row as { display_name?: string | null }).display_name ?? null) as string | null,
    passwordPendingFromAcceptedInvitation: Boolean(
      (row as { password_pending_from_accepted_invitation?: unknown })
        .password_pending_from_accepted_invitation
    ),
    teams: (Array.isArray((row as { teams?: unknown }).teams)
      ? (row as { teams: unknown[] }).teams
      : []
    ).map(teamValue => {
      const team =
        teamValue && typeof teamValue === 'object' ? (teamValue as Record<string, unknown>) : {}
      const role = normalizeTeamRoleInput(team.role) || 'member'
      const managerRole = normalizeTeamRoleInput(team.managerRole) || 'member'
      return {
        id: String(team.id || ''),
        name: String(team.name || ''),
        role,
        managerRole,
        canEdit: roleCanDeleteMembers(managerRole),
        canDelete: roleCanDeleteMembers(managerRole),
      }
    }),
  }))
}

async function lockManagerUser(db: Pick<DbClient, 'query'>, managerUserId: string): Promise<void> {
  await db.query(`SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, [managerUserId.trim()])
}

async function getManagerRolesForTeams(
  db: Pick<DbClient, 'query'>,
  managerUserId: string,
  teamIds: readonly string[],
  lock = false
): Promise<Map<string, TeamRole>> {
  if (teamIds.length === 0) return new Map()
  if (lock) {
    // Lock order: the manager's user row before its team_members rows, as the
    // team-session exchange does. A single FOR UPDATE over the join would lock
    // each team_members row before the user row. A caller that already locked
    // the manager re-issues a no-op lock here.
    await lockManagerUser(db, managerUserId)
  }
  const result = await db.query(
    `SELECT tm.team_id, tm.role
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
      WHERE tm.user_id = $1
        AND tm.team_id = ANY($2::uuid[])
        AND tm.status = 'active'
        AND u.lifecycle_state = 'active'
      ORDER BY tm.team_id
      ${lock ? 'FOR UPDATE OF tm' : ''}`,
    [managerUserId.trim(), teamIds]
  )
  return new Map(
    (result.rows as Array<{ team_id: string; role: TeamRole }>).map(row => [row.team_id, row.role])
  )
}

function canManagerInviteAssignment(
  managerRole: TeamRole | undefined,
  assignmentRole: InviteRole
): boolean {
  if (!roleCanInviteMembers(managerRole)) return false
  if (assignmentRole === 'admin') return roleCanDeleteMembers(managerRole)
  return true
}

async function managerCanControlAllInvitationTeams(
  db: Pick<DbClient, 'query'>,
  managerUserId: string,
  teams: readonly InvitationTeamRow[],
  lock = false
): Promise<boolean> {
  if (teams.length === 0) return false
  const managerRoles = await getManagerRolesForTeams(
    db,
    managerUserId,
    teams.map(team => team.team_id),
    lock
  )
  return teams.every(team => canManagerInviteAssignment(managerRoles.get(team.team_id), team.role))
}

export async function listManagedPendingInvitationsForUser(managerUserId: string) {
  const normalizedManagerUserId = managerUserId.trim()
  const result = await pool.query(
    `WITH managed_teams AS (
     SELECT tm.team_id, tm.role AS manager_role
         FROM team_members tm
         JOIN users manager ON manager.id = tm.user_id
        WHERE tm.user_id = $1
          AND tm.status = 'active'
          AND tm.role IN ('admin', 'inviter')
          AND manager.lifecycle_state = 'active'
     )
     SELECT DISTINCT i.id, i.team_id, i.invitee_name, i.email, i.role, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            (SELECT COUNT(*)::integer
               FROM invitation_teams all_it
              WHERE all_it.invitation_id = i.id) AS assignment_count,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
       JOIN invitation_teams it ON it.invitation_id = i.id
       JOIN managed_teams mt ON mt.team_id = it.team_id
      WHERE i.status = 'pending'
        AND i.purpose = 'member_invitation'
        AND i.expires_at > NOW()
      ORDER BY i.created_at ASC`,
    [normalizedManagerUserId]
  )
  const invitations = await invitationListResponse(
    result.rows as InvitationRow[],
    normalizedManagerUserId
  )
  const assignmentCounts = new Map(
    result.rows.map(row => [
      String((row as { id: string }).id),
      Number((row as { assignment_count?: unknown }).assignment_count ?? 0),
    ])
  )
  const allTeamIds = Array.from(
    new Set(
      invitations.flatMap(invitation =>
        invitation.teams.map(team => String((team as { id: string }).id))
      )
    )
  )
  const managerRoles = await getManagerRolesForTeams(pool, normalizedManagerUserId, allTeamIds)
  return invitations.map(invitation => {
    const teams = invitation.teams as Array<{ id: string; name: string; role: InviteRole }>
    const canManage =
      teams.length > 0 &&
      assignmentCounts.get(invitation.id) === teams.length &&
      teams.every(team => canManagerInviteAssignment(managerRoles.get(team.id), team.role))
    return {
      ...invitation,
      canCancel: canManage,
      canResend: canManage,
    }
  })
}

export async function createManagedInvitationForUser(
  managerUserId: string,
  email: string,
  teamAssignments: readonly InvitationTeamAssignment[],
  inviteeName = ''
) {
  const normalizedEmail = email.trim().toLowerCase()
  const normalizedInviteeName = inviteeName.trim()
  const assignments = normalizeInvitationTeamAssignments(teamAssignments)
  if (!normalizedEmail || assignments.length === 0) {
    return { error: 'invalid_payload' as const }
  }

  const fallbackName = normalizedEmail.split('@')[0] || normalizedEmail
  const inserted = await withTransaction(async db => {
    const managerRoles = await getManagerRolesForTeams(
      db,
      managerUserId.trim(),
      assignments.map(assignment => assignment.teamId),
      true
    )
    for (const assignment of assignments) {
      if (!canManagerInviteAssignment(managerRoles.get(assignment.teamId), assignment.role)) {
        return { error: 'forbidden' as const }
      }
    }

    return insertInvitationForTeams(db, {
      inviteeName: normalizedInviteeName || fallbackName,
      email: normalizedEmail,
      purpose: 'member_invitation',
      teamAssignments: assignments,
      fallbackRole: 'member',
      status: 'draft',
    })
  })
  if ('error' in inserted) return { error: inserted.error }
  const delivered = await deliverAndActivateInvitation(inserted, 'member_invitation')
  return {
    invitation: invitationWithoutToken(delivered),
  }
}

export async function updateManagedMemberRoleForUser(
  managerUserId: string,
  targetUserId: string,
  teamId: string,
  role: TeamRole
) {
  const normalizedRole = normalizeTeamRoleInput(role)
  if (!normalizedRole) {
    return { error: 'invalid_role' as const }
  }
  // The lock map is keyed by the database's lower-case UUID text, so every id
  // is normalised once and the same value is used for lookups and events.
  const managerId = managerUserId.trim().toLowerCase()
  const targetId = targetUserId.trim().toLowerCase()
  const normalizedTeamId = teamId.trim().toLowerCase()
  return withTransaction(async db => {
    // A user retired by an earlier release can still have a row with
    // team_members.status = 'active'; as in findMemberRole, only users whose
    // lifecycle is active hold a role here.
    // Global lock order for team_members rows: (team_id, user_id), shared
    // with deleteManagedMemberForUser and the deleteManagedUserForUser
    // authorization; one team, so ORDER BY user_id follows it.
    const locked = await db.query(
      `SELECT tm.user_id::text AS user_id, tm.role
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
        WHERE tm.team_id = $1
          AND tm.user_id = ANY($2::uuid[])
          AND tm.status = 'active'
          AND u.lifecycle_state = 'active'
        ORDER BY tm.user_id
        FOR UPDATE OF tm`,
      [normalizedTeamId, [managerId, targetId]]
    )
    const memberships = new Map(
      (locked.rows as Array<{ user_id: string; role: TeamRole }>).map(row => [
        row.user_id,
        row.role,
      ])
    )
    if (!roleCanDeleteMembers(memberships.get(managerId))) {
      return { error: 'forbidden' as const }
    }
    const previousRole = memberships.get(targetId)
    if (!previousRole) return { error: 'not_found' as const }

    const result = await db.query(
      `UPDATE team_members
          SET role = $3,
              updated_at = NOW()
        WHERE team_id = $1
          AND user_id = $2
          AND status = 'active'
      RETURNING team_id, user_id, role, status`,
      [normalizedTeamId, targetId, normalizedRole]
    )
    const membership = result.rows[0]
    if (!membership) return { error: 'not_found' as const }
    if (previousRole !== normalizedRole) {
      await appendControlApiPermissionEventsInTransaction(db, {
        operatorSub: managerId,
        changes: [
          {
            action: 'revoke',
            resourceClass: 'team_membership',
            resourceRef: `team_membership:${normalizedTeamId}:role:${previousRole}`,
            subject: { kind: 'user', id: targetId },
            teamId: normalizedTeamId,
            status: 'role_replaced',
          },
          {
            action: 'grant',
            resourceClass: 'team_membership',
            resourceRef: `team_membership:${normalizedTeamId}:role:${normalizedRole}`,
            subject: { kind: 'user', id: targetId },
            teamId: normalizedTeamId,
            status: 'role_assigned',
          },
        ],
      })
    }
    return { membership }
  })
}

export async function deleteManagedMemberForUser(
  managerUserId: string,
  targetUserId: string,
  teamId: string
) {
  // The lock map is keyed by the database's lower-case UUID text, so every id
  // is normalised once and the same value is used for lookups and events.
  const managerId = managerUserId.trim().toLowerCase()
  const targetId = targetUserId.trim().toLowerCase()
  const normalizedTeamId = teamId.trim().toLowerCase()
  return withTransaction(async db => {
    // Global lock order for team_members rows: (team_id, user_id), shared
    // with updateManagedMemberRoleForUser and the deleteManagedUserForUser
    // authorization; one team, so ORDER BY user_id follows it.
    const locked = await db.query(
      `SELECT user_id::text AS user_id, role
         FROM team_members
        WHERE team_id = $1
          AND user_id = ANY($2::uuid[])
          AND status = 'active'
        ORDER BY user_id
        FOR UPDATE`,
      [normalizedTeamId, [managerId, targetId]]
    )
    const memberships = new Map(
      (locked.rows as Array<{ user_id: string; role: TeamRole }>).map(row => [
        row.user_id,
        row.role,
      ])
    )
    if (!roleCanDeleteMembers(memberships.get(managerId))) {
      return { error: 'forbidden' as const }
    }
    const targetRole = memberships.get(targetId)
    if (!targetRole) return { error: 'not_found' as const }

    const result = await db.query(
      `UPDATE team_members
          SET status = 'deleted',
              updated_at = NOW()
        WHERE team_id = $1
          AND user_id = $2
          AND status = 'active'
      RETURNING team_id, user_id, role, status`,
      [normalizedTeamId, targetId]
    )
    const deleted = result.rows[0]
    if (!deleted) return { error: 'not_found' as const }
    await appendControlApiPermissionEventsInTransaction(db, {
      operatorSub: managerId,
      changes: [
        {
          action: 'revoke',
          resourceClass: 'team_membership',
          resourceRef: `team_membership:${normalizedTeamId}:role:${targetRole}`,
          subject: { kind: 'user', id: targetId },
          teamId: normalizedTeamId,
          status: 'membership_removed',
        },
      ],
    })
    return { deleted }
  })
}

type ManagedRetirementRefusal =
  | 'not_found'
  | 'forbidden_uncontrolled_teams'
  | 'target_is_administrator'

/** Why the manager may not remove the person, or null. The ids are lower-case UUID text. */
async function managedRetirementRefusal(
  db: Pick<DbClient, 'query'>,
  people: { managerId: string; targetId: string; unifiedAccounts: boolean },
  { lock }: { lock: boolean }
): Promise<ManagedRetirementRefusal | null> {
  const { managerId, targetId, unifiedAccounts } = people
  // Global lock order for team_members rows: (team_id, user_id).
  // The member writers lock one team's rows ORDER BY user_id, so
  // the manager's and the target's rows across every team of the
  // target are locked in one statement in that same order. Two
  // statements (target rows, then manager rows) can hold a target
  // row while waiting for a manager row that a member writer holds
  // while it waits for that target row: a deadlock. The lifecycle
  // filter keeps the manager filter dev applied; retireDesktopUser
  // has already refused a target whose lifecycle is not active.
  // The ids are compared with the database's lower-case UUID text.
  const found = await db.query(
    `SELECT tm.team_id::text AS team_id, tm.user_id::text AS user_id, tm.role
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
      WHERE tm.status = 'active'
        AND u.lifecycle_state = 'active'
        AND tm.user_id = ANY($1::uuid[])
        AND tm.team_id IN (
          SELECT team_id
            FROM team_members
           WHERE user_id = $2
             AND status = 'active'
        )
      ORDER BY tm.team_id, tm.user_id
      ${lock ? 'FOR UPDATE OF tm' : ''}`,
    [[managerId, targetId], targetId]
  )
  const rows = found.rows as Array<{ team_id: string; user_id: string; role: TeamRole }>
  const teamIds = rows.filter(row => row.user_id === targetId).map(row => row.team_id)
  if (teamIds.length === 0) return 'not_found'
  const managerRoles = new Map(
    rows.filter(row => row.user_id === managerId).map(row => [row.team_id, row.role])
  )
  if (!teamIds.every(teamId => roleCanDeleteMembers(managerRoles.get(teamId)))) {
    return 'forbidden_uncontrolled_teams'
  }
  // Only an administrator removes one. Asked last, so that nobody learns about
  // a person outside of their teams.
  if (unifiedAccounts && (await readPerson(db, targetId))?.isAdministrator) {
    return 'target_is_administrator'
  }
  return null
}

/**
 * The refusal that a removal by the manager would end with now, asked without a lock.
 * The person is read last: a removal that commits in between is then seen.
 */
async function managedRetirementRefusalNow(
  people: Parameters<typeof managedRetirementRefusal>[1]
): Promise<ManagedRetirementRefusal | 'retirement_conflict' | null> {
  const refusal = await managedRetirementRefusal(pool, people, { lock: false })
  const person = await readPerson(pool, people.targetId)
  if (!person) return 'not_found'
  return person.retired ? 'retirement_conflict' : refusal
}

export async function deleteManagedUserForUser(
  managerUserId: string,
  targetUserId: string,
  retirement: { reason: string; idempotencyKey: string; requestId: string | null }
) {
  const normalizedManagerUserId = managerUserId.trim()
  const normalizedTargetUserId = targetUserId.trim()
  if (!normalizedManagerUserId || !normalizedTargetUserId) {
    return { error: 'not_found' as const }
  }
  // UUIDs compare case-insensitively in the database, so an upper-case copy of
  // the caller's own id is still the caller.
  if (normalizedManagerUserId.toLowerCase() === normalizedTargetUserId.toLowerCase()) {
    return { error: 'invalid_target' as const }
  }

  class ManagedRetirementAuthorizationError extends Error {
    constructor(readonly code: ManagedRetirementRefusal) {
      super(code)
    }
  }

  // With unified accounts, writes of an administrator take the advisory locks of the
  // people first, and a removal has to as well. The release floor of the pod chooses the
  // order, so that nothing is asked while old accounts administer. In the moment between
  // the switch and the arrival of the floor the old order can still run. The person then
  // stays as retired all the same (rowMayBeDeleted), and a lost deadlock is answered as
  // busy. Only the refusal of an administrator, the kind in the grant audit and the end
  // of an administrator invitation to the person are missing, and nobody meets that: the
  // switch opens traffic when every pod has read the floor. An unreadable floor does not say that old accounts administer.
  const floor = await cachedIdentityFloor()
  const unifiedAccounts = floor === 'unreadable' || floor.authority !== null

  const managerId = normalizedManagerUserId.toLowerCase()
  const targetId = normalizedTargetUserId.toLowerCase()
  const people = { managerId, targetId, unifiedAccounts }

  try {
    // The locks of the person also stop what they save for others as an administrator. So
    // nobody without the rights gets as far as those locks. Only a refusal ends here:
    // whoever has the rights is asked again under the locks.
    if (unifiedAccounts && [managerId, targetId].every(id => USER_LOCK_UUID_PATTERN.test(id))) {
      const refusal = await managedRetirementRefusalNow(people)
      if (refusal) {
        // It can be a repeated request, because the person is retired after the first one.
        const replayed = await readRetirementReceipt(
          pool,
          { kind: 'platform_user', desktopUserId: managerId },
          targetId,
          retirement.reason,
          retirement.idempotencyKey
        )
        if (!replayed) return { error: refusal }
        return { deleted: { ok: true as const, id: replayed.id }, outcome: replayed }
      }
    }

    const retired = await withTransaction(async db => {
      // Reciprocal retirements must not each lock their own actor before the
      // other request's target. Lock the existing principal pair in the same
      // database UUID order before locking teams.
      // Filter malformed ids before the UUID cast so the indexed lookup does
      // not change their existing later validation/error path.
      const principalIds = [...new Set([normalizedManagerUserId, normalizedTargetUserId])]
        .filter(id => USER_LOCK_UUID_PATTERN.test(id))
        .map(id => id.toLowerCase())
      const isTargetId = principalIds.includes(targetId)
      if (unifiedAccounts) {
        await lockPrincipals(db, {
          population: false,
          userIds: principalIds,
          removed: isTargetId
            ? { userId: targetId, lockAccess: () => lockMemberAccessWriters(db, targetId) }
            : undefined,
        })
      } else {
        const locks = removalLocks(db)
        if (isTargetId) await lockMemberAccessWriters(locks, targetId)
        await locks.query(
          `SELECT id
             FROM users
            WHERE id = ANY($1::uuid[])
            ORDER BY id
            FOR UPDATE`,
          [principalIds]
        )
      }
      const outcome = await retireDesktopUser(
        { kind: 'platform_user', desktopUserId: normalizedManagerUserId },
        normalizedTargetUserId,
        retirement.reason,
        retirement.idempotencyKey,
        retirement.requestId,
        {
          db,
          unifiedAccounts,
          authorize: async retirementDb => {
            const refusal = await managedRetirementRefusal(retirementDb, people, { lock: true })
            if (refusal) throw new ManagedRetirementAuthorizationError(refusal)
          },
        }
      )
      return { deleted: { ok: true as const, id: outcome.id }, outcome }
    })
    logRetirement({ kind: 'platform_user', desktopUserId: managerId }, retired.outcome)
    return retired
  } catch (error) {
    if (error instanceof ManagedRetirementAuthorizationError) {
      return { error: error.code }
    }
    if (error instanceof DesktopUserRetirementError) {
      if (error.code === 'not_found') return { error: 'not_found' as const }
      if (error.code === 'invalid_input') return { error: 'invalid_retirement_input' as const }
      if (error.code === 'idempotency_conflict') return { error: 'idempotency_conflict' as const }
      return { error: 'retirement_conflict' as const }
    }
    if (unifiedAccounts) throw busyAfterLockWait(error)
    const refusal = removalError(error)
    if (refusal instanceof MemberRemovalBusyError && (await currentAuthority()).mode !== 'legacy') {
      // The switch has happened and the floor has not arrived in the pod.
      throw new IdentityBusyError(refusal.cause)
    }
    throw refusal
  }
}

export async function resendManagedInvitationForUser(managerUserId: string, invitationId: string) {
  const authorized = await withTransaction(async db => {
    // Lock order: users before invitations. The manager may be the invitee,
    // and an acceptance holds that user while it waits for the invitation.
    await lockManagerUser(db, managerUserId)
    const result = await db.query(
      `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE i.id = $1
        AND i.status = 'pending'
        AND i.purpose = 'member_invitation'
        AND i.expires_at > NOW()
      LIMIT 1
      FOR UPDATE OF i`,
      [invitationId.trim()]
    )
    const invitation = (result.rows[0] as InvitationRow | undefined) || null
    if (!invitation) return { error: 'not_found' as const }
    const teams = await loadInvitationTeams(db, invitation.id, invitation)
    if (!(await managerCanControlAllInvitationTeams(db, managerUserId, teams, true))) {
      return { error: 'forbidden' as const }
    }

    return { invitation, teams }
  })
  if ('error' in authorized) return authorized
  const { invitation, teams } = authorized

  await registerAndSendInvitation(
    invitation.email,
    invitation.token,
    teams.length > 0 ? teams.map(team => team.team_name).join(', ') : invitation.team_name,
    new Date().toISOString(),
    invitation.expires_at.toISOString(),
    {
      purpose: invitation.purpose,
      teamNames: teams.map(team => team.team_name),
    }
  )
  return { resent: true as const, id: invitation.id, email: invitation.email }
}

export async function revokeManagedInvitationForUser(managerUserId: string, invitationId: string) {
  return withTransaction(async db => {
    // Lock order: users before invitations, as in resendManagedInvitationForUser.
    await lockManagerUser(db, managerUserId)
    const result = await db.query(
      `SELECT i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose, i.created_at, i.expires_at,
            i.accepted_at, i.accepted_user_id,
            t.name AS team_name
       FROM invitations i
  LEFT JOIN teams t ON t.id = i.team_id
      WHERE i.id = $1
        AND i.status = 'pending'
        AND i.purpose = 'member_invitation'
        AND i.expires_at > NOW()
      LIMIT 1
      FOR UPDATE OF i`,
      [invitationId.trim()]
    )
    const invitation = (result.rows[0] as InvitationRow | undefined) || null
    if (!invitation) return { error: 'not_found' as const }
    const teams = await loadInvitationTeams(db, invitation.id, invitation)
    if (!(await managerCanControlAllInvitationTeams(db, managerUserId, teams, true))) {
      return { error: 'forbidden' as const }
    }

    await db.query(
      `UPDATE invitations SET status = 'revoked' WHERE id = $1 AND status = 'pending'`,
      [invitation.id]
    )
    return { revoked: true as const, id: invitation.id, email: invitation.email }
  })
}
