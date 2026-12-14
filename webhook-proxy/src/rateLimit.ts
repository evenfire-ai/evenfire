import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { isIPv6 } from 'node:net'

type TargetCount = { count: number; refused: boolean }
type AddressWindow = {
  count: number
  resetAt: number
  refused: boolean
  targets: Map<string, TargetCount>
}

export type RateLimitDecision =
  | { allowed: true }
  /**
   * `firstRefusal` is true once per address and window for `limit: 'address'`, and once
   * per target of an address and window for `limit: 'target'`, so callers log once.
   */
  | {
      allowed: false
      limit: 'address' | 'target'
      retryAfterSeconds: number
      firstRefusal: boolean
    }

export interface RateLimiter {
  check: (address: string, target: string) => RateLimitDecision
  stop: () => void
}

/**
 * Fixed one-minute window per address, in memory and per pod, with two levels:
 * `maxPerAddress` requests across all targets of the address, and `maxPerTarget`
 * requests to one target. The targets of an address end with its window.
 *
 * Only allowed requests are counted. A request refused by the address total creates
 * no target entry, so an address holds at most `maxPerAddress` targets whatever ids
 * it sends; a request refused for its target does not spend the address total, so one
 * busy target cannot use up the total of its siblings. Targets are stored as SHA-256
 * digests, so a long id does not make a long key.
 */
export function createRateLimiter(options: {
  windowMs: number
  maxPerAddress: number
  maxPerTarget: number
}): RateLimiter {
  const { windowMs, maxPerAddress, maxPerTarget } = options
  const windows = new Map<string, AddressWindow>()

  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [address, window] of windows) {
      if (window.resetAt <= now) windows.delete(address)
    }
  }, windowMs)
  cleanup.unref()

  return {
    check(address, target) {
      const now = Date.now()
      let window = windows.get(address)
      if (!window || window.resetAt <= now) {
        window = { count: 0, resetAt: now + windowMs, refused: false, targets: new Map() }
        windows.set(address, window)
      }
      const retryAfterSeconds = Math.max(1, Math.ceil((window.resetAt - now) / 1000))
      if (window.count >= maxPerAddress) {
        const firstRefusal = !window.refused
        window.refused = true
        return { allowed: false, limit: 'address', retryAfterSeconds, firstRefusal }
      }
      const key = createHash('sha256').update(target).digest('base64url')
      const counted = window.targets.get(key)
      if (counted && counted.count >= maxPerTarget) {
        const firstRefusal = !counted.refused
        counted.refused = true
        return { allowed: false, limit: 'target', retryAfterSeconds, firstRefusal }
      }
      if (counted) counted.count++
      else window.targets.set(key, { count: 1, refused: false })
      window.count++
      return { allowed: true }
    },
    stop: () => clearInterval(cleanup),
  }
}

export type SlotDecision =
  | { acquired: true; release: () => void }
  /** `firstRefusal` is true once until the address has no request left in progress. */
  | { acquired: false; firstRefusal: boolean }

export interface ConcurrencyLimiter {
  acquire: (address: string) => SlotDecision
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
