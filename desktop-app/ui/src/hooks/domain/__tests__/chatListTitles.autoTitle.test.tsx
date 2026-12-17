// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

/**
 * The first-send auto-title (G1 r3-4, r3-9): the first send only, judged
 * without IPC on the entry it created or on the index as the lists last read
 * it; a re-read that failed is asked for again by the next send.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  clerum.rpc.invokeHostMessage.mockResolvedValue({ response: 'ok' })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

type View = ReturnType<typeof renderController>
const activeTitle = (view: View) =>
  view.result.current.chatList.find(chat => chat.id === view.result.current.activeChatId)?.title
const diskTitle = async (chatId: string) =>
  (await clerum.readIndex(A)).chats.find(chat => chat.id === chatId)?.title

async function newChat() {
  const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
  await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
  clerum.catalogServer.holdCalls(true)
  await act(async () => {
    await view.result.current.handleCreateChat()
  })
  await waitFor(() => expect(activeTitle(view)).toBe('New Chat'))
  return view
}

describe('the first-send auto-title', () => {
  it('names a new chat on its first send and reads no index for the next one (r3-4a)', async () => {
    const view = await newChat()
    await act(async () => {
      await view.result.current.handleSendAgentMessage('Plan the quarterly review')
    })
    await waitFor(() => expect(activeTitle(view)).toBe('Plan the quarterly review'))
    const readsBefore = clerum.chat.getIndex.mock.calls.length
    const renamesBefore = clerum.chat.rename.mock.calls.length

    await act(async () => {
      await view.result.current.handleSendAgentMessage('And the budget')
    })

    // Witness: the second send went out.
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2)
    expect(clerum.chat.getIndex.mock.calls.length).toBe(readsBefore)
    expect(clerum.chat.rename.mock.calls.length).toBe(renamesBefore)
    expect(activeTitle(view)).toBe('Plan the quarterly review')
  })

  it('does not name a chat whose entry says New Chat but already has messages (r3-4b)', async () => {
    // An entry that stayed New Chat while it got messages (an earlier session of this chat).
    await clerum.chat.create(A, 'old', {})
    await clerum.chat.upsertMessages(A, 'old', [
      { id: 'm1', role: 'user', content: 'older', timestamp: new Date().toISOString() },
    ] as never)
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
    clerum.catalogServer.holdCalls(true)
    await act(async () => {
      await view.result.current.switchToChat(A, 'old')
    })
    // Witness: the chat is open with its message.
    await waitFor(() => expect(view.result.current.chatMessages.length).toBeGreaterThan(0))
    const renamesBefore = clerum.chat.rename.mock.calls.length

    await act(async () => {
      await view.result.current.handleSendAgentMessage('A later message')
    })

    // Witness: the send went out.
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalled()
    expect(clerum.chat.rename.mock.calls.length).toBe(renamesBefore)
    expect(await diskTitle('old')).toBe('New Chat')
  })

  it('asks for the re-read again on the next send when the auto-title re-read failed (r3-9)', async () => {
    const view = await newChat()
    const chatId = view.result.current.activeChatId!
    // The auto-title's re-read fails once.
    clerum.chat.getIndex.mockRejectedValueOnce(new Error('index read failed'))
    await act(async () => {
      await view.result.current.handleSendAgentMessage('Plan the quarterly review')
    })
    await waitFor(async () => expect(await diskTitle(chatId)).toBe('Plan the quarterly review'))
    // Witness: the list did not get it (F-5).
    expect(activeTitle(view)).toBe('New Chat')
    const renamesBefore = clerum.chat.rename.mock.calls.length

    await act(async () => {
      await view.result.current.handleSendAgentMessage('And the budget')
    })

    await waitFor(() => expect(activeTitle(view)).toBe('Plan the quarterly review'))
    // The second send only read the index again; it did not rename the chat.
    expect(clerum.chat.rename.mock.calls.length).toBe(renamesBefore)
  })

  // G1 r4-3: a rename made before the first send is the user's title; the
  // auto-title does not replace it on disk.
  it('does not replace on disk a rename made before the first send (r4-3)', async () => {
    clerum.rpc.renameSession.mockResolvedValue(undefined)
    const view = await newChat()
    const chatId = view.result.current.activeChatId!
    // The rename reads the index for its rollback target, then its re-read of
    // the index fails: the lists still read New Chat.
    clerum.chat.getIndex
      .mockImplementationOnce((agentRef: string) => clerum.readIndex(agentRef))
      .mockRejectedValueOnce(new Error('index read failed'))
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, chatId, 'My name')
    })
    // Witness: the rename is on disk.
    expect(await diskTitle(chatId)).toBe('My name')
    await act(async () => {
      await view.result.current.handleSendAgentMessage('Plan the quarterly review')
    })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })
    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalled()
    expect(await diskTitle(chatId)).toBe('My name')
  })
})
