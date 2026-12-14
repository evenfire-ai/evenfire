import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { ChatMessage } from '../../../../../src/types'
import { type FeedsHarness, SCOPE, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/**
 * The engine reads whether the server took a turn of a chat from the local
 * index the real store writes, and carries it on the chat's rows.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')

const turn = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'user',
  content: id,
  timestamp: T0,
  ...extra,
})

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

/** `n` sessions of `agent`, newest first, one second apart. */
function sessionsOf(agent: string, n: number, newestAt: number): SessionCatalogDbRow[] {
  return Array.from({ length: n }, (_, i) =>
    dbRow(agent, `${agent}-${String(i).padStart(3, '0')}`, newestAt - i * 1000)
  )
}

const rowOf = (key: 'all' | `agent:${string}`, chatId: string) =>
  h.feeds.visibleRows(key).find(row => row.chatId === chatId)

describe('serverAcknowledged on feed rows', () => {
  it('comes from the index: a sent chat carries it, a chat whose first send failed does not', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'sent', { origin: 'local' })
        await store.upsertMessages('a', 'sent', [turn('s1', { task_id: 'task-1' })])
        await store.createChat('a', 'failed', { origin: 'local' })
        await store.upsertMessages('a', 'failed', [turn('f1')])
      },
    })
    // Rows from the index alone: no head has answered yet.
    h.server.holdCalls(true)
    await h.start(['all', 'agent:a'])

    for (const key of ['all', 'agent:a'] as const) {
      expect(rowOf(key, 'sent')?.serverAcknowledged).toBe(true)
      expect(rowOf(key, 'failed')?.serverAcknowledged).toBe(false)
    }
  })

  it('comes from the entry a new chat announces', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.holdCalls(true)
    await h.start(['all', 'agent:a'])

    const at = new Date(T0).toISOString()
    h.feeds.appendNewEntry('a', {
      id: 'acked',
      title: 'Acked',
      updatedAt: at,
      messageCount: 1,
      origin: 'local',
      serverAcknowledged: true,
    })
    h.feeds.appendNewEntry('a', {
      id: 'draft',
      title: 'Draft',
      updatedAt: at,
      messageCount: 0,
      origin: 'local',
    })

    expect(rowOf('agent:a', 'acked')?.serverAcknowledged).toBe(true)
    expect(rowOf('all', 'acked')?.serverAcknowledged).toBe(true)
    expect(rowOf('agent:a', 'draft')?.serverAcknowledged).toBe(false)
  })

  it('a page row keeps the acknowledgement the index brings after it', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'k', { origin: 'local' })
        await store.upsertMessages('a', 'k', [turn('k1', { task_id: 'task-1' })])
      },
    })
    // The page predates the turn (the session was created without one) and
    // lands before the index read.
    h.server.setRows([dbRow('a', 'k', T0, { messageCount: 0 })])
    h.holdIndexes(true)
    await h.start(['agent:a'])
    expect(rowOf('agent:a', 'k')?.serverAcknowledged).toBe(false)

    h.releaseIndexes()
    await h.settle()

    expect(rowOf('agent:a', 'k')).toMatchObject({ origin: 'local', serverAcknowledged: true })
  })
})

describe('a page row laid over a local chat never sent (S-F1)', () => {
  it('S-16-2g: listed with messages before the index read, it leaves once hidden elsewhere', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: async store => {
        await store.createChat('a', 'k', { origin: 'local' })
        await store.upsertMessages('a', 'k', [turn('k1')])
      },
    })
    h.server.setRows([dbRow('a', 'k', T0)])
    h.holdIndexes(true)
    await h.start(['all', 'agent:a'])
    h.releaseIndexes()
    await h.settle()
    // Liveness witness: the index laid this device's origin over the page row.
    expect(rowOf('all', 'k')?.origin).toBe('local')

    h.server.setRows([])
    vi.setSystemTime(T0 + 7 * 60_000)
    h.feeds.requestHead('all', { forced: true })
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()

    expect(h.requests()).toEqual(['head', 'head'])
    expect(h.visibleKeys('all')).toEqual([])
    expect(h.visibleKeys('agent:a')).toEqual([])
  })
})

