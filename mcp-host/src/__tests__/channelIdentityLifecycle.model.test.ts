/**
 * Issue #1640 R1-H3 (owner decision D1), S128: model-based test of the
 * channel identity lifecycle. `fc.commands` drives C2 events for two senders
 * and two linked ids; `fc.scheduler()` orders the identity resolver and the LLM
 * stubs, so a live-id change can land before or after the pre-session gate.
 *
 * Real `AgentStateMachine`, `TaskExecutor`, `ConversationManager` and stores;
 * stubs only for the control-api resolver and the LLM provider. At rest (no
 * scheduled task, no processing task) the run checks L-1, S-1, S-2, S-4, S-5
 * against a reference model, and on the dual store that its memory side holds
 * the ids of its SQLite side.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import fc from 'fast-check'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { AgentStateMachine } from '../agent/stateMachine'
import { resolveTaskSessionKey } from '../agent/taskExecutor'
import { config } from '../config'
import {
  type ConversationStore,
  InMemoryConversationStore,
} from '../core/conversation/conversationStore'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { DualConversationStore } from '../core/conversation/persistence/dualConversationStore'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { type ChatMessage, FinishReason } from '../core/types'
import { migrations } from '../db/migrations'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import { workspaceOrTargetKeyForIdentity } from '../workflow/channelIdentity'
import {
  PRE020_CAPTURED_AT,
  PRE020_IDLE_ROWS,
  PRE020_MIGRATIONS,
  PRE020_PENDING_ROWS,
  PRE020_SESSION_KEY,
  PRE020_SOURCE_MESSAGE,
  type Pre020Rows,
} from './fixtures/pre020TelegramSession.mb'

type StoreKind = 'memory' | 'sqlite' | 'dual'
type Live = 'A' | 'B' | 'revoked' | 'transient'
type Bound = 'A' | 'B'
type SenderIdx = 0 | 1
type InitialState = 'empty' | 'fixture_idle' | 'fixture_pending'

const LINKED: Record<Bound, string> = { A: 'linked-s128-a', B: 'linked-s128-b' }
const SENDERS = [
  { sender: PRE020_SOURCE_MESSAGE.sender, chat: PRE020_SOURCE_MESSAGE.channelId },
  { sender: 'tg-s128-700200', chat: 'chat-s128-700200' },
] as const
const GATED_TOOL = 'srv__s128_gate'
const PRE020_REQUEST_ID = 'req-mb-pre020-1'
const MARKER = /s128(msg|cron)([01])n\d+/

const TIME_COLUMNS: Record<string, readonly string[]> = {
  sessions: ['started_at', 'last_activity_at', 'ended_at'],
  messages: ['timestamp'],
  pending_approvals: ['registered_at', 'expires_at'],
}

/** Migrations 001-019 and the rows MB's code wrote, time columns moved to now. */
function buildPre020Db(dbPath: string, rows: Pre020Rows): void {
  const cut = migrations.findIndex(m => m.name === '020-conversation-attachments')
  const pre020 = migrations.slice(0, cut)
  expect(pre020.map(m => m.name)).toEqual([...PRE020_MIGRATIONS])
  const db = new Database(dbPath)
  try {
    // The model starts from the complete pre-020 snapshot. Persist it with
    // one commit before the production store opens it for each generated run.
    db.transaction(() => {
      db.exec('CREATE TABLE migrations_meta (name TEXT PRIMARY KEY, applied_at REAL NOT NULL)')
      const insertMeta = db.prepare('INSERT INTO migrations_meta (name, applied_at) VALUES (?, ?)')
      for (const migration of pre020) {
        migration.up(db)
        insertMeta.run(migration.name, PRE020_CAPTURED_AT)
      }
      const shift = Date.now() / 1000 - PRE020_CAPTURED_AT
      for (const table of ['sessions', 'messages', 'pending_approvals']) {
        for (const captured of rows[table] ?? []) {
          const row: Record<string, unknown> = { ...captured }
          for (const col of TIME_COLUMNS[table] ?? []) {
            if (typeof row[col] === 'number') row[col] = (row[col] as number) + shift
          }
          const cols = Object.keys(row)
          db.prepare(
            `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(c => `@${c}`).join(', ')})`
          ).run(row)
        }
      }
    })()
  } finally {
    db.close()
  }
}

