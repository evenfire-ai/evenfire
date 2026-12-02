import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentStateMachine } from '../agent/stateMachine'
import { resolveTaskSessionKey } from '../agent/taskExecutor'
import { makeSqliteStore } from '../core/conversation/persistence/__tests__/testHelpers'
import { executeSingleTool, runToolUseLoop } from '../core/orchestration/toolUseLoop'
import type { PendingApproval } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import type { TransitionEvent } from '../lifecycle/types'
import {
  IncomingMessageHandler,
  type PendingTaskEntry,
  createPendingTaskResults,
  projectTaskResultApproval,
} from '../messageHandler'
import { progressReporterRegistry } from '../progress/sseProgressReporter'
import type { ProgressEvent } from '../progress/types'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import type { ResultStore } from '../resultStore'
import { isUndeliveredResult } from '../runtime/resultDelivery'
import type { IncomingMessage } from '../server/types'

// #1515 — the Host's stored approval answer carries the pause's single expiry
// stamp (X15, S56) and lives for the approval's lifetime (X25, S74). Real
// agent, real message handlers, the real pendingTaskResults store from
// createPendingTaskResults(); no stored entry is built by hand.

vi.mock('../core/orchestration/toolUseLoop', () => ({
  runToolUseLoop: vi.fn(),
  executeSingleTool: vi.fn(),
  validateToolLinkages: vi.fn(),
  extractInputPreview: vi.fn(() => 'ls'),
  buildOutputPreview: vi.fn(() => undefined),
}))

const MINUTE = 60 * 1000
const HOUR = 3600 * 1000
const LIFETIME = 168 * HOUR
const EXPIRED_ANSWER =
  "This approval request expired, so I didn't run it. Ask again if you still need it."
const RESPONSE = {
  type: 'response',
  content: 'done',
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
}
// A fixed 2026 clock; whole seconds so the row's seconds round-trip exactly.
const T0 = Date.UTC(2026, 5, 1, 12, 0, 0)
const USER = 'user-1'
const CHANNEL_TYPE = 'telegram'

type StoreHandle = ReturnType<typeof makeSqliteStore>

const loop = runToolUseLoop as unknown as ReturnType<typeof vi.fn>
const runTool = executeSingleTool as unknown as ReturnType<typeof vi.fn>

function approvalFor(requestId: string): PendingApproval {
  return {
    request_id: requestId,
    tool_name: 'shell_exec',
    parameters: { command: 'ls' },
    description: 'Shell command',
    tool_call_id: `tc-${requestId}`,
    context_snapshot: [{ role: 'user', content: 'Do something' }],
  }
}

function messageFor(channelId: string): IncomingMessage {
  return {
    sender: USER,
    content: 'Do something',
    channelType: CHANNEL_TYPE,
    channelId,
    messageId: `msg-${channelId}`,
    timestamp: new Date().toISOString(),
    hostRef: 'host-1',
  }
}

