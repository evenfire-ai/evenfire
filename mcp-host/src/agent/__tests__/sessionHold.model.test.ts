/**
 * Model test of the session hold (session-lock plan r4, C6 "Model-based test").
 *
 * The session processor, agent, task executor, conversation manager, task
 * lifecycle, message queue, cron scheduler and cron dispatch are real. The
 * store is the real SQLite store behind the pod harness's crashable worker,
 * so a Restart boots through the real cold-start loader. Only the LLM, the
 * channel callback, the HTTP tool's network call, the MCP manager and the GFS
 * retention store are doubled.
 *
 * `fc.scheduler()` holds every boundary promise: the durable resolution of a
 * decision, the approved HTTP tool and the retention settle. The worker gate
 * holds every store write (a suspension write included) until a Commit.
 *
 * The reference model is built without reading the executor result: for each
 * key, the executors that suspended under the key their task was dispatched
 * under, or were rehydrated under their persisted session key, and whose
 * completion has not resolved.
 */
import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { requestPinned } from '../../core/net/ssrf'
import type { ChatMessage, Conversation } from '../../core/types'
import { FinishReason } from '../../core/types'
import type { SingleTurnProvider } from '../../llm/types'
import type { Task } from '../../queue/types'
import type { IncomingMessage } from '../../server/types'
import { type PendingCronResult, wireCronDispatch } from '../cronDispatch'
import { CronScheduler } from '../cronScheduler'
import { type TaskExecutor, resolveTaskSessionKey } from '../taskExecutor'
import {
  CHAT,
  MCP_TOOL,
  type PersistRecord,
  type Pod,
  approvalMapOf,
  crashableHandle,
  executorOf,
  forgetHandle,
  harnessDbPath,
  harnessDir,
  isSuspended,
  keyOf,
  lastTransition,
  pod,
  rpc,
  send,
  setHarnessDbPath,
  stopPod,
  telegram,
  toolCallFor,
  usePodHarness,
} from './support/podHarness'

// The HTTP tool's network boundary.
vi.mock('../../core/net/ssrf', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/net/ssrf')>()
  return {
    ...actual,
    resolvePinnedPublicIp: vi.fn(async () => '203.0.113.10'),
    requestPinned: vi.fn(async () => ({ statusCode: 200, body: 'http-ok' })),
  }
})

usePodHarness()

type Session = 'tg' | 'desk'
type Kind = 'gated' | 'mcp'

function sessionMessage(session: Session, content: string): IncomingMessage {
  return session === 'tg' ? telegram('ann', content) : rpc('user-9', 'chat-9', content)
}

function sessionKeyOf(session: Session): string {
  return keyOf(sessionMessage(session, 'key'))
}

/** Witnesses across all runs that each window was exercised. */
interface Stats {
  stopsDuringSuspendWrite: number
  stopsWhileWaiting: number
  stopsBeforeConsumption: number
  stopsAfterConsumption: number
  timeouts: number
  timeoutsWithQueued: number
  denies: number
  /** Approvals whose handler answered success: the request was consumed and the run resumed. */
  approvesResumed: number
  secondCards: number
  cronCardsWithOrigin: number
  cronCardsWithoutOrigin: number
  restartsWithPending: number
  restartsWithPendingCronWithoutOrigin: number
  maxScheduled: number
}

interface Real {
  p: Pod
  s: fc.Scheduler
  tag: string
  persists: PersistRecord[]
  inflight: Array<{ promise: Promise<unknown>; done: boolean }>
  tasks: Task[]
  /** Tasks the last boot rehydrated: they wait on a card and were never queued in this pod. */
  rehydrated: Task[]
  texts: Map<string, string>
  counter: number
  /** The key each task was enqueued under (the processor's dispatch key). */
  dispatchKey: Map<string, string>
  /** Reference model: the key each holder suspended or was rehydrated under. */
  heldKey: Map<TaskExecutor, string>
  /** Reference model: executors whose completion resolved. */
  completed: Set<TaskExecutor>
  /** The latest executor of each task. */
  executors: Map<string, TaskExecutor>
  /** Approved HTTP calls the scheduler holds, by the call's arguments. */
  heldTools: Set<string>
  /** Request ids seen per task, and every request seen. */
  requestsOf: Map<string, Set<string>>
  seenRequests: Set<string>
  /** The task of the latest approval: a Stop may target its resume. */
  lastApproved?: string
  /** Tasks whose cancel a command requested (Stop). */
  stopped: Set<string>
  violations: string[]
  stats: Stats
}

