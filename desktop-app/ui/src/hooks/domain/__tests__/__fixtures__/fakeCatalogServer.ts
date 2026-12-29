import {
  type HideRejectionCode,
  type SessionCatalogDbRow,
  buildHideBatchResponse,
  buildSessionCatalogPage,
  decodeSessionCatalogCursor,
  isValidHiddenItem,
  parseSessionCatalogPage,
} from '@clerum/session-catalog-contract'
import { CATALOG_USER_ID, serverOrder } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { AuthClient } from '../../../../../../src/authClient'
import { sameChatDeletionIdentity } from '../../../../../../src/chatStore'
import {
  type PreparedHideBatch,
  mapHideBatchResponse,
  prepareHideBatch,
} from '../../../../../../src/sessionCatalogHideBatch'
import type {
  CatalogHideItem,
  CatalogHideResult,
  CatalogSessionsPage,
  CatalogSessionsQuery,
  ChatAuthorityScope,
} from '../../../../../../src/types'
import { wrapLikeElectronIpc } from './ipcErrors'

/**
 * A stateful session catalog behind `window.clerum.catalog.listSessions`.
 *
 * Pages are encoded by the contract's own producer (`buildSessionCatalogPage`)
 * and parsed the way main parses them (`parseSessionCatalogPage`); only the
 * keyset query that picks the rows is modelled here. Failures are what the
 * real main-process client throws for an HTTP response, wrapped as Electron
 * wraps a rejected `ipcRenderer.invoke`.
 */

export interface CatalogCall {
  query: CatalogSessionsQuery
  /** Wall clock when the request left. */
  at: number
  /** Resolves or rejects this call now, with the catalog as it is at that moment. */
  release: () => void
  /** Answers with the catalog as it was when the request left (a slow server). */
  releaseAsSent: () => void
  /** Rejects this call now with `error`. */
  fail: (error: Error) => void
  settled: boolean
}

export interface HideCall {
  scope: ChatAuthorityScope
  items: CatalogHideItem[]
  /** Wall clock when the request left. */
  at: number
  /** Answers now, with the server as it is at that moment. */
  release: () => void
  settled: boolean
}

const ms = (value: Date | number) => (typeof value === 'number' ? value : value.getTime())

