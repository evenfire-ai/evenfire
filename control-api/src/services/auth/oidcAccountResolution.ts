import type { DbClient, DbTransactionClient } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import type { OidcMemberSignInPolicy, OidcProviderConfiguration } from '../../oidc/configuration.js'
import {
  evaluateOidcEligibility,
  oidcEmailState,
  oidcMailboxProof,
} from '../../oidc/memberEligibility.js'
import type { VerifiedOidcIdentityProof } from '../../oidc/protocol.js'
import {
  UserRestorationError,
  findNewestQualifyingRestore,
  findQualifyingRestore,
  restoreRemovedMember,
} from '../directory/userRestoration.js'

export type OidcRefusalReason =
  | 'account_disabled'
  | 'identity_conflict'
  | 'account_needs_attention'
  | 'email_claim_missing'
  | 'email_unverified'
  | 'not_eligible'
  | 'no_account'
  | 'provider_configuration'
  | 'invitation_email_mismatch'

/**
 * The invitation an attempt was started from: its id and the invited address,
 * lower-cased. Only these two values reach account resolution, never the
 * invitation token.
 */
export type OidcInvitationContext = Readonly<{ invitationId: string; invitedEmail: string }>

/**
 * Why a `provider_configuration` refusal happened. It is for the operator's log
 * only and never leaves control-api: the browser sees the reason alone.
 */
export type OidcRefusalCause =
  | 'connection_mismatch'
  | 'unknown_new_member_team'
  | 'email_domain_claim_missing'

export type OidcRefusal = Readonly<{
  status: 'refused'
  reason: OidcRefusalReason
  cause?: OidcRefusalCause
}>

/**
 * What a sign-in created. `byInvitation` is present, and true, only on an
 * account an invitation created while account creation is off; `plainSignIn`
 * is present beside it, and true, when that invitation was the person's
 * newest pending one, taken by a sign-in without an invitation link (spec
 * §5.7). `restored` is present only when the sign-in restored a removed
 * member's own row (spec §5.6), and names the restore invitation, which the
 * sign-in then accepts.
 */
export type OidcCreatedRecords = {
  account: boolean
  link: boolean
  byInvitation?: true
  plainSignIn?: true
  restored?: Readonly<{ invitationId: string }>
}

export type OidcResolvedAccount = Readonly<{
  userId: string
  /** The stored `users.email`, not the provider's claim. */
  email: string
  lifecycleState: 'active'
  /** The locked row's `lifecycle_version`, as PostgreSQL returned it. */
  lifecycleVersion: unknown
  created: OidcCreatedRecords
}>

/**
 * The invitation that allowed an account to be created was revoked, accepted
 * or expired while the sign-in waited on its lock. Thrown inside the sign-in
 * transaction only, so the transaction rolls back whole: the user row, and the
 * connection record with it. `signInOidcMember` answers `no_account`.
 */
export class OidcInvitationWithdrawnError extends Error {
  constructor() {
    super('The invitation was withdrawn while the OIDC sign-in waited on it')
    this.name = 'OidcInvitationWithdrawnError'
  }
}

/**
 * A restore that qualified at the sign-in's unlocked read no longer does under
 * the invitation and record locks, or the restore itself found the member
 * changed (`restore_conflict`): the record was cancelled, the invitation
 * revoked, accepted or expired, or the member restored or removed again while
 * the sign-in waited. Thrown inside the sign-in transaction only, so the
 * transaction rolls back whole, the restore's writes and the connection record
 * with it. `signInOidcMember` answers `account_disabled`.
 */
export class OidcRestoreWithdrawnError extends Error {
  constructor() {
    super('The restore was withdrawn while the OIDC sign-in waited on it')
    this.name = 'OidcRestoreWithdrawnError'
  }
}

export type OidcResolution =
  | Readonly<{ status: 'resolved'; account: OidcResolvedAccount; guest: boolean }>
  | OidcRefusal

type Query = Pick<DbClient, 'query'>

/**
 * A user row read under its lock (`FOR NO KEY UPDATE`). `name` and `picture`
 * are the profile fields a sign-in answer shows, as password login reads them.
 */
export type LockedUser = {
  id: string
  email: string
  name: string | null
  picture: string | null
  lifecycle_state: unknown
  lifecycle_version: unknown
}

