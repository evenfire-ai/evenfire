/**
 * X18 (fix8): a raise by the user to an effective allow_all cancels the
 * session's waiting request when allow_all would run it (an ordinary card:
 * `turn_tools`, not a cron tool, not a connect request). The tool does not
 * run, the conversation is Idle, the session is released and the task ends
 * cancelled. Nothing else cancels a waiting request.
 *
 * The agent, the tool-use loop, the approval gate, the session processor and
 * the SQLite store are real. Only the LLM and the HTTP tool's network call are
 * doubled. A recording wrapper on the store records every persist call, in
 * order, with the conversation state at call time; faults are injected below
 * the store, at the persist queue, so the store's own failure path runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import fc from 'fast-check'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import type { ApprovalMode } from '../../core/approval/approvalMode'
import { MODE_RAISE_CANCELLED_TURN_RESPONSE } from '../../core/conversation/conversation'
import {
  type StoreHandle,
  createInProcessWorker,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import { PersistQueue } from '../../core/conversation/persistence/persistQueue'
import { SqliteColdStartLoader } from '../../core/conversation/persistence/sqliteColdStartLoader'
import { SqliteConversationStore } from '../../core/conversation/persistence/sqliteConversationStore'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { requestPinned } from '../../core/net/ssrf'
import type { ChatMessage, Conversation, ToolCall, TraceContextV1, Turn } from '../../core/types'
import { ConversationState, FinishReason } from '../../core/types'
import type { WorkerMessage } from '../../db/worker/protocol'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { logger } from '../../logger'
import { MessageQueue } from '../../queue'
import type { Task } from '../../queue/types'
import type { IncomingMessage, MessageResponse } from '../../server/types'
import { SessionProcessor, serializeSessionKey } from '../../session'
import { type IncomingAdmission, createIncomingAdmission } from '../incomingAdmission'
import { applySessionApprovalMode } from '../sessionApprovalMode'
import { AgentStateMachine } from '../stateMachine'
import { REQUEST_CANCELLED_TEXT, type TaskExecutor } from '../taskExecutor'

// The HTTP tool's network boundary: the handler every card in this file gates.
vi.mock('../../core/net/ssrf', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/net/ssrf')>()
  return {
    ...actual,
    resolvePinnedPublicIp: vi.fn(async () => '203.0.113.10'),
    requestPinned: vi.fn(async () => ({ statusCode: 200, body: 'http-ok' })),
  }
})

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
const CHAT = 'chat-raise'
const AGENT_NAME = 'desk-agent'
const CANCEL_LITERAL = '[Task cancelled by user before completion]'
/** The usual reply of a command that stores allow_all with an effective allow_all. */
const ALLOW_ALL_REPLY = 'Approval mode is allow_all. Effective mode is allow_all.'
const HOST_REF = 'raise-host'

export function policy(
  ceiling: ApprovalMode = 'allow_all',
  extra: Partial<ApprovalConfig> = {}
): ApprovalConfig {
  return {
    defaultPolicy: 'channel_users',
    modeCeiling: ceiling,
    channels: {
      telegram: { enabled: true, allowModeChange: true },
      slack: { enabled: true, allowModeChange: true },
    },
    ...extra,
  }
}

const savedApproval = appConfig.enableApproval
let dir: string
let dbPath: string
const handles: StoreHandle[] = []
let counter = 0

beforeEach(() => {
  appConfig.enableApproval = true
  vi.mocked(requestPinned).mockClear()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-raise-cancel-'))
  dbPath = path.join(dir, 'state.db')
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const handle of handles.splice(0)) await handle.shutdown()
  appConfig.enableApproval = savedApproval
  fs.rmSync(dir, { recursive: true, force: true })
})

/** The URL the HTTP tool of message `text` calls: one per message, so a run is attributable. */
function urlFor(text: string): string {
  return `https://example.test/${encodeURIComponent(text)}`
}

function toolRunsFor(text: string): number {
  return vi
    .mocked(requestPinned)
    .mock.calls.filter(call => JSON.stringify(call).includes(encodeURIComponent(text))).length
}

/** The MCP tool of the `connect_required` card (an OAuth server the user has not connected). */
const MCP_TOOL = 'monday-server__list_boards'

/** The tool call a user turn asks for, by the first word of its text; none for other text. */
function toolCallFor(text: string): ToolCall | null {
  const id = `call-${text.replace(/\W+/g, '-')}`
  if (text.startsWith('gated')) {
    return { id, name: 'http_request', arguments: { url: urlFor(text) } }
  }
  if (text.startsWith('cron')) {
    return {
      id,
      name: 'cron_manage',
      arguments: { action: 'create', name: text, schedule: '0 9 * * 1', task: 'weekly report' },
    }
  }
  if (text.startsWith('mcp')) return { id, name: MCP_TOOL, arguments: {} }
  return null
}

/**
 * The LLM. A user turn whose text starts with `gated`, `cron` or `mcp` asks
 * for one call of the HTTP tool, the cron tool or the MCP tool; any other text
 * answers. A text in `holds` waits on its promise before it answers.
 */
function provider(holds: Map<string, Promise<void>>): SingleTurnProvider {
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
      const hold = holds.get(text)
      if (hold) await hold
      const call = last?.role === 'tool' ? null : toolCallFor(text)
      if (call) {
        return { content: null, tool_calls: [call], usage, finish_reason: FinishReason.ToolUse }
      }
      return { content: `done: ${text}`, tool_calls: null, usage, finish_reason: FinishReason.Stop }
    }),
  }
}

/** One persist call: method, conversation, state at call time, arguments. */
export interface PersistRecord {
  seq: number
  method: string
  conversationId: string
  state: ConversationState
  args: unknown[]
  settled?: 'resolved' | 'rejected'
  /** The global sequence number taken when the call settled. */
  settledSeq?: number
  /** The pod generation that made the call (the model test's restarts). */
  pod: number
  /** The SQLite worker acknowledged the write: it is in the database file. */
  committed?: boolean
}

const PERSIST_METHODS = [
  'persistTurnStart',
  'persistTurnComplete',
  'persistTurnCancel',
  'persistTurnFail',
  'persistApprovalMode',
  'persistSuspend',
  'persistApprovalResolved',
] as const

export interface Faults {
  /** Persist-queue ops that consume this request's pending row are refused. */
  rejectResolution: Set<string>
  /** Turn-boundary writes of this conversation are refused. */
  rejectTurnBoundary: Set<string>
}

export interface Pod {
  agent: AgentStateMachine
  lifecycle: TaskLifecycle
  queue: MessageQueue
  processor: SessionProcessor
  store: SqliteConversationStore
  handle: StoreHandle
  started: string[]
  persists: PersistRecord[]
  responses: Map<string, Array<string | undefined>>
  completed: string[]
  runEvents: Array<{ eventType: string; runId: string; status?: string }>
  faults: Faults
  /** When set, `persistApprovalResolved` hands its promise here (hold or scheduler). */
  holdResolution?: (promise: Promise<void>) => Promise<void>
  /** When set, `persistApprovalMode` hands its promise here. */
  holdModeWrite?: (promise: Promise<void>) => Promise<void>
  holds: Map<string, Promise<void>>
  admission: IncomingAdmission
  /** The admission's dispatch of an ordinary message; unset, a dispatch throws. */
  dispatch?: (msg: IncomingMessage) => MessageResponse
  /** Counts restarts in the model test; 1 for every other pod. */
  generation: number
  /** Set by a crash: the pod makes no further persist call and no held write returns. */
  dead?: boolean
  /** The model test's control over when the SQLite worker commits. */
  gate?: WorkerGate
}

let seq = 0

