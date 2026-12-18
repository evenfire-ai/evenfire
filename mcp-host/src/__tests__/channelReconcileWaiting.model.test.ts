/**
 * Issue #1640 X2 (C4 L-A, L-B, S-A, S-B, S-C, S-D, S-E, S-F and the cost
 * bound): model-based test of a channel reconcile over waiting and processing
 * targets.
 *
 * `fc.commands` drives admissions, reconciles, decisions, approval timeouts,
 * cancels and LLM releases over four lanes: sender A on two channels, sender B
 * on one channel, and one origin-less cron lane that no reconcile can match.
 * A `Reconcile` is not awaited by its command, so later commands land while it
 * awaits. `fc.scheduler()` orders the LLM port (except a held turn, which waits
 * for `ReleaseLlm`), `persistSuspend`, `persistApprovalResolved` and
 * `endObsoleteApprovalSession`.
 *
 * Real `AgentStateMachine`, `TaskExecutor`, `SessionProcessor`,
 * `ConversationManager` and the dual store over a real SQLite worker. Stubs
 * only at the boundary: the LLM port, the approval-gated tool, the identity
 * resolver, and the approval timer (a `FireTimeout` command runs the timer's
 * callback instead of waiting for the clock).
 *
 * The reference model, per lane: `idle | processing | waiting | deciding |
 * ended | released`. A `Reconcile` ends every matching `processing` or
 * `waiting` lane at its call. A decision on a `waiting` lane succeeds once (an
 * approve is driven until its resumed turn completes; a denial stays `deciding`
 * until rest); a decision on any other lane fails. The invariants are checked
 * at rest.
 *
 * Out of the model, as the spec files them: R33 (a processing target selected
 * by two overlapping reconciles), R36/R38 (a turn dispatched on a target's key
 * before the reconcile that ended it settled: an `Admit` waits for rest on an
 * ended lane). S-C is not checked on the keys a `Cancel` touched: the cancel
 * op's end stamp is the other package's change (C3 R14, R15).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { AgentStateMachine } from '../agent/stateMachine'
import { TaskExecutor, resolveTaskSessionKey } from '../agent/taskExecutor'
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
import { type ChatMessage, FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task, TaskResponsePayload } from '../queue/types'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import { workspaceOrTargetKeyForIdentity } from '../workflow/channelIdentity'

type Sender = 'A' | 'B'
type LaneId = 'A1' | 'A2' | 'B1' | 'C'
type ChannelLaneId = Exclude<LaneId, 'C'>
type Plan = 'suspends' | 'holds' | 'completes'
type LaneState = 'idle' | 'processing' | 'waiting' | 'deciding' | 'ended' | 'released'
type ReconcileKind =
  | { t: 'revoked' }
  | { t: 'channelDenied'; lane: ChannelLaneId }
  | { t: 'changed' }

const GATED_TOOL = 'srv__x2_gate'
const SENDER_IDS: Record<Sender, string> = { A: 'tg-x2-700700', B: 'tg-x2-700800' }
const CHANNEL_LANES: Record<ChannelLaneId, { sender: Sender; chat: string }> = {
  A1: { sender: 'A', chat: 'chat-x2-a1' },
  A2: { sender: 'A', chat: 'chat-x2-a2' },
  B1: { sender: 'B', chat: 'chat-x2-b1' },
}
const MARKER = /x2m(A1|A2|B1|C)n(\d+)/

function identity(lane: ChannelLaneId): ProviderIdentity {
  const { sender, chat } = CHANNEL_LANES[lane]
  return {
    medium: 'telegram',
    providerUserId: SENDER_IDS[sender],
    providerChannelId: chat,
    providerTarget: {
      hostRef: 'ns/host-x2',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-bot',
    },
  }
}

function channelKey(lane: ChannelLaneId): string {
  const { sender, chat } = CHANNEL_LANES[lane]
  // The session of the turn's CommunicationChannel (channels/telegram-bot).
  return `${SENDER_IDS[sender]}:telegram:${chat}|cc=channels/telegram-bot:default`
}

interface LaneModel {
  state: LaneState
  /** The lane's last approval request, kept after it was decided or ended. */
  requestId: string | null
  taskId: string | null
  key: string | null
  held: boolean
}

interface Model {
  lanes: Record<LaneId, LaneModel>
  live: Record<Sender, string | null>
  denied: Set<string>
}

interface Gate {
  entered: boolean
  release: () => void
  wait: Promise<void>
}

interface TargetRecord {
  lane: ChannelLaneId
  taskId: string
  key: string
  sessionId: string | undefined
  kind: 'processing' | 'waiting'
  reason: 'identity_revoked' | 'identity_changed'
  executor: TaskExecutor
  callSeq: number
}

interface Inflight {
  label: string
  promise: Promise<unknown>
  check: (value: unknown) => void
}

