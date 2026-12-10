import type { DbClient } from '../db.js'

export const DELIVERY_CLAIMED_MEDIUM_MIGRATION = '0164_delivery_claimed_medium'

/**
 * Records what the Host claim of a notification delivery claimed, and adds the
 * `channel_deleted` reason to External channel identities.
 *
 * - `notification_deliveries.claimed_medium`: the medium of the
 *   `claimNotificationDeliveries` call that last claimed the delivery.
 * - `notification_deliveries.claimed_communication_channel_ref`: the polled
 *   CommunicationChannel ref of that call when it was a Slack claim of a
 *   `plugin_workload_sdk.notification` delivery, else NULL.
 *
 * Neither column is backfilled. A plugin delivery claimed by the previous image
 * before the deploy keeps both NULL, so its ack or fail answers 404 and it is
 * claimed again after the lease (one duplicate send per plugin delivery claimed
 * in the ~30 seconds before the deploy). The ack and fail of an approval
 * delivery do not depend on either column.
 *
 * The `disabled_reason` CHECK of `external_channel_identities` is declared
 * inline on the column in 0163, so PostgreSQL names it
 * `external_channel_identities_disabled_reason_check` on every database. The
 * DROP has no `IF EXISTS`: a database whose constraint has another name fails
 * here (SQLSTATE 42704) and records no receipt, instead of keeping the old
 * CHECK next to the new one. A rerun after a deleted receipt drops the
 * constraint this step added under the same name. The new list is a superset
 * of the old one, so every stored row passes it.
 */
export async function applyDeliveryClaimedMedium(db: Pick<DbClient, 'query'>): Promise<void> {
  await db.query(`
    ALTER TABLE notification_deliveries
      ADD COLUMN IF NOT EXISTS claimed_medium TEXT NULL,
      ADD COLUMN IF NOT EXISTS claimed_communication_channel_ref TEXT NULL;
  `)
  await db.query(`
    ALTER TABLE external_channel_identities
      DROP CONSTRAINT external_channel_identities_disabled_reason_check,
      ADD CONSTRAINT external_channel_identities_disabled_reason_check
        CHECK (disabled_reason IN ('user_unlink', 'admin_removal', 'retire', 'channel_deleted'));
  `)
}
