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
  `)
}
