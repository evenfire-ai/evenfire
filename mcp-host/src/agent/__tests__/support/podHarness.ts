/**
 * The pod harness of the session-lock and X18 scenario tests: a real
 * `AgentStateMachine`, `TaskLifecycle`, `MessageQueue`, `SessionProcessor`,
 * approval gate and SQLite store, with the LLM and the HTTP tool's network
 * call doubled. A recording wrapper on the store records every persist call,
 * in order, with the conversation state at call time; faults are injected
 * below the store, at the persist queue, so the store's own failure path runs.
 *
 * A test file that uses it calls `usePodHarness()` at its top level and
 * declares the `core/net/ssrf` mock (see `approvalModeRaiseCancel.test.ts`).
 * It lives outside any `*.test.ts` file so a test file can import it without
 * registering another file's suites, hooks and module mocks.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import Database from 'better-sqlite3'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../../config'
import type { ApprovalMode } from '../../../core/approval/approvalMode'
import { MODE_RAISE_CANCELLED_TURN_RESPONSE } from '../../../core/conversation/conversation'
import {
  type StoreHandle,
  createInProcessWorker,
  makeSqliteStore,
} from '../../../core/conversation/persistence/__tests__/testHelpers'
import { PersistQueue } from '../../../core/conversation/persistence/persistQueue'
import { SqliteColdStartLoader } from '../../../core/conversation/persistence/sqliteColdStartLoader'
import { SqliteConversationStore } from '../../../core/conversation/persistence/sqliteConversationStore'
import type { ApprovalConfig } from '../../../core/extensions/approvalTypes'
import { requestPinned } from '../../../core/net/ssrf'
import type { ChatMessage, Conversation, ToolCall, TraceContextV1, Turn } from '../../../core/types'
import { ConversationState, FinishReason } from '../../../core/types'
import type { WorkerMessage } from '../../../db/worker/protocol'
import { TaskLifecycle } from '../../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../../llm/types'
import { MessageQueue } from '../../../queue'
import type { Task } from '../../../queue/types'
import type { IncomingMessage, MessageResponse } from '../../../server/types'
import { SessionProcessor, serializeSessionKey } from '../../../session'
import { type IncomingAdmission, createIncomingAdmission } from '../../incomingAdmission'
import { AgentStateMachine } from '../../stateMachine'
import { REQUEST_CANCELLED_TEXT, type TaskExecutor } from '../../taskExecutor'

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
export const CHAT = 'chat-raise'
export const AGENT_NAME = 'desk-agent'
export const CANCEL_LITERAL = '[Task cancelled by user before completion]'
/** The usual reply of a command that stores allow_all with an effective allow_all. */
export const ALLOW_ALL_REPLY = 'Approval mode is allow_all. Effective mode is allow_all.'
export const HOST_REF = 'raise-host'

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

let dir: string
let dbPath: string
const handles: StoreHandle[] = []
let counter = 0

/**
 * Registers the harness lifecycle in the calling test file: approval on, the
 * HTTP tool's network mock cleared, a temporary directory with a fresh
 * database path per test; afterwards every store handle is shut down and the
 * directory removed. The calling file declares the `core/net/ssrf` mock
 * itself (`vi.mock` is hoisted per file), with `requestPinned` a `vi.fn`.
 */
export function usePodHarness(): void {
  const savedApproval = appConfig.enableApproval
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
}

/** The current test's temporary directory. */
export function harnessDir(): string {
  return dir
}

/** The database file `pod()`, `readDb()` and the model's readers use now. */
export function harnessDbPath(): string {
  return dbPath
}

/** Points the next pods and reads at another database file (the model test, one per run). */
export function setHarnessDbPath(next: string): void {
  dbPath = next
}

/** Drops a handle the caller closed itself (a crash) from the cleanup list. */
export function forgetHandle(handle: StoreHandle): void {
  handles.splice(handles.indexOf(handle), 1)
}

/** The next value of the global sequence that orders persist calls and their settling. */
export function nextSeq(): number {
  return ++seq
}

/** The URL the HTTP tool of message `text` calls: one per message, so a run is attributable. */
export function urlFor(text: string): string {
  return `https://example.test/${encodeURIComponent(text)}`
}

export function toolRunsFor(text: string): number {
  return vi
    .mocked(requestPinned)
    .mock.calls.filter(call => JSON.stringify(call).includes(encodeURIComponent(text))).length
}

/** The MCP tool of the `connect_required` card (an OAuth server the user has not connected). */
export const MCP_TOOL = 'monday-server__list_boards'

/** The tool call a user turn asks for, by the first word of its text; none for other text. */
export function toolCallFor(text: string): ToolCall | null {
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
export function provider(holds: Map<string, Promise<void>>): SingleTurnProvider {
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
  forgetHandle(p.handle)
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

export function trace(): TraceContextV1 {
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

/** Admits a message and enqueues its task under its session key. */
export function send(p: Pod, msg: IncomingMessage): Task {
  const responses: Array<string | undefined> = []
  const task = p.queue.createTaskFromMessage(msg, async payload => {
    responses.push(payload.response)
  })
  p.responses.set(task.id, responses)
  expect(p.queue.admit(task)).toEqual({ admitted: true })
  p.processor.enqueue(keyOf(msg), task)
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

export function approvalMapOf(p: Pod): Map<string, { taskId: string }> {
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
  msg: IncomingMessage
): Promise<{ task: Task; requestId: string; executor: TaskExecutor; turn: Turn }> {
  const before = new Set(p.agent.getPendingApprovals().map(a => a.requestId))
  const task = send(p, msg)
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

export function persistsOf(p: Pod, conversationId: string, ...methods: string[]): PersistRecord[] {
  return p.persists.filter(
    r => r.conversationId === conversationId && (methods.length === 0 || methods.includes(r.method))
  )
}

export function conversationOf(p: Pod, sessionKey: string): Conversation {
  const conv = p.agent.getConversationManager().getSessionByKey(sessionKey)
  expect(conv).toBeDefined()
  return conv!
}

/**
 * The common outcome of a cancel: the request is gone and the task ended
 * cancelled, nothing ran its tool, the conversation is Idle and the session is
 * released. Returns the recorded resolution.
 */
export async function expectCancelled(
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
export async function expectQueuedRan(p: Pod, task: Task): Promise<void> {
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
export function crashableHandle(dbFile: string): { handle: StoreHandle; gate: WorkerGate } {
  const worker = createInProcessWorker(dbFile)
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
