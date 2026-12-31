// @vitest-environment jsdom
/**
 * Scenarios of the chat list over the session catalog feeds, driven through
 * the real chat controller (`useAgentChatController` → `useChatListController`
 * → `catalogFeeds`). Only the IPC bridge is fake: catalog pages come from the
 * fake session catalog (the contract's producer), the local index and
 * transcripts from a real `ChatStore`, host errors from the real producers.
 * Each test asserts what the user would see: rows, their order, the open chat,
 * toasts.
 */
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { AgentTaskTrackerProvider } from '@contexts/AgentTaskTrackerContext'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { createHostWakeStore } from '@lib/hostWakeStore'
import type { ChatIndex } from '../../../../../src/types'
import { useAgentChatController } from '../useAgentChatController'
import { localIndex, serverSessionMessages } from './__fixtures__/catalogFixtures'
import { renderController } from './__fixtures__/controllerHarness'
import { rateLimited, serverError } from './__fixtures__/fakeCatalogServer'
import { useHarnessHostAuthority } from './__fixtures__/hostAuthorityHarness'
import { ipcHttpError } from './__fixtures__/ipcErrors'
import {
  type MockClerum,
  catalogBridgeFor,
  installMockClerum,
  uninstallMockClerum,
} from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const B = 'agent-b'
const DAY = 86_400_000
const T = Date.parse('2026-11-20T10:00:00.000Z')

let clerum: MockClerum
let clock: { offset: number }

beforeEach(() => {
  clerum = installMockClerum()
  clock = { offset: 0 }
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clock.offset)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

type View = ReturnType<typeof renderController>

const ids = (rows: Array<{ id: string }>) => rows.map(row => row.id)
const latestIds = (view: View) => ids(view.result.current.latestChatSessions)
const listIds = (view: View) => ids(view.result.current.chatList)

/** Catalog requests of one feed: `agent` undefined is `all`. */
const headsOf = (agent?: string) =>
  clerum.catalogServer.calls.filter(
    call => (call.query.agent ?? undefined) === agent && !call.query.cursor
  ).length

/** Lets answered requests publish and queued timers of 0 ms run. */
async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

/** The local index is the real store's. */
function useRealIndex() {
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
}

/** `count` catalog rows of `agent`, newest at `from`, one minute apart. */
function rowsOf(agent: string, count: number, from: number, prefix = agent) {
  return Array.from({ length: count }, (_, n) =>
    dbRow(agent, `${prefix}-${String(n).padStart(3, '0')}`, from - n * 60_000)
  )
}

describe('heads and their cost', () => {
  it('S-K1c: sends no head before menu data is loaded, then one per mounted feed', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'a-1', T)])
    const view = renderController({ selectedAgent: A, agentNames: [A], loadMenuData: false })
    await settle()
    expect(clerum.catalogServer.calls).toHaveLength(0)

    view.rerender({ loadMenuData: true })
    await waitFor(() => expect(latestIds(view)).toEqual(['a-1']))
    expect([headsOf(undefined), headsOf(A)]).toEqual([1, 1])
  })

  it('S-K1b: chat → elsewhere → chat within 30 s costs no new head', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'a-1', T)])
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('a-1'))
    const before = clerum.catalogServer.calls.length

    for (const navItem of ['files', 'chat', 'files', 'chat'] as const) {
      view.rerender({ navItem })
      await settle()
    }
    expect(clerum.catalogServer.calls.length - before).toBe(0)
    expect(listIds(view)).toEqual(['a-1'])
  })

  it('S-59: with the catalog down, twenty focus events in five minutes send at most four heads', async () => {
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(clerum.catalog.listSessions).toHaveBeenCalledTimes(1))

    for (let n = 1; n <= 20; n += 1) {
      clock.offset = n * 15_000
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await settle()
    }
    // The entry head plus the backed-off retries (30 s, 60 s, 120 s).
    expect(clerum.catalog.listSessions.mock.calls.length).toBeLessThanOrEqual(5)
    expect(
      view.spies.pushToast.mock.calls.filter(([m]) => /Chat list is offline/.test(m))
    ).toHaveLength(1)
  })

  it('S-31b: a 429 shows no toast and no head leaves before Retry-After', async () => {
    clerum.catalogServer.failNext(await rateLimited('10'))
    clerum.catalogServer.setRows([dbRow(A, 'a-1', T)])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(clerum.catalogServer.calls).toHaveLength(1)

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(9_000)
    })
    expect(clerum.catalogServer.calls).toHaveLength(1)

    clock.offset = 10_000
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    vi.useRealTimers()
    await waitFor(() => expect(latestIds(view)).toEqual(['a-1']))
    expect(view.spies.pushToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Chat list'),
      'info'
    )
  })
})

describe('local activity in the list', () => {
  it('S-12b: a new chat stays listed after the terminal of its first send forces a head without it', async () => {
    useRealIndex()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-1' })
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))

    await act(async () => {
      await view.result.current.handleCreateChat()
    })
    const chatId = view.result.current.activeChatId!
    let sending!: Promise<void>
    act(() => {
      sending = view.result.current.handleSendAgentMessage('hello')
    })
    await waitFor(() => expect(clerum.hasProgressHandler('task-1')).toBe(true))
    const headsBefore = headsOf(undefined)
    await act(async () => {
      clerum.emitTaskProgress('task-1', { type: 'open', taskId: 'task-1', hostRef: A })
      clerum.emitTaskProgress('task-1', {
        type: 'terminal',
        data: { taskId: 'task-1', status: 'completed' },
      })
      await sending
    })
    // The terminal forced a head of `all`; the catalog does not list the chat yet.
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(headsBefore))
    await settle()

    expect(latestIds(view)).toContain(chatId)
    expect(listIds(view)).toContain(chatId)
  })

  it('S-102/S-125: sending in a chat beyond the loaded `all` page lists it on top of the sidebar', async () => {
    // `all` gets the 50 newest sessions of B; Y of A is older, only in A's feed.
    clerum.catalogServer.setRows([...rowsOf(B, 60, T), dbRow(A, 'y', T - 3 * DAY)])
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-y' })
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId)
    )
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('y'))
    expect(latestIds(view)).not.toContain('y')
    expect(listIds(view)).toEqual(['y'])

    // The outbox has not published: the catalog still has Y three days back.
    clerum.catalogServer.holdCalls(true)
    act(() => {
      void view.result.current.handleSendAgentMessage('hi')
    })
    await waitFor(() => expect(latestIds(view)[0]).toBe('y'))
    expect(listIds(view)).toEqual(['y'])
  })

  it('S-88: opening a chat from its agent feed does not list it in `all`', async () => {
    clerum.catalogServer.setRows([...rowsOf(B, 60, T), dbRow(A, 'x', T - 3 * DAY)])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [{ number: 1, user_input: 'q', started_at: new Date(T - 3 * DAY).toISOString() }],
      })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('x'))
    await settle()

    expect(listIds(view)).toEqual(['x'])
    expect(latestIds(view)).not.toContain('x')
  })

  it('S-85: a local unread mark that arrives after the head shows on the catalog row', async () => {
    const index: ChatIndex = {
      ...localIndex([{ id: 'x', title: 'X' }]),
      chats: [{ ...localIndex([{ id: 'x', title: 'X' }]).chats[0]!, unreadTerminal: true }],
    }
    let releaseIndex!: () => void
    const indexRead = new Promise<void>(resolve => {
      releaseIndex = resolve
    })
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexRead
      return index
    })
    clerum.catalogServer.setRows([dbRow(A, 'x', T)])
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(latestIds(view)).toEqual(['x']))
    expect(view.result.current.latestChatSessions[0]!.unreadTerminal).toBeUndefined()

    await act(async () => {
      releaseIndex()
    })
    await waitFor(() =>
      expect(view.result.current.latestChatSessions[0]!.unreadTerminal).toBe(true)
    )
  })

  it('S-11: an old local chat the catalog no longer lists stays out of the list inside the loaded range', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'new', T), dbRow(A, 'older', T - 2 * DAY)])
    // `gone` sits between the two catalog rows, inside the loaded range.
    clerum.chat.getIndex.mockResolvedValue({
      ...localIndex([]),
      chats: [
        {
          id: 'gone',
          title: 'Hidden elsewhere',
          createdAt: new Date(T - DAY).toISOString(),
          updatedAt: new Date(T - DAY).toISOString(),
          messageCount: 4,
        },
      ],
    })
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(listIds(view)).toEqual(['new', 'older']))

    // A second facade (the agent selected again) reads the index after the head.
    view.rerender({ selectedAgent: B, agentNames: [A, B] })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B] })
    await settle()
    expect(listIds(view)).toEqual(['new', 'older'])
  })
})

