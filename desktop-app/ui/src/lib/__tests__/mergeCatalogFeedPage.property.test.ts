import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { catalogFeedRowKey, mergeCatalogFeedPage } from '@lib/catalogFeedMerge'
import type {
  CatalogFeedChain,
  CatalogFeedMergeOptions,
  CatalogFeedPage,
  CatalogFeedRow,
} from '@lib/catalogFeedMerge.types'
import type { PendingRename } from '@lib/resolveSessionTitle'
import { dbRow, pageOf, servePage } from './__fixtures__/catalogFeedPages'

/**
 * Properties of the feed merge. Pages come from the contract's producer; the expected order, membership and exceptions are written out here
 * from the merge table, never computed by calling the module's own helpers.
 */

const SEED = 0x3b1f2
const RUNS = 400

const AGENTS = ['agent-a', 'agent-b', 'agent-c'] as const
const CHATS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] as const
const NOW = Date.UTC(2026, 11, 2, 12)
const PREV_CHAIN_ID = 40
const OLD_CHAIN_ID = 7

const key = (agent: string, chatId: string) => `${agent}:${chatId}`
const keyArb = fc.record({ agent: fc.constantFrom(...AGENTS), chatId: fc.constantFrom(...CHATS) })
// Coarse times so equal activity (and the agent/chat tie-break) is common.
const timeArb = fc.integer({ min: 0, max: 20 }).map(step => NOW - step * 60_000)
const seqArb = fc.integer({ min: 0, max: 20 })

const rowArb = (k: { agent: string; chatId: string }) =>
  fc
    .record({
      title: fc.constantFrom('Local', 'Renamed', ''),
      lastActivityAt: fc.option(timeArb, { nil: null }),
      chainId: fc.constantFrom(null, PREV_CHAIN_ID, OLD_CHAIN_ID),
      localActivityAt: fc.option(
        fc.integer({ min: 0, max: 2 * CATALOG_LAG_GRACE_MS }).map(age => NOW - age),
        { nil: null }
      ),
      localActivitySeq: fc.option(seqArb, { nil: null }),
      origin: fc.constantFrom('local' as const, null),
      serverAcknowledged: fc.boolean(),
      messageCount: fc.integer({ min: 0, max: 3 }),
      unreadTerminal: fc.boolean(),
      provisional: fc.boolean(),
    })
    .map(
      (fields): CatalogFeedRow => ({
        ...k,
        ...fields,
        serverActivityAt: fields.chainId === null ? null : fields.lastActivityAt,
        lastTerminalAt: null,
      })
    )

const prevArb = fc
  .uniqueArray(keyArb, { selector: k => key(k.agent, k.chatId), maxLength: 12 })
  .chain(keys => fc.tuple(...keys.map(rowArb)))

const pageRowsArb = fc
  .uniqueArray(
    fc.tuple(
      keyArb,
      timeArb,
      fc.option(fc.constantFrom('Server', 'Other')),
      fc.integer({ min: 0, max: 3 })
    ),
    { selector: ([k]) => key(k.agent, k.chatId), maxLength: 10 }
  )
  .map(entries =>
    entries.map(([k, t, title, messageCount]) =>
      dbRow(k.agent, k.chatId, t, { title: title ?? null, messageCount })
    )
  )

const renameArb = fc.dictionary(
  fc.constantFrom(...AGENTS.flatMap(a => CHATS.map(c => key(a, c)))),
  fc.constantFrom<PendingRename>('none', 'in-flight', 'offline')
)

/** Renames still waiting for the server, by key: their title. */
const pendingTitleArb = fc.dictionary(
  fc.constantFrom(...AGENTS.flatMap(a => CHATS.map(c => key(a, c)))),
  fc.constantFrom('Pending A', 'Pending B')
)

interface Case {
  prev: CatalogFeedRow[]
  pageRows: SessionCatalogDbRow[]
  nextCursor: string | undefined
  kind: 'head' | 'tail'
  status: CatalogFeedChain['status']
  brokenStreak: number
  issueSeq: number
  filteredAgents: string[]
  activeKey: string | null
  renames: Record<string, PendingRename>
  /** A rename state holds for pages issued before this sequence only. */
  renameUntil: number
  /** Renames still in flight: their state is 'in-flight' whatever the page. */
  pendingTitles: Record<string, string>
}

