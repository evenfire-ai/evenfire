import {
  type SessionCatalogDbRow,
  buildSessionCatalogPage,
  decodeSessionCatalogCursor,
  parseSessionCatalogPage,
} from '@clerum/session-catalog-contract'
import { CATALOG_USER_ID, serverOrder } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { AuthClient } from '../../../../../../src/authClient'
import type { CatalogSessionsPage, CatalogSessionsQuery } from '../../../../../../src/types'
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

const ms = (value: Date | number) => (typeof value === 'number' ? value : value.getTime())

export function createFakeCatalogServer() {
  let rows: SessionCatalogDbRow[] = []
  let hold = false
  let ignoreCursor = false
  const failures: Error[] = []
  const calls: CatalogCall[] = []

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

  return {
    listSessions,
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
