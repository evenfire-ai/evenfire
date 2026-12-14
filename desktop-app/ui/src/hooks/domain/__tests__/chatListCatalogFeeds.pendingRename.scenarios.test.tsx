// @vitest-environment jsdom
/**
 * While a rename of a chat waits for the server, every row of that chat shows
 * the new title: also a row a feed adds for the first time (a page that brings
 * it, the local index when a feed mounts). Driven through the real chat
 * controller; the index is a real `ChatStore` and catalog pages come from the
 * contract's producer. The rename's PATCH never answers, so it stays pending.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const T = Date.parse('2026-11-20T10:00:00.000Z')

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  // The PATCH stays in flight for the whole test.
  clerum.rpc.renameSession.mockImplementation(() => new Promise(() => undefined))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

type View = ReturnType<typeof renderController>
type Row = { id: string; title: string }

const titleOf = (rows: Row[], chatId: string) => rows.find(row => row.id === chatId)?.title
const latestTitle = (view: View, chatId: string) =>
  titleOf(view.result.current.latestChatSessions, chatId)
const listTitle = (view: View, chatId: string) => titleOf(view.result.current.chatList, chatId)
const headsOf = (agent?: string) =>
  clerum.catalogServer.calls.filter(
    call => (call.query.agent ?? undefined) === agent && !call.query.cursor
  ).length

async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

async function renamePending(view: View, chatId: string, title: string) {
  act(() => {
    void view.result.current.handleRenameChatForAgent(A, chatId, title)
  })
  await waitFor(() => expect(clerum.rpc.renameSession).toHaveBeenCalled())
}

describe('a pending rename on rows a feed adds (T-R1)', () => {
  it('S-16-3a: a server-only chat renamed from Latest keeps the new title in its agent feed and in the index it is opened into', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: 'Old' })])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [{ number: 1, user_input: 'question', started_at: new Date(T).toISOString() }],
      })
    )
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(latestTitle(view, 'k')).toBe('Old'))

    await renamePending(view, 'k', 'Pending')
    await waitFor(() => expect(latestTitle(view, 'k')).toBe('Pending'))
    // Liveness witness: the agent feed is not mounted yet, so its head brings k first.
    expect(headsOf(A)).toBe(0)

    view.rerender({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(headsOf(A)).toBe(1))
    await settle()
    expect(listTitle(view, 'k')).toBe('Pending')

    await act(async () => {
      await view.result.current.switchToChat(A, 'k')
    })
    await waitFor(async () =>
      expect((await clerum.readIndex(A)).chats.find(chat => chat.id === 'k')?.title).toBe('Pending')
    )
  })
})
