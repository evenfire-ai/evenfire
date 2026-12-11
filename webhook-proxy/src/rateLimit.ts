import type { IncomingMessage } from 'node:http'
import { isIPv6 } from 'node:net'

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
 * Address the request is counted against. The Cloudflare tunnel is the only caller
 * the NetworkPolicy admits to the public port and it delivers the real client as the
 * last `X-Forwarded-For` entry, so only that entry is trusted; the ones before it
 * come from the sender. An IPv6 client is counted by its network, see `addressKey`.
 */
export function clientAddress(req: IncomingMessage): string {
  const header = req.headers['x-forwarded-for']
  const chain = Array.isArray(header) ? header.join(',') : header
  const last = chain?.split(',').pop()?.trim()
  return addressKey(last || req.socket.remoteAddress || 'unknown')
}

/**
 * One IPv6 client holds a whole network, so IPv6 addresses are grouped by /56, the
 * default of express-rate-limit's `ipKeyGenerator`, which the public limits of
 * control-api use. An IPv4-mapped address becomes the IPv4 address it carries.
 * Anything else is returned as it is.
 */
function addressKey(address: string): string {
  if (!isIPv6(address)) return address
  // The URL parser writes every spelling of an address the same way; it takes no zone id.
  const canonical = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1)
  const [left, right] = canonical
    .split('::')
    .map(part => (part ? part.split(':').map(group => parseInt(group, 16)) : []))
  const groups = right
    ? [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
    : left
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.')
  }
  const network = [groups[0], groups[1], groups[2], groups[3] & 0xff00]
  return `${network.map(group => group.toString(16)).join(':')}::/56`
}
