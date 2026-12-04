/**
 * X21 (fix8): boot locks the session of every request it rehydrates, so a new
 * message of that session queues behind the waiting request, as it did before
 * the restart, instead of failing at `startTurn`. Every resolution of the
 * request releases the lock through the same key.
 *
 * Each case runs two pods on one SQLite file. Pod A suspends a real task on a
 * real approval card (the tool-use loop, the approval gate and the SQLite
 * store are real; only the LLM and the HTTP tool's network call are doubled).
 * Pod B boots from the same file with the real cold-start loader, the real
 * `SessionProcessor` and a recording store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../../core/conversation/persistence/sqliteColdStartLoader'
import { SqliteConversationStore } from '../../core/conversation/persistence/sqliteConversationStore'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { requestPinned } from '../../core/net/ssrf'
import type { ChatMessage, ToolCall } from '../../core/types'
import { ConversationState, FinishReason } from '../../core/types'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { MessageQueue } from '../../queue'
import type { Task } from '../../queue/types'
import type { IncomingMessage } from '../../server/types'
import { SessionProcessor, serializeSessionKey } from '../../session'
import { AgentStateMachine } from '../stateMachine'

// The HTTP tool's network boundary: the tool handler the card gates.
vi.mock('../../core/net/ssrf', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/net/ssrf')>()
  return {
    ...actual,
    resolvePinnedPublicIp: vi.fn(async () => '203.0.113.10'),
    requestPinned: vi.fn(async () => ({ statusCode: 200, body: 'http-ok' })),
  }
})

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
const CHAT = 'chat-boot-lock'

/** Manual mode under an open ceiling: every HTTP call waits on an ordinary card. */
const POLICY: ApprovalConfig = {
  defaultPolicy: 'channel_users',
  modeCeiling: 'allow_all',
  channels: { telegram: { enabled: true, allowModeChange: true } },
}

const savedApproval = appConfig.enableApproval
let dir: string
let dbPath: string
const handles: StoreHandle[] = []
let counter = 0

beforeEach(() => {
  appConfig.enableApproval = true
  vi.mocked(requestPinned).mockClear()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-boot-lock-'))
  dbPath = path.join(dir, 'state.db')
})

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.shutdown()
  appConfig.enableApproval = savedApproval
  fs.rmSync(dir, { recursive: true, force: true })
})

function message(sender: string, content: string): IncomingMessage {
  counter += 1
  return {
    content,
    channelType: 'telegram',
    channelId: CHAT,
    sender,
    timestamp: new Date().toISOString(),
    messageId: `boot-lock-${counter}`,
    hostRef: 'boot-lock-host',
  }
}

function conversationKey(sender: string): string {
  return serializeSessionKey({ userId: sender, channelType: 'telegram', channelId: CHAT })
}

/** The LLM: a message that starts with `gated` asks for one HTTP call; any other answers. */
function provider(): SingleTurnProvider {
  return {
    getProviderType: () => 'claude',
    classifyError: () => {
      throw new Error('unused')
    },
    completeSingleTurn: vi.fn(async () => ({
      content: 'unused',
      usage,
      finish_reason: FinishReason.Stop,
    })),
    completeSingleTurnWithTools: vi.fn(async (messages: ChatMessage[]) => {
      const last = messages[messages.length - 1]
      const lastUser = [...messages].reverse().find(m => m.role === 'user')
      const raw = typeof lastUser?.content === 'string' ? lastUser.content : ''
      // The host prefixes each user turn with a `<turn-context>` block.
      const text = raw.split('</turn-context>').pop()!.trim()
      if (last?.role !== 'tool' && text.startsWith('gated')) {
        const call: ToolCall = {
          id: `call-${text.replace(/\W+/g, '-')}`,
          name: 'http_request',
          arguments: { url: 'https://example.test/boot-lock' },
        }
        return { content: null, tool_calls: [call], usage, finish_reason: FinishReason.ToolUse }
      }
      return { content: `done: ${text}`, tool_calls: null, usage, finish_reason: FinishReason.Stop }
    }),
  }
}

interface Pod {
  agent: AgentStateMachine
  lifecycle: TaskLifecycle
  queue: MessageQueue
  processor: SessionProcessor | null
  store: SqliteConversationStore
  handle: StoreHandle
  /** Task ids the session processor handed to the executor, in order. */
  started: string[]
  /** Every persist call: method, conversation state at call time, arguments. */
  persists: Array<{ method: string; state: ConversationState; args: unknown[] }>
  responses: Map<string, Array<string | undefined>>
}