export function pod(
  opts: {
    ttlMs?: number
    config?: ApprovalConfig
    withProcessor?: boolean
    /** A log shared with another pod (the model test's restarts). */
    persists?: PersistRecord[]
    /** A store handle built by the caller (the model test's crashable worker). */
    handle?: StoreHandle
    generation?: number
  } = {}
): Pod {
  const handle = opts.handle ?? makeSqliteStore({ dbPath, cacheSize: 16 })
  handles.push(handle)
  const faults: Faults = { rejectResolution: new Set(), rejectTurnBoundary: new Set() }
  // Faults below the store: the store's own failure path runs.
  const enqueueSync = handle.persistQueue.enqueueSync.bind(handle.persistQueue)
  handle.persistQueue.enqueueSync = ((op: Record<string, unknown>, ...rest: unknown[]) => {
    const consumes =
      (op.kind === 'update_session_state' &&
        typeof op.deletePendingRequestId === 'string' &&
        faults.rejectResolution.has(op.deletePendingRequestId)) ||
      (op.kind === 'delete_pending_approval' && faults.rejectResolution.has(op.requestId as string))
    const boundary =
      op.kind === 'persist_turn_boundary' &&
      faults.rejectTurnBoundary.has(op.sessionId as string) &&
      (op.message as { content?: string }).content === CANCEL_LITERAL
    if (consumes || boundary) return Promise.reject(new Error(`injected fault: ${op.kind}`))
    return (enqueueSync as (...a: unknown[]) => Promise<unknown>)(op, ...rest)
  }) as typeof handle.persistQueue.enqueueSync
  const store = new SqliteConversationStore(handle.persistQueue, {
    cacheSize: 16,
    ...(opts.ttlMs === undefined ? {} : { pendingApprovalTtlMs: opts.ttlMs }),
  })
  const persists: PersistRecord[] = opts.persists ?? []
  const holds = new Map<string, Promise<void>>()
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
  const p = {} as Pod
  for (const method of PERSIST_METHODS) {
    const original = (store[method] as (...a: unknown[]) => Promise<void>).bind(store)
    ;(store as unknown as Record<string, unknown>)[method] = (
      conv: Conversation,
      ...args: unknown[]
    ) => {
      // A crashed pod is a killed process: it makes no further call.
      if (p.dead) return new Promise<void>(() => undefined)
      const record: PersistRecord = {
        seq: ++seq,
        method,
        conversationId: conv.id,
        state: conv.state,
        args,
        pod: p.generation,
      }
      persists.push(record)
      // Always call the original synchronously, so the persist-queue order is the real one.
      let result = Promise.resolve(original(conv, ...args))
      // The store resolves once the worker acknowledged every op of the call.
      result.then(
        () => {
          record.committed = true
        },
        () => undefined
      )
      if (method === 'persistApprovalResolved' && p.holdResolution) {
        result = p.holdResolution(result)
      }
      if (method === 'persistApprovalMode' && p.holdModeWrite) {
        result = p.holdModeWrite(result)
      }
      return result.then(
        value => {
          record.settled = 'resolved'
          record.settledSeq = ++seq
          return value
        },
        err => {
          record.settled = 'rejected'
          record.settledSeq = ++seq
          throw err
        }
      )
    }
  }
  agent.setLLMProvider(provider(holds), 'claude-test')
  const config = opts.config ?? policy()
  agent.setApprovalConfig(config, config)
  agent.setConversationStore(store)
  agent.setColdStartLoader(new SqliteColdStartLoader(store))
  const runEvents: Pod['runEvents'] = []
  agent.setUsageReporter({ enqueue: vi.fn() } as never, {
    host_ref: HOST_REF,
    context_ref: null,
    llm_secret_name: null,
  })
  agent.setGovernedRunReporter({
    enqueue: (event: { eventType: string; runId: string; payload?: { status?: string } }) => {
      runEvents.push({
        eventType: event.eventType,
        runId: event.runId,
        status: event.payload?.status,
      })
    },
  } as never)
  const completed: string[] = []
  agent.on('task:completed', (e: { data: { task: Task } }) => completed.push(e.data.task.id))
  const started: string[] = []
  const processor = new SessionProcessor({
    maxConcurrent: 4,
    executor: task => {
      started.push(task.id)
      return agent.executeTask(task)
    },
    lifecycle,
  })
  if (opts.withProcessor !== false) agent.setSessionProcessor(processor)
  agent.start()
  const admission = createIncomingAdmission({
    limits: { maxCount: 4, maxBytes: 1_000_000, maxFileBytes: 1_000_000 },
    queueReady: () => true,
    degradedReason: () => null,
    hostProvider: () => 'claude',
    getConversationByKey: async () => undefined,
    resolveTaskModel: () => null,
    resolveImageInput: () => undefined,
    applySessionModelSelection: async () => {
      throw new Error('a mode command never selects a model')
    },
    dispatch: msg => {
      if (!p.dispatch) throw new Error('a mode command is never dispatched as a task')
      return p.dispatch(msg)
    },
    fileReferenceGfs: () => ({ status: 'unsupported' }),
    logger: { info: () => undefined, warn: () => undefined },
    getConversationManager: () => agent.getConversationManager(),
    approvalSnapshot: () => agent.approvalSnapshot(),
    cancelWaitingApprovalForModeRaise: sessionKey =>
      agent.cancelWaitingApprovalForModeRaise(sessionKey),
  })
  Object.assign(p, {
    agent,
    lifecycle,
    queue,
    processor,
    store,
    handle,
    started,
    persists,
    responses: new Map(),
    completed,
    runEvents,
    faults,
    holds,
    admission,
    generation: opts.generation ?? 1,
  })
  return p
}

export async function stopPod(p: Pod): Promise<void> {
  await p.handle.shutdown()
  handles.splice(handles.indexOf(p.handle), 1)
}

export function telegram(sender: string, content: string): IncomingMessage {
  counter += 1
  return {
    content,
    channelType: 'telegram',
    channelId: CHAT,
    sender,
    timestamp: new Date().toISOString(),
    messageId: `raise-${counter}`,
    hostRef: HOST_REF,
    traceContext: trace(),
  }
}

/** A Desktop (rpc) message: the session the mode route serves. */
export function rpc(userSub: string, chatId: string, content: string): IncomingMessage {
  counter += 1
  return {
    content,
    channelType: 'rpc',
    channelId: AGENT_NAME,
    threadId: chatId,
    sender: userSub,
    timestamp: new Date().toISOString(),
    messageId: `raise-${counter}`,
    hostRef: HOST_REF,
    traceContext: trace(),
  }
}

function trace(): TraceContextV1 {
  return {
    version: 1,
    runId: `run-${counter}`,
    sessionId: null,
    origin: 'channel_event',
    correlationRefs: [],
  }
}

export function keyOf(msg: IncomingMessage): string {
  return serializeSessionKey({
    userId: msg.sender,
    channelType: msg.channelType,
    channelId: msg.channelId,
    threadId: msg.threadId,
  })
}

/** Admits a message and enqueues its task under `queueKey` (the session key by default). */
export function send(p: Pod, msg: IncomingMessage, queueKey = keyOf(msg)): Task {
  const responses: Array<string | undefined> = []
  const task = p.queue.createTaskFromMessage(msg, async payload => {
    responses.push(payload.response)
  })
  p.responses.set(task.id, responses)
  expect(p.queue.admit(task)).toEqual({ admitted: true })
  p.processor.enqueue(queueKey, task)
  return task
}

export function command(sender: string, mode: 'manual' | 'auto' | 'allow-all'): IncomingMessage {
  return telegram(sender, `approval-mode ${mode}`)
}

export async function admitCommand(p: Pod, msg: IncomingMessage): Promise<MessageResponse> {
  return await p.admission(msg)
}

export function executorOf(p: Pod, taskId: string): TaskExecutor | undefined {
  return (p.agent as unknown as { activeExecutors: Map<string, TaskExecutor> }).activeExecutors.get(
    taskId
  )
}

function approvalMapOf(p: Pod): Map<string, { taskId: string }> {
  return (p.agent as unknown as { approvalMap: Map<string, { taskId: string }> }).approvalMap
}

export function isSuspended(p: Pod, sessionKey: string): boolean {
  return (p.processor as unknown as { suspendedSessions: Set<string> }).suspendedSessions.has(
    sessionKey
  )
}

/** Sends a gated message and waits until its task waits on a card; returns the ids. */
export async function waitingCard(
  p: Pod,
  msg: IncomingMessage,
  queueKey?: string
): Promise<{ task: Task; requestId: string; executor: TaskExecutor; turn: Turn }> {
  const before = new Set(p.agent.getPendingApprovals().map(a => a.requestId))
  const task = send(p, msg, queueKey)
  await vi.waitFor(() =>
    expect(p.agent.getPendingApprovals().some(a => !before.has(a.requestId))).toBe(true)
  )
  const pending = p.agent.getPendingApprovals().find(a => !before.has(a.requestId))!
  const executor = executorOf(p, task.id)
  expect(executor?.executorState).toBe('waiting_approval')
  return { task, requestId: pending.requestId, executor: executor!, turn: waitingTurn(p, task) }
}

/** The turn a waiting task suspended in. */
export function waitingTurn(p: Pod, task: Task): Turn {
  const conv = p.agent.getConversationManager().getSessionByKey(keyOf(task.sourceMessage!))
  expect(conv?.state).toBe(ConversationState.AwaitingApproval)
  const turn = conv!.turns[conv!.turns.length - 1]
  expect(turn?.response).toBeUndefined()
  return turn
}

export function lastTransition(
  p: Pod,
  taskId: string
): { status?: string; reason?: string | null } {
  const record = p.lifecycle.get(taskId)
  return { status: record?.status, reason: record?.reason }
}

/** The witness of a queued message: it ran to completion and answered. */
export async function expectCompleted(p: Pod, task: Task): Promise<void> {
  await vi.waitFor(() => expect(lastTransition(p, task.id).status).toBe('completed'))
  expect(p.started).toContain(task.id)
  expect(p.completed).toContain(task.id)
  expect(p.responses.get(task.id)).toEqual([`done: ${task.sourceMessage!.content}`])
}

export async function expectQueuedNotStarted(p: Pod, task: Task): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(p.started).not.toContain(task.id)
  expect(lastTransition(p, task.id).status).toBe('pending')
}

