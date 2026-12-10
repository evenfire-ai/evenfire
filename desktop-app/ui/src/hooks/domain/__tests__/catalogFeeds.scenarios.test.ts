import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { dbRow, serverOrder } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { type FeedsHarness, SCOPE, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { invalidCursor, rateLimited, serverError } from './__fixtures__/fakeCatalogServer'

/**
 * Scenarios of the catalog feeds that live in the engine alone: request
 * identity, the head gate, cursor chains, the rate-limit window and the
 * tombstone mask. Each asserts what a consumer of the feed would show.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')

/** `n` sessions of `agent`, newest first, one second apart. */
function sessions(agent: string, n: number, newestAt = T0, prefix = agent): SessionCatalogDbRow[] {
  return Array.from({ length: n }, (_, i) =>
    dbRow(agent, `${prefix}-${String(i).padStart(3, '0')}`, newestAt - i * 1000)
  )
}

const keysOf = (rows: SessionCatalogDbRow[]) => rows.map(row => `${row.hostRef}:${row.chatId}`)

let h: FeedsHarness
let errors: {
  badGateway: Error
  invalidCursor: Error
  rateLimitedNoHeader: Error
  rateLimitedZero: Error
  rateLimitedDate: Error
}

beforeAll(async () => {
  errors = {
    badGateway: await serverError(502),
    invalidCursor: await invalidCursor(),
    rateLimitedNoHeader: await rateLimited(),
    rateLimitedZero: await rateLimited('0'),
    rateLimitedDate: await rateLimited('Wed, 21 Oct 2026 07:28:00 GMT'),
  }
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(T0 + 60_000)
})

afterEach(() => {
  h?.feeds.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Enters the scope with every local index read before the first head lands. */
async function startWithIndexFirst(mounted: Array<'all' | `agent:${string}`>) {
  h.server.holdCalls(true)
  await h.start(mounted)
  h.server.holdCalls(false)
  for (const call of h.server.pending()) call.release()
  await h.settle()
}

/** Calls `loadMore` whenever the feed would show its sentinel, as the table does. */
async function autopage(key: 'all' | `agent:${string}`, rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    if (h.feeds.catalogFeed(key).canPaginate) h.feeds.loadMore(key)
    await h.settle()
  }
}

describe('scope generation', () => {
  it('S-2: a head of the previous team never shows its rows', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const teamOne = sessions('a', 3, T0, 'one')
    const teamTwo = sessions('a', 3, T0, 'two')
    h.server.setRows(teamOne)
    h.server.holdCalls(true)
    await h.start(['all'])
    const [oldHead] = h.server.pending()

    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
    await h.settle()
    h.server.setRows(teamTwo)
    h.server.pending()[1]!.release()
    await h.settle()
    h.server.setRows(teamOne)
    oldHead!.release()
    await h.settle()

    expect(h.visibleKeys('all')).toEqual(keysOf(teamTwo))
  })

  it('S-3: going back to the first team does not revive its old head', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const stale = dbRow('a', 'gone-since', T0 + 5_000)
    const current = sessions('a', 2)
    h.server.setRows([stale, ...current])
    h.server.holdCalls(true)
    await h.start(['all'])
    const [oldHead] = h.server.pending()

    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
    h.feeds.enterScope({ generation: 3, scope: 'scope-a', sameUser: true })
    await h.settle()
    h.server.setRows(current)
    h.server.pending().at(-1)!.release()
    await h.settle()
    h.server.setRows([stale, ...current])
    oldHead!.release()
    await h.settle()

    expect(h.visibleKeys('all')).toEqual(keysOf(current))
  })

  it('raises the snapshot floor on a scope change before any request of the new scope', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    await h.start(['all'])
    const before = h.server.calls.length

    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
    await h.settle()

    expect(h.floorRaisedAfter.at(-1)).toBe(before)
    expect(h.server.calls.length).toBeGreaterThan(before)
  })
})

describe('single flight', () => {
  it('S-K3: two scrolls in the same tick send one tail', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 80))
    await h.start(['all'])
    h.server.holdCalls(true)

    h.feeds.loadMore('all')
    h.feeds.loadMore('all')
    await h.settle()

    expect(h.requests()).toEqual(['head', 'tail'])
  })

  it('S-K3b: a head of the previous team resolving late does not free the new one', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const teamOne = sessions('a', 2, T0, 'one')
    const teamTwo = sessions('a', 2, T0, 'two')
    h.server.setRows(teamOne)
    h.server.holdCalls(true)
    await h.start(['all'])
    const [headOne] = h.server.pending()
    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
    await h.settle()
    const [, headTwo] = h.server.pending()

    headOne!.release()
    await h.settle()
    h.feeds.requestHead('all', { forced: true })
    await h.settle()
    expect(h.server.pending()).toEqual([headTwo])

    h.server.setRows(teamTwo)
    headTwo!.release()
    await h.settle()
    expect(h.visibleKeys('all')).toEqual(keysOf(teamTwo))
    // The trigger that met the team-two head went out once that head settled.
    expect(h.server.pending()).toHaveLength(1)
  })

  it('S-7: a tail of filter A that lands after switching filters leaves A without duplicates', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    const aRows = sessions('a', 70)
    h.server.setRows([...aRows, ...sessions('b', 10)])
    await h.start(['all'])
    const unmountA = h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a')
    await h.settle()
    h.server.holdCalls(true)
    h.feeds.loadMore('agent:a')
    await h.settle()
    const [tail] = h.server.pending()

    unmountA()
    const unmountB = h.feeds.mountFeed('agent:b')
    h.feeds.requestHead('agent:b')
    unmountB()
    h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a')
    tail!.release()
    await h.settle()

    const visible = h.visibleKeys('agent:a')
    expect(new Set(visible).size).toBe(visible.length)
    expect(visible).toEqual(keysOf(aRows))
  })
})

