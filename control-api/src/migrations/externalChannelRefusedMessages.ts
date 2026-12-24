import type { DbClient } from '../db.js'

export const EXTERNAL_CHANNEL_REFUSED_MESSAGES_MIGRATION = '0173_external_channel_refused_messages'

/**
 * Schema for the messages that an External channel refused, for the Refusals
 * page of Control UI.
 *
 * - One row per message: the key is the channel, the medium, the conversation
 *   and the provider's message id. Two Telegram chats of one channel can use the
 *   same message id.
 * - `channel_uid` is the `metadata.uid` of the CommunicationChannel. A channel
 *   that is deleted and created again with the same name has another uid, so it
 *   never shows the rows of the earlier one. The name is not stored.
 * - `provider_scope_id` and `provider_account_id` are the account key of the
 *   identity tables. The scope is empty for Telegram.
 * - `reason` has a format and no list of values: a reason that a later version
 *   adds needs no migration.
 * - `message_text` is the start of the message, at most 300 characters.
 *
 * Every statement can run again: a second run changes nothing.
 */
export async function applyExternalChannelRefusedMessages(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS external_channel_refused_messages (
      channel_uid TEXT NOT NULL,
      medium TEXT NOT NULL CHECK (medium IN ('slack', 'teams', 'telegram')),
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      provider_scope_id TEXT NOT NULL,
      provider_account_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason ~ '^[a-z][a-z0-9_]{0,63}$'),
      message_text TEXT NOT NULL CHECK (char_length(message_text) <= 300),
      refused_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (channel_uid, medium, conversation_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ecrm_channel_refused_at
      ON external_channel_refused_messages (channel_uid, refused_at);
    CREATE INDEX IF NOT EXISTS idx_ecrm_refused_at
      ON external_channel_refused_messages (refused_at);

    REVOKE ALL PRIVILEGES ON TABLE external_channel_refused_messages FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON TABLE external_channel_refused_messages
      FROM trace_maintenance_runtime, workflow_recipes_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON TABLE external_channel_refused_messages
      TO control_api_runtime;
    REVOKE TRUNCATE, REFERENCES, TRIGGER
      ON TABLE external_channel_refused_messages
      FROM control_api_runtime;
  `)
}
