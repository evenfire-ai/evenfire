import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { ChatStore } from '../../../../../src/chatStore'
import { deletedChatIdsForScope } from '../useChatListController'
import { type FeedsHarness, SCOPE, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'
import { serverError } from './__fixtures__/fakeCatalogServer'

/**
 * The unread badge of a chat against the races of the local index: a read in
 * flight while the chat is opened or a terminal marks it, writes main rejects,
 * a host on hold and catalog pages that list the chat later. Each scenario
 * ends at rest and asserts what the feed shows next to what the disk holds.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')
const A = 'agent-a'
const K = 'chat-k'
/** Activity the catalog reported: the chat is no local candidate. */
const SERVER_ACTIVITY = new Date(T0 - 3_600_000).toISOString()

let h: FeedsHarness
let badGateway: Error

beforeAll(async () => {
  badGateway = await serverError(502)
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

/** A chat opened here earlier, with the catalog's activity and its unread flag on disk. */
async function seedChat(store: ChatStore, agent: string, chatId: string, unread: boolean) {
  await store.createChat(agent, chatId, { updatedAt: SERVER_ACTIVITY })
  if (unread) await store.markUnreadTerminal(agent, chatId)
}

const catalogRow = (agent: string, chatId: string) => dbRow(agent, chatId, T0 - 3_600_000)

describe('a local index read in flight across an acknowledgment', () => {
  it('a read that sampled the badge before the clear does not bring it back', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    h.holdIndexesAfterRead(true)
    await h.start(['all'])
    expect(h.indexReads).toEqual([A])
    expect(h.shownUnread('all', A, K)).toBe(false)

    h.feeds.clearUnread(A, K, h.unreadWrite('clear', A, K))
    await h.settle()
    expect(await h.diskUnread(A, K)).toBe(false)
    h.releaseIndexes()
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(false)
    expect(await h.diskUnread(A, K)).toBe(false)
  })

  it('an agent feed mounted after the clear does not show the badge the index had', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBe(true)

    h.feeds.clearUnread(A, K, h.unreadWrite('clear', A, K))
    await h.settle()
    h.feeds.mountFeed(`agent:${A}`)
    await h.settle()

    expect(h.shownUnread(`agent:${A}`, A, K)).toBe(false)
    expect(h.shownUnread('all', A, K)).toBe(false)
    expect(await h.diskUnread(A, K)).toBe(false)
  })

  it('a terminal on a chat the feed does not list survives an older read', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, false) })
    h.server.holdCalls(true)
    h.holdIndexesAfterRead(true)
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBeUndefined()

    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    expect(await h.diskUnread(A, K)).toBe(true)
    h.releaseIndexes()
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(true)
  })

  it('a read issued while the clear is still being written is ignored', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBe(true)

    h.holdUnreadWrites(true)
    h.feeds.clearUnread(A, K, h.unreadWrite('clear', A, K))
    // Main does not queue reads behind writes: this one samples the index the
    // clear has not saved yet.
    const token = h.feeds.beginLocalRead()
    const sample = await h.store.getIndex(A)
    h.releaseUnreadWrites()
    await h.settle()
    expect(await h.diskUnread(A, K)).toBe(false)
    h.feeds.facadeMerged(
      A,
      { entries: sample.chats, deletedChatIds: deletedChatIdsForScope(sample, SCOPE) },
      token
    )
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(false)
  })
})

