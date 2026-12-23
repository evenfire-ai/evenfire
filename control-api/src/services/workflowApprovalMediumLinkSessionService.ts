import { createHash, randomInt } from 'node:crypto'
import { type DbClient, pool, withTransaction } from '../db.js'
import { rootLogger } from '../observability/logger.js'
import {
  isExcludedFrom,
  readActiveExclusions,
  readKeyLinkState,
} from './externalChannelExclusions.js'
import { lockExternalChannelIdentityKey } from './externalChannelIdentityKeyLock.js'
import {
  deleteUnmatchedSendersOfKey,
  insertIdentity,
  selectIdentitiesOfKeyForUpdate,
} from './externalChannelIdentityService.js'
import type {
  ExternalChannelIdentityKey,
  ExternalChannelMedium,
  ExternalChannelMediumAdapter,
} from './externalChannelMediumAdapters.js'
import {
  type MediumIdentityInput,
  type VerifiedMediumAccount,
  normalizeMediumIdentity,
} from './workflowApprovalMediumIdentityService.js'

const log = rootLogger.child({ module: 'medium-link-session' })

const LINK_SESSION_PROVIDER_USER_ID = '__reader_link__'
const LINK_SESSION_HASH_PREFIX = 'reader-link-sha256'
const LINK_SESSION_TTL_SECONDS = 2 * 60
const LINK_SESSION_CODE_ATTEMPTS = 5
export const LINK_SESSION_CODE_UNAVAILABLE = 'link_session_code_unavailable'
/** How long after its expiry a Slack or Teams link session row is kept. */
const LINK_SESSION_RETENTION_HOURS = 24
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type WorkflowApprovalLinkSession = {
  id: string
  nonce: string
  expiresAt: string
  deepLinkUrl: string | null
}

function nonceHash(nonce: string): string {
  return `${LINK_SESSION_HASH_PREFIX}:${createHash('sha256').update(nonce).digest('hex')}`
}

function randomVerificationCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/**
 * A Slack or Teams link session is bound to one channel and to its workspace
 * (Slack) or tenant (Teams); both are required.
 */
export async function createMediumLinkSession(params: {
  userId: string
  medium: 'slack' | 'teams'
  providerWorkspaceId: string
  communicationChannelRef: string
}): Promise<WorkflowApprovalLinkSession> {
  const medium = params.medium
  const providerWorkspaceId = params.providerWorkspaceId.trim()
  const communicationChannelRef = params.communicationChannelRef.trim()
  if (!providerWorkspaceId) {
    throw new Error(medium === 'slack' ? 'slack_workspace_id_required' : 'teams_tenant_id_required')
  }
  if (!communicationChannelRef) throw new Error('communication_channel_ref_required')
  if (providerWorkspaceId.length > 256 || communicationChannelRef.length > 256) {
    throw new Error('invalid_provider_workspace_id')
  }

  // Rows of Slack and Teams link sessions are kept for a day after they expire.
  await pool.query(
    `DELETE FROM workflow_approval_medium_challenges
      WHERE medium IN ('slack', 'teams')
        AND provider_user_id = '${LINK_SESSION_PROVIDER_USER_ID}'
        AND expires_at < NOW() - interval '1 hour' * $1`,
    [LINK_SESSION_RETENTION_HOURS]
  )

  // idx_wamc_unconsumed_link_code admits one unconsumed session per medium and
  // code, so a code another session holds is drawn again. The sentinel is part
  // of the SQL text because PostgreSQL cannot match a parameter to the index
  // predicate.
  for (let attempt = 0; attempt < LINK_SESSION_CODE_ATTEMPTS; attempt += 1) {
    const nonce = randomVerificationCode()
    const codeHash = nonceHash(nonce)
    // The index predicate cannot read the clock: an expired session that was
    // never confirmed holds its code until it is retired here.
    await pool.query(
      `UPDATE workflow_approval_medium_challenges
          SET consumed_at = NOW()
        WHERE medium = $1
          AND provider_user_id = '${LINK_SESSION_PROVIDER_USER_ID}'
          AND code_hash = $2
          AND consumed_at IS NULL
          AND expires_at <= NOW()`,
      [medium, codeHash]
    )
    const result = await pool.query(
      `INSERT INTO workflow_approval_medium_challenges
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, code_hash,
          expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() + interval '1 second' * $7)
       ON CONFLICT (medium, code_hash)
         WHERE provider_user_id = '${LINK_SESSION_PROVIDER_USER_ID}' AND consumed_at IS NULL
         DO NOTHING
       RETURNING id, expires_at AS "expiresAt"`,
      [
        params.userId,
        medium,
        LINK_SESSION_PROVIDER_USER_ID,
        providerWorkspaceId,
        communicationChannelRef,
        codeHash,
        LINK_SESSION_TTL_SECONDS,
      ]
    )
    const row = result.rows[0] as { id: string; expiresAt: string } | undefined
    if (row) return { id: row.id, nonce, expiresAt: row.expiresAt, deepLinkUrl: null }
  }
  throw new Error(LINK_SESSION_CODE_UNAVAILABLE)
}

