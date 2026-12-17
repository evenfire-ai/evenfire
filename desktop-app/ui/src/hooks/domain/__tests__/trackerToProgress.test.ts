import { describe, expect, it } from 'vitest'
import type { TaskState } from '@contexts/AgentTaskTrackerContext'
import {
  mapTrackerStatusToProgress,
  presentApprovalProgress,
  readApprovalInputPreview,
  trackerStateToTaskProgress,
} from '../trackerToProgress'

const baseState: TaskState = {
  taskId: 'task-1',
  userMessageId: 'msg-1',
  status: 'streaming',
  startedAt: 1,
  lastEventAt: 2,
  steps: [],
  currentIteration: 3,
  llmElapsedMs: 1200,
}

describe('mapTrackerStatusToProgress', () => {
  it('maps every tracker status to a ProgressStepper status', () => {
    expect(mapTrackerStatusToProgress('connecting')).toBe('connecting')
    expect(mapTrackerStatusToProgress('streaming')).toBe('active')
    expect(mapTrackerStatusToProgress('suspended')).toBe('suspended')
    expect(mapTrackerStatusToProgress('completed')).toBe('completed')
    expect(mapTrackerStatusToProgress('cancelled')).toBe('cancelled')
    expect(mapTrackerStatusToProgress('failed')).toBe('error')
  })
})

describe('trackerStateToTaskProgress', () => {
  it('preserves the bounded pending command and rejects malformed wire previews', () => {
    const inputPreview = { text: 'node -e "console.log(1)"', truncated: false }
    const progress = trackerStateToTaskProgress({
      ...baseState,
      status: 'suspended',
      pendingApproval: { requestId: 'preview-request', displayName: 'Shell', inputPreview },
    })
    expect(progress.suspendedInfo?.inputPreview).toEqual(inputPreview)
    expect(
      readApprovalInputPreview({ ...inputPreview, headers: { other: 'not-for-preview' } })
    ).toEqual(inputPreview)
    expect(readApprovalInputPreview({ text: 'node', truncated: 'false' })).toBeUndefined()
    expect(readApprovalInputPreview({ text: '🌴'.repeat(20_000), truncated: true })).toBeUndefined()
  })
  it('carries taskId, steps, iteration and elapsed', () => {
    const p = trackerStateToTaskProgress(baseState)
    expect(p).toMatchObject({
      taskId: 'task-1',
      status: 'active',
      currentIteration: 3,
      llmElapsedMs: 1200,
    })
    expect(p.suspendedInfo).toBeUndefined()
  })

  it('maps a pending approval into suspendedInfo', () => {
    const p = trackerStateToTaskProgress({
      ...baseState,
      status: 'suspended',
      pendingApproval: { requestId: 'req-1', displayName: 'Unknown Tool' },
    })
    expect(p.status).toBe('suspended')
    expect(p.suspendedInfo).toEqual({
      requestId: 'req-1',
      displayName: 'Unknown Tool',
    })
  })

  it('keeps an open suspension actionable', () => {
    expect(
      presentApprovalProgress({
        trackerStatus: 'suspended',
        trackerRequestId: 'req-1',
        sessionState: 'awaiting_approval',
      })
    ).toEqual({ status: 'suspended', hideApproval: false })
  })

  it('keeps a rejoin fallback approval while the tracker has not replayed suspended yet', () => {
    expect(
      presentApprovalProgress({
        trackerStatus: 'connecting',
        fallbackRequestId: 'req-1',
        sessionState: 'awaiting_approval',
      })
    ).toEqual({ status: 'connecting', hideApproval: false })
  })

  it('stops offering a request that this session already denied, even if the tracker is still suspended', () => {
    expect(
      presentApprovalProgress({
        trackerStatus: 'suspended',
        trackerRequestId: 'req-1',
        sessionState: 'processing',
        settledApprovalRequestId: 'req-1',
      })
    ).toEqual({ status: 'active', hideApproval: true })
  })

  it('clears a suspended stepper once the session is idle', () => {
    expect(
      presentApprovalProgress({
        trackerStatus: 'suspended',
        trackerRequestId: 'req-1',
        sessionState: 'idle',
        settledApprovalRequestId: 'req-1',
      })
    ).toEqual({ status: 'completed', hideApproval: true })
  })

  it('still offers a later request after an earlier one was approved', () => {
    expect(
      presentApprovalProgress({
        trackerStatus: 'suspended',
        trackerRequestId: 'req-2',
        sessionState: 'awaiting_approval',
        settledApprovalRequestId: 'req-1',
      })
    ).toEqual({ status: 'suspended', hideApproval: false })
  })

  it('surfaces a cancel reason from a cancelled terminal', () => {
    const p = trackerStateToTaskProgress({
      ...baseState,
      status: 'cancelled',
      terminalResult: { kind: 'cancelled', reason: 'Cancelled by user.' },
    })
    expect(p.status).toBe('cancelled')
    expect(p.cancelReason).toBe('Cancelled by user.')
  })
})
