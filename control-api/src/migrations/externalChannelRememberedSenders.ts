import type { DbClient } from '../db.js'

export const EXTERNAL_CHANNEL_REMEMBERED_SENDERS_MIGRATION =
  '0165_external_channel_remembered_senders'

/**
 * Records what the last Slack email lookup of an unlinked sender found, and when
 * a user's email last changed, so that a remembered sender is looked up again
 * once a user with another email appears.
 *
 * - `external_channel_unmatched_senders.outcome`: `provider_only` when Slack
 *   alone decided (no email to compare, or a sender that cannot be linked by
 *   email), `no_user_match` when the email matched no single active user,
 *   `match_denied` when the matched user cannot access the channel. NULL on a
 *   row written before this migration; such a row does not count as remembered.
 * - `external_channel_unmatched_senders.matched_user_id`: the matched user of a
 *   `match_denied` row, NULL otherwise. It has no foreign key, as
 *   `external_channel_identities.user_id` has none.
 * - `provider_email` existed on databases that ran an earlier 0163; it is
 *   dropped, because the table stores no email address.
 * - `users.email_set_at`: when the user's email was set. Existing users get this
 *   transaction's time, which is later than every row already in the sender
 *   table. The default is evaluated once, so the table is not rewritten.
 */
export async function applyExternalChannelRememberedSenders(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE external_channel_unmatched_senders
      DROP COLUMN IF EXISTS provider_email,
      ADD COLUMN IF NOT EXISTS outcome TEXT NULL,
      ADD COLUMN IF NOT EXISTS matched_user_id UUID NULL,
      DROP CONSTRAINT IF EXISTS external_channel_unmatched_senders_outcome_state;

    ALTER TABLE external_channel_unmatched_senders
      ADD CONSTRAINT external_channel_unmatched_senders_outcome_state CHECK (
        CASE
          WHEN outcome IS NULL THEN matched_user_id IS NULL
          WHEN outcome IN ('provider_only', 'no_user_match') THEN matched_user_id IS NULL
          WHEN outcome = 'match_denied' THEN matched_user_id IS NOT NULL
          ELSE false
        END
      );

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS email_set_at TIMESTAMPTZ NOT NULL DEFAULT now();

    CREATE INDEX IF NOT EXISTS users_email_set_at_idx ON users (email_set_at);
  `)
}
