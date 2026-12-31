import { type DbTransactionClient, withTransaction } from '../../db.js'
import { replacePasswordOfLockedAccount } from '../directory/memberPassword.js'
import { currentAuthority } from '../identity/currentAuthority.js'
import {
  type AdminSignInClosedReason,
  type AdministratorProfile,
  adminSignInClosed,
  administratorProfile,
  issueAdministratorSession,
} from '../identity/memberAdministrator.js'
import { withCurrentPassword } from './newPasswordHash.js'
import {
  type PasswordRefusal,
  type PasswordUser,
  verifyMemberPassword,
} from './passwordCredentialVerification.js'

/** Why a person gets no session. For the log only: the answer is the same for all. */
export type AdminPasswordRefusal = PasswordRefusal | 'changed_after_check' | 'not_an_administrator'

export type AdminPasswordSignInResult =
  | Readonly<{ status: 'signed_in'; token: string; me: AdministratorProfile }>
  /** `userId` is there as soon as the password was right. */
  | Readonly<{ status: 'refused'; reason: AdminPasswordRefusal; userId?: string }>
  | Readonly<{ status: 'closed'; reason: AdminSignInClosedReason }>

/**
 * Signs in to Control UI with the password that the person has for Profile UI and
 * Desktop. It is the same check with the same budget. Unlike a member's sign-in it
 * changes nothing about teams or invitations.
 *
 * Throws PasswordAdmissionError when the budget refuses.
 */
export async function signInAdministratorWithPassword(
  email: string,
  password: string
): Promise<AdminPasswordSignInResult> {
  let reason: AdminPasswordRefusal = 'wrong_password'
  const verified = await verifyMemberPassword(email, password, {
    publicLogin: true,
    onRefused: refusal => {
      reason = refusal
    },
  })
  if (!verified) return { status: 'refused', reason }
  return withTransaction(db => signInVerified(db, verified))
}

/**
 * The check of the password ended before this transaction, so what it was made for
 * is compared again, under the lock on the row. The authority comes first: a command
 * that changes it locks the table before (see assertProtectedAdmin), so it waits
 * until the sign-in has ended.
 */
async function signInVerified(
  db: DbTransactionClient,
  verified: PasswordUser
): Promise<AdminPasswordSignInResult> {
  const closed = adminSignInClosed(await currentAuthority(db))
  if (closed) return { status: 'closed', reason: closed }

  const { id: userId } = verified
  const unchanged = await db.query(
    `SELECT id::text AS id, email, name
       FROM users
      WHERE id = $1
        AND email = $2
        AND password_hash = $3
        AND password_auth_generation = $4
        AND lifecycle_state = 'active'
      FOR NO KEY UPDATE`,
    [userId, verified.email, verified.password_hash, verified.password_auth_generation]
  )
  const user = unchanged.rows[0] as { id: string; email: string; name: string | null } | undefined
  if (!user) return { status: 'refused', reason: 'changed_after_check', userId }

  const token = await issueAdministratorSession(db, userId)
  if (!token) return { status: 'refused', reason: 'not_an_administrator', userId }
  return { status: 'signed_in', token, me: administratorProfile(user) }
}

/**
 * The hash of a new password for somebody who has given their current one, or null
 * when that is wrong or they have none. It counts for the same budget as a sign-in,
 * and is hashed as every password of a member: one at a time in the deployment.
 *
 * Throws PasswordAdmissionError when the budget refuses or somebody else's password
 * is being checked.
 */
export async function hashAfterCurrentPassword(
  administrator: Pick<AdministratorProfile, 'id' | 'email'>,
  currentPassword: string,
  newPassword: string
): Promise<string | null> {
  return withCurrentPassword(
    administrator,
    currentPassword,
    newPassword,
    async passwordHash => passwordHash
  )
}

/**
 * Sets the new password of an administrator, in the transaction that has checked
 * them, as every change of a member's password does. Returns the administrator
 * generation after it.
 */
export const changeAdministratorPassword = replacePasswordOfLockedAccount
