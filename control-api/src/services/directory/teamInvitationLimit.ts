import type { DbClient } from '../../db.js'
import { hasOldAccounts } from '../identity/accountBinding.js'
import { readPerson } from '../identity/designationRules.js'

/**
 * Whether the person gets nothing of their account from an invitation, whatever its
 * purpose, or from a session: no session and no password. An invitation gives them its
 * teams only, if it names any. That is so for an administrator. Somebody who administers a
 * team can have sent the invitation, its link can be older than the address of the
 * administrator, and a session can be older than the mark. They sign in as always, or
 * reset their password with the link of the mail.
 *
 * Whoever accepts an invitation or sets a first password holds the lock on the row of the
 * person until it has written, so a promotion comes before the question or after the write.
 *
 * A release floor that cannot be read does not say that old accounts administer, so an
 * administrator stays protected then.
 */
export async function isProtectedAdministrator(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<boolean> {
  if (await hasOldAccounts()) return false
  return (await readPerson(db, userId))?.isAdministrator === true
}