/** A reader confirm request that passed `parseLinkSessionConfirmRequest`. */
export type LinkSessionConfirmRequest = {
  nonce: string
  identity: ReturnType<typeof normalizeMediumIdentity> & {
    medium: 'slack' | 'teams'
    providerWorkspaceId: string
    providerChannelId: string
    communicationChannelRef: string
  }
}

/**
 * The body checks of a reader confirm, run before any session is read: a
 * Slack or Teams identity with its workspace or tenant, its conversation and
 * its channel ref, and a six-digit code. Throws what `normalizeMediumIdentity`
 * throws.
 */
export function parseLinkSessionConfirmRequest(params: {
  nonce: string
  identity: MediumIdentityInput
}): { ok: true; request: LinkSessionConfirmRequest } | { ok: false; error: string } {
  const identity = normalizeMediumIdentity(params.identity)
  if (
    identity.medium !== 'telegram' &&
    identity.medium !== 'slack' &&
    identity.medium !== 'teams'
  ) {
    return { ok: false, error: 'unsupported_medium' }
  }
  if (identity.medium === 'telegram') {
    return { ok: false, error: 'telegram_target_required' }
  }
  const {
    providerWorkspaceId,
    providerDirectoryUserId,
    providerChannelId,
    communicationChannelRef,
  } = identity
  if (!providerWorkspaceId) {
    return {
      ok: false,
      error:
        identity.medium === 'slack' ? 'slack_workspace_id_required' : 'teams_tenant_id_required',
    }
  }
  if (providerDirectoryUserId !== null && !UUID_RE.test(providerDirectoryUserId)) {
    return { ok: false, error: 'invalid_provider_directory_user_id' }
  }
  if (identity.medium === 'teams' && !providerDirectoryUserId) {
    return { ok: false, error: 'teams_directory_id_missing' }
  }
  if (!providerChannelId) {
    return { ok: false, error: 'provider_channel_id_required' }
  }
  if (!communicationChannelRef) {
    return { ok: false, error: 'communication_channel_ref_required' }
  }
  const nonce = params.nonce.trim()
  if (!nonce) return { ok: false, error: 'invalid_nonce' }
  if (!/^\d{6}$/.test(nonce)) return { ok: false, error: 'invalid_nonce' }
  return {
    ok: true,
    request: {
      nonce,
      identity: {
        ...identity,
        medium: identity.medium,
        providerWorkspaceId,
        providerChannelId,
        communicationChannelRef,
      },
    },
  }
}

/**
 * The limiter key of one sender's confirm attempts in one channel through one
 * caller. The sender id is last because Teams ids contain `:`.
 */
export function linkSessionConfirmSenderKey(
  callerKey: string,
  identity: LinkSessionConfirmRequest['identity']
): string {
  return `link-session-confirm:${callerKey}:${identity.medium}:${identity.communicationChannelRef}:${identity.providerUserId}`
}

export async function confirmMediumLinkSessionFromReader(params: {
  nonce: string
  identity: MediumIdentityInput
  adapter: ExternalChannelMediumAdapter | null
  validateSession?: (
    userId: string,
    identity: ReturnType<typeof normalizeMediumIdentity>
  ) => Promise<{ ok: true } | { ok: false; error: string }>
}): Promise<{ ok: true; account: VerifiedMediumAccount } | { ok: false; error: string }> {
  const parsed = parseLinkSessionConfirmRequest(params)
  if (!parsed.ok) return parsed
  const { nonce, identity } = parsed.request
  if (!params.adapter || params.adapter.medium !== identity.medium) {
    throw new Error('external_channel_medium_adapter_mismatch')
  }
  const adapter = params.adapter

  try {
    return await withTransaction(async db =>
      confirmMediumLinkSessionInTransaction(db, nonce, identity, adapter, params.validateSession)
    )
  } catch (err) {
    if (err instanceof ConfirmRolledBack) return err.result
    throw err
  }
}

