import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { AgentStateMachine } from '../agent/stateMachine'
import { runToolUseLoop } from '../core/orchestration/toolUseLoop'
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
import { ResultStore } from '../resultStore'
import type { IncomingMessage, MessageResponse } from '../server/types'

// #1515 S16 — the producer half of the approval pause wire contract. The three
// payloads the Reader consumes (the SSE `suspended` event, the poll answer and
// the sync inline answer) are produced here by the real Host path with a fixed
// clock and fixed ids, and must equal the committed fixture
// tests/contracts/approval-pause-wire.json. The Reader's S17 reads the same
// file. To regenerate after an intended wire change, run this file with
// APPROVAL_PAUSE_WIRE_WRITE=1 and commit the result with the change.

const ids = vi.hoisted(() => ({ next: 0 }))

vi.mock('uuid', async importOriginal => ({
  ...(await importOriginal<typeof import('uuid')>()),
  v4: () => `00000000-0000-4000-8000-${String(++ids.next).padStart(12, '0')}`,
}))

vi.mock('../core/orchestration/toolUseLoop', () => ({
  runToolUseLoop: vi.fn(),
  executeSingleTool: vi.fn(),
  validateToolLinkages: vi.fn(),
  extractInputPreview: vi.fn(() => 'ls'),
  buildOutputPreview: vi.fn(() => undefined),
}))

const FIXTURE = path.join(__dirname, '../../../tests/contracts/approval-pause-wire.json')
const LIFETIME = 168 * 3600 * 1000
const T0 = Date.UTC(2026, 5, 1, 12, 0, 0)
const loop = runToolUseLoop as unknown as ReturnType<typeof vi.fn>

function approvalFor(requestId: string): PendingApproval {
  return {
    request_id: requestId,
    tool_name: 'shell_exec',
    parameters: { command: 'ls' },
    description: 'Shell command',
    tool_call_id: `tc-${requestId}`,
    context_snapshot: [{ role: 'user', content: 'List the files' }],
  }
}

function messageFor(channelId: string): IncomingMessage {
  return {
    sender: 'user-1',
    content: 'List the files',
    channelType: 'telegram',
    channelId,
    messageId: `msg-${channelId}`,
    timestamp: new Date(T0).toISOString(),
    hostRef: 'host-1',
  }
}

describe('approval pause wire contract (S16)', () => {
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

  beforeEach(() => {
    ids.next = 0
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 })
    loop.mockReset()
    for (const [id] of progressReporterRegistry.entries()) progressReporterRegistry.delete(id)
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
    agent.start()
    pending = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, entry => entry.storedAt)
  })

  afterEach(async () => {
    await agent.stop()
    vi.useRealTimers()
  })

  async function produce(): Promise<{
    suspended: Extract<ProgressEvent, { type: 'suspended' }>['data']
    pollAnswer: MessageResponse
    syncResponse: MessageResponse
  }> {
    // Async pause: the SSE event and the stored approval the poll answers from.
    loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-wire-async') })
    const started = handlerFor('chan-wire-async').executeAsync()
    const asyncTask = queue.dequeue()
    if (!asyncTask) throw new Error('no async task was queued')
    await agent.executeTask(asyncTask)
    expect(asyncTask.id).toBe(started.taskId)

    const reporter = progressReporterRegistry.get(asyncTask.id)
    if (!reporter) throw new Error('no progress reporter for the async task')
    const events: ProgressEvent[] = []
    reporter.subscribe(ev => events.push(ev))()
    const suspended = events.find(
      (ev): ev is Extract<ProgressEvent, { type: 'suspended' }> => ev.type === 'suspended'
    )
    if (!suspended) throw new Error('the async pause emitted no suspended event')

    const stored = pending.get(asyncTask.id)
    if (stored?.status !== 'waiting_approval' || !stored.approval)
      throw new Error('the async pause stored no waiting_approval entry')
    // The poll answer as main.ts handleTaskResult builds it for a stored
    // waiting_approval entry.
    const pollAnswer: MessageResponse = {
      success: true,
      status: 'waiting_approval',
      approval: projectTaskResultApproval(asyncTask.id, stored.approval),
      model: stored.model,
    }

    // Sync pause: the inline answer of the message call.
    loop.mockResolvedValueOnce({ type: 'need_approval', approval: approvalFor('req-wire-sync') })
    const responsePromise = handlerFor('chan-wire-sync').execute()
    const syncTask = queue.dequeue()
    if (!syncTask) throw new Error('no sync task was queued')
    await agent.executeTask(syncTask)
    const syncResponse = await responsePromise

    return { suspended: suspended.data, pollAnswer, syncResponse }
  }

  it('the real producer output equals the committed fixture', async () => {
    const produced = JSON.parse(JSON.stringify(await produce())) as Record<string, unknown>

    // Witness: three payloads, each with the pause's stamp.
    expect(Object.keys(produced)).toEqual(['suspended', 'pollAnswer', 'syncResponse'])
    const stamp = T0 + LIFETIME
    expect((produced.suspended as { expiresAt: number }).expiresAt).toBe(stamp)
    expect((produced.pollAnswer as MessageResponse).approval?.expiresAt).toBe(stamp)
    expect((produced.syncResponse as MessageResponse).approval?.expiresAt).toBe(stamp)

    if (process.env.APPROVAL_PAUSE_WIRE_WRITE === '1') {
      fs.writeFileSync(FIXTURE, `${JSON.stringify(produced, null, 2)}\n`, 'utf8')
    }
    const committed = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>
    expect(Object.keys(committed)).toHaveLength(3)
    expect(produced).toEqual(committed)
  })
})
