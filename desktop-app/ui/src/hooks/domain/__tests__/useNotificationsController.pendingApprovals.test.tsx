// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import {
  SESSION_UNCONFIRMED_TEXT,
  SessionUnconfirmedError,
} from '../../../../../src/sessionUnconfirmed'
import type {
  PendingWorkflowApproval,
  WorkflowNotificationStreamEvent,
} from '../../../../../src/types'
import {
  notificationSnapshotEvent,
  pendingApproval,
} from '../../../../../testSupport/workflowApprovalFixtures'
import { useNotificationsController } from '../useNotificationsController'

const approvalOf = (userId: string, id: string) => pendingApproval({ id, target: { userId } })

// ipcRenderer.invoke rejects with the main error's message behind this prefix.
const sessionChanged = () =>
  new Error(
    "Error invoking remote method 'approvals:listPending': Error: stale_auth_epoch: the session changed"
  )

function renderController(listPending: () => Promise<PendingWorkflowApproval[]>) {
  let emit: ((event: WorkflowNotificationStreamEvent) => void) | null = null
  const decide = vi.fn<typeof window.clerum.approvals.decide>(async () => ({ ok: true }))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    writable: true,
    value: {
      notifications: {
        ack: vi.fn(async () => ({ ok: true })),
        subscribe: vi.fn(async (handler: (event: WorkflowNotificationStreamEvent) => void) => {
          emit = handler
          return async () => undefined
        }),
      },
      approvals: { listPending, decide },
    },
  })
  const setStatus = vi.fn()
  const { result } = renderHook(() =>
    useNotificationsController({
      isAuthenticated: true,
      notificationSoundVolume: 0,
      canDeliverChatResponseNotification: () => false,
      showDesktopNotification: vi.fn(async () => 'granted' as const),
      decideApproval: vi.fn(async () => 'ok' as const),
      pushToast: vi.fn(),
      setStatus,
    })
  )
  return {
    setStatus,
    decide,
    deny: (approvalId: string) => result.current.handleDecidePendingApproval(approvalId, 'deny'),
    listedIds: () => result.current.pendingApprovals.map(approval => approval.id),
    refresh: (options?: { silent?: boolean }) =>
      result.current.handleRefreshPendingApprovals(options),
    snapshot: async (items: PendingWorkflowApproval[]) => {
      await waitFor(() => expect(emit).not.toBeNull())
      act(() => emit!(notificationSnapshotEvent(items)))
    },
    streamError: async (message: string) => {
      await waitFor(() => expect(emit).not.toBeNull())
      act(() => emit!({ type: 'error', message }))
    },
  }
}

afterEach(() => {
  cleanup()
  delete (window as { clerum?: unknown }).clerum
})

describe('a session that main has not confirmed', () => {
  const { message } = new SessionUnconfirmedError()

  it('is not announced by the stream, whose other errors are', async () => {
    const controller = renderController(vi.fn(async () => []))
    await controller.streamError(message)
    expect(controller.setStatus).not.toHaveBeenCalled()
    await controller.streamError('stream closed')
    expect(controller.setStatus.mock.calls[0]![0]).toBe(
      'Notification stream degraded: stream closed'
    )
  })

  it('is told in words, not with a code, when the user asks for the approvals', async () => {
    const overIpc = new Error(
      `Error invoking remote method 'approvals:listPending': SessionUnconfirmedError: ${message}`
    )
    const controller = renderController(vi.fn().mockRejectedValue(overIpc))
    await act(() => controller.refresh({ silent: false }))
    expect(controller.setStatus.mock.calls.at(-1)![0]).toBe(
      `Failed loading pending approvals: ${SESSION_UNCONFIRMED_TEXT}`
    )
  })
})

describe('denying a pending approval', () => {
  it('sends the denial of that approval and takes it off the list', async () => {
    const listPending = vi.fn(async () => [
      approvalOf('user-a', 'a-1'),
      approvalOf('user-a', 'a-2'),
    ])
    const controller = renderController(listPending)
    await act(() => controller.refresh({ silent: true }))
    // The refresh that follows a decision never answers, so only the decision
    // itself can take the approval off the list.
    listPending.mockReturnValue(new Promise(() => undefined))

    await act(() => controller.deny('a-1'))

    expect(controller.decide.mock.calls).toEqual([['a-1', 'deny']])
    expect(controller.listedIds()).toEqual(['a-2'])
  })
})

describe('pending approvals when a refresh is rejected', () => {
  it.each([
    ['silent', true, 0],
    ['visible', false, 1],
  ])(
    'a rejected %s refresh leaves the list as it was, and the next one replaces it',
    async (_kind, silent, errorsShown) => {
      const listPending = vi.fn(async () => [
        approvalOf('user-a', 'a-1'),
        approvalOf('user-a', 'a-2'),
      ])
      const controller = renderController(listPending)
      await act(() => controller.refresh({ silent: true }))
      expect(controller.listedIds()).toEqual(['a-1', 'a-2'])

      listPending.mockRejectedValueOnce(sessionChanged())
      await act(() => controller.refresh({ silent }))
      expect(controller.listedIds()).toEqual(['a-1', 'a-2'])
      expect(controller.setStatus).toHaveBeenCalledTimes(errorsShown)

      listPending.mockResolvedValueOnce([approvalOf('user-a', 'a-3')])
      await act(() => controller.refresh({ silent }))
      expect(controller.listedIds()).toEqual(['a-3'])
    }
  )

  it('a refresh rejected late does not touch a newer snapshot', async () => {
    let rejectListing!: (error: Error) => void
    const controller = renderController(
      () =>
        new Promise((_resolve, reject) => {
          rejectListing = reject
        })
    )
    let refresh!: Promise<void>
    act(() => {
      refresh = controller.refresh({ silent: true })
    })
    await controller.snapshot([approvalOf('user-b', 'b-1')])
    expect(controller.listedIds()).toEqual(['b-1'])

    await act(async () => {
      rejectListing(sessionChanged())
      await refresh
    })
    expect(controller.listedIds()).toEqual(['b-1'])
  })
})