describe('rows the controller writes', () => {
  // Only renames write a chat's local title: the deep link's title is not a source of the chat's title; the row
  // shows what the engine knows (no page, no index entry: the placeholder).
  it('S-114: a deep link shows a provisional row at the end of its agent list, without a time', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'listed', T)])
    clerum.rpc.loadSessionMessages.mockImplementation(() => new Promise(() => undefined))
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('listed'))

    await act(async () => {
      view.result.current.setPendingChatSelection(A, 'deep', { title: 'Deep link' })
    })

    await waitFor(() => expect(listIds(view)).toEqual(['listed', 'deep']))
    expect(view.result.current.chatList[1]).toMatchObject({ title: 'Chat deep', updatedAt: '' })
  })

  it('marks the row of a chat whose task ended while another chat was open as unread', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'y', T - 1000)])
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-x' })
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId)
    )
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('x'))
    act(() => {
      void view.result.current.handleSendAgentMessage('work on x')
    })
    await waitFor(() => expect(clerum.hasProgressHandler('task-x')).toBe(true))
    await act(async () => {
      await view.result.current.switchToChat(A, 'y')
    })
    expect(
      view.result.current.chatList.find(chat => chat.id === 'x')?.unreadTerminal
    ).toBeUndefined()

    await act(async () => {
      clerum.emitTaskProgress('task-x', { type: 'open', taskId: 'task-x', hostRef: A })
      clerum.emitTaskProgress('task-x', {
        type: 'terminal',
        data: { taskId: 'task-x', status: 'completed' },
      })
    })

    await waitFor(() =>
      expect(view.result.current.chatList.find(chat => chat.id === 'x')?.unreadTerminal).toBe(true)
    )
  })
})

describe('opening a session keeps its place', () => {
  it('S-55: a hydrated session keeps the catalog activity on disk, and a restart lists it in place', async () => {
    useRealIndex()
    clerum.catalogServer.setRows([dbRow(A, 'recent', T), dbRow(A, 'y', T - 3 * DAY)])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [{ number: 1, user_input: 'question', started_at: new Date(T).toISOString() }],
      })
    )
    const first = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(listIds(first)).toEqual(['recent', 'y']))
    await act(async () => {
      await first.result.current.switchToChat(A, 'y')
    })
    await waitFor(async () =>
      expect((await clerum.readIndex(A)).chats.find(chat => chat.id === 'y')?.updatedAt).toBe(
        new Date(T - 3 * DAY).toISOString()
      )
    )
    first.unmount()

    const restarted = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(listIds(restarted)).toEqual(['recent', 'y']))
  })

  it('S-83: a deep-linked session no feed lists takes the time of its last turn, never now', async () => {
    useRealIndex()
    const lastTurnAt = new Date(T - 3 * DAY).toISOString()
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [
          { number: 1, user_input: 'first', started_at: new Date(T - 4 * DAY).toISOString() },
          { number: 2, user_input: 'last', started_at: lastTurnAt, completed_at: lastTurnAt },
        ],
      })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await settle()
    await act(async () => {
      await view.result.current.switchToChat(A, 'deep')
    })

    await waitFor(async () =>
      expect((await clerum.readIndex(A)).chats.find(chat => chat.id === 'deep')?.updatedAt).toBe(
        lastTurnAt
      )
    )
  })

  // A new chat's title is its index entry's; the list reads it after the
  // re-read that creating the entry asks for, not a local title.
  it('a new chat shows New Chat before its first message', async () => {
    useRealIndex()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000003')
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
    clerum.catalogServer.holdCalls(true)
    await act(async () => {
      await view.result.current.handleCreateChat()
    })

    // Witness: the new chat is the active one and has a row.
    await waitFor(() =>
      expect(
        view.result.current.chatList.find(chat => chat.id === view.result.current.activeChatId)
          ?.title
      ).toBe('New Chat')
    )
  })

  // A new chat whose title only lives on disk, against the first-send
  // auto-title: the send judges "still New Chat" on the entry on disk, writes
  // the auto-title there and reads the index again, so the list shows it.
  it('S-62: the auto-title of a new chat shows before any head brings a server title', async () => {
    useRealIndex()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000002')
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-2' })
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
    clerum.catalogServer.holdCalls(true)
    await act(async () => {
      await view.result.current.handleCreateChat()
    })
    act(() => {
      void view.result.current.handleSendAgentMessage('Plan the quarterly review')
    })

    await waitFor(() =>
      expect(
        view.result.current.chatList.find(chat => chat.id === view.result.current.activeChatId)
          ?.title
      ).toBe('Plan the quarterly review')
    )
  })
})

