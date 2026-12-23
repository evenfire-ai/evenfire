/**
 * Issue #1640 R1-L20 (L20-M): model-based test of the session suspend/release
 * key. `fc.commands` drives enqueues, decisions, cancels and cold boots over
 * two channel senders, one rpc sender, two origin-less cron jobs and one
 * origin-backed cron job, plus the CommunicationChannel lanes:
 * a Telegram group through CC A' and CC B' and a Slack conversation of workspace W
 * through CC A and CC B. `Deny403` reaches one of main.ts's three sites that
 * resolve the sender (the authorize handler, a new message over the RPC route,
 * or the poll of a stored result) and `Unlink` the authorize handler, with the
 * resolve client (PWC) mocked at its boundary and answering with the recorded
 * control-api answers of `tests/contracts/control-api-resolve-response-bodies.json`;
 * `SameEvent` delivers one provider event through CC A and CC B; the delivery
 * key carries `<namespace>/<name>` of the receiving CC, so each delivery is
 * its own task in its CC's session. A channel
 * message may carry a retained file or image attachment, ingested first through
 * the real ingest handler. `fc.scheduler()` orders the LLM stub, the identity
 * resolver and the ingest's identity await, so a completion, a suspension and a
 * release interleave across keys.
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
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import type * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { type PendingCronResult, wireCronDispatch } from '../agent/cronDispatch'
import { CronScheduler } from '../agent/cronScheduler'
import { AgentStateMachine } from '../agent/stateMachine'
import { config } from '../config'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../core/conversation/persistence/sqliteColdStartLoader'
import { CronManageTool } from '../core/tools/cronManage'
import {
  WorkflowBrokerRequestError,
  formatBrokerError,
  safeErrorCodeFromBody,
} from '../core/tools/workflowBrokerClient'
import { type ChatMessage, FinishReason } from '../core/types'
import {
  ChannelAttachmentStore,
  prepareChannelAttachmentStoreAtBoot,
} from '../internalTools/channelAttachmentStore'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { PNG_2X2_BASE64 } from '../llm/__tests__/codexImageFixtures'
import { handleProviderMessageAuthorization, mainRpcTestSeams } from '../main'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import { ResultStore } from '../resultStore'
import {
  ChannelAttachmentIngestTracker,
  createChannelAttachmentIngestHandler,
} from '../server/channelAttachmentIngest'
import type { IncomingMessage, MessageResponse, ProviderIdentity } from '../server/types'
import { SessionProcessor } from '../session'
import { parseSessionKey } from '../session/types'
import { resolveProviderWorkflowCallerContext } from '../workflow/providerWorkflowCallerContextClient'
import { deriveUserKey, deriveUserKeyFromSessionKey } from '../workspace/userKey'

// The resolve client is the HTTP boundary of the authorize handler.
vi.mock('../workflow/providerWorkflowCallerContextClient', () => ({
  resolveProviderWorkflowCallerContext: vi.fn(),
}))

type ChannelLane = 'ch0' | 'ch1' | 'ch0b' | 'sA' | 'sB'
/** Cron jobs a task creates through Slack CC A or CC B of one conversation. */
type CcCronLane = 'cronA' | 'cronB'
type CronLane = 'cron0' | 'cron1' | 'cronOrigin' | CcCronLane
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
const MARKER = /l20m-(ch0b|ch0|ch1|sA|sB|rpc|cron0|cron1|cronOrigin|cronA|cronB)\b/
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
  // ch0's conversation, delivered through a second CommunicationChannel.
  ch0b: { sender: 'tg-l20m-1', chat: 'chat-l20m-1' },
  // One Slack conversation of workspace W through CC A and CC B.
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
  // cronManage.ts copies the creating message's CommunicationChannel target.
  providerTarget: {
    hostRef: 'ns/host-l20m',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'telegram-bot',
  },
} as const

/** The Slack conversation whose turns create the jobs of CC A and CC B. */
const CRON_SLACK = { sender: 'U-l20m-cron', chat: 'C-l20m-cron' }
const CRON_CC: Record<CcCronLane, string> = { cronA: 'slack-bot', cronB: 'slack-bot-b' }
const isCcCronLane = (lane: Lane): lane is CcCronLane => lane === 'cronA' || lane === 'cronB'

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

/**
 * The answers of control-api's resolve route, recorded from the live route
 * (tests/contracts/control-api-resolve-response-bodies.json), read at run time.
 */
const RESOLVE_ANSWERS = (
  JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../../tests/contracts/control-api-resolve-response-bodies.json'),
      'utf8'
    )
  ) as { cases: Array<{ case: string; status: number; body: unknown }> }
).cases
/** The route's refusal for a matched user without access to the receiving channel. */
const CHANNEL_DENIED_ANSWER = 'matched user without access to the receiving channel'
/** The route's refusal for a key the user unlinked. */
const UNLINKED_ANSWER = 'key disabled by a user unlink of an account row'

/**
 * The rejection the resolve client raises for a recorded refusal, built from the
 * recorded status and body the way `WorkflowBrokerClient.request` builds it.
 */
