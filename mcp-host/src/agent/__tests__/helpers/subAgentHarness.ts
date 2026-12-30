/**
 * Harness for the helper sub-agent acceptance tests. Everything between the
 * message and the model is real: `IncomingMessageHandler` with its task-result
 * store, `AgentStateMachine`, `TaskExecutor`, the tool-use loop, the approval
 * gate, `clerum__spawn_agent`, the helper loops, the activity wiring and the
 * parent's progress reporter. Only the model, the MCP manager and the stores'
 * filesystem roots are fixtures.
 *
 * The scripted model routes each request by its first user message: a helper's
 * first user message is its task text, which carries the helper's script key;
 * every other request is the parent's. Classifier calls (`completeSingleTurn`)
 * answer from `classify`.
 */
import { vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ApprovalMode } from '../../../core/approval/approvalMode'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../../core/conversation/persistence/__tests__/testHelpers'
import { SqliteColdStartLoader } from '../../../core/conversation/persistence/sqliteColdStartLoader'
import type { ApprovalConfig } from '../../../core/extensions/approvalTypes'
import type { GuardrailsConfig } from '../../../core/guardrails'
import { BasicSafety } from '../../../core/safety'
import { SpilloverStorage } from '../../../core/spillover'
import {
  type Attachment,
  type ChatMessage,
  type Conversation,
  FinishReason,
  type ToolCall,
  type ToolCompletionResponse,
  type ToolDefinition,
  type TraceContextV1,
} from '../../../core/types'
import type { ToolOutput } from '../../../core/types'
import { wireActivityEvents } from '../../../eventWiring'
import type { GfsDownloadStore } from '../../../internalTools/gfsDownloadStore'
import { TaskLifecycle } from '../../../lifecycle/taskLifecycle'
import { classifyUnknown } from '../../../llm/errorClassification'
import { PromptCache } from '../../../llm/promptCache'
import type { SingleTurnProvider } from '../../../llm/types'
import type { McpManager } from '../../../mcp'
import { IncomingMessageHandler, type PendingTaskEntry } from '../../../messageHandler'
import { ensureReporter } from '../../../progress/sseProgressReporter'
import { MessageQueue } from '../../../queue'
import type { Task } from '../../../queue/types'
import { ResultStore } from '../../../resultStore'
import type { IncomingMessage } from '../../../server/types'
import { SessionProcessor } from '../../../session'
import { resolveCanonicalSessionKey } from '../../../session/types'
import type { HelperCapacity } from '../../../subAgents/capacity'
import type { SubAgentsConfig } from '../../../subAgents/config'
import { applySubAgentsFromHost } from '../../../subAgents/hostConfig'
import { SpawnAgentTool } from '../../../subAgents/spawnAgentTool'
import { resolveVisualDeliveryLimits } from '../../../visualInput/deliveryLimits'
import { ScopedWorkspace, ScopedWorkspaceProvider } from '../../../workspace/scopedWorkspace'
import { AgentStateMachine } from '../../stateMachine'

export const HARNESS_USAGE = { input_tokens: 7, output_tokens: 3, total_tokens: 10 }
export const HARNESS_MODEL = 'claude-test'
export const HARNESS_SENDER = 'helper-harness-user'
export const HARNESS_TEAM = 'helper-harness-team'

/** One request the scripted model received. */
export interface ModelCall {
  role: 'parent' | 'helper'
  /** The helper's script key. */
  key?: string
  /** Index of this request within its script. */
  index: number
  messages: ChatMessage[]
  tools: ToolDefinition[]
  signal?: AbortSignal
  carriesImage: boolean
  /** Epoch ms when the request entered the provider. */
  at: number
}

export interface StepResult {
  content: string | null
  tool_calls?: ToolCall[] | null
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number }
}

/**
 * A script step: tool calls, `null` for the default final answer, a string
 * final answer, or a function for anything else (it may block or throw).
 */
export type ScriptStep =
  | ToolCall[]
  | null
  | string
  | ((
      call: ModelCall
    ) => StepResult | ToolCall[] | string | null | Promise<StepResult | ToolCall[] | string | null>)

export interface McpToolFixture {
  name: string
  server: string
  inputSchema?: Record<string, unknown>
}

export type McpCallResult = {
  toolName: string
  result: unknown
  isError: boolean
  connectRequired?: { mcpServerName: string }
}

/** A channel type no approval policy names, as an unrecognised provider's. */
export const HARNESS_UNKNOWN_CHANNEL_TYPE = 'fixture-unknown'

export type HarnessChannelType =
  | 'rpc'
  | 'slack'
  | 'email'
  | 'teams'
  | 'telegram'
  | 'cli'
  | typeof HARNESS_UNKNOWN_CHANNEL_TYPE

/** A card a turn opened: the task it belongs to and its request id. */
export interface HarnessCard {
  taskId: string
  requestId: string
}