describe('writes main rejects: the disk decides', () => {
  for (const order of ['first-then-second', 'second-then-first'] as const) {
    it(`both clears of an opening rejected before writing (${order}) leave the badge`, async () => {
      h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
      h.server.setRows([catalogRow(A, K)])
      await h.start(['all'])
      expect(h.shownUnread('all', A, K)).toBe(true)
      const readsBefore = h.indexReads.length

      const replies = [0, 1].map(() => {
        let reject!: (error: Error) => void
        const promise = new Promise<void>((_, fail) => {
          reject = fail
        })
        return { promise, reject }
      })
      // An opening with the state machine's flag set clears twice.
      h.feeds.clearUnread(A, K, replies[0]!.promise)
      h.feeds.clearUnread(A, K, replies[1]!.promise)
      expect(h.shownUnread('all', A, K)).toBe(false)
      const rejectionOrder = order === 'first-then-second' ? [0, 1] : [1, 0]
      for (const which of rejectionOrder) {
        replies[which]!.reject(new Error('Not authenticated'))
        await h.settle()
      }

      expect(h.shownUnread('all', A, K)).toBe(true)
      expect(await h.diskUnread(A, K)).toBe(true)
      // One re-read for the batch, not one per rejected write.
      expect(h.indexReads.length - readsBefore).toBe(1)
    })
  }

  it('a clear whose reply is lost after the write shows the chat read', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])

    h.feeds.clearUnread(A, K, h.unreadWrite('clear', A, K, 'after-write'))
    await h.settle()

    expect(await h.diskUnread(A, K)).toBe(false)
    expect(h.shownUnread('all', A, K)).toBe(false)
  })

  it('a terminal mark rejected before writing leaves the chat read', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, false) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBe(false)

    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K, 'before-write'))
    expect(h.shownUnread('all', A, K)).toBe(true)
    await h.settle()

    expect(await h.diskUnread(A, K)).toBe(false)
    expect(h.shownUnread('all', A, K)).toBe(false)
  })
})

describe('what the disk is read again for', () => {
  it('an opening and a terminal that main writes cause no read of the index', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    const readsBefore = h.indexReads.length

    h.feeds.clearUnread(A, K, h.unreadWrite('clear', A, K))
    h.feeds.clearUnread(A, K, h.unreadWrite('clear', A, K))
    await h.settle()
    expect(h.shownUnread('all', A, K)).toBe(false)
    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(true)
    expect(await h.diskUnread(A, K)).toBe(true)
    expect(h.indexReads.length).toBe(readsBefore)
  })

  it('a rejected write of an agent that left the access list reads nothing', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    let reject!: (error: Error) => void
    const reply = new Promise<void>((_, fail) => {
      reject = fail
    })
    h.feeds.clearUnread(A, K, reply)
    h.authority.agentNames = []
    h.feeds.agentNamesChanged()
    await h.settle()
    const readsBefore = h.indexReads.length

    reject(new Error('Not authenticated'))
    await h.settle()
    expect(h.indexReads.length).toBe(readsBefore)

    // Back in the list, the agent's index is read once, by the list change.
    h.authority.agentNames = [A]
    h.feeds.agentNamesChanged()
    await h.settle()
    expect(h.indexReads.length).toBe(readsBefore + 1)
    expect(h.shownUnread('all', A, K)).toBe(true)
    expect(await h.diskUnread(A, K)).toBe(true)
  })
})

describe('the local index over a row the feed lists', () => {
  it('a read that finds the badge gone takes it off a listed row', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all', `agent:${A}`])
    expect(h.shownUnread('all', A, K)).toBe(true)

    // Cleared on disk by a write this list did not issue: the disk decides.
    await h.store.clearUnreadTerminal(A, K)
    const token = h.feeds.beginLocalRead()
    const index = await h.store.getIndex(A)
    h.feeds.facadeMerged(
      A,
      { entries: index.chats, deletedChatIds: deletedChatIdsForScope(index, SCOPE) },
      token
    )
    await h.settle()

    expect(await h.diskUnread(A, K)).toBe(false)
    expect(h.shownUnread('all', A, K)).toBe(false)
    expect(h.shownUnread(`agent:${A}`, A, K)).toBe(false)
  })
})

describe('a terminal while the host is on hold', () => {
  it('a chat the feed already confirmed shows the badge after the release', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, false) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBe(false)

    h.authority.blocked.add(A)
    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    expect(await h.diskUnread(A, K)).toBe(true)
    h.authority.blocked.delete(A)
    h.feeds.releaseHosts([A])
    await h.settle()

    expect(h.server.calls.length).toBe(2)
    expect(h.shownUnread('all', A, K)).toBe(true)
  })

  it('a chat the catalog lists only after the release shows the badge', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, false) })
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBeUndefined()

    h.authority.blocked.add(A)
    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    h.server.setRows([catalogRow(A, K)])
    h.authority.blocked.delete(A)
    h.feeds.releaseHosts([A])
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(true)
  })

  it('the badge shows after the release even when the release head fails', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, false) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])

    h.authority.blocked.add(A)
    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    h.server.failNext(badGateway)
    h.authority.blocked.delete(A)
    h.feeds.releaseHosts([A])
    await h.settle()

    expect(h.headFailures).toHaveLength(1)
    expect(h.shownUnread('all', A, K)).toBe(true)
  })
})