type OidcIdentity = Readonly<{ connectionId: string; issuer: string; subject: string }>

function refused(reason: OidcRefusalReason, cause?: OidcRefusalCause): OidcResolution {
  return Object.freeze(
    cause === undefined ? { status: 'refused', reason } : { status: 'refused', reason, cause }
  )
}

function resolved(user: LockedUser, created: OidcCreatedRecords, guest: boolean): OidcResolution {
  return Object.freeze({
    status: 'resolved',
    account: Object.freeze({
      userId: user.id,
      email: user.email,
      lifecycleState: 'active' as const,
      lifecycleVersion: user.lifecycle_version,
      created: Object.freeze({ ...created }),
    }),
    guest,
  })
}

/**
 * Records the connection a link is made under, then checks that the stored
 * record still names this provider's issuer and client. A registration id
 * reused for another issuer or client is a configuration error: its links
 * belong to the old provider.
 */
export async function ensureOidcConnection(
  db: Pick<DbClient, 'query'>,
  provider: OidcProviderConfiguration
): Promise<'ok' | 'mismatch'> {
  await db.query(
    `INSERT INTO oidc_connections (id, issuer, client_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO NOTHING`,
    [provider.registrationId, provider.issuer, provider.clientId]
  )
  const stored = await db.query(`SELECT issuer, client_id FROM oidc_connections WHERE id = $1`, [
    provider.registrationId,
  ])
  const row = stored.rows[0] as { issuer: string; client_id: string } | undefined
  if (!row) throw new Error('OIDC connection record is missing after insert')
  return row.issuer === provider.issuer && row.client_id === provider.clientId ? 'ok' : 'mismatch'
}

/** Locks one user row by id and reads it; undefined when no such user exists. */
export async function lockUserById(db: Query, userId: string): Promise<LockedUser | undefined> {
  const result = await db.query(
    `SELECT id, email, name, picture, lifecycle_state, lifecycle_version
       FROM users
      WHERE id = $1
      FOR NO KEY UPDATE`,
    [userId]
  )
  return result.rows[0] as LockedUser | undefined
}

async function insertLink(db: Query, identity: OidcIdentity, userId: string): Promise<void> {
  // A unique-key conflict (a parallel sign-in won) propagates: the caller
  // retries the whole transaction once.
  await db.query(
    `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
     VALUES ($1, $2, $3, $4)`,
    [identity.connectionId, identity.issuer, identity.subject, userId]
  )
}

/**
 * The account's link under this connection: none, this identity's, or another
 * subject's. Read under the user row lock: a parallel first sign-in for this
 * subject may have linked it while this transaction waited.
 */
async function linkUnderConnection(
  db: Query,
  identity: OidcIdentity,
  userId: string
): Promise<'none' | 'this_identity' | 'other_identity'> {
  const existing = await db.query(
    `SELECT issuer, subject FROM user_oidc_links WHERE connection_id = $1 AND user_id = $2`,
    [identity.connectionId, userId]
  )
  const link = existing.rows[0] as { issuer: string; subject: string } | undefined
  if (!link) return 'none'
  return link.issuer === identity.issuer && link.subject === identity.subject
    ? 'this_identity'
    : 'other_identity'
}

/**
 * What an attempt brings beyond the identity: to a removed member's restore
 * (spec §5.6) and to a plain sign-in's use of a pending invitation (§5.7).
 */
type SignInAttempt = Readonly<{
  proof: VerifiedOidcIdentityProof
  policy: OidcMemberSignInPolicy
  invitation: OidcInvitationContext | null
  guest: boolean
}>

type QualifyingRestore = Readonly<{ id: string; invitationId: string }>

/**
 * Whether a pending restore record of this removed member qualifies (spec
 * §5.6), read without a lock: the record is bound to the row's current
 * lifecycle_version, and its invitation is a pending, unexpired member
 * invitation to the stored address; with `invitationId`, that invitation.
 * The same conditions findQualifyingRestore then checks under its locks.
 */
