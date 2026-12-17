// @vitest-environment jsdom
/**
 * #1091 A20 — opening a server-only chat whose history starts at turn 1. The
 * index holds the server's title when one is known (A19), so that title stays
 * in the sidebar and the Latest list; the first user message names the chat
 * only while it has no title ('New Chat'). Every case runs for a stateful and
 * a stateless Host: the renderer has no branch by Host kind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { resetComposerDraftStore } from '@lib/composerDraftStore'
import { CATALOG_NOW, catalogRows } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOSTS = ['chatllm', 'chatllm-stateless'] as const
const CHAT_ID = 'from-server'
const FIRST_MESSAGE = 'first message typed by the user'

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  resetComposerDraftStore()
  uninstallMockClerum()
})

/**
 * A server-only chat, listed by the catalog with `serverTitle` and a history
 * that starts at turn 1, hydrated against the real store.
 */
async function openServerOnlyChat(host: string, serverTitle: string | undefined) {
  // The index is the real store's (T1): the entry and its title are what the
  // hydration's `createChat` wrote.
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  clerum.catalogServer.setRows(catalogRows([{ agent: host, chatId: CHAT_ID, title: serverTitle }]))
  clerum.chat.loadMessages.mockResolvedValue([])
  clerum.rpc.loadSessionMessages.mockResolvedValue({
    agent: host,
    chatId: CHAT_ID,
    state: 'idle',
    oldestTurnNumber: 1,
    latestTurnNumber: 1,
    hasMoreBefore: false,
    hasMoreAfter: false,
    turns: [
      {
        number: 1,
        user_input: FIRST_MESSAGE,
        response: 'reply',
        started_at: '2026-05-28T10:01:00Z',
        completed_at: '2026-05-28T10:01:05Z',
      },
    ],
  })

  const controller = renderController({ selectedAgent: host, agentNames: [host] })
  await waitFor(() =>
    expect(controller.result.current.latestChatSessions.some(chat => chat.id === CHAT_ID)).toBe(
      true
    )
  )
  await act(async () => {
    await controller.result.current.switchToChat(host, CHAT_ID)
  })

  // Witness: the hydration ran — the chat was created in the index with the
  // catalog's title and activity, and its turn-1 history is the visible
  // transcript.
  // D-169: with no catalog title the entry is born with the first user turn.
  expect(clerum.chat.create).toHaveBeenCalledWith(host, CHAT_ID, {
    title: serverTitle ?? FIRST_MESSAGE,
    updatedAt: CATALOG_NOW,
  })
  expect(controller.result.current.activeChatId).toBe(CHAT_ID)
  expect(controller.result.current.chatMessages.map(message => message.content)).toContain(
    FIRST_MESSAGE
  )
  return controller
}

const sidebarTitle = (controller: Awaited<ReturnType<typeof openServerOnlyChat>>) =>
  controller.result.current.chatList.find(chat => chat.id === CHAT_ID)?.title
const latestTitle = (controller: Awaited<ReturnType<typeof openServerOnlyChat>>) =>
  controller.result.current.latestChatSessions.find(chat => chat.id === CHAT_ID)?.title

describe('hydration title of a server-only chat (#1091 A20)', () => {
  it.each(HOSTS)('%s: keeps the server title instead of the first message', async host => {
    const controller = await openServerOnlyChat(host, 'Server title')

    expect(sidebarTitle(controller)).toBe('Server title')
    expect(latestTitle(controller)).toBe('Server title')
  })

  // The title is on disk (D-169); the list reads it after the re-read the
  // hydration asks for when it creates the entry (C19-6).
  it.each(HOSTS)('%s: names an untitled chat after its first message', async host => {
    const controller = await openServerOnlyChat(host, undefined)

    await waitFor(() => expect(sidebarTitle(controller)).toBe(FIRST_MESSAGE))
    expect(latestTitle(controller)).toBe(FIRST_MESSAGE)
  })
})