const PERSIST_METHODS = [
  'persistSessionCreate',
  'persistTurnStart',
  'persistTurnComplete',
  'persistTurnCancel',
  'persistTurnFail',
  'persistToolCall',
  'persistApprovalMode',
  'persistSuspend',
  'persistApprovalResolved',
] as const

function pod(opts: { ttlMs?: number; processor?: boolean } = {}): Pod {
  const handle = makeSqliteStore({ dbPath, cacheSize: 16 })
  handles.push(handle)
  const store = new SqliteConversationStore(handle.persistQueue, {
    cacheSize: 16,
    ...(opts.ttlMs === undefined ? {} : { pendingApprovalTtlMs: opts.ttlMs }),
  })
  const persists: Pod['persists'] = []
  for (const method of PERSIST_METHODS) {
    const original = (store[method] as (...a: unknown[]) => unknown).bind(store)
    ;(store as unknown as Record<string, unknown>)[method] = (
      conv: { state: ConversationState },
      ...args: unknown[]
    ) => {
      persists.push({ method, state: conv.state, args })
      return original(conv, ...args)
    }
  }
  const lifecycle = new TaskLifecycle()
  const queue = new MessageQueue()
  queue.setLifecycle(lifecycle)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    approvalTimeout: 0,
    maxTaskDuration: 30_000,
    maxToolCallsPerTask: 6,
    taskDelay: 0,
  })
  agent.setLLMProvider(provider(), 'claude-test')
  agent.setApprovalConfig(POLICY, POLICY)
  agent.setConversationStore(store)
  agent.setColdStartLoader(new SqliteColdStartLoader(store))
  const started: string[] = []
  let processor: SessionProcessor | null = null
  if (opts.processor !== false) {
    processor = new SessionProcessor({
      maxConcurrent: 4,
      executor: task => {
        started.push(task.id)
        return agent.executeTask(task)
      },
      lifecycle,
    })
    agent.setSessionProcessor(processor)
  }
  agent.start()
  return {
    agent,
    lifecycle,
    queue,
    processor,
    store,
    handle,
    started,
    persists,
    responses: new Map(),
  }
}

/** Admits a message and enqueues its task under `key` (the conversation key by default). */
function send(p: Pod, msg: IncomingMessage, key = conversationKey(msg.sender)): Task {
  const responses: Array<string | undefined> = []
  const task = p.queue.createTaskFromMessage(msg, async payload => {
    responses.push(payload.response)
  })
  p.responses.set(task.id, responses)
  expect(p.queue.admit(task)).toEqual({ admitted: true })
  if (!p.processor) throw new Error('this pod has no session processor')
  p.processor.enqueue(key, task)
  return task
}

function lastTransition(p: Pod, taskId: string): string | undefined {
  return p.lifecycle.get(taskId)?.status
}

/** Pod A suspends one real task on an HTTP card and stops; returns its ids. */
async function suspendedOnPodA(
  sender: string,
  opts: { ttlMs?: number } = {}
): Promise<{ taskId: string; requestId: string }> {
  const a = pod({ ttlMs: opts.ttlMs })
  const msg = message(sender, `gated ${sender}`)
  const task = send(a, msg)
  await vi.waitFor(() => expect(a.agent.getPendingApprovals()).toHaveLength(1))
  const [pending] = a.agent.getPendingApprovals()
  expect(pending.userId).toBe(sender)
  // A suspended task keeps its `processing` lifecycle status while the card waits.
  expect(lastTransition(a, task.id)).toBe('processing')
  expect(vi.mocked(requestPinned)).not.toHaveBeenCalled()
  await a.handle.shutdown()
  handles.splice(handles.indexOf(a.handle), 1)
  return { taskId: task.id, requestId: pending.requestId }
}

/** The witness: a queued message of the session ran to completion. */
async function expectCompleted(p: Pod, task: Task): Promise<void> {
  await vi.waitFor(() => expect(lastTransition(p, task.id)).toBe('completed'))
  expect(p.started).toContain(task.id)
  expect(p.responses.get(task.id)).toEqual([`done: ${task.sourceMessage!.content}`])
}

/** A queued task that the processor has not handed to the executor. */
async function expectQueuedNotStarted(p: Pod, task: Task): Promise<void> {
  // Let every pending microtask and timer of the dispatch settle first.
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(p.started).not.toContain(task.id)
  expect(lastTransition(p, task.id)).toBe('pending')
}

