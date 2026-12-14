// @vitest-environment jsdom
/**
 * A chat started on this device whose first send the server never took stays
 * in the lists as a local draft, however old and whatever its message count;
 * a chat the server took a turn of leaves them once the catalog stops listing
 * it. Driven through the real chat controller; the index and transcripts are a
 * real `ChatStore`, catalog pages come from the contract's producer, and the
 * Host's acks from mcp-host's own admission.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { dbRow, sessionWithoutTurnRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { renderController } from './__fixtures__/controllerHarness'
import { type HostDispatch, hostAdmissionAck } from './__fixtures__/hostAdmissionAck'
import { ipcHttpError } from './__fixtures__/ipcErrors'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const MIN = 60_000

let clerum: MockClerum
let clock: { offset: number }
let uuids = 0

beforeEach(() => {
  clerum = installMockClerum()
  clock = { offset: 0 }
  uuids = 0
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clock.offset)
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
    uuids += 1
    return `00000000-0000-4000-8000-${String(uuids).padStart(12, '0')}` as `${string}-${string}-${string}-${string}-${string}`
  })
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

type View = ReturnType<typeof renderController>
type Outcome = 'failed' | 'rejected' | 'accepted' | 'answered'

const latestIds = (view: View) => view.result.current.latestChatSessions.map(row => row.id)
const listIds = (view: View) => view.result.current.chatList.map(row => row.id)
const headsOf = (agent?: string) =>
  clerum.catalogServer.calls.filter(
    call => (call.query.agent ?? undefined) === agent && !call.query.cursor
  ).length

async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

/** The Host's answer to the first send, from mcp-host's admission where it answers. */
async function hostAnswers(outcome: Outcome) {
  if (outcome === 'failed') {
    clerum.rpc.invokeHostMessage.mockRejectedValue(new Error('network down'))
    return
  }
  if (outcome === 'rejected') {
    const refused = await ipcHttpError('rpc:invokeHostMessage', 401, 'Unauthorized', {
      error: 'expired',
    })
    clerum.rpc.invokeHostMessage.mockRejectedValue(refused)
    return
  }
  const dispatch: HostDispatch =
    outcome === 'accepted'
      ? { success: true, taskId: 'task-1', status: 'pending' }
      : { success: true, response: 'An answer without a task' }
  clerum.rpc.invokeHostMessage.mockImplementation(
    async (_host: string, request: Record<string, unknown>) =>
      hostAdmissionAck(request, [], dispatch, { async: outcome === 'accepted' })
  )
}

async function mounted(): Promise<View> {
  const view = renderController({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
  await waitFor(() => expect(view.result.current.chatListLoading).toBe(false))
  return view
}

/** New chat, then its first send, settled as `outcome`; returns the chat id. */
async function newChatFirstSend(view: View, outcome: Outcome): Promise<string> {
  await hostAnswers(outcome)
  await act(async () => {
    await view.result.current.handleCreateChat()
  })
  const chatId = view.result.current.activeChatId!
  act(() => {
    void view.result.current.handleSendAgentMessage('hello')
  })
  if (outcome === 'accepted') {
    await waitFor(async () =>
      expect((await clerum.persistedMessages(A, chatId))[0]?.task_id).toBe('task-1')
    )
  } else if (outcome === 'answered') {
    await waitFor(async () => expect(await clerum.persistedMessages(A, chatId)).toHaveLength(2))
  } else {
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalled())
    await settle()
  }
  // Another chat is opened: the open chat is kept in its own feed regardless.
  await act(async () => {
    await view.result.current.handleCreateChat()
  })
  expect(view.result.current.activeChatId).not.toBe(chatId)
  return chatId
}

/** Moves the clock by `ms` and lets a focus refresh send a head of each feed. */
async function headsAfter(ms: number) {
  const before = { all: headsOf(undefined), agent: headsOf(A) }
  clock.offset += ms
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => {
    expect(headsOf(undefined)).toBeGreaterThan(before.all)
    expect(headsOf(A)).toBeGreaterThan(before.agent)
  })
  await settle()
}

const indexEntry = async (chatId: string) =>
  (await clerum.readIndex(A)).chats.find(chat => chat.id === chatId)