describe('auto-select of the facade', () => {
  it('S-30b: a focus refresh never moves the open chat to a newer remote session', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'x', T)])
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('x'))

    clerum.catalogServer.setRows([dbRow(A, 'y', T + 60_000), dbRow(A, 'x', T)])
    clock.offset = 31_000
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(listIds(view)).toEqual(['y', 'x']))
    expect(view.result.current.activeChatId).toBe('x')
  })

  it('S-86: with the catalog down, a facade asked twice never changes the open chat', async () => {
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'local', title: 'Local' }]))
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('local'))

    clock.offset = 10_000
    view.rerender({ navItem: 'files' })
    await settle()
    view.rerender({ navItem: 'chat' })
    await settle()
    expect(view.result.current.activeChatId).toBe('local')
  })
})

describe('the state machine seeds only what the feeds publish', () => {
  it('S-166: a late head that still lists a deleted chat recreates neither its row nor its badge', async () => {
    clerum.catalogServer.setRows([
      dbRow(A, 'x', T, { state: 'awaiting_approval', activeTaskId: 't-x', pendingApproval: true }),
      dbRow(A, 'keep', T - 1000),
    ])
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(latestIds(view)).toEqual(['x', 'keep']))

    clerum.catalogServer.holdCalls(true)
    view.rerender({ agentNames: [A, B] })
    await waitFor(() => expect(clerum.catalogServer.pending().length).toBeGreaterThan(0))
    await act(async () => {
      const deletion = await view.result.current.captureChatDeleteFence(A)
      await view.result.current.handleDeleteChatForAgent(A, 'x', deletion)
    })
    await act(async () => {
      clerum.catalogServer.holdCalls(false)
      for (const call of clerum.catalogServer.pending()) call.releaseAsSent()
    })
    await settle()

    expect(latestIds(view)).toEqual(['keep'])
    expect(view.result.current.sessionStateByChatKey[makeTaskKey(A, 'x')]).toBeUndefined()
  })
})

describe('rename rollback', () => {
  it('a rejected rename goes back to the title the list showed, not to an older index title', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'c1', title: 'old local' }]))
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'Server title' })])
    clerum.rpc.renameSession.mockRejectedValue(new Error('Rename session failed (400)'))
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(view.result.current.chatList[0]?.title).toBe('Server title'))

    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'new')
    })

    await waitFor(() => expect(view.result.current.chatList[0]?.title).toBe('Server title'))
    expect(view.result.current.latestChatSessions[0]?.title).toBe('Server title')
    expect(view.spies.pushToast).toHaveBeenCalledWith(expect.any(String), 'error')
  })
})

describe('rename rollback writes only a persistable title', () => {
  // The hydration writes the first-turn title to the index when it
  // creates the entry, so the index title IS the first-turn title, and that is
  // the persistable rollback target. The list reads it after the re-read the
  // hydration asks for.
  it('rolls an untitled server session back to its index title, which the hydration wrote', async () => {
    useRealIndex()
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: null })])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [{ number: 1, user_input: 'first question', started_at: new Date(T).toISOString() }],
      })
    )
    clerum.rpc.renameSession.mockRejectedValue(new Error('Rename session failed (400)'))
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(listIds(view)).toEqual(['c1']))
    await act(async () => {
      await view.result.current.switchToChat(A, 'c1')
    })
    await waitFor(() => expect(view.result.current.chatList[0]!.title).toBe('first question'))
    const writesBefore = clerum.chat.rename.mock.calls.length

    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'new')
    })

    // What reaches the index: the optimistic title, then the rollback target.
    expect(clerum.chat.rename.mock.calls.slice(writesBefore).map(call => call[2])).toEqual([
      'new',
      'first question',
    ])
  })
})

describe('rename rollback target across catalog pages', () => {
  /** An index whose rename IPC writes through, so a confirmed rename lands. */
  function statefulIndex(title: string) {
    const index = localIndex([{ id: 'c1', title }])
    clerum.chat.getIndex.mockImplementation(async () => ({
      ...index,
      chats: index.chats.map(chat => ({ ...chat })),
    }))
    clerum.chat.rename.mockImplementation(async (_agent: string, id: string, next: string) => {
      const chat = index.chats.find(entry => entry.id === id)
      if (chat) chat.title = next
    })
  }

  /** Renames c1, has the server reject it, and returns the rollback's write. */
  async function rejectedRenameWrites(view: View) {
    clerum.rpc.renameSession.mockRejectedValueOnce(new Error('Rename session failed (400)'))
    const before = clerum.chat.rename.mock.calls.length
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'attempt')
    })
    return clerum.chat.rename.mock.calls.slice(before).map(call => call[2])
  }

  it('a page requested earlier does not replace the title a later page reported', async () => {
    statefulIndex('Index title')
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'Old server title' })])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(2))
    const allHead = clerum.catalogServer.pending().find(call => call.query.agent === undefined)!
    clerum.catalogServer
      .pending()
      .find(call => call.query.agent === A)!
      .release()
    await settle()
    // A later head of A's feed reports the new title.
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'New server title' })])
    view.rerender({ selectedAgent: A, agentNames: [A, B] })
    await waitFor(() =>
      expect(clerum.catalogServer.pending().some(call => call.query.agent === A)).toBe(true)
    )
    clerum.catalogServer
      .pending()
      .find(call => call.query.agent === A)!
      .release()
    await settle()
    // The earlier `all` head lands last, with the old title.
    await act(async () => {
      allHead.releaseAsSent()
    })
    await settle()
    clerum.catalogServer.holdCalls(false)

    expect(await rejectedRenameWrites(view)).toEqual(['attempt', 'New server title'])
  })

  it('a page that reports no title any more sends the rollback to the index title', async () => {
    statefulIndex('Index title')
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'Server title' })])
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(view.result.current.chatList[0]?.title).toBe('Server title'))
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: null })])
    const sent = clerum.catalogServer.calls.length
    view.rerender({ selectedAgent: A, agentNames: [A, B] })
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(sent))
    await settle()

    expect(await rejectedRenameWrites(view)).toEqual(['attempt', 'Index title'])
  })

  it('a title the previous team reported is not a rollback target in the next one', async () => {
    statefulIndex('Index title')
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'Team 1 title' })])
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(view.result.current.chatList[0]?.title).toBe('Team 1 title'))
    clerum.catalogServer.setRows([])
    view.rerender({ currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' })
    await settle()

    expect(await rejectedRenameWrites(view)).toEqual(['attempt', 'Index title'])
  })

  it('a rename confirmed after the page is the rollback target, not the older server title', async () => {
    statefulIndex('Index title')
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'Server title' })])
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(view.result.current.chatList[0]?.title).toBe('Server title'))
    clerum.rpc.renameSession.mockResolvedValueOnce({ title: 'Confirmed' })
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'Confirmed')
    })

    expect(await rejectedRenameWrites(view)).toEqual(['attempt', 'Confirmed'])
  })
})