describe('cursor chains', () => {
  it('S-9e: a tail of the replaced chain does not leave its cursor behind', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const older = sessions('a', 120)
    h.server.setRows(older)
    await h.start(['all'])
    h.server.holdCalls(true)
    h.feeds.loadMore('all')
    await h.settle()
    const [oldTail] = h.server.pending()

    const newer = sessions('a', 60, T0 + 120_000, 'new')
    h.server.addRows(newer)
    h.feeds.requestHead('all', { forced: true })
    await h.settle()
    h.server.pending()[1]!.release()
    await h.settle()
    oldTail!.release()
    await h.settle()
    h.server.holdCalls(false)
    h.feeds.loadMore('all')
    await h.settle()

    const catalog = [...newer, ...older]
    expect(h.visibleKeys('all')).toEqual(keysOf(catalog.slice(0, 100)))
  })

  it('S-81: a refused cursor goes back to the head and pages on without re-sending it', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const catalog = sessions('a', 200)
    h.server.setRows(catalog)
    await h.start(['all'])
    h.feeds.loadMore('all')
    await h.settle()
    h.feeds.loadMore('all')
    await h.settle()
    const refused = h.server.calls.at(-1)!.query.cursor
    expect(h.visibleKeys('all')).toHaveLength(150)

    h.server.failNext(errors.invalidCursor)
    h.feeds.loadMore('all')
    await h.settle()
    expect(h.visibleKeys('all')).toEqual(keysOf(catalog.slice(0, 50)))
    h.feeds.loadMore('all')
    await h.settle()

    expect(h.visibleKeys('all')).toEqual(keysOf(catalog.slice(0, 100)))
    expect(h.server.calls.filter(call => call.query.cursor === refused)).toHaveLength(1)
  })

  it('S-103: a broken chain whose forced head failed recovers with the next published head', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const catalog = sessions('a', 200)
    h.server.setRows(catalog)
    await h.start(['all'])
    h.feeds.loadMore('all')
    await h.settle()

    h.server.failNext(errors.invalidCursor, errors.badGateway)
    h.feeds.loadMore('all')
    await h.settle()
    expect(h.feeds.catalogFeed('all').failureRow).toBe('broken')
    expect(h.feeds.catalogFeed('all').canPaginate).toBe(false)

    // One failed head doubles the 30 s cooldown.
    await h.settle(61_000)
    h.feeds.requestHead('all')
    await h.settle()
    await autopage('all', 4)

    expect(h.feeds.catalogFeed('all').failureRow).toBeNull()
    expect(h.visibleKeys('all')).toEqual(keysOf(catalog))
  })

  it('S-108 / S-119: a cursor that never advances stops after two rounds behind a retry row', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 120))
    h.server.ignoreCursors(true)
    await h.start(['all'])

    await autopage('all', 20)
    const sent = h.requests()
    await h.settle(60_000)
    await autopage('all', 20)

    expect(sent.filter(kind => kind === 'tail')).toHaveLength(2)
    // The entry head plus one forced head per refused cursor.
    expect(sent.filter(kind => kind === 'head')).toHaveLength(3)
    expect(h.requests()).toEqual(sent)
    expect(h.feeds.catalogFeed('all').failureRow).toBe('tail')
  })

  it('S-118: rows the server stopped reporting leave with the next head', async () => {
    h = await createFeedsHarness({ agents: ['x'] })
    const catalog = sessions('x', 120)
    h.server.setRows(catalog)
    await h.start(['agent:x'])
    await autopage('agent:x', 4)
    expect(h.visibleKeys('agent:x')).toHaveLength(120)

    h.server.setRows(catalog.slice(0, 40))
    h.feeds.requestHead('agent:x', { forced: true })
    await h.settle()
    expect(h.visibleKeys('agent:x')).toEqual(keysOf(catalog.slice(0, 40)))

    h.feeds.requestHead('agent:x', { forced: true })
    await h.settle()
    expect(h.visibleKeys('agent:x')).toEqual(keysOf(catalog.slice(0, 40)))
    expect(h.feeds.catalogFeed('agent:x').hasMore).toBe(false)
  })

  it('S-58: a tail of the previous team neither pages nor blocks the new team', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 120))
    await h.start(['all'])
    h.server.holdCalls(true)
    h.feeds.loadMore('all')
    await h.settle()
    const [oldTail] = h.server.pending()

    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
    await h.settle()
    h.server.pending()[1]!.release()
    await h.settle()
    oldTail!.fail(errors.invalidCursor)
    await h.settle()
    h.server.holdCalls(false)
    h.feeds.loadMore('all')
    await h.settle()

    expect(h.visibleKeys('all')).toHaveLength(100)
    expect(h.feeds.catalogFeed('all').failureRow).toBeNull()
  })

  it('S-117: an agent added with its history spread through `all` is reachable by scrolling', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const ofA = sessions('a', 150, T0)
    // B's sessions interleave with A's from the top to below the loaded rows.
    const ofB = Array.from(
      { length: 200 },
      (_, n) => sessions('b', 1, T0 - n * 45_000 - 7_000, `b-${String(n).padStart(3, '0')}`)[0]!
    )
    h.server.setRows([...ofA, ...ofB])
    await h.start(['all'])
    for (let page = 0; page < 2; page += 1) {
      h.feeds.loadMore('all')
      await h.settle()
    }
    // Three pages loaded; B's rows in them are not listed yet.
    expect(h.visibleKeys('all').every(key => key.startsWith('a:'))).toBe(true)

    h.authority.agentNames = ['a', 'b']
    h.feeds.agentNamesChanged()
    await h.settle()
    // Scroll until the chain ends.
    for (let page = 0; page < 20 && h.feeds.catalogFeed('all').hasMore; page += 1) {
      h.feeds.loadMore('all')
      await h.settle()
    }

    expect(h.visibleKeys('all')).toEqual(keysOf([...ofA, ...ofB].sort(serverOrder)))
  })

  it('S-107: a tail of an agent removed and added again is not adopted', async () => {
    h = await createFeedsHarness({ agents: ['r'] })
    const catalog = sessions('r', 120)
    h.server.setRows(catalog)
    await h.start(['all', 'agent:r'])
    h.server.holdCalls(true)
    h.feeds.loadMore('agent:r')
    await h.settle()
    const [oldTail] = h.server.pending()

    h.authority.agentNames = []
    h.feeds.agentNamesChanged()
    h.authority.agentNames = ['r']
    h.feeds.mountFeed('agent:r')
    h.feeds.agentNamesChanged()
    await h.settle()
    expect(h.visibleKeys('agent:r')).toEqual([])
    expect(h.visibleKeys('all')).toEqual([])
    h.server
      .pending()
      .find(call => call.query.agent === 'r' && !call.query.cursor)!
      .release()
    await h.settle()
    oldTail!.release()
    await h.settle()

    expect(h.visibleKeys('agent:r')).toEqual(keysOf(catalog.slice(0, 50)))
    h.server.holdCalls(false)
    h.feeds.loadMore('agent:r')
    await h.settle()
    expect(h.visibleKeys('agent:r')).toEqual(keysOf(catalog.slice(0, 100)))
  })

  it('S-130: a tail landing after its chain broke leaves the retry row', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 60))
    await h.start(['agent:a'])
    h.server.holdCalls(true)
    h.feeds.loadMore('agent:a')
    await h.settle()
    const [tail] = h.server.pending()

    h.authority.blocked.add('a')
    h.authority.epochs.set('a', 1)
    h.authority.blocked.delete('a')
    h.feeds.releaseHosts(['a'])
    await h.settle()
    h.server.pending()[1]!.fail(errors.badGateway)
    await h.settle()
    tail!.release()
    await h.settle()

    expect(h.feeds.catalogFeed('agent:a').failureRow).toBe('broken')
  })
})