/** A chat born here whose first send was answered at once: no task id on disk. */
const answeredAtOnce = (chatIds: string[]) => async (store: FeedsHarness['store']) => {
  for (const chatId of chatIds) {
    await store.createChat('a', chatId, { origin: 'local' })
    await store.upsertMessages('a', chatId, [turn(`${chatId}-u1`)])
    await store.appendMessages('a', chatId, [
      { id: `${chatId}-a1`, role: 'assistant', content: 'answer', timestamp: T0 },
    ])
  }
}
const markedKeys = () => h.marks.flatMap(m => m.marks.map(mark => `${mark.agent}:${mark.chatId}`))
const onDisk = async (chatId: string) =>
  (await h.store.getIndex('a')).chats.find(chat => chat.id === chatId)?.serverAcknowledged

describe('the acknowledgement a page proves is recorded in the index (E27)', () => {
  it('K-F2: one mark per chat and scope, whatever feeds, heads and index reads follow', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    // Liveness witness: nothing on disk says the server took k.
    expect(await onDisk('k')).toBeUndefined()
    h.server.setRows([dbRow('a', 'k', T0)])
    await h.start(['all', 'agent:a'])

    h.feeds.requestHead('all', { forced: true })
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()
    const index = await h.store.getIndex('a')
    h.feeds.facadeMerged(
      'a',
      { entries: index.chats, deletedChatIds: [] },
      h.feeds.beginLocalRead()
    )
    await h.settle()

    expect(markedKeys()).toEqual(['a:k'])
    expect(h.marks[0]!.scope).toEqual(SCOPE)
    expect(await onDisk('k')).toBe(true)
  })

  it('a mark main refuses is not sent again, and the rows keep the acknowledgement', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: answeredAtOnce(['k']),
      markFails: () => true,
    })
    h.server.setRows([dbRow('a', 'k', T0)])
    await h.start(['all', 'agent:a'])
    h.feeds.requestHead('all', { forced: true })
    await h.settle()
    const index = await h.store.getIndex('a')
    h.feeds.facadeMerged(
      'a',
      { entries: index.chats, deletedChatIds: [] },
      h.feeds.beginLocalRead()
    )
    await h.settle()

    expect(markedKeys()).toEqual(['a:k'])
    expect(await onDisk('k')).toBeUndefined()
    expect(rowOf('all', 'k')?.serverAcknowledged).toBe(true)
    expect(rowOf('agent:a', 'k')?.serverAcknowledged).toBe(true)
  })

  it('a mark carries the identity its scope started with', async () => {
    const otherTeam = { ...SCOPE, teamId: 'team-b' }
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k1', 'k2']) })
    h.server.setRows([dbRow('a', 'k1', T0)])
    await h.start(['all'])
    h.server.setRows([dbRow('a', 'k2', T0)])

    h.feeds.enterScope({
      generation: 2,
      scope: 'scope-b',
      sameUser: true,
      authorityScope: otherTeam,
    })
    await h.settle()

    expect(h.marks.map(m => [m.scope.teamId, m.marks.map(mark => mark.chatId)])).toEqual([
      ['team-a', ['k1']],
      ['team-b', ['k2']],
    ])
  })
})

describe('every place a page proves the acknowledgement records it (E27)', () => {
  it('a head that lands before the index read: the read that brings the origin marks the chat', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    h.server.setRows([dbRow('a', 'k', T0)])
    h.holdIndexes(true)
    await h.start(['all'])
    // Liveness witness: the head published k before the index said it was born here.
    expect(h.visibleKeys('all')).toEqual(['a:k'])
    expect(markedKeys()).toEqual([])

    h.releaseIndexes()
    await h.settle()

    expect(markedKeys()).toEqual(['a:k'])
    expect(await onDisk('k')).toBe(true)
  })

  it('a chat only a tail brings is marked by that tail', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    h.server.setRows([...sessionsOf('a', 60, T0), dbRow('a', 'k', T0 - 3_600_000)])
    await h.start(['all'])
    expect(markedKeys()).toEqual([])

    for (let i = 0; i < 3 && (await onDisk('k')) !== true; i += 1) {
      h.feeds.loadMore('all')
      await h.settle()
    }

    expect(markedKeys()).toEqual(['a:k'])
    expect(await onDisk('k')).toBe(true)
  })

  it('a feed whose own head has not answered stops keeping the chat once another feed proved it', async () => {
    h = await createFeedsHarness({ agents: ['a'], local: answeredAtOnce(['k']) })
    h.server.setRows([dbRow('a', 'k', T0)])
    h.server.holdCalls(true)
    await h.start(['all', 'agent:a'])
    // Liveness witness: the agent feed holds k from the index, as a draft.
    expect(h.visibleKeys('agent:a')).toEqual(['a:k'])
    const agentHead = h.server.pending().find(call => call.query.agent === 'a')!
    h.server
      .pending()
      .find(call => call.query.agent === undefined)!
      .release()
    await h.settle()

    // Hidden on another device; the agent feed's own head lands past the grace.
    h.server.setRows([])
    vi.setSystemTime(T0 + 10 * 60_000)
    agentHead.release()
    await h.settle()

    expect(h.requests('a')).toEqual(['head'])
    expect(h.visibleKeys('agent:a')).toEqual([])
  })
})

