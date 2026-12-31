import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../../db.js'
import { MAX_EMAIL_LENGTH } from '../../oidc/memberEligibility.js'
import {
  type ControlAdminEmailChangeRequestRecord,
  isValidAdminEmail,
} from '../adminAuthService.js'
import { revokeControlAdminInvitations } from '../controlAdminInvitationRevocation.js'
import {
  endEmailChangeRequestsInTransaction,
  endInvitationsToFormerAddressInTransaction,
  endOpenPasswordResetsInTransaction,
} from '../directory/memberAccessEnd.js'
import { belongsToAccount, sameBindingKey } from './accountBinding.js'
import { logAccountChange } from './accountChangeLog.js'
import { type CanonicalAdminProof, withProtectedAdmin } from './adminProof.js'
import { lowercasesToAnotherMailbox, sameMailbox } from './canonicalConstraints.js'
import { currentAuthority } from './currentAuthority.js'
import { DesignationError, type Observed, requireGeneration } from './designationRules.js'
import { adminSignInClosed } from './memberAdministrator.js'
import { busyAfterLockWait, lockPrincipals } from './principalLocks.js'

/**
 * With unified accounts the address is what everybody signs in with, so changing it
 * is an action of its own. An administrator changes the address of somebody else at
 * once. Their own changes when they open the link in the mail to the new address, so
 * that a mistake cannot lock them out.
 *
 * Both write the address in one UPDATE. The database raises the generation as an
 * administrator for it, which ends the sessions in Control UI. What was sent to the
 * person before, to set a password or to change the address, ends with it. Their
 * sessions as a member and their links to a sign-in provider stay.
 */

const UNIQUE_VIOLATION = '23505'

/** The unique index of the binding key says whose address it is, also to two at the same moment. */
const isAddressTaken = (error: unknown): boolean => {
  const { code, table } = (error ?? {}) as { code?: unknown; table?: unknown }
  return code === UNIQUE_VIOLATION && table === 'users'
}

/**
 * What to store for a new address that somebody typed, or null when it is none.
 * lower() makes the address of another mailbox out of a few letters, and that one is
 * not what was typed. Nobody can sign in with an address that is too long.
 */
export async function newAddressOf(
  typed: string,
  db: Pick<DbClient, 'query'> = pool
): Promise<string | null> {
  const address = typed.trim()
  if (address.length > MAX_EMAIL_LENGTH || address.includes('\0')) return null
  if (!isValidAdminEmail(address)) return null
  return (await lowercasesToAnotherMailbox(db, address)) ? null : address.toLowerCase()
}

/**
 * Writes the new address, and ends what was sent for the former one. Returns the
 * generation after it. The caller holds the row of the person.
 */
async function writeAddress(
  db: DbTransactionClient,
  { userId, former, address }: { userId: string; former: string; address: string }
): Promise<string> {
  await endOpenPasswordResetsInTransaction(db, userId)
  await endEmailChangeRequestsInTransaction(db, userId)
  const updated = await db.query(
    `UPDATE users
        SET email = $2,
            email_set_at = now(),
            updated_at = now()
      WHERE id = $1::uuid
  RETURNING admin_authority_generation::text AS generation,
            ${sameMailbox('$2::text', '$3::text')} AS "sameMailbox"`,
    [userId, address, former]
  )
  const written = updated.rows[0] as { generation: string; sameMailbox: boolean }
  // As the database compares, which has raised the generation for another mailbox.
  if (!written.sameMailbox) {
    await endInvitationsToFormerAddressInTransaction(db, former, { unifiedAccounts: true })
    await revokeControlAdminInvitations(db, { memberInvitationsTo: former })
  }
  return written.generation
}

export type EmailChangeResult = {
  outcome: 'changed' | 'already'
  userId: string
  email: string
  generation: string
}

/**
 * Changes the address of somebody else. `target` is the person as the administrator
 * saw them. `newEmail` comes from newAddressOf.
 *
 * The address of a removed person can be corrected too. Their row keeps it, so this
 * is how an address becomes free for somebody else.
 */
