import bcrypt from 'bcryptjs'
import { type DbClient, type DbTransactionClient, pool } from '../../db.js'
import { withCurrentPassword, withNewPasswordHash } from '../auth/newPasswordHash.js'
import { PasswordAdmissionError } from '../auth/passwordAdmissionError.js'
import { type MemberPasswordWorkLease, runPasswordMutation } from '../auth/passwordWorkOwnership.js'
import { revokeAllUserSessions } from '../auth/userSessionService.js'
import { belongsToAccount } from '../identity/accountBinding.js'
import { logAccountChange } from '../identity/accountChangeLog.js'
import type { AuthorityState } from '../identity/authorityMode.js'
import { authorityModeForMembers } from '../identity/memberAuthority.js'
import { IdentityBusyError, lockPrincipals } from '../identity/principalLocks.js'
import {
  type InvitationUserRow,
  type PasswordResetRecord,
  type PasswordResetSubject,
  ensureInvitationUser,
  getInvitationRecordById,
  getPasswordResetById,
  invitationResponse,
  invitationUserIsRetired,
  isPasswordResetFor,
  loadInvitationTeams,
  lockInvitationUserForPasswordSetup,
  lockPasswordResetUser,
  passwordResetSubjectOf,
} from './invitationStore.js'
import { endOpenPasswordResetsInTransaction } from './memberAccessEnd.js'
import { isProtectedAdministrator } from './teamInvitationLimit.js'

/** Taken before first-password setup may insert the invitee; see setInvitationPasswordForUser. */
const PASSWORD_SETUP_USER_SAVEPOINT = 'invitation_password_user'

export async function updateActivePasswordHash(
  db: Pick<DbClient, 'query'>,
  userId: string,
  passwordHash: string
): Promise<string | number | null> {
  const update = await db.query(
    `UPDATE users
        SET password_hash = $2,
            lifecycle_version = lifecycle_version + 1,
            password_set_at = NOW(),
            updated_at = NOW()
      WHERE id = $1
        AND lifecycle_state = 'active'
      RETURNING lifecycle_version`,
    [userId, passwordHash]
  )
  if (update.rows.length !== 1) return null
  const lifecycleVersion = (update.rows[0] as { lifecycle_version?: string | number })
    .lifecycle_version
  if (lifecycleVersion === undefined) {
    throw new Error('password setup did not return its lifecycle generation')
  }
  return lifecycleVersion
}

/**
 * Sets the new password of an active account that the transaction has locked, with one
 * UPDATE. That ends the sessions of the member and, because the database raises the
 * administrator generation for it, those in Control UI. Returns that generation.
 */
export async function replacePasswordOfLockedAccount(
  db: DbTransactionClient,
  userId: string,
  passwordHash: string
): Promise<string> {
  const lifecycleVersion = await updateActivePasswordHash(db, userId, passwordHash)
  if (lifecycleVersion === null) {
    throw new Error('the account is not active in the transaction that has locked it')
  }
  await revokeAllUserSessions(userId, 'password_changed', db, undefined, lifecycleVersion)
  return adminGenerationOf(db, userId)
}

async function adminGenerationOf(db: Pick<DbClient, 'query'>, userId: string): Promise<string> {
  const changed = await db.query(
    'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
    [userId]
  )
  return (changed.rows[0] as { generation: string }).generation
}

/** From here to the commit nobody else changes who this person is or what they may do. */
async function lockPersonForNewPassword(db: DbTransactionClient, userId: string): Promise<void> {
  try {
    await lockPrincipals(db, { population: false, userIds: [userId] })
  } catch (error) {
    // The answer that a member gets for everything that is not available for a moment.
    if (error instanceof IdentityBusyError) {
      throw new PasswordAdmissionError(503, 2, 'authority_failure')
    }
    throw error
  }
}

/** After the commit. The person has changed their own password, with one proof or another. */
function logNewPassword(userId: string, generation: string | null): void {
  logAccountChange({
    action: 'password_change',
    actorKind: 'platform_user',
    actorId: userId,
    userId,
    generation,
  })
}