export function readDb<T>(sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

function persistsOf(p: Pod, conversationId: string, ...methods: string[]): PersistRecord[] {
  return p.persists.filter(
    r => r.conversationId === conversationId && (methods.length === 0 || methods.includes(r.method))
  )
}

function conversationOf(p: Pod, sessionKey: string): Conversation {
  const conv = p.agent.getConversationManager().getSessionByKey(sessionKey)
  expect(conv).toBeDefined()
  return conv!
}

/**
 * The common outcome of a cancel: the request is gone and the task ended
 * cancelled, nothing ran its tool, the conversation is Idle and the session is
 * released. Returns the recorded resolution.
 */
async function expectCancelled(
  p: Pod,
  sessionKey: string,
  card: { task: Task; requestId: string; executor: TaskExecutor; turn: Turn },
  opts: { live: boolean }
): Promise<PersistRecord> {
  const conv = conversationOf(p, sessionKey)
  expect(p.agent.getPendingApprovals().map(a => a.requestId)).not.toContain(card.requestId)
  expect(approvalMapOf(p).has(card.requestId)).toBe(false)
  expect(executorOf(p, card.task.id)).toBeUndefined()
  expect(toolRunsFor(card.task.sourceMessage!.content)).toBe(0)
  // The session is released; a queued message may already hold the conversation.
  expect(conv.pending_approval?.request_id).not.toBe(card.requestId)
  expect(conv.activeTaskId).not.toBe(card.task.id)
  expect(isSuspended(p, sessionKey)).toBe(false)

  const resolutions = persistsOf(p, conv.id, 'persistApprovalResolved').filter(
    r => r.args[0] === card.requestId
  )
  expect(resolutions).toHaveLength(1)
  const [resolution] = resolutions
  expect(resolution.args).toEqual([card.requestId, 'deny'])
  expect(resolution.state).toBe(ConversationState.Idle)
  const boundary = persistsOf(p, conv.id, 'persistTurnCancel')
  expect(boundary.length).toBeGreaterThan(0)
  // Turn boundary first, resolution second.
  expect(boundary[boundary.length - 1].seq).toBeLessThan(resolution.seq)
  // In memory, the cancelled turn holds the synthetic response.
  expect(card.turn.response).toBe(MODE_RAISE_CANCELLED_TURN_RESPONSE)

  expect(card.executor.executorState).toBe('completed')
  await expect(
    Promise.race([
      card.executor.waitForCompletion().then(() => 'resolved'),
      new Promise(resolve => setTimeout(() => resolve('timed out'), 2_000)),
    ])
  ).resolves.toBe('resolved')
  if (opts.live) {
    expect(lastTransition(p, card.task.id)).toEqual({
      status: 'cancelled',
      reason: 'user_requested',
    })
    expect(p.responses.get(card.task.id)).toContain(REQUEST_CANCELLED_TEXT)
    expect(p.completed).not.toContain(card.task.id)
    const runId = card.task.traceContext!.runId
    // Witness: the cancelled task's own run events were recorded under its run id.
    expect(p.runEvents.some(e => e.runId === runId && e.eventType === 'run_start')).toBe(true)
    expect(
      p.runEvents.some(
        e => e.runId === runId && e.eventType === 'run_end' && e.status === 'succeeded'
      )
    ).toBe(false)
  }
  return resolution
}

/** The queued message ran to completion, with its own task:completed and succeeded run_end. */
async function expectQueuedRan(p: Pod, task: Task): Promise<void> {
  await expectCompleted(p, task)
  const runId = task.traceContext!.runId
  await vi.waitFor(() =>
    expect(
      p.runEvents.some(
        e => e.runId === runId && e.eventType === 'run_end' && e.status === 'succeeded'
      )
    ).toBe(true)
  )
}

describe('S21: the command raises to allow_all and cancels the waiting request (X18)', () => {
  it('cancels the card, writes the turn boundary then one deny resolution, and runs the queued message', async () => {
    const p = pod()
    const card = await waitingCard(p, telegram('alice', 'gated alice'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const queued = send(p, telegram('alice', 'second alice'))
    await expectQueuedNotStarted(p, queued)
    const settle = vi.spyOn(
      card.executor as unknown as { settleGfsRetentionOwner: () => Promise<void> },
      'settleGfsRetentionOwner'
    )

    const reply = await admitCommand(p, command('alice', 'allow-all'))
    // X20: the command reply ends with the sentence that names the cancel.
    expect(reply).toEqual({
      success: true,
      status: 'completed',
      response: `${ALLOW_ALL_REPLY} ${MODE_RAISE_CANCELLED_TURN_RESPONSE}`,
    })

    await expectCancelled(p, sessionKey, card, { live: true })
    expect(settle).toHaveBeenCalled()
    await expectQueuedRan(p, queued)
    // The durable turn boundary holds the cancel literal at the cancelled turn.
    const conv = conversationOf(p, sessionKey)
    const rows = readDb<{ content: string; turn_number: number }>(
      'SELECT content, turn_number FROM messages WHERE session_id = ? AND content = ?',
      conv.id,
      CANCEL_LITERAL
    )
    expect(rows).toHaveLength(1)
  })
})

describe('S22: the Desktop mode route raises to allow_all and cancels the waiting request (X18)', () => {
  it('cancels the card and returns exactly the fields the route returned before', async () => {
    const p = pod()
    const card = await waitingCard(p, rpc('user-1', 'chat-1', 'gated desk'))
    const sessionKey = keyOf(card.task.sourceMessage!)
    const queued = send(p, rpc('user-1', 'chat-1', 'second desk'))
    await expectQueuedNotStarted(p, queued)

    const result = await applySessionApprovalMode(
      {
        convManager: p.agent.getConversationManager(),
        approvalSnapshot: () => p.agent.approvalSnapshot(),
        cancelWaitingApprovalForModeRaise: key => p.agent.cancelWaitingApprovalForModeRaise(key),
      },
      'user-1',
      AGENT_NAME,
      'chat-1',
      'allow_all'
    )
    expect(result).toEqual({
      ok: true,
      approvalMode: 'allow_all',
      modeCeiling: 'allow_all',
      channelCap: 'allow_all',
      effectiveApprovalMode: 'allow_all',
    })

    await expectCancelled(p, sessionKey, card, { live: true })
    await expectQueuedRan(p, queued)
  })
})

describe('S23: a rehydrated request is cancelled by the command and by the route (X18)', () => {
  it('cancels and releases a rehydrated card through the command and through the route', async () => {
    const a = pod()
    await waitingCard(a, telegram('bob', 'gated bob'))
    await waitingCard(a, rpc('user-2', 'chat-2', 'gated desk two'))
    await stopPod(a)

    const b = pod()
    await b.agent.bootstrap()
    expect(b.agent.getPendingApprovals()).toHaveLength(2)
    const byUser = (user: string) => {
      const pending = b.agent.getPendingApprovals().find(x => x.userId === user)!
      const entry = approvalMapOf(b).get(pending.requestId)!
      const executor = executorOf(b, entry.taskId)!
      const task = executor.sourceTask
      return { requestId: pending.requestId, executor, task, turn: waitingTurn(b, task) }
    }
    const telegramCard = byUser('bob')
    const desktopCard = byUser('user-2')
    const telegramKey = keyOf(telegramCard.task.sourceMessage!)
    const desktopKey = keyOf(desktopCard.task.sourceMessage!)
    const errors = vi.spyOn(logger, 'error')
    const queuedTelegram = send(b, telegram('bob', 'second bob'))
    const queuedDesktop = send(b, rpc('user-2', 'chat-2', 'second desk two'))
    await expectQueuedNotStarted(b, queuedTelegram)
    await expectQueuedNotStarted(b, queuedDesktop)

    expect(await admitCommand(b, command('bob', 'allow-all'))).toEqual({
      success: true,
      status: 'completed',
      response: `${ALLOW_ALL_REPLY} ${MODE_RAISE_CANCELLED_TURN_RESPONSE}`,
    })
    await expectCancelled(b, telegramKey, telegramCard, { live: false })
    await expectCompleted(b, queuedTelegram)

    const result = await applySessionApprovalMode(
      {
        convManager: b.agent.getConversationManager(),
        approvalSnapshot: () => b.agent.approvalSnapshot(),
        cancelWaitingApprovalForModeRaise: key => b.agent.cancelWaitingApprovalForModeRaise(key),
      },
      'user-2',
      AGENT_NAME,
      'chat-2',
      'allow_all'
    )
    expect(Object.keys(result).sort()).toEqual(
      ['approvalMode', 'channelCap', 'effectiveApprovalMode', 'modeCeiling', 'ok'].sort()
    )
    await expectCancelled(b, desktopKey, desktopCard, { live: false })
    await expectCompleted(b, queuedDesktop)
    // The missing lifecycle record and callback of a rehydrated task are not failures.
    expect(errors.mock.calls.filter(c => String(c[1]).startsWith('Mode-raise cancel'))).toEqual([])
  })
})

describe('S27: the durable resolution of a cancel fails (X18)', () => {
  // R47: the pod keeps running and a queued message runs. R62: the pod restarts
  // right after the failed write, with no other turn in between.
  const cases = [
    ['a: the turn boundary commits', 'R47: a queued message then runs'],
    ['a: the turn boundary commits', 'R62: the host restarts'],
    ['b: the turn boundary fails too', 'R47: a queued message then runs'],
    ['b: the turn boundary fails too', 'R62: the host restarts'],
  ] as const
  for (const [variant, then] of cases) {
    it(`${variant}; ${then}`, async () => {
      const p = pod()
      const card = await waitingCard(p, telegram('carol', 'gated carol'))
      const sessionKey = keyOf(card.task.sourceMessage!)
      const conv = conversationOf(p, sessionKey)
      p.faults.rejectResolution.add(card.requestId)
      if (variant.startsWith('b')) p.faults.rejectTurnBoundary.add(conv.id)
      const errors = vi.spyOn(logger, 'error')
      const cancel = vi.spyOn(p.agent, 'cancelWaitingApprovalForModeRaise')

      const reply = await admitCommand(p, command('carol', 'allow-all'))
      expect(reply).toEqual({
        success: true,
        status: 'completed',
        response: `${ALLOW_ALL_REPLY} ${MODE_RAISE_CANCELLED_TURN_RESPONSE}`,
      })
      expect(cancel).toHaveBeenCalledTimes(1)
      await expect(cancel.mock.results[0].value).resolves.toBe(true)

      // In memory the cancel completed: Idle, no pending approval, released, terminal fired.
      expect(conv.state).toBe(ConversationState.Idle)
      expect(conv.pending_approval).toBeUndefined()
      expect(isSuspended(p, sessionKey)).toBe(false)
      expect(lastTransition(p, card.task.id)).toEqual({
        status: 'cancelled',
        reason: 'user_requested',
      })
      expect(card.executor.executorState).toBe('completed')
      const logged = errors.mock.calls.map(c => String(c[1]))
      expect(logged).toContain(
        'Mode-raise cancel could not store the resolution of the waiting request'
      )
      if (variant.startsWith('b')) {
        await vi.waitFor(() =>
          expect(errors.mock.calls.map(c => String(c[1]))).toContain(
            'Turn-boundary write of a mode-raise cancel failed'
          )
        )
      }
      const resolution = persistsOf(p, conv.id, 'persistApprovalResolved')
      expect(resolution).toHaveLength(1)
      expect(resolution[0].settled).toBe('rejected')

      if (then.startsWith('R47')) {
        // A queued message of the session then starts its turn and completes.
        const next = send(p, telegram('carol', 'after the failed cancel'))
        await expectCompleted(p, next)
        return
      }
      await vi.waitFor(() =>
        expect(persistsOf(p, conv.id, 'persistTurnCancel')[0]?.settled).toBeDefined()
      )
      await stopPod(p)

      const sessions = readDb<{ state: string }>('SELECT state FROM sessions WHERE id = ?', conv.id)
      const pendingRows = readDb<{ request_id: string }>(
        'SELECT request_id FROM pending_approvals WHERE request_id = ?',
        card.requestId
      )
      const b = pod()
      await b.agent.bootstrap()
      const afterBoot = readDb<{ request_id: string }>(
        'SELECT request_id FROM pending_approvals WHERE request_id = ?',
        card.requestId
      )
      // Witness: the boot read the store (the session row and the pending row were there).
      expect(sessions).toHaveLength(1)
      if (variant.startsWith('a')) {
        expect(sessions).toEqual([{ state: 'idle' }])
        expect(pendingRows).toHaveLength(1)
        expect(afterBoot).toEqual([])
        expect(b.agent.getPendingApprovals()).toEqual([])
        expect(isSuspended(b, sessionKey)).toBe(false)
      } else {
        expect(sessions).toEqual([{ state: 'awaiting_approval' }])
        expect(pendingRows).toHaveLength(1)
        expect(b.agent.getPendingApprovals().map(x => x.requestId)).toEqual([card.requestId])
        expect(isSuspended(b, sessionKey)).toBe(true)
      }
    })
  }
})

/** A promise the test resolves by hand. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}

describe('S34: a new turn starts while the cancel of a /bg task awaits its resolution (X18, R71)', () => {
  it('the cancelled turn and the new turn have distinct numbers and the row ends active for the new turn', async () => {
    const p = pod()
    const bgMsg = telegram('dora', 'gated dora background')
    const card = await waitingCard(p, bgMsg, `bg-${counter}`)
    const sessionKey = keyOf(bgMsg)
    const conv = conversationOf(p, sessionKey)
    // The new turn is not locked out by the /bg task: it queues under the conversation key.
    const heldResolution = deferred()
    p.holdResolution = async result => {
      await heldResolution.promise
      return result
    }
    const heldLlm = deferred()
    p.holds.set('new turn dora', heldLlm.promise)

    const commandDone = admitCommand(p, command('dora', 'allow-all'))
    await vi.waitFor(() =>
      expect(persistsOf(p, conv.id, 'persistApprovalResolved')).toHaveLength(1)
    )
    const newTurn = send(p, telegram('dora', 'new turn dora'))
    // While the resolution is held, the new message starts its turn.
    await vi.waitFor(() => expect(persistsOf(p, conv.id, 'persistTurnStart').length).toBe(2))
    expect(p.started).toContain(newTurn.id)
    expect(persistsOf(p, conv.id, 'persistApprovalResolved')[0].settled).toBeUndefined()

    heldResolution.release()
    expect(await commandDone).toMatchObject({ success: true })
    expect(lastTransition(p, card.task.id)).toEqual({
      status: 'cancelled',
      reason: 'user_requested',
    })
    // The new turn's start write was recorded after the two cancel writes.
    const cancelWrite = persistsOf(p, conv.id, 'persistTurnCancel')
    const resolution = persistsOf(p, conv.id, 'persistApprovalResolved')
    const starts = persistsOf(p, conv.id, 'persistTurnStart')
    expect(cancelWrite).toHaveLength(1)
    expect(starts[1].seq).toBeGreaterThan(cancelWrite[0].seq)
    expect(starts[1].seq).toBeGreaterThan(resolution[0].seq)
    await vi.waitFor(() => expect(cancelWrite[0].settled).toBe('resolved'))
    await vi.waitFor(() => expect(resolution[0].settled).toBe('resolved'))
    await vi.waitFor(() => expect(starts[1].settled).toBe('resolved'))

    // At rest, with the new turn still in its LLM call: the row is active for the new task.
    const row = readDb<{ state: string; active_task_id: string | null }>(
      'SELECT state, active_task_id FROM sessions WHERE id = ?',
      conv.id
    )
    expect(row).toEqual([{ state: 'processing', active_task_id: newTurn.id }])
    const cancelRows = readDb<{ turn_number: number }>(
      'SELECT turn_number FROM messages WHERE session_id = ? AND content = ?',
      conv.id,
      CANCEL_LITERAL
    )
    expect(cancelRows).toHaveLength(1)
    const newUserRows = readDb<{ turn_number: number }>(
      "SELECT turn_number FROM messages WHERE session_id = ? AND role = 'user' AND content LIKE ?",
      conv.id,
      '%new turn dora'
    )
    expect(newUserRows).toHaveLength(1)
    expect(newUserRows[0].turn_number).not.toBe(cancelRows[0].turn_number)

    heldLlm.release()
    await expectCompleted(p, newTurn)
    await vi.waitFor(() =>
      expect(
        readDb<{ turn_number: number }>(
          "SELECT turn_number FROM messages WHERE session_id = ? AND role = 'assistant' AND content = ?",
          conv.id,
          'done: new turn dora'
        )
      ).toEqual([{ turn_number: newUserRows[0].turn_number }])
    )
  })
})

/** The card still waits: listed, mapped, its executor waiting and its session locked. */
function expectStillWaits(p: Pod, card: { task: Task; requestId: string }): void {
  expect(p.agent.getPendingApprovals().map(a => a.requestId)).toContain(card.requestId)
  expect(approvalMapOf(p).has(card.requestId)).toBe(true)
  expect(executorOf(p, card.task.id)?.executorState).toBe('waiting_approval')
  expect(isSuspended(p, keyOf(card.task.sourceMessage!))).toBe(true)
}

/**
 * The witness of every row that cancels nothing: the approval that follows
 * succeeds and the card's tool runs once more. `live` tasks also end completed.
 */
async function approveAndExpectRan(
  p: Pod,
  card: { task: Task; requestId: string },
  runs: () => number,
  opts: { live: boolean } = { live: true }
): Promise<void> {
  const before = runs()
  const msg = card.task.sourceMessage!
  expect(
    await p.agent.handleApproval(msg.sender, card.requestId, false, msg.channelType, msg.channelId)
  ).toMatchObject({ success: true })
  await vi.waitFor(() => expect(runs()).toBe(before + 1))
  await vi.waitFor(() => expect(executorOf(p, card.task.id)).toBeUndefined())
  if (opts.live) {
    await vi.waitFor(() => expect(lastTransition(p, card.task.id).status).toBe('completed'))
  }
  expect(runs()).toBe(before + 1)
}

function scopeOf(p: Pod, card: { task: Task }): string | undefined {
  return executorOf(p, card.task.id)?.pendingApproval?.authorization_scope
}

function routeDeps(p: Pod) {
  return {
    convManager: p.agent.getConversationManager(),
    approvalSnapshot: () => p.agent.approvalSnapshot(),
    cancelWaitingApprovalForModeRaise: (key: string) =>
      p.agent.cancelWaitingApprovalForModeRaise(key),
  }
}

describe('S32: the cancel throws in its lookup (X18, R65, R66)', () => {
  it('the command answers the usual mode reply and logs the error', async () => {
    const p = pod()
    const card = await waitingCard(p, telegram('erin', 'gated erin'))
    const conv = conversationOf(p, keyOf(card.task.sourceMessage!))
    const lookup = vi
      .spyOn(
        p.agent as unknown as { findWaitingApprovalForSession: () => never },
        'findWaitingApprovalForSession'
      )
      .mockImplementation(() => {
        throw new Error('lookup failed')
      })
    const errors = vi.spyOn(logger, 'error')

    const reply = await admitCommand(p, command('erin', 'allow-all'))
    expect(reply).toEqual({
      success: true,
      status: 'completed',
      response: ALLOW_ALL_REPLY,
    })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(errors.mock.calls.map(c => String(c[1]))).toContain(
      'Mode-raise cancel of the waiting request failed'
    )
    // Witness: the stored mode was written.
    const writes = persistsOf(p, conv.id, 'persistApprovalMode')
    expect(writes.map(w => w.args)).toEqual([['allow_all']])
    expect(writes[0].settled).toBe('resolved')
    expectStillWaits(p, card)
  })

  it('the route returns the fields of R and logs the error', async () => {
    const p = pod()
    const card = await waitingCard(p, rpc('user-4', 'chat-4', 'gated desk four'))
    const conv = conversationOf(p, keyOf(card.task.sourceMessage!))
    const lookup = vi
      .spyOn(
        p.agent as unknown as { findWaitingApprovalForSession: () => never },
        'findWaitingApprovalForSession'
      )
      .mockImplementation(() => {
        throw new Error('lookup failed')
      })
    const errors = vi.spyOn(logger, 'error')

    const result = await applySessionApprovalMode(
      routeDeps(p),
      'user-4',
      AGENT_NAME,
      'chat-4',
      'allow_all'
    )
    expect(result).toEqual({
      ok: true,
      approvalMode: 'allow_all',
      modeCeiling: 'allow_all',
      channelCap: 'allow_all',
      effectiveApprovalMode: 'allow_all',
    })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(errors.mock.calls.map(c => String(c[1]))).toContain(
      'Mode-raise cancel of the waiting request failed'
    )
    const writes = persistsOf(p, conv.id, 'persistApprovalMode')
    expect(writes.map(w => w.args)).toEqual([['allow_all']])
    expectStillWaits(p, card)
  })
})

/** A cron scheduler double: the cron card's tool is `createJob`. */
function cronScheduler() {
  return {
    createJob: vi.fn((name: string, schedule: string, task: string) => ({
      id: `job-${name.replace(/\W+/g, '-')}`,
      name,
      schedule,
      task,
      enabled: true,
    })),
  }
}

/** An MCP manager double whose one tool first asks the user to connect its server. */
function mcpManager() {
  return {
    getAllTools: () => [
      {
        name: MCP_TOOL,
        description: 'List the boards',
        inputSchema: { type: 'object' },
        serverName: 'monday-server',
      },
    ],
    callTool: vi
      .fn()
      .mockResolvedValueOnce({
        toolName: MCP_TOOL,
        result: 'MCP server monday-server auth failed (401)',
        isError: true,
        connectRequired: { mcpServerName: 'monday-server' },
      })
      .mockResolvedValue({ toolName: MCP_TOOL, result: 'boards: A, B', isError: false }),
  }
}

/** The capped and not-eligible rows of S24. */
interface S24Row {
  name: string
  config?: ApprovalConfig
  /** Runs before the card: stores a mode, changes the config, sets a double. */
  before?: (p: Pod) => Promise<void>
  /** The first word of the card message. */
  text: string
  /** Runs after the card waits and before the raise (the connect card is the second card). */
  card?: (
    p: Pod,
    first: { task: Task; requestId: string; executor: TaskExecutor; turn: Turn }
  ) => Promise<{ task: Task; requestId: string }>
  scope: string
  raise: Array<'manual' | 'auto' | 'allow-all'>
  /** The effective mode named by the last reply. */
  effective: ApprovalMode
  /** The number of times the card's tool ran so far. */
  runs: (p: Pod, text: string) => number
  /** The mode write is refused before the store. */
  refused?: boolean
}

const cronRuns = (p: Pod) =>
  (p as unknown as { cron: ReturnType<typeof cronScheduler> }).cron.createJob.mock.calls.length
const mcpRuns = (p: Pod) =>
  (p as unknown as { mcp: ReturnType<typeof mcpManager> }).mcp.callTool.mock.calls.length
const httpRuns = (_p: Pod, text: string) => toolRunsFor(text)

function designated(): ApprovalConfig {
  return policy('allow_all', {
    defaultPolicy: 'designated_approvers',
    channels: {
      telegram: { enabled: true, allowModeChange: true, approvers: ['zed'] },
      slack: { enabled: true, allowModeChange: true },
    },
  })
}

const S24_ROWS: S24Row[] = [
  {
    name: 'the ceiling caps the effective mode at auto',
    config: policy('auto'),
    text: 'gated',
    scope: 'turn_tools',
    raise: ['allow-all'],
    effective: 'auto',
    runs: httpRuns,
  },
  {
    name: 'the approver policy caps the session (allow_all stored before the policy changed)',
    before: async p => {
      expect(await admitCommand(p, command('alice', 'allow-all'))).toMatchObject({ success: true })
      p.agent.setApprovalConfig(designated(), designated())
    },
    text: 'gated',
    scope: 'turn_tools',
    raise: ['allow-all'],
    effective: 'manual',
    runs: httpRuns,
  },
  {
    name: 'the channel switch is off',
    config: policy('allow_all', {
      channels: { telegram: { enabled: true, allowModeChange: false } },
    }),
    text: 'gated',
    scope: 'turn_tools',
    raise: ['allow-all'],
    effective: 'manual',
    runs: httpRuns,
  },
  {
    name: 'the approver policy refuses the raise',
    config: designated(),
    text: 'gated',
    scope: 'turn_tools',
    raise: ['allow-all'],
    effective: 'manual',
    runs: httpRuns,
    refused: true,
  },
  {
    name: 'a raise to auto',
    text: 'gated',
    scope: 'turn_tools',
    raise: ['auto'],
    effective: 'auto',
    runs: httpRuns,
  },
  {
    name: 'a lowering (auto, then manual)',
    text: 'gated',
    scope: 'turn_tools',
    raise: ['auto', 'manual'],
    effective: 'manual',
    runs: httpRuns,
  },
  {
    // A re-ask after a denial in the chat: allow_all still shows its card.
    name: 'an exact_invocation card (a re-ask after a denial)',
    text: 'gated',
    card: async (p, first) => {
      const msg = first.task.sourceMessage!
      expect(
        await p.agent.handleDenial(msg.sender, first.requestId, msg.channelType, msg.channelId)
      ).toMatchObject({ success: true })
      await vi.waitFor(() => expect(lastTransition(p, first.task.id).status).toBe('completed'))
      const again = await waitingCard(p, telegram(msg.sender, `${msg.content} again`))
      expect(executorOf(p, again.task.id)?.pendingApproval?.reask).toBe('denied')
      return again
    },
    scope: 'exact_invocation',
    raise: ['allow-all'],
    effective: 'allow_all',
    runs: httpRuns,
  },
  {
    name: 'a cron card',
    before: async p => {
      const cron = cronScheduler()
      Object.assign(p, { cron })
      p.agent.setCronScheduler(cron as never)
    },
    text: 'cron',
    scope: 'turn_tools',
    raise: ['allow-all'],
    effective: 'allow_all',
    runs: p => cronRuns(p),
  },
  {
    name: 'a connect_required card',
    before: async p => {
      const mcp = mcpManager()
      Object.assign(p, { mcp })
      p.agent.setMcpManager(mcp as never)
    },
    text: 'mcp',
    card: async (p, first) => {
      // The first card is the MCP tool's own; its approval meets the 401 and
      // the task waits again on a connect card.
      const msg = first.task.sourceMessage!
      expect(
        await p.agent.handleApproval(
          msg.sender,
          first.requestId,
          false,
          msg.channelType,
          msg.channelId
        )
      ).toMatchObject({ success: true })
      await vi.waitFor(() =>
        expect(executorOf(p, first.task.id)?.pendingApproval?.reason).toBe('connect_required')
      )
      expect(mcpRuns(p)).toBe(1)
      const requestId = executorOf(p, first.task.id)!.pendingApproval!.request_id
      await vi.waitFor(() =>
        expect(p.agent.getPendingApprovals().map(a => a.requestId)).toContain(requestId)
      )
      return { task: first.task, requestId }
    },
    scope: 'exact_invocation',
    raise: ['allow-all'],
    effective: 'allow_all',
    runs: p => mcpRuns(p),
  },
]

describe('S24: a raise that does not reach an eligible card cancels nothing (X18, R43 to R45)', () => {
  for (const row of S24_ROWS) {
    it(row.name, async () => {
      const p = pod(row.config ? { config: row.config } : {})
      if (row.before) await row.before(p)
      const text = `${row.text} alice ${S24_ROWS.indexOf(row)}`
      const first = await waitingCard(p, telegram('alice', text))
      const card = row.card ? await row.card(p, first) : first
      // Setup witness: the card has the scope the row is about.
      expect(scopeOf(p, card)).toBe(row.scope)
      const conv = conversationOf(p, keyOf(card.task.sourceMessage!))
      const modeWritesBefore = persistsOf(p, conv.id, 'persistApprovalMode').length
      const cancel = vi.spyOn(p.agent, 'cancelWaitingApprovalForModeRaise')

      let reply: MessageResponse | undefined
      for (const mode of row.raise) reply = await admitCommand(p, command('alice', mode))
      expect(reply).toMatchObject({ success: true, status: 'completed' })
      expect(reply!.response).toContain(`Effective mode is ${row.effective}.`)
      expect(reply!.response).not.toContain(MODE_RAISE_CANCELLED_TURN_RESPONSE)
      const modeWrites = persistsOf(p, conv.id, 'persistApprovalMode').length - modeWritesBefore
      expect(modeWrites).toBe(row.refused ? 0 : row.raise.length)
      if (row.effective === 'allow_all') {
        // The cancel ran and found nothing it may cancel.
        expect(cancel).toHaveBeenCalledTimes(1)
        await expect(cancel.mock.results[0].value).resolves.toBe(false)
      }

      expectStillWaits(p, card)
      await approveAndExpectRan(p, card, () => row.runs(p, card.task.sourceMessage!.content))
    })
  }

  it('the Desktop route under a ceiling of auto', async () => {
    const p = pod({ config: policy('auto') })
    const text = 'gated desk five'
    const card = await waitingCard(p, rpc('user-5', 'chat-5', text))
    expect(scopeOf(p, card)).toBe('turn_tools')
    const result = await applySessionApprovalMode(
      routeDeps(p),
      'user-5',
      AGENT_NAME,
      'chat-5',
      'allow_all'
    )
    expect(result).toMatchObject({
      ok: true,
      approvalMode: 'allow_all',
      effectiveApprovalMode: 'auto',
    })
    expectStillWaits(p, card)
    await approveAndExpectRan(p, card, () => toolRunsFor(text))
  })

  it('no waiting request: the cancel finds nothing and a later gated message runs under allow_all', async () => {
    const p = pod()
    const cancel = vi.spyOn(p.agent, 'cancelWaitingApprovalForModeRaise')
    const reply = await admitCommand(p, command('alice', 'allow-all'))
    expect(reply).toEqual({
      success: true,
      status: 'completed',
      response: ALLOW_ALL_REPLY,
    })
    expect(cancel).toHaveBeenCalledTimes(1)
    await expect(cancel.mock.results[0].value).resolves.toBe(false)
    const later = send(p, telegram('alice', 'gated alice later'))
    await vi.waitFor(() => expect(lastTransition(p, later.id).status).toBe('completed'))
    expect(toolRunsFor('gated alice later')).toBe(1)
    expect(p.agent.getPendingApprovals()).toEqual([])
  })
})

describe('S25: a mode that becomes allow_all without a raise by the user cancels nothing (X18, R46)', () => {
  it('a config change that makes the effective mode allow_all', async () => {
    const p = pod({ config: policy('manual') })
    expect(await admitCommand(p, command('fred', 'allow-all'))).toMatchObject({
      response: 'Approval mode is allow_all. Effective mode is manual.',
    })
    const text = 'gated fred'
    const card = await waitingCard(p, telegram('fred', text))
    const conv = conversationOf(p, keyOf(card.task.sourceMessage!))
    const cancel = vi.spyOn(p.agent, 'cancelWaitingApprovalForModeRaise')

    p.agent.setApprovalConfig(policy(), policy())
    // Witness: the sweep raised the session's effective mode.
    expect(conv.last_effective_approval_mode).toBe('allow_all')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(cancel).not.toHaveBeenCalled()
    expectStillWaits(p, card)
    await approveAndExpectRan(p, card, () => toolRunsFor(text))
  })

  it('a boot with an allow_all session and an eligible card', async () => {
    const a = pod({ config: policy('manual') })
    await admitCommand(a, command('gwen', 'allow-all'))
    const text = 'gated gwen'
    const first = await waitingCard(a, telegram('gwen', text))
    expect(scopeOf(a, first)).toBe('turn_tools')
    await stopPod(a)

    const b = pod()
    const cancel = vi.spyOn(b.agent, 'cancelWaitingApprovalForModeRaise')
    await b.agent.bootstrap()
    const pending = b.agent.getPendingApprovals()
    expect(pending.map(x => x.requestId)).toEqual([first.requestId])
    const task = executorOf(b, approvalMapOf(b).get(first.requestId)!.taskId)!.sourceTask
    const conv = conversationOf(b, keyOf(task.sourceMessage!))
    // Witness: the booted session stored allow_all, and this pod's config caps nothing.
    expect(conv.approval_mode).toBe('allow_all')
    expect(b.agent.approvalSnapshot().effective?.modeCeiling).toBe('allow_all')
    expect(cancel).not.toHaveBeenCalled()
    const card = { task, requestId: first.requestId }
    expectStillWaits(b, card)
    await approveAndExpectRan(b, card, () => toolRunsFor(text), { live: false })
  })

  it('a first message that carries allow_all, on a session that has a card', async () => {
    const p = pod()
    const queued: Task[] = []
    p.dispatch = msg => {
      queued.push(send(p, msg))
      return { success: true, status: 'pending' }
    }
    const text = 'gated desk six'
    const card = await waitingCard(p, rpc('user-6', 'chat-6', text))
    const conv = conversationOf(p, keyOf(card.task.sourceMessage!))
    const cancel = vi.spyOn(p.agent, 'cancelWaitingApprovalForModeRaise')

    const carried = {
      ...rpc('user-6', 'chat-6', 'second desk six'),
      approvalMode: 'allow_all' as const,
    }
    expect(await p.admission(carried)).toMatchObject({ success: true })
    // Witness: the message was dispatched; it waits behind the card.
    expect(queued).toHaveLength(1)
    await expectQueuedNotStarted(p, queued[0])
    expect(cancel).not.toHaveBeenCalled()
    expect(persistsOf(p, conv.id, 'persistApprovalMode')).toEqual([])
    expectStillWaits(p, card)
    await approveAndExpectRan(p, card, () => toolRunsFor(text))
    await expectCompleted(p, queued[0])
  })
})

// ---------------------------------------------------------------------------
// S26: model test. fast-check drives sequences of the C2 events on two
// sessions (a Telegram chat raised by the command, a Desktop chat raised by
// the route); `fc.scheduler()` orders the durable writes of the mode, of the
// decisions and of the cancel, so commands land while writes are in flight.
// The SQLite worker commits only when a Commit command lets it, in the order
// the writes were posted. A Restart is a crash: what the worker has not
// committed is lost, and the new pod boots from the database file alone.
// The invariants are checked at rest, with no promise pending.
// ---------------------------------------------------------------------------

/** Holds the SQLite worker's messages until released, in posting order. */
export interface WorkerGate {
  /** While open, a message goes straight to the worker (boot). */
  open: boolean
  /** Set by a crash: messages are never processed or answered. */
  dead: boolean
  held: WorkerMessage[]
  /** Hands the `n` oldest held messages to the worker; returns how many. */
  release: (n: number) => number
}

/**
 * A store handle over the in-process worker whose commits the model controls.
 * The timeouts are far above a run, so a write held by the model never times
 * out; a crashed pod's writes are never answered.
 */
function crashableHandle(): { handle: StoreHandle; gate: WorkerGate } {
  const worker = createInProcessWorker(dbPath)
  const post = worker.worker.postMessage.bind(worker.worker)
  const gate: WorkerGate = {
    open: true,
    dead: false,
    held: [],
    release: n => {
      let released = 0
      while (released < n && gate.held.length > 0) {
        post(gate.held.shift()!)
        released += 1
      }
      return released
    },
  }
  worker.worker.postMessage = (msg: WorkerMessage) => {
    if (gate.dead) return
    if (gate.open && gate.held.length === 0) {
      post(msg)
      return
    }
    gate.held.push(msg)
  }
  const persistQueue = new PersistQueue(worker.worker, {
    syncTimeoutMs: 600_000,
    asyncTimeoutMs: 600_000,
    stallTimeoutMs: 600_000,
  })
  const store = new SqliteConversationStore(persistQueue, { cacheSize: 16 })
  // A clean stop (end of a run, or the test's cleanup): every held message,
  // and the queue's own shutdown message, reaches the worker.
  const shutdown = () => {
    gate.open = true
    gate.release(gate.held.length)
    return persistQueue.close()
  }
  return { handle: { store, persistQueue, worker, shutdown }, gate }
}

/** A promise that never settles when its pod crashed first: the killed process never resumes. */
function frozenIfDead<T>(p: Pod, promise: Promise<T>): Promise<T> {
  const never = new Promise<T>(() => undefined)
  return promise.then(
    value => (p.dead ? never : value),
    err => (p.dead ? never : Promise.reject(err))
  )
}

type ModelSession = 'tg' | 'desk'
type ModelMode = 'manual' | 'auto' | 'allow_all'

interface ModelReal {
  p: Pod
  s: fc.Scheduler
  tag: string
  persists: PersistRecord[]
  /** Every call of the X18 entry point: what was pending and eligible, and its answer. */
  cancels: Array<{ requestId?: string; eligible: boolean; result: boolean }>
  /** Mode writes that answered an effective allow_all. */
  allowAllWrites: number
  inflight: Array<{ promise: Promise<unknown>; done: boolean }>
  /** Each timeout the model fired, with the global sequence number at the call and its pod. */
  timeouts: Array<{ requestId: string; seq: number; pod: number }>
  tasks: Task[]
  messages: number
  config: ApprovalConfig
  stats: ModelStats
  /**
   * Pending rows a boot deleted, by request id, with whether the committed
   * session row was still awaiting that row's task when the pod booted.
   */
  bootDeleted: Map<string, boolean>
}

/** Witnesses across all runs that the invariants were exercised, not vacuous. */
interface ModelStats {
  maxHeld: number
  eligibleCancels: number
  /** Turn starts checked against a cancel resolution's settling. */
  startsAfterCancel: number
  /** Requests decided by a user after a restart rehydrated them. */
  rehydratedDecided: number
  /** Lock checks skipped for the pre-existing timeout double release (out of scope). */
  timeoutRaceSkips: number
  /** Cancel-ordering checks skipped for the same pre-existing timeout double release. */
  timeoutRaceStartSkips: number
  restarts: number
  /** Restarts with at least one persist call the worker had not committed. */
  crashesWithUncommitted: number
  /** Persist calls lost that way. */
  lostWrites: number
  /** Approvals committed by the live pod whose tool ran once. */
  approvalsRun: number
  /** Approvals committed by a pod that crashed before the tool ran. */
  approvedLostToCrash: number
  /**
   * Requests resolved by R62: the cancel's turn boundary committed, its
   * resolution was lost, and the next boot deleted the pending row.
   */
  bootDeletedAfterCancel: number
}

/** The reference model: what the commands did, nothing predicted. */
type ModelState = Record<string, never>

function sessionMessage(session: ModelSession, content: string): IncomingMessage {
  return session === 'tg' ? telegram('ann', content) : rpc('user-9', 'chat-9', content)
}

function sessionKeyOf(session: ModelSession): string {
  return keyOf(sessionMessage(session, 'key'))
}

/** The request the session waits on now: the same lookup a decision makes. */
function pendingOf(
  p: Pod,
  session: ModelSession
): { requestId: string; executor: TaskExecutor } | undefined {
  const key = sessionKeyOf(session)
  for (const [requestId, entry] of approvalMapOf(p)) {
    const executor = executorOf(p, entry.taskId)
    if (executor?.sessionKey === key && executor.executorState === 'waiting_approval') {
      return { requestId, executor }
    }
  }
  return undefined
}

/** A pod whose durable resolutions and mode writes go through the scheduler. */
function modelPod(
  r: Pick<ModelReal, 's' | 'persists' | 'cancels' | 'config'>,
  generation: number
): Pod {
  const { handle, gate } = crashableHandle()
  const p = pod({ config: r.config, persists: r.persists, handle, generation })
  p.gate = gate
  // The scheduler releases a token, not the write: a write the worker has not
  // committed, or that a crash lost, must not block the scheduler. The caller
  // resumes once both the token is released and the write is committed.
  const hold = (result: Promise<void>, label: string) =>
    frozenIfDead(
      p,
      r.s.schedule(Promise.resolve(), label).then(() => result)
    )
  p.holdResolution = result => hold(result, 'persistApprovalResolved')
  p.holdModeWrite = result => hold(result, 'persistApprovalMode')
  const original = p.agent.cancelWaitingApprovalForModeRaise.bind(p.agent)
  p.agent.cancelWaitingApprovalForModeRaise = async (key: string) => {
    // The reference model's eligibility, read from the card the user sees.
    const session: ModelSession = key === sessionKeyOf('tg') ? 'tg' : 'desk'
    const pending = pendingOf(p, session)
    const approval = pending?.executor.pendingApproval
    const eligible =
      approval !== undefined &&
      approval.authorization_scope === 'turn_tools' &&
      approval.tool_name === 'http_request' &&
      approval.reason === undefined
    const result = await original(key)
    r.cancels.push({ requestId: pending?.requestId, eligible, result })
    return result
  }
  return p
}

function track(r: ModelReal, promise: Promise<unknown>): void {
  // A rejection is a failure of the run, checked at rest.
  const entry = { promise, done: false }
  const mark = () => {
    entry.done = true
  }
  promise.then(mark, mark)
  r.inflight.push(entry)
  r.stats.maxHeld = Math.max(r.stats.maxHeld, r.s.count())
}

async function pause(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 2))
}

/** Reads the database file on its own connection: only what SQLite committed. */
function readCommitted<T>(read: (db: Database.Database) => T): T {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

class MessageCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  constructor(readonly session: ModelSession) {}
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    r.messages += 1
    // The `n<k>x` mark keeps one message's URL from being a prefix of another's.
    const text = `gated ${r.tag} ${this.session} n${r.messages}x`
    r.tasks.push(send(r.p, sessionMessage(this.session, text)))
    await pause()
  }
  toString = () => `Message(${this.session})`
}

class DecideCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  constructor(
    readonly session: ModelSession,
    readonly decision: 'approve' | 'deny' | 'timeout'
  ) {}
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    const pending = pendingOf(r.p, this.session)
    if (pending) {
      const msg = pending.executor.sourceTask.sourceMessage!
      if (!r.tasks.some(task => task.id === pending.executor.sourceTask.id)) {
        r.stats.rehydratedDecided += 1
      }
      if (this.decision === 'approve') {
        track(
          r,
          r.p.agent.handleApproval(
            msg.sender,
            pending.requestId,
            false,
            msg.channelType,
            msg.channelId
          )
        )
      } else if (this.decision === 'deny') {
        track(
          r,
          r.p.agent.handleDenial(msg.sender, pending.requestId, msg.channelType, msg.channelId)
        )
      } else {
        r.timeouts.push({ requestId: pending.requestId, seq: ++seq, pod: r.p.generation })
        ;(
          r.p.agent as unknown as { handleApprovalTimeout: (id: string) => void }
        ).handleApprovalTimeout(pending.requestId)
      }
    }
    await pause()
  }
  toString = () => `${this.decision}(${this.session})`
}

class ModeCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  constructor(
    readonly session: ModelSession,
    readonly mode: ModelMode
  ) {}
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    if (this.session === 'tg') {
      const commandMode = this.mode === 'allow_all' ? 'allow-all' : this.mode
      track(
        r,
        admitCommand(r.p, command('ann', commandMode)).then(reply => {
          if (reply.response?.includes('Effective mode is allow_all.')) r.allowAllWrites += 1
        })
      )
    } else {
      track(
        r,
        applySessionApprovalMode(routeDeps(r.p), 'user-9', AGENT_NAME, 'chat-9', this.mode).then(
          result => {
            if (result.ok && result.effectiveApprovalMode === 'allow_all') r.allowAllWrites += 1
          }
        )
      )
    }
    await pause()
  }
  toString = () => `Mode(${this.session}, ${this.mode})`
}

class ConfigCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  constructor(readonly ceiling: ModelMode) {}
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    r.config = policy(this.ceiling)
    r.p.agent.setApprovalConfig(r.config, r.config)
    await pause()
  }
  toString = () => `Config(${this.ceiling})`
}

class StepCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    if (r.s.count() > 0) await r.s.waitNext(1)
    await pause()
  }
  toString = () => 'Step'
}

/** Lets the SQLite worker commit the oldest held writes. */
class CommitCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  constructor(readonly count: number) {}
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    r.p.gate!.release(this.count)
    await pause()
  }
  toString = () => `Commit(${this.count})`
}

/**
 * A crash: no held or queued write is flushed or awaited. What the worker has
 * not committed is lost, the old pod never resumes, and the new pod boots from
 * the database file.
 */
class RestartCommand implements fc.AsyncCommand<ModelState, ModelReal> {
  check = () => true
  async run(_m: ModelState, r: ModelReal): Promise<void> {
    const old = r.p
    const lost = r.persists.filter(x => x.pod === old.generation && !x.committed).length
    r.stats.restarts += 1
    r.stats.lostWrites += lost
    if (lost > 0) r.stats.crashesWithUncommitted += 1
    old.dead = true
    old.gate!.dead = true
    old.gate!.held.length = 0
    old.handle.worker.db.close()
    handles.splice(handles.indexOf(old.handle), 1)
    // The old pod's operations never finish; they are not part of the new pod's rest.
    r.inflight = r.inflight.filter(entry => entry.done)
    r.tasks = []
    // What the boot sees: each pending row with its committed session row.
    const before = readCommitted(db =>
      db
        .prepare(
          `SELECT p.request_id, p.task_id, s.state, s.active_task_id
             FROM pending_approvals p LEFT JOIN sessions s ON s.id = p.session_id`
        )
        .all()
    ) as Array<{
      request_id: string
      task_id: string
      state: string | null
      active_task_id: string | null
    }>
    r.p = modelPod(r, old.generation + 1)
    await r.p.agent.bootstrap()
    r.p.gate!.open = false
    const after = new Set(
      (
        readCommitted(db => db.prepare('SELECT request_id FROM pending_approvals').all()) as Array<{
          request_id: string
        }>
      ).map(row => row.request_id)
    )
    for (const row of before) {
      if (after.has(row.request_id)) continue
      r.bootDeleted.set(
        row.request_id,
        row.state === 'awaiting_approval' && row.active_task_id === row.task_id
      )
    }
  }
  toString = () => 'Restart'
}