export async function changeEmail(
  proof: CanonicalAdminProof,
  target: Observed & { email: string },
  newEmail: string
): Promise<EmailChangeResult> {
  const userId = target.userId.toLowerCase()
  const observed = requireGeneration(target.generation)
  let result: EmailChangeResult
  try {
    result = await withProtectedAdmin(proof, { population: false, userIds: [userId] }, async db => {
      const found = await db.query(
        `SELECT email,
                admin_authority_generation::text AS generation,
                (${belongsToAccount('email', '$2::text')}) IS TRUE AS "hasObservedEmail"
           FROM users
          WHERE id = $1::uuid`,
        // No text in PostgreSQL has a zero byte, and asking for one is an error.
        [userId, target.email.includes('\0') ? null : target.email]
      )
      const person = found.rows[0] as
        | { email: string; generation: string; hasObservedEmail: boolean }
        | undefined
      if (!person) throw new DesignationError('not_found')
      if (userId === proof.userId) throw new DesignationError('own_address_needs_confirmation')
      if (person.generation !== observed || !person.hasObservedEmail) {
        throw new DesignationError('target_changed')
      }
      if (person.email === newEmail) {
        return { outcome: 'already', userId, email: newEmail, generation: person.generation }
      }
      const generation = await writeAddress(db, { userId, former: person.email, address: newEmail })
      return { outcome: 'changed', userId, email: newEmail, generation }
    })
  } catch (error) {
    throw isAddressTaken(error) ? new DesignationError('email_already_exists') : error
  }
  if (result.outcome === 'changed') {
    logAccountChange({
      action: 'email_change',
      userId,
      actorKind: proof.kind,
      actorId: proof.userId,
      generation: result.generation,
    })
  }
  return result
}

/** A request of an administrator for their own new address, until it is confirmed. */
export type OwnEmailChange = Omit<ControlAdminEmailChangeRequestRecord, 'adminId' | 'confirmedAt'>

const OWN_CHANGE_COLUMNS = `request.id::text AS id, request.email, request.status,
            request.created_at AS "createdAt", request.expires_at AS "expiresAt"`

/**
 * SQL: `request` can still be confirmed. It names who asked, with both generations of
 * that moment. A new password, another address and a demotion each raise one of them,
 * so none of these can be followed by the change, also when it was undone since.
 */
const CAN_BE_CONFIRMED = `request.status = 'pending'
        AND request.expires_at > clock_timestamp()
        AND person.id = request.subject_user_id
        AND person.is_administrator
        AND person.lifecycle_state = 'active'
        AND person.password_auth_generation = request.subject_password_generation
        AND person.admin_authority_generation = request.subject_admin_generation`

/**
 * Stores the request of an administrator for their own new address. An earlier one
 * ends. So do those that nobody can confirm any more: a pending one keeps its address
 * from everybody else. The transaction has begun with assertProtectedAdmin, with this
 * person among the users it changes.
 */
export async function requestOwnEmailChange(
  db: DbTransactionClient,
  userId: string,
  address: string
): Promise<OwnEmailChange | { error: 'duplicate_email' }> {
  await db.query(
    `UPDATE control_admin_email_change_requests
        SET status = 'revoked'
      WHERE status = 'pending'
        AND (subject_user_id = $1::uuid
             OR id NOT IN (SELECT request.id
                             FROM control_admin_email_change_requests request, users person
                            WHERE ${CAN_BE_CONFIRMED}))`,
    [userId]
  )
  const others = await db.query(
    `SELECT 1 FROM users WHERE ${sameBindingKey('email', '$1::text')} AND id <> $2::uuid LIMIT 1`,
    [address, userId]
  )
  if (others.rows.length > 0) return { error: 'duplicate_email' }
  // A conflict is the pending request of another administrator for the same address.
  const inserted = await db.query(
    `INSERT INTO control_admin_email_change_requests AS request
            (email, subject_user_id, subject_password_generation, subject_admin_generation)
     SELECT $2, id, password_auth_generation, admin_authority_generation
       FROM users
      WHERE id = $1::uuid
         ON CONFLICT DO NOTHING
  RETURNING ${OWN_CHANGE_COLUMNS}`,
    [userId, address]
  )
  return (inserted.rows[0] as OwnEmailChange | undefined) ?? { error: 'duplicate_email' }
}