describe('S28: boot locks the session of every rehydrated request (X21)', () => {
  it('a new message in a rehydrated session queues, and runs after the request is approved', async () => {
    const { taskId, requestId } = await suspendedOnPodA('alice')
    const b = pod()
    await b.agent.bootstrap()
    expect(b.agent.getPendingApprovals().map(x => x.requestId)).toEqual([requestId])

    const next = send(b, message('alice', 'hello after restart'))
    await expectQueuedNotStarted(b, next)
    // No task failed at startTurn: the conversation still waits on its request.
    expect(b.agent.getConversationManager().getSessionByKey(conversationKey('alice'))?.state).toBe(
      ConversationState.AwaitingApproval
    )

    expect(await b.agent.handleApproval('alice', requestId, false, 'telegram', CHAT)).toEqual({
      success: true,
    })
    await vi.waitFor(() => expect(vi.mocked(requestPinned)).toHaveBeenCalledTimes(1))
    await expectCompleted(b, next)
    expect(b.started).toEqual([next.id])
    // Pod B never had a lifecycle record for the rehydrated task.
    expect(b.lifecycle.get(taskId)).toBeNull()
  })

  it('boot with no waiting request and boot with an expired request lock nothing', async () => {
    const empty = pod()
    await empty.agent.bootstrap()
    const first = send(empty, message('bob', 'hello'))
    await expectCompleted(empty, first)
    await empty.handle.shutdown()
    handles.splice(handles.indexOf(empty.handle), 1)

    await suspendedOnPodA('carol', { ttlMs: 1 })
    await new Promise(resolve => setTimeout(resolve, 20))
    const b = pod()
    await b.agent.bootstrap()
    // Witness: boot read the store and reaped the expired request.
    expect(b.agent.getPendingApprovals()).toEqual([])
    const next = send(b, message('carol', 'hello after the reap'))
    await expectCompleted(b, next)
  })

  it('boot with no session processor locks nothing and does not throw', async () => {
    const { requestId } = await suspendedOnPodA('dave')
    const b = pod({ processor: false })
    await expect(b.agent.bootstrap()).resolves.toBeUndefined()
    // Witness: the request was rehydrated, so the lock step was reached.
    expect(b.agent.getPendingApprovals().map(x => x.requestId)).toEqual([requestId])
    // A processor set after boot holds nothing: boot had no processor to hold
    // the session in, and a message of another session runs.
    const processor = new SessionProcessor({
      maxConcurrent: 4,
      executor: task => {
        b.started.push(task.id)
        return b.agent.executeTask(task)
      },
      lifecycle: b.lifecycle,
    })
    b.processor = processor
    b.agent.setSessionProcessor(processor)
    expect(processor.pendingSessionCount).toBe(0)
    const other = send(b, message('erin', 'hello'))
    await expectCompleted(b, other)
  })

  it('a rehydrated task without a source message locks its persisted key', async () => {
    // A row without a source message, written through the real store.
    const a = makeSqliteStore({ dbPath, cacheSize: 4 })
    const managerA = new ConversationManager(a.store)
    const anonymousKey = serializeSessionKey({
      userId: 'anonymous',
      channelType: 'internal',
      channelId: 'default',
    })
    const conv = await managerA.getOrCreate(anonymousKey, {
      userId: 'anonymous',
      channelType: 'internal',
      channelId: 'default',
    })
    await managerA.startTurn(conv, 'internal work', 'task-anonymous')
    await managerA.suspendForApproval(conv, {
      request_id: 'req-anonymous',
      tool_name: 'http_request',
      parameters: { url: 'https://example.test/boot-lock' },
      description: 'HTTP request',
      tool_call_id: 'tc-anonymous',
      context_snapshot: [],
      authorization_scope: 'turn_tools',
      task_budget: { elapsedActiveMs: 0, iterationsUsed: 1, durationMs: 30_000, maxIterations: 6 },
    })
    await a.shutdown()

    const b = pod()
    await b.agent.bootstrap()
    expect(b.agent.getPendingApprovals().map(x => x.requestId)).toEqual(['req-anonymous'])
    expect(anonymousKey).toBe('anonymous:internal:default:default')
    const queued = send(b, message('anonymous', 'queued under the anonymous key'), anonymousKey)
    await expectQueuedNotStarted(b, queued)
    expect(await b.agent.handleDenial('anonymous', 'req-anonymous')).toEqual({ success: true })
    await vi.waitFor(() => expect(b.started).toContain(queued.id))
  })

  it('a rehydrated cron task without origin holds its persisted key', async () => {
    // A cron task without origin runs under its job's key; its row carries no
    // source message, written through the real store.
    const a = makeSqliteStore({ dbPath, cacheSize: 4 })
    const managerA = new ConversationManager(a.store)
    const jobKey = serializeSessionKey({
      userId: 'system',
      channelType: 'cron',
      channelId: 'job-weekly',
    })
    const conv = await managerA.getOrCreate(jobKey, {
      userId: 'system',
      channelType: 'cron',
      channelId: 'job-weekly',
    })
    await managerA.startTurn(conv, 'weekly report', 'task-cron')
    await managerA.suspendForApproval(conv, {
      request_id: 'req-cron',
      tool_name: 'http_request',
      parameters: { url: 'https://example.test/boot-lock' },
      description: 'HTTP request',
      tool_call_id: 'tc-cron',
      context_snapshot: [],
      authorization_scope: 'turn_tools',
      task_budget: { elapsedActiveMs: 0, iterationsUsed: 1, durationMs: 30_000, maxIterations: 6 },
    })
    await a.shutdown()

    const b = pod()
    await b.agent.bootstrap()
    expect(b.agent.getPendingApprovals().map(x => x.requestId)).toEqual(['req-cron'])
    expect(jobKey).toBe('system:cron:job-weekly:default')
    const held = (b.processor as unknown as { suspendedSessions: Set<string> }).suspendedSessions
    expect([...held]).toEqual([jobKey])

    const anonymousKey = serializeSessionKey({
      userId: 'anonymous',
      channelType: 'internal',
      channelId: 'default',
    })
    const anonymous = send(b, message('anonymous', 'runs while the card waits'), anonymousKey)
    await expectCompleted(b, anonymous)
    const queued = send(b, message('system', 'queued under the job key'), jobKey)
    await expectQueuedNotStarted(b, queued)
    expect(await b.agent.handleDenial('system', 'req-cron')).toEqual({ success: true })
    await expectCompleted(b, queued)
    expect([...held]).toEqual([])
  })
})

