/** How long local activity may run ahead of the session catalog's outbox. */
export const CATALOG_LAG_GRACE_MS = 5 * 60_000

/** Rows per catalog request, heads and tails alike. */
export const CATALOG_PAGE_LIMIT = 50

/** Spacing of non-forced heads of one feed; doubles with each failed head. */
export const CATALOG_HEAD_COOLDOWN_MS = 30_000
export const CATALOG_HEAD_COOLDOWN_MAX_MS = 5 * 60_000

/** Shortest rate-limit window, also when the 429 carries no usable Retry-After. */
export const CATALOG_RETRY_AFTER_FLOOR_MS = 5_000

/**
 * Longest rate-limit window. Main caps the wait it reports the same way; a
 * larger value would overflow `setTimeout` and fire at once.
 */
export const CATALOG_RETRY_AFTER_MAX_MS = 5 * 60_000

/** Backoff of the local tombstone listing: 1 s, 2 s, 4 s… up to 30 s. */
export const CATALOG_TOMBSTONE_RETRY_BASE_MS = 1_000
export const CATALOG_TOMBSTONE_RETRY_MAX_MS = 30_000

/** Hides per POST; main refuses a larger batch. */
export const CATALOG_HIDE_BATCH_SIZE = 100

/**
 * Spacing of the hide batches of one pass. The POST shares the per-session
 * rate limit of the edge (120/min by default) with the catalog heads, and it
 * also spends a stricter per-user hide budget (60/min by default) shared by
 * every session and device of the user, so a first sync after an upgrade with
 * many deletions must not spend them in a burst. Two devices syncing a large
 * backlog at once can still meet that per-user 429; it opens a wait window and
 * the unacknowledged hides are resent after it.
 */
export const CATALOG_HIDE_BATCH_PAUSE_MS = 1_000

/**
 * Retry of the hide sync after a network failure or a 5xx. Neither raises an
 * `online` event, so without it a hide could wait days for the next deletion.
 */
export const CATALOG_HIDE_RETRY_MS = 5 * 60_000

/** Backoff of a batch the catalog refuses as a whole (400, 403…): 1 min… 1 h. */
export const CATALOG_HIDE_BACKOFF_BASE_MS = 60_000
export const CATALOG_HIDE_BACKOFF_MAX_MS = 60 * 60_000
