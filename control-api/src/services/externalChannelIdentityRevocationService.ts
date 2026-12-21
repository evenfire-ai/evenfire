import { pool, withTransaction } from '../db.js'
import {
  type ExternalChannelAccountRowKey,
  type ExternalChannelMedium,
  type ExternalChannelMediumAdapter,
  externalChannelMediumAdapterFor,
} from './externalChannelMediumAdapters.js'

/**
 * Ending one external channel identity by its id, for the identities no active
 * account row stands for (for example after their channel was deleted, which
 * disables the rows and leaves the identity). The person ends their own with
 * `user_unlink`; an administrator ends one of the user in the path with
 * `admin_removal`. Unlike the key-wide disable of an unlink, this touches only
 * the identity row: no account row and no preference.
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
  /** ISO 8601 timestamp of the identity's creation. */
  createdAt: string
}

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
 * Disables one active identity of the user by its id, with the given reason.
 * The identity is locked by id, user and active state first; false when no
 * such identity exists. When the identity's medium has an adapter, an active
 * account row of the same medium whose scope and account-row key column hold
 * the identity's key (one written after the list was read) refuses the delete
 * with `identity_has_account`, before anything is written.
 */
export async function disableIdentityByIdForUser(params: {
  userId: string
  identityId: string
  reason: 'user_unlink' | 'admin_removal'
}): Promise<boolean> {
  return withTransaction(async db => {
    const locked = await db.query(
      `SELECT medium, provider_scope_id, provider_account_id
         FROM external_channel_identities
        WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL
        FOR UPDATE`,
      [params.identityId, params.userId]
    )
    if ((locked.rowCount ?? 0) === 0) return false
    const identity = locked.rows[0] as {
      medium: string
      provider_scope_id: string
      provider_account_id: string
    }
    const adapter = externalChannelMediumAdapterFor(identity.medium)
    if (adapter) {
      const activeRows = await db.query(
        `SELECT 1
           FROM workflow_approval_medium_accounts account
          WHERE ${activeAccountRowOfKey(adapter, '$1', '$2', '$3')}
          LIMIT 1`,
        [adapter.medium, identity.provider_scope_id, identity.provider_account_id]
      )
      if ((activeRows.rowCount ?? 0) > 0) throw new Error('identity_has_account')
    }
    await db.query(
      `UPDATE external_channel_identities
          SET disabled_at = now(), disabled_reason = $2
        WHERE id = $1`,
      [params.identityId, params.reason]
    )
    return true
  })
}