async function loadInvitationPasswordResponse(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  user: InvitationUserRow,
  passwordHash: string
) {
  const invitation = await getInvitationRecordById(db, invitationId)
  if (!invitation) return null
  const teams = await loadInvitationTeams(db, invitation.id, invitation)
  return invitationResponse(invitation, { ...user, password_hash: passwordHash }, teams)
}

async function revokeSiblingPasswordResets(
  db: Pick<DbClient, 'query'>,
  email: string,
  redeemedInvitationId: string,
  userId: string
): Promise<void> {
  await db.query(
    `UPDATE invitations
        SET status = 'revoked'
      WHERE lower(email) = $1
        AND purpose = 'password_reset'
        AND status IN ('draft', 'pending')
        AND id <> $2::uuid
        AND (accepted_user_id IS NULL OR accepted_user_id = $3)`,
    [email, redeemedInvitationId, userId]
  )
}

export type SetInvitationPasswordOptions = {
  /**
   * Only the external session password route is first-password-only. The admin
   * finalization and the password-reset branch keep their existing overwrite
   * semantics, so they never pass this option.
   */
  rejectIfPasswordAlreadySet?: boolean
}

export async function setInvitationPasswordForUser(
  userId: string,
  email: string,
  invitationId: string,
  password: string,
  passwordWorkLease?: MemberPasswordWorkLease,
  options?: SetInvitationPasswordOptions
) {
  const trimmedUserId = userId.trim()
  const normalizedEmail = email.trim().toLowerCase()
  const trimmedInvitationId = invitationId.trim()
  const trimmedPassword = password.trim()
  if (!trimmedUserId || !normalizedEmail || !trimmedInvitationId) {
    return { error: 'not_found' as const }
  }
  if (trimmedPassword.length < 8 || trimmedPassword.length > 256) {
    return { error: 'invalid_password' as const }
  }

  const authority = await authorityModeForMembers()
  const unifiedAccounts = authority === 'canonical'
  // With unified accounts outer spaces are no part of an address.
  const spelled = (address: string) => (unifiedAccounts ? address.trim() : address).toLowerCase()
  const candidate = await getInvitationRecordById(pool, trimmedInvitationId)
  if (!candidate) return { error: 'not_found' as const }
  if (spelled(candidate.email) !== normalizedEmail) {
    return { error: 'forbidden' as const }
  }
  if (candidate.purpose === 'password_reset') {
    // A reset ends with a promotion, so one that is valid was asked for after it. There is
    // nothing to lock for the question.
    if (await isProtectedAdministrator(pool, trimmedUserId)) {
      return { error: 'target_is_administrator' as const }
    }
    const result = await setInvitationPasswordForEmail(
      normalizedEmail,
      trimmedInvitationId,
      trimmedPassword,
      trimmedUserId,
      passwordWorkLease
    )
    if ('error' in result) return result
    return { data: result.data }
  }
  if (candidate.purpose !== 'member_invitation' && candidate.purpose !== 'admin_desktop_access') {
    return { error: 'not_found' as const }
  }
  if (candidate.status !== 'accepted') return { error: 'not_accepted' as const }

  // With unified accounts the password is hashed first, and the person is locked before
  // the refusals below are decided.
  let generation: string | null = null
  const setPassword = (hashed: string | null, lease?: MemberPasswordWorkLease) =>
    runPasswordMutation(
      async db => {
        if (hashed !== null) await lockPersonForNewPassword(db, trimmedUserId)
        const invitation = await getInvitationRecordById(db, trimmedInvitationId)
        if (!invitation) return { error: 'not_found' as const }
        if (spelled(invitation.email) !== normalizedEmail) {
          return { error: 'forbidden' as const }
        }
        if (
          invitation.purpose !== 'member_invitation' &&
          invitation.purpose !== 'admin_desktop_access'
        ) {
          return { error: 'not_found' as const }
        }
        if (invitation.status !== 'accepted') return { error: 'not_accepted' as const }
        if (options?.rejectIfPasswordAlreadySet) {
          // The first-password decision must precede ensureInvitationUser, which
          // can insert the invitee's users and profiles rows: deciding after it
          // would write on a refused call. Lock the session user
          // row inside the writing transaction and decide from the authoritative
          // hash, so a concurrent first set either commits before this lock (and
          // this request sees its hash) or waits behind it.
          const lockedUser = await lockInvitationUserForPasswordSetup(db, trimmedUserId)
          if (!lockedUser) return { error: 'not_found' as const }
          if (invitationUserIsRetired(lockedUser)) return { error: 'user_retired' as const }
          if (spelled(lockedUser.email) !== spelled(invitation.email)) {
            return { error: 'forbidden' as const }
          }
          if (lockedUser.password_hash) return { error: 'password_already_set' as const }
          if (await isProtectedAdministrator(db, lockedUser.id)) {
            return { error: 'target_is_administrator' as const }
          }
        }
        // ensureInvitationUser can insert the invitee's users and profiles rows
        // when the invitation's address no longer names the caller's account. A
        // refusal decided after it rolls those rows back instead of committing
        // them (the #1541 defect on this caller). A user inserted here is never
        // the caller's, so it is always rolled back and gets no agents.
        await db.query(`SAVEPOINT ${PASSWORD_SETUP_USER_SAVEPOINT}`)
        const user = await ensureInvitationUser(db, [], invitation.email, invitation.invitee_name)
        const userRefusal: 'user_retired' | 'forbidden' | null = invitationUserIsRetired(user)
          ? 'user_retired'
          : user.id !== trimmedUserId
            ? 'forbidden'
            : null
        if (userRefusal) {
          await db.query(`ROLLBACK TO SAVEPOINT ${PASSWORD_SETUP_USER_SAVEPOINT}`)
          await db.query(`RELEASE SAVEPOINT ${PASSWORD_SETUP_USER_SAVEPOINT}`)
          return { error: userRefusal }
        }
        // Releasing before the error returns below is safe: reaching this line
        // means user.id === trimmedUserId, so ensureInvitationUser resolved the
        // caller's existing account and inserted no new user (at most that
        // account's missing profiles row). A new refusal that can follow the
        // insert of a new user belongs above this release, not below it.
        await db.query(`RELEASE SAVEPOINT ${PASSWORD_SETUP_USER_SAVEPOINT}`)
        const passwordHash = hashed ?? (await bcrypt.hash(trimmedPassword, 12))
        const lifecycleVersion = await updateActivePasswordHash(db, user.id, passwordHash)
        if (lifecycleVersion === null) {
          return { error: 'user_retired' as const }
        }
        await revokeAllUserSessions(user.id, 'password_changed', db, undefined, lifecycleVersion)

        // An account that did not accept the invitation sets its own password as
        // well. The invitation does not become its own by that.
        if (hashed !== null) generation = await adminGenerationOf(db, user.id)

        const response = await loadInvitationPasswordResponse(db, invitation.id, user, passwordHash)
        if (!response) return { error: 'not_found' as const }
        return {
          data: {
            passwordUpdated: true,
            ...response,
          },
        }
      },
      { mode: 'standard', lease }
    )
  const result = await (unifiedAccounts
    ? withNewPasswordHash(trimmedPassword, setPassword, passwordWorkLease)
    : setPassword(null, passwordWorkLease))
  if ('data' in result && authority !== 'legacy') logNewPassword(trimmedUserId, generation)
  return result
}

