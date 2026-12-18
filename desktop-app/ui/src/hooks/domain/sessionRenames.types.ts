import type { PendingRename } from '@lib/resolveSessionTitle'

/** One user rename waiting for the server. */
export interface PendingRenameEntry {
  agentRef: string
  chatId: string
  title: string
  // Title BEFORE the first rename of the current pending chain (the last
  // non-pending value) — the rollback target. Preserved across a re-rename
  // so a rollback never restores an unconfirmed optimistic title (FIX 2).
  previousTitle: string
  state: PendingRename
  // A PATCH for this exact entry is in flight right now (FIX 1), or the local
  // write that precedes the first PATCH has not finished. Distinct from `state`
  // (the durable 'in-flight'/'offline' pending kind): this gates re-entrancy so
  // a flush never fires a duplicate or early PATCH.
  sending: boolean
  // R1-M1: count of GENUINE ('offline' network / 5xx) failed sync attempts
  // for THIS entry (never reset while the entry lives). A 404 ('in-flight')
  // does NOT increment it — that is a wait for materialization, not a
  // failure. Drives the retry budget.
  failureCount: number
  // 502/503 failures of retries fired by a proof of life that did not spend
  // `failureCount`; capped by MAX_RENAME_UNAVAILABLE_ATTEMPTS.
  unavailableCount: number
  // R1-M1: budget exhausted — keep the optimistic local title but stop
  // auto-retrying on host answers/online.
  retriesExhausted: boolean
  // The entry has left the queue for good (confirmed, rejected or revoked),
  // whether or not it was still the current entry for its key.
  settled: boolean
}