describe('a chat whose first send the server never took (L-F1)', () => {
  it('S-16-2a: a failed first send stays listed past the grace, after a head without it', async () => {
    const view = await mounted()
    const k = await newChatFirstSend(view, 'failed')
    // Liveness witness: the failed turn is on disk and counted.
    expect((await indexEntry(k))?.messageCount).toBe(1)

    await headsAfter(6 * MIN)

    expect(latestIds(view)).toContain(k)
    expect(listIds(view)).toContain(k)
  })

  it('S-16-2b: after a restart the failed chat is still listed', async () => {
    const first = await mounted()
    const k = await newChatFirstSend(first, 'failed')
    clock.offset += 6 * MIN
    first.unmount()

    const restarted = await mounted()
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(1))
    await settle()

    expect(latestIds(restarted)).toContain(k)
    expect(listIds(restarted)).toContain(k)
  })

  it('S-16-2c: a first send the server refused and that was withdrawn stays listed', async () => {
    const view = await mounted()
    const k = await newChatFirstSend(view, 'rejected')
    // Liveness witness: the turn was withdrawn, the count was not lowered.
    await waitFor(async () => expect(await clerum.persistedMessages(A, k)).toEqual([]))
    expect((await indexEntry(k))?.messageCount).toBe(1)

    await headsAfter(6 * MIN)

    expect(latestIds(view)).toContain(k)
    expect(listIds(view)).toContain(k)
  })

  it('S-16-2e: a first send answered without a task stays listed until the catalog lists it', async () => {
    // Main's store is bound to the signed-in identity: the mark the listing
    // proves reaches the disk.
    clerum.bindAuthority(HOOK_SCOPE)
    const view = await mounted()
    const k = await newChatFirstSend(view, 'answered')

    await headsAfter(6 * MIN)
    expect(latestIds(view)).toContain(k)
    expect(listIds(view)).toContain(k)

    // Listed with messages, then hidden on another device: the server took it.
    clerum.catalogServer.setRows([dbRow(A, k, Date.now())])
    await headsAfter(MIN)
    expect(latestIds(view)).toContain(k)
    clerum.catalogServer.setRows([])
    await headsAfter(6 * MIN)

    expect(latestIds(view)).not.toContain(k)
    expect(listIds(view)).not.toContain(k)
    expect((await indexEntry(k))?.serverAcknowledged).toBe(true)
  })

  it('S-16-2h: a session the host created without a turn does not make the failed chat leave', async () => {
    const view = await mounted()
    const k = await newChatFirstSend(view, 'failed')
    // A model picked in that chat creates the session on the host, with no turn.
    clerum.catalogServer.setRows([sessionWithoutTurnRow(A, k, Date.now())])
    await headsAfter(MIN)
    expect(latestIds(view)).toContain(k)

    // The empty session expires on the host.
    clerum.catalogServer.setRows([])
    await headsAfter(6 * MIN)

    expect(latestIds(view)).toContain(k)
    expect(listIds(view)).toContain(k)
  })
})

describe('a chat the server took a turn of (S-F1)', () => {
  it('S-16-2d: hidden on another device, it leaves the lists after the grace', async () => {
    const view = await mounted()
    const k = await newChatFirstSend(view, 'accepted')
    clerum.catalogServer.setRows([dbRow(A, k, Date.now())])
    await headsAfter(MIN)
    expect(latestIds(view)).toContain(k)

    clerum.catalogServer.hideWhere(row => row.chatId === k)
    await headsAfter(6 * MIN)

    expect(latestIds(view)).not.toContain(k)
    expect(listIds(view)).not.toContain(k)
  })

  it('S-16-2b: after a restart, an accepted chat hidden elsewhere does not come back as a draft', async () => {
    const first = await mounted()
    const k = await newChatFirstSend(first, 'accepted')
    first.unmount()
    clock.offset += 6 * MIN

    const restarted = await mounted()
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(1))
    await settle()
    // Liveness witness: the restart read the index that lists the chat.
    expect((await indexEntry(k))?.origin).toBe('local')

    expect(latestIds(restarted)).not.toContain(k)
    expect(listIds(restarted)).not.toContain(k)
  })
})

/** The identity the controller harness signs in with, as main's store is bound to it. */
const HOOK_SCOPE = { environmentKey: 'env-test', userId: 'unknown-user', teamId: 'team-1' }

describe('a chat answered at once, without a task, that the catalog listed (A3-214)', () => {
  it('S-16-2i: hidden on another device after a restart, it leaves the lists', async () => {
    clerum.bindAuthority(HOOK_SCOPE)
    const first = await mounted()
    const k = await newChatFirstSend(first, 'answered')
    // Liveness witness: no stored message says the server took k.
    expect(await indexEntry(k)).not.toHaveProperty('serverAcknowledged')
    clerum.catalogServer.setRows([dbRow(A, k, Date.now())])
    await headsAfter(MIN)
    expect(latestIds(first)).toContain(k)
    await waitFor(async () => expect((await indexEntry(k))?.serverAcknowledged).toBe(true))
    // The mark carries the identity the controller works under.
    expect(clerum.chat.markServerAcknowledged.mock.calls[0]?.[0]).toEqual(HOOK_SCOPE)
    first.unmount()
    const headsBeforeRestart = headsOf(undefined)

    clerum.catalogServer.setRows([])
    clock.offset += 6 * MIN
    const restarted = await mounted()
    await waitFor(() => expect(headsOf(undefined)).toBeGreaterThan(headsBeforeRestart))
    await settle()

    expect(latestIds(restarted)).not.toContain(k)
    expect(listIds(restarted)).not.toContain(k)
  })

  it('S-16-2i (facade): without the mark on disk, reading the index again does not bring it back as a draft', async () => {
    clerum.bindAuthority(HOOK_SCOPE)
    // Main could not write the mark (it does not reject a failed write).
    clerum.chat.markServerAcknowledged.mockResolvedValue(undefined)
    const view = await mounted()
    const k = await newChatFirstSend(view, 'answered')
    clerum.catalogServer.setRows([dbRow(A, k, Date.now())])
    await headsAfter(MIN)
    expect(clerum.chat.markServerAcknowledged).toHaveBeenCalled()
    clerum.catalogServer.setRows([])
    await headsAfter(6 * MIN)
    expect(listIds(view)).not.toContain(k)

    // The agent selected again: its facade reads the index, which lacks the mark.
    const reads = clerum.chat.getIndex.mock.calls.length
    view.rerender({ selectedAgent: null, agentNames: [A], navItem: 'chat' })
    await settle()
    view.rerender({ selectedAgent: A, agentNames: [A], navItem: 'chat' })
    await waitFor(() => expect(clerum.chat.getIndex.mock.calls.length).toBeGreaterThan(reads))
    await settle()

    expect(await indexEntry(k)).not.toHaveProperty('serverAcknowledged')
    expect(listIds(view)).not.toContain(k)
    expect(latestIds(view)).not.toContain(k)
  })
})
