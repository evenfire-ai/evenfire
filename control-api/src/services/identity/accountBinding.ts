import { type DbClient, pool } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { isPlausibleEmail } from '../../oidc/memberEligibility.js'
import { cachedIdentityFloor } from './authorityMode.js'
import {
  EMAIL_KEY_IN_FORCE,
  sameMailbox,
  sameMailboxWithBindingKey,
} from './canonicalConstraints.js'
import { currentAuthority } from './currentAuthority.js'

const logger = rootLogger.child({ module: 'account-binding' })

/** The member account that an address belongs to, whether it can sign in or not. */
export type BindingMatch = {
  userId: string
  /** As it is stored, so with its capitals and outer spaces. */
  email: string
  lifecycleState: string
  isAdministrator: boolean
  /** Both as decimal text: a number loses digits above 2^53. */
  adminGeneration: string
  passwordGeneration: string
}

/**
 * Several accounts have the address, which the rules of unified accounts forbid.
 * An error and not null, because null means that the address is free. The message
 * does not have the address, because it is logged.
 */
export class AmbiguousAddressError extends Error {
  readonly code = 'AMBIGUOUS_ACCOUNT_ADDRESS'

  constructor() {
    super('AMBIGUOUS_ACCOUNT_ADDRESS: an address belongs to more than one account')
    this.name = 'AmbiguousAddressError'
  }
}

/**
 * SQL: the account that stores `stored` is the one that the address `given` belongs
 * to. Only for a `given` of which usesBindingKey is true.
 */
export const belongsToAccount = (stored: string, given: string) =>
  `lower(btrim(${stored})) = lower(btrim(${given})) AND ${sameMailbox(stored, given)}`

/** SQL: the same address, for an invitation and an account or for two spellings of one. */
export const sameBindingKey = (one: string, other: string) =>
  `lower(btrim(${one})) = lower(btrim(${other}))`

/**
 * Whether nobody else can get this address, because an account has its key. The key
 * itself decides, so this can be true where findUserByBinding finds nobody.
 */
export async function isBindingKeyTaken(
  db: Pick<DbClient, 'query'>,
  address: string
): Promise<boolean> {
  const found = await db.query(
    `SELECT 1 FROM users WHERE ${sameBindingKey('email', '$1::text')} LIMIT 1`,
    [address]
  )
  return found.rows.length > 0
}

/** Whether the release floor says that there are old accounts. That takes no query. */
export async function hasOldAccounts(): Promise<boolean> {
  const floor = await cachedIdentityFloor()
  return floor !== 'unreadable' && floor.authority === null
}

/**
 * Whether old accounts administer for certain: the release floor has no keys, and the
 * database has recorded them. A floor that was lost after the switch has no keys either,
 * so whoever could give an account away, or remove it, asks this and not hasOldAccounts.
 */
export async function oldAccountsAreRecorded(db: Pick<DbClient, 'query'>): Promise<boolean> {
  if (!(await hasOldAccounts())) return false
  const recorded = await db.query('SELECT mode FROM identity_authority')
  return (recorded.rows[0] as { mode?: unknown } | undefined)?.mode === 'legacy'
}

/**
 * Whether accounts are unified, so that an address belongs to one of them by its
 * binding key. False while that cannot be verified: what members do then goes on as
 * it was. The release floor alone says that there are old accounts, so a deployment
 * with them gets no query for this.
 */
export async function hasUnifiedAccounts(db: Pick<DbClient, 'query'> = pool): Promise<boolean> {
  const floor = await cachedIdentityFloor()
  if (floor === 'unreadable' || floor.authority === null) return false
  return (await currentAuthority(db)).mode === 'canonical'
}

/**
 * Whether an account is found by the binding key of this address. What is no address
 * in printable ASCII is compared as before accounts were unified, because lower()
 * turns some other letters into one of ASCII.
 */
export async function usesBindingKey(
  address: string,
  db: Pick<DbClient, 'query'> = pool
): Promise<boolean> {
  return isPlausibleEmail(address.trim()) && (await hasUnifiedAccounts(db))
}

