import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../../db.js'
import { revokeAllUserSessions } from '../auth/userSessionService.js'
import { revokeControlAdminInvitations } from '../controlAdminInvitationRevocation.js'
import { endOpenPasswordResetsInTransaction } from '../directory/memberAccessEnd.js'
import { findUserByBinding } from './accountBinding.js'
import { type AccountChange, logAccountChange } from './accountChangeLog.js'
import { readAuthority } from './authorityMode.js'
import { readCanonicalConstraints } from './canonicalConstraints.js'
import { type RecoveryKind, recordDesignationEvent } from './designationEvent.js'
import { busyAfterLockWait, lockPrincipals } from './principalLocks.js'

/**
 * Makes a member an administrator again for whoever runs the installation, when no
 * administrator can sign in. It needs the database and nothing else: no provider, no
 * cluster, no service and no session.
 */

export type RecoveryRequest = {
  /** As the release floor of the installation has it, not the database. */
  deploymentId: string
  email: string
  reason: string
  /** Of a new password. Null keeps the one they have. */
  passwordHash: string | null
}

export type RecoveryRefusal =
  | 'legacy_accounts'
  | 'setup_pending'
  | 'authority_unverifiable'
  | 'deployment_mismatch'
  | 'account_rules_not_in_force'
  | 'user_not_found'
  | 'user_retired'

export type RecoveryResult =
  | { outcome: 'changed' | 'already'; userId: string; generation: string }
  | { outcome: 'refused'; code: RecoveryRefusal }

/**
 * Why the database is not one in which an administrator can be recovered, or null.
 *
 * The id from the call takes the place of the release floor: the command runs where the
 * floor is not mounted. So a restored or a wrong database shows here only if the id
 * does not come from the database itself.
 */
async function refusalOf(
  db: Pick<DbClient, 'query'>,
  deploymentId: string
): Promise<RecoveryRefusal | null> {
  const authority = await readAuthority(db, {
    authority: 'canonical',
    deploymentId,
    receiptId: null,
  })
  if (authority.mode !== 'canonical') {
    const reason = authority.mode === 'unverifiable' ? authority.reason : null
    if (reason === 'floor_says_canonical') return 'legacy_accounts'
    return reason === 'deployment_mismatch' ? reason : 'authority_unverifiable'
  }
  if (authority.setup === 'setup_pending') return 'setup_pending'
  return (await readCanonicalConstraints(db)).complete ? null : 'account_rules_not_in_force'
}

/** In the event and in the log, because the designation alone does not show the password. */
const kindOf = ({ passwordHash }: RecoveryRequest): RecoveryKind =>
  passwordHash === null ? 'recovery' : 'recovery_with_new_credential'

const refused = (code: RecoveryRefusal) => ({ outcome: 'refused', code }) as const

/**
 * The one change of the person. The database raises the administrator generation for it,
 * which ends the sessions in Control UI. A new password also raises the version that
 * the sessions of the member have, as every change of it does.
 */
async function writeRecovery(
  db: DbTransactionClient,
  userId: string,
  passwordHash: string | null
): Promise<{ generation: string; lifecycleVersion: string }> {
  const newPassword =
    passwordHash === null
      ? ''
      : `password_hash = $2,
            password_set_at = NOW(),
            lifecycle_version = lifecycle_version + 1,`
  const updated = await db.query(
    `UPDATE users
        SET is_administrator = true,
            ${newPassword}
            updated_at = NOW()
      WHERE id = $1
      RETURNING admin_authority_generation::text AS generation,
                lifecycle_version::text AS "lifecycleVersion"`,
    passwordHash === null ? [userId] : [userId, passwordHash]
  )
  return updated.rows[0] as { generation: string; lifecycleVersion: string }
}

async function recoverInTransaction(
  db: DbTransactionClient,
  request: RecoveryRequest,
  userId: string
): Promise<RecoveryResult> {
  const { deploymentId, email, reason, passwordHash } = request
  await lockPrincipals(db, { population: true, userIds: [userId] })
  const refusal = await refusalOf(db, deploymentId)
  if (refusal) return refused(refusal)
  const person = await findUserByBinding(db, email)
  // Nobody, or by now somebody who is not locked.
  if (person?.userId !== userId) return refused('user_not_found')
  if (person.lifecycleState !== 'active') return refused('user_retired')
  if (person.isAdministrator && passwordHash === null) {
    return { outcome: 'already', userId, generation: person.adminGeneration }
  }

  const { generation, lifecycleVersion } = await writeRecovery(db, userId, passwordHash)
  if (passwordHash !== null) {
    await revokeAllUserSessions(userId, 'password_changed', db, undefined, lifecycleVersion)
    await endOpenPasswordResetsInTransaction(db, userId)
  }
  // An open invitation to them has served its purpose.
  await revokeControlAdminInvitations(db, { memberInvitationsTo: person.email })
  await recordDesignationEvent(db, {
    operator: { namespace: 'deployment_operator', reason },
    userId,
    promoted: true,
    requestId: null,
    detail: kindOf(request),
  })
  return { outcome: 'changed', userId, generation }
}

/**
 * `onOutcomeUnknown` is called when the connection was lost while the transaction was
 * being committed. The same call again finds out: it changes what was not written.
 */
export async function recoverAdministrator(
  request: RecoveryRequest,
  onOutcomeUnknown: () => void = () => {}
): Promise<RecoveryResult> {
  // Asked here first because the address decides whom the transaction locks, and it
  // names one account only where the rules are in force.
  const refusal = await refusalOf(pool, request.deploymentId)
  if (refusal) return refused(refusal)
  const found = await findUserByBinding(pool, request.email)
  if (!found) return refused('user_not_found')

  let change: AccountChange | undefined
  const result = await withTransaction(
    async db => {
      const recovered = await recoverInTransaction(db, request, found.userId)
      if (recovered.outcome === 'changed') {
        change = {
          action: kindOf(request),
          userId: recovered.userId,
          actorKind: 'deployment_operator',
          actorId: null,
          generation: recovered.generation,
        }
      }
      return recovered
    },
    undefined,
    {
      onCommitOutcomeUnknown: () => {
        if (change) logAccountChange({ ...change, outcome: 'unknown' })
        onOutcomeUnknown()
      },
    }
  ).catch(error => {
    throw busyAfterLockWait(error)
  })
  if (change) logAccountChange(change)
  return result
}
