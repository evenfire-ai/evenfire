import type { DbClient } from '../db.js'
import { rootLogger } from '../observability/logger.js'

export const WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION =
  '0167_workflow_approval_medium_directory_user_id'

type DirectoryUserIdCounts = {
  disabledTeamsAccounts: number
  clearedPreferredAccounts: number
}
/**
 * Adds the Teams directory object id to approval medium accounts and moves
 * Teams into the per-channel unique index of active rows.
 *
 * - `workflow_approval_medium_accounts.provider_directory_user_id`: nullable
 *   text written by the resolver and the code confirm. Rows written by an older
 *   image keep NULL.
 * - `idx_wama_active_provider_identity` (the older index): remains for the
 *   other media (Telegram, Discord), so its predicate excludes Slack and Teams.
 * - `idx_wama_active_provider_channel_identity` (the per-channel unique index):
 *   covers Slack and Teams, so two Teams rows for two channel refs in one
 *   conversation stay live while one channel ref keeps one active row.
 * - Active Teams rows without a directory user id cannot be matched by the new
 *   code; they are disabled and every preference pointing to one of them is
 *   cleared before the unique index is rebuilt. The counts are logged. A
 *   second run disables and clears nothing.
 */
export async function applyWorkflowApprovalMediumDirectoryUserId(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE workflow_approval_medium_accounts
      ADD COLUMN IF NOT EXISTS provider_directory_user_id TEXT NULL;
  `)
  const disabled = await db.query(
    `UPDATE workflow_approval_medium_accounts
        SET disabled_at = now(), updated_at = now()
      WHERE medium = 'teams'
        AND disabled_at IS NULL
        AND provider_directory_user_id IS NULL
      RETURNING id`
  )
  const disabledIds = disabled.rows.map(row => (row as { id: string }).id)
  const cleared = await db.query(
    `UPDATE user_notification_preferences
        SET preferred_account_id = NULL, updated_at = now()
      WHERE preferred_account_id = ANY($1::uuid[])`,
    [disabledIds]
  )
  if (disabled.rowCount === null || cleared.rowCount === null) {
    throw new Error(
      `${WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION} did not return its row counts`
    )
  }
  const counts: DirectoryUserIdCounts = {
    disabledTeamsAccounts: disabled.rowCount,
    clearedPreferredAccounts: cleared.rowCount,
  }
  await db.query(`
    DROP INDEX IF EXISTS idx_wama_active_provider_identity;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wama_active_provider_identity
      ON workflow_approval_medium_accounts (
        medium,
        provider_user_id,
        COALESCE(provider_workspace_id, ''),
        COALESCE(provider_channel_id, '')
      )
      WHERE disabled_at IS NULL AND medium NOT IN ('slack', 'teams');

    DROP INDEX IF EXISTS idx_wama_active_provider_channel_identity;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wama_active_provider_channel_identity
      ON workflow_approval_medium_accounts (
        medium,
        provider_user_id,
        COALESCE(provider_workspace_id, ''),
        COALESCE(provider_channel_id, ''),
        COALESCE(communication_channel_ref, '')
      )
      WHERE disabled_at IS NULL AND medium IN ('slack', 'teams');
  `)
  rootLogger.child({ module: 'database-migration' }).info(
    {
      migration: WORKFLOW_APPROVAL_MEDIUM_DIRECTORY_USER_ID_MIGRATION,
      disabledTeamsAccounts: counts.disabledTeamsAccounts,
      clearedPreferredAccounts: counts.clearedPreferredAccounts,
    },
    'workflow approval Teams accounts without a directory user id disabled'
  )
}
