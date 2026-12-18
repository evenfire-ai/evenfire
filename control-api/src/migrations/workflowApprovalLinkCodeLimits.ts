import type { DbClient } from '../db.js'

export const WORKFLOW_APPROVAL_LINK_CODE_LIMITS_MIGRATION =
  '0169_workflow_approval_link_code_limits'

/**
 * Reinforces the limits of the link codes: records the Host that issued each
 * Telegram verification, ends the unfinished Telegram verifications, whose
 * users start again in Profile, and lets one unfinished Telegram verification
 * hold a code at a time. No row is deleted. The first statement adds a column,
 * so reads and writes of the table wait from that statement until the commit.
 * The literal must equal `TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID`: the
 * service names this index's predicate in `ON CONFLICT`.
 */
export async function applyWorkflowApprovalLinkCodeLimits(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE workflow_approval_medium_challenges
      ADD COLUMN IF NOT EXISTS issuing_host_ref TEXT NULL
  `)
  await db.query(`
    UPDATE workflow_approval_medium_challenges
       SET consumed_at = now()
     WHERE provider_user_id = '__telegram_provider_event_pending__'
       AND consumed_at IS NULL
  `)
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wamc_unconsumed_provider_event_code
      ON workflow_approval_medium_challenges (medium, code_hash)
      WHERE provider_user_id = '__telegram_provider_event_pending__' AND consumed_at IS NULL
  `)
}
