import { type DbClient, type DbTransactionClient, pool } from '../../db.js'
import { revokeControlAdminInvitations } from '../controlAdminInvitationRevocation.js'
import { INVITATION_TTL_HOURS } from '../directory/invitationStore.js'
import { requireIdempotencyKey } from '../directory/users.js'
import { gfsDesktopOperatorLinkService } from '../gfsDesktopOperatorLinkService.js'
import {
  AmbiguousAddressError,
  type BindingMatch,
  findUserByBinding,
  isBindingKeyTaken,
  sameBindingKey,
} from './accountBinding.js'
import { newAddressOf } from './accountEmail.js'
import { type CanonicalAdminProof, withProtectedAdmin } from './adminProof.js'
import {
  DESIGNATION_OPERATION,
  type DesignationResult,
  promoteUser,
  sha256,
} from './designation.js'
import { DesignationError, type Observed } from './designationRules.js'

/**
 * How an administrator invites another one with unified accounts. Whoever has an
 * account is promoted at once: there is one account for each person, and nothing to
 * accept. Everybody else gets an invitation, and an account when they accept it
 * (administratorInvitationAcceptance.ts).
 *
 * The administrator is shown first whose address it is, and the invitation repeats
 * that. If it is not true any more under the locks, nothing is written.
 */

/** An address as somebody typed it, and as a new account would store it, if it is a good one. */
type Typed = { typed: string; address: string | null }

type Account = Pick<
  BindingMatch,
  'userId' | 'lifecycleState' | 'isAdministrator' | 'adminGeneration'
>

/**
 * The account that the address leads to, whatever its state. The exact address finds
 * who has letters outside ASCII in it, as at the sign-in, or an address from before
 * there were rules for one: they stay members like all others.
 */
export async function accountOf(
  db: Pick<DbClient, 'query'>,
  { typed, address }: Typed
): Promise<Account | null> {
  let match: BindingMatch | null
  try {
    match = await findUserByBinding(db, typed)
  } catch (error) {
    throw error instanceof AmbiguousAddressError ? new DesignationError('address_ambiguous') : error
  }
  if (match) return match
  const found = await db.query(
    `SELECT id::text AS "userId",
            lifecycle_state AS "lifecycleState",
            is_administrator AS "isAdministrator",
            admin_authority_generation::text AS "adminGeneration"
       FROM users
      WHERE email = $1`,
    // No text in PostgreSQL has a zero byte, and asking for one is an error.
    [typed.includes('\0') ? null : (address ?? typed)]
  )
  return (found.rows[0] as Account | undefined) ?? null
}

export const typedAddress = async (
  email: string,
  db: Pick<DbClient, 'query'> = pool
): Promise<Typed> => ({
  typed: email.trim(),
  address: await newAddressOf(email, db),
})

export type AddressLookup =
  | { kind: 'new_account' }
  | { kind: 'member'; userId: string; displayName: string | null; adminGeneration: string }
  | { kind: 'administrator'; userId: string }
  | { kind: 'removed' }

/** Whose address it is. Null when it is no address, and nobody has it. */
export async function lookUpAddress(email: string): Promise<AddressLookup | null> {
  const typed = await typedAddress(email)
  const account = await accountOf(pool, typed)
  if (!account) return typed.address === null ? null : { kind: 'new_account' }
  const { userId, lifecycleState, isAdministrator, adminGeneration } = account
  if (lifecycleState !== 'active') return { kind: 'removed' }
  if (isAdministrator) return { kind: 'administrator', userId }
  const named = await pool.query(
    `SELECT COALESCE(profile.display_name, person.name) AS "displayName"
       FROM users person
       LEFT JOIN profiles profile ON profile.user_id = person.id
      WHERE person.id = $1::uuid`,
    [userId]
  )
  const { displayName } = named.rows[0] as { displayName: string | null }
  return { kind: 'member', userId, displayName, adminGeneration }
}

/** An invitation as the administrator who sends it sees it. */
export type SentInvitation = {
  id: string
  email: string
  status: 'pending'
  expiresAt: string
  createdAt: string
}

export type InvitationOutcome =
  | { kind: 'promoted'; result: DesignationResult }
  /**
   * The caller sends the mail, unless whoever got it has used its link already. When the
   * request is `repeated`, an earlier mail may have arrived.
   */
  | { kind: 'invited'; invitation: SentInvitation; needsMail: boolean; repeated: boolean }

type InvitationRequest = {
  /** As somebody typed it. */
  email: string
  /** What the lookup has answered: nobody, or this member with this generation. */
  expected: 'new_account' | Observed
  idempotencyKey: string
  requestId: string | null
}

export const INVITE_OPERATION = 'administrator.invite'

/**
 * What the administrator has done with this key before, on this route. Both ways to
 * end have receipts of their own, so whoever comes with the key of the other one has
 * to be told that it is used.
 */
