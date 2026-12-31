import bcrypt from 'bcryptjs'
import { type PasswordUser, verifyMemberPassword } from './passwordCredentialVerification.js'
import { type PasswordMutationLease, withPasswordWorkLease } from './passwordWorkOwnership.js'

/**
 * Hashes the new password of a member, one at a time in the deployment, and then does
 * `work`. The hash is made before `work` begins its transaction, so nobody waits for
 * it with a lock on the account. A `lease` that the caller has already is used.
 */
export async function withNewPasswordHash<T>(
  newPassword: string,
  work: (passwordHash: string, lease: PasswordMutationLease) => Promise<T>,
  lease?: PasswordMutationLease
): Promise<T> {
  const hashed = async (owned: PasswordMutationLease) =>
    work(await bcrypt.hash(newPassword, 12), owned)
  return lease ? hashed(lease) : withPasswordWorkLease(hashed)
}

/**
 * The same for somebody who has to give their current password. The check counts for
 * the budget of their sign-in. Null when the password is wrong or they have none, and
 * then `work` does not run. `verified` is the account that the check was made for:
 * `work` has to compare it, because the account can change in between.
 *
 * Throws PasswordAdmissionError when the budget refuses or somebody else's password is
 * being checked.
 */
export async function withCurrentPassword<T>(
  account: { id: string; email: string },
  currentPassword: string,
  newPassword: string,
  work: (passwordHash: string, verified: PasswordUser, lease: PasswordMutationLease) => Promise<T>
): Promise<T | null> {
  const verified = await verifyMemberPassword(account.email, currentPassword, {
    publicLogin: false,
    userId: account.id,
  })
  if (!verified) return null
  return withNewPasswordHash(newPassword, (passwordHash, lease) =>
    work(passwordHash, verified, lease)
  )
}