function recordedRefusal(caseName: string): WorkflowBrokerRequestError {
  const answer = RESOLVE_ANSWERS.find(entry => entry.case === caseName)
  if (!answer) throw new Error(`no recorded resolve answer named "${caseName}"`)
  if (answer.status < 400) throw new Error(`the recorded answer "${caseName}" is not a refusal`)
  const body = JSON.stringify(answer.body)
  return new WorkflowBrokerRequestError(
    answer.status,
    safeErrorCodeFromBody(body),
    formatBrokerError(answer.status, body)
  )
}

/** Where a CommunicationChannel refusal reaches the Host. */
type DenySite = 'authorize' | 'handleIncomingMessage' | 'poll'
const DENY_SITES: readonly DenySite[] = ['authorize', 'handleIncomingMessage', 'poll']

/**
 * main.ts's own RPC server and task-result map. The message and poll sites are
 * main.ts handlers reached only through its RPC server, and the poll site reads
 * main.ts's map, so every runtime stores its results there.
 */
const mainRuntime: {
  results: ResultStore<PendingTaskEntry> | null
  server: { stop(): Promise<void> } | null
  baseUrl: string | null
} = { results: null, server: null, baseUrl: null }

function mainResults(): ResultStore<PendingTaskEntry> {
  if (!mainRuntime.results) {
    const probe = mainRpcTestSeams.createAgent(new MessageQueue(), new TaskLifecycle())
    mainRuntime.results = (
      probe as unknown as { pendingTaskResults: ResultStore<PendingTaskEntry> }
    ).pendingTaskResults
    void probe.stop()
  }
  return mainRuntime.results
}

/** A process restart empties the task-result map. */
function clearMainResults(): void {
  const results = mainResults()
  for (const [taskId] of results.entries()) results.delete(taskId)
}

async function mainBaseUrl(): Promise<string> {
  if (!mainRuntime.baseUrl) {
    config.serverPort = 0
    const server = await mainRpcTestSeams.startRPCServer()
    mainRuntime.server = server
    const address = (server as unknown as { server: http.Server }).server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
    mainRuntime.baseUrl = `http://127.0.0.1:${address.port}`
  }
  return mainRuntime.baseUrl
}

/** The channel-reader edge headers for one lane's conversation. */
function edgeHeaders(lane: ChannelLane): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-clerum-edge-caller': 'channel-reader',
    'x-clerum-edge-host-ref': config.hostName,
    'x-clerum-edge-channel-type': MEDIUM_OF[lane],
    'x-clerum-edge-channel-id': CHANNELS[lane].chat,
    'x-clerum-edge-sender': CHANNELS[lane].sender,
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
  /** Tasks planned `reply` that were dispatched: each completed and stored its result. */
  replied: Set<string>
  /** Every task the key's queue dispatched to an executor. */
  dispatched: Set<string>
  /** Per task sent with an attachment: the attachment and the key the ingest stored it under. */
  attachments: Map<string, { attachmentId: string; ingestKey: string; kind: 'file' | 'image' }>
}

/** What a channel message carries besides its text. */
type Attachment = 'none' | 'file' | 'image'

const HEALTHY_STATFS = async () => ({
  bsize: 4096n,
  blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
  bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
})

