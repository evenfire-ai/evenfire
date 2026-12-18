import type { DbClient } from '../db.js'

export const NOTIFICATION_PREFERRED_MEDIUM_ALLOWS_TEAMS_MIGRATION =
  '0162_notification_preferred_medium_allows_teams'

/**
 * Lets `user_notification_preferences.preferred_medium` store `teams`, the
 * third medium the preferences service accepts.
 *
 * The shipped table definitions in 0001 and 0036 keep their two-medium CHECK
 * text; this step replaces the constraint on every database after them. Both
 * definitions declare the CHECK inline on the column, so PostgreSQL names it
 * `user_notification_preferences_preferred_medium_check` on every database.
 *
 * The DROP has no `IF EXISTS`: a database whose constraint has another name
 * would otherwise keep the old CHECK next to the new one and still refuse
 * `teams`. Such a database fails here with SQLSTATE 42704 and records no
 * receipt. The new list is a superset of the old one, so every stored row
 * passes the new CHECK.
 */
export async function applyNotificationPreferredMediumAllowsTeams(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE user_notification_preferences
      DROP CONSTRAINT user_notification_preferences_preferred_medium_check,
      ADD CONSTRAINT user_notification_preferences_preferred_medium_check
        CHECK (preferred_medium IS NULL OR preferred_medium IN ('telegram', 'slack', 'teams'));
  `)
}
