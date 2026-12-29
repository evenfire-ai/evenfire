/**
 * A cancel ends only the open turn of the task that was cancelled, and a
 * cancel of a waiting approval deletes its stored approval.
 *
 * Runs the real AgentStateMachine, TaskExecutor, ConversationManager and
 * SQLite conversation store (in-process worker). Only the tool-use loop is
 * mocked, so every cancel goes through the lifecycle subscriber and the
 * executor's own cancel path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationManager } from '../../core/conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { ConversationState } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { AgentStateMachine } from '../stateMachine'
import type { TaskExecutor } from '../taskExecutor'

vi.mock('../../core/orchestration/toolUseLoop', async importOriginal => ({
  ...(await importOriginal<typeof import('../../core/orchestration/toolUseLoop')>()),
  runToolUseLoop: vi.fn(),
}))

const loop = vi.mocked(runToolUseLoop)
const CANCEL_TEXT = '[Task cancelled by user before completion]'
// The canonical session key of a telegram task from user-1 in chat-1.
const SESSION_KEY = 'user-1:telegram:chat-1:default'

let handle: StoreHandle
let lifecycle: TaskLifecycle
let agent: AgentStateMachine
let cm: ConversationManager

function makeTask(id: string, content: string, extra: Partial<Task> = {}): Task {
  const task: Task = {
    id,
    source: 'channel',
    sourceMessage: {
      content,
      channelType: 'telegram',
      channelId: 'chat-1',
      sender: 'user-1',
      timestamp: new Date().toISOString(),
      messageId: `msg-${id}`,
      hostRef: 'test-host',
    },
    priority: 'normal',
    status: 'pending',
    conversationHistory: [{ role: 'user', content, timestamp: new Date() }],
    responseCallback: vi.fn(async () => {}),
    createdAt: new Date(),
    ...extra,
  }
  // Without a lifecycle record a cancel transition is `not_found` and the
  // cancel subscriber never runs.
  lifecycle.register(task)
  return task
}

const respond = (text: string) =>
  loop.mockResolvedValueOnce({ type: 'response', content: text, iterations: 1 } as never)

const needApproval = (requestId: string) =>
  loop.mockResolvedValueOnce({
    type: 'need_approval',
    approval: {
      request_id: requestId,
      tool_name: 'shell_exec',
      parameters: { command: 'ls' },
      description: 'Shell command',
      tool_call_id: 'tc_1',
      context_snapshot: [{ role: 'user', content: 'list the files' }],
    },
  } as never)

function activeExecutor(taskId: string): TaskExecutor | undefined {
  return (agent as unknown as { activeExecutors: Map<string, TaskExecutor> }).activeExecutors.get(
    taskId
  )
}

async function storedRows() {
  await handle.persistQueue.drainSessionKey(SESSION_KEY)
  const rows = handle.worker.db
    .prepare('SELECT role, content, turn_number FROM messages ORDER BY ordinal')
    .all() as Array<{ role: string; content: string | null; turn_number: number }>
  return rows
    .filter(row => row.role !== 'tool' && row.content !== null)
    .map(row => [row.role, row.content, row.turn_number])
}

async function pendingRows() {
  await handle.persistQueue.drainSessionKey(SESSION_KEY)
  return handle.worker.db.prepare('SELECT request_id FROM pending_approvals').all()
}

async function sessionRow() {
  await handle.persistQueue.drainSessionKey(SESSION_KEY)
  return handle.worker.db
    .prepare('SELECT state, active_task_id FROM sessions WHERE session_key = ?')
    .get(SESSION_KEY)
}

// Turn 1 completes; turn 2 suspends on the approval `req-2`.
async function suspendSecondTurn(): Promise<{ t2: Task; e2: TaskExecutor }> {
  respond('first reply')
  await agent.executeTask(makeTask('t1', 'first'))
  needApproval('req-2')
  const t2 = makeTask('t2', 'second')
  await agent.executeTask(t2)
  // handleApproval starts the resume without awaiting it: keep the executor
  // to wait for that resume to unwind.
  const e2 = activeExecutor(t2.id)
  expect(e2?.executorState).toBe('waiting_approval')
  return { t2, e2: e2! }
}

beforeEach(() => {
  // clearAllMocks keeps unconsumed once-values, which would shift the replies.
  loop.mockReset()
  handle = makeSqliteStore()
  const queue = new MessageQueue()
  lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  agent = new AgentStateMachine(queue, lifecycle, { autoStart: false, approvalTimeout: 60_000 })
  agent.setConversationStore(handle.store)
  agent.setLLMProvider({
    completeSingleTurn: vi.fn(),
    completeSingleTurnWithTools: vi.fn(),
    getProviderType: () => 'openai' as const,
  } as never)
  agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
  agent.setApprovalConfig(
    { defaultPolicy: 'channel_users', channels: {} } as never,
    undefined,
    false
  )
  agent.start()
  cm = agent.getConversationManager()
})

afterEach(async () => {
  await agent.stop()
  await handle.shutdown()
})

describe('a cancel ends only the turn of the cancelled task', () => {
  it('approve then cancel in the same tick writes one cancel row, and the next turn keeps its number', async () => {
    const { t2, e2 } = await suspendSecondTurn()

    const decided = agent.handleApproval('user-1', 'req-2', false)
    expect(lifecycle.transition(t2.id, 'cancelled', 'user_requested').kind).toBe('applied')
    expect(await decided).toEqual({ success: true })
    // The resume started by the approval has unwound and made its own cancel.
    await e2.waitForCompletion()
    respond('third reply')
    await agent.executeTask(makeTask('t3', 'third'))

    const rows = await storedRows()
    const cancelRows = rows.filter(row => row[1] === CANCEL_TEXT)
    const conv = cm.getSessionByKey(SESSION_KEY)!
    expect(cancelRows).toEqual([['assistant', CANCEL_TEXT, 2]])
    expect(rows.slice(-2)).toEqual([
      ['user', 'third', 3],
      ['assistant', 'third reply', 3],
    ])
    expect(conv.turns.map(t => t.number)).toEqual([1, 2, 3])
  })

  it('a follow-up that starts while a cancelled resume unwinds keeps its turn and its reply', async () => {
    const { t2, e2 } = await suspendSecondTurn()
    // The follow-up's reply waits until the cancelled resume has unwound.
    let releaseThirdReply!: () => void
    const thirdReplyReleased = new Promise<void>(resolve => {
      releaseThirdReply = resolve
    })
    loop.mockImplementationOnce(async () => {
      await thirdReplyReleased
      return { type: 'response', content: 'third reply', iterations: 1 } as never
    })

    const decided = agent.handleApproval('user-1', 'req-2', false)
    expect(lifecycle.transition(t2.id, 'cancelled', 'user_requested').kind).toBe('applied')
    expect(await decided).toEqual({ success: true })
    const t3 = makeTask('t3', 'third')
    const third = agent.executeTask(t3)
    await e2.waitForCompletion()
    releaseThirdReply()
    await third

    const rows = await storedRows()
    expect(rows.slice(-2)).toEqual([
      ['user', 'third', 3],
      ['assistant', 'third reply', 3],
    ])
    expect(t3.status).toBe('completed')
    expect(t3.responseCallback).toHaveBeenCalledWith(
      expect.objectContaining({ response: 'third reply' })
    )
  })

  it('a cancel before a linked channel turn starts leaves the previous reply as it was', async () => {
    const linked: Partial<Task> = { admittedLinkedUserId: 'linked-1' }
    respond('first reply')
    await agent.executeTask(makeTask('t1', 'first', linked))
    const t2 = makeTask('t2', 'second', linked)
    // The cancel lands after the session is resolved and before the turn starts.
    const getOrCreate = cm.getOrCreate.bind(cm)
    let cancel: ReturnType<TaskLifecycle['transition']> | undefined
    const spy = vi.spyOn(cm, 'getOrCreate').mockImplementationOnce(async (...args) => {
      const conv = await getOrCreate(...args)
      cancel = lifecycle.transition(t2.id, 'cancelled', 'user_requested')
      return conv
    })
    await agent.executeTask(t2)
    spy.mockRestore()

    expect(cancel?.kind).toBe('applied')
    const conv = cm.getSessionByKey(SESSION_KEY)!
    expect(conv.turns.map(t => t.response)).toEqual(['first reply'])
    expect(await storedRows()).toEqual([
      ['user', 'first', 1],
      ['assistant', 'first reply', 1],
    ])
  })

  it('a cancel while the tool loop runs still cancels the owned turn', async () => {
    respond('first reply')
    await agent.executeTask(makeTask('t1', 'first'))
    let finishLoop!: (result: unknown) => void
    loop.mockReturnValueOnce(
      new Promise(resolve => {
        finishLoop = resolve
      }) as never
    )
    const t2 = makeTask('t2', 'second')
    const second = agent.executeTask(t2)
    await vi.waitFor(() => expect(loop).toHaveBeenCalledTimes(2))

    expect(lifecycle.transition(t2.id, 'cancelled', 'user_requested').kind).toBe('applied')
    finishLoop({ type: 'cancelled', reason: 'aborted' })
    await second

    const conv = cm.getSessionByKey(SESSION_KEY)!
    expect((await storedRows()).at(-1)).toEqual(['assistant', CANCEL_TEXT, 2])
    expect(conv.state).toBe(ConversationState.Idle)
  })
})

describe('a cancel of a waiting approval deletes its stored approval', () => {
  it('a user cancel of a waiting approval deletes its stored approval', async () => {
    const { t2 } = await suspendSecondTurn()
    expect(await pendingRows()).toEqual([{ request_id: 'req-2' }])

    expect(lifecycle.transition(t2.id, 'cancelled', 'user_requested').kind).toBe('applied')

    expect((await storedRows()).at(-1)).toEqual(['assistant', CANCEL_TEXT, 2])
    expect(await pendingRows()).toEqual([])
    expect(await sessionRow()).toMatchObject({ state: 'idle', active_task_id: null })
  })

  it('a cancel of a waiting approval makes no approval write besides the cancel boundary', async () => {
    const { t2 } = await suspendSecondTurn()
    expect(await pendingRows()).toEqual([{ request_id: 'req-2' }])
    const resolved = vi.spyOn(handle.store, 'persistApprovalResolved')

    expect(lifecycle.transition(t2.id, 'cancelled', 'user_requested').kind).toBe('applied')

    expect((await storedRows()).at(-1)).toEqual(['assistant', CANCEL_TEXT, 2])
    expect(resolved).not.toHaveBeenCalled()
    expect(await pendingRows()).toEqual([])
  })

  it('a cancel while the approval is being saved still leaves no stored approval', async () => {
    respond('first reply')
    await agent.executeTask(makeTask('t1', 'first'))
    needApproval('req-2')
    const t2 = makeTask('t2', 'second')
    const enqueueSync = vi.spyOn(handle.persistQueue, 'enqueueSync')
    // The cancel lands after the approval's insert is queued and before it commits.
    const suspendForApproval = cm.suspendForApproval.bind(cm)
    let cancel: ReturnType<TaskLifecycle['transition']> | undefined
    vi.spyOn(cm, 'suspendForApproval').mockImplementationOnce((conv, approval) => {
      const saved = suspendForApproval(conv, approval)
      cancel = lifecycle.transition(t2.id, 'cancelled', 'user_requested')
      return saved
    })
    await agent.executeTask(t2)

    expect(cancel?.kind).toBe('applied')
    const ops = enqueueSync.mock.calls.map(([op]) => op)
    const insertAt = ops.findIndex(
      op => op.kind === 'insert_pending_approval' && op.payload.request_id === 'req-2'
    )
    const cancelAt = ops.findIndex(
      op => op.kind === 'persist_turn_boundary' && op.message.content === CANCEL_TEXT
    )
    expect(insertAt).toBeGreaterThanOrEqual(0)
    expect(cancelAt).toBeGreaterThan(insertAt)
    expect((await storedRows()).at(-1)).toEqual(['assistant', CANCEL_TEXT, 2])
    expect(await pendingRows()).toEqual([])
  })

  it('stopping the agent while an approval waits deletes its stored approval', async () => {
    await suspendSecondTurn()
    expect(await pendingRows()).toEqual([{ request_id: 'req-2' }])

    await agent.stop()

    expect((await storedRows()).at(-1)).toEqual(['assistant', CANCEL_TEXT, 2])
    expect(await pendingRows()).toEqual([])
    expect(await sessionRow()).toMatchObject({ state: 'idle', active_task_id: null })
  })
})
