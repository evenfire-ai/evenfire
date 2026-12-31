import type { DbClient } from '../../db.js'
import { MAX_EMAIL_LENGTH, isPlausibleEmail } from '../../oidc/memberEligibility.js'
import { stableStringify } from '../../utils/stableStringify.js'
import { sha256 } from '../identityMigration/shared.js'
import { findUserByBinding, storedAddressWithUnifiedAccounts } from './accountBinding.js'

/**
 * What the switch has to know about the stored addresses. Before it an address is
 * compared letter by letter, and afterwards by its binding key, without capitals and
 * outer spaces. Nothing here returns an address.
 */

type Db = Pick<DbClient, 'query'>

/** Why somebody has to look at an address before the switch. */
export type AddressRemark =
  /** Not what a sign-in makes of it: trimmed and in lower case. */
  | 'not_trimmed_lower_case'
  /** With capitals or outer spaces as well, no sign-in finds it by its key. */
  | 'letters_outside_ascii'
  /** PostgreSQL makes the address of another mailbox out of it. */
  | 'key_depends_on_collation'

export type ReviewedAddresses = {
  /**
   * Over exactly this list and the hash of each address, so that it is another one as
   * soon as a listed account has another address. The evidence repeats it once every
   * address was looked at.
   */
  digest: string
  accounts: { userId: string; remarks: AddressRemark[] }[]
}

const OUTSIDE_ASCII = /[^\x00-\x7f]/

/** What a password sign-in compares, see validatePasswordLogin and verifyMemberPassword. */
const asTypedAtSignIn = (email: string) => email.trim().toLowerCase()

/** The accounts, retired ones too, whose address needs a look. */
export async function reviewAddresses(db: Db): Promise<ReviewedAddresses> {
  const found = await db.query(
    `SELECT id::text AS id, email,
            lower(btrim(email)) IS DISTINCT FROM lower(btrim(email) COLLATE "C") AS "keyDiffers"
       FROM users
      ORDER BY id`
  )
  const rows = found.rows as { id: string; email: string; keyDiffers: boolean }[]
  const listed = rows.flatMap(({ id, email, keyDiffers }) => {
    const remarks: AddressRemark[] = []
    if (email !== asTypedAtSignIn(email)) {
      remarks.push('not_trimmed_lower_case')
      if (OUTSIDE_ASCII.test(email)) remarks.push('letters_outside_ascii')
    }
    if (keyDiffers) remarks.push('key_depends_on_collation')
    return remarks.length > 0 ? [{ userId: id, remarks, address: sha256(email) }] : []
  })
  return {
    digest: sha256(`identity-activation-addresses-v1:${stableStringify(listed)}`),
    accounts: listed.map(({ userId, remarks }) => ({ userId, remarks })),
  }
}

/**
 * The accounts that share a binding key, retired ones included. The unique index of the
 * key would refuse them without saying which they are.
 *
 * An account that the switch creates cannot be one of them: the preparation asks a
 * person as soon as a member has a spelling of the address of an administrator.
 */
export async function findCollisions(db: Db): Promise<string[][]> {
  const found = await db.query(
    `SELECT array_agg(id::text ORDER BY id) AS ids
       FROM users
      GROUP BY lower(btrim(email))
     HAVING count(*) > 1
      ORDER BY 1`
  )
  return (found.rows as { ids: string[] }[]).map(({ ids }) => ids)
}

/**
 * Whether a sign-in with unified accounts finds exactly this account by its own
 * address. It asks the functions of the sign-in itself. `byProvider` is the lookup for
 * an address that a provider has sent; a provider can send only a plausible one.
 */
export async function isFoundAtSignIn(
  db: Db,
  account: { userId: string; email: string },
  byProvider: (db: Db, email: string) => Promise<string | undefined>
): Promise<boolean> {
  const { userId, email } = account
  if (email.trim().length > MAX_EMAIL_LENGTH) return false
  // The password sign-in reads the account whose stored address equals this one.
  if ((await storedAddressWithUnifiedAccounts(asTypedAtSignIn(email), db)) !== email) return false
  const claimed = email.trim()
  return !isPlausibleEmail(claimed) || (await byProvider(db, claimed)) === userId
}

/** For isFoundAtSignIn while the rules of unified accounts are not in force yet. */
export const byBindingKey = async (db: Db, email: string): Promise<string | undefined> =>
  (await findUserByBinding(db, email))?.userId