function identity(idx: SenderIdx): ProviderIdentity {
  return {
    medium: 'telegram',
    providerUserId: SENDERS[idx].sender,
    providerChannelId: SENDERS[idx].chat,
    providerTarget: {
      hostRef: 'ns/host-s128',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-bot',
    },
  }
}

function chatKey(idx: SenderIdx): string {
  // The session of the turn's CommunicationChannel (channels/telegram-bot).
  return `${SENDERS[idx].sender}:telegram:${SENDERS[idx].chat}|cc=channels/telegram-bot:default`
}

/**
 * The base key of a sender's chat: the pre-020 session's key, and the session of a
 * cron job whose origin carries no CommunicationChannel target.
 */
function baseKey(idx: SenderIdx): string {
  return `${SENDERS[idx].sender}:telegram:${SENDERS[idx].chat}:default`
}

function senderIndex(sender: string): SenderIdx {
  const idx = SENDERS.findIndex(s => s.sender === sender)
  if (idx !== 0 && idx !== 1) throw new Error(`unknown sender ${sender}`)
  return idx
}

type LogEntry =
  | { t: 'resolve'; sender: SenderIdx; value: string | null | 'error' }
  | { t: 'llm'; sender: SenderIdx; kind: 'msg' | 'cron' }

interface ModelSession {
  /** Non-ended session id under the key, or null when none exists. */
  id: string | null
  /** Every id ever observed under the key (S-5: an ended id never returns). */
  seen: Set<string>
  /** `bound` is null for the pre-020 approval, which carries no linked user id. */
  pending: { requestId: string; bound: Bound | null } | null
}

interface Model {
  kind: StoreKind
  live: [Live, Live]
  sessions: Map<string, ModelSession>
  fixtureSessionId: string | null
  restarted: boolean
}

interface Runtime {
  storeHandle: StoreHandle | null
  memory: InMemoryConversationStore | null
  store: ConversationStore
  agent: AgentStateMachine
  queue: MessageQueue
  lifecycle: TaskLifecycle
  sessionProcessor: SessionProcessor
  send: (msg: IncomingMessage) => Promise<{ success: boolean }>
}

interface Real {
  kind: StoreKind
  dbPath: string
  scheduler: fc.Scheduler
  live: [Live, Live]
  log: LogEntry[]
  nextPlan: 'reply' | 'suspend'
  counter: number
  rt: Runtime
}