const caseArb: fc.Arbitrary<Case> = fc.record({
  prev: prevArb,
  pageRows: pageRowsArb,
  nextCursor: fc.option(fc.constantFrom('cursor-1', 'cursor-2'), { nil: undefined }),
  kind: fc.constantFrom('head' as const, 'tail' as const),
  status: fc.constantFrom('none' as const, 'open' as const, 'end' as const, 'broken' as const),
  brokenStreak: fc.integer({ min: 0, max: 3 }),
  issueSeq: seqArb,
  filteredAgents: fc.subarray([...AGENTS]),
  activeKey: fc.option(
    keyArb.map(k => key(k.agent, k.chatId)),
    { nil: null }
  ),
  renames: renameArb,
  renameUntil: seqArb,
  pendingTitles: pendingTitleArb,
})

function page(c: Case): CatalogFeedPage {
  return { ...pageOf(c.pageRows), ...(c.nextCursor ? { nextCursor: c.nextCursor } : {}) }
}

function chainOf(c: Case): CatalogFeedChain {
  return {
    id: PREV_CHAIN_ID,
    status: c.status,
    cursor: c.status === 'open' ? 'prev-cursor' : null,
    tailError: false,
  }
}

function optionsOf(c: Case, firstChainId = 100): CatalogFeedMergeOptions {
  let next = firstChainId
  return {
    issueSeq: c.issueSeq,
    filteredAgents: new Set(c.filteredAgents),
    activeKey: c.activeKey,
    now: NOW,
    nextChainId: () => next++,
    renameState: (agent, chatId, seq) =>
      c.pendingTitles[key(agent, chatId)] !== undefined
        ? 'in-flight'
        : seq < c.renameUntil
          ? (c.renames[key(agent, chatId)] ?? 'none')
          : 'none',
    renameTitle: (agent, chatId) => c.pendingTitles[key(agent, chatId)] ?? null,
    placeholderFor: chatId => `Chat ${chatId}`,
  }
}

/**
 * The title precedence cases (A–F) of the rename module, written out. A rename
 * still in flight is the local title of the row, whether or not the feed had it.
 */
function expectedTitle(
  prev: CatalogFeedRow | undefined,
  serverTitle: string | null,
  pending: PendingRename,
  chatId: string,
  pendingTitle: string | undefined
): string {
  const ownTitle = pendingTitle ?? prev?.title
  const local = ownTitle !== undefined && ownTitle.length > 0 ? ownTitle : null
  if (pending !== 'none' && local !== null) return local // E, F
  if (serverTitle) return serverTitle // A, C
  if (local !== null) return local // D
  return `Chat ${chatId}` // B
}

function run(c: Case, options = optionsOf(c)) {
  return mergeCatalogFeedPage(c.prev, chainOf(c), c.brokenStreak, page(c), c.kind, options)
}

/** L-F1: a chat born on this device that the server never took a turn of. */
const neverTakenDraft = (row: CatalogFeedRow) =>
  row.origin === 'local' && row.serverAcknowledged === false

/** The row 5 exceptions, from the merge table. */
function keptException(row: CatalogFeedRow, c: Case): boolean {
  const candidate =
    neverTakenDraft(row) ||
    (row.localActivityAt !== null && NOW - row.localActivityAt < CATALOG_LAG_GRACE_MS)
  const sendInFlight = row.localActivitySeq !== null && row.localActivitySeq > c.issueSeq
  return candidate || sendInFlight || key(row.agent, row.chatId) === c.activeKey
}

const pageKeys = (c: Case) => new Set(c.pageRows.map(r => key(r.hostRef, r.chatId)))

const property = (body: (c: Case) => void) =>
  fc.assert(fc.property(caseArb, body), { seed: SEED, numRuns: RUNS })