describe('holds and the access list', () => {
  it('S-42: rows of a Host released while a head flew are back at rest', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([...sessions('a', 3), ...sessions('b', 3)])
    h.authority.blocked.add('a')
    h.server.holdCalls(true)
    await h.start(['all'])

    h.authority.blocked.delete('a')
    h.authority.epochs.set('a', 1)
    h.feeds.releaseHosts(['a'])
    h.server.pending()[0]!.release()
    await h.settle()
    h.server.holdCalls(false)
    h.server.pending()[0]?.release()
    await h.settle()

    expect(h.visibleKeys('all')).toEqual(
      keysOf([...sessions('a', 3), ...sessions('b', 3)].sort(serverOrder))
    )
    expect(h.requests()).toEqual(['head', 'head'])
    // The first page was asked under the old authority of A: none of its A rows publish.
    expect(h.publications[0]?.items.map(item => item.agent)).toEqual(['b', 'b', 'b'])
  })

  it('S-142: a late failure of a removed feed’s head neither breaks nor frees the new feed', async () => {
    h = await createFeedsHarness({ agents: ['r'] })
    h.server.setRows(sessions('r', 60))
    h.server.holdCalls(true)
    await h.start(['agent:r'])
    const [oldHead] = h.server.pending()
    h.feeds.requestHead('agent:r', { forced: true })

    h.authority.agentNames = []
    h.feeds.agentNamesChanged()
    h.authority.agentNames = ['r']
    h.feeds.mountFeed('agent:r')
    h.feeds.agentNamesChanged()
    await h.settle()
    const [, newHead] = h.server.pending()
    oldHead!.fail(errors.badGateway)
    await h.settle()
    h.feeds.requestHead('agent:r', { forced: true })
    await h.settle()
    expect(h.server.pending()).toEqual([newHead])

    newHead!.release()
    await h.settle()
    h.server.pending()[0]?.release()
    await h.settle()
    const view = h.feeds.catalogFeed('agent:r')
    expect(view.failureRow).toBeNull()
    expect(view.hasMore).toBe(true)
  })

  it.each([
    ['success', 'release'],
    ['429', 'rateLimited'],
    ['502', 'badGateway'],
  ] as const)(
    'S-147 (%s): the old head of a re-added feed changes nothing in the new one',
    async (_label, outcome) => {
      h = await createFeedsHarness({ agents: ['r'] })
      const current = sessions('r', 3)
      const stale = dbRow('r', 'stale-only', T0 + 9_000)
      h.server.setRows(current)
      h.server.holdCalls(true)
      h.holdTombstones(true)
      await h.start(['agent:r'])
      const [oldHead] = h.server.pending()

      h.authority.agentNames = []
      h.feeds.agentNamesChanged()
      h.authority.agentNames = ['r']
      h.feeds.mountFeed('agent:r')
      h.feeds.agentNamesChanged()
      await h.settle()
      h.server.pending()[1]!.release()
      await h.settle()
      h.server.setRows([stale, ...current])
      if (outcome === 'release') oldHead!.release()
      else oldHead!.fail(outcome === 'rateLimited' ? errors.rateLimitedNoHeader : errors.badGateway)
      await h.settle()
      h.tombstoneCalls[0]!.release()
      await h.settle()

      expect(h.visibleKeys('agent:r')).toEqual(keysOf(current))
      expect(h.publications.flatMap(p => p.items.map(item => item.chatId))).not.toContain(
        'stale-only'
      )
      expect(h.feeds.feedState('agent:r')?.headFailures).toBe(0)
      expect(h.headFailures).toEqual([])
    }
  )
  it('S-147 (ready): the old head of a re-added feed publishes nothing once the mask is ready', async () => {
    h = await createFeedsHarness({ agents: ['r'] })
    const current = sessions('r', 3)
    h.server.setRows(current)
    await h.start(['agent:r'])
    h.server.holdCalls(true)
    h.feeds.requestHead('agent:r', { forced: true })
    await h.settle()
    const [oldHead] = h.server.pending()

    h.authority.agentNames = []
    h.feeds.agentNamesChanged()
    h.authority.agentNames = ['r']
    h.feeds.mountFeed('agent:r')
    h.feeds.agentNamesChanged()
    await h.settle()
    h.server.pending()[1]!.release()
    await h.settle()
    h.server.setRows([dbRow('r', 'stale-only', T0 + 9_000), ...current])
    oldHead!.release()
    await h.settle()

    expect(h.visibleKeys('agent:r')).toEqual(keysOf(current))
    expect(h.publications.flatMap(p => p.items.map(item => item.chatId))).not.toContain(
      'stale-only'
    )
  })
})

