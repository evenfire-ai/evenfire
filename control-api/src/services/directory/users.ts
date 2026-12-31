import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../../db.js'
import { normalizeIdempotencyKey } from '../../idempotencyKey.js'
import { rootLogger } from '../../observability/logger.js'
import { loadOidcProviderConfiguration } from '../../oidc/configuration.js'
import { revokeAllUserSessions } from '../auth/userSessionService.js'
import { revokeControlAdminInvitations } from '../controlAdminInvitationRevocation.js'
import { lockExternalChannelIdentityKeys } from '../externalChannelIdentityKeyLock.js'
import { disableExternalChannelIdentityKey } from '../externalChannelIdentityService.js'
import {
  type ExternalChannelIdentityKey,
  type ExternalChannelMediumAdapter,
  externalChannelMediumAdapterFor,
} from '../externalChannelMediumAdapters.js'
import {
  type GfsDesktopOperatorLifecycleActor,
  GfsDesktopOperatorLinkError,
  gfsDesktopOperatorLinkService,
} from '../gfsDesktopOperatorLinkService.js'
import { belongsToAccount } from '../identity/accountBinding.js'
import { logAccountChange } from '../identity/accountChangeLog.js'
import type { ActingAdmin } from '../identity/adminActor.js'
import { endAdministrationInTransaction } from '../identity/administrationEnd.js'
import { LegacyAdminAuthorityError } from '../identity/authorityMode.js'
import { currentAuthority } from '../identity/currentAuthority.js'
import {
  type Confirmation,
  type Observed,
  requireAnotherAdministrator,
  requireObserved,
} from '../identity/designationRules.js'
import { acceptedInvitationOfAccountSql } from './invitationStore.js'
import {
  type MemberRemovalActor,
  endAcceptedInvitationsInTransaction,
  endInvitationsToFormerAddressInTransaction,
  endMemberGrantsInTransaction,
  endMemberRequestsInTransaction,
  lockMemberAccessWriters,
} from './memberAccessEnd.js'
import { removalError, removalLocks } from './memberRemovalBusy.js'
import {
  type NewUserChannelGrantsGateway,
  type OpenChannelAgentsInput,
  grantOpenChannelAgentsToNewUser,
  withOpenChannelAgents,
} from './newUserChannelGrants.js'
import { normalizeChannels } from './types.js'

export type DesktopUserRetirementOutcome = 'retired' | 'deleted'

export type RetireDesktopUserResult = {
  id: string
  outcome: DesktopUserRetirementOutcome
  operationId: string
  lifecycleVersion: number | null
  replayed: boolean
  /** The generation as an administrator after it, where the update returns the number. */
  generation?: string
}

export type DesktopUserRetirementErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'idempotency_conflict'
  | 'retirement_conflict'

export class DesktopUserRetirementError extends Error {
  constructor(
    readonly code: DesktopUserRetirementErrorCode,
    message: string = code
  ) {
    super(message)
    this.name = 'DesktopUserRetirementError'
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RETIREMENT_OPERATION = 'retire_desktop_user'

function requireUuid(value: unknown, field: string): string {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!UUID_PATTERN.test(normalized)) {
    throw new DesktopUserRetirementError('invalid_input', `${field} must be a UUID`)
  }
  return normalized
}

function normalizeRetirementActor(
  actor: GfsDesktopOperatorLifecycleActor
): GfsDesktopOperatorLifecycleActor {
  if (!actor || typeof actor !== 'object') {
    throw new DesktopUserRetirementError('invalid_input', 'actor is required')
  }
  if (actor.kind === 'control_admin') {
    return {
      kind: 'control_admin',
      controlAdminId: requireUuid(actor.controlAdminId, 'actor.controlAdminId'),
    }
  }
  if (actor.kind === 'platform_user') {
    return {
      kind: 'platform_user',
      desktopUserId: requireUuid(actor.desktopUserId, 'actor.desktopUserId'),
    }
  }
  throw new DesktopUserRetirementError('invalid_input', 'actor kind is not supported')
}

function retirementActorId(actor: MemberRemovalActor): string {
  switch (actor.kind) {
    case 'control_admin':
      return actor.controlAdminId
    case 'platform_user':
      return actor.desktopUserId
    case 'canonical_admin':
      return actor.userId
  }
}

function requireRetirementReason(value: unknown): string {
  const normalized = String(value ?? '').trim()
  if (!normalized || normalized.length > 512) {
    throw new DesktopUserRetirementError(
      'invalid_input',
      'reason is required and must be at most 512 characters'
    )
  }
  return normalized
}

/** The same rule for a removal and for a change of who is an administrator. */
export function requireIdempotencyKey(value: unknown): string {
  const normalized = normalizeIdempotencyKey(value)
  if (normalized === null) {
    throw new DesktopUserRetirementError(
      'invalid_input',
      'Idempotency-Key is required and must be a printable value of at most 256 characters'
    )
  }
  return normalized
}

function normalizeRequestId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const normalized = value.trim()
  if (!normalized) return null
  if (normalized.length > 256 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new DesktopUserRetirementError(
      'invalid_input',
      'requestId must be a printable value of at most 256 characters'
    )
  }
  return normalized
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function retirementFingerprint(request: {
  /** A member administrator without a generation: they can sign in again before a retry. */
  actor: GfsDesktopOperatorLifecycleActor | { kind: 'canonical_admin'; userId: string }
  targetUserId: string
  reason: string
  idempotencyKeyHash: string
  /** What a member administrator saw and confirmed. */
  observedGeneration?: string
  confirm?: Confirmation
}): string {
  // Stored receipts are compared with this, so the order of the fields is fixed.
  // JSON leaves out the last two where they are undefined.
  return sha256(
    JSON.stringify({
      operation: RETIREMENT_OPERATION,
      actor: request.actor,
      targetUserId: request.targetUserId,
      reason: request.reason,
      idempotencyKeyHash: request.idempotencyKeyHash,
      observedGeneration: request.observedGeneration,
      confirm: request.confirm,
    })
  )
}

function requireLifecycleVersion(value: unknown): number {
  const normalized = typeof value === 'number' ? value : Number(value)
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new DesktopUserRetirementError('retirement_conflict', 'user lifecycle version is invalid')
  }
  return normalized
}

