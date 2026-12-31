import type { DbTransactionClient } from '../../db.js'
import {
  IDENTITY_POPULATION_LOCK_CLASS,
  IDENTITY_PRINCIPAL_LOCK_CLASS,
} from '../advisoryLockClasses.js'

/**
 * What a transaction locks before it changes who somebody is or what they may
 * do. `population` is for a change that depends on who all the administrators
 * are. `userIds` are the users that it changes.
 *
 * `removed` is the one of them who is removed. `lockAccess` locks what others hold
 * while they wait for the row of that person (lockMemberAccessWriters). It runs
 * between the places in line and the rows, and not earlier: a write of an
 * administrator takes the places first and those locks after them.
 */
export type LockRequest = {
  population: boolean
  userIds: string[]
  removed?: { userId: string; lockAccess: (db: DbTransactionClient) => Promise<void> }
}

/**
 * How long a statement of such a transaction waits for a lock. After that the
 * request ends, gives its connection back to all others and can be repeated.
 */
const LOCK_WAIT_LIMIT_MS = 5_000

/**
 * How long such a transaction may stand still between two statements. PostgreSQL
 * then ends its session, which undoes everything and gives the locks back.
 *
 * It has to be lower than the limit for a lock. Whoever waits for a write that
 * hangs, for example with a demotion, then gets the lock when this limit ends the
 * write. The other way round they would give up first and have to try again.
 */
const IDLE_LIMIT_MS = 4_000

const LOCK_NOT_AVAILABLE = '55P03'
const DEADLOCK_DETECTED = '40P01'
const QUERY_CANCELED = '57014'

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

/**
 * A lock was not free in time, or two transactions waited for each other. Nothing
 * was written, so the request can be repeated. `sqlState` says what ended the wait:
 * the limit for the lock, the limit for the statement, or the deadlock.
 */
export class IdentityBusyError extends Error {
  readonly status = 503
  readonly code = 'identity_busy'
  readonly sqlState: unknown

  constructor(cause: unknown) {
    super('identity_busy', { cause })
    this.name = 'IdentityBusyError'
    this.sqlState = codeOf(cause)
  }
}

/**
 * What to throw for an error of a transaction that has called lockPrincipals:
 * its limit holds for every lock that the transaction waits for later. PostgreSQL
 * has undone the transaction that it ends for a deadlock.
 */
export const busyAfterLockWait = (error: unknown): unknown =>
  codeOf(error) === LOCK_NOT_AVAILABLE || codeOf(error) === DEADLOCK_DETECTED
    ? new IdentityBusyError(error)
    : error

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// PostgreSQL accepts more spellings of a UUID than one. Two spellings of one
// person would be locked twice, and sorted into two places.
function userIdOf(value: string): string {
  const id = value.toLowerCase()
  if (!USER_ID.test(id)) throw new TypeError('not a user id')
  return id
}

/**
 * Takes the locks in the one order that every transaction has to follow: the
 * population, a place in line for each user, the access of a removed person, the
 * `users` rows by ascending id, then whatever else the transaction locks. `actorId`
 * is the administrator who acts. They are locked shared, so that several of their
 * writes run together. Whoever is in `userIds` is locked exclusively, the actor
 * too: raising a shared lock later would be a deadlock between two requests of the
 * same person.
 *
 * The row lock keeps out every other writer of `users`. It is not enough for a
 * change of the actor, because PostgreSQL lets a new shared row lock join those
 * that are held while an exclusive one waits: an administrator who writes without
 * a pause could put off their own demotion or sign-out. Advisory locks are given
 * out in the order of the requests, so a write that comes after the change waits
 * behind it. For the same reason a transaction must not wait for another one that
 * locks the same user.
 *
 * The exclusive row lock is `NO KEY UPDATE`. An insert of a row that refers to a
 * user locks that user `FOR KEY SHARE`, and `UPDATE` would wait for every such
 * transaction. One that locks the user `FOR SHARE` can still delay a change, for
 * example in passwordCredentialVerification.ts and
 * workflowAuthorityBindingService.ts. New references are not kept out: a change
 * that relies on there being none has to lock the row `FOR UPDATE` as well. A
 * removal does, and `removed` gets that lock here at once. Raised later, it would
 * be a deadlock with a transaction that has stored something about the person and
 * then wants to change their row.
 *
 * Two ids can have the same key. So the keys are sorted, not the ids, and each is
 * taken once, in the stronger mode. A row has one lock mode per statement, so
 * each gets its own statement, and the order is the order of the statements. As
 * text in lower case, ids sort like the `uuid` type does.
 *
 * The transaction gets both limits before its first lock, and keeps a limit that
 * is lower already. Zero means that there is none.
 */
export async function lockPrincipals(
  db: DbTransactionClient,
  { population, userIds, removed }: LockRequest,
  actorId?: string
): Promise<void> {
  const changed = new Set(userIds.map(userIdOf))
  const everyone = new Set(changed)
  if (actorId !== undefined) everyone.add(userIdOf(actorId))
  const ids = [...everyone].sort()
  const removedId = removed && userIdOf(removed.userId)

  try {
    await db.query(
      `SELECT set_config(name, ms::text, true)
         FROM (VALUES ('lock_timeout', $1::int),
                      ('idle_in_transaction_session_timeout', $2::int)) AS wanted(name, ms)
        WHERE (SELECT setting::bigint FROM pg_settings WHERE pg_settings.name = wanted.name)
              NOT BETWEEN 1 AND ms`,
      [LOCK_WAIT_LIMIT_MS, IDLE_LIMIT_MS]
    )
    const taken = await db.query(
      `SELECT current_setting('transaction_isolation') AS isolation,
              CASE WHEN exclusive THEN pg_advisory_xact_lock(class, key)
                   ELSE pg_advisory_xact_lock_shared(class, key)
              END
         FROM (
           SELECT class, key, bool_or(exclusive) AS exclusive
             FROM (
               SELECT 1 AS step, $1::int AS class, 0 AS key, true AS exclusive WHERE $2
               UNION ALL
               SELECT 2, $3::int, hashtext(id), exclusive
                 FROM unnest($4::text[], $5::boolean[]) AS principal(id, exclusive)
             ) AS wanted
            GROUP BY step, class, key
            ORDER BY step, key
         ) AS ordered`,
      [
        IDENTITY_POPULATION_LOCK_CLASS,
        population,
        IDENTITY_PRINCIPAL_LOCK_CLASS,
        ids,
        ids.map(id => changed.has(id)),
      ]
    )
    // With one snapshot for the whole transaction, what was committed during the
    // wait would stay invisible.
    for (const { isolation } of taken.rows as { isolation: string }[]) {
      if (isolation !== 'read committed') {
        throw new Error('the locks of a user need a READ COMMITTED transaction')
      }
    }

    await removed?.lockAccess(db)

    for (const id of ids) {
      const mode = id === removedId ? 'UPDATE' : changed.has(id) ? 'NO KEY UPDATE' : 'SHARE'
      await db.query(`SELECT 1 FROM users WHERE id = $1 FOR ${mode}`, [id])
    }
  } catch (error) {
    // The limit counts for each lock, so one statement with several waits can
    // reach the statement timeout first. These statements do little but wait.
    throw codeOf(error) === QUERY_CANCELED ? new IdentityBusyError(error) : busyAfterLockWait(error)
  }
}