describe('renames on a sleeping host', () => {
  function wakeStore() {
    return createHostWakeStore({
      wakeHost: async () => ({ status: 'not-stateless', ageMs: 0 }),
      getHostStatus: async () => ({}),
      isHostAccessBlocked: () => false,
    })
  }

  it('a 503 from a host that has not answered since the PATCH does not spend the rename budget', async () => {
    const hostWakeStore = wakeStore()
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'c1', title: 'old' }]))
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'old' })])
    clerum.rpc.renameSession.mockRejectedValue(
      await ipcHttpError('rpc:renameSession', 503, 'Service Unavailable', { error: 'asleep' })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A], hostWakeStore })
    await waitFor(() => expect(listIds(view)).toEqual(['c1']))
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'new')
    })

    // Twelve reconnects: more than the budget, each one a failed attempt while
    // the host never answered.
    for (let n = 0; n < 12; n += 1) {
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await settle()
    }
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(13)

    // The host answers: the rename goes, and this time it lands.
    clerum.rpc.renameSession.mockResolvedValue({ title: 'new' })
    await act(async () => {
      hostWakeStore.noteHostAlive(A, hostWakeStore.scopeGeneration())
    })
    await waitFor(() => expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(14))
    expect(view.result.current.chatList[0]!.title).toBe('new')
  })

  it('a 503 after the host answered since the PATCH spends the budget', async () => {
    const hostWakeStore = wakeStore()
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'c1', title: 'old' }]))
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'old' })])
    const failure = await ipcHttpError('rpc:renameSession', 503, 'Service Unavailable', {
      error: 'rename failed',
    })
    clerum.rpc.renameSession.mockImplementation(async () => {
      // The host is alive while the PATCH is in flight: the 503 is the rename's.
      hostWakeStore.noteHostAlive(A, hostWakeStore.scopeGeneration())
      throw failure
    })
    const view = renderController({ selectedAgent: A, agentNames: [A], hostWakeStore })
    await waitFor(() => expect(listIds(view)).toEqual(['c1']))
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'new')
    })
    for (let n = 0; n < 12; n += 1) {
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await settle()
    }
    // The first attempt plus the four retries the budget allows.
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(5)
  })

  it('a deterministic 503 from an awake host stops PATCHing at its own cap and keeps the title', async () => {
    const hostWakeStore = wakeStore()
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'c1', title: 'old' }]))
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'old' })])
    clerum.rpc.renameSession.mockRejectedValue(
      await ipcHttpError('rpc:renameSession', 503, 'Service Unavailable', { error: 'broken' })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A], hostWakeStore })
    await waitFor(() => expect(listIds(view)).toEqual(['c1']))
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'new')
    })

    // The host keeps answering (a send, a reconnect, an opened chat): every
    // proof of life retries the rename, which fails again with the same 503.
    // Each retry leaves right after the proof of life, so none shows a newer one.
    const proofsOfLife = async (count: number) => {
      for (let n = 0; n < count; n += 1) {
        await act(async () => {
          hostWakeStore.noteHostAlive(A, hostWakeStore.scopeGeneration())
        })
        await settle()
      }
    }
    await proofsOfLife(30)
    // Literal on purpose: the user's own attempt plus the 20 retries that
    // proofs of life fired (the cap of the unspent 503s, not the budget of 5).
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(21)

    await proofsOfLife(5)
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(21)
    expect(view.result.current.chatList[0]!.title).toBe('new')
  })

  it('reconnects past the 503 cap do not retire the rename of a sleeping host', async () => {
    const hostWakeStore = wakeStore()
    clerum.chat.getIndex.mockResolvedValue(localIndex([{ id: 'c1', title: 'old' }]))
    clerum.catalogServer.setRows([dbRow(A, 'c1', T, { title: 'old' })])
    clerum.rpc.renameSession.mockRejectedValue(
      await ipcHttpError('rpc:renameSession', 503, 'Service Unavailable', { error: 'asleep' })
    )
    const view = renderController({ selectedAgent: A, agentNames: [A], hostWakeStore })
    await waitFor(() => expect(listIds(view)).toEqual(['c1']))
    await act(async () => {
      await view.result.current.handleRenameChatForAgent(A, 'c1', 'new')
    })

    // The network flaps more times than the 503 cap (20) while the host sleeps:
    // a reconnect says nothing about the host, so every one retries and none
    // spends a budget.
    for (let n = 0; n < 25; n += 1) {
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await settle()
    }
    expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(26)

    // The host wakes: the rename still goes, and lands.
    clerum.rpc.renameSession.mockResolvedValue({ title: 'new' })
    await act(async () => {
      hostWakeStore.noteHostAlive(A, hostWakeStore.scopeGeneration())
    })
    await waitFor(() => expect(clerum.rpc.renameSession).toHaveBeenCalledTimes(27))
    expect(view.result.current.chatList[0]!.title).toBe('new')
  })
})

describe('scope and mount', () => {
  it('reads no local index of the previous access list after a scope change', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalledWith(A))
    clerum.chat.getIndex.mockClear()

    // The scope changes while menu data reloads; the access list still holds
    // the previous identity's agents until the new one arrives.
    const team2 = { currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' }
    view.rerender({ ...team2, agentNames: [A], loadMenuData: false })
    await settle()
    view.rerender({ ...team2, agentNames: [B], loadMenuData: false })
    await settle()
    view.rerender({ ...team2, agentNames: [B], loadMenuData: true })
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalledWith(B))
    expect(clerum.chat.getIndex).not.toHaveBeenCalledWith(A)
  })

  it('reads the local index of an agent added to the access list', async () => {
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === B ? localIndex([{ id: 'b-local', title: 'B local' }]) : localIndex([])
    )
    clerum.catalog.listSessions.mockRejectedValue(await serverError(503))
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalledWith(A))

    view.rerender({ agentNames: [A, B] })
    await waitFor(() => expect(latestIds(view)).toEqual(['b-local']))
  })

  it('lists sessions under StrictMode, where the first engine is disposed on the replayed mount', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'a-1', T)])
    const { result } = renderHook(
      () => {
        const authority = useHarnessHostAuthority()
        return useAgentChatController({
          selectedAgent: A,
          agentNames: [A],
          currentTeamId: 'team-1',
          chatAuthorityTeamId: 'team-1',
          currentEnvironmentKey: 'env-test',
          currentTeamName: 'Team 1',
          isAuthenticated: true,
          sessionRenewal: 'ok',
          loadMenuData: true,
          navItem: 'agents',
          pushToast: vi.fn(),
          pushNotification: vi.fn(),
          agentDisplayName: (agentName: string) => agentName,
          canDeliverChatResponseNotification: () => true,
          showDesktopNotification: vi.fn(async () => 'granted' as const),
          openAgentConversationFromNotification: vi.fn(async () => undefined),
          decideApprovalFromNotification: vi.fn(async () => undefined),
          onHostAccessRevoked: authority.onHostAccessRevoked,
          onHostAuthorityUncertain: authority.onHostAuthorityUncertain,
          isHostAccessBlocked: authority.isHostAccessBlocked,
          getHostAuthorityEpoch: authority.getHostAuthorityEpoch,
          hostAuthorityRevision: authority.revision,
        } as Parameters<typeof useAgentChatController>[0])
      },
      {
        reactStrictMode: true,
        wrapper: ({ children }: { children: ReactNode }) => (
          <AgentTaskTrackerProvider>{children}</AgentTaskTrackerProvider>
        ),
      }
    )

    await waitFor(() => expect(ids(result.current.latestChatSessions)).toEqual(['a-1']))
    expect(ids(result.current.chatList)).toEqual(['a-1'])
  })
})