/** Releases every held write and commit until nothing is pending and every task has stopped moving. */
async function toRest(r: ModelReal): Promise<void> {
  let quietChecks = 0
  for (let i = 0; i < 500; i++) {
    const gate = r.p.gate!
    if (r.s.count() > 0 || gate.held.length > 0) {
      gate.release(gate.held.length)
      if (r.s.count() > 0) await r.s.waitNext(r.s.count())
      else await pause()
      quietChecks = 0
      continue
    }
    await new Promise(resolve => setTimeout(resolve, 5))
    const settled =
      r.inflight.every(entry => entry.done) &&
      r.persists.every(record => record.pod !== r.p.generation || record.settled !== undefined) &&
      r.tasks.every(task => {
        const status = lastTransition(r.p, task.id).status
        if (status === 'completed' || status === 'cancelled' || status === 'failed') return true
        if (executorOf(r.p, task.id)?.executorState === 'waiting_approval') return true
        return status === 'pending' && isSuspended(r.p, keyOf(task.sourceMessage!))
      })
    quietChecks = settled && r.s.count() === 0 ? quietChecks + 1 : 0
    if (quietChecks >= 3) return
  }
  throw new Error('the system did not come to rest')
}

/**
 * Excluded by owner decision; a pre-existing defect at the reviewed head
 * b892ef4d98, tracked in a follow-up issue on the session-lock lifecycle. The
 * timeout path releases the session when it fires (`stateMachine.ts:1169`, in
 * `handleApprovalTimeout`) and again on completion (`stateMachine.ts:1673`, in
 * `onComplete`), and the lock is an owner-less Set
 * (`session/sessionProcessor.ts:46`). When the next task of the session
 * suspends between the two releases, the second one drops that task's lock.
 * The window: on the live pod, a task of the session suspended after a timeout
 * fired and before the timed-out request's resolution settled. Inside it, the
 * lock check of that session is skipped, and so is the cancel-ordering check
 * of a cancelled request suspended in it for a turn that started after the
 * late release; each skip is counted. A crashed pod's timeouts are not paired:
 * its in-memory lock died with it.
 */