/**
 * Thrown inside the confirm transaction to roll back the identity write when
 * the account write that follows it is refused; carries the refusal.
 */
class ConfirmRolledBack extends Error {
  constructor(readonly result: { ok: false; error: string }) {
    super(result.error)
    this.name = 'ConfirmRolledBack'
  }
}

async function confirmMediumLinkSessionInTransaction(
  db: DbClient,
  nonce: string,
  identity: LinkSessionConfirmRequest['identity'],
  adapter: ExternalChannelMediumAdapter,
  validateSession?: (
    userId: string,
    identity: ReturnType<typeof normalizeMediumIdentity>
  ) => Promise<{ ok: true } | { ok: false; error: string }>
): Promise<{ ok: true; account: VerifiedMediumAccount } | { ok: false; error: string }> {
  // Lock order shared with every writer of an identity key: the session's user
  // `FOR SHARE`, the key lock, the session `FOR UPDATE`, the key's identities,
  // the account row, the remembered senders. Old sessions keep their code, so
  // the peek chooses the unconsumed session that holds the code, else the
  // newest one, and the session lock takes that row by `id`.
  const peek = await db.query(
    `SELECT id, user_id AS "userId"
       FROM workflow_approval_medium_challenges
      WHERE medium = $1
        AND provider_user_id = $2
        AND code_hash = $3
      ORDER BY (consumed_at IS NULL) DESC, created_at DESC, id DESC
      LIMIT 1`,
    [identity.medium, LINK_SESSION_PROVIDER_USER_ID, nonceHash(nonce)]
  )
  const peeked = peek.rows[0] as { id: string; userId: string } | undefined
  if (!peeked) return { ok: false, error: 'link_session_not_found' }
  const activeUser = await db.query(
    `SELECT 1 FROM users WHERE id = $1 AND lifecycle_state = 'active' FOR SHARE`,
    [peeked.userId]
  )
  if ((activeUser.rowCount ?? 0) === 0) return { ok: false, error: 'link_session_not_found' }
  const key = adapter.identityKey({
    providerWorkspaceId: identity.providerWorkspaceId,
    providerUserId: identity.providerUserId,
    providerDirectoryUserId: identity.providerDirectoryUserId,
  })
  if (!key) throw new Error('external_channel_identity_key_missing')
  await lockExternalChannelIdentityKey(db, adapter.medium, key)
  const session = await db.query(
    `SELECT id,
            user_id AS "userId",
            provider_workspace_id AS "providerWorkspaceId",
            provider_channel_id AS "communicationChannelRef",
            expires_at <= NOW() AS "isExpired",
            consumed_at AS "consumedAt"
       FROM workflow_approval_medium_challenges
      WHERE id = $1
      FOR UPDATE`,
    [peeked.id]
  )
  const row = session.rows[0] as
    | {
        id: string
        userId: string
        providerWorkspaceId: string | null
        communicationChannelRef: string | null
        isExpired: boolean
        consumedAt: string | null
      }
    | undefined
  if (!row) return { ok: false, error: 'link_session_not_found' }
  if (row.consumedAt) return { ok: false, error: 'link_session_consumed' }
  if (row.isExpired) return { ok: false, error: 'link_session_expired' }
  // A session is confirmed only in the workspace or tenant and the channel it
  // was issued for; a session that records neither is never confirmed.
  if (!row.providerWorkspaceId || row.providerWorkspaceId !== identity.providerWorkspaceId) {
    return { ok: false, error: 'link_session_workspace_mismatch' }
  }
  if (
    !row.communicationChannelRef ||
    row.communicationChannelRef !== identity.communicationChannelRef
  ) {
    return { ok: false, error: 'link_session_channel_mismatch' }
  }
  if (validateSession) {
    const validation = await validateSession(row.userId, identity)
    if (!validation.ok) return validation
  }
  const identityResult = await writeCodeIdentity(db, adapter, row.userId, key)
  if (!identityResult.ok) return identityResult
  const identityWritten = identityResult.written
  const accountResult = await upsertVerifiedMediumAccount(db, row.userId, identity, adapter)
  if (!accountResult.ok) {
    if (identityWritten) throw new ConfirmRolledBack(accountResult)
    return accountResult
  }
  if (identityWritten) await deleteUnmatchedSendersOfKey(db, adapter, key)
  await db.query(
    `UPDATE workflow_approval_medium_challenges
        SET consumed_at = NOW()
      WHERE id = $1`,
    [row.id]
  )
  return { ok: true, account: accountResult.account }
}

