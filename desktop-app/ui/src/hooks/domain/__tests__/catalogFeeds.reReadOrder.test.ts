import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CatalogLocalIndex } from '../catalogFeeds.types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/**
 * Adversarial replays at the engine level. Index reads answer through a parking lot so the
 * test decides the order in which they land (main does not order a read
 * behind another read: each `chat:getIndex` is its own async handler).
 */
let h: FeedsHarness
const parked: Array<{ release: () => void; sampled: string | undefined }> = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  h?.feeds.dispose()
  parked.splice(0)
  vi.unstubAllGlobals()
})

const rowIn = (key: 'all' | 'agent:a', chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)

async function harness(park: () => boolean) {
  h = await createFeedsHarness({
    agents: ['a'],
    readGate: () => Promise.resolve(),
    readDeliver: (_agent, read) =>
      read.then(
        index =>
          new Promise<CatalogLocalIndex>(resolve => {
            if (!park()) return resolve(index)
            parked.push({
              release: () => resolve(index),
              sampled: index.entries.find(e => e.id === 'k')?.title,
            })
          })
      ),
  })
  h.server.setRows([])
  await h.start(['all', 'agent:a'])
}

describe('index re-reads answered out of order', () => {
  /**
   * r3-4: two index re-reads of the same agent that answer in reverse order.
   * First send of a new chat: `appendNewEntry` asks for re-read A (it samples
   * `New Chat`); the auto-title writes the disk and asks for re-read B (it
   * samples `Auto`). If B answers before A and the last answer wins, the index
   * mask rests on `New Chat` and the auto-title never reaches the list until
   * another read.
   */
  it('r3-4: the first-send re-read answered after the auto-title re-read hides the auto-title at rest', async () => {
    let parking = false
    await harness(() => parking)
    parking = true
    const meta = await h.track(h.store.createChat('a', 'k', {}))
    h.feeds.appendNewEntry('a', meta)
    await h.io()
    // The auto-title of the first send: disk, then the re-read it asks for.
    await h.track(h.store.renameChat('a', 'k', 'Auto'))
    h.feeds.refreshLocalIndex('a')
    await h.io()
    expect(parked.map(p => p.sampled)).toEqual(['New Chat', 'Auto'])
    parked[1]!.release()
    await h.io()
    expect(rowIn('agent:a', 'k')?.title).toBe('Auto')
    parked[0]!.release()
    await h.settle()
    // Disk says `Auto`; at rest the list must show it (the index is the only source).
    expect((await h.store.getIndex('a')).chats.find(c => c.id === 'k')?.title).toBe('Auto')
    expect({
      title: rowIn('agent:a', 'k')?.title,
      source: rowIn('agent:a', 'k')?.titleSource,
    }).toEqual({ title: 'Auto', source: 'local' })
  })
})
