import { createHash } from 'node:crypto'
import { rootLogger } from '../observability/logger.js'
import {
  fetchTeamsBotAccessToken,
  isTimeoutError,
  teamsBotConnectorHeaders,
} from './teamsBotConnectorClient.js'

const log = rootLogger.child({ module: 'teams-thread-author' })

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0'
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default'

const NOT_OURS_TTL_MS = 24 * 60 * 60 * 1000
const NOT_OURS_MAX_ENTRIES = 5000
const TOKEN_EXPIRY_MARGIN_MS = 60 * 1000
const TOKEN_MAX_ENTRIES = 1000

/**
 * A channel message with its cards and its HTML is well below this. The bound
 * keeps one wrong answer from being buffered whole.
 */
const GRAPH_MESSAGE_MAX_BYTES = 1024 * 1024

export type TeamsThreadAuthorResult =
  /** `unreadable`: Graph answered 403, so the app may not read this channel's messages. */
  | { ok: true; author: 'this_bot' | 'not_this_bot' | 'unreadable' }
  /** `error` is a short code; it carries no id, token or message text. */
  | { ok: false; error: string }

export interface TeamsThreadRootQuery {
  /** `<namespace>/<name>` of the CommunicationChannel. */
  channelRef: string
  /** The Microsoft 365 group id of the team. */
  teamGroupId: string
  channelId: string
  /** The id of the thread's first message. */
  rootId: string
}

export interface TeamsThreadAuthorReader {
  /** True while the thread is remembered as not started by this bot. */
  isRememberedAsNotOurs(
    q: Pick<TeamsThreadRootQuery, 'channelRef' | 'channelId' | 'rootId'>
  ): boolean
  /**
   * Reads who wrote the thread's first message. `deadlineAt` is epoch
   * milliseconds: the token request and the message read each get the time left,
   * and a call with no time left is not made. Never throws.
   */
  readTeamsThreadAuthor(
    q: TeamsThreadRootQuery & {
      appId: string
      tenantId: string
      appPassword: string
      deadlineAt: number
    }
  ): Promise<TeamsThreadAuthorResult>
}

/**
 * Entries that expire, at most `maxEntries` of them. Storing drops the expired
 * entries, then the oldest ones. Times are `performance.now()` milliseconds: a
 * wall clock that steps back would extend an entry's life.
 */
class ExpiringEntries<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>()

  constructor(private readonly maxEntries: number) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key)
    return entry && performance.now() < entry.expiresAt ? entry.value : undefined
  }

  set(key: string, value: V, expiresAt: number): void {
    const now = performance.now()
    this.entries.delete(key)
    for (const [oldKey, old] of this.entries) {
      if (old.expiresAt <= now) this.entries.delete(oldKey)
    }
    // A Map iterates in insertion order, so the first key is the oldest.
    for (const oldKey of this.entries.keys()) {
      if (this.entries.size < this.maxEntries) break
      this.entries.delete(oldKey)
    }
    this.entries.set(key, { value, expiresAt })
  }

  delete(key: string): void {
    this.entries.delete(key)
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** The body as text, or null once it exceeds the cap (the stream is cancelled). */
async function readCappedText(response: Response): Promise<string | null> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > GRAPH_MESSAGE_MAX_BYTES) {
      // The answer is already refused, so the cancel is not awaited (it can stay
      // pending past the deadline) and its failure changes nothing.
      void reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Whether a Graph chatMessage was posted by the app `appId`, or null when the
 * body is not a chatMessage. Graph sends `from: null` for a system message and
 * `from.application` only for a message an app posted.
 */
function isPostedByApp(text: string, appId: string): boolean | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // Not JSON: the caller reports the body as unreadable.
    return null
  }
  const message = recordValue(parsed)
  if (!message || message.from === undefined) return null
  const authorAppId = recordValue(recordValue(message.from)?.application)?.id
  return typeof authorAppId === 'string' && authorAppId.toLowerCase() === appId.toLowerCase()
}

/**
 * Answers whether a Teams channel thread was started by this bot, by reading
 * the thread's first message from Microsoft Graph with the channel app's own
 * credentials. Both memories belong to the returned instance:
 *
 * - threads that are not ours, for 24 h. A message's author never changes, and
 *   a missing message (404) counts as not ours;
 * - app tokens, until 60 s before they expire.
 *
 * An answer that is ours is not remembered here: the caller stores its own
 * participation. Overlapping calls are not joined.
 */