function lateTimeoutWindows(
  r: ModelReal,
  conversationId: string | undefined
): Array<{ suspend: PersistRecord; lateRelease: number }> {
  const windows: Array<{ suspend: PersistRecord; lateRelease: number }> = []
  for (const timeout of r.timeouts) {
    if (timeout.pod !== r.p.generation) continue
    const resolution = r.persists.find(
      x =>
        x.method === 'persistApprovalResolved' &&
        x.args[0] === timeout.requestId &&
        x.pod === timeout.pod
    )
    if (!resolution || resolution.conversationId !== conversationId) continue
    for (const suspend of r.persists) {
      if (
        suspend.method === 'persistSuspend' &&
        suspend.conversationId === conversationId &&
        suspend.seq > timeout.seq &&
        suspend.seq < resolution.settledSeq!
      ) {
        windows.push({ suspend, lateRelease: resolution.settledSeq! })
      }
    }
  }
  return windows
}

function lateTimeoutRelease(r: ModelReal, session: ModelSession): boolean {
  const conversationId = r.p.agent
    .getConversationManager()
    .getSessionByKey(sessionKeyOf(session))?.id
  return lateTimeoutWindows(r, conversationId).length > 0
}

/** The invariants at rest (L5, L6, S-G, and no tool without its approval). */
async function checkAtRest(r: ModelReal): Promise<void> {
  await toRest(r)
  // Every operation the commands started ended without a rejection.
  await Promise.all(r.inflight.map(entry => entry.promise))

  // Only what the worker committed exists durably; a crash lost the rest.
  const committedResolutions = (requestId: string) =>
    r.persists.filter(
      x => x.method === 'persistApprovalResolved' && x.committed && x.args[0] === requestId
    )
  const suspends = r.persists.filter(x => x.method === 'persistSuspend' && x.committed)
  const requests = new Map<string, { url: string; suspend: PersistRecord }>()
  for (const record of suspends) {
    const approval = record.args[0] as { request_id: string; parameters: { url?: string } }
    requests.set(approval.request_id, { url: approval.parameters.url ?? '', suspend: record })
  }
  const pendingNow = new Set(r.p.agent.getPendingApprovals().map(a => a.requestId))
  for (const [requestId, { url, suspend }] of requests) {
    const resolutions = committedResolutions(requestId)
    // Exactly one of decision and cancel resolves each request; a pending one has none.
    if (pendingNow.has(requestId)) {
      expect(resolutions.length, `resolutions of ${requestId}`).toBe(0)
    } else if (resolutions.length === 0) {
      // R62 under a crash: the cancel's turn-boundary write committed, its deny
      // resolution was lost with a pod that crashed, and the next boot deleted
      // the pending row because the session was no longer awaiting its task
      // (`db/statements.ts` deleteUnrehydratablePendingApprovals, run by the
      // boot reaper in `db/worker/dispatcher.ts`).
      const lostCancel = r.persists.some(
        deny =>
          deny.method === 'persistApprovalResolved' &&
          deny.args[0] === requestId &&
          deny.args[1] === 'deny' &&
          !deny.committed &&
          deny.pod < r.p.generation &&
          r.persists.some(
            x =>
              x.method === 'persistTurnCancel' &&
              x.committed &&
              x.pod === deny.pod &&
              x.conversationId === suspend.conversationId &&
              x.seq > suspend.seq &&
              x.seq < deny.seq
          )
      )
      expect(lostCancel, `committed turn-boundary cancel, lost deny of ${requestId}`).toBe(true)
      expect(r.bootDeleted.get(requestId), `boot deletion of ${requestId}`).toBe(false)
      r.stats.bootDeletedAfterCancel += 1
    } else {
      expect(resolutions.length, `resolutions of ${requestId}`).toBe(1)
    }
    // The request's tool runs only after an approval of it, at most once. An
    // approval committed by the live pod has run it; one committed by a pod
    // that crashed may have lost the run.
    const ran = vi
      .mocked(requestPinned)
      .mock.calls.filter(call => JSON.stringify(call).includes(url)).length
    const approval = resolutions[0]?.args[1] === 'approve' ? resolutions[0] : undefined
    if (!approval) {
      expect(ran, `tool runs of ${requestId}`).toBe(0)
    } else if (approval.pod === r.p.generation) {
      expect(ran, `tool runs of ${requestId}`).toBe(1)
      r.stats.approvalsRun += 1
    } else {
      expect(ran, `tool runs of ${requestId}`).toBeLessThanOrEqual(1)
      if (ran === 0) r.stats.approvedLostToCrash += 1
    }
  }

  // A session is locked exactly while it has a waiting request.
  for (const session of ['tg', 'desk'] as const) {
    if (lateTimeoutRelease(r, session)) {
      r.stats.timeoutRaceSkips += 1
      continue
    }
    expect(isSuspended(r.p, sessionKeyOf(session)), `lock of ${session}`).toBe(
      pendingOf(r.p, session) !== undefined
    )
  }

  // Every write that answered an effective allow_all called the cancel; each
  // eligible request it found was cancelled: resolved as deny, its tool never run.
  expect(r.cancels.length).toBe(r.allowAllWrites)
  for (const cancel of r.cancels) {
    expect(cancel.result).toBe(cancel.eligible)
    if (!cancel.eligible) continue
    r.stats.eligibleCancels += 1
    expect(pendingNow.has(cancel.requestId!)).toBe(false)
    // A cancel is recorded only once its awaited resolution returned: committed.
    const [resolution] = committedResolutions(cancel.requestId!)
    expect(resolution, `resolution of cancelled ${cancel.requestId}`).toBeDefined()
    expect(resolution.args).toEqual([cancel.requestId, 'deny'])
    // The session was released after the durable resolution settled: no turn
    // of that conversation started between the resolve call and its settling.
    const starts = r.persists.filter(
      x =>
        x.method === 'persistTurnStart' &&
        x.conversationId === resolution.conversationId &&
        x.seq > resolution.seq
    )
    r.stats.startsAfterCancel += starts.length
    // The pre-existing timeout double release (lateTimeoutWindows) drops the
    // lock of a request suspended inside its window at the late release, whether
    // or not a cancel is in flight: when that request is the cancelled one, a
    // start after the late release and before the cancel settled is skipped and
    // counted. Every other start is checked.
    const lateRelease = lateTimeoutWindows(r, resolution.conversationId).find(
      w => (w.suspend.args[0] as { request_id: string }).request_id === cancel.requestId
    )?.lateRelease
    for (const start of starts) {
      if (
        lateRelease !== undefined &&
        start.seq > lateRelease &&
        start.seq < resolution.settledSeq!
      ) {
        r.stats.timeoutRaceStartSkips += 1
        continue
      }
      expect(start.seq, 'a turn started before the cancel resolution settled').toBeGreaterThan(
        resolution.settledSeq!
      )
    }
  }
}

