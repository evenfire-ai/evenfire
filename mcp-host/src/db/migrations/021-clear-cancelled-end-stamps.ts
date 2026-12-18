/**
 * Migration 021 — clear the end stamps that cancelling a pending approval left
 * on live sessions (#1700).
 *
 * Until #1700 (a), `persistApprovalResolved(..., 'cancel')` wrote
 * `ended_at = now` and `end_reason = 'cancelled'` on a session that its callers
 * had just returned to `idle`. The stamp survived every later state write
 * (`updateSessionState` kept both columns through `COALESCE` until it stopped
 * taking an end stamp), and the retention sweep deletes any session with an
 * end stamp older than its cutoff
 * (`sweepClosedSessionMessages` / `sweepClosedSessionsEmpty`, and
 * `sweepEndedSessions` on `ended_at` alone). A session cancelled once while
 * waiting, and still in use, was therefore deleted with its messages once the
 * stamp aged past the retention window.
 *
 * `'cancelled'` had one production writer, that cancel write. The same write
 * set `state` to the conversation's state, which is `idle` after a cancel, and
 * ending a row later overwrites the reason, so no `ended` row carries
 * `'cancelled'`: `state != 'ended'` excludes nothing that exists; it states the
 * intent. Both columns are cleared because the same write set both.
 *
 * `down` is empty: a data repair has no inverse.
 */
import type { Database } from 'better-sqlite3'

export const name = '021-clear-cancelled-end-stamps'

export function up(db: Database): void {
  db.prepare(
    `UPDATE sessions
        SET ended_at = NULL, end_reason = NULL
      WHERE end_reason = 'cancelled'
        AND state != 'ended'`
  ).run()
}

export function down(_db: Database): void {
  // A data repair has no inverse: the cleared stamps were false data.
}