interface Runtime {
  storeHandle: StoreHandle
  store: ConversationStore
  agent: AgentStateMachine
  queue: MessageQueue
  lifecycle: TaskLifecycle
  sessionProcessor: SessionProcessor
  pendingTaskResults: ResultStore<PendingTaskEntry>
  send: (msg: IncomingMessage) => Promise<{
    success: boolean
    status?: string
    approval?: { requestId: string; taskId: string }
  }>
}

interface Real {
  scheduler: fc.Scheduler
  rt: Runtime
  live: Record<Sender, string | null>
  holds: Map<string, Gate>
  counter: number
  seq: number
  inflight: Inflight[]
  /** Targets since the last rest (checked for L-A, then moved to `allTargets`). */
  targets: TargetRecord[]
  allTargets: TargetRecord[]
  endCalls: Array<{ sessionKey: string | undefined; sessionId: string | undefined }>
  waitCalls: string[]
  resumeCalls: Array<{ taskId: string; abortReason: unknown }>
  deliveries: Map<string, Array<{ seq: number; response: string | undefined }>>
  cancelledKeys: Set<string>
  endedRowIds: Set<string>
  laneTasks: Map<string, LaneId>
  /** Processing targets an overlapping reconcile selected again (R33). */
  reselections: string[]
  /** True while the invariant check reads executor completions. */
  checking: boolean
}

/** The run the prototype spies report to. */
let current: Real | null = null

/** What the property exercised, across its runs (the coverage witness). */
const coverage = {
  waitingTargets: 0,
  processingTargets: 0,
  refusedDecisionsOnEndedTargets: 0,
  resumedApprovals: 0,
  denials: 0,
}

function buildRuntime(real: Omit<Real, 'rt'>, dbPath: string): Runtime {
  const storeHandle = makeSqliteStore({ dbPath })
  const memory = new InMemoryConversationStore()
  const store = new DualConversationStore(memory, storeHandle.store)
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    // The approval timer is the boundary: `FireTimeout` runs its callback.
    approvalTimeout: 0,
    channelCallerContextResolver: async (msg: IncomingMessage) => {
      const sender = (Object.keys(SENDER_IDS) as Sender[]).find(s => SENDER_IDS[s] === msg.sender)
      if (!sender) throw new Error(`unknown sender ${msg.sender}`)
      const linked = real.live[sender]
      return linked ? { targetUserId: linked, conversationId: msg.channelId } : null
    },
  })
  agent.setConversationStore(store)
  agent.setPendingTaskResults(pendingTaskResults)
  agent.setApprovalConfig(
    { defaultPolicy: 'allow_all', tools: { [GATED_TOOL]: true } } as never,
    undefined,
    false
  )

  for (const method of ['persistSuspend', 'persistApprovalResolved'] as const) {
    const original = (store[method] as (...a: unknown[]) => Promise<unknown>).bind(store)
    vi.spyOn(store, method).mockImplementation((async (...args: unknown[]) => {
      await real.scheduler.schedule(Promise.resolve(), method)
      return original(...args)
    }) as never)
  }
  const originalEnd = store.endObsoleteApprovalSession!.bind(store)
  vi.spyOn(store, 'endObsoleteApprovalSession').mockImplementation(async arg => {
    real.endCalls.push({ sessionKey: arg.sessionKey, sessionId: arg.sessionId })
    await real.scheduler.schedule(Promise.resolve(), 'endObsoleteApprovalSession')
    return originalEnd(arg)
  })

  const llm = vi.fn(async (messages: ChatMessage[]) => {
    const reply = (content: string) => ({
      content,
      tool_calls: null,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      finish_reason: FinishReason.Stop,
    })
    const last = messages[messages.length - 1]
    let marker: RegExpMatchArray | null = null
    for (let i = messages.length - 1; i >= 0 && !marker; i--) {
      const content = messages[i]?.content
      if (typeof content === 'string') marker = content.match(MARKER)
    }
    if (!marker) throw new Error('LLM call without an X2 marker')
    const hold = real.holds.get(marker[0])
    if (hold && last?.role !== 'tool') {
      hold.entered = true
      await hold.wait
      return reply('x2 held reply')
    }
    await real.scheduler.schedule(Promise.resolve(), `llm ${marker[0]}`)
    if (last?.role === 'tool') return reply('x2 resumed reply')
    const text = typeof last?.content === 'string' ? last.content : ''
    if (text.includes('suspends')) {
      return {
        content: null,
        tool_calls: [{ id: `tc-${marker[0]}`, name: GATED_TOOL, arguments: {} }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.ToolUse,
      }
    }
    return reply('x2 reply')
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
        description: 'X2 approval-gated tool',
        inputSchema: { type: 'object', properties: {} },
        serverName: 'srv',
      },
    ],
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'x2-gate-ok' }] })),
  } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 8,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  const send = (msg: IncomingMessage) =>
    new IncomingMessageHandler(msg, {
      messageQueue: queue,
      agent,
      pendingTaskResults,
      getModel: () => 'gpt-4o',
      sanitizeAttachments: a => a,
      sessionProcessor,
      taskLifecycle: lifecycle,
    }).execute() as ReturnType<Runtime['send']>
  return { storeHandle, store, agent, queue, lifecycle, sessionProcessor, pendingTaskResults, send }
}