describe('the tombstone mask', () => {
  it('S-10b: a deleted chat never shows while the mask and the index are slow; a draft does', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'deleted-here')
        await store.deleteChat('a', 'deleted-here', SCOPE)
        await store.createChat('a', 'draft', { origin: 'local' })
      },
    })
    h.server.setRows([dbRow('a', 'deleted-here', T0), ...sessions('a', 2)])
    h.holdTombstones(true)
    h.holdIndexes(true)
    await h.start(['all'])
    const seen = new Set(h.visibleKeys('all'))

    h.tombstoneCalls[0]!.release()
    await h.settle()
    for (const key of h.visibleKeys('all')) seen.add(key)
    h.releaseIndexes()
    await h.settle()
    for (const key of h.visibleKeys('all')) seen.add(key)

    expect(seen.has('a:deleted-here')).toBe(false)
    expect(h.visibleKeys('all')).toContain('a:draft')
    expect(h.visibleKeys('all')).toEqual(expect.arrayContaining(keysOf(sessions('a', 2))))
    expect(h.publications.flatMap(p => p.items.map(item => item.chatId))).not.toContain(
      'deleted-here'
    )
  })

  it('S-10c: no head is published until the tombstone listing succeeds', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.failTombstones(2)
    await h.start(['all'])

    await h.settle(2_900)
    expect(h.visibleKeys('all')).toEqual([])
    expect(h.publications).toEqual([])

    await h.settle(200)
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
    expect(h.tombstoneCalls).toHaveLength(3)
  })

  it('a tombstone listing of the previous team does not open the new team’s mask', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.holdTombstones(true)
    await h.start(['all'])
    const [previousListing] = h.tombstoneCalls

    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
    await h.settle()
    previousListing!.release()
    await h.settle()
    expect(h.visibleKeys('all')).toEqual([])
    expect(h.publications).toEqual([])

    h.tombstoneCalls.at(-1)!.release()
    await h.settle()
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
  })

  it.each([
    ['publishes', 'release'],
    ['fails again', 'badGateway'],
  ] as const)(
    'S-141 (%s): a forced head that failed before the mask was ready runs after it',
    async (_label, second) => {
      h = await createFeedsHarness({ agents: ['a', 'b'] })
      h.server.setRows([...sessions('a', 2), ...sessions('b', 2)])
      h.failTombstones(1)
      await h.start(['all'])

      h.authority.blocked.add('a')
      h.authority.epochs.set('a', 1)
      h.authority.blocked.delete('a')
      h.server.failNext(errors.badGateway)
      h.feeds.releaseHosts(['a'])
      await h.settle()
      if (second === 'badGateway') h.server.failNext(errors.badGateway)
      await h.settle(1_000)

      if (second === 'release') {
        expect(h.visibleKeys('all').filter(key => key.startsWith('a:'))).toHaveLength(2)
        expect(h.feeds.catalogFeed('all').failureRow).toBeNull()
      } else {
        expect(h.feeds.catalogFeed('all').failureRow).toBe('broken')
      }
    }
  )
})