type ResetToRedeem = { invitationId: string; email: string; expectedUserId?: string }

/** Why nobody can redeem this reset with a link to this address, or null. */
function refusalOfReset(reset: PasswordResetRecord | null, { email }: ResetToRedeem) {
  if (!reset || reset.invitation.purpose !== 'password_reset') {
    return { error: 'not_found' as const }
  }
  const { invitation } = reset
  if (invitation.email.toLowerCase() !== email) return { error: 'forbidden' as const }
  if (invitation.status !== 'pending') return { error: 'not_pending' as const }
  if (invitation.expires_at.getTime() <= Date.now()) return { error: 'expired' as const }
  return null
}

/**
 * What can be refused before the password is hashed, so that a dead link neither takes
 * the turn of a sign-in nor can be told from a used one by its time. The account can
 * still change until it is locked, so `redeemResetOfPerson` compares again.
 */
async function refusalBeforeHash(
  db: Pick<DbClient, 'query'>,
  { expectedUserId }: ResetToRedeem,
  subject: PasswordResetSubject
) {
  if (expectedUserId && expectedUserId !== subject.userId) return { error: 'forbidden' as const }
  const account = await passwordResetSubjectOf(db, subject.userId)
  return isPasswordResetFor(subject, account) ? null : { error: 'not_pending' as const }
}

