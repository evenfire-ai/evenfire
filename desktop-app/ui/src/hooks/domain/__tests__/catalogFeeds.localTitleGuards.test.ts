import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { rateLimited } from './__fixtures__/fakeCatalogServer'

/**
 * Adversarial counterexamples against the feeds engine, kept as replays. Two
 * of them are closed by the local titles' own guard. The hydration-snapshot and
 * provisional-row cases changed meaning once only renames write the local
 * title: they now pin that a navigation and a hydration do not. The 429 case is
 * closed by the head loadChatList asks for when it runs out of index reads.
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
  vi.unstubAllGlobals()
})

const rowIn = (key: CatalogFeedKey, chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)

/** k of agent a, untitled on the server (Sv null). */
function catalog(): SessionCatalogDbRow[] {
  return [dbRow('a', 'k', T0 - 1000, { title: null }), dbRow('b', 'b-1', T0 - 2000)]
}

describe('a writer that lands after its agent left the access list', () => {
  it('leaves no local title behind', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(catalog())
    await h.start(['agent:a'])

    // E-AN: a leaves the access list (V13 keys of a are dropped).
    h.authority.agentNames = ['b']
    h.feeds.agentNamesChanged()
    await h.settle()
    // The tail of a rename's applyLocalTitleOnly (or a hydration's upsert) lands now:
    // `mayWrite` checks scope, hold and tombstone, not the access list.
    h.feeds.applyTitle('a', 'k', 'Late write')
    // a comes back.
    h.authority.agentNames = ['a', 'b']
    h.feeds.agentNamesChanged()
    await h.settle()

    expect(rowIn('agent:a', 'k')).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
  })
})

describe('a rollback that lands while the host is held', () => {
  it('does not leave the refused title once the host is released', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'k', {
          title: 'Old',
          updatedAt: new Date(T0 - 1000).toISOString(),
        })
      },
    })
    h.server.setRows(catalog())
    await h.start(['agent:a'])

    // E-RN: the rename's own local write (P is pending meanwhile; omitted: it leaves on the 4xx).
    h.feeds.applyTitle('a', 'k', 'Refused')
    // E-HO: the host is held while the PATCH is out.
    h.authority.blocked.add('a')
    h.feeds.hideAgent('a')
    // E-RB (client-error branch: no blocked/epoch guard): reject, then the rollback writes
    // `Old` to disk and calls applyTitle, which `mayWrite` drops because the host is held.
    await h.store.renameChat('a', 'k', 'Old')
    h.feeds.applyTitle('a', 'k', 'Old')
    // Release: forced head.
    h.authority.blocked.delete('a')
    h.feeds.releaseHosts(['a'])
    await h.settle()

    const row = rowIn('agent:a', 'k')
    expect(row?.title).not.toBe('Refused')
    expect(row).toMatchObject({ title: 'Old' })
  })
})

describe('the head loadChatList asks for, issued inside a 429 window', () => {
  it('leaves once the window opens, so the feed does not stay loading', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(catalog())
    // The boot head of `all` is rate limited: a 30 s window for every head of the user.
    h.server.failNext(limited)
    await h.start(['all'])
    // E-MT: the selected agent's feed mounts (drain: nothing deferred).
    h.feeds.mountFeed('agent:a')
    // loadChatList exhausted its index reads → requestHead(agent:a), not forced, no facade.
    h.feeds.requestHead('agent:a')
    await h.settle(31_000)
    await h.settle(31_000)

    // Witness: the window was set by the 429 of `all` and `all` went out again after it.
    expect(h.requests()).toEqual(['head', 'head'])
    expect(h.requests('a')).toContain('head')
    expect(h.feeds.catalogFeed('agent:a').loading).toBe(false)
  })
})

describe('controls', () => {
  it('r1-2 without the hold: the rollback wins', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'k', {
          title: 'Old',
          updatedAt: new Date(T0 - 1000).toISOString(),
        })
      },
    })
    h.server.setRows(catalog())
    await h.start(['agent:a'])
    h.feeds.applyTitle('a', 'k', 'Refused')
    h.feeds.applyTitle('a', 'k', 'Old')
    expect(rowIn('agent:a', 'k')).toMatchObject({ title: 'Old' })
  })
  it('without the 429: the head loadChatList asks for leaves', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows(catalog())
    await h.start(['all'])
    h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a')
    await h.settle()
    expect(h.requests('a')).toEqual(['head'])
  })
})

describe('a hydration snapshot over a navigation title (only renames write the local title)', () => {
  it('neither the navigation nor the hydration writes the chat title: the disk entry shows', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      // The existing entry, from an earlier hydration while the server had no title.
      local: async store => {
        await store.createChat('a', 'k', {
          title: 'New Chat',
          updatedAt: new Date(T0 - 86_400_000).toISOString(),
        })
      },
    })
    // k is not on the agent's first page (Sv null in agent:a).
    h.server.setRows([dbRow('b', 'b-1', T0 - 2000)])
    await h.start(['agent:a'])

    // E-PV: a deep link / notification opens k with a title: only the row joins.
    h.feeds.upsertProvisionalEntry('a', 'k', 'Server title')
    // E-HY over the existing entry.
    const meta = (await h.store.getIndex('a')).chats.find(chat => chat.id === 'k')!
    h.feeds.upsertHydratedEntry('a', meta, meta.title)

    expect(rowIn('agent:a', 'k')).toMatchObject({ title: 'New Chat', titleSource: 'local' })
  })
})

describe('a provisional row with no agent feed (only renames write the local title)', () => {
  it('does not make the navigation title the chat title in any feed', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(catalog())
    await h.start(['all'])
    // Witness: no feed of agent a exists; `all` lists k untitled.
    expect(h.feeds.feedState('agent:a')).toBeUndefined()
    expect(rowIn('all', 'k')).toMatchObject({ titleSource: 'placeholder' })

    h.feeds.upsertProvisionalEntry('a', 'k', 'From a deep link')

    expect(rowIn('all', 'k')).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
  })
})