/** An extra chat in multi-chat mode: its own sender and channel. */
export interface HarnessChatSpec {
  sender: string
  /** Default: the Host ref on `rpc` (as rpc-proxy sets it), else `harness-<type>-<name>-channel`. */
  channelId?: string
  /** Default: the first chat's. */
  hostRef?: string
  /**
   * The message's thread id: on `rpc` the chat id within the Host, so two
   * chats of one sender on one Host ref get their own sessions. Default none.
   */
  threadId?: string
}

/** A governed run event as the harness's reporter received it. */
export interface HarnessGovernedEvent {
  sourceEventId: string
  eventType: string
  runId?: string
  approvalRequestId?: string
  hostRef?: string
  sessionId?: string | null
  origin?: string
  payload?: Record<string, unknown>
}

/**
 * The trace run id of the harness's n-th message: UUID-shaped, because
 * control-api binds a governed event to its run only when the run id is a UUID.
 */
export function harnessRunId(messageSeq: number): string {
  return `00000000-0000-4000-8000-${String(messageSeq).padStart(12, '0')}`
}

export interface SubAgentHarnessOptions {
  channelType: HarnessChannelType
  mode: ApprovalMode
  /** Provider type of the parent's provider. Default `claude`. */
  provider?: string
  store?: 'memory' | 'sqlite'
  dbPath?: string
  script: { parent: ScriptStep[]; helpers: Record<string, ScriptStep[]> }
  /** Every helper model call waits until `releaseHelperModelCalls()`, or its signal. */
  blockHelperModelCalls?: boolean
  /** The helper key whose model calls throw. */
  throwInHelper?: string
  /** Admin ceiling at start. Default `allow_all`. */
  ceiling?: ApprovalMode
  approvalTools?: Record<string, boolean>
  /** The sub-agents switch at start. Default on, 300 s. */
  subAgents?: SubAgentsConfig
  mcpTools?: McpToolFixture[]
  mcpCall?: (name: string, args: Record<string, unknown>) => McpCallResult | Promise<McpCallResult>
  /** Classifier verdict for each classifier call. Default `APPROVE`. */
  classify?: (messages: ChatMessage[], signal?: AbortSignal) => string | Promise<string>
  /**
   * Classifier verdict by command: the first key found in the classifier's
   * request text answers; no key found answers `classify`, then `APPROVE`.
   */
  classifyCommand?: Record<string, string>
  /**
   * The per-task token cap, as the budget check sets it:
   * `task.budgetVerdict.maxTaskTokens`.
   */
  taskTokenCap?: number
  /**
   * Multi-chat mode: a real `SessionProcessor` with `maxConcurrent`, wired
   * with `agent.setSessionProcessor`, and these extra chats beside the default
   * one. A turn then dispatches through the processor as the Host's does.
   */
  maxConcurrent?: number
  chats?: Record<string, HarnessChatSpec>
  /** Routes classifier calls to a dedicated `claude` classifier provider. */
  dedicatedClassifier?: boolean
  guardrails?: GuardrailsConfig
  /** The parent's iteration budget (`maxToolCallsPerTask`). Default 40. */
  maxIterations?: number
  maxTaskDuration?: number
  /** Text of the operator's AGENTS.md. */
  agentsMd?: string
  /** Text appended to the caller's daily log before the first turn. */
  dailyLogSeed?: string
  attachments?: Attachment[]
  /** Model reports images as supported. */
  imageInput?: boolean
  spillover?: boolean
  secrets?: () => Array<{ name: string; value: string }>
  /** Sets a trace context on each message, so governed events are recorded. */
  trace?: boolean
  /** Parent's first message. Default `please look into it`. */
  content?: string
  /**
   * Helper key for a request whose first user message names none, such as a
   * helper request after a compaction dropped its task turn.
   */
  route?: (messages: ChatMessage[]) => string | undefined
  /**
   * A real Host GFS store over the harness's Host root. Without it the
   * harness wires an unavailable store, which still binds the caller root.
   */
  gfsStore?: (hostRoot: string) => GfsDownloadStore
}

export type SpawnResultJson = {
  results: Array<{
    label: string
    status: string
    reason?: string
    answer: string
    partial: boolean
    needs_approval: Array<{
      tool: string
      arguments: Record<string, unknown>
      reason: string
      arguments_redacted?: true
      arguments_truncated?: true
    }>
    needs_approval_omitted?: number
    denied: unknown[]
    files: string[]
  }>
}

export function spawnCall(
  tasks: Array<{ task: string; context?: string; label?: string }>,
  id = 'spawn-1'
): ToolCall[] {
  return [{ id, name: 'clerum__spawn_agent', arguments: { tasks } }]
}

/**
 * `rpc`, `cli` and an unknown type have no `channels` entry, because the
 * approval config names only the messaging types; the mode logic treats them
 * as the policy does: rpc follows the chat's mode, the rest start manual.
 */