type Model = Record<string, never>

function holders(r: Real, key: string): TaskExecutor[] {
  return [...r.heldKey]
    .filter(([executor, k]) => k === key && !r.completed.has(executor))
    .map(([executor]) => executor)
}

function knownKeys(r: Real): string[] {
  return [
    ...new Set([
      sessionKeyOf('tg'),
      sessionKeyOf('desk'),
      ...r.dispatchKey.values(),
      ...r.heldKey.values(),
    ]),
  ]
}

/** A promise that never settles when its pod crashed first. */
function frozenIfDead<T>(p: Pod, promise: Promise<T>): Promise<T> {
  const never = new Promise<T>(() => undefined)
  return promise.then(
    value => (p.dead ? never : value),
    err => (p.dead ? never : Promise.reject(err))
  )
}

/** Records every executor and the key it holds under (the reference model). */
function observe(r: Real, p: Pod): void {
  const agent = p.agent as unknown as {
    createTaskExecutor: (...args: unknown[]) => TaskExecutor
    executeTask: (task: Task) => Promise<unknown>
  }
  const create = agent.createTaskExecutor.bind(p.agent)
  agent.createTaskExecutor = (...args: unknown[]) => {
    const executor = create(...args)
    r.executors.set(executor.sourceTask.id, executor)
    void executor.waitForCompletion().then(() => {
      r.completed.add(executor)
    })
    return executor
  }
  const execute = agent.executeTask.bind(p.agent)
  agent.executeTask = async (task: Task) => {
    const result = await execute(task)
    const executor = r.executors.get(task.id)
    if (executor?.executorState === 'waiting_approval') {
      const key = r.dispatchKey.get(task.id)
      if (key === undefined) r.violations.push(`no dispatch key for ${task.id}`)
      else addHolder(r, executor, key)
    }
    return result
  }
  const enqueue = p.processor.enqueue.bind(p.processor)
  p.processor.enqueue = (key: string, task: Task) => {
    r.dispatchKey.set(task.id, key)
    return enqueue(key, task)
  }
  // I-S1: no task of K starts while the model holds K.
  p.processor.on('task:started', (e: { sessionKey: string; task: Task }) => {
    if (p.dead) return
    if (holders(r, e.sessionKey).length > 0) {
      r.violations.push(`I-S1: ${e.task.id} started under held ${e.sessionKey}`)
    }
  })
  // I-S3: a resumed run's cancelTurn lands only on the turn of a task whose cancel was requested.
  const manager = p.agent.getConversationManager()
  const cancelTurn = manager.cancelTurn.bind(manager)
  manager.cancelTurn = (conv: Conversation, ...rest: unknown[]) => {
    const active = conv.activeTaskId
    if (active !== undefined && !r.stopped.has(active)) {
      r.violations.push(`I-S3: cancelTurn landed on the turn of ${active}`)
    }
    return (cancelTurn as (...a: unknown[]) => unknown)(conv, ...rest) as ReturnType<
      typeof manager.cancelTurn
    >
  }
}

function addHolder(r: Real, executor: TaskExecutor, key: string): void {
  if (r.completed.has(executor)) return
  r.heldKey.set(executor, key)
  // I-S2: at most one unresolved holder per key.
  if (holders(r, key).length > 1) r.violations.push(`I-S2: two holders of ${key}`)
}

/** An MCP manager whose tool asks to connect its server on every other call. */
function mcpManager() {
  let calls = 0
  return {
    getAllTools: () => [
      {
        name: MCP_TOOL,
        description: 'List the boards',
        inputSchema: { type: 'object' },
        serverName: 'monday-server',
      },
    ],
    callTool: vi.fn(async () => {
      calls += 1
      return calls % 2 === 1
        ? {
            toolName: MCP_TOOL,
            result: 'MCP server monday-server auth failed (401)',
            isError: true,
            connectRequired: { mcpServerName: 'monday-server' },
          }
        : { toolName: MCP_TOOL, result: 'boards: A, B', isError: false }
    }),
  }
}

