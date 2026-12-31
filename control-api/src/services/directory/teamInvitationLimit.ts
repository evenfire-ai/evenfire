import type { DbClient } from '../../db.js'
import { oldAccountsAreRecorded } from '../identity/accountBinding.js'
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
 * Only a release floor without keys and a record of old accounts together say that old
 * accounts administer. So an administrator stays protected while the floor cannot be read,
 * and when it was lost after the switch.
 */
export async function isProtectedAdministrator(
  db: Pick<DbClient, 'query'>,
  userId: string
): Promise<boolean> {
  if (await oldAccountsAreRecorded(db)) return false
  return (await readPerson(db, userId))?.isAdministrator === true
}