describe('rate limits and cooldown', () => {
  it('S-59: an outage spaces non-forced heads out', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.failNext(...Array.from({ length: 30 }, () => errors.badGateway))
    await h.start(['all'])

    for (let i = 0; i < 20; i += 1) {
      await h.settle(15_000)
      h.feeds.requestHead('all')
    }
    await h.settle()

    expect(h.requests().length).toBeLessThanOrEqual(4)
    expect(h.headFailures.length).toBe(h.requests().length)
  })

  it('S-59: a 429 on a tail holds back every feed’s head until Retry-After', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 80))
    await h.start(['all', 'agent:a'])
    const sent = h.server.calls.length

    h.server.failNext(await rateLimited('10'))
    h.feeds.loadMore('all')
    await h.settle()
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle(9_900)
    expect(h.server.calls.length).toBe(sent + 1)

    await h.settle(200)
    expect(h.server.calls.length).toBe(sent + 2)
  })

  it('S-105: the window never shortens, resets for another user, and ignores the old user', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(sessions('a', 2))
    h.server.holdCalls(true)
    await h.start(['all', 'agent:a', 'agent:b'])
    const heads = h.server.pending()
    heads[0]!.fail(await rateLimited('10'))
    heads[1]!.fail(await rateLimited('30'))
    heads[2]!.fail(await rateLimited('5'))
    await h.settle()
    const afterLimits = h.server.calls.length

    await h.settle(29_900)
    h.feeds.loadMore('all')
    expect(h.server.calls.length).toBe(afterLimits)
    await h.settle(200)
    expect(h.server.calls.length).toBeGreaterThan(afterLimits)

    const lateA = h.server.pending()[0]!
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()
    h.server
      .pending()
      .at(-1)!
      .fail(await rateLimited('120'))
    await h.settle()
    const beforeOtherUser = h.server.calls.length

    h.feeds.enterScope({ generation: 2, scope: 'user-b', sameUser: false })
    await h.settle()
    // The other user's entry heads go out at once, not after user A's window.
    expect(h.server.calls.length).toBeGreaterThan(beforeOtherUser)
    h.server
      .pending()
      .at(-1)!
      .fail(await rateLimited('60'))
    await h.settle()
    lateA.fail(await rateLimited('300'))
    await h.settle()

    expect(h.feeds.retryAfterUntil()).toBe(Date.now() + 60_000)
  })

  it('S-138: a 429 without a usable Retry-After waits at least 5 s', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.failNext(
      ...Array.from({ length: 4 }, () => [
        errors.rateLimitedNoHeader,
        errors.rateLimitedZero,
        errors.rateLimitedDate,
      ]).flat()
    )
    await h.start(['all'])
    await h.settle(19_999)

    const heads = h.server.calls.map(call => call.at)
    expect(heads.length).toBeLessThanOrEqual(4)
    for (let i = 1; i < heads.length; i += 1) {
      expect(heads[i]! - heads[i - 1]!).toBeGreaterThanOrEqual(5_000)
    }
    expect(Number.isFinite(h.feeds.retryAfterUntil())).toBe(true)
  })

  it('S-138 (tail): a tail with the same 429 waits at least 5 s too', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 80))
    await h.start(['all'])
    h.server.failNext(...Array.from({ length: 10 }, () => errors.rateLimitedNoHeader))
    const start = Date.now()

    for (let second = 0; second < 20; second += 1) {
      if (h.feeds.catalogFeed('all').canPaginate) h.feeds.loadMore('all')
      await h.settle(999)
    }

    const tails = h.server.calls.filter(call => call.query.cursor && call.at < start + 20_000)
    expect(tails.length).toBeLessThanOrEqual(4)
  })

  it('S-148: the facade accumulated during a rate-limited head goes out with the window', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 3))
    await h.start(['agent:a'])
    await h.settle(31_000)
    h.server.holdCalls(true)
    h.feeds.requestHead('agent:a', { facade: { rev: 1 } })
    await h.settle()
    const [head] = h.server.pending()

    h.feeds.releaseHosts(['a'])
    h.feeds.requestHead('agent:a', { facade: { rev: 2 } })
    head!.fail(await rateLimited('3'))
    await h.settle()
    h.server.holdCalls(false)
    const sent = h.server.calls.length
    // A Retry-After of 3 s still waits the 5 s floor.
    await h.settle(4_900)
    expect(h.server.calls.length).toBe(sent)

    await h.settle(200)
    expect(h.server.calls.length).toBe(sent + 1)
    expect(h.publications.at(-1)?.facade?.rev).toBe(2)
  })

  it('a facade kept while its feed was unmounted does not skip the back-off of a failed head', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.server.failNext(errors.badGateway)
    const unmount = h.feeds.mountFeed('agent:a')
    await h.start([])
    expect(h.requests('a')).toEqual(['head'])
    expect(h.feeds.catalogFeed('agent:a').failureRow).toBe('head')

    await h.settle(10_000)
    unmount()
    h.feeds.requestHead('agent:a', { facade: { rev: 2 } })
    h.feeds.mountFeed('agent:a')
    await h.settle()

    expect(h.requests('a')).toEqual(['head'])
    expect(h.facadeSettled).toEqual([])
    const view = h.feeds.catalogFeed('agent:a')
    expect(view.loading).toBe(false)
    expect(view.failureRow).toBe('head')

    view.refresh({ forced: true })
    await h.settle()
    expect(h.requests('a')).toEqual(['head', 'head'])
    expect(h.visibleKeys('agent:a')).toEqual(keysOf(sessions('a', 2)))
  })

  it('S-149: rate limits do not stretch the outage cooldown', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.server.failNext(
      ...Array.from({ length: 6 }, () => errors.rateLimitedNoHeader),
      errors.badGateway
    )
    await h.start(['all'])
    await h.settle(30_000)
    expect(h.server.calls).toHaveLength(7)
    const lastAttempt = h.server.calls.at(-1)!.at

    vi.setSystemTime(lastAttempt + 60_000)
    h.feeds.requestHead('all')
    await h.settle()

    expect(h.server.calls).toHaveLength(8)
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
  })
})