describe('mergeCatalogFeedPage properties', () => {
  it('orders rows by activity (newest first, unseen last), then agent and chat id', () => {
    property(c => {
      const { rows } = run(c)
      for (let i = 1; i < rows.length; i++) {
        const a = rows[i - 1]!
        const b = rows[i]!
        const ta = a.lastActivityAt ?? Number.NEGATIVE_INFINITY
        const tb = b.lastActivityAt ?? Number.NEGATIVE_INFINITY
        expect(ta >= tb).toBe(true)
        if (ta === tb) {
          expect(`${a.agent}\u0000${a.chatId}` < `${b.agent}\u0000${b.chatId}`).toBe(true)
        }
      }
    })
  })

  it('never yields a key twice', () => {
    property(c => {
      const keys = run(c).rows.map(catalogFeedRowKey)
      expect(new Set(keys).size).toBe(keys.length)
    })
  })

  it('keeps every local candidate, in-flight send and the active chat, out of chain', () => {
    property(c => {
      const result = run(c)
      const byKey = new Map(result.rows.map(r => [catalogFeedRowKey(r), r]))
      const inPage = pageKeys(c)
      for (const row of c.prev) {
        if (!keptException(row, c)) continue
        const out = byKey.get(catalogFeedRowKey(row))
        expect(out).toBeDefined()
        // Only a head removes rows, so only a head moves a survivor out of chain.
        if (c.kind === 'head' && !inPage.has(catalogFeedRowKey(row))) {
          expect(out!.chainId).not.toBe(result.chain.id)
        }
      }
    })
  })

  it('never drops a chat born here that the server never took a turn of, whatever its count (L-F1)', () => {
    property(c => {
      const outKeys = new Set(run(c).rows.map(catalogFeedRowKey))
      for (const row of c.prev) {
        if (neverTakenDraft(row)) expect(outKeys.has(catalogFeedRowKey(row))).toBe(true)
      }
    })
  })

  it('shows a rename still in flight on every page row of the chat, new to the feed or not (T-R1)', () => {
    property(c => {
      const out = new Map(run(c).rows.map(r => [catalogFeedRowKey(r), r]))
      for (const server of c.pageRows) {
        const k = key(server.hostRef, server.chatId)
        const pendingTitle = c.pendingTitles[k]
        if (pendingTitle !== undefined) expect(out.get(k)?.title).toBe(pendingTitle)
      }
    })
  })

  it('is idempotent (a head up to its fresh chain id)', () => {
    property(c => {
      const first = run(c, optionsOf(c, 100))
      const second = mergeCatalogFeedPage(
        first.rows,
        first.chain,
        c.brokenStreak,
        page(c),
        c.kind,
        optionsOf(c, 200)
      )
      const normalize = (rows: CatalogFeedRow[], id: number) =>
        rows.map(r => ({ ...r, chainId: r.chainId === id ? 'current' : r.chainId }))
      expect(normalize(second.rows, second.chain.id)).toEqual(normalize(first.rows, first.chain.id))
      expect({ ...second.chain, id: 0 }).toEqual({ ...first.chain, id: 0 })
    })
  })

  it('never lowers the activity of a key below prev or the page', () => {
    property(c => {
      const out = new Map(run(c).rows.map(r => [catalogFeedRowKey(r), r]))
      for (const row of c.prev) {
        const kept = out.get(catalogFeedRowKey(row))
        if (kept && row.lastActivityAt !== null) {
          expect(kept.lastActivityAt!).toBeGreaterThanOrEqual(row.lastActivityAt)
        }
      }
      for (const server of c.pageRows) {
        const kept = out.get(key(server.hostRef, server.chatId))
        expect(kept?.lastActivityAt).toBeGreaterThanOrEqual(Number(server.lastActivityAt))
      }
    })
  })

  it('gives every page row the server message count, its acknowledgement and the title the precedence cases pick', () => {
    property(c => {
      const out = new Map(run(c).rows.map(r => [catalogFeedRowKey(r), r]))
      const prevByKey = new Map(c.prev.map(r => [catalogFeedRowKey(r), r]))
      for (const server of c.pageRows) {
        const k = key(server.hostRef, server.chatId)
        const pending =
          c.pendingTitles[k] !== undefined
            ? 'in-flight'
            : c.issueSeq < c.renameUntil
              ? (c.renames[k] ?? 'none')
              : 'none'
        // A listed session proves a server turn only when it lists messages.
        const acknowledged =
          (prevByKey.get(k)?.serverAcknowledged ?? false) || server.messageCount > 0
        expect(out.get(k)).toMatchObject({
          messageCount: server.messageCount,
          serverAcknowledged: acknowledged,
          title: expectedTitle(
            prevByKey.get(k),
            server.title,
            pending,
            server.chatId,
            c.pendingTitles[k]
          ),
        })
      }
    })
  })

  it('keeps a filtered agent’s out-of-chain row as it was; its previous-chain rows follow row 5', () => {
    property(c => {
      if (c.kind !== 'head') return
      const out = new Map(run(c).rows.map(r => [catalogFeedRowKey(r), r]))
      const filtered = new Set(c.filteredAgents)
      const inPage = pageKeys(c)
      for (const row of c.prev) {
        const k = catalogFeedRowKey(row)
        if (inPage.has(k) || !filtered.has(row.agent)) continue
        if (row.chainId !== PREV_CHAIN_ID) {
          expect(out.get(k)).toEqual(row)
        } else {
          expect(out.has(k)).toBe(keptException(row, c))
        }
      }
    })
  })

  it('opens a fresh chain on every head and keeps only page rows, row-3 rows and exceptions', () => {
    property(c => {
      if (c.kind !== 'head') return
      const result = run(c)
      expect(result.chain).toEqual({
        id: 100,
        status: c.nextCursor ? 'open' : 'end',
        cursor: c.nextCursor ?? null,
        tailError: c.brokenStreak >= 2,
      })
      const inPage = pageKeys(c)
      const prevByKey = new Map(c.prev.map(r => [catalogFeedRowKey(r), r]))
      const filtered = new Set(c.filteredAgents)
      for (const row of result.rows) {
        const k = catalogFeedRowKey(row)
        if (inPage.has(k)) {
          expect(row.chainId).toBe(result.chain.id)
          continue
        }
        const before = prevByKey.get(k)!
        const rowThree = before.chainId !== PREV_CHAIN_ID && filtered.has(before.agent)
        expect(rowThree || (keptException(before, c) && row.chainId === null)).toBe(true)
      }
    })
  })

  it('a tail never removes rows and puts every page row in the current chain', () => {
    property(c => {
      if (c.kind !== 'tail') return
      const result = run(c)
      const outKeys = new Set(result.rows.map(catalogFeedRowKey))
      for (const row of c.prev) expect(outKeys.has(catalogFeedRowKey(row))).toBe(true)
      expect(result.chain.id).toBe(PREV_CHAIN_ID)
      for (const row of result.rows) {
        if (pageKeys(c).has(catalogFeedRowKey(row))) expect(row.chainId).toBe(PREV_CHAIN_ID)
      }
    })
  })
})