/**
 * The key's identity for a code confirm, before the account write; the caller
 * holds the user row `FOR SHARE` and the key lock, so an exclusion of this user
 * is either seen here or waits for the confirm. A user excluded from the key's
 * workspace or tenant is refused whatever the key holds. Another user's active
 * identity refuses the confirm; this user's email link becomes a code link in
 * place and keeps its date, and a code link is kept. With no active identity,
 * the key of an excluded or removed person is refused for everyone. Both of
 * these refusals answer as for a person without access to the channel. Otherwise
 * this user's `user_unlink` row is re-activated with `origin = 'code'` and, as a
 * new link, with `created_at` set to now, or a new `origin = 'code'` identity is
 * inserted. `written` tells the caller that a row changed: a refused account
 * write then rolls the confirm back, and an
 * accepted one is followed by the delete of the key's unmatched rows in every
 * channel.
 */
async function writeCodeIdentity(
  db: DbClient,
  adapter: ExternalChannelMediumAdapter,
  userId: string,
  key: ExternalChannelIdentityKey
): Promise<
  | { ok: true; written: boolean }
  | {
      ok: false
      error: 'medium_identity_already_bound' | `${ExternalChannelMedium}_target_not_found`
    }
> {
  const excluded = { ok: false, error: `${adapter.medium}_target_not_found` } as const
  const receiving = { medium: adapter.medium, providerScopeId: key.providerScopeId }
  if (isExcludedFrom(await readActiveExclusions(db, userId), receiving)) return excluded
  const rows = await selectIdentitiesOfKeyForUpdate(db, adapter, key)
  const active = rows.find(candidate => candidate.disabledAt === null)
  if (active) {
    if (active.userId !== userId) return { ok: false, error: 'medium_identity_already_bound' }
    const confirmed = await db.query(
      `UPDATE external_channel_identities
          SET origin = 'code'
        WHERE id = $1 AND origin = 'email'`,
      [active.id]
    )
    return { ok: true, written: confirmed.rowCount === 1 }
  }
  const linkState = await readKeyLinkState(db, { medium: adapter.medium, ...key })
  if (linkState.excluded) {
    // The key has ended identities only: it is refused because of the last one.
    const endedAt = (row: (typeof rows)[number]) => new Date(row.disabledAt!).getTime()
    const last = rows.reduce((latest, row) => (endedAt(row) > endedAt(latest) ? row : latest))
    log.info(
      { medium: adapter.medium, userId, lastHolderUserId: last.userId },
      'link code refused: the last member linked to the account is excluded or was removed'
    )
    return excluded
  }
  const unlinked = rows.find(
    candidate => candidate.userId === userId && candidate.disabledReason === 'user_unlink'
  )
  if (unlinked) {
    await db.query(
      `UPDATE external_channel_identities
          SET disabled_at = NULL, disabled_reason = NULL, origin = 'code', created_at = now()
        WHERE id = $1`,
      [unlinked.id]
    )
  } else {
    const { holder } = await insertIdentity(db, adapter, key, userId, 'code')
    if (holder !== userId) return { ok: false, error: 'medium_identity_already_bound' }
  }
  return { ok: true, written: true }
}

function directoryUserIdForAccount(
  adapter: ExternalChannelMediumAdapter,
  identity: ReturnType<typeof normalizeMediumIdentity>
): string | null {
  if (adapter.accountRowKey.column !== 'provider_directory_user_id') return null
  return adapter.accountRowKey.value({
    providerWorkspaceId: identity.providerWorkspaceId,
    providerUserId: identity.providerUserId,
    providerDirectoryUserId: identity.providerDirectoryUserId,
  })
}

async function upsertVerifiedMediumAccount(
  db: DbClient,
  userId: string,
  identity: ReturnType<typeof normalizeMediumIdentity>,
  adapter: ExternalChannelMediumAdapter
): Promise<
  | { ok: true; account: VerifiedMediumAccount }
  | { ok: false; error: 'medium_identity_already_bound' }