async function receiptOf(
  db: DbTransactionClient,
  admin: CanonicalAdminProof,
  idempotencyKey: string
): Promise<{ operation: string; result: unknown } | null> {
  const found = await db.query(
    `SELECT operation, result
       FROM admin_operation_receipts
      WHERE actor_user_id = $1::uuid
        AND idempotency_key_hash = $2
        AND operation = ANY($3::text[])
      ORDER BY operation
      LIMIT 1`,
    [admin.userId, sha256(idempotencyKey), [INVITE_OPERATION, DESIGNATION_OPERATION]]
  )
  return (found.rows[0] as { operation: string; result: unknown } | undefined) ?? null
}

type StoredInvitation = { id: string; email: string; expiresAt: Date; createdAt: Date }

const STORED = `id::text AS id, email, expires_at AS "expiresAt", created_at AS "createdAt"`

const sent = ({ id, email, expiresAt, createdAt }: StoredInvitation): SentInvitation => ({
  id,
  email,
  status: 'pending',
  expiresAt: expiresAt.toISOString(),
  createdAt: createdAt.toISOString(),
})

/** Null when `email` is no address, and nobody has it. */
export async function inviteAdministrator(
  proof: CanonicalAdminProof,
  request: InvitationRequest
): Promise<InvitationOutcome | null> {
  const { expected, requestId } = request
  const idempotencyKey = requireIdempotencyKey(request.idempotencyKey)
  const typed = await typedAddress(request.email)
  if (typed.address === null && !(await accountOf(pool, typed))) return null

  if (expected === 'new_account') {
    // Only somebody who is there already can have an address that is no good one.
    if (typed.address === null) throw new DesignationError('target_changed')
    return inviteNewPerson(proof, typed.address, idempotencyKey)
  }
  const target = { ...expected, userId: expected.userId.toLowerCase() }
  const result = await promoteUser(proof, target, idempotencyKey, requestId, async db => {
    const receipt = await receiptOf(db, proof, idempotencyKey)
    if (receipt?.operation === INVITE_OPERATION) {
      throw new DesignationError('idempotency_key_reused')
    }
    // A repeated request gets its first answer, whoever has the address by now. The person
    // in it is the same as the first time, or changeDesignation refuses the key.
    if (receipt) return
    if ((await accountOf(db, typed))?.userId !== target.userId) {
      throw new DesignationError('target_changed')
    }
  })
  return { kind: 'promoted', result }
}

/**
 * The population lock gives two invitations an order, and an invitation and its
 * acceptance. A sign-up does not take it. If one commits after this has looked, the link
 * cannot be used while that account has the address. The invitation stays open until an
 * administrator promotes the person or revokes it.
 */
