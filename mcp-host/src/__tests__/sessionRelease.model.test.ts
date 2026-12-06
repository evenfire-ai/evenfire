/**
 * Issue #1640 R1-L20 (L20-M): model-based test of the session suspend/release
 * key. `fc.commands` drives enqueues, decisions, cancels and cold boots over
 * two channel senders, one rpc sender, two origin-less cron jobs and one
 * origin-backed cron job, plus the CommunicationChannel lanes of C6.3b (X25, X26):
 * a Telegram group through CC A' and CC B' and a Slack conversation of workspace W
 * through CC A and CC B. `Deny403` and `Unlink` reach the real
 * `handleProviderMessageAuthorization` with the resolve client (PWC) mocked at
 * its boundary; `SameEvent` delivers one provider event through CC A and CC B.
 * `fc.scheduler()` orders the LLM stub and the identity
 * resolver, so a completion, a suspension and a release interleave across keys.
 *
 * Real `AgentStateMachine`, `TaskExecutor`, `ConversationManager`,
 * `SessionProcessor`, `MessageQueue`, `CronScheduler`, cron dispatch and SQLite
 * store; stubs only for the LLM provider, the MCP `callTool` and the identity
 * resolver. At rest (nothing scheduled, no executor processing) the run checks
 * L-1, L-2, S-1, S-2 and S-5 against a reference model. As on dev, a cold boot
 * rehydrates every persisted approval without marking its key suspended, so S-1
 * covers the approvals suspended in the running process, and no message is
 * enqueued onto a key whose waiting approval was rehydrated.
 *
 * Outside the scope, as the spec states: `/bg` tasks (no command), a timeout
 * while another task is queued under the key (the timeout run checks L-1 and
 * L-2 only), and a cancel that lands while a decision's resume still holds the
 * pending approval (no cancel is issued for such a task).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { type PendingCronResult, wireCronDispatch } from '../agent/cronDispatch'
import { CronScheduler } from '../agent/cronScheduler'
import { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { WorkflowBrokerRequestError } from '../core/tools/workflowBrokerClient'
import { type ChatMessage, FinishReason } from '../core/types'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { handleProviderMessageAuthorization, mainRpcTestSeams } from '../main'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import { ResultStore } from '../resultStore'
import type { IncomingMessage, MessageResponse, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import { parseSessionKey } from '../session/types'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'
import { deriveUserKey, deriveUserKeyFromSessionKey } from '../workspace/userKey'

// The resolve client is the HTTP boundary of the authorize handler (C6.3b).
vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

type ChannelLane = 'ch0' | 'ch1' | 'ch0b' | 'sA' | 'sB'
type CronLane = 'cron0' | 'cron1' | 'cronOrigin'
type Lane = ChannelLane | 'rpc' | CronLane
type Plan = 'reply' | 'suspend'

const LANES: readonly Lane[] = [
  'ch0',
  'ch1',
  'ch0b',
  'sA',
  'sB',
  'rpc',
  'cron0',
  'cron1',
  'cronOrigin',
]
const CRON_LANES: readonly CronLane[] = ['cron0', 'cron1', 'cronOrigin']
const MARKER = /l20m-(ch0b|ch0|ch1|sA|sB|rpc|cron0|cron1|cronOrigin)\b/
/** An origin-less cron turn carries its job id, not the job's task text. */
const CRON_MARKER = /Scheduled task triggered: ([0-9a-f-]{36})/
/** Approval-gated for channel and rpc tasks (cron tasks are exempt from the interactive gate). */
const GATED_TOOL = 'srv__l20_gate'
/** Answers `connectRequired` on its first call per tool call: the cron suspension producer. */
const CONNECT_TOOL = 'monday__l20_boards'
const LINKED_USER = 'linked-l20m'
const CHANNELS: Record<ChannelLane, { sender: string; chat: string }> = {
  ch0: { sender: 'tg-l20m-1', chat: 'chat-l20m-1' },
  ch1: { sender: 'tg-l20m-2', chat: 'chat-l20m-2' },
  // ch0's conversation, delivered through a second CommunicationChannel (X25).
  ch0b: { sender: 'tg-l20m-1', chat: 'chat-l20m-1' },
  // One Slack conversation of workspace W through CC A and CC B (C6.3b).
  sA: { sender: 'U-l20m-s', chat: 'C-l20m-s' },
  sB: { sender: 'U-l20m-s', chat: 'C-l20m-s' },
}
const SLACK_WORKSPACE = 'W-l20m'
const MEDIUM_OF: Record<ChannelLane, 'telegram' | 'slack'> = {
  ch0: 'telegram',
  ch1: 'telegram',
  ch0b: 'telegram',
  sA: 'slack',
  sB: 'slack',
}
/** The CommunicationChannel each channel lane's messages arrive through. */
const CC_OF: Record<ChannelLane, string> = {
  ch0: 'telegram-bot',
  ch1: 'telegram-bot',
  ch0b: 'telegram-bot-b',
  sA: 'slack-bot',
  sB: 'slack-bot-b',
}
const isChannelLane = (lane: Lane): lane is ChannelLane =>
  lane === 'ch0' || lane === 'ch1' || lane === 'ch0b' || lane === 'sA' || lane === 'sB'
const RPC = { sender: 'rpc-l20m-user', channelId: 'rpc-l20m' }
/** Origin of the origin-backed cron job: an external channel, with its own sender and chat. */
const CRON_ORIGIN = {
  channelType: 'telegram',
  channelId: 'chat-l20m-cron',
  sender: 'tg-l20m-cron',
  // cronManage.ts copies the creating message's CommunicationChannel target (X25, R141).
  providerTarget: {
    hostRef: 'ns/host-l20m',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'telegram-bot',
  },
} as const

