// @vitest-environment jsdom
/**
 * Helper sub-agents stage 2, spec test 37 (Desktop side): today's tracker
 * already handles a helper approval card. These tests are guards: they pass on
 * the tracker as it is, and fail if a change stops it handling the card the
 * Host sends. The `suspended` event is the Host's real helper card payload,
 * captured by mcp-host's stage 2 test 30, which asserts the live event equals
 * this fixture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import helperCardSuspended from '../../../hooks/domain/__tests__/__fixtures__/helperCardSuspended.json'
import { TaskTracker } from '../taskTracker'
import { type TaskKey, makeTaskKey } from '../types'

type Handler = (event: unknown) => void | Promise<void>

const KEY: TaskKey = makeTaskKey('agent-x', 'chat-1')
const TASK_ID = helperCardSuspended.data.taskId
const REQUEST_ID = helperCardSuspended.data.requestId
const SPAWN_CALL_ID = 'spawn-1'

let emit: (event: unknown) => Promise<void>

beforeEach(() => {
  let handler: Handler | null = null
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    writable: true,
    value: {
      rpc: {
        subscribeTaskProgress: vi.fn(async (_host: string, _taskId: string, onEvent: Handler) => {
          handler = onEvent
          return vi.fn(async () => undefined)
        }),
        getTaskResult: vi.fn(async () => ({ response: 'parent reply' })),
        cancelTask: vi.fn(async () => undefined),
      },
    },
  })
  emit = async (event: unknown) => {
    if (!handler) throw new Error('no progress handler registered')
    await handler(event)
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  delete (window as { clerum?: unknown }).clerum
})

/** The Host's progress events around a helper card, in the shapes its reporter sends. */
const llmInProgress = () => ({
  type: 'llm_in_progress',
  data: { taskId: TASK_ID, iteration: 0, elapsedMs: 0 },
})
const spawnStart = () => ({
  type: 'tool_start',
  data: {
    taskId: TASK_ID,
    toolCallId: SPAWN_CALL_ID,
    toolName: 'clerum__spawn_agent',
    displayName: 'Helpers',
    intentSummary: '',
    iteration: 0,
    stepIndex: 0,
    totalSteps: 1,
  },
})
const spawnProgress = (line: string, elapsedMs: number) => ({
  type: 'tool_progress',
  data: {
    taskId: TASK_ID,
    toolCallId: SPAWN_CALL_ID,
    toolName: 'clerum__spawn_agent',
    elapsedMs,
    outputPreview: { headLines: [line], tailLines: [], totalLines: 1, truncated: false },
  },
})

/** Starts the turn up to its spawn, which is running when the card arrives. */
async function startSpawn(tracker: TaskTracker): Promise<void> {
  tracker.start(KEY, TASK_ID, 'um-1')
  await emit({ type: 'open', taskId: TASK_ID, hostRef: 'agent-x' })
  await emit(llmInProgress())
  await emit(spawnStart())
}

describe('guard: the tracker handles a helper card (spec test 37, Desktop side)', () => {
  it('guard: the fixture card suspends the task with the helper display name and no shell card; a sibling tool_progress keeps the card; llm_in_progress after the decision clears it and fires onResumed once', async () => {
    const onSuspended = vi.fn()
    const onResumed = vi.fn()
    const tracker = new TaskTracker()
    tracker.setCallbacks({ onTerminal: vi.fn(), onSuspended, onResumed })
    await startSpawn(tracker)

    await emit(helperCardSuspended)
    const suspended = tracker.get(KEY)!
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingApproval).toEqual({
      requestId: REQUEST_ID,
      displayName: 'Helper jira: Jira',
      reason: 'approval_required',
      alwaysApproveAllowed: false,
    })
    expect(suspended.pendingApproval).not.toHaveProperty('shellCard')
    expect(onSuspended).toHaveBeenCalledTimes(1)

    // A sibling's line arrives on the spawn's step while the card is open.
    await emit(spawnProgress('2 sib  running', 1_200))
    const whileOpen = tracker.get(KEY)!
    expect(whileOpen.steps.find(s => s.toolCallId === SPAWN_CALL_ID)).toMatchObject({
      state: 'running',
      elapsedMs: 1_200,
      liveOutputPreview: { headLines: ['2 sib  running'] },
    })
    expect(whileOpen.status).toBe('suspended')
    expect(whileOpen.pendingApproval?.requestId).toBe(REQUEST_ID)
    expect(onResumed).not.toHaveBeenCalled()

    // The Host's next event after the decision is llm_in_progress.
    await emit(llmInProgress())
    const resumed = tracker.get(KEY)!
    expect(resumed.status).toBe('streaming')
    expect(resumed.pendingApproval).toBeUndefined()
    expect(onResumed).toHaveBeenCalledTimes(1)
    expect(onResumed).toHaveBeenCalledWith(KEY, expect.objectContaining({ taskId: TASK_ID }))
  })

  it('guard: a re-emitted suspended for a card the person just decided shows it again, and the following llm_in_progress clears it', async () => {
    const onSuspended = vi.fn()
    const onResumed = vi.fn()
    const tracker = new TaskTracker()
    tracker.setCallbacks({ onTerminal: vi.fn(), onSuspended, onResumed })
    await startSpawn(tracker)
    await emit(helperCardSuspended)
    expect(onSuspended).toHaveBeenCalledTimes(1)

    // The person decides on the Desktop; a re-emit of the same card that the
    // Host sent before the decision arrives after it.
    await emit(helperCardSuspended)
    const shownAgain = tracker.get(KEY)!
    expect(shownAgain.status).toBe('suspended')
    expect(shownAgain.pendingApproval).toMatchObject({
      requestId: REQUEST_ID,
      displayName: 'Helper jira: Jira',
      alwaysApproveAllowed: false,
    })
    expect(onSuspended).toHaveBeenCalledTimes(2)
    expect(onSuspended).toHaveBeenLastCalledWith(
      KEY,
      expect.objectContaining({
        pendingApproval: expect.objectContaining({ requestId: REQUEST_ID }),
      })
    )
    expect(onResumed).not.toHaveBeenCalled()

    await emit(llmInProgress())
    expect(tracker.get(KEY)?.pendingApproval).toBeUndefined()
    expect(tracker.get(KEY)?.status).toBe('streaming')
    expect(onResumed).toHaveBeenCalledTimes(1)
  })
})