/** A pod whose boundaries go through the scheduler and whose store commits on Commit. */
function modelPod(r: Real, generation: number): Pod {
  const { handle, gate } = crashableHandle(harnessDbPath())
  const p = pod({ persists: r.persists, handle, generation })
  p.gate = gate
  const hold = (label: string) => frozenIfDead(p, r.s.schedule(Promise.resolve(), label))
  p.holdResolution = result => hold('persistApprovalResolved').then(() => result)
  p.agent.setGfsDownloadStore({
    isAvailable: () => true,
    releaseReceiptOwner: () => hold('releaseReceiptOwner'),
  } as never)
  p.agent.setMcpManager(mcpManager() as never)
  // A fired cron task's user turn names its job: the LLM answers it with a
  // cron_manage create call, which the stateless cron gate turns into a card.
  const llm = (p.agent as unknown as { llmProvider: SingleTurnProvider }).llmProvider
  const answer = vi.mocked(llm.completeSingleTurnWithTools)
  const base = answer.getMockImplementation()!
  answer.mockImplementation(async (messages: ChatMessage[], ...rest: unknown[]) => {
    const last = messages[messages.length - 1]
    const lastUser = [...messages].reverse().find(m => m.role === 'user')
    const raw = typeof lastUser?.content === 'string' ? lastUser.content : ''
    const text = raw.split('</turn-context>').pop()!.trim()
    if (text.startsWith('Scheduled task triggered:') && last?.role !== 'tool') {
      return {
        content: null,
        tool_calls: [toolCallFor(`cron ${text}`)!],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        finish_reason: FinishReason.ToolUse,
      }
    }
    return (base as (...a: unknown[]) => ReturnType<typeof base>)(messages, ...rest)
  })
  const cron = new CronScheduler(p.queue, { allowEnabledJobs: false })
  p.agent.setCronScheduler(cron)
  ;(p as unknown as { cron: CronScheduler }).cron = cron
  observe(r, p)
  wireCronDispatch(cron, {
    sessionProcessor: p.processor,
    pendingCronResults: new Map<string, PendingCronResult>(),
    sanitizeAttachments: attachments => attachments,
  })
  vi.mocked(requestPinned).mockImplementation(async (...args: unknown[]) => {
    const call = JSON.stringify(args)
    r.heldTools.add(call)
    try {
      await hold('requestPinned')
    } finally {
      r.heldTools.delete(call)
    }
    return { statusCode: 200, body: 'http-ok' } as never
  })
  return p
}

function track(r: Real, promise: Promise<unknown>): void {
  const entry = { promise, done: false }
  const mark = () => {
    entry.done = true
  }
  promise.then(mark, mark)
  r.inflight.push(entry)
}

async function pause(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 2))
}

/** Counts new cards: cron cards by origin, and a second card of the same task. */
function noteCards(r: Real): void {
  for (const [requestId, entry] of approvalMapOf(r.p)) {
    if (r.seenRequests.has(requestId)) continue
    r.seenRequests.add(requestId)
    const task = executorOf(r.p, entry.taskId)?.sourceTask
    if (task === undefined) continue
    const seen = r.requestsOf.get(task.id) ?? new Set<string>()
    seen.add(requestId)
    r.requestsOf.set(task.id, seen)
    if (seen.size === 2) r.stats.secondCards += 1
    if (task.source === 'cron') {
      if (task.sourceMessage) r.stats.cronCardsWithOrigin += 1
      else r.stats.cronCardsWithoutOrigin += 1
    }
  }
}

/** I-L2 and I-S2 after every command, with microtasks drained. */
function checkInFlight(r: Real): void {
  noteCards(r)
  expect(r.violations, 'safety violations').toEqual([])
  for (const key of knownKeys(r)) {
    expect(isSuspended(r.p, key), `I-L2: hold of ${key}`).toBe(holders(r, key).length > 0)
  }
}

