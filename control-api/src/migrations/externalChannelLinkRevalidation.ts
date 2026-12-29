import type { DbClient } from '../db.js'
import { rootLogger } from '../observability/logger.js'

export const EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION =
  '0171_external_channel_link_revalidation'

/**
 * Schema for checking an email link of an External channel account again with
 * the provider.
 *
 * - `external_channel_identities.email_checked_at`: when an email link was made,
 *   or last checked with the provider. Rows written before this migration, or by
 *   an older image, keep NULL and are due at their next use.
 * - `external_channel_identities.disabled_reason` accepts `email_revalidation`
 *   through one validating ADD CONSTRAINT: the table holds one row per link,
 *   ended ones included.
 * - `administrative_events` accepts the action and target type of the event a
 *   link that ends this way appends. Its two CHECKs are added NOT VALID, with no
 *   scan under the table lock, and the runner validates them after this
 *   transaction commits (PR2_POST_SCHEMA_CONSTRAINT_VALIDATIONS).
 * - `external_channel_lookup_pauses`: one row per External channel and medium
 *   while its email lookups are paused after a failure. It is a table so that a
 *   pause survives a restart and every control-api replica reads the same one.
 * - `external_channel_unmatched_senders.attempt_count` gets a default: this
 *   version no longer writes the column, and an older image still does.
 * - Backfill: a person who confirmed a code after the email link holds a code
 *   link, but earlier versions left `origin = 'email'` on it. The evidence is an
 *   account row of the same user and key that no email link projected. An active
 *   row is always evidence. A disabled one counts only when it was confirmed
 *   after the identity was created: an older one belongs to an earlier link.
 *
 * Every statement can run again: a second run changes no row.
 */
export async function applyExternalChannelLinkRevalidation(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE external_channel_identities
      ADD COLUMN IF NOT EXISTS email_checked_at TIMESTAMPTZ NULL;

    ALTER TABLE external_channel_identities
      DROP CONSTRAINT IF EXISTS external_channel_identities_disabled_reason_check;
    ALTER TABLE external_channel_identities
      ADD CONSTRAINT external_channel_identities_disabled_reason_check
      CHECK (disabled_reason IN ('user_unlink', 'admin_removal', 'retire', 'email_revalidation'));

    ALTER TABLE administrative_events
      DROP CONSTRAINT IF EXISTS administrative_events_action_check;
    ALTER TABLE administrative_events
      ADD CONSTRAINT administrative_events_action_check
      CHECK (action IN (
        'agent_mutation', 'host_mutation', 'permission_grant', 'permission_revoke',
        'delegated_resource_mutation', 'folder_mutation', 'resource_mutation',
        'configuration_mutation', 'service_maintenance', 'control_admin_deleted',
        'external_channel_link_ended'
      )) NOT VALID;
    ALTER TABLE administrative_events
      DROP CONSTRAINT IF EXISTS administrative_events_target_type_check;
    ALTER TABLE administrative_events
      ADD CONSTRAINT administrative_events_target_type_check
      CHECK (target_type IN (
        'agent', 'host', 'permission', 'delegated_resource', 'folder', 'resource',
        'configuration', 'service', 'control_admin', 'external_channel_identity'
      )) NOT VALID;

    CREATE TABLE IF NOT EXISTS external_channel_lookup_pauses (
      communication_channel_ref TEXT NOT NULL,
      medium TEXT NOT NULL CHECK (medium IN ('slack', 'teams')),
      paused_until TIMESTAMPTZ NOT NULL,
      cause TEXT NOT NULL CHECK (cause IN ('failed', 'permission_missing')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (communication_channel_ref, medium)
    );
    REVOKE ALL PRIVILEGES ON TABLE external_channel_lookup_pauses FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON TABLE external_channel_lookup_pauses
      FROM trace_maintenance_runtime, workflow_recipes_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON TABLE external_channel_lookup_pauses
      TO control_api_runtime;
    REVOKE TRUNCATE, REFERENCES, TRIGGER
      ON TABLE external_channel_lookup_pauses
      FROM control_api_runtime;

    ALTER TABLE external_channel_unmatched_senders
      ALTER COLUMN attempt_count SET DEFAULT 1;
  `)

  const backfilled = await db.query(`
    UPDATE external_channel_identities i
       SET origin = 'code'
     WHERE i.medium IN ('slack', 'teams')
       AND i.disabled_at IS NULL
       AND i.origin = 'email'
       AND EXISTS (
         SELECT 1
           FROM workflow_approval_medium_accounts a
          WHERE a.medium = i.medium
            AND a.user_id = i.user_id
            AND a.provider_workspace_id = i.provider_scope_id
            AND ((i.medium = 'slack' AND a.provider_user_id = i.provider_account_id)
              OR (i.medium = 'teams' AND a.provider_directory_user_id = i.provider_account_id))
            AND a.projected = false
            AND (a.disabled_at IS NULL OR a.verified_at >= i.created_at)
       )
  `)
  if (backfilled.rowCount === null) {
    throw new Error(
      `${EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION} did not return its backfill row count`
    )
  }
  rootLogger.child({ module: 'database-migration' }).info(
    {
      migration: EXTERNAL_CHANNEL_LINK_REVALIDATION_MIGRATION,
      codeLinks: backfilled.rowCount,
    },
    'External channel email links confirmed by code marked as code links'
  )
}
