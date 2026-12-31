import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../db.js'
import { excludeMember, workspaceExclusionScope } from './externalChannelExclusionService.js'
import type { ExternalChannelExclusionScope } from './externalChannelExclusions.js'
import { lockExternalChannelIdentityKey } from './externalChannelIdentityKeyLock.js'
import {
  disableExternalChannelIdentityKey,
  selectIdentitiesOfKeyForUpdate,
} from './externalChannelIdentityService.js'
import {
  type ExternalChannelIdentityKey,
  type ExternalChannelMediumAdapter,
  externalChannelMediumAdapterFor,
} from './externalChannelMediumAdapters.js'
import type { ActingAdmin } from './identity/adminActor.js'
import { enqueueWorkflowApprovalMediumChallengeDelivery } from './workflowApprovalMediumChallengeDeliveryService.js'

export type WorkflowApprovalMedium = 'telegram' | 'slack' | 'teams' | 'discord'

export type MediumIdentityInput = {
  medium: string
  providerUserId: string
  providerWorkspaceId?: string | null
  providerDirectoryUserId?: string | null
  providerChannelId?: string | null
  // Figure D multi-bot: "namespace/name" of the CommunicationChannel this
  // identity was verified through (reader-link / Modo A — channel-reader
  // supplies it because it knows which channel it polled). NULL rows are legacy
  // and cannot receive channel-scoped Telegram/Slack approval delivery.
  communicationChannelRef?: string | null
}

export type VerifiedMediumAccount = {
  id: string
  userId: string
  medium: WorkflowApprovalMedium
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string | null
  communicationChannelRef: string | null
  displayName: string | null
  disabledAt: string | null
}

export type MediumChallenge = {
  id: string
  expiresAt: string
}

const SUPPORTED_MEDIA = new Set<WorkflowApprovalMedium>(['telegram', 'slack', 'teams', 'discord'])
const CODE_RE = /^\d{6}$/
const PROVIDER_IDENTITY_PART_MAX = 256

function normalizeOptional(value: unknown, errorCode: string): string | null {
  if (value === undefined || value === null) return null
  const normalized = String(value).trim()
  if (normalized.length > PROVIDER_IDENTITY_PART_MAX) {
    throw new Error(errorCode)
  }
  return normalized ? normalized : null
}

export function normalizeMedium(value: string): WorkflowApprovalMedium | null {
  const normalized = value.trim().toLowerCase()
  return SUPPORTED_MEDIA.has(normalized as WorkflowApprovalMedium)
    ? (normalized as WorkflowApprovalMedium)
    : null
}

export function normalizeMediumIdentity(input: MediumIdentityInput): {
  medium: WorkflowApprovalMedium
  providerUserId: string
  providerWorkspaceId: string | null
  providerDirectoryUserId: string | null
  providerChannelId: string | null
  communicationChannelRef: string | null
} {
  const medium = normalizeMedium(input.medium)
  const providerUserId = input.providerUserId.trim()
  if (!medium) {
    throw new Error('unsupported_medium')
  }
  if (!providerUserId || providerUserId.length > 256) {
    throw new Error('invalid_provider_user_id')
  }
  return {
    medium,
    providerUserId,
    providerWorkspaceId: normalizeOptional(
      input.providerWorkspaceId,
      'invalid_provider_workspace_id'
    ),
    providerDirectoryUserId: normalizeOptional(
      input.providerDirectoryUserId,
      'invalid_provider_directory_user_id'
    ),
    providerChannelId: normalizeOptional(input.providerChannelId, 'invalid_provider_channel_id'),
    communicationChannelRef: normalizeOptional(
      input.communicationChannelRef,
      'invalid_communication_channel_ref'
    ),
  }
}

function generateSixDigitCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

export function createChallengeCodeHash(params: {
  userId: string
  medium: WorkflowApprovalMedium
  providerUserId: string
  code: string
  saltHex?: string
}): string {
  const saltHex = params.saltHex ?? randomBytes(16).toString('hex')
  const hash = createHash('sha256')
    .update(params.userId)
    .update('\0')
    .update(params.medium)
    .update('\0')
    .update(params.providerUserId)
    .update('\0')
    .update(params.code)
    .update('\0')
    .update(saltHex)
    .digest('hex')
  return `sha256:${saltHex}:${hash}`
}

