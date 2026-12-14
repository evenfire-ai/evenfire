import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { PendingRename } from '@lib/resolveSessionTitle'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/**
 * A rename still waiting for the server, on rows the engine adds or rewrites
 * outside the merge of the feed that holds the chat. The pending renames are
 * the controller's: the test plays its queue (the title and state the merge
 * asks for) and its local step, which writes the new title through
 * `applyTitle` before the PATCH leaves.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')

let h: FeedsHarness
const pending = new Map<string, string>()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(T0 + 60_000)
  pending.clear()
})

afterEach(() => {
  h?.feeds.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function harness(options: Parameters<typeof createFeedsHarness>[0]) {
  return createFeedsHarness({
    ...options,
    renameState: (agent, chatId): PendingRename =>
      pending.has(`${agent}:${chatId}`) ? 'in-flight' : 'none',
    renameTitle: (agent, chatId) => pending.get(`${agent}:${chatId}`) ?? null,
  })
}

/** The controller's rename up to the PATCH: queued first, then the local title. */
function renamePending(agent: string, chatId: string, title: string) {
  pending.set(`${agent}:${chatId}`, title)
  h.feeds.applyTitle(agent, chatId, title)
}

const titleIn = (key: CatalogFeedKey, chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)?.title

/** `n` sessions of `agent`, newest first, one second apart. */
function sessions(agent: string, n: number, newestAt: number): SessionCatalogDbRow[] {
  return Array.from({ length: n }, (_, i) =>
    dbRow(agent, `${agent}-${String(i).padStart(3, '0')}`, newestAt - i * 1000)
  )
}

describe('a rename in flight on rows a feed adds (T-R1)', () => {
  it('S-16-3d: a tail of `all` that brings the renamed chat for the first time shows the new title', async () => {
    h = await harness({ agents: ['a', 'b'] })
    // `all` gets the newest sessions of b first; k of a lies beyond its first page.
    h.server.setRows([...sessions('b', 60, T0), dbRow('a', 'k', T0 - 3_600_000, { title: 'Old' })])
    await h.start(['all', 'agent:a'])
    expect(titleIn('agent:a', 'k')).toBe('Old')
    // Liveness witness: `all` does not hold k before its tail.
    expect(titleIn('all', 'k')).toBeUndefined()

    renamePending('a', 'k', 'Pending')
    h.feeds.loadMore('all')
    await h.settle()
    if (titleIn('all', 'k') === undefined) {
      h.feeds.loadMore('all')
      await h.settle()
    }

    expect(titleIn('agent:a', 'k')).toBe('Pending')
    expect(titleIn('all', 'k')).toBe('Pending')
  })

  it('S-16-3b: a feed mounted after a rename made elsewhere inserts the local chat with the new title, before and after its head', async () => {
    h = await harness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'k', { title: 'Old' })
      },
    })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'Old' })])
    await h.start(['all'])
    expect(titleIn('all', 'k')).toBe('Old')

    // The disk is not read again: the agent feed inserts k from the index read
    // before the rename.
    renamePending('a', 'k', 'Pending')
    h.server.holdCalls(true)
    h.feeds.mountFeed('agent:a')
    await h.settle()
    const beforeHead = titleIn('agent:a', 'k')
    h.server.holdCalls(false)
    for (const call of h.server.pending()) call.release()
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()

    // Liveness witness: the agent feed's head answered.
    expect(h.requests('a')).toContain('head')
    expect(beforeHead).toBe('Pending')
    expect(titleIn('agent:a', 'k')).toBe('Pending')
  })

  it('S-16-3e: a title written outside the merge (navigation, auto-title, provisional row) keeps the rename in flight', async () => {
    h = await harness({ agents: ['a'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'Old' })])
    await h.start(['all', 'agent:a'])
    renamePending('a', 'k', 'Pending')
    renamePending('a', 'm', 'Pending m')

    // Opening k from a notification names it with the title the notification carried.
    h.feeds.applyTitle('a', 'k', 'From a notification')
    h.feeds.upsertProvisionalEntry('a', 'k', 'From a deep link')
    // m is in no feed yet: the provisional row is inserted.
    h.feeds.upsertProvisionalEntry('a', 'm', 'From a deep link')

    expect(titleIn('all', 'k')).toBe('Pending')
    expect(titleIn('agent:a', 'k')).toBe('Pending')
    expect(titleIn('agent:a', 'm')).toBe('Pending m')

    // The rollback of a refused rename: the queue lets go first, then the
    // previous title is written, and it is shown.
    pending.delete('a:k')
    h.feeds.applyTitle('a', 'k', 'Old')
    expect(titleIn('agent:a', 'k')).toBe('Old')
  })
})
