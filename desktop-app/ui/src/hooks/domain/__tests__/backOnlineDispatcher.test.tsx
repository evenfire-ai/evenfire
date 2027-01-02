// @vitest-environment jsdom
/**
 * §4.1 BACK_ONLINE dispatcher — a chat parked `offline` (a reconcile hit a
 * network error and dispatched WENT_OFFLINE) recovers automatically when the OS
 * fires a `window 'online'` event: the hook dispatches BACK_ONLINE, whose
 * `schedule_reconcile` effect routes back through the single-flight reconcileChat
 * gate (observable as a fresh `loadSessionMessages`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { act, waitFor } from '@testing-library/react'
import { SessionUnconfirmedError } from '../../../../../src/sessionUnconfirmed'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

let clerum: MockClerum
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  vi.restoreAllMocks()
  uninstallMockClerum()
})

async function settleMount() {
  await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
}

describe('BACK_ONLINE dispatcher (§4.1)', () => {
  it('fires a reconcile for every offline chat when the network comes back', async () => {
    const { result } = renderController()
    await settleMount()

    const chatKey = makeTaskKey('agent-x', 'chat-offline')
    // Park the chat offline (as reconcileChat's network-error branch would).
    act(() => {
      result.current.sessionFsmStore.dispatch(chatKey, { type: 'WENT_OFFLINE' })
    })
    expect(result.current.sessionFsmStore.getState(chatKey)?.phase).toBe('offline')

    // Ignore any mount-time reconcile; only count the online-triggered one.
    clerum.rpc.loadSessionMessages.mockClear()

    act(() => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() =>
      expect(clerum.rpc.loadSessionMessages).toHaveBeenCalledWith(
        'agent-x',
        'agent-x',
        'chat-offline',
        undefined,
        { limit: 40 }
      )
    )
  })

  it('reads once, each time the session is renewed, the chats that waited for it and no other', async () => {
    const { rerender, result } = renderController({ sessionRenewal: 'unrenewed' })
    await settleMount()
    const waiting = makeTaskKey('agent-x', 'chat-waiting')
    act(() => {
      result.current.sessionFsmStore.dispatch(makeTaskKey('agent-x', 'chat-offline'), {
        type: 'WENT_OFFLINE',
      })
    })
    clerum.rpc.loadSessionMessages.mockRejectedValue(new SessionUnconfirmedError())
    await act(async () => {
      await result.current.reconcileChat(waiting, { reason: 'user_refresh' })
    })
    expect(result.current.sessionFsmStore.getState(waiting)?.phase).toBe('offline')
    const readsAfter = async (change: () => void) => {
      clerum.rpc.loadSessionMessages.mockClear()
      act(change)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 2_000))
      })
      return clerum.rpc.loadSessionMessages.mock.calls.map(([, , chatId]) => chatId)
    }

    // The server refuses it again: three quick tries, and no more while nothing changes.
    expect(await readsAfter(() => rerender({ sessionRenewal: 'ok' }))).toEqual(
      Array(3).fill('chat-waiting')
    )
    // Not even when everything the controller was given is another object.
    const others = { pushNotification: vi.fn(), showDesktopNotification: vi.fn() }
    expect(await readsAfter(() => rerender({ sessionRenewal: 'ok', ...others }))).toEqual([])
    rerender({ sessionRenewal: 'unrenewed' })
    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: 'agent-x',
      chatId: 'chat-waiting',
      state: 'idle',
      turns: [],
    })
    expect(await readsAfter(() => rerender({ sessionRenewal: 'ok' }))).toEqual(['chat-waiting'])
    expect(result.current.sessionFsmStore.getState(waiting)?.phase).toBe('idle')
  })

  it('does not read a chat that stopped being offline before the session was renewed', async () => {
    const { rerender, result } = renderController({ sessionRenewal: 'unrenewed' })
    await settleMount()
    const sent = makeTaskKey('agent-x', 'chat-sent')
    const waiting = makeTaskKey('agent-x', 'chat-waiting')
    clerum.rpc.loadSessionMessages.mockRejectedValue(new SessionUnconfirmedError())
    for (const chatKey of [sent, waiting]) {
      await act(async () => {
        await result.current.reconcileChat(chatKey, { reason: 'user_refresh' })
      })
      expect(result.current.sessionFsmStore.getState(chatKey)?.phase).toBe('offline')
    }
    act(() => {
      result.current.sessionFsmStore.dispatch(sent, { type: 'SEND_STARTED', taskId: 't1' })
    })
    clerum.rpc.loadSessionMessages.mockReset()
    clerum.rpc.loadSessionMessages.mockImplementation(async (_agent, _host, chatId) => ({
      agent: 'agent-x',
      chatId,
      state: 'idle',
      turns: [],
    }))

    rerender({ sessionRenewal: 'ok' })
    const reads = () => clerum.rpc.loadSessionMessages.mock.calls.map(([, , chatId]) => chatId)
    // The other chat is the witness that the renewal was handled.
    await waitFor(() => expect(reads()).toContain('chat-waiting'))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    expect(reads()).toEqual(['chat-waiting'])
    expect(result.current.sessionFsmStore.getState(sent)?.phase).toBe('sending')
  })

  it('is a no-op when no chat is offline', async () => {
    const { result } = renderController()
    await settleMount()
    act(() => {
      result.current.sessionFsmStore.dispatch(makeTaskKey('agent-x', 'chat-live'), {
        type: 'SEND_STARTED',
        taskId: 't1',
      })
    })
    clerum.rpc.loadSessionMessages.mockClear()

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    // Give any stray async dispatch a tick to settle.
    await Promise.resolve()
    expect(clerum.rpc.loadSessionMessages).not.toHaveBeenCalled()
  })
})