/**
 * SQL: an invitation is for this address, in a sign-in through a provider. `before` is
 * the condition from before accounts were unified, and the only one with old accounts.
 *
 * It asks for the key and not who administers, because the same sign-in finds the
 * account by the key (sameMailboxWithBindingKey). While the authority cannot be
 * verified, it would otherwise find the person and miss their invitation.
 */
export async function invitedAddressAtSignIn(
  before: string,
  invited: string,
  given: string
): Promise<string> {
  if (await hasOldAccounts()) return before
  return `CASE WHEN ${EMAIL_KEY_IN_FORCE}
             THEN ${belongsToAccount(invited, given)}
             ELSE ${before} END`
}

/**
 * SQL: a row of `users` has the address that a provider sent, for one of which
 * usesBindingKey is false. It is the comparison from before accounts were unified.
 * Where the key is in force, it does not take the address of another mailbox for the
 * stored one, as at a sign-in through a provider.
 */
export async function hasProviderAddressWithoutKey(parameter: string): Promise<string> {
  const before = `lower(email) = lower(${parameter})`
  if (await hasOldAccounts()) return before
  return `${before} AND ${sameMailboxWithBindingKey('email', parameter)}`
}

/**
 * SQL: a row of `users` has the address that a provider sent. `parameter` stands for
 * it in the statement, and `address` is its value.
 */
export async function hasProviderAddress(
  db: Pick<DbClient, 'query'>,
  parameter: string,
  address: string
): Promise<string> {
  return (await usesBindingKey(address, db))
    ? belongsToAccount('email', parameter)
    : hasProviderAddressWithoutKey(parameter)
}

/**
 * The account that has this address as its binding key, `lower(btrim(email))`, or
 * null. PostgreSQL compares, so that this is the comparison of the unique index.
 *
 * `email` may be anything that somebody typed. What is no address in printable
 * ASCII finds nobody, with the same statement: lower() turns some other letters
 * into one of ASCII, and the mailbox would then be that of somebody else.
 *
 * A password sign-in cannot rely on that for the Kelvin sign (U+212A). It has put
 * the address in lower case before, and JavaScript makes a k of the sign. So the
 * account with the k is found. That needs the password of its owner, and counts
 * for the budget of the same address.
 */
export async function findUserByBinding(
  db: Pick<DbClient, 'query'>,
  email: string
): Promise<BindingMatch | null> {
  const address = email.trim()
  const result = await db.query(
    `SELECT id::text AS "userId",
            email,
            lifecycle_state AS "lifecycleState",
            is_administrator AS "isAdministrator",
            admin_authority_generation::text AS "adminGeneration",
            password_auth_generation::text AS "passwordGeneration"
       FROM users
      WHERE ${belongsToAccount('email', '$1::text')}
      LIMIT 2`,
    [isPlausibleEmail(address) ? address : null]
  )
  const [match, another] = result.rows as BindingMatch[]
  if (another) {
    logger.error(
      { event: 'account_address_ambiguous', userIds: [match!.userId, another.userId] },
      'an address belongs to more than one account, so none of them is used'
    )
    throw new AmbiguousAddressError()
  }
  return match ?? null
}

/**
 * What `users.email` has to equal for somebody who signs in with this address,
 * which is trimmed and in lower case. Null equals nothing, so nobody is found.
 *
 * - With the old administrator accounts, and while it cannot be verified who
 *   administers: the address itself.
 * - With unified accounts: the address as the account stores it. Without such an
 *   account it is the address itself again. That finds the members whose address
 *   has letters outside ASCII, as it always did, and nobody else.
 */
export async function storedAddressOf(
  address: string,
  db: Pick<DbClient, 'query'> = pool
): Promise<string | null> {
  return (await hasUnifiedAccounts(db)) ? storedAddressWithUnifiedAccounts(address, db) : address
}

/** storedAddressOf with unified accounts, for the switch to them, which is not made yet. */
export async function storedAddressWithUnifiedAccounts(
  address: string,
  db: Pick<DbClient, 'query'>
): Promise<string | null> {
  try {
    const match = await findUserByBinding(db, address)
    if (match) return match.email
  } catch (error) {
    // It is logged. Whoever signs in gets the answer of a wrong password.
    if (error instanceof AmbiguousAddressError) return null
    throw error
  }
  // No text in PostgreSQL has a zero byte, and asking for one is an error.
  return address.includes('\0') ? null : address
}
