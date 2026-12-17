import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { rateLimited } from './__fixtures__/fakeCatalogServer'

/** G0 premises of mini-spec 19 checked on the engine. */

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
  vi.unstubAllGlobals()
})

const titleIn = (key: CatalogFeedKey, chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)?.title

describe('G0 of mini-spec 19 on the engine', () => {
  // G0-24 (F-12, 19-85): while the 429 window is open, an agent feed created
  // again shows its index rows next to `all`, which keeps the page; once the
  // window opens, the deferred head brings the agent feed into line.
  it('G0-24: the deferred head lines the feeds up after the 429 window', async () => {
    h = await createFeedsHarness({
      agents: ['a', 'b'],
      local: async store => {
        await store.createChat('a', 'k', { title: 'Saved', updatedAt: new Date(T0).toISOString() })
      },
    })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'S1' }), dbRow('b', 'b-1', T0 - 1000)])
    await h.start(['all', 'agent:a'])
    // Witness: both feeds show the server's title.
    expect([titleIn('all', 'k'), titleIn('agent:a', 'k')]).toEqual(['S1', 'S1'])

    // E-AN: a leaves the list; when it comes back, `all`'s head gets the page
    // and the agent feed's head (a new feed, from the index) meets a 429.
    h.authority.agentNames = ['b']
    h.feeds.agentNamesChanged()
    await h.settle()
    h.server.holdCalls(true)
    h.authority.agentNames = ['a', 'b']
    h.feeds.agentNamesChanged()
    await h.settle()
    for (const call of h.server.pending()) {
      if (call.query.agent === 'a') call.fail(limited)
      else call.release()
    }
    h.server.holdCalls(false)
    await h.settle()

    // In the window: the agent feed is the index's, `all` keeps the page (F-12).
    expect(h.feeds.retryAfterUntil()).not.toBeNull()
    expect(titleIn('agent:a', 'k')).toBe('Saved')
    expect(titleIn('all', 'k')).toBe('S1')

    await h.settle(31_000)

    expect([titleIn('all', 'k'), titleIn('agent:a', 'k')]).toEqual(['S1', 'S1'])
  })
})

describe('CE9 (iteration 9)', () => {
  // T-5 · same shape as CE6 (F-11) with the agent in the list. After a scope
  // change both feeds start over; `all`'s head is answered before the first
  // send reaches the catalog, so it does not list k2. The send finds no row in
  // any feed and inserts one with no page behind it; the agent feed's head,
  // answered after, lists k2. `all` keeps its row out of chain (D) until its
  // next head: F-11 names only the agent-out-of-the-list case.
  it.fails(
    'CE9: a first send no feed holds yet, with all’s head answered before it (T-5)',
    async () => {
      const fillers = Array.from({ length: 55 }, (_, i) =>
        dbRow('f', `f-${String(i).padStart(3, '0')}`, T0 - (i + 1) * 1000)
      )
      h = await createFeedsHarness({ agents: ['a', 'f'] })
      h.server.setRows([...fillers, dbRow('a', 'k2', T0 - 3_600_000, { title: 'S2' })])
      await h.start(['all', 'agent:a'])

      // E-SC: the feeds start over; their heads are held.
      h.server.holdCalls(true)
      h.feeds.enterScope({
        generation: 2,
        scope: 'scope-b',
        sameUser: true,
        authorityScope: { environmentKey: 'env-test', userId: 'user-test', teamId: 'team-a' },
      })
      await h.settle()
      // `all`'s head is answered first: k2 is beyond its first page.
      h.server
        .pending()
        .find(call => !call.query.agent)!
        .release()
      await h.settle()
      // The first send: the chat's entry, its row, and the catalog moves it up.
      const meta = await h.track(h.store.createChat('a', 'k2', {}))
      h.feeds.appendNewEntry('a', meta)
      h.server.setRows([...fillers, dbRow('a', 'k2', Date.now(), { title: 'S2' })])
      // The agent feed's head is answered after: it lists k2.
      h.server.holdCalls(false)
      for (const call of h.server.pending()) call.release()
      await h.settle()

      // Witness: the agent feed shows the server's title.
      expect(titleIn('agent:a', 'k2')).toBe('S2')
      expect(titleIn('all', 'k2')).toBe('S2')
    }
  )
})
