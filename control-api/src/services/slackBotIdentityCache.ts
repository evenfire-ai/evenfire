import { createHash } from 'node:crypto'

/**
 * The Slack bot user id the verify-signature route read with `auth.test`,
 * kept per bot token for a bounded time so a warm request does not call Slack.
 *
 * The key is the SHA-256 hex of the bot token; the token itself is never
 * stored. The route reads the token from the target's Secret on every request,
 * so a rotated token is a new key. Only a successful read with a user id is
 * stored; a failed read is never cached.
 *
 * Bounds (chosen, not derived): an entry lives five minutes, which bounds how
 * long a revoked but still stored token keeps its identity, and the cache holds
 * at most 256 entries (one per distinct stored bot token). An insert first
 * drops expired entries; if the cache is still full, it drops the oldest
 * inserted entry. Concurrent cold requests for one token each call Slack.
 */

const SLACK_BOT_IDENTITY_TTL_MS = 5 * 60 * 1000
const SLACK_BOT_IDENTITY_MAX_ENTRIES = 256

type Entry = { userId: string; expiresAt: number }

export type SlackBotIdentityCache = {
  /** The cached user id for `botToken`, or null when absent or expired. */
  get(botToken: string): string | null
  /** Store the user id `auth.test` returned for `botToken`. */
  set(botToken: string, userId: string): void
}

function tokenKey(botToken: string): string {
  return createHash('sha256').update(botToken, 'utf8').digest('hex')
}

export function createSlackBotIdentityCache(): SlackBotIdentityCache {
  const entries = new Map<string, Entry>()

  function pruneExpired(now: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key)
    }
  }

  return {
    get(botToken) {
      const key = tokenKey(botToken)
      const entry = entries.get(key)
      if (!entry) return null
      if (entry.expiresAt <= Date.now()) {
        entries.delete(key)
        return null
      }
      return entry.userId
    },
    set(botToken, userId) {
      const now = Date.now()
      const key = tokenKey(botToken)
      // Re-inserting moves the key to the newest position of the Map's
      // insertion order, which is the eviction order.
      entries.delete(key)
      pruneExpired(now)
      if (entries.size >= SLACK_BOT_IDENTITY_MAX_ENTRIES) {
        const oldest = entries.keys().next()
        if (!oldest.done) entries.delete(oldest.value)
      }
      entries.set(key, { userId, expiresAt: now + SLACK_BOT_IDENTITY_TTL_MS })
    },
  }
}