/**
 * Against a model server: load a chain of pages (some agents filtered while
 * tailing), change the catalog (new activity, hides, new sessions, sessions
 * inserted below what was loaded without new activity), leave out-of-chain rows
 * in the feed, then publish a head and tail to the end with one set of agents
 * filtered throughout. The chain must be exactly the new catalog without the
 * filtered agents, with no gap and no duplicate. Of everything else, only the
 * out-of-chain rows of a filtered agent remain (the page could not speak for
 * them), unchanged.
 *
 * A filter that changes between the tails of the asserted chain is left out:
 * the tails skip that agent's rows, and only the next head brings them back.
 */
describe('mergeCatalogFeedPage against a model server', () => {
  const catalogArb = fc.uniqueArray(fc.tuple(keyArb, timeArb), {
    selector: ([k]) => key(k.agent, k.chatId),
    minLength: 1,
    maxLength: 18,
  })

  const updateArb = fc.record({
    bumped: fc.subarray([...Array(18).keys()]),
    hidden: fc.subarray([...Array(18).keys()]),
    added: fc.uniqueArray(fc.tuple(keyArb, fc.boolean()), {
      selector: ([k]) => key(k.agent, k.chatId),
      maxLength: 5,
    }),
  })

  it('a head plus its tails is exactly the new catalog without the filtered agents', () => {
    fc.assert(
      fc.property(
        catalogArb,
        updateArb,
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 0, max: 4 }),
        fc.subarray<string>([...AGENTS]),
        fc.subarray<string>([...AGENTS]),
        fc.uniqueArray(keyArb, { selector: k => key(k.agent, k.chatId), maxLength: 4 }),
        (entries, update, limit, loadedTails, filteredWhileLoading, filtered, strays) => {
          const catalog = entries.map(([k, t]) => dbRow(k.agent, k.chatId, t))
          let ids = 1
          const options = (
            filteredAgents: string[],
            issueSeq: number
          ): CatalogFeedMergeOptions => ({
            issueSeq,
            filteredAgents: new Set(filteredAgents),
            activeKey: null,
            now: NOW,
            nextChainId: () => ids++,
            renameState: () => 'none',
            renameTitle: () => null,
            placeholderFor: chatId => `Chat ${chatId}`,
          })
          // What the feed's page filter lets through for this set of agents.
          const filterPage = (p: CatalogFeedPage, agents: string[]): CatalogFeedPage => ({
            ...p,
            items: p.items.filter(item => !agents.includes(item.agent)),
          })

          let rows: CatalogFeedRow[] = []
          let chain: CatalogFeedChain = { id: 0, status: 'none', cursor: null, tailError: false }

          // First load: a head and some tails, with agents filtered while tailing.
          let head = servePage(catalog, null, limit)
          ;({ rows, chain } = mergeCatalogFeedPage(rows, chain, 0, head, 'head', options([], 1)))
          for (let i = 0; i < loadedTails && chain.cursor !== null; i++) {
            const tail = filterPage(servePage(catalog, chain.cursor, limit), filteredWhileLoading)
            ;({ rows, chain } = mergeCatalogFeedPage(
              rows,
              chain,
              0,
              tail,
              'tail',
              options(filteredWhileLoading, 1)
            ))
          }

          // Out-of-chain rows left in the feed, none of them a candidate (old, sent,
          // not born here): what a head does with them depends on the filter.
          const leftovers = strays.map(k => ({
            agent: k.agent,
            chatId: `${k.chatId}-local`,
            title: 'Stray',
            lastActivityAt: NOW - 3_600_000,
            chainId: null,
            serverActivityAt: null,
            localActivityAt: NOW - 3_600_000,
            localActivitySeq: 0,
            origin: null,
            serverAcknowledged: true,
            messageCount: 4,
            unreadTerminal: false,
            lastTerminalAt: null,
            provisional: false,
          }))
          rows = [...rows, ...leftovers]

          // The catalog moves on. Indexes refer to the catalog before the hides.
          const hidden = new Set(update.hidden)
          const bumped = new Set(update.bumped)
          const known = new Set(catalog.map(r => key(r.hostRef, r.chatId)))
          const next = catalog
            .map((r, i) => (bumped.has(i) ? { ...r, lastActivityAt: NOW + 60_000 + i } : r))
            .filter((_, i) => !hidden.has(i))
          for (const [k, below] of update.added) {
            if (known.has(key(k.agent, k.chatId))) continue
            // `below`: an old session ingested late, under everything already loaded.
            next.push(dbRow(k.agent, k.chatId, below ? NOW - 3_600_000 : NOW + 120_000))
          }

          // A new head, then tails to the end, with the same agents filtered throughout.
          head = filterPage(servePage(next, null, limit), filtered)
          ;({ rows, chain } = mergeCatalogFeedPage(
            rows,
            chain,
            0,
            head,
            'head',
            options(filtered, 2)
          ))
          while (chain.cursor !== null) {
            const tail = filterPage(servePage(next, chain.cursor, limit), filtered)
            ;({ rows, chain } = mergeCatalogFeedPage(
              rows,
              chain,
              0,
              tail,
              'tail',
              options(filtered, 2)
            ))
          }

          expect(chain.status).toBe('end')
          const expected = next
            .filter(r => !filtered.includes(r.hostRef))
            .sort(
              (a, b) =>
                Number(b.lastActivityAt) - Number(a.lastActivityAt) ||
                (a.hostRef < b.hostRef ? -1 : a.hostRef > b.hostRef ? 1 : 0) ||
                (a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0)
            )
            .map(r => key(r.hostRef, r.chatId))
          expect(rows.filter(r => r.chainId === chain.id).map(catalogFeedRowKey)).toEqual(expected)
          expect(rows.filter(r => r.chainId !== chain.id)).toEqual(
            expect.arrayContaining(leftovers.filter(r => filtered.includes(r.agent)))
          )
          expect(rows.filter(r => r.chainId !== chain.id)).toHaveLength(
            leftovers.filter(r => filtered.includes(r.agent)).length
          )
        }
      ),
      { seed: SEED, numRuns: 250 }
    )
  })
})