type RetirementOperationRow = {
  id: string
  request_fingerprint: string
  status: string
  outcome: DesktopUserRetirementOutcome | null
  lifecycle_version: string | number | null
}

function completedReplay(
  row: RetirementOperationRow,
  targetUserId: string
): RetireDesktopUserResult {
  if (row.status !== 'completed' || (row.outcome !== 'retired' && row.outcome !== 'deleted')) {
    throw new DesktopUserRetirementError(
      'retirement_conflict',
      'retirement operation is not terminal'
    )
  }
  return {
    id: targetUserId,
    outcome: row.outcome,
    operationId: String(row.id),
    lifecycleVersion:
      row.outcome === 'retired' ? requireLifecycleVersion(row.lifecycle_version) : null,
    replayed: true,
  }
}

/**
 * Whether a person is an administrator, and the number that a change of it has to
 * name. Only an administrator who is a member account asks for them: while old
 * accounts administer, no member account is one.
 */
type DesignationRow = { is_administrator?: boolean; admin_generation?: string }

const designationColumns = (wanted: boolean | undefined) =>
  wanted ? ', u.is_administrator, u.admin_authority_generation::text AS admin_generation' : ''

const designationOf = (row: DesignationRow) =>
  row.is_administrator === undefined
    ? {}
    : { isAdministrator: row.is_administrator, adminGeneration: row.admin_generation }

type AdminUserRow = {
  id: string
  email: string
  name?: string | null
  picture?: string | null
  display_name?: string | null
  control_admin_id?: string | null
  active_team_count: string | number
  teams?: unknown
  password_pending_from_accepted_invitation?: unknown
  lifecycle_state: string
} & DesignationRow

export type UserLifecycleState = 'active' | 'retired'

/** users.lifecycle_state is NOT NULL and CHECKed to these two values (db.ts). */
function userLifecycleState(value: string): UserLifecycleState {
  if (value === 'active' || value === 'retired') return value
  throw new Error(`unexpected users.lifecycle_state: ${value}`)
}

function mapAdminUserRow(row: AdminUserRow) {
  return {
    id: String(row.id),
    email: String(row.email),
    name: (row.name ?? null) as string | null,
    picture: (row.picture ?? null) as string | null,
    displayName: (row.display_name ?? null) as string | null,
    controlAdminId: (row.control_admin_id ?? null) as string | null,
    activeTeamCount: Number(row.active_team_count || 0),
    teams: (Array.isArray(row.teams) ? row.teams : []).map(teamValue => {
      const team =
        teamValue && typeof teamValue === 'object' ? (teamValue as Record<string, unknown>) : {}
      return {
        id: String(team.id || ''),
        name: String(team.name || ''),
        role: String(team.role || 'member'),
      }
    }),
    passwordPendingFromAcceptedInvitation: Boolean(row.password_pending_from_accepted_invitation),
    lifecycleState: userLifecycleState(row.lifecycle_state),
    ...designationOf(row),
  }
}

const adminUserSelect = (options: { withDesignation?: boolean }) => `SELECT u.id,
            u.email,
            u.name,
            u.picture,
            p.display_name,
            u.lifecycle_state,
            ca.id AS control_admin_id,
            COUNT(DISTINCT CASE WHEN tm.status = 'active' THEN tm.team_id END) AS active_team_count,
            COALESCE(
              jsonb_agg(
                DISTINCT jsonb_build_object('id', t.id, 'name', t.name, 'role', tm.role)
              ) FILTER (WHERE tm.status = 'active' AND t.id IS NOT NULL),
              '[]'::jsonb
            ) AS teams,
            EXISTS (
              SELECT 1
                FROM invitations i
               WHERE ${acceptedInvitationOfAccountSql('i', 'u')}
                 AND u.password_hash IS NULL
                 -- Password setup resend refuses an OIDC-linked account, so it is never offered.
                 AND NOT EXISTS (SELECT 1 FROM user_oidc_links l WHERE l.user_id = u.id)
            ) AS password_pending_from_accepted_invitation${designationColumns(options.withDesignation)}
       FROM users u
  LEFT JOIN profiles p ON p.user_id = u.id
  LEFT JOIN control_admin_users ca ON lower(ca.email) = lower(u.email)
  LEFT JOIN team_members tm ON tm.user_id = u.id
  LEFT JOIN teams t ON t.id = tm.team_id`

const ADMIN_USER_GROUP_ORDER = `GROUP BY u.id, u.email, u.name, u.picture, p.display_name, u.lifecycle_state, ca.id
  ORDER BY (u.lifecycle_state = 'active') DESC, u.email ASC`

/**
 * Creates a member account. An administrator who is a member account themselves does it
 * in the transaction that has checked them, `within`: whoever opens that one has read
 * the open channels before, see withOpenChannelAgents.
 */