> {
  const directoryUserId = directoryUserIdForAccount(adapter, identity)
  const existing = await selectExistingVerifiedMediumAccount(db, identity)

  const row = existing.rows[0] as VerifiedMediumAccount | undefined
  if (row) {
    return refreshExistingVerifiedMediumAccount(
      db,
      userId,
      row,
      identity.communicationChannelRef,
      directoryUserId
    )
  }

  try {
    const account = await db.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id, provider_channel_id, communication_channel_ref, verified_at, projected)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), false)
       RETURNING id,
                 user_id AS "userId",
                 medium,
                 provider_user_id AS "providerUserId",
                 provider_workspace_id AS "providerWorkspaceId",
                 provider_channel_id AS "providerChannelId",
                 communication_channel_ref AS "communicationChannelRef",
                 display_name AS "displayName",
                 disabled_at AS "disabledAt"`,
      [
        userId,
        identity.medium,
        identity.providerUserId,
        directoryUserId,
        identity.providerWorkspaceId,
        identity.providerChannelId,
        identity.communicationChannelRef,
      ]
    )
    return { ok: true, account: account.rows[0] as VerifiedMediumAccount }
  } catch (err) {
    if (!isActiveProviderIdentityConflict(err)) throw err
    const conflicted = await selectExistingVerifiedMediumAccount(db, identity)
    const conflictRow = conflicted.rows[0] as VerifiedMediumAccount | undefined
    if (!conflictRow) throw err
    return refreshExistingVerifiedMediumAccount(
      db,
      userId,
      conflictRow,
      identity.communicationChannelRef,
      directoryUserId
    )
  }
}

// Slack and Teams rows are unique per External channel; every other medium
// per conversation.
function isActiveProviderIdentityConflict(err: unknown): boolean {
  const pgErr = err as { code?: string; constraint?: string }
  return (
    pgErr.code === '23505' &&
    (pgErr.constraint === 'idx_wama_active_provider_identity' ||
      pgErr.constraint === 'idx_wama_active_provider_channel_identity')
  )
}

async function selectExistingVerifiedMediumAccount(
  db: DbClient,
  identity: ReturnType<typeof normalizeMediumIdentity>
) {
  return db.query(
    `SELECT id,
            user_id AS "userId",
            medium,
            provider_user_id AS "providerUserId",
            provider_workspace_id AS "providerWorkspaceId",
            provider_channel_id AS "providerChannelId",
            communication_channel_ref AS "communicationChannelRef",
            display_name AS "displayName",
            disabled_at AS "disabledAt"
       FROM workflow_approval_medium_accounts
      WHERE medium = $1
        AND provider_user_id = $2
        AND COALESCE(provider_workspace_id, '') = COALESCE($3, '')
        AND COALESCE(provider_channel_id, '') = COALESCE($4, '')
        AND COALESCE(communication_channel_ref, '') = COALESCE($5, '')
        AND disabled_at IS NULL
      FOR UPDATE`,
    [
      identity.medium,
      identity.providerUserId,
      identity.providerWorkspaceId,
      identity.providerChannelId,
      identity.communicationChannelRef,
    ]
  )
}

async function refreshExistingVerifiedMediumAccount(
  db: DbClient,
  userId: string,
  row: VerifiedMediumAccount,
  communicationChannelRef: string | null,
  providerDirectoryUserId: string | null
): Promise<
  | { ok: true; account: VerifiedMediumAccount }
  | { ok: false; error: 'medium_identity_already_bound' }
> {
  if (row.userId !== userId) return { ok: false, error: 'medium_identity_already_bound' }
  const account = await db.query(
    `UPDATE workflow_approval_medium_accounts
        SET verified_at = NOW(),
            communication_channel_ref = $2,
            provider_directory_user_id = $3,
            projected = false,
            updated_at = NOW()
      WHERE id = $1
     RETURNING id,
               user_id AS "userId",
               medium,
               provider_user_id AS "providerUserId",
               provider_workspace_id AS "providerWorkspaceId",
               provider_channel_id AS "providerChannelId",
               communication_channel_ref AS "communicationChannelRef",
               display_name AS "displayName",
               disabled_at AS "disabledAt"`,
    [row.id, communicationChannelRef, providerDirectoryUserId]
  )
  return { ok: true, account: account.rows[0] as VerifiedMediumAccount }
}
