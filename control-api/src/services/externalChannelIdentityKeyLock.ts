import type { DbClient } from '../db.js'
import { EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS } from './advisoryLockClasses.js'
import type {
  ExternalChannelIdentityKey,
  ExternalChannelMedium,
} from './externalChannelMediumAdapters.js'

/**
 * The transaction lock of one External channel identity key.
 *
 * Every transaction that writes an identity row takes its locks in this order:
 * the member's `users` row, when it reads or locks it; this lock; the link
 * challenge; the identity rows of the key; the account rows, by ascending id;
 * the preferences; the remembered senders. Two exceptions: the stamp of a check
 * (`stampEmailLink`) is one statement on one identity row and takes no other of
 * these locks; a retirement updates the member's link challenges last, after the
 * account rows. A channel deletion writes no identity row and takes no key lock;
 * it locks account rows in the same ascending order.
 *
 * The ordered locks of the account rows are `FOR NO KEY UPDATE`, so saving a
 * preference that points at one does not wait for a disable. A code confirm
 * locks its one account row `FOR UPDATE` and writes no preference.
 *
 * Row locks are not enough: a key with no identity row yet has nothing to lock,
 * and an email link and a code confirm of that key write the identity and the
 * remembered senders in opposite orders.
 *
 * The caller takes the lock. The shared writers of
 * `externalChannelIdentityService.ts` expect it to be held.
 */
export async function lockExternalChannelIdentityKey(
  db: DbClient,
  medium: ExternalChannelMedium,
  key: ExternalChannelIdentityKey
): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [
    EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS,
    lockName(medium, key),
  ])
}

/**
 * Takes the locks of several keys in ascending order of their hash value, each
 * value once, so that two transactions that share more than one key wait for
 * each other instead of deadlocking.
 */
export async function lockExternalChannelIdentityKeys(
  db: DbClient,
  keys: ReadonlyArray<{ medium: ExternalChannelMedium; key: ExternalChannelIdentityKey }>
): Promise<void> {
  if (keys.length === 0) return
  const hashes = await db.query(
    `SELECT DISTINCT hashtext(name) AS "hash"
       FROM unnest($1::text[]) AS name
      ORDER BY "hash"`,
    [keys.map(({ medium, key }) => lockName(medium, key))]
  )
  for (const row of hashes.rows as Array<{ hash: number }>) {
    await db.query(`SELECT pg_advisory_xact_lock($1, $2)`, [
      EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS,
      row.hash,
    ])
  }
}

function lockName(medium: ExternalChannelMedium, key: ExternalChannelIdentityKey): string {
  return `${medium}:${key.providerScopeId}:${key.providerAccountId}`
}