export async function createAdminUser(input: {
  gateway: NewUserChannelGrantsGateway
  operatorSub: ActingAdmin
  email: string
  name: string
  within?: { db: DbTransactionClient; openChannelAgents: OpenChannelAgentsInput }
}) {
  const { gateway, operatorSub, email, name } = input
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) throw new Error('email is required')

  const create = async (db: DbTransactionClient, openChannelAgents: OpenChannelAgentsInput) => {
    const userResult = await db.query(
      `INSERT INTO users(email, name)
         VALUES ($1, $2)
         RETURNING id, email, name, picture`,
      [normalizedEmail, name.trim() || null]
    )
    const user = userResult.rows[0] as {
      id: string
      email: string
      name: string | null
      picture: string | null
    }

    await db.query(
      `INSERT INTO profiles(user_id, display_name)
         VALUES($1, $2)
         ON CONFLICT (user_id) DO NOTHING`,
      [user.id, name.trim() || null]
    )

    await grantOpenChannelAgentsToNewUser({
      db,
      userId: user.id,
      operatorSub,
      openChannelAgents,
    })

    return user
  }
  if (input.within) return create(input.within.db, input.within.openChannelAgents)
  return withOpenChannelAgents(gateway, openChannelAgents =>
    withTransaction(db => create(db, openChannelAgents))
  )
}

/**
 * The Control UI user list. By default it lists active users only: that is
 * for the Users page roster (the host detail bundle uses the default too),
 * which shows the people who have access. `includeRetired` is for `GET /admin/users` without
 * `active=true`, whose callers resolve stored user ids to names, and for the invitation guard: a
 * retired row still holds its address, and an invitation to it could never be
 * accepted. Each item carries its `lifecycleState`, so the guard can tell a
 * removed member's address from an active member's. Retired rows sort after
 * active ones, so the row cap never drops an active user for a retired one.
 */
export async function listUsers(
  searchQuery = '',
  options: Readonly<{ includeRetired?: boolean; withDesignation?: boolean }> = {}
) {
  const query = searchQuery.trim()
  const { withDesignation } = options
  const result = await pool.query(
    `${adminUserSelect({ withDesignation })}
      WHERE (
        $1 = ''
        OR u.email ILIKE $2
        OR COALESCE(u.name, '') ILIKE $2
        OR COALESCE(p.display_name, '') ILIKE $2
        OR u.id::text = $1
      )
        AND ($3::boolean OR u.lifecycle_state = 'active')
   ${ADMIN_USER_GROUP_ORDER}
      LIMIT 100`,
    [query, `%${query}%`, options.includeRetired === true]
  )
  return result.rows.map(row => mapAdminUserRow(row as AdminUserRow))
}

/**
 * One user, also one who was removed. `withDesignation` is for an administrator who is a
 * member account, and also says whether the user was removed.
 */
export async function getAdminUserContext(
  userId: string,
  options: Readonly<{ withDesignation?: boolean }> = {},
  db: Pick<DbClient, 'query'> = pool
) {
  const result = await db.query(
    `SELECT u.id, u.email, u.name, u.picture, p.display_name, p.channels, u.lifecycle_state${designationColumns(options.withDesignation)}
       FROM users u
  LEFT JOIN profiles p ON p.user_id = u.id
      WHERE u.id = $1
      LIMIT 1`,
    [userId]
  )

  const row = result.rows[0] as
    | ({
        id: string
        email: string
        name: string | null
        picture: string | null
        display_name: string | null
        channels: unknown
        lifecycle_state: string
      } & DesignationRow)
    | undefined

  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    picture: row.picture,
    displayName: row.display_name || null,
    channels: normalizeChannels(row.channels),
    ...(options.withDesignation ? { lifecycleState: userLifecycleState(row.lifecycle_state) } : {}),
    ...designationOf(row),
  }
}

/** What the form for a member sends besides the address. */
function profileInput(name: string | undefined, channelsInput: unknown) {
  const hasName = typeof name === 'string'
  return {
    channels: normalizeChannels(channelsInput),
    hasName,
    nextName: hasName ? name.trim() || null : null,
  }
}

async function saveProfile(
  db: Pick<DbClient, 'query'>,
  userId: string,
  { channels, hasName, nextName }: ReturnType<typeof profileInput>
): Promise<void> {
  await db.query(
    `INSERT INTO profiles(user_id, display_name, channels)
       VALUES($1, CASE WHEN $3 THEN $4 ELSE NULL END, $2::jsonb)
       ON CONFLICT (user_id)
       DO UPDATE SET
         channels = EXCLUDED.channels,
         display_name = CASE WHEN $3 THEN EXCLUDED.display_name ELSE profiles.display_name END,
         updated_at = NOW()`,
    [userId, JSON.stringify(channels), hasName, nextName]
  )
}

/**
 * Saves the name and the channels of a member, for an administrator who is a member
 * account. The address is what people sign in with there, and has an action of its own
 * (changeEmail). A form that was opened before the address changed still sends the
 * former one. Then nothing is saved, so that nobody believes that the address was.
 *
 * `db` is the transaction that has checked the administrator and holds the row of the
 * member. The answer shows what is saved.
 */
export async function saveMemberProfile(
  db: DbTransactionClient,
  userId: string,
  given: { email?: string; name: string | undefined; channels: unknown }
) {
  const profile = profileInput(given.name, given.channels)
  const { email } = given
  const found = await db.query(
    `SELECT (${belongsToAccount('email', '$2::text')}) IS TRUE AS "hasEmail"
       FROM users
      WHERE id = $1`,
    // No text in PostgreSQL has a zero byte, and asking for one is an error.
    [userId, email === undefined || email.includes('\0') ? null : email]
  )
  const member = found.rows[0] as { hasEmail: boolean } | undefined
  if (!member) return null
  if (email !== undefined && !member.hasEmail) return { error: 'binding_changed' as const }

  await db.query(
    `UPDATE users
        SET name = CASE WHEN $2 THEN $3 ELSE name END,
            updated_at = NOW()
      WHERE id = $1`,
    [userId, profile.hasName, profile.nextName]
  )
  await saveProfile(db, userId, profile)
  return getAdminUserContext(userId, { withDesignation: true }, db)
}

