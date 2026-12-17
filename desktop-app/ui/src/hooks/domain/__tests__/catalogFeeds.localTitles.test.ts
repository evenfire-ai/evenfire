import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { type FeedsHarness, SCOPE, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/**
 * The engine keeps one local title per chat for every feed (mini-spec 19,
 * D-157): when it is written and when it goes.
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

const titleIn = (key: CatalogFeedKey, chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)

/** k of agent a, untitled on the server, beyond the first page of `all`. */
function catalog(): SessionCatalogDbRow[] {
  return [
    ...Array.from({ length: 55 }, (_, i) =>
      dbRow('b', `b-${String(i).padStart(3, '0')}`, T0 - i * 1000)
    ),
    dbRow('a', 'k', T0 - 3_600_000, { title: null }),
  ]
}

async function loadAllTail() {
  h.feeds.loadMore('all')
  await h.settle()
}

describe('the local title of a chat', () => {
  it('is the same in a feed that lists the chat after it was written', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(catalog())
    await h.start(['all', 'agent:a'])
    // Witness: `all` does not list k before its tail.
    expect(titleIn('all', 'k')).toBeUndefined()

    h.feeds.applyTitle('a', 'k', 'From a notification')
    await loadAllTail()

    expect(titleIn('agent:a', 'k')).toMatchObject({
      title: 'From a notification',
      titleSource: 'local',
    })
    expect(titleIn('all', 'k')).toMatchObject({
      title: 'From a notification',
      titleSource: 'local',
    })
  })

  it('goes with the scope: a new scope does not show the previous one’s title', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(catalog())
    await h.start(['agent:a'])
    h.feeds.applyTitle('a', 'k', 'Written before')
    expect(titleIn('agent:a', 'k')?.title).toBe('Written before')

    h.feeds.enterScope({ generation: 2, scope: 'scope-b', sameUser: true, authorityScope: SCOPE })
    await h.settle()

    expect(titleIn('agent:a', 'k')).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
  })

  it('goes with a deleted chat', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(catalog())
    await h.start(['agent:a'])
    h.feeds.applyTitle('a', 'k', 'Written before')
    // Witness: the rename's local title is what the auto-title reads as the user's.
    expect(h.feeds.hasLocalTitle('a', 'k')).toBe(true)
    h.feeds.removeRow('a', 'k')
    expect(titleIn('agent:a', 'k')).toBeUndefined()

    // The catalog still lists it, but a delete here tombstones the chat: no head
    // brings the row back, so the title is read where the auto-title reads it.
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()

    expect(titleIn('agent:a', 'k')).toBeUndefined()
    expect(h.feeds.hasLocalTitle('a', 'k')).toBe(false)
  })

  it('goes with an agent that leaves the access list', async () => {
    h = await createFeedsHarness({ agents: ['a', 'b'] })
    h.server.setRows(catalog())
    await h.start(['agent:a'])
    h.feeds.applyTitle('a', 'k', 'Written before')

    h.authority.agentNames = ['b']
    h.feeds.agentNamesChanged()
    await h.settle()
    h.authority.agentNames = ['a', 'b']
    h.feeds.agentNamesChanged()
    await h.settle()

    expect(titleIn('agent:a', 'k')).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
  })
})