describe('rows inserted from the index count the marks of the scope', () => {
  it('a chat opened after a tail proved it, with the mark not on disk, does not stay as a draft in its agent feed', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: answeredAtOnce(['k']),
      markFails: () => true,
    })
    h.server.setRows([...sessionsOf('a', 60, T0), dbRow('a', 'k', T0 - 3_600_000)])
    await h.start(['all'])
    for (let i = 0; i < 3 && markedKeys().length === 0; i += 1) {
      h.feeds.loadMore('all')
      await h.settle()
    }
    // Liveness witness: the tail proved k, and main could not record it.
    expect(markedKeys()).toEqual(['a:k'])
    expect(await onDisk('k')).toBeUndefined()

    // Past the grace, the agent feed's head does not list k.
    vi.setSystemTime(T0 + 10 * 60_000)
    h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()
    expect(h.visibleKeys('agent:a')).not.toContain('a:k')

    // Opened from Latest: the hydration inserts k from its index entry.
    const entry = (await h.store.getIndex('a')).chats.find(chat => chat.id === 'k')!
    h.feeds.upsertHydratedEntry('a', entry, entry.title)
    expect(h.visibleKeys('agent:a')).toContain('a:k')
    vi.setSystemTime(T0 + 11 * 60_000)
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()

    expect(h.visibleKeys('agent:a')).not.toContain('a:k')
  })
})

describe('rows the index overlays count the marks of the scope', () => {
  it('a chat opened with a title after a tail proved it, then its agent index read, does not stay as a draft', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: answeredAtOnce(['k']),
      markFails: () => true,
    })
    h.server.setRows([...sessionsOf('a', 60, T0), dbRow('a', 'k', T0 - 3_600_000)])
    await h.start(['all'])
    for (let i = 0; i < 3 && markedKeys().length === 0; i += 1) {
      h.feeds.loadMore('all')
      await h.settle()
    }
    // Liveness witness: the tail proved k, and main could not record it.
    expect(markedKeys()).toEqual(['a:k'])
    vi.setSystemTime(T0 + 10 * 60_000)
    h.feeds.mountFeed('agent:a')
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()
    expect(h.visibleKeys('agent:a')).not.toContain('a:k')

    // Opened from a notification with a title: a provisional row, with no origin.
    h.feeds.upsertProvisionalEntry('a', 'k', 'K')
    // The agent's facade reads the index, which lacks the mark, and lays it
    // over that row; then the hydration updates the existing row.
    const index = await h.store.getIndex('a')
    h.feeds.facadeMerged(
      'a',
      { entries: index.chats, deletedChatIds: [] },
      h.feeds.beginLocalRead()
    )
    await h.settle()
    const entry = index.chats.find(chat => chat.id === 'k')!
    h.feeds.upsertHydratedEntry('a', entry, entry.title)
    expect(h.visibleKeys('agent:a')).toContain('a:k')

    vi.setSystemTime(T0 + 11 * 60_000)
    h.feeds.requestHead('agent:a', { forced: true })
    await h.settle()

    expect(h.visibleKeys('agent:a')).not.toContain('a:k')
  })
})

describe('a page is applied whole, whatever the mark dependency does', () => {
  it('a dependency that throws at once leaves the head published and its chain open', async () => {
    h = await createFeedsHarness({
      agents: ['a'],
      local: answeredAtOnce(['k']),
      markThrowsAtOnce: true,
    })
    h.server.setRows([dbRow('a', 'k', T0), ...sessionsOf('a', 60, T0 - 60_000)])
    await h.start(['all'])

    // Liveness witness: the engine did call the dependency.
    expect(markedKeys()).toEqual(['a:k'])
    expect(h.publications.map(p => `${p.key}:${p.kind}`)).toEqual(['all:head'])
    expect(h.feeds.catalogFeed('all')).toMatchObject({ headState: 'loaded', hasMore: true })
    h.feeds.loadMore('all')
    await h.settle()
    expect(h.requests()).toEqual(['head', 'tail'])
    expect(h.visibleKeys('all')).toContain('a:a-055')
  })
})