/**
 * Saves the address, the name and the channels of a member, while old accounts
 * administer. A new address revokes the open invitations to the former one.
 */
export async function updateAdminUserContext(
  userId: string,
  email: string,
  name: string | undefined,
  channelsInput: unknown
) {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) {
    throw new Error('email is required')
  }
  const profile = profileInput(name, channelsInput)

  return withTransaction(async db => {
    const before = await db.query(`SELECT email FROM users WHERE id = $1 FOR UPDATE`, [userId])
    const formerEmail = (before.rows[0] as { email: string } | undefined)?.email
    if (formerEmail === undefined) return null

    await db.query(
      `UPDATE users
          SET email = $2,
              email_set_at = CASE WHEN email IS DISTINCT FROM $2 THEN now() ELSE email_set_at END,
              name = CASE WHEN $3 THEN $4 ELSE name END,
              updated_at = NOW()
        WHERE id = $1`,
      [userId, normalizedEmail, profile.hasName, profile.nextName]
    )
    const formerAddress = formerEmail.trim().toLowerCase()
    if (formerAddress !== normalizedEmail) {
      await endInvitationsToFormerAddressInTransaction(db, formerAddress)
    }

    await saveProfile(db, userId, profile)

    return getAdminUserContext(userId)
  })
}

/**
 * True while OIDC member sign-in is switched on. A member removed then is kept
 * as a retired row even without link history: OIDC sign-in finds a hard-deleted
 * member's address unused and, where it creates accounts, would create the
 * member again. The check reads the configuration at removal time only, so a
 * member removed while member sign-in was off is still hard-deleted. A
 * configuration that cannot be read counts as on only while the switch is set.
 */
function memberSignInConfigured(): boolean {
  try {
    return (
      loadOidcProviderConfiguration(process.env, config.oauthEncryptionKey)?.memberSignIn != null
    )
  } catch (error) {
    // Only the exact switch value turns member sign-in on, so with the switch
    // unset (or blank) it is off whatever else failed to load: the member is
    // hard-deleted, and dropping the error is correct because the OIDC routes
    // log the settings at fault on their own requests.
    if (!process.env.CONTROL_API_OIDC_MEMBER_SIGN_IN?.trim()) return false
    // With the switch set, an unreadable configuration may still have it on,
    // so the row is kept, which fails safe: a deleted member cannot be
    // restored, while a retired row only holds its address (nothing in
    // control-api purges it; reusing the address needs an admin fix). This
    // logs the class only.
    rootLogger.warn(
      {
        component: 'desktop_user_retirement',
        event: 'retirement_oidc_configuration_unreadable',
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
      },
      'OIDC configuration is unreadable; the removed member is kept as a retired row'
    )
    return true
  }
}

async function readActiveIdentityKeys(
  db: DbClient,
  userId: string,
  options: { forUpdate: boolean }
): Promise<Array<{ adapter: ExternalChannelMediumAdapter; key: ExternalChannelIdentityKey }>> {
  const identities = await db.query(
    `SELECT medium,
            provider_scope_id AS "providerScopeId",
            provider_account_id AS "providerAccountId"
       FROM external_channel_identities
      WHERE user_id = $1::uuid AND disabled_at IS NULL
      ${options.forUpdate ? 'FOR UPDATE' : ''}`,
    [userId]
  )
  return (identities.rows as Array<{ medium: string } & ExternalChannelIdentityKey>).map(
    ({ medium, providerScopeId, providerAccountId }) => {
      const adapter = externalChannelMediumAdapterFor(medium)
      if (!adapter) throw new Error('external_channel_medium_adapter_mismatch')
      return { adapter, key: { providerScopeId, providerAccountId } }
    }
  )
}

/**
 * Approval canApprove reads an enabled medium account and ignores lifecycle
 * state, so both the hard-delete and the tombstone paths have to disable it.
 *
 * The caller holds the member's row `FOR UPDATE`, so no link or code confirm
 * can give the member another identity while this runs.
 */
async function disableWorkflowApprovalMedium(db: DbClient, userId: string): Promise<void> {
  // The keys are read without a row lock, because the key locks come before the
  // identity rows. Another writer can end an identity while this waits for its
  // key, so the identities are read again under the locks.
  const keys = await readActiveIdentityKeys(db, userId, { forUpdate: false })
  await lockExternalChannelIdentityKeys(
    db,
    keys.map(({ adapter, key }) => ({ medium: adapter.medium, key }))
  )
  const identities = await readActiveIdentityKeys(db, userId, { forUpdate: true })
  // The updates below take the account rows one key at a time. Locking all of
  // the member's rows here, by ascending id, keeps that from deadlocking with a
  // channel deletion, which holds rows of several keys.
  await db.query(
    `SELECT id
       FROM workflow_approval_medium_accounts
      WHERE user_id = $1::uuid AND disabled_at IS NULL
      ORDER BY id
      FOR NO KEY UPDATE`,
    [userId]
  )
  // The user's active identities go first, with every row of their keys
  // (`retire`), so no later email match resolves to the retired user.
  for (const { adapter, key } of identities) {
    await disableExternalChannelIdentityKey(db, adapter, key, 'retire')
  }
  await db.query(
    `UPDATE workflow_approval_medium_accounts
        SET disabled_at = COALESCE(disabled_at, NOW()),
            updated_at = NOW()
      WHERE user_id = $1::uuid
        AND disabled_at IS NULL`,
    [userId]
  )
  await db.query(
    `UPDATE workflow_approval_medium_challenges
        SET consumed_at = COALESCE(consumed_at, NOW()),
            expires_at = LEAST(expires_at, NOW())
      WHERE user_id = $1::uuid
        AND consumed_at IS NULL`,
    [userId]
  )
}

