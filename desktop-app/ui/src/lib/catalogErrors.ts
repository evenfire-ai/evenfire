import { CATALOG_RETRY_AFTER_MAX_MS } from '@constants/sessionCatalog'
import {
  httpErrorStatus,
  isHostAvailabilityError,
  isHttpServerError,
  isInvalidSessionsCursorError,
  isNetworkError,
} from '@lib/format'

/**
 * A load-more failure the same cursor can never recover from: any client error
 * other than an authorization status (handled as authority), a request timeout
 * or a rate limit (both retryable, RFC 9110), plus the main process's own
 * status-less cursor refusal. Re-sending the cursor after a 400/404/409/410
 * only repeats the rejection, so the page chain ends here.
 */
export function isTerminalCatalogCursorError(error: unknown): boolean {
  const status = httpErrorStatus(error)
  if (status === undefined) return isInvalidSessionsCursorError(error)
  return (
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 429
  )
}

export function isCatalogOutageError(error: unknown): boolean {
  if (isHostAvailabilityError(error)) return false
  const status = httpErrorStatus(error)
  if (status !== undefined) return isHttpServerError(error)
  return isNetworkError(error)
}

export function isCatalogRateLimited(error: unknown): boolean {
  return httpErrorStatus(error) === 429
}

const RETRY_AFTER_MARKER = / catalogRetryAfterMs=(\d+)$/

/**
 * The wait main vetted for a catalog 429, read only from the marker it appends
 * at the very end of the message; null when it sent none. Capped here as well,
 * so the renderer's timer does not depend on main having capped it.
 */
export function catalogRetryAfterMs(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error)
  const match = RETRY_AFTER_MARKER.exec(message)
  if (!match) return null
  // The marker is digits only, so any value is a number: one past 2^53 (or
  // Infinity) is still a wait longer than the cap, not a missing one.
  return Math.min(Number(match[1]), CATALOG_RETRY_AFTER_MAX_MS)
}
