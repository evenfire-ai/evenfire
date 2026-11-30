/**
 * Migration 020 — clear spurious `ended_at` / `end_reason = 'cancelled'` stamps
 * written by `persistApprovalResolved` when a pending approval was cancelled.
 *
 * Approval cancel (`clearPendingApproval` and cold-start `releaseDropped`) ends
 * only the in-flight task and returns the session to `idle`; the conversation
 * stays live. Because `persistApprovalResolved` was the only production writer
 * of `end_reason = 'cancelled'`, every pre-existing row carrying that stamp is
 * a live session that would otherwise be deleted by the boot-time retention
 * sweep once `ended_at` ages past the retention window.
 */
import type { Database } from 'better-sqlite3'

export const name = '020-clear-cancelled-approval-end-stamp'

export function up(db: Database): void {
  db.exec(`
    UPDATE sessions
       SET ended_at = NULL,
           end_reason = NULL
     WHERE end_reason = 'cancelled';
  `)
}

export function down(_db: Database): void {
  // Forward-only data repair: the cleared stamps were non-terminal approval
  // cancel artifacts and cannot be restored meaningfully.
}