function executors(real: Real): Map<string, TaskExecutor> {
  return (real.rt.agent as unknown as { activeExecutors: Map<string, TaskExecutor> })
    .activeExecutors
}

function approvalMap(real: Real): Map<string, { taskId: string; timerId?: unknown }> {
  return (
    real.rt.agent as unknown as {
      approvalMap: Map<string, { taskId: string; timerId?: unknown }>
    }
  ).approvalMap
}

function suspendedKeys(real: Real): Set<string> {
  return (real.rt.sessionProcessor as unknown as { suspendedSessions: Set<string> })
    .suspendedSessions
}

/** Release scheduled tasks in the scheduler's order until `done()` holds. */
async function driveUntil(real: Real, done: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 4000; i++) {
    if (done()) return
    if (real.scheduler.count() > 0) await real.scheduler.waitNext(1)
    else await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error(`X2: ${label} never happened`)
}

async function drive<T>(real: Real, p: Promise<T>, label: string): Promise<T> {
  let done = false
  const tracked = p.finally(() => {
    done = true
  })
  await driveUntil(real, () => done, label)
  return tracked
}

/** Wrap the task's delivery so S-E can see what an aborted executor sent. */
function recordDeliveries(real: Real, task: Task): void {
  const deliver = task.responseCallback
  if (!deliver) return
  const list = real.deliveries.get(task.id) ?? []
  real.deliveries.set(task.id, list)
  task.responseCallback = async (payload: TaskResponsePayload) => {
    list.push({ seq: real.seq++, response: payload.response })
    return deliver(payload)
  }
}

function laneInfo(lane: LaneId) {
  return lane === 'C' ? null : CHANNEL_LANES[lane]
}

class AdmitCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly lane: LaneId,
    readonly plan: Plan
  ) {}
  check(m: Model): boolean {
    if (m.lanes[this.lane].state !== 'idle') return false
    const info = laneInfo(this.lane)
    if (!info) return this.plan !== 'suspends'
    return m.live[info.sender] !== null && !m.denied.has(info.chat)
  }
  async run(m: Model, real: Real): Promise<void> {
    const n = real.counter++
    const marker = `x2m${this.lane}n${n}`
    const content = `${marker} ${this.plan}`
    if (this.plan === 'holds') {
      let release!: () => void
      const wait = new Promise<void>(resolve => {
        release = resolve
      })
      real.holds.set(marker, { entered: false, release, wait })
    }
    const lane = m.lanes[this.lane]
    const info = laneInfo(this.lane)
    let taskId: string
    let key: string
    let turn: Promise<unknown>
    if (info) {
      key = channelKey(this.lane as ChannelLaneId)
      turn = real.rt.send({
        content,
        channelType: 'telegram',
        channelId: info.chat,
        sender: SENDER_IDS[info.sender],
        timestamp: new Date().toISOString(),
        messageId: `m-x2-${n}`,
        hostRef: 'ns/host-x2',
        admittedLinkedUserId: m.live[info.sender]!,
        providerIdentity: identity(this.lane as ChannelLaneId),
      })
      await driveUntil(
        real,
        () =>
          [...executors(real).values()].some(e => e.sourceTask.sourceMessage?.content === content),
        `admission of ${marker}`
      )
      taskId = [...executors(real).values()].find(
        e => e.sourceTask.sourceMessage?.content === content
      )!.sourceTask.id
    } else {
      // An origin-less cron turn's input is its trigger line (TE rawUserInput), so the
      // marker rides in the job id.
      const task = real.rt.queue.createTaskFromCron(marker, content)
      key = resolveTaskSessionKey(task)
      expect(real.rt.queue.enqueue(task)).toBe(true)
      real.rt.sessionProcessor.enqueue(key, task)
      taskId = task.id
      turn = Promise.resolve()
    }
    real.laneTasks.set(taskId, this.lane)
    lane.taskId = taskId
    lane.key = key
    if (this.plan === 'completes') {
      await drive(real, turn, `turn ${marker}`)
      await driveUntil(real, () => !executors(real).has(taskId), `completion of ${marker}`)
      lane.state = 'idle'
      return
    }
    if (this.plan === 'holds') {
      await driveUntil(real, () => real.holds.get(marker)!.entered, `hold of ${marker}`)
      recordDeliveries(real, executors(real).get(taskId)!.sourceTask)
      real.inflight.push({ label: `turn ${marker}`, promise: turn, check: () => {} })
      lane.state = 'processing'
      lane.held = true
      return
    }
    const res = (await drive(real, turn, `turn ${marker}`)) as Awaited<ReturnType<Runtime['send']>>
    expect(res.status).toBe('waiting_approval')
    // The suspended run has returned before any decision can reach it.
    await driveUntil(real, () => suspendedKeys(real).has(key), `suspension of ${marker}`)
    recordDeliveries(real, executors(real).get(taskId)!.sourceTask)
    lane.state = 'waiting'
    lane.requestId = res.approval!.requestId
  }
  toString(): string {
    return `Admit(${this.lane}, ${this.plan})`
  }
}

class ReconcileCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly sender: Sender,
    readonly kind: ReconcileKind
  ) {}
  check(): boolean {
    return this.kind.t !== 'channelDenied' || CHANNEL_LANES[this.kind.lane].sender === this.sender
  }
  async run(m: Model, real: Real): Promise<void> {
    const liveLinkedUserId = this.kind.t === 'changed' ? `linked-x2-${real.counter++}` : null
    const reason = liveLinkedUserId === null ? 'identity_revoked' : 'identity_changed'
    const channelScope = this.kind.t === 'channelDenied' ? CHANNEL_LANES[this.kind.lane].chat : null
    const callSeq = real.seq++
    for (const id of Object.keys(CHANNEL_LANES) as ChannelLaneId[]) {
      const info = CHANNEL_LANES[id]
      const lane = m.lanes[id]
      if (info.sender !== this.sender) continue
      if (channelScope !== null && info.chat !== channelScope) continue
      if (lane.state === 'ended') {
        // R33 (filed, out of scope): an overlapping reconcile selects a processing target
        // again while the first one waits for it. Only the cost bound counts it.
        const earlier = real.targets.filter(t => t.lane === id).at(-1)
        if (earlier?.kind === 'processing' && executors(real).has(earlier.taskId)) {
          real.reselections.push(earlier.taskId)
        }
        continue
      }
      if (lane.state !== 'processing' && lane.state !== 'waiting') continue
      const executor = executors(real).get(lane.taskId!)!
      expect(executor).toBeDefined()
      if (lane.state === 'waiting') coverage.waitingTargets++
      else coverage.processingTargets++
      real.targets.push({
        lane: id,
        taskId: lane.taskId!,
        key: lane.key!,
        sessionId: executor.conversationId,
        kind: lane.state,
        reason,
        executor,
        callSeq,
      })
      lane.state = 'ended'
    }
    if (this.kind.t === 'channelDenied') m.denied.add(channelScope!)
    else m.live[this.sender] = liveLinkedUserId
    if (this.kind.t !== 'channelDenied') real.live[this.sender] = liveLinkedUserId
    const promise = real.rt.agent.reconcileChannelIdentity({
      medium: 'telegram',
      workspaceOrTargetKey:
        workspaceOrTargetKeyForIdentity(identity(this.sender === 'A' ? 'A1' : 'B1')) ?? null,
      providerUserId: SENDER_IDS[this.sender],
      providerDirectoryUserId: null,
      channelScope,
      liveLinkedUserId,
    })
    real.inflight.push({ label: this.toString(), promise, check: () => {} })
  }
  toString(): string {
    const kind = this.kind.t === 'channelDenied' ? `channelDenied(${this.kind.lane})` : this.kind.t
    return `Reconcile(${this.sender}, ${kind})`
  }
}

const CHANNEL_LANE_IDS: ChannelLaneId[] = ['A1', 'A2', 'B1']

/** The `pick`-th channel lane (cyclically) that satisfies `eligible`, chosen when the command runs. */
function pickLane(
  m: Readonly<Model>,
  pick: number,
  eligible: (lane: LaneModel) => boolean
): ChannelLaneId | null {
  const lanes = CHANNEL_LANE_IDS.filter(id => eligible(m.lanes[id]))
  return lanes.length === 0 ? null : lanes[pick % lanes.length]!
}

const hasRequest = (lane: LaneModel) => lane.requestId !== null
const isWaiting = (lane: LaneModel) => lane.state === 'waiting'

class DecideCmd implements fc.AsyncCommand<Model, Real> {
  lane: ChannelLaneId | null = null
  constructor(
    readonly pick: number,
    readonly decision: 'approve' | 'deny'
  ) {}
  check(m: Readonly<Model>): boolean {
    return pickLane(m, this.pick, hasRequest) !== null
  }
  async run(m: Model, real: Real): Promise<void> {
    this.lane = pickLane(m, this.pick, hasRequest)!
    const lane = m.lanes[this.lane]
    const { sender, chat } = CHANNEL_LANES[this.lane]
    const expected = lane.state === 'waiting'
    const requestId = lane.requestId!
    if (this.decision === 'approve') {
      const res = await drive(
        real,
        real.rt.agent.handleApproval(SENDER_IDS[sender], requestId, false, 'telegram', chat),
        `approve ${this.lane}`
      )
      expect(res.success).toBe(expected)
      if (!expected && lane.state === 'ended') coverage.refusedDecisionsOnEndedTargets++
      if (expected) {
        coverage.resumedApprovals++
        const taskId = lane.taskId!
        await driveUntil(real, () => !executors(real).has(taskId), `resumed ${this.lane}`)
        lane.state = 'idle'
      }
      return
    }
    const promise = real.rt.agent.handleDenial(SENDER_IDS[sender], requestId, 'telegram', chat)
    real.inflight.push({
      label: `deny ${this.lane}`,
      promise,
      check: value => expect((value as { success: boolean }).success).toBe(expected),
    })
    if (expected) {
      coverage.denials++
      lane.state = 'deciding'
    }
  }
  toString(): string {
    return `Decide(${this.lane ?? `#${this.pick}`}, ${this.decision})`
  }
}

