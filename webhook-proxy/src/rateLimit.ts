import type { IncomingMessage } from 'node:http'

type Bucket = { count: number; resetAt: number }

export type RateLimitDecision =
  | { allowed: true }
  /** `firstRefusal` is true once per address and window, so callers log once. */
  | { allowed: false; retryAfterSeconds: number; firstRefusal: boolean }

export interface RateLimiter {
  check: (address: string) => RateLimitDecision
  /** Number of addresses currently held in memory. */
  size: () => number
  stop: () => void
}

/**
 * Fixed window per address, in memory and per pod: the same algorithm as
 * `external-rest-api/src/middleware/rateLimit.ts`, without Express because this
 * service has no runtime dependencies.
 */
export function createRateLimiter(options: { windowMs: number; maxRequests: number }): RateLimiter {
  const { windowMs, maxRequests } = options
  const buckets = new Map<string, Bucket>()

  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [address, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(address)
    }
  }, windowMs)
  cleanup.unref()

  return {
    check(address) {
      const now = Date.now()
      let bucket = buckets.get(address)
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs }
        buckets.set(address, bucket)
      }
      bucket.count++
      if (bucket.count <= maxRequests) return { allowed: true }
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
        firstRefusal: bucket.count === maxRequests + 1,
      }
    },
    size: () => buckets.size,
    stop: () => clearInterval(cleanup),
  }
}

export type SlotDecision =
  | { acquired: true; release: () => void }
  /** `firstRefusal` is true once until the address has no request left in progress. */
  | { acquired: false; firstRefusal: boolean }

export interface ConcurrencyLimiter {
  acquire: (address: string) => SlotDecision
  /** Number of addresses with a request in progress. */
  size: () => number
}

/** Requests in progress per address, in memory and per pod. */
export function createConcurrencyLimiter(maxConcurrent: number): ConcurrencyLimiter {
  const active = new Map<string, { count: number; refused: boolean }>()

  return {
    acquire(address) {
      const entry = active.get(address) ?? { count: 0, refused: false }
      if (entry.count >= maxConcurrent) {
        const firstRefusal = !entry.refused
        entry.refused = true
        return { acquired: false, firstRefusal }
      }
      entry.count++
      active.set(address, entry)
      return {
        acquired: true,
        release: () => {
          entry.count--
          if (entry.count === 0) active.delete(address)
        },
      }
    },
    size: () => active.size,
  }
}

/**
 * Address the request is counted against. cloudflared is the only caller the
 * NetworkPolicy admits to the public port and it appends the real client to
 * `X-Forwarded-For`, so only the last entry is trusted; the ones before it come
 * from the sender.
 */
export function clientAddress(req: IncomingMessage): string {
  const header = req.headers['x-forwarded-for']
  const chain = Array.isArray(header) ? header.join(',') : header
  const last = chain?.split(',').pop()?.trim()
  return last || req.socket.remoteAddress || 'unknown'
}
