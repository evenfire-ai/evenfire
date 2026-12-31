import { type DbClient, pool } from '../db.js'
import type { VerifiedMediumAccount } from './workflowApprovalMediumIdentityService.js'

export type PreferredMediumAccount = VerifiedMediumAccount & {
  isPreferred: boolean
}

export async function listVerifiedMediumAccountsWithPreference(
  userId: string,
  options: { includeDisabled?: boolean } = {}
): Promise<PreferredMediumAccount[]> {
  const result = await pool.query(
    `SELECT id,
            user_id AS "userId",
            medium,
            provider_user_id AS "providerUserId",
            provider_workspace_id AS "providerWorkspaceId",
            provider_channel_id AS "providerChannelId",
            communication_channel_ref AS "communicationChannelRef",
            display_name AS "displayName",
            disabled_at AS "disabledAt",
            -- A projected row (written by resolve) is never the
            -- preferred row; the most recent non-projected row is.
            (
              NOT projected
              AND ROW_NUMBER() OVER (
                PARTITION BY projected
                ORDER BY updated_at DESC, created_at DESC, id
              ) = 1
            ) AS "isPreferred"
       FROM workflow_approval_medium_accounts
      WHERE user_id = $1
        AND ($2::boolean OR disabled_at IS NULL)
      ORDER BY medium, "isPreferred" DESC, provider_user_id`,
    [userId, options.includeDisabled === true]
  )
  return result.rows as PreferredMediumAccount[]
}

export async function preferVerifiedMediumAccount(
  params: {
    userId: string
    accountId: string
  },
  db: Pick<DbClient, 'query'> = pool
): Promise<PreferredMediumAccount | null> {
  const result = await db.query(
    `UPDATE workflow_approval_medium_accounts
        SET updated_at = NOW()
      WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL AND NOT projected
      RETURNING id,
                user_id AS "userId",
                medium,
                provider_user_id AS "providerUserId",
                provider_workspace_id AS "providerWorkspaceId",
                provider_channel_id AS "providerChannelId",
                communication_channel_ref AS "communicationChannelRef",
                display_name AS "displayName",
                disabled_at AS "disabledAt",
                true AS "isPreferred"`,
    [params.accountId, params.userId]
  )
  return (result.rows[0] as PreferredMediumAccount | undefined) ?? null
}

export async function updateVerifiedMediumAccountDisplayName(params: {
  userId: string
  accountId: string
  displayName: string | null
}): Promise<VerifiedMediumAccount | null> {
  const result = await pool.query(
    `UPDATE workflow_approval_medium_accounts
        SET display_name = $3
      WHERE id = $1 AND user_id = $2
      RETURNING id,
                user_id AS "userId",
                medium,
                provider_user_id AS "providerUserId",
                provider_workspace_id AS "providerWorkspaceId",
                provider_channel_id AS "providerChannelId",
                communication_channel_ref AS "communicationChannelRef",
                display_name AS "displayName",
                disabled_at AS "disabledAt"`,
    [params.accountId, params.userId, params.displayName]
  )
  return (result.rows[0] as VerifiedMediumAccount | undefined) ?? null
}