describe('S29: every resolution of a rehydrated request releases its lock (X21)', () => {
  it('approve releases the lock', async () => {
    const { requestId } = await suspendedOnPodA('gina')
    const b = pod()
    await b.agent.bootstrap()
    const next = send(b, message('gina', 'after approve'))
    await expectQueuedNotStarted(b, next)
    await b.agent.handleApproval('gina', requestId, false, 'telegram', CHAT)
    await expectCompleted(b, next)
  })

  it('deny releases the lock', async () => {
    const { requestId } = await suspendedOnPodA('hank')
    const b = pod()
    await b.agent.bootstrap()
    const next = send(b, message('hank', 'after deny'))
    await expectQueuedNotStarted(b, next)
    expect(await b.agent.handleDenial('hank', requestId, 'telegram', CHAT)).toEqual({
      success: true,
    })
    await expectCompleted(b, next)
    expect(vi.mocked(requestPinned)).not.toHaveBeenCalled()
  })

  it('the timeout releases the lock', async () => {
    await suspendedOnPodA('iris', { ttlMs: 1_500 })
    const b = pod()
    await b.agent.bootstrap()
    expect(b.agent.getPendingApprovals()).toHaveLength(1)
    const next = send(b, message('iris', 'after the timeout'))
    await expectQueuedNotStarted(b, next)
    await vi.waitFor(() => expect(b.agent.getPendingApprovals()).toEqual([]), { timeout: 5_000 })
    await expectCompleted(b, next)
    expect(vi.mocked(requestPinned)).not.toHaveBeenCalled()
  })

  it('the cancel of a raise to allow_all releases the lock (X18)', async () => {
    const { requestId } = await suspendedOnPodA('kate')
    const b = pod()
    await b.agent.bootstrap()
    const next = send(b, message('kate', 'after the mode-raise cancel'))
    await expectQueuedNotStarted(b, next)
    expect(await b.agent.cancelWaitingApprovalForModeRaise(conversationKey('kate'))).toBe(true)
    await expectCompleted(b, next)
    // Witness: the request was resolved once, as a deny, and its tool never ran.
    expect(b.persists.filter(x => x.method === 'persistApprovalResolved').map(x => x.args)).toEqual(
      [[requestId, 'deny']]
    )
    expect(b.agent.getPendingApprovals()).toEqual([])
    expect(vi.mocked(requestPinned)).not.toHaveBeenCalled()
  })

  it('the user cancel route answers not found and the session stays locked', async () => {
    const { taskId, requestId } = await suspendedOnPodA('jack')
    const b = pod()
    await b.agent.bootstrap()
    const next = send(b, message('jack', 'after the cancel attempt'))
    // The cancel route's whole decision (`main.ts`, cancel handler): the
    // lifecycle transition, which has no record for a rehydrated task.
    expect(b.lifecycle.transition(taskId, 'cancelled', 'user_requested')).toEqual({
      kind: 'not_found',
    })
    await expectQueuedNotStarted(b, next)
    // Witness: the request is still approvable, and approving it releases the lock.
    expect(await b.agent.handleApproval('jack', requestId, false, 'telegram', CHAT)).toEqual({
      success: true,
    })
    await expectCompleted(b, next)
  })
})
