import {
  type PendingConnectV1,
  type SessionCatalogDbRow,
  buildSessionCatalogPage,
  decodeSessionCatalogCursor,
  serializeCatalogRow,
  validateCatalogRow,
} from '@clerum/session-catalog-contract'
import type { CatalogFeedPage, CatalogFeedRow } from '@lib/catalogFeedMerge.types'
import { compareText } from '@lib/compareText'

/**
 * Catalog pages for the feed merge tests, encoded by the contract's own
 * producer (`buildSessionCatalogPage`, which control-api answers with). The
 * model server below only reimplements the keyset query that picks the rows.
 *
 * It compares host and chat ids by UTF-16 code unit, while PostgreSQL orders
 * and compares them with the database's default collation. Membership is the
 * same either way; rows with the same millisecond may tie-break differently.
 */

export const CATALOG_USER_ID = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
const QUERY = { userId: CATALOG_USER_ID, teamId: null, agent: null }

export function dbRow(
  hostRef: string,
  chatId: string,
  lastActivityAt: number,
  overrides: Partial<SessionCatalogDbRow> = {}
): SessionCatalogDbRow {
  return {
    hostRef,
    chatId,
    title: `${hostRef} ${chatId}`,
    lastActivityAt,
    turnCount: 1,
    messageCount: 2,
    state: 'idle',
    activeTaskId: null,
    pendingApproval: false,
    ...overrides,
  }
}

/**
 * The catalog row a host's outbox lands for a session suspended on an
 * approval. It crosses the contract boundary the ingest uses
 * (`serializeCatalogRow` → `validateCatalogRow`), so a `pendingConnect` the
 * contract would drop (invalid pair, or no pending approval) is dropped here
 * too. The host's own projection lives in mcp-host and cannot be imported.
 */
export function suspendedHostRow(
  hostRef: string,
  chatId: string,
  lastActivityAt: number,
  session: { activeTaskId: string; pendingConnect?: PendingConnectV1 | null }
): SessionCatalogDbRow {
  const parsed = validateCatalogRow(
    serializeCatalogRow(
      {
        userId: CATALOG_USER_ID,
        hostRef,
        chatId,
        title: `${hostRef} ${chatId}`,
        startedAtMs: lastActivityAt - 60_000,
        lastActivityAtMs: lastActivityAt,
        turnCount: 1,
        messageCount: 2,
        state: 'awaiting_approval',
        activeTaskId: session.activeTaskId,
        pendingApproval: true,
        pendingConnect: session.pendingConnect ?? null,
      },
      1
    )
  )
  if (!parsed.ok) throw new Error(`catalog row did not validate (${parsed.reason})`)
  const event = parsed.event
  return {
    hostRef: event.hostRef,
    chatId: event.chatId,
    title: event.title,
    lastActivityAt: event.lastActivityAtMs,
    turnCount: event.turnCount,
    messageCount: event.messageCount,
    state: event.state,
    activeTaskId: event.activeTaskId,
    pendingApproval: event.pendingApproval,
    pendingConnect: event.pendingConnect,
  }
}

/**
 * The catalog row of a session the host created without taking a turn (a model
 * picked for a chat whose first send never reached it): no messages, no turns.
 * It crosses the ingest contract like `suspendedHostRow`.
 */
export function sessionWithoutTurnRow(
  hostRef: string,
  chatId: string,
  lastActivityAt: number
): SessionCatalogDbRow {
  const parsed = validateCatalogRow(
    serializeCatalogRow(
      {
        userId: CATALOG_USER_ID,
        hostRef,
        chatId,
        title: null,
        startedAtMs: lastActivityAt,
        lastActivityAtMs: lastActivityAt,
        turnCount: 0,
        messageCount: 0,
        state: 'idle',
        activeTaskId: null,
        pendingApproval: false,
        pendingConnect: null,
      },
      1
    )
  )
  if (!parsed.ok) throw new Error(`catalog row did not validate (${parsed.reason})`)
  const event = parsed.event
  return {
    hostRef: event.hostRef,
    chatId: event.chatId,
    title: event.title,
    lastActivityAt: event.lastActivityAtMs,
    turnCount: event.turnCount,
    messageCount: event.messageCount,
    state: event.state,
    activeTaskId: event.activeTaskId,
    pendingApproval: event.pendingApproval,
  }
}

const ms = (value: Date | number) => (typeof value === 'number' ? value : value.getTime())

/** The catalog's order: newest first, then host and chat id ascending. */
export function serverOrder(a: SessionCatalogDbRow, b: SessionCatalogDbRow): number {
  return (
    ms(b.lastActivityAt) - ms(a.lastActivityAt) ||
    compareText(a.hostRef, b.hostRef) ||
    compareText(a.chatId, b.chatId)
  )
}

/** Every row as one page, in the order given (the producer does not sort). */
export function pageOf(rows: readonly SessionCatalogDbRow[]): CatalogFeedPage {
  if (rows.length === 0) return { items: [] }
  return buildSessionCatalogPage([...rows], { ...QUERY, limit: rows.length })
}

/** One page of `catalog` after `cursor`, as the server's keyset query picks it. */
export function servePage(
  catalog: readonly SessionCatalogDbRow[],
  cursor: string | null,
  limit: number
): CatalogFeedPage {
  const ordered = [...catalog].sort(serverOrder)
  let rest = ordered
  if (cursor !== null) {
    const position = decodeSessionCatalogCursor(cursor, QUERY)
    if (!position.ok) throw new Error('model server: invalid cursor')
    rest = ordered.filter(row => {
      const t = ms(row.lastActivityAt)
      return (
        t < position.t ||
        (t === position.t &&
          (row.hostRef > position.h || (row.hostRef === position.h && row.chatId > position.c)))
      )
    })
  }
  return buildSessionCatalogPage(rest.slice(0, limit + 1), { ...QUERY, limit })
}

export function localRow(overrides: Partial<CatalogFeedRow> & { agent: string; chatId: string }) {
  const row: CatalogFeedRow = {
    serverTitle: null,
    serverTitleSeq: null,
    lastActivityAt: 0,
    chainId: null,
    serverActivityAt: null,
    localActivityAt: null,
    localActivitySeq: null,
    origin: null,
    serverAcknowledged: false,
    messageCount: 3,
    unreadTerminal: false,
    lastTerminalAt: null,
    provisional: false,
    ...overrides,
  }
  return row
}
