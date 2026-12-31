import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../db.js'
import { excludeMember, workspaceExclusionScope } from './externalChannelExclusionService.js'
import { lockExternalChannelIdentityKey } from './externalChannelIdentityKeyLock.js'
import {
  type ExternalChannelDisableReason,
  selectIdentitiesOfKeyForUpdate,
} from './externalChannelIdentityService.js'
import {
  type ExternalChannelAccountRowKey,
  type ExternalChannelIdentityKey,
  type ExternalChannelMedium,
  type ExternalChannelMediumAdapter,
  externalChannelMediumAdapterFor,
} from './externalChannelMediumAdapters.js'
import type { ActingAdmin } from './identity/adminActor.js'

/**
 * Ending one external channel identity by its id, for the identities no active
 * account row stands for (for example after their channel was deleted, which
 * disables the rows and leaves the identity). The person ends their own with
 * `user_unlink`: unlike the key-wide disable of an unlink, this touches only the
 * identity row, no account row and no preference. An administrator removes one
 * of the user in the path, which excludes that user from the identity's
 * workspace or tenant and ends every link they have there (`admin_removal`).
 *
 * An account row stands for an identity when it has the identity's medium, its
 * `provider_workspace_id` is the identity's scope, and the medium adapter's
 * account-row key column holds the identity's account: `provider_user_id` for
 * Slack, `provider_directory_user_id` (the Entra object id) for Teams.
 */

export type ExternalChannelIdentityWithoutAccount = {
  id: string
  medium: ExternalChannelMedium
  /** The scope of the identity's key: the Slack workspace or the Teams tenant. */
  providerWorkspaceId: string
  /** ISO 8601 timestamp of the current link: a code confirm after an unlink sets it again. */
  createdAt: string
}

export type EndedExternalChannelIdentity = {
  id: string
  medium: ExternalChannelMedium
  reason: ExternalChannelDisableReason
  /** ISO 8601 timestamp of the identity's end. */
  endedAt: string
}

const ENDED_IDENTITIES_LIMIT = 100

/** Every identity medium; the record fails to compile when a medium is added to the union. */
const IDENTITY_MEDIA = {
  slack: true,
  teams: true,
} as const satisfies Record<ExternalChannelMedium, true>

/** The account columns an adapter may name as its account-row key; nothing else reaches SQL. */
const ACCOUNT_ROW_KEY_COLUMNS = {
  provider_user_id: true,
  provider_directory_user_id: true,
} as const satisfies Record<ExternalChannelAccountRowKey['column'], true>

function identityMediumAdapters(): ExternalChannelMediumAdapter[] {
  return (Object.keys(IDENTITY_MEDIA) as ExternalChannelMedium[]).flatMap(medium => {
    const adapter = externalChannelMediumAdapterFor(medium)
    return adapter ? [adapter] : []
  })
}

/** The adapter's account-row key column, refused unless it is one of the allowed names. */
function accountRowKeyColumn(adapter: ExternalChannelMediumAdapter): string {
  const column = adapter.accountRowKey.column
  if (!Object.hasOwn(ACCOUNT_ROW_KEY_COLUMNS, column)) {
    throw new Error(`unsupported_account_row_key_column: ${String(column)}`)
  }
  return column
}

/**
 * The SQL condition that an active account row aliased `account` stands for the
 * identity of `adapter`'s medium whose scope and account are the given SQL
 * expressions. The list and the delete guard share it.
 */
function activeAccountRowOfKey(
  adapter: ExternalChannelMediumAdapter,
  medium: string,
  scope: string,
  account: string
): string {
  return `account.medium = ${medium}
             AND account.provider_workspace_id = ${scope}
             AND account.${accountRowKeyColumn(adapter)} = ${account}
             AND account.disabled_at IS NULL`
}

/**
 * The user's active identities, of every medium that has an adapter, that no
 * active account row of the same key stands for, oldest first. A row of
 * another medium never stands for an identity, even when its columns hold the
 * same values.
 */
export async function listActiveIdentitiesWithoutAccount(
  userId: string
): Promise<ExternalChannelIdentityWithoutAccount[]> {
  const adapters = identityMediumAdapters()
  const branches = adapters.map(
    (adapter, index) =>
      `SELECT identity.id,
              identity.medium,
              identity.provider_scope_id AS "providerWorkspaceId",
              identity.created_at AS "createdAt"
         FROM external_channel_identities identity
        WHERE identity.user_id = $1
          AND identity.medium = $${index + 2}
          AND identity.disabled_at IS NULL
          AND NOT EXISTS (
            SELECT 1
              FROM workflow_approval_medium_accounts account
             WHERE ${activeAccountRowOfKey(
               adapter,
               'identity.medium',
               'identity.provider_scope_id',
               'identity.provider_account_id'
             )}
          )`
  )
  const result = await pool.query(
    `SELECT listed.id, listed.medium, listed."providerWorkspaceId", listed."createdAt"
       FROM (${branches.join('\n      UNION ALL\n')}) listed
      ORDER BY listed."createdAt", listed.id`,
    [userId, ...adapters.map(adapter => adapter.medium)]
  )
  return (
    result.rows as Array<{
      id: string
      medium: ExternalChannelMedium
      providerWorkspaceId: string
      createdAt: Date
    }>
  ).map(row => ({
    id: row.id,
    medium: row.medium,
    providerWorkspaceId: row.providerWorkspaceId,
    createdAt: row.createdAt.toISOString(),
  }))
}