export function policy(ceiling: ApprovalMode, tools?: Record<string, boolean>): ApprovalConfig {
  return {
    defaultPolicy: 'channel_users',
    modeCeiling: ceiling,
    channels: {
      telegram: { enabled: true, allowModeChange: true },
      slack: { enabled: true, allowModeChange: true },
      teams: { enabled: true, allowModeChange: true },
      email: { enabled: true, allowModeChange: true },
    },
    ...(tools ? { tools } : {}),
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

function carriesImage(messages: readonly ChatMessage[]): boolean {
  return messages.some(message => message.contentParts?.some(part => part.type === 'image'))
}

function abortable(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return wait
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    wait.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

function toResponse(step: StepResult | ToolCall[] | string | null, fallback: string): StepResult {
  if (step === null) return { content: fallback, tool_calls: null }
  if (typeof step === 'string') return { content: step, tool_calls: null }
  if (Array.isArray(step)) return { content: null, tool_calls: step }
  return step
}

export function createSubAgentHarness(opts: SubAgentHarnessOptions) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sub-agent-harness-')))
  const baseRoot = path.join(tmp, 'host')
  fs.mkdirSync(baseRoot, { recursive: true })
  if (opts.agentsMd !== undefined) fs.writeFileSync(path.join(baseRoot, 'AGENTS.md'), opts.agentsMd)
  const workspaceProvider = new ScopedWorkspaceProvider(baseRoot)

  const lifecycle = new TaskLifecycle()
  const queue = new MessageQueue()
  queue.setLifecycle(lifecycle)
  const agentConfig = {
    autoStart: false,
    approvalTimeout: 0,
    maxTaskDuration: opts.maxTaskDuration ?? 120_000,
    maxToolCallsPerTask: opts.maxIterations ?? 40,
    taskDelay: 0,
  }
  const agent = new AgentStateMachine(queue, lifecycle, agentConfig)

  // ── Scripted model ─────────────────────────────────────────────────────
  const helperKeys = Object.keys(opts.script.helpers)
  const cursors = new Map<string, number>()
  const modelCalls: ModelCall[] = []
  const counters = {
    helperInFlight: 0,
    peakHelperInFlight: 0,
    modelInFlight: 0,
    peakModelInFlight: 0,
    imageInFlight: 0,
    peakImageInFlight: 0,
    classifierCalls: 0,
  }
  let helperGate = deferred()
  let blockHelpers = opts.blockHelperModelCalls === true
  const helperEntered: Array<() => void> = []

  function enterModel(image: boolean): () => void {
    counters.modelInFlight += 1
    counters.peakModelInFlight = Math.max(counters.peakModelInFlight, counters.modelInFlight)
    if (image) {
      counters.imageInFlight += 1
      counters.peakImageInFlight = Math.max(counters.peakImageInFlight, counters.imageInFlight)
    }
    return () => {
      counters.modelInFlight -= 1
      if (image) counters.imageInFlight -= 1
    }
  }

  function routeOf(messages: ChatMessage[]): { role: 'parent' } | { role: 'helper'; key: string } {
    const first = messages.find(message => message.role === 'user')
    const text = typeof first?.content === 'string' ? first.content : ''
    const key = helperKeys.find(candidate => text.includes(candidate)) ?? opts.route?.(messages)
    return key ? { role: 'helper', key } : { role: 'parent' }
  }

  async function respond(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal | undefined
  ): Promise<ToolCompletionResponse> {
    const route = routeOf(messages)
    const cursorKey = route.role === 'helper' ? `helper:${route.key}` : 'parent'
    const index = cursors.get(cursorKey) ?? 0
    cursors.set(cursorKey, index + 1)
    const image = carriesImage(messages)
    const call: ModelCall = {
      role: route.role,
      ...(route.role === 'helper' ? { key: route.key } : {}),
      index,
      messages: messages.map(message => ({ ...message })),
      tools,
      signal,
      carriesImage: image,
      at: Date.now(),
    }
    modelCalls.push(call)
    const script = route.role === 'helper' ? opts.script.helpers[route.key] : opts.script.parent
    const step = script?.[index]
    const fallback = route.role === 'helper' ? `helper ${route.key} done` : 'parent done'

    let leave: (() => void) | undefined
    if (route.role === 'helper') {
      counters.helperInFlight += 1
      counters.peakHelperInFlight = Math.max(counters.peakHelperInFlight, counters.helperInFlight)
      leave = enterModel(image)
    }
    try {
      if (route.role === 'helper') {
        for (const notify of helperEntered.splice(0)) notify()
        if (opts.throwInHelper === route.key) throw new Error('scripted helper model failure')
        if (blockHelpers) await abortable(helperGate.promise, signal)
      }
      const raw = typeof step === 'function' ? await step(call) : (step ?? null)
      const turn = toResponse(raw, fallback)
      return {
        content: turn.content,
        tool_calls: turn.tool_calls ?? null,
        usage: turn.usage ?? HARNESS_USAGE,
        finish_reason: turn.tool_calls?.length ? FinishReason.ToolUse : FinishReason.Stop,
      }
    } finally {
      if (route.role === 'helper') counters.helperInFlight -= 1
      leave?.()
    }
  }

  const classifierCalls: ChatMessage[][] = []
  async function classifyCall(messages: ChatMessage[], signal?: AbortSignal) {
    counters.classifierCalls += 1
    classifierCalls.push(messages)
    const leave = enterModel(false)
    try {
      const text = messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n')
      const scripted = Object.keys(opts.classifyCommand ?? {}).find(command =>
        text.includes(command)
      )
      const verdict =
        scripted !== undefined
          ? opts.classifyCommand![scripted]!
          : opts.classify
            ? await opts.classify(messages, signal)
            : 'APPROVE'
      return { content: verdict, usage: HARNESS_USAGE, finish_reason: FinishReason.Stop }
    } finally {
      leave()
    }
  }

  const providerType = opts.provider ?? 'claude'
  const provider: SingleTurnProvider = {
    getProviderType: () => providerType as ReturnType<SingleTurnProvider['getProviderType']>,
    ...(opts.imageInput
      ? { getVisualDeliveryLimits: () => resolveVisualDeliveryLimits(providerType) }
      : {}),
    classifyError: err => classifyUnknown(err),
    completeSingleTurn: vi.fn(async (messages, options) =>
      classifyCall(messages as ChatMessage[], options?.signal)
    ),
    completeSingleTurnWithTools: vi.fn(async (messages, tools, options) =>
      respond(messages as ChatMessage[], tools, options?.signal)
    ),
  }
  agent.setLLMProvider(provider, HARNESS_MODEL)
  if (opts.dedicatedClassifier) {
    const classifierProvider = {
      completeSingleTurn: vi.fn(
        async (messages: ChatMessage[], options?: { signal?: AbortSignal }) =>
          classifyCall(messages, options?.signal)
      ),
    }
    agent.setShellClassifierProvider(() => ({
      provider: classifierProvider as never,
      providerType: 'claude',
      modelName: HARNESS_MODEL,
    }))
  }
  if (opts.imageInput) {
    agent.setImageInputResolver(() => ({
      capability: {
        state: 'supported',
        evidence: {
          source: 'curated',
          reference: 'https://unit.invalid/vision',
          checkedAt: '2026-12-15T00:00:00Z',
        },
      },
    }))
  }

  // ── MCP fixture ────────────────────────────────────────────────────────
  const mcpCalls: Array<{ name: string; args: Record<string, unknown>; userId?: string }> = []
  const mcpTools = opts.mcpTools ?? []
  const mcp = {
    configuredConnectors: () => [],
    getAllTools: () =>
      mcpTools.map(tool => ({
        name: tool.name,
        serverName: tool.server,
        description: `fixture tool ${tool.name}`,
        inputSchema: tool.inputSchema ?? {
          type: 'object',
          properties: { query: { type: 'string' } },
        },
      })),
    callTool: vi.fn(
      async (name: string, args: Record<string, unknown>, options?: { userId?: string }) => {
        mcpCalls.push({ name, args, userId: options?.userId })
        if (opts.mcpCall) return opts.mcpCall(name, args)
        return {
          toolName: name,
          result: { content: [{ type: 'text', text: `${name} ran` }] },
          isError: false,
        }
      }
    ),
    bootstrapUserCatalog: vi.fn(async () => ({
      candidates: 0,
      probed: 0,
      admitted: 0,
      pending: 0,
      skipped: {},
      waitedMs: 0,
      timedOut: false,
    })),
  }
  agent.setMcpManager(mcp as unknown as McpManager)

  // ── Policies ───────────────────────────────────────────────────────────
  const ceiling = opts.ceiling ?? 'allow_all'
  let approvalTools = opts.approvalTools
  agent.setApprovalConfig(policy(ceiling, approvalTools), policy(ceiling, approvalTools), true)
  agent.setSubAgentsConfig(
    opts.subAgents ?? { enabled: true, helperTimeoutMs: 300_000, helperApprovalCards: false }
  )
  if (opts.guardrails) agent.setGuardrailsConfig(opts.guardrails)

  // ── Workspace, caller root, prompt cache, spillover, reporters ─────────
  agent.setWorkspaceProvider(workspaceProvider)
  agent.setGfsWorkspaceProvider(workspaceProvider)
  // A Host GFS store gives the executor its verified caller root, which the
  // generators write under. The default is unavailable, so no GFS transfer or
  // release runs.
  const gfsStore = opts.gfsStore?.(baseRoot)
  agent.setGfsDownloadStore(
    gfsStore ?? ({ isAvailable: () => false } as unknown as GfsDownloadStore)
  )
  const dailyLog: string[] = []
  const appendDailyLog = ScopedWorkspace.prototype.appendDailyLog
  const dailyLogSpy = vi
    .spyOn(ScopedWorkspace.prototype, 'appendDailyLog')
    .mockImplementation(function (this: ScopedWorkspace, entry: string) {
      dailyLog.push(entry)
      return appendDailyLog.call(this, entry)
    })
  const promptCache = new PromptCache()
  let promptCacheWrites = 0
  const cacheSet = promptCache.set.bind(promptCache)
  const cacheInvalidate = promptCache.invalidate.bind(promptCache)
  promptCache.set = (...args: Parameters<PromptCache['set']>) => {
    promptCacheWrites += 1
    return cacheSet(...args)
  }
  promptCache.invalidate = (...args: Parameters<PromptCache['invalidate']>) => {
    promptCacheWrites += 1
    return cacheInvalidate(...args)
  }
  agent.setPromptCache(promptCache)
  let spillover: SpilloverStorage | undefined
  if (opts.spillover) {
    spillover = new SpilloverStorage({
      workspacePath: path.join(tmp, 'spill'),
      thresholdBytes: 8192,
      ttlMs: 600_000,
      gcIntervalMs: 0,
    })
    agent.setSpilloverStorage(spillover)
  }
  if (opts.secrets) agent.setSecretEntriesProvider(opts.secrets)
  const usageEvents: Array<Record<string, unknown>> = []
  agent.setUsageReporter(
    { enqueue: (event: Record<string, unknown>) => usageEvents.push(event) } as never,
    { host_ref: 'fixture-host', context_ref: null, llm_secret_name: null }
  )
  const governedEvents: HarnessGovernedEvent[] = []
  agent.setGovernedRunReporter({
    enqueue: (event: HarnessGovernedEvent) => governedEvents.push(event),
  } as never)

  // ── Store ──────────────────────────────────────────────────────────────
  let storeHandle: StoreHandle | undefined
  if (opts.store === 'sqlite') {
    storeHandle = makeSqliteStore({ dbPath: opts.dbPath ?? path.join(tmp, 'sessions.db') })
    agent.setConversationStore(storeHandle.store)
    agent.setColdStartLoader(new SqliteColdStartLoader(storeHandle.store))
  }

  // ── Activity, task results, spawn outputs ──────────────────────────────
  const activity: string[] = []
  const activityEvents: Array<{ type: string; meta?: Record<string, unknown> }> = []
  wireActivityEvents(agent, queue, input => {
    activity.push(input.type)
    activityEvents.push({ type: input.type, meta: input.meta })
  })
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const taskResults = new Map<string, PendingTaskEntry>()
  const taskResultWrites: Array<{ taskId: string; entry: PendingTaskEntry }> = []
  const replies: string[] = []
  const replyAttachments: Attachment[][] = []
  const storeSet = pendingTaskResults.set.bind(pendingTaskResults)
  pendingTaskResults.set = (taskId: string, entry: PendingTaskEntry) => {
    taskResults.set(taskId, entry)
    taskResultWrites.push({ taskId, entry })
    if (entry.status === 'completed') {
      replies.push(entry.response ?? '')
      replyAttachments.push(entry.attachments ?? [])
    }
    storeSet(taskId, entry)
  }
  agent.setPendingTaskResults(pendingTaskResults)

  const spawnOutputs: ToolOutput[] = []
  const spawnExecute = SpawnAgentTool.prototype.execute
  const spawnSpy = vi.spyOn(SpawnAgentTool.prototype, 'execute').mockImplementation(async function (
    this: SpawnAgentTool,
    params,
    context
  ) {
    const output = await spawnExecute.call(this, params, context)
    spawnOutputs.push(output)
    return output
  })

  // ── Conversation ───────────────────────────────────────────────────────
  const hostRef = 'fixture-host'
  const DEFAULT_CHAT = 'default'
  interface ChatState {
    sender: string
    baseMessage: Record<string, unknown>
    sessionKey: string
    conversation?: Conversation
    dailyLogSeeded: boolean
  }
  function makeChat(name: string, spec: HarnessChatSpec): ChatState {
    const chatHostRef = spec.hostRef ?? hostRef
    // rpc-proxy sets the channel id of an rpc message to the Host ref, and the
    // decision binding check compares a decision's channel id with it.
    const channelId =
      spec.channelId ??
      (opts.channelType === 'rpc'
        ? chatHostRef
        : name === DEFAULT_CHAT
          ? `harness-${opts.channelType}-channel`
          : `harness-${opts.channelType}-${name}-channel`)
    const baseMessage = {
      channelType: opts.channelType,
      channelId,
      sender: spec.sender,
      hostRef: chatHostRef,
      ...(spec.threadId !== undefined ? { threadId: spec.threadId } : {}),
      ...(opts.channelType === 'rpc' ? { metadata: { teamId: HARNESS_TEAM } } : {}),
    }
    const sessionKey = resolveCanonicalSessionKey({
      ...baseMessage,
      content: '',
      timestamp: new Date().toISOString(),
      messageId: 'session-key',
    } as IncomingMessage)
    return { sender: spec.sender, baseMessage, sessionKey, dailyLogSeeded: false }
  }
  const chatStates = new Map<string, ChatState>([
    [DEFAULT_CHAT, makeChat(DEFAULT_CHAT, { sender: HARNESS_SENDER })],
  ])
  for (const [name, spec] of Object.entries(opts.chats ?? {})) {
    if (name === DEFAULT_CHAT) throw new Error(`chat name ${DEFAULT_CHAT} is the first chat`)
    chatStates.set(name, makeChat(name, spec))
  }
  function chatOf(name = DEFAULT_CHAT): ChatState {
    const chat = chatStates.get(name)
    if (!chat) throw new Error(`unknown chat ${name}`)
    return chat
  }
  const defaultChat = chatOf()
  const sender = defaultChat.sender
  const sessionKey = defaultChat.sessionKey
  let messageSeq = 0
  const progressEvents: Array<{ type: string; data?: Record<string, unknown> }> = []
  let currentTaskId: string | undefined
  const cardWaiters: Array<{ taskId: string; resolve: (card: HarnessCard) => void }> = []
  const cardKeys = new Set<string>()
  /** Cards no `waitForCard` call has taken yet, in arrival order. */
  const unclaimedCards: HarnessCard[] = []

  async function liveConversation(chatName?: string): Promise<Conversation> {
    const chat = chatOf(chatName)
    if (!chat.conversation) {
      chat.conversation = await agent.getConversationManager().getOrCreate(chat.sessionKey, {
        userId: chat.sender,
        channelType: opts.channelType,
        approvalMode: opts.mode,
      })
      chat.conversation.last_effective_approval_mode = opts.mode
    }
    return chat.conversation
  }

  async function seedDailyLog(chat: ChatState): Promise<void> {
    if (chat.dailyLogSeeded || opts.dailyLogSeed === undefined) return
    chat.dailyLogSeeded = true
    await appendDailyLog.call(
      workspaceProvider.forSource({
        sender: chat.sender,
        channelType: opts.channelType,
      } as IncomingMessage),
      opts.dailyLogSeed
    )
  }

  // ── Dispatch ───────────────────────────────────────────────────────────
  // Multi-chat mode dispatches through a real SessionProcessor, as main.ts
  // does; its executor settles the per-task promise a turn hands back.
  const executions = new Map<
    string,
    { promise: Promise<void>; done: () => void; fail: (e: unknown) => void }
  >()
  function executionOf(taskId: string) {
    let entry = executions.get(taskId)
    if (!entry) {
      let done!: () => void
      let fail!: (e: unknown) => void
      const promise = new Promise<void>((resolve, reject) => {
        done = resolve
        fail = reject
      })
      entry = { promise, done, fail }
      executions.set(taskId, entry)
    }
    return entry
  }
  const budgetVerdict =
    opts.taskTokenCap !== undefined
      ? { allowed: true as const, maxTaskTokens: opts.taskTokenCap }
      : undefined
  let sessionProcessor: SessionProcessor | undefined
  /** Tasks whose run the session processor started, in dispatch order. */
  const dispatched: string[] = []
  if (opts.maxConcurrent !== undefined) {
    sessionProcessor = new SessionProcessor({
      maxConcurrent: opts.maxConcurrent,
      lifecycle,
      executor: async (task: Task) => {
        dispatched.push(task.id)
        const entry = executionOf(task.id)
        try {
          const keepLocked = await agent.executeTask(task)
          entry.done()
          return keepLocked
        } catch (err) {
          entry.fail(err)
          throw err
        }
      },
      ...(budgetVerdict ? { checkTaskBudget: async () => budgetVerdict } : {}),
    })
    // A turn that ends while it still waits in the processor's queue (a cancel
    // moves it from pending straight to cancelled) never runs: the processor
    // skips it when its session's turn comes. Its `settled` resolves at the
    // cancel, so a caller can await it; `dispatched` tells it never ran.
    lifecycle.on('transition', (ev: { taskId: string; from: string | null; to: string }) => {
      if (ev.from !== 'pending' || !executions.has(ev.taskId)) return
      if (ev.to === 'cancelled' || ev.to === 'failed') executionOf(ev.taskId).done()
    })
    agent.setSessionProcessor(sessionProcessor)
  }

  /**
   * Sends one message through `IncomingMessageHandler` and returns once the
   * turn started. `settled` resolves when the run's executor returns, which for
   * a turn that opens a card is when it suspends; a helper card is a wait
   * inside the run, so `settled` stays pending until it is decided. In
   * multi-chat mode a turn cancelled before the processor dispatched it never
   * runs, and its `settled` resolves at the cancel.
   */
  async function startTurn(
    content = opts.content ?? 'please look into it',
    startOpts: { chat?: string } = {}
  ): Promise<{ taskId: string; settled: Promise<void> }> {
    const chat = chatOf(startOpts.chat)
    await liveConversation(startOpts.chat)
    await seedDailyLog(chat)
    messageSeq += 1
    const message: IncomingMessage = {
      ...chat.baseMessage,
      content,
      timestamp: new Date().toISOString(),
      messageId: `harness-message-${messageSeq}`,
      ...(opts.attachments ? { attachments: opts.attachments } : {}),
      ...(opts.trace
        ? {
            traceContext: {
              version: 1,
              runId: harnessRunId(messageSeq),
              sessionId: 'fixture-session',
              origin: 'direct_chat',
              correlationRefs: [],
            } satisfies TraceContextV1,
          }
        : {}),
    } as IncomingMessage
    const handler = new IncomingMessageHandler(message, {
      messageQueue: queue,
      agent,
      pendingTaskResults,
      getModel: () => HARNESS_MODEL,
      sanitizeAttachments: attachments => attachments,
      taskLifecycle: lifecycle,
      ...(sessionProcessor ? { sessionProcessor } : {}),
    })
    const admitted = handler.executeAsync()
    const taskId = admitted.taskId
    if (!taskId) throw new Error('harness message was not admitted')
    currentTaskId = taskId
    // Subscribe before the executor runs: tool_progress is not replayed.
    ensureReporter(taskId, lifecycle, new BasicSafety()).subscribe(event => {
      progressEvents.push(event as unknown as { type: string; data?: Record<string, unknown> })
      if (event.type === 'suspended') {
        const data = (event as unknown as { data: { taskId: string; requestId: string } }).data
        // A re-emit of a card (the broker re-sends the front card when its
        // waiting count changes) carries the same key and is not a new card.
        const key = `${data.taskId}\u0000${data.requestId}`
        if (!cardKeys.has(key)) {
          cardKeys.add(key)
          const card = { taskId: data.taskId, requestId: data.requestId }
          const at = cardWaiters.findIndex(w => w.taskId === card.taskId)
          if (at >= 0) cardWaiters.splice(at, 1)[0]!.resolve(card)
          else unclaimedCards.push(card)
        }
      }
    })
    let settled: Promise<void>
    if (sessionProcessor) {
      settled = executionOf(taskId).promise
    } else {
      const task = queue.dequeue()
      if (!task || task.id !== taskId) throw new Error('harness task was not dequeued')
      if (budgetVerdict) task.budgetVerdict = budgetVerdict
      settled = agent.executeTask(task).then(() => undefined)
    }
    // A caller that waits on a card may never await `settled`; its failure
    // still reaches any caller that does, so only the unhandled report is
    // silenced on this branch.
    settled.catch(() => undefined)
    return { taskId, settled }
  }

  /** Sends one message and runs it to settlement. */
  async function runTurn(
    content = opts.content ?? 'please look into it',
    startOpts: { chat?: string } = {}
  ): Promise<void> {
    const { settled } = await startTurn(content, startOpts)
    await settled
  }

  /**
   * Resolves with the oldest card of a task (default: the current turn's) that
   * no earlier call took, whether it became visible before or after this call.
   * Cards are keyed by task and request id, so a re-emit is not a new card, and
   * a task's waiter never receives another task's card.
   */
  function waitForCard(taskId = currentTaskId): Promise<HarnessCard> {
    if (taskId === undefined) throw new Error('waitForCard before any turn started')
    const at = unclaimedCards.findIndex(card => card.taskId === taskId)
    if (at >= 0) return Promise.resolve(unclaimedCards.splice(at, 1)[0]!)
    return new Promise(resolve => cardWaiters.push({ taskId, resolve }))
  }

  /**
   * A decision through the state machine the way the approve and deny routes
   * reach it: `main.ts handleApprovalDecision` calls `handleApproval` with the
   * user, request, always-approve flag, channel type, channel id and shell
   * action on an approve, and `handleDenial` with the user, request, channel
   * type and channel id on a deny. The request defaults to the only pending
   * approval.
   */
  async function decide(
    action: 'approve' | 'deny',
    who: {
      userId: string
      channelType?: string
      channelId?: string
      requestId?: string
      alwaysApprove?: boolean
      shellAction?: Parameters<AgentStateMachine['handleApproval']>[5]
    }
  ) {
    let requestId = who.requestId
    if (requestId === undefined) {
      const pending = agent.getPendingApprovals()
      if (pending.length !== 1) {
        throw new Error(`decide needs one pending approval, found ${pending.length}`)
      }
      requestId = pending[0]!.requestId
    }
    return action === 'approve'
      ? agent.handleApproval(
          who.userId,
          requestId,
          who.alwaysApprove ?? false,
          who.channelType,
          who.channelId,
          who.shellAction
        )
      : agent.handleDenial(who.userId, requestId, who.channelType, who.channelId)
  }

  /** The channel a chat's messages carry, for a decision that must match it. */
  function channelOf(chatName?: string): {
    userId: string
    channelType: string
    channelId: string
  } {
    const chat = chatOf(chatName)
    return {
      userId: chat.sender,
      channelType: opts.channelType,
      channelId: chat.baseMessage.channelId as string,
    }
  }

  function spawnResult(index = spawnOutputs.length - 1): SpawnResultJson {
    const output = spawnOutputs[index]
    if (!output) throw new Error('no spawn result recorded')
    return JSON.parse(output.content) as SpawnResultJson
  }

  function toolSpy(name: string) {
    const calls = () => mcpCalls.filter(call => call.name === name)
    return {
      get count() {
        return calls().length
      },
      get calls() {
        return calls()
      },
    }
  }

  async function abandonAndReopen(): Promise<{ agent: AgentStateMachine; store: StoreHandle }> {
    if (!storeHandle) throw new Error('abandonAndReopen needs the sqlite store')
    const dbPath = opts.dbPath ?? path.join(tmp, 'sessions.db')
    // Pod A dies without stop(): its store closes as a crash leaves it and its
    // executors never drain. Pod B opens the same database.
    await storeHandle.shutdown()
    const reopened = makeSqliteStore({ dbPath })
    const podB = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), agentConfig)
    podB.setLLMProvider(provider, HARNESS_MODEL)
    podB.setMcpManager(mcp as unknown as McpManager)
    podB.setConversationStore(reopened.store)
    podB.setColdStartLoader(new SqliteColdStartLoader(reopened.store))
    await podB.bootstrap()
    reopenedHandle = reopened
    return { agent: podB, store: reopened }
  }
  let reopenedHandle: StoreHandle | undefined

  return {
    agent,
    lifecycle,
    queue,
    provider,
    mcp,
    tmp,
    baseRoot,
    workspaceProvider,
    sessionKey,
    get storeHandle() {
      return storeHandle
    },
    gfsStore,
    get currentTaskId() {
      return currentTaskId
    },
    get conversation() {
      return defaultChat.conversation
    },
    liveConversation,
    sessionProcessor,
    channelOf,
    chatSessionKey: (name?: string) => chatOf(name).sessionKey,
    chatConversation: (name?: string) => chatOf(name).conversation,
    get capacity(): HelperCapacity {
      return (agent as unknown as { helperCapacity: HelperCapacity }).helperCapacity
    },
    runTurn,
    startTurn,
    waitForCard,
    decide,
    spawnResult,
    spawnOutputs,
    toolSpy,
    mcpCalls,
    modelCalls,
    classifierCalls,
    counters,
    activity,
    activityEvents,
    progressEvents,
    replies,
    replyAttachments,
    taskResults,
    taskResultWrites,
    dailyLog,
    get promptCacheWrites() {
      return promptCacheWrites
    },
    usageEvents,
    governedEvents,
    spillover,
    /** Resolves when the next helper model call enters the provider. */
    helperModelEntered(): Promise<void> {
      return new Promise(resolve => helperEntered.push(resolve))
    },
    releaseHelperModelCalls(): void {
      blockHelpers = false
      helperGate.resolve()
      helperGate = deferred()
    },
    blockHelperModelCalls(): void {
      blockHelpers = true
    },
    setCeiling(mode: ApprovalMode): void {
      agent.setApprovalConfig(policy(mode, approvalTools), policy(mode, approvalTools), true)
    },
    setApprovalTools(tools: Record<string, boolean> | undefined): void {
      approvalTools = tools
    },
    setChatMode(mode: ApprovalMode, chatName?: string): void {
      const live = chatOf(chatName).conversation
      if (!live) throw new Error('setChatMode before the conversation exists')
      live.approval_mode = mode
    },
    hostChange(spec: { subAgents?: unknown }): void {
      applySubAgentsFromHost(agent, spec)
    },
    /** Cancels a turn as the person's Stop does. Default: the last started turn. */
    cancel(taskId = currentTaskId): void {
      if (!taskId) throw new Error('no task to cancel')
      lifecycle.transition(taskId, 'cancelled', 'user_requested')
    },
    /** Multi-chat mode: the tasks whose run the session processor started, in order. */
    get dispatched(): readonly string[] {
      return dispatched
    },
    abandonAndReopen,
    async dispose(): Promise<void> {
      // An abandoned pod A stays parked: waking it would run its executors
      // against a store that is already closed.
      if (!reopenedHandle) {
        blockHelpers = false
        helperGate.resolve()
      }
      spawnSpy.mockRestore()
      dailyLogSpy.mockRestore()
      spillover?.stopGc()
      // abandonAndReopen already closed pod A's store; close only the open one.
      if (reopenedHandle) await reopenedHandle.shutdown()
      else if (storeHandle) await storeHandle.shutdown()
      fs.rmSync(tmp, { recursive: true, force: true })
    },
  }
}

export type SubAgentHarness = ReturnType<typeof createSubAgentHarness>