async function markResetRedeemed(
  db: Pick<DbClient, 'query'>,
  invitationId: string,
  userId: string
): Promise<boolean> {
  const redeemed = await db.query(
    `UPDATE invitations
        SET status = 'accepted',
            accepted_at = NOW(),
            accepted_user_id = $2
      WHERE id = $1 AND status = 'pending'
      RETURNING id`,
    [invitationId, userId]
  )
  return redeemed.rows.length === 1
}

/**
 * Redeems a reset that names a person, for that person and in the state of their account
 * that it names. Whoever has the address now plays no part. A reset for another state is
 * refused like one that was redeemed, so that the answer does not say what has happened
 * to the person. The caller has asked `refusalBeforeHash`.
 */
async function redeemResetOfPerson(
  db: DbTransactionClient,
  authority: AuthorityState['mode'],
  reset: ResetToRedeem,
  { userId }: PasswordResetSubject,
  passwordHash: string
) {
  await lockPersonForNewPassword(db, userId)
  const current = await getPasswordResetById(db, reset.invitationId, { lock: true })
  const refusal = refusalOfReset(current, reset)
  if (refusal) return refusal
  const account = await passwordResetSubjectOf(db, userId, { lock: true })
  const user = await lockInvitationUserForPasswordSetup(db, userId)
  if (!user || !isPasswordResetFor(current!.subject, account)) {
    return { error: 'not_pending' as const }
  }

  const generation = await replacePasswordOfLockedAccount(db, userId, passwordHash)
  if (!(await markResetRedeemed(db, reset.invitationId, userId))) {
    throw new Error('a password reset has changed in the transaction that has locked it')
  }
  if (authority === 'canonical') {
    await endOpenPasswordResetsInTransaction(db, userId, { except: reset.invitationId })
  } else {
    await revokeSiblingPasswordResets(db, reset.email, reset.invitationId, userId)
  }

  const response = await loadInvitationPasswordResponse(db, reset.invitationId, user, passwordHash)
  if (!response) return { error: 'not_found' as const }
  return { data: { passwordUpdated: true, ...response }, changed: { userId, generation } }
}

/** With unified accounts, and while it cannot be verified who administers. */
async function redeemNamedReset(
  authority: AuthorityState['mode'],
  reset: ResetToRedeem,
  password: string,
  passwordWorkLease?: MemberPasswordWorkLease
) {
  const found = await getPasswordResetById(pool, reset.invitationId)
  const refusal = refusalOfReset(found, reset)
  if (refusal) return refusal
  const { subject } = found!
  if (!subject) {
    // It is from the time of the old accounts. Whether that is over is not known now.
    if (authority === 'canonical') return { error: 'not_pending' as const }
    throw new PasswordAdmissionError(503, 2, 'authority_failure')
  }
  const early = await refusalBeforeHash(pool, reset, subject)
  if (early) return early
  return withNewPasswordHash(
    password,
    (passwordHash, lease) =>
      runPasswordMutation(db => redeemResetOfPerson(db, authority, reset, subject, passwordHash), {
        mode: 'one_use_recovery',
        lease,
      }),
    passwordWorkLease
  )
}

