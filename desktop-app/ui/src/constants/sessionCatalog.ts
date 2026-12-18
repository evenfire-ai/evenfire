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