interface Runtime {
  storeHandle: StoreHandle
  agent: AgentStateMachine
  queue: MessageQueue
  lifecycle: TaskLifecycle
  sessionProcessor: SessionProcessor
  scheduler: CronScheduler
  send: (msg: IncomingMessage) => Promise<MessageResponse | undefined>
  /**
   * `[task id, key and task id passed to releaseSuspendedSession]`, in call
   * order.
   */
  releases: Array<{ taskId: string; key: string; ownerTaskId: string | undefined }>
  failures: Array<{ taskId: string; message: string }>
  runningTaskByKey: Map<string, string>
  suspendEvents: number
  /** The `/channel-attachments/ingest` handler over this runtime's store. */
  ingest: ReturnType<typeof createChannelAttachmentIngestHandler>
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
  /** Each SameEvent: the task and key of the delivery through CC A and of the one through CC B. */
  sameEvents: Array<{
    firstTaskId: string
    firstKey: string
    secondTaskId: string
    secondKey: string
  }>
  /** Every attachment read of an executor: the executor's session key and the ids it read. */
  hydrations: Array<{ key: string; ids: string[] }>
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
    // The session of the turn's CommunicationChannel.
    return `${CHANNELS[lane].sender}:${MEDIUM_OF[lane]}:${CHANNELS[lane].chat}|cc=channels/${CC_OF[lane]}:default`
  }
  if (lane === 'rpc') {
    return `${RPC.sender}:rpc:${RPC.channelId}:default`
  }
  // The origin carries its CommunicationChannel target: the origin CC's session.
  // A job created through a CC runs in that CC's session of its conversation.
  if (isCcCronLane(lane))
    return `${CRON_SLACK.sender}:slack:${CRON_SLACK.chat}|cc=channels/${CRON_CC[lane]}:default`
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
  if (isCcCronLane(task.lane)) return CRON_SLACK.sender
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
    if (task.plan === 'reply') m.replied.add(task.taskId)
    m.dispatched.add(task.taskId)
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
  // main.ts's own map, emptied as a new process starts with an empty one.
  const pendingTaskResults = mainResults()
  clearMainResults()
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
  agent.setApprovalConfig(
    { defaultPolicy: 'allow_all', tools: { [GATED_TOOL]: true } } as never,
    undefined,
    false
  )

  // Retained channel attachments: the ingest stores under its key, the executor
  // reads under its own; every read is recorded with the executor's key.
  const attachmentStore = new ChannelAttachmentStore({
    hostWorkspaceRoot: path.dirname(real.dbPath),
    sessionStoreMode: 'sqlite',
    statfsFn: HEALTHY_STATFS,
  })
  void prepareChannelAttachmentStoreAtBoot(attachmentStore, {
    listChannelAttachmentInventory: () => storeHandle.store.listChannelAttachmentInventory!(),
  })
  agent.setChannelAttachmentStore(attachmentStore)
  agent.setImageInputResolver(() => ({
    capability: {
      state: 'supported',
      evidence: {
        source: 'curated',
        reference: 'https://unit.invalid/vision',
        checkedAt: '2026-10-02T00:00:00Z',
      },
    },
  }))
  const listActive = storeHandle.store.listActiveChannelAttachments!.bind(storeHandle.store)
  storeHandle.store.listActiveChannelAttachments = async (key, linkedUserId, limit, now) => {
    const rows = await listActive(key, linkedUserId, limit, now)
    real.hydrations.push({ key, ids: rows.map(row => row.attachment_id) })
    return rows
  }
  const ingest = createChannelAttachmentIngestHandler({
    store: attachmentStore,
    insertAttachment: row => storeHandle.store.insertChannelAttachment!(row),
    // The ingest's identity await, ordered by the scheduler against the turns.
    resolveCallerContext: async msg => {
      await real.fcScheduler.schedule(Promise.resolve(), `ingest ${msg.messageId}`)
      return { targetUserId: LINKED_USER }
    },
    tracker: new ChannelAttachmentIngestTracker(),
    sessionStoreMode: 'sqlite',
  })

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
    ingest,
  }

  const llm = vi.fn(async (messages: ChatMessage[]) => {
    let lane: Lane | null = null
    for (let i = messages.length - 1; i >= 0 && !lane; i--) {
      // A turn that carries an image sends its text as a part beside the image.
      const raw = messages[i]?.content as unknown
      const content =
        typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? raw.map(part => String((part as { text?: unknown }).text ?? '')).join(' ')
            : ''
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
      getVisualDeliveryLimits: () => null,
    } as never,
    'gpt-4o'
  )
  agent.setMcpManager({
    configuredConnectors: () => [],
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
  // the key and task id the processor receives, one processor call per release.
  const internals = agentInternals(agent)
  const releaseForTask = internals.releaseSessionForTask.bind(agent)
  const processorRelease = vi.spyOn(sessionProcessor, 'releaseSuspendedSession')
  vi.spyOn(internals, 'releaseSessionForTask').mockImplementation((task, executorSessionKey) => {
    const before = processorRelease.mock.calls.length
    releaseForTask(task, executorSessionKey)
    const calls = processorRelease.mock.calls.slice(before)
    expect(calls).toHaveLength(1)
    runtime.releases.push({ taskId: task.id, key: calls[0]![0], ownerTaskId: calls[0]![1] })
  })
  const failTask = internals.handleTaskFailure.bind(agent)
  vi.spyOn(internals, 'handleTaskFailure').mockImplementation((task, error, ...rest: unknown[]) => {
    runtime.failures.push({ taskId: task.id, message: error.message })
    return (failTask as (...args: unknown[]) => void)(task, error, ...rest)
  })

  // main.ts's handlers (authorize, message, poll) reconcile through main.ts's agent.
  mainRpcTestSeams.setAgent(agent)
  mainRpcTestSeams.setMessageQueue(queue)
  mainRpcTestSeams.setTaskLifecycle(lifecycle)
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
  checkAttachmentKeys(m, real)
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
  // S-2: every release carried the key and the id of the task it was made for.
  for (const release of real.rt.releases) {
    expect(release.key).toBe(m.taskKeys.get(release.taskId))
    expect(release.ownerTaskId).toBe(release.taskId)
  }
  // S-5: no dispatched task met a conversation that was not idle; the only
  // failures are the ones planned before a conversation exists (R26).
  expect(real.rt.failures.filter(f => /Cannot start turn/.test(f.message))).toEqual([])
  expect(
    real.rt.failures.filter(f => !m.identityFailures.has(f.taskId) && !m.revokedTasks.has(f.taskId))
  ).toEqual([])
  // Every live record is the model's, task by task: per key the waiting
  // executor's task, every pending approval's task, and every queued task's
  // lifecycle record, so a reconcile for one CC that ends another CC's record
  // fails here.
  const waitingTaskByKey = new Map(
    executors
      .filter(e => e.executorState === 'waiting_approval')
      .map(e => [e.sessionKey, e.sourceTask.id] as const)
  )
  for (const [key, k] of m.keys) {
    expect(waitingTaskByKey.get(key)).toBe(k.waiting?.taskId)
    for (const task of k.queue) expect(real.rt.lifecycle.getStatus(task.taskId)).toBe('pending')
  }
  expect(
    [...agentInternals(real.rt.agent).approvalMap.values()].map(entry => entry.taskId).sort()
  ).toEqual(
    waitingTasks(m)
      .map(t => t.taskId)
      .sort()
  )
  recordWitness.comparisons++
}

/** Dispatched tasks whose attachment was read back, by kind (witness of the attachment check). */
const attachmentWitness = { file: 0, image: 0 }

/**
 * Retained channel attachments, at rest: the ingest stored each one under the
 * key the message was enqueued under, every read that returned it used that
 * key, and every task the queue dispatched past the identity gate read its own
 * attachment through the executor's key.
 */
function checkAttachmentKeys(m: Model, real: Real): void {
  for (const [taskId, { attachmentId, ingestKey, kind }] of m.attachments) {
    expect(ingestKey).toBe(m.taskKeys.get(taskId))
    for (const read of real.hydrations.filter(h => h.ids.includes(attachmentId))) {
      expect(read.key).toBe(ingestKey)
    }
    if (!m.dispatched.has(taskId) || m.identityFailures.has(taskId)) continue
    expect(real.hydrations.some(h => h.key === ingestKey && h.ids.includes(attachmentId))).toBe(
      true
    )
    attachmentWitness[kind]++
  }
}

/** At-rest record comparisons made (witness that the per-task check ran). */
const recordWitness = { comparisons: 0 }

/** Sessions seen at rest holding the fires of a CC's cron job (witness of the cron check). */
const cronWitness = { firesInOriginSession: 0 }

/** Runs in which CC A and CC B of one conversation both admitted a turn (witness). */
const twoCcWitness = { runsWithTwoCcs: 0 }

/**
 * The session-per-CC and two-bots invariants, at rest, from the SQLite rows:
 * every session row's key carries its `channel_id` column; no session
 * holds turns admitted through two CommunicationChannels; each per-CC key gives
 * the user key of its sender and medium.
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
    // A cron turn is stored with its job id, not its task text.
    const cronJob = turn.content?.match(CRON_MARKER)?.[1]
    const lane = turn.content?.match(MARKER)?.[1] ?? (cronJob ? jobLane.get(cronJob) : undefined)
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
  if (ccA && ccB) twoCcWitness.runsWithTwoCcs++
  // A cron job runs in the session of the CC its creating turn came through:
  // its origin keeps that CC, and no session holds the fires of both CCs' jobs.
  for (const lane of ['cronA', 'cronB'] as const) {
    const jobId = m.jobs[lane]
    if (jobId) {
      expect(
        real.rt.scheduler.getJob(jobId)?.origin?.providerTarget?.communicationChannelName
      ).toBe(CRON_CC[lane])
    }
  }
  for (const row of rows) {
    const lanes = lanesOfSession.get(row.id) ?? new Set<string>()
    expect(lanes.has('cronA') && lanes.has('cronB')).toBe(false)
    for (const lane of ['cronA', 'cronB'] as const) {
      if (!lanes.has(lane)) continue
      expect(row.channel_id).toBe(`${CRON_SLACK.chat}|cc=channels/${CRON_CC[lane]}`)
      cronWitness.firesInOriginSession++
    }
  }
  // Every session that held a record a reconcile ended is ended.
  for (const key of m.endedKeys) {
    const row = rows.find(r => r.session_key === key)
    expect(row).toBeDefined()
    expect(
      (db.prepare('SELECT state FROM sessions WHERE id = ?').get(row!.id) as { state: string })
        .state
    ).toBe('ended')
  }
  // The second delivery of one event, through another CC, is its own task in
  // that CC's session.
  for (const event of real.sameEvents) {
    expect(event.secondTaskId).not.toBe(event.firstTaskId)
    expect(event.secondKey).not.toBe(event.firstKey)
    expect(m.taskKeys.get(event.firstTaskId)).toBe(event.firstKey)
    expect(m.taskKeys.get(event.secondTaskId)).toBe(event.secondKey)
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
    readonly plan: Plan | 'identity_fail',
    readonly attachment: Attachment = 'none'
  ) {}
  check(m: Model): boolean {
    // Only an external-channel message carries a retained channel attachment.
    if (this.attachment !== 'none' && !isChannelLane(this.lane)) return false
    // A key whose waiting approval was rehydrated is not suspended (as on
    // dev), so a message enqueued onto it would race the pending approval.
    if (this.lane !== 'cron0' && this.lane !== 'cron1') {
      const waiting = m.keys.get(laneKey(m, this.lane))?.waiting
      if (waiting && waiting.gen !== m.gen) return false
    }
    if (isChannelLane(this.lane) && m.revoked.has(this.lane)) return false
    // A CC's job fires only after a turn of that CC created it in this runtime.
    if (isCcCronLane(this.lane) && !m.jobs[this.lane]) return false
    // Only an external-channel message passes the pre-session identity gate.
    return this.plan !== 'identity_fail' || isChannelLane(this.lane)
  }
  async run(m: Model, real: Real): Promise<void> {
    await this.runWithMessageId(m, real)
  }
  /**
   * Runs the enqueue and returns the delivery's messageId and the task it
   * queued. `eventMessageId` delivers an earlier provider event again.
   */
  async runWithMessageId(
    m: Model,
    real: Real,
    eventMessageId?: string
  ): Promise<{ messageId: string; taskId: string; key: string }> {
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
    if (isCcCronLane(lane)) await new Promise(resolve => setTimeout(resolve, 2))
    const expectedKey = laneKey(m, lane)
    keyLane.set(expectedKey, lane)
    if (this.plan !== 'identity_fail') {
      const plans = real.plans.get(lane) ?? []
      plans.push(this.plan)
      real.plans.set(lane, plans)
    }
    const messageId = eventMessageId ?? `m-l20m-${n}`
    if (this.plan === 'identity_fail') real.transientMessageIds.add(messageId)
    // The attachment is ingested first, as channel-reader uploads it before the
    // message; the ingest's identity await runs under the scheduler.
    let attached: { attachmentId: string; ingestKey: string; kind: 'file' | 'image' } | undefined
    if (this.attachment !== 'none' && isChannelLane(lane)) {
      const image = this.attachment === 'image'
      const ingestRes = await real.fcScheduler.waitFor(
        real.rt.ingest({
          metadata: {
            channelType: MEDIUM_OF[lane],
            channelId: CHANNELS[lane].chat,
            sender: CHANNELS[lane].sender,
            messageId,
            providerIdentity: identity(lane),
            providerAttachmentId: `att-l20m-${n}`,
            filename: image ? 'pixel.png' : 'notes.txt',
            declaredMediaType: image ? 'image/png' : 'text/plain',
          },
          stream: Readable.from([
            image ? Buffer.from(PNG_2X2_BASE64, 'base64') : Buffer.from(`notes n${n}`),
          ]),
          caller: {
            caller: 'channel-reader',
            channelType: MEDIUM_OF[lane],
            channelId: CHANNELS[lane].chat,
            sender: CHANNELS[lane].sender,
          },
        })
      )
      expect(ingestRes.status).toBe(200)
      const attachmentId = (ingestRes.body as { attachmentId: string }).attachmentId
      const row = real.rt.storeHandle.worker.db
        .prepare('SELECT session_key FROM conversation_attachments WHERE attachment_id = ?')
        .get(attachmentId) as { session_key: string } | undefined
      expect(row).toBeDefined()
      attached = { attachmentId, ingestKey: row!.session_key, kind: this.attachment }
    }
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
          ...(attached ? { channelAttachmentIds: [attached.attachmentId] } : {}),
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
    if (attached) m.attachments.set(taskId, attached)
    modelKey(m, key).queue.push(task)
    advance(m, key)
    return { messageId, taskId, key }
  }
  toString(): string {
    return `Enqueue(${this.lane}, ${this.plan}, ${this.attachment})`
  }
}

/** A turn of Slack CC A or CC B creates a cron job through the real cron tool. */
class CronCreateCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly lane: CcCronLane) {}
  check(m: Model): boolean {
    return !m.jobs[this.lane]
  }
  async run(m: Model, real: Real): Promise<void> {
    const before = new Set(real.rt.scheduler.getAllJobs().map(job => job.id))
    const tool = new CronManageTool(real.rt.scheduler, {
      content: `schedule l20m-${this.lane}`,
      channelType: 'slack',
      channelId: CRON_SLACK.chat,
      sender: CRON_SLACK.sender,
      timestamp: new Date().toISOString(),
      messageId: `m-l20m-create-${real.counter++}`,
      hostRef: 'ns/host-l20m',
      providerIdentity: {
        medium: 'slack',
        providerUserId: CRON_SLACK.sender,
        providerWorkspaceId: SLACK_WORKSPACE,
        providerChannelId: CRON_SLACK.chat,
        providerTarget: {
          hostRef: 'ns/host-l20m',
          communicationChannelNamespace: 'channels',
          communicationChannelName: CRON_CC[this.lane],
        },
      },
    })
    const out = await tool.execute({
      action: 'create',
      name: `l20m ${this.lane}`,
      schedule: '0 * * * *',
      task: `run l20m-${this.lane}`,
    })
    expect(out.is_error).toBe(false)
    const created = real.rt.scheduler.getAllJobs().filter(job => !before.has(job.id))
    expect(created).toHaveLength(1)
    m.jobs[this.lane] = created[0]!.id
    jobLane.set(created[0]!.id, this.lane)
  }
  toString(): string {
    return `CronCreate(${this.lane})`
  }
}