/** The harness controller's authority scope (no `currentUserId` given). */
const HARNESS_SCOPE = { environmentKey: 'env-test', userId: 'unknown-user', teamId: 'team-1' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

describe('the list against its local index and its mask', () => {
  it('S-6b: a chat the index knows as old, with newer activity on the server, takes its catalog place', async () => {
    clerum.chat.getIndex.mockResolvedValue({
      ...localIndex([]),
      chats: [
        {
          id: 'y',
          title: 'Y',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: new Date(T - 3 * DAY).toISOString(),
          messageCount: 4,
        },
        {
          id: 'z',
          title: 'Z',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: new Date(T - DAY).toISOString(),
          messageCount: 4,
        },
      ],
    })
    clerum.catalogServer.setRows([dbRow(A, 'y', T), dbRow(A, 'z', T - DAY)])
    const view = renderController({ selectedAgent: A, agentNames: [A] })

    await waitFor(() => expect(listIds(view)).toEqual(['y', 'z']))
    expect(latestIds(view)).toEqual(['y', 'z'])
  })

  it('S-10: with the index slower than the head, the list shows the catalog and then the local draft', async () => {
    const index = deferred<ChatIndex>()
    clerum.chat.getIndex.mockReturnValue(index.promise)
    clerum.catalogServer.setRows([dbRow(A, 'server', T)])
    const view = renderController({ selectedAgent: null, agentNames: [A] })
    await waitFor(() => expect(latestIds(view)).toEqual(['server']))

    await act(async () => {
      index.resolve({
        ...localIndex([]),
        chats: [
          {
            id: 'draft',
            title: 'New Chat',
            createdAt: new Date(T - DAY).toISOString(),
            updatedAt: new Date(T - DAY).toISOString(),
            messageCount: 0,
            origin: 'local',
          },
          {
            id: 'stale',
            title: 'Stale',
            createdAt: new Date(T - DAY).toISOString(),
            updatedAt: new Date(T - DAY).toISOString(),
            messageCount: 3,
          },
        ],
      })
    })

    await waitFor(() => expect(latestIds(view)).toEqual(['server', 'draft']))
  })

  it('S-10b: a chat deleted here never shows while the tombstones and the index are slow', async () => {
    await clerum.chat.create(A, 'x')
    await clerum.chat.delete(A, 'x', {
      version: 1,
      authorityScope: HARNESS_SCOPE,
      bindingGeneration: 1,
      sessionGeneration: 1,
    })
    const realTombstones = clerum.chat.listTombstones.getMockImplementation()!
    const tombstonesGate = deferred<void>()
    clerum.chat.listTombstones.mockImplementation(async () => {
      await tombstonesGate.promise
      return realTombstones()
    })
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) => {
      await indexGate.promise
      return clerum.readIndex(agentRef)
    })
    clerum.catalogServer.setRows([dbRow(A, 'x', T), dbRow(A, 'kept', T - 1000)])
    const seen = new Set<string>()
    const view = renderController(
      { selectedAgent: A, agentNames: [A] },
      {
        onRender: c => [...c.latestChatSessions, ...c.chatList].forEach(chat => seen.add(chat.id)),
      }
    )
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(0))
    await settle()

    await act(async () => {
      tombstonesGate.resolve()
      indexGate.resolve()
    })
    await waitFor(() => expect(latestIds(view)).toEqual(['kept']))
    expect(seen.has('x')).toBe(false)
  })

  it('S-12: a chat with local activity a minute ago and not yet in the catalog shows once', async () => {
    clerum.chat.getIndex.mockResolvedValue({
      ...localIndex([]),
      chats: [
        {
          id: 'sent',
          title: 'Sent',
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          updatedAt: new Date(Date.now() - 60_000).toISOString(),
          messageCount: 2,
        },
      ],
    })
    clerum.catalogServer.setRows([dbRow(A, 'older', T - 3 * DAY)])
    const view = renderController({ selectedAgent: A, agentNames: [A] })

    await waitFor(() => expect(listIds(view)).toEqual(['sent', 'older']))
    await settle()
    expect(latestIds(view)).toEqual(['sent', 'older'])
  })

  it('S-104: reselecting an agent within the cooldown shows none of its hidden or unlisted local chats', async () => {
    const listed = rowsOf(A, 60, T)
    const localOnly = Array.from({ length: 40 }, (_, n) => ({
      id: `hidden-${n}`,
      title: `Hidden ${n}`,
      createdAt: new Date(T - DAY).toISOString(),
      updatedAt: new Date(T - 2 * 60_000 - n).toISOString(),
      messageCount: 3,
    }))
    clerum.chat.getIndex.mockResolvedValue({
      ...localIndex([]),
      chats: [
        ...listed.map(row => ({
          id: row.chatId,
          title: String(row.title),
          createdAt: new Date(T - DAY).toISOString(),
          updatedAt: new Date(Number(row.lastActivityAt)).toISOString(),
          messageCount: 2,
        })),
        ...localOnly,
      ],
    })
    clerum.catalogServer.setRows(listed)
    const view = renderController({ selectedAgent: A, agentNames: [A, B] })
    await waitFor(() => expect(listIds(view)).toHaveLength(50))
    const heads = headsOf(A)

    clock.offset = 10_000
    view.rerender({ selectedAgent: B, agentNames: [A, B] })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B] })
    await settle()

    expect(headsOf(A)).toBe(heads)
    expect(listIds(view)).toEqual(listed.slice(0, 50).map(row => row.chatId))
  })

  it('S-160: an agent whose index this version cannot read shows no rows, and does once it reads again', async () => {
    const bridge = catalogBridgeFor(HARNESS_SCOPE)
    clerum.chat.listTombstones.mockImplementation(() => bridge.store.listTombstones())
    const futureIndex = join(bridge.storeDir, 'r', 'index.json')
    await fs.mkdir(join(bridge.storeDir, 'r'), { recursive: true })
    await fs.writeFile(futureIndex, JSON.stringify({ version: 99, chats: [] }))
    clerum.catalogServer.setRows([dbRow(A, 'a-1', T), dbRow('r', 'r-1', T - 1000)])
    const view = renderController({ selectedAgent: null, agentNames: [A, 'r'] })

    await waitFor(() => expect(latestIds(view)).toEqual(['a-1']))
    expect(view.result.current.latestChatSessionsLoading).toBe(false)

    await fs.rm(futureIndex)
    await waitFor(() => expect(latestIds(view)).toEqual(['a-1', 'r-1']), { timeout: 5_000 })
  })
})

