import bcrypt from 'bcryptjs'
import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../../db.js'
import { markControlAdminInvitationOpened } from '../adminAuthService.js'
import { withPasswordWorkLease } from '../auth/passwordWorkOwnership.js'
import {
  type NewUserChannelGrantsGateway,
  type OpenChannelAgents,
  grantOpenChannelAgentsToNewUser,
  readOpenChannelAgents,
} from '../directory/newUserChannelGrants.js'
import { belongsToAccount, isBindingKeyTaken } from './accountBinding.js'
import { type AccountChange, logAccountChange } from './accountChangeLog.js'
import { currentAuthority } from './currentAuthority.js'
import { recordDesignationEvent } from './designationEvent.js'
import { accountRulesInForce, createAdministrator } from './firstSetup.js'
import { adminSignInClosed } from './memberAdministrator.js'
import { busyAfterLockWait, lockPrincipals } from './principalLocks.js'

/**
 * How an invited person becomes an administrator with unified accounts. They get a new
 * account, with their password and the designation in one INSERT. An account that has
 * the address by then is somebody's who did not accept this invitation, so it gets
 * nothing from it.
 *
 * Whoever opens the link has no session and gets none. The signed link and the
 * invitation say who it is.
 */

export type AcceptanceRefusal =
  /** Whatever is wrong with it: the page does not say what it was. */
  | 'invalid_invitation'
  /** The answer to the first acceptance may have been lost. The person can sign in. */
  | 'already_accepted'
  | 'account_exists'
  | 'account_rules_not_in_force'

type Refused = { error: AcceptanceRefusal }

/** `email` is the address of the account that the invitation makes. */
type Invitation = { id: string; email: string; inviterId: string }

/** What the signed link names. */
export type InvitationLink = { invitationId: string; email: string }

/**
 * The invitation, if it can be accepted at this moment. `lock` is for the transaction
 * that accepts it: what was committed during the wait for the row is then read.
 */
async function readInvitation(
  db: Pick<DbClient, 'query'>,
  { invitationId, email }: InvitationLink,
  { lock }: { lock: boolean }
): Promise<Invitation | Refused> {
  const found = await db.query(
    `SELECT invitation.id::text AS id,
            invitation.email,
            inviter.id::text AS "inviterId",
            invitation.status = 'accepted' AS accepted,
            invitation.status IN ('pending', 'opened')
              AND invitation.expires_at > clock_timestamp()
              AND inviter.is_administrator
              AND inviter.lifecycle_state = 'active' AS acceptable
       FROM control_admin_invitations invitation
       JOIN users inviter ON inviter.id = invitation.invited_by_canonical_admin_user_id
      WHERE invitation.id = $1::uuid
        AND invitation.regime = 'canonical'
        AND ${belongsToAccount('invitation.email', '$2::text')}
      ${lock ? 'FOR UPDATE OF invitation' : ''}`,
    [invitationId, email]
  )
  const row = found.rows[0] as (Invitation & { accepted: boolean; acceptable: boolean }) | undefined
  if (row?.accepted) return { error: 'already_accepted' }
  if (!row?.acceptable) return { error: 'invalid_invitation' }
  if (await isBindingKeyTaken(db, row.email)) return { error: 'account_exists' }
  return { id: row.id, email: row.email, inviterId: row.inviterId }
}

/** The person has opened the link. That gives nobody anything. */
export async function openAdministratorInvitation(
  link: InvitationLink
): Promise<{ id: string; email: string } | Refused> {
  const invitation = await readInvitation(pool, link, { lock: false })
  if ('error' in invitation) return invitation
  await markControlAdminInvitationOpened(invitation.id)
  return { id: invitation.id, email: invitation.email }
}

type AcceptanceRequest = InvitationLink & {
  /** Trimmed. */
  name: string
  password: string
  requestId: string | null
}

type NewAccount = { id: string; email: string; generation: string }

const RULES_OF = 'acceptance of an invitation'

/**
 * The inviter is locked, so they stay an administrator until the end, and so does
 * nobody else become one meanwhile. Every refusal comes before the first row is
 * written.
 */
async function acceptInTransaction(
  db: DbTransactionClient,
  request: AcceptanceRequest,
  inviterId: string,
  prepared: { passwordHash: string; openChannelAgents: OpenChannelAgents }
): Promise<NewAccount | Refused> {
  await lockPrincipals(db, { population: true, userIds: [] }, inviterId)
  if (adminSignInClosed(await currentAuthority(db))) return { error: 'invalid_invitation' }
  if (!(await accountRulesInForce(db, RULES_OF))) return { error: 'account_rules_not_in_force' }
  const invitation = await readInvitation(db, request, { lock: true })
  if ('error' in invitation) return invitation

  const person = await createAdministrator(
    db,
    { email: invitation.email, name: request.name },
    prepared.passwordHash
  )
  // A sign-up takes no lock of these, so it can have won since the question above.
  if (!person) return { error: 'account_exists' }

  const { id: userId, email, generation } = person
  const operator = { namespace: 'canonical_admin', id: userId, generation } as const
  await grantOpenChannelAgentsToNewUser({
    db,
    userId,
    operatorSub: operator,
    openChannelAgents: prepared.openChannelAgents,
  })
  await db.query(
    `UPDATE control_admin_invitations
        SET status = 'accepted',
            accepted_canonical_admin_user_id = $2::uuid,
            accepted_at = NOW()
      WHERE id = $1::uuid`,
    [invitation.id, userId]
  )
  await recordDesignationEvent(db, {
    operator,
    userId,
    promoted: true,
    requestId: request.requestId,
    detail: `invited_by:${inviterId}`,
  })
  return { id: userId, email, generation }
}

const changeOf = ({ id, generation }: NewAccount): AccountChange => ({
  action: 'invitation_accepted',
  userId: id,
  actorKind: 'canonical_admin',
  actorId: id,
  generation,
})

/**
 * What takes long or asks somebody else is done before anything is locked: the channels
 * in the cluster, then the hash, which waits for its turn as every password of a member
 * does. If one of them fails, the invitation is as before.
 *
 * Throws PasswordAdmissionError when somebody else's password is being checked.
 */
export async function acceptAdministratorInvitation(
  request: AcceptanceRequest,
  gateway: NewUserChannelGrantsGateway
): Promise<{ email: string } | Refused> {
  const invitation = await readInvitation(pool, request, { lock: false })
  if ('error' in invitation) return invitation
  if (!(await accountRulesInForce(pool, RULES_OF))) return { error: 'account_rules_not_in_force' }
  const openChannelAgents = await readOpenChannelAgents(gateway)
  const passwordHash = await withPasswordWorkLease(() => bcrypt.hash(request.password, 12))

  let written: NewAccount | undefined
  const result = await withTransaction(
    async db => {
      const accepted = await acceptInTransaction(db, request, invitation.inviterId, {
        passwordHash,
        openChannelAgents,
      })
      if (!('error' in accepted)) written = accepted
      return accepted
    },
    undefined,
    {
      onCommitOutcomeUnknown: () => {
        if (written) logAccountChange({ ...changeOf(written), outcome: 'unknown' })
      },
    }
  ).catch(error => {
    throw busyAfterLockWait(error)
  })
  if ('error' in result) return result
  logAccountChange(changeOf(result))
  return { email: result.email }
}