describe('forced heads before the mask is ready', () => {
  it('S-167: a failing forced head waits for the mask and runs once after it', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.holdTombstones(true)
    await h.start(['all'])
    expect(h.requests()).toEqual(['head'])
    h.server.failNext(...Array.from({ length: 50 }, () => errors.badGateway))

    h.feeds.releaseHosts(['a'])
    await h.settle(30_000)
    expect(h.requests()).toEqual(['head', 'head'])

    h.tombstoneCalls[0]!.release()
    await h.settle()
    expect(h.requests()).toEqual(['head', 'head', 'head'])
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
  })

  it('keeps the facade of a forced head that failed before the mask was ready', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.holdTombstones(true)
    await h.start(['all'])
    h.server.failNext(errors.badGateway)
    h.feeds.releaseHosts(['a'])
    await h.settle()

    // Past the cooldown of that failure, a facade load goes out with the waiting
    // forced intent, and fails too.
    await h.settle(61_000)
    h.server.failNext(errors.badGateway)
    h.feeds.requestHead('all', { facade: { rev: 7 } })
    await h.settle()
    expect(h.requests()).toEqual(['head', 'head', 'head'])

    h.tombstoneCalls[0]!.release()
    await h.settle()

    expect(h.publications[0]?.facade?.rev).toBe(7)
    expect(h.facadeSettled).toEqual([])
  })

  it('settles the newest facade when an older one waited before the mask was ready', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.holdTombstones(true)
    h.server.holdCalls(true)
    await h.start(['all'])
    h.feeds.requestHead('all', { facade: { rev: 1 } })
    h.feeds.releaseHosts(['a'])
    h.server.pending()[0]!.release()
    await h.settle()
    h.feeds.requestHead('all', { facade: { rev: 2 } })

    h.tombstoneCalls[0]!.release()
    await h.settle()
    for (const call of h.server.pending()) call.release()
    await h.settle()

    const facades = [
      ...h.publications.map(p => p.facade?.rev),
      ...h.facadeSettled.map(s => s.facade.rev),
    ].filter(rev => rev !== undefined)
    expect(facades).toEqual([2])
  })
})

describe('late answers of another generation', () => {
  it.each([
    ['fails', 'badGateway'],
    ['is rate limited', 'rateLimited'],
  ] as const)(
    'S-136: a forced head of the previous scope that %s leaves the new feed alone',
    async (_l, outcome) => {
      h = await createFeedsHarness({ agents: ['a'] })
      h.server.setRows(sessions('a', 80))
      await h.start(['all'])
      h.server.holdCalls(true)
      h.feeds.releaseHosts(['a'])
      await h.settle()
      const [oldForced] = h.server.pending()

      h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true })
      await h.settle()
      h.server.pending()[1]!.release()
      await h.settle()
      oldForced!.fail(outcome === 'badGateway' ? errors.badGateway : await rateLimited('30'))
      await h.settle()

      const view = h.feeds.catalogFeed('all')
      expect(view.hasMore).toBe(true)
      expect(view.failureRow).toBeNull()
      expect(h.feeds.feedState('all')?.deferred).toBeNull()
      expect(h.feeds.retryAfterUntil()).toBeNull()
    }
  )
})

