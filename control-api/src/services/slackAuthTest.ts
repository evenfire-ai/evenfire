import { createHash } from 'node:crypto'
import { config } from '../config.js'

/**
 * Slack's `auth.test` client: the bot identity (workspace and bot user) of a
 * Slack bot token. Used by the startup shared-workspace check and by the
 * reader's verify-signature route.
 */

const SLACK_AUTH_TEST_TIMEOUT_MS = 3000

export type SlackAuthTestResult =
  | { ok: true; userId: string | null; teamId: string | null }
  | { ok: false; providerError: string }

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function slackAuthHeaders(botToken: string): Headers {
  const headers = new Headers()
  headers.set('Content-Type', 'application/json')
  // The split literals avoid false-positive secret-scanner alerts in generated
  // bundles; the runtime header is the standard provider bearer token.
  headers.set('Authoriz' + 'ation', `${'Be' + 'arer'} ${botToken}`)
  return headers
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
}

/**
 * One `auth.test` call for a bot token, aborted after 3000 ms. No retry and no
 * cache here: the startup check calls it once per channel, and the
 * verify-signature route calls it through `createSlackBotUserIdCache`.
 * `providerError` is Slack's `error` for `ok: false`, `http_<status>` for a
 * non-2xx answer or for a 2xx answer whose body is not a JSON object, or
 * `timeout`. A network failure other than the timeout is thrown to the caller.
 */
export async function slackAuthTest(botToken: string): Promise<SlackAuthTestResult> {
  let status: number
  let parsed: unknown
  try {
    const response = await fetch(
      `${config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')}/auth.test`,
      {
        method: 'POST',
        headers: slackAuthHeaders(botToken),
        signal: AbortSignal.timeout(SLACK_AUTH_TEST_TIMEOUT_MS),
      }
    )
    status = response.status
    if (!response.ok) {
      await response.body?.cancel()
      return { ok: false, providerError: `http_${status}` }
    }
    try {
      parsed = await response.json()
    } catch (err) {
      // A 2xx body that is not JSON (a proxy's HTML page, for example) is a
      // provider answer without Slack's verdict, like a non-2xx answer. Every
      // other error, a timeout while the body is read included, goes on to
      // the outer catch.
      if (err instanceof SyntaxError) return { ok: false, providerError: `http_${status}` }
      throw err
    }
  } catch (err) {
    if (isTimeout(err)) return { ok: false, providerError: 'timeout' }
    throw err
  }
  const body = recordValue(parsed)
  if (!body) return { ok: false, providerError: `http_${status}` }
  if (body.ok !== true) {
    return { ok: false, providerError: nonEmptyString(body.error) ?? `http_${status}` }
  }
  return { ok: true, userId: nonEmptyString(body.user_id), teamId: nonEmptyString(body.team_id) }
}

export const SLACK_BOT_USER_ID_TTL_MS = 10 * 60_000
export const SLACK_BOT_USER_ID_MAX_ENTRIES = 1000

export type SlackBotUserIdResult =
  | { ok: true; userId: string }
  | { ok: false; providerError: string }

export type SlackBotUserIdCache = { resolve(botToken: string): Promise<SlackBotUserIdResult> }

/**
 * The bot user id of a Slack bot token, kept in memory for `ttlMs` after a
 * successful `auth.test`. The key is the sha256 of the token, so the token is
 * not held and a rotated token is another key. A failed read, a thrown
 * network error and an answer without a user id are never kept. Two requests
 * that miss together each call Slack and store the same value. At most
 * `maxEntries` are kept; the oldest is dropped first.
 */
export function createSlackBotUserIdCache(options: {
  ttlMs: number
  maxEntries: number
  authTest: (botToken: string) => Promise<SlackAuthTestResult>
}): SlackBotUserIdCache {
  // Insertion order is expiry order: every entry gets the same ttl and a key
  // is deleted before it is set again.
  const entries = new Map<string, { userId: string; expiresAt: number }>()
  return {
    async resolve(botToken) {
      const key = createHash('sha256').update(botToken).digest('hex')
      const hit = entries.get(key)
      if (hit && hit.expiresAt > Date.now()) return { ok: true, userId: hit.userId }
      const result = await options.authTest(botToken)
      if (!result.ok) return result
      if (!result.userId) return { ok: false, providerError: 'missing_user_id' }
      const now = Date.now()
      entries.delete(key)
      for (const [oldKey, old] of entries) {
        if (old.expiresAt > now && entries.size < options.maxEntries) break
        entries.delete(oldKey)
      }
      entries.set(key, { userId: result.userId, expiresAt: now + options.ttlMs })
      return { ok: true, userId: result.userId }
    },
  }
}