export async function setInvitationPasswordForEmail(
  email: string,
  invitationId: string,
  password: string,
  expectedUserId?: string,
  passwordWorkLease?: MemberPasswordWorkLease
) {
  const normalizedEmail = email.trim().toLowerCase()
  const trimmedInvitationId = invitationId.trim()
  const trimmedPassword = password.trim()
  if (!normalizedEmail || !trimmedInvitationId) {
    return { error: 'not_found' as const }
  }
  if (trimmedPassword.length < 8 || trimmedPassword.length > 256) {
    return { error: 'invalid_password' as const }
  }

  const reset: ResetToRedeem = {
    invitationId: trimmedInvitationId,
    email: normalizedEmail,
    expectedUserId: expectedUserId?.trim(),
  }
  const authority = await authorityModeForMembers()
  const result = await (authority === 'legacy'
    ? redeemWithOldAccounts(reset, trimmedPassword, passwordWorkLease)
    : redeemNamedReset(authority, reset, trimmedPassword, passwordWorkLease))
  if ('error' in result) return result
  if (result.changed) logNewPassword(result.changed.userId, result.changed.generation)
  return { data: result.data }
}

/** A reset of the old accounts names nobody, and is for whoever has the address now. */
async function redeemWithOldAccounts(
  reset: ResetToRedeem,
  password: string,
  passwordWorkLease?: MemberPasswordWorkLease
) {
  const { invitationId, email: normalizedEmail, expectedUserId } = reset
  return runPasswordMutation(
    async db => {
      const found = await getPasswordResetById(db, invitationId)
      if (!found || found.invitation.purpose !== 'password_reset') {
        return { error: 'not_found' as const }
      }
      if (found.invitation.email.toLowerCase() !== normalizedEmail) {
        return { error: 'forbidden' as const }
      }
      if (found.subject) {
        // Stored while it could not be verified who administers. Nothing is locked yet.
        const early = await refusalBeforeHash(db, reset, found.subject)
        if (early) return early
        const passwordHash = await bcrypt.hash(password, 12)
        return redeemResetOfPerson(db, 'legacy', reset, found.subject, passwordHash)
      }
      if (found.notRecordedAsLegacy) {
        // Only the release floor is missing here. The accounts are unified, or the record
        // of it is lost, so the holder of the address may be somebody else by now.
        const refusal = refusalOfReset(found, reset)
        if (refusal) return refusal
        throw new PasswordAdmissionError(503, 2, 'authority_failure')
      }

      const user = await lockPasswordResetUser(db, normalizedEmail)
      if (!user) return { error: 'not_found' as const }
      if (invitationUserIsRetired(user)) return { error: 'user_retired' as const }
      if (expectedUserId && user.id !== expectedUserId) {
        return { error: 'forbidden' as const }
      }
      const invitation = await getInvitationRecordById(db, invitationId, { lock: true })
      if (!invitation || invitation.purpose !== 'password_reset') {
        return { error: 'not_found' as const }
      }
      if (invitation.email.toLowerCase() !== normalizedEmail) {
        return { error: 'forbidden' as const }
      }
      if (invitation.status !== 'pending') return { error: 'not_pending' as const }
      if (invitation.expires_at.getTime() <= Date.now()) return { error: 'expired' as const }
      if (invitation.accepted_user_id && invitation.accepted_user_id !== user.id) {
        return { error: 'forbidden' as const }
      }

      const passwordHash = await bcrypt.hash(password, 12)
      const lifecycleVersion = await updateActivePasswordHash(db, user.id, passwordHash)
      if (lifecycleVersion === null) {
        return { error: 'user_retired' as const }
      }
      await revokeAllUserSessions(user.id, 'password_changed', db, undefined, lifecycleVersion)

      if (!(await markResetRedeemed(db, invitation.id, user.id))) {
        return { error: 'not_pending' as const }
      }
      await revokeSiblingPasswordResets(db, normalizedEmail, invitation.id, user.id)

      const response = await loadInvitationPasswordResponse(db, invitation.id, user, passwordHash)
      if (!response) return { error: 'not_found' as const }
      return {
        data: {
          passwordUpdated: true,
          ...response,
        },
        changed: null,
      }
    },
    { mode: 'one_use_recovery', lease: passwordWorkLease }
  )
}