class FireTimeoutCmd implements fc.AsyncCommand<Model, Real> {
  lane: ChannelLaneId | null = null
  constructor(readonly pick: number) {}
  check(m: Readonly<Model>): boolean {
    return pickLane(m, this.pick, hasRequest) !== null
  }
  async run(m: Model, real: Real): Promise<void> {
    this.lane = pickLane(m, this.pick, hasRequest)!
    const lane = m.lanes[this.lane]
    const before = approvalMap(real).has(lane.requestId!)
    expect(before).toBe(lane.state === 'waiting')
    ;(
      real.rt.agent as unknown as { handleApprovalTimeout(requestId: string): void }
    ).handleApprovalTimeout(lane.requestId!)
    if (lane.state === 'waiting') lane.state = 'deciding'
  }
  toString(): string {
    return `FireTimeout(${this.lane ?? `#${this.pick}`})`
  }
}

class CancelCmd implements fc.AsyncCommand<Model, Real> {
  lane: ChannelLaneId | null = null
  constructor(readonly pick: number) {}
  check(m: Readonly<Model>): boolean {
    return pickLane(m, this.pick, isWaiting) !== null
  }
  async run(m: Model, real: Real): Promise<void> {
    this.lane = pickLane(m, this.pick, isWaiting)!
    const lane = m.lanes[this.lane]
    real.cancelledKeys.add(lane.key!)
    real.rt.lifecycle.transition(lane.taskId!, 'cancelled', 'user_requested')
    lane.state = 'released'
  }
  toString(): string {
    return `Cancel(${this.lane ?? `#${this.pick}`})`
  }
}

class ReleaseLlmCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly lane: LaneId) {}
  check(m: Model): boolean {
    return m.lanes[this.lane].held
  }
  async run(m: Model, real: Real): Promise<void> {
    const lane = m.lanes[this.lane]
    releaseHold(real, lane.taskId!)
    lane.held = false
    if (lane.state === 'processing') {
      const taskId = lane.taskId!
      await driveUntil(real, () => !executors(real).has(taskId), `release of ${this.lane}`)
      lane.state = 'idle'
    }
  }
  toString(): string {
    return `ReleaseLlm(${this.lane})`
  }
}

class StepCmd implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(_m: Model, real: Real): Promise<void> {
    if (real.scheduler.count() > 0) await real.scheduler.waitNext(1)
  }
  toString(): string {
    return 'Step'
  }
}

class SettleCmd implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    await settleAndCheck(m, real)
  }
  toString(): string {
    return 'Settle'
  }
}

function releaseHold(real: Real, taskId: string): void {
  const lane = real.laneTasks.get(taskId)
  for (const [marker, gate] of real.holds) {
    if (lane && marker.startsWith(`x2m${lane}n`)) gate.release()
  }
}

/** Bring the system to rest, check every invariant, then move the model to rest. */
async function settleAndCheck(m: Model, real: Real): Promise<void> {
  for (const lane of Object.values(m.lanes)) {
    if (lane.held) {
      releaseHold(real, lane.taskId!)
      lane.held = false
    }
  }
  // One driver at a time: two concurrent `waitNext` calls can wait for the same task.
  const inflight = real.inflight.splice(0)
  const results: Array<{ f: Inflight; value: unknown }> = []
  for (const f of inflight) results.push({ f, value: await drive(real, f.promise, f.label) })
  let quiet = 0
  await driveUntil(
    real,
    () => {
      const busy =
        real.scheduler.count() > 0 ||
        real.rt.lifecycle.getStats().pending > 0 ||
        [...executors(real).values()].some(e => e.executorState === 'processing')
      quiet = busy ? 0 : quiet + 1
      return quiet >= 3
    },
    'rest'
  )
  for (const { f, value } of results) f.check(value)
  await checkInvariants(m, real)
  for (const lane of Object.values(m.lanes)) {
    if (lane.state === 'ended' || lane.state === 'deciding' || lane.state === 'released') {
      lane.state = 'idle'
    }
    if (lane.state === 'processing') lane.state = 'idle'
  }
  real.allTargets.push(...real.targets.splice(0))
}

async function rowsOf(real: Real, key: string) {
  await real.rt.storeHandle.persistQueue.drainSessionKey(key)
  return real.rt.storeHandle.worker.db
    .prepare(
      'SELECT id, state, end_reason, ended_at FROM sessions WHERE session_key = ? ORDER BY rowid'
    )
    .all(key) as Array<{
    id: string
    state: string
    end_reason: string | null
    ended_at: number | null
  }>
}

