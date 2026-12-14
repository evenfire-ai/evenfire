import { describe, expect, it } from 'vitest'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { catalogFeedRowKey, mergeCatalogFeedPage } from '@lib/catalogFeedMerge'
import type {
  CatalogFeedChain,
  CatalogFeedMergeOptions,
  CatalogFeedPage,
  CatalogFeedRow,
} from '@lib/catalogFeedMerge.types'
import type { PendingRename } from '@lib/resolveSessionTitle'
import { dbRow, localRow, pageOf, servePage } from './__fixtures__/catalogFeedPages'

const NOW = Date.UTC(2026, 11, 2, 12)
const MIN = 60_000
const DAY = 24 * 60 * MIN

const CHAIN: CatalogFeedChain = { id: 5, status: 'open', cursor: 'c', tailError: false }

function options(overrides: Partial<CatalogFeedMergeOptions> = {}): CatalogFeedMergeOptions {
  let next = 10
  return {
    issueSeq: 3,
    filteredAgents: new Set(),
    activeKey: null,
    now: NOW,
    nextChainId: () => next++,
    renameState: () => 'none',
    renameTitle: () => null,
    placeholderFor: chatId => `Chat ${chatId}`,
    ...overrides,
  }
}

const head = (prev: CatalogFeedRow[], page: CatalogFeedPage, o = options()) =>
  mergeCatalogFeedPage(prev, CHAIN, 0, page, 'head', o)
const tail = (prev: CatalogFeedRow[], page: CatalogFeedPage, o = options()) =>
  mergeCatalogFeedPage(prev, CHAIN, 0, page, 'tail', o)
const keys = (rows: CatalogFeedRow[]) => rows.map(catalogFeedRowKey)