/** The pending request of a key, as a decision finds it. */
function pendingOf(
  r: Real,
  key: string
): { requestId: string; executor: TaskExecutor } | undefined {
  for (const [requestId, entry] of approvalMapOf(r.p)) {
    const executor = executorOf(r.p, entry.taskId)
    if (executor?.executorState === 'waiting_approval' && r.heldKey.get(executor) === key) {
      return { requestId, executor }
    }
  }
  return undefined
}

function queuedUnder(r: Real, key: string): number {
  const queues = (r.p.processor as unknown as { sessionQueues: Map<string, Task[]> }).sessionQueues
  return queues.get(key)?.length ?? 0
}

abstract class Command implements fc.AsyncCommand<Model, Real> {
  check = () => true
  abstract act(r: Real): Promise<void> | void
  async run(_m: Model, r: Real): Promise<void> {
    await this.act(r)
    await pause()
    checkInFlight(r)
  }
}

class MessageCommand extends Command {
  constructor(
    readonly session: Session,
    readonly kind: Kind
  ) {
    super()
  }
  act(r: Real): void {
    r.counter += 1
    const text = `${this.kind} ${r.tag} ${this.session} n${r.counter}x`
    const task = send(r.p, sessionMessage(this.session, text))
    r.texts.set(task.id, text)
    r.tasks.push(task)
  }
  toString = () => `Message(${this.session}, ${this.kind})`
}

class CronFireCommand extends Command {
  constructor(readonly withOrigin: boolean) {
    super()
  }
  act(r: Real): void {
    r.counter += 1
    const text = `cron ${r.tag} n${r.counter}x`
    const cron = (r.p as unknown as { cron: CronScheduler }).cron
    const job = cron.createJob(
      `job-${r.tag}-${r.counter}`,
      '0 9 * * 1',
      text,
      'model',
      this.withOrigin ? { channelType: 'telegram', channelId: CHAT, sender: 'ann' } : undefined
    )
    expect(job).not.toBeNull()
    const task = cron.triggerJob(job!.id)
    expect(task).not.toBeNull()
    r.texts.set(task!.id, text)
    r.tasks.push(task!)
  }
  toString = () => `CronFire(${this.withOrigin ? 'origin' : 'no origin'})`
}

class DecideCommand extends Command {
  constructor(
    readonly pick: number,
    readonly decision: 'approve' | 'deny' | 'timeout' | 'raise'
  ) {
    super()
  }
  act(r: Real): void {
    const waiting = knownKeys(r)
      .map(key => ({ key, pending: pendingOf(r, key) }))
      .filter(x => x.pending !== undefined)
    if (waiting.length === 0) return
    const { key, pending } = waiting[this.pick % waiting.length]
    const { requestId, executor } = pending!
    const msg = executor.sourceTask.sourceMessage
    const sender = msg?.sender ?? 'system'
    if (this.decision === 'approve') {
      r.lastApproved = executor.sourceTask.id
      track(
        r,
        r.p.agent
          .handleApproval(sender, requestId, false, msg?.channelType, msg?.channelId)
          .then(result => {
            // The approval was consumed and the run resumed.
            if (result.success) r.stats.approvesResumed += 1
          })
      )
    } else if (this.decision === 'deny') {
      r.stats.denies += 1
      track(r, r.p.agent.handleDenial(sender, requestId, msg?.channelType, msg?.channelId))
    } else if (this.decision === 'timeout') {
      r.stats.timeouts += 1
      if (queuedUnder(r, key) > 0) r.stats.timeoutsWithQueued += 1
      ;(
        r.p.agent as unknown as { handleApprovalTimeout: (id: string) => void }
      ).handleApprovalTimeout(requestId)
    } else {
      // X18: the entry a raise to an effective allow_all calls.
      r.stopped.add(executor.sourceTask.id)
      track(r, r.p.agent.cancelWaitingApprovalForModeRaise(key))
    }
  }
  toString = () => `${this.decision}(${this.pick})`
}