function identity(lane: ChannelLane): ProviderIdentity {
  return {
    medium: MEDIUM_OF[lane],
    providerUserId: CHANNELS[lane].sender,
    ...(MEDIUM_OF[lane] === 'slack' ? { providerWorkspaceId: SLACK_WORKSPACE } : {}),
    providerChannelId: CHANNELS[lane].chat,
    providerTarget: {
      hostRef: 'ns/host-l20m',
      communicationChannelNamespace: 'channels',
      communicationChannelName: CC_OF[lane],
    },
  }
}

interface ModelTask {
  taskId: string
  lane: Lane
  key: string
  plan: Plan | 'identity_fail'
  /** The runtime generation the task was enqueued in. */
  gen: number
}

interface ModelKey {
  queue: ModelTask[]
  waiting: ModelTask | null
}

/**
 * The reference model holds the state the system reaches at rest: per key a
 * FIFO of tasks and at most one waiting task. A task planned `suspend` waits;
 * every other task leaves the key.
 */
interface Model {
  keys: Map<string, ModelKey>
  /** Cron job id per lane in the current runtime (cron jobs live only in memory). */
  jobs: Record<CronLane, string | null>
  gen: number
  /** Tasks expected to fail before they have a conversation (R26). */
  identityFailures: Set<string>
  /** Tasks cancelled by a command. */
  cancelled: Set<string>
  taskKeys: Map<string, string>
  /** Channel lanes whose records a reconcile ended (no further message is sent through them). */
  revoked: Set<ChannelLane>
  /** Tasks a reconcile ended. */
  revokedTasks: Set<string>
  /** Keys that held a record when a reconcile ended it: their session is ended. */
  endedKeys: Set<string>
}

interface Runtime {
  storeHandle: StoreHandle
  agent: AgentStateMachine
  queue: MessageQueue
  lifecycle: TaskLifecycle
  sessionProcessor: SessionProcessor
  scheduler: CronScheduler
  send: (msg: IncomingMessage) => Promise<MessageResponse | undefined>
  /** `[task id, key passed to releaseSuspendedSession]`, in call order. */
  releases: Array<{ taskId: string; key: string }>
  failures: Array<{ taskId: string; message: string }>
  runningTaskByKey: Map<string, string>
  suspendEvents: number
}

interface Real {
  dbPath: string
  fcScheduler: fc.Scheduler
  approvalTimeout: number | undefined
  /** Plans consumed in order by the first LLM call of each turn of a lane. */
  plans: Map<Lane, Plan[]>
  /** Lanes whose LLM call is pending under the scheduler, with the task that made it. */
  llmPending: Map<Lane, string>
  transientMessageIds: Set<string>
  connectAnswered: Set<string>
  inflightDecisions: number
  /** Outcome of every decision a command issued without awaiting it. */
  decisionResults: Array<{ ending: string; success: boolean }>
  /** Rejections of promises the run does not await (turns, decisions, boot). */
  asyncErrors: string[]
  counter: number
  suspensions: number
  /** Each SameEvent: the first delivery's task and the second delivery's response. */
  sameEvents: Array<{ firstTaskId: string; response?: MessageResponse }>
  rt: Runtime
}

interface ExecutorView {
  executorState: string
  pendingApproval?: { request_id: string }
  sessionKey?: string
  sourceTask: Task
}

interface ApprovalEntryView {
  taskId: string
  binding: { userId?: string; channelType?: string; channelId?: string }
}

function agentInternals(agent: AgentStateMachine) {
  return agent as unknown as {
    activeExecutors: Map<string, ExecutorView>
    approvalMap: Map<string, ApprovalEntryView & { timerId?: unknown }>
    handleApprovalTimeout(requestId: string): void
    releaseSessionForTask(task: Task, executorSessionKey: string | undefined): void
    handleTaskFailure(task: Task, error: { message: string }): void
  }
}

function processorInternals(processor: SessionProcessor) {
  return processor as unknown as {
    sessionQueues: Map<string, Task[]>
    activeSessions: Set<string>
    suspendedSessions: Set<string>
  }
}

function laneKey(m: Model, lane: Lane): string {
  if (isChannelLane(lane)) {
    // X25: the session of the turn's CommunicationChannel.
    return `${CHANNELS[lane].sender}:${MEDIUM_OF[lane]}:${CHANNELS[lane].chat}|cc=channels/${CC_OF[lane]}:default`
  }
  if (lane === 'rpc') {
    return `${RPC.sender}:rpc:${RPC.channelId}:default`
  }
  // The origin carries its CommunicationChannel target: the origin CC's session (R141).
  if (lane === 'cronOrigin')
    return `${CRON_ORIGIN.sender}:telegram:${CRON_ORIGIN.channelId}|cc=channels/telegram-bot:default`
  const jobId = m.jobs[lane]
  if (!jobId) throw new Error(`no job for ${lane} in this runtime`)
  return `system:cron:${jobId}:default`
}

/** The user an in-process origin-less cron approval is decided as (its binding has no user). */
const CRON_DECISION_USER = 'operator-fixture'
/** The user part of the origin-less cron key `laneKey` builds (`system:cron:<job>:default`). */
const CRON_KEY_USER = 'system'

/**
 * The user a decision on the task is sent as, taken from the test's own lanes:
 * a channel lane decides as its sender, rpc as its sender, the origin-backed
 * cron job as its origin's sender. An origin-less cron approval created in this
 * runtime binds no user, so any user decides it; after a cold boot its binding
 * user is parsed from the persisted key, the user part of the key built above.
 */
function decisionUser(m: Model, task: ModelTask): string {
  if (isChannelLane(task.lane)) return CHANNELS[task.lane].sender
  if (task.lane === 'rpc') return RPC.sender
  if (task.lane === 'cronOrigin') return CRON_ORIGIN.sender
  return task.gen === m.gen ? CRON_DECISION_USER : CRON_KEY_USER
}

function modelKey(m: Model, key: string): ModelKey {
  let k = m.keys.get(key)
  if (!k) {
    k = { queue: [], waiting: null }
    m.keys.set(key, k)
  }
  return k
}