describe('approval pause stored expiry', () => {
  let store: StoreHandle
  let queue: MessageQueue
  let lifecycle: TaskLifecycle
  let agent: AgentStateMachine
  let pending: ResultStore<PendingTaskEntry>
  let transitions: TransitionEvent[]

  function handlerFor(channelId: string): IncomingMessageHandler {
    return new IncomingMessageHandler(messageFor(channelId), {
      messageQueue: queue,
      agent,
      pendingTaskResults: pending,
      getModel: () => 'test-model',
      sanitizeAttachments: attachments => attachments,
      timeoutMs: 60_000,
      taskLifecycle: lifecycle,
    })
  }

  async function runDequeued(): Promise<Task> {
    const task = queue.dequeue()
    if (!task) throw new Error('no task was queued')
    await agent.executeTask(task)
    await store.persistQueue.drainSessionKey(resolveTaskSessionKey(task))
    return task
  }

  function rowExpiresAt(requestId: string): number | undefined {
    const row = store.worker.db
      .prepare('SELECT expires_at FROM pending_approvals WHERE request_id = ?')
      .get(requestId) as { expires_at: number } | undefined
    return row === undefined ? undefined : row.expires_at * 1000
  }

  function suspendedExpiry(taskId: string, requestId: string): number | undefined {
    const reporter = progressReporterRegistry.get(taskId)
    if (!reporter) throw new Error(`no progress reporter for ${taskId}`)
    const events: ProgressEvent[] = []
    const unsubscribe = reporter.subscribe(ev => events.push(ev))
    unsubscribe()
    const suspended = events.find(
      (ev): ev is Extract<ProgressEvent, { type: 'suspended' }> =>
        ev.type === 'suspended' && ev.data.requestId === requestId
    )
    return suspended?.data.expiresAt
  }

  function terminalOf(taskId: string): TransitionEvent | undefined {
    return transitions.find(
      ev => ev.taskId === taskId && ['completed', 'failed', 'cancelled'].includes(ev.to)
    )
  }

  /** One Host pause of a new async task through the real executor. */
  async function asyncPause(channelId: string, requestId: string): Promise<Task> {
    loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor(requestId) })
    const started = handlerFor(channelId).executeAsync()
    const task = await runDequeued()
    expect(task.id).toBe(started.taskId)
    return task
  }

  /** The handler's `tool:approval_needed` listener fed by hand (no Host pause). */
  function emitApprovalNeeded(taskId: string, requestId: string, expiresAt?: number): void {
    agent.emit('tool:approval_needed', {
      data: {
        taskId,
        requestId,
        userId: USER,
        notification: 'Approve shell_exec?',
        ...(expiresAt === undefined ? {} : { expiresAt }),
      },
    })
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 })
    loop.mockReset()
    runTool.mockReset()
    runTool.mockImplementation(async (call: { id: string; name: string }) => ({
      tool_call_id: call.id,
      name: call.name,
      content: 'ok',
      is_error: false,
      rawContent: 'ok',
    }))
    for (const [id] of progressReporterRegistry.entries()) progressReporterRegistry.delete(id)
    store = makeSqliteStore({ cacheSize: 8 })
    queue = new MessageQueue()
    lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    transitions = []
    lifecycle.on('transition', (ev: TransitionEvent) => transitions.push(ev))
    agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      approvalLifetimeMs: LIFETIME,
    })
    agent.setLLMProvider({
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools: vi.fn(),
      getProviderType: () => 'openai',
    } as never)
    agent.setMcpManager({ getAllTools: () => [], callTool: vi.fn() } as never)
    agent.setConversationStore(store.store)
    agent.start()
    pending = createPendingTaskResults()
  })

  afterEach(async () => {
    await agent.stop()
    await store.shutdown()
    vi.useRealTimers()
  })

  it('S56: the poll answer carries the pause expiry', async () => {
    // Async handler: the listener stores the approval through the whitelist.
    loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-async') })
    const started = handlerFor('chan-async').executeAsync()
    const asyncTask = await runDequeued()
    expect(asyncTask.id).toBe(started.taskId)

    const stored = pending.get(asyncTask.id)
    expect(stored?.status).toBe('waiting_approval')
    const storedExpiry = stored?.approval?.expiresAt
    const projected = projectTaskResultApproval(asyncTask.id, stored!.approval!).expiresAt
    const row = rowExpiresAt('req-async')
    const sse = suspendedExpiry(asyncTask.id, 'req-async')
    // Witnesses: each surface was produced and holds a number past the clock.
    for (const value of [storedExpiry, projected, row, sse]) expect(value).toBeGreaterThan(T0)
    // F4: one value.
    expect(storedExpiry).toBe(T0 + LIFETIME)
    expect(projected).toBe(storedExpiry)
    expect(row).toBe(storedExpiry)
    expect(sse).toBe(storedExpiry)

    // Sync handler: the inline response carries the stamp (sync resolve).
    loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-sync-1') })
    const responsePromise = handlerFor('chan-sync').execute()
    const syncTask = await runDequeued()
    const response = await responsePromise
    expect(response.status).toBe('waiting_approval')
    expect(response.approval?.requestId).toBe('req-sync-1')
    expect(response.approval?.expiresAt).toBeGreaterThan(T0)
    expect(response.approval?.expiresAt).toBe(rowExpiresAt('req-sync-1'))

    // A second pause of the same task after the resolve goes to the store
    // (sync store), with its own stamp.
    await vi.advanceTimersByTimeAsync(60_000)
    loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-sync-2') })
    const granted = await agent.handleApproval(USER, 'req-sync-1', false, CHANNEL_TYPE, 'chan-sync')
    expect(granted.success).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(pending.get(syncTask.id)?.approval?.requestId).toBe('req-sync-2')
    await store.persistQueue.drainSessionKey(resolveTaskSessionKey(syncTask))
    const second = pending.get(syncTask.id)
    expect(second?.status).toBe('waiting_approval')
    expect(second?.approval?.expiresAt).toBeGreaterThan(T0 + 60_000)
    expect(second?.approval?.expiresAt).toBe(T0 + 60_000 + LIFETIME)
    expect(second?.approval?.expiresAt).toBe(rowExpiresAt('req-sync-2'))
  })

  describe("S74: the stored approval answer lives for the approval's lifetime", () => {
    it('(i) a waiting_approval entry lives until its expiresAt, past 10 minutes', async () => {
      const task = await asyncPause('chan-74-i', 'req-74-i')
      const stamp = T0 + LIFETIME
      // Witness: X15 carried the stamp through the listener and the whitelist.
      expect(pending.get(task.id)?.approval?.expiresAt).toBe(stamp)
      expect(stamp).toBeGreaterThan(T0)

      for (const at of [11 * MINUTE, 6 * 24 * HOUR]) {
        await vi.advanceTimersByTimeAsync(T0 + at - Date.now())
        const stored = pending.get(task.id)
        expect(stored?.status, `at ${at} ms`).toBe('waiting_approval')
        expect(stored?.approval?.requestId).toBe('req-74-i')
        const projected = projectTaskResultApproval(task.id, stored!.approval!)
        expect(projected.requestId).toBe('req-74-i')
        expect(projected.expiresAt).toBe(stamp)
      }

      // Upper bound, with no Host timer: an event 2 h ahead expires at its stamp.
      const started = handlerFor('chan-74-i-bound').executeAsync()
      const boundTaskId = started.taskId!
      const bound = Date.now() + 2 * HOUR
      emitApprovalNeeded(boundTaskId, 'req-74-i-bound', bound)
      expect(pending.get(boundTaskId)?.approval?.expiresAt).toBe(bound)
      await vi.advanceTimersByTimeAsync(11 * MINUTE)
      expect(pending.get(boundTaskId)?.status).toBe('waiting_approval')
      await vi.advanceTimersByTimeAsync(bound - Date.now())
      expect(pending.get(boundTaskId)?.status).toBe('waiting_approval')
      await vi.advanceTimersByTimeAsync(1)
      expect(pending.get(boundTaskId)).toBeUndefined()
    })

    it('(ii) a grant drops the entry before the answer is stored', async () => {
      const task = await asyncPause('chan-74-grant', 'req-74-grant')
      await vi.advanceTimersByTimeAsync(11 * MINUTE)
      // Witness: present and waiting right before the decision.
      expect(pending.get(task.id)?.status).toBe('waiting_approval')
      expect(pending.countWhere(isUndeliveredResult)).toBe(1)

      let finish!: (value: typeof RESPONSE) => void
      loop.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)))
      const granted = await agent.handleApproval(
        USER,
        'req-74-grant',
        false,
        CHANNEL_TYPE,
        'chan-74-grant'
      )
      expect(granted.success).toBe(true)
      expect(pending.get(task.id)).toBeUndefined()

      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      finish(RESPONSE)
      await vi.waitFor(() => expect(pending.get(task.id)?.status).toBe('completed'))
      expect(pending.get(task.id)?.response).toBe('done')
    })

    it('(ii) a deny keeps the stored denial answer after the terminal transition', async () => {
      const task = await asyncPause('chan-74-deny', 'req-74-deny')
      await vi.advanceTimersByTimeAsync(11 * MINUTE)
      expect(pending.get(task.id)?.status).toBe('waiting_approval')
      expect(pending.countWhere(isUndeliveredResult)).toBe(1)

      const denied = await agent.handleDenial(USER, 'req-74-deny', CHANNEL_TYPE, 'chan-74-deny')
      expect(denied.success).toBe(true)
      // Witness: the task reached its terminal transition.
      expect(terminalOf(task.id)?.to).toBe('completed')
      const stored = pending.get(task.id)
      expect(stored?.status).toBe('completed')
      expect(stored?.response).toContain('was denied by the user')
    })

    it('(iii) a cancel drops the entry at once, async and sync', async () => {
      const task = await asyncPause('chan-74-cancel', 'req-74-cancel')
      await vi.advanceTimersByTimeAsync(11 * MINUTE)
      expect(pending.get(task.id)?.status).toBe('waiting_approval')
      expect(pending.countWhere(isUndeliveredResult)).toBe(1)

      lifecycle.transition(task.id, 'cancelled', 'user_requested')
      expect(terminalOf(task.id)?.to).toBe('cancelled')
      expect(pending.get(task.id)).toBeUndefined()
      expect(pending.countWhere(isUndeliveredResult)).toBe(0)

      // Sync handler: the first pause resolves inline, the second is stored.
      loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-74-s1') })
      const responsePromise = handlerFor('chan-74-sync').execute()
      const syncTask = await runDequeued()
      expect((await responsePromise).status).toBe('waiting_approval')
      loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-74-s2') })
      const granted = await agent.handleApproval(
        USER,
        'req-74-s1',
        false,
        CHANNEL_TYPE,
        'chan-74-sync'
      )
      expect(granted.success).toBe(true)
      await vi.waitFor(() =>
        expect(pending.get(syncTask.id)?.approval?.requestId).toBe('req-74-s2')
      )
      await store.persistQueue.drainSessionKey(resolveTaskSessionKey(syncTask))
      await vi.advanceTimersByTimeAsync(11 * MINUTE)
      expect(pending.get(syncTask.id)?.status).toBe('waiting_approval')
      expect(pending.countWhere(isUndeliveredResult)).toBe(1)

      lifecycle.transition(syncTask.id, 'cancelled', 'user_requested')
      expect(terminalOf(syncTask.id)?.to).toBe('cancelled')
      expect(pending.get(syncTask.id)).toBeUndefined()
      expect(pending.countWhere(isUndeliveredResult)).toBe(0)
    })

    it('(iv) a completed answer keeps the 10 minutes', async () => {
      loop.mockResolvedValueOnce(RESPONSE)
      const started = handlerFor('chan-74-done').executeAsync()
      const task = await runDequeued()
      expect(task.id).toBe(started.taskId)
      expect(pending.get(task.id)?.status).toBe('completed')

      await vi.advanceTimersByTimeAsync(9 * MINUTE)
      // Witness: the 9-minute read.
      expect(pending.get(task.id)?.response).toBe('done')
      await vi.advanceTimersByTimeAsync(2 * MINUTE)
      expect(pending.get(task.id)).toBeUndefined()
    })

    it('(v) the Host timer replaces the entry with the expiry answer', async () => {
      const task = await asyncPause('chan-74-expiry', 'req-74-expiry')
      await vi.advanceTimersByTimeAsync(LIFETIME - 1)
      expect(pending.get(task.id)?.status).toBe('waiting_approval')
      expect(terminalOf(task.id)).toBeUndefined()

      await vi.advanceTimersByTimeAsync(1)
      // Witness: the terminal event was captured.
      expect(terminalOf(task.id)).toMatchObject({ to: 'completed', reason: 'approval_timeout' })
      await vi.waitFor(() => expect(pending.get(task.id)?.status).toBe('completed'))
      expect(pending.get(task.id)?.response).toBe(EXPIRED_ANSWER)
    })

    it('(vi) a waiting_approval entry without a stamp keeps the 10 minutes', async () => {
      const started = handlerFor('chan-74-nostamp').executeAsync()
      const taskId = started.taskId!
      emitApprovalNeeded(taskId, 'req-74-nostamp')
      // Witness: the entry was stored, without a stamp.
      expect(pending.get(taskId)?.status).toBe('waiting_approval')
      expect(pending.get(taskId)?.approval?.expiresAt).toBeUndefined()

      await vi.advanceTimersByTimeAsync(10 * MINUTE)
      expect(pending.get(taskId)?.status).toBe('waiting_approval')
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(pending.get(taskId)).toBeUndefined()
    })
  })
})
