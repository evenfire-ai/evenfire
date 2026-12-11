// @vitest-environment jsdom
/**
 * An undelivered send from one chat must not displace the failure the visible
 * chat is already showing. The visible chat's "Resend" banner lives in the
 * controller's single failed-send slot, so a background chat's rejected send may
 * only touch the retained-send store, never that slot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor as rtlWaitFor } from '@testing-library/react'
import { setComposerDraft } from '../../../lib/composerDraftStore'
import { renderController } from './__fixtures__/controllerHarness'
import { ipcHttpError } from './__fixtures__/ipcErrors'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

let clerum: MockClerum
let uuidCounter = 0

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  uuidCounter = 0
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(
    () => `uuid-${++uuidCounter}` as `${string}-${string}-${string}-${string}-${string}`
  )
  clerum = installMockClerum()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const waitFor: typeof rtlWaitFor = (callback, options) =>
  rtlWaitFor(callback, { timeout: 10_000, ...options })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('undelivered send failures and the visible failure banner', () => {
  it('keeps the visible chat Resend banner when another chat send is rejected with a 403', async () => {
    clerum.rpc.getTaskResult.mockRejectedValue(new Error('404 not found'))
    const { result, draftOwnerId } = renderController()
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())

    // Chat T: first send from the blank composer is accepted as a task.
    clerum.rpc.invokeHostMessage.mockResolvedValueOnce({ taskId: 'task-t' })
    const sendT = result.current.handleSendAgentMessage('message for T')
    await waitFor(() => expect(clerum.hasProgressHandler('task-t')).toBe(true))
    const chatT = result.current.activeChatId
    if (!chatT) throw new Error('The first send did not create chat T')
    await sendT

    // Chat S: a later send is still waiting on the Host when the user returns to T.
    await act(async () => {
      await result.current.switchToChat('agent-x', 'chat-s')
    })
    const hostRejection = deferred<never>()
    clerum.rpc.invokeHostMessage.mockImplementationOnce(() => hostRejection.promise)
    const sendS = result.current.handleSendAgentMessage('message for S')
    await waitFor(() => expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2))
    // A newer draft in S keeps the rejected payload from returning to its composer.
    act(() => {
      expect(setComposerDraft('chat-s', 'newer draft in S', 'agent-x')).toBe(true)
    })
    // The Host still reports T's task as running, so returning to T rejoins it.
    let taskStillRunning = true
    clerum.rpc.loadSessionMessages.mockImplementation(async (...args: unknown[]) => {
      const chatId = args.find(arg => arg === chatT || arg === 'chat-s') as string
      return taskStillRunning && chatId === chatT
        ? { agent: 'agent-x', chatId, turns: [], state: 'processing', activeTaskId: 'task-t' }
        : { agent: 'agent-x', chatId, turns: [] }
    })
    await act(async () => {
      await result.current.switchToChat('agent-x', chatT)
    })
    await waitFor(() => expect(clerum.hasProgressHandler('task-t')).toBe(true))

    // T's stream is lost while T is visible and the task is gone: the "Resend?"
    // banner for the visible chat lives only in the failed-send slot.
    taskStillRunning = false
    await act(async () => {
      clerum.emitTaskProgress('task-t', { type: 'open', taskId: 'task-t', hostRef: 'agent-x' })
      clerum.emitTaskProgress('task-t', { type: 'error', message: 'disconnected' })
    })
    await waitFor(() =>
      expect(result.current.failedAgentSend).toMatchObject({
        content: 'message for T',
        agentRef: 'agent-x',
        chatId: chatT,
        workspaceTabId: draftOwnerId,
      })
    )
    const banner = result.current.failedAgentSend
    expect(result.current.agentError).toMatch(/Resend your message\?/)

    // S's rejected send now fails with a 403 while T stays visible.
    const forbidden = await ipcHttpError('rpc:invokeHostMessage', 403, 'Forbidden', {
      error: 'forbidden',
    })
    await act(async () => {
      hostRejection.reject(forbidden)
      await sendS
    })

    expect(clerum.rpc.invokeHostMessage).toHaveBeenCalledTimes(2)
    expect(result.current.activeChatId).toBe(chatT)
    expect(result.current.failedAgentSend).toEqual(banner)
    expect(result.current.failedAgentSend?.content).toBe('message for T')

    // The rejected send was not dropped: opening S shows its retained failure.
    await act(async () => {
      await result.current.switchToChat('agent-x', 'chat-s')
    })
    await waitFor(() =>
      expect(result.current.failedAgentSend).toMatchObject({
        content: 'message for S',
        chatId: 'chat-s',
        kind: 'auth',
      })
    )
  })
})