/**
 * The receipt of a retirement that this administrator requested with their old
 * administrator account, for a retry whose first answer was lost. It is null
 * when there is none.
 *
 * Only the recorded mapping says which old account was theirs. An old account
 * with the same id as the member account can be somebody else. The request has
 * to be the same one, and nothing is written.
 */
export async function readFormerAccountReceipt(
  db: DbClient,
  adminUserIdInput: string,
  userIdInput: string,
  reasonInput: string,
  idempotencyKeyInput: string
): Promise<RetireDesktopUserResult | null> {
  const adminUserId = requireUuid(adminUserIdInput, 'actor.userId')
  const targetUserId = requireUuid(userIdInput, 'userId')
  const reason = requireRetirementReason(reasonInput)
  const idempotencyKeyHash = sha256(requireIdempotencyKey(idempotencyKeyInput))
  const result = await db.query(
    `SELECT o.id::text AS id,
            o.request_fingerprint,
            o.status,
            o.outcome,
            o.lifecycle_version,
            o.actor_control_admin_id::text AS control_admin_id
       FROM identity_admin_mappings m
       JOIN desktop_user_retirement_operations o
         ON o.actor_control_admin_id = m.legacy_admin_id
      WHERE m.user_id = $1::uuid
        AND o.operation = '${RETIREMENT_OPERATION}'
        AND o.actor_type = 'control_admin'
        AND o.target_user_id = $2::uuid
        AND o.idempotency_key_hash = $3`,
    [adminUserId, targetUserId, idempotencyKeyHash]
  )
  const row = result.rows[0] as (RetirementOperationRow & { control_admin_id: string }) | undefined
  if (!row) return null
  const requestFingerprint = retirementFingerprint({
    actor: { kind: 'control_admin', controlAdminId: row.control_admin_id },
    targetUserId,
    reason,
    idempotencyKeyHash,
  })
  if (row.request_fingerprint !== requestFingerprint) {
    throw new DesktopUserRetirementError(
      'idempotency_conflict',
      'Idempotency-Key was reused with a different retirement request'
    )
  }
  return completedReplay(row, targetUserId)
}

const RETIREMENT_ACTOR_COLUMN: Record<MemberRemovalActor['kind'], string> = {
  control_admin: 'actor_control_admin_id',
  platform_user: 'actor_desktop_user_id',
  canonical_admin: 'actor_canonical_admin_user_id',
}

type RetirementRequest = {
  actor: MemberRemovalActor
  targetUserId: string
  reason: string
  requestId: string | null
  idempotencyKeyHash: string
  requestFingerprint: string
  /** What the member administrator saw. The others remove whoever has the id. */
  observed?: Observed
  /** Runs under the lock on the member's row, before anything ends. */
  authorize?: (db: DbClient) => Promise<void>
  retainWithoutLinkHistory: boolean
  unifiedAccounts: boolean
}

type RetirementIntent = Pick<
  RetirementRequest,
  'actor' | 'targetUserId' | 'reason' | 'idempotencyKeyHash'
>

function retirementIntent(
  actor: GfsDesktopOperatorLifecycleActor,
  userId: string,
  reason: string,
  idempotencyKey: string
) {
  return {
    actor: normalizeRetirementActor(actor),
    targetUserId: requireUuid(userId, 'userId'),
    reason: requireRetirementReason(reason),
    idempotencyKeyHash: sha256(requireIdempotencyKey(idempotencyKey)),
  }
}

/** The answer of the same request of the same actor from before, or null. */
async function readOwnReceipt(
  db: Pick<DbClient, 'query'>,
  request: RetirementIntent & { requestFingerprint: string },
  { lock }: { lock: boolean }
): Promise<RetireDesktopUserResult | null> {
  const { actor, targetUserId } = request
  const existing = await db.query(
    `SELECT id::text AS id,
            request_fingerprint,
            status,
            outcome,
            lifecycle_version
       FROM desktop_user_retirement_operations
      WHERE operation = '${RETIREMENT_OPERATION}'
        AND ${RETIREMENT_ACTOR_COLUMN[actor.kind]} = $1::uuid
        AND target_user_id = $2::uuid
        AND idempotency_key_hash = $3
      ${lock ? 'FOR UPDATE' : ''}`,
    [retirementActorId(actor), targetUserId, request.idempotencyKeyHash]
  )
  const row = existing.rows[0] as RetirementOperationRow | undefined
  if (!row) return null
  if (row.request_fingerprint !== request.requestFingerprint) {
    throw new DesktopUserRetirementError(
      'idempotency_conflict',
      'Idempotency-Key was reused with a different retirement request'
    )
  }
  return completedReplay(row, targetUserId)
}

/**
 * The answer that a removal gave to the same request before, or null. It takes no lock,
 * and refuses a request that is not valid or reuses the key, as the removal does.
 */
export async function readRetirementReceipt(
  db: Pick<DbClient, 'query'>,
  ...request: Parameters<typeof retirementIntent>
): Promise<RetireDesktopUserResult | null> {
  const intent = retirementIntent(...request)
  return readOwnReceipt(
    db,
    { ...intent, requestFingerprint: retirementFingerprint(intent) },
    { lock: false }
  )
}

