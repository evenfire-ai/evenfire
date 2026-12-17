// @vitest-environment jsdom
/**
 * When `loadChatList` runs out of index reads it asks the selected agent's
 * feed for a head (not forced, no facade), so the list does not stay loading
 * until a later focus (S-19-5b). Driven through the real chat controller; the
 * catalog pages come from the contract's producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const B = 'agent-b'
const T = Date.parse('2026-11-20T10:00:00.000Z')

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const agentHeads = () =>
  clerum.catalogServer.calls.filter(call => call.query.agent === A && !call.query.cursor).length

describe('loadChatList out of index reads (E-IF)', () => {
  it('asks the agent feed for one head, so the list leaves loading (S-19-5b)', async () => {
    clerum.catalogServer.setRows([
      dbRow(A, 'k', T, { title: 'Server title' }),
      dbRow(B, 'm', T - 1000, { title: 'Other' }),
    ])
    clerum.chat.getIndex.mockImplementation((agentRef: string) =>
      // Both reads of A's selection fail (the first and its one retry).
      agentRef === A ? Promise.reject(new Error('Not authenticated')) : clerum.readIndex(agentRef)
    )
    // Boot on B: the scope's heads go out before A is selected.
    const view = renderController({ selectedAgent: B, agentNames: [A, B] })
    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
    expect(agentHeads()).toBe(0)

    // E-MT after menu data: mounting A's feed only drains.
    view.rerender({ selectedAgent: A })

    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false), {
      timeout: 3000,
    })
    expect(view.result.current.chatList.map(chat => chat.title)).toEqual(['Server title'])
    // K-3: one head for the exhausted reads.
    expect(agentHeads()).toBe(1)
  })
})
