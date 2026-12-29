// @vitest-environment jsdom
/**
 * Helper sub-agents stage 2, spec test 37 (Desktop side): today's session
 * state machine already handles a helper approval card. These tests are
 * guards: they pass on the Desktop as it is, and fail if a change stops it
 * handling the card the Host sends.
 *
 * The reducer has no event for `tool_progress` or `tool_complete`, so the
 * events go through a real `TaskTracker` whose callbacks dispatch into the
 * session store, wired as `useAgentChatController.ts` wires them
 * (`onTrackerSuspended`, `onTrackerResumed`, `onTrackerTerminal`). The local
 * decision is the real `decideApproval`. The `suspended` event is the Host's
 * real helper card payload, captured by mcp-host's stage 2 test 30, which
 * asserts the live event equals this fixture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type TaskKey, TaskTracker, makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { type DecideApprovalDeps, decideApproval } from '../approvalDecision'
import {
  type SessionFsmEffect,
  type SessionFsmStore,
  createSessionFsmStore,
  projectSessionState,
} from '../sessionFsm'
import helperCardSuspended from './__fixtures__/helperCardSuspended.json'

type Handler = (event: unknown) => void | Promise<void>

const AGENT = 'agent-x'
const CHAT = 'chat-1'
const KEY: TaskKey = makeTaskKey(AGENT, CHAT)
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
const spawnComplete = () => ({
  type: 'tool_complete',
  data: {
    taskId: TASK_ID,
    toolCallId: SPAWN_CALL_ID,
    toolName: 'clerum__spawn_agent',
    displayName: 'Helpers',
    durationMs: 4_000,
    isError: false,
    iteration: 0,
    stepIndex: 0,
    totalSteps: 1,
  },
})
const terminal = () => ({ type: 'terminal', data: { taskId: TASK_ID, status: 'completed' } })

/**
 * A tracker whose callbacks dispatch into the session store as the chat
 * controller's do, recording the effects each dispatch returns.
 */
function wire(): { tracker: TaskTracker; fsm: SessionFsmStore; effects: SessionFsmEffect[] } {
  const fsm = createSessionFsmStore()
  const effects: SessionFsmEffect[] = []
  const tracker = new TaskTracker()
  tracker.setCallbacks({
    onSuspended: (key, state) => {
      const approval = state.pendingApproval
      if (!approval) return
      effects.push(
        ...fsm.dispatch(key, {
          type: 'STREAM_SUSPENDED',
          taskId: state.taskId,
          approval: { ...approval, displayName: approval.displayName || 'Tool' },
        })
      )
    },
    onResumed: (key, state) => {
      effects.push(...fsm.dispatch(key, { type: 'STREAM_RESUMED', taskId: state.taskId }))
    },
    onTerminal: (key, state) => {
      effects.push(
        ...fsm.dispatch(key, {
          type: 'STREAM_TERMINAL',
          taskId: state.taskId,
          status:
            state.status === 'completed'
              ? 'completed'
              : state.status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          chatVisible: true,
        })
      )
      tracker.ack(key)
    },
  })
  return { tracker, fsm, effects }
}

/** The person approves on the Desktop, through the real decision path. */
function decideLocally(fsm: SessionFsmStore) {
  const approve = vi.fn<DecideApprovalDeps['approve']>(async () => ({ success: true }))
  const deps: DecideApprovalDeps = {
    fsm,
    approve,
    deny: vi.fn(async () => ({ success: true })),
    reconcile: vi.fn(),
    resolveApprovalNotification: vi.fn(),
    pushToast: vi.fn(),
  }
  const settled = decideApproval(deps, {
    agentRef: AGENT,
    chatId: CHAT,
    taskId: TASK_ID,
    requestId: REQUEST_ID,
    decision: 'approve',
    source: 'in_chat',
  })
  return { approve, settled }
}

const phaseOf = (fsm: SessionFsmStore) => fsm.getState(KEY)?.phase
const notifications = (effects: SessionFsmEffect[]) =>
  effects.filter(effect => effect.type === 'emit_approval_notification')