/** Dispatch the queue of a key until a task waits or the queue is empty. */
function advance(m: Model, key: string): void {
  const k = modelKey(m, key)
  while (!k.waiting && k.queue.length > 0) {
    const task = k.queue.shift()!
    if (task.plan === 'suspend') k.waiting = task
  }
}

function waitingTasks(m: Model): ModelTask[] {
  return [...m.keys.values()].flatMap(k => (k.waiting ? [k.waiting] : []))
}

function buildRuntime(real: Omit<Real, 'rt'>): Runtime {
  const storeHandle = makeSqliteStore({ dbPath: real.dbPath })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    ...(real.approvalTimeout !== undefined ? { approvalTimeout: real.approvalTimeout } : {}),
    channelCallerContextResolver: async (msg: IncomingMessage) => {
      await real.fcScheduler.schedule(Promise.resolve(), `resolve ${msg.sender}`)
      if (msg.messageId && real.transientMessageIds.has(msg.messageId)) {
        throw new Error('control-api unavailable')
      }
      return { targetUserId: LINKED_USER, conversationId: msg.channelId }
    },
  })
  agent.setConversationStore(storeHandle.store)
  agent.setPendingTaskResults(pendingTaskResults)
  agent.setApprovalConfig({ defaultPolicy: 'allow_all', tools: { [GATED_TOOL]: true } } as never)

  const runningTaskByKey = new Map<string, string>()
  const runtime = {
    storeHandle,
    agent,
    queue,
    lifecycle,
    releases: [] as Runtime['releases'],
    failures: [] as Runtime['failures'],
    runningTaskByKey,
    suspendEvents: 0,
  }

  const llm = vi.fn(async (messages: ChatMessage[]) => {
    let lane: Lane | null = null
    for (let i = messages.length - 1; i >= 0 && !lane; i--) {
      const content = messages[i]?.content
      if (typeof content !== 'string') continue
      const cron = content.match(CRON_MARKER)
      const match = content.match(MARKER)
      if (cron) lane = jobLane.get(cron[1]!) ?? null
      else if (match) lane = match[1] as Lane
    }
    if (!lane) throw new Error('L20-M: LLM call without a lane marker')
    // The call after a tool result is the resumed call of an approved task.
    const afterToolResult = messages.at(-1)?.role === 'tool'
    let plan: Plan = 'reply'
    if (!afterToolResult) {
      const next = real.plans.get(lane)?.shift()
      if (!next) throw new Error(`L20-M: no plan left for a turn of ${lane}`)
      plan = next
    }
    const sessionKey = [...runningTaskByKey.keys()].find(key => keyLane.get(key) === lane)
    const taskId = sessionKey ? runningTaskByKey.get(sessionKey) : undefined
    if (taskId) real.llmPending.set(lane, taskId)
    try {
      await real.fcScheduler.schedule(Promise.resolve(), `llm ${lane}`)
    } finally {
      real.llmPending.delete(lane)
    }
    if (plan === 'suspend') {
      return {
        content: null,
        tool_calls: [
          {
            id: `tc-l20m-${real.counter}`,
            name: lane.startsWith('cron') ? CONNECT_TOOL : GATED_TOOL,
            arguments: { call: `call-${real.counter++}` },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.ToolUse,
      }
    }
    return {
      content: 'l20m reply',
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
        description: 'L20-M approval-gated tool',
        inputSchema: { type: 'object', properties: {} },
        serverName: 'srv',
      },
      {
        name: CONNECT_TOOL,
        description: 'L20-M oauth tool',
        inputSchema: { type: 'object', properties: {} },
        serverName: 'monday',
      },
    ],
    // The oauth tool meets a live 401 the first time a tool call reaches it
    // (`connectRequired`, as `McpManager.callTool` classifies it) and succeeds
    // when the same call runs again after the decision.
    callTool: vi.fn(async (toolName: string, args: Record<string, unknown>) => {
      const call = String(args.call)
      if (toolName === CONNECT_TOOL && !real.connectAnswered.has(call)) {
        real.connectAnswered.add(call)
        return {
          toolName,
          result: { error: 'MCP server monday returned 401' },
          isError: true,
          connectRequired: { mcpServerName: 'monday' },
        }
      }
      return { toolName, result: { content: [{ type: 'text', text: 'ok' }] }, isError: false }
    }),
    bootstrapUserCatalog: vi.fn(async () => ({
      candidates: 0,
      probed: 0,
      admitted: 0,
      pending: 0,
      skipped: {},
      waitedMs: 0,
      timedOut: false,
    })),
  } as never)

  const sessionProcessor = new SessionProcessor({
    // Above the number of keys of a run, so the global limit never queues a task.
    maxConcurrent: 16,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  agent.setColdStartLoader(new SqliteColdStartLoader(storeHandle.store))
  type ProcessorEvent = { sessionKey: string; task: Task }
  sessionProcessor.on('task:started', ({ sessionKey, task }: ProcessorEvent) => {
    runningTaskByKey.set(sessionKey, task.id)
  })
  sessionProcessor.on('task:suspended', () => {
    runtime.suspendEvents++
    real.suspensions++
  })
  // An executor promise that rejects is reported here; a failure reported
  // through onFail is recorded by the handleTaskFailure spy below.
  sessionProcessor.on(
    'task:failed',
    ({ task, error }: { sessionKey: string; task: Task; error: unknown }) => {
      runtime.failures.push({ taskId: task.id, message: String(error) })
    }
  )

  const scheduler = new CronScheduler(queue)
  wireCronDispatch(scheduler, {
    sessionProcessor,
    pendingCronResults: new Map<string, PendingCronResult>(),
    sanitizeAttachments: attachments => attachments,
  })

  // S-2 is read where the state machine releases: the task it releases for and
  // the key the processor receives, one processor call per release.
  const internals = agentInternals(agent)
  const releaseForTask = internals.releaseSessionForTask.bind(agent)
  const processorRelease = vi.spyOn(sessionProcessor, 'releaseSuspendedSession')
  vi.spyOn(internals, 'releaseSessionForTask').mockImplementation((task, executorSessionKey) => {
    const before = processorRelease.mock.calls.length
    releaseForTask(task, executorSessionKey)
    const calls = processorRelease.mock.calls.slice(before)
    expect(calls).toHaveLength(1)
    runtime.releases.push({ taskId: task.id, key: calls[0]![0] })
  })
  const failTask = internals.handleTaskFailure.bind(agent)
  vi.spyOn(internals, 'handleTaskFailure').mockImplementation((task, error, ...rest: unknown[]) => {
    runtime.failures.push({ taskId: task.id, message: error.message })
    return (failTask as (...args: unknown[]) => void)(task, error, ...rest)
  })

  // The authorize handler reconciles through main.ts's agent.
  mainRpcTestSeams.setAgent(agent)
  const send = (msg: IncomingMessage): Promise<MessageResponse | undefined> => {
    return (
      new IncomingMessageHandler(msg, {
        messageQueue: queue,
        agent,
        pendingTaskResults,
        getModel: () => 'gpt-4o',
        sanitizeAttachments: a => a,
        sessionProcessor,
        taskLifecycle: lifecycle,
      })
        .execute()
        // Not awaited: the turn ends under the scheduler. A rejection is
        // recorded and fails the run at the next rest.
        .catch((error: unknown) => {
          real.asyncErrors.push(`execute: ${String(error)}`)
          return undefined
        })
    )
  }
  return { ...runtime, sessionProcessor, scheduler, send } as Runtime
}

/** Session key -> lane, for the lane of a running task (cron keys change at each boot). */
const keyLane = new Map<string, Lane>()
/** Cron job id -> lane. */
const jobLane = new Map<string, Lane>()

/**
 * Abrupt process end: no graceful drain, so a waiting approval stays persisted
 * for the next boot. Approval timers would die with the process; clear them so
 * a retired agent never touches a closed store.
 */
async function crashRuntime(rt: Runtime): Promise<void> {
  rt.scheduler.stop()
  const approvalMap = agentInternals(rt.agent).approvalMap
  for (const entry of approvalMap.values()) {
    if (entry.timerId) clearTimeout(entry.timerId as ReturnType<typeof setTimeout>)
  }
  approvalMap.clear()
  await rt.storeHandle.shutdown()
}

function atRest(real: Real): boolean {
  const executors = [...agentInternals(real.rt.agent).activeExecutors.values()]
  return (
    real.fcScheduler.count() === 0 &&
    real.inflightDecisions === 0 &&
    processorInternals(real.rt.sessionProcessor).activeSessions.size === 0 &&
    executors.every(e => e.executorState !== 'processing')
  )
}

/** Run scheduled tasks in the scheduler's order until the system is at rest. */
async function settle(real: Real): Promise<void> {
  let quiet = 0
  for (let i = 0; i < 4000; i++) {
    if (real.fcScheduler.count() > 0) {
      quiet = 0
      await real.fcScheduler.waitNext(1)
      continue
    }
    await new Promise(resolve => setTimeout(resolve, 1))
    if (atRest(real)) {
      quiet++
      if (quiet >= 4) return
    } else {
      quiet = 0
    }
  }
  throw new Error('L20-M: the system did not come to rest')
}

/** Let running tasks reach their next scheduled call without releasing any. */
async function quiesce(real: Real): Promise<void> {
  let stable = 0
  let last = -1
  for (let i = 0; i < 200 && stable < 5; i++) {
    await new Promise(resolve => setTimeout(resolve, 1))
    const count = real.fcScheduler.count()
    stable = count === last ? stable + 1 : 0
    last = count
  }
}

function checkInvariants(m: Model, real: Real): void {
  expect(real.fcScheduler.count()).toBe(0)
  // No detached promise of the run rejected, and every decision was accepted.
  expect(real.asyncErrors).toEqual([])
  expect(real.decisionResults.filter(decision => !decision.success)).toEqual([])
  const processor = processorInternals(real.rt.sessionProcessor)
  const executors = [...agentInternals(real.rt.agent).activeExecutors.values()]
  const waitingKeys = executors
    .filter(e => e.executorState === 'waiting_approval')
    .map(e => e.sessionKey)
  const suspended = [...processor.suspendedSessions]

  // L-1: a suspended key has a waiting executor under that key.
  for (const key of suspended) expect(waitingKeys).toContain(key)
  // L-2: a task stays queued only behind a waiting executor of its key.
  for (const [key, queue] of processor.sessionQueues) {
    if (queue.length > 0) expect(waitingKeys).toContain(key)
  }
  checkSessionPerCc(m, real)
  if (real.approvalTimeout !== undefined) return

  // L-1, L-2 and S-1 against the reference model. S-1: the key of an approval
  // suspended in this process is suspended; a rehydrated approval's key is not.
  const modelWaiting = [...m.keys].flatMap(([key, k]) => (k.waiting ? [key] : []))
  const modelSuspended = [...m.keys].flatMap(([key, k]) =>
    k.waiting && k.waiting.gen === m.gen ? [key] : []
  )
  expect([...suspended].sort()).toEqual([...modelSuspended].sort())
  expect([...waitingKeys].sort()).toEqual([...modelWaiting].sort())
  for (const [key, k] of m.keys) {
    expect((processor.sessionQueues.get(key) ?? []).map(t => t.id)).toEqual(
      k.queue.map(t => t.taskId)
    )
  }
  // S-2: every release carried the key of the task it was made for.
  for (const release of real.rt.releases) {
    expect(release.key).toBe(m.taskKeys.get(release.taskId))
  }
  // S-5: no dispatched task met a conversation that was not idle; the only
  // failures are the ones planned before a conversation exists (R26).
  expect(real.rt.failures.filter(f => /Cannot start turn/.test(f.message))).toEqual([])
  expect(
    real.rt.failures.filter(f => !m.identityFailures.has(f.taskId) && !m.revokedTasks.has(f.taskId))
  ).toEqual([])
}

/** Runs in which CC A and CC B of one conversation both admitted a turn (C6.3b witness). */
const x25Witness = { runsWithTwoCcs: 0 }

/**
 * C6.3b, C4 "Session per CC (X25)" and "Two-bots", at rest, from the SQLite rows:
 * every session row's key carries its `channel_id` column (R139); no session
 * holds turns admitted through two CommunicationChannels; each per-CC key gives
 * the user key of its sender and medium (R144).
 */
function checkSessionPerCc(m: Model, real: Real): void {
  const db = real.rt.storeHandle.worker.db
  const rows = db
    .prepare('SELECT id, session_key, user_id, channel_type, channel_id FROM sessions')
    .all() as Array<{
    id: string
    session_key: string
    user_id: string
    channel_type: string
    channel_id: string
  }>
  const lanesOfSession = new Map<string, Set<string>>()
  for (const turn of db
    .prepare("SELECT session_id, content FROM messages WHERE role = 'user'")
    .all() as Array<{ session_id: string; content: string | null }>) {
    const lane = turn.content?.match(MARKER)?.[1]
    if (!lane) continue
    const lanes = lanesOfSession.get(turn.session_id) ?? new Set<string>()
    lanes.add(lane)
    lanesOfSession.set(turn.session_id, lanes)
  }
  let ccA = false
  let ccB = false
  for (const row of rows) {
    if (row.channel_type === 'telegram' || row.channel_type === 'slack') {
      expect(parseSessionKey(row.session_key)?.channelId).toBe(row.channel_id)
      expect(deriveUserKeyFromSessionKey(row.session_key)).toBe(
        deriveUserKey(row.user_id, row.channel_type)
      )
    }
    const lanes = lanesOfSession.get(row.id) ?? new Set<string>()
    expect(lanes.has('ch0') && lanes.has('ch0b')).toBe(false)
    expect(lanes.has('sA') && lanes.has('sB')).toBe(false)
    if (lanes.has('ch0')) {
      ccA = true
      expect(row.channel_id).toBe(`${CHANNELS.ch0.chat}|cc=channels/telegram-bot`)
    }
    if (lanes.has('ch0b')) {
      ccB = true
      expect(row.channel_id).toBe(`${CHANNELS.ch0b.chat}|cc=channels/telegram-bot-b`)
    }
  }
  if (ccA && ccB) x25Witness.runsWithTwoCcs++
  // X26 (R134, R132): every session that held a record a reconcile ended is ended.
  for (const key of m.endedKeys) {
    const row = rows.find(r => r.session_key === key)
    expect(row).toBeDefined()
    expect(
      (db.prepare('SELECT state FROM sessions WHERE id = ?').get(row!.id) as { state: string })
        .state
    ).toBe('ended')
  }
  // R147: the second delivery of one event attached to the first task.
  for (const event of real.sameEvents) {
    expect(event.response?.taskId).toBe(event.firstTaskId)
  }
}

/** Record the task the production enqueue line just queued, and its key. */
function captureEnqueue(real: Real, act: () => void): { taskId: string; key: string } {
  const enqueue = vi.spyOn(real.rt.sessionProcessor, 'enqueue')
  try {
    act()
    expect(enqueue).toHaveBeenCalledTimes(1)
    const [key, task] = enqueue.mock.calls[0]!
    return { taskId: task.id, key }
  } finally {
    enqueue.mockRestore()
  }
}

class EnqueueCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly lane: Lane,
    readonly plan: Plan | 'identity_fail'
  ) {}
  check(m: Model): boolean {
    // A key whose waiting approval was rehydrated is not suspended (as on
    // dev), so a message enqueued onto it would race the pending approval.
    if (this.lane !== 'cron0' && this.lane !== 'cron1') {
      const waiting = m.keys.get(laneKey(m, this.lane))?.waiting
      if (waiting && waiting.gen !== m.gen) return false
    }
    if (isChannelLane(this.lane) && m.revoked.has(this.lane)) return false
    // Only an external-channel message passes the pre-session identity gate.
    return this.plan !== 'identity_fail' || isChannelLane(this.lane)
  }
  async run(m: Model, real: Real): Promise<void> {
    await this.runWithMessageId(m, real)
  }
  /** Runs the enqueue and returns the delivery's messageId. */
  async runWithMessageId(m: Model, real: Real): Promise<string> {
    const lane = this.lane
    const n = real.counter++
    if (lane === 'cron0' || lane === 'cron1' || lane === 'cronOrigin') {
      if (!m.jobs[lane]) {
        // Cron jobs live only in memory: a job is created in the runtime that fires it.
        const job = real.rt.scheduler.createJob(
          `l20m ${lane}`,
          '0 * * * *',
          `run l20m-${lane}`,
          undefined,
          lane === 'cronOrigin'
            ? { ...CRON_ORIGIN, providerTarget: { ...CRON_ORIGIN.providerTarget } }
            : undefined
        )
        if (!job) throw new Error('createJob returned null')
        m.jobs[lane] = job.id
        jobLane.set(job.id, lane)
      }
      // An origin-backed fire carries a delivery id built from the job id and
      // the clock in milliseconds; the queue suppresses a second fire of the
      // same millisecond as a duplicate delivery. Scheduled fires are minutes
      // apart, so two manual fires are kept on different milliseconds.
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    const expectedKey = laneKey(m, lane)
    keyLane.set(expectedKey, lane)
    if (this.plan !== 'identity_fail') {
      const plans = real.plans.get(lane) ?? []
      plans.push(this.plan)
      real.plans.set(lane, plans)
    }
    const messageId = `m-l20m-${n}`
    if (this.plan === 'identity_fail') real.transientMessageIds.add(messageId)
    const { taskId, key } = captureEnqueue(real, () => {
      if (isChannelLane(lane)) {
        real.rt.send({
          content: `Hello l20m-${lane} n${n}`,
          channelType: MEDIUM_OF[lane],
          channelId: CHANNELS[lane].chat,
          sender: CHANNELS[lane].sender,
          timestamp: new Date().toISOString(),
          messageId,
          hostRef: 'ns/host-l20m',
          admittedLinkedUserId: LINKED_USER,
          providerIdentity: identity(lane),
        })
      } else if (lane === 'rpc') {
        real.rt.send({
          content: `Hello l20m-rpc n${n}`,
          channelType: 'rpc',
          channelId: RPC.channelId,
          sender: RPC.sender,
          timestamp: new Date().toISOString(),
          messageId,
          hostRef: 'ns/host-l20m',
        })
      } else {
        const fired = real.rt.scheduler.triggerJob(m.jobs[lane]!)
        if (!fired) throw new Error(`job of ${lane} did not fire`)
      }
    })
    // The production enqueue line queued the task under the model's key.
    expect(key).toBe(expectedKey)
    const task: ModelTask = { taskId, lane, key, plan: this.plan, gen: m.gen }
    m.taskKeys.set(taskId, key)
    if (this.plan === 'identity_fail') m.identityFailures.add(taskId)
    modelKey(m, key).queue.push(task)
    advance(m, key)
    return messageId
  }
  toString(): string {
    return `Enqueue(${this.lane}, ${this.plan})`
  }
}

type Ending = 'approve' | 'deny' | 'cancel_waiting' | 'timeout'

/** Ends the k-th waiting task: a caller decision, a cancel while waiting, or the timeout. */
class EndWaitingCmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly k: number,
    readonly ending: Ending
  ) {}
  private candidates(m: Model): ModelTask[] {
    const waiting = waitingTasks(m)
    // An in-process timer exists only for an approval created in this runtime.
    // A cancel reaches a waiting task through its lifecycle record, which a
    // rehydrated approval does not have: the new process registers none for it.
    return this.ending === 'timeout' || this.ending === 'cancel_waiting'
      ? waiting.filter(t => t.gen === m.gen)
      : waiting
  }
  check(m: Model): boolean {
    return this.candidates(m).length > 0
  }
  async run(m: Model, real: Real): Promise<void> {
    const candidates = this.candidates(m)
    const target = candidates[this.k % candidates.length]!
    // The task is waiting in the model; let the system reach that state.
    await settle(real)
    checkInvariants(m, real)
    const internals = agentInternals(real.rt.agent)
    const found = [...internals.approvalMap].find(
      ([, entry]) => internals.activeExecutors.get(entry.taskId)?.sessionKey === target.key
    )
    expect(found).toBeDefined()
    const [requestId, entry] = found!
    expect(entry.taskId).toBe(target.taskId)
    // The resumed call runs for this task (a rehydrated task has no start event).
    real.rt.runningTaskByKey.set(target.key, target.taskId)

    if (this.ending === 'approve' || this.ending === 'deny') {
      // The decision user comes from the test's lane; the channel is the
      // approval binding's.
      const userId = decisionUser(m, target)
      const { channelType, channelId } = entry.binding
      real.inflightDecisions++
      const decision =
        this.ending === 'approve'
          ? real.rt.agent.handleApproval(userId, requestId, false, channelType, channelId)
          : real.rt.agent.handleDenial(userId, requestId, channelType, channelId)
      // The decision is not awaited, so the scheduler orders its resume against
      // later commands; its outcome is recorded and asserted at rest.
      void decision
        .then(
          result => {
            real.decisionResults.push({ ending: this.ending, success: result.success })
          },
          (error: unknown) => {
            real.asyncErrors.push(`decision ${this.ending}: ${String(error)}`)
          }
        )
        .finally(() => {
          real.inflightDecisions--
        })
    } else if (this.ending === 'cancel_waiting') {
      real.rt.lifecycle.transition(target.taskId, 'cancelled', 'user_requested')
      m.cancelled.add(target.taskId)
    } else {
      const before = real.rt.releases.length
      internals.handleApprovalTimeout(requestId)
      // Release at the timeout site, then from onComplete once deny() has
      // written the store.
      for (let i = 0; i < 2000 && real.rt.releases.length < before + 2; i++) {
        await new Promise(resolve => setTimeout(resolve, 1))
      }
      expect(real.rt.releases.length).toBeGreaterThanOrEqual(before + 2)
    }
    const k = modelKey(m, target.key)
    k.waiting = null
    advance(m, target.key)
  }
  toString(): string {
    return `EndWaiting(${this.k}, ${this.ending})`
  }
}