describe('the facade across selections (auto-select)', () => {
  it('S-38: an agent reselected within 30 s shows its rows at once and sends no head', async () => {
    clerum.catalogServer.setRows([dbRow(A, 'a-1', T), dbRow(A, 'a-2', T - 1000)])
    const view = renderController({ selectedAgent: A, agentNames: [A, B] })
    await waitFor(() => expect(listIds(view)).toEqual(['a-1', 'a-2']))
    const heads = headsOf(A)

    clock.offset = 10_000
    view.rerender({ selectedAgent: null, agentNames: [A, B] })
    await settle()
    const states: Array<{ loading: boolean; ids: string[] }> = []
    view.rerender({ selectedAgent: A, agentNames: [A, B] })
    states.push({ loading: view.result.current.chatListLoading, ids: listIds(view) })
    await settle()

    expect(states[0]).toEqual({ loading: false, ids: ['a-1', 'a-2'] })
    expect(headsOf(A)).toBe(heads)
  })

  it('S-39: a team switch on the chat route opens the newest session of the new team', async () => {
    clerum.catalogServer.setRows([dbRow(A, 't1-chat', T)])
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('t1-chat'))
    const headsBefore = headsOf(A)

    clerum.catalogServer.setRows([dbRow(A, 't2-older', T - DAY), dbRow(A, 't2-newest', T + 1000)])
    view.rerender({ navItem: 'chat', currentTeamId: 'team-2', chatAuthorityTeamId: 'team-2' })

    await waitFor(() => expect(view.result.current.activeChatId).toBe('t2-newest'))
    expect(headsOf(A) - headsBefore).toBeLessThanOrEqual(2)
  })

  it('S-40: an agent selected again within the cooldown opens the newest catalog session, not a newer local one', async () => {
    clerum.chat.getIndex.mockResolvedValue({
      ...localIndex([]),
      chats: [
        {
          id: 'local-newer',
          title: 'Hidden elsewhere',
          createdAt: new Date(T).toISOString(),
          updatedAt: new Date(T + DAY).toISOString(),
          messageCount: 3,
        },
      ],
    })
    clerum.catalogServer.setRows([
      dbRow(A, 'catalog-newest', T),
      dbRow(A, 'catalog-older', T - DAY),
    ])
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await waitFor(() => expect(listIds(view)).toEqual(['catalog-newest', 'catalog-older']))

    clock.offset = 10_000
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })

    await waitFor(() => expect(view.result.current.activeChatId).toBe('catalog-newest'))
  })

  it('S-84: a facade parked before the tombstones are ready opens the newest session once they are', async () => {
    const tombstonesGate = deferred<void>()
    const realTombstones = clerum.chat.listTombstones.getMockImplementation()!
    clerum.chat.listTombstones.mockImplementation(async () => {
      await tombstonesGate.promise
      return realTombstones()
    })
    clerum.catalogServer.setRows([dbRow(A, 'newest', T), dbRow(A, 'older', T - DAY)])
    const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(headsOf(A)).toBeGreaterThan(0))
    await settle()
    // A forced head without the facade (an access-list change) while parked.
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    expect(view.result.current.activeChatId).toBeNull()

    await act(async () => {
      tombstonesGate.resolve()
    })

    await waitFor(() => expect(view.result.current.activeChatId).toBe('newest'))
  })
})

describe('opening and hydrating', () => {
  it('S-41: opening an old local chat with newer server activity and a new title keeps it on top with that title', async () => {
    clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
    await clerum.chat.create(A, 'y', {
      title: 'Old title',
      updatedAt: new Date(T - 3 * DAY).toISOString(),
    })
    clerum.catalogServer.setRows([
      dbRow(A, 'y', T - 3_600_000, { title: 'Renamed' }),
      dbRow(A, 'other', T - DAY),
    ])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId)
    )
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(listIds(view)).toEqual(['y', 'other']))

    await act(async () => {
      await view.result.current.switchToChat(A, 'y')
    })
    await settle()

    expect(listIds(view)).toEqual(['y', 'other'])
    expect(view.result.current.chatList[0]!.title).toBe('Renamed')
  })

  it('S-57: a hydration that failed after creating the index entry does not keep a chat hidden elsewhere', async () => {
    clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
    clerum.catalogServer.setRows([dbRow(A, 'x', T - DAY), dbRow(A, 'other', T - 2 * DAY)])
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [{ number: 1, user_input: 'q', started_at: new Date(T - DAY).toISOString() }],
      })
    )
    clerum.chat.replaceMessages.mockRejectedValue(new Error('disk full'))
    const first = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(listIds(first)).toEqual(['x', 'other']))
    await act(async () => {
      await first.result.current.switchToChat(A, 'x').catch(() => undefined)
    })
    // Witness: the entry was created before the hydration failed.
    expect((await clerum.readIndex(A)).chats.map(chat => chat.id)).toContain('x')
    first.unmount()

    // Restart: another device hid x.
    clerum.catalogServer.setRows([dbRow(A, 'other', T - 2 * DAY)])
    const restarted = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(2))
    await settle()

    expect(listIds(restarted)).toEqual(['other'])
  })
})

describe('opened rows after a failed head', () => {
  it('S-100: once the agent head publishes, an opened chat beyond its first page leaves the list unless it is the open one', async () => {
    const ofX = rowsOf(A, 130, T)
    clerum.catalogServer.setRows(ofX)
    // The entry heads and the facade's head all fail.
    clerum.catalogServer.failNext(
      await serverError(502),
      await serverError(502),
      await serverError(502)
    )
    clerum.rpc.loadSessionMessages.mockImplementation((_h: string, agent: string, chatId: string) =>
      serverSessionMessages(agent, chatId, {
        turns: [{ number: 1, user_input: 'q', started_at: new Date(T - DAY).toISOString() }],
      })
    )
    const y1 = ofX[0]!.chatId
    const y2 = ofX[119]!.chatId
    // The facade reads the index while the entry heads are still out, so its
    // head waits behind them and fails too.
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A] })
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
    await settle()
    clerum.catalogServer.holdCalls(false)
    for (const call of clerum.catalogServer.pending()) call.release()
    await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThanOrEqual(3))
    await settle()
    expect(listIds(view)).toEqual([])

    await act(async () => {
      await view.result.current.switchToChat(A, y2)
    })
    await act(async () => {
      await view.result.current.switchToChat(A, y1)
    })
    expect(listIds(view)).toContain(y2)

    // A forced head of the agent publishes the first page.
    view.rerender({ selectedAgent: A, agentNames: [A, B] })
    await waitFor(() => expect(listIds(view)).toContain(ofX[49]!.chatId))

    expect(listIds(view)).toContain(y1)
    expect(listIds(view)).not.toContain(y2)
  })
})