async function pendingRestoreQualifies(
  db: Query,
  user: LockedUser,
  invitationId: string | null
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
       FROM user_restoration_operations r
       JOIN invitations i ON i.id = r.invitation_id
      WHERE r.target_user_id = $1::uuid
        AND r.via = 'invitation'
        AND r.status = 'pending'
        AND r.retired_lifecycle_version = $2::bigint
        AND ($4::uuid IS NULL OR r.invitation_id = $4::uuid)
        AND i.purpose = 'member_invitation'
        AND i.status = 'pending'
        AND i.expires_at > now()
        AND lower(i.email) = lower($3)
      LIMIT 1`,
    [user.id, String(user.lifecycle_version), user.email, invitationId]
  )
  return (result.rowCount ?? 0) > 0
}

/**
 * The restore a Control admin confirmed that this attempt may complete for a
 * removed member, whose row the caller holds locked (spec §5.6). Eligibility
 * has already run, and the claim must be a verified email. From the
 * invitation link: a restore of that invitation, sent to the stored address.
 * From a plain sign-in: the member's newest restore, and only for a non-guest
 * whose provider proves the mailbox (`email_verified` true, never Entra's
 * domain-only `xms_edov`) of the stored address.
 *
 * Null when none qualifies at an unlocked read, so a refusal takes no lock.
 * One that qualified there but no longer does under the invitation and record
 * locks was withdrawn while the sign-in waited: OidcRestoreWithdrawnError.
 */
async function confirmedRestore(
  db: Query,
  user: LockedUser,
  attempt: SignInAttempt
): Promise<QualifyingRestore | null> {
  const { proof, policy, invitation, guest } = attempt
  if (oidcEmailState(proof, policy, guest) !== 'verified') return null
  let invitationId: string | null = null
  if (invitation !== null) {
    if (differsFromInvitation(invitation, user.email)) return null
    invitationId = invitation.invitationId
  } else {
    const claimEmail = proof.attributes.email
    if (guest || !oidcMailboxProof(proof) || claimEmail === undefined) return null
    if (claimEmail.toLowerCase() !== user.email.toLowerCase()) return null
  }
  if (!(await pendingRestoreQualifies(db, user, invitationId))) return null
  const member = { userId: user.id, lifecycleVersion: user.lifecycle_version, email: user.email }
  const qualifying =
    invitationId === null
      ? await findNewestQualifyingRestore(db, member)
      : await findQualifyingRestore(db, { ...member, invitationId })
  if (qualifying === null) throw new OidcRestoreWithdrawnError()
  return qualifying
}

/**
 * Restores the removed member (spec §5.2, route `invitation`) and reads the
 * row again under its lock: the restore advanced lifecycle_version, which the
 * session or Desktop code must carry. The restore writes no team; the sign-in
 * accepts the restore invitation next, which writes them.
 */
async function restoreConfirmed(
  db: Query,
  user: LockedUser,
  restore: QualifyingRestore
): Promise<LockedUser> {
  try {
    await restoreRemovedMember(db, {
      via: 'invitation',
      userId: user.id,
      restoreOperationId: restore.id,
      invitationId: restore.invitationId,
    })
  } catch (error) {
    // The member changed under the locks the restore took again (spec §5.6
    // "Concurrency"). Any other error propagates.
    if (!(error instanceof UserRestorationError) || error.code !== 'restore_conflict') throw error
    rootLogger.warn(
      {
        component: 'oidc_member_sign_in',
        event: 'oidc_member_restore_conflict',
        userId: user.id,
        invitationId: restore.invitationId,
        errorCode: error.code,
      },
      'the restore invitation no longer restores the removed member'
    )
    throw new OidcRestoreWithdrawnError()
  }
  const restored = await lockUserById(db, user.id)
  if (!restored || restored.lifecycle_state !== 'active') {
    throw new Error('OIDC restore did not leave the account active')
  }
  return restored
}

/**
 * A removed member found by email, already locked. A guest's address is not
 * proof that they own the removed account. Otherwise only a confirmed restore
 * brings the member back, on the same row, and links this identity unless a
 * parallel sign-in already did; a link to another subject refuses before the
 * restore writes anything. Without one the member is told the account was
 * removed (`account_disabled`), as a linked one is.
 */
async function resolveRemovedAccount(
  db: Query,
  user: LockedUser,
  identity: OidcIdentity,
  attempt: SignInAttempt
): Promise<OidcResolution> {
  if (attempt.guest) return refused('account_needs_attention')
  const restore = await confirmedRestore(db, user, attempt)
  if (restore === null) return refused('account_disabled')
  const link = await linkUnderConnection(db, identity, user.id)
  if (link === 'other_identity') return refused('identity_conflict')
  const restored = await restoreConfirmed(db, user, restore)
  if (link === 'none') await insertLink(db, identity, restored.id)
  return resolved(
    restored,
    { account: false, link: link === 'none', restored: { invitationId: restore.invitationId } },
    attempt.guest
  )
}

/**
 * Decides for one existing account found by email, already locked. The link
 * is re-read under the lock: a parallel first sign-in for this subject may
 * have linked it while this transaction waited.
 */
async function resolveExistingAccount(
  db: Query,
  user: LockedUser,
  identity: OidcIdentity,
  attempt: SignInAttempt
): Promise<OidcResolution> {
  const { guest } = attempt
  if (user.lifecycle_state !== 'active') return resolveRemovedAccount(db, user, identity, attempt)
  const link = await linkUnderConnection(db, identity, user.id)
  if (link === 'this_identity') return resolved(user, { account: false, link: false }, guest)
  if (link === 'other_identity') return refused('identity_conflict')
  // A guest's address is not proof that they own a member account.
  if (guest) return refused('account_needs_attention')
  await insertLink(db, identity, user.id)
  return resolved(user, { account: false, link: true }, guest)
}

function accountCreationAllowed(policy: OidcMemberSignInPolicy): boolean {
  switch (policy.accountCreation) {
    case 'entra':
    case 'enabled':
      return true
    case 'disabled':
      return false
  }
}

/** An invitation applies by address, compared case-insensitively. */
function differsFromInvitation(invitation: OidcInvitationContext | null, email: string): boolean {
  return invitation !== null && email.toLowerCase() !== invitation.invitedEmail.toLowerCase()
}

async function newMemberTeamExists(db: Query, teamId: string): Promise<boolean> {
  // KEY SHARE keeps the team from being deleted before the membership insert.
  const result = await db.query(`SELECT 1 FROM teams WHERE id = $1 FOR KEY SHARE`, [teamId])
  return (result.rowCount ?? 0) > 0
}

const QUALIFYING_INVITATION = `SELECT id FROM invitations
      WHERE id = $1
        AND purpose = 'member_invitation'
        AND status = 'pending'
        AND expires_at > now()
        AND lower(email) = $2`

/**
 * Whether the invitation still lets its account be created: a pending,
 * unexpired member invitation to this address. The first read takes no lock;
 * the second locks the row, after the user row, which is the order
 * `acceptInvitationInTransaction` takes, so the two cannot deadlock.
 */
async function invitationQualifies(
  db: Query,
  invitation: OidcInvitationContext,
  lock: 'unlocked' | 'for_update'
): Promise<boolean> {
  const result = await db.query(
    lock === 'for_update' ? `${QUALIFYING_INVITATION}\n      FOR UPDATE` : QUALIFYING_INVITATION,
    [invitation.invitationId, invitation.invitedEmail]
  )
  return (result.rowCount ?? 0) > 0
}

/**
 * Whether a sign-in without an invitation link may take the person's pending
 * invitation to create the account (spec §5.7): account creation is off, the
 * provider proves the mailbox (`email_verified` true, never Entra's
 * domain-only `xms_edov`) and the person is not a guest.
 */
function plainSignInMayUseInvitation(attempt: SignInAttempt): boolean {
  return (
    attempt.invitation === null &&
    !accountCreationAllowed(attempt.policy) &&
    oidcMailboxProof(attempt.proof) &&
    !attempt.guest
  )
}

/**
 * The newest pending, unexpired member invitation to the verified address,
 * read without a lock, with the address as PostgreSQL lower-cases it, so the
 * locked re-check (invitationQualifies) matches the same row.
 */
async function newestPendingInvitation(
  db: Query,
  claimEmail: string
): Promise<OidcInvitationContext | null> {
  const result = await db.query(
    `SELECT id, lower(email) AS invited_email
       FROM invitations
      WHERE lower(email) = lower($1)
        AND purpose = 'member_invitation'
        AND status = 'pending'
        AND expires_at > now()
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [claimEmail]
  )
  const row = result.rows[0] as { id: string; invited_email: string } | undefined
  return row ? { invitationId: row.id, invitedEmail: row.invited_email } : null
}

