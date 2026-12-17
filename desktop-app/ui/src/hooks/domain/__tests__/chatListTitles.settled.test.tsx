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
import { openConversationTitle } from '@lib/conversationEntry'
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

type View = ReturnType<typeof renderController>
type Row = { id: string; title: string }

const titleOf = (rows: readonly Row[], chatId: string) => rows.find(row => row.id === chatId)?.title
const latestTitle = (view: View, chatId: string) =>
  titleOf(view.result.current.latestChatSessions, chatId)

/** Every place the All sessions view names k: Latest, the agent list, the table and the header. */
function titlesOf(view: View, chatId: string) {
  const current = view.result.current
  return {
    latest: titleOf(current.latestChatSessions, chatId),
    list: titleOf(current.chatList, chatId),
    table: titleOf(current.sessionsTableFeed?.rows ?? [], chatId),
    header: openConversationTitle(current.sessionUnion, A, chatId),
  }
}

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

// In #1900 the union prefers the row of `all`, so a stale page of `all` reached
// the header, the agent list's union entry and the All sessions table (19-18).
describe('a confirmed rename in the All sessions table and the header (S-19-3a, 19-18)', () => {
  it('patch first: a page of `all` sent before the 200 does not bring the old title back', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: 'Old' })])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    act(() => {
      view.result.current.mountSessionsTableFeed(null)
    })
    // The head of `all` (Latest and the table share it) leaves before the rename.
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBe(1))
    expect(view.result.current.sessionsTableFeed?.key).toBe('all')
    const staleHead = clerum.catalogServer.calls[0]

    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'k', 'New')
    })
    // Witness: the PATCH was answered (200) before the page.
    expect(clerum.rpc.renameSession).toHaveBeenCalledWith(A, A, 'k', 'New')

    // The outbox catches up and the agent feed reads after the 200: it says New.
    clerum.catalogServer.holdCalls(false)
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: 'New' })])
    view.rerender({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(titlesOf(view, 'k').list).toBe('New'))

    // The page of `all` answers as it was sent, with the title the rename replaced.
    await act(async () => {
      staleHead?.releaseAsSent()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    // Liveness witness: the stale page published k into `all`.
    await waitFor(() => expect(titlesOf(view, 'k').table).toBeDefined())

    expect(titlesOf(view, 'k')).toEqual({ latest: 'New', list: 'New', table: 'New', header: 'New' })
  })

  it('page first: a page of `all` that lands while the PATCH is in flight keeps the new title after the 200', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: 'Old' })])
    clerum.catalogServer.holdCalls(true)
    let answer200: () => void = () => undefined
    clerum.rpc.renameSession.mockImplementation(
      () =>
        new Promise(resolve => {
          answer200 = () => resolve({ title: 'New' })
        })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    act(() => {
      view.result.current.mountSessionsTableFeed(null)
    })
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBe(2))
    const [first, second] = clerum.catalogServer.calls

    act(() => {
      void view.result.current.handleRenameChatForAgent(A, 'k', 'New')
    })
    await waitFor(() => expect(clerum.rpc.renameSession).toHaveBeenCalled())

    // Both heads answer with `Old` before the 200.
    await act(async () => {
      first?.releaseAsSent()
      second?.releaseAsSent()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    await waitFor(() => expect(titlesOf(view, 'k').table).toBe('New'))

    await act(async () => {
      answer200()
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    expect(titlesOf(view, 'k')).toEqual({ latest: 'New', list: 'New', table: 'New', header: 'New' })
  })
})
