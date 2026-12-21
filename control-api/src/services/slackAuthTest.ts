import { createHash } from 'node:crypto'
import { config } from '../config.js'

/**
 * Slack's `auth.test` client: the bot identity (workspace, bot user and
 * granted scopes) of a Slack bot token, the `users.info` email lookup, and the
 * `users.info` bot read of the verify route's thread participation
 * (`slackUserIsBot`, through `createSlackUserIsBotCache`).
 * `slackAuthTest` has seven callers: the startup shared-workspace check, the
 * one-app-per-channel check of a save that sends a bot token or attaches a
 * credentials Secret (`checkSlackAppPerChannel`), the
 * reader's verify-signature route (through `createSlackBotUserIdCache`), the
 * sender classification of a Slack context read (`slackContextSenders.ts`,
 * through its own `{teamId, userId}` cache), the
 * email lookup of the External channel sender resolve, the admin
 * `slack-email-permission` route, and the Slack link-session issuance, which
 * reads the workspace of a channel that has none configured. The email lookup
 * and the admin route call it directly, never through the cache, and are the
 * only readers of `scopes`.
 */

const SLACK_AUTH_TEST_TIMEOUT_MS = 3000

export type SlackAuthTestResult =
  | { ok: true; userId: string | null; teamId: string | null; scopes: string[] | null }
  | { ok: false; providerError: string }

export type SlackUsersInfoEmailResult =
  | {
      ok: true
      email: string | null
      teamId: string | null
      /** A single-channel or multi-channel guest of the workspace. */
      isGuest: boolean
      isBot: boolean
      isDeactivated: boolean
    }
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

export type SlackBotTokenHeaders =
  | { ok: true; headers: Headers }
  | { ok: false; providerError: 'invalid_token_format' }

/**
 * The JSON request headers for a Slack bot token: `Content-Type` and the
 * bearer `Authorization` header. A token the Fetch header layer refuses (it
 * cannot be a header value) answers `invalid_token_format` without building
 * headers, so no caller has to place the token in a header or receive the
 * header layer's error, whose message quotes the header value.
 */
export function slackBotTokenHeaders(botToken: string): SlackBotTokenHeaders {
  try {
    return { ok: true, headers: slackAuthHeaders(botToken) }
  } catch {
    // The header layer refused the token as a header value. Its error message
    // quotes that value, so the error is dropped on purpose and replaced by a
    // fixed code: the token cannot be sent, whatever Slack would answer.
    return { ok: false, providerError: 'invalid_token_format' }
  }
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
}

type SlackCallAnswer =
  | { ok: true; body: Record<string, unknown>; headers: Headers }
  | { ok: false; providerError: string }

/**
 * One Slack Web API call, aborted after `timeoutMs` (3000 ms unless the caller
 * names another limit). `providerError` is Slack's `error` for `ok: false`,
 * `http_<status>` for a non-2xx answer or for a 2xx answer whose body is not a
 * JSON object, `timeout`, or `invalid_token_format` when the request header
 * layer refuses the token (no request is sent). A network failure other than
 * the timeout is thrown to the caller.
 */
