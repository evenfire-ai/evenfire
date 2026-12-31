import { type DbTransactionClient, withTransaction } from '../../db.js'
import { verifyMemberPassword } from '../auth/passwordCredentialVerification.js'
import { belongsToAccount, hasOldAccounts, usesBindingKey } from '../identity/accountBinding.js'
import type { TeamRole } from './types.js'

type MembershipRow = {
  team_id: string | null
  role: TeamRole
  team_name: string | null
}

/**
 * The team that somebody starts in: first the one of the latest invitation that they
 * accepted. It only orders the teams that they are in already. While old accounts
 * administer, an accepted invitation to the address counts for the order as well,
 * whoever accepted it.
 */
export async function findFirstActiveMembership(
  db: {
    query: (
      text: string,
      values?: unknown[]
    ) => Promise<{ rows: unknown[]; rowCount: number | null }>
  },
  userId: string
) {
  const toTheirAddress = (await hasOldAccounts()) ? 'OR LOWER(i.email) = LOWER(u.email)' : ''
  return db.query(
    `SELECT tm.team_id, tm.role, t.name AS team_name
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
       JOIN users member_user ON member_user.id = tm.user_id
  LEFT JOIN LATERAL (
         SELECT MAX(i.accepted_at) AS accepted_at
           FROM invitations i
      LEFT JOIN invitation_teams it ON it.invitation_id = i.id
           JOIN users u ON u.id = tm.user_id
          WHERE (i.team_id = tm.team_id OR it.team_id = tm.team_id)
            AND i.status = 'accepted'
            AND (i.accepted_user_id = tm.user_id ${toTheirAddress})
       ) accepted_invitation ON TRUE
      WHERE tm.user_id = $1
        AND tm.status = 'active'
        AND member_user.lifecycle_state = 'active'
   ORDER BY
         CASE WHEN accepted_invitation.accepted_at IS NULL THEN 1 ELSE 0 END,
         accepted_invitation.accepted_at DESC NULLS LAST,
         tm.created_at ASC
      LIMIT 1`,
    [userId]
  )
}

/**
 * Restores missing memberships of an account from the invitations that it
 * accepted itself with its current address. `byBindingKey` compares the two
 * addresses as unified accounts do, without their capitals and outer spaces.
 */
async function healAcceptedInvitationMemberships(
  db: {
    query: (
      text: string,
      values?: unknown[]
    ) => Promise<{ rows: unknown[]; rowCount: number | null }>
  },
  userId: string,
  email: string,
  byBindingKey: boolean
) {
  const toThisMember = byBindingKey
    ? belongsToAccount('i.email', '$2')
    : 'LOWER(i.email) = LOWER($2)'
  await db.query(
    `INSERT INTO team_members(team_id, user_id, role, status)
       SELECT assignment.team_id, $1, assignment.role, 'active'
         FROM (
          SELECT DISTINCT ON (COALESCE(it.team_id, i.team_id))
                 COALESCE(it.team_id, i.team_id) AS team_id,
                 COALESCE(it.role, i.role) AS role,
                 i.accepted_at,
                 i.created_at
            FROM invitations i
       LEFT JOIN invitation_teams it ON it.invitation_id = i.id
        WHERE ${toThisMember}
          AND COALESCE(it.team_id, i.team_id) IS NOT NULL
          AND i.status = 'accepted'
          AND i.accepted_user_id = $1
        ORDER BY COALESCE(it.team_id, i.team_id), i.accepted_at DESC NULLS LAST, i.created_at DESC
         ) assignment
       ON CONFLICT (team_id, user_id) DO UPDATE SET
         role = EXCLUDED.role,
         status = 'active',
         updated_at = NOW()
       WHERE team_members.status <> 'deleted'`,
    [userId, email]
  )
}

function teamlessMemberMembership(): MembershipRow {
  return {
    team_id: null,
    role: 'member',
    team_name: null,
  }
}

/**
 * True when the account has signed in with OIDC at least once. Such an account
 * is never healed from its accepted invitations, or offered password setup from
 * them, just as OIDC sign-in itself never heals. So login does not heal it, and
 * an admin's password setup resend (createPasswordSetupInvitationForUser)
 * refuses it. An unlinked account is healed from the invitations that it
 * accepted itself. (The default-team order in findFirstActiveMembership reads
 * them for a linked account as well, read-only, to rank memberships the account
 * already has.)
 */
export async function hasOidcLink(
  db: Pick<DbTransactionClient, 'query'>,
  userId: string
): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM user_oidc_links WHERE user_id = $1 LIMIT 1`, [
    userId,
  ])
  return result.rows.length > 0
}

/** Heals the account from its accepted invitations, unless it is OIDC-linked. */
async function healAcceptedInvitationsUnlessOidcLinked(
  db: Pick<DbTransactionClient, 'query'>,
  userId: string,
  email: string
): Promise<void> {
  if (await hasOidcLink(db, userId)) return
  await healAcceptedInvitationMemberships(db, userId, email, await usesBindingKey(email, db))
}

async function currentMemberMembership(
  db: Pick<DbTransactionClient, 'query'>,
  user: { id: string; email: string }
): Promise<MembershipRow> {
  let membership = await findFirstActiveMembership(db, user.id)
  if ((membership.rowCount ?? 0) === 0) {
    await healAcceptedInvitationsUnlessOidcLinked(db, user.id, user.email)
    membership = await findFirstActiveMembership(db, user.id)
  }
  return (membership.rows[0] as MembershipRow | undefined) || teamlessMemberMembership()
}

export async function passwordLoginData(input: { email: string; password: string }) {
  const user = await verifyMemberPassword(input.email, input.password, { publicLogin: true })
  if (!user) return null
  return withTransaction(async db => {
    return {
      authGeneration: Number(user.lifecycle_version || 0),
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        picture: user.picture,
      },
      credentialHash: user.password_hash,
      membership: await currentMemberMembership(db, user),
    }
  })
}

export async function verifyUserPassword(input: {
  userId: string
  email: string
  password: string
}): Promise<boolean> {
  const user = await verifyMemberPassword(input.email, input.password, {
    publicLogin: false,
    userId: input.userId.trim(),
  })
  return !!user
}
