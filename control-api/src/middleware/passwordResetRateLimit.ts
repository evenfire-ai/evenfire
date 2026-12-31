import type { Request } from 'express'
import { createHash } from 'node:crypto'
import { rateLimitMiddleware } from './rateLimitMiddleware.js'

const PASSWORD_RESET_RATE_LIMIT_PER_MINUTE = 5

/**
 * How often a password reset can be asked for with one address. Profile UI and
 * Control UI ask for the same reset, so both count for the same bucket. `typed` is
 * where the request has the address.
 */
export const passwordResetRateLimit = (typed: (req: Request) => unknown) =>
  rateLimitMiddleware({
    bucketType: 'profile_password_reset_request',
    maxPerMinute: PASSWORD_RESET_RATE_LIMIT_PER_MINUTE,
    getBucketKey: req => {
      const email = String(typed(req) || '')
        .trim()
        .toLowerCase()
      // The email is client-supplied and unbounded before this limiter, so it
      // enters the key as a fixed-size digest: an oversized value cannot grow
      // the limiter's storage, and the same email still maps to one bucket.
      return email
        ? `profile_password_reset:${createHash('sha256').update(email).digest('hex')}`
        : `profile_password_reset_ip:${req.ip}`
    },
    onBackendUnavailable: 'process-memory',
  })
