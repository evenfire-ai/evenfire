import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { rateLimited } from './__fixtures__/fakeCatalogServer'

/**
 * A feed shows "loading" only while its agent is listed and a head of it is
 * in flight or owed (L-4): an agent feed whose agent left the list is not
 * loading, and a first head asked inside a 429 window, or answered 429 itself,
 * goes out again when the window ends.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')
let h: FeedsHarness
let limited: Error

beforeAll(async () => {
  limited = await rateLimited('30')
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(T0 + 60_000)
})

afterEach(() => {
  h?.feeds.dispose()
  vi.useRealTimers()
})

/** L-4 at rest: loading only with a head in flight, parked or owed. */
function loadingIsOwed(key: 'agent:a') {
  const state = h.feeds.feedState(key)
  const loading = h.feeds.catalogFeed(key).loading
  const owed =
    state !== undefined &&
    (state.headInFlight !== null || state.pendingHead !== null || state.deferred !== null)
  return { loading, owed }
}

describe('an agent feed whose agent left the access list (S-19-5a)', () => {
  it('is not loading while its agent is out, and loads when the agent comes back', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'S' }), dbRow('b', 'm', T0)])
    await h.start(['all', 'agent:a'])
    expect(h.feeds.catalogFeed('agent:a').rows.map(row => row.chatId)).toEqual(['k'])

    h.authority.agentNames = ['b']
    h.feeds.agentNamesChanged()
    await h.settle()

    expect(h.feeds.catalogFeed('agent:a')).toMatchObject({ loading: false, rows: [] })
    expect(h.requests('a')).toEqual(['head'])

    h.authority.agentNames = ['a', 'b']
    h.feeds.agentNamesChanged()
    await h.settle()

    expect(h.feeds.catalogFeed('agent:a').rows.map(row => row.chatId)).toEqual(['k'])
    expect(h.requests('a')).toEqual(['head', 'head'])
  })
})

describe('the head loadChatList asks for when it runs out of index reads (E-IF)', () => {
  it('asked inside a 429 window, it goes out when the window ends (S-19-5d)', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'S' })])
    // The boot head of `all` is rate limited: a 30 s window for every head of the user.
    h.server.failNext(limited)
    await h.start(['all'])
    // E-MT: the selected agent's feed mounts (drain: nothing deferred).
    h.feeds.mountFeed('agent:a')
    // E-IF: not forced, no facade.
    h.feeds.requestHead('agent:a')
    await h.settle()
    // Witness: the window holds the head back, and the feed says so.
    expect(h.requests('a')).toEqual([])
    expect(loadingIsOwed('agent:a')).toEqual({ loading: true, owed: true })

    await h.settle(31_000)
    await h.settle(31_000)

    expect(h.requests('a')).toEqual(['head'])
    expect(h.feeds.catalogFeed('agent:a')).toMatchObject({ loading: false })
    expect(h.feeds.catalogFeed('agent:a').rows.map(row => row.chatId)).toEqual(['k'])
  })

  it('answered 429 itself as the feed’s first head, it goes out again after the window (S-19-5e)', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'S' })])
    await h.start([])
    // E-MT after menu data: mounting only drains.
    h.feeds.mountFeed('agent:a')
    expect(h.feeds.catalogFeed('agent:a').loading).toBe(true)
    h.server.failNext(limited)
    h.feeds.requestHead('agent:a')
    await h.settle()
    // Witness: the head went out and got the 429.
    expect(h.requests('a')).toEqual(['head'])
    expect(loadingIsOwed('agent:a')).toEqual({ loading: true, owed: true })

    await h.settle(31_000)
    await h.settle(31_000)

    expect(h.requests('a')).toEqual(['head', 'head'])
    expect(h.feeds.catalogFeed('agent:a').rows.map(row => row.chatId)).toEqual(['k'])
    expect(loadingIsOwed('agent:a')).toEqual({ loading: false, owed: false })
  })
})
