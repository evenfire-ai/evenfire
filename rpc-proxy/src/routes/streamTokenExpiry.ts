import type { Response as ExpressResponse } from 'express'
import { MAX_TIMER_DELAY_MS } from '../config.js'
import { TOKEN_EXPIRING, respondUserTokenRefused } from '../services/controlApiRefusal.js'
import type { RpcAccessClaims } from '../types.js'

type TokenLife = Pick<RpcAccessClaims, 'iat' | 'exp'>

/** The least that must be left of a token for the activity and progress streams to open. */
export const EVENT_STREAM_MARGIN_MS = 10_000

/** What a new token may lose on its way here and in the Host resolve. */
const NEW_TOKEN_ALLOWANCE_MS = 5_000

/** What a client has, once its token expired, to read what was already written to it. */
const UNREAD_GRACE_MS = 5_000

/**
 * Answers 401 `token_expiring`, and returns true, when so little is left of the
 * token that the stream would end at once. The client then asks for another
 * token, so it is refused only if a new one would pass: with a lifetime too
 * short for the margin, the refusal would repeat forever and the stream opens
 * for the little that is left. Call it after the Host resolve, which takes time,
 * and before the stream headers.
 */
export function refuseExpiringToken(
  res: ExpressResponse,
  token: TokenLife,
  marginMs: number,
  stream: string
): boolean {
  if (token.exp * 1_000 - Date.now() >= marginMs) return false
  const lifetimeSeconds = token.exp - token.iat
  if (lifetimeSeconds * 1_000 < marginMs + NEW_TOKEN_ALLOWANCE_MS) {
    console.warn(
      `[RPC_PROXY] ${stream} stream opened with a token about to expire: tokens live ${lifetimeSeconds} s, it needs ${(marginMs + NEW_TOKEN_ALLOWANCE_MS) / 1_000} s`
    )
    return false
  }
  respondUserTokenRefused(res, TOKEN_EXPIRING)
  return true
}

/** Calls `end` when the token expires. The stream clears the timer when it ends before. */
export function atTokenExpiry(token: TokenLife, end: () => void): NodeJS.Timeout {
  return setTimeout(end, Math.min(token.exp * 1_000 - Date.now(), MAX_TIMER_DELAY_MS))
}

/**
 * Ends the response of a stream. `end` alone waits without limit for a client
 * that does not read, which would keep the connection, and get all that was
 * written, long after its token. The limit counts from the expiry and not from
 * the end, so a client that is only slow has until then to get the last event of
 * its task.
 */
export function endStream(res: ExpressResponse, token: TokenLife): void {
  res.end()
  // Already closed: no `close` would come to clear the timer.
  if (res.destroyed) return
  const leftMs = Math.max(token.exp * 1_000 - Date.now(), 0) + UNREAD_GRACE_MS
  const unreadId = setTimeout(() => res.destroy(), Math.min(leftMs, MAX_TIMER_DELAY_MS))
  res.once('close', () => clearTimeout(unreadId))
}

export const TOKEN_EXPIRED_EVENT = {
  message: 'The access token expired. Reconnect with a fresh token.',
}
