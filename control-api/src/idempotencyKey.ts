const MAX_LENGTH = 256
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

/**
 * The idempotency key of a request as it is stored, or null when it is none. It loads
 * nothing, so that a command can check a key before it has a logger.
 */
export function normalizeIdempotencyKey(value: unknown): string | null {
  const key = String(value ?? '').trim()
  return !key || key.length > MAX_LENGTH || CONTROL_CHARACTER.test(key) ? null : key
}
