import { createHash, randomUUID } from 'node:crypto'
import type { DbTransactionClient } from '../../db.js'
import { revokeControlAdminInvitations } from '../controlAdminInvitationRevocation.js'
import { lockMemberAccessWriters } from '../directory/memberAccessEnd.js'
import {
  type RetireDesktopUserResult,
  logRetirement,
  readFormerAccountReceipt,
  requireIdempotencyKey,
  retireByAdministratorInTransaction,
} from '../directory/users.js'
import { logAccountChange } from './accountChangeLog.js'
import { type CanonicalAdminProof, withProtectedAdmin } from './adminProof.js'
import { endAdministrationInTransaction } from './administrationEnd.js'
import { recordDesignationEvent } from './designationEvent.js'
import {
  type Confirmation,
  DesignationError,
  type Observed,
  requireAnotherAdministrator,
  requireConfirmation,
  requireGeneration,
  requireObserved,
} from './designationRules.js'

/**
 * With unified accounts an administrator is a member account with a mark. This is
 * where an administrator gives the mark to somebody, takes it away, or removes a
 * person.
 *
 * All three take the population lock, so that two of them have one order, and lock
 * the person before they read them. Every refusal comes after that. What an
 * administrator saw is named by the generation: the database raises it with every
 * change of the person's authority, so a request that arrives late changes nothing.
 */

export type DesignationResult = {
  outcome: 'changed' | 'already'
  userId: string
  generation: string
}

/** Who changes what. `confirm` is null for a promotion, which takes nothing away. */
type DesignationRequest = {
  admin: { userId: string; generation: string }
  target: Observed
  confirm: Confirmation | null
  idempotencyKey: string
  requestId: string | null
}

export type RetirementRequest = {
  userId: string
  /** What the request says it saw and confirmed. A retry from before the switch has neither. */
  observedGeneration: unknown
  confirm: unknown
  reason: string
  idempotencyKey: string
  requestId: string | null
}

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

/**
 * The name of both changes in the receipts. It is one, because the name is part of
 * the key there: with two, the same Idempotency-Key would work for a promotion and
 * for a demotion.
 */
export const DESIGNATION_OPERATION = 'change_designation'

/**
 * What a stored receipt is compared with, so the order of the fields is fixed. The
 * confirmation is null for a promotion, which takes nothing away.
 */
const designationIntent = ({ userId, generation }: Observed, confirm: Confirmation | null) =>
  sha256(
    JSON.stringify({
      action: confirm === null ? 'promote' : 'demote',
      userId,
      observedGeneration: generation,
      confirm,
    })
  )

/**
 * Whether the request of a receipt has promoted or demoted. A receipt does not say it,
 * but its intent is the hash of the one or of the other, made of what the result has:
 * a change has raised the generation that was observed by one. Null when it is neither.
 */
export function designationOf(intent: string, result: DesignationResult) {
  const { outcome, userId, generation } = result
  const observed = {
    userId,
    generation: outcome === 'changed' ? String(BigInt(generation) - BigInt(1)) : generation,
  }
  if (intent === designationIntent(observed, null)) return 'promoted'
  if (intent === designationIntent(observed, { action: 'demote', userId })) return 'demoted'
  return null
}

/**
 * The answer of the same request from before, or null. The key belongs to the
 * administrator, whoever the request is about.
 */
async function readReceipt(
  db: DbTransactionClient,
  request: DesignationRequest,
  receipt: { key: string; intent: string }
): Promise<DesignationResult | null> {
  const found = await db.query(
    `SELECT intent_fingerprint AS intent, result
       FROM admin_operation_receipts
      WHERE actor_user_id = $1::uuid AND operation = $2 AND idempotency_key_hash = $3`,
    [request.admin.userId, DESIGNATION_OPERATION, receipt.key]
  )
  const row = found.rows[0] as { intent: string; result: DesignationResult } | undefined
  if (!row) return null
  if (row.intent !== receipt.intent) throw new DesignationError('idempotency_key_reused')
  return row.result
}

/**
 * Gives or takes the mark, in a transaction that has begun with assertProtectedAdmin
 * for the population and this person. `changed` is false for a replay as well.
 */
