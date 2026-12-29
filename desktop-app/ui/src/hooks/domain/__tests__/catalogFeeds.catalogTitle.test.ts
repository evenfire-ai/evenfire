import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { type FeedsHarness, createFeedsHarness } from './__fixtures__/catalogFeedsHarness'

/**
 * `catalogTitle` is the title a chat is stored with when it is opened: it
 * answers by the source of the resolved title, so the placeholder never
 * reaches the disk and a real title that reads like the placeholder does.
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
})

describe('catalogTitle (T-4)', () => {
  it('returns a server title equal to the placeholder text', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: 'Chat k' })])
    await h.start(['agent:a'])
    // Witness: the row shows the server's title, which reads like the placeholder.
    expect(h.feeds.visibleRows('agent:a')[0]).toMatchObject({
      title: 'Chat k',
      titleSource: 'server',
    })

    expect(h.feeds.catalogTitle('a', 'k')).toBe('Chat k')
  })

  it('returns null for a chat nothing titled', async () => {
    h = await createFeedsHarness({ agents: ['a'] })
    h.server.setRows([dbRow('a', 'k', T0, { title: null })])
    await h.start(['agent:a'])

    expect(h.feeds.visibleRows('agent:a')[0]).toMatchObject({ titleSource: 'placeholder' })
    expect(h.feeds.catalogTitle('a', 'k')).toBeNull()
  })
})