/**
 * Maps a verified OIDC identity to a member account (v5 §4, rows 1–7).
 * Runs inside the caller's transaction; locks the user row before deciding.
 * Refusals write nothing except the `oidc_connections` record.
 *
 * A sign-in started from an invitation link passes the invitation. After the
 * earlier refusals, and before any account, link or membership is written,
 * the invited address is compared with the account's: a linked account's
 * stored email, otherwise the verified email claim. A different address is
 * refused with `invitation_email_mismatch`.
 *
 * With account creation off, a matching invitation that is pending creates
 * the one account it was sent to. From the link, that is the link's own
 * invitation. From a plain sign-in, it is the newest pending member
 * invitation to the verified address, and only when the provider proves the
 * mailbox (`email_verified` true; an Entra `xms_edov` proof attests the domain
 * only) and the person is not a guest (spec §5.7). The account gets neither
 * the new-member team nor its check: only the teams of the person's pending
 * invitations, which the sign-in applies afterwards. Whether the invitation
 * qualifies is read before the email lookup, so a password acceptance of it
 * that commits during the sign-in leads to the account that acceptance
 * created, never to `no_account`. If the invitation stops qualifying while the
 * sign-in waits on its lock, this throws OidcInvitationWithdrawnError, so the
 * caller's transaction rolls back whole.
 *
 * A removed (retired) member, linked or found by email, comes back only
 * through a restore a Control admin confirmed (spec §5.6): from the restore
 * invitation's link, or from a plain sign-in with a mailbox proof. The restore
 * runs in this transaction, after eligibility and the email checks, and the
 * account resolves with the row as the restore left it. Without one, a removed
 * member is refused `account_disabled`; a guest found by email keeps
 * `account_needs_attention`. A restore withdrawn while the sign-in waited
 * throws OidcRestoreWithdrawnError.
 */