export async function changeDesignationInTransaction(
  db: DbTransactionClient,
  request: DesignationRequest
): Promise<{ result: DesignationResult; changed: boolean }> {
  const { admin, target, confirm, requestId } = request
  const promotes = confirm === null
  const receipt = {
    key: sha256(request.idempotencyKey),
    intent: designationIntent(target, confirm),
  }
  const earlier = await readReceipt(db, request, receipt)
  if (earlier) return { result: earlier, changed: false }

  const person = await requireObserved(db, target, promotes ? undefined : admin.userId)
  const changed = person.isAdministrator !== promotes
  const generation = changed
    ? await writeDesignation(db, { admin, target, promotes, requestId })
    : person.generation

  const result: DesignationResult = {
    outcome: changed ? 'changed' : 'already',
    userId: target.userId,
    generation,
  }
  await db.query(
    `INSERT INTO admin_operation_receipts
       (actor_user_id, operation, idempotency_key_hash, intent_fingerprint, result)
     VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
    [admin.userId, DESIGNATION_OPERATION, receipt.key, receipt.intent, JSON.stringify(result)]
  )
  return { result, changed }
}

/** Returns the generation after the change. */
async function writeDesignation(
  db: DbTransactionClient,
  change: Pick<DesignationRequest, 'admin' | 'target' | 'requestId'> & { promotes: boolean }
): Promise<string> {
  const { admin, target, promotes, requestId } = change
  const operationId = randomUUID()
  if (!promotes) {
    await requireAnotherAdministrator(db, target.userId)
    await endAdministrationInTransaction(db, {
      userId: target.userId,
      byUserId: admin.userId,
      demoted: true,
      reason: 'administrator_demoted',
      requestId,
      operationId,
    })
  }
  const updated = await db.query(
    `UPDATE users
        SET is_administrator = $2,
            updated_at = NOW()
      WHERE id = $1::uuid
  RETURNING admin_authority_generation::text AS generation, email`,
    [target.userId, promotes]
  )
  const { generation, email } = updated.rows[0] as { generation: string; email: string }
  // users_admin_generation_guard raises it. Without a new number a session from an
  // earlier time as an administrator would be good again.
  if (generation === target.generation) {
    throw new Error('the administrator generation did not change with the designation')
  }
  // An open invitation to them has served its purpose.
  if (promotes) await revokeControlAdminInvitations(db, { memberInvitationsTo: email })
  await recordDesignationEvent(db, {
    operator: { namespace: 'canonical_admin', id: admin.userId, generation: admin.generation },
    userId: target.userId,
    promoted: promotes,
    requestId,
    operationId,
  })
  return generation
}

async function changeDesignation(
  proof: CanonicalAdminProof,
  request: Omit<DesignationRequest, 'admin'>,
  precondition?: (db: DbTransactionClient) => Promise<void>
): Promise<DesignationResult> {
  const idempotencyKey = requireIdempotencyKey(request.idempotencyKey)
  const { result, changed } = await withProtectedAdmin(
    proof,
    { population: true, userIds: [request.target.userId] },
    async db => {
      await precondition?.(db)
      return changeDesignationInTransaction(db, { ...request, idempotencyKey, admin: proof })
    }
  )
  if (changed) {
    logAccountChange({
      action: request.confirm === null ? 'promote' : 'demote',
      userId: result.userId,
      actorKind: proof.kind,
      actorId: proof.userId,
      generation: result.generation,
    })
  }
  return result
}

const observedBy = ({ userId, generation }: Observed): Observed => ({
  userId: userId.toLowerCase(),
  generation: requireGeneration(generation),
})

/**
 * Makes a member an administrator. Their sessions as a member stay those of a member.
 * `precondition` runs under the locks before anything else, and refuses by throwing.
 */
export async function promoteUser(
  proof: CanonicalAdminProof,
  target: Observed,
  idempotencyKey: string,
  requestId: string | null = null,
  precondition?: (db: DbTransactionClient) => Promise<void>
): Promise<DesignationResult> {
  return changeDesignation(
    proof,
    { target: observedBy(target), confirm: null, idempotencyKey, requestId },
    precondition
  )
}

/**
 * Makes an administrator an ordinary member again. What they hold only as an
 * administrator ends (endAdministrationInTransaction), and the new generation ends
 * their sessions as one. Everything else of the account stays.
 */
export async function demoteUser(
  proof: CanonicalAdminProof,
  target: Observed,
  confirm: Confirmation,
  idempotencyKey: string,
  requestId: string | null = null
): Promise<DesignationResult> {
  return changeDesignation(proof, {
    confirm: requireConfirmation(confirm, 'demote', target.userId),
    target: observedBy(target),
    idempotencyKey,
    requestId,
  })
}

/**
 * Removes a person, administrator or not, and leaves their row as retired.
 *
 * lockMemberAccessWriters is a step of the locks, because a write of an administrator
 * locks people first and the rows of their access after them. It can wait for a
 * connector that is being refreshed. Until then these wait too: promotions, demotions
 * and removals by administrators, what changes this person or the administrator who
 * acts, and what this person saves for others as an administrator.
 */
export async function retireUser(
  proof: CanonicalAdminProof,
  request: RetirementRequest
): Promise<RetireDesktopUserResult> {
  const { reason, idempotencyKey, requestId } = request
  const userId = request.userId.toLowerCase()
  let confirm: Confirmation
  let target: Observed
  try {
    confirm = requireConfirmation(request.confirm, 'retire', userId)
    target = observedBy({ userId, generation: request.observedGeneration as string })
  } catch (refusal) {
    // It may repeat a request that was made with the old account of this administrator.
    const former = await withProtectedAdmin(proof, { population: false, userIds: [] }, db =>
      readFormerAccountReceipt(db, proof.userId, userId, reason, idempotencyKey)
    )
    if (former) return former
    throw refusal
  }
  const result = await withProtectedAdmin(
    proof,
    {
      population: true,
      userIds: [userId],
      removed: { userId, lockAccess: db => lockMemberAccessWriters(db, userId) },
    },
    db =>
      retireByAdministratorInTransaction(db, {
        admin: { userId: proof.userId, generation: proof.generation },
        target,
        confirm,
        reason,
        idempotencyKey,
        requestId,
      })
  )
  logRetirement(
    { kind: 'canonical_admin', userId: proof.userId, generation: proof.generation },
    result
  )
  return result
}