/**
 * The user's ended identities with the reason and the time of each end, newest
 * end first, at most `ENDED_IDENTITIES_LIMIT`. An entry carries no workspace,
 * tenant, provider account or email.
 */
export async function listEndedIdentities(userId: string): Promise<EndedExternalChannelIdentity[]> {
  const result = await pool.query(
    `SELECT id, medium, disabled_reason AS "reason", disabled_at AS "endedAt"
       FROM external_channel_identities
      WHERE user_id = $1 AND disabled_at IS NOT NULL
      ORDER BY disabled_at DESC, id
      LIMIT $2`,
    [userId, ENDED_IDENTITIES_LIMIT]
  )
  return (
    result.rows as Array<{
      id: string
      medium: ExternalChannelMedium
      reason: ExternalChannelDisableReason
      endedAt: Date
    }>
  ).map(row => ({
    id: row.id,
    medium: row.medium,
    reason: row.reason,
    endedAt: row.endedAt.toISOString(),
  }))
}

/**
 * Ends one active identity of the user by its id. The person's own unlink
 * (`user_unlink`) ends only that identity and excludes nobody. A removal by an
 * administrator (`admin_removal`) excludes the user from the identity's
 * workspace or tenant and ends every link they have there.
 *
 * The key is read from the identity without a lock. The locks are taken next,
 * and the identity is checked again: false when it does not exist, belongs to
 * another user or has ended by then. An active account row of the same medium
 * whose scope and account-row key column hold the identity's key (one written
 * after the list was read) refuses the delete with `identity_has_account`,
 * before anything is written.
 */
export async function disableIdentityByIdForUser(
  params: { userId: string; identityId: string } & (
    | { reason: 'user_unlink' }
    | { reason: 'admin_removal'; removedBy: ActingAdmin }
  ),
  db?: DbTransactionClient
): Promise<boolean> {
  const { userId, identityId } = params
  const read = await (db ?? pool).query(
    `SELECT medium,
            provider_scope_id AS "providerScopeId",
            provider_account_id AS "providerAccountId"
       FROM external_channel_identities
      WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL`,
    [identityId, userId]
  )
  if ((read.rowCount ?? 0) === 0) return false
  const { medium, ...key } = read.rows[0] as { medium: string } & ExternalChannelIdentityKey
  const adapter = externalChannelMediumAdapterFor(medium)
  if (!adapter) throw new Error(`unsupported_external_channel_medium: ${medium}`)

  if (params.reason === 'admin_removal') {
    const result = await excludeMember(
      {
        userId,
        scope: workspaceExclusionScope(adapter.medium, key.providerScopeId),
        createdBy: params.removedBy,
        isStillLinked: db => isRemovableIdentity(db, { adapter, key, userId, identityId }),
      },
      db
    )
    return result.kind === 'excluded'
  }
  const unlink = async (db: DbTransactionClient) => {
    await lockExternalChannelIdentityKey(db, adapter.medium, key)
    await selectIdentitiesOfKeyForUpdate(db, adapter, key)
    if (!(await isRemovableIdentity(db, { adapter, key, userId, identityId }))) return false
    await db.query(
      `UPDATE external_channel_identities
          SET disabled_at = now(), disabled_reason = 'user_unlink'
        WHERE id = $1`,
      [identityId]
    )
    return true
  }
  return db ? unlink(db) : withTransaction(unlink)
}

/**
 * Whether the identity is still an active one of the user. The caller holds the
 * key lock and the identity row. An active account row that stands for the
 * identity throws `identity_has_account`.
 */
async function isRemovableIdentity(
  db: DbClient,
  params: {
    adapter: ExternalChannelMediumAdapter
    key: ExternalChannelIdentityKey
    userId: string
    identityId: string
  }
): Promise<boolean> {
  const { adapter, key } = params
  const active = await db.query(
    `SELECT 1
       FROM external_channel_identities
      WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL`,
    [params.identityId, params.userId]
  )
  if ((active.rowCount ?? 0) === 0) return false
  const activeRows = await db.query(
    `SELECT 1
       FROM workflow_approval_medium_accounts account
      WHERE ${activeAccountRowOfKey(adapter, '$1', '$2', '$3')}
      LIMIT 1`,
    [adapter.medium, key.providerScopeId, key.providerAccountId]
  )
  if ((activeRows.rowCount ?? 0) > 0) throw new Error('identity_has_account')
  return true
}