/** Fires the job a CC created; the fire is enqueued like any other turn. */
class CronFireCmd extends EnqueueCmd {
  constructor(lane: CcCronLane, plan: Plan) {
    super(lane, plan)
  }
  toString(): string {
    return `CronFire(${this.lane}, ${this.plan})`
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

/** Reconciles that ended at least one record, and revokes issued (witness). */
const reconcileWitness = { endingRecords: 0, revokes: 0 }

/** The other Slack CommunicationChannel of the shared conversation. */
const SLACK_SIBLING: Partial<Record<ChannelLane, ChannelLane>> = { sA: 'sB', sB: 'sA' }

/**
 * Slack refusals per site issued while the other CommunicationChannel of the
 * conversation held a live record: only these can show that the refusal's filter
 * keeps the other CC's records, since the two Slack CCs share workspace W.
 */
const siblingWitness: Record<DenySite, number> = {
  authorize: 0,
  handleIncomingMessage: 0,
  poll: 0,
}

/** Tasks of the lane whose completed result main.ts's map holds in this runtime. */
function pollableTasks(m: Model, lane: ChannelLane): string[] {
  return [...m.replied].filter(
    taskId =>
      m.taskKeys.get(taskId) === laneKey(m, lane) &&
      !m.cancelled.has(taskId) &&
      !m.revokedTasks.has(taskId) &&
      [...m.keys.values()].every(k => k.queue.every(t => t.taskId !== taskId))
  )
}

/**
 * A 403 `communication_channel_access_denied` for one CommunicationChannel,
 * the route's recorded answer, reaching the Host at one of the three sites that
 * resolve the sender: the authorize handler, a new message, or the poll of a
 * task's result. The filter carries the CC's ref: only that CC's records end.
 * On Telegram the workspace-or-target key is the CC itself; on Slack both CCs
 * share workspace W, so the ref alone separates them.
 */
class Deny403Cmd implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly lane: ChannelLane,
    readonly site: DenySite
  ) {}
  check(m: Model): boolean {
    if (m.revoked.has(this.lane)) return false
    // The poll site needs a result of this CC in main.ts's map.
    return this.site !== 'poll' || pollableTasks(m, this.lane).length > 0
  }
  async run(m: Model, real: Real): Promise<void> {
    await settle(real)
    checkInvariants(m, real)
    const sibling = SLACK_SIBLING[this.lane]
    const siblingKey = sibling ? m.keys.get(laneKey(m, sibling)) : undefined
    const siblingLive = Boolean(siblingKey && (siblingKey.waiting || siblingKey.queue.length > 0))
    const pwc = vi.mocked(resolveProviderWorkflowCallerContext)
    pwc.mockReset()
    pwc.mockRejectedValueOnce(recordedRefusal(CHANNEL_DENIED_ANSWER))
    const lane = this.lane
    if (this.site === 'authorize') {
      const answer = await handleProviderMessageAuthorization({ providerIdentity: identity(lane) })
      expect(answer).toEqual({
        authorized: false,
        reason: 'unresolved',
        noticeReason: 'missing_channel_grant',
      })
    } else if (this.site === 'handleIncomingMessage') {
      const n = real.counter++
      const res = await fetch(`${await mainBaseUrl()}/v1/runtime/messages?async=true`, {
        method: 'POST',
        headers: edgeHeaders(lane),
        body: JSON.stringify({
          content: `Hello l20m-${lane} n${n} refused`,
          channelType: MEDIUM_OF[lane],
          channelId: CHANNELS[lane].chat,
          sender: CHANNELS[lane].sender,
          timestamp: new Date().toISOString(),
          messageId: `m-l20m-${n}`,
          hostRef: config.hostName,
          admittedLinkedUserId: LINKED_USER,
          providerIdentity: identity(lane),
        }),
      })
      const body = (await res.json()) as { error?: { code: string } }
      expect(body.error?.code).toBe('CHANNEL_IDENTITY_UNRESOLVED')
    } else {
      const taskId = pollableTasks(m, lane)[0]!
      // The model's completed task has its result in main.ts's map.
      expect(mainResults().get(taskId)?.status).toBe('completed')
      const res = await fetch(`${await mainBaseUrl()}/v1/runtime/tasks/${taskId}/result`, {
        headers: edgeHeaders(lane),
      })
      const body = (await res.json()) as { error?: { code: string } }
      expect(body.error?.code).toBe('approval_identity_revoked')
    }
    // Witness: the site asked the resolve client once.
    expect(pwc).toHaveBeenCalledTimes(1)
    reconcileWitness.revokes++
    if (siblingLive) siblingWitness[this.site]++
    if (endLaneTasks(m, [lane]) > 0) reconcileWitness.endingRecords++
    await settle(real)
  }
  toString(): string {
    return `Deny403(${this.lane}, ${this.site})`
  }
}