/** Records the request, or returns the answer of the same request from before. */
async function claimRetirement(
  db: DbClient,
  request: RetirementRequest
): Promise<{ operationId: string } | { replay: RetireDesktopUserResult }> {
  const { actor, targetUserId, reason, requestId, idempotencyKeyHash, requestFingerprint } = request
  const actorId = retirementActorId(actor)
  const claim =
    actor.kind === 'canonical_admin'
      ? await db.query(
          `INSERT INTO desktop_user_retirement_operations(
             operation, actor_type, actor_canonical_admin_user_id, target_user_id,
             idempotency_key_hash, request_fingerprint, reason, request_id
           )
           VALUES ('${RETIREMENT_OPERATION}', $1, $2::uuid, $3::uuid, $4, $5, $6, $7)
           ON CONFLICT DO NOTHING
           RETURNING id::text AS id`,
          [
            actor.kind,
            actorId,
            targetUserId,
            idempotencyKeyHash,
            requestFingerprint,
            reason,
            requestId,
          ]
        )
      : await db.query(
          `INSERT INTO desktop_user_retirement_operations(
             operation,
             actor_type,
             actor_control_admin_id,
             actor_desktop_user_id,
             target_user_id,
             idempotency_key_hash,
             request_fingerprint,
             reason,
             request_id
           )
           VALUES (
             '${RETIREMENT_OPERATION}',
             $1,
             $2::uuid,
             $3::uuid,
             $4::uuid,
             $5,
             $6,
             $7,
             $8
           )
           ON CONFLICT DO NOTHING
           RETURNING id::text AS id`,
          [
            actor.kind,
            actor.kind === 'control_admin' ? actor.controlAdminId : null,
            actor.kind === 'platform_user' ? actor.desktopUserId : null,
            targetUserId,
            idempotencyKeyHash,
            requestFingerprint,
            reason,
            requestId,
          ]
        )

  if ((claim.rowCount ?? 0) === 0) {
    const replay = await readOwnReceipt(db, request, { lock: true })
    if (!replay) {
      throw new DesktopUserRetirementError(
        'retirement_conflict',
        'retirement operation could not be resolved after an idempotency conflict'
      )
    }
    return { replay }
  }

  const operationId = String((claim.rows[0] as { id?: unknown } | undefined)?.id ?? '')
  if (!UUID_PATTERN.test(operationId)) {
    throw new DesktopUserRetirementError(
      'retirement_conflict',
      'retirement operation id is invalid'
    )
  }
  return { operationId }
}

/**
 * Whether the row of a member without history may be deleted. Only while old accounts
 * administer the deployment: with unified accounts the row stays, and with it the
 * address stays reserved. Nothing else of a removal reads the record.
 *
 * Right after the switch the record can be ahead of the release floor of this pod,
 * which confirms it. Member accounts administer then too.
 */
async function rowMayBeDeleted(db: DbClient): Promise<boolean> {
  const authority = await currentAuthority(db)
  if (authority.mode !== 'unverifiable') return authority.mode === 'legacy'
  if (authority.reason === 'floor_record_missing') return false
  throw new LegacyAdminAuthorityError('authority_unverifiable')
}