function verifyChallengeCodeHash(params: {
  userId: string
  medium: WorkflowApprovalMedium
  providerUserId: string
  code: string
  storedHash: string
}): boolean {
  const [, saltHex, expectedHex] = params.storedHash.split(':')
  if (!saltHex || !expectedHex) return false
  const actual = createChallengeCodeHash({ ...params, saltHex }).split(':')[2]
  const actualBuf = Buffer.from(actual, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)
}

export async function createMediumChallenge(params: {
  userId: string
  identity: MediumIdentityInput
}): Promise<MediumChallenge> {
  const identity = normalizeMediumIdentity(params.identity)
  if (identity.medium === 'telegram') {
    throw new Error('telegram_target_required')
  }
  if (identity.medium === 'slack') {
    throw new Error('slack_target_required')
  }
  if (identity.medium === 'teams') {
    throw new Error('teams_target_required')
  }
  const code = generateSixDigitCode()
  const codeHash = createChallengeCodeHash({
    userId: params.userId,
    medium: identity.medium,
    providerUserId: identity.providerUserId,
    code,
  })

  const result = await pool.query(
    `INSERT INTO workflow_approval_medium_challenges
       (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + interval '1 second' * $7)
     RETURNING id, expires_at AS "expiresAt"`,
    [
      params.userId,
      identity.medium,
      identity.providerUserId,
      identity.providerWorkspaceId,
      identity.providerChannelId,
      codeHash,
      config.approvalMediumChallengeTtlSec,
    ]
  )

  const row = result.rows[0] as { id: string; expiresAt: string }
  await enqueueWorkflowApprovalMediumChallengeDelivery({
    challengeId: row.id,
    userId: params.userId,
    medium: identity.medium,
    providerUserId: identity.providerUserId,
    code,
    expiresAt: row.expiresAt,
  })
  return { id: row.id, expiresAt: row.expiresAt }
}