/**
 * A 404 `medium_account_not_found` for the Slack sender (at model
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
    pwc.mockRejectedValueOnce(recordedRefusal(UNLINKED_ANSWER))
    const answer = await handleProviderMessageAuthorization({ providerIdentity: identity('sA') })
    expect(answer).toEqual({
      authorized: false,
      reason: 'unresolved',
      noticeReason: 'no_match',
    })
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
 * in turn: the delivery dedupe key carries `<namespace>/<name>` of the
 * receiving CC, so the second delivery is its own run, enqueued exactly once
 * under CC B's key (the enqueue capture asserts one call) and tracked by the
 * model like any other task of CC B.
 */
class SameEventCmd implements fc.AsyncCommand<Model, Real> {
  private readonly first: EnqueueCmd
  private readonly second: EnqueueCmd
  constructor(readonly plan: Plan) {
    this.first = new EnqueueCmd('sA', plan)
    this.second = new EnqueueCmd('sB', plan)
  }
  check(m: Model): boolean {
    return this.first.check(m) && this.second.check(m)
  }
  async run(m: Model, real: Real): Promise<void> {
    const first = await this.first.runWithMessageId(m, real)
    const second = await this.second.runWithMessageId(m, real, first.messageId)
    real.sameEvents.push({
      firstTaskId: first.taskId,
      firstKey: first.key,
      secondTaskId: second.taskId,
      secondKey: second.key,
    })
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
    m.jobs = { cron0: null, cron1: null, cronOrigin: null, cronA: null, cronB: null }
    // A new process starts with an empty task-result map: nothing is pollable.
    m.replied.clear()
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
    hydrations: [] as Real['hydrations'],
  }
  const real = { ...base, rt: undefined as unknown as Runtime } as Real
  real.rt = buildRuntime(real)
  const model: Model = {
    keys: new Map(),
    jobs: { cron0: null, cron1: null, cronOrigin: null, cronA: null, cronB: null },
    gen: 0,
    identityFailures: new Set(),
    cancelled: new Set(),
    taskKeys: new Map(),
    revoked: new Set(),
    revokedTasks: new Set(),
    endedKeys: new Set(),
    replied: new Set(),
    dispatched: new Set(),
    attachments: new Map(),
  }
  return { real, model }
}

