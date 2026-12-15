import { pool, withTransaction } from '../db.js'

/**
 * Ending one external channel identity by its id, for the identities no active
 * account row stands for (for example after their channel was deleted, which
 * disables the rows and leaves the identity). The person ends their own with
 * `user_unlink`; an administrator ends one of the user in the path with
 * `admin_removal`. Unlike the key-wide disable of an unlink, this touches only
 * the identity row: no account row and no preference.
 */

export type ExternalChannelIdentityWithoutAccount = {
  id: string
  medium: 'slack'
  /** The Slack workspace of the identity's key. */
  providerWorkspaceId: string
  /** ISO 8601 timestamp of the identity's creation. */
  createdAt: string
}

/**
 * The user's active Slack identities that no active account row of the same
 * key stands for. An account row carries the key of a Slack identity in
 * (`provider_workspace_id`, `provider_user_id`). Teams identities are not
 * listed: no account column carries their key.
 */
export async function listActiveIdentitiesWithoutAccount(
  userId: string
): Promise<ExternalChannelIdentityWithoutAccount[]> {
  const result = await pool.query(
    `SELECT identity.id,
            identity.medium,
            identity.provider_scope_id AS "providerWorkspaceId",
            identity.created_at AS "createdAt"
       FROM external_channel_identities identity
      WHERE identity.user_id = $1
        AND identity.medium = 'slack'
        AND identity.disabled_at IS NULL
        AND NOT EXISTS (
          SELECT 1
            FROM workflow_approval_medium_accounts account
           WHERE account.medium = 'slack'
             AND account.provider_workspace_id = identity.provider_scope_id
             AND account.provider_user_id = identity.provider_account_id
             AND account.disabled_at IS NULL
        )
      ORDER BY identity.created_at, identity.id`,
    [userId]
  )
  return (
    result.rows as Array<{
      id: string
      medium: 'slack'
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
 * such identity exists. An active Slack account row of its key (one written
 * after the list was read) refuses the delete with `identity_has_account`,
 * before anything is written.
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
    if (identity.medium === 'slack') {
      const activeRows = await db.query(
        `SELECT 1
           FROM workflow_approval_medium_accounts
          WHERE medium = 'slack' AND provider_workspace_id = $1 AND provider_user_id = $2
            AND disabled_at IS NULL
          LIMIT 1`,
        [identity.provider_scope_id, identity.provider_account_id]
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