/** Cancels a task whose model call is pending: a fresh turn, or a resumed loop (R39). */
class CancelRunningCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly i: number) {}
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    await quiesce(real)
    const internals = agentInternals(real.rt.agent)
    const candidates = [...real.llmPending.values()].filter(taskId => {
      const executor = internals.activeExecutors.get(taskId)
      // `pendingApproval === undefined` keeps the cancel outside the R36 window.
      return executor?.executorState === 'processing' && executor.pendingApproval === undefined
    })
    if (candidates.length === 0) return
    const taskId = candidates[this.i % candidates.length]!
    real.rt.lifecycle.transition(taskId, 'cancelled', 'user_requested')
    m.cancelled.add(taskId)
    const key = m.taskKeys.get(taskId)!
    const k = modelKey(m, key)
    if (k.waiting?.taskId === taskId) {
      // The task was cancelled before it could suspend.
      k.waiting = null
      advance(m, key)
    }
  }
  toString(): string {
    return `CancelRunning(${this.i})`
  }
}

/**
 * Ends, in the model, every task of the given lanes' keys, as the reconcile
 * ends their records; returns how many it ended.
 */
function endLaneTasks(m: Model, lanes: readonly ChannelLane[]): number {
  let ended = 0
  for (const lane of lanes) {
    const key = laneKey(m, lane)
    const k = m.keys.get(key)
    if (!k) continue
    const tasks = [...(k.waiting ? [k.waiting] : []), ...k.queue]
    for (const task of tasks) m.revokedTasks.add(task.taskId)
    if (tasks.length > 0) m.endedKeys.add(key)
    ended += tasks.length
    k.waiting = null
    k.queue = []
  }
  for (const lane of lanes) m.revoked.add(lane)
  return ended
}

