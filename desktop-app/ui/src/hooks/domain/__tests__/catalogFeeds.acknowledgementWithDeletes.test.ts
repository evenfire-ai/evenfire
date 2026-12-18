import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { ChatMessage } from '../../../../../src/types'
import { type FeedsHarness, SCOPE, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { rateLimited } from './__fixtures__/fakeCatalogServer'

/**
 * The acknowledgement a page proves (E27) next to what the hide tab adds to
 * the engine: a chat deleted here leaves every feed into the tombstone mask,
 * and a head held back by a rate-limit window goes out when it ends. The mark
 * rides on what a page publishes, not on how its head was asked for. The
 * index is a real `ChatStore`; main's mark is written through it.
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

/** A first send answered at once, with no task: nothing on disk says the server took it. */
const answeredAtOnce = (chatIds: string[]) => async (store: FeedsHarness['store']) => {
  for (const chatId of chatIds) {
    const turn: ChatMessage = { id: `${chatId}-u1`, role: 'user', content: 'hi', timestamp: T0 }
    await store.createChat('a', chatId, { origin: 'local' })
    await store.upsertMessages('a', chatId, [turn])
    await store.appendMessages('a', chatId, [
      { id: `${chatId}-a1`, role: 'assistant', content: 'answer', timestamp: T0 },
    ])
  }
}

const markedKeys = () => h.marks.flatMap(m => m.marks.map(mark => `${mark.agent}:${mark.chatId}`))
const entryOnDisk = async (chatId: string) =>
  (await h.store.getIndex('a')).chats.find(chat => chat.id === chatId)
const tombstonedOnDisk = async (chatId: string) =>
  ((await h.store.getIndex('a')).deletedChatTombstones ?? []).some(t => t.chatId === chatId)

describe('a mark next to a delete (removeRow and its tombstone)', () => {
  it('a chat deleted here before any head lists it is never marked, and its head brings it back nowhere', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    h.server.setRows([dbRow('a', 'k', T0)])
    h.server.holdCalls(true)
    await h.start(['all', 'agent:a'])
    // Liveness witness: the index read put k in both feeds as a draft.
    expect(h.visibleKeys('all')).toEqual(['a:k'])

    h.feeds.removeRow('a', 'k')
    await h.store.deleteChat('a', 'k', SCOPE)
    h.server.holdCalls(false)
    for (const call of h.server.pending()) call.release()
    await h.settle()

    // Liveness witness: the heads answered with k listed with messages.
    expect(h.requests('a')).toContain('head')
    expect(h.visibleKeys('all')).toEqual([])
    expect(h.visibleKeys('agent:a')).toEqual([])
    expect(markedKeys()).toEqual([])
    expect(await entryOnDisk('k')).toBeUndefined()
    expect(await tombstonedOnDisk('k')).toBe(true)
  })

  it('a mark in flight when the chat is deleted recreates no entry, and later heads mark it no more', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    h.server.setRows([dbRow('a', 'k', T0)])
    h.server.holdCalls(true)
    await h.start(['all', 'agent:a'])
    h.server.holdCalls(false)
    for (const call of h.server.pending()) call.release()
    // The head publishes and its mark leaves; the delete starts while main writes it.
    for (let i = 0; i < 50 && h.marks.length === 0; i += 1) await Promise.resolve()
    expect(markedKeys()).toEqual(['a:k'])
    const deleted = h.store.deleteChat('a', 'k', SCOPE)
    h.feeds.removeRow('a', 'k')
    await deleted
    await h.settle()
    h.feeds.requestHead('all', { forced: true })
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()

    // Later heads list k again until its hide lands: no second mark.
    expect(markedKeys()).toEqual(['a:k'])
    expect(h.visibleKeys('all')).toEqual([])
    expect(h.visibleKeys('agent:a')).toEqual([])
    expect(await entryOnDisk('k')).toBeUndefined()
    expect(await tombstonedOnDisk('k')).toBe(true)
  })
})

describe('a mark next to a head held back by a window', () => {
  it('a first head a 429 holds back marks the chat once, when it goes out at the window end', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    h.server.setRows([dbRow('a', 'k', T0)])
    h.server.failNext(await rateLimited('10'))
    await h.start(['all'])
    await h.settle(9_900)
    expect(markedKeys()).toEqual([])
    expect((await entryOnDisk('k'))?.serverAcknowledged).toBeUndefined()

    await h.settle(200)

    // Liveness witness: the deferred head went out and published, with no other trigger.
    expect(h.server.calls.length).toBe(2)
    expect(markedKeys()).toEqual(['a:k'])
    expect((await entryOnDisk('k'))?.serverAcknowledged).toBe(true)
  })
})