export function createFakeCatalogServer() {
  let rows: SessionCatalogDbRow[] = []
  let hold = false
  let ignoreCursor = false
  const failures: Error[] = []
  const calls: CatalogCall[] = []
  // The hide endpoint: the user's hidden keys (one catalog per user, whatever
  // the team), their cap, and the POSTs that reached it.
  const hidden = new Set<string>()
  let hiddenLimit = Number.POSITIVE_INFINITY
  let holdHide = false
  const hideFailures: Error[] = []
  const hideCalls: HideCall[] = []

  const answer = (query: CatalogSessionsQuery): CatalogSessionsPage => {
    const limit = query.limit ?? 50
    const scopeQuery = { userId: CATALOG_USER_ID, teamId: null, agent: query.agent ?? null }
    let rest = rows.filter(row => !query.agent || row.hostRef === query.agent).sort(serverOrder)
    if (query.cursor && !ignoreCursor) {
      const position = decodeSessionCatalogCursor(query.cursor, scopeQuery)
      if (!position.ok) throw new Error('fake catalog: a cursor the server never issued')
      rest = rest.filter(row => {
        const t = ms(row.lastActivityAt)
        return (
          t < position.t ||
          (t === position.t &&
            (row.hostRef > position.h || (row.hostRef === position.h && row.chatId > position.c)))
        )
      })
    }
    const parsed = parseSessionCatalogPage(
      buildSessionCatalogPage(rest.slice(0, limit + 1), { ...scopeQuery, limit })
    )
    if (!parsed.ok) throw new Error(`fake catalog: page did not parse (${parsed.reason})`)
    return parsed.nextCursor === undefined
      ? { items: parsed.items }
      : { items: parsed.items, nextCursor: parsed.nextCursor }
  }

  const listSessions = (query: CatalogSessionsQuery = {}): Promise<CatalogSessionsPage> =>
    new Promise((resolve, reject) => {
      const scripted = failures.shift()
      const rowsAtSend = rows
      const call: CatalogCall = {
        query,
        at: Date.now(),
        settled: false,
        release: () => {
          if (call.settled) return
          call.settled = true
          if (scripted) reject(scripted)
          else resolve(answer(query))
        },
        releaseAsSent: () => {
          if (call.settled) return
          call.settled = true
          const current = rows
          rows = rowsAtSend
          try {
            if (scripted) reject(scripted)
            else resolve(answer(query))
          } finally {
            rows = current
          }
        },
        fail: error => {
          if (call.settled) return
          call.settled = true
          reject(error)
        },
      }
      calls.push(call)
      if (!hold) call.release()
    })

  /**
   * The POST's answer as control-api builds it, so `hidden + rejected.length`
   * always equals the items sent: main refuses any other answer. The route
   * (`sessionCatalog.routes.ts`, hide POST) would reject an invalid item as
   * `invalid_item`, but main's `prepareHideBatch` rejects those itself and
   * never sends them, so one reaching this server is a broken seam, not an
   * answer. The rest go to `hideSessionCatalogItems` (`readService.ts`). There
   * a key already hidden or repeated in the batch takes no room and counts as
   * hidden; a new key fits while the user is under the cap, and every item
   * whose key did not fit is `hidden_limit`.
   */
  const answerHide = (items: CatalogHideItem[]): unknown => {
    const rejected: Array<{ index: number; code: HideRejectionCode }> = []
    const valid: Array<{ index: number; key: string }> = []
    items.forEach((item, index) => {
      if (!isValidHiddenItem(item)) {
        throw new Error(`main sent an invalid hide item at ${index}`)
      }
      valid.push({ index, key: `${item.agent}:${item.chatId}` })
    })
    let room = hiddenLimit - hidden.size
    for (const { key } of valid) {
      if (hidden.has(key) || room <= 0) continue
      hidden.add(key)
      room -= 1
    }
    let count = 0
    for (const { index, key } of valid) {
      if (hidden.has(key)) count += 1
      else rejected.push({ index, code: 'hidden_limit' })
    }
    rejected.sort((left, right) => left.index - right.index)
    rows = rows.filter(row => !hidden.has(`${row.hostRef}:${row.chatId}`))
    return buildHideBatchResponse({ hidden: count, rejected })
  }

  /**
   * `catalog:hideSessions` as main answers it: main's own guard (identity),
   * batch preparation (`prepareHideBatch`) and response mapping
   * (`mapHideBatchResponse`), around a POST this server answers.
   */
  const hideSessions = (
    boundScope: ChatAuthorityScope | null,
    scope: ChatAuthorityScope,
    items: readonly unknown[]
  ): Promise<CatalogHideResult> => {
    if (!boundScope || !sameChatDeletionIdentity(scope, boundScope)) {
      return Promise.resolve({ status: 'scope_changed' })
    }
    let prepared: PreparedHideBatch
    try {
      prepared = prepareHideBatch(items)
    } catch (error) {
      return Promise.reject(error)
    }
    if (prepared.sent.length === 0) {
      return Promise.resolve({ status: 'ok', hidden: 0, rejected: prepared.rejected })
    }
    return new Promise((resolve, reject) => {
      const call: HideCall = {
        scope,
        items: prepared.sent,
        at: Date.now(),
        settled: false,
        release: () => {
          if (call.settled) return
          call.settled = true
          const scripted = hideFailures.shift()
          if (scripted) {
            reject(scripted)
            return
          }
          try {
            resolve(mapHideBatchResponse(answerHide(prepared.sent), prepared))
          } catch (error) {
            reject(error)
          }
        },
      }
      hideCalls.push(call)
      if (!holdHide) call.release()
    })
  }

  return {
    listSessions,
    hideSessions,
    hideCalls,
    /** Keys the user has hidden, as `${agent}:${chatId}`. */
    hiddenKeys: (): string[] => [...hidden],
    setHiddenLimit: (limit: number) => {
      hiddenLimit = limit
    },
    /** New hides wait for `release()`. */
    holdHides: (value: boolean) => {
      holdHide = value
    },
    /** The next hides fail with these errors, in order. */
    failNextHides: (...errors: Error[]) => {
      hideFailures.push(...errors)
    },
    pendingHides: () => hideCalls.filter(call => !call.settled),
    calls,
    /** The catalog as it is now (a copy). */
    rows: (): SessionCatalogDbRow[] => [...rows],
    setRows: (next: SessionCatalogDbRow[]) => {
      rows = [...next]
    },
    addRows: (more: SessionCatalogDbRow[]) => {
      rows = [...rows, ...more]
    },
    hideWhere: (predicate: (row: SessionCatalogDbRow) => boolean) => {
      rows = rows.filter(row => !predicate(row))
    },
    /** New calls wait for `release()`; calls already answered are unaffected. */
    holdCalls: (value: boolean) => {
      hold = value
    },
    /** The next calls fail with these errors, in order. */
    failNext: (...errors: Error[]) => {
      failures.push(...errors)
    },
    /** A server bug: tails get the first page again, so the cursor never advances. */
    ignoreCursors: (value: boolean) => {
      ignoreCursor = value
    },
    pending: () => calls.filter(call => !call.settled),
  }
}

