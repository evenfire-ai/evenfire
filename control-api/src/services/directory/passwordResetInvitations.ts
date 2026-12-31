import { pool, withTransaction } from '../../db.js'
import { storedAddressOf } from '../identity/accountBinding.js'
import type { EffectCheck } from '../identity/adminEffect.js'
import { authorityModeForMembers } from '../identity/memberAuthority.js'
import { registerAndSendInvitation } from '../invitationFlowRegistrationService.js'
import {
  type InvitationRow,
  type InvitationWithTeams,
  type PasswordResetSubject,
  activateDraftInvitation,
  cleanupStaleDraftInvitations,
  getInvitationRecordById,
  insertInvitationForTeams,
  invitationForTeamsResponse,
  invitationUserIsRetired,
  lockPasswordResetUser,
  passwordResetSubjectOf,
} from './invitationStore.js'

class PasswordResetPrincipalUnavailableError extends Error {}

/**
 * Makes the link of a reset that names a person valid, or revokes it when their account
 * is no longer as it was when the reset was stored: the mail takes its time.
 *
 * This waits for nobody who holds the person. What they have not committed yet is not
 * seen here, and is caught when the reset is redeemed, which compares under the lock.
 * A removal that ends the open resets at the same time wins: both change this row, and
 * whoever comes second sees what the first has done.
 */
async function activateResetOfPerson(invitationId: string): Promise<InvitationRow | undefined> {
  const activated = await pool.query(
    `UPDATE invitations i
        SET status = CASE WHEN EXISTS (
              SELECT 1
                FROM users u
               WHERE u.id = i.subject_user_id
                 AND u.lifecycle_state = 'active'
                 AND u.password_auth_generation = i.subject_password_generation
                 AND u.admin_authority_generation = i.subject_admin_generation
            ) THEN 'pending' ELSE 'revoked' END
      WHERE i.id = $1
        AND i.status = 'draft'
      RETURNING i.id, i.team_id, i.invitee_name, i.email, i.role, i.token, i.status, i.purpose,
                i.created_at, i.expires_at, i.accepted_at, i.accepted_user_id`,
    [invitationId]
  )
  return activated.rows[0] as InvitationRow | undefined
}

/**
 * `account.email` is what `users.email` has to equal. With unified accounts, and while
 * it cannot be verified who administers, the reset names the person and the state of
 * their account. `account.userId` is then the only one who may get it.
 */
async function createResetInvitation(
  account: { email: string | null; inviteeName: string; userId?: string },
  options: { sendEmail: boolean }
) {
  const { email, inviteeName, userId } = account
  if (email === null) throw new PasswordResetPrincipalUnavailableError()
  const namesPerson = (await authorityModeForMembers()) !== 'legacy'
  cleanupStaleDraftInvitations().catch(() => undefined)
  const purpose = 'password_reset' as const
  const { subject, ...inserted } = await withTransaction(async db => {
    const principal = await lockPasswordResetUser(db, email)
    if (!principal || invitationUserIsRetired(principal)) {
      throw new PasswordResetPrincipalUnavailableError()
    }
    let subject: PasswordResetSubject | undefined
    if (namesPerson) {
      // The address can have gone to somebody else since the look for the person.
      const state =
        userId === undefined || userId === principal.id
          ? await passwordResetSubjectOf(db, principal.id, { lock: true })
          : null
      if (!state) throw new PasswordResetPrincipalUnavailableError()
      subject = state
    }
    const invited = await insertInvitationForTeams(db, {
      email,
      inviteeName,
      teamAssignments: [],
      fallbackRole: 'member',
      purpose,
      status: options.sendEmail ? 'draft' : 'pending',
      subject,
    })
    return { ...invited, subject }
  })

  if (!options.sendEmail) {
    return invitationForTeamsResponse(inserted.invitation, inserted.teams)
  }
  return sendResetInvitation(inserted, subject)
}

/**
 * Sends the link of a reset that is stored as a draft, then makes it valid. `beforeMail`
 * checks an administrator who is a member account.
 */
export async function sendResetInvitation(
  inserted: InvitationWithTeams,
  subject: PasswordResetSubject | undefined,
  beforeMail?: EffectCheck
) {
  await registerAndSendInvitation(
    inserted.invitation.email,
    inserted.invitation.token,
    inserted.teams.length > 0
      ? inserted.teams.map(team => team.team_name).join(', ')
      : inserted.invitation.team_name,
    inserted.invitation.created_at.toISOString(),
    inserted.invitation.expires_at.toISOString(),
    {
      purpose: 'password_reset',
      teamNames: inserted.teams.map(team => team.team_name),
      check: beforeMail,
    }
  )

  const activated = subject
    ? await activateResetOfPerson(inserted.invitation.id)
    : await activateDraftInvitation(pool, inserted.invitation.id)
  if (!activated) {
    const current = await getInvitationRecordById(pool, inserted.invitation.id)
    if (current?.status === 'revoked') {
      return invitationForTeamsResponse(current, inserted.teams)
    }
    if (!current && subject) {
      // The person was deleted, and what names them goes along.
      return invitationForTeamsResponse(
        { ...inserted.invitation, status: 'revoked' },
        inserted.teams
      )
    }
    throw new Error('Failed to activate invitation after registration')
  }
  return invitationForTeamsResponse(
    {
      ...activated,
      team_name: inserted.invitation.team_name,
    },
    inserted.teams
  )
}

const accountToReset = async (input: { email: string; inviteeName: string }) => ({
  inviteeName: input.inviteeName,
  email: await storedAddressOf(input.email.trim().toLowerCase()),
})

export async function createPasswordResetInvitation(input: { email: string; inviteeName: string }) {
  return createResetInvitation(await accountToReset(input), { sendEmail: true })
}

export async function createSilentPasswordResetInvitation(input: {
  email: string
  inviteeName: string
}) {
  return createResetInvitation(await accountToReset(input), { sendEmail: false })
}

/** The answer is the same whether the address has an account or not, and which. */
export async function requestProfilePasswordReset(email: string): Promise<{ requested: true }> {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) return { requested: true }
  const storedEmail = await storedAddressOf(normalizedEmail)
  if (storedEmail === null) return { requested: true }

  const userResult = await pool.query(
    `SELECT id, email, name
       FROM users
      WHERE email = $1
        AND lifecycle_state = 'active'
      LIMIT 1`,
    [storedEmail]
  )
  const user =
    (userResult.rows[0] as { id: string; email: string; name: string | null } | undefined) || null
  if (!user) {
    return { requested: true }
  }

  try {
    await createResetInvitation(
      {
        inviteeName: user.name || user.email.split('@')[0] || user.email,
        email: user.email,
        userId: user.id,
      },
      { sendEmail: true }
    )
  } catch (error) {
    if (!(error instanceof PasswordResetPrincipalUnavailableError)) throw error
  }
  return { requested: true }
}
