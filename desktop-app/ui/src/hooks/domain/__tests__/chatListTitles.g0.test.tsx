// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { ipcHttpError } from './__fixtures__/ipcErrors'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

/**
 * G0 premises of mini-spec 19 checked on the real controllers (the engine's
 * own premises are in `catalogFeeds.g0.test.ts`).
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const T = Date.parse('2026-11-20T10:00:00.000Z')

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
  // The local index is the real store's.
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const titleOf = (view: ReturnType<typeof renderController>, chatId: string) =>
  view.result.current.chatList.find(chat => chat.id === chatId)?.title

function turnOne(text: string) {
  return [{ number: 1, user_input: text, started_at: new Date(T).toISOString() }]
}

describe('G0 of mini-spec 19 on the controllers', () => {
  // G0-22 (F-5): a hydration cut after `createChat`, before its upsert (the
  // user moved on), asks for no re-read; the next event that asks re-reads.
  it('G0-22: after a hydration cut before its re-read, the next hydration reads the index again', async () => {
    // `other` is already known to the index; `k` is a server session with no title.
    await clerum.chat.create(A, 'other', {
      title: 'Other',
      updatedAt: new Date(T - 60_000).toISOString(),
    })
    clerum.catalogServer.setRows([
      dbRow(A, 'k', T, { title: null }),
      dbRow(A, 'other', T - 60_000, { title: 'Other' }),
    ])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: turnOne(chatId === 'k' ? 'hello there' : 'other'),
      })
    )
    const realReplace = clerum.chat.replaceMessages.getMockImplementation()!
    let release!: () => void
    clerum.chat.replaceMessages.mockImplementationOnce(
      (...args: Parameters<typeof realReplace>) =>
        new Promise(resolve => {
          release = () => resolve(realReplace(...args))
        })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Chat k'))

    let first!: Promise<void>
    act(() => {
      first = view.result.current.switchToChat(A, 'k')
    })
    await waitFor(() => expect(release).toBeTypeOf('function'))
    // The user moves on while the first hydration's write is out.
    await act(async () => {
      await view.result.current.switchToChat(A, 'other')
    })
    await act(async () => {
      release()
      await first
    })

    // Witness: the entry is on disk with its first turn, and the list has not read it (F-5).
    expect((await clerum.readIndex(A)).chats.find(chat => chat.id === 'k')?.title).toBe(
      'hello there'
    )
    expect(titleOf(view, 'k')).toBe('Chat k')

    // The next event: opening k again hydrates it and asks for the re-read.
    await act(async () => {
      await view.result.current.switchToChat(A, 'k')
    })
    await waitFor(() => expect(titleOf(view, 'k')).toBe('hello there'))
  })

  // G0-25 (19-86): the only way an entry loses its local messages without
  // being deleted is a withdrawn first send; that send has already written its
  // auto-title to the entry, so the entry is not left as 'New Chat'.
  it('G0-25: a first send the server took but the client gave up on leaves the entry titled', async () => {
    clerum.rpc.invokeHostMessage.mockRejectedValue(new Error('network down'))
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
    await act(async () => {
      await view.result.current.handleCreateChat()
    })
    const chatId = view.result.current.activeChatId!
    // Witness: the new chat's entry starts as 'New Chat'.
    expect((await clerum.readIndex(A)).chats.find(chat => chat.id === chatId)?.title).toBe(
      'New Chat'
    )

    await act(async () => {
      await view.result.current.handleSendAgentMessage('please summarize')
    })

    // Witness: the send failed.
    expect(view.result.current.failedAgentSend?.content).toBe('please summarize')
    await waitFor(async () =>
      expect((await clerum.readIndex(A)).chats.find(chat => chat.id === chatId)?.title).toBe(
        'please summarize'
      )
    )
  })

  // G0-18 (CE2 on the controller): a refused rename of a chat with no server
  // title and no index entry has no title to roll back to (FIX 3); the list keeps
  // showing it. Accepted out of scope (D-157, #1136); this pins that it exists.
  it('G0-18: CE2 exists on the controller: a refused rename with nothing to roll back to stays shown', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'k', T, { title: null })])
    clerum.rpc.renameSession.mockRejectedValue(
      await ipcHttpError('rpc:renameSession', 400, 'Bad Request', { error: 'invalid title' })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(titleOf(view, 'k')).toBe('Chat k'))

    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'k', 'Refused')
    })

    // Witness: the rename was refused (no rollback write: nothing to go back to).
    expect(view.spies.pushToast).toHaveBeenCalledWith(expect.any(String), 'error')
    expect(titleOf(view, 'k')).toBe('Refused')
  })
})