/** Reconciles that ended at least one record, and revokes issued (C6.3b witness). */
const reconcileWitness = { endingRecords: 0, revokes: 0 }

/**
 * A 403 `communication_channel_access_denied` for one CommunicationChannel,
 * answered by the resolve client to the real authorize handler (X26). The
 * filter carries the CC's ref: only that CC's records end. On Telegram the
 * workspace-or-target key is the CC itself; on Slack both CCs share workspace W,
 * so the ref alone separates them.
 */
class Deny403Cmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly lane: ChannelLane) {}
  check(m: Model): boolean {
    return !m.revoked.has(this.lane)
  }
  async run(m: Model, real: Real): Promise<void> {
    await settle(real)
    checkInvariants(m, real)
    const pwc = vi.mocked(resolveProviderWorkflowCallerContext)
    pwc.mockReset()
    // control-api's refusal: user-approval-requests.routes.ts answers 403 with this code.
    pwc.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(403, 'communication_channel_access_denied', 'denied')
    )
    const answer = await handleProviderMessageAuthorization({
      providerIdentity: identity(this.lane),
    })
    expect(answer).toEqual({ authorized: false, reason: 'unresolved' })
    // Witness: the handler asked the resolve client once.
    expect(pwc).toHaveBeenCalledTimes(1)
    reconcileWitness.revokes++
    if (endLaneTasks(m, [this.lane]) > 0) reconcileWitness.endingRecords++
    await settle(real)
  }
  toString(): string {
    return `Deny403(${this.lane})`
  }
}

