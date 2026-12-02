import type { DbClient } from '../db.js'

export const NOTIFICATION_CHANNEL_FALLBACK_DEFAULT_OFF_MIGRATION =
  '0161_notification_channel_fallback_default_off'

/**
 * Makes the external channel fallback of plugin notifications opt-in per user.
 *
 * The column default becomes `false`, and every existing row is turned off:
 * an explicit `true` cannot be told apart from the old `true` default, so
 * every user opts in again through the preferences PUT.
 *
 * A preferred medium without a preferred account is cleared: a medium left
 * behind by a Profile UI account pick whose account was later cleared cannot
 * be told apart from a Desktop medium choice, so those users route to their
 * most recently verified active account until they pick again. Rows with a
 * preferred account keep their medium. `updated_at` and
 * `preferred_account_id` are not touched.
 *
 * The migration receipt makes it run once, so a later opt-in is never reset.
 * The shipped table definitions in 0001 and 0036 keep their `DEFAULT true`
 * text; this step changes the default on every database after them.
 */
export async function applyNotificationChannelFallbackDefaultOff(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE user_notification_preferences ALTER COLUMN channel_fallback_enabled SET DEFAULT false;
    UPDATE user_notification_preferences SET channel_fallback_enabled = false WHERE channel_fallback_enabled;
    UPDATE user_notification_preferences SET preferred_medium = NULL WHERE preferred_account_id IS NULL AND preferred_medium IS NOT NULL;
  `)
}