describe('rows the catalog brings after the local index', () => {
  it('an unread chat past the first page shows its badge when a tail lists it', async () => {
    const newer = Array.from({ length: 50 }, (_, i) =>
      dbRow(A, `newer-${String(i).padStart(3, '0')}`, T0 - i * 1000)
    )
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([...newer, catalogRow(A, K)])
    await h.start(['all'])
    expect(h.shownUnread('all', A, K)).toBeUndefined()

    h.feeds.loadMore('all')
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(true)
    expect(await h.diskUnread(A, K)).toBe(true)
  })

  it('a chat opened before its feed lists it keeps a terminal marked before', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, false) })
    await h.start([`agent:${A}`])
    expect(h.shownUnread(`agent:${A}`, A, K)).toBeUndefined()

    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    // A deep link opens the chat; its load fails, so nothing clears it.
    h.feeds.upsertProvisionalEntry(A, K, 'Deep-linked chat')
    expect(h.shownUnread(`agent:${A}`, A, K)).toBe(true)

    // A later head that lists it keeps the badge.
    h.server.setRows([catalogRow(A, K)])
    h.feeds.requestHead(`agent:${A}`, { forced: true })
    await h.settle()
    expect(h.shownUnread(`agent:${A}`, A, K)).toBe(true)
    expect(await h.diskUnread(A, K)).toBe(true)
  })
})

describe('rows inserted without the local index', () => {
  it('a server session opened here keeps a terminal that landed while it was being created', async () => {
    h = await createFeedsHarness({ agents: [A] })
    await h.start([`agent:${A}`])
    // The entry is created first; the terminal flags it before the row joins.
    const meta = await h.store.createChat(A, K, { updatedAt: SERVER_ACTIVITY })
    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    expect(h.shownUnread(`agent:${A}`, A, K)).toBeUndefined()

    h.feeds.upsertHydratedEntry(A, meta, 'Opened session')

    expect(h.shownUnread(`agent:${A}`, A, K)).toBe(true)
    expect(await h.diskUnread(A, K)).toBe(true)
  })

  it('a chat created here keeps a terminal that landed before it was listed', async () => {
    h = await createFeedsHarness({ agents: [A] })
    await h.start(['all', `agent:${A}`])
    const meta = await h.store.createChat(A, K, { origin: 'local' })
    h.feeds.markUnread(A, K, h.unreadWrite('mark', A, K))
    await h.settle()
    expect(h.shownUnread('all', A, K)).toBeUndefined()

    h.feeds.appendNewEntry(A, meta)

    expect(h.shownUnread('all', A, K)).toBe(true)
    expect(h.shownUnread(`agent:${A}`, A, K)).toBe(true)
    expect(await h.diskUnread(A, K)).toBe(true)
  })
})

describe('a facade read across a new sign-in', () => {
  it('a read of the previous sign-in leaves the new local index alone', async () => {
    h = await createFeedsHarness({ agents: [A], local: store => seedChat(store, A, K, true) })
    h.server.setRows([catalogRow(A, K)])
    await h.start(['all'])
    const token = h.feeds.beginLocalRead()
    const sample = await h.store.getIndex(A)

    h.feeds.leaveScope()
    await h.store.clearUnreadTerminal(A, K)
    h.feeds.enterScope({ generation: 2, scope: 'scope-a', sameUser: true, authorityScope: SCOPE })
    await h.settle()
    expect(h.shownUnread('all', A, K)).toBe(false)

    h.feeds.facadeMerged(
      A,
      { entries: sample.chats, deletedChatIds: deletedChatIdsForScope(sample, SCOPE) },
      token
    )
    await h.settle()

    expect(h.shownUnread('all', A, K)).toBe(false)
    expect(h.feeds.mask().localRows.get(`${A}:${K}`)?.unreadTerminal).toBe(false)
  })
})