class StopCommand extends Command {
  constructor(readonly pick: number) {
    super()
  }
  act(r: Real): void {
    // A user cancel of a rehydrated task answers not found (bootSessionLock S29):
    // Stop picks only tasks this pod dispatched.
    const live = r.tasks.filter(task => {
      const status = lastTransition(r.p, task.id).status
      return status !== 'completed' && status !== 'cancelled' && status !== 'failed'
    })
    if (live.length === 0) return
    // Even picks prefer a task that has an executor, so stops land in its windows.
    // The model's own record: a resuming executor has left the agent's maps.
    const running = live.filter(task => {
      const executor = r.executors.get(task.id)
      return executor !== undefined && !r.completed.has(executor)
    })
    // A pick of 0 targets the task of the latest approval, so stops land in its resume.
    const resuming = running.filter(task => task.id === r.lastApproved)
    const from =
      this.pick === 0 && resuming.length > 0
        ? resuming
        : this.pick % 2 === 0 && running.length > 0
          ? running
          : live
    const task = from[Math.floor(this.pick / 2) % from.length]
    const executor = r.executors.get(task.id)
    if (executor !== undefined && !r.completed.has(executor)) {
      const conversationId = (executor as unknown as { conversation?: Conversation }).conversation
        ?.id
      const open = (method: string) =>
        r.persists.some(
          x =>
            x.pod === r.p.generation &&
            x.method === method &&
            x.conversationId === conversationId &&
            x.settled === undefined &&
            (method !== 'persistApprovalResolved' || x.args[1] === 'approve')
        )
      const mark = encodeURIComponent(r.texts.get(task.id) ?? '')
      if ([...r.heldTools].some(call => call.includes(mark))) r.stats.stopsAfterConsumption += 1
      else if (open('persistApprovalResolved')) r.stats.stopsBeforeConsumption += 1
      else if (executor.executorState === 'waiting_approval') r.stats.stopsWhileWaiting += 1
      else if (open('persistSuspend')) r.stats.stopsDuringSuspendWrite += 1
    }
    r.stopped.add(task.id)
    r.p.lifecycle.transition(task.id, 'cancelled', 'user_requested')
  }
  toString = () => `Stop(${this.pick})`
}

class StepCommand extends Command {
  async act(r: Real): Promise<void> {
    r.stats.maxScheduled = Math.max(r.stats.maxScheduled, r.s.count())
    if (r.s.count() > 0) await r.s.waitNext(1)
  }
  toString = () => 'Step'
}

class CommitCommand extends Command {
  constructor(readonly count: number) {
    super()
  }
  act(r: Real): void {
    r.p.gate!.release(this.count)
  }
  toString = () => `Commit(${this.count})`
}

/** A restart at rest: a new pod over the same store, booted by the real cold-start loader. */
class RestartCommand extends Command {
  async act(r: Real): Promise<void> {
    await toRest(r)
    const old = r.p
    const pending = old.agent.getPendingApprovals()
    if (pending.length > 0) r.stats.restartsWithPending += 1
    if (
      pending.some(a => {
        const task = executorOf(old, approvalMapOf(old).get(a.requestId)!.taskId)!.sourceTask
        return task.source === 'cron' && task.sourceMessage === undefined
      })
    ) {
      r.stats.restartsWithPendingCronWithoutOrigin += 1
    }
    old.dead = true
    old.gate!.dead = true
    old.gate!.held.length = 0
    old.handle.worker.db.close()
    forgetHandle(old.handle)
    r.inflight = r.inflight.filter(entry => entry.done)
    r.tasks = []
    r.rehydrated = []
    r.heldKey.clear()
    r.p = modelPod(r, old.generation + 1)
    await r.p.agent.bootstrap()
    // The model: each rehydrated executor holds its persisted session key.
    for (const [, entry] of approvalMapOf(r.p)) {
      const executor = executorOf(r.p, entry.taskId)!
      addHolder(r, executor, executor.sessionKey!)
      r.rehydrated.push(executor.sourceTask)
    }
    r.p.gate!.open = false
  }
  toString = () => 'Restart'
}

/**
 * A rehydrated task is not registered with the new pod's lifecycle: it is at
 * rest when its executor completed or waits on its card.
 */