async function retireInTransaction(
  db: DbClient,
  request: RetirementRequest
): Promise<RetireDesktopUserResult> {
  const { actor, targetUserId, reason, requestId, unifiedAccounts } = request
  // The caller of a removal with unified accounts has an answer of its own for a
  // lock that was not free (busyAfterLockWait).
  const locks = unifiedAccounts ? db : removalLocks(db)
  const claim = await claimRetirement(locks, request)
  if ('replay' in claim) return claim.replay
  const { operationId } = claim

  if (!unifiedAccounts) await lockMemberAccessWriters(locks, targetUserId)
  const userResult = await locks.query(
    `SELECT id::text AS id, lifecycle_state, lifecycle_version${unifiedAccounts ? ', email' : ''}
       FROM users
      WHERE id = $1::uuid
      FOR UPDATE`,
    [targetUserId]
  )
  const user = userResult.rows[0] as
    | { id?: unknown; lifecycle_state?: unknown; lifecycle_version?: unknown; email?: string }
    | undefined
  if (!user || user.id !== targetUserId) {
    throw new DesktopUserRetirementError('not_found', 'Desktop user does not exist')
  }
  if (request.observed) {
    const person = await requireObserved(db, request.observed, retirementActorId(actor))
    if (person.isAdministrator) await requireAnotherAdministrator(db, targetUserId)
  } else if (user.lifecycle_state !== 'active') {
    throw new DesktopUserRetirementError(
      'retirement_conflict',
      'Desktop user is not in the active lifecycle state'
    )
  }
  const lifecycleVersion = requireLifecycleVersion(user.lifecycle_version)
  await request.authorize?.(locks)

  const history = await db.query(
    `SELECT EXISTS(
       SELECT 1
         FROM gfs_desktop_operator_links
        WHERE user_id = $1::uuid
     ) AS has_operator_link_history,
     EXISTS(
       SELECT 1
         FROM user_oidc_links
        WHERE user_id = $1::uuid
     ) AS has_oidc_link`,
    [targetUserId]
  )
  const historyRow = history.rows[0] as
    | { has_operator_link_history?: unknown; has_oidc_link?: unknown }
    | undefined
  const hasOperatorLinkHistory = historyRow?.has_operator_link_history === true
  // An OIDC link is identity history (user_oidc_links.user_id is ON DELETE
  // RESTRICT): the member is retained as a retired row, never purged.
  const hasLinkHistory = hasOperatorLinkHistory || historyRow?.has_oidc_link === true

  await disableWorkflowApprovalMedium(locks, targetUserId)
  await endMemberRequestsInTransaction(
    locks,
    targetUserId,
    ...(unifiedAccounts ? [{ unifiedAccounts }] : [])
  )
  if (unifiedAccounts) {
    await revokeControlAdminInvitations(db, { memberInvitationsTo: user.email as string })
  }

  if (
    !hasLinkHistory &&
    !request.retainWithoutLinkHistory &&
    !memberSignInConfigured() &&
    (await rowMayBeDeleted(db))
  ) {
    await endAcceptedInvitationsInTransaction(locks, targetUserId)
    await endMemberGrantsInTransaction(db, { userId: targetUserId, actor, requestId })
    const deleted = await locks.query(
      `DELETE FROM users
        WHERE id = $1::uuid
          AND lifecycle_state = 'active'
          AND lifecycle_version = $2
        RETURNING id::text AS id`,
      [targetUserId, lifecycleVersion]
    )
    if ((deleted.rowCount ?? 0) !== 1) {
      throw new DesktopUserRetirementError(
        'retirement_conflict',
        'Desktop user changed during retirement'
      )
    }
    const completed = await db.query(
      `UPDATE desktop_user_retirement_operations
          SET status = 'completed',
              outcome = 'deleted',
              completed_at = NOW()
        WHERE id = $1::uuid
          AND status = 'pending'`,
      [operationId]
    )
    if ((completed.rowCount ?? 0) !== 1) {
      throw new DesktopUserRetirementError(
        'retirement_conflict',
        'retirement operation changed before completion'
      )
    }
    return {
      id: targetUserId,
      outcome: 'deleted',
      operationId,
      lifecycleVersion: null,
      replayed: false,
    }
  }

  let revoked = false
  try {
    if (actor.kind === 'canonical_admin') {
      await endAdministrationInTransaction(db, {
        userId: targetUserId,
        byUserId: actor.userId,
        demoted: false,
        reason,
        requestId,
        operationId,
      })
    }
    revoked = await gfsDesktopOperatorLinkService.retireParentInTransaction(db, {
      kind: 'desktop_user',
      parentId: targetUserId,
      actor,
      reason,
      requestId,
      operationId,
    })
  } catch (error) {
    if (error instanceof GfsDesktopOperatorLinkError && error.code === 'link_conflict') {
      throw new DesktopUserRetirementError(
        'retirement_conflict',
        'operator link changed during retirement'
      )
    }
    throw error
  }
  if (hasOperatorLinkHistory && !revoked) {
    throw new DesktopUserRetirementError(
      'retirement_conflict',
      'operator-link history has no active generation to retire'
    )
  }

  await endMemberGrantsInTransaction(db, {
    userId: targetUserId,
    actor,
    requestId,
    ...(unifiedAccounts ? { unifiedAccounts } : {}),
  })

  const transitioned = unifiedAccounts
    ? await locks.query(
        `UPDATE users
            SET lifecycle_state = 'retired',
                is_administrator = false,
                retired_at = NOW(),
                retirement_reason = $2,
                retired_by_type = $3,
                retired_by_canonical_admin_user_id = $4::uuid,
                retired_by_desktop_user_id = $5::uuid,
                retirement_request_id = $6,
                retirement_operation_id = $7::uuid,
                lifecycle_version = lifecycle_version + 1,
                updated_at = NOW()
          WHERE id = $1::uuid
            AND lifecycle_state = 'active'
            AND lifecycle_version = $8
        RETURNING lifecycle_version, admin_authority_generation::text AS generation`,
        [
          targetUserId,
          reason,
          actor.kind,
          actor.kind === 'canonical_admin' ? actor.userId : null,
          actor.kind === 'platform_user' ? actor.desktopUserId : null,
          requestId,
          operationId,
          lifecycleVersion,
        ]
      )
    : await locks.query(
        `UPDATE users
            SET lifecycle_state = 'retired',
                retired_at = NOW(),
                retirement_reason = $2,
                retired_by_type = $3,
                retired_by_control_admin_id = $4::uuid,
                retired_by_desktop_user_id = $5::uuid,
                retirement_request_id = $6,
                retirement_operation_id = $7::uuid,
                lifecycle_version = lifecycle_version + 1,
                updated_at = NOW()
          WHERE id = $1::uuid
            AND lifecycle_state = 'active'
            AND lifecycle_version = $8
        RETURNING lifecycle_version`,
        [
          targetUserId,
          reason,
          actor.kind,
          actor.kind === 'control_admin' ? actor.controlAdminId : null,
          actor.kind === 'platform_user' ? actor.desktopUserId : null,
          requestId,
          operationId,
          lifecycleVersion,
        ]
      )
  if ((transitioned.rowCount ?? 0) !== 1) {
    throw new DesktopUserRetirementError(
      'retirement_conflict',
      'Desktop user changed during retirement'
    )
  }
  const { lifecycle_version, generation } = transitioned.rows[0] as {
    lifecycle_version?: unknown
    generation?: string
  }
  const nextLifecycleVersion = requireLifecycleVersion(lifecycle_version)
  // With the version of the update above: the revocation checks it and does
  // not advance the lifecycle a second time.
  await revokeAllUserSessions(
    targetUserId,
    'member_removed',
    locks,
    undefined,
    nextLifecycleVersion
  )
  const completed = await db.query(
    `UPDATE desktop_user_retirement_operations
        SET status = 'completed',
            outcome = 'retired',
            lifecycle_version = $2,
            lifecycle_operation_id = $1::uuid,
            completed_at = NOW()
      WHERE id = $1::uuid
        AND status = 'pending'`,
    [operationId, nextLifecycleVersion]
  )
  if ((completed.rowCount ?? 0) !== 1) {
    throw new DesktopUserRetirementError(
      'retirement_conflict',
      'retirement operation changed before completion'
    )
  }
  return {
    id: targetUserId,
    outcome: 'retired',
    operationId,
    lifecycleVersion: nextLifecycleVersion,
    replayed: false,
    ...(generation === undefined ? {} : { generation }),
  }
}