/**
 * A 404 `medium_account_not_found` for the Slack sender (T41 (iii) at model
 * level): the filter has no CC ref, so the records of CC A and CC B end.
 */
class UnlinkCmd implements fc.AsyncCommand<Model, Real> {
  check(m: Model): boolean {
    return !m.revoked.has('sA') || !m.revoked.has('sB')
  }
  async run(m: Model, real: Real): Promise<void> {
    await settle(real)
    checkInvariants(m, real)
    const pwc = vi.mocked(resolveProviderWorkflowCallerContext)
    pwc.mockReset()
    pwc.mockRejectedValueOnce(
      new WorkflowBrokerRequestError(404, 'medium_account_not_found', 'not linked')
    )
    const answer = await handleProviderMessageAuthorization({ providerIdentity: identity('sA') })
    expect(answer).toEqual({ authorized: false, reason: 'unresolved' })
    expect(pwc).toHaveBeenCalledTimes(1)
    reconcileWitness.revokes++
    if (endLaneTasks(m, ['sA', 'sB']) > 0) reconcileWitness.endingRecords++
    await settle(real)
  }
  toString(): string {
    return 'Unlink'
  }
}

/**
 * One provider event (one `messageId`) delivered through CC A and then CC B
 * (R147): the delivery dedupe key carries no CC, so the second delivery
 * attaches to the first task and admits nothing.
 */
