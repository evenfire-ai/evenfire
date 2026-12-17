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
   * r3-4 · L-1/T-1 · one re-read per event that asks × Hr: dos relecturas de un mismo agente que llegan al
   * revés. Primer envío de un chat nuevo: `appendNewEntry` pide la relectura A
   * (muestrea `New Chat`); el autotítulo escribe el disco y pide B (muestrea
   * `Auto`). B llega antes que A: la máscara se queda con `New Chat` en reposo y
   * el autotítulo no llega nunca a la lista hasta otra lectura.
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