export function createTeamsThreadAuthorReader(): TeamsThreadAuthorReader {
  const notOurs = new ExpiringEntries<true>(NOT_OURS_MAX_ENTRIES)
  const tokens = new ExpiringEntries<string>(TOKEN_MAX_ENTRIES)

  function threadKey(q: Pick<TeamsThreadRootQuery, 'channelRef' | 'channelId' | 'rootId'>): string {
    return JSON.stringify([q.channelRef, q.channelId, q.rootId])
  }

  return {
    isRememberedAsNotOurs(q) {
      return notOurs.get(threadKey(q)) !== undefined
    },

    async readTeamsThreadAuthor(q) {
      const fail = (error: string, detail: Record<string, string> = {}) => {
        log.warn(
          { communicationChannelRef: q.channelRef, error, ...detail },
          'teams thread author read failed'
        )
        return { ok: false as const, error }
      }
      const failFromError = (err: unknown, networkError: string) =>
        isTimeoutError(err)
          ? fail('graph_timeout')
          : fail(networkError, { errorName: err instanceof Error ? err.name : typeof err })
      const notThisBot = () => {
        notOurs.set(threadKey(q), true, performance.now() + NOT_OURS_TTL_MS)
        return { ok: true as const, author: 'not_this_bot' as const }
      }
      // AbortSignal.timeout takes whole milliseconds.
      const timeLeft = () => Math.floor(q.deadlineAt - Date.now())

      // The password is part of the key, so a rotated one never reuses a token.
      const tokenKey = JSON.stringify([
        q.appId,
        q.tenantId,
        createHash('sha256').update(q.appPassword).digest('hex'),
      ])
      let accessToken = tokens.get(tokenKey)
      if (accessToken === undefined) {
        const timeoutMs = timeLeft()
        if (timeoutMs <= 0) return fail('graph_timeout')
        const requestedAt = performance.now()
        let token: Awaited<ReturnType<typeof fetchTeamsBotAccessToken>>
        try {
          token = await fetchTeamsBotAccessToken({
            appId: q.appId,
            tenantId: q.tenantId,
            appPassword: q.appPassword,
            scope: GRAPH_SCOPE,
            signal: AbortSignal.timeout(timeoutMs),
          })
        } catch (err) {
          return failFromError(err, 'graph_token_network_error')
        }
        if (!token.ok) {
          return token.error === 'timeout'
            ? fail('graph_timeout')
            : fail('graph_token_exchange_failed', { providerError: token.error })
        }
        accessToken = token.accessToken
        if (token.expiresInSeconds !== null) {
          const expiresAt = requestedAt + token.expiresInSeconds * 1000 - TOKEN_EXPIRY_MARGIN_MS
          if (performance.now() < expiresAt) tokens.set(tokenKey, accessToken, expiresAt)
        }
      }

      const timeoutMs = timeLeft()
      if (timeoutMs <= 0) return fail('graph_timeout')
      try {
        const response = await fetch(
          `${GRAPH_BASE}/teams/${encodeURIComponent(q.teamGroupId)}/channels/${encodeURIComponent(
            q.channelId
          )}/messages/${encodeURIComponent(q.rootId)}`,
          {
            method: 'GET',
            headers: teamsBotConnectorHeaders(accessToken),
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          }
        )
        if (!response.ok) {
          // Only the status is used. Cancelling the unread body frees the
          // connection. It is not awaited, because it can stay pending past the
          // deadline, and its failure does not change the answer.
          void response.body?.cancel().catch(() => undefined)
          if (response.status === 404) return notThisBot()
          if (response.status === 403) {
            log.warn(
              { communicationChannelRef: q.channelRef },
              'teams app may not read the messages of this channel; the thread is not followed'
            )
            return { ok: true, author: 'unreadable' }
          }
          // An overlapping call may have stored a newer token meanwhile.
          if (response.status === 401 && tokens.get(tokenKey) === accessToken) {
            tokens.delete(tokenKey)
          }
          return fail(`graph_http_${response.status}`)
        }
        const text = await readCappedText(response)
        const ours = text === null ? null : isPostedByApp(text, q.appId)
        if (ours === null) return fail('graph_invalid_body')
        return ours ? { ok: true, author: 'this_bot' } : notThisBot()
      } catch (err) {
        return failFromError(err, 'graph_network_error')
      }
    },
  }
}
