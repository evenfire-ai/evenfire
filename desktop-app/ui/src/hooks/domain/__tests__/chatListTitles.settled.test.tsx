// @vitest-environment jsdom
/**
 * A rename the server confirmed (200) keeps its title over a catalog page
 * requested before the confirmation, which may still carry the title it
 * replaced (case G). Driven through the real chat controller; the index is a
 * real `ChatStore` and catalog pages come from the contract's producer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const T = Date.parse('2026-11-20T10:00:00.000Z')

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const latestTitle = (view: ReturnType<typeof renderController>, chatId: string) =>
  view.result.current.latestChatSessions.find(row => row.id === chatId)?.title

describe('a confirmed rename over a page requested before the 200 (S-19-3a)', () => {
  it('shows the confirmed title, not the one the page still carries', async () => {
    // The server's outbox has not caught up: its catalog still says `Old`.
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: 'Old' })])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    // The head of Latest leaves before the rename and is held.
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(0))

    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'k', 'New')
    })
    // Witness: the PATCH was answered (200) before the page.
    expect(clerum.rpc.renameSession).toHaveBeenCalledWith(A, A, 'k', 'New')

    clerum.catalogServer.holdCalls(false)
    await act(async () => {
      for (const call of clerum.catalogServer.calls) call.release()
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    await waitFor(() => expect(latestTitle(view, 'k')).toBe('New'))
  })
})
