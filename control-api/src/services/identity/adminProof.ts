import { type DbClient, type DbTransactionClient, withTransaction } from '../../db.js'
import { LogThrottle } from '../../observability/logThrottle.js'
import { rootLogger } from '../../observability/logger.js'
import { markAdminEffect } from './adminEffectMark.js'
import { LegacyAdminAuthorityError } from './authorityMode.js'
import { currentAuthority } from './currentAuthority.js'
import { type LockRequest, busyAfterLockWait, lockPrincipals } from './principalLocks.js'

/**
 * What the token of an administrator who is a member account claims: this user,
 * as an administrator of this `admin_authority_generation`. `iat` is null for a
 * token without an issue time.
 *
 * It is a claim until checkAdminProof or assertProtectedAdmin has compared it
 * with the database.
 */
export type CanonicalAdminProof = {
  kind: 'canonical_admin'
  userId: string
  generation: string
  jti: string
  exp: number
  iat: number | null
}

type StaleCondition =
  | 'authority_not_canonical'
  | 'user_missing'
  | 'user_not_active'
  | 'not_administrator'
  | 'generation_changed'
  | 'expired'
  | 'signed_out'
  | 'issued_before_cutoff'

/**
 * The administrator was one when the request came in, and is not one now. The
 * message does not say why. `condition` is for the log.
 */
export class AdminProofStaleError extends Error {
  readonly status = 401
  readonly code = 'admin_proof_stale'

  constructor(
    readonly condition: StaleCondition,
    readonly userId: string
  ) {
    super('admin_proof_stale')
    this.name = 'AdminProofStaleError'
  }
}

/**
 * The first condition that the proof does not meet, or null.
 *
 * The record is read twice, and both answers have to be `canonical`.
 * currentAuthority compares it with the release floor, which the statement cannot
 * do. The statement reads it again, so that one snapshot covers all conditions. A
 * record that becomes canonical in between was never compared with the floor.
 *
 * - The time is `clock_timestamp()`. `now()` is the start of the transaction,
 *   which may lie before a long wait for a lock.
 * - An issue time has whole seconds, so a token of the second in which sessions
 *   were ended may be older than that. It is refused.
 * - A comparison with a missing value is null, which is not true, so it refuses.
 */
async function staleCondition(
  db: Pick<DbClient, 'query'>,
  proof: CanonicalAdminProof
): Promise<StaleCondition | null> {
  const authority = await currentAuthority(db)
  if (authority.mode === 'unverifiable') {
    throw new LegacyAdminAuthorityError('authority_unverifiable')
  }
  if (authority.mode !== 'canonical') return 'authority_not_canonical'

  const result = await db.query(
    `SELECT CASE
              WHEN u.id IS NULL THEN 'user_missing'
              WHEN u.lifecycle_state <> 'active' THEN 'user_not_active'
              WHEN NOT u.is_administrator THEN 'not_administrator'
              WHEN (u.admin_authority_generation::text = $2) IS NOT TRUE THEN 'generation_changed'
              WHEN (to_timestamp($3) > clock_timestamp()) IS NOT TRUE THEN 'expired'
              WHEN EXISTS (SELECT 1 FROM control_admin_revoked_tokens WHERE jti = $4)
                THEN 'signed_out'
              WHEN a.sessions_valid_after IS NOT NULL
                   AND (to_timestamp($5) > a.sessions_valid_after) IS NOT TRUE
                THEN 'issued_before_cutoff'
            END AS condition
       FROM identity_authority a
       LEFT JOIN users u ON u.id = $1
      WHERE a.mode = 'canonical'`,
    [proof.userId, proof.generation, proof.exp, proof.jti, proof.iat]
  )
  const row = result.rows[0] as { condition: StaleCondition | null } | undefined
  return row ? row.condition : 'authority_not_canonical'
}

// A page whose session has ended keeps asking, so a session gets one line a minute
// for the same condition. The id of the token is only a key in memory. Only tokens
// that this deployment has signed get here, so nobody can use up the keys.
const refusals = new LogThrottle(60_000)

/** The reason is for the operator. The client only learns that it is not signed in. */
function logRefusal(condition: StaleCondition, { jti, userId }: CanonicalAdminProof): void {
  const suppressed = refusals.admit(JSON.stringify([condition, jti]))
  if (suppressed === undefined) return
  rootLogger.info(
    { event: 'admin_proof_refused', condition, userId, suppressed },
    'administrator session refused'
  )
}

/**
 * Whether the proof is good at this moment. Enough for reading. A write needs
 * withProtectedAdmin, because the answer can be out of date right away.
 */
export async function checkAdminProof(
  db: Pick<DbClient, 'query'>,
  proof: CanonicalAdminProof
): Promise<boolean> {
  const condition = await staleCondition(db, proof)
  if (condition === null) return true
  logRefusal(condition, proof)
  return false
}

/**
 * The same question right before a call to something outside, where an exception
 * has to stop what follows. Routes ask it through beforeAdminEffect.
 */
export async function assertCurrentAdmin(
  db: Pick<DbClient, 'query'>,
  proof: CanonicalAdminProof
): Promise<void> {
  const condition = await staleCondition(db, proof)
  if (condition) throw new AdminProofStaleError(condition, proof.userId)
}

/**
 * Keeps two things true until the transaction ends: this person is an
 * administrator, and this session is not signed out. The locks come first: a
 * demotion or a sign-out that began before is then committed or undone, and any
 * other waits. Only then is the proof compared, by a statement of its own, which
 * sees what was committed during the wait.
 *
 * The mode and `sessions_valid_after` are not kept, because this role can only
 * read identity_authority and a row lock needs more. A command that changes the
 * record therefore begins, in a transaction of its own, with
 * `LOCK TABLE identity_authority IN ACCESS EXCLUSIVE MODE`. Every open write has
 * read the table and holds ACCESS SHARE on it until its end, so the command waits
 * for those writes, and later ones wait for the command.
 *
 * Has to be the first statement of the transaction. A row that is locked before
 * is outside the order of lockPrincipals and can end in a deadlock. It must not
 * run inside a savepoint either: ROLLBACK TO SAVEPOINT gives up the locks that
 * were taken inside, and what follows would run without them. No call to a
 * provider, to Kubernetes, to the Registry or for an email may follow while the
 * transaction is open.
 */
export async function assertProtectedAdmin(
  db: DbTransactionClient,
  proof: CanonicalAdminProof,
  locks: LockRequest
): Promise<void> {
  await lockPrincipals(db, locks, proof.userId)
  await assertCurrentAdmin(db, proof)
  markAdminEffect('database')
}

/** Runs `run` in a new transaction that begins with assertProtectedAdmin. */
export async function withProtectedAdmin<T>(
  proof: CanonicalAdminProof,
  locks: LockRequest,
  run: (db: DbTransactionClient) => Promise<T>
): Promise<T> {
  try {
    return await withTransaction(async db => {
      await assertProtectedAdmin(db, proof, locks)
      return run(db)
    })
  } catch (error) {
    throw busyAfterLockWait(error)
  }
}
