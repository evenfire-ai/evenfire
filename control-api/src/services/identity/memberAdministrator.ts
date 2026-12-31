import type { DbClient, DbTransactionClient } from '../../db.js'
import { signCanonicalAdminToken } from '../../utils/auth/adminAuthToken.js'
import { type AuthorityState, LegacyAdminAuthorityError } from './authorityMode.js'

// An administrator who is a member account: what every way to sign in to Control UI
// shares, and how Control UI shows the person.

/** Why member accounts do not administer this deployment now. */
export type AdminSignInClosedReason = 'unified_accounts_required' | 'setup_pending'

/**
 * The reason that closes the sign-in of member accounts, or null. Throws while the
 * authority cannot be verified: that is refused as on every other route that signs
 * an administrator in.
 */
export function adminSignInClosed(authority: AuthorityState): AdminSignInClosedReason | null {
  if (authority.mode === 'unverifiable') {
    throw new LegacyAdminAuthorityError('authority_unverifiable')
  }
  if (authority.mode === 'legacy') return 'unified_accounts_required'
  return authority.setup === 'setup_pending' ? 'setup_pending' : null
}

/**
 * The token of a session for this user, or null when they are no active
 * administrator. The caller holds the lock on the row: a demotion that began before
 * is committed by now and read here, and one that begins later waits and ends the
 * session.
 */
export async function issueAdministratorSession(
  db: DbTransactionClient,
  userId: string
): Promise<string | null> {
  const found = await db.query(
    `SELECT admin_authority_generation::text AS generation
       FROM users
      WHERE id = $1 AND is_administrator AND lifecycle_state = 'active'`,
    [userId]
  )
  const administrator = found.rows[0] as { generation: string } | undefined
  return administrator ? signCanonicalAdminToken(userId, administrator.generation) : null
}

/** An administrator as Control UI knows one. A member account has no username. */
export type AdministratorProfile = {
  id: string
  username: string
  email: string
  name: string | null
  role: 'admin'
}

export const administratorProfile = (user: {
  id: string
  email: string
  name: string | null
}): AdministratorProfile => ({
  id: user.id,
  username: user.email,
  email: user.email,
  name: user.name,
  role: 'admin',
})

export async function findMemberAdministrator(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<AdministratorProfile | null> {
  const found = await db.query(
    `SELECT id::text AS id, email, name
       FROM users
      WHERE id = $1 AND is_administrator AND lifecycle_state = 'active'`,
    [userId]
  )
  const user = found.rows[0] as { id: string; email: string; name: string | null } | undefined
  return user ? administratorProfile(user) : null
}
