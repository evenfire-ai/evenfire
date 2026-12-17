// @vitest-environment jsdom
/**
 * A denial (and an approval) has to settle in every view of the conversation.
 *
 * The post-decision reconcile reads the session after the server has left
 * `awaiting_approval`. That read used to be dropped while the optimistic phase
 * was still `processing`, and the reconcile then released the live progress
 * stream. The denial text could land from the durable result while the approval
 * card and the running badge stayed up — including in a side chat opened
 * afterwards, and when a stale poll still said the request was pending.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext/types'
import { act, cleanup, waitFor } from '@testing-library/react'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let clerum: MockClerum

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  uninstallMockClerum()
})

const DENIAL = 'Tool `shell_exec` was denied by the user. The operation was not performed.'

async function openSuspendedShell(taskId: string) {
  const rendered = renderController()
  await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
  const send = rendered.result.current.handleSendAgentMessage('echo QA-PROD-REPRO')
  await waitFor(() => expect(clerum.hasProgressHandler(taskId)).toBe(true), { timeout: 10_000 })
  await act(async () => {
    clerum.emitTaskProgress(taskId, { type: 'open', taskId, hostRef: 'agent-x' })
    clerum.emitTaskProgress(taskId, {
      type: 'suspended',
      data: {
        taskId,
        requestId: 'req-1',
        displayName: 'Shell',
        reason: 'approval_required',
      },
    })
  })
  await waitFor(() => {
    const progress = rendered.result.current.progressByAgentMessage['agent-x']
    expect(Object.values(progress ?? {})[0]?.status).toBe('suspended')
  })
  return { ...rendered, send }
}

function progressEntry(
  progress: Record<string, { status?: string; suspendedInfo?: unknown }> | undefined
) {
  return Object.values(progress ?? {})[0]
}

describe('approval settlement across views', () => {
  it('the chat gate exposes the single-flight queries the approval follow-up uses', async () => {
    const rendered = renderController()
    await waitFor(() => expect(clerum.chat.getIndex).toHaveBeenCalled())
    const key = makeTaskKey('agent-x', 'not-open')
    expect(rendered.result.current.reconcileChat.isInFlight(key)).toBe(false)
    rendered.result.current.reconcileChat.supersede(key)
    expect(rendered.result.current.reconcileChat.isInFlight(key)).toBe(false)
  })

  it('a denial clears the gate and the running badge before the stream terminal, including a later open of the same chat', async () => {
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-deny' })
    clerum.rpc.getTaskResult.mockResolvedValue({ response: DENIAL })
    const { result, send } = await openSuspendedShell('task-deny')
    const chatId = result.current.activeChatId!
    const key = makeTaskKey('agent-x', chatId)

    await act(async () => {
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_DECIDED',
        taskId: 'task-deny',
        requestId: 'req-1',
        decision: 'deny',
      })
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_HOST_CONFIRMED',
        requestId: 'req-1',
      })
    })
    await waitFor(() => {
      const entry = progressEntry(result.current.progressByAgentMessage['agent-x'])
      expect(entry?.status).not.toBe('suspended')
      expect(entry?.suspendedInfo).toBeUndefined()
    })

    // The stream never delivers `terminal`. The reconcile is the one
    // decideApproval schedules after the deny RPC, and it observes idle.
    await act(async () => {
      await result.current.reconcileChat(key, {
        reason: 'approval_decided',
        taskIdHint: 'task-deny',
      })
    })

    expect(result.current.sessionStateByChatKey[key]).toMatchObject({
      state: 'idle',
      syncing: false,
    })
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval).toBeUndefined()
    expect(
      result.current.chatMessages.some(message =>
        message.content.includes('was denied by the user')
      )
    ).toBe(true)
    expect(progressEntry(result.current.progressByMessageId)?.status).not.toBe('suspended')
    expect(progressEntry(result.current.progressByMessageId)?.suspendedInfo).toBeUndefined()

    // A session poll that started before the deny still says the gate is open.
    await act(async () => {
      result.current.sessionFsmStore.dispatch(key, {
        type: 'SERVER_SNAPSHOT',
        state: 'awaiting_approval',
        activeTaskId: 'task-deny',
        pendingApproval: { requestId: 'req-1', displayName: 'Shell' },
      })
      result.current.sessionFsmStore.dispatch(key, {
        type: 'STREAM_SUSPENDED',
        taskId: 'task-deny',
        approval: { requestId: 'req-1', displayName: 'Shell' },
      })
    })
    expect(result.current.sessionStateByChatKey[key]?.state).toBe('idle')
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval).toBeUndefined()

    // Opening the same conversation again (the side chat) must not bring either back.
    await act(async () => {
      await result.current.switchToChat('agent-x', chatId)
    })
    expect(result.current.sessionStateByChatKey[key]).toMatchObject({
      state: 'idle',
      syncing: false,
    })
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval).toBeUndefined()
    expect(progressEntry(result.current.progressByMessageId)?.suspendedInfo).toBeUndefined()
    expect(progressEntry(result.current.progressByMessageId)?.status).not.toBe('suspended')

    send.catch(() => undefined)
  })

  it('an approval does not let a stale poll restore the same request in a second reconcile', async () => {
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-approve' })
    const { result, send } = await openSuspendedShell('task-approve')
    const chatId = result.current.activeChatId!
    const key = makeTaskKey('agent-x', chatId)

    await act(async () => {
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_DECIDED',
        taskId: 'task-approve',
        requestId: 'req-1',
        decision: 'approve',
      })
    })
    await waitFor(() => {
      expect(
        progressEntry(result.current.progressByAgentMessage['agent-x'])?.suspendedInfo
      ).toBeUndefined()
    })

    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: 'agent-x',
      chatId,
      state: 'awaiting_approval',
      activeTaskId: 'task-approve',
      pendingApproval: { requestId: 'req-1', displayName: 'Shell' },
      turns: [],
    })
    await act(async () => {
      await result.current.reconcileChat(key, {
        reason: 'approval_decided',
        taskIdHint: 'task-approve',
      })
    })

    expect(result.current.sessionStateByChatKey[key]?.state).not.toBe('awaiting_approval')
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval).toBeUndefined()
    expect(progressEntry(result.current.progressByMessageId)?.suspendedInfo).toBeUndefined()

    await act(async () => {
      await result.current.switchToChat('agent-x', chatId)
    })
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval).toBeUndefined()
    expect(progressEntry(result.current.progressByMessageId)?.suspendedInfo).toBeUndefined()

    send.catch(() => undefined)
  })

  it('a confirmed approve whose server snapshot is idle clears the running badge', async () => {
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-approve-idle' })
    const { result, send } = await openSuspendedShell('task-approve-idle')
    const chatId = result.current.activeChatId!
    const key = makeTaskKey('agent-x', chatId)

    await act(async () => {
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_DECIDED',
        taskId: 'task-approve-idle',
        requestId: 'req-1',
        decision: 'approve',
      })
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_HOST_CONFIRMED',
        requestId: 'req-1',
      })
    })
    expect(result.current.sessionStateByChatKey[key]?.state).toBe('processing')

    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: 'agent-x',
      chatId,
      state: 'idle',
      turns: [],
    })
    await act(async () => {
      await result.current.reconcileChat(key, {
        reason: 'approval_decided',
        taskIdHint: 'task-approve-idle',
      })
    })

    expect(result.current.sessionStateByChatKey[key]).toMatchObject({
      state: 'idle',
      syncing: false,
    })
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval).toBeUndefined()

    send.catch(() => undefined)
  })

  it('a failed deny restores the card and does not release the live tracker', async () => {
    clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-deny-fail' })
    const { result, send } = await openSuspendedShell('task-deny-fail')
    const chatId = result.current.activeChatId!
    const key = makeTaskKey('agent-x', chatId)

    await act(async () => {
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_DECIDED',
        taskId: 'task-deny-fail',
        requestId: 'req-1',
        decision: 'deny',
      })
      result.current.sessionFsmStore.dispatch(key, {
        type: 'APPROVAL_DECISION_FAILED',
        taskId: 'task-deny-fail',
        requestId: 'req-1',
      })
    })
    await waitFor(() => {
      expect(progressEntry(result.current.progressByAgentMessage['agent-x'])?.status).toBe(
        'suspended'
      )
    })

    clerum.rpc.loadSessionMessages.mockResolvedValue({
      agent: 'agent-x',
      chatId,
      state: 'idle',
      turns: [],
    })
    await act(async () => {
      await result.current.reconcileChat(key, {
        reason: 'approval_decision_failed',
        taskIdHint: 'task-deny-fail',
      })
    })

    expect(result.current.sessionStateByChatKey[key]?.state).toBe('awaiting_approval')
    expect(result.current.sessionStateByChatKey[key]?.pendingApproval?.requestId).toBe('req-1')
    expect(progressEntry(result.current.progressByAgentMessage['agent-x'])?.status).toBe(
      'suspended'
    )
    expect(
      progressEntry(result.current.progressByAgentMessage['agent-x'])?.suspendedInfo
    ).toBeDefined()

    send.catch(() => undefined)
  })
})
