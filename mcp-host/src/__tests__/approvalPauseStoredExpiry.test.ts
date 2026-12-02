import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentStateMachine } from '../agent/stateMachine'
import { resolveTaskSessionKey } from '../agent/taskExecutor'
import { makeSqliteStore } from '../core/conversation/persistence/__tests__/testHelpers'
import { executeSingleTool, runToolUseLoop } from '../core/orchestration/toolUseLoop'
import type { PendingApproval } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import {
  IncomingMessageHandler,
  type PendingTaskEntry,
  projectTaskResultApproval,
} from '../messageHandler'
import { progressReporterRegistry } from '../progress/sseProgressReporter'
import type { ProgressEvent } from '../progress/types'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import { ResultStore } from '../resultStore'
import type { IncomingMessage } from '../server/types'

// #1515 — the Host's stored approval answer carries the pause's single expiry
// stamp (X15, S56). Real agent, real message handlers, real pendingTaskResults
// store; no stored entry is built by hand.

vi.mock('../core/orchestration/toolUseLoop', () => ({
  runToolUseLoop: vi.fn(),
  executeSingleTool: vi.fn(),
  validateToolLinkages: vi.fn(),
  extractInputPreview: vi.fn(() => 'ls'),
  buildOutputPreview: vi.fn(() => undefined),
}))

const HOUR = 3600 * 1000
const LIFETIME = 168 * HOUR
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
    pending = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, entry => entry.storedAt)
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
})