function buildRuntime(
  real: Omit<Real, 'rt'>,
  memoryOnly: InMemoryConversationStore | null
): Runtime {
  const storeHandle = real.kind === 'memory' ? null : makeSqliteStore({ dbPath: real.dbPath })
  const memory =
    real.kind === 'memory'
      ? (memoryOnly ?? new InMemoryConversationStore())
      : real.kind === 'dual'
        ? new InMemoryConversationStore()
        : null
  const store: ConversationStore =
    real.kind === 'memory'
      ? memory!
      : real.kind === 'dual'
        ? new DualConversationStore(memory!, storeHandle!.store)
        : storeHandle!.store
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    channelCallerContextResolver: async (msg: IncomingMessage) => {
      await real.scheduler.schedule(Promise.resolve(), `resolve ${msg.sender}`)
      const idx = senderIndex(msg.sender)
      const value = real.live[idx]
      if (value === 'transient') {
        real.log.push({ t: 'resolve', sender: idx, value: 'error' })
        throw new Error('control-api unavailable')
      }
      if (value === 'revoked') {
        real.log.push({ t: 'resolve', sender: idx, value: null })
        return null
      }
      real.log.push({ t: 'resolve', sender: idx, value: LINKED[value] })
      return { targetUserId: LINKED[value], conversationId: msg.channelId }
    },
  })
  agent.setConversationStore(store)
  agent.setPendingTaskResults(pendingTaskResults)
  agent.setApprovalConfig(
    { defaultPolicy: 'allow_all', tools: { [GATED_TOOL]: true } } as never,
    undefined,
    false
  )
  const llm = vi.fn(async (messages: ChatMessage[]) => {
    let marker: RegExpMatchArray | null = null
    for (let i = messages.length - 1; i >= 0 && !marker; i--) {
      const content = messages[i]?.content
      if (typeof content === 'string') marker = content.match(MARKER)
    }
    if (!marker) throw new Error('LLM call without an S128 marker')
    await real.scheduler.schedule(Promise.resolve(), `llm ${marker[0]}`)
    const kind = marker[1] as 'msg' | 'cron'
    real.log.push({ t: 'llm', sender: Number(marker[2]) as SenderIdx, kind })
    if (real.nextPlan === 'suspend' && kind === 'msg') {
      real.nextPlan = 'reply'
      return {
        content: null,
        tool_calls: [{ id: `tc-s128-${real.counter++}`, name: GATED_TOOL, arguments: {} }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.ToolUse,
      }
    }
    return {
      content: 's128 reply',
      tool_calls: null,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      finish_reason: FinishReason.Stop,
    }
  })
  agent.setLLMProvider(
    {
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools: llm,
      getProviderType: () => 'openai' as const,
    } as never,
    'gpt-4o'
  )
  agent.setMcpManager({
    getAllTools: () => [
      {
        name: GATED_TOOL,
        description: 'S128 approval-gated tool',
        inputSchema: { type: 'object', properties: {} },
        serverName: 'srv',
      },
    ],
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 's128-gate-ok' }] })),
  } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  if (real.kind !== 'memory') agent.setColdStartLoader(new SqliteColdStartLoader(store))
  const send = (msg: IncomingMessage) =>
    new IncomingMessageHandler(msg, {
      messageQueue: queue,
      agent,
      pendingTaskResults,
      getModel: () => 'gpt-4o',
      sanitizeAttachments: a => a,
      sessionProcessor,
      taskLifecycle: lifecycle,
    }).execute()
  return { storeHandle, memory, store, agent, queue, lifecycle, sessionProcessor, send }
}

/**
 * Abrupt process end (crash, OOM kill): no graceful drain, so a waiting
 * approval stays persisted for the next boot. The approval timers would die
 * with the process; clear them so a retired agent never touches a closed store.
 */
async function crashRuntime(rt: Runtime): Promise<void> {
  const approvalMap = (rt.agent as unknown as { approvalMap: Map<string, { timerId?: unknown }> })
    .approvalMap
  for (const entry of approvalMap.values()) {
    if (entry.timerId) clearTimeout(entry.timerId as ReturnType<typeof setTimeout>)
  }
  approvalMap.clear()
  if (rt.storeHandle) await rt.storeHandle.shutdown()
}

/** Run scheduled tasks in the scheduler's order until nothing is in flight. */
async function settle(real: Real): Promise<void> {
  let quiet = 0
  for (let i = 0; i < 2000; i++) {
    if (real.scheduler.count() > 0) {
      quiet = 0
      await real.scheduler.waitNext(1)
      continue
    }
    await new Promise(resolve => setTimeout(resolve, 1))
    // A rehydrated approval has an executor but no lifecycle record, so rest
    // is read from the executors: none still processing, nothing queued.
    const executors = (
      real.rt.agent as unknown as { activeExecutors: Map<string, { executorState: string }> }
    ).activeExecutors
    const processing = [...executors.values()].filter(e => e.executorState === 'processing')
    if (
      real.scheduler.count() === 0 &&
      real.rt.lifecycle.getStats().pending === 0 &&
      processing.length === 0
    ) {
      quiet++
      if (quiet >= 3) return
    } else {
      quiet = 0
    }
  }
  throw new Error('S128: the system did not come to rest')
}

/** Await `p` while the scheduler releases tasks in its own order. */
async function drive<T>(real: Real, p: Promise<T>): Promise<T> {
  let done = false
  const tracked = p.finally(() => {
    done = true
  })
  for (let i = 0; i < 2000 && !done; i++) {
    if (real.scheduler.count() > 0) await real.scheduler.waitNext(1)
    else await new Promise(resolve => setTimeout(resolve, 1))
  }
  if (!done) throw new Error('S128: a driven promise never settled')
  return tracked
}

