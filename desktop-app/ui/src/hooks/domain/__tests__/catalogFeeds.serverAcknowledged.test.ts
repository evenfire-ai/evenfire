import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { ChatMessage } from '../../../../../src/types'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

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