async function checkInvariants(m: Model, real: Real): Promise<void> {
  expect(real.scheduler.count()).toBe(0)
  const db = real.rt.storeHandle.worker.db
  const targets = [...real.allTargets, ...real.targets]

  // L-A, for the targets since the last rest.
  for (const t of real.targets) {
    expect(executors(real).has(t.taskId)).toBe(false)
    expect([...approvalMap(real).values()].some(e => e.taskId === t.taskId)).toBe(false)
    expect(real.rt.pendingTaskResults.get(t.taskId)).toBeUndefined()
    expect(suspendedKeys(real).has(t.key)).toBe(false)
    real.checking = true
    const completion = t.executor.waitForCompletion()
    real.checking = false
    const resolved = await Promise.race([
      completion.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 0)),
    ])
    expect(resolved).toBe(true)
    expect(t.sessionId).toBeDefined()
    const row = (await rowsOf(real, t.key)).find(r => r.id === t.sessionId)
    expect(row).toMatchObject({ state: 'ended', end_reason: expect.any(String) })
    expect(
      db
        .prepare('SELECT count(*) AS cnt FROM pending_approvals WHERE session_id = ?')
        .get(t.sessionId)
    ).toEqual({ cnt: 0 })
  }
  // Each target's row carries the reason of the first reconcile that selected it.
  for (const t of real.targets) {
    const first = targets.find(o => o.taskId === t.taskId)!
    const row = (await rowsOf(real, t.key)).find(r => r.id === t.sessionId)
    expect(row?.end_reason).toBe(first.reason)
  }

  // S-B: a reconcile ends only a session id a target held.
  const targetIds = new Set(targets.map(t => t.sessionId))
  for (const call of real.endCalls) {
    expect(targetIds.has(call.sessionId)).toBe(true)
    expect(targets.some(t => t.sessionId === call.sessionId && t.key === call.sessionKey)).toBe(
      true
    )
  }
  // S-F: a waiting target is ended exactly once.
  for (const t of targets.filter(o => o.kind === 'waiting')) {
    expect(real.endCalls.filter(c => c.sessionId === t.sessionId)).toHaveLength(1)
  }
  // Cost: the bounded wait runs only for processing targets, at most once per selection.
  const waitingTaskIds = new Set(targets.filter(t => t.kind === 'waiting').map(t => t.taskId))
  for (const taskId of real.waitCalls) expect(waitingTaskIds.has(taskId)).toBe(false)
  for (const taskId of new Set(real.waitCalls)) {
    const selections =
      targets.filter(t => t.taskId === taskId && t.kind === 'processing').length +
      real.reselections.filter(id => id === taskId).length
    expect(real.waitCalls.filter(id => id === taskId).length).toBeLessThanOrEqual(selections)
  }
  // S-A: no executor is resumed after its identity abort.
  for (const call of real.resumeCalls) expect(call.abortReason).toBeNull()
  // S-E: nothing is delivered from a target after the reconcile that aborted it.
  for (const t of targets) {
    const after = (real.deliveries.get(t.taskId) ?? []).filter(d => d.seq > t.callSeq)
    expect(after).toEqual([])
  }

  // Waiting lanes are still pending; every other lane holds no approval or key.
  const pending = real.rt.agent.getPendingApprovals().map(p => p.requestId)
  const expectedPending = Object.values(m.lanes)
    .filter(l => l.state === 'waiting')
    .map(l => l.requestId!)
  expect([...pending].sort()).toEqual([...expectedPending].sort())
  for (const lane of Object.values(m.lanes)) {
    if (lane.key === null) continue
    expect(suspendedKeys(real).has(lane.key)).toBe(lane.state === 'waiting')
  }

  // S-C and S-D over every row the run wrote.
  const rows = db
    .prepare('SELECT id, session_key, state, end_reason, ended_at FROM sessions')
    .all() as Array<{
    id: string
    session_key: string
    state: string
    end_reason: string | null
    ended_at: number | null
  }>
  for (const row of rows) {
    if (row.state === 'ended') {
      real.endedRowIds.add(row.id)
      continue
    }
    // S-D: an ended row never changes state again.
    expect(real.endedRowIds.has(row.id)).toBe(false)
    // S-C: a row that is not ended carries no end stamp.
    if (!real.cancelledKeys.has(row.session_key)) {
      expect({ end_reason: row.end_reason, ended_at: row.ended_at }).toEqual({
        end_reason: null,
        ended_at: null,
      })
    }
  }
}

function freshModel(): Model {
  const lane = (): LaneModel => ({
    state: 'idle',
    requestId: null,
    taskId: null,
    key: null,
    held: false,
  })
  return {
    lanes: { A1: lane(), A2: lane(), B1: lane(), C: lane() },
    live: { A: 'linked-x2-a', B: 'linked-x2-b' },
    denied: new Set(),
  }
}