/** The request of this administrator that waits for its confirmation. */
export async function pendingOwnEmailChange(userId: string): Promise<OwnEmailChange | null> {
  const found = await pool.query(
    `SELECT ${OWN_CHANGE_COLUMNS}
       FROM control_admin_email_change_requests request, users person
      WHERE person.id = $1::uuid
        AND ${CAN_BE_CONFIRMED}`,
    [userId]
  )
  return (found.rows[0] as OwnEmailChange | undefined) ?? null
}

/** Whether the link for this request and address can be confirmed now. */
export async function canConfirmOwnEmailChange(requestId: string, email: string): Promise<boolean> {
  const found = await pool.query(
    `SELECT 1
       FROM control_admin_email_change_requests request, users person
      WHERE request.id = $1
        AND ${sameBindingKey('request.email', '$2::text')}
        AND ${CAN_BE_CONFIRMED}`,
    [requestId, email]
  )
  return found.rows.length > 0
}

export type OwnEmailConfirmation =
  | { status: 'changed' | 'already_confirmed'; email: string }
  | { error: 'duplicate_email' | 'not_found' }

/**
 * Gives the administrator who asked for it the new address. Whoever opens the link has
 * no session and gets none: the signed link and the request say who it is.
 */
export async function confirmOwnEmailChange(
  requestId: string,
  email: string
): Promise<OwnEmailConfirmation> {
  // Read without a lock, only to know whom to lock.
  const asked = await pool.query(
    `SELECT subject_user_id::text AS "userId"
       FROM control_admin_email_change_requests
      WHERE id = $1`,
    [requestId]
  )
  const userId = (asked.rows[0] as { userId: string | null } | undefined)?.userId
  if (!userId) return { error: 'not_found' }

  let generation: string | undefined
  let result: OwnEmailConfirmation
  try {
    result = await withTransaction(async db => {
      await lockPrincipals(db, { population: false, userIds: [userId] })
      if (adminSignInClosed(await currentAuthority(db))) return { error: 'not_found' }

      const found = await db.query(
        `SELECT request.email AS address, person.email AS former
           FROM control_admin_email_change_requests request, users person
          WHERE request.id = $1
            AND ${sameBindingKey('request.email', '$2::text')}
            AND ${CAN_BE_CONFIRMED}
            FOR UPDATE OF request`,
        [requestId, email]
      )
      const change = found.rows[0] as { address: string; former: string } | undefined
      if (!change) return readConfirmed(db, requestId, email)

      const { address, former } = change
      if (address !== former) {
        generation = await writeAddress(db, { userId, former, address })
      }
      await db.query(
        `UPDATE control_admin_email_change_requests
            SET status = 'confirmed',
                confirmed_at = now()
          WHERE id = $1`,
        [requestId]
      )
      return { status: 'changed', email: address }
    })
  } catch (error) {
    if (isAddressTaken(error)) return { error: 'duplicate_email' }
    throw busyAfterLockWait(error)
  }
  if (generation !== undefined) {
    logAccountChange({
      action: 'email_change',
      userId,
      actorKind: 'canonical_admin',
      actorId: userId,
      generation,
    })
  }
  return result
}

/** The link was opened a second time, and the address is still the one that it gave. */
async function readConfirmed(
  db: DbTransactionClient,
  requestId: string,
  email: string
): Promise<OwnEmailConfirmation> {
  const found = await db.query(
    `SELECT person.email
       FROM control_admin_email_change_requests request
       JOIN users person ON person.id = request.subject_user_id
      WHERE request.id = $1
        AND request.status = 'confirmed'
        AND ${sameBindingKey('request.email', '$2::text')}
        AND ${sameBindingKey('person.email', 'request.email')}`,
    [requestId, email]
  )
  const person = found.rows[0] as { email: string } | undefined
  return person ? { status: 'already_confirmed', email: person.email } : { error: 'not_found' }
}