export type FakeCatalogServer = ReturnType<typeof createFakeCatalogServer>

/** The rejection the renderer sees when external-rest-api answers `response`. */
export async function catalogRejection(response: Response): Promise<Error> {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => response.clone()) as typeof fetch
  try {
    await new AuthClient().listMySessions('fixture-session-token', { limit: 50 })
  } catch (error) {
    if (!(error instanceof Error)) throw new Error(`producer threw a non-Error: ${String(error)}`)
    return wrapLikeElectronIpc('catalog:listSessions', error)
  } finally {
    globalThis.fetch = originalFetch
  }
  throw new Error(`producer resolved for HTTP ${response.status}; expected a rejection`)
}

export function rateLimited(retryAfter?: string): Promise<Error> {
  return catalogRejection(
    new Response(JSON.stringify({ error: 'Too Many Requests' }), {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'content-type': 'application/json',
        ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
      },
    })
  )
}

export function serverError(status = 502): Promise<Error> {
  return catalogRejection(new Response('upstream failed', { status, statusText: 'Bad Gateway' }))
}

export function invalidCursor(): Promise<Error> {
  return catalogRejection(
    new Response(JSON.stringify({ error: 'invalid_cursor' }), {
      status: 400,
      statusText: 'Bad Request',
      headers: { 'content-type': 'application/json' },
    })
  )
}

/** The rejection the renderer sees when the hide POST answers `response`. */
export async function hideRejection(response: Response): Promise<Error> {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => response.clone()) as typeof fetch
  try {
    await new AuthClient().hideMySessions('fixture-session-token', [
      { agent: 'agent-a', chatId: 'chat-a' },
    ])
  } catch (error) {
    if (!(error instanceof Error)) throw new Error(`producer threw a non-Error: ${String(error)}`)
    return wrapLikeElectronIpc('catalog:hideSessions', error)
  } finally {
    globalThis.fetch = originalFetch
  }
  throw new Error(`producer resolved for HTTP ${response.status}; expected a rejection`)
}

export function hideRateLimited(retryAfter?: string): Promise<Error> {
  return hideRejection(
    new Response(JSON.stringify({ error: 'Too Many Requests' }), {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'content-type': 'application/json',
        ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
      },
    })
  )
}

export function hideServerError(status = 502): Promise<Error> {
  return hideRejection(new Response('upstream failed', { status, statusText: 'Bad Gateway' }))
}

export function hideBadRequest(): Promise<Error> {
  return hideRejection(
    new Response(JSON.stringify({ error: 'invalid_body' }), {
      status: 400,
      statusText: 'Bad Request',
      headers: { 'content-type': 'application/json' },
    })
  )
}