const sessionArb = fc.constantFrom<ModelSession>('tg', 'desk')
const messageArb = sessionArb.map(session => new MessageCommand(session))
const decideArb = fc
  .tuple(sessionArb, fc.constantFrom('approve' as const, 'deny' as const, 'timeout' as const))
  .map(([session, decision]) => new DecideCommand(session, decision))
const modeArb = fc
  .tuple(sessionArb, fc.constantFrom<ModelMode>('allow_all', 'allow_all', 'auto', 'manual'))
  .map(([session, mode]) => new ModeCommand(session, mode))
const stepArb = fc.constant(new StepCommand())
// A commit of a few writes, or of everything the worker holds.
const commitArb = fc
  .oneof(fc.integer({ min: 1, max: 4 }), fc.constant(Number.MAX_SAFE_INTEGER))
  .map(count => new CommitCommand(count))
// fc.commands picks each listed arbitrary with the same weight: the repeats set
// the mix, so a run reaches cards and cancels between crashes.
const modelCommands = [
  messageArb,
  messageArb,
  decideArb,
  decideArb,
  modeArb,
  modeArb,
  fc
    .constantFrom<ModelMode>('allow_all', 'auto', 'manual')
    .map(ceiling => new ConfigCommand(ceiling)),
  stepArb,
  stepArb,
  commitArb,
  commitArb,
  commitArb,
  fc.constant(new RestartCommand()),
]

/**
 * S26 always runs with seed 99363148 (200 runs), on which every witness below,
 * a boot deletion after a lost cancel resolution included, is reached.
 * `S26_MODEL_SEED` overrides it for manual exploration or to replay a reported
 * failure; another seed may not reach every witness.
 */
const S26_SEED = Number(process.env.S26_MODEL_SEED ?? 99363148)

describe('S26: model test of decisions, cancels, restarts and held writes (X18, X21, G1 to G4)', () => {
  it('each request is resolved once, locks follow waiting requests, and a cancel releases only after its resolution', async () => {
    const stats: ModelStats = {
      maxHeld: 0,
      eligibleCancels: 0,
      startsAfterCancel: 0,
      rehydratedDecided: 0,
      timeoutRaceSkips: 0,
      timeoutRaceStartSkips: 0,
      restarts: 0,
      crashesWithUncommitted: 0,
      lostWrites: 0,
      approvalsRun: 0,
      approvedLostToCrash: 0,
      bootDeletedAfterCancel: 0,
    }
    let run = 0
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(modelCommands, { size: '+1' }),
        async (s, cmds) => {
          run += 1
          dbPath = path.join(dir, `model-${run}.db`)
          const shared = {
            s,
            persists: [] as PersistRecord[],
            cancels: [] as ModelReal['cancels'],
            config: policy(),
          }
          const first = modelPod(shared, 1)
          first.gate!.open = false
          const r: ModelReal = {
            ...shared,
            p: first,
            tag: `r${run}`,
            allowAllWrites: 0,
            inflight: [],
            timeouts: [],
            tasks: [],
            messages: 0,
            stats,
            bootDeleted: new Map(),
          }
          try {
            await fc.asyncModelRun(() => ({ model: {}, real: r }), cmds)
            await checkAtRest(r)
          } finally {
            // Nothing of the live pod stays held: a held write would keep its caller
            // pending forever and its queue from closing.
            while (s.count() > 0 || r.p.gate!.held.length > 0) {
              r.p.gate!.release(r.p.gate!.held.length)
              if (s.count() > 0) await s.waitNext(s.count())
              else await pause()
            }
            await stopPod(r.p)
          }
        }
      ),
      { numRuns: 200, seed: S26_SEED, endOnFailure: true }
    )
    // Test output, read when the model is tuned or a witness fails: how much
    // each invariant was exercised.
    console.info(`S26 model stats ${JSON.stringify(stats)}`)
    // Witnesses: at least two writes were held at once; cancels, turn starts
    // after a cancel, approvals whose tool ran, and decisions on rehydrated
    // requests all happened.
    expect(stats.maxHeld).toBeGreaterThanOrEqual(2)
    expect(stats.eligibleCancels).toBeGreaterThan(0)
    expect(stats.startsAfterCancel).toBeGreaterThan(0)
    expect(stats.approvalsRun).toBeGreaterThan(0)
    expect(stats.rehydratedDecided).toBeGreaterThan(0)
    // Crashes happened with writes the worker had not committed, and a boot
    // deleted the pending row of a cancel whose resolution a crash lost (R62).
    expect(stats.crashesWithUncommitted).toBeGreaterThan(0)
    expect(stats.bootDeletedAfterCancel).toBeGreaterThan(0)
  }, 240_000)
})
