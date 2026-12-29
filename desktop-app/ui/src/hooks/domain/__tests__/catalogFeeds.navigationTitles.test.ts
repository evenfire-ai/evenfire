import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { rateLimited } from './__fixtures__/fakeCatalogServer'

/**
 * Adversarial counterexamples against the feeds engine, copied as replays and
 * adapted to the rule that only a rename and its rollback write the chat's local title; the
 * navigation no longer calls `applyTitle`, and `chat:create` no longer answers
 * `created`: a fresh hydration puts its first-turn title into `createChat`.
 * The first two are closed by that rule. The 429 case is closed by keeping the
 * 429 of a feed's first head. The hydration case now pins the producer side of
 * the rule: the first-turn title is on disk from the entry's birth.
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

describe('adversarial replays on the feeds engine', () => {
  /**
   * SidebarNav (latest sessions) and AllSessionsPage open a session
   * with `title: session.title`: the title the list SHOWS. For an untitled
   * server session that is the placeholder. `useAgentChatController` passes it
   * to `upsertProvisionalEntry` and, after `loadChatList`, to `applyEntryTitle`
   * (→ `applyTitle`). Both write V13, so the placeholder becomes a `local`
   * title, `catalogTitle` returns it, and the hydration's `createChat` stores it
   * on disk: the entry is not born `New Chat` and the first-turn auto-title
   * never runs. In the base, `catalogTitle` compared the string with the
   * placeholder and answered null.
   */
  it('r2-1: opening an untitled session from the list makes its placeholder a title (T-4)', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: null })])
    await h.start(['all', 'agent:a'])

    const shown = rowIn('all', 'k')!
    // Witness: the list shows the placeholder and `catalogTitle` does not store it.
    expect(shown).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
    expect(h.feeds.catalogTitle('a', 'k')).toBeNull()

    // The click: onSelectChatAgent('a', { chatId: 'k', title: session.title }).
    // Only renames write the local title: the controller only joins the row; it no longer calls `applyTitle`.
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
      // A fresh hydration names the entry with its first turn when the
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
   * Same producer, pending rename: the list shows P; the click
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
    // Only the row joins: the navigation writes no title.
    h.feeds.upsertProvisionalEntry('a', 'k', shown.title)
    // `renameChat` fails → `restore(key, entry, undefined)`: no pending, no settled.
    pending = null

    expect(rowIn('all', 'k')).toMatchObject({ title: 'Saved', titleSource: 'local' })
  })

  /**
   * The first-turn title goes into `createChat`, so a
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
   * The head loadChatList asks for when it runs out of index reads is NOT
   * forced. `onHeadError` once accumulated a 429 only for a forced head or a
   * facade: if that head itself got the 429, the feed stayed `loading` with
   * nothing in flight, parked or deferred. The engine now keeps the 429 of a
   * feed's first head.
   */
  it('r2-3: a non-forced first head answered 429 does not leave the feed loading with nothing owed', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'S' })])
    await h.start([])
    // E-MT after menu data: mounting only drains.
    h.feeds.mountFeed('agent:a')
    expect(h.feeds.catalogFeed('agent:a').loading).toBe(true)
    h.server.failNext(await rateLimited('30'))
    // loadChatList ran out of index reads → requestHead(agent:a), not forced.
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