describe('S-168: the cooldown auto-select judges the selection its caller made', () => {
  /** Agent A: server session s-1 a day old, and a New chat D started here. */
  function agentWithDraft() {
    const now = Date.now()
    clerum.chat.getIndex.mockImplementation(async (agentRef: string) =>
      agentRef === A
        ? {
            ...localIndex([]),
            chats: [
              {
                id: 'd',
                title: 'New Chat',
                createdAt: new Date(now).toISOString(),
                updatedAt: new Date(now).toISOString(),
                messageCount: 0,
                origin: 'local' as const,
              },
            ],
          }
        : localIndex([])
    )
    clerum.catalogServer.setRows([dbRow(A, 's-1', now - DAY)])
  }

  async function openAThenB() {
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(view.result.current.activeChatId).toBe('d'))
    await waitFor(() => expect(headsOf(A)).toBeGreaterThan(0))
    await settle()
    view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await settle()
    return view
  }

  it('A→B→A within the cooldown opens D', async () => {
    agentWithDraft()
    const view = await openAThenB()
    const heads = headsOf(A)

    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()

    expect(headsOf(A)).toBe(heads)
    expect(view.result.current.activeChatId).toBe('d')
  })

  it('A→B→A after the cooldown opens D', async () => {
    agentWithDraft()
    const view = await openAThenB()

    clock.offset = 60_000
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(headsOf(A)).toBeGreaterThan(1))
    await settle()

    expect(view.result.current.activeChatId).toBe('d')
  })

  it('A→B→A within the cooldown with a slow switch to D still opens D', async () => {
    agentWithDraft()
    const view = await openAThenB()
    const realLoad = clerum.chat.loadMessages.getMockImplementation()!
    const gate = deferred<void>()
    clerum.chat.loadMessages.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === 'd') await gate.promise
      return realLoad(...(args as Parameters<typeof realLoad>))
    })

    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      gate.resolve()
    })
    await settle()

    expect(view.result.current.activeChatId).toBe('d')
  })

  it('a `none` written while the head of the facade flies suppresses its auto-select', async () => {
    agentWithDraft()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() =>
      expect(clerum.catalogServer.pending().some(c => c.query.agent === A)).toBe(true)
    )

    await act(async () => {
      view.result.current.setPendingChatSelection(A, null)
    })
    await act(async () => {
      clerum.catalogServer.holdCalls(false)
      for (const call of clerum.catalogServer.pending()) call.release()
    })
    await settle()

    expect(listIds(view)).toEqual(['s-1'])
    expect(view.result.current.activeChatId).toBeNull()
  })

  it('a pending `none` survives a re-run of the effect while the stale head still flies', async () => {
    agentWithDraft()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    const view = renderController({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(0))
    await settle()
    // `none` for A, asked while B is selected: it carries the suppression mark.
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    })
    // Facade 1 of A sends its head, held in flight.
    clerum.catalogServer.holdCalls(true)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() =>
      expect(clerum.catalogServer.pending().some(c => c.query.agent === A)).toBe(true)
    )
    // The effect re-runs with the same revision; the new facades read the index.
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexGate.promise
      return localIndex([])
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    // The new facade reads the index while the stale head still flies, and its
    // caller finds nothing to open; then the stale head publishes.
    await act(async () => {
      indexGate.resolve()
    })
    await settle()
    await act(async () => {
      clerum.catalogServer.holdCalls(false)
      for (const call of clerum.catalogServer.pending()) call.release()
    })
    await settle()

    expect(listIds(view)).toEqual(['s-1'])
    expect(view.result.current.activeChatId).toBeNull()
  })

  it('a `none` does not outlive leaving the agent while its head flew', async () => {
    const now = Date.now()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([dbRow(A, 's-1', now - DAY)])
    const view = renderController({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(0))
    await settle()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    })
    // A is selected with its head in flight, and left before the head lands.
    clerum.catalogServer.holdCalls(true)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() =>
      expect(clerum.catalogServer.pending().some(c => c.query.agent === A)).toBe(true)
    )
    view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      clerum.catalogServer.holdCalls(false)
      for (const call of clerum.catalogServer.pending()) call.release()
    })
    await settle()

    // Minutes later A has a newer session, and A is visited with nothing pending.
    clock.offset = 120_000
    clerum.catalogServer.setRows([dbRow(A, 's-2', Date.now()), dbRow(A, 's-1', now - DAY)])
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })

    await waitFor(() => expect(view.result.current.activeChatId).toBe('s-2'))
  })

  it('a switch to D that rejects still lets the facade settle without opening s-1', async () => {
    agentWithDraft()
    const view = await openAThenB()
    clerum.chat.setLastActive.mockRejectedValueOnce(new Error('index write failed'))

    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()

    expect(view.result.current.activeChatId).not.toBe('s-1')
    expect(view.spies.pushToast).toHaveBeenCalledWith(
      expect.stringContaining('index write failed'),
      'error'
    )
  })

  // ─── A `none` request belongs to its request, not to the agent ───

  /** Releases every held catalog call, and those they start, and stops holding. */
  async function releaseHeads() {
    for (let round = 0; round < 3; round += 1) {
      await act(async () => {
        clerum.catalogServer.holdCalls(false)
        for (const call of clerum.catalogServer.pending()) call.release()
      })
      await settle()
    }
  }

  const headOfAFlies = () =>
    waitFor(() => expect(clerum.catalogServer.pending().some(c => c.query.agent === A)).toBe(true))

  /** B selected, A with server session s-1 a day old and no local chats. */
  async function onBWithAgentAOld() {
    const now = Date.now()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([dbRow(A, 's-1', now - DAY)])
    const view = renderController({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(0))
    await settle()
    return { view, now }
  }

  /** Minutes later A has a newer session s-2, and its head may leave again. */
  function laterWithNewerSession(now: number) {
    clock.offset = 120_000
    clerum.catalogServer.setRows([dbRow(A, 's-2', Date.now()), dbRow(A, 's-1', now - DAY)])
  }

  /** `none` for A asked from B, then A selected: its run serves it while the head flies. */
  async function serveNoneWithHeadInFlight() {
    const { view, now } = await onBWithAgentAOld()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    })
    clerum.catalogServer.holdCalls(true)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await headOfAFlies()
    await settle()
    return { view, now }
  }

  it('S-168g: a `none` that moved the revision off the chat route suppresses the next visit to chat', async () => {
    const now = Date.now()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([dbRow(A, 's-1', now - DAY)])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await headOfAFlies()
    await settle()
    // From the drawer: the route stays on Files and the effect does not re-run.
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    })
    await releaseHeads()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await releaseHeads()

    expect(listIds(view)).toEqual(['s-1'])
    expect(view.result.current.activeChatId).toBeNull()
  })

  it('S-168h: a served `none` does not suppress a facade asked under a later revision', async () => {
    const { view } = await serveNoneWithHeadInFlight()
    await act(async () => {
      view.result.current.clearActiveChat()
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await releaseHeads()

    await waitFor(() => expect(view.result.current.activeChatId).toBe('s-1'))
  })

  it('S-168i: under StrictMode a pending `none` survives a re-run of the effect while the stale head still flies', async () => {
    agentWithDraft()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    const view = renderController(
      { selectedAgent: B, agentNames: [A, B], navItem: 'chat' },
      { reactStrictMode: true }
    )
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(0))
    await settle()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    })
    clerum.catalogServer.holdCalls(true)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await headOfAFlies()
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexGate.promise
      return localIndex([])
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      indexGate.resolve()
    })
    await settle()
    await releaseHeads()

    expect(listIds(view)).toEqual(['s-1'])
    expect(view.result.current.activeChatId).toBeNull()
  })

  for (const withNone of [true, false]) {
    const label = withNone ? 'a served `none`' : 'control, no `none`'
    it(`S-168j: re-run, then leaving A while the next facade reads its index: ${label}`, async () => {
      const { view, now } = await onBWithAgentAOld()
      if (withNone) {
        await act(async () => {
          view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
        })
      }
      clerum.catalogServer.holdCalls(true)
      view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
      await headOfAFlies()
      await settle()
      const indexGate = deferred<void>()
      clerum.chat.getIndex.mockImplementation(async () => {
        await indexGate.promise
        return localIndex([])
      })
      // A route change re-runs the effect; its facade reads the index while the
      // stale head publishes, and A is left before that read resolves.
      view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
      await settle()
      await releaseHeads()
      view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'files' })
      await settle()
      await act(async () => {
        indexGate.resolve()
      })
      await settle()
      clerum.chat.getIndex.mockResolvedValue(localIndex([]))

      laterWithNewerSession(now)
      view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })

      await waitFor(() => expect(view.result.current.activeChatId).toBe('s-2'))
    })

    it(`S-168k: A→B→A while the head of the first facade flies: ${label}`, async () => {
      const { view, now } = await onBWithAgentAOld()
      if (withNone) {
        await act(async () => {
          view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
        })
      }
      clerum.catalogServer.holdCalls(true)
      view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
      await headOfAFlies()
      await settle()
      view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
      await settle()
      laterWithNewerSession(now)
      view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
      await settle()
      await releaseHeads()

      await waitFor(() => expect(view.result.current.activeChatId).toBe('s-2'))
    })
  }

  it('S-168l: once its facade consumed it, a served `none` does not suppress a later re-run', async () => {
    const { view, now } = await serveNoneWithHeadInFlight()
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexGate.promise
      return localIndex([])
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      indexGate.resolve()
    })
    await settle()
    await releaseHeads()
    expect(view.result.current.activeChatId).toBeNull()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))

    // The re-run opens s-1 from the published view; only the facade's own
    // auto-select can move it to s-2.
    laterWithNewerSession(now)
    clerum.catalogServer.holdCalls(true)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    expect(view.result.current.activeChatId).toBe('s-1')
    await releaseHeads()

    await waitFor(() => expect(view.result.current.activeChatId).toBe('s-2'))
  })

  it('S-168m: an unserved `none` suppresses one facade; the next re-run opens the newest session', async () => {
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([dbRow(A, 's-1', Date.now() - DAY)])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await headOfAFlies()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null)
    })
    await releaseHeads()
    expect(view.result.current.activeChatId).toBeNull()

    // A re-run with the same revision whose two runs both read the selection
    // before either finishes: a `none` left in place would be served again.
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexGate.promise
      return localIndex([])
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      indexGate.resolve()
    })
    await settle()
    await releaseHeads()

    await waitFor(() => expect(view.result.current.activeChatId).toBe('s-1'))
  })

  it('S-168n: an unserved `none` outlives leaving A before its facade is judged, and suppresses the next visit', async () => {
    const now = Date.now()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))
    clerum.catalogServer.setRows([dbRow(A, 's-1', now - DAY)])
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await headOfAFlies()
    await settle()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null)
    })
    view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await releaseHeads()

    laterWithNewerSession(now)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(listIds(view)).toEqual(['s-2', 's-1']))
    await settle()

    expect(view.result.current.activeChatId).toBeNull()
  })

  it('S-168o: a `none` written under the current revision suppresses even with a stale served one alive', async () => {
    const { view } = await serveNoneWithHeadInFlight()
    await act(async () => {
      view.result.current.clearActiveChat()
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'files' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    // A notification without a chat for A, on the chat route: no new revision.
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null)
    })
    await releaseHeads()

    expect(listIds(view)).toEqual(['s-1'])
    expect(view.result.current.activeChatId).toBeNull()
  })

  it('S-168p: a `none` written while the first run reads the index is not cleared by that run', async () => {
    clerum.catalogServer.setRows([dbRow(A, 's-1', Date.now() - DAY)])
    // No local chats: an implicit run with one would open it before the facade judges.
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexGate.promise
      return localIndex([])
    })
    clerum.catalogServer.holdCalls(true)
    const view = renderController({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null)
    })
    await act(async () => {
      indexGate.resolve()
    })
    await settle()
    await headOfAFlies()
    await releaseHeads()

    expect(listIds(view)).toEqual(['s-1'])
    expect(view.result.current.activeChatId).toBeNull()
  })

  it('S-168q: a served `none` does not outlive leaving A while its run read the index', async () => {
    const { view, now } = await onBWithAgentAOld()
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null, { suppressAutoSelect: true })
    })
    const indexGate = deferred<void>()
    clerum.chat.getIndex.mockImplementation(async () => {
      await indexGate.promise
      return localIndex([])
    })
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await settle()
    view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await act(async () => {
      indexGate.resolve()
    })
    await settle()
    clerum.chat.getIndex.mockResolvedValue(localIndex([]))

    // Back to A without writing a new selection (workspace navigation restore).
    laterWithNewerSession(now)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })

    await waitFor(() => expect(view.result.current.activeChatId).toBe('s-2'))
  })

  it('S-168r: a `none` written after the served one outlives leaving A and suppresses the next visit', async () => {
    const { view, now } = await serveNoneWithHeadInFlight()
    // A notification without a chat for A, on the chat route: same revision.
    await act(async () => {
      view.result.current.setPendingChatSelection(A, null)
    })
    view.rerender({ selectedAgent: B, agentNames: [A, B], navItem: 'chat' })
    await settle()
    await releaseHeads()

    laterWithNewerSession(now)
    view.rerender({ selectedAgent: A, agentNames: [A, B], navItem: 'chat' })
    await waitFor(() => expect(listIds(view)).toEqual(['s-2', 's-1']))
    await settle()

    expect(view.result.current.activeChatId).toBeNull()
  })
})