/** The key a turn of `ch1` had before sessions were keyed per CC. */
const BASE_KEY_CH1 = `${CHANNELS.ch1.sender}:telegram:${CHANNELS.ch1.chat}:default`
/** The seeded task's id, and runs where it was decided and its own session released. */
const seedWitness = { taskId: null as string | null, released: 0 }

/**
 * The initial state of a run holds one task paused before sessions were keyed
 * per CC: a `ch1` task suspends, the process ends, and its session row is
 * rewritten to the base key and base channel id, as the earlier writer stored
 * it. The next boot loads it from that row; the model keeps it waiting at the
 * base key, from an earlier runtime.
 */
async function seedBasePausedTask(m: Model, real: Real): Promise<void> {
  await new EnqueueCmd('ch1', 'suspend').run(m, real)
  await settle(real)
  expect(real.suspensions).toBe(1)
  const perCcKey = laneKey(m, 'ch1')
  const waiting = m.keys.get(perCcKey)?.waiting
  expect(waiting).toBeTruthy()
  await crashRuntime(real.rt)
  m.keys.get(perCcKey)!.waiting = null
  modelKey(m, BASE_KEY_CH1).waiting = { ...waiting!, key: BASE_KEY_CH1 }
  m.taskKeys.set(waiting!.taskId, BASE_KEY_CH1)
  m.replied.clear()
  m.gen++
  real.plans.clear()
  real.llmPending.clear()
  keyLane.set(BASE_KEY_CH1, 'ch1')
  real.rt = buildRuntime(real)
  expect(
    real.rt.storeHandle.worker.db
      .prepare('UPDATE sessions SET session_key = ?, channel_id = ? WHERE session_key = ?')
      .run(BASE_KEY_CH1, CHANNELS.ch1.chat, perCcKey).changes
  ).toBe(1)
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
  seedWitness.taskId = waiting!.taskId
  // The seed's suspension belongs to the earlier process, not to the run.
  real.suspensions = 0
}