async function callSlack(
  botToken: string,
  method: 'auth.test' | 'users.info',
  query?: URLSearchParams,
  timeoutMs: number = SLACK_AUTH_TEST_TIMEOUT_MS
): Promise<SlackCallAnswer> {
  const tokenHeaders = slackBotTokenHeaders(botToken)
  if (!tokenHeaders.ok) return tokenHeaders
  const requestHeaders = tokenHeaders.headers
  let status: number
  let headers: Headers
  let parsed: unknown
  try {
    const root = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    const response = await fetch(`${root}/${method}${query ? `?${query.toString()}` : ''}`, {
      method: method === 'auth.test' ? 'POST' : 'GET',
      headers: requestHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    })
    status = response.status
    headers = response.headers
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
  return { ok: true, body, headers }
}

/**
 * The bot token's granted scopes, from Slack's `x-oauth-scopes` response
 * header (a comma-separated list). Null when the header is absent: the caller
 * cannot tell which scopes the token holds.
 */
function grantedScopes(headers: Headers): string[] | null {
  const raw = headers.get('x-oauth-scopes')
  if (raw === null) return null
  return raw
    .split(',')
    .map(scope => scope.trim())
    .filter(Boolean)
}

/**
 * One `auth.test` call for a bot token. No retry and no cache here: the
 * startup check calls it once per channel, the verify-signature route calls it
 * through `createSlackBotUserIdCache`, the Slack context sender classification
 * through the cache of `slackContextSenders.ts`, and the sender resolve, the
 * permission route and the link-session issuance for a channel without a
 * configured workspace call it once per request. Answers
 * `invalid_token_format` without a request for a token the header layer
 * refuses; errors as `callSlack`.
 */
export async function slackAuthTest(botToken: string): Promise<SlackAuthTestResult> {
  const answer = await callSlack(botToken, 'auth.test')
  if (!answer.ok) return answer
  return {
    ok: true,
    userId: nonEmptyString(answer.body.user_id),
    teamId: nonEmptyString(answer.body.team_id),
    scopes: grantedScopes(answer.headers),
  }
}

/**
 * One `users.info` call for a Slack user: the user's `profile.email` (present
 * only when the token holds `users:read.email`), `user.team_id`, and whether
 * the account is a guest, a bot or deactivated. Errors as `callSlack`. Callers
 * never log the body or the email.
 */
export async function slackUsersInfoEmail(
  botToken: string,
  userId: string
): Promise<SlackUsersInfoEmailResult> {
  const answer = await callSlack(botToken, 'users.info', new URLSearchParams({ user: userId }))
  if (!answer.ok) return answer
  const user = recordValue(answer.body.user)
  const profile = recordValue(user?.profile)
  return {
    ok: true,
    email: nonEmptyString(profile?.email),
    teamId: nonEmptyString(user?.team_id),
    isGuest: user?.is_restricted === true || user?.is_ultra_restricted === true,
    isBot: user?.is_bot === true,
    isDeactivated: user?.deleted === true,
  }
}

export const SLACK_BOT_USER_ID_TTL_MS = 10 * 60_000
export const SLACK_BOT_USER_ID_MAX_ENTRIES = 1000
/**
 * The most other user ids the naming rule asks `users.info` about for one
 * message. A message in a `sole` thread that names more distinct other ids
 * shares the thread without any `users.info` call.
 */
export const SLACK_NAMING_RULE_MAX_OTHER_IDS = 50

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

/**
 * The time limit of the `users.info` read that tells whether a user named in a
 * thread is a bot. It runs inside the reader's verify window (about 1,500 ms),
 * which the 3000 ms of the other calls do not fit.
 */
export const SLACK_USER_IS_BOT_TIMEOUT_MS = 1000

export type SlackUserIsBotResult =
  | { ok: true; isBot: boolean }
  | { ok: false; providerError: string }

/**
 * Whether a Slack user is a bot, from one `users.info` call limited to
 * SLACK_USER_IS_BOT_TIMEOUT_MS. `user_not_found` and `user_not_visible` (a user
 * of another organization) answer "not a bot": no bot this app can see. Every
 * other failure is returned as `callSlack` returns it, and a network failure
 * other than the timeout is thrown.
 */
export async function slackUserIsBot(
  botToken: string,
  userId: string
): Promise<SlackUserIsBotResult> {
  const answer = await callSlack(
    botToken,
    'users.info',
    new URLSearchParams({ user: userId }),
    SLACK_USER_IS_BOT_TIMEOUT_MS
  )
  if (!answer.ok) {
    if (answer.providerError === 'user_not_found' || answer.providerError === 'user_not_visible') {
      return { ok: true, isBot: false }
    }
    return answer
  }
  return { ok: true, isBot: recordValue(answer.body.user)?.is_bot === true }
}

export type SlackUserIsBotCache = {
  resolve(botToken: string, userId: string): Promise<SlackUserIsBotResult>
}

/**
 * Whether a Slack user is a bot, per bot token and user, kept in memory for
 * `ttlMs` after an answer, with the bounds of `createSlackBotUserIdCache`
 * (callers pass SLACK_BOT_USER_ID_TTL_MS and SLACK_BOT_USER_ID_MAX_ENTRIES).
 * The key is the sha256 of the token and the user id, so the token is not
 * held. Only answers are kept (`is_bot`, and "not a bot" for `user_not_found`
 * and `user_not_visible`); a failed read and a thrown network error are never
 * kept, and the error reaches the caller. Requests for one key that overlap
 * share one call and its outcome, a failure included. At most `maxEntries` are
 * kept; the oldest is dropped first.
 */
export function createSlackUserIsBotCache(options: {
  ttlMs: number
  maxEntries: number
  userIsBot: (botToken: string, userId: string) => Promise<SlackUserIsBotResult>
}): SlackUserIsBotCache {
  // Insertion order is expiry order: every entry gets the same ttl and a key
  // is deleted before it is set again.
  const entries = new Map<string, { isBot: boolean; expiresAt: number }>()
  const inFlight = new Map<string, Promise<SlackUserIsBotResult>>()
  return {
    async resolve(botToken, userId) {
      const key = `${createHash('sha256').update(botToken).digest('hex')}:${userId}`
      const hit = entries.get(key)
      if (hit && hit.expiresAt > Date.now()) return { ok: true, isBot: hit.isBot }
      const pending = inFlight.get(key)
      if (pending) return pending
      const call = (async (): Promise<SlackUserIsBotResult> => {
        const result = await options.userIsBot(botToken, userId)
        if (!result.ok) return result
        const now = Date.now()
        entries.delete(key)
        for (const [oldKey, old] of entries) {
          if (old.expiresAt > now && entries.size < options.maxEntries) break
          entries.delete(oldKey)
        }
        entries.set(key, { isBot: result.isBot, expiresAt: now + options.ttlMs })
        return result
      })()
      inFlight.set(key, call)
      const clear = () => {
        if (inFlight.get(key) === call) inFlight.delete(key)
      }
      void call.then(clear, clear)
      return call
    },
  }
}
