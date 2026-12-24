import type { DbClient } from '../db.js'
import { rootLogger } from '../observability/logger.js'

export const EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION = '0172_external_channel_exclusions'

/**
 * Schema for excluding a member from the external channels.
 *
 * `external_channel_exclusions` holds one row per member and scope: all
 * channels, one Slack workspace, one Teams tenant, or Telegram. A row is active
 * while `reverted_at` is NULL, and the unique index allows one active row per
 * member and scope. A reverted row stays as history, so the runtime role cannot
 * delete one; it goes only with the member. `provider_scope_id` holds the id
 * without surrounding spaces, a Teams tenant in lower case. `created_by` is NULL
 * for a row this migration wrote.
 *
 * Backfill: until now a removal by an administrator ended the link and kept no
 * record of who may not come back. Each member whose removal was the last end of
 * a Slack or Teams key, with no active identity on it, gets one active exclusion
 * from that workspace or tenant. A member who is linked there again, through any
 * identity or account row, gets none, because it would take that access away.
 * Telegram rows do not say who disabled them, so Telegram gets none.
 *
 * The runner commits the table, the backfill and the receipt together, so a
 * table that is already there means the backfill ran. A rerun with the receipt
 * deleted applies only the idempotent DDL and grants: running the backfill again
 * would exclude members whose exclusion an administrator reverted since.
 */
export async function applyExternalChannelExclusions(db: Pick<DbClient, 'query'>): Promise<void> {
  const existing = await db.query(
    `SELECT to_regclass('public.external_channel_exclusions') IS NOT NULL AS present`
  )
  const backfilled = (existing.rows[0] as { present: boolean } | undefined)?.present === true

  await db.query(`
    CREATE TABLE IF NOT EXISTS external_channel_exclusions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_kind TEXT NOT NULL,
      provider_scope_id TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by TEXT NULL,
      reverted_at TIMESTAMPTZ NULL,
      reverted_by TEXT NULL,
      CONSTRAINT external_channel_exclusions_scope_kind_check
        CHECK (scope_kind IN ('all_channels', 'slack_workspace', 'teams_tenant', 'telegram')),
      CONSTRAINT external_channel_exclusions_provider_scope_state
        CHECK (
          CASE WHEN scope_kind IN ('slack_workspace', 'teams_tenant')
            THEN provider_scope_id IS NOT NULL AND provider_scope_id <> ''
            ELSE provider_scope_id IS NULL
          END
        ),
      CONSTRAINT external_channel_exclusions_reverted_state
        CHECK (reverted_at IS NOT NULL OR reverted_by IS NULL)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_ece_active_user_scope
      ON external_channel_exclusions (user_id, scope_kind, COALESCE(provider_scope_id, ''))
      WHERE reverted_at IS NULL;

    REVOKE ALL PRIVILEGES ON TABLE external_channel_exclusions FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON TABLE external_channel_exclusions
      FROM trace_maintenance_runtime, workflow_recipes_runtime;
    GRANT SELECT, INSERT, UPDATE ON TABLE external_channel_exclusions TO control_api_runtime;
    REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
      ON TABLE external_channel_exclusions
      FROM control_api_runtime;
  `)

  if (backfilled) return

  // Identities of one key that ended at the same time are all its last ones, as
  // in readKeyLinkState (services/externalChannelExclusions.ts). Like that read,
  // the window takes `provider_scope_id` as stored, not the normalized
  // `scope_id`: a Teams tenant stored in two letter cases is two keys here. The
  // exclusions and the checks for a current link use `scope_id`.
  const inserted = await db.query(`
    WITH identities AS (
      SELECT user_id,
             medium,
             CASE medium WHEN 'teams' THEN lower(btrim(provider_scope_id))
                         ELSE btrim(provider_scope_id) END AS scope_id,
             disabled_at,
             disabled_reason,
             bool_or(disabled_at IS NULL) OVER provider_key AS key_active,
             disabled_at = max(disabled_at) OVER provider_key AS ended_last
        FROM external_channel_identities
      WINDOW provider_key AS (PARTITION BY medium, provider_scope_id, provider_account_id)
    )
    INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id)
    SELECT DISTINCT removed.user_id,
           CASE removed.medium WHEN 'slack' THEN 'slack_workspace' ELSE 'teams_tenant' END,
           removed.scope_id
      FROM identities removed
      JOIN users ON users.id = removed.user_id
     WHERE removed.ended_last
       AND removed.disabled_reason = 'admin_removal'
       AND NOT removed.key_active
       AND NOT EXISTS (
         SELECT 1
           FROM identities linked
          WHERE linked.user_id = removed.user_id
            AND linked.medium = removed.medium
            AND linked.scope_id = removed.scope_id
            AND linked.disabled_at IS NULL
       )
       AND NOT EXISTS (
         SELECT 1
           FROM workflow_approval_medium_accounts account
          WHERE account.user_id = removed.user_id
            AND account.medium = removed.medium
            AND CASE account.medium WHEN 'teams' THEN lower(btrim(account.provider_workspace_id))
                                    ELSE btrim(account.provider_workspace_id) END = removed.scope_id
            AND account.disabled_at IS NULL
       )
  `)
  if (inserted.rowCount === null) {
    throw new Error(
      `${EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION} did not return its backfill row count`
    )
  }
  rootLogger.child({ module: 'database-migration' }).info(
    {
      migration: EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION,
      exclusions: inserted.rowCount,
    },
    'Members an administrator had removed from a Slack workspace or Teams tenant excluded from it'
  )
}