interface DbSessionRow {
  id: string
  state: string
  end_reason: string | null
}

function dbRows(real: Real, key: string): DbSessionRow[] {
  const db = real.rt.storeHandle!.worker.db
  return db
    .prepare('SELECT id, state, end_reason FROM sessions WHERE session_key = ? ORDER BY rowid')
    .all(key) as DbSessionRow[]
}

async function nonEndedIds(real: Real, key: string): Promise<string[]> {
  if (real.kind === 'memory') {
    const conv = real.rt.memory!.get(key)
    return conv ? [conv.id] : []
  }
  await real.rt.storeHandle!.persistQueue.drainSessionKey(key)
  return dbRows(real, key)
    .filter(r => r.state !== 'ended')
    .map(r => r.id)
}

function modelSession(m: Model, key: string): ModelSession {
  let s = m.sessions.get(key)
  if (!s) {
    s = { id: null, seen: new Set(), pending: null }
    m.sessions.set(key, s)
  }
  return s
}

/** After a turn ran on `key`: the same id when one was open, else a new id. */
async function observeTurn(m: Model, real: Real, key: string): Promise<void> {
  const s = modelSession(m, key)
  const ids = await nonEndedIds(real, key)
  expect(ids).toHaveLength(1)
  const id = ids[0]!
  if (s.id !== null) {
    expect(id).toBe(s.id)
  } else {
    // S-5: an ended session is never resurrected.
    expect(s.seen.has(id)).toBe(false)
    s.id = id
    s.seen.add(id)
  }
}

function endModelSession(m: Model, key: string): void {
  const s = modelSession(m, key)
  s.id = null
  s.pending = null
}

/** S-1 and S-2: every channel-message LLM call follows a resolution to `expected`. */
function checkGatedCalls(entries: LogEntry[], idx: SenderIdx, expected: string): void {
  let lastResolve: string | null | 'error' | undefined
  for (const e of entries) {
    if (e.sender !== idx) continue
    if (e.t === 'resolve') lastResolve = e.value
    if (e.t === 'llm' && e.kind === 'msg') expect(lastResolve).toBe(expected)
  }
}

async function checkInvariants(m: Model, real: Real): Promise<void> {
  expect(real.scheduler.count()).toBe(0)
  for (const [key, s] of m.sessions) {
    const ids = await nonEndedIds(real, key)
    // S-5: at most one non-ended row per key; L-1: it carries the model's id.
    expect(ids).toEqual(s.id === null ? [] : [s.id])
    if (real.kind !== 'memory') {
      const rows = dbRows(real, key)
      // S-4 / S-5: no row of the key is lost, and no ended id is reopened.
      expect(new Set(rows.map(r => r.id))).toEqual(s.seen)
      for (const row of rows) {
        if (row.id !== s.id) expect(row.state).toBe('ended')
      }
    }
    if (real.kind === 'dual') {
      const inMemory = real.rt.memory!.get(key)
      if (inMemory) {
        expect(inMemory.id).toBe(s.id)
      }
    }
  }
  // A sender's approvals wait in its per-CC session or, for the pre-020 one, in
  // its base-key session.
  for (const idx of [0, 1] as const) {
    const expected = [chatKey(idx), baseKey(idx)]
      .flatMap(key => {
        const pending = m.sessions.get(key)?.pending
        return pending ? [pending.requestId] : []
      })
      .sort()
    const pendingIds = real.rt.agent
      .getPendingApprovals()
      .filter(a => senderIndex(a.userId) === idx)
      .map(a => a.requestId)
      .sort()
    expect(pendingIds).toEqual(expected)
  }
  if (real.kind !== 'memory' && m.fixtureSessionId !== null) {
    // L-1: the pre-020 approval row exists exactly while the model holds it pending.
    const legacyPending =
      m.sessions.get(PRE020_SESSION_KEY)?.pending?.requestId === PRE020_REQUEST_ID
    const db = real.rt.storeHandle!.worker.db
    expect(
      db
        .prepare('SELECT count(*) AS cnt FROM pending_approvals WHERE request_id = ?')
        .get(PRE020_REQUEST_ID)
    ).toEqual({ cnt: legacyPending ? 1 : 0 })
  }
}

class MessageCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly idx: SenderIdx,
    readonly suspend: boolean,
    readonly raceTo: Live | null
  ) {}
  check(m: Model): boolean {
    return modelSession(m, chatKey(this.idx)).pending === null
  }
  async run(m: Model, real: Real): Promise<void> {
    const admitted = m.live[this.idx]
    if (admitted === 'revoked' || admitted === 'transient') {
      // Admission refuses the message before a task exists.
      return checkInvariants(m, real)
    }
    const key = chatKey(this.idx)
    const n = real.counter++
    const start = real.log.length
    real.nextPlan = this.suspend ? 'suspend' : 'reply'
    const turn = real.rt.send({
      content: `Hello s128msg${this.idx}n${n}`,
      channelType: 'telegram',
      channelId: SENDERS[this.idx].chat,
      sender: SENDERS[this.idx].sender,
      timestamp: new Date().toISOString(),
      messageId: `m-s128-${n}`,
      hostRef: 'ns/host-s128',
      admittedLinkedUserId: LINKED[admitted],
      providerIdentity: identity(this.idx),
    })
    if (this.raceTo !== null) {
      const raceTo = this.raceTo
      void real.scheduler.schedule(Promise.resolve(), `race ${raceTo}`).then(() => {
        real.live[this.idx] = raceTo
      })
    }
    await drive(real, turn)
    await settle(real)
    real.nextPlan = 'reply'
    if (this.raceTo !== null) m.live[this.idx] = this.raceTo

    const entries = real.log.slice(start)
    const gate = entries.find(e => e.t === 'resolve' && e.sender === this.idx)
    expect(gate).toBeDefined()
    const ran = gate!.t === 'resolve' && gate!.value === LINKED[admitted]
    const calls = entries.filter(e => e.t === 'llm' && e.sender === this.idx && e.kind === 'msg')
    // S-1 / S-2: a turn runs only after the gate resolved the admitted id.
    checkGatedCalls(entries, this.idx, LINKED[admitted])
    if (!ran) {
      expect(calls).toHaveLength(0)
      return checkInvariants(m, real)
    }
    expect(calls).toHaveLength(1)
    await observeTurn(m, real, key)
    if (this.suspend) {
      // The pre-020 approval, if any, waits in the base-key session.
      const pending = real.rt.agent
        .getPendingApprovals()
        .filter(a => a.userId === SENDERS[this.idx].sender && a.requestId !== PRE020_REQUEST_ID)
      expect(pending).toHaveLength(1)
      modelSession(m, key).pending = { requestId: pending[0]!.requestId, bound: admitted }
    }
    return checkInvariants(m, real)
  }
  toString(): string {
    return `Message(${this.idx}, suspend=${this.suspend}, race=${String(this.raceTo)})`
  }
}

class DecideCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly idx: SenderIdx,
    readonly decision: 'approve' | 'deny'
  ) {}
  check(m: Model): boolean {
    // A decision on the pre-020 approval resumes a turn whose history has no
    // S128 marker, which the LLM stub refuses; S110-W5 covers that decision.
    const pending = modelSession(m, chatKey(this.idx)).pending
    return pending !== null && pending.bound !== null
  }
  async run(m: Model, real: Real): Promise<void> {
    const key = chatKey(this.idx)
    const s = modelSession(m, key)
    const pending = s.pending!
    const bound = pending.bound!
    const { sender, chat } = SENDERS[this.idx]
    const start = real.log.length
    const res = await drive(
      real,
      this.decision === 'approve'
        ? real.rt.agent.handleApproval(sender, pending.requestId, false, 'telegram', chat)
        : real.rt.agent.handleDenial(sender, pending.requestId, 'telegram', chat)
    )
    await settle(real)
    // As on dev, a decision runs no live identity check: it succeeds whatever
    // the live id is, and a changed identity is retired by `Reconcile` instead.
    expect(res).toMatchObject({ success: true })
    // S-1 / S-2: the resumed turn follows the resolution that admitted it (no
    // other turn of this sender runs while its approval waits).
    const admittedResolve = real.log
      .slice(0, start)
      .filter(e => e.t === 'resolve' && e.sender === this.idx)
      .slice(-1)
    checkGatedCalls([...admittedResolve, ...real.log.slice(start)], this.idx, LINKED[bound])
    s.pending = null
    await observeTurn(m, real, key)
    return checkInvariants(m, real)
  }
  toString(): string {
    return `Decide(${this.idx}, ${this.decision})`
  }
}

class ReconcileCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly idx: SenderIdx,
    readonly to: Bound | 'revoked'
  ) {}
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    const liveLinkedUserId = this.to === 'revoked' ? null : LINKED[this.to]
    await drive(
      real,
      real.rt.agent.reconcileChannelIdentity({
        medium: 'telegram',
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity(this.idx)) ?? null,
        providerUserId: SENDERS[this.idx].sender,
        providerDirectoryUserId: null,
        channelScope: null,
        liveLinkedUserId,
      })
    )
    await settle(real)
    const s = modelSession(m, chatKey(this.idx))
    // The pre-020 approval has no provider identity, so no reconcile filter
    // matches it (C3 row R4): it stays pending.
    if (
      s.pending &&
      s.pending.bound !== null &&
      (this.to === 'revoked' || this.to !== s.pending.bound)
    ) {
      endModelSession(m, chatKey(this.idx))
    }
    return checkInvariants(m, real)
  }
  toString(): string {
    return `Reconcile(${this.idx}, ${this.to})`
  }
}

class SetLiveCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly idx: SenderIdx,
    readonly value: Live
  ) {}
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    m.live[this.idx] = this.value
    real.live[this.idx] = this.value
    return checkInvariants(m, real)
  }
  toString(): string {
    return `SetLive(${this.idx}, ${this.value})`
  }
}

class RestartCmd implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    await settle(real)
    await crashRuntime(real.rt)
    // A memory store does not survive the process.
    real.rt = buildRuntime(real, null)
    await drive(real, real.rt.agent.bootstrap())
    await settle(real)
    applyRestartRule(m)
    return checkInvariants(m, real)
  }
  toString(): string {
    return 'Restart'
  }
}

class CronFireCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly idx: SenderIdx) {}
  check(m: Model): boolean {
    // The origin below carries no CommunicationChannel target: the job runs in
    // the base-key session.
    return modelSession(m, baseKey(this.idx)).pending === null
  }
  async run(m: Model, real: Real): Promise<void> {
    const n = real.counter++
    const task = real.rt.queue.createTaskFromCron(`s128cron${this.idx}n${n}`, 'Run the report', {
      channelType: 'telegram',
      channelId: SENDERS[this.idx].chat,
      sender: SENDERS[this.idx].sender,
    } as never)
    const key = resolveTaskSessionKey(task)
    expect(key).toBe(baseKey(this.idx))
    expect(modelSession(m, key).pending).toBeNull()
    const start = real.log.length
    expect(real.rt.queue.enqueue(task)).toBe(true)
    real.rt.sessionProcessor.enqueue(key, task)
    await settle(real)
    expect(real.rt.lifecycle.getStatus(task.id)).toBe('completed')
    const calls = real.log
      .slice(start)
      .filter(e => e.t === 'llm' && e.kind === 'cron' && e.sender === this.idx)
    expect(calls).toHaveLength(1)
    await observeTurn(m, real, key)
    return checkInvariants(m, real)
  }
  toString(): string {
    return `CronFire(${this.idx})`
  }
}

/**
 * The reference `Restart` rule, as on dev: every persisted approval stays
 * pending, the pre-020 one (no identity fields) included. A memory store loses
 * everything.
 */
function applyRestartRule(m: Model): void {
  if (m.kind === 'memory') {
    for (const s of m.sessions.values()) {
      s.id = null
      s.pending = null
    }
  }
  m.restarted = true
}