/**
 * The change of the own password with unified accounts. The current password is checked
 * with the budget of the sign-in, before the transaction that writes the new one.
 */
async function changeOwnPassword(
  userId: string,
  email: string,
  currentPassword: string,
  nextPassword: string
) {
  const found = await pool.query(
    `SELECT email, password_hash IS NOT NULL AS "hasPassword"
       FROM users
      WHERE id = $1
        AND ${belongsToAccount('email', '$2')}`,
    [userId, email]
  )
  const account = found.rows[0] as { email: string; hasPassword: boolean } | undefined
  if (!account) return { error: 'not_found' as const }
  if (!account.hasPassword) return { error: 'password_not_set' as const }

  const result = await withCurrentPassword(
    { id: userId, email: account.email },
    currentPassword,
    nextPassword,
    (passwordHash, verified, lease) =>
      runPasswordMutation(
        async db => {
          await lockPersonForNewPassword(db, userId)
          const now = await passwordResetSubjectOf(db, userId, { lock: true })
          if (now?.passwordGeneration !== String(verified.password_auth_generation)) {
            return { error: 'credential_changed' as const }
          }
          return { generation: await replacePasswordOfLockedAccount(db, userId, passwordHash) }
        },
        { mode: 'standard', lease }
      )
  )
  if (!result) return { error: 'invalid_current_password' as const }
  if ('error' in result) return result
  logNewPassword(userId, result.generation)
  return { updated: true as const }
}

export async function updateUserPassword(
  userId: string,
  email: string,
  currentPassword: string,
  newPassword: string
) {
  const normalizedUserId = userId.trim()
  const normalizedEmail = email.trim().toLowerCase()
  const nextPassword = newPassword.trim()
  if (!normalizedUserId || !normalizedEmail) {
    return { error: 'not_found' as const }
  }
  if (nextPassword.length < 8 || nextPassword.length > 256) {
    return { error: 'invalid_password' as const }
  }
  const authority = await authorityModeForMembers()
  if (authority === 'canonical') {
    return changeOwnPassword(normalizedUserId, normalizedEmail, currentPassword, nextPassword)
  }

  const result = await runPasswordMutation(
    async db => {
      const result = await db.query(
        `SELECT password_hash, password_auth_generation
           FROM users
          WHERE id = $1
            AND email = $2
          LIMIT 1`,
        [normalizedUserId, normalizedEmail]
      )
      const user =
        (result.rows[0] as
          | { password_hash: string | null; password_auth_generation: string | number }
          | undefined) || null
      if (!user) {
        return { error: 'not_found' as const }
      }
      if (!user.password_hash) {
        return { error: 'password_not_set' as const }
      }
      const currentOk = await bcrypt.compare(currentPassword, user.password_hash)
      if (!currentOk) {
        return { error: 'invalid_current_password' as const }
      }

      const update = await db.query(
        `UPDATE users
            SET password_hash = $3,
                lifecycle_version = lifecycle_version + 1,
                password_set_at = NOW(),
                updated_at = NOW()
          WHERE id = $1
            AND password_auth_generation = $2
            AND password_hash = $4
          RETURNING lifecycle_version`,
        [
          normalizedUserId,
          user.password_auth_generation,
          await bcrypt.hash(nextPassword, 12),
          user.password_hash,
        ]
      )
      if (update.rows.length !== 1) return { error: 'credential_changed' as const }
      const lifecycleVersion = (update.rows[0] as { lifecycle_version?: string | number })
        .lifecycle_version
      if (lifecycleVersion === undefined) {
        throw new Error('password update did not return its lifecycle generation')
      }
      await revokeAllUserSessions(
        normalizedUserId,
        'password_changed',
        db,
        undefined,
        lifecycleVersion
      )
      return { updated: true as const }
    },
    { mode: 'standard' }
  )
  if ('updated' in result && authority !== 'legacy') logNewPassword(normalizedUserId, null)
  return result
}