async function inviteNewPerson(
  proof: CanonicalAdminProof,
  address: string,
  idempotencyKey: string
): Promise<InvitationOutcome> {
  return withProtectedAdmin(proof, { population: true, userIds: [] }, async db => {
    const receipt = await receiptOf(db, proof, idempotencyKey)
    if (receipt) return repeatedInvitation(db, address, receipt)
    if (await isBindingKeyTaken(db, address)) throw new DesignationError('target_changed')

    await db.query(
      `UPDATE control_admin_invitations
          SET status = 'revoked'
        WHERE ${sameBindingKey('email', '$1::text')}
          AND status IN ('pending', 'opened')
          AND expires_at <= clock_timestamp()`,
      [address]
    )
    const open = await db.query(
      `SELECT 1
         FROM control_admin_invitations
        WHERE ${sameBindingKey('email', '$1::text')}
          AND status IN ('pending', 'opened')
        LIMIT 1`,
      [address]
    )
    if (open.rows.length > 0) throw new DesignationError('invitation_open')

    const inserted = await db.query(
      `INSERT INTO control_admin_invitations
         (email, regime, invited_by_canonical_admin_user_id, expires_at)
       VALUES ($1, 'canonical', $2::uuid, NOW() + ($3::int * INTERVAL '1 hour'))
       RETURNING ${STORED}`,
      [address, proof.userId, INVITATION_TTL_HOURS]
    )
    const invitation = inserted.rows[0] as StoredInvitation
    // The fingerprint does not have the address either: a hash of one can be guessed.
    // The invitation has it, and repeatedInvitation compares it there.
    await db.query(
      `INSERT INTO admin_operation_receipts
         (actor_user_id, operation, idempotency_key_hash, intent_fingerprint, result)
       VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
      [
        proof.userId,
        INVITE_OPERATION,
        sha256(idempotencyKey),
        sha256(JSON.stringify({ action: 'invite' })),
        JSON.stringify({ invitationId: invitation.id }),
      ]
    )
    return { kind: 'invited', invitation: sent(invitation), needsMail: true, repeated: false }
  })
}

/**
 * The first answer again. An answer can get lost before the mail is sent, so it is sent
 * again while nobody has opened the invitation. Its new link leads to the same one.
 */
async function repeatedInvitation(
  db: DbTransactionClient,
  address: string,
  receipt: { operation: string; result: unknown }
): Promise<InvitationOutcome> {
  if (receipt.operation !== INVITE_OPERATION) throw new DesignationError('idempotency_key_reused')
  const { invitationId } = receipt.result as { invitationId: string }
  const found = await db.query(
    `SELECT ${STORED}, status,
            ${sameBindingKey('email', '$2::text')} AS "sameAddress",
            expires_at <= clock_timestamp() AS expired
       FROM control_admin_invitations
      WHERE id = $1::uuid`,
    [invitationId, address]
  )
  const invitation = found.rows[0] as
    | (StoredInvitation & { status: string; sameAddress: boolean; expired: boolean })
    | undefined
  if (!invitation) throw new DesignationError('invitation_ended')
  const { status, sameAddress, expired } = invitation
  if (!sameAddress) throw new DesignationError('idempotency_key_reused')
  if (status === 'revoked' || (status !== 'accepted' && expired)) {
    throw new DesignationError('invitation_ended')
  }
  return {
    kind: 'invited',
    invitation: sent(invitation),
    needsMail: status === 'pending',
    repeated: true,
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Revokes an open invitation of a member account. Any other id changes nothing.
 * Without `db` for an invitation whose mail was not sent: nobody has to be asked then.
 */
export async function revokeAdministratorInvitation(
  id: string,
  db: Pick<DbClient, 'query'> = pool
): Promise<void> {
  if (!UUID_RE.test(id)) return
  await revokeControlAdminInvitations(db as DbClient, { memberInvitationId: id })
}

export type ListedAdministrator = {
  id: string
  name: string | null
  email: string
  adminGeneration: string
  /** When the account was created. Since when somebody administers is not stored. */
  createdAt: string
  gfsOperatorLinkStatus: 'none' | 'active' | 'revoked'
  isCurrent: boolean
  /**
   * They have only prepared the installation for somebody else, as the first setup says.
   * It is also true for them after a demotion and a new promotion: the generation cannot
   * tell the two apart from a new password or address, which raise it as well.
   */
  isSetupOnly: boolean
}

export type ListedInvitation = Omit<SentInvitation, 'status'> & {
  status: 'pending' | 'opened'
  invitedBy: { id: string; displayName: string }
}

/**
 * Who administers, and the open invitations that have not expired. One whose address got
 * an account in another way is among them, so that an administrator sees it.
 */
export async function listAdministrators(currentUserId: string): Promise<{
  admins: ListedAdministrator[]
  invitations: ListedInvitation[]
}> {
  const [people, open] = await Promise.all([
    pool.query(
      `SELECT person.id::text AS id,
              COALESCE(profile.display_name, person.name) AS name,
              person.email,
              person.admin_authority_generation::text AS "adminGeneration",
              person.created_at AS "createdAt",
              EXISTS (
                SELECT 1 FROM identity_authority
                 WHERE setup_receipt
                       @> jsonb_build_object('setupOnly', true, 'userId', person.id::text)
              ) AS "isSetupOnly"
         FROM users person
         LEFT JOIN profiles profile ON profile.user_id = person.id
        WHERE person.is_administrator AND person.lifecycle_state = 'active'
        ORDER BY person.created_at, person.id`
    ),
    pool.query(
      `SELECT invitation.id::text AS id,
              invitation.email,
              invitation.status,
              invitation.expires_at AS "expiresAt",
              invitation.created_at AS "createdAt",
              inviter.id::text AS "inviterId",
              COALESCE(profile.display_name, inviter.name, inviter.email) AS "inviterName"
         FROM control_admin_invitations invitation
         JOIN users inviter ON inviter.id = invitation.invited_by_canonical_admin_user_id
         LEFT JOIN profiles profile ON profile.user_id = inviter.id
        WHERE invitation.regime = 'canonical'
          AND invitation.status IN ('pending', 'opened')
          AND invitation.expires_at > NOW()
        ORDER BY invitation.created_at DESC, invitation.id`
    ),
  ])
  type Person = Pick<
    ListedAdministrator,
    'id' | 'name' | 'email' | 'adminGeneration' | 'isSetupOnly'
  > & { createdAt: Date }
  type Open = StoredInvitation & {
    status: ListedInvitation['status']
    inviterId: string
    inviterName: string
  }
  const persons = people.rows as Person[]
  const links = await gfsDesktopOperatorLinkService.getLinkStatesOfCanonicalAdmins(
    persons.map(({ id }) => id)
  )
  return {
    admins: persons.map(person => ({
      ...person,
      createdAt: person.createdAt.toISOString(),
      gfsOperatorLinkStatus: links.get(person.id) ?? 'none',
      isCurrent: person.id === currentUserId,
    })),
    invitations: (open.rows as Open[]).map(({ inviterId, inviterName, status, ...invitation }) => ({
      ...sent(invitation),
      status,
      invitedBy: { id: inviterId, displayName: inviterName },
    })),
  }
}