function rehydratedAtRest(r: Real, task: Task): boolean {
  const executor = r.executors.get(task.id)!
  return r.completed.has(executor) || executor.executorState === 'waiting_approval'
}

function terminal(r: Real, task: Task): boolean {
  const status = lastTransition(r.p, task.id).status
  return status === 'completed' || status === 'cancelled' || status === 'failed'
}

/** Releases every held boundary and write until nothing is pending and every task stopped moving. */
async function toRest(r: Real): Promise<void> {
  let quiet = 0
  for (let i = 0; i < 500; i++) {
    const gate = r.p.gate!
    if (r.s.count() > 0 || gate.held.length > 0) {
      gate.release(gate.held.length)
      if (r.s.count() > 0) await r.s.waitNext(r.s.count())
      else await pause()
      quiet = 0
      continue
    }
    await new Promise(resolve => setTimeout(resolve, 5))
    const settled =
      r.inflight.every(entry => entry.done) &&
      r.persists.every(x => x.pod !== r.p.generation || x.settled !== undefined) &&
      r.tasks.every(
        task =>
          terminal(r, task) ||
          executorOf(r.p, task.id)?.executorState === 'waiting_approval' ||
          (lastTransition(r.p, task.id).status === 'pending' &&
            isSuspended(r.p, r.dispatchKey.get(task.id)!))
      ) &&
      r.rehydrated.every(task => rehydratedAtRest(r, task))
    quiet = settled && r.s.count() === 0 ? quiet + 1 : 0
    if (quiet >= 3) return
  }
  throw new Error('the system did not come to rest')
}

async function checkAtRest(r: Real): Promise<void> {
  await toRest(r)
  await Promise.all(r.inflight.map(entry => entry.promise))
  checkInFlight(r)
  // I-L1: K is held iff a holder of K waits on its card and is not aborted.
  for (const key of knownKeys(r)) {
    const waiting = holders(r, key).filter(
      e => e.executorState === 'waiting_approval' && !e.signal.aborted
    )
    expect(isSuspended(r.p, key), `I-L1: hold of ${key}`).toBe(waiting.length > 0)
  }
  // I-L3: every task is terminal, waits on its card, or is queued under a held key.
  for (const task of r.tasks) {
    const executor = executorOf(r.p, task.id)
    const ok =
      terminal(r, task) ||
      executor?.executorState === 'waiting_approval' ||
      (lastTransition(r.p, task.id).status === 'pending' &&
        isSuspended(r.p, r.dispatchKey.get(task.id)!))
    expect(ok, `I-L3: task ${task.id} (${r.texts.get(task.id)})`).toBe(true)
    // The dispatch key is the key the executor derives for the task.
    expect(r.dispatchKey.get(task.id), `dispatch key of ${task.id}`).toBe(
      resolveTaskSessionKey(task)
    )
  }
  for (const task of r.rehydrated) {
    expect(rehydratedAtRest(r, task), `I-L3: rehydrated task ${task.id}`).toBe(true)
  }
}

const pickArb = fc.nat({ max: 7 })
const sessionArb = fc.constantFrom<Session>('tg', 'desk')
const messageArb = fc
  .tuple(sessionArb, fc.constantFrom<Kind>('gated', 'gated', 'mcp'))
  .map(([session, kind]) => new MessageCommand(session, kind))
const cronArb = fc.boolean().map(withOrigin => new CronFireCommand(withOrigin))
const decideArb = fc
  .tuple(
    pickArb,
    fc.constantFrom(
      'approve' as const,
      'approve' as const,
      'deny' as const,
      'timeout' as const,
      'raise' as const
    )
  )
  .map(([pick, decision]) => new DecideCommand(pick, decision))
const stopArb = pickArb.map(pick => new StopCommand(pick))
const stepArb = fc.constant(new StepCommand())
const commitArb = fc
  .oneof(fc.integer({ min: 1, max: 3 }), fc.constant(Number.MAX_SAFE_INTEGER))
  .map(count => new CommitCommand(count))
