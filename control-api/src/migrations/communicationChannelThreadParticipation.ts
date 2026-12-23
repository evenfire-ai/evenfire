import type { DbClient } from '../db.js'

export const COMMUNICATION_CHANNEL_THREAD_PARTICIPATION_MIGRATION =
  '0167_communication_channel_thread_participation'

/**
 * The Slack and Teams threads each External channel's bot takes part in.
 *
 * One row per (receiving channel, conversation, thread root). A row means the
 * channel's bot was addressed in that thread, or that a person replied under a
 * top-level post by that bot. `shared_since` is set once another bot is named
 * in the thread and is never cleared. A thread is `shared` for a channel when
 * its own row has `shared_since` set or another channel has a row for the same
 * conversation and root, so the second index serves the state read.
 *
 * The table is new and empty: no lock is taken on an existing table, and no
 * row is filled in for threads older than the deploy. Rows never expire.
 */
export async function applyCommunicationChannelThreadParticipation(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS communication_channel_thread_participation (
      communication_channel_ref text NOT NULL,
      conversation_id text NOT NULL,
      thread_root_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      shared_since timestamptz,
      PRIMARY KEY (communication_channel_ref, conversation_id, thread_root_id)
    )
  `)
  // The control-api runtime role reads, inserts and marks rows shared; no role
  // deletes a row (rows never expire), and the other runtime roles get nothing.
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_cctp_conversation_thread_root
      ON communication_channel_thread_participation (conversation_id, thread_root_id);
    REVOKE ALL PRIVILEGES ON TABLE communication_channel_thread_participation FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON TABLE communication_channel_thread_participation
      FROM trace_maintenance_runtime, workflow_recipes_runtime;
    GRANT SELECT, INSERT, UPDATE ON TABLE communication_channel_thread_participation
      TO control_api_runtime;
    REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
      ON TABLE communication_channel_thread_participation
      FROM control_api_runtime;
  `)
}