export async function confirmMediumChallenge(params: {
  challengeId: string
  userId: string
  code: string
}): Promise<{ ok: true; accountId: string } | { ok: false; error: string }> {
  if (!CODE_RE.test(params.code)) {
    return { ok: false, error: 'invalid_code' }
  }

  return withTransaction(async db => {
    const current = await db.query(
      `SELECT id,
              user_id AS "userId",
              medium,
              provider_user_id AS "providerUserId",
              provider_workspace_id AS "providerWorkspaceId",
              provider_channel_id AS "providerChannelId",
              code_hash AS "codeHash",
              expires_at <= NOW() AS "isExpired",
              consumed_at AS "consumedAt",
              attempts
         FROM workflow_approval_medium_challenges
        WHERE id = $1 AND user_id = $2
        FOR UPDATE`,
      [params.challengeId, params.userId]
    )

    if ((current.rowCount ?? 0) === 0) {
      return { ok: false, error: 'challenge_not_found' }
    }

    const row = current.rows[0] as {
      id: string
      userId: string
      medium: WorkflowApprovalMedium
      providerUserId: string
      providerWorkspaceId: string | null
      providerChannelId: string | null
      codeHash: string
      isExpired: boolean
      consumedAt: string | null
      attempts: number
    }

    if (row.consumedAt) return { ok: false, error: 'challenge_consumed' }
    if (row.isExpired) return { ok: false, error: 'challenge_expired' }
    if (row.medium === 'telegram') return { ok: false, error: 'telegram_target_required' }
    if (row.medium === 'slack') return { ok: false, error: 'slack_target_required' }
    if (row.medium === 'teams') return { ok: false, error: 'teams_target_required' }
    if (row.attempts >= config.approvalMediumChallengeMaxAttempts) {
      return { ok: false, error: 'too_many_attempts' }
    }

    const valid = verifyChallengeCodeHash({
      userId: row.userId,
      medium: row.medium,
      providerUserId: row.providerUserId,
      code: params.code,
      storedHash: row.codeHash,
    })

    if (!valid) {
      await db.query(
        `UPDATE workflow_approval_medium_challenges
            SET attempts = attempts + 1
          WHERE id = $1`,
        [row.id]
      )
      return { ok: false, error: 'invalid_code' }
    }

    let account = await db.query(
      `UPDATE workflow_approval_medium_accounts
          SET user_id = $1,
              verified_at = NOW(),
              updated_at = NOW()
        WHERE medium = $2
          AND provider_user_id = $3
          AND COALESCE(provider_workspace_id, '') = COALESCE($4, '')
          AND COALESCE(provider_channel_id, '') = COALESCE($5, '')
          AND disabled_at IS NULL
      RETURNING id`,
      [row.userId, row.medium, row.providerUserId, row.providerWorkspaceId, row.providerChannelId]
    )
    if ((account.rowCount ?? 0) === 0) {
      if (row.providerChannelId) {
        await db.query(
          `UPDATE workflow_approval_medium_accounts
              SET disabled_at = COALESCE(disabled_at, NOW()),
                  updated_at = NOW()
            WHERE medium = $1
              AND provider_user_id = $2
              AND COALESCE(provider_workspace_id, '') = COALESCE($3, '')
              AND provider_channel_id IS NULL
              AND disabled_at IS NULL`,
          [row.medium, row.providerUserId, row.providerWorkspaceId]
        )
      }
      account = await db.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, verified_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         RETURNING id`,
        [row.userId, row.medium, row.providerUserId, row.providerWorkspaceId, row.providerChannelId]
      )
    }

    await db.query(
      `UPDATE workflow_approval_medium_challenges
          SET consumed_at = NOW()
        WHERE id = $1`,
      [row.id]
    )

    const accountRow = account.rows[0] as { id: string }
    return { ok: true, accountId: accountRow.id }
  })
}

export async function listVerifiedMediumAccounts(
  userId: string,
  options: { includeDisabled?: boolean } = {}
): Promise<VerifiedMediumAccount[]> {
  const result = await pool.query(
    `SELECT id,
            user_id AS "userId",
            medium,
            provider_user_id AS "providerUserId",
            provider_workspace_id AS "providerWorkspaceId",
            provider_channel_id AS "providerChannelId",
            display_name AS "displayName",
            disabled_at AS "disabledAt"
       FROM workflow_approval_medium_accounts
      WHERE user_id = $1${options.includeDisabled ? '' : ' AND disabled_at IS NULL'}
      ORDER BY disabled_at IS NOT NULL, medium, provider_user_id`,
    [userId]
  )
  return result.rows as VerifiedMediumAccount[]
}

// Ownership + active guard in one query: the account must exist, belong to the
// user, and not be disabled. Rows the email link projected are not
// selectable as a preferred account. Used to validate a preferred_account_id before it
// is persisted on user_notification_preferences.
export async function getVerifiedMediumAccountById(
  userId: string,
  accountId: string,
  db: DbClient = pool
): Promise<VerifiedMediumAccount | null> {
  const result = await db.query(
    `SELECT id,
            user_id AS "userId",
            medium,
            provider_user_id AS "providerUserId",
            provider_workspace_id AS "providerWorkspaceId",
            provider_channel_id AS "providerChannelId",
            display_name AS "displayName",
            disabled_at AS "disabledAt"
       FROM workflow_approval_medium_accounts
      WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL AND NOT projected
      LIMIT 1`,
    [accountId, userId]
  )
  return (result.rows[0] as VerifiedMediumAccount | undefined) ?? null
}

/**
 * Key-wide disable that starts from one account row, inside the caller's
 * transaction. The caller learned the key from that row without a lock, so the
 * row is read again under the key lock: when it is no longer an active row of
 * this user and key, nothing is written and the result is null. Without that
 * check the disable would end the link that another person made of the key in
 * the meantime.
 *
 * Every active account row of the key is locked, by ascending id, and not only
 * the one asked for: a channel deletion takes no key lock and locks the same
 * rows in that order.
 */
export async function disableIdentityKeyOfAccount(
  db: DbClient,
  params: {
    adapter: ExternalChannelMediumAdapter
    key: ExternalChannelIdentityKey
    userId: string
    accountId: string
    reason: 'user_unlink'
  }
): Promise<Awaited<ReturnType<typeof disableExternalChannelIdentityKey>> | null> {
  const { adapter, key } = params
  await lockExternalChannelIdentityKey(db, adapter.medium, key)
  await selectIdentitiesOfKeyForUpdate(db, adapter, key)
  const active = await db.query(
    `SELECT id, user_id AS "userId"
       FROM workflow_approval_medium_accounts
      WHERE medium = $1 AND provider_workspace_id = $2 AND ${adapter.accountRowKey.column} = $3
        AND disabled_at IS NULL
      ORDER BY id
      FOR NO KEY UPDATE`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  const stillActive = (active.rows as Array<{ id: string; userId: string }>).some(
    row => row.id === params.accountId && row.userId === params.userId
  )
  if (!stillActive) return null
  return disableExternalChannelIdentityKey(db, adapter, key, params.reason)
}

type MediumAccountKeyRow = {
  medium: string
  providerWorkspaceId: string | null
  providerUserId: string
  providerDirectoryUserId: string | null
}

/**
 * What an administrator excludes the member from by removing this account row,
 * or null for a row that excludes from nothing: a medium that is not an External
 * channel, a Slack row without a workspace, a Teams row without a directory id.
 */
function exclusionScopeOfAccount(row: MediumAccountKeyRow): ExternalChannelExclusionScope | null {
  if (row.medium === 'telegram') return { kind: 'telegram' }
  const adapter = externalChannelMediumAdapterFor(row.medium)
  const key = adapter?.identityKey(row)
  return adapter && key ? workspaceExclusionScope(adapter.medium, key.providerScopeId) : null
}

/**
 * The removal of an account by an administrator. A Slack or Teams account
 * excludes the member from its workspace or tenant, a Telegram account from
 * Telegram, and every link the member has there ends. A row that excludes from
 * nothing is only disabled. False, with nothing written, when the account is
 * not an active one of the member by the time it is locked.
 */
export async function disableVerifiedMediumAccount(
  params: {
    userId: string
    accountId: string
    removedBy: ActingAdmin
  },
  db?: DbTransactionClient
): Promise<boolean> {
  // This read takes no lock: it only gives the scope. The member and the keys
  // have to be locked before the row, which is then read again.
  const selected = await (db ?? pool).query(
    `SELECT medium,
            provider_workspace_id AS "providerWorkspaceId",
            provider_user_id AS "providerUserId",
            provider_directory_user_id AS "providerDirectoryUserId"
       FROM workflow_approval_medium_accounts
      WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL
      LIMIT 1`,
    [params.accountId, params.userId]
  )
  const row = selected.rows[0] as MediumAccountKeyRow | undefined
  if (!row) return false
  const scope = exclusionScopeOfAccount(row)
  if (scope) {
    const result = await excludeMember(
      {
        userId: params.userId,
        scope,
        createdBy: params.removedBy,
        isStillLinked: async db => {
          const active = await db.query(
            `SELECT 1
             FROM workflow_approval_medium_accounts
            WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL`,
            [params.accountId, params.userId]
          )
          return (active.rowCount ?? 0) > 0
        },
      },
      db
    )
    return result.kind === 'excluded'
  }
  const disable = async (db: DbTransactionClient) => {
    const result = await db.query(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL`,
      [params.accountId, params.userId]
    )
    const disabled = (result.rowCount ?? 0) > 0
    if (disabled) {
      // Lifecycle cleanup: if this account was the user's preferred delivery
      // instance, clear it so routing degrades to the automatic default instead
      // of silently blocking delivery under the strict (no-fallback) policy.
      await db.query(
        `UPDATE user_notification_preferences
            SET preferred_account_id = NULL, updated_at = NOW()
          WHERE user_id = $1 AND preferred_account_id = $2`,
        [params.userId, params.accountId]
      )
    }
    return disabled
  }
  return db ? disable(db) : withTransaction(disable)
}

export async function findVerifiedMediumAccount(
  identity: MediumIdentityInput,
  db: DbClient = pool
): Promise<VerifiedMediumAccount | null> {
  const normalized = normalizeMediumIdentity(identity)
  if (!normalized.providerChannelId) {
    throw new Error('provider_channel_id_required')
  }
  const result = await db.query(
    `SELECT id,
            user_id AS "userId",
            medium,
            provider_user_id AS "providerUserId",
            provider_workspace_id AS "providerWorkspaceId",
            provider_channel_id AS "providerChannelId",
            display_name AS "displayName",
            disabled_at AS "disabledAt"
       FROM workflow_approval_medium_accounts
      WHERE medium = $1
        AND provider_user_id = $2
        AND COALESCE(provider_workspace_id, '') = COALESCE($3, '')
        AND provider_channel_id = $4
        AND disabled_at IS NULL
      LIMIT 1`,
    [
      normalized.medium,
      normalized.providerUserId,
      normalized.providerWorkspaceId,
      normalized.providerChannelId,
    ]
  )
  return (result.rows[0] as VerifiedMediumAccount | undefined) ?? null
}