// fc.commands picks each listed arbitrary with the same weight: the repeats set the mix.
const commands = [
  messageArb,
  messageArb,
  cronArb,
  decideArb,
  decideArb,
  decideArb,
  stopArb,
  stopArb,
  stopArb,
  stepArb,
  stepArb,
  stepArb,
  commitArb,
  commitArb,
  commitArb,
]
// A Restart is a quarter as likely as each entry above, so the live pod's
// approvals often resume and Stop reaches the two resume windows.
const commandsWithRestart = [
  ...commands,
  ...commands,
  ...commands,
  ...commands,
  fc.constant(new RestartCommand()),
]

/**
 * The model always runs with seed 20261204 (150 runs), on which every witness
 * below is reached. `SESSION_HOLD_MODEL_SEED` overrides it to replay a failure;
 * another seed may not reach every witness.
 */
const SEED = Number(process.env.SESSION_HOLD_MODEL_SEED ?? 20261204)

describe('session hold model (X2, X3, I-L1 to I-L3, I-S1 to I-S3)', () => {
  it('a key is held exactly while a holder of it has not completed', async () => {
    const stats: Stats = {
      stopsDuringSuspendWrite: 0,
      stopsWhileWaiting: 0,
      stopsBeforeConsumption: 0,
      stopsAfterConsumption: 0,
      timeouts: 0,
      timeoutsWithQueued: 0,
      denies: 0,
      approvesResumed: 0,
      secondCards: 0,
      cronCardsWithOrigin: 0,
      cronCardsWithoutOrigin: 0,
      restartsWithPending: 0,
      restartsWithPendingCronWithoutOrigin: 0,
      maxScheduled: 0,
    }
    const savedStateless = appConfig.statelessLifecycle
    appConfig.statelessLifecycle = true
    let run = 0
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(commandsWithRestart, { size: '+1' }),
          async (s, cmds) => {
            run += 1
            setHarnessDbPath(path.join(harnessDir(), `hold-model-${run}.db`))
            const r: Real = {
              p: undefined as unknown as Pod,
              s,
              tag: `r${run}`,
              persists: [],
              inflight: [],
              tasks: [],
              rehydrated: [],
              texts: new Map(),
              counter: 0,
              dispatchKey: new Map(),
              heldKey: new Map(),
              completed: new Set(),
              executors: new Map(),
              heldTools: new Set(),
              requestsOf: new Map(),
              seenRequests: new Set(),
              stopped: new Set(),
              violations: [],
              stats,
            }
            r.p = modelPod(r, 1)
            r.p.gate!.open = false
            try {
              await fc.asyncModelRun(() => ({ model: {}, real: r }), cmds)
              await checkAtRest(r)
            } finally {
              while (s.count() > 0 || r.p.gate!.held.length > 0) {
                r.p.gate!.release(r.p.gate!.held.length)
                if (s.count() > 0) await s.waitNext(s.count())
                else await pause()
              }
              await stopPod(r.p)
            }
          }
        ),
        { numRuns: 150, seed: SEED, endOnFailure: true }
      )
    } finally {
      appConfig.statelessLifecycle = savedStateless
    }
    console.info(`session hold model stats ${JSON.stringify(stats)}`)
    expect(stats.maxScheduled).toBeGreaterThanOrEqual(2)
    expect(stats.stopsDuringSuspendWrite).toBeGreaterThan(0)
    expect(stats.stopsWhileWaiting).toBeGreaterThan(0)
    expect(stats.stopsBeforeConsumption).toBeGreaterThan(0)
    expect(stats.stopsAfterConsumption).toBeGreaterThan(0)
    expect(stats.timeouts).toBeGreaterThan(0)
    expect(stats.timeoutsWithQueued).toBeGreaterThan(0)
    expect(stats.denies).toBeGreaterThan(0)
    expect(stats.approvesResumed).toBeGreaterThan(0)
    expect(stats.secondCards).toBeGreaterThan(0)
    expect(stats.cronCardsWithOrigin).toBeGreaterThan(0)
    expect(stats.cronCardsWithoutOrigin).toBeGreaterThan(0)
    expect(stats.restartsWithPending).toBeGreaterThan(0)
    expect(stats.restartsWithPendingCronWithoutOrigin).toBeGreaterThan(0)
  }, 300_000)
})
