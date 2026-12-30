/**
 * TaskExecutor — runs a single task through the LLM tool-use loop.
 *
 * Disposable: created per task by AgentStateMachine, discarded on completion.
 * Holds per-task state (task, conversation, tool count) that was previously
 * singleton on the AgentStateMachine.
 */
import { randomUUID } from 'node:crypto'
import { quotePromptValue } from '@clerum/gfs-interaction-policy'
import {
  TaskBrakeTripError,
  evaluateTaskBrake,
  snapshotTaskTokenBaseline,
} from '../budget/taskBrake'
import type { TaskTokenBaseline } from '../budget/taskBrake'
import { BRIDGE_TOOL_NAMES } from '../capabilities/toolCatalogTools'
import { config as appConfig } from '../config'
import { bindTaskSignal, withAbort } from '../core/adapters/abortableLlmPort'
import { maybeWrapFailover } from '../core/adapters/failoverLlmPort'
import { maybeWrapHookedLlmPort } from '../core/adapters/hookedLlmPort'
import { AdapterStaticContext, LlmPortAdapter } from '../core/adapters/llmPortAdapter'
import { CompositeToolRegistry, McpToolRegistryAdapter } from '../core/adapters/toolRegistryAdapter'
import {
  type ApprovalConfigSnapshot,
  type ApprovalMode,
  effectiveApprovalMode,
  readChannelCap,
  readModeCeiling,
  requestedApprovalMode,
} from '../core/approval/approvalMode'
import type { ApprovalModeInputs } from '../core/approval/gateCause'
import { approvalLogId } from '../core/approval/grantMemory'
import type { ShellAction } from '../core/approval/shellCard'
import {
  type ShellClassifierCaller,
  classifierServingPair,
  classifyToolCall,
  classifierAvailable as isClassifierAvailable,
} from '../core/approval/shellClassifier'
import {
  AttachmentReadLedger,
  mergeAttachmentReadLedgerSnapshots,
  readAttachmentReadLedgerSnapshot,
} from '../core/attachments/attachmentReadBudget'
import { compactConversation } from '../core/conversation/compaction'
import { ConversationManager } from '../core/conversation/conversation'
import type { SessionTokenUsage } from '../core/conversation/conversationStore'
import { recordDenial } from '../core/conversation/denialPolicy'
import { pendingApprovalWireFields } from '../core/conversation/pendingApprovalView'
import { pendingApprovalDisplayNameOverride } from '../core/conversation/pendingApprovalView'
import { deriveAutoTitle } from '../core/conversation/sessionTitle'
import { LlmError, LlmErrorCode } from '../core/errors'
import { ApprovalController } from '../core/extensions/approvalController'
import type { ApprovalConfig } from '../core/extensions/approvalTypes'
import {
  COMPACTION_PRESSURE_THRESHOLD,
  PressureContextManager,
  type PressureContextManagerOptions,
  tierDecisionTokens,
  toolMessageBudgetTokens,
} from '../core/extensions/contextManager'
import {
  UnifiedApprovalGateController,
  buildConnectRequiredApproval,
  extractConnectRequiredMarker,
} from '../core/extensions/mcpApprovalGateController'
import { type GuardrailsConfig, buildToolLaneGuardrail } from '../core/guardrails'
import type {
  AgentEventEmitter,
  ContextManager,
  LlmPort,
  LoopController,
  Safety,
  ToolRegistry,
} from '../core/interfaces'
import {
  approvedCallMessages,
  executeApprovedTool,
  resolveApprovedBatch,
} from '../core/orchestration/approvedCall'
import { DeferrableToolController } from '../core/orchestration/deferrableToolController'
import type { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import { buildLoopConfig } from '../core/orchestration/loopConfig'
import type { LoopConfig } from '../core/orchestration/loopConfig'
import { DefaultLoopController } from '../core/orchestration/loopConfig'
import { NativeToolPresentationController } from '../core/orchestration/nativeToolPresentationController'
import type { SpilloverResolver } from '../core/orchestration/spilloverResolver'
import { StubSpilloverResolver } from '../core/orchestration/spilloverResolver'
import {
  resolveToolPresentation,
  selectDeferredNatives,
} from '../core/orchestration/toolPresentationPolicy'
import {
  buildOutputPreview,
  extractInputPreview,
  runToolUseLoop,
} from '../core/orchestration/toolUseLoop'
import {
  SPAWN_AGENT_TOOL_NAME,
  collectToolAttachments,
  mergeCollectedAttachments,
} from '../core/orchestration/toolUseLoopMessages'
import { turnStopResult } from '../core/orchestration/toolUseLoopRuntime'
import {
  type ChannelProfile,
  type PreparedGfsFile,
  type TurnContextFolderTools,
  attachedFilesForTurnContext,
  attachedImagesForTurnContext,
  buildTurnContextBlock,
} from '../core/orchestration/turnContext'
import { DefaultReasoningFactory } from '../core/reasoning'
import {
  type AgentFactParts,
  renderAgentFactParts,
  renderAgentFacts,
} from '../core/reasoning/agentFacts'
import {
  CAPABILITY_CONTRACT_TEXT,
  DESKTOP_ENVIRONMENT_HINT,
  DefaultPromptBuilder,
  GFS_WORKSPACE_FILE_GUIDANCE_TEXT,
  HELPERS_TEXT,
  MCP_SERVER_SELECTION_TEXT,
  MEMORY_GUIDANCE_TEXT,
  WORKFLOW_RECIPES_TEXT,
  toolDiscoveryText,
} from '../core/reasoning/promptBuilder'
import type { SystemPromptParts } from '../core/reasoning/systemPrompt'
import { BasicSafety } from '../core/safety/safety'
import type { SessionSearchService } from '../core/sessionSearch'
import { FsSpilloverResolver, SpilloverStorage } from '../core/spillover'
import { createTokenCounter } from '../core/tokenizer'
import type { TokenCounter } from '../core/tokenizer/tokenCounter'
import {
  CHANNEL_DIRECTORY_TOOL_NAME,
  type ChannelDirectoryTurn,
} from '../core/tools/channelDirectory'
import { registerDesktopTools } from '../core/tools/desktopTools'
import { NativeToolRegistry } from '../core/tools/nativeToolRegistry'
import { WorkflowBrokerClient } from '../core/tools/workflowBrokerClient'
import {
  requestEffectiveWorkflowList,
  resolveEffectiveWorkflowTarget,
} from '../core/tools/workflowEffectiveTargets'
import type { WorkflowCallerContext } from '../core/tools/workflowShared'
import { createWorkflowControlTokenProvider } from '../core/tools/workflowTokenProvider'
import type {
  AgentEvent,
  Attachment,
  ChatMessage,
  Conversation,
  LoopResult,
  MessageContentPart,
  PendingApproval,
  ResumeSourceMessage,
  ToolDefinition,
  ToolResult,
  TraceContextV1,
} from '../core/types'
import { ApprovalExpiredError } from '../core/types'
import { prependTextToParts, textContentFromParts } from '../core/types'
import type { UsageContext } from '../core/types'
import {
  type HydratedChannelAttachment,
  attachmentOnlyUserInputMarker,
  buildAttachmentOnlyConfirmationReply,
  createRetainedAttachmentByteLoader,
  hydrateActiveChannelAttachments,
  metadataAttachmentsFromHydrated,
  turnContextFilesFromHydrated,
  turnContextImagesFromHydrated,
} from '../internalTools/channelAttachmentHydration'
import type { ChannelAttachmentStore } from '../internalTools/channelAttachmentStore'
import {
  GFS_SAVE_ATTACHMENT_TOOL,
  GFS_TOOLS_WITHOUT_WEB_LINKS,
  GFS_TOOL_NAMES,
} from '../internalTools/gfs'
import type { GfsDownloadStore } from '../internalTools/gfsDownloadStore'
import type { TaskLifecycle } from '../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../llm'
import type { ImageInputResolver } from '../llm/imageInput'
import { chainUsesOauthBroker } from '../llm/oauthBroker'
import type { PromptCache } from '../llm/promptCache'
import { stampStableHashGauge } from '../llm/promptCacheMetrics'
import { descriptorFor, isLlmProvider, resolveContextWindow } from '../llm/registryCore'
import { logger } from '../logger'
import type { McpManager } from '../mcp'
import { getDisplayName, sanitizeError } from '../progress/intentExtraction.js'
import {
  SseProgressReporter,
  ensureReporter,
  progressReporterRegistry,
} from '../progress/sseProgressReporter.js'
import type { Task, TaskError, TaskSource } from '../queue/types'
import {
  RuntimeActionAuthorityError,
  type RuntimeActionCheckpoint,
  withRuntimeActionAuthority,
  withRuntimeActionAuthorityForContextManager,
  withRuntimeActionAuthorityForLlmPort,
  withRuntimeActionAuthorityForToolRegistry,
} from '../runtime/actionAuthority'
import type { IncomingMessage } from '../server/types'
import {
  resolveCanonicalSessionKey,
  resolveCronTaskSessionKey,
  serializeSessionKey,
} from '../session'
import { sessionChannelIdFor } from '../session/types'
import type { HelperCapacity } from '../subAgents/capacity'
import type { SubAgentsConfig } from '../subAgents/config'
import { deniedEntry } from '../subAgents/helperOutcome'
import type { HelperModelGate } from '../subAgents/modelGate'
import { type HelperCardPort, helperSurface, runHelper } from '../subAgents/runHelper'
import { type HelperSpawnCards, SpawnAgentTool } from '../subAgents/spawnAgentTool'
import { HelperFileWriteGuard, HelperGeneratorNaming } from '../subAgents/toolPolicy'
import { GovernedRunReporter, UsageReporter } from '../usage/usageReporter.js'
import { buildChannelImageDemotionNotice } from '../visualInput/channelImageProjection'
import {
  type ChannelIdentityScopedRecord,
  allowlistProviderIdentity,
  classifyAuthorizationFailureDetailed,
  communicationChannelRefForIdentity,
  isExternalChannelType,
  logResolveFailure,
  workspaceOrTargetKeyForIdentity,
} from '../workflow/channelIdentity'
import {
  type ProviderCallerOptions,
  type ProviderCallerResolution,
  resolveProviderWorkflowCallerContext,
} from '../workflow/providerWorkflowCallerContextClient'
import type { Workspace } from '../workspace/service'
import { attachmentContextWindow } from './attachmentContextWindow'
import {
  NAMES_SENTENCE,
  SCHEDULED_SENTENCE,
  conversationSentence,
  namesText,
  renderChannelContextBlock,
} from './channelContext'
import type { CronScheduler } from './cronScheduler'
import { DirectoryMemory } from './directoryMemory'
import {
  referencedFilesForTurnContext,
  referencedFoldersForTurnContext,
} from './fileReferenceResolver'
import {
  gfsManagedWorkspaceExecution,
  gfsStoreCallerIdentity,
  gfsWorkspaceExecutionEnabled,
} from './gfsExecutionCapability'
import { hasLargeAvailableGfsReferences, prepareGfsFiles } from './gfsFilePreparation'
import type { HelperCardOutcome, HelperCardRequest } from './helperApprovalBroker'
import { buildHelperLoop } from './helperLoopBuilder'
import type {
  HelperLoopContext,
  HelperRegistryOptions,
  SharedLoopSettings,
} from './helperLoopBuilder'
import {
  type ProviderWorkflowAccessDenialReason,
  isProviderWorkflowChannel,
  looksLikeWorkflowAccessRequest,
  looksLikeWorkflowTriggerRequest,
  looksLikeWorkflowTriggerSuccess,
  workflowAccessDeniedResponseForMessage,
} from './providerWorkflowAccessGate'
import { sourceMessageForResume } from './sourceMessageForResume'
import { TaskExecutionBudget, TaskLimitError } from './taskExecutionBudget'
import { TurnTimingRecorder } from './turnTiming'
import type { AgentConfig, ExecutorFailoverSupport } from './types'
import { workflowIntentText } from './workflowIntentText'

// The tools that take a referenced folder as `parentResourceId`.
// clerum__gfs_copy needs gfs.write too, which always registers create_file.
const FOLDER_WRITE_TOOLS = [
  'clerum__gfs_create_file',
  'clerum__gfs_create_file_from_workspace',
  'clerum__gfs_create_folder',
  GFS_SAVE_ATTACHMENT_TOOL,
] as const
const GFS_LIST_TOOL = 'clerum__gfs_list'
const GFS_STAT_TOOL = 'clerum__gfs_stat'

export type ExecutorState = 'processing' | 'waiting_approval' | 'completed' | 'failed'

/**
 * Issue #1640 (R1-H2, owner decision D9) — how many retained channel images
 * from earlier turns a turn sends as pixels, newest first, besides the images
 * of the current message. Older ones stay listed as `retained_image` lines and
 * get a text notice saying they are not attached to the turn.
 */
export const CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS = 2

/**
 * R2 — the serialized session key a task runs under. Extracted so the agent's
 * per-task model resolver (`executeTask`) reads the SAME key the executor's
 * `run()` uses for `getOrCreate`. INVARIANT: for `source==='cron'` this MUST
 * agree with the key `cronDispatch.ts` enqueued under.
 */
export function resolveTaskSessionKey(task: Task): string {
  const cronSession = task.source === 'cron' ? resolveCronTaskSessionKey(task) : undefined
  if (cronSession) return serializeSessionKey(cronSession)
  return resolveCanonicalSessionKey(task.sourceMessage)
}

/**
 * §6.3 — is there a human who can answer a guardrail `ask` in this run?
 *
 * Only `channel` tasks have one: a person is on the other end of the message that
 * started them (including channelType `rpc`, the Desktop App). `cron` fires on a
 * schedule and `internal` is a system-generated task with no requester, so an
 * `ask` there would suspend into `pending_approval` with nobody able to respond —
 * the task hangs. Unattended turns that into the fail-safe deny instead.
 *
 * Deliberately an allowlist of the attended source, not a denylist of the
 * autonomous ones: a source added later defaults to "assume nobody is watching",
 * which fails closed. The previous `source === 'cron' ? ... : 'interactive'` had
 * the opposite default and already mislabelled `internal`.
 */
export function executionModeForSource(source: TaskSource): 'interactive' | 'unattended' {
  return source === 'channel' ? 'interactive' : 'unattended'
}

/**
 * Failures that stop a turn at a limit rather than on a fault. Work the turn
 * already finished is still delivered: a document split into parts must not
 * lose part one because part two hit the limit.
 */
function endsAtTurnLimit(error: unknown): boolean {
  return (
    error instanceof TaskLimitError ||
    (error instanceof LlmError && error.code === LlmErrorCode.OutputTruncated)
  )
}

/**
 * The caller root generated files go under. A message with no sender would
 * share one folder with every other sender-less message on its channel, so it
 * gets none and the generators refuse to write. A task with no message at all
 * (cron, system) keeps the reserved system folder.
 */
export function generatedOutputsRoot(
  sourceMessage: Task['sourceMessage'],
  callerRoot: string | undefined
): string | undefined {
  if (sourceMessage && !(sourceMessage.sender ?? '').trim()) return undefined
  return callerRoot
}

const GENERATOR_TOOL_PREFIX = 'clerum__generate_'

/**
 * A helper registry's copies of the native tools that write files: `file_write`
 * behind the memory guard, bound to the root the tool writes under, and each
 * generator with the helper's file-name prefix, so siblings writing to the
 * shared output folder never replace each other's files. Registering under
 * the same name replaces the tool.
 */
function wrapHelperNativeTools(registry: NativeToolRegistry, fileNamePrefix: string): void {
  const fileWrite = registry.get('file_write')
  if (fileWrite) {
    const root = registry.fileToolsRoot
    // file_write is registered only with a root, so this cannot happen; a
    // guard with no root to check against must not fall back to no guard.
    if (root === undefined) throw new Error('helper file_write guard has no file tools root')
    registry.register(new HelperFileWriteGuard(fileWrite, root))
  }
  for (const definition of registry.listDefinitions()) {
    if (!definition.name.startsWith(GENERATOR_TOOL_PREFIX)) continue
    const generator = registry.get(definition.name)
    if (generator) registry.register(new HelperGeneratorNaming(generator, fileNamePrefix))
  }
}

/** True when any message of a model request carries an image part. */
function requestCarriesImage(messages: readonly ChatMessage[]): boolean {
  return messages.some(message => message.contentParts?.some(part => part.type === 'image'))
}

export interface TaskExecutorDeps {
  conversationManager: ConversationManager
  llmProvider: SingleTurnProvider
  mcpManager: McpManager | null
  workspaceService: Workspace | undefined
  /** Host-owned store shared across tasks; task registries receive caller-bound handles. */
  gfsDownloadStore?: GfsDownloadStore
  /** Trusted caller workspace root, separate from memory-tool availability. */
  gfsCallerWorkspacePath?: string
  /** Issue #1640 (X3/X10) — Host-owned PVC store for retained channel attachments. */
  channelAttachmentStore?: ChannelAttachmentStore
  /**
   * Optional live channel caller context resolver. It replaces
   * `resolveProviderWorkflowCallerContext` and answers no channel profile.
   */
  resolveChannelCallerContext?: (
    message: IncomingMessage,
    traceContext?: TraceContextV1 | null
  ) => Promise<WorkflowCallerContext | null>
  config: AgentConfig
  modelName: string
  /**
   * R2 — context-window override for the effective model, read from the
   * allowlist entry by the per-task resolver. Feeds the reasoning-factory
   * breakdown denominator and the PressureContextManager budget. Undefined →
   * fall back to `CLERUM_CONTEXT_MAX_TOKENS` (today's behaviour).
   */
  contextWindowTokens?: number
  approvalConfig: ApprovalConfig | undefined
  /**
   * Live approval snapshot. Interactive tasks read tools, the live set, the
   * ceiling and the channel cap (switch and approver policy) through this.
   */
  approvalConfigProvider: () => ApprovalConfigSnapshot
  /** Live name of the Host, for the prompt. Undefined while there is no Host. */
  agentNameProvider: () => string | undefined
  /** Live helper sub-agents switch. A getter, so a Host edit reaches running executors. Absent means disabled. */
  subAgentsProvider?: () => SubAgentsConfig
  /** Host-wide running-helper counter, shared by every executor of this process. */
  helperCapacity?: HelperCapacity
  /** Host-wide helper model-call gate, shared by every executor of this process. */
  helperModelGate?: HelperModelGate
  /**
   * The state machine's helper-approval broker. Without it a spawn keeps the
   * stage 1 behaviour, whatever `helperApprovalCards` says.
   */
  helperCards?: { request(req: HelperCardRequest): Promise<HelperCardOutcome> }
  guardrailsConfig?: GuardrailsConfig
  coreEvents: SimpleEventEmitter
  cronScheduler: CronScheduler | null
  taskLifecycle: TaskLifecycle
  /**
   * Returns operator-managed env vars (ConfigStore snapshot) for the
   * shell-tool spawn-time merge. Optional — falls back to {} when omitted.
   */
  dynamicEnvProvider?: () => Record<string, string>
  /**
   * Returns ConfigStore-managed secret name/value pairs for the output
   * sanitizer to redact from tool output. Optional — falls back to no
   * extra redaction when omitted.
   */
  secretEntriesProvider?: () => Array<{ name: string; value: string }>
  /**
   * Optional usage reporter + static host context. When both are present,
   * every successful LLM round-trip enqueues an LlmUsageEvent. Absent in
   * dev mode and in tests.
   */
  usageReporter?: UsageReporter
  usageStaticContext?: AdapterStaticContext
  governedRunReporter?: GovernedRunReporter

  /**
   * IronClaw invariant #2 (P.3 + T1.5): resolver for spillover refs in the
   * approval snapshot. Defaults to a fresh `FsSpilloverResolver` against
   * `spilloverStorage` if provided, else `StubSpilloverResolver` (passthrough
   * for inline content, throw for refs — useful for tests).
   */
  spilloverResolver?: SpilloverResolver

  /**
   * T1.5 — Tool-result spillover. When set, oversized tool outputs are
   * persisted out-of-band and the `tool` message ships a rich summary plus
   * the `spillover_ref` URI. Also drives `clerum__spillover_read` registration
   * in the native tool registry and the resolver default above.
   */
  spilloverStorage?: SpilloverStorage

  /**
   * T2.2 — Process-wide system-prompt cache. When set together with
   * `appConfig.promptCacheEnabled`, `buildLoopConfig` consults the cache
   * (keyed by sessionKey) to fetch the tiered `SystemPromptParts` and
   * forwards them to the cache-aware path of the LLM port. Absent in tests
   * and when the flag is OFF.
   */
  promptCache?: PromptCache

  /**
   * T3.1 — backend for `clerum__session_search`. When set together with a
   * `sourceMessage`, the tool is registered in the native registry. Absent
   * when the SQLite store is disabled (memory mode) or when the feature
   * flag `CLERUM_SESSION_SEARCH_ENABLED` is OFF.
   */
  sessionSearchService?: SessionSearchService

  /**
   * R5 — provider-fallback support for THIS task. When present with a non-empty
   * `policy.fallbacks`, `buildLoopConfig` wraps the primary `LlmPort` so an
   * eligible provider error switches to the next fallback (adapter-per-attempt
   * so `usage_events` records the pair really served). Absent → no failover.
   */
  failover?: ExecutorFailoverSupport

  /**
   * Dedicated shell classifier. When it returns a caller, auto judges shell
   * with that provider instead of the chat or failover pair. Null keeps the
   * chat pair. The session read must use the same pair.
   */
  shellClassifierProvider?: () => ShellClassifierCaller | null

  /** Live, service-authenticated checkpoint for v2 runtime effects. */
  actionAuthorityCheckpoint?: RuntimeActionCheckpoint
  /**
   * Issue #654 — live-catalog image-input capability lookup, keyed by the
   * (provider, model) the adapter is about to send. Threaded to the primary
   * port AND every failover adapter so the guard checks the pair that really
   * runs. Absent → images fail closed with `LLM_IMAGE_INPUT_UNKNOWN` and
   * text-only turns are unchanged.
   */
  imageInput?: ImageInputResolver

  // Callbacks to coordinator
  onApprovalNeeded: (requestId: string, taskId: string, approval: PendingApproval) => void
  onComplete: (task: Task) => void
  onFail: (task: Task, error: TaskError, attachments?: Attachment[]) => void
}

export interface TaskToolRegistry {
  registry: ToolRegistry
  nativeRegistry: NativeToolRegistry
  loopController: LoopController
  /** Natives hidden from `tools[]` by native `auto`; empty in `direct`. */
  discoverableNatives: ToolDefinition[]
  bridge?: LoopConfig['bridge']
  /** Exact internal membership from the task's completed native registration. */
  nativeNames: ReadonlySet<string>
}

export class TaskExecutor {
  private readonly responseSafety: BasicSafety
  readonly taskId: string
  private task: Task
  private conversation: Conversation | null = null
  private state: ExecutorState = 'processing'
  private deps: TaskExecutorDeps
  private abortController = new AbortController()
  private readonly executionBudget: TaskExecutionBudget
  private legacyApprovalBudget = false
  private readonly completedAttachments: Attachment[] = []
  private toolRegistryPromise: Promise<TaskToolRegistry> | null = null
  private preparedGfsFiles: PreparedGfsFile[] = []
  private readonly spilloverResolver: SpilloverResolver
  /**
   * P.2 token counter. Built lazily on the first call to
   * `getOrCreateTokenCounter()` and shared across `runAgentLoop`,
   * `LlmPortAdapter`, and `PressureContextManager` so `recordObservedUsage`
   * accumulates across iterations of the same task.
   */
  private tokenCounter: TokenCounter | null = null
  /** #731 — the task's context window, resolved and logged once. */
  private contextWindow: number | null = null
  /**
   * C15/C16 — one turn-owned attachment read ledger per executor. An executor
   * runs one task, and a task is one turn, so the ledger starts zeroed and is
   * never reset. The native tool registry is memoized for the life of this
   * executor, so the tool holds THIS instance by reference and the ledger
   * mutates in place; `restore()` loads the persisted snapshot on an approval
   * resume that continues the same turn.
   */
  private readonly attachmentReadLedger = new AttachmentReadLedger()
  /** Whether this turn may hold an answer of the channel directory. */
  private readonly directoryMemory = new DirectoryMemory()
  /**
   * P2 token budgets (§5.2) — snapshot of the conversation's lifetime token
   * counters captured at task start, used as the per-task brake baseline.
   * Set in `run()` (once per task) only when the P1 verdict carried a per-task
   * cap; reused unchanged across `resumeAfterApproval`. `null` → brake disabled.
   */
  private taskTokenBaseline: TaskTokenBaseline | null = null
  private workflowCallerContextOverride: WorkflowCallerContext | null | undefined
  private workflowAccessDeniedResponse: string | null = null
  private workflowAccessDeniedReason: ProviderWorkflowAccessDenialReason | null = null
  /** What the pre-session check learned about the channel; a cold resume has none. */
  private channelProfile: ChannelProfile | undefined
  private resolvedLinkedUserId: string | undefined
  private hydratedChannelAttachments: HydratedChannelAttachment[] = []
  private identityAbortReason: 'identity_revoked' | 'identity_changed' | null = null
  private currentTurnToolNames = new Set<string>()
  private gfsRetentionOwnerSettlement: Promise<void> | undefined
  /**
   * Latency attribution (stateless-agents): per-turn phase timing. Created at
   * run() start; emits one [TurnTiming] info line when the task completes.
   * Purely observational — never affects control flow (fail-safe recorder).
   */
  private turnTiming: TurnTimingRecorder | null = null
  /**
   * Settings of the last loop config this executor built, for helper loops.
   * A helper is spawned from inside the parent's loop, so it is always set by
   * then; `helperLoopContext()` refuses to run before it.
   */
  private sharedLoopSettings?: SharedLoopSettings

  // Completion tracking for graceful shutdown
  private resolveCompletion: (() => void) | null = null
  private completionPromise: Promise<void>

  constructor(task: Task, deps: TaskExecutorDeps) {
    this.task = task
    this.taskId = task.id
    this.deps = deps
    const initialLinkedUserId =
      task.admittedLinkedUserId?.trim() ||
      task.sourceMessage?.admittedLinkedUserId?.trim() ||
      undefined
    if (initialLinkedUserId) {
      this.resolvedLinkedUserId = initialLinkedUserId
    }
    this.executionBudget = new TaskExecutionBudget(
      deps.config.maxTaskDuration,
      deps.config.maxToolCallsPerTask
    )
    this.responseSafety = new BasicSafety(deps.secretEntriesProvider)
    // T1.5 — prefer a caller-supplied resolver (tests/mocks); else build the
    // FS-backed one from the storage; else fall back to the P.3 stub so
    // dev/test paths without spillover wired still work.
    this.spilloverResolver =
      deps.spilloverResolver ??
      (deps.spilloverStorage
        ? new FsSpilloverResolver({ storage: deps.spilloverStorage })
        : new StubSpilloverResolver())
    this.completionPromise = new Promise<void>(resolve => {
      this.resolveCompletion = resolve
    })
  }

  get executorState(): ExecutorState {
    return this.state
  }

  get pendingApproval(): PendingApproval | undefined {
    return this.conversation?.pending_approval
  }

  /**
   * The task that owns the open turn of this executor's conversation, which
   * every task on the session key shares. The conversation's pending approval
   * belongs to that task, since only the task that started the turn can
   * suspend it.
   */
  get turnOwnerTaskId(): string | undefined {
    return this.conversation?.activeTaskId
  }

  private approvedToolCorrelation: { toolCallId: string; approvalRequestId: string } | undefined

  /**
   * The serialized session key this executor owns (the store's LRU/evict key,
   * `<userId>:<channelType>:<channelId>[:<threadId>]`). Exposed so callers
   * (e.g. `AgentStateMachine.compactSession`) can detect "this session is
   * currently owned by an executor" without reaching into the private
   * conversation field.
   *
   * MUST agree with the key the store evicts by and the prompt-cache key.
   * Prefers `conversation.session_key` (the serialized key); falls back to
   * `user_id` only for conversations created before that field existed.
   * Do NOT return the bare `user_id`: `user_id` is `msg.sender`, which would
   * (a) never match the serialized `opts.sessionKey` in the busy guard and
   * (b) collide across channels/threads of the same user in the prompt cache.
   */
  get sessionKey(): string | undefined {
    return this.conversation?.session_key ?? this.conversation?.user_id
  }

  get conversationId(): string | undefined {
    return this.conversation?.id
  }

  get sourceTask(): Task {
    return this.task
  }

  /** Issue #1640 (X11) — identity scope for `reconcileChannelIdentity`. */
  get identityScope(): ChannelIdentityScopedRecord {
    const msg = this.task.sourceMessage
    const identity = msg?.providerIdentity
    return {
      medium:
        identity?.medium ?? (isExternalChannelType(msg?.channelType) ? msg?.channelType : null),
      workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity) ?? null,
      providerUserId: identity?.providerUserId ?? msg?.sender ?? null,
      providerChannelId: identity?.providerChannelId ?? msg?.channelId ?? null,
      communicationChannelRef: communicationChannelRefForIdentity(identity),
      linkedUserId:
        this.resolvedLinkedUserId ??
        this.task.admittedLinkedUserId ??
        msg?.admittedLinkedUserId ??
        null,
    }
  }

  /**
   * Issue #1640 (X11, R85) — abort this executor due to channel identity
   * revocation or unlink->relink. Unlike ordinary cancellation, identity-abort
   * skips `cancelTurn` / `persistTurnCancel` (never resurrecting an ended
   * session back to `'idle'`) and suppresses response/error disclosure.
   * It writes no lifecycle transition: the reconcile that calls it does.
   */
  abortForIdentity(reason: 'identity_revoked' | 'identity_changed'): void {
    const suspended = this.state === 'waiting_approval'
    this.identityAbortReason = reason
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error(reason))
    }
    if (suspended) {
      // A suspended run has already returned, so its finally block will not
      // re-enter. Join owner release and completion explicitly, as abort() does.
      void this.settleGfsRetentionOwner().then(() => this.resolveCompletion?.())
    }
  }

  /** The AbortSignal for this executor's loop. Used by Task 3 tests. */
  get signal(): AbortSignal {
    return this.abortController.signal
  }

  async rehydrateWaitingApproval(sessionKey: string, approval: PendingApproval): Promise<void> {
    const message = this.task.sourceMessage
    // `AgentStateMachine.bootstrap` converts the persisted row's `linkedUserId`
    // into `admittedLinkedUserId` on the task and the message; it is the only
    // reader of the persisted spelling (X111).
    const persistedLinkedUserId =
      this.task.admittedLinkedUserId?.trim() || message?.admittedLinkedUserId?.trim() || undefined
    if (persistedLinkedUserId) {
      this.resolvedLinkedUserId = persistedLinkedUserId
    }
    this.conversation = await this.deps.conversationManager.getOrCreate(sessionKey, {
      userId: message?.sender,
      channelType: message?.channelType,
      // Columns are written only when this creates the row; a stored row (an
      // old-format key included) is loaded as is under the stored `sessionKey`.
      channelId: sessionChannelIdFor(
        message?.channelType,
        message?.channelId,
        message?.providerIdentity?.providerTarget
      ),
      threadId: message?.threadId,
      source: message?.channelType,
      ...(persistedLinkedUserId ? { linkedUserId: persistedLinkedUserId } : {}),
    })
    if (
      this.conversation.pending_approval?.request_id !== approval.request_id ||
      this.conversation.activeTaskId !== this.taskId
    ) {
      throw new Error('persisted approval does not match its active conversation task')
    }
    if (approval.task_budget !== undefined) this.executionBudget.restore(approval.task_budget)
    else if (approval.legacy_budget === true) this.legacyApprovalBudget = true
    else throw new Error('Pending approval has no verifiable execution budget')
    // A '*' entry is not a grant, but an older process may have left one in
    // memory: drop it so nothing ever reads it as consent.
    this.conversation.auto_approved_tools.delete('*')
    this.task.traceContext = approval.traceContext ?? this.conversation.traceContext ?? null
    this.state = 'waiting_approval'
  }

  /**
   * Returns a promise that resolves when the executor finishes (completed, failed, or denied).
   * Used by AgentStateMachine.stop() to await graceful shutdown.
   */
  waitForCompletion(): Promise<void> {
    return this.completionPromise
  }

  /**
   * Run the task through the LLM tool-use loop.
   * On completion, calls onComplete or onFail callback.
   * On need_approval, sets state and calls onApprovalNeeded.
   */
  async run(): Promise<void> {
    logger.info({ taskId: this.taskId }, 'Task starting')

    try {
      this.state = 'processing'
      this.executionBudget.start(this.abortController)
      this.turnTiming = new TurnTimingRecorder(this.task.createdAt)

      // 1. Resolve session key and run the pre-session channel identity gate
      // BEFORE `getOrCreate` / `startTurn` (`X10`: R76, R88). The gate never
      // rotates the session (owner decision D1).
      // INVARIANT: for source==='cron' this MUST produce the same session key that
      // cronDispatch.ts enqueued the task under (both call resolveCronTaskSessionKey).
      const msg = this.task.sourceMessage
      const cronSession =
        this.task.source === 'cron' ? resolveCronTaskSessionKey(this.task) : undefined
      const sessionKey = resolveTaskSessionKey(this.task)
      logger.debug({ taskId: this.taskId }, 'Session resolved')

      const isExternalChannelMsg =
        this.task.source !== 'cron' && msg !== undefined && isExternalChannelType(msg.channelType)
      const hasChannelAttachmentIds = (msg?.channelAttachmentIds?.length ?? 0) > 0
      const hasAttachmentIngestErrors = (msg?.attachmentIngestErrors?.length ?? 0) > 0
      const rawUserInput = msg?.content || this.task.conversationHistory[0]?.content || ''
      // What people and the model read: the stored turn and the session title.
      // Decisions about the text read `rawUserInput`, the text before
      // channel-reader put names in it. It can still hold a name Slack sent,
      // such as the author of a forwarded message.
      const shownUserInput = msg?.readableContent ?? rawUserInput

      if (isExternalChannelMsg && (msg.providerIdentity || hasChannelAttachmentIds)) {
        const preSessionOutcome = await withAbort(
          () => this.resolveExternalChannelPreSessionIdentity(msg, sessionKey),
          this.abortController.signal
        )
        if (preSessionOutcome.kind === 'complete_without_session') {
          await this.completeWithoutSession(preSessionOutcome.content)
          return
        }
        if (preSessionOutcome.kind === 'transient_error') {
          this.state = 'failed'
          this.deps.onFail(this.task, {
            code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE',
            message: 'Unable to verify sender identity right now. Please try again.',
            retryable: true,
            provider: 'unknown',
          })
          return
        }
      }

      const sessionLoadStart = Date.now()
      this.conversation = await this.deps.conversationManager.getOrCreate(sessionKey, {
        userId: cronSession?.userId ?? msg?.sender,
        channelType: cronSession?.channelType ?? msg?.channelType,
        channelId:
          cronSession?.channelId ??
          sessionChannelIdFor(
            msg?.channelType,
            msg?.channelId,
            msg?.providerIdentity?.providerTarget
          ),
        threadId: cronSession?.threadId ?? msg?.threadId,
        source: cronSession?.channelType ?? msg?.channelType,
        // R2 — record the effective model served (resolved by the agent from the
        // session's saved selection before this executor was built) in the
        // `sessions.model` telemetry column at INSERT time.
        model: this.deps.modelName,
        ...(this.resolvedLinkedUserId ? { linkedUserId: this.resolvedLinkedUserId } : {}),
      })
      if (this.task.traceContext?.origin === 'channel_event' && !this.task.traceContext.sessionId) {
        this.task.traceContext = {
          ...this.task.traceContext,
          sessionId: this.conversation.id,
        }
      }

      const isChannelAttachmentOnly =
        this.task.source === 'channel' &&
        isExternalChannelMsg &&
        rawUserInput.trim().length === 0 &&
        (hasChannelAttachmentIds || hasAttachmentIngestErrors)

      // Issue #1640 (X9/X10): hydrate active retained channel attachments BEFORE
      // `startTurn()` transitions `sessions.state` to `'processing'` so a fresh
      // turn never resurrects already-expired attachments (`expires_at < now`)
      // that have not yet been swept, while mid-turn reads and `resumeAfterApproval()`
      // still honor the `sessions.state = 'processing'` pin (`R36`, `R87`).
      if (isExternalChannelMsg && this.resolvedLinkedUserId) {
        this.hydratedChannelAttachments = await withAbort(
          () =>
            hydrateActiveChannelAttachments({
              conversationStore: this.deps.conversationManager.getStore(),
              sessionKey,
              linkedUserId: this.resolvedLinkedUserId!,
              currentTurnAttachmentIds: msg?.channelAttachmentIds,
            }),
          this.abortController.signal
        )
      }

      const currentReceived = this.hydratedChannelAttachments.filter(item => item.isCurrentTurn)
      const persistedUserInput = isChannelAttachmentOnly
        ? attachmentOnlyUserInputMarker(currentReceived.length)
        : shownUserInput

      // Auto-title (spec 15): derive the title from the first turn's non-empty
      // text. #1640 R32 / X114: on external channels only, where attachment-only
      // turns exist, a later non-empty text turn titles a session whose
      // `conversation.title == null`. Attachment-only turns never derive a title.
      const shouldDeriveTitle =
        !isChannelAttachmentOnly &&
        shownUserInput.trim().length > 0 &&
        (this.conversation.turns.length === 0 ||
          (isExternalChannelMsg && this.conversation.title == null))
      const derivedTitle = shouldDeriveTitle
        ? deriveAutoTitle(
            this.responseSafety.sanitizeFreeformContent(shownUserInput, {
              secretWarning: 'Potential secret detected in session title',
            }).content
          )
        : ''
      // Empty first input (or whitespace-only) → no title; let the client keep
      // its placeholder rather than persisting an empty string via COALESCE.
      const autoTitle = derivedTitle.length > 0 ? derivedTitle : undefined
      // D3 — awaited durability barrier: the user message must be durable
      // before the LLM loop runs (it is the replay anchor after a crash). A
      // rejected write rolls back the turn inside startTurn and lands in
      // run()'s catch as a clean task failure.
      await this.deps.conversationManager.startTurn(
        this.conversation,
        persistedUserInput,
        this.taskId,
        this.task.traceContext ?? null,
        autoTitle
      )
      this.turnTiming?.addSessionLoadMs(Date.now() - sessionLoadStart)

      // P2 token budgets (§5.2) — capture the per-task brake baseline NOW, before
      // this task consumes anything. The conversation's lifetime counters are
      // session-cumulative (persist across restarts), so the brake measures the
      // DELTA vs this snapshot — a long-lived session is never aborted just for
      // accumulated history. Gated on the P1 verdict carrying a per-task cap so
      // the no-cap path stays identical to before (no baseline, brake disabled).
      this.captureTaskTokenBaseline()

      await withAbort(() => this.prepareChannelWorkflowCallerContext(), this.abortController.signal)
      this.enqueueGovernedRunEvent('run_start', `task:${this.taskId}:start`)
      if (this.workflowAccessDeniedResponse && looksLikeWorkflowAccessRequest(rawUserInput)) {
        this.logProviderWorkflowAccessDenied('request')
        await this.completeWithStaticResponse(this.workflowAccessDeniedResponse)
        return
      }

      // Issue #1640 (X9): deterministic early exit for attachment-only channel
      // turns — ZERO LLM calls, ZERO tool executions.
      if (isChannelAttachmentOnly) {
        const confirmation = buildAttachmentOnlyConfirmationReply({
          received: currentReceived,
          ingestErrors: msg?.attachmentIngestErrors,
          priorImagePixelLimit: CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS,
        })
        await this.completeWithStaticResponse(confirmation)
        return
      }

      // A durable turn and authorized caller context precede all file writes.
      // Only metadata receipts join the first provider request; no source bytes
      // or visual projection are requested by this generic preparation stage.
      const references = this.task.sourceMessage?.fileReferenceResolutions
      if (hasLargeAvailableGfsReferences(references)) {
        const preparationLoopConfig = await withAbort(
          () => this.buildLoopConfig({ skipContextManager: true }),
          this.abortController.signal
        )
        // Await the transfer itself; withAbort would release the task while a
        // signal-ignoring producer could still settle. The shared execution path
        // carries the signal and cleanup must finish before terminal settlement.
        this.preparedGfsFiles = await prepareGfsFiles(references!, {
          config: preparationLoopConfig,
          callerIdentity: this.task.sourceMessage?.sender,
          toolTimeoutMs: appConfig.nativeTool.toolTimeout,
          budget: this.executionBudget,
        })
        this.executionBudget.assertTime()
      }

      // 2. Run the tool-use loop
      this.currentTurnToolNames.clear()
      const result = await this.runAgentLoop()

      // 3. Handle result
      await this.handleLoopResult(result)

      if (
        (this.state as ExecutorState) !== 'waiting_approval' &&
        !this.abortController.signal.aborted
      ) {
        this.state = 'completed'
        logger.info({ taskId: this.taskId }, 'Task completed')
        this.turnTiming?.emit(this.taskId)
        this.deps.onComplete(this.task)
      } else if (this.abortController.signal.aborted) {
        logger.info({ taskId: this.taskId }, 'Task cancelled')
      }
    } catch (error) {
      if (this.identityAbortReason !== null) {
        logger.info(
          { taskId: this.taskId, reason: this.identityAbortReason },
          'Task unwound cleanly after channel identity abort'
        )
        return
      }
      if (
        this.abortController.signal.aborted &&
        !(this.abortController.signal.reason instanceof TaskLimitError)
      ) {
        if (this.conversation)
          await this.handleLoopResult({ type: 'cancelled', reason: 'signal_aborted' })
        return
      }
      if (this.abortController.signal.reason instanceof TaskLimitError)
        error = this.abortController.signal.reason
      if (error instanceof TaskLimitError && this.conversation) {
        this.executionBudget.pause()
        try {
          if (this.conversation.state === 'processing')
            await this.deps.conversationManager.completeTurn(this.conversation, error.message)
          else await this.deps.conversationManager.failTurn(this.conversation)
        } catch (persistError) {
          // A failed durable write must not prevent lifecycle failure or completion release.
          logger.error(
            { taskId: this.taskId, err: persistError },
            'Failed to persist task limit interruption'
          )
        }
      }
      const taskError = this.toTaskError(error)
      logger.error(
        { taskId: this.taskId, code: taskError.code, retryable: taskError.retryable, err: error },
        'Task failed'
      )
      this.state = 'failed'
      if (endsAtTurnLimit(error) && this.completedAttachments.length > 0) {
        this.deps.onFail(this.task, taskError, [...this.completedAttachments])
      } else {
        this.deps.onFail(this.task, taskError)
      }
    } finally {
      await this.settleGfsRetentionOwner()
      this.executionBudget.pause()
      if (this.state !== 'waiting_approval' || this.abortController.signal.aborted)
        this.resolveCompletion?.()
    }
  }

  /**
   * The executor's spillover resolver for one approved call.
   * FsSpilloverResolver attaches a context to any ApprovalExpiredError it
   * throws: `ctx`, or, while helper calls resolve concurrently, possibly
   * another call's (see `FsSpilloverResolver.withContext`). Other resolver
   * implementations (e.g. test mocks) are expected to throw their own
   * ApprovalExpiredError directly.
   */
  private spilloverResolverFor(ctx: {
    taskId: string
    requestId: string
    toolName: string
  }): (m: Pick<ToolResult, 'content' | 'spillover_ref'>) => Promise<string> {
    return async m => {
      const resolver = this.spilloverResolver
      if (resolver instanceof FsSpilloverResolver) {
        return resolver.withContext(ctx, () => resolver.resolve(m))
      }
      return resolver.resolve(m)
    }
  }

  /**
   * Resume execution after approval was granted.
   */
  async resumeAfterApproval(
    alwaysApprove: boolean,
    userId?: string,
    shell?: {
      shellAction?: ShellAction
      effectiveMode: ApprovalMode
      surface: 'desktop' | 'channel'
    }
  ): Promise<void> {
    if (this.state !== 'waiting_approval' || !this.conversation) {
      throw new Error(`Cannot resume: executor state is ${this.state}`)
    }

    logger.info({ taskId: this.taskId }, 'Resuming after approval')

    try {
      this.state = 'processing'

      // Guard: abort may have been called between approval request and resume.
      // The subscriber that aborted us already transitioned the task to cancelled.
      // Just clean up our own execution state. (PR-186 review M2; Invariant I1)
      if (this.abortController.signal.aborted) {
        logger.info({ taskId: this.taskId }, 'Resume cancelled: already aborted')
        return
      }

      const savedApproval = this.conversation.pending_approval
      // Restore before legacy renewal or missing-context recovery can re-pause
      // this turn. Those branches must not stamp a fresh attachment budget.
      if (savedApproval) this.restoreAttachmentReadLedger(savedApproval)
      if (savedApproval) this.directoryMemory.restore(savedApproval)
      mergeCollectedAttachments(this.completedAttachments, savedApproval?.attachments ?? [])
      collectToolAttachments(savedApproval?.completed_results ?? [], this.completedAttachments)
      this.executionBudget.start(this.abortController)
      const approvalBeforeResolution = this.conversation.pending_approval
      if (this.legacyApprovalBudget && approvalBeforeResolution) {
        await this.handleLoopResult({
          type: 'need_approval',
          approval: {
            ...approvalBeforeResolution,
            request_id: randomUUID(),
            replaces_request_id: approvalBeforeResolution.request_id,
            legacy_budget: false,
            description:
              'Confirm continuation with a new execution budget; prior consumption was not recorded. ' +
              approvalBeforeResolution.description,
          },
        })
        this.legacyApprovalBudget = false
        return
      }
      await this.deps.conversationManager.approve(this.conversation, alwaysApprove, userId, shell)
      if (approvalBeforeResolution?.tool_call_id) {
        this.approvedToolCorrelation = {
          toolCallId: approvalBeforeResolution.tool_call_id,
          approvalRequestId: approvalBeforeResolution.request_id,
        }
      }
      this.currentTurnToolNames.clear()

      // Issue #1640 (X10/X11, R38/R87): hydrate active retained channel attachments
      // after `approve()` sets `sessions.state = 'processing'` so resumed
      // `clerum__attachment_read` / `clerum__document_read` / `clerum__gfs_save_attachment`
      // tools see retained attachments on both warm and cold restarts.
      const resumeMsg = this.task.sourceMessage
      if (
        this.task.source !== 'cron' &&
        resumeMsg &&
        isExternalChannelType(resumeMsg.channelType) &&
        this.resolvedLinkedUserId &&
        this.sessionKey
      ) {
        this.hydratedChannelAttachments = await withAbort(
          () =>
            hydrateActiveChannelAttachments({
              conversationStore: this.deps.conversationManager.getStore(),
              sessionKey: this.sessionKey!,
              linkedUserId: this.resolvedLinkedUserId!,
              currentTurnAttachmentIds: resumeMsg.channelAttachmentIds,
            }),
          this.abortController.signal
        )
      }

      const approval = this.conversation.pending_approval

      // Every production producer saves the conversation context with the
      // approval, so this branch should never run. Without it the approved call
      // cannot be resumed: re-running the loop fails closed (the model's new call
      // has a new id, so the gate asks again), but it can repeat the same card.
      // Log it at error level so it never goes unnoticed.
      if (!approval?.context_snapshot?.length) {
        logger.error(
          { taskId: this.taskId, requestId: approvalBeforeResolution?.request_id },
          'Approved call has no saved context; re-running the loop, which will ask again'
        )
        // There is no frozen call to execute. A regenerated call must not
        // consume the old approval through a name-only approval/guardrail gate.
        this.executionBudget.assertTime()
        this.conversation.pending_approval = undefined
        const result = await this.runAgentLoop()
        await this.handleLoopResult(result)
        if (
          (this.state as ExecutorState) !== 'waiting_approval' &&
          !this.abortController.signal.aborted
        ) {
          this.state = 'completed'
          this.deps.onComplete(this.task)
        } else if (this.abortController.signal.aborted) {
          logger.info({ taskId: this.taskId }, 'Task cancelled')
        }
        return
      }

      // IronClaw invariant #2 (P.3 §4.3): resolve any spillover refs in the
      // snapshot BEFORE we execute the approved tool. If a ref is dead (TTL
      // expired or GC'd) we abort early — the audit invariant is that what
      // executes equals what the user approved. Re-running prior tools to
      // regenerate the blob could yield different output (web page changed,
      // file modified) → audit broken. The approved-call sequence
      // (`resolveApprovedBatch`, `executeApprovedTool`, `approvedCallMessages`)
      // takes everything as arguments, so another runner can share it; the
      // bookkeeping around it stays here.
      const resolveCtx = {
        taskId: this.taskId,
        requestId: approval.request_id,
        toolName: approval.tool_name,
      }
      const resolveOnce = this.spilloverResolverFor(resolveCtx)
      // The batch results the frozen messages do not hold yet, resolved.
      let batchResults: ToolResult[]
      try {
        batchResults = (await resolveApprovedBatch(approval, resolveOnce)).batch
      } catch (error) {
        if (error instanceof ApprovalExpiredError) {
          logger.warn({ taskId: this.taskId }, 'Approval expired before tool execution')
          await this.deps.conversationManager.failTurn(this.conversation!)
          this.state = 'failed'
          this.deps.onFail(this.task, {
            code: 'approval_expired',
            message: error.payload.user_message,
            retryable: false,
            provider: this.deps.llmProvider.getProviderType(),
          })
          return
        }
        throw error
      }

      // Execute approved tool outside loop.
      // IronClaw invariant #1: the snapshot's frozen messages must reach the
      // LLM verbatim — compaction would invalidate validateToolLinkages.
      const loopConfig = await withAbort(
        () => this.buildLoopConfig({ skipContextManager: true }),
        this.abortController.signal
      )
      // Warm resume: the task still holds the message it received, so the
      // resumed loop projects a freshly rendered block. A cold resume (task
      // rebuilt from the durable row) has no channelContext and gets only the
      // text about names and the mentions of the member's own message.
      this.assignModelOnlyChannelContext(loopConfig)
      const suspendedCall = {
        id: approval.tool_call_id,
        name: approval.tool_name,
        arguments: approval.parameters,
      }
      const displayName = getDisplayName(suspendedCall.name)
      logger.info({ taskId: this.taskId, toolName: suspendedCall.name }, 'Executing approved tool')
      this.currentTurnToolNames.add(suspendedCall.name)

      // executeToolCalls emits reportToolStart AFTER the approval gate, so approved
      // tools bypass it entirely. Emit the SSE bookends here so the UI sees the
      // full tool_start → tool_progress × N → tool_complete sequence (matching the
      // normal non-approval path). Without this, the UI has no step card to update
      // on tool_progress and is stuck visually on the approval dialog.
      const reporter = progressReporterRegistry.get(this.taskId)
      if (reporter) {
        reporter.reportToolStart({
          taskId: '', // overridden by SseProgressReporter
          toolCallId: suspendedCall.id,
          toolName: suspendedCall.name,
          displayName,
          intentSummary: approval.intent_summary ?? `Using ${displayName}...`,
          iteration: 0,
          stepIndex: 0,
          totalSteps: 1,
          inputPreview: extractInputPreview(suspendedCall.name, suspendedCall.arguments),
        })
      }

      const execStart = Date.now()
      this.executionBudget.assertTime()
      // approve() already resolved the durable approval. Consume its retained
      // RAM copy before execution so the next model-generated call cannot reuse
      // it through either approval gate. The local frozen approval still owns
      // message reconstruction and any connect_required re-suspension below.
      this.conversation.pending_approval = undefined
      // The frozen request: its messages plus the batch results before this call.
      // The result gets the same post_tool_use redaction as a call the loop admits.
      const toolResult = await executeApprovedTool(approval, loopConfig, batchResults)
      collectToolAttachments([toolResult], this.completedAttachments)
      this.executionBudget.assertTime()

      if (reporter) {
        reporter.reportToolComplete({
          taskId: '',
          toolCallId: toolResult.tool_call_id,
          toolName: toolResult.name,
          displayName,
          durationMs: Date.now() - execStart,
          isError: toolResult.is_error ?? false,
          errorSummary: toolResult.is_error ? sanitizeError(toolResult.content) : undefined,
          iteration: 0,
          stepIndex: 0,
          totalSteps: 1,
          outputPreview: buildOutputPreview(toolResult.rawContent ?? toolResult.content),
          metadata: toolResult.metadata,
        })
      }

      // U5 — the re-executed tool surfaced a 401 on an oauth mcp-server. Suspend
      // durably for reactive OAuth consent INSTEAD of feeding the auth error to
      // the LLM. The connect suspension inherits the SAME tool coordinates
      // (via `suspendedCall`) + the frozen `context_snapshot`/`completed_results`
      // so the NEXT resume (after the user connects) re-executes the SAME tool.
      // The failed connect `toolResult` is intentionally dropped — it never
      // enters the reconstructed message history. No machine loop: each resume is
      // human-gated (approve/connect), and the client already exhausted its
      // single 401 refresh-retry before throwing (McpAuthError).
      const connectMarker = extractConnectRequiredMarker(toolResult.metadata)
      if (connectMarker) {
        const connectApproval = buildConnectRequiredApproval(suspendedCall, connectMarker)
        connectApproval.context_snapshot = approval.context_snapshot
        connectApproval.completed_results = approval.completed_results
        connectApproval.intent_summary = approval.intent_summary
        connectApproval.attachments = approval.attachments
        connectApproval.traceContext = approval.traceContext ?? this.task.traceContext ?? null
        await this.handleLoopResult({ type: 'need_approval', approval: connectApproval })
        if (
          (this.state as ExecutorState) !== 'waiting_approval' &&
          !this.abortController.signal.aborted
        ) {
          this.state = 'completed'
          this.turnTiming?.emit(this.taskId)
          this.deps.onComplete(this.task)
        } else if (this.abortController.signal.aborted) {
          logger.info({ taskId: this.taskId }, 'Task cancelled')
        }
        return
      }

      // The approved call already ran. Drop the one-shot so a later call of the
      // same name, with arguments the user did not see, has to ask again.
      this.conversation.pending_approval = undefined

      // Reconstruct messages from the resolved batch results (invariant #2),
      // without their spillover refs; only the results the snapshot does not
      // answer yet are appended (P1, A-1). The response attachments below
      // keep their separate collection.
      const messages = approvedCallMessages(
        approval,
        batchResults,
        toolResult,
        loopConfig.imageSourceIdentity === true
      )

      const previousAttachments = [
        ...(approval.attachments || []),
        ...this.collectAttachments([...(approval.completed_results || []), toolResult]),
      ]
      loopConfig.workflowIntentText = workflowIntentText(messages, this.task.sourceMessage)
      // A15 U1 — the approved tool ended the turn: no further model call.
      const result: LoopResult = toolResult.stopTurn
        ? turnStopResult(loopConfig, 0, toolResult.stopTurn.message, [])
        : await runToolUseLoop(loopConfig, messages)

      // Preserve attachments
      if (previousAttachments.length > 0) {
        if (result.type === 'response' || result.type === 'exhaustion') {
          result.attachments = [...previousAttachments, ...(result.attachments || [])]
        } else if (result.type === 'need_approval') {
          result.approval.attachments = [
            ...(result.approval.attachments || []),
            ...previousAttachments,
          ]
          // The new snapshot already holds this batch's tool messages; the
          // results stay for their attachments, marked so the next resume
          // does not append them again (A-1).
          result.approval.completed_results = [
            ...[...(approval.completed_results || []), toolResult].map(prior => ({
              ...prior,
              answeredInSnapshot: true as const,
            })),
            ...(result.approval.completed_results || []),
          ]
        }
      }

      await this.handleLoopResult(result)
      if (
        (this.state as ExecutorState) !== 'waiting_approval' &&
        !this.abortController.signal.aborted
      ) {
        this.state = 'completed'
        this.turnTiming?.emit(this.taskId)
        this.deps.onComplete(this.task)
      } else if (this.abortController.signal.aborted) {
        logger.info({ taskId: this.taskId }, 'Task cancelled')
      }
    } catch (error) {
      if (this.identityAbortReason !== null) {
        logger.info(
          { taskId: this.taskId, reason: this.identityAbortReason },
          'Task unwound cleanly after channel identity abort'
        )
        return
      }
      if (
        this.legacyApprovalBudget &&
        !this.abortController.signal.aborted &&
        !(error instanceof TaskLimitError) &&
        this.conversation?.pending_approval?.legacy_budget === true
      ) {
        this.state = 'waiting_approval'
        const pending = this.conversation.pending_approval
        this.deps.onApprovalNeeded(pending.request_id, this.taskId, pending)
        logger.error(
          { taskId: this.taskId, err: error },
          'Approval renewal failed; existing approval retained'
        )
        return
      }
      if (
        this.abortController.signal.aborted &&
        !(this.abortController.signal.reason instanceof TaskLimitError)
      ) {
        if (this.conversation)
          await this.handleLoopResult({ type: 'cancelled', reason: 'signal_aborted' })
        return
      }
      if (this.abortController.signal.reason instanceof TaskLimitError)
        error = this.abortController.signal.reason
      if (error instanceof TaskLimitError && this.conversation) {
        this.executionBudget.pause()
        try {
          if (this.conversation.state === 'processing')
            await this.deps.conversationManager.completeTurn(this.conversation, error.message)
          else await this.deps.conversationManager.failTurn(this.conversation)
        } catch (persistError) {
          // A failed durable write must not prevent lifecycle failure or completion release.
          logger.error(
            { taskId: this.taskId, err: persistError },
            'Failed to persist task limit interruption'
          )
        }
      }
      const taskError = this.toTaskError(error)
      logger.error(
        { taskId: this.taskId, code: taskError.code, retryable: taskError.retryable, err: error },
        'Resume failed'
      )
      this.state = 'failed'
      if (endsAtTurnLimit(error) && this.completedAttachments.length > 0) {
        this.deps.onFail(this.task, taskError, [...this.completedAttachments])
      } else {
        this.deps.onFail(this.task, taskError)
      }
    } finally {
      await this.settleGfsRetentionOwner()
      this.executionBudget.pause()
      if (this.state !== 'waiting_approval' || this.abortController.signal.aborted)
        this.resolveCompletion?.()
    }
  }

  /**
   * Convert an unknown thrown error into a structured TaskError.
   * LlmError → pass through its code/message/retryable/provider.
   * Anything else → retryable ApiCallFailed with provider from the LLM.
   */
  private toTaskError(error: unknown): TaskError {
    if (error instanceof RuntimeActionAuthorityError) {
      return {
        code: error.code,
        message: error.code,
        retryable: error.code === 'authority_unavailable',
        provider: 'unknown',
      }
    }
    if (error instanceof TaskLimitError)
      return {
        code: error.code,
        message: error.message,
        retryable: false,
        provider: this.deps.llmProvider.getProviderType(),
      }
    if (error instanceof LlmError) {
      return {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        provider: error.provider,
        httpStatus: error.httpStatus,
        providerCode: error.providerCode,
      }
    }
    return {
      code: LlmErrorCode.ApiCallFailed,
      message: error instanceof Error ? error.message : String(error),
      retryable: true,
      provider: this.deps.llmProvider.getProviderType(),
    }
  }

  /**
   * Deny the pending approval.
   *
   * **IronClaw write-through (T2.1)**: `ConversationManager.deny` awaits the
   * durable pending_approval delete before returning, so we await here too —
   * the channel notification (responseCallback) only fires after the DB
   * mutation lands. Callers that fire-and-forget should attach `.catch(...)`.
   *
   * A denial fails safe: if recording it throws, the call is still cancelled
   * and the task still completes, then the error is rethrown so the caller can
   * report that the denial was not saved.
   */
  async deny(options?: { record?: boolean; userId?: string }): Promise<void> {
    if (this.state !== 'waiting_approval' || !this.conversation) return

    const toolName = this.conversation.pending_approval?.tool_name || 'unknown'
    try {
      await this.deps.conversationManager.deny(this.conversation, options)
    } finally {
      // Terminal SSE event emitted automatically when onComplete → queue.completeTask
      // → lifecycle.transition('completed') fires (SseProgressReporter subscription).

      const denialMessage = `Tool \`${toolName}\` was denied by the user. The operation was not performed.`
      if (this.task.responseCallback) {
        this.task.responseCallback({ response: denialMessage }).catch(err => {
          logger.error({ taskId: this.taskId, err }, 'Failed to send denial')
        })
      }

      this.state = 'completed'
      await this.settleGfsRetentionOwner()
      this.deps.onComplete(this.task)
      this.resolveCompletion?.()
    }
  }

  /**
   * Signal an abort. The loop exits at its next checkpoint.
   *
   * Idempotent self-healing: drives the TaskLifecycle transition to 'cancelled'
   * before firing the AbortController. In the normal v2 flow the AgentStateMachine
   * lifecycle subscriber already transitioned the task before calling abort(), so
   * this transition() call returns AlreadyTerminal — a zero-cost no-op. For any
   * future direct caller that bypasses the subscriber (shutdown paths, test helpers,
   * new approval-denial flows), the task self-heals to 'cancelled' instead of being
   * stranded at 'processing'.
   *
   * Critically this does NOT write task.status directly — only TaskLifecycle writes
   * task state (Invariant I1 preserved). PR-193 review #1.
   */
  abort(): void {
    const suspended = this.state === 'waiting_approval'
    this.deps.taskLifecycle.transition(this.task.id, 'cancelled', 'user_requested')
    this.abortController.abort()
    if (suspended) {
      // A suspended run has already returned, so its finally block will not
      // re-enter. Its producers have settled; join owner release explicitly.
      void this.settleGfsRetentionOwner().then(() => this.resolveCompletion?.())
    }
  }

  // ── Private helpers ───────────────────────────────────────────────

  /**
   * P2 token budgets (§5.2) — snapshot the conversation's lifetime token
   * counters as the per-task brake baseline. No-op (leaves `taskTokenBaseline`
   * null → brake disabled) unless the P1 verdict carried a per-task cap.
   */
  private captureTaskTokenBaseline(): void {
    if (!this.hasTaskBudgetCap() || !this.conversation) return
    this.taskTokenBaseline = snapshotTaskTokenBaseline(this.conversation)
  }

  /**
   * A retention owner spans preparation and an approval suspension in this
   * process; pins live in memory, so after a Host restart a cold resume finds
   * no pin and its file may have expired or been evicted, and the model
   * downloads it again. Release happens only after this executor reaches a
   * terminal state. A failed release leaves the pin in place, so its files stay
   * protected until the Host restarts or until each copy reaches its
   * `expiresAt`, whichever comes first: expiry is absolute and a pin never
   * protects an expired copy.
   */
  private settleGfsRetentionOwner(): Promise<void> {
    if (this.state === 'waiting_approval' && !this.abortController.signal.aborted)
      return Promise.resolve()
    if (this.gfsRetentionOwnerSettlement) return this.gfsRetentionOwnerSettlement
    this.gfsRetentionOwnerSettlement = (async () => {
      const callerIdentity = gfsStoreCallerIdentity(this.task.sourceMessage)
      const store = this.deps.gfsDownloadStore
      if (!store?.isAvailable()) return
      try {
        await store.releaseReceiptOwner(this.taskId, callerIdentity)
      } catch (error) {
        logger.error(
          { taskId: this.taskId, callerIdentity, err: error },
          'GFS retention owner release failed; retained records remain protected until restart or expiry'
        )
      }
    })()
    return this.gfsRetentionOwnerSettlement
  }

  /** True when the P1 budget verdict carried a per-task cap (tokens or cost). */
  private hasTaskBudgetCap(): boolean {
    const v = this.task.budgetVerdict
    return !!v && (v.maxTaskTokens != null || v.maxTaskCost != null)
  }

  /**
   * R2.6 — model-aware context window. The allowlist entry for the effective
   * model wins. Without one, a subscription provider uses its 256k default and
   * every other provider the fixed `CLERUM_CONTEXT_MAX_TOKENS` env (#731).
   * Subscription tasks log the window and its source once.
   */
  private contextMaxTokens(): number {
    if (this.contextWindow !== null) return this.contextWindow
    const provider = this.deps.llmProvider.getProviderType()
    const { contextWindowTokens, source } = resolveContextWindow(
      provider,
      this.deps.contextWindowTokens,
      appConfig.contextMaxTokens
    )
    if (isLlmProvider(provider) && descriptorFor(provider).defaultContextWindowTokens) {
      logger.info(
        {
          event: 'context_window_resolved',
          component: 'TaskExecutor',
          taskId: this.taskId,
          provider,
          model: this.deps.modelName,
          // Not `contextWindowTokens`: SENSITIVE_KEY_RE in logger.ts redacts it;
          // logPayloadKeys.test.ts rejects such keys.
          contextWindow: contextWindowTokens,
          source,
        },
        'Context window resolved for the task'
      )
    }
    this.contextWindow = contextWindowTokens
    return contextWindowTokens
  }

  /**
   * C15/C16 — restore the turn ledger from the approval's own snapshot. The
   * persisted value is authoritative and independent of message history, so
   * compaction and earlier turns cannot change it. A missing or invalid
   * snapshot fails closed: compacted history cannot prove that nothing was
   * spent. New approvals always carry even the valid zero snapshot.
   */
  private restoreAttachmentReadLedger(approval: PendingApproval): void {
    const persisted = readAttachmentReadLedgerSnapshot(approval.task_budget?.attachmentReadLedger)
    if (persisted) {
      // Warm resume must never decrease what the live turn already recorded.
      this.attachmentReadLedger.restore(
        mergeAttachmentReadLedgerSnapshots(this.attachmentReadLedger.snapshot(), persisted)
      )
      return
    }
    logger.warn(
      { component: 'TaskExecutor', taskId: this.taskId, reason: 'attachment_read_ledger_missing' },
      'Approval has no usable attachment ledger; failing closed for the rest of the turn'
    )
    this.attachmentReadLedger.exhaust(this.contextMaxTokens())
  }

  /**
   * #731 — the attempt contract's `maxMessages` for the provider, or
   * `undefined` when it has none. An unregistered provider type has no
   * contract, the same case `buildSourceMessageContentParts` guards with
   * `isLlmProvider`.
   */
  private contractMaxMessages(): number | undefined {
    const providerType = this.deps.llmProvider.getProviderType()
    if (!isLlmProvider(providerType)) return undefined
    return descriptorFor(providerType).maxMessages
  }

  private getOrCreateTokenCounter(): TokenCounter {
    if (!this.tokenCounter) {
      this.tokenCounter = createTokenCounter(this.deps.llmProvider, this.deps.modelName, {
        offline: appConfig.tokenizerOffline,
      })
      // Fire warmup asynchronously. `count()` awaits internally if it races.
      void this.tokenCounter.warmup().catch(err => {
        logger.warn({ taskId: this.taskId, err }, 'Token counter warmup failed')
      })
    }
    return this.tokenCounter
  }

  private async runAgentLoop(): Promise<LoopResult> {
    const historyStart = Date.now()
    let messages = this.deps.conversationManager.buildMessageHistory(this.conversation!)
    // #731: the history is compacted at the same share of the model's window
    // at which the context manager starts compacting, not at a fixed count,
    // and measured the way the manager measures it for that decision (#739).
    const compactionThreshold = Math.floor(COMPACTION_PRESSURE_THRESHOLD * this.contextMaxTokens())
    const tokenCounter = this.getOrCreateTokenCounter()
    messages = await compactConversation(
      messages,
      undefined,
      compactionThreshold,
      msgs => tierDecisionTokens(msgs, [], tokenCounter, appConfig.tokenizerDryrun),
      {
        enabled: appConfig.compactionPrePruneEnabled,
        options: {
          protectedTailTurns: appConfig.compactionPrePruneProtectedTailTurns,
          summaryThresholdTokens: appConfig.compactionPrePruneSummaryTokens,
          maxArgsBytes: appConfig.compactionPrePruneMaxArgsBytes,
          dedupEnabled: appConfig.compactionPrePruneDedup,
          oneLineSummariesEnabled: appConfig.compactionPrePruneOneLine,
          jsonSafeTruncateEnabled: appConfig.compactionPrePruneJsonTruncate,
          stripMediaEnabled: appConfig.compactionPrePruneStripMedia,
        },
      }
    )
    this.directoryMemory.startFrom(messages)
    // History rehydration + pre-prune compaction are part of the session-load
    // cost the user pays before the first model byte.
    this.turnTiming?.addSessionLoadMs(Date.now() - historyStart)
    const lastMessage = messages[messages.length - 1]
    const sourceMessageAttachments = this.buildSourceMessageContentParts(
      lastMessage?.role === 'user' ? lastMessage.content : ''
    )
    if (sourceMessageAttachments.length > 0) {
      if (lastMessage?.role === 'user') {
        messages[messages.length - 1] = {
          ...lastMessage,
          // Parts are authoritative: `content` is restated from the text parts
          // so a message with images cannot contradict its own projection.
          content: textContentFromParts(sourceMessageAttachments),
          contentParts: sourceMessageAttachments,
        }
      }
    } else if (lastMessage?.role === 'user' && this.hydratedChannelAttachments.length > 0) {
      const channelImageParts = await this.buildChannelRetainedImageContentParts(
        lastMessage.content
      )
      if (channelImageParts) {
        messages[messages.length - 1] = {
          ...lastMessage,
          content: textContentFromParts(channelImageParts.parts),
          contentParts: channelImageParts.parts,
          ...(channelImageParts.hasImageParts ? { imageOrigin: 'channel_retained' as const } : {}),
        }
      }
    }
    // T2.2 — when the prompt cache is on, the volatile per-turn metadata
    // (date, channel, sender, cron) moves out of the (now byte-stable) system
    // prompt and into a `<turn-context>` block prepended to the LAST user
    // message of the turn. Only the first user message of the turn gets it;
    // `tool` messages keep their content untouched.
    // #666 / #1640 — the block is also the only carrier of the `attached_file`,
    // `retained_file`, `attached_image`, `retained_image`, `referenced_file`,
    // and `referenced_folder` lines, so a message with file attachments,
    // retained channel attachments, or resolved file/location references gets
    // it with the cache off too.
    const hasFileAttachments =
      this.task.sourceMessage?.attachments?.some(attachment => attachment.kind === 'file') === true
    const hasChannelAttachments = this.hydratedChannelAttachments.length > 0
    const hasFileReferences = (this.task.sourceMessage?.fileReferenceResolutions?.length ?? 0) > 0
    const hasLocationReferences =
      (this.task.sourceMessage?.locationReferenceResolutions?.length ?? 0) > 0
    const promptAssemblyStart = Date.now()
    const loopConfig = await withAbort(() => this.buildLoopConfig(), this.abortController.signal)
    this.assignModelOnlyChannelContext(loopConfig)
    const promptAssemblyMs = Date.now() - promptAssemblyStart
    // The save instruction follows the registry that was actually built, so it
    // appears exactly when the model can call the tool.
    const saveAvailable = loopConfig.toolRegistry.get(GFS_SAVE_ATTACHMENT_TOOL) !== null
    // The folder instruction follows the same registry: a Host with gfs.read
    // and no gfs.write resolves the folder but has no tool that writes into it.
    const folderTools: TurnContextFolderTools = {
      write: FOLDER_WRITE_TOOLS.some(name => loopConfig.toolRegistry.get(name) !== null),
      list: loopConfig.toolRegistry.get(GFS_LIST_TOOL) !== null,
    }
    const gfsTools = GFS_TOOL_NAMES.some(name => loopConfig.toolRegistry.get(name) !== null)
    const gfsStatLinkLookup =
      loopConfig.toolRegistry.get(GFS_STAT_TOOL) !== null &&
      [...GFS_TOOLS_WITHOUT_WEB_LINKS].some(name => loopConfig.toolRegistry.get(name) !== null)
    // With a profile-ui base and GFS tools, the block carries the EvenDrive
    // link instruction even when the turn holds nothing else. Reference lines
    // that carry a link already bring the block through the reference checks.
    if (
      appConfig.promptCacheEnabled ||
      hasFileAttachments ||
      hasChannelAttachments ||
      hasFileReferences ||
      hasLocationReferences ||
      saveAvailable ||
      (appConfig.profileUiBaseUrl && gfsTools)
    ) {
      this.prependTurnContextBlock(messages, saveAvailable, folderTools, {
        gfsTools,
        gfsStatLinkLookup,
      })
    }
    if (this.turnTiming) {
      // buildLoopConfig assembles the tool registry (MCP schemas) and the
      // system identity (workspace files / tiered prompt parts).
      this.turnTiming.addPromptAssemblyMs(promptAssemblyMs)
      let inputChars = 0
      for (const m of messages) {
        if (typeof m.content === 'string') inputChars += m.content.length
      }
      this.turnTiming.setInputCharsApprox(inputChars)
    }
    loopConfig.workflowIntentText = workflowIntentText(messages, this.task.sourceMessage)
    return runToolUseLoop(loopConfig, messages)
  }

  /**
   * Sets `loopConfig.modelOnlyContext` on a Slack turn: the channel context the
   * task holds in memory, budgeted against the smallest window the task can be
   * served with, or only the text about names and the mentions of the member's
   * own message when it carries no channel context (a direct message, a
   * scheduled turn, a cold resume). Where the message was sent stands first, when
   * channel-reader said it; on a scheduled turn that shows a name, whose name it
   * is. Other channels get nothing.
   */
  private assignModelOnlyChannelContext(loopConfig: LoopConfig): void {
    const source = this.task.sourceMessage
    if (source?.channelType !== 'slack') return
    const ownMentions = source.mentions ?? []
    const text = source.channelContext
      ? renderChannelContextBlock(
          source.channelContext,
          attachmentContextWindow(
            this.contextMaxTokens(),
            this.deps.llmProvider.getProviderType(),
            this.deps.failover?.policy.fallbacks ?? [],
            this.deps.failover?.contextWindowForPair,
            appConfig.contextMaxTokens
          ),
          ownMentions
        )
      : namesText(ownMentions, [], false)
    const scheduledByName = this.task.source === 'cron' && source.senderName !== undefined
    loopConfig.modelOnlyContext = [
      ...(source.channelConversation ? [conversationSentence(source.channelConversation)] : []),
      ...(scheduledByName ? [SCHEDULED_SENTENCE] : []),
      text,
    ].join('\n')
  }

  /**
   * The sender as the model reads it: the name in the chat, else the Evenfire
   * name, else the id. A name is chosen by the person, so it is shown as one
   * quoted literal. A scheduled turn created from Slack has no
   * `providerIdentity`: nobody sent it. It shows the name of who created the
   * job, or nothing when the job has none, because its `sender` is only a
   * Slack id.
   */
  private modelSender(): string | null {
    const source = this.task.sourceMessage
    if (source?.senderName !== undefined) return quotePromptValue(source.senderName)
    const personName = this.channelProfile?.personName
    if (personName !== undefined) return quotePromptValue(personName)
    if (source?.channelType === 'slack' && !source.providerIdentity) return null
    return source?.sender ?? null
  }

  /**
   * T2.2 — prepend the `<turn-context>` block to the latest user message
   * (mutates in place). The block carries date/channel/sender/cron; an empty
   * cron source still produces a valid block. For cron-originated turns with
   * no human user text we inject a synthetic `<cron task>` placeholder so the
   * wire shape stays consistent (P1-004 §5.5).
   */
  private prependTurnContextBlock(
    messages: ChatMessage[],
    saveAvailable: boolean,
    folderTools: TurnContextFolderTools,
    gfs: { gfsTools: boolean; gfsStatLinkLookup: boolean }
  ): void {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role !== 'user') continue
      const attachedFiles = [
        ...attachedFilesForTurnContext(this.task.sourceMessage?.attachments),
        ...turnContextFilesFromHydrated(this.hydratedChannelAttachments),
      ]
      const channelImages = turnContextImagesFromHydrated(this.hydratedChannelAttachments)
      const block = buildTurnContextBlock({
        date: new Date(),
        channel: {
          type: this.task.sourceMessage?.channelType ?? 'internal',
          sender: this.modelSender(),
        },
        channelProfile: this.channelProfile,
        cron: this.task.cronJobId
          ? {
              jobId: this.task.cronJobId,
              scheduledFor: new Date().toISOString(),
            }
          : undefined,
        attachedFiles,
        channelImages,
        attachmentIngestErrors: this.task.sourceMessage?.attachmentIngestErrors,
        attachmentSave: saveAvailable
          ? { images: attachedImagesForTurnContext(this.task.sourceMessage?.attachments) }
          : undefined,
        referencedFiles: referencedFilesForTurnContext(
          this.task.sourceMessage?.fileReferenceResolutions
        ),
        referencedFolders: referencedFoldersForTurnContext(
          this.task.sourceMessage?.locationReferenceResolutions
        ),
        folderTools,
        preparedGfsFiles: this.preparedGfsFiles,
        profileUiBaseUrl: appConfig.profileUiBaseUrl,
        ...gfs,
      })
      const isCron = this.task.cronJobId !== undefined
      if (m.contentParts && m.contentParts.length > 0) {
        // Keep the parts/`content` invariant the Codex V2 parser enforces: the
        // block moves with the text it is prepended to.
        const contentParts = prependTextToParts(m.contentParts, block)
        messages[i] = { ...m, contentParts, content: textContentFromParts(contentParts) }
        return
      }
      const baseContent =
        m.content && m.content.length > 0 ? m.content : isCron ? '<cron task>' : m.content
      messages[i] = { ...m, content: block + baseContent }
      return
    }
  }

  private async handleLoopResult(result: LoopResult): Promise<void> {
    if (result.type === 'need_approval') {
      mergeCollectedAttachments(this.completedAttachments, result.approval.attachments ?? [])
      collectToolAttachments(result.approval.completed_results ?? [], this.completedAttachments)
    } else if ('attachments' in result) {
      mergeCollectedAttachments(this.completedAttachments, result.attachments ?? [])
    }
    if (this.abortController.signal.reason instanceof TaskLimitError)
      throw this.abortController.signal.reason
    if (result.type !== 'cancelled') this.executionBudget.assertTime()
    // T1.4 — clear anti-thrash bookkeeping at any terminal outcome. `need_approval`
    // is NOT terminal (it suspends), so the state must survive into resume.
    if (this.conversation && result.type !== 'need_approval' && this.conversation.compactionState) {
      this.conversation.compactionState = undefined
    }
    switch (result.type) {
      case 'response':
      case 'exhaustion': {
        if (
          result.type === 'exhaustion' &&
          result.reason !== 'task_budget' &&
          result.reason !== 'turn_stop'
        )
          throw new TaskLimitError(
            'TASK_ITERATION_LIMIT',
            `Task stopped before completion after ${this.executionBudget.maxIterations} iterations. Continuation requires a new budget.`
          )
        const rawContent = result.type === 'response' ? result.content : result.message
        const guardedContent = await withAbort(
          () => this.guardProviderWorkflowTriggerClaim(rawContent),
          this.abortController.signal
        )
        this.executionBudget.assertTime()
        const sanitized = this.responseSafety.sanitizeAssistantResponse(guardedContent)
        const content = sanitized.content
        if (sanitized.was_modified) {
          this.deps.coreEvents.emit({
            type: 'safety:output_sanitized',
            data: {
              toolName: 'assistant_response',
              originalLength: guardedContent.length,
              sanitizedLength: content.length,
              taskId: this.taskId,
            },
            timestamp: new Date(),
          })
        }
        // Issue #1640 (R79/R85): suppress completion persistence and response
        // disclosure if an identity abort fired while the loop was finishing.
        if (this.identityAbortReason !== null) {
          logger.info(
            { taskId: this.taskId, reason: this.identityAbortReason },
            'Suppressing response commit and disclosure after channel identity abort'
          )
          break
        }
        // D3 — awaited durability barrier: the turn must be durable BEFORE the
        // client ACK (responseCallback). On a rejected write, follow the
        // need_approval pattern below: fail the turn and rethrow so run()'s
        // catch surfaces a clean failure — the client never gets an ACK for a
        // turn that was not persisted.
        this.executionBudget.assertTime()
        this.executionBudget.pause()
        try {
          await this.deps.conversationManager.completeTurn(this.conversation!, content)
        } catch (err) {
          if (this.identityAbortReason === null) {
            await this.deps.conversationManager.failTurn(this.conversation!)
          }
          throw err
        }
        if (this.identityAbortReason !== null) {
          break
        }
        if (this.task.responseCallback) {
          await this.task.responseCallback({
            response: content,
            attachments: result.attachments,
          })
        }
        // Terminal SSE event emitted automatically when onComplete → queue.completeTask
        // → lifecycle.transition('completed') fires (SseProgressReporter subscription).
        break
      }

      case 'need_approval': {
        if (this.identityAbortReason !== null) {
          logger.info(
            { taskId: this.taskId, reason: this.identityAbortReason },
            'Suppressing approval suspension after channel identity abort'
          )
          break
        }
        // C15/C16 — every pause (first, legacy re-pause, connect re-pause)
        // funnels through here, so the turn's attachment read ledger is stamped
        // inside the existing `task_budget` JSON column. Compaction cannot
        // lose it; no new column or migration is needed.
        const attachmentReadLedger = this.attachmentReadLedger.snapshot()
        result.approval.task_budget = {
          ...this.executionBudget.pause(),
          attachmentReadLedger,
        }
        this.directoryMemory.stamp(result.approval)
        // #666 R4-M2 / #1640 X11 — persist the sanitized source message
        // (including linkedUserId, allowlisted providerIdentity, and
        // channelAttachmentIds) so warm/cold resume can verify live identity
        // and load retained bytes from ChannelAttachmentStore.
        result.approval.sourceMessage = sourceMessageForResume(this.task.sourceMessage, {
          linkedUserId: this.resolvedLinkedUserId,
        })
        // Durable write FIRST: under sqlite/dual the suspend can reject. We
        // must not tell the client "suspended" (SSE) or register the approval
        // before the durable state lands — otherwise a rejected write leaves a
        // contradictory SSE + an un-resolvable, poisoned conversation. On
        // failure, reset the turn (→ Idle) and rethrow so run()'s catch
        // surfaces it as a clean failure (CRIT-1 / sqlite-stores-10).
        try {
          await this.deps.conversationManager.suspendForApproval(
            this.conversation!,
            result.approval
          )
        } catch (err) {
          if (!result.approval.replaces_request_id && this.identityAbortReason === null)
            await this.deps.conversationManager.failTurn(this.conversation!)
          throw err
        }
        if (this.identityAbortReason !== null) {
          logger.info(
            { taskId: this.taskId, reason: this.identityAbortReason },
            'Suppressing approval registration after channel identity abort'
          )
          break
        }
        if (result.approval.replaces_request_id) this.legacyApprovalBudget = false
        const reporter = progressReporterRegistry.get(this.taskId)
        if (reporter) {
          // U5 — carry the reason (+ mcpServerName for connect_required)
          // so the desktop distinguishes an OAuth-consent suspension from the
          // default HITL gate. Absent reason → 'approval_required' (back-compat).
          const wire = pendingApprovalWireFields(result.approval)
          const capturedDisplayName =
            this.task.source === 'channel' && this.task.sourceMessage?.channelType === 'rpc'
              ? pendingApprovalDisplayNameOverride(result.approval)
              : undefined
          reporter.emitSuspended(
            capturedDisplayName ?? getDisplayName(result.approval.tool_name),
            result.approval.request_id,
            {
              reason: result.approval.reason ?? 'approval_required',
              mcpServerName: result.approval.mcpServerName,
              alwaysApproveAllowed: wire.alwaysApproveAllowed,
              shellCard: wire.shellCard,
              toolName: result.approval.tool_name,
              parameters: result.approval.parameters,
            }
          )
        }
        this.state = 'waiting_approval'
        this.deps.onApprovalNeeded(result.approval.request_id, this.taskId, result.approval)
        break
      }

      case 'cancelled': {
        // Issue #1640 (X11, R85): identity-abort MUST skip `cancelTurn` /
        // `persistTurnCancel` so `state = 'idle'` is NEVER written back onto
        // an ended session (avoiding resurrection or UNIQUE collision against
        // User B's fresh session).
        if (this.identityAbortReason !== null) {
          logger.info(
            { taskId: this.taskId, reason: this.identityAbortReason },
            'Task cancelled for channel identity change; skipping cancelTurn'
          )
          break
        }
        // Release the conversation turn lock AND scrub the cancelled user_input from
        // LLM history so it does not leak into the next turn (BUG-9).
        // cancelTurn sets a synthetic assistant response on this task's open turn so that
        // buildMessageHistory emits a clean user↔assistant alternation. It skips the
        // cancel when this task has no open turn (already cancelled, or never started).
        this.deps.conversationManager.cancelTurn(this.conversation!, this.taskId)
        // NOTE: We do NOT write task.status or task.completedAt here — TaskLifecycle is the
        // single writer (Invariant I1). The cancel subscriber in AgentStateMachine already
        // transitioned the task to cancelled before the loop checkpoint fired executor.abort().
        // Calling lifecycle.transition again would return AlreadyTerminal — redundant and
        // misleading.
        logger.info({ taskId: this.taskId }, 'Task cancelled')
        this.enqueueGovernedRunEvent('run_end', `task:${this.taskId}:end`, {
          status: 'cancelled',
        })
        break
      }

      case 'error': {
        await this.deps.conversationManager.failTurn(this.conversation!)
        throw result.error
      }

      default: {
        const _exhaustive: never = result
        void _exhaustive
      }
    }
  }

  /**
   * Issue #1640 (X10, R76/R78/R88) — pre-session fail-closed completion helper.
   * Delivers a static response and terminal progress event WITHOUT calling
   * `getOrCreate`, `startTurn`, `completeTurn`, or touching SQLite `sessions`,
   * `messages`, or `messages_fts`.
   */
  private async completeWithoutSession(rawContent: string): Promise<void> {
    this.abortController.signal.throwIfAborted()
    this.executionBudget.assertTime()
    this.ensureProgressReporter()
    const sanitized = this.responseSafety.sanitizeAssistantResponse(rawContent)
    const content = sanitized.content
    this.executionBudget.pause()
    this.task.result = {
      response: content,
      model: this.deps.modelName,
      toolsUsed: [],
    }
    if (this.task.responseCallback) {
      await this.task.responseCallback({ response: content })
    }
    this.state = 'completed'
    logger.info({ taskId: this.taskId }, 'Completed without session')
    this.deps.onComplete(this.task)
  }

  private async resolveExternalChannelPreSessionIdentity(
    msg: IncomingMessage,
    sessionKey: string
  ): Promise<
    | { kind: 'proceed' }
    | { kind: 'complete_without_session'; content: string }
    | { kind: 'transient_error' }
  > {
    if (!msg.providerIdentity) {
      this.setProviderWorkflowAccessDenied(msg, 'missing_provider_identity')
      if ((msg.channelAttachmentIds?.length ?? 0) > 0) {
        this.logProviderWorkflowAccessDenied('request')
        return { kind: 'complete_without_session', content: this.workflowAccessDeniedResponse! }
      }
      return { kind: 'proceed' }
    }

    let resolution: ProviderCallerResolution
    try {
      resolution = await this.resolveChannelCaller(msg, {
        channelProfile: msg.channelType === 'slack' || msg.channelType === 'teams',
      })
    } catch (error) {
      const detailed = classifyAuthorizationFailureDetailed(error)
      if (detailed === 'account_unresolved' || detailed === 'channel_access_denied') {
        this.setProviderWorkflowAccessDenied(msg, 'unverified_provider_identity')
        this.logProviderWorkflowAccessDenied('request')
        return { kind: 'complete_without_session', content: this.workflowAccessDeniedResponse! }
      }
      logResolveFailure(detailed, msg.providerIdentity, {
        fields: { taskId: this.taskId, err: error },
        message: 'Transient error resolving external channel identity before session load',
      })
      return { kind: 'transient_error' }
    }

    const context = resolution.callerContext
    const liveLinkedUserId = context?.targetUserId?.trim() ?? ''
    if (!liveLinkedUserId) {
      this.setProviderWorkflowAccessDenied(msg, 'unverified_provider_identity')
      const existingSession = await this.deps.conversationManager.getSessionByKeyAsync(sessionKey)
      const strictUnresolved =
        Boolean(this.task.admittedLinkedUserId?.trim() || msg.admittedLinkedUserId?.trim()) ||
        (msg.channelAttachmentIds?.length ?? 0) > 0 ||
        (msg.attachmentIngestErrors?.length ?? 0) > 0 ||
        this.deps.channelAttachmentStore !== undefined ||
        Boolean(existingSession?.linked_user_id)
      if (strictUnresolved) {
        this.logProviderWorkflowAccessDenied('request')
        return { kind: 'complete_without_session', content: this.workflowAccessDeniedResponse! }
      }
      return { kind: 'proceed' }
    }

    this.workflowAccessDeniedResponse = null
    this.workflowAccessDeniedReason = null
    this.workflowCallerContextOverride = context

    // R88: verify queued task's admitted linkedUserId still matches live identity.
    const admittedLinkedUserId =
      this.task.admittedLinkedUserId?.trim() || msg.admittedLinkedUserId?.trim() || undefined
    if (admittedLinkedUserId && liveLinkedUserId !== admittedLinkedUserId) {
      logger.warn(
        { taskId: this.taskId, sessionKey },
        'Queued task linked user no longer matches live channel identity; failing closed without session'
      )
      return {
        kind: 'complete_without_session',
        content:
          'Your channel account link changed while this message was queued. Please resend your message.',
      }
    }

    // The session stays keyed by sender and CommunicationChannel, and the
    // workspace and GFS caller root by (sender, medium) (an owner decision): a
    // linked-id change neither rotates the session nor moves the workspace.
    // The verified id scopes linked data (attachments, search).
    this.resolvedLinkedUserId = liveLinkedUserId
    this.channelProfile = resolution.channelProfile
    return { kind: 'proceed' }
  }

  private async completeWithStaticResponse(rawContent: string): Promise<void> {
    this.abortController.signal.throwIfAborted()
    this.executionBudget.assertTime()
    this.ensureProgressReporter()
    const sanitized = this.responseSafety.sanitizeAssistantResponse(rawContent)
    const content = sanitized.content
    if (sanitized.was_modified) {
      this.deps.coreEvents.emit({
        type: 'safety:output_sanitized',
        data: {
          toolName: 'assistant_response',
          originalLength: rawContent.length,
          sanitizedLength: content.length,
          taskId: this.taskId,
        },
        timestamp: new Date(),
      })
    }
    // D3 — same barrier-before-ACK contract as handleLoopResult 'response'.
    if (this.identityAbortReason !== null) return
    this.executionBudget.assertTime()
    this.executionBudget.pause()
    try {
      await this.deps.conversationManager.completeTurn(this.conversation!, content)
    } catch (err) {
      if (this.identityAbortReason === null) {
        await this.deps.conversationManager.failTurn(this.conversation!)
      }
      throw err
    }
    if (this.identityAbortReason !== null) return
    this.task.result = {
      response: content,
      model: this.deps.modelName,
      toolsUsed: [],
    }
    if (this.task.responseCallback) {
      await this.task.responseCallback({ response: content })
    }
    this.state = 'completed'
    logger.info({ taskId: this.taskId }, 'Completed with static response')
    this.deps.onComplete(this.task)
  }

  private ensureProgressReporter(): SseProgressReporter {
    // Idempotent get-or-create via the shared registry helper (same construction
    // site now reused by AgentStateMachine.handleTaskFailure for pre-executor
    // failures). Static fail-closed responses bypass the tool loop, but channel
    // readers still rely on the task lifecycle terminal event to update the user.
    return ensureReporter(
      this.taskId,
      this.deps.taskLifecycle,
      new BasicSafety(this.deps.secretEntriesProvider)
    )
  }

  /**
   * R5 — wrap the primary `LlmPort` with provider-failover when a policy is
   * wired for this task. Fallback entries are served by their OWN adapters,
   * built with the SAME per-task usage sink as the primary (so session token
   * accounting + `usage_events` stay correct) and a per-pair token counter.
   * Returns the primary unchanged when no policy / no fallbacks (byte-identical).
   */
  private wrapFailoverPort(
    primaryPort: LlmPortAdapter,
    onUsageRecorded: (usage: SessionTokenUsage) => void
  ): LlmPort {
    const support = this.deps.failover
    if (!support || support.policy.fallbacks.length === 0) return primaryPort
    const primaryProvider = this.deps.llmProvider.getProviderType()
    const primaryModel = this.deps.modelName
    return maybeWrapFailover({
      primaryPort,
      primaryPair: { provider: primaryProvider, model: primaryModel },
      engine: support.engine,
      policy: support.policy,
      buildFallbackPort: index => {
        const entry = support.policy.fallbacks[index]
        // R5.7 — a SAME-provider fallback (other key) respects the session's
        // model; a CROSS-provider fallback serves its fixed entry model
        // (ignoring the session selection). #654: resolve the effective model
        // BEFORE building so the provider's SDK, the token counter, the usage
        // event and the image guard all name the model that is really sent.
        const servedModel = entry.provider === primaryProvider ? primaryModel : entry.model
        const provider = support.buildProvider({ ...entry, model: servedModel })
        if (!provider) return null
        const counter = createTokenCounter(provider, servedModel, {
          offline: appConfig.tokenizerOffline,
        })
        const fallbackPort = new LlmPortAdapter(
          provider,
          servedModel,
          provider.getProviderType(),
          this.deps.usageReporter,
          this.deps.usageStaticContext,
          this.buildDefaultUsageContext(),
          counter,
          onUsageRecorded,
          this.deps.imageInput
        )
        const authorityBinding = this.task.sourceMessage?.authorityV2
        if (!authorityBinding) return fallbackPort
        const checkpoint =
          this.deps.actionAuthorityCheckpoint ?? (async () => 'unavailable' as const)
        return withRuntimeActionAuthorityForLlmPort(fallbackPort, authorityBinding, checkpoint)
      },
    })
  }

  private async buildLoopConfig(opts?: {
    /**
     * IronClaw invariant #1 (P.3): when `true`, the loop will skip
     * `contextManager.manage()` for the entire run. Set by
     * `resumeAfterApproval` so the snapshot reaches the LLM verbatim.
     *
     * When omitted, derived from `this.conversation.pending_approval`. The
     * fall-through default exists so that callers (e.g. `runAgentLoop` on
     * the initial turn) don't need to know about IronClaw — the conversation
     * shape decides.
     */
    skipContextManager?: boolean
  }): Promise<LoopConfig> {
    const progressReporter = this.ensureProgressReporter()

    const tokenCounter = this.getOrCreateTokenCounter()

    // Capture the conversation in a local const (not `this.conversation!` inside
    // the closure) so a later reassignment of `this.conversation` can't re-point
    // the usage sink at a different session.
    const conversation = this.conversation!
    const { llmPort, effectiveLlmPort, hookedLlmPort } = this.buildLlmPorts({
      tokenCounter,
      usageConversation: conversation,
      breakdownConversation: conversation,
      signal: this.abortController.signal,
    })

    const metadata = this.reasoningMetadata()

    const {
      registry,
      loopController,
      bridge,
      discoverableNatives,
      nativeNames = new Set<string>(),
    } = await this.buildToolRegistry()
    const applicableToolCounters = registry
      .listDefinitions()
      .some(tool => tool.name === 'clerum__attachment_read')
      ? (effectiveLlmPort.getToolTokenCounters?.() ?? [tokenCounter])
      : [tokenCounter]
    const toolCounters = [...new Set(applicableToolCounters)]
    await Promise.all(
      toolCounters.filter(counter => counter !== tokenCounter).map(counter => counter.warmup())
    )
    const authorityBinding = this.task.sourceMessage?.authorityV2
    const checkpoint = this.deps.actionAuthorityCheckpoint ?? (async () => 'unavailable' as const)
    const actionRegistry = authorityBinding
      ? withRuntimeActionAuthorityForToolRegistry(registry, authorityBinding, checkpoint)
      : registry

    // T2.2 — when the prompt-cache flag is ON and we have the dependencies
    // wired (PromptCache + WorkspaceService), build the tiered
    // `SystemPromptParts` once per session via the cache and ship them
    // out-of-band through `ReasoningPort`. Otherwise fall back to the legacy
    // single-string identity built by `buildSystemIdentity`.
    const reasoningFactory = this.createReasoningFactory(
      hookedLlmPort,
      tokenCounter,
      discoverableNatives,
      metadata,
      conversation
    )
    const parts = await this.maybeGetOrBuildParts(actionRegistry.listDefinitions())
    const identity = parts ? undefined : await this.buildSystemIdentity(llmPort)
    const unguardedReasoning = parts
      ? reasoningFactory.createWithParts(parts)
      : reasoningFactory.create(identity)
    const reasoning = authorityBinding
      ? withRuntimeActionAuthority(unguardedReasoning, authorityBinding, checkpoint)
      : unguardedReasoning
    // R9-14 / R21-1 — the text of the system prompt `reasoning` sends with a
    // request that presents `tools`, for the context manager to count. The
    // cache path sends the parts it built once, joined as `LlmPortAdapter`
    // joins them, whatever the loop presents; the legacy path runs the builder
    // `DefaultReasoningPort` runs, over the presented list. That builder stamps
    // `new Date().toISOString()`, so the counted copy carries a different
    // timestamp from the sent one; the ISO string is always 24 characters, so
    // the byte count, which is all the gauge reads, is the same.
    let systemPromptFor: (tools: ToolDefinition[]) => string
    if (parts) {
      const cachedPrompt = [parts.stable, parts.context].filter(s => s.length > 0).join('\n\n')
      systemPromptFor = () => cachedPrompt
    } else {
      systemPromptFor = this.legacySystemPromptFor(discoverableNatives, identity, metadata)
    }

    const contextManagerOptions: PressureContextManagerOptions = {
      dryRun: appConfig.tokenizerDryrun,
      ineffectiveRatio: appConfig.compactionIneffectiveRatio,
      ineffectiveMaxRun: appConfig.compactionIneffectiveMaxRun,
      events: this.deps.coreEvents,
      taskId: this.taskId,
      prePruneEnabled: appConfig.compactionPrePruneEnabled,
      prePruneOptions: {
        protectedTailTurns: appConfig.compactionPrePruneProtectedTailTurns,
        summaryThresholdTokens: appConfig.compactionPrePruneSummaryTokens,
        maxArgsBytes: appConfig.compactionPrePruneMaxArgsBytes,
        dedupEnabled: appConfig.compactionPrePruneDedup,
        oneLineSummariesEnabled: appConfig.compactionPrePruneOneLine,
        jsonSafeTruncateEnabled: appConfig.compactionPrePruneJsonTruncate,
        stripMediaEnabled: appConfig.compactionPrePruneStripMedia,
      },
      // T1.1 — structured summary template. Default OFF until the
      // bake-week confirms ≥80% `parseStatus:'ok'` on the configured model.
      structuredSummaryEnabled: appConfig.compactionStructuredSummary,
      // T2.2 — when a `summarize` tier runs we invalidate the prompt cache
      // (P0-005 §5.7): the daily-log snapshot is now stale (the summary just
      // got appended to it), and the next turn should re-snapshot.
      onCompactionEffective: this.deps.promptCache
        ? () => {
            const key = this.sessionKey
            if (key) this.deps.promptCache!.invalidate(key, 'compact')
          }
        : undefined,
      // #731 — the subscription contracts refuse a request on message count
      // alone; the registry carries that bound from each contract's LIMITS.
      maxMessages: this.contractMaxMessages(),
    }
    const unguardedContextManager = new PressureContextManager(
      this.contextMaxTokens(),
      this.deps.workspaceService,
      hookedLlmPort,
      tokenCounter,
      contextManagerOptions
    )
    const contextManager = authorityBinding
      ? withRuntimeActionAuthorityForContextManager(
          unguardedContextManager,
          authorityBinding,
          checkpoint
        )
      : unguardedContextManager

    const loopConfig = buildLoopConfig({
      reasoning,
      toolRegistry: actionRegistry,
      safety: new BasicSafety(this.deps.secretEntriesProvider),
      events: this.buildTrackingEventEmitter(),
      // P.5: conversation is always set by the time buildLoopConfig runs —
      // runAgentLoop / resumeAfterApproval both construct it after
      // `getOrCreate(sessionKey)`. The non-null assertion mirrors how the
      // surrounding code already accesses `this.conversation!`.
      conversation: this.conversation!,
      loopController,
      isVerifiedInternalTool: toolName => nativeNames.has(toolName),
      contextManager,
      progressReporter,
      maxIterations: this.executionBudget.remainingIterations,
      toolTimeout: appConfig.nativeTool.toolTimeout,
      toolProgressInterval: appConfig.nativeTool.toolProgressInterval,
    })
    loopConfig.abortSignal = this.abortController.signal
    const providerName = this.deps.llmProvider.getProviderType()
    loopConfig.providerName = providerName
    // Only a wrapped port reports the served pair's model, so only then may the
    // provider come from the engine.
    if (effectiveLlmPort !== llmPort) {
      loopConfig.servedProviderName = () => this.deps.failover?.engine.servedBy()?.provider
    }
    const resolveCapability: SharedLoopSettings['resolveCapability'] = signal =>
      effectiveLlmPort.getImageInputCapability?.(signal) ??
      Promise.resolve({ status: 'unknown' as const })
    loopConfig.visualInput = {
      budget: this.executionBudget.visualInputs,
      resolveCapability,
    }
    loopConfig.systemPromptFor = systemPromptFor
    const imageSourceIdentity = this.providerChainRequiresImageSourceIdentity()
    loopConfig.imageSourceIdentity = imageSourceIdentity
    loopConfig.onAttachments = attachments =>
      mergeCollectedAttachments(this.completedAttachments, attachments)
    // Guardrails (spec §6) — build the tool-lane guardrail from the Host block.
    // Undefined when no rules are configured (no-config compatibility, §5); a
    // malformed set throws here (fail-closed admission, §3/§5).
    const guardrails = buildToolLaneGuardrail(this.deps.guardrailsConfig)
    loopConfig.guardrails = guardrails
    // §6.3: a run with no human to answer an approval must fail safe to deny.
    loopConfig.executionMode = executionModeForSource(this.task.source)
    if (this.approvalModeApplies()) {
      loopConfig.approvalMode = this.approvalModeInputs(conversation)
    }
    loopConfig.skipContextManager =
      opts?.skipContextManager ?? this.conversation?.pending_approval !== undefined
    // T1.5 — pass the storage + taskId down so `executeSingleTool` can persist
    // oversized outputs and stamp `spillover_ref` on the result.
    loopConfig.spilloverStorage = this.deps.spilloverStorage
    loopConfig.taskId = this.taskId
    const spilloverScope = this.spilloverScope()
    if (spilloverScope) loopConfig.spilloverScope = spilloverScope
    // C15/C16 — the exact synchronous measurement the bounded native readers
    // use for a result: the full tool message (framing + the larger applicable
    // provider/BPE estimate), never a content-only shortcut.
    // Page limits are enforced even when compaction is in tokenizer dry-run.
    // Use the largest applicable synchronous estimate for every destination;
    // emitted pages can survive a provider change in a later reasoning round.
    const measureToolMessage = (message: ChatMessage): number =>
      Math.max(...toolCounters.map(counter => toolMessageBudgetTokens(message, counter, false)))
    loopConfig.measureToolMessage = measureToolMessage
    // F3 (dynamic-tool-loading): context the `clerum__tool_call` bridge intercept
    // needs in `executeToolCalls`. Undefined when the registry registered no
    // bridge tools (no MCP discovery with an McpManager, and native `direct`).
    loopConfig.bridge = bridge
    const taskBrake = this.taskBrakeConfig()
    if (taskBrake) loopConfig.taskBrake = taskBrake
    // Helper loops reuse these as they are. Recorded on every build, so the
    // helpers of a resumed turn read the settings of the loop they run inside.
    this.sharedLoopSettings = {
      servedProviderName: loopConfig.servedProviderName,
      resolveCapability,
      measureToolMessage,
      guardrails,
      imageSourceIdentity,
      providerName,
      parentContextManagerOptions: contextManagerOptions,
      contextMaxTokens: this.contextMaxTokens(),
      oauthBroker: chainUsesOauthBroker(
        providerName,
        (this.deps.failover?.policy.fallbacks ?? []).map(entry => entry.provider)
      ),
    }
    return loopConfig
  }

  /** The interactive approval mode applies: approval on and not a cron run. */
  private approvalModeApplies(): boolean {
    return appConfig.enableApproval && this.task.source !== 'cron'
  }

  /**
   * The parent's construction code for a helper loop (`buildHelperLoop`). It
   * reads the settings of the parent's last loop config, so it runs only after
   * that config was built: the spawn tool calls it from inside the parent loop.
   */
  helperLoopContext(): HelperLoopContext {
    const shared = this.sharedLoopSettings
    const parentConversation = this.conversation
    if (!shared || !parentConversation) {
      throw new Error('helperLoopContext() needs the parent loop config; build it first')
    }
    const modelGate = this.deps.helperModelGate
    if (!modelGate) {
      // A per-executor gate would drop the Host-wide bound on helper model calls.
      throw new Error('helperLoopContext() needs the Host helper model gate')
    }
    const authorityBinding = this.task.sourceMessage?.authorityV2
    const checkpoint = this.deps.actionAuthorityCheckpoint ?? (async () => 'unavailable' as const)
    return {
      taskId: this.taskId,
      parentConversation,
      workspace: this.deps.workspaceService,
      coreEvents: this.deps.coreEvents,
      createToolRegistry: opts => this.createToolRegistry(opts),
      createLlmPort: opts => this.createHelperLlmPort(opts, modelGate, shared.oauthBroker),
      createReasoning: (llmPort, helperIdentity, discoverableNatives, breakdownConversation) => {
        const metadata = this.reasoningMetadata()
        // A helper's prompt can show the sender's name, and its loop has no
        // model-only text to say what a name is.
        const identity =
          this.task.sourceMessage?.channelType === 'slack'
            ? `${helperIdentity}\n\n${NAMES_SENTENCE}`
            : helperIdentity
        const reasoning = this.createReasoningFactory(
          llmPort,
          llmPort.getTokenCounter?.() ?? this.createHelperTokenCounter(),
          discoverableNatives,
          metadata,
          breakdownConversation
        ).create(identity)
        return {
          reasoning: authorityBinding
            ? withRuntimeActionAuthority(reasoning, authorityBinding, checkpoint)
            : reasoning,
          systemPromptFor: this.legacySystemPromptFor(discoverableNatives, identity, metadata),
        }
      },
      approvalModeInputs: () =>
        this.approvalModeApplies() ? this.approvalModeInputs(parentConversation) : undefined,
      safety: new BasicSafety(this.deps.secretEntriesProvider),
      shared,
      ...(authorityBinding
        ? {
            wrapAuthority: {
              toolRegistry: (registry: ToolRegistry) =>
                withRuntimeActionAuthorityForToolRegistry(registry, authorityBinding, checkpoint),
              contextManager: (contextManager: ContextManager) =>
                withRuntimeActionAuthorityForContextManager(
                  contextManager,
                  authorityBinding,
                  checkpoint
                ),
            },
          }
        : {}),
      visualInput: {
        budget: this.executionBudget.visualInputs,
        resolveCapability: shared.resolveCapability,
      },
      spillover: { storage: this.deps.spilloverStorage, scope: this.spilloverScope() },
      taskBrake: this.taskBrakeConfig(),
      toolTimeout: appConfig.nativeTool.toolTimeout,
      createTokenCounter: () => this.createHelperTokenCounter(),
      consumeParentIteration: () => this.executionBudget.consumeIteration(),
      governed: {
        // The emitter's payload already holds only allowlisted keys; `model`
        // is added on `llm_call`, as on the parent's own `llm_call`.
        record: (kind, key, payload, at, approvalRequestId) =>
          this.enqueueGovernedRunEvent(
            kind,
            key,
            kind === 'llm_call' ? { ...payload, model: this.deps.modelName } : payload,
            at,
            approvalRequestId
          ),
      },
      modelGate,
    }
  }

  /**
   * A helper's LLM port: the parent's adapter, failover wrap and LLM-lane
   * hooks over a fresh token counter, bound to the helper's signal, with every
   * request run through the Host's helper model gate. A request whose task is
   * over its per-task cap once the slot is granted is refused with
   * `TaskBrakeTripError` and never sent.
   */
  private createHelperLlmPort(
    opts: {
      signal: AbortSignal
      usageConversation: Conversation
      breakdownConversation: Conversation
    },
    modelGate: HelperModelGate,
    oauthBroker: boolean
  ): LlmPort {
    const { hookedLlmPort: bound } = this.buildLlmPorts({
      tokenCounter: this.createHelperTokenCounter(),
      usageConversation: opts.usageConversation,
      breakdownConversation: opts.breakdownConversation,
      signal: opts.signal,
    })
    const gated = <T>(messages: readonly ChatMessage[], call: () => Promise<T>): Promise<T> =>
      modelGate.run(
        async () => {
          // The loop checks the brake before each iteration, but this request
          // may have waited for a slot while a sibling helper's response
          // pushed the task over its cap. Check again now that the slot is
          // held. The refusal is thrown above the failover wrap and the
          // adapter, so it causes no fallback, cooldown or provider error.
          const brake = this.taskBrakeConfig()
          const trip = brake ? evaluateTaskBrake(brake, opts.usageConversation) : null
          if (trip) throw new TaskBrakeTripError(trip)
          return call()
        },
        { signal: opts.signal, carriesImage: requestCarriesImage(messages), oauthBroker }
      )
    return {
      modelName: () => bound.modelName(),
      ...(bound.getTokenCounter ? { getTokenCounter: () => bound.getTokenCounter!() } : {}),
      complete: request => gated(request.messages, () => bound.complete(request)),
      completeWithTools: request => gated(request.messages, () => bound.completeWithTools(request)),
    }
  }

  /**
   * One helper's own token counter. The adapter records each response's input
   * tokens on it, so sharing the parent's would replace the parent's last
   * observed count with a helper's.
   */
  private createHelperTokenCounter(): TokenCounter {
    const counter = createTokenCounter(this.deps.llmProvider, this.deps.modelName, {
      offline: appConfig.tokenizerOffline,
    })
    void counter.warmup().catch(err => {
      logger.warn({ taskId: this.taskId, err }, 'Helper token counter warmup failed')
    })
    return counter
  }

  /**
   * The LLM port chain a loop of this task uses: the provider adapter, the
   * failover wrap and the LLM-lane hooks, bound to `signal`. Usage is recorded
   * on `usageConversation`; the authoritative total of a send-time breakdown
   * is written to `breakdownConversation`. The parent passes its conversation
   * for both.
   */
  private buildLlmPorts(opts: {
    tokenCounter: TokenCounter
    usageConversation: Conversation
    breakdownConversation: Conversation
    signal: AbortSignal
  }): { llmPort: LlmPortAdapter; effectiveLlmPort: LlmPort; hookedLlmPort: LlmPort } {
    const { usageConversation, breakdownConversation } = opts
    const onUsageRecorded = (usage: SessionTokenUsage): void => {
      this.deps.conversationManager.recordSessionUsage(usageConversation, usage)
      // F1.3b — finalize the send-time breakdown's provisional total
      // (Σbuckets) with the provider's authoritative `input_tokens` from the
      // SAME call. Runs inside the usage sink so there is no lag/race (#8).
      if (breakdownConversation.contextBreakdown && usage.input_tokens > 0) {
        breakdownConversation.contextBreakdown.totalInputTokens = usage.input_tokens
      }
    }
    const llmPort = new LlmPortAdapter(
      this.deps.llmProvider,
      this.deps.modelName,
      this.deps.llmProvider.getProviderType(),
      this.deps.usageReporter,
      this.deps.usageStaticContext,
      this.buildDefaultUsageContext(),
      opts.tokenCounter,
      onUsageRecorded,
      this.deps.imageInput
    )

    // R5 — wrap the primary port with provider-failover when a policy is wired.
    // Each fallback entry gets its OWN adapter (built with the SAME usage sink
    // + a per-pair token counter) so `usage_events` records the pair really
    // served. No policy → returns `llmPort` unchanged (byte-identical).
    const effectiveLlmPort = this.wrapFailoverPort(llmPort, onUsageRecorded)
    // LLM-lane guardrails (spec §7): wrap ABOVE failover so built-in request
    // shaping fires once per logical request, not per fallback attempt. Inert
    // (returns the port unchanged) when no built-ins are configured (§5).
    const hookedLlmPort = bindTaskSignal(
      maybeWrapHookedLlmPort(effectiveLlmPort, this.deps.guardrailsConfig),
      opts.signal
    )
    return { llmPort, effectiveLlmPort, hookedLlmPort }
  }

  /** Channel and sender metadata the system prompt carries for this task. */
  private reasoningMetadata(): Record<string, unknown> {
    const metadata: Record<string, unknown> = {}
    if (this.task.sourceMessage) {
      if (this.task.sourceMessage.channelType === 'rpc') {
        metadata.channelType = 'desktop'
      } else {
        metadata.channelType = this.task.sourceMessage.channelType
        const sender = this.modelSender()
        if (sender !== null) metadata.sender = sender
      }
    }
    return metadata
  }

  /**
   * The reasoning factory over `llmPort`, with the host's native-tool
   * presentation. F1.4 — the send-time context-window breakdown is recorded on
   * `breakdownConversation`, bound here (not `this.conversation!`) so a later
   * reassignment can't re-point it at a different session.
   */
  private createReasoningFactory(
    llmPort: LlmPort,
    tokenCounter: TokenCounter,
    discoverableNatives: ToolDefinition[],
    metadata: Record<string, unknown>,
    breakdownConversation: Conversation
  ): DefaultReasoningFactory {
    return new DefaultReasoningFactory(
      llmPort,
      new DefaultPromptBuilder({
        nativeToolPresentation: appConfig.nativeToolPresentation,
        discoverableNatives,
      }),
      metadata,
      tokenCounter,
      raw => this.deps.conversationManager.recordContextBreakdown(breakdownConversation, raw),
      this.contextMaxTokens()
    )
  }

  /**
   * R9-14 / R21-1 — the legacy (non-cache) system prompt text for a request
   * that presents `tools`, as `DefaultReasoningPort` builds it.
   */
  private legacySystemPromptFor(
    discoverableNatives: ToolDefinition[],
    identity: string | undefined,
    metadata: Record<string, unknown>
  ): (tools: ToolDefinition[]) => string {
    const promptBuilder = new DefaultPromptBuilder({
      nativeToolPresentation: appConfig.nativeToolPresentation,
      discoverableNatives,
    })
    return tools => promptBuilder.buildSystemPrompt(tools, identity, metadata).content
  }

  /** The `(linkedUserId, sessionKey)` spillover scope, when the turn has a linked user. */
  private spilloverScope(): LoopConfig['spilloverScope'] {
    if (!this.resolvedLinkedUserId) return undefined
    return {
      linkedUserId: this.resolvedLinkedUserId,
      sessionKey: this.sessionKey ?? null,
    }
  }

  /**
   * P2 token budgets (§5.2): the per-task emergency brake when the P1 verdict
   * carried a per-task cap AND we captured a start-of-task baseline. Same
   * baseline is reused across resumeAfterApproval (set once in run()), so the
   * delta spans the whole task. Undefined otherwise → loop no-op.
   */
  private taskBrakeConfig(): LoopConfig['taskBrake'] {
    const verdict = this.task.budgetVerdict
    if (!this.taskTokenBaseline || !this.hasTaskBudgetCap() || !verdict) return undefined
    return {
      maxTaskTokens: verdict.maxTaskTokens ?? null,
      maxTaskCost: verdict.maxTaskCost ?? null,
      price: verdict.price ?? null,
      baseline: this.taskTokenBaseline,
    }
  }

  private buildTrackingEventEmitter(): AgentEventEmitter {
    return {
      emit: (event: AgentEvent) => {
        if (event.type === 'loop:iteration') this.executionBudget.consumeIteration()
        if (event.type === 'tool:called') {
          const toolName = typeof event.data.toolName === 'string' ? event.data.toolName.trim() : ''
          if (toolName) this.currentTurnToolNames.add(toolName)
        }
        if (event.type === 'llm:completed') {
          const iteration = typeof event.data.iteration === 'number' ? event.data.iteration : 0
          // Each approval resume starts a fresh loop at iteration zero.
          const occurrence = `${event.timestamp.getTime()}-${iteration}`
          this.enqueueGovernedRunEvent(
            'llm_call',
            `task:${this.taskId}:llm:${occurrence}`,
            {
              status: 'succeeded',
              model: this.deps.modelName,
              attempt: iteration + 1,
            },
            event.timestamp
          )
        }
        if (event.type === 'tool:completed') {
          const callId =
            typeof event.data.toolCallId === 'string'
              ? event.data.toolCallId
              : `${event.data.toolName ?? 'tool'}:${event.timestamp.getTime()}`
          this.enqueueGovernedToolCompletion(
            callId,
            typeof event.data.toolName === 'string' ? event.data.toolName : 'tool',
            event.data.toolKind === 'mcp_server_tool' || event.data.toolKind === 'workflow'
              ? event.data.toolKind
              : 'internal_tool',
            typeof event.data.toolSourceRef === 'string'
              ? event.data.toolSourceRef.trim() || null
              : null,
            Boolean(event.data.is_error),
            event.timestamp
          )
        }
        this.turnTiming?.recordEvent(event.type, event.data)
        this.deps.coreEvents.emit(event)
      },
      on: this.deps.coreEvents.on.bind(this.deps.coreEvents),
      off: this.deps.coreEvents.off.bind(this.deps.coreEvents),
    }
  }

  private enqueueGovernedToolCompletion(
    toolCallId: string,
    toolName: string,
    toolKind: 'internal_tool' | 'mcp_server_tool' | 'workflow',
    toolSourceRef: string | null,
    isError: boolean,
    occurredAt: Date
  ): void {
    const approvalRequestId =
      this.approvedToolCorrelation?.toolCallId === toolCallId
        ? this.approvedToolCorrelation.approvalRequestId
        : undefined
    this.enqueueGovernedRunEvent(
      'tool_call',
      `task:${this.taskId}:tool:${toolCallId}`,
      {
        status: isError ? 'failed' : 'succeeded',
        tool_name: toolName,
        tool_kind: toolKind,
        ...(toolSourceRef ? { tool_source_ref: toolSourceRef } : {}),
      },
      occurredAt,
      approvalRequestId
    )
    if (approvalRequestId) this.approvedToolCorrelation = undefined
  }

  private enqueueGovernedRunEvent(
    eventType: 'run_start' | 'llm_call' | 'tool_call' | 'approval' | 'token_usage' | 'run_end',
    sourceEventId: string,
    payload?: {
      status?: string
      error_class?: string
      tool_name?: string
      tool_kind?: 'internal_tool' | 'mcp_server_tool' | 'workflow'
      tool_source_ref?: string
      model?: string
      attempt?: number
      count?: number
    },
    occurredAt = new Date(),
    approvalRequestId?: string
  ): void {
    const trace = this.task.traceContext
    const hostRef = this.deps.usageStaticContext?.host_ref
    if (!trace || !hostRef) return
    this.deps.governedRunReporter?.enqueue({
      sourceEventId,
      occurredAt: occurredAt.toISOString(),
      eventType,
      runId: trace.runId,
      approvalRequestId,
      hostRef,
      sessionId: trace.sessionId ?? null,
      origin: trace.origin,
      ...(payload ? { payload } : {}),
    })
  }

  private async guardProviderWorkflowTriggerClaim(rawContent: string): Promise<string> {
    if (this.currentTurnToolNames.has('workflow_trigger')) return rawContent
    const sourceMessageContent = this.task.sourceMessage?.content ?? ''
    const sourceLooksLikeTriggerRequest = looksLikeWorkflowTriggerRequest(sourceMessageContent)
    const usedWorkflowReadTool = [...this.currentTurnToolNames].some(
      toolName => toolName.startsWith('workflow_') && toolName !== 'workflow_trigger'
    )
    if (usedWorkflowReadTool && !sourceLooksLikeTriggerRequest) return rawContent
    if (!looksLikeWorkflowTriggerSuccess(rawContent) && !sourceLooksLikeTriggerRequest) {
      return rawContent
    }

    const context = this.workflowCallerContextOverride
    if (
      !context ||
      !context.targetUserId ||
      (context.originChannelType !== 'telegram' &&
        context.originChannelType !== 'slack' &&
        context.originChannelType !== 'teams')
    ) {
      if (
        this.workflowAccessDeniedResponse &&
        isProviderWorkflowChannel(this.task.sourceMessage?.channelType)
      ) {
        this.logProviderWorkflowAccessDenied('trigger_claim')
        return this.workflowAccessDeniedResponse
      }
      return rawContent
    }
    const workflowContext: WorkflowCallerContext & { targetUserId: string } = {
      ...context,
      targetUserId: context.targetUserId,
    }

    try {
      return await this.resolveUnverifiedProviderWorkflowTriggerClaim(workflowContext)
    } catch (error) {
      logger.warn(
        { taskId: this.taskId, err: error },
        'Could not verify provider workflow trigger claim'
      )
      return 'I could not verify that a workflow was triggered from this message. List workflows and run the workflow by name again.'
    }
  }

  private async resolveUnverifiedProviderWorkflowTriggerClaim(
    context: WorkflowCallerContext & { targetUserId: string }
  ): Promise<string> {
    const workflowName = await this.workflowNameMentionedInCurrentMessage(context)
    if (!workflowName) {
      return 'I could not verify which workflow should be triggered. List workflows and run the workflow by name again.'
    }

    const client = this.workflowBrokerClient()
    const resolution = await resolveEffectiveWorkflowTarget(client, context, workflowName)
    if (resolution.kind !== 'unique') {
      return resolution.message
    }

    return `I could not verify that ${workflowName} was triggered. Run ${workflowName} again so I can request approval from this conversation.`
  }

  private async workflowNameMentionedInCurrentMessage(
    context: WorkflowCallerContext & { targetUserId: string }
  ): Promise<string | null> {
    const content = this.task.sourceMessage?.content ?? ''
    const normalizedContent = content.toLocaleLowerCase('en-US')
    if (!normalizedContent.trim()) return null

    const result = await requestEffectiveWorkflowList(this.workflowBrokerClient(), context)
    const record =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : {}
    const items = Array.isArray(record.items) ? record.items : []
    const names = items
      .flatMap(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return []
        const name = (item as Record<string, unknown>).name
        return typeof name === 'string' && name.trim() ? [name.trim()] : []
      })
      .sort((a, b) => b.length - a.length)

    const listedName =
      names.find(name => normalizedContent.includes(name.toLocaleLowerCase('en-US'))) ?? null
    if (listedName) return listedName

    const commandMatch = normalizedContent.match(
      /\b(?:run|trigger|start|execute)\s+([a-z0-9][a-z0-9._-]*)/
    )
    return commandMatch?.[1] ?? null
  }

  private workflowBrokerClient(): WorkflowBrokerClient {
    const getEnv = (key: string) => process.env[key]
    return new WorkflowBrokerClient(getEnv, createWorkflowControlTokenProvider(getEnv))
  }

  /**
   * Build the default UsageContext for this task. The adapter falls back to
   * this when an individual CompletionRequest doesn't carry its own.
   *
   * Mapping rules (v1):
   * - task.source = 'channel' + channelType = 'rpc' → source_kind = 'desktop',
   *     user_id = sender (the Desktop App is *not* a third-party channel; the
   *     RPC route stamps message.sender with the authenticated user's `sub`,
   *     so the UUID belongs in user_id, not sender.)
   * - task.source = 'channel'  → source_kind = 'channel', sender + channel_type from sourceMessage
   * - task.source = 'cron'     → source_kind = 'cron', cron_job_id from task.cronJobId
   * - task.source = 'internal' → source_kind = 'desktop'
   * - any other source         → source_kind = 'unknown'
   * Workflow-recipe LLM calls go through workflowService and are tagged
   * separately at that call site.
   */
  private buildDefaultUsageContext(): UsageContext {
    const t = this.task
    if (t.source === 'channel') {
      if (t.sourceMessage?.channelType === 'rpc') {
        const authority = t.sourceMessage.authorityV2
        const rawTeamId = authority ? authority.effectiveTeamId : t.sourceMessage.metadata?.teamId
        const teamId = typeof rawTeamId === 'string' ? rawTeamId.trim() : ''
        return {
          source_kind: 'desktop',
          traceContext: t.traceContext ?? null,
          team_id: teamId || null,
          user_id: authority?.userId ?? t.sourceMessage.sender ?? null,
          task_id: t.id,
        }
      }
      return {
        source_kind: 'channel',
        traceContext: t.traceContext ?? null,
        sender: t.sourceMessage?.sender ?? null,
        channel_type: t.sourceMessage?.channelType ?? null,
        task_id: t.id,
      }
    }
    if (t.source === 'cron') {
      return {
        source_kind: 'cron',
        traceContext: t.traceContext ?? null,
        cron_job_id: t.cronJobId ?? null,
        task_id: t.id,
      }
    }
    if (t.source === 'internal') {
      return {
        source_kind: 'desktop',
        traceContext: t.traceContext ?? null,
        task_id: t.id,
      }
    }
    return { source_kind: 'unknown', traceContext: t.traceContext ?? null, task_id: t.id }
  }

  /**
   * T2.2 — get-or-build the tiered `SystemPromptParts` for this session.
   * Returns `undefined` when the cache flag is OFF or when no `PromptCache`
   * / `WorkspaceService` is wired (`buildSystemIdentity` runs then). When
   * present the parts are looked up by sessionKey; a miss reads the four
   * identity files + a fresh `snapshotDailyLogs(2)` (frozen for the life of
   * this session) and runs the parts through `DefaultPromptBuilder.buildParts`.
   *
   * The lookup is per-task; the cache lives on the process and survives
   * across tasks of the same session, so multi-turn conversations get a
   * single build amortized over many LLM calls.
   */
  private async maybeGetOrBuildParts(
    tools: ToolDefinition[]
  ): Promise<SystemPromptParts | undefined> {
    if (!appConfig.promptCacheEnabled) return undefined
    if (!this.deps.promptCache || !this.deps.workspaceService) return undefined
    const sessionKey = this.sessionKey
    if (!sessionKey) return undefined

    const cached = this.deps.promptCache.get(sessionKey)
    const provider = this.deps.llmProvider.getProviderType()
    // Only instruction-presence gates belong in the cache identity. Catalog
    // count and schemas do not: discovery guidance is constant at any scale.
    const toolGuidanceKey = JSON.stringify([
      tools.some(t => t.name.startsWith('memory_')),
      tools.some(t => t.name === 'clerum__get_capabilities'),
      tools.some(t => t.name.startsWith('desktop_') || t.name.startsWith('browser_')),
      tools.some(t => t.name.startsWith('workflow_')),
      tools.some(t => t.name === 'clerum__gfs_download'),
      tools.some(t => t.name.includes('__')),
      tools.some(t => t.name === 'clerum__tool_search'),
      // #1003 — the discovery guidance text depends on the native presentation.
      appConfig.nativeToolPresentation,
      // Spawn comes and goes with the Host helper switch between turns.
      tools.some(t => t.name === SPAWN_AGENT_TOOL_NAME),
    ])
    // Taken before the first await: the key stored with the parts is the key of
    // the text in them, even when the Host changes during the build.
    const agentFactParts = this.agentFactParts()
    const agentFactsKey = JSON.stringify(agentFactParts)
    // R2 — the system prompt embeds the model name, so a cache entry built for a
    // different (e.g. just-swapped) model is a miss: rebuild, but keep the frozen
    // dailyLogSnapshot so the daily-freeze invariant holds.
    if (
      cached?.parts &&
      cached.model === this.deps.modelName &&
      cached.provider === provider &&
      cached.toolGuidanceKey === toolGuidanceKey &&
      cached.agentFactsKey === agentFactsKey
    )
      return cached.parts

    const dailyLogSnapshot =
      cached?.dailyLogSnapshot ?? (await this.deps.workspaceService.snapshotDailyLogs(2))
    const identityFiles = await this.deps.workspaceService.readIdentityFiles()
    const builder = new DefaultPromptBuilder({
      nativeToolPresentation: appConfig.nativeToolPresentation,
    })
    const hasMemoryTools = tools.some(t => t.name.startsWith('memory_'))
    const hasCapabilities = tools.some(t => t.name === 'clerum__get_capabilities')
    const hasDesktopTools = tools.some(
      t => t.name.startsWith('desktop_') || t.name.startsWith('browser_')
    )
    // Tool-presence gates MUST mirror `buildSystemPrompt` exactly so the cache
    // path emits byte-identical guidance to the legacy path. Note `includes('__')`
    // (not a strict MCP-server check) matches the legacy MCP-selection gate,
    // which also fires for `clerum__get_capabilities`.
    const hasWorkflowTools = tools.some(t => t.name.startsWith('workflow_'))
    const hasGfsDownloadTool = tools.some(t => t.name === 'clerum__gfs_download')
    // NOTE: this is intentionally still true when the bridge is active — the
    // `clerum__tool_search/describe/call` native/bridge tools also contain `__`,
    // so `MCP_SERVER_SELECTION_TEXT` still emits. That is fine: `TOOL_DISCOVERY_TEXT`
    // (gated below and emitted right after) clarifies the discovery flow. We do NOT
    // tighten the heuristic here — a stricter check would alter the flag-OFF default
    // path on native-only hosts and break the byte-identical guarantee. A deeper
    // suppression is deferred for that reason.
    const hasMcpTools = tools.some(t => t.name.includes('__'))
    // The registered bridge is the same source of truth as the legacy prompt.
    const hasToolDiscovery = tools.some(t => t.name === 'clerum__tool_search')
    // Read from this turn's tool list, never from the Host switch: spawn is
    // registered only on a parent channel turn with the switch on.
    const hasSpawnTool = tools.some(t => t.name === SPAWN_AGENT_TOOL_NAME)
    const capabilities = hasCapabilities ? CAPABILITY_CONTRACT_TEXT : ''
    const platformHints: string[] = []
    if (hasDesktopTools) {
      platformHints.push(DESKTOP_ENVIRONMENT_HINT)
    }

    const parts = builder.buildParts({
      identityFiles: {
        identity: identityFiles.identity.content,
        soul: identityFiles.soul.content,
        agents: identityFiles.agents.content,
        user: identityFiles.user.content,
      },
      agentFacts: renderAgentFacts(agentFactParts, identityFiles),
      dailyLogSnapshot,
      model: this.deps.modelName,
      provider: this.deps.llmProvider.getProviderType(),
      platformHints,
      capabilities,
      workflowGuidance: hasWorkflowTools ? WORKFLOW_RECIPES_TEXT : '',
      gfsWorkspaceGuidance: hasGfsDownloadTool ? GFS_WORKSPACE_FILE_GUIDANCE_TEXT : '',
      mcpServerGuidance: hasMcpTools ? MCP_SERVER_SELECTION_TEXT : '',
      toolDiscoveryGuidance: hasToolDiscovery
        ? toolDiscoveryText(appConfig.nativeToolPresentation)
        : '',
      memoryGuidance: hasMemoryTools ? MEMORY_GUIDANCE_TEXT : '',
      helpersGuidance: hasSpawnTool ? HELPERS_TEXT : '',
    })
    if (this.identityAbortReason !== null) {
      return parts
    }
    // Not stored, so the next turn reads the files again.
    if (Object.values(identityFiles).some(file => file.state === 'unreadable')) {
      return parts
    }
    this.deps.promptCache.set(sessionKey, {
      parts,
      dailyLogSnapshot,
      model: this.deps.modelName,
      provider,
      toolGuidanceKey,
      agentFactsKey,
    })
    // P1-005: persist the stable_hash for auditability and so post-eviction
    // rebuilds in the same session can verify identity-files didn't drift.
    if (this.conversation) {
      this.deps.conversationManager.recordSystemPromptStableHash(
        this.conversation,
        parts.stableHash
      )
    }
    stampStableHashGauge(sessionKey, parts.stableHash)
    return parts
  }

  private async buildSystemIdentity(llmPort: LlmPortAdapter): Promise<string> {
    const providerType = this.deps.llmProvider.getProviderType()
    const modelLine =
      `You are an AI assistant powered by the ${this.deps.modelName} model (provider: ${providerType}). ` +
      'Use the available tools when needed to help the user.'

    const agentFactParts = this.agentFactParts()
    const workspace = await this.deps.workspaceService?.assembleSystemPrompt()
    const agentFacts = renderAgentFacts(agentFactParts, workspace?.identityFiles)
    return [workspace?.prompt, agentFacts, modelLine].filter(Boolean).join('\n\n---\n\n')
  }

  /** What this turn tells the agent about itself, read from the live Host and connectors. */
  private agentFactParts(): AgentFactParts {
    return renderAgentFactParts({
      agentName: this.deps.agentNameProvider(),
      contextDescription: this.deps.mcpManager?.contextDescription,
      connectors: this.deps.mcpManager?.configuredConnectors() ?? [],
      externalChannel: isExternalChannelType(this.task.sourceMessage?.channelType),
    })
  }

  /**
   * Best-effort per-turn catalog bootstrap. Opens the caller's grant-backed
   * remote OAuth partitions (per-user and SHARED oauth-context) so their tools
   * are in the catalog this turn builds — a failure only forfeits that head start
   * and falls back to lazy admission, so it NEVER throws. It runs once per task
   * (the no-argument buildToolRegistry call is cached by toolRegistryPromise;
   * a call with options builds a fresh registry), and the abort only cuts
   * this turn's wait: the admissions belong to the manager, are coalesced there,
   * and outlive the turn.
   */
  private async bootstrapMcpCatalog(): Promise<void> {
    const manager = this.deps.mcpManager
    const userId = this.task.sourceMessage?.sender
    if (!manager || !userId) return
    const started = Date.now()
    try {
      const summary = await withAbort(
        () => manager.bootstrapUserCatalog(userId, { signal: this.abortController.signal }),
        this.abortController.signal
      )
      if (summary.candidates > 0) {
        logger.info({ taskId: this.taskId, ...summary }, 'MCP catalog bootstrap')
      }
    } catch (err) {
      logger.warn(
        { taskId: this.taskId, err, elapsedMs: Date.now() - started },
        'MCP catalog bootstrap failed; continuing with lazy admission'
      )
    }
  }

  private async buildToolRegistry(): Promise<TaskToolRegistry> {
    if (!this.toolRegistryPromise) {
      this.toolRegistryPromise = this.createToolRegistry()
    }

    try {
      return await this.toolRegistryPromise
    } catch (error) {
      this.toolRegistryPromise = null
      throw error
    }
  }

  private approvalSnapshot(): ApprovalConfigSnapshot {
    return this.deps.approvalConfigProvider()
  }

  /** Live membership for clerum__gfs_download. Undefined means the set is empty. */
  private liveApprovalTools(gfsWorkspace: unknown): ReadonlySet<string> | undefined {
    const tools = this.approvalSnapshot().effective?.tools
    if (
      !gfsWorkspace ||
      !appConfig.enableApproval ||
      this.task.source !== 'channel' ||
      tools?.shell_exec === false
    ) {
      return undefined
    }
    return new Set(['clerum__gfs_download'])
  }

  /**
   * The model serving this turn. Failover's sticky pair wins; otherwise the
   * Host primary that this task was built with.
   */
  private classifierCaller(): ShellClassifierCaller {
    const dedicated = this.deps.shellClassifierProvider?.() ?? null
    if (dedicated) return dedicated
    const primaryProvider = this.deps.llmProvider.getProviderType()
    const primaryModel = this.deps.modelName
    const served = this.deps.failover?.engine.servedBy()
    const pair = classifierServingPair({ primaryProvider, primaryModel, served })
    if (!served?.fallback) {
      return {
        provider: this.deps.llmProvider,
        providerType: pair.providerType,
        modelName: pair.modelName,
      }
    }
    const entry = this.deps.failover!.policy.fallbacks.find(
      item => item.provider === served.provider
    )
    const built = entry
      ? this.deps.failover!.buildProvider({ ...entry, model: served.model })
      : null
    if (!built) {
      return { provider: this.deps.llmProvider, providerType: 'unknown', modelName: pair.modelName }
    }
    return { provider: built, providerType: built.getProviderType(), modelName: pair.modelName }
  }

  /**
   * A classifier call's own `signal` cancels it on top of the task abort. The
   * parent loop passes none; a helper passes its own signal on each call.
   */
  private approvalModeInputs(conversation: Conversation): ApprovalModeInputs {
    return {
      storedMode: () =>
        requestedApprovalMode(conversation.channel_type ?? undefined, conversation.approval_mode),
      ceiling: () =>
        readModeCeiling(this.approvalSnapshot(), conversation.channel_type ?? undefined),
      channelCap: () =>
        readChannelCap(
          this.approvalSnapshot(),
          conversation.channel_type ?? undefined,
          conversation.user_id
        ),
      channelType: () => conversation.channel_type ?? undefined,
      statelessLifecycle: () => appConfig.statelessLifecycle,
      classifierAvailable: args => {
        const caller = this.classifierCaller()
        return isClassifierAvailable(caller.providerType, caller.modelName, args)
      },
      approvalTools: () => this.approvalSnapshot().effective?.tools,
      classify: (call, description, callSignal) => {
        const caller = this.classifierCaller()
        // `setUsageReporter` sets the reporter and the static context
        // together. Without both, usage reporting is not wired, and the call
        // reports nothing rather than billing a placeholder Host.
        const reporter = this.deps.usageReporter
        const staticContext = this.deps.usageStaticContext
        return classifyToolCall({
          toolName: call.name,
          description,
          args: call.arguments,
          provider: caller.provider,
          providerType: caller.providerType,
          modelName: caller.modelName,
          taskSignal: this.abortController.signal,
          ...(callSignal ? { signal: callSignal } : {}),
          usage:
            reporter && staticContext
              ? { reporter, context: this.buildDefaultUsageContext(), staticContext }
              : undefined,
          sessionLogId: approvalLogId(conversation.id),
        })
      },
    }
  }

  /**
   * The helper spawn tool, on interactive channel turns with the Host switch
   * on. The tool reads the switch again on every call, so a Host edit that
   * turns it off stops new spawns without a new registry. Each spawn reads
   * once whether approval cards apply, and keeps that answer to its end.
   */
  private registerSpawnAgentTool(registry: ToolRegistry): void {
    const subAgents = this.deps.subAgentsProvider
    if (!subAgents?.().enabled || this.task.source !== 'channel') return
    const capacity = this.deps.helperCapacity
    if (!capacity) {
      // A per-executor counter would drop the Host-wide bound on running helpers.
      logger.warn(
        { taskId: this.taskId },
        'Helpers are enabled but the Host helper capacity is not wired; spawn_agent not registered'
      )
      return
    }
    const safety = new BasicSafety(this.deps.secretEntriesProvider)
    registry.register(
      new SpawnAgentTool({
        taskId: this.taskId,
        config: subAgents,
        interactive: this.task.source === 'channel',
        capacity,
        safety,
        parentIterationsLeft: () => this.executionBudget.remainingIterations,
        cardsApply: () => this.helperCardsApply(subAgents()),
        // Only the clock: the image-read budget stays open while helpers wait.
        parentClock: {
          pause: () => this.executionBudget.pauseClock(),
          resume: () => this.executionBudget.resumeClock(this.abortController),
        },
        startHelper: async (task, helperKey, signals, cards) => {
          const context = this.helperLoopContext()
          const loop = await buildHelperLoop(context, {
            helperKey,
            index: task.index,
            task: task.task,
            context: task.context,
            signal: signals.signal,
            ...(cards
              ? {
                  spawnDenials: cards.spawnDenials,
                  // A call refused on arrival is listed with the reason the
                  // spawn's set holds for it.
                  onSpawnDenied: (tool: string, params: Record<string, unknown>, reason) => {
                    cards.denied.push(deniedEntry(tool, params, reason))
                  },
                }
              : {}),
          })
          return runHelper(
            {
              taskId: this.taskId,
              label: task.label,
              helperKey,
              signal: signals.signal,
              timeoutSignal: signals.timeoutSignal,
              safety,
              metrics: {
                mode: () => this.helperMetricsMode(),
                surface: helperSurface(this.task.sourceMessage?.channelType),
              },
              ...(cards
                ? { cards: this.helperCardPort(cards, context.parentConversation, safety) }
                : {}),
            },
            loop
          )
        },
      })
    )
  }

  /**
   * Approval cards apply to a spawn: the Host's `helperApprovalCards` is on
   * and this is a Desktop (`rpc`) turn. Cards also need the broker; without
   * it the spawn keeps the stage 1 behaviour.
   */
  private helperCardsApply(config: SubAgentsConfig): boolean {
    if (config.helperApprovalCards !== true) return false
    if (this.task.sourceMessage?.channelType !== 'rpc') return false
    if (this.deps.helperCards) return true
    logger.warn(
      { taskId: this.taskId },
      'Helper approval cards are on but the broker is not wired; the spawn keeps the stage 1 behaviour'
    )
    return false
  }

  /**
   * One helper's card port: the spawn's part, plus the parent's side. A card
   * goes to the broker under this task, with the helper's label redacted as
   * the spawn's progress lines and result redact it: the model chose the
   * label, and the card's display name carries it to the Desktop. A deny is
   * recorded on the parent conversation and its denial list is saved while
   * the turn still runs. An approved call's spillover refs resolve as on the
   * parent's resume.
   */
  private helperCardPort(
    cards: HelperSpawnCards,
    parentConversation: Conversation,
    safety: Safety
  ): HelperCardPort {
    const broker = this.deps.helperCards
    if (!broker) throw new Error('helperCardPort() needs the helper-approval broker')
    // A helper has one card at a time, so the call it runs is the one it last
    // asked about. The request is copied; its approval object is passed on
    // as the loop produced it, because its display override is not an
    // enumerable property.
    let asked: PendingApproval | undefined
    return {
      ...cards,
      request: req => {
        asked = req.approval
        return broker.request({
          ...req,
          label: safety.sanitizeOutput(SPAWN_AGENT_TOOL_NAME, req.label).content,
          parentTaskId: this.taskId,
        })
      },
      recordDenial: (toolName, userId) => recordDenial(parentConversation, toolName, userId),
      persistDenials: () => this.deps.conversationManager.persistDenials(parentConversation),
      resolveSpillover: m =>
        this.spilloverResolverFor({
          taskId: this.taskId,
          requestId: asked?.request_id ?? '',
          toolName: asked?.tool_name ?? '',
        })(m),
    }
  }

  /** The parent's effective approval mode now, as the tool policy computes it. */
  private helperMetricsMode(): ApprovalMode {
    const conversation = this.conversation
    if (!this.approvalModeApplies() || !conversation) return 'allow_all'
    const inputs = this.approvalModeInputs(conversation)
    return effectiveApprovalMode(inputs.storedMode(), inputs.ceiling(), inputs.channelCap())
  }

  /**
   * Without `opts`, the parent's registry (memoised by `buildToolRegistry`).
   * With `opts`, a fresh, unmemoised helper registry from the same inputs: the
   * name filter and a per-helper read ledger on the native registry, no MCP
   * catalog bootstrap (the parent's already ran), `file_write` behind the
   * memory guard, generator outputs prefixed per helper, and the approval
   * chain and presentation over `opts.conversation`.
   */
  private async createToolRegistry(opts?: HelperRegistryOptions): Promise<TaskToolRegistry> {
    const workflowCallerContext =
      this.workflowCallerContextOverride === undefined
        ? await this.prepareChannelWorkflowCallerContext()
        : this.workflowCallerContextOverride
    // Failover reuses this registry: any Codex provider in the chain requires
    // Codex-compatible presentation before the first provider attempt.
    const presentation = resolveToolPresentation(
      this.deps.llmProvider.getProviderType(),
      appConfig,
      this.deps.failover?.policy.fallbacks
    )
    // #1003 — native-tool presentation is host-wide and provider-independent:
    // it never depends on the MCP presentation resolved above.
    const nativeAuto = appConfig.nativeToolPresentation === 'auto'
    // The store is keyed like the caller root, never by the raw sender.
    const gfsCallerIdentity = gfsStoreCallerIdentity(this.task.sourceMessage)
    const gfsWorkspace = gfsManagedWorkspaceExecution({
      approvalEnabled: appConfig.enableApproval,
      source: this.task.source,
      callerIdentity: gfsCallerIdentity,
      store: this.deps.gfsDownloadStore,
      callerWorkspacePath: this.deps.gfsCallerWorkspacePath,
      approvalConfig: this.deps.approvalConfig,
      retentionOwnerId: this.taskId,
    })
    const gfsDeliveryEligible = gfsWorkspace
      ? gfsWorkspaceExecutionEnabled({
          approvalEnabled: appConfig.enableApproval,
          source: this.task.source,
          callerIdentity: this.task.sourceMessage?.sender,
          store: gfsWorkspace.store,
          callerWorkspacePath: gfsWorkspace.callerWorkspacePath,
          approvalConfig: this.deps.approvalConfig,
          retentionOwnerId: this.taskId,
        })
      : false
    const channelAttachments =
      this.hydratedChannelAttachments.length > 0 &&
      this.resolvedLinkedUserId &&
      this.deps.channelAttachmentStore &&
      this.sessionKey
        ? {
            attachments: metadataAttachmentsFromHydrated(this.hydratedChannelAttachments),
            loadBytes: createRetainedAttachmentByteLoader({
              channelAttachmentStore: this.deps.channelAttachmentStore,
              conversationStore: this.deps.conversationManager.getStore(),
              sessionKey: this.sessionKey,
              linkedUserId: this.resolvedLinkedUserId,
            }),
          }
        : undefined
    const nativeRegistry = new NativeToolRegistry(
      appConfig.nativeTool,
      this.conversation!.id,
      this.deps.cronScheduler ?? undefined,
      this.task.sourceMessage,
      this.deps.workspaceService,
      this.deps.dynamicEnvProvider,
      workflowCallerContext,
      {
        maxBytes: appConfig.attachmentMaxBytes,
        secretEntriesProvider: this.deps.secretEntriesProvider,
        // Keep the ledger and bound pages for every model this task may serve.
        ledger: opts?.attachmentLedger ?? this.attachmentReadLedger,
        contextWindowTokens: attachmentContextWindow(
          this.contextMaxTokens(),
          this.deps.llmProvider.getProviderType(),
          this.deps.failover?.policy.fallbacks ?? [],
          this.deps.failover?.contextWindowForPair,
          appConfig.contextMaxTokens
        ),
        ...(channelAttachments ? { channelAttachments } : {}),
        ...(this.resolvedLinkedUserId
          ? {
              channelScope: {
                linkedUserId: this.resolvedLinkedUserId,
                sessionKey: this.sessionKey,
              },
            }
          : {}),
      },
      this.deps.spilloverStorage,
      this.deps.sessionSearchService,
      // F2 (dynamic-tool-loading): backs the read-only discovery meta-tools
      // (clerum__tool_search / clerum__tool_describe). Reuses the same manager
      // already threaded into the MCP tool registry below.
      this.deps.mcpManager ?? undefined,
      // #1003 — MCP discovery and native discovery are separate decisions;
      // either one registers the bridge tools.
      { mcpDiscovery: presentation.bridgeEnabled, nativeDiscovery: nativeAuto },
      // §13 (stateless agents): the active provider's credential slot is the
      // only one that survives into shell_exec's child env.
      this.deps.llmProvider.getProviderType(),
      gfsWorkspace ? { ...gfsWorkspace, deliveryAvailable: gfsDeliveryEligible } : undefined,
      generatedOutputsRoot(this.task.sourceMessage, this.deps.gfsCallerWorkspacePath),
      opts?.toolNameFilter,
      this.channelDirectoryTurn(workflowCallerContext),
      () => this.directoryMemory.isSharedMemoryClosed()
    )
    await registerDesktopTools(nativeRegistry)
    if (opts) {
      wrapHelperNativeTools(nativeRegistry, opts.fileNamePrefix)
    } else {
      this.registerSpawnAgentTool(nativeRegistry)
      // Eagerly open this caller's remote OAuth partitions before the catalog is
      // read, so grant-backed tools exist in the very first turn instead of after a
      // failed lazy call. Best-effort: a failure here must never invalidate the
      // registry promise or the task.
      await this.bootstrapMcpCatalog()
    }
    const mcpRegistry = this.deps.mcpManager
      ? // Thread the authenticated caller identity so oauth grantScope='user'
        // tools dispatch to the caller's per-user partition (fail-closed when
        // absent). buildToolRegistry runs per turn, so one userId per adapter.
        new McpToolRegistryAdapter(
          this.deps.mcpManager,
          this.task.sourceMessage?.sender ?? undefined,
          { strictValidation: presentation.codexMode !== undefined }
        )
      : nativeRegistry
    const compositeRegistry = this.deps.mcpManager
      ? new CompositeToolRegistry(nativeRegistry, mcpRegistry)
      : nativeRegistry

    // Cron tasks run autonomously by design: the human trust decision happens at
    // job-creation time, so the runtime approval gate does NOT apply per-tool at
    // fire time (there is no user to approve). Containment is infrastructural
    // (Context allowlist, NetworkPolicy, tool-call and duration limits). See
    // issue #529.
    //
    // NARROW EXCEPTION (cron×stateless self-propagation containment): a
    // cron-sourced task may still call cron_manage. On a stateless host,
    // cron_manage create/enable each pin the pod awake (activeCronSchedules) and
    // let an already-approved schedule autonomously spawn/enable MORE schedules
    // — a prompt-injection self-propagation + cost lever. So on a stateless host
    // we DO wrap a cron-sourced task with the approval chain, but in
    // `cronManageGateOnly` mode: ONLY cron_manage create/enable can suspend;
    // every other tool call (incl. cron_manage list/get/delete/disable/trigger
    // and all non-cron_manage work) keeps #529's autonomy and proceeds. The
    // resulting suspension has no human to answer it in an autonomous run — that
    // is the desired containment: the suspicious create/enable is BLOCKED, not
    // auto-approved.
    const interactiveApprovalApplies = appConfig.enableApproval && this.task.source !== 'cron'
    const cronManageGateApplies =
      appConfig.enableApproval && this.task.source === 'cron' && appConfig.statelessLifecycle
    const approvalApplies = interactiveApprovalApplies || cronManageGateApplies
    const approvalGate = approvalApplies
      ? new UnifiedApprovalGateController(
          compositeRegistry,
          interactiveApprovalApplies
            ? () => this.approvalSnapshot().effective
            : this.deps.approvalConfig,
          nativeRegistry,
          // Cron×stateless: forces HITL approval for cron_manage create/enable on
          // stateless hosts regardless of the per-tool approval override.
          // `cronManageGateOnly` narrows that to be the ONLY gate for a
          // cron-sourced task, preserving #529 autonomy for every other tool.
          {
            statelessLifecycle: appConfig.statelessLifecycle,
            cronManageGateOnly: cronManageGateApplies,
          }
        )
      : null
    const liveApprovalTools = interactiveApprovalApplies
      ? () => this.liveApprovalTools(gfsWorkspace)
      : gfsWorkspace &&
          appConfig.enableApproval &&
          this.task.source === 'channel' &&
          this.deps.approvalConfig?.tools?.shell_exec !== false
        ? new Set(['clerum__gfs_download'])
        : undefined
    const innerController = approvalGate
      ? new ApprovalController(opts?.conversation ?? this.conversation!, approvalGate, {
          honorDenials: !cronManageGateApplies,
          toolRegistry: compositeRegistry,
          liveApprovalTools,
          // The same gate's forced approvals (stateless cron create/enable) run
          // before any stored approval, so none of them can cover such a call.
          forcedApprovalGate: approvalGate,
          modeAware: interactiveApprovalApplies,
        })
      : new DefaultLoopController()

    const mcpManager = this.deps.mcpManager
    // Exact native membership preserves every native/plugin capability.
    const nativeDefinitions = nativeRegistry.listDefinitions()
    const nativeNames = new Set(nativeDefinitions.map(d => d.name))

    // #1003 — native presentation wraps OUTSIDE the MCP decision on every
    // return, so it can only remove natives from the list the MCP presentation
    // produced. In `direct` it returns that list unchanged.
    const withNativePresentation = (controller: LoopController): LoopController =>
      new NativeToolPresentationController(controller, nativeDefinitions, {
        mode: appConfig.nativeToolPresentation,
        discoveryBytes: appConfig.nativeToolDiscoveryBytes,
      })
    // The natives that controller hides, for the prompt builder's guidance.
    const deferredNatives = nativeAuto
      ? selectDeferredNatives(nativeDefinitions, appConfig.nativeToolDiscoveryBytes)
      : new Set<string>()
    const discoverableNatives = nativeDefinitions.filter(d => deferredNatives.has(d.name))

    // The bridge intercept (executeToolCalls) needs `nativeNames` + the live
    // deferrable catalog. It exists exactly when NativeToolRegistry registered
    // the bridge tools (MCP discovery with an McpManager, or native `auto`), so
    // it is derived from the registry rather than repeating that predicate.
    // Codex direct with native `direct` observes presentation without
    // installing discovery interception or registering bridge tools.
    const bridge: LoopConfig['bridge'] = [...BRIDGE_TOOL_NAMES].every(name => nativeNames.has(name))
      ? {
          nativeNames,
          getDeferrableCatalogNames: () =>
            mcpManager
              ? new Set(
                  mcpManager
                    .getAllTools()
                    .map(t => t.name)
                    .filter(name => !nativeNames.has(name))
                )
              : new Set<string>(),
          nativeTargets: nativeAuto,
        }
      : undefined

    // Codex direct still observes the live catalog; observation must not enable discovery.
    if (!presentation.bridgeEnabled && presentation.codexMode === undefined) {
      return {
        registry: compositeRegistry,
        nativeRegistry,
        loopController: withNativePresentation(innerController),
        discoverableNatives,
        // Native `auto` only: MCP presentation is unchanged (no MCP decision on
        // this path) but the bridge serves natives and keeps MCP tools callable.
        bridge,
        nativeNames,
      }
    }

    // LOCKED #6: the latch lives on the session-scoped Conversation, NOT on the
    // per-task controller, so a server connecting/disconnecting BETWEEN turns
    // cannot flip `tools[]` and re-introduce cache invalidation. Ephemeral RAM
    // (not a DB column), recomputed on cold-load — consistent with #3.
    // A helper's latch is its own conversation view's.
    const conversation = opts?.conversation ?? this.conversation!
    const loopController: LoopController = new DeferrableToolController(
      innerController,
      nativeNames,
      {
        dynamicToolsEnabled: presentation.bridgeEnabled,
        codexMode: presentation.codexMode,
        codexToolDiscoveryBytes: appConfig.codexToolDiscoveryBytes,
        dynamicToolsThreshold: appConfig.dynamicToolsThreshold,
      },
      {
        get: () => conversation.dynamicToolsBridgeActive,
        set: value => {
          conversation.dynamicToolsBridgeActive = value
        },
      }
    )

    return {
      registry: compositeRegistry,
      nativeRegistry,
      loopController: withNativePresentation(loopController),
      discoverableNatives,
      bridge,
      nativeNames,
    }
  }

  /** Asks who sent a channel message. An injected resolver answers no channel profile. */
  private async resolveChannelCaller(
    message: IncomingMessage,
    options: ProviderCallerOptions
  ): Promise<ProviderCallerResolution> {
    const { traceContext } = this.task
    const injected = this.deps.resolveChannelCallerContext
    if (injected) return { callerContext: await injected(message, traceContext) }
    return resolveProviderWorkflowCallerContext(
      message,
      options,
      key => process.env[key],
      traceContext
    )
  }

  /**
   * What the directory tool sends for this turn, or undefined when the turn has
   * no directory: only a Slack or Teams message of a sender that control-api
   * resolved to a person has one. The person is the one the turn was admitted
   * for, not the one the sender resolves to now, so control-api refuses a turn
   * that resumes after the sender was linked to somebody else. The identity is
   * the form kept on an approval, so a resume sends the same one.
   */
  private channelDirectoryTurn(
    callerContext: WorkflowCallerContext | null | undefined
  ): ChannelDirectoryTurn | undefined {
    const message = this.task.sourceMessage
    if (message?.channelType !== 'slack' && message?.channelType !== 'teams') return undefined
    const providerIdentity = allowlistProviderIdentity(message.providerIdentity)
    if (!callerContext || !this.resolvedLinkedUserId || !providerIdentity) return undefined
    return {
      providerIdentity,
      admittedUserId: this.resolvedLinkedUserId,
      onLookup: () => {
        this.directoryMemory.markLookup()
        // The stored mark closes shared memory for the turns that read this one
        // back. It holds no text: neither the search nor the answer.
        this.deps.conversationManager.recordToolCall(this.conversation!, {
          name: CHANNEL_DIRECTORY_TOOL_NAME,
          parameters: {},
        })
      },
    }
  }

  private async prepareChannelWorkflowCallerContext(): Promise<
    WorkflowCallerContext | null | undefined
  > {
    if (this.workflowCallerContextOverride !== undefined) return this.workflowCallerContextOverride

    const message = this.task.sourceMessage
    if (!message || message.channelType === 'rpc') {
      this.workflowAccessDeniedResponse = null
      this.workflowAccessDeniedReason = null
      this.workflowCallerContextOverride = undefined
      return undefined
    }
    if (
      message.channelType !== 'telegram' &&
      message.channelType !== 'slack' &&
      message.channelType !== 'teams'
    ) {
      this.workflowAccessDeniedResponse = null
      this.workflowAccessDeniedReason = null
      this.workflowCallerContextOverride = null
      return null
    }
    if (!message.providerIdentity) {
      this.setProviderWorkflowAccessDenied(message, 'missing_provider_identity')
      return null
    }

    try {
      const { callerContext: context } = await this.resolveChannelCaller(message, {
        channelProfile: false,
      })
      if (context) {
        this.workflowAccessDeniedResponse = null
        this.workflowAccessDeniedReason = null
        this.workflowCallerContextOverride = context
        return context
      }
    } catch (error) {
      logResolveFailure(classifyAuthorizationFailureDetailed(error), message.providerIdentity, {
        fields: { taskId: this.taskId, err: error },
        message: 'Provider workflow identity resolution failed',
      })
    }
    this.setProviderWorkflowAccessDenied(message, 'unverified_provider_identity')
    return null
  }

  private setProviderWorkflowAccessDenied(
    message: NonNullable<Task['sourceMessage']>,
    reason: ProviderWorkflowAccessDenialReason
  ): void {
    this.workflowCallerContextOverride = null
    this.workflowAccessDeniedResponse = workflowAccessDeniedResponseForMessage(message)
    this.workflowAccessDeniedReason = reason
  }

  private logProviderWorkflowAccessDenied(stage: 'request' | 'trigger_claim'): void {
    const message = this.task.sourceMessage
    const channel = isProviderWorkflowChannel(message?.channelType)
      ? message.channelType
      : 'unknown'
    logger.warn(
      {
        taskId: this.taskId,
        channel,
        stage,
        reason: this.workflowAccessDeniedReason ?? 'unverified_provider_identity',
      },
      'Provider workflow access denied'
    )
  }

  private collectAttachments(results: ToolResult[]): Attachment[] {
    const attachments: Attachment[] = []
    collectToolAttachments(results, attachments)
    return attachments
  }

  /**
   * Codex V2 hashes each image source. Bind identity only when this chain
   * (primary or a configured fallback) requires it so a non-Codex wire stays
   * on the #654 shape.
   */
  private providerChainRequiresImageSourceIdentity(): boolean {
    return (
      this.deps.llmProvider.requiresImageSourceIdentity === true ||
      [
        this.deps.llmProvider.getProviderType(),
        ...(this.deps.failover?.policy.fallbacks.map(entry => entry.provider) ?? []),
      ].some(
        provider =>
          isLlmProvider(provider) && descriptorFor(provider).requiresImageSourceIdentity === true
      )
    )
  }

  private buildSourceMessageContentParts(messageContent: string): MessageContentPart[] {
    const providerType = this.deps.llmProvider.getProviderType()
    // getProviderType() always returns a registered LlmProvider, so in practice
    // this never drops images for a known provider — that's the point: a new
    // registry provider keeps its image attachments instead of silently losing
    // them to a stale allow-list.
    if (!isLlmProvider(providerType)) {
      return []
    }
    const sourceAttachments = this.task.sourceMessage?.attachments
    if (!sourceAttachments || sourceAttachments.length === 0) {
      return []
    }
    // Frozen provenance identity (#650). `messageId` is the delivery identity
    // the channel supplied; internal/cron sources carry an empty id, so the
    // queued task id stands in as the real identity of that task's message.
    // Neither value is a placeholder, and neither is rewritten here: a value
    // the shared contract does not accept fails its projection check instead.
    const messageId = this.task.sourceMessage?.messageId?.trim() || this.task.id
    const bindSource = this.providerChainRequiresImageSourceIdentity()
    const imageParts = sourceAttachments
      .filter(
        att =>
          att.kind === 'image' && (att.mimeType === 'image/jpeg' || att.mimeType === 'image/png')
      )
      .map(
        (att): MessageContentPart => ({
          type: 'image',
          mimeType: att.mimeType as 'image/jpeg' | 'image/png',
          data: att.dataBase64,
          ...(bindSource
            ? { source: { kind: 'attachment' as const, attachmentId: att.id, messageId } }
            : {}),
        })
      )
    if (!imageParts.length) {
      return []
    }
    // Preserve the actual history text (including any contextual enrichment).
    // Reading sourceMessage again would overwrite text already assembled above.
    const userText = messageContent.trim() ? messageContent : 'User attached image(s).'
    return [{ type: 'text', text: userText }, ...imageParts]
  }

  /**
   * Issue #1640 (X10/X12, R1-H2) — project the current-turn PNG/JPEG channel
   * images plus the `CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS` most recent retained
   * images into the last user message as `imageOrigin: 'channel_retained'`.
   * Every listed image is joined to the model by its attachment id: an older
   * retained image with valid framing is not loaded and gets one "not attached
   * to this turn" notice that carries its id; every other listed image gets a
   * `[Channel image id=... name=... follows]` label followed by exactly one
   * part, the image or a notice. Only `visual_valid === 1` images whose PVC
   * bytes pass SHA-256 verification become `type: 'image'` parts;
   * framing-invalid (`visual_valid === 0`, inside or outside the pixel window)
   * or integrity-failed images degrade to deterministic text notices before
   * reaching provider dispatch.
   */
  private async buildChannelRetainedImageContentParts(
    messageContent: string
  ): Promise<{ parts: MessageContentPart[]; hasImageParts: boolean } | null> {
    const allImageItems = this.hydratedChannelAttachments.filter(item => item.isImage)
    if (allImageItems.length === 0) return null
    // Hydration order is `created_at ASC, attachment_id ASC`, so the tail of the
    // prior images is the newest. The loop below keeps that order, so the parts
    // of one image stay together and the provider trim (oldest first) still
    // demotes the oldest prior image first. A current-turn image sorts before
    // prior ones only when its row is older than them (a turn that waited behind
    // newer rows, see `hydrateActiveChannelAttachments`).
    const keptPriorImages = new Set(
      allImageItems.filter(item => !item.isCurrentTurn).slice(-CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS)
    )

    // Same provenance identity as the Desktop path (`buildSourceMessageContentParts`):
    // the channel's delivery id, or the task id when the source carries none. An id
    // the shared contract does not accept fails its projection check; it is not
    // rewritten here.
    const messageId = this.task.sourceMessage?.messageId?.trim() || this.task.id
    const bindSource = this.providerChainRequiresImageSourceIdentity()
    const loader =
      this.deps.channelAttachmentStore && this.resolvedLinkedUserId && this.sessionKey
        ? createRetainedAttachmentByteLoader({
            channelAttachmentStore: this.deps.channelAttachmentStore,
            conversationStore: this.deps.conversationManager.getStore(),
            sessionKey: this.sessionKey,
            linkedUserId: this.resolvedLinkedUserId,
          })
        : null

    const parts: MessageContentPart[] = [
      {
        type: 'text',
        text: messageContent.trim() ? messageContent : 'User attached image(s).',
      },
    ]
    let hasImageParts = false

    for (const item of allImageItems) {
      const mimeType: 'image/jpeg' | 'image/png' =
        item.fileReference.class === 'png' ? 'image/png' : 'image/jpeg'
      const idAndName = `id=${quotePromptValue(item.row.attachment_id)} name=${quotePromptValue(item.fileReference.name)}`
      const inPixelWindow = item.isCurrentTurn || keptPriorImages.has(item)
      if (!inPixelWindow && item.row.visual_valid === 1) {
        // No bytes are read for an image outside the pixel window. A resent
        // copy is a current-turn row, which is always inside it.
        parts.push({
          type: 'text',
          text: `[Channel image ${idAndName} is not attached to this turn. The user can send it again together with their question.]`,
        })
        continue
      }
      // Every other listed image: its label first, then exactly one part.
      parts.push({ type: 'text', text: `[Channel image ${idAndName} follows]` })
      if (item.row.visual_valid !== 1) {
        parts.push({
          type: 'text',
          text: buildChannelImageDemotionNotice(
            {
              type: 'image',
              mimeType,
              data: '',
              filename: item.fileReference.name,
            },
            'image_framing_invalid'
          ),
        })
        continue
      }
      if (!loader) {
        parts.push({
          type: 'text',
          text: `[Channel image ${quotePromptValue(item.fileReference.name)} retained in storage could not be loaded because the channel attachment store is unavailable.]`,
        })
        continue
      }
      const loaded = await loader(item.row.attachment_id)
      if (!loaded.ok) {
        parts.push({
          type: 'text',
          text: `[Channel image ${quotePromptValue(item.fileReference.name)} could not be loaded from storage (${loaded.code}).]`,
        })
        continue
      }
      hasImageParts = true
      parts.push({
        type: 'image',
        mimeType,
        data: loaded.bytes.toString('base64'),
        ...(item.row.width !== null ? { width: item.row.width } : {}),
        ...(item.row.height !== null ? { height: item.row.height } : {}),
        filename: item.fileReference.name,
        visualValid: true,
        ...(bindSource
          ? {
              source: {
                kind: 'attachment' as const,
                attachmentId: item.row.attachment_id,
                messageId,
              },
            }
          : {}),
      })
    }

    return { parts, hasImageParts }
  }
}