describe('mergeCatalogFeedPage rows', () => {
  // Activity on another device reorders a row known locally.
  it('row 1 raises a known row to the server activity and keeps its local fields', () => {
    const y = localRow({
      agent: 'agent-a',
      chatId: 'y',
      lastActivityAt: NOW - 3 * DAY,
      chainId: 5,
      serverActivityAt: NOW - 3 * DAY,
      unreadTerminal: true,
      localActivityAt: NOW - 3 * DAY,
      localActivitySeq: 1,
      origin: 'local',
    })
    const x = localRow({ agent: 'agent-a', chatId: 'x', lastActivityAt: NOW - DAY, chainId: 5 })

    const { rows } = head(
      [x, y],
      pageOf([dbRow('agent-a', 'y', NOW - MIN), dbRow('agent-a', 'x', NOW - DAY)])
    )

    expect(keys(rows)).toEqual(['agent-a:y', 'agent-a:x'])
    expect(rows[0]).toMatchObject({
      lastActivityAt: NOW - MIN,
      serverActivityAt: NOW - MIN,
      chainId: 10,
      unreadTerminal: true,
      localActivityAt: NOW - 3 * DAY,
      localActivitySeq: 1,
      origin: 'local',
    })
  })

  // A tail that carries Y with older activity than a local send keeps the max.
  it('row 1 never lowers activity a local send already raised', () => {
    const y = localRow({ agent: 'agent-a', chatId: 'y', lastActivityAt: NOW, chainId: 5 })
    const { rows } = tail([y], pageOf([dbRow('agent-a', 'y', NOW - DAY)]))
    expect(rows[0]!.lastActivityAt).toBe(NOW)
  })

  it('row 1 replaces the null activity of a provisional row instead of comparing with it', () => {
    const provisional = localRow({
      agent: 'agent-a',
      chatId: 'p',
      lastActivityAt: null,
      provisional: true,
    })
    const { rows } = tail([provisional], pageOf([dbRow('agent-a', 'p', NOW - DAY)]))
    expect(rows[0]).toMatchObject({ lastActivityAt: NOW - DAY, provisional: false })
  })

  it('a row never seen sorts after every row with activity', () => {
    const provisional = localRow({
      agent: 'agent-a',
      chatId: 'p',
      lastActivityAt: null,
      provisional: true,
    })
    const { rows } = tail([provisional], pageOf([dbRow('agent-b', 'z', 0)]))
    expect(keys(rows)).toEqual(['agent-b:z', 'agent-a:p'])
  })

  it('row 1 keeps a local title while its rename is pending, and takes the server one after', () => {
    const renamed = localRow({ agent: 'agent-a', chatId: 'y', title: 'Renamed', chainId: 5 })
    const page = pageOf([dbRow('agent-a', 'y', NOW, { title: 'Old' })])
    const pending = (state: PendingRename) => options({ renameState: () => state })

    expect(head([renamed], page, pending('in-flight')).rows[0]!.title).toBe('Renamed')
    expect(head([renamed], page, pending('none')).rows[0]!.title).toBe('Old')
  })

  it('row 2 adds a server row in the new chain, titled by the placeholder when the server has none', () => {
    const { rows, chain } = head([], pageOf([dbRow('agent-a', 'n', NOW, { title: null })]))
    expect(rows).toEqual([
      expect.objectContaining({
        agent: 'agent-a',
        chatId: 'n',
        title: 'Chat n',
        chainId: chain.id,
        serverActivityAt: NOW,
        localActivityAt: null,
        origin: null,
      }),
    ])
  })

  // The first head over a large local index keeps no local row the catalog lacks.
  it('row 5 drops local rows the head does not report, and the chain stays open', () => {
    const local = Array.from({ length: 30 }, (_, i) =>
      localRow({ agent: 'agent-a', chatId: `old-${i}`, lastActivityAt: NOW - (i + 1) * DAY })
    )
    const { rows, chain } = head(local, {
      ...pageOf([dbRow('agent-a', 'old-0', NOW - DAY)]),
      nextCursor: 'more',
    })
    expect(keys(rows)).toEqual(['agent-a:old-0'])
    expect(chain).toEqual({ id: 10, status: 'open', cursor: 'more', tailError: false })
  })

  // A head with no next cursor drops rows hidden on another device.
  it('row 5 drops previous-chain rows past a head that ends the catalog', () => {
    const catalog = Array.from({ length: 6 }, (_, i) => dbRow('agent-a', `s${i}`, NOW - i * MIN))
    let rows: CatalogFeedRow[] = []
    let chain: CatalogFeedChain = { id: 1, status: 'none', cursor: null, tailError: false }
    ;({ rows, chain } = mergeCatalogFeedPage(
      rows,
      chain,
      0,
      servePage(catalog, null, 3),
      'head',
      options()
    ))
    ;({ rows, chain } = mergeCatalogFeedPage(
      rows,
      chain,
      0,
      servePage(catalog, chain.cursor, 3),
      'tail',
      options()
    ))
    expect(rows).toHaveLength(6)

    const visible = catalog.slice(0, 2)
    ;({ rows, chain } = mergeCatalogFeedPage(
      rows,
      chain,
      0,
      servePage(visible, null, 3),
      'head',
      options()
    ))

    expect(keys(rows)).toEqual(['agent-a:s0', 'agent-a:s1'])
    expect(chain.status).toBe('end')
  })

  it('row 5 keeps a draft born here and recent local activity, out of chain', () => {
    const draft = localRow({ agent: 'agent-a', chatId: 'draft', messageCount: 0, origin: 'local' })
    const recent = localRow({
      agent: 'agent-a',
      chatId: 'recent',
      chainId: 5,
      localActivityAt: NOW - MIN,
    })
    const stale = localRow({ agent: 'agent-a', chatId: 'stale', localActivityAt: NOW - 10 * MIN })

    const { rows } = head([draft, recent, stale], pageOf([]))

    expect(keys(rows).sort()).toEqual(['agent-a:draft', 'agent-a:recent'])
    expect(rows.every(row => row.chainId === null)).toBe(true)
  })

  // A send in flight while the outbox lags behind.
  it('row 5 keeps a row with local activity issued after the page', () => {
    const sending = localRow({
      agent: 'agent-a',
      chatId: 'y',
      chainId: 5,
      localActivityAt: NOW - 10 * MIN,
      localActivitySeq: 4,
    })
    expect(keys(head([sending], pageOf([]), options({ issueSeq: 3 })).rows)).toEqual(['agent-a:y'])
    expect(head([sending], pageOf([]), options({ issueSeq: 4 })).rows).toEqual([])
  })

  // The active chat, even beyond the loaded rows, stays in its own agent's feed.
  it('row 5 keeps the active chat in its own agent feed', () => {
    const active = localRow({ agent: 'agent-x', chatId: 'y', chainId: 5 })
    const { rows } = head([active], pageOf([]), options({ activeKey: 'agent-x:y' }))
    expect(rows).toEqual([{ ...active, chainId: null }])
  })

  // An agent the page could not speak for (held, or outside the access list).
  it('row 3 keeps a held agent’s out-of-chain row and sends its previous-chain row to row 5', () => {
    const outOfChain = localRow({ agent: 'agent-h', chatId: 'local', chainId: null })
    const previousChain = localRow({ agent: 'agent-h', chatId: 'chained', chainId: 5 })

    const { rows } = head(
      [outOfChain, previousChain],
      pageOf([]),
      options({ filteredAgents: new Set(['agent-h']) })
    )

    expect(rows).toEqual([outOfChain])
  })

  it('row 6 keeps every row a tail does not report', () => {
    const prev = [
      localRow({ agent: 'agent-a', chatId: 'in', chainId: 5, lastActivityAt: NOW }),
      localRow({ agent: 'agent-a', chatId: 'out', lastActivityAt: NOW - DAY }),
    ]
    const { rows, chain } = tail(prev, pageOf([dbRow('agent-a', 'new', NOW - MIN)]))
    expect(keys(rows)).toEqual(['agent-a:in', 'agent-a:new', 'agent-a:out'])
    expect(chain).toEqual({ ...CHAIN, status: 'end', cursor: null })
  })

  it('a head after two terminal cursors starts with auto-paging stopped', () => {
    const page = pageOf([dbRow('agent-a', 'x', NOW)])
    expect(mergeCatalogFeedPage([], CHAIN, 1, page, 'head', options()).chain.tailError).toBe(false)
    expect(mergeCatalogFeedPage([], CHAIN, 2, page, 'head', options()).chain.tailError).toBe(true)
  })

  it('a key reported twice yields one row', () => {
    const doubled = pageOf([dbRow('agent-a', 'x', NOW), dbRow('agent-a', 'x', NOW - MIN)])
    const prev = [
      localRow({ agent: 'agent-a', chatId: 'y', chainId: 5 }),
      localRow({ agent: 'agent-a', chatId: 'y', chainId: 5 }),
    ]
    expect(keys(tail(prev, doubled).rows)).toEqual(['agent-a:x', 'agent-a:y'])
  })

  // `messageCount` decides whether a draft born here is still a draft.
  it('takes the message count from the page, so a draft answered elsewhere stops being kept', () => {
    const draft = localRow({ agent: 'agent-a', chatId: 'd', messageCount: 0, origin: 'local' })

    const confirmed = head([draft], pageOf([dbRow('agent-a', 'd', NOW - DAY, { messageCount: 2 })]))
    expect(confirmed.rows[0]!.messageCount).toBe(2)

    const next = mergeCatalogFeedPage(
      confirmed.rows,
      confirmed.chain,
      0,
      pageOf([]),
      'head',
      options()
    )
    expect(next.rows).toEqual([])
  })

  // A listed session proves a server turn only when it lists messages: a model
  // change creates the session with none.
  it('row 1 takes the server acknowledgement from a page that lists messages, and never drops it', () => {
    const draft = (chatId: string, serverAcknowledged = false) =>
      localRow({ agent: 'agent-a', chatId, messageCount: 1, origin: 'local', serverAcknowledged })
    const { rows } = head(
      [draft('listed'), draft('empty'), draft('known', true)],
      pageOf([
        dbRow('agent-a', 'listed', NOW, { messageCount: 2 }),
        dbRow('agent-a', 'empty', NOW - MIN, { messageCount: 0 }),
        dbRow('agent-a', 'known', NOW - 2 * MIN, { messageCount: 0 }),
      ])
    )

    expect(rows.map(row => [row.chatId, row.serverAcknowledged])).toEqual([
      ['listed', true],
      ['empty', false],
      ['known', true],
    ])
  })

  it('row 2 is acknowledged only when the page lists messages', () => {
    const { rows } = head(
      [],
      pageOf([
        dbRow('agent-a', 'listed', NOW, { messageCount: 2 }),
        dbRow('agent-a', 'empty', NOW - MIN, { messageCount: 0 }),
      ])
    )

    expect(rows.map(row => [row.chatId, row.serverAcknowledged])).toEqual([
      ['listed', true],
      ['empty', false],
    ])
  })

  it('stops keeping local activity once the outbox grace has fully elapsed', () => {
    const at = (age: number) =>
      localRow({ agent: 'agent-a', chatId: `age-${age}`, localActivityAt: NOW - age })

    const { rows } = head([at(CATALOG_LAG_GRACE_MS - 1), at(CATALOG_LAG_GRACE_MS)], pageOf([]))

    expect(keys(rows)).toEqual([`agent-a:age-${CATALOG_LAG_GRACE_MS - 1}`])
  })

  // A rename made from another feed is still waiting for the server.
  it('row 2 titles a new row with a rename still in flight, over the server title', () => {
    const renamed = options({
      renameState: () => 'in-flight',
      renameTitle: (_agent, chatId) => (chatId === 'k' ? 'Pending' : null),
    })
    const { rows } = head(
      [],
      pageOf([dbRow('agent-a', 'k', NOW, { title: 'Old' }), dbRow('agent-a', 'x', NOW - MIN)]),
      renamed
    )

    expect(rows.map(row => [row.chatId, row.title])).toEqual([
      ['k', 'Pending'],
      ['x', 'agent-a x'],
    ])
  })

  // A row whose own title was written by a path that did not know of the rename.
  it('row 1 keeps a rename still in flight over the row’s own older title', () => {
    const k = localRow({ agent: 'agent-a', chatId: 'k', title: 'Old', chainId: 5 })
    const renamed = options({
      renameState: () => 'in-flight',
      renameTitle: () => 'Pending',
    })

    const { rows } = head([k], pageOf([dbRow('agent-a', 'k', NOW, { title: 'Old' })]), renamed)

    expect(rows[0]!.title).toBe('Pending')
  })

  it('asks for the rename state as of the page issue sequence', () => {
    const renamed = localRow({ agent: 'agent-a', chatId: 'y', title: 'Renamed', chainId: 5 })
    const page = pageOf([dbRow('agent-a', 'y', NOW, { title: 'Old' })])
    // A rename confirmed at sequence 4: older pages still carry the old title.
    const renameState = (_agent: string, _chatId: string, seq: number): PendingRename =>
      seq < 4 ? 'in-flight' : 'none'

    expect(head([renamed], page, options({ issueSeq: 3, renameState })).rows[0]!.title).toBe(
      'Renamed'
    )
    expect(head([renamed], page, options({ issueSeq: 4, renameState })).rows[0]!.title).toBe('Old')
  })

  // The title of a page row, by the precedence cases of the rename module.
  it.each<[string, string | null, string | null, PendingRename, string]>([
    ['A: new row, server title', null, 'Server', 'none', 'Server'],
    ['A: new row, server title, a rename pending elsewhere', null, 'Server', 'in-flight', 'Server'],
    ['B: new row, no server title', null, null, 'none', 'Chat y'],
    ['C: known row, server title', 'Local', 'Server', 'none', 'Server'],
    ['D: known row, no server title', 'Local', null, 'none', 'Local'],
    ['E: known row, rename in flight', 'Local', 'Server', 'in-flight', 'Local'],
    ['F: known row, rename queued offline', 'Local', 'Server', 'offline', 'Local'],
    ['C: known row without a title of its own', '', 'Server', 'in-flight', 'Server'],
  ])('%s', (_case, localTitle, serverTitle, state, expected) => {
    const prev =
      localTitle === null
        ? []
        : [localRow({ agent: 'agent-a', chatId: 'y', title: localTitle, chainId: 5 })]
    const page = pageOf([dbRow('agent-a', 'y', NOW, { title: serverTitle })])

    const { rows } = head(prev, page, options({ renameState: () => state }))

    expect(rows[0]!.title).toBe(expected)
  })
})