/**
 * Retire a Desktop user under one caller-owned transaction, and end all of the
 * member's access with it (memberAccessEnd.ts, which also names the lock order).
 *
 * A user with operator-link or OIDC-link history is retained as a lifecycle
 * tombstone, and so is every user removed while OIDC member sign-in is on, or
 * once member accounts administer the deployment. The legacy physical delete
 * remains available only when none applies, and its durable operation row makes
 * retries safe even after the user row is gone. Every non-terminal failure throws
 * so the transaction rolls back the pending operation, governed events, link state,
 * and user mutation together.
 *
 * One that cannot get its locks ends with a MemberRemovalBusyError. With unified
 * accounts the error stays as it is, and the caller answers it with
 * busyAfterLockWait.
 *
 * It is for an old administrator account and for a team admin. An administrator who
 * is a member account calls retireUser (services/identity/designation.ts).
 */
export async function retireDesktopUser(
  actorInput: GfsDesktopOperatorLifecycleActor,
  userIdInput: string,
  reasonInput: string,
  idempotencyKeyInput: string,
  requestIdInput: string | null | undefined,
  options: {
    /** The transaction of the caller, who calls logRetirement after its commit. */
    db?: DbClient
    authorize?: (db: DbClient) => Promise<void>
    retainWithoutLinkHistory?: boolean
    /**
     * `db` holds the locks of lockPrincipals, which knows who is `removed`. The rows of
     * the removal then name the kind of a member who acts.
     */
    unifiedAccounts?: boolean
  } = {}
): Promise<RetireDesktopUserResult> {
  const { db, authorize } = options
  const intent = retirementIntent(actorInput, userIdInput, reasonInput, idempotencyKeyInput)
  const request = {
    ...intent,
    requestId: normalizeRequestId(requestIdInput),
    requestFingerprint: retirementFingerprint(intent),
    authorize,
    retainWithoutLinkHistory: options.retainWithoutLinkHistory === true,
    unifiedAccounts: options.unifiedAccounts === true,
  }
  try {
    if (db) return await retireInTransaction(db, request)
    const result = await withTransaction(within => retireInTransaction(within, request))
    logRetirement(intent.actor, result)
    return result
  } catch (error) {
    throw request.unifiedAccounts ? error : removalError(error)
  }
}

/**
 * The removal by an administrator who is a member account, in the transaction that has
 * begun with assertProtectedAdmin, which knows who is `removed`. The caller calls
 * logRetirement after the commit.
 */
export async function retireByAdministratorInTransaction(
  db: DbClient,
  input: {
    admin: { userId: string; generation: string }
    target: Observed
    confirm: Confirmation
    reason: string
    idempotencyKey: string
    requestId: string | null
  }
): Promise<RetireDesktopUserResult> {
  const { admin, target, confirm } = input
  const former = await readFormerAccountReceipt(
    db,
    admin.userId,
    target.userId,
    input.reason,
    input.idempotencyKey
  )
  if (former) return former
  const intent = {
    targetUserId: requireUuid(target.userId, 'userId'),
    reason: requireRetirementReason(input.reason),
    idempotencyKeyHash: sha256(requireIdempotencyKey(input.idempotencyKey)),
  }
  return retireInTransaction(db, {
    ...intent,
    actor: { kind: 'canonical_admin', ...admin },
    requestId: normalizeRequestId(input.requestId),
    requestFingerprint: retirementFingerprint({
      ...intent,
      actor: { kind: 'canonical_admin', userId: admin.userId },
      observedGeneration: target.generation,
      confirm,
    }),
    observed: target,
    retainWithoutLinkHistory: true,
    unifiedAccounts: true,
  })
}

/** For the caller of a retirement, after its commit. A replay has changed nothing. */
export function logRetirement(actor: MemberRemovalActor, result: RetireDesktopUserResult): void {
  if (result.replayed) return
  logAccountChange({
    action: 'retire',
    userId: result.id,
    actorKind: actor.kind,
    actorId: retirementActorId(actor),
    generation: result.generation ?? null,
  })
}

export type RetireDesktopUserInTransactionInput = {
  actor: GfsDesktopOperatorLifecycleActor
  userId: string
  reason: string
  idempotencyKey: string
  requestId: string | null
  /**
   * Always leave a `retired` tombstone, even without operator-link or OIDC-link
   * history while member sign-in is off (where retireDesktopUser hard-deletes).
   * A hand-over needs the tombstone and must not fail on FKs that a hard delete
   * could hit.
   */
  retainWithoutLinkHistory?: boolean
}

/** Same lifecycle as retireDesktopUser, inside the caller's transaction. */
export async function retireDesktopUserInTransaction(
  db: DbClient,
  input: RetireDesktopUserInTransactionInput
): Promise<RetireDesktopUserResult> {
  return retireDesktopUser(
    input.actor,
    input.userId,
    input.reason,
    input.idempotencyKey,
    input.requestId,
    { db, retainWithoutLinkHistory: input.retainWithoutLinkHistory === true }
  )
}