class SameEventCmd implements fc.AsyncCommand<Model, Real> {
  private readonly first: EnqueueCmd
  constructor(readonly plan: Plan) {
    this.first = new EnqueueCmd('sA', plan)
  }
  check(m: Model): boolean {
    return !m.revoked.has('sB') && this.first.check(m)
  }
  async run(m: Model, real: Real): Promise<void> {
    const messageId = await this.first.runWithMessageId(m, real)
    // The first delivery's task: the last task recorded under CC A's key.
    const taskId = [...m.taskKeys].filter(([, key]) => key === laneKey(m, 'sA')).at(-1)![0]
    const enqueue = vi.spyOn(real.rt.sessionProcessor, 'enqueue')
    const entry: Real['sameEvents'][number] = { firstTaskId: taskId }
    real.sameEvents.push(entry)
    try {
      void real.rt
        .send({
          content: `Hello l20m-sA ${messageId} again`,
          channelType: 'slack',
          channelId: CHANNELS.sB.chat,
          sender: CHANNELS.sB.sender,
          timestamp: new Date().toISOString(),
          messageId,
          hostRef: 'ns/host-l20m',
          admittedLinkedUserId: LINKED_USER,
          providerIdentity: identity('sB'),
        })
        .then(response => {
          entry.response = response
        })
      expect(enqueue).toHaveBeenCalledTimes(0)
    } finally {
      enqueue.mockRestore()
    }
  }
  toString(): string {
    return `SameEvent(sA,sB, ${this.plan})`
  }
}

class DrainCmd implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    await settle(real)
    checkInvariants(m, real)
  }
  toString(): string {
    return 'Drain'
  }
}

class ColdBootCmd implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(m: Model, real: Real): Promise<void> {
    await settle(real)
    checkInvariants(m, real)
    await crashRuntime(real.rt)
    // The reference rule, as on dev: every waiting task survives, queues do not.
    for (const k of m.keys.values()) k.queue = []
    m.jobs = { cron0: null, cron1: null, cronOrigin: null }
    m.gen++
    real.plans.clear()
    real.llmPending.clear()
    real.rt = buildRuntime(real)
    real.inflightDecisions++
    void real.rt.agent
      .bootstrap()
      .catch((error: unknown) => {
        real.asyncErrors.push(`bootstrap: ${String(error)}`)
      })
      .finally(() => {
        real.inflightDecisions--
      })
    await settle(real)
    checkInvariants(m, real)
  }
  toString(): string {
    return 'ColdBoot'
  }
}

