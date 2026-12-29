import type { DbClient } from '../db.js'

export const DELIVERY_CLAIMED_MEDIUM_MIGRATION = '0164_delivery_claimed_medium'

/**
 * Records what the Host claim of a notification delivery claimed.
 *
 * - `notification_deliveries.claimed_medium`: the medium of the
 *   `claimNotificationDeliveries` call that last claimed the delivery.
 * - `notification_deliveries.claimed_communication_channel_ref`: the polled
 *   CommunicationChannel ref of that call when it claimed a
 *   `plugin_workload_sdk.notification` delivery through a medium with an
 *   adapter (Slack or Teams), else NULL.
 *
 * Neither column is backfilled. A plugin delivery claimed by the previous image
 * before the deploy keeps both NULL, so its ack or fail answers 404 and it is
 * claimed again after the lease (one duplicate send per plugin delivery claimed
 * in the ~30 seconds before the deploy). The ack and fail of an approval
 * delivery do not depend on either column.
 */
export async function applyDeliveryClaimedMedium(db: Pick<DbClient, 'query'>): Promise<void> {
  await db.query(`
    ALTER TABLE notification_deliveries
      ADD COLUMN IF NOT EXISTS claimed_medium TEXT NULL,
      ADD COLUMN IF NOT EXISTS claimed_communication_channel_ref TEXT NULL;
  `)
}