async function createReal(
  kind: StoreKind,
  initial: InitialState,
  scheduler: fc.Scheduler,
  tmpDir: string
): Promise<{ real: Real; model: Model }> {
  const dbPath = path.join(tmpDir, 'state.db')
  const model: Model = {
    kind,
    live: ['A', 'A'],
    sessions: new Map(),
    fixtureSessionId: null,
    restarted: false,
  }
  if (initial !== 'empty') {
    const rows = initial === 'fixture_pending' ? PRE020_PENDING_ROWS : PRE020_IDLE_ROWS
    buildPre020Db(dbPath, rows)
    const id = rows.sessions![0]!.id as string
    model.fixtureSessionId = id
    // The pre-020 session keeps its base key; channel turns run in
    // the per-CC session.
    expect(baseKey(0)).toBe(PRE020_SESSION_KEY)
    expect(chatKey(0)).not.toBe(PRE020_SESSION_KEY)
    model.sessions.set(PRE020_SESSION_KEY, {
      id,
      seen: new Set([id]),
      // The boot below rehydrates the pre-020 approval, as on dev.
      pending: initial === 'fixture_pending' ? { requestId: PRE020_REQUEST_ID, bound: null } : null,
    })
  }
  const base = {
    kind,
    dbPath,
    scheduler,
    live: ['A', 'A'] as [Live, Live],
    log: [] as LogEntry[],
    nextPlan: 'reply' as const,
    counter: 0,
  }
  const real = { ...base, rt: undefined as unknown as Runtime } as Real
  real.rt = buildRuntime(real, null)
  await drive(real, real.rt.agent.bootstrap())
  await settle(real)
  applyRestartRule(model)
  await checkInvariants(model, real)
  return { real, model }
}

const commandArb = fc.commands(
  [
    fc
      .record({
        idx: fc.constantFrom<SenderIdx>(0, 1),
        suspend: fc.boolean(),
        raceTo: fc.constantFrom<Live | null>(null, null, 'A', 'B', 'revoked', 'transient'),
      })
      .map(x => new MessageCmd(x.idx, x.suspend, x.raceTo)),
    fc
      .record({
        idx: fc.constantFrom<SenderIdx>(0, 1),
        decision: fc.constantFrom<'approve' | 'deny'>('approve', 'deny'),
      })
      .map(x => new DecideCmd(x.idx, x.decision)),
    fc
      .record({
        idx: fc.constantFrom<SenderIdx>(0, 1),
        to: fc.constantFrom<Bound | 'revoked'>('A', 'B', 'revoked'),
      })
      .map(x => new ReconcileCmd(x.idx, x.to)),
    fc
      .record({
        idx: fc.constantFrom<SenderIdx>(0, 1),
        value: fc.constantFrom<Live>('A', 'B', 'revoked', 'transient'),
      })
      .map(x => new SetLiveCmd(x.idx, x.value)),
    fc.constant(new RestartCmd()),
    fc.constantFrom<SenderIdx>(0, 1).map(idx => new CronFireCmd(idx)),
  ],
  { maxCommands: 12 }
)

describe.each<StoreKind>(['memory', 'sqlite', 'dual'])(
  'S128: channel identity lifecycle model on the %s store',
  kind => {
    const origEnableApproval = config.enableApproval
    let tmpRoot: string

    beforeEach(async () => {
      tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `clerum-s128-${kind}-`))
      config.enableApproval = true
    })

    afterEach(async () => {
      config.enableApproval = origEnableApproval
      vi.restoreAllMocks()
      await fs.rm(tmpRoot, { recursive: true, force: true })
    })

    it('keeps L-1, S-1, S-2, S-4 and S-5 at rest', { timeout: 300_000 }, async () => {
      const initialArb =
        kind === 'memory'
          ? fc.constant<InitialState>('empty')
          : fc.constantFrom<InitialState>('empty', 'fixture_idle', 'fixture_pending')
      let runs = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), initialArb, commandArb, async (s, initial, cmds) => {
          const dir = await fs.mkdtemp(path.join(tmpRoot, 'run-'))
          const { real, model } = await createReal(kind, initial, s, dir)
          runs++
          try {
            await fc.asyncModelRun(() => ({ model, real }), cmds)
            await settle(real)
            await checkInvariants(model, real)
          } finally {
            await crashRuntime(real.rt)
          }
        }),
        { numRuns: 100, seed: 1640128 }
      )
      // Witness: the property ran its cases.
      expect(runs).toBeGreaterThanOrEqual(100)
    })
  }
)