function createReal(scheduler: fc.Scheduler, dbPath: string): Real {
  const base = {
    scheduler,
    live: { A: 'linked-x2-a', B: 'linked-x2-b' } as Record<Sender, string | null>,
    holds: new Map<string, Gate>(),
    counter: 0,
    seq: 0,
    inflight: [] as Inflight[],
    targets: [] as TargetRecord[],
    allTargets: [] as TargetRecord[],
    endCalls: [] as Real['endCalls'],
    waitCalls: [] as string[],
    resumeCalls: [] as Real['resumeCalls'],
    deliveries: new Map() as Real['deliveries'],
    cancelledKeys: new Set<string>(),
    endedRowIds: new Set<string>(),
    laneTasks: new Map<string, LaneId>(),
    reselections: [] as string[],
    checking: false,
  }
  const real = { ...base, rt: undefined as unknown as Runtime } as Real
  real.rt = buildRuntime(real, dbPath)
  current = real
  return real
}

/** Abrupt end of the run: clear the approval timers and close the store. */
async function crash(real: Real): Promise<void> {
  for (const gate of real.holds.values()) gate.release()
  for (const entry of approvalMap(real).values()) {
    if (entry.timerId) clearTimeout(entry.timerId as ReturnType<typeof setTimeout>)
  }
  approvalMap(real).clear()
  await real.rt.storeHandle.shutdown()
  current = null
}

function installPrototypeSpies(): void {
  const waitForCompletion = TaskExecutor.prototype.waitForCompletion
  vi.spyOn(TaskExecutor.prototype, 'waitForCompletion').mockImplementation(function (
    this: TaskExecutor
  ) {
    if (current && !current.checking) current.waitCalls.push(this.sourceTask.id)
    return waitForCompletion.call(this)
  })
  const resumeAfterApproval = TaskExecutor.prototype.resumeAfterApproval
  vi.spyOn(TaskExecutor.prototype, 'resumeAfterApproval').mockImplementation(function (
    this: TaskExecutor,
    ...args: Parameters<TaskExecutor['resumeAfterApproval']>
  ) {
    current?.resumeCalls.push({
      taskId: this.sourceTask.id,
      abortReason: (this as unknown as { identityAbortReason: unknown }).identityAbortReason,
    })
    return resumeAfterApproval.apply(this, args)
  })
}

async function runAndCheck(m: Model, real: Real, cmds: Iterable<fc.AsyncCommand<Model, Real>>) {
  await fc.asyncModelRun(() => ({ model: m, real }), cmds)
  await settleAndCheck(m, real)
}

/** A reconcile of the sender of a lane that is processing or waiting, picked when it runs. */
class TargetedReconcileCmd implements fc.AsyncCommand<Model, Real> {
  inner: ReconcileCmd | null = null
  constructor(
    readonly pick: number,
    readonly kind: ReconcileKind['t']
  ) {}
  check(m: Readonly<Model>): boolean {
    return pickLane(m, this.pick, l => l.state === 'processing' || l.state === 'waiting') !== null
  }
  async run(m: Model, real: Real): Promise<void> {
    const lane = pickLane(m, this.pick, l => l.state === 'processing' || l.state === 'waiting')!
    const kind: ReconcileKind =
      this.kind === 'channelDenied' ? { t: 'channelDenied', lane } : { t: this.kind }
    this.inner = new ReconcileCmd(CHANNEL_LANES[lane].sender, kind)
    await this.inner.run(m, real)
  }
  toString(): string {
    return this.inner?.toString() ?? `TargetedReconcile(#${this.pick}, ${this.kind})`
  }
}

const laneArb = fc.constantFrom<LaneId>('A1', 'A2', 'B1', 'C')
const channelLaneArb = fc.constantFrom<ChannelLaneId>('A1', 'A2', 'B1')
const admitArb = fc
  .record({
    lane: laneArb,
    plan: fc.constantFrom<Plan>('suspends', 'suspends', 'holds', 'completes'),
  })
  .map(x => new AdmitCmd(x.lane, x.plan))
const reconcileArb = fc
  .record({
    sender: fc.constantFrom<Sender>('A', 'B'),
    kind: fc.oneof(
      fc.constant<ReconcileKind>({ t: 'revoked' }),
      fc.constant<ReconcileKind>({ t: 'changed' }),
      channelLaneArb.map<ReconcileKind>(lane => ({ t: 'channelDenied', lane }))
    ),
  })
  .map(x => new ReconcileCmd(x.sender, x.kind))
const pickArb = fc.nat({ max: 2 })
const targetedReconcileArb = fc
  .record({
    pick: pickArb,
    kind: fc.constantFrom<ReconcileKind['t']>('revoked', 'changed', 'channelDenied'),
  })
  .map(x => new TargetedReconcileCmd(x.pick, x.kind))
const decideArb = fc
  .record({
    pick: pickArb,
    decision: fc.constantFrom<'approve' | 'deny'>('approve', 'deny'),
  })
  .map(x => new DecideCmd(x.pick, x.decision))
