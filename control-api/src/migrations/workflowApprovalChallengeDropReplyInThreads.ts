import type { DbClient } from '../db.js'

export const WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION =
  '0173_workflow_approval_challenge_drop_reply_in_threads'

/**
 * Drops `workflow_approval_medium_challenges.reply_in_threads`, which no
 * statement reads or writes. The previous image runs on the new schema: its
 * statements do not name the column, and the versions that add it are already
 * recorded, so its start does not run them again.
 */
export async function applyWorkflowApprovalChallengeDropReplyInThreads(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    ALTER TABLE workflow_approval_medium_challenges
      DROP COLUMN IF EXISTS reply_in_threads
  `)
}