describe('engine rules without a scenario of their own', () => {
  it('stops paging after a failed tail until the retry', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 120))
    await h.start(['all'])
    h.server.failNext(errors.badGateway)

    await autopage('all', 5)
    expect(h.requests()).toEqual(['head', 'tail'])
    expect(h.feeds.catalogFeed('all').failureRow).toBe('tail')

    h.feeds.retryTail('all')
    await autopage('all', 5)
    expect(h.visibleKeys('all')).toHaveLength(120)
  })

  it('keeps local rows of a held agent through a head and shows them on release', async () => {
    const old = '2026-11-01T10:00:00.000Z'
    h = await createFeedsHarness({
      agents: ['a', 'b'],
      local: async store => {
        await store.createChat('a', 'kept-local', { title: 'Old', updatedAt: old })
      },
    })
    h.server.setRows([dbRow('a', 'served', T0), ...sessions('b', 2)])
    h.authority.blocked.add('a')
    await startWithIndexFirst(['all'])
    expect(h.publications).toHaveLength(1)

    h.authority.blocked.delete('a')

    expect(h.visibleKeys('all')).toContain('a:kept-local')
  })

  it('keeps the active chat in its own agent feed only', async () => {
    h = await createFeedsHarness({
      agents: ['x'],
      local: async store => {
        await store.createChat('x', 'active', { updatedAt: '2026-11-01T10:00:00.000Z' })
      },
    })
    h.server.setRows(sessions('x', 2))
    h.authority.activeKey = 'x:active'
    await startWithIndexFirst(['all', 'agent:x'])

    expect(h.visibleKeys('agent:x')).toContain('x:active')
    expect(h.visibleKeys('all')).not.toContain('x:active')
  })

  it('adds only local candidates from an index that lands after the head', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'draft', { origin: 'local' })
        await store.createChat('a', 'old-local', { updatedAt: '2026-11-01T10:00:00.000Z' })
      },
    })
    h.server.setRows(sessions('a', 2))
    h.holdIndexes(true)
    await h.start(['all'])
    h.releaseIndexes()
    await h.settle()

    expect(h.visibleKeys('all')).toContain('a:draft')
    expect(h.visibleKeys('all')).not.toContain('a:old-local')
  })

  it('loads an empty access list without a request', async () => {
    h = await createFeedsHarness({ agents: [] })
    await h.start(['all'])

    expect(h.server.calls).toEqual([])
    expect(h.feeds.catalogFeed('all').loading).toBe(false)
    expect(h.feeds.catalogFeed('all').headState).toBe('loaded')
  })

  it('sends no head before menu data, then one per mounted feed', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.feeds.mountFeed('agent:a')
    h.feeds.enterScope({ generation: 1, scope: 'scope-a', sameUser: true })
    // Mounted after the scope entry: no deferred head of its own.
    h.feeds.mountFeed('all')
    h.feeds.requestHead('agent:a', { facade: { rev: 3 } })
    await h.settle()
    expect(h.server.calls).toEqual([])

    h.feeds.setLoadMenuData(true)
    await h.settle()

    expect(h.requests()).toEqual(['head'])
    expect(h.requests('a')).toEqual(['head'])
    expect(h.publications.find(p => p.key === 'agent:a')?.facade?.rev).toBe(3)
  })

  it('sends the forced head a release left on an unmounted feed when it mounts', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    await h.start(['all'])
    const unmount = h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a')
    await h.settle()
    unmount()
    const before = h.requests('a').length

    h.feeds.releaseHosts(['a'])
    await h.settle()
    expect(h.requests('a')).toHaveLength(before)

    h.feeds.mountFeed('agent:a')
    await h.settle()
    expect(h.requests('a')).toHaveLength(before + 1)
  })

  it('settles a facade in cooldown against the published view, without a head', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    await h.start(['agent:a'])
    const sent = h.server.calls.length

    h.feeds.requestHead('agent:a', { facade: { rev: 4 } })
    await h.settle()

    expect(h.server.calls).toHaveLength(sent)
    expect(h.facadeSettled).toEqual([{ key: 'agent:a', facade: { rev: 4 } }])
  })

  it('reports a first head that failed as failed, not loading', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.failNext(errors.badGateway)
    await h.start(['all'])

    const view = h.feeds.catalogFeed('all')
    expect(view.headState).toBe('failed')
    expect(view.loading).toBe(false)
  })

  it('shows a first head that failed as a retry row, and its retry as loading until it lands', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.server.failNext(errors.badGateway)
    await h.start(['all'])
    const failed = h.feeds.catalogFeed('all')
    expect(failed.rows).toEqual([])
    expect(failed.loading).toBe(false)
    expect(failed.failureRow).toBe('head')

    h.server.holdCalls(true)
    failed.refresh({ forced: true })
    await h.settle()
    const retrying = h.feeds.catalogFeed('all')
    expect(retrying.loading).toBe(true)
    expect(retrying.failureRow).toBeNull()

    h.server.holdCalls(false)
    for (const call of h.server.pending()) call.release()
    await h.settle()
    const loaded = h.feeds.catalogFeed('all')
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
    expect(loaded.loading).toBe(false)
    expect(loaded.failureRow).toBeNull()
  })

  it('shows the retry of a failed first head as loading while its page waits for the mask', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 2))
    h.server.failNext(errors.badGateway)
    h.holdTombstones(true)
    await h.start(['all'])
    expect(h.feeds.catalogFeed('all').failureRow).toBe('head')

    h.feeds.catalogFeed('all').refresh({ forced: true })
    await h.settle()
    const parked = h.feeds.catalogFeed('all')
    expect(parked.loading).toBe(true)
    expect(parked.failureRow).toBeNull()

    h.tombstoneCalls[0]!.release()
    await h.settle()
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
    expect(h.feeds.catalogFeed('all').failureRow).toBeNull()
  })

  it('drops a tail of the replaced chain even when the new head kept its cursor', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    const catalog = sessions('a', 120)
    h.server.setRows(catalog)
    await h.start(['all'])
    h.server.holdCalls(true)
    h.feeds.loadMore('all')
    await h.settle()
    const [oldTail] = h.server.pending()

    // A session the outbox lands late, below the loaded rows, with no new activity.
    const late = dbRow('a', 'a-late', T0 - 70_500)
    h.server.addRows([late])
    h.feeds.requestHead('all', { forced: true })
    await h.settle()
    h.server.pending()[1]!.release()
    await h.settle()
    oldTail!.releaseAsSent()
    await h.settle()
    h.server.holdCalls(false)
    await autopage('all', 4)

    expect(h.visibleKeys('all')).toContain('a:a-late')
  })

  it('a tail that pages on clears the refused-cursor streak', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 300))
    await h.start(['all'])
    h.server.failNext(errors.invalidCursor)
    h.feeds.loadMore('all')
    await h.settle()
    h.feeds.loadMore('all')
    await h.settle()

    h.server.failNext(errors.invalidCursor)
    h.feeds.loadMore('all')
    await h.settle()

    const view = h.feeds.catalogFeed('all')
    expect(view.failureRow).toBeNull()
    expect(view.canPaginate).toBe(true)
  })

  it('sends nothing and tells nobody anything once disposed', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(sessions('a', 80))
    await h.start(['all'])
    h.server.holdCalls(true)
    h.feeds.loadMore('all')
    h.feeds.requestHead('all', { forced: true })
    await h.settle()
    // A forced trigger while the head flies leaves a deferred head behind it.
    h.feeds.requestHead('all', { forced: true })
    const sent = h.server.calls.length
    const tombstoneReads = h.tombstoneCalls.length

    h.feeds.dispose()
    const changesAtDispose = h.changes.count
    for (const call of h.server.pending()) call.release()
    h.feeds.agentNamesChanged()
    h.feeds.mountFeed('agent:a')
    h.feeds.setLoadMenuData(false)
    h.feeds.setLoadMenuData(true)
    h.feeds.retryTail('all')
    h.feeds.catalogFeed('all').refresh({ forced: true })
    h.feeds.enterScope({ generation: 9, scope: 'scope-z', sameUser: false })
    await h.settle(60_000)

    expect(h.server.calls).toHaveLength(sent)
    expect(h.tombstoneCalls).toHaveLength(tombstoneReads)
    expect(h.changes.count).toBe(changesAtDispose)
  })

  it('S-116: a tail sent before a Host hold and release keeps none of its rows', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    const aRows = sessions('a', 80)
    h.server.setRows([...aRows, ...sessions('b', 10, T0 - 200_000)])
    await h.start(['all'])
    h.server.holdCalls(true)
    h.feeds.loadMore('all')
    await h.settle()
    const [tail] = h.server.pending()

    h.authority.blocked.add('a')
    h.authority.epochs.set('a', 1)
    h.authority.blocked.delete('a')
    tail!.release()
    await h.settle()

    expect(h.publications.at(-1)?.kind).toBe('tail')
    expect(h.publications.at(-1)?.items.filter(item => item.agent === 'a')).toEqual([])
    // The filter is per row: B's authority did not change, so its rows stay.
    expect(h.visibleKeys('all')).toEqual(
      keysOf([...aRows.slice(0, 50), ...sessions('b', 10, T0 - 200_000)])
    )
  })

  it('keeps a feed mounted across the access list dropping and adding its agent', async () => {
    h = await createFeedsHarness({ agents: ['x'] })
    h.server.setRows(sessions('x', 3))
    await h.start(['all'])
    const first = h.feeds.mountFeed('agent:x')
    h.feeds.mountFeed('agent:x')
    h.feeds.requestHead('agent:x')
    await h.settle()

    h.authority.agentNames = []
    h.feeds.agentNamesChanged()
    h.authority.agentNames = ['x']
    h.feeds.agentNamesChanged()
    await h.settle()
    first()
    const before = h.requests('x').length
    h.feeds.requestHead('agent:x', { forced: true })
    await h.settle()

    expect(h.requests('x')).toHaveLength(before + 1)
    expect(h.visibleKeys('agent:x')).toEqual(keysOf(sessions('x', 3)))
  })

  it('S-160: an agent with an unreadable index is held back until it reads again', async () => {
    h = await createFeedsHarness({ agents: ['a', 'r'] })
    h.server.setRows([...sessions('a', 2), ...sessions('r', 2)])
    // An index written by a newer app version: the store refuses to read it.
    await fs.mkdir(h.agentDir('r'), { recursive: true })
    const futureIndex = join(h.agentDir('r'), 'index.json')
    await fs.writeFile(futureIndex, JSON.stringify({ version: 99, chats: [] }))
    await h.start(['all'])

    expect(h.feeds.mask().failedAgents).toEqual(new Set(['r']))
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))
    await h.settle(1_000)
    expect(h.tombstoneCalls).toHaveLength(2)
    expect(h.visibleKeys('all')).toEqual(keysOf(sessions('a', 2)))

    await fs.rm(futureIndex)
    const before = h.requests().length
    await h.settle(2_000)

    expect(h.requests()).toHaveLength(before + 1)
    expect(h.visibleKeys('all')).toEqual(
      keysOf([...sessions('a', 2), ...sessions('r', 2)].sort(serverOrder))
    )
  })

  it('S-160: rows of an unreadable agent stay hidden while its index cannot be read', async () => {
    h = await createFeedsHarness({
      agents: ['a', 'r'],
      local: async store => {
        await store.createChat('r', 'local-only', { origin: 'local' })
      },
    })
    h.server.setRows(sessions('a', 2))
    h.holdTombstones(true)
    await h.start(['all'])
    expect(h.visibleKeys('all')).toContain('r:local-only')

    const futureIndex = join(h.agentDir('r'), 'index.json')
    await fs.writeFile(futureIndex, JSON.stringify({ version: 99, chats: [] }))
    h.tombstoneCalls[0]!.release()
    await h.settle()

    expect(h.visibleKeys('all')).not.toContain('r:local-only')
  })

  it('settles the facade of a load that finds no agents', async () => {
    h = await createFeedsHarness({ agents: [] })
    await h.start(['agent:x'])

    h.feeds.requestHead('agent:x', { facade: { rev: 5 } })

    expect(h.server.calls).toEqual([])
    expect(h.facadeSettled).toEqual([{ key: 'agent:x', facade: { rev: 5 } }])
  })

  it('sends no head for an agent feed whose agent left the access list', async () => {
    h = await createFeedsHarness({ agents: ['a', 'r'] })
    h.server.setRows([...sessions('a', 2), ...sessions('r', 2)])
    await h.start(['all', 'agent:r'])
    h.authority.agentNames = ['a']
    h.feeds.agentNamesChanged()
    await h.settle()
    const before = h.requests('r').length

    h.feeds.catalogFeed('agent:r').refresh({ forced: true })
    h.feeds.releaseHosts(['r'])
    h.feeds.setLoadMenuData(false)
    h.feeds.setLoadMenuData(true)
    await h.settle()
    h.authority.agentNames = ['a', 'r']
    await h.settle(60_000)

    // Nothing asked while R was out, and no intent left over to fire later.
    expect(h.requests('r')).toHaveLength(before)
    expect(h.feeds.feedState('agent:r')?.deferred).toBeNull()
  })
})