export async function resolveOidcAccount(
  db: DbTransactionClient,
  input: Readonly<{
    proof: VerifiedOidcIdentityProof
    provider: OidcProviderConfiguration
    policy: OidcMemberSignInPolicy
    invitation: OidcInvitationContext | null
  }>
): Promise<OidcResolution> {
  const { proof, provider, policy, invitation } = input
  if (
    proof.registrationId !== provider.registrationId ||
    proof.issuer !== provider.issuer ||
    proof.clientId !== provider.clientId
  ) {
    throw new Error('OIDC identity proof was not issued for this provider configuration')
  }

  const eligibility = evaluateOidcEligibility(proof, policy)
  if (!eligibility.eligible) return refused('not_eligible')
  const guest = eligibility.guest
  const attempt: SignInAttempt = { proof, policy, invitation, guest }

  if ((await ensureOidcConnection(db, provider)) === 'mismatch') {
    return refused('provider_configuration', 'connection_mismatch')
  }

  const identity: OidcIdentity = {
    connectionId: provider.registrationId,
    issuer: proof.issuer,
    subject: proof.subject,
  }

  // The link decides first (rows 1 and 2); no email claim is needed.
  const linked = await db.query(
    `SELECT user_id FROM user_oidc_links
      WHERE connection_id = $1 AND issuer = $2 AND subject = $3`,
    [identity.connectionId, identity.issuer, identity.subject]
  )
  const linkedUserId = (linked.rows[0] as { user_id: string } | undefined)?.user_id
  if (linkedUserId !== undefined) {
    const user = await lockUserById(db, linkedUserId)
    // The link's foreign key is ON DELETE RESTRICT, so its user always exists.
    if (!user) throw new Error('OIDC link references a missing user')
    if (user.lifecycle_state !== 'active') {
      // Removed: only a confirmed restore brings the member back. An
      // invitation sent to another address restores nothing and is refused as
      // removed, before the comparison below.
      const restore = await confirmedRestore(db, user, attempt)
      if (restore === null) return refused('account_disabled')
      const restored = await restoreConfirmed(db, user, restore)
      return resolved(
        restored,
        { account: false, link: false, restored: { invitationId: restore.invitationId } },
        guest
      )
    }
    // A linked account resolves without the claim, so its stored email is compared.
    if (differsFromInvitation(invitation, user.email)) return refused('invitation_email_mismatch')
    return resolved(user, { account: false, link: false }, guest)
  }

  const claimEmail = proof.attributes.email
  const emailState = oidcEmailState(proof, policy, guest)
  if (emailState === 'no_email' || claimEmail === undefined) return refused('email_claim_missing')
  if (emailState === 'unverified') return refused('email_unverified')
  // The app registration does not send xms_edov: a configuration problem.
  if (emailState === 'domain_claim_missing') {
    return refused('provider_configuration', 'email_domain_claim_missing')
  }
  // Before the email lookup, so a different address writes no link and no account.
  if (differsFromInvitation(invitation, claimEmail)) return refused('invitation_email_mismatch')

  // With creation off, only an invitation may create the account: the one the
  // attempt came from, or, for a plain sign-in with a mailbox proof by a
  // non-guest, the person's newest pending one (spec §5.7). Decided from this
  // unlocked read, so an invitation that doesn't qualify writes no user, and
  // checked again under its lock below. It runs before the email lookup. A
  // password acceptance of this invitation that commits after it is then
  // found by the lookup, or makes the insert below lose, so the person signs
  // in to the account it created.
  const linkInvitation =
    invitation !== null &&
    !accountCreationAllowed(policy) &&
    (await invitationQualifies(db, invitation, 'unlocked'))
      ? invitation
      : null
  const plainSignInInvitation = plainSignInMayUseInvitation(attempt)
    ? await newestPendingInvitation(db, claimEmail)
    : null
  const creatingInvitation = linkInvitation ?? plainSignInInvitation

  // Rows 3, 5 and 6: email finds an existing member the first time only.
  const matches = await db.query(
    `SELECT id, email, name, picture, lifecycle_state, lifecycle_version
       FROM users
      WHERE lower(email) = lower($1)
      ORDER BY id
      LIMIT 2
      FOR NO KEY UPDATE`,
    [claimEmail]
  )
  const candidates = matches.rows as LockedUser[]
  if (candidates.length > 1) return refused('account_needs_attention')
  if (candidates.length === 1) return resolveExistingAccount(db, candidates[0]!, identity, attempt)

  // Row 4: create the account. With creation off, only the creating
  // invitation may create it: the one account it was sent to.
  if (accountCreationAllowed(policy)) {
    if (
      policy.newMemberTeamId !== null &&
      !(await newMemberTeamExists(db, policy.newMemberTeamId))
    ) {
      return refused('provider_configuration', 'unknown_new_member_team')
    }
  } else if (creatingInvitation === null) {
    // No invitation that qualified at the read before the lookup: none from
    // the link, and none a plain sign-in may use.
    return refused('no_account')
  }

  const name = proof.attributes.name || null
  const inserted = await db.query(
    `INSERT INTO users (email, name)
     VALUES (lower($1), $2)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [claimEmail, name]
  )
  const reselected = await db.query(
    `SELECT id, email, name, picture, lifecycle_state, lifecycle_version
       FROM users
      WHERE email = lower($1)
      FOR NO KEY UPDATE`,
    [claimEmail]
  )
  const user = reselected.rows[0] as LockedUser | undefined
  if (!user) throw new Error('OIDC account row is missing after insert')
  // A parallel transaction created this address first: decide as for an
  // existing account. That includes a password acceptance of this very
  // invitation, so the invitation no longer creates anything.
  if ((inserted.rowCount ?? 0) === 0) return resolveExistingAccount(db, user, identity, attempt)
  if (
    creatingInvitation !== null &&
    !(await invitationQualifies(db, creatingInvitation, 'for_update'))
  ) {
    throw new OidcInvitationWithdrawnError()
  }

  await db.query(
    `INSERT INTO profiles (user_id, display_name)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [user.id, name]
  )
  await insertLink(db, identity, user.id)
  if (creatingInvitation !== null) {
    // Only the teams of the person's pending invitations, which the sign-in
    // applies next, so an inviter grants no other team.
    return resolved(
      user,
      {
        account: true,
        link: true,
        byInvitation: true,
        ...(plainSignInInvitation !== null ? { plainSignIn: true as const } : {}),
      },
      guest
    )
  }
  if (policy.newMemberTeamId !== null) {
    await db.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'active')`,
      [policy.newMemberTeamId, user.id]
    )
  }
  return resolved(user, { account: true, link: true }, guest)
}
