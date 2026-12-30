import type { Response } from 'express'
import { ControlApiError, ControlApiNonJsonResponseError } from '../controlApiClient.js'

const UNSIGNED_INTEGER_HEADER = /^\d{1,10}$/
const MAX_RETRY_AFTER_SECONDS = 86_400

/** A header written as an unsigned decimal integer, or nothing for any other form. */
export function unsignedIntegerHeader(raw: string | undefined): number | undefined {
  if (!raw || !UNSIGNED_INTEGER_HEADER.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * control-api's Retry-After as whole seconds from 1 to 86400, or nothing when it sent none or
 * another form (an HTTP date). Only this bounded number is ever relayed, never the header text.
 */
export function controlApiRetryAfterSeconds(error: ControlApiError): number | undefined {
  const seconds = unsignedIntegerHeader(error.headers['retry-after'])
  return seconds !== undefined && seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS
    ? seconds
    : undefined
}

/**
 * The 429 control-api's external edge limiter answers, on any route behind it (redeem,
 * /auth/methods, the session catalog). That limiter writes a text body, which the client turns
 * into a ControlApiNonJsonResponseError carrying the status that came back. A JSON 429 from a
 * per-user limiter is a plain ControlApiError with status 429 and does not match here: a route
 * that has one (the session catalog's hides) checks the status as well.
 */
export function isControlApiRateLimited(error: ControlApiError): boolean {
  return error instanceof ControlApiNonJsonResponseError && error.upstreamStatus === 429
}

const RATE_LIMIT_NUMERIC_HEADERS = [
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
] as const
// The IETF RateLimit fields are structured (`limit=30, remaining=0, reset=17`,
// `30;w=60`), so they are relayed as control-api wrote them, like routes/gfs.ts.
const RATE_LIMIT_STRUCTURED_HEADERS = ['ratelimit', 'ratelimit-policy'] as const

/**
 * The quota headers control-api sent with a 429, relayed onto `res`: the numeric ones only as
 * unsigned integers, the structured ones as written. The client has already filtered the upstream
 * headers; the allowlist is repeated here so a hand-built ControlApiError cannot publish others.
 */
export function relayControlApiQuotaHeaders(error: ControlApiError, res: Response): void {
  for (const name of RATE_LIMIT_NUMERIC_HEADERS) {
    const value = unsignedIntegerHeader(error.headers[name])
    if (value !== undefined) res.setHeader(name, String(value))
  }
  for (const name of RATE_LIMIT_STRUCTURED_HEADERS) {
    const value = error.headers[name]
    if (value) res.setHeader(name, value)
  }
}

/**
 * Relays control-api's 429 in the shape the edge's own limiter answers, so a client handles
 * both alike. `fallbackSeconds` stands in when control-api sent no usable Retry-After.
 */
export function sendControlApiRateLimited(
  error: ControlApiError,
  res: Response,
  fallbackSeconds: number
): void {
  const retryAfterSeconds = controlApiRetryAfterSeconds(error) ?? fallbackSeconds
  res.setHeader('Retry-After', String(retryAfterSeconds))
  // The edge limiter stamped this request with what its own budget had left. A refused request
  // has nothing left, so Remaining reads 0, as the edge limiter's own 429 sends it.
  if (res.hasHeader('X-RateLimit-Remaining')) res.setHeader('X-RateLimit-Remaining', '0')
  res.status(429).json({ error: 'rate_limited', retryAfterSeconds })
}

/** The window of control-api's external edge limiter. */
const CONTROL_API_EDGE_LIMIT_WINDOW_SECONDS = 60

/**
 * Answers the 429 of control-api's external edge limiter, which would otherwise leave this edge
 * as a 502 because its body is not JSON. False, with nothing sent, for any other error.
 */
export function relayControlApiEdgeRateLimit(error: unknown, res: Response): boolean {
  if (!(error instanceof ControlApiError) || !isControlApiRateLimited(error)) return false
  relayControlApiQuotaHeaders(error, res)
  sendControlApiRateLimited(error, res, CONTROL_API_EDGE_LIMIT_WINDOW_SECONDS)
  return true
}