// Admissions, reconciles and decisions are listed more than once so that most sequences
// reach a reconcile over an admitted lane and a decision after it.
const commandArb = fc.commands(
  [
    admitArb,
    admitArb,
    admitArb,
    reconcileArb,
    targetedReconcileArb,
    targetedReconcileArb,
    decideArb,
    decideArb,
    pickArb.map(pick => new FireTimeoutCmd(pick)),
    pickArb.map(pick => new CancelCmd(pick)),
    laneArb.map(lane => new ReleaseLlmCmd(lane)),
    fc.constant(new StepCmd()),
    fc.constant(new SettleCmd()),
  ],
  { maxCommands: 24, size: 'max' }
)

describe('X2: channel reconcile over waiting and processing targets (model)', () => {
  const origEnableApproval = config.enableApproval
  let tmpRoot: string

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-x2-model-'))
    config.enableApproval = true
    installPrototypeSpies()
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    current = null
    vi.restoreAllMocks()
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it(
    'keeps L-A, L-B, S-A, S-B, S-C, S-D, S-E, S-F and the cost bound at rest',
    { timeout: 300_000 },
    async () => {
      let runs = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandArb, async (s, cmds) => {
          const dir = await fs.mkdtemp(path.join(tmpRoot, 'run-'))
          const real = createReal(s, path.join(dir, 'state.db'))
          const model = freshModel()
          runs++
          try {
            await runAndCheck(model, real, cmds)
          } finally {
            await crash(real)
          }
        }),
        {
          numRuns: 150,
          seed: 1640200,
          interruptAfterTimeLimit: 240_000,
          markInterruptAsFailure: true,
        }
      )
      // Witness: the property ran its command sequences and reached every kind of target.
      expect(runs).toBeGreaterThanOrEqual(150)
      console.info('X2 model coverage', JSON.stringify(coverage))
      expect(coverage.waitingTargets).toBeGreaterThan(0)
      expect(coverage.processingTargets).toBeGreaterThan(0)
      expect(coverage.refusedDecisionsOnEndedTargets).toBeGreaterThan(0)
      expect(coverage.resumedApprovals).toBeGreaterThan(0)
      expect(coverage.denials).toBeGreaterThan(0)
    }
  )

  it(
    'a decision on a waiting target fails while the reconcile awaits a processing target ahead of it; another sender resumes',
    { timeout: 60_000 },
    async () => {
      const [scheduler] = fc.sample(fc.scheduler(), { numRuns: 1, seed: 1640201 })
      const real = createReal(scheduler!, path.join(tmpRoot, 'example.db'))
      const model = freshModel()
      try {
        // P (sender A, processing) is admitted ahead of W (sender A, waiting); Z is sender B.
        await new AdmitCmd('A2', 'holds').run(model, real)
        await new AdmitCmd('A1', 'suspends').run(model, real)
        await new AdmitCmd('B1', 'suspends').run(model, real)
        const p = model.lanes.A2
        const w = model.lanes.A1
        const z = model.lanes.B1
        const pTaskId = p.taskId!
        const zTaskId = z.taskId!
        await new ReconcileCmd('A', { t: 'revoked' }).run(model, real)
        // The reconcile is in its bounded wait for P (P's LLM call is held).
        await driveUntil(real, () => real.waitCalls.includes(pTaskId), 'the wait for P')
        const approveW = await real.rt.agent.handleApproval(
          SENDER_IDS.A,
          w.requestId!,
          false,
          'telegram',
          CHANNEL_LANES.A1.chat
        )
        expect(approveW).toEqual({
          success: false,
          error: `No pending approval for request ${w.requestId}`,
          code: 'approval_not_pending',
        })
        // A1 and B1 hold requests; pick 1 is B1.
        const approveZ = new DecideCmd(1, 'approve')
        await approveZ.run(model, real)
        expect(approveZ.lane).toBe('B1')
        expect(real.resumeCalls.map(c => c.taskId)).toEqual([zTaskId])
        const wTarget = real.targets.find(t => t.lane === 'A1')!
        const pTarget = real.targets.find(t => t.lane === 'A2')!
        const zKey = z.key!
        const zRowsBefore = await rowsOf(real, zKey)
        await settleAndCheck(model, real)
        expect(
          (await rowsOf(real, pTarget.key)).find(r => r.id === pTarget.sessionId)
        ).toMatchObject({ state: 'ended', end_reason: 'identity_revoked' })
        expect(
          (await rowsOf(real, wTarget.key)).find(r => r.id === wTarget.sessionId)
        ).toMatchObject({ state: 'ended', end_reason: 'identity_revoked' })
        expect((await rowsOf(real, zKey)).map(r => r.id)).toEqual(zRowsBefore.map(r => r.id))
        expect((await rowsOf(real, zKey)).every(r => r.state !== 'ended')).toBe(true)
      } finally {
        await crash(real)
      }
    }
  )
})
