import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { rateLimited } from './__fixtures__/fakeCatalogServer'

/**
 * G1 r2 of mini-spec 19 (red-team), copied as replays and adapted to D-169
 * (only a rename and its rollback write the chat's local title; the
 * navigation no longer calls `applyTitle`, and `chat:create` no longer answers
 * `created`: a fresh hydration puts its first-turn title into `createChat`).
 * r2-1 and r2-2 are closed by D-169. r2-3 is closed by C19-7. r2-4 now pins the producer side of
 * D-169: the first-turn title is on disk from the entry's birth.
 */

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

describe('G1-19-r2', () => {
  /**
   * G1-19-r2-1. SidebarNav (latest sessions) and AllSessionsPage open a session
   * with `title: session.title`: the title the list SHOWS. For an untitled
   * server session that is the placeholder. `useAgentChatController` passes it
   * to `upsertProvisionalEntry` and, after `loadChatList`, to `applyEntryTitle`
   * (→ `applyTitle`). Both write V13, so the placeholder becomes a `local`
   * title, `catalogTitle` returns it, and the hydration's `createChat` stores it
   * on disk: the entry is not born `New Chat` and the first-turn auto-title
   * never runs. In the base, `catalogTitle` compared the string with the
   * placeholder and answered null.
   */
  it('r2-1: opening an untitled session from the list makes its placeholder a title (T-4, 19-06)', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: null })])
    await h.start(['all', 'agent:a'])

    const shown = rowIn('all', 'k')!
    // Witness: the list shows the placeholder and `catalogTitle` does not store it.
    expect(shown).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
    expect(h.feeds.catalogTitle('a', 'k')).toBeNull()

    // The click: onSelectChatAgent('a', { chatId: 'k', title: session.title }).
    // D-169: the controller only joins the row; it no longer calls `applyTitle`.
    h.feeds.upsertProvisionalEntry('a', 'k', shown.title)

    // Hydration: `createChat(agent, k, { title: catalogEntryFor(k).title })`.
    const catalogTitle = h.feeds.catalogTitle('a', 'k')
    const meta = await h.track(
      h.store.createChat('a', 'k', catalogTitle ? { title: catalogTitle } : {})
    )

    expect({
      source: rowIn('all', 'k')?.titleSource,
      catalogTitle,
      diskTitle: meta.title,
      // D-169: a fresh hydration names the entry with its first turn when the
      // catalog has no title for it.
      autoTitleRuns: catalogTitle === null,
    }).toEqual({
      source: 'placeholder',
      catalogTitle: null,
      diskTitle: 'New Chat',
      autoTitleRuns: true,
    })
  })

  /**
   * G1-19-r2-2. Same producer, pending rename: the list shows P; the click
   * writes P into V13. If the rename's local write then fails (`restore`, no
   * predecessor) nothing rolls V13 back: the title the user's rename never
   * wrote to disk nor sent stays as `local` (visible with Sv null).
   */
  it('r2-2: a click while a rename is pending keeps its title after restore', async () => {
    let pending: { title: string; state: 'in-flight' } | null = null
    h = await createFeedsHarness({
      agents: ['a', 'b'],
      pendingRename: (agent, chatId) => (agent === 'a' && chatId === 'k' ? pending : null),
      local: async store => {
        await store.createChat('a', 'k', { title: 'Saved' })
      },
    })
    h.server.setRows([dbRow('a', 'k', T0, { title: null })])
    await h.start(['all', 'agent:a'])
    expect(rowIn('all', 'k')?.title).toBe('Saved')

    // Rename registered (alta before the first await): the list shows P.
    pending = { title: 'Renamed', state: 'in-flight' }
    const shown = rowIn('all', 'k')!
    expect(shown).toMatchObject({ title: 'Renamed', titleSource: 'pending' })
    // The user opens the chat from the list while the binding/disk write is out.
    // D-169: only the row joins.
    h.feeds.upsertProvisionalEntry('a', 'k', shown.title)
    // `renameChat` fails → `restore(key, entry, undefined)`: no pending, no settled.
    pending = null

    expect(rowIn('all', 'k')).toMatchObject({ title: 'Saved', titleSource: 'local' })
  })

  /**
   * G1-19-r2-4, after D-169. The first-turn title goes into `createChat`, so a
   * hydration that stops after it (navigation away, host held, a newer
   * reconcile run) still leaves the chat named on disk for the next one.
   */
  it('r2-4: a hydration that stops after createChat leaves its first-turn title on disk', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    await h.track(h.store.createChat('a', 'k', { title: 'remote question' }))
    // The first hydration returns here (`!isActive()` / `!mayHydrate()`): nothing upserted.
    const second = await h.track(h.store.createChat('a', 'k', {}))
    expect(second.title).toBe('remote question')
  })

  /**
   * G1-19-r2-3. C19-7's E-IF head is NOT forced. Before C19-7 `onHeadError`
   * accumulated a 429 only for a forced head or a facade: if the E-IF head
   * itself got the 429, the feed stayed `loading` with nothing in flight,
   * parked or deferred (L-4). C19-7 keeps the 429 of a feed's first head.
   */
  it('r2-3 [C19-7]: a non-forced first head answered 429 does not leave the feed loading with nothing owed (L-4)', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'S' })])
    await h.start([])
    // E-MT after menu data: mounting only drains.
    h.feeds.mountFeed('agent:a')
    expect(h.feeds.catalogFeed('agent:a').loading).toBe(true)
    h.server.failNext(await rateLimited('30'))
    // E-IF (C19-7): loadChatList ran out of reads → requestHead(agent:a), not forced.
    h.feeds.requestHead('agent:a')
    await h.settle()
    vi.advanceTimersByTime(31_000)
    await h.settle()
    const state = h.feeds.feedState('agent:a')
    const loading = h.feeds.catalogFeed('agent:a').loading
    const owed = state?.headInFlight !== null || state?.deferred !== null
    expect({ loading, owed, headState: state?.headState, l4Holds: !loading || owed }).toMatchObject(
      {
        l4Holds: true,
      }
    )
  })
})
