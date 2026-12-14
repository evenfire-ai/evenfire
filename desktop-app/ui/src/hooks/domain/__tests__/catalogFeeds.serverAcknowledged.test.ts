import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
})
