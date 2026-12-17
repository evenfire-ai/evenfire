import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogLocalIndex } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/**
 * The index sample the lists read titles from follows the access list like
 * the local titles (C19-10): an agent that leaves takes its sample with it,
 * and no read issued before it left is applied after, even when the read of
 * its comeback fails.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')
let h: FeedsHarness
let failReads = 0
const parked: Array<() => void> = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(T0 + 60_000)
  failReads = 0
})

afterEach(() => {
  h?.feeds.dispose()
  parked.splice(0)
  vi.useRealTimers()
})

const rowIn = (chatId: string) => h.feeds.visibleRows('agent:a').find(row => row.chatId === chatId)

async function harness(park: () => boolean) {
  h = await createFeedsHarness({
    agents: ['a', 'b'],
    local: async store => {
      await store.createChat('a', 'k', {
        title: 'Old',
        updatedAt: new Date(T0 - 1000).toISOString(),
      })
    },
    // Answers go through `readDeliver` only with a gate.
    readGate: () => Promise.resolve(),
    readDeliver: (_agent, read) => {
      if (failReads > 0) {
        failReads -= 1
        return Promise.reject(new Error('index read failed'))
      }
      return read.then(
        index =>
          new Promise<CatalogLocalIndex>(resolve => {
            if (!park()) return resolve(index)
            parked.push(() => resolve(index))
          })
      )
    },
  })
  // k is untitled on the server: the list shows the index's title.
  h.server.setRows([dbRow('a', 'k', T0 - 1000, { title: null })])
}

async function leaveAndComeBack(between: () => Promise<void> = async () => undefined) {
  h.authority.agentNames = ['b']
  h.feeds.agentNamesChanged()
  await h.settle()
  await between()
  h.authority.agentNames = ['a', 'b']
  h.feeds.agentNamesChanged()
  await h.settle()
}

describe('the index sample of an agent that leaves the access list', () => {
  it('goes with it: a failed comeback read shows no title from before it left', async () => {
    await harness(() => false)
    await h.start(['agent:a'])
    // Witness: the list reads k's title from the index.
    expect(rowIn('k')).toMatchObject({ title: 'Old', titleSource: 'local' })

    await leaveAndComeBack(async () => {
      await h.track(h.store.renameChat('a', 'k', 'Current'))
      failReads = 1
    })

    expect(rowIn('k')).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
  })

  it('takes no read issued before it left, answered after it came back', async () => {
    let parking = false
    await harness(() => parking)
    await h.start(['agent:a'])
    parking = true
    // A read issued while the agent is listed samples `Old` and is held.
    h.feeds.refreshLocalIndex('a')
    await h.io()
    expect(parked).toHaveLength(1)

    await leaveAndComeBack(async () => {
      await h.track(h.store.renameChat('a', 'k', 'Current'))
      parking = false
      failReads = 1
    })
    parked[0]!()
    await h.settle()

    expect(rowIn('k')?.title).not.toBe('Old')
  })

  it('takes no read of the agent while it is out of the list (V-1)', async () => {
    await harness(() => false)
    await h.start(['agent:a'])
    h.authority.agentNames = ['b']
    h.feeds.agentNamesChanged()
    await h.settle()

    // A read of the agent issued and answered while it is out (a facade).
    await h.track(h.store.renameChat('a', 'k', 'While out'))
    const index = await h.store.getIndex('a')
    h.feeds.facadeMerged(
      'a',
      { entries: index.chats, deletedChatIds: [] },
      h.feeds.beginLocalRead()
    )
    await h.settle()
    expect([...h.feeds.mask().localEntries.keys()].filter(key => key.startsWith('a:'))).toEqual([])

    failReads = 1
    h.authority.agentNames = ['a', 'b']
    h.feeds.agentNamesChanged()
    await h.settle()

    expect(rowIn('k')).toMatchObject({ title: 'Chat k', titleSource: 'placeholder' })
  })
})
