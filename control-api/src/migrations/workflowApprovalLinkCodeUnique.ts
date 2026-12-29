import type { DbClient } from '../db.js'

export const WORKFLOW_APPROVAL_LINK_CODE_UNIQUE_MIGRATION =
  '0166_workflow_approval_link_code_unique'

/**
 * Makes a verification code name at most one unconsumed link session per medium.
 *
 * A link session is a `workflow_approval_medium_challenges` row whose
 * `provider_user_id` is `'__reader_link__'`, the value of
 * `LINK_SESSION_PROVIDER_USER_ID` in `workflowApprovalMediumLinkSessionService.ts`.
 * The two literals must be equal: the service names this index's predicate in
 * `ON CONFLICT`, and a difference fails every create with SQLSTATE 42P10.
 *
 * - Existing unconsumed sessions that share a code are all retired
 *   (`consumed_at = now()`), not only the older ones: the code cannot tell which
 *   user a sender who writes it belongs to, so leaving one session live could
 *   link that sender to another user. Their users start verification again. No
 *   row is deleted.
 * - `consumed_at IS NULL` is repeated on the updated row, so a session that a
 *   confirm or a user retire consumed while this statement waited for its row
 *   keeps the timestamp it got there.
 * - The index build blocks writes to the table, not reads, until the commit.
 */
export async function applyWorkflowApprovalLinkCodeUnique(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    UPDATE workflow_approval_medium_challenges
       SET consumed_at = now()
     WHERE id IN (
       SELECT id
         FROM (
           SELECT id, count(*) OVER (PARTITION BY medium, code_hash) AS holders
             FROM workflow_approval_medium_challenges
            WHERE provider_user_id = '__reader_link__'
              AND consumed_at IS NULL
         ) unconsumed
        WHERE holders > 1
     )
       AND consumed_at IS NULL
  `)
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wamc_unconsumed_link_code
      ON workflow_approval_medium_challenges (medium, code_hash)
      WHERE provider_user_id = '__reader_link__' AND consumed_at IS NULL
  `)
}