/** The turn up to its spawn, which is running when the card arrives. */
async function startSpawn(tracker: TaskTracker, fsm: SessionFsmStore): Promise<void> {
  fsm.dispatch(KEY, { type: 'SEND_STARTED', taskId: TASK_ID })
  fsm.dispatch(KEY, { type: 'TASK_CREATED', taskId: TASK_ID })
  tracker.start(KEY, TASK_ID, 'um-1')
  await emit({ type: 'open', taskId: TASK_ID, hostRef: AGENT })
  await emit(llmInProgress())
  await emit(spawnStart())
  expect(phaseOf(fsm)).toBe('processing')
}

describe('guard: the session state machine handles a helper card (spec test 37, Desktop side)', () => {
  it('guard: the fixture card moves the chat to awaiting_approval and a sibling tool_progress keeps it there; a local decision moves it to processing; the following llm_in_progress, tool_progress and the spawn tool_complete keep it there; the terminal event ends it', async () => {
    const { tracker, fsm, effects } = wire()
    await startSpawn(tracker, fsm)

    await emit(helperCardSuspended)
    expect(phaseOf(fsm)).toBe('awaiting_approval')
    expect(projectSessionState(fsm.getState(KEY)!)).toMatchObject({
      state: 'awaiting_approval',
      activeTaskId: TASK_ID,
      pendingApproval: {
        requestId: REQUEST_ID,
        displayName: 'Helper jira: Jira',
        alwaysApproveAllowed: false,
      },
    })
    expect(fsm.getState(KEY)?.pendingApproval).not.toHaveProperty('shellCard')
    expect(notifications(effects)).toEqual([
      {
        type: 'emit_approval_notification',
        taskId: TASK_ID,
        requestId: REQUEST_ID,
        displayName: 'Helper jira: Jira',
      },
    ])

    // A sibling's line while the card is open: the tracker took it, and the
    // chat still awaits the person.
    await emit(spawnProgress('2 sib  running', 1_200))
    expect(tracker.get(KEY)?.steps.find(s => s.toolCallId === SPAWN_CALL_ID)?.elapsedMs).toBe(1_200)
    expect(phaseOf(fsm)).toBe('awaiting_approval')

    // The local decision.
    const { approve, settled } = decideLocally(fsm)
    expect(phaseOf(fsm)).toBe('processing')
    expect(projectSessionState(fsm.getState(KEY)!).pendingApproval).toBeUndefined()
    expect(await settled).toBe('ok')
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ requestId: REQUEST_ID }))

    // The Host's events after the decision, in its order.
    await emit(llmInProgress())
    expect(tracker.get(KEY)?.pendingApproval).toBeUndefined()
    expect(phaseOf(fsm)).toBe('processing')
    await emit(spawnProgress('1 jira  completed', 2_400))
    expect(tracker.get(KEY)?.steps.find(s => s.toolCallId === SPAWN_CALL_ID)?.elapsedMs).toBe(2_400)
    expect(phaseOf(fsm)).toBe('processing')
    await emit(spawnComplete())
    expect(tracker.get(KEY)?.steps.find(s => s.toolCallId === SPAWN_CALL_ID)?.state).toBe(
      'completed'
    )
    expect(phaseOf(fsm)).toBe('processing')
    await emit(llmInProgress())
    expect(phaseOf(fsm)).toBe('processing')

    await emit(terminal())
    expect(phaseOf(fsm)).toBe('idle')
    expect(fsm.getState(KEY)?.activeTaskId).toBeUndefined()
    expect(tracker.get(KEY)).toBeUndefined()
    expect(notifications(effects)).toHaveLength(1)
  })

  it('guard: a re-emitted suspended for a card the person just decided shows it again with no second notification, and the following llm_in_progress clears it', async () => {
    const { tracker, fsm, effects } = wire()
    await startSpawn(tracker, fsm)
    await emit(helperCardSuspended)
    const { settled } = decideLocally(fsm)
    expect(phaseOf(fsm)).toBe('processing')
    expect(await settled).toBe('ok')

    // A re-emit of the same card that the Host sent before the decision.
    await emit(helperCardSuspended)
    expect(phaseOf(fsm)).toBe('awaiting_approval')
    expect(projectSessionState(fsm.getState(KEY)!).pendingApproval?.requestId).toBe(REQUEST_ID)
    expect(notifications(effects)).toHaveLength(1)

    await emit(llmInProgress())
    expect(phaseOf(fsm)).toBe('processing')
    expect(projectSessionState(fsm.getState(KEY)!).pendingApproval).toBeUndefined()

    await emit(terminal())
    expect(phaseOf(fsm)).toBe('idle')
  })
})