/**
 * At the end of a seeded run: while the model keeps the seeded task waiting its
 * base-key row stays awaiting approval; once the model has ended it, that row
 * is idle (released by the task's own key) or, after a reconcile ended it, ended.
 */
function checkSeedRow(m: Model, real: Real): void {
  const taskId = seedWitness.taskId
  if (!taskId) return
  const row = real.rt.storeHandle.worker.db
    .prepare('SELECT state FROM sessions WHERE session_key = ?')
    .get(BASE_KEY_CH1) as { state: string } | undefined
  expect(row).toBeDefined()
  if (m.keys.get(BASE_KEY_CH1)?.waiting?.taskId === taskId) {
    expect(row!.state).toBe('awaiting_approval')
  } else if (m.endedKeys.has(BASE_KEY_CH1)) {
    expect(row!.state).toBe('ended')
  } else {
    expect(row!.state).toBe('idle')
    seedWitness.released++
  }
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
    attachment: fc.constantFrom<Attachment>('none', 'none', 'file', 'image'),
  })
  .map(x => new EnqueueCmd(x.lane, x.plan, isChannelLane(x.lane) ? x.attachment : 'none'))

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
      // Revokes and one event through two CCs.
      fc
        .record({
          lane: fc.constantFrom<ChannelLane>('sA', 'sB', 'ch0', 'ch0b'),
          site: fc.constantFrom<DenySite>(...DENY_SITES),
        })
        .map(x => new Deny403Cmd(x.lane, x.site)),
      fc.constant(new UnlinkCmd()),
      fc.constantFrom<Plan>('suspend', 'reply').map(plan => new SameEventCmd(plan)),
      fc.constant(new ColdBootCmd()),
      fc.constantFrom<CcCronLane>('cronA', 'cronB').map(lane => new CronCreateCmd(lane)),
      fc
        .record({
          lane: fc.constantFrom<CcCronLane>('cronA', 'cronB'),
          plan: fc.constantFrom<Plan>('suspend', 'reply'),
        })
        .map(x => new CronFireCmd(x.lane, x.plan)),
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

  const origServerPort = config.serverPort
  afterAll(async () => {
    await mainRuntime.server?.stop()
    mainRuntime.server = null
    mainRuntime.baseUrl = null
    config.serverPort = origServerPort
    mainRpcTestSeams.setAgent(null)
    mainRpcTestSeams.setMessageQueue(null)
    mainRpcTestSeams.setTaskLifecycle(null)
  })

  async function runModel(
    s: fc.Scheduler,
    cmds: Iterable<fc.AsyncCommand<Model, Real>>,
    approvalTimeout: number | undefined,
    seeded = false
  ): Promise<Real> {
    const dir = await fs.mkdtemp(path.join(tmpRoot, 'run-'))
    const { real, model } = createReal(s, path.join(dir, 'state.db'), approvalTimeout)
    seedWitness.taskId = null
    try {
      if (seeded) await seedBasePausedTask(model, real)
      await fc.asyncModelRun(() => ({ model, real }), cmds)
      await settle(real)
      checkInvariants(model, real)
      checkSeedRow(model, real)
    } finally {
      seedWitness.taskId = null
      await crashRuntime(real.rt)
      clearMainResults()
    }
    return real
  }

  it.each(DENY_SITES)(
    'a refusal for Slack CC A at the %s site ends A and keeps the waiting task of CC B',
    async site => {
      let ran = 0
      siblingWitness[site] = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async s => {
          const real = await runModel(
            s,
            [
              new EnqueueCmd('sB', 'suspend'),
              new EnqueueCmd('sA', 'reply'),
              new EnqueueCmd('sA', 'suspend'),
              new DrainCmd(),
              new Deny403Cmd('sA', site),
              new DrainCmd(),
            ],
            undefined
          )
          // Witness: both CCs suspended before the refusal.
          expect(real.suspensions).toBe(2)
          ran++
        }),
        { numRuns: 3, seed: 16400022 }
      )
      expect(ran).toBe(3)
      // The refusal was issued while CC B held its waiting task.
      expect(siblingWitness[site]).toBe(3)
    }
  )

  it('an attachment sent through Slack CC A or CC B is stored, queued and read under the key of that CC', async () => {
    let ran = 0
    attachmentWitness.file = 0
    attachmentWitness.image = 0
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async s => {
        const real = await runModel(
          s,
          [
            new EnqueueCmd('sA', 'reply', 'file'),
            new EnqueueCmd('sB', 'suspend', 'image'),
            new DrainCmd(),
          ],
          undefined
        )
        // Witness: CC B's task ran far enough to suspend after its read.
        expect(real.suspensions).toBe(1)
        ran++
      }),
      { numRuns: 3, seed: 16400023 }
    )
    expect(ran).toBe(3)
    expect(attachmentWitness.file).toBeGreaterThan(0)
    expect(attachmentWitness.image).toBeGreaterThan(0)
  })

  it('a cron job created through Slack CC A or CC B fires in the session of that CC', async () => {
    let ran = 0
    cronWitness.firesInOriginSession = 0
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async s => {
        const real = await runModel(
          s,
          [
            new CronCreateCmd('cronA'),
            new CronCreateCmd('cronB'),
            new DrainCmd(),
            new CronFireCmd('cronA', 'suspend'),
            new CronFireCmd('cronB', 'reply'),
            new DrainCmd(),
          ],
          undefined
        )
        // Witness: CC A's job suspended.
        expect(real.suspensions).toBe(1)
        ran++
      }),
      { numRuns: 3, seed: 16400024 }
    )
    expect(ran).toBe(3)
    expect(cronWitness.firesInOriginSession).toBeGreaterThan(0)
  })

  it('a task paused before sessions were keyed per CC is loaded, decided and releases its base-key session', async () => {
    let ran = 0
    seedWitness.released = 0
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async s => {
        await runModel(
          s,
          [
            new EnqueueCmd('ch1', 'reply'),
            new DrainCmd(),
            new EndWaitingCmd(0, 'approve'),
            new DrainCmd(),
          ],
          undefined,
          true
        )
        ran++
      }),
      { numRuns: 3, seed: 16400025 }
    )
    expect(ran).toBe(3)
    expect(seedWitness.released).toBe(3)
  })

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
    'keeps L-1, L-2, S-1, S-2, S-5 and the session-per-CC predicates at rest',
    { timeout: 600_000 },
    async () => {
      let runsWithSuspension = 0
      twoCcWitness.runsWithTwoCcs = 0
      reconcileWitness.endingRecords = 0
      reconcileWitness.revokes = 0
      recordWitness.comparisons = 0
      cronWitness.firesInOriginSession = 0
      seedWitness.released = 0
      attachmentWitness.file = 0
      attachmentWitness.image = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), commandArb(false), async (s, cmds) => {
          const real = await runModel(s, cmds, undefined, true)
          // Vacuity guard: a run in which nothing suspended proves nothing.
          fc.pre(real.suspensions > 0)
          runsWithSuspension++
        }),
        { numRuns: 60, seed: 16400020 }
      )
      expect(runsWithSuspension).toBeGreaterThan(0)
      // Witness: some runs admitted turns through both CCs of one conversation.
      expect(twoCcWitness.runsWithTwoCcs).toBeGreaterThan(0)
      // Witness: some revokes ended at least one record.
      expect(reconcileWitness.endingRecords).toBeGreaterThan(0)
      // Witnesses: live records were compared with the model, and dispatched
      // tasks read their file and image attachments back.
      expect(recordWitness.comparisons).toBeGreaterThan(0)
      expect(attachmentWitness.file).toBeGreaterThan(0)
      expect(attachmentWitness.image).toBeGreaterThan(0)
      // Witnesses: CCs' cron jobs fired in their origin sessions, and some runs
      // decided the seeded task and released its base-key session.
      expect(cronWitness.firesInOriginSession).toBeGreaterThan(0)
      expect(seedWitness.released).toBeGreaterThan(0)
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
