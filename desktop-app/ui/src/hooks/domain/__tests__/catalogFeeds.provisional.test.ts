import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/** A provisional row and the page another feed already has (G1 r3 col-1). */

const T0 = Date.parse('2026-12-01T12:00:00Z')
let h: FeedsHarness

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(T0 + 60_000)
})

afterEach(() => {
  h?.feeds.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const rowIn = (key: CatalogFeedKey, chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)

describe('a provisional row opened from another feed', () => {
  // Opening a session from Latest (`all`) into an agent feed that has no head
  // yet: the provisional row shows the server's title `all` observed.
  it('shows the title the other feed observed, before its own feed has a head', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'Server title' }), dbRow('b', 'b-1', T0 - 1000)])
    await h.start(['all'])
    // The agent feed mounts (E-MT) and its head is held.
    h.server.holdCalls(true)
    h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()
    // Witness: `all` shows the server's title; the agent feed has no head and no row.
    expect(rowIn('all', 'k')).toMatchObject({ title: 'Server title', titleSource: 'server' })
    expect(h.feeds.feedState('agent:a')?.lastHeadPublishedAt).toBeNull()

    h.feeds.upsertProvisionalEntry('a', 'k', 'Server title')

    expect(rowIn('agent:a', 'k')).toMatchObject({ title: 'Server title', titleSource: 'server' })
  })

  // G1 r4 col-2: the agent feed already shows the chat from the index (its
  // provisional view before its first head); the provisional row still takes
  // the newer observation `all` has.
  it('also over a row the agent feed shows from the index before its head', async () => {
    h = await createFeedsHarness({
      agents: ['a', 'b'],
      local: async store => {
        await store.createChat('a', 'k', { title: 'Saved', updatedAt: new Date(T0).toISOString() })
      },
    })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'Server title' }), dbRow('b', 'b-1', T0 - 1000)])
    await h.start(['all'])
    h.server.holdCalls(true)
    h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()
    // Witness: the agent feed shows the index's title, with no head yet.
    expect(rowIn('agent:a', 'k')).toMatchObject({ title: 'Saved', titleSource: 'local' })
    expect(h.feeds.feedState('agent:a')?.lastHeadPublishedAt).toBeNull()

    h.feeds.upsertProvisionalEntry('a', 'k', 'Server title')

    expect(rowIn('agent:a', 'k')).toMatchObject({ title: 'Server title', titleSource: 'server' })
  })
})