function createReal(
  fcScheduler: fc.Scheduler,
  dbPath: string,
  approvalTimeout: number | undefined
): { real: Real; model: Model } {
  const base = {
    dbPath,
    fcScheduler,
    approvalTimeout,
    plans: new Map<Lane, Plan[]>(),
    llmPending: new Map<Lane, string>(),
    transientMessageIds: new Set<string>(),
    connectAnswered: new Set<string>(),
    inflightDecisions: 0,
    decisionResults: [] as Real['decisionResults'],
    asyncErrors: [] as string[],
    counter: 0,
    suspensions: 0,
    sameEvents: [] as Real['sameEvents'],
  }
  const real = { ...base, rt: undefined as unknown as Runtime } as Real
  real.rt = buildRuntime(real)
  const model: Model = {
    keys: new Map(),
    jobs: { cron0: null, cron1: null, cronOrigin: null },
    gen: 0,
    identityFailures: new Set(),
    cancelled: new Set(),
    taskKeys: new Map(),
    revoked: new Set(),
    revokedTasks: new Set(),
    endedKeys: new Set(),
  }
  return { real, model }
}

const enqueueArb = fc
  .record({
    lane: fc.constantFrom<Lane>(...LANES),
    plan: fc.constantFrom<Plan | 'identity_fail'>(
      'suspend',
      'suspend',
      'reply',
      'reply',
      'identity_fail'
    ),
  })
  .map(x => new EnqueueCmd(x.lane, x.plan))

function commandArb(withTimeout: boolean) {
  const endings: Ending[] = withTimeout
    ? ['approve', 'deny', 'timeout', 'timeout']
    : ['approve', 'deny', 'cancel_waiting']
  return fc.commands(
    [
      enqueueArb,
      enqueueArb,
      fc
        .record({ k: fc.nat({ max: 5 }), ending: fc.constantFrom<Ending>(...endings) })
        .map(x => new EndWaitingCmd(x.k, x.ending)),
      // The timeout run leaves cancels out: it checks L-1 and L-2 only.
      ...(withTimeout ? [] : [fc.nat({ max: 5 }).map(i => new CancelRunningCmd(i))]),
      fc.constant(new DrainCmd()),
      // C6.3b (X25, X26): revokes and one event through two CCs.
      fc.constantFrom<ChannelLane>('sA', 'sB', 'ch0', 'ch0b').map(lane => new Deny403Cmd(lane)),
      fc.constant(new UnlinkCmd()),
      fc.constantFrom<Plan>('suspend', 'reply').map(plan => new SameEventCmd(plan)),
      fc.constant(new ColdBootCmd()),
    ],
    { maxCommands: 14 }
  )
}

describe('R1-L20 · L20-M: session suspend/release key model', () => {
  const origEnableApproval = config.enableApproval
  let tmpRoot: string

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-l20m-'))
    config.enableApproval = true
    keyLane.clear()
    jobLane.clear()
  })

  afterEach(async () => {
    config.enableApproval = origEnableApproval
    vi.restoreAllMocks()
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  async function runModel(
    s: fc.Scheduler,
    cmds: Iterable<fc.AsyncCommand<Model, Real>>,
    approvalTimeout: number | undefined
  ): Promise<Real> {
    const dir = await fs.mkdtemp(path.join(tmpRoot, 'run-'))
    const { real, model } = createReal(s, path.join(dir, 'state.db'), approvalTimeout)
    try {
      await fc.asyncModelRun(() => ({ model, real }), cmds)
      await settle(real)
      checkInvariants(model, real)
    } finally {
      await crashRuntime(real.rt)
    }
    return real
  }

  it('an origin-less cron job denied while waiting runs its next fire (the sequence that is red without the fix)', async () => {
    let suspensions = 0
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async s => {
        const real = await runModel(
          s,
          [
            new EnqueueCmd('cron0', 'suspend'),
            new DrainCmd(),
            new EndWaitingCmd(0, 'deny'),
            new EnqueueCmd('cron0', 'reply'),
            new DrainCmd(),
          ],
          undefined
        )
        suspensions += real.suspensions
        // Witness: the first fire suspended and its release was recorded.
        expect(real.suspensions).toBe(1)
        expect(real.rt.releases.length).toBeGreaterThanOrEqual(1)
      }),
      { numRuns: 1, seed: 16400020 }
    )
    expect(suspensions).toBe(1)
  })

  it(
    'keeps L-1, L-2, S-1, S-2, S-5 and the X25 session-per-CC predicates at rest',
    { timeout: 600_000 },
    async () => {
      let runsWithSuspension = 0
      x25Witness.runsWithTwoCcs = 0
      reconcileWitness.endingRecords = 0
      reconcileWitness.revokes = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandArb(false), async (s, cmds) => {
          const real = await runModel(s, cmds, undefined)
          // Vacuity guard: a run in which nothing suspended proves nothing.
          fc.pre(real.suspensions > 0)
          runsWithSuspension++
        }),
        { numRuns: 60, seed: 16400020 }
      )
      expect(runsWithSuspension).toBeGreaterThan(0)
      // C6.3b witness: some runs admitted turns through both CCs of one conversation.
      expect(x25Witness.runsWithTwoCcs).toBeGreaterThan(0)
      // C6.3b witness: some revokes ended at least one record.
      expect(reconcileWitness.endingRecords).toBeGreaterThan(0)
    }
  )

  it(
    'with the approval timeout armed, keeps L-1 and L-2 at rest',
    { timeout: 600_000 },
    async () => {
      let runsWithSuspension = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandArb(true), async (s, cmds) => {
          // An hour: the timer never fires by itself; the timeout command runs
          // the timer's callback for an approval created in the current runtime.
          const real = await runModel(s, cmds, 3_600_000)
          fc.pre(real.suspensions > 0)
          runsWithSuspension++
        }),
        { numRuns: 40, seed: 16400021 }
      )
      expect(runsWithSuspension).toBeGreaterThan(0)
    }
  )
})
