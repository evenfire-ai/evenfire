/**
 * Agent State Machine
 *
 * Manages the processing of tasks from the message queue.
 * Coordinates TaskExecutor instances for per-task execution.
 *
 * Phase 6: Approval handling, ApprovalController wiring.
 * Concurrent refactor: Delegates execution to TaskExecutor, routes
 * approvals via approvalMap keyed by requestId.
 */
import { EventEmitter } from 'events'
import { BudgetClient, deriveBudgetAttribution } from '../budget/budgetClient'
import type { BudgetVerdict } from '../budget/types'
import { config as appConfig } from '../config'
import { maybeWrapFailover } from '../core/adapters/failoverLlmPort'
import { AdapterStaticContext, LlmPortAdapter } from '../core/adapters/llmPortAdapter'
// Phase 6 imports
import {
  type ApprovalConfigSnapshot,
  approvalModeConfigWarnings,
  effectiveApprovalMode,
  readChannelCap,
  readModeCeiling,
  requestedApprovalMode,
} from '../core/approval/approvalMode'
import { approverPolicyIsInvalid } from '../core/approval/approverPolicy'
import { approvalLogId, syncEffectiveMode } from '../core/approval/grantMemory'
import type { ShellAction } from '../core/approval/shellCard'
import type { ShellClassifierCaller } from '../core/approval/shellClassifier'
import { ConversationManager } from '../core/conversation/conversation'
import type { ConversationStore } from '../core/conversation/conversationStore'
import { pendingApprovalWireFields } from '../core/conversation/pendingApprovalView'
import { LlmErrorCode } from '../core/errors'
import type { ApprovalConfig } from '../core/extensions/approvalTypes'
import { PressureContextManager } from '../core/extensions/contextManager'
import { STATELESS_CRON_APPROVAL_PROMPT } from '../core/extensions/mcpApprovalGateController'
import type { GuardrailsConfig } from '../core/guardrails/config'
import type { LlmPort } from '../core/interfaces'
// Core architecture imports
import { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import { BasicSafety } from '../core/safety/safety'
// Phase 7–8 imports
import type { SessionSearchService } from '../core/sessionSearch'
import type { SpilloverStorage } from '../core/spillover'
import { createTokenCounter } from '../core/tokenizer'
import type { WorkflowCallerContext } from '../core/tools/workflowShared'
import type {
  Attachment,
  Conversation,
  AgentEventType as CoreAgentEventType,
  PendingApproval,
} from '../core/types'
import type { ReapedSession } from '../db/worker/protocol'
import type { ChannelAttachmentStore } from '../internalTools/channelAttachmentStore'
import type { GfsDownloadStore } from '../internalTools/gfsDownloadStore'
import type { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { isTerminal } from '../lifecycle/types'
import { SingleTurnProvider } from '../llm'
import type { ImageInputResolver } from '../llm/imageInput'
import type { PromptCache } from '../llm/promptCache'
import { resolveContextWindow } from '../llm/registryCore'
import { logger } from '../logger'
import { McpManager } from '../mcp'
import type { PendingTaskEntry } from '../messageHandler'
import { ensureReporter, progressReporterRegistry } from '../progress/sseProgressReporter'
import { MessageQueue, Task } from '../queue'
import type { TaskError } from '../queue/types'
import type { ResultStore } from '../resultStore'
import type { RuntimeActionCheckpoint } from '../runtime/actionAuthority'
import type { IncomingMessage } from '../server/types'
import { SessionProcessor, resolveCanonicalSessionKey } from '../session'
import { parseSessionKey } from '../session/types'
import { HelperCapacity } from '../subAgents/capacity'
import { SUB_AGENTS_DISABLED, type SubAgentsConfig } from '../subAgents/config'
import { HelperModelGate } from '../subAgents/modelGate'
import { ApprovalPromptHistoryClient } from '../usage/approvalPromptHistoryClient.js'
import { GovernedRunReporter, UsageReporter } from '../usage/usageReporter.js'
import {
  type ChannelReconcileFilter,
  allowlistProviderIdentity,
  communicationChannelRefForIdentity,
  matchesChannelReconcileTarget,
  workspaceOrTargetKeyForIdentity,
} from '../workflow/channelIdentity'
import { resolveCallerRootBinding } from '../workspace/callerRootBinding'
import type { ScopedWorkspaceProvider } from '../workspace/scopedWorkspace'
import { APPROVAL_NOTIFICATION_PARAMETER_LIMIT } from './approvalNotificationLimit'
import { CronScheduler } from './cronScheduler'
import { HelperApprovalBroker, type SuspendedCardPayload } from './helperApprovalBroker'
import { TaskExecutor, resolveTaskSessionKey } from './taskExecutor'
import {
  AgentConfig,
  AgentEvent,
  AgentEventType,
  AgentState,
  AgentStats,
  DEFAULT_AGENT_CONFIG,
  type FailoverSupportProvider,
  type TaskModelResolver,
} from './types'

/**
 * Pending approval info exposed via /status endpoint.
 */
export interface PendingApprovalInfo {
  requestId: string
  userId: string
  toolName: string
  parameters: Record<string, unknown>
  description: string
  since: string
  // U5 — suspension discriminator, mirrored from the underlying PendingApproval
  // so the polling projections match the SSE `suspended` event. Absent reason ⇒
  // generic HITL approval (back-compat). mcpServerName set iff
  // reason==='connect_required' (oauth connect flow).
  reason?: 'approval_required' | 'connect_required'
  mcpServerName?: string
  /** false when the card must not offer "Always approve". Omitted when allowed. */
  alwaysApproveAllowed?: false
  shellCard?: PendingApproval['shellCard']
}

/**
 * IronClaw invariant #3 (P.3): contract for rehydrating `pending_approvals`
 * from durable storage at cold start. T2.1 ships the SQLite-backed
 * implementation; P.3 ships the no-op so the wiring is in place.
 *
 * Pre-flight rules:
 *  - approvals where `expires_at < now()` → mark `denied:expired`, notify the
 *    user via channel of origin, do NOT rehydrate.
 *  - approvals where the snapshot has spillover refs and `probe()` reports any
 *    expired → same: `denied:expired`.
 *  - the rest → rehydrate.
 *
 * MUST be awaited before SessionProcessor starts processing new messages so a
 * user retry cannot race the rehydration.
 */
export interface ColdStartLoader {
  loadPendingApprovals(now: number): Promise<RehydratedApproval[]>
  /**
   * D.2 — boot-time reap of sessions stuck in 'processing' (their reporter died
   * with the previous pod). Optional: the NoOp loader and any non-durable store
   * skip it. Returns the reaped sessions for logging / future notification.
   */
  reapProcessingSessions?(now: number): Promise<ReapedSession[]>
  /**
   * D.8 (F7) — boot-time reap of sessions stuck in 'awaiting_approval' whose
   * approval can no longer resolve (all expired, or orphaned). Optional, same
   * contract as reapProcessingSessions. Runs before approval rehydration.
   */
  reapExpiredAwaitingApprovalSessions?(now: number): Promise<ReapedSession[]>
  /**
   * Legacy explicit recovery hook that reaps every awaiting approval. The normal
   * boot path does not call it now that live executors are reconstructed.
   */
  reapAwaitingApprovalSessions?(now: number): Promise<ReapedSession[]>
}

export interface RehydratedApproval {
  request_id: string
  task_id: string
  session_key?: string
  approval: PendingApproval
  expiresAt?: number
  /**
   * Optional snapshot of the originating message — used by T2.1 to re-route
   * notifications when the cold-start sweep marks an approval as expired.
   * P.3 doesn't act on this field (NoOp loader returns []).
   */
  source_message?: Record<string, unknown>
}

/**
 * Default no-op loader: returns []. Replaced by T2.1's
 * `SqliteColdStartLoader`. With this default the bootstrap is effectively a
 * no-op and main.ts can safely skip awaiting it during P.3.
 */
export class NoOpColdStartLoader implements ColdStartLoader {
  async loadPendingApprovals(): Promise<RehydratedApproval[]> {
    return []
  }
}

type ApprovalDecisionBinding = {
  userId?: string
  channelType?: string
  channelId?: string
  sessionKey?: string
}

/**
 * One decidable approval. An ordinary entry is the card of the task `taskId`
 * waits on. A `helper` entry is a helper's card while the parent task `taskId`
 * keeps processing; only the helper-approval broker adds or removes one.
 */
interface ApprovalMapEntry {
  taskId: string
  timerId?: ReturnType<typeof setTimeout>
  registeredAt: Date
  expiresAt?: number
  binding: ApprovalDecisionBinding
  kind?: 'helper'
}

/**
 * The payload of a governed `approval` trace: the status, the tool, and its
 * replay classification when the approval carries one.
 */
function approvalTracePayload(
  status: 'requested' | 'approved' | 'denied',
  approval: Pick<PendingApproval, 'tool_name' | 'tool_kind' | 'tool_source_ref'>
): {
  status: string
  tool_name: string
  tool_kind?: 'internal_tool' | 'mcp_server_tool' | 'workflow'
  tool_source_ref?: string
} {
  return {
    status,
    tool_name: approval.tool_name,
    ...(approval.tool_kind ? { tool_kind: approval.tool_kind } : {}),
    ...(approval.tool_source_ref ? { tool_source_ref: approval.tool_source_ref } : {}),
  }
}

/**
 * A deny whose call was cancelled but whose record could not be saved: a
 * terminal outcome, not a retryable failure. Clients key on `code` to stop
 * offering a retry.
 */
function denialNotSavedResult(): {
  success: false
  code: 'denial_not_saved'
  error: string
} {
  return {
    success: false,
    code: 'denial_not_saved',
    error: 'The tool call was cancelled, but the denial could not be saved.',
  }
}

/** Server-validated (provider, model) pair that a visual send is pinned to. */
interface VisualSelectionSnapshot {
  provider: string
  model: string
}

/**
 * #654 — read the server-owned visual selection snapshot from a queued task.
 *
 * `IncomingMessage.imageModel` is written by the server lane only after the
 * image was validated, and the client-supplied copy is removed from the
 * normalized message, so the value is authoritative rather than caller input.
 * Values are still validated at runtime: anything malformed or absent means
 * "no pinned selection" rather than a partial pin.
 */
function readVisualSelectionSnapshot(task: Task): VisualSelectionSnapshot | undefined {
  const raw = task.sourceMessage?.imageModel
  if (!raw || typeof raw !== 'object') return undefined
  const { provider, model } = raw as { provider?: unknown; model?: unknown }
  if (typeof provider !== 'string' || !provider) return undefined
  if (typeof model !== 'string' || !model) return undefined
  return { provider, model }
}

/**
 * Agent State Machine for task processing.
 */
export class AgentStateMachine extends EventEmitter {
  private state: AgentState = 'idle'
  private queue: MessageQueue
  private llmProvider: SingleTurnProvider | null = null
  private mcpManager: McpManager | null = null
  private sessionProcessor: SessionProcessor | null = null
  private cronScheduler: CronScheduler | null = null
  private config: AgentConfig

  // Start time for uptime calculation
  private startedAt: Date

  // Per-task execution (managed via executor map)
  private activeExecutors = new Map<string, TaskExecutor>()
  private approvalMap = new Map<string, ApprovalMapEntry>()
  // Helper cards on Desktop turns. The broker adds and removes their `helper`
  // entries; the decision handlers read them through `approvalMap`.
  private readonly helperApprovalBroker = new HelperApprovalBroker({
    parentBinding: parentTaskId => {
      const parent = this.activeExecutors.get(parentTaskId)
      return parent ? this.buildApprovalBinding(parent.sourceTask.sourceMessage) : undefined
    },
    openEntry: ({ parentTaskId, requestId, binding, now, expiresAt }) => {
      this.approvalMap.set(requestId, {
        kind: 'helper',
        taskId: parentTaskId,
        registeredAt: new Date(now),
        expiresAt,
        timerId: this.makeApprovalTimeout(requestId, expiresAt, now),
        binding,
      })
    },
    closeEntry: requestId => {
      const entry = this.approvalMap.get(requestId)
      if (entry?.kind !== 'helper') return
      if (entry.timerId) clearTimeout(entry.timerId)
      this.approvalMap.delete(requestId)
    },
    progressReporter: parentTaskId => progressReporterRegistry.get(parentTaskId),
    emitCoreEvent: event => this.coreEvents.emit(event),
    traceApproval: (parentTaskId, approval, status) => {
      const parent = this.activeExecutors.get(parentTaskId)
      if (!parent) return
      this.enqueueTaskTrace(
        parent.sourceTask,
        'approval',
        `task:${parentTaskId}:approval:${approval.request_id}:${status}`,
        approvalTracePayload(status, approval),
        approval.request_id
      )
    },
    captureApprovalPrompt: (parentTaskId, approval) => {
      const parent = this.activeExecutors.get(parentTaskId)
      if (parent) this.captureApprovalPrompt(parent.sourceTask, approval)
    },
    emitDecision: (type, data) => this.emitEvent(type, data),
    moveSessionToSuspended: parentTaskId => {
      const sessionKey = this.activeExecutors.get(parentTaskId)?.sessionKey
      if (!sessionKey || !this.sessionProcessor?.moveRunningToSuspended) return false
      return this.sessionProcessor.moveRunningToSuspended(sessionKey, parentTaskId)
    },
  })
  // T1.1 — sessionKeys with an in-flight operator-triggered compaction.
  // Serializes overlapping `compactSession()` calls for the same session so
  // they don't race on shared `Conversation` state (compactionState, daily
  // log writes) across the LLM await.
  private compactionsInFlight = new Set<string>()
  // B5 — durable `clearPendingApproval` retry queue. The cancel-during-approval
  // path used to fire-and-forget the SQLite delete; a transient worker
  // failure left an orphan pending_approval row that cold-start would
  // resurrect with no source task. The retry queue + bounded backoff makes
  // the durable write best-effort with eventual consistency. Layer 2 (the
  // B7 TTL filter in `SqliteColdStartLoader`) is the safety net for rows
  // we ultimately give up on.
  private clearPendingApprovalRetries = new Map<string, { attempts: number; nextTry: number }>()
  private clearRetryTimer: ReturnType<typeof setInterval> | null = null
  private isRunning: boolean = false

  // Core infrastructure
  private conversationManager = new ConversationManager()
  private modelName: string = 'unknown'
  // R2 — per-task effective-model resolver (provider instance + model + context
  // window) from the session's saved selection. Null in dev/tests → default.
  private taskModelResolver: TaskModelResolver | null = null

  // R5 — provider-fallback support provider. Returns the current failover
  // engine + policy + provider factory, or null when no policy is configured.
  // Null in dev/tests → no failover (byte-identical to today).
  private failoverSupportProvider: FailoverSupportProvider | null = null
  private shellClassifierProvider: (() => ShellClassifierCaller | null) | null = null

  // #654 — live-catalog image-input capability resolver (provider, model →
  // evidence + policy admission). Null in dev/tests/unwired hosts → images
  // fail closed with LLM_IMAGE_INPUT_UNKNOWN; text-only turns are unchanged.
  private imageInputResolver: ImageInputResolver | null = null

  // Persistent core event emitter (Gap 3 resolution: bridges agent-level events to SimpleEventEmitter)
  private coreEvents = new SimpleEventEmitter()

  // Phase 6: Approval. `approvalConfig` is the effective policy (tools,
  // live-set, and the approver policy the channel cap reads).
  // `approvalHostSpec` is the Host spec alone, or the dev env config, and is
  // what the ceiling and the channel switch read. `approvalHostLoaded` is true
  // once the Host CR was read, or in dev mode; until then the ceiling is manual.
  private approvalConfig: ApprovalConfig | undefined
  private subAgentsConfig: SubAgentsConfig = SUB_AGENTS_DISABLED
  // One per Host process: every executor's helpers share the same running cap and model gate.
  private readonly helperCapacity = new HelperCapacity()
  private readonly helperModelGate = new HelperModelGate()
  private approvalHostSpec: ApprovalConfig | undefined
  private approvalHostLoaded = false
  private guardrailsConfig: GuardrailsConfig | undefined

  // Phase 7–8: Workspace memory & personalization
  private workspaceProvider: ScopedWorkspaceProvider | undefined
  private gfsWorkspaceProvider: ScopedWorkspaceProvider | undefined
  private gfsDownloadStore: GfsDownloadStore | undefined
  // Issue #1640 (X3/X10/X11) — Host-owned channel attachment store, live
  // caller-context resolver, and pending-task result cache for identity purge.
  private channelAttachmentStore: ChannelAttachmentStore | undefined
  private pendingTaskResults: ResultStore<PendingTaskEntry> | undefined
  private resolveChannelCallerContext:
    | ((
        message: IncomingMessage,
        traceContext?: Task['traceContext']
      ) => Promise<WorkflowCallerContext | null>)
    | undefined

  // T1.5 — Tool-result spillover store. Undefined when the feature flag is
  // off; populated from main.ts and propagated into each TaskExecutor.
  private spilloverStorage: SpilloverStorage | undefined

  // T2.2 — Process-wide PromptCache. Undefined when the prompt-cache flag
  // is OFF; populated from main.ts and forwarded into each TaskExecutor.
  private promptCache: PromptCache | undefined

  // Live name of the Host, for the prompt. Until main.ts wires it there is no
  // Host to name.
  private agentNameProvider: () => string | undefined = () => undefined

  // T3.1 — Session search backend. Undefined when SQLite store is OFF or the
  // feature flag `CLERUM_SESSION_SEARCH_ENABLED` is false; populated from
  // main.ts and forwarded into each TaskExecutor.
  private sessionSearchService: SessionSearchService | undefined
  private actionAuthorityCheckpoint: RuntimeActionCheckpoint | undefined

  // ConfigStore snapshot getter, merged into shell-tool spawn env
  private dynamicEnvProvider: (() => Record<string, string>) | undefined

  // ConfigStore secret entries getter, used by output sanitizer
  private secretEntriesProvider: (() => Array<{ name: string; value: string }>) | undefined

  // LLM usage tracking — see docs/plans/llm-token-usage-tracking-*.md
  private usageReporter: UsageReporter | undefined
  private governedRunReporter: GovernedRunReporter | undefined
  private approvalPromptHistoryClient: ApprovalPromptHistoryClient | undefined
  private usageStaticContext: AdapterStaticContext | undefined

  // P1 token budgets — pre-task budget check. Both undefined unless
  // `CLERUM_BUDGETS_ENABLED` is on and main.ts wired them (needs runtime auth).
  private budgetClient: BudgetClient | undefined
  private getHostBudgetContext:
    | (() => {
        host_ref: string
        context_ref: string | null
        llm_secret_name: string | null
      } | null)
    | undefined

  // P2b token budgets (§5.4) — task ids whose check created a danger-zone
  // reservation in control-api (verdict carried non-empty `reservationIds`),
  // mapped to the EXACT `host_ref` that check sent. The terminal-release
  // subscriber drops the reservation early for exactly these tasks, replaying
  // the stored host_ref so control-api's claim-binding + host-scoping matches
  // the reservation (§control-api /release). The common far-from-limit task
  // makes no reservation and is never added, so no needless release call is
  // issued. Always empty when the budgets flag is off (checkTaskBudget no-ops
  // before populating it).
  private tasksWithBudgetReservation = new Map<string, string>()

  // Phase A.6: TaskLifecycle dual-write
  private lifecycle: TaskLifecycle

  // P.3 IronClaw invariant #3: cold-start loader for pending_approvals.
  // Defaults to NoOp; T2.1 swaps in the SqliteColdStartLoader.
  private coldStartLoader: ColdStartLoader = new NoOpColdStartLoader()

  constructor(queue: MessageQueue, lifecycle: TaskLifecycle, config: Partial<AgentConfig> = {}) {
    super()
    this.queue = queue
    this.lifecycle = lifecycle
    this.config = { ...DEFAULT_AGENT_CONFIG, ...config }
    this.resolveChannelCallerContext = config.channelCallerContextResolver
    this.startedAt = new Date()

    // Subscribe to TaskLifecycle cancel transitions (spec §4.4)
    this.subscribeLifecycle()
    // P2b token budgets (§5.4) — release danger-zone reservations on terminal.
    this.subscribeBudgetReleaseOnTerminal()
  }

  /**
   * Set the LLM provider.
   */
  setLLMProvider(provider: SingleTurnProvider, modelName?: string): void {
    this.llmProvider = provider
    if (modelName) {
      this.modelName = modelName
    }
    logger.info({ component: 'Agent' }, 'LLM provider set')
  }

  /**
   * R2 — inject the per-task model resolver (built in `main.ts` over the live
   * ConfigStore keys + allowlist). When set, each task resolves its effective
   * provider+model from the session's saved selection instead of using the
   * process-wide default. Absent in dev/tests → the default provider is used.
   */
  setTaskModelResolver(resolver: TaskModelResolver): void {
    this.taskModelResolver = resolver
    logger.info({ component: 'Agent' }, 'Task model resolver set')
  }

  /**
   * R5 — inject the provider-fallback support provider (built in `main.ts`).
   * When set and it returns a non-null support with fallbacks, each task's
   * `LlmPort` (and the manual `/compact` port) is wrapped so an eligible
   * provider error switches to a configured fallback below the loop. Absent in
   * dev/tests → no failover.
   */
  setFailoverSupport(provider: FailoverSupportProvider): void {
    this.failoverSupportProvider = provider
    logger.info({ component: 'Agent' }, 'Failover support provider set')
  }

  /**
   * Dedicated shell classifier. Read on each shell decision, so a credential
   * or Host setting change applies to the next call. Absent keeps the chat pair.
   */
  setShellClassifierProvider(provider: () => ShellClassifierCaller | null): void {
    this.shellClassifierProvider = provider
  }

  /**
   * #654 — inject the image-input capability resolver (built in `main.ts` over
   * the live model catalog). When set, every task port and the manual
   * `/compact` port check the capability of the exact (provider, model) they
   * are about to send before dispatching an image-bearing request. Absent →
   * images are rejected as unknown instead of being dropped silently.
   */
  setImageInputResolver(resolver: ImageInputResolver): void {
    this.imageInputResolver = resolver
    logger.info({ component: 'Agent' }, 'Image-input capability resolver set')
  }

  /**
   * R5 — wrap the manual `/compact` port with provider-failover, mirroring
   * `TaskExecutor.wrapFailoverPort`. Fallback entries get their own adapter with
   * the compact usage sink (session lifetime counters) + a per-pair counter.
   * Returns the primary unchanged when no policy / no fallbacks.
   */
  private wrapCompactFailover(
    primaryPort: LlmPortAdapter,
    primaryProvider: SingleTurnProvider,
    primaryModel: string,
    conv: Conversation
  ): LlmPort {
    const support = this.failoverSupportProvider?.()
    if (!support || support.policy.fallbacks.length === 0) return primaryPort
    const primaryProviderType = primaryProvider.getProviderType()
    return maybeWrapFailover({
      primaryPort,
      primaryPair: { provider: primaryProviderType, model: primaryModel },
      engine: support.engine,
      policy: support.policy,
      buildFallbackPort: index => {
        const entry = support.policy.fallbacks[index]
        // R5.7 — same-provider fallback respects the session model; cross-provider
        // serves the fixed entry model. #654: resolve the effective model BEFORE
        // building so SDK, token counter, usage event and image guard agree.
        const servedModel = entry.provider === primaryProviderType ? primaryModel : entry.model
        const provider = support.buildProvider({ ...entry, model: servedModel })
        if (!provider) return null
        const counter = createTokenCounter(provider, servedModel, {
          offline: appConfig.tokenizerOffline,
        })
        return new LlmPortAdapter(
          provider,
          servedModel,
          provider.getProviderType(),
          this.usageReporter,
          this.usageStaticContext,
          undefined,
          counter,
          usage => this.conversationManager.recordSessionUsage(conv, usage),
          this.imageInputResolver ?? undefined
        )
      },
    })
  }

  /**
   * Set the MCP manager.
   */
  setMcpManager(manager: McpManager): void {
    this.mcpManager = manager
    logger.info({ component: 'Agent' }, 'MCP manager set')
  }

  /**
   * Set the session processor for concurrent session-based dispatch.
   */
  setSessionProcessor(processor: SessionProcessor): void {
    this.sessionProcessor = processor
    logger.info({ component: 'Agent' }, 'Session processor set')
  }

  /**
   * Set the cron scheduler for scheduled task management.
   */
  setCronScheduler(scheduler: CronScheduler): void {
    this.cronScheduler = scheduler
    logger.info({ component: 'Agent' }, 'Cron scheduler set')
  }

  /**
   * Phase 7–8: Set the workspace service for persistent memory and personalization.
   */
  setWorkspaceProvider(provider: ScopedWorkspaceProvider): void {
    this.workspaceProvider = provider
    logger.info({ component: 'Agent' }, 'Workspace provider set')
  }

  setGfsWorkspaceProvider(provider: ScopedWorkspaceProvider | undefined): void {
    this.gfsWorkspaceProvider = provider
  }

  setGfsDownloadStore(store: GfsDownloadStore | undefined): void {
    this.gfsDownloadStore = store
  }

  setChannelAttachmentStore(store: ChannelAttachmentStore | undefined): void {
    this.channelAttachmentStore = store
  }

  setPendingTaskResults(store: ResultStore<PendingTaskEntry> | undefined): void {
    this.pendingTaskResults = store
  }

  /**
   * T1.5 — Inject the spillover storage so each TaskExecutor can persist
   * oversized tool outputs and register the `clerum__spillover_read` tool.
   * Optional; when omitted the agent behaves bit-identical to pre-T1.5.
   */
  setSpilloverStorage(storage: SpilloverStorage | undefined): void {
    this.spilloverStorage = storage
    logger.info({ configured: Boolean(storage) }, 'Spillover storage configured')
  }

  /**
   * T2.2 — Inject the process-wide PromptCache. Called from `main.ts` after
   * the conversation store + workspace service exist. The cache hooks
   * `conversationStore.onEvict` to drop entries when sessions leave the LRU.
   */
  setPromptCache(cache: PromptCache | undefined): void {
    this.promptCache = cache
    logger.info({ configured: Boolean(cache) }, 'Prompt cache configured')
  }

  /** The name is read on every turn, so a rename reaches the next one. */
  setAgentNameProvider(provider: () => string | undefined): void {
    this.agentNameProvider = provider
  }

  /**
   * T3.1 — Inject the session search backend. When set together with a
   * `sourceMessage`, each TaskExecutor registers `clerum__session_search`.
   * Optional; when omitted the tool is not exposed (no degraded mode — the
   * caller simply does not see it in the registry).
   */
  setSessionSearchService(service: SessionSearchService | undefined): void {
    this.sessionSearchService = service
    logger.info({ configured: Boolean(service) }, 'Session search configured')
  }

  setActionAuthorityCheckpoint(checkpoint: RuntimeActionCheckpoint): void {
    this.actionAuthorityCheckpoint = checkpoint
  }

  /**
   * Inject the ConfigStore snapshot getter so shell-tool subprocesses
   * see operator-managed env vars (per-Host CM/Secret + LLM key).
   */
  setDynamicEnvProvider(provider: () => Record<string, string>): void {
    this.dynamicEnvProvider = provider
    logger.info({ component: 'Agent' }, 'Dynamic env provider set')
  }

  /**
   * Inject the ConfigStore secret-entries getter so the output sanitizer
   * can redact ConfigStore-managed secret values from tool stdout.
   */
  setSecretEntriesProvider(provider: () => Array<{ name: string; value: string }>): void {
    this.secretEntriesProvider = provider
    logger.info({ component: 'Agent' }, 'Secret entries provider set')
  }

  /**
   * Inject the LLM usage reporter and the host's static attribution
   * context. Both must be set together; either being undefined disables
   * usage capture for this agent.
   */
  setUsageReporter(reporter: UsageReporter, staticContext: AdapterStaticContext): void {
    this.usageReporter = reporter
    this.usageStaticContext = staticContext
    logger.info({ component: 'Agent' }, 'Usage reporter set')
  }

  setGovernedRunReporter(reporter: GovernedRunReporter): void {
    this.governedRunReporter = reporter
  }

  setApprovalPromptHistoryClient(client: ApprovalPromptHistoryClient): void {
    this.approvalPromptHistoryClient = client
  }

  /**
   * P1 token budgets (§5.1) — inject the BudgetClient and a lazy getter for the
   * host attribution fields. `getHostContext` reads `currentHost` (a main.ts
   * global, NOT an AgentStateMachine member) at call time so Host CRD updates
   * are reflected. Only wired when `CLERUM_BUDGETS_ENABLED` is on.
   */
  setBudgetCheck(
    client: BudgetClient,
    getHostContext: () => {
      host_ref: string
      context_ref: string | null
      llm_secret_name: string | null
    } | null
  ): void {
    this.budgetClient = client
    this.getHostBudgetContext = getHostContext
    logger.info({ component: 'Agent' }, 'Budget check wired')
  }

  /**
   * P1 token budgets (§5.1) — one-shot pre-task budget check. Builds the
   * control-api request from the host context (host_ref/context_ref/
   * llm_secret_name), the active provider/model, and the per-task attribution
   * derived from the Task (source_kind/user_id/team_id/cron_job_id).
   *
   * No-op `{allowed:true}` (no network) when the budgets flag is off or the
   * client/host context is not wired. Delegates fail-open semantics to
   * `BudgetClient.check` — this method itself never throws on a transport error.
   */
  async checkTaskBudget(task: Task): Promise<BudgetVerdict> {
    if (!appConfig.budgetsEnabled || !this.budgetClient || !this.getHostBudgetContext) {
      return { allowed: true }
    }
    const hostCtx = this.getHostBudgetContext()
    if (!hostCtx || !this.llmProvider) {
      return { allowed: true }
    }
    const attribution = deriveBudgetAttribution(task)
    const verdict = await this.budgetClient.check({
      host_ref: hostCtx.host_ref,
      context_ref: hostCtx.context_ref,
      llm_secret_name: hostCtx.llm_secret_name,
      provider: this.llmProvider.getProviderType(),
      model: this.modelName,
      source_kind: attribution.source_kind,
      user_id: attribution.user_id,
      team_id: attribution.team_id,
      recipe_name: attribution.recipe_name,
      cron_job_id: attribution.cron_job_id,
      // P2b (§5.4) — stable correlation so control-api can attach any
      // danger-zone reservation to this task; `task.id` is stable for its life.
      task_ref: task.id,
    })
    // P2b (§5.4) — remember tasks that carry a reservation so the terminal
    // subscriber only issues a release for them. We key on reservationIds (not
    // `allowed`): control-api self-releases reservations when it denies, so a
    // denied verdict normally arrives with reservationIds=[] and is not tracked;
    // tracking on the field stays correct even if a stray reservation survives.
    if (verdict.reservationIds && verdict.reservationIds.length > 0) {
      // Store the SAME host_ref the check used so the early release replays it
      // verbatim (control-api binds the release to it and only drops matching
      // reservations); the value is the per-instance host identity.
      this.tasksWithBudgetReservation.set(task.id, hostCtx.host_ref)
    }
    return verdict
  }

  /**
   * P1 token budgets (§5.3) — deliver a budget-denied verdict to the user
   * through the SAME canonical failure path as any task error: responseCallback
   * (channel / sync-POST / polling) + queue.failTask → lifecycle 'failed' (SSE
   * terminal + queue 'task:failed' listener cleanup) + the agent 'task:failed'
   * activity event. `reason` is the machine reason from control-api; the user
   * sees the friendly message below.
   */
  handleBudgetDenied(task: Task, reason?: string): void {
    logger.warn({ taskId: task.id, reason: reason ?? 'budget_exceeded' }, 'Task denied by budget')
    this.handleTaskFailure(task, {
      code: 'BUDGET_EXCEEDED',
      message: "This period's consumption budget has been reached. Please try again later.",
      // Not retryable: the period spend will not have changed on an immediate
      // retry, so it would just be denied again until the budget resets.
      retryable: false,
      provider: this.llmProvider?.getProviderType() ?? 'unknown',
    })
  }

  /**
   * P2b token budgets (§5.4) — early reservation release.
   *
   * Subscribes to the SINGLE canonical terminal sink: every task — completed,
   * failed, cancelled, brake-tripped, or shutdown-drained — ends with a
   * `lifecycle.transition` to a terminal state (queue.completeTask → 'completed',
   * queue.failTask → 'failed', cancel/drain → 'cancelled'). Hooking the terminal
   * transition therefore covers ALL branches uniformly, including the
   * cancel-during-approval and brake paths that never reach the executor's
   * onComplete/onFail callbacks.
   *
   * For tasks that carried a danger-zone reservation, it tells control-api to
   * drop the reservation NOW instead of waiting for the TTL. Best-effort and
   * fire-and-forget: it is never awaited on the terminal path, so it cannot
   * delay the user's response, and `BudgetClient.release` is itself fail-open —
   * a lost release just lets the reservation expire by TTL (§0.2). No-op when
   * the budgets flag is off (the tracking map stays empty).
   */
  private subscribeBudgetReleaseOnTerminal(): void {
    this.lifecycle.on('transition', ev => {
      if (!isTerminal(ev.to)) return
      // Atomic check-and-remove: only release tasks we recorded a reservation
      // for, and only once even if a terminal transition somehow re-fires. The
      // stored value is the host_ref the check used, replayed on the release so
      // control-api's claim-binding + host-scoping matches the reservation.
      const hostRef = this.tasksWithBudgetReservation.get(ev.taskId)
      if (hostRef === undefined) return
      this.tasksWithBudgetReservation.delete(ev.taskId)
      if (!this.budgetClient) return
      // Fire-and-forget — NOT awaited. release() never throws (fail-open), but
      // guard defensively so a rejected promise never becomes an unhandled one.
      this.budgetClient.release({ task_ref: ev.taskId, host_ref: hostRef }).catch(() => undefined)
    })
  }

  /**
   * Phase 6: Set the approval configuration (from Host CRD or dev env).
   */
  /** Guardrails block from the Host CRD (spec §5). Absent = no guardrails = today. */
  setGuardrailsConfig(config: GuardrailsConfig | undefined): void {
    this.guardrailsConfig = config
    logger.info({ rules: config?.rules?.length ?? 0 }, 'Guardrails configured')
  }

  setApprovalConfig(
    config: ApprovalConfig | undefined,
    hostSpec: ApprovalConfig | undefined,
    hostLoaded: boolean
  ): void {
    this.approvalConfig = config
    this.approvalHostSpec = hostSpec
    this.approvalHostLoaded = hostLoaded
    logger.info({ defaultPolicy: config?.defaultPolicy || 'none' }, 'Approval policy configured')
    for (const warning of approvalModeConfigWarnings(hostSpec)) {
      logger.warn({ event: 'approval_config_invalid', field: warning.field }, warning.message)
    }
    if (approverPolicyIsInvalid(config)) {
      logger.warn(
        { event: 'approval_config_invalid', field: 'defaultPolicy' },
        'defaultPolicy is not cli_only, channel_users or designated_approvers; every messaging-channel session runs manual'
      )
    }
    this.sweepEffectiveApprovalModes()
  }

  /** Helper sub-agents switch from the Host CRD. Dev mode (no Host) keeps it off. */
  setSubAgentsConfig(config: SubAgentsConfig): void {
    this.subAgentsConfig = config
  }

  subAgentsSnapshot(): SubAgentsConfig {
    return this.subAgentsConfig
  }

  approvalSnapshot(): ApprovalConfigSnapshot {
    return {
      effective: this.approvalConfig,
      hostSpec: this.approvalHostSpec,
      hostLoaded: this.approvalHostLoaded,
    }
  }

  /**
   * A new config can lower the ceiling or a channel cap for every in-memory
   * session, including one that makes no tool call before the ceiling returns.
   * The cap carries the approver policy, so a `defaultPolicy` or `approvers`
   * change that no longer allows a session's owner lowers it here too.
   * `listByPrefix('')` is the same objects the executors hold.
   */
  private sweepEffectiveApprovalModes(): void {
    const snapshot = this.approvalSnapshot()
    for (const { conversation } of this.conversationManager.getStore().listByPrefix('')) {
      const ceiling = readModeCeiling(snapshot, conversation.channel_type ?? undefined)
      const requested = requestedApprovalMode(
        conversation.channel_type ?? undefined,
        conversation.approval_mode
      )
      const effective = effectiveApprovalMode(
        requested,
        ceiling,
        readChannelCap(snapshot, conversation.channel_type ?? undefined, conversation.user_id)
      )
      const synced = syncEffectiveMode(conversation, effective)
      if (!synced.changed) continue
      logger.info(
        {
          event: 'L2',
          session: approvalLogId(conversation.id),
          requestedMode: requested,
          previousEffectiveMode: synced.previous,
          effectiveApprovalMode: effective,
        },
        'Effective approval mode changed'
      )
    }
  }

  /**
   * P.3 IronClaw invariant #3: install a cold-start loader. T2.1 calls this
   * with the SqliteColdStartLoader; tests can inject a fake.
   */
  setColdStartLoader(loader: ColdStartLoader): void {
    this.coldStartLoader = loader
    logger.info({ component: 'Agent' }, 'Cold-start loader set')
  }

  private buildApprovalBinding(
    sourceMessage: Task['sourceMessage'] | undefined,
    sessionKey?: string
  ): ApprovalDecisionBinding {
    const parsed = sessionKey ? parseSessionKey(sessionKey) : null
    return {
      userId: sourceMessage?.sender ?? parsed?.userId,
      channelType: sourceMessage?.channelType ?? parsed?.channelType,
      channelId: sourceMessage?.channelId ?? parsed?.channelId,
      sessionKey,
    }
  }

  private validateApprovalDecisionBinding(
    binding: ApprovalDecisionBinding,
    userId: string,
    channelType?: string,
    channelId?: string
  ): string | null {
    if (binding.userId && binding.userId !== userId) {
      return 'Approval decision does not match the originating user'
    }
    // No route decision reaches this branch: rpc-proxy decisions carry channel
    // type rpc and the Host ref, and the approve and deny routes refuse any
    // other caller that names no channel type or names rpc. Only a direct
    // in-process call with no channel is checked on the user id alone.
    if (channelType === undefined && channelId === undefined) {
      return null
    }
    if (binding.channelType && binding.channelType !== channelType) {
      return 'Approval decision does not match the originating channel type'
    }
    if (binding.channelId && binding.channelId !== channelId) {
      return 'Approval decision does not match the originating channel'
    }
    return null
  }

  private makeApprovalTimeout(
    requestId: string,
    expiresAt: number | undefined,
    now: number
  ): ReturnType<typeof setTimeout> | undefined {
    if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
      return setTimeout(
        () => {
          this.handleApprovalTimeout(requestId)
        },
        Math.max(0, expiresAt - now)
      )
    }
    if (this.config.approvalTimeout > 0) {
      return setTimeout(() => {
        this.handleApprovalTimeout(requestId)
      }, this.config.approvalTimeout)
    }
    return undefined
  }

  /**
   * T2.1: inject a custom `ConversationStore` (typically the SQLite-backed
   * implementation built by `createConversationStore`). Must be called BEFORE
   * `agent.bootstrap()` so the cold-start loader sees the durable store.
   * Default is the in-memory store created in the ConversationManager
   * constructor.
   */
  setConversationStore(store: ConversationStore): void {
    this.conversationManager.setStore(store)
    logger.info({ component: 'Agent' }, 'Conversation store set')
  }

  /**
   * P.3 IronClaw invariant #3: rehydrate `pending_approvals` from durable
   * storage before any new messages are processed. Idempotent and safe to
   * skip when the loader is the NoOp default (the case during P.3).
   *
   * MUST be awaited in main.ts before `start()` once T2.1 wires the real
   * SqliteColdStartLoader, otherwise a user retry could race the rehydration
   * and create duplicate approvals.
   */
  async bootstrap(): Promise<void> {
    const now = Date.now()

    // D.2 PHASE 1 — reap sessions stuck in 'processing' (their reporter died
    // with the previous pod) BEFORE accepting traffic. Idempotent; runs before
    // approval rehydration so a session left in processing+pending isn't both
    // reaped and rehydrated (disjoint sets: reap touches state='processing',
    // approvals touch state='awaiting_approval'). Order is for clean logs.
    if (typeof this.coldStartLoader.reapProcessingSessions === 'function') {
      try {
        const reaped = await this.coldStartLoader.reapProcessingSessions(now)
        if (reaped.length > 0) {
          logger.info({ count: reaped.length }, 'Processing sessions reaped on boot')
        }
      } catch (err) {
        // A reap failure must not block boot; pending approvals still rehydrate.
        logger.error({ err: err }, 'Processing reaper failed on boot:')
      }
    }

    if (typeof this.coldStartLoader.reapExpiredAwaitingApprovalSessions === 'function') {
      const reaped = await this.coldStartLoader.reapExpiredAwaitingApprovalSessions(now)
      if (reaped.length > 0) {
        logger.info({ count: reaped.length }, 'Expired approvals reaped on boot')
      }
    }

    // PHASE 2 — reconstruct live executors before SessionProcessor accepts work.
    const rehydrated = await this.coldStartLoader.loadPendingApprovals(now)
    for (const entry of rehydrated) {
      if (!entry.session_key) throw new Error('rehydrated approval is missing its session key')
      // The persisted message has no inline file bytes (ResumeSourceMessage).
      // Task carries the wider incoming type; the readers of file attachments
      // check `dataBase64` at runtime (attachmentRead.ts) instead of assuming it.
      const sourceMessage = entry.source_message as
        | (Task['sourceMessage'] & { linkedUserId?: string })
        | undefined
      // The persisted `linkedUserId` becomes the server-owned
      // `admittedLinkedUserId` on the task and its message (X111).
      const persistedLinkedUserId =
        typeof sourceMessage?.linkedUserId === 'string' &&
        sourceMessage.linkedUserId.trim().length > 0
          ? sourceMessage.linkedUserId.trim()
          : undefined

      const task: Task = {
        id: entry.task_id,
        source: 'channel',
        sourceMessage:
          sourceMessage && persistedLinkedUserId
            ? { ...sourceMessage, admittedLinkedUserId: persistedLinkedUserId }
            : sourceMessage,
        ...(persistedLinkedUserId ? { admittedLinkedUserId: persistedLinkedUserId } : {}),
        traceContext: entry.approval.traceContext ?? null,
        priority: 'normal',
        status: 'waiting_approval',
        conversationHistory: [],
        createdAt: new Date(now),
      }
      const executor = this.createTaskExecutor(task)
      await executor.rehydrateWaitingApproval(entry.session_key, entry.approval)
      this.activeExecutors.set(task.id, executor)
      this.approvalMap.set(entry.request_id, {
        taskId: task.id,
        registeredAt: new Date(now),
        expiresAt: entry.expiresAt,
        timerId: this.makeApprovalTimeout(entry.request_id, entry.expiresAt, now),
        binding: this.buildApprovalBinding(sourceMessage, entry.session_key),
      })
    }
    if (rehydrated.length > 0)
      logger.info({ count: rehydrated.length }, 'Pending approval executors rehydrated')
  }

  /**
   * Phase 6: Public accessor for the conversation manager.
   */
  getConversationManager(): ConversationManager {
    return this.conversationManager
  }

  /**
   * Gap 3 resolution: Public accessor for the core SimpleEventEmitter.
   *
   * This emitter carries ALL 12 AgentEventType events through the typed
   * SimpleEventEmitter (core layer), bridging agent-level events that
   * previously only flowed through the Node.js EventEmitter.
   */
  getCoreEvents(): SimpleEventEmitter {
    return this.coreEvents
  }

  /** The broker that queues and decides helper approval cards on Desktop turns. */
  getHelperApprovalBroker(): HelperApprovalBroker {
    return this.helperApprovalBroker
  }

  /**
   * T1.1 — operator-triggered compaction (`POST /v1/runtime/compact`).
   *
   * The endpoint reaches the agent through this method; it constructs a
   * one-shot `PressureContextManager` using the same deps that
   * `TaskExecutor.buildLoopConfig` wires for in-loop compaction, runs
   * `manage()` with `forceTier: 'summarize'`, and emits the same
   * `context:compacted` event the in-loop path emits (P1-002 unified bus).
   *
   * Pre-flight:
   *  - 404 when the session does not exist.
   *  - 409 when `pending_approval !== undefined` (IronClaw invariant #1).
   *  - 409 when an executor is actively driving this session (it owns the
   *    snapshot — racing a manual compaction would cause a torn write).
   *
   * `_previousSummary` does NOT persist across calls in T1.1: every endpoint
   * invocation builds a fresh manager. T2.1 (SQLite store) is what makes
   * delta-patch survive cross-call (§18.4 of the plan). Today's
   * compactSession() always produces a full re-summary.
   */
  async compactSession(opts: {
    sessionKey: string
    focus?: string
    useMainLlm?: boolean
  }): Promise<
    | { kind: 'ok'; before: number; after: number; focus: string | null }
    | { kind: 'not_found' }
    | { kind: 'pending_approval' }
    | { kind: 'session_busy' }
    | { kind: 'error'; message: string }
  > {
    const conv = this.conversationManager.getSessionByKey(opts.sessionKey)
    if (!conv) {
      return { kind: 'not_found' }
    }
    if (conv.pending_approval !== undefined) {
      return { kind: 'pending_approval' }
    }
    // Refuse if any active executor owns this session — the executor's
    // PressureContextManager is the source of truth while it's running.
    for (const exec of this.activeExecutors.values()) {
      if (exec.sessionKey === opts.sessionKey) {
        return { kind: 'session_busy' }
      }
    }
    // Refuse if another operator-triggered compaction is already in flight
    // for this session. Without this, two overlapping `POST /v1/runtime/compact`
    // calls would both pass the executor check, then race on
    // `conv.compactionState` and on the daily-log append across the LLM await.
    if (this.compactionsInFlight.has(opts.sessionKey)) {
      return { kind: 'session_busy' }
    }

    if (!this.llmProvider) {
      return { kind: 'error', message: 'LLM provider not initialized' }
    }

    this.compactionsInFlight.add(opts.sessionKey)
    try {
      // R2 — resolve the effective provider+model (and context window) for THIS
      // session so the manual /compact adapter spends tokens under, and reports
      // usage for, the session's selected model — not the process-wide default.
      let compactProvider = this.llmProvider
      let compactModel = this.modelName
      let compactContextWindow: number | undefined
      if (this.taskModelResolver) {
        const resolved = this.taskModelResolver(conv.modelSelections)
        if (resolved) {
          compactProvider = resolved.provider
          compactModel = resolved.model
          compactContextWindow = resolved.contextWindowTokens
        }
      }
      const tokenCounter = createTokenCounter(compactProvider, compactModel, {
        offline: appConfig.tokenizerOffline,
      })
      const llmPort = new LlmPortAdapter(
        compactProvider,
        compactModel,
        compactProvider.getProviderType(),
        this.usageReporter,
        this.usageStaticContext,
        undefined,
        tokenCounter,
        // Operator-triggered /compact still spends LLM tokens on this session —
        // count them toward the session's lifetime totals (crit #2).
        usage => this.conversationManager.recordSessionUsage(conv, usage),
        // #654 — the compaction summary is a real provider attempt: an image in
        // the message history must be checked against this pair's capability
        // instead of being dropped by a serializer that cannot carry it.
        this.imageInputResolver ?? undefined
      )
      // R5 — apply provider-failover to the manual /compact port too, so an
      // eligible provider error during compaction switches to a fallback and the
      // summary call meters the pair really served (adapter-per-attempt).
      const compactPort = this.wrapCompactFailover(llmPort, compactProvider, compactModel, conv)
      const manager = new PressureContextManager(
        resolveContextWindow(
          compactProvider.getProviderType(),
          compactContextWindow,
          appConfig.contextMaxTokens
        ).contextWindowTokens,
        this.workspaceProvider?.forSessionKey(opts.sessionKey),
        compactPort,
        tokenCounter,
        {
          dryRun: appConfig.tokenizerDryrun,
          structuredSummaryEnabled: appConfig.compactionStructuredSummary,
          events: this.coreEvents,
        }
      )

      const messagesBefore = this.conversationManager.buildMessageHistory(conv)
      const messagesAfter = await manager.manage(messagesBefore, conv, {
        focus: opts.focus,
        forceTier: 'summarize',
        useMainLlm: opts.useMainLlm,
      })

      // P1-002 — unified `context:compacted` event so T2.2 (prompt cache
      // invalidation) doesn't need to distinguish manual vs. in-loop
      // compactions. The in-loop emitter lives in `toolUseLoop.ts:103,298`.
      this.coreEvents.emit({
        type: 'context:compacted',
        data: {
          conversationId: conv.id,
          sessionKey: opts.sessionKey,
          triggeredBy: 'operator',
          focus: opts.focus ?? null,
          before: messagesBefore.length,
          after: messagesAfter.length,
        },
        timestamp: new Date(),
      })

      return {
        kind: 'ok',
        before: messagesBefore.length,
        after: messagesAfter.length,
        focus: opts.focus ?? null,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error({ err: err }, 'compactSession failed:')
      return { kind: 'error', message }
    } finally {
      this.compactionsInFlight.delete(opts.sessionKey)
    }
  }

  /**
   * The open helper card of the turn running on this session, as the parent's
   * progress stream last carried it, or undefined when none is open.
   */
  openHelperCardForSession(sessionKey: string): SuspendedCardPayload | undefined {
    for (const [taskId, executor] of this.activeExecutors) {
      if (executor.sessionKey !== sessionKey) continue
      const card = this.helperApprovalBroker.openCard(taskId)
      if (card) return card
    }
    return undefined
  }

  /**
   * The open helper card of this running task, as its progress stream last
   * carried it, with the user the parent's own card would name (the turn's
   * sender), or undefined when none is open. Nothing is stored for it: a
   * task-result poll, and a synchronous message whose first card it is, read
   * it here.
   */
  openHelperCardForTask(
    taskId: string
  ): { card: SuspendedCardPayload; userId: string } | undefined {
    const executor = this.activeExecutors.get(taskId)
    if (!executor) return undefined
    const card = this.helperApprovalBroker.openCard(taskId)
    if (!card) return undefined
    return { card, userId: executor.sourceTask.sourceMessage?.sender || 'anonymous' }
  }

  /**
   * Phase 6: Get pending approvals for the /status endpoint.
   * Collects from all active executors in waiting_approval state, and every
   * visible helper card, whose parent keeps processing while the card is open.
   */
  getPendingApprovals(): PendingApprovalInfo[] {
    const approvals: PendingApprovalInfo[] = []
    for (const executor of this.activeExecutors.values()) {
      if (executor.executorState === 'waiting_approval' && executor.pendingApproval) {
        const msg = executor.sourceTask.sourceMessage
        const entry = this.approvalMap.get(executor.pendingApproval.request_id)
        const approval = executor.pendingApproval
        approvals.push({
          requestId: approval.request_id,
          userId: msg?.sender || 'anonymous',
          toolName: approval.tool_name,
          parameters: approval.parameters,
          description: approval.description,
          since: entry?.registeredAt?.toISOString() ?? new Date().toISOString(),
          // U5 connect discriminator and the grant eligibility, from the one
          // projection every view uses (pendingApprovalView).
          ...pendingApprovalWireFields(approval),
        })
      }
    }
    for (const { parentTaskId, approval } of this.helperApprovalBroker.visibleCards()) {
      const entry = this.approvalMap.get(approval.request_id)
      if (entry?.kind !== 'helper') continue
      const msg = this.activeExecutors.get(parentTaskId)?.sourceTask.sourceMessage
      approvals.push({
        requestId: approval.request_id,
        userId: msg?.sender || 'anonymous',
        toolName: approval.tool_name,
        parameters: approval.parameters,
        description: approval.description,
        since: entry.registeredAt.toISOString(),
        ...(approval.reason ? { reason: approval.reason } : {}),
        // A helper card stores no grant and shows no shell grant buttons.
        alwaysApproveAllowed: false,
      })
    }
    return approvals
  }

  /**
   * Register an approval request with timeout timer.
   * Called from TaskExecutor's onApprovalNeeded callback.
   */
  private registerApproval(
    requestId: string,
    taskId: string,
    task: Task,
    approval: PendingApproval
  ): void {
    const now = Date.now()
    const expiresAt =
      this.config.approvalTimeout > 0 ? now + this.config.approvalTimeout : undefined
    const timerId = this.makeApprovalTimeout(requestId, expiresAt, now)

    this.approvalMap.set(requestId, {
      taskId,
      timerId,
      registeredAt: new Date(now),
      expiresAt,
      binding: this.buildApprovalBinding(task.sourceMessage),
    })
    this.enqueueTaskTrace(
      task,
      'approval',
      `task:${taskId}:approval:${requestId}:requested`,
      approvalTracePayload('requested', approval),
      requestId
    )
    this.captureApprovalPrompt(task, approval)

    // Build notification and emit event
    const msg = task.sourceMessage
    const userId = msg?.sender || 'anonymous'
    const notificationMsg = this.buildApprovalNotification(
      approval,
      userId,
      msg?.channelType,
      approvalPromptAddressing(msg)
    )
    logger.info({ toolName: approval.tool_name }, 'Tool requires approval')
    this.emitEvent('tool:approval_needed', {
      taskId,
      toolName: approval.tool_name,
      requestId: approval.request_id,
      userId,
      notification: notificationMsg,
      // U5 — carry the connect discriminator and the grant eligibility down the
      // polling chain (messageHandler → pendingTaskResults → handleTaskResult),
      // from the same projection as the SSE `suspended` event.
      ...pendingApprovalWireFields(approval),
    })
  }

  /**
   * Captures an approval card's prompt into prompt history under its request
   * id, for a task whose run has a session and a Host ref. `capture` resolves
   * with its outcome and never rejects.
   */
  private captureApprovalPrompt(task: Task, approval: PendingApproval): void {
    const trace = task.traceContext
    const hostRef = this.usageStaticContext?.host_ref
    if (!trace?.sessionId || !hostRef) return
    void this.approvalPromptHistoryClient?.capture(
      {
        approvalRequestId: approval.request_id,
        runId: trace.runId,
        hostRef,
        sessionId: trace.sessionId,
        origin: trace.origin,
        prompt: approval.description,
      },
      this.secretEntriesProvider?.().map(entry => entry.value) ?? []
    )
  }

  /**
   * Handle approval timeout: auto-deny the executor and clean up.
   */
  private handleApprovalTimeout(requestId: string): void {
    const entry = this.approvalMap.get(requestId)
    if (!entry) return
    if (entry.kind === 'helper') {
      // The helper gets the expiry; the parent task keeps processing.
      this.helperApprovalBroker.expire(requestId)
      return
    }

    const executor = this.activeExecutors.get(entry.taskId)
    if (!executor || executor.executorState !== 'waiting_approval') return

    logger.warn({ requestId }, 'Approval timed out; denying')

    // Clean up coordinator state FIRST so transition subscribers always observe
    // consistent state (PR-193 review #2). EventEmitter.emit() is synchronous;
    // current subscribers filter ev.to !== 'cancelled' and early-exit, but a
    // future subscriber reading approvalMap/activeExecutors on a non-cancel
    // terminal would see stale entries.
    this.approvalMap.delete(requestId)
    this.activeExecutors.delete(entry.taskId)
    this.releaseSessionForTask(executor.sourceTask, executor.sessionKey)

    // Now fire the lifecycle transition. Subscribers see clean coordinator state.
    // Distinguishes timeout-triggered denial from user-triggered denial in the
    // audit trail (PR-186 review M6). Subsequent transitions from executor.deny()'s
    // downstream queue.completeTask become AlreadyTerminal no-ops.
    this.lifecycle.transition(entry.taskId, 'completed', 'approval_timeout')

    // deny() propagates denialMessage via responseCallback. Downstream
    // queue.completeTask → lifecycle.transition('completed', 'natural') is
    // AlreadyTerminal no-op. onComplete's activeExecutors.delete is a no-op
    // (already deleted above).
    //
    // T2.1: deny() is now async (sync write-through to delete pending_approval
    // before the channel notification fires). Fire-and-forget here so the
    // timeout handler returns promptly; errors are logged. Wrap in
    // Promise.resolve so legacy synchronous test doubles (which return void)
    // still flow through the same path.
    Promise.resolve(executor.deny({ record: false })).catch(err => {
      logger.error({ err: err }, `executor.deny() raised after timeout:`)
    })
  }

  /**
   * Issue #1640 (X11, R74/R80/R82/R85/R88): scoped reconciliation when a
   * provider identity is unlinked (404 -> workspace/target-wide), is refused
   * access (403 -> channel-scoped, also when an administrator excluded the
   * person from every channel), or relinks to a new linkedUserId.
   *
   * Strict non-dispatching order (the steps keep their earlier numbers; the
   * per-target step is step 4):
   * 1. Purge matching queued tasks in SessionProcessor and non-active TaskLifecycle
   *    records BEFORE unwinding active work (so releasing an active session
   *    cannot dispatch a stale User A queued task).
   * 2. Purge matching entries in `pendingTaskResults` (all statuses).
   * 4. Synchronously select the matching `processing` executors and the matching
   *    `waiting_approval` executors that still hold an `approvalMap` entry; mark
   *    each cancelled and aborted, and retire each waiting target's approval
   *    entries. Then, per target, await a bounded unwind (processing targets
   *    only) and commit `endObsoleteApprovalSession` BEFORE releasing the
   *    session key.
   */
  async reconcileChannelIdentity(filter: ChannelReconcileFilter): Promise<void> {
    const endReason: 'identity_revoked' | 'identity_changed' =
      filter.liveLinkedUserId === null ? 'identity_revoked' : 'identity_changed'

    // Step 1: Purge matching queued tasks from SessionProcessor first (no dispatch).
    if (this.sessionProcessor?.purgeMatchingTasks) {
      const purgedTasks = this.sessionProcessor.purgeMatchingTasks(task => {
        const msg = task.sourceMessage
        if (!msg) return false
        const identity = allowlistProviderIdentity(msg.providerIdentity)
        return matchesChannelReconcileTarget(
          {
            medium: identity?.medium ?? msg.channelType,
            providerUserId: identity?.providerUserId ?? msg.sender,
            linkedUserId: task.admittedLinkedUserId ?? msg.admittedLinkedUserId,
            workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
            providerChannelId: identity?.providerChannelId ?? msg.channelId,
            communicationChannelRef: communicationChannelRefForIdentity(identity),
          },
          filter
        )
      })
      for (const task of purgedTasks) {
        this.lifecycle.transition(task.id, 'cancelled', endReason)
        this.lifecycle.purgeRecord(task.id)
        this.queue.purgeTask(task.id)
        this.pendingTaskResults?.delete(task.id)
      }
    }

    // Purge matching pending/terminal lifecycle records (active processing /
    // waiting_approval records are unwound in step 4).
    const purgedLifecycle = this.lifecycle.purgeMatchingRecords(
      record =>
        record.status !== 'processing' &&
        record.status !== 'waiting_approval' &&
        matchesChannelReconcileTarget(
          {
            medium: record.providerIdentity?.medium ?? record.submittedChannelType,
            providerUserId: record.providerIdentity?.providerUserId ?? record.submittedBy,
            linkedUserId: record.linkedUserId,
            workspaceOrTargetKey: record.workspaceOrTargetKey,
            providerChannelId: record.providerChannelId ?? record.submittedChannelId,
            communicationChannelRef: communicationChannelRefForIdentity(record.providerIdentity),
          },
          filter
        ),
      endReason
    )
    for (const record of purgedLifecycle) {
      this.queue.purgeTask(record.id)
      this.pendingTaskResults?.delete(record.id)
    }

    // Step 2: Purge matching entries in pendingTaskResults across all statuses.
    if (this.pendingTaskResults) {
      for (const [taskId, entry] of this.pendingTaskResults.entries()) {
        if (
          matchesChannelReconcileTarget(
            {
              medium: entry.providerIdentity?.medium ?? entry.source.channelType,
              providerUserId: entry.providerIdentity?.providerUserId ?? entry.source.sender,
              linkedUserId: entry.linkedUserId,
              workspaceOrTargetKey: entry.workspaceOrTargetKey,
              providerChannelId: entry.providerChannelId ?? entry.source.channelId,
              communicationChannelRef: communicationChannelRefForIdentity(entry.providerIdentity),
            },
            filter
          )
        ) {
          this.pendingTaskResults.delete(taskId)
        }
      }
    }

    // Step 4: select every target synchronously, with no await, so no decision,
    // approval timeout or overlapping reconcile acts on a target between its
    // selection and its retirement. A processing target stays in
    // `activeExecutors` until its `run()` unwinds below. A waiting target is
    // retired here: its approval timers and `approvalMap` entries are cleared
    // and it leaves `activeExecutors`, so a decision on it misses the lookup and
    // an overlapping reconcile does not select it again. A waiting executor
    // whose entry a decision has already consumed (a denial in flight) is not a
    // target: that decision owns it. The references are retained so the loop
    // below still ends the SQLite session and drops the caches.
    const targets = new Map<
      string,
      {
        executor: TaskExecutor
        sessionKey: string
        obsoleteSessionId: string | undefined
        suspended: boolean
      }
    >()
    for (const [taskId, executor] of Array.from(this.activeExecutors.entries())) {
      const state = executor.executorState
      if (state !== 'processing' && state !== 'waiting_approval') continue
      if (!matchesChannelReconcileTarget(executor.identityScope, filter)) continue
      const suspended = state === 'waiting_approval'
      if (
        suspended &&
        !Array.from(this.approvalMap.values()).some(entry => entry.taskId === taskId)
      ) {
        continue
      }
      const sessionKey =
        executor.sessionKey ?? resolveCanonicalSessionKey(executor.sourceTask.sourceMessage)
      const obsoleteSessionId =
        executor.conversationId ?? this.conversationManager.getSessionByKey(sessionKey)?.id
      this.lifecycle.transition(taskId, 'cancelled', endReason)
      if (suspended) {
        for (const [reqId, approvalEntry] of Array.from(this.approvalMap.entries())) {
          if (approvalEntry.taskId !== taskId) continue
          if (approvalEntry.timerId) clearTimeout(approvalEntry.timerId)
          this.approvalMap.delete(reqId)
        }
        this.activeExecutors.delete(taskId)
      }
      executor.abortForIdentity(endReason)
      targets.set(taskId, { executor, sessionKey, obsoleteSessionId, suspended })
    }

    // Step 4, per target: await a bounded unwind of a processing target (a suspended
    // target's `run()` has already returned), commit `endObsoleteApprovalSession`
    // for the aborted session BEFORE releasing `suspendedSessions`, and never end
    // a newer session under the same key.
    for (const [taskId, target] of targets.entries()) {
      const { executor, sessionKey, suspended } = target
      const obsoleteSessionId =
        target.obsoleteSessionId ??
        executor.conversationId ??
        this.conversationManager.getSessionByKey(sessionKey)?.id
      if (!suspended) {
        await Promise.race([
          executor.waitForCompletion(),
          new Promise<void>(resolve => setTimeout(resolve, 5_000)),
        ])
      }
      for (const [reqId, approvalEntry] of Array.from(this.approvalMap.entries())) {
        if (approvalEntry.taskId !== taskId) continue
        if (approvalEntry.timerId) clearTimeout(approvalEntry.timerId)
        this.approvalMap.delete(reqId)
      }
      this.activeExecutors.delete(taskId)
      this.pendingTaskResults?.delete(taskId)
      this.lifecycle.purgeRecord(taskId)
      this.queue.purgeTask(taskId)
      this.promptCache?.drop(sessionKey)
      const store = this.conversationManager.getStore()
      if (obsoleteSessionId) {
        await store.endObsoleteApprovalSession({
          sessionKey,
          sessionId: obsoleteSessionId,
          endReason,
        })
      } else if (filter.liveLinkedUserId === null) {
        // Revocation only: an `identity_changed` reconcile with no session id
        // ends nothing, because the session is keyed by sender and
        // CommunicationChannel, not by linked user (an owner decision).
        await store.endObsoleteApprovalSession({
          sessionKey,
          endReason,
        })
      }
      this.releaseSessionForTask(executor.sourceTask, executor.sessionKey)
    }
  }

  /**
   * Phase 6: Handle an approval decision.
   * Looks up by requestId -> approvalMap -> activeExecutors.
   */
  async handleApproval(
    userId: string,
    requestId: string,
    alwaysApprove: boolean,
    channelType?: string,
    channelId?: string,
    shellAction?: ShellAction
  ): Promise<{ success: boolean; error?: string; code?: 'approval_not_pending' }> {
    const entry = this.approvalMap.get(requestId)
    if (!entry) {
      return {
        success: false,
        error: `No pending approval for request ${requestId}`,
        code: 'approval_not_pending',
      }
    }
    if (entry.kind === 'helper') {
      const refused = this.refuseHelperDecision(requestId, entry, userId, channelType, channelId)
      if (refused) return refused
      // A helper card allows this call once. `alwaysApprove` and `shellAction`
      // store no grant, and the parent is not resumed.
      const decided = await this.helperApprovalBroker.decide(requestId, 'allow', userId)
      if (decided.ok) return { success: true }
      return {
        success: false,
        error: `No pending approval for request ${requestId}`,
        code: 'approval_not_pending',
      }
    }

    const executor = this.activeExecutors.get(entry.taskId)
    if (!executor || executor.executorState !== 'waiting_approval') {
      this.approvalMap.delete(requestId)
      return {
        success: false,
        error: 'Task is no longer awaiting approval',
        code: 'approval_not_pending',
      }
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.handleApprovalTimeout(requestId)
      return {
        success: false,
        error: 'Approval request has expired',
        code: 'approval_not_pending',
      }
    }
    const bindingError = this.validateApprovalDecisionBinding(
      entry.binding,
      userId,
      channelType,
      channelId
    )
    if (bindingError) {
      return { success: false, error: bindingError }
    }

    // Clear timeout
    if (entry.timerId) clearTimeout(entry.timerId)
    this.approvalMap.delete(requestId)

    // Emit approval granted event via emitEvent so it reaches BOTH the Node
    // EventEmitter (where messageHandler.onApprovalConsumed subscribes to
    // clear pendingTaskResults) AND coreEvents (where eventWiring subscribes
    // to publish activity). Direct coreEvents.emit bypassed the Node EE, so
    // PR #291's cache-clear listener never fired in production.
    const pendingApproval = executor.pendingApproval
    const toolName = pendingApproval?.tool_name || 'unknown'
    this.enqueueTaskTrace(
      executor.sourceTask,
      'approval',
      `task:${entry.taskId}:approval:${requestId}:approved`,
      {
        status: 'approved',
        tool_name: toolName,
        ...(pendingApproval?.tool_kind ? { tool_kind: pendingApproval.tool_kind } : {}),
        ...(pendingApproval?.tool_source_ref
          ? { tool_source_ref: pendingApproval.tool_source_ref }
          : {}),
      },
      requestId
    )
    this.emitEvent('tool:approval_granted', {
      toolName,
      requestId,
      userId,
      alwaysApprove,
      taskId: entry.taskId,
    })

    // Resume execution (fire and forget).
    // Session release happens in onComplete/onFail callbacks. A user cancel or
    // an identity abort unwinds the resume without calling either, so the
    // `.finally` below releases the session then.
    // The effective mode is the live answer-time value, not the mode that
    // opened the card: a ceiling, switch or approver-policy change made while
    // the card waited applies. rpc is the desktop surface; every other channel
    // uses the channel descriptor flag.
    const conversation = executor.sessionKey
      ? this.conversationManager.getSessionByKey(executor.sessionKey)
      : undefined
    const live = this.approvalSnapshot()
    const effectiveMode = effectiveApprovalMode(
      requestedApprovalMode(conversation?.channel_type, conversation?.approval_mode),
      readModeCeiling(live, conversation?.channel_type),
      readChannelCap(live, conversation?.channel_type, conversation?.user_id)
    )
    executor
      .resumeAfterApproval(alwaysApprove, userId, {
        ...(shellAction ? { shellAction } : {}),
        effectiveMode,
        surface: channelType === 'rpc' ? 'desktop' : 'channel',
      })
      .catch(err => {
        logger.error({ err: err }, `Resume after approval failed:`)
      })
      .finally(() => {
        if (
          executor.executorState !== 'waiting_approval' &&
          this.activeExecutors.get(entry.taskId) === executor
        ) {
          this.activeExecutors.delete(entry.taskId)
          this.releaseSessionForTask(executor.sourceTask, executor.sessionKey)
        }
      })

    return { success: true }
  }

  /**
   * Phase 6: Handle a denial decision.
   * Looks up by requestId -> approvalMap -> activeExecutors.
   */
  async handleDenial(
    userId: string,
    requestId: string,
    channelType?: string,
    channelId?: string
  ): Promise<{
    success: boolean
    error?: string
    code?: 'denial_not_saved' | 'approval_not_pending'
  }> {
    const entry = this.approvalMap.get(requestId)
    if (!entry) {
      return {
        success: false,
        error: `No pending approval for request ${requestId}`,
        code: 'approval_not_pending',
      }
    }
    if (entry.kind === 'helper') {
      const refused = this.refuseHelperDecision(requestId, entry, userId, channelType, channelId)
      if (refused) return refused
      // The helper's deny effects are applied before this awaits their save.
      // The parent task keeps processing, so `deny()` is not called.
      const decided = await this.helperApprovalBroker.decide(requestId, 'deny', userId)
      if (decided.ok) return { success: true }
      if (decided.code === 'denial_not_saved') return denialNotSavedResult()
      return {
        success: false,
        error: `No pending approval for request ${requestId}`,
        code: 'approval_not_pending',
      }
    }

    const executor = this.activeExecutors.get(entry.taskId)
    if (!executor || executor.executorState !== 'waiting_approval') {
      this.approvalMap.delete(requestId)
      return {
        success: false,
        error: 'Task is no longer awaiting approval',
        code: 'approval_not_pending',
      }
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.handleApprovalTimeout(requestId)
      return {
        success: false,
        error: 'Approval request has expired',
        code: 'approval_not_pending',
      }
    }
    const bindingError = this.validateApprovalDecisionBinding(
      entry.binding,
      userId,
      channelType,
      channelId
    )
    if (bindingError) {
      return { success: false, error: bindingError }
    }

    // Clear timeout
    if (entry.timerId) clearTimeout(entry.timerId)
    this.approvalMap.delete(requestId)

    const pendingApproval = executor.pendingApproval
    const toolName = pendingApproval?.tool_name || 'unknown'
    this.enqueueTaskTrace(
      executor.sourceTask,
      'approval',
      `task:${entry.taskId}:approval:${requestId}:denied`,
      {
        status: 'denied',
        tool_name: toolName,
        ...(pendingApproval?.tool_kind ? { tool_kind: pendingApproval.tool_kind } : {}),
        ...(pendingApproval?.tool_source_ref
          ? { tool_source_ref: pendingApproval.tool_source_ref }
          : {}),
      },
      requestId
    )
    this.emitEvent('tool:approval_denied', {
      toolName,
      requestId,
      userId,
      taskId: entry.taskId,
    })

    // T2.1: deny() is now async. We await so a success only returns once the
    // denial and the consumed pending_approval row are durable (IronClaw
    // write-through). If that write fails, the store still consumes the row
    // when it can, and this returns `denial_not_saved`. Promise.resolve()
    // wraps legacy synchronous test doubles.
    let saved = true
    try {
      await Promise.resolve(executor.deny({ userId }))
    } catch (err) {
      // The executor still cancels the call and completes the task; only the
      // durable record is missing, so never acknowledge it as a saved denial.
      saved = false
      logger.error({ err: err, requestId, taskId: entry.taskId }, `executor.deny() failed:`)
    }
    this.activeExecutors.delete(entry.taskId)
    this.releaseSessionForTask(executor.sourceTask, executor.sessionKey)

    if (!saved) {
      // The call is cancelled and the request consumed.
      return denialNotSavedResult()
    }
    return { success: true }
  }

  /**
   * The checks a decision on a helper card must pass, in the ordinary order
   * minus the `waiting_approval` test (the parent keeps processing while the
   * card is open): the expiry, then the binding. A helper card also needs the
   * decision to name channel type `rpc` and a channel id, because the binding
   * check accepts a decision that names no channel. An expired card settles as
   * an expiry; any other refusal leaves the entry and its timer as they were.
   */
  private refuseHelperDecision(
    requestId: string,
    entry: ApprovalMapEntry,
    userId: string,
    channelType: string | undefined,
    channelId: string | undefined
  ): { success: false; error: string; code?: 'approval_not_pending' } | null {
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.handleApprovalTimeout(requestId)
      return {
        success: false,
        error: 'Approval request has expired',
        code: 'approval_not_pending',
      }
    }
    const bindingError = this.validateApprovalDecisionBinding(
      entry.binding,
      userId,
      channelType,
      channelId
    )
    if (bindingError) return { success: false, error: bindingError }
    if (channelType !== 'rpc') {
      return {
        success: false,
        error: 'Approval decision does not match the originating channel type',
      }
    }
    if (typeof channelId !== 'string' || channelId.length === 0) {
      return { success: false, error: 'Approval decision does not match the originating channel' }
    }
    return null
  }

  /**
   * Start the agent (begin processing tasks).
   */
  start(): void {
    if (this.isRunning) {
      logger.info({ component: 'Agent' }, 'Already running')
      return
    }

    logger.info({ component: 'Agent' }, 'Starting agent')
    this.isRunning = true
    // B5 — start the clear-pending-approval retry drain. Every 30s we try
    // every entry whose `nextTry` has passed. The interval is `.unref()`'d
    // so it doesn't keep the process alive on its own.
    if (this.clearRetryTimer === null) {
      this.clearRetryTimer = setInterval(() => {
        this.drainClearPendingApprovalRetries()
      }, 30_000)
      this.clearRetryTimer.unref()
    }
    this.setState('idle')
  }

  /**
   * Stop the agent (finish current tasks, then stop).
   */
  async stop(): Promise<void> {
    logger.info({ component: 'Agent' }, 'Stopping agent')
    this.isRunning = false

    // B5 — stop the clear-pending-approval retry drain. Anything still in
    // the map will be re-loaded on next boot by `loadAllPendingApprovals`
    // (and filtered by the B7 TTL guard if too old).
    if (this.clearRetryTimer !== null) {
      clearInterval(this.clearRetryTimer)
      this.clearRetryTimer = null
    }

    // Shutdown drain — transition every non-terminal task to cancelled with
    // reason='system_shutdown' (spec §5.7). This fires the same subscribers
    // as a user cancel: executor.abort() for processing tasks, approval cleanup
    // for waiting_approval, SSE emission for clients.
    const drained = this.lifecycle.drainNonTerminal()
    if (drained > 0) {
      logger.info({ count: drained }, 'Shutdown cancelled non-terminal tasks')
    }

    // The drain withdrew the helper cards of each turn it cancelled; this
    // withdraws any other turn's, so no helper entry is left for the sweep below.
    for (const parentTaskId of this.helperApprovalBroker.parentTaskIds()) {
      this.helperApprovalBroker.withdrawTurn(parentTaskId, 'cancel')
    }

    // Clear all approval timers (drain already cleared the approvalMap entries
    // for waiting_approval tasks; this is a defensive sweep for any residuals)
    for (const [_requestId, entry] of this.approvalMap) {
      if (entry.timerId) clearTimeout(entry.timerId)
    }
    this.approvalMap.clear()

    // Await active executors with a bounded grace period (spec §5.7)
    if (this.activeExecutors.size > 0) {
      const gracePeriodMs = 10_000
      await Promise.race([
        Promise.all(Array.from(this.activeExecutors.values()).map(e => e.waitForCompletion())),
        new Promise(r => setTimeout(r, gracePeriodMs)),
      ])
    }

    this.setState('idle')
  }

  /**
   * Pause the agent (stop processing new tasks).
   */
  pause(): void {
    logger.info({ component: 'Agent' }, 'Pausing agent')
    this.isRunning = false
    this.setState('paused')
  }

  /**
   * Resume the agent.
   */
  resume(): void {
    logger.info({ component: 'Agent' }, 'Resuming agent')
    this.isRunning = true
    this.setState('idle')
  }

  /**
   * Get current agent state.
   * Aggregate: priority waiting_approval > processing > idle.
   */
  getState(): AgentState {
    if (!this.isRunning) return this.state // respect paused/error
    for (const exec of this.activeExecutors.values()) {
      if (exec.executorState === 'waiting_approval') return 'waiting_approval'
    }
    if (this.activeExecutors.size > 0) return 'processing'
    return this.state
  }

  /**
   * Get agent statistics. Derived from TaskLifecycle for accuracy.
   * Legacy fields totalToolCalls and lastTaskCompletedAt return stub values
   * for wire-compat — they were removed in Phase E.
   */
  getStats(): AgentStats {
    const lifecycleStats = this.lifecycle.getStats()
    return {
      state: this.getState(),
      currentTaskId:
        this.activeExecutors.size > 0 ? (this.activeExecutors.keys().next().value ?? null) : null,
      tasksProcessed: lifecycleStats.completed + lifecycleStats.failed + lifecycleStats.cancelled,
      tasksSucceeded: lifecycleStats.completed,
      tasksFailed: lifecycleStats.failed,
      totalToolCalls: 0, // removed in Phase E — deprecated field; return 0 for wire-compat
      uptime: Date.now() - this.startedAt.getTime(),
      lastTaskCompletedAt: null, // removed in Phase E — deprecated; returns null
    }
  }

  /**
   * Execute a single task by delegating to a TaskExecutor.
   * Creates executor, registers callbacks, and awaits run().
   * Returns true if the task is suspended (awaiting approval), false otherwise.
   */
  public async executeTask(task: Task): Promise<boolean> {
    logger.info({ taskId: task.id }, 'Dispatching task')

    if (!this.llmProvider) {
      this.handleTaskFailure(task, {
        code: 'LLM_API_CALL_FAILED',
        message: 'LLM provider not initialized',
        retryable: false,
        provider: 'unknown',
      })
      return false
    }

    // #654 — a visual send carries the (provider, model) pair the user's UI
    // validated when the image was accepted. That pair is server-owned
    // (`IncomingMessage.imageModel`, populated after validation with the body
    // already stripped) and it PINS this task: a later selection change must not
    // redirect a queued image to another model.
    const visualSelection = readVisualSelectionSnapshot(task)

    let effectiveProvider = this.llmProvider
    let effectiveModel = this.modelName
    let effectiveContextWindow: number | undefined
    if (this.taskModelResolver) {
      try {
        const sessionKey = resolveTaskSessionKey(task)
        const existing = await this.conversationManager.getSessionByKeyAsync(sessionKey)
        const resolved = this.taskModelResolver(
          visualSelection
            ? { [visualSelection.provider]: visualSelection.model }
            : existing?.modelSelections
        )
        if (resolved) {
          effectiveProvider = resolved.provider
          effectiveModel = resolved.model
          effectiveContextWindow = resolved.contextWindowTokens
        }
      } catch (err) {
        // A visual send is pinned: if resolution throws we must NOT silently run
        // on the Host default, because that would send the validated image under
        // a model the user never approved.
        if (visualSelection) {
          logger.warn(
            { taskId: task.id, err, requested: visualSelection },
            'visual selection snapshot could not be resolved; failing the task'
          )
          this.handleTaskFailure(task, {
            code: LlmErrorCode.ModelNotAvailable,
            message:
              `This message carries an image validated for ${visualSelection.provider}/${visualSelection.model}, ` +
              'but the host could not resolve that model. Reselect the model or remove the image and send again.',
            retryable: false,
            provider: visualSelection.provider,
          })
          return false
        }
        logger.warn({ err: err }, 'per-task model resolution failed; using Host default:')
      }
    }

    if (visualSelection) {
      const effectiveProviderType = effectiveProvider.getProviderType()
      if (
        effectiveProviderType !== visualSelection.provider ||
        effectiveModel !== visualSelection.model
      ) {
        // NOTE: this pins the TASK's resolved model, not every physical attempt.
        // A later policy-authorized failover may still serve another pair; that
        // attempt is independently validated by the image-input guard in
        // `LlmPortAdapter`, which checks the capability of the pair it sends.
        logger.warn(
          {
            taskId: task.id,
            requested: visualSelection,
            effective: { provider: effectiveProviderType, model: effectiveModel },
          },
          'visual selection snapshot could not be honored; failing the task instead of redirecting the image'
        )
        this.handleTaskFailure(task, {
          code: LlmErrorCode.ModelNotAvailable,
          message:
            `This message carries an image validated for ${visualSelection.provider}/${visualSelection.model}, ` +
            `but the host would run it on ${effectiveProviderType}/${effectiveModel}. ` +
            'Reselect the model or remove the image and send again.',
          retryable: false,
          provider: effectiveProviderType,
        })
        return false
      }
    }

    const executor = this.createTaskExecutor(task, {
      provider: effectiveProvider,
      model: effectiveModel,
      contextWindowTokens: effectiveContextWindow,
    })

    this.activeExecutors.set(task.id, executor)

    try {
      await executor.run()
    } finally {
      // Remove if completed/failed/aborted, but NOT if still waiting_approval
      // OR already resumed into processing by `handleApproval` before `run()`'s
      // finally settled (`R62`, `R85`).
      const stillActive =
        !executor.signal.aborted &&
        (executor.executorState === 'waiting_approval' || executor.executorState === 'processing')
      if (!stillActive) {
        this.activeExecutors.delete(task.id)
      }
    }

    return (
      !executor.signal.aborted &&
      (executor.executorState === 'waiting_approval' || executor.executorState === 'processing')
    )
  }

  private createTaskExecutor(
    task: Task,
    effective?: {
      provider: SingleTurnProvider
      model: string
      contextWindowTokens?: number
    }
  ): TaskExecutor {
    if (!this.llmProvider) throw new Error('LLM provider not initialized')

    const gfsCallerRoot = this.gfsDownloadStore
      ? resolveCallerRootBinding(this.gfsWorkspaceProvider, task.sourceMessage)
      : {}
    if (gfsCallerRoot.failureCode) {
      logger.warn(
        {
          component: 'Agent',
          event: 'gfs_caller_root_unavailable',
          code: gfsCallerRoot.failureCode,
          taskId: task.id,
        },
        'Managed GFS caller root unavailable; managed file and shell tools fail closed'
      )
    }

    // The callbacks release the session under this executor's own key. They run
    // only from run(), deny() and the resume path, never from the constructor,
    // so `executor` is initialised before any of them reads it. The map is not
    // read for the key: the timeout path deletes the executor from it before
    // deny() reaches onComplete.
    const executor: TaskExecutor = new TaskExecutor(task, {
      conversationManager: this.conversationManager,
      llmProvider: effective?.provider ?? this.llmProvider,
      mcpManager: this.mcpManager,
      workspaceService: this.workspaceProvider?.forSource(task.sourceMessage),
      gfsDownloadStore: this.gfsDownloadStore,
      gfsCallerWorkspacePath: gfsCallerRoot.root,
      channelAttachmentStore: this.channelAttachmentStore,
      resolveChannelCallerContext: this.resolveChannelCallerContext,
      config: this.config,
      modelName: effective?.model ?? this.modelName,
      contextWindowTokens: effective?.contextWindowTokens,
      approvalConfig: this.approvalConfig,
      approvalConfigProvider: () => this.approvalSnapshot(),
      agentNameProvider: this.agentNameProvider,
      subAgentsProvider: () => this.subAgentsSnapshot(),
      helperCapacity: this.helperCapacity,
      helperModelGate: this.helperModelGate,
      helperCards: this.helperApprovalBroker,
      guardrailsConfig: this.guardrailsConfig,
      coreEvents: this.coreEvents,
      cronScheduler: this.cronScheduler,
      taskLifecycle: this.lifecycle,
      dynamicEnvProvider: this.dynamicEnvProvider,
      secretEntriesProvider: this.secretEntriesProvider,
      usageReporter: this.usageReporter,
      usageStaticContext: this.usageStaticContext,
      governedRunReporter: this.governedRunReporter,
      spilloverStorage: this.spilloverStorage,
      promptCache: this.promptCache,
      sessionSearchService: this.sessionSearchService,
      actionAuthorityCheckpoint: this.actionAuthorityCheckpoint,
      // R5 — resolved per task (reads live policy/engine from main.ts). Absent →
      // no failover.
      failover: this.failoverSupportProvider?.() ?? undefined,
      shellClassifierProvider: () => this.shellClassifierProvider?.() ?? null,
      imageInput: this.imageInputResolver ?? undefined,
      onApprovalNeeded: (requestId, taskId, approval) => {
        this.registerApproval(requestId, taskId, task, approval)
      },
      onComplete: t => {
        this.enqueueTaskTrace(t, 'run_end', `task:${t.id}:end`, { status: 'succeeded' })
        this.activeExecutors.delete(t.id)
        this.releaseSessionForTask(t, executor.sessionKey)
        this.queue.completeTask(t)
        this.emitEvent('task:completed', { task: t })
      },
      onFail: (t: Task, error: TaskError, attachments?: Attachment[]) => {
        this.enqueueTaskTrace(t, 'run_end', `task:${t.id}:end`, {
          status: 'failed',
          error_class: error.code,
        })
        this.activeExecutors.delete(t.id)
        this.releaseSessionForTask(t, executor.sessionKey)
        this.handleTaskFailure(t, error, attachments)
      },
    })
    return executor
  }

  private enqueueTaskTrace(
    task: Task,
    eventType: 'approval' | 'run_end',
    sourceEventId: string,
    payload: {
      status: string
      tool_name?: string
      tool_kind?: 'internal_tool' | 'mcp_server_tool' | 'workflow'
      tool_source_ref?: string
      error_class?: string
    },
    approvalRequestId?: string
  ): void {
    const trace = task.traceContext
    const hostRef = this.usageStaticContext?.host_ref
    if (!trace || !hostRef) return
    this.governedRunReporter?.enqueue({
      sourceEventId,
      occurredAt: new Date().toISOString(),
      eventType,
      runId: trace.runId,
      approvalRequestId,
      hostRef,
      sessionId: trace.sessionId ?? null,
      origin: trace.origin,
      payload,
    })
  }

  /**
   * Phase 6: Build a human-readable approval notification message.
   */
  private buildApprovalNotification(
    approval: PendingApproval,
    _userId: string,
    channelType: string | undefined,
    addressing: ApprovalPromptAddressing
  ): string {
    const body = approvalNotificationBody(this.approvalConfig, approval, channelType, addressing)
    return approval.reask ? `${reaskNotice(approval.reask)} ${body}` : body
  }

  /**
   * Release a suspended session in the SessionProcessor after approval resolves.
   *
   * The key is the releasing executor's own session key: the key its task was
   * queued and suspended under, in process and after a cold boot (R1-L20). A
   * key recomputed from the source message differs from it for an origin-less
   * cron task, whose suspension was then never released. An executor without a
   * conversation has suspended nothing; for it the canonical key of its own
   * task is passed, as before.
   *
   * The task id is passed too: the processor releases the key only while this
   * task holds its lock, so a late or repeated release cannot free the lock of
   * the next turn on the same chat.
   */
  private releaseSessionForTask(task: Task, executorSessionKey: string | undefined): void {
    if (!this.sessionProcessor?.releaseSuspendedSession) return
    this.sessionProcessor.releaseSuspendedSession(
      executorSessionKey ?? resolveCanonicalSessionKey(task.sourceMessage),
      task.id
    )
  }

  /**
   * Handle task failure — the single delivery point for user-visible errors.
   */
  private handleTaskFailure(task: Task, error: TaskError, attachments?: Attachment[]): void {
    logger.error(
      { taskId: task.id, code: error.code, retryable: error.retryable, provider: error.provider },
      'Task failed'
    )

    // Deliver to user via canonical callback — this is the core bug fix.
    // Previously responseCallback was never called on failure.
    if (task.responseCallback) {
      task
        .responseCallback({ error, ...(attachments?.length ? { attachments } : {}) })
        .catch(cbErr => {
          logger.error({ err: cbErr }, `responseCallback threw on failure delivery:`)
        })
    }

    // §5.3.1 — guarantee a registered SSE reporter BEFORE the terminal transition
    // for failures that never reached the executor (budget deny, null llmProvider,
    // any pre-executor path). The executor is the only OTHER place that constructs
    // a reporter; when a task fails before it exists, no reporter is subscribed to
    // the lifecycle, so the terminal SSE event is lost and the desktop stream hangs
    // on `waitFor(taskId, 180_000)` for the full timeout. Creating one here (which
    // registers it → wakes the blocked waiter as a microtask) means the reporter is
    // subscribed when the synchronous failTask→transition('failed') below fires, so
    // it buffers/emits the terminal in ~0ms instead of ~180s.
    //
    // Guard (CRITICAL, anti-leak): only create when the task is NOT already
    // terminal. If it were, the following transition returns already_terminal and
    // the reporter's lifecycle handler never emits a terminal → the fresh reporter
    // keeps completedAt=Infinity and is never evicted by the TTL sweep (reporter +
    // lifecycle-listener leak). Idempotent for the executor path: a reporter that
    // already exists is returned as-is (no duplicate, no double terminal).
    //
    // Fail-open: on any error we log and fall through — the durable result was
    // already stored above and failTask still runs, so the worst case degrades to
    // the pre-fix ~180s poll, never worse.
    try {
      // Only create a reporter when a COMPLETING terminal transition will follow:
      // the task must be registered AND not-yet-terminal. `isTerminal` alone
      // returns false for an unregistered task too, whose failTask→transition
      // returns not_found (no emit) — a reporter created then would keep
      // completedAt=Infinity and never be evicted by the TTL sweep (leak).
      const record = this.lifecycle.get(task.id)
      if (record && !this.lifecycle.isTerminal(task.id)) {
        ensureReporter(task.id, this.lifecycle, new BasicSafety(this.secretEntriesProvider))
      }
    } catch (err) {
      logger.error({ err: err }, 'ensure progress reporter failed')
    }

    // Terminal SSE emission is handled by SseProgressReporter's lifecycle subscription.
    // queue.failTask calls lifecycle.transition('failed'), which SseProgressReporter
    // intercepts to emit the typed 'terminal' event automatically.
    this.queue.failTask(task, error)
    this.emitEvent('task:failed', { task, error })
  }

  /**
   * Subscribe to TaskLifecycle transition events. On `to='cancelled'`, route to the
   * appropriate cleanup branch (processing or waiting_approval).
   *
   * Wrapped in try/catch per Invariant I11: Node EventEmitter.emit() halts on the
   * first thrown error. A throwing subscriber would stall terminal SSE emission
   * (B.5 adds SseProgressReporter as a later subscriber). Log + swallow.
   *
   * Processing branch: executor.abort() signals the AbortController. The tool-use
   * loop exits at its next checkpoint, and run()'s finally block handles
   * activeExecutors.delete — do NOT delete here.
   *
   * Waiting-approval branch: executor.run() has already returned (suspended), so
   * run()'s finally will NOT re-fire. We must do ALL cleanup here.
   */
  private subscribeLifecycle(): void {
    this.lifecycle.on('transition', ev => {
      if (ev.to !== 'cancelled') return
      // Issue #1640 (X11/R85): identity revocation/relink reconciliation owns
      // its own unwind + `endObsoleteApprovalSession` boundary; do not run the
      // generic `cancelTurnBySessionKey` / `clearPendingApproval` subscriber.
      if (ev.reason === 'identity_revoked' || ev.reason === 'identity_changed') {
        return
      }
      const executor = this.activeExecutors.get(ev.taskId)
      if (!executor) return

      try {
        if (executor.pendingApproval) {
          // Waiting-approval branch: executor.run() has already returned (suspended).
          // We must do ALL cleanup here — the finally block in run() will not re-fire.
          const reqId = executor.pendingApproval.request_id
          const entry = this.approvalMap.get(reqId)
          if (entry?.timerId) clearTimeout(entry.timerId)
          this.approvalMap.delete(reqId)

          // The conversation that holds the turn and the approval is the one
          // under the executor's own key (differs from the canonical key for an
          // origin-less cron task).
          const sessionKey =
            executor.sessionKey ?? resolveCanonicalSessionKey(executor.sourceTask.sourceMessage)
          this.conversationManager.cancelTurnBySessionKey(sessionKey)
          // T2.1: clearPendingApproval is async (IronClaw write-through for
          // the cancel-during-approval path). B5 — wrapped in a bounded
          // retry queue so transient SQLite failures don't leave an orphan
          // pending_approval row. `tryClearPendingApproval` is fire-and-
          // forget by design (the lifecycle subscriber is sync); the retry
          // timer drains pending failures.
          this.tryClearPendingApproval(sessionKey)
          this.releaseSessionForTask(executor.sourceTask, executor.sessionKey)
          executor.abort() // defensive; no-op while suspended
          this.activeExecutors.delete(ev.taskId) // explicit — no finally will run
          return
        }

        // Processing branch: executor is in the tool-use loop.
        // run()'s finally block handles activeExecutors.delete after the loop exits.
        // The turn's helper cards are withdrawn first, with no next card.
        this.helperApprovalBroker.withdrawTurn(ev.taskId, 'cancel')
        executor.abort()
      } catch (err) {
        logger.error({ taskId: ev.taskId, err }, 'Lifecycle cleanup failed')
        // Invariant I11: do NOT re-throw; SseProgressReporter must still fire
      }
    })
  }

  // ─── B5 — clear-pending-approval retry queue ────────────────────────────

  /** Max number of attempts before we drop a clearPendingApproval entry
   *  and rely on the cold-start TTL filter (B7) as last-resort cleanup. */
  private static readonly CLEAR_RETRY_MAX_ATTEMPTS = 10
  /** Base backoff (ms). Each retry waits `base * 2^(attempt-1)`, capped at 1h. */
  private static readonly CLEAR_RETRY_BASE_MS = 5_000
  private static readonly CLEAR_RETRY_CAP_MS = 3_600_000

  /**
   * Attempt to clear a pending approval and enqueue a retry on failure.
   * Replaces the legacy fire-and-forget `.catch(log)` pattern so transient
   * SQLite errors don't silently leak orphan `pending_approval` rows that
   * cold-start would later resurrect.
   */
  private tryClearPendingApproval(sessionKey: string): void {
    this.conversationManager
      .clearPendingApproval(sessionKey)
      .then(() => {
        // Success — drop any prior retry bookkeeping.
        this.clearPendingApprovalRetries.delete(sessionKey)
      })
      .catch(err => {
        this.scheduleClearRetry(sessionKey, err)
      })
  }

  private scheduleClearRetry(sessionKey: string, lastErr: unknown): void {
    const prior = this.clearPendingApprovalRetries.get(sessionKey)
    const attempts = (prior?.attempts ?? 0) + 1
    if (attempts > AgentStateMachine.CLEAR_RETRY_MAX_ATTEMPTS) {
      logger.error(
        {
          attempts: attempts - 1,
          err: lastErr instanceof Error ? lastErr : new Error('Non-error persistence failure'),
        },
        'Approval cleanup exhausted retries; awaiting cold-start recovery'
      )
      this.clearPendingApprovalRetries.delete(sessionKey)
      return
    }
    const backoff = Math.min(
      AgentStateMachine.CLEAR_RETRY_BASE_MS * 2 ** (attempts - 1),
      AgentStateMachine.CLEAR_RETRY_CAP_MS
    )
    const nextTry = Date.now() + backoff
    this.clearPendingApprovalRetries.set(sessionKey, { attempts, nextTry })
    logger.warn(
      {
        attempts,
        backoffMs: backoff,
        err: lastErr instanceof Error ? lastErr : new Error('Non-error persistence failure'),
      },
      'Approval cleanup failed; retry scheduled'
    )
  }

  private drainClearPendingApprovalRetries(): void {
    if (this.clearPendingApprovalRetries.size === 0) return
    const now = Date.now()
    for (const [sessionKey, entry] of this.clearPendingApprovalRetries) {
      if (entry.nextTry > now) continue
      // Re-attempt. `tryClearPendingApproval` either deletes the entry on
      // success or re-schedules via `scheduleClearRetry`.
      this.tryClearPendingApproval(sessionKey)
    }
  }

  /**
   * Set the agent state.
   */
  private setState(newState: AgentState): void {
    if (this.state === newState) return

    const oldState = this.state
    this.state = newState

    logger.info({ oldState, newState }, 'Agent state changed')
    this.emitEvent('state:changed', { oldState, newState })
  }

  /** Agent-level events that should also be bridged to the core SimpleEventEmitter. */
  private static readonly BRIDGED_EVENT_TYPES = new Set([
    'state:changed',
    'task:completed',
    'task:failed',
    'task:started',
    'tool:approval_granted',
    'tool:approval_denied',
  ])

  private emitEvent(type: AgentEventType, data: unknown): void {
    const event: AgentEvent = {
      type,
      data,
      timestamp: new Date(),
    }
    this.emit(type, event)
    this.emit('event', event)

    if (AgentStateMachine.BRIDGED_EVENT_TYPES.has(type)) {
      this.coreEvents.emit({
        type: type as CoreAgentEventType,
        data: data as Record<string, unknown>,
        timestamp: event.timestamp,
      })
    }
  }
}

/** One line in front of a re-ask card's notification saying why it asks again. */
function reaskNotice(reask: 'denied' | 'denials_active'): string {
  return reask === 'denied'
    ? 'You denied this tool earlier in this chat.'
    : 'This tool can run other tools, and another tool was denied in this chat.'
}

/**
 * Who a typed approval command must name. In a Telegram group or supergroup a
 * command decides only when it names the receiving bot (`/approve@<bot>`), so
 * the prompt teaches that form, or only the buttons when the bot username is
 * unknown. In a Teams conversation that is not personal a typed command must
 * mention the bot, so the prompt names only the buttons. Every other
 * conversation keeps the bare sentences.
 */
export type ApprovalPromptAddressing =
  | { kind: 'default' }
  | { kind: 'telegram-group'; botUsername: string | null }
  | { kind: 'buttons-only' }

export const DEFAULT_APPROVAL_PROMPT_ADDRESSING: ApprovalPromptAddressing = { kind: 'default' }

/**
 * The addressing of the approval prompt for the message that started the task.
 * A scheduled task's message has no provider identity and keeps the default.
 */
export function approvalPromptAddressing(msg: Task['sourceMessage']): ApprovalPromptAddressing {
  const identity = msg?.providerIdentity
  if (!identity) return DEFAULT_APPROVAL_PROMPT_ADDRESSING
  const chatType = identity.providerChannelType
  if (msg.channelType === 'teams') {
    return chatType === 'personal' ? DEFAULT_APPROVAL_PROMPT_ADDRESSING : { kind: 'buttons-only' }
  }
  if (msg.channelType !== 'telegram') return DEFAULT_APPROVAL_PROMPT_ADDRESSING
  if (chatType !== 'group' && chatType !== 'supergroup') return DEFAULT_APPROVAL_PROMPT_ADDRESSING
  const username = identity.providerTarget?.providerBotUsername?.trim()
  return { kind: 'telegram-group', botUsername: username ? username : null }
}

const APPROVAL_BUTTONS_ONLY_SENTENCE = 'Use the approval buttons to continue or cancel.'

/** The group sentence of the workflow prompt. */
function telegramGroupWorkflowSentence(botUsername: string | null): string {
  return botUsername
    ? `Send /approve@${botUsername} to continue or /deny@${botUsername} to cancel, or use the buttons.`
    : APPROVAL_BUTTONS_ONLY_SENTENCE
}

/** The group sentence of the tool and stateless-cron prompts. */
function telegramGroupToolSentence(botUsername: string | null): string {
  return botUsername
    ? `Send /approve@${botUsername} or /deny@${botUsername}, or use the buttons.`
    : APPROVAL_BUTTONS_ONLY_SENTENCE
}

function approvalNotificationBody(
  approvalConfig: ApprovalConfig | null | undefined,
  approval: PendingApproval,
  channelType: string | undefined,
  addressing: ApprovalPromptAddressing
): string {
  const workflowName =
    approval.tool_name === 'workflow_trigger' && typeof approval.parameters.name === 'string'
      ? approval.parameters.name.trim()
      : ''

  const paramSummary =
    Object.keys(approval.parameters).length > 0
      ? JSON.stringify(approval.parameters).substring(0, APPROVAL_NOTIFICATION_PARAMETER_LIMIT)
      : 'none'

  // Check if the user's channel can approve
  const canApproveViaChannel = approvalConfig && approvalConfig.defaultPolicy !== 'cli_only'

  if (workflowName && canApproveViaChannel) {
    return [
      `Approval needed to run workflow ${workflowName}.`,
      addressing.kind === 'telegram-group'
        ? telegramGroupWorkflowSentence(addressing.botUsername)
        : addressing.kind === 'buttons-only' || channelType === 'slack'
          ? APPROVAL_BUTTONS_ONLY_SENTENCE
          : 'Reply /approve to continue or /deny to cancel.',
    ].join(' ')
  }

  if (workflowName) {
    return [
      `Approval needed to run workflow ${workflowName}.`,
      'Please approve through the configured approval channel.',
    ].join(' ')
  }

  if (approval.description === STATELESS_CRON_APPROVAL_PROMPT) {
    // Cron×stateless gate: the user must see the cost consequence, not
    // the generic tool-approval line. Parameters stay visible for
    // transparency; the approve/deny instructions mirror the generic paths.
    return (
      `${approval.description} ` +
      `Parameters: ${paramSummary}. ` +
      (canApproveViaChannel
        ? addressing.kind === 'telegram-group'
          ? telegramGroupToolSentence(addressing.botUsername)
          : addressing.kind === 'buttons-only'
            ? APPROVAL_BUTTONS_ONLY_SENTENCE
            : channelType === 'slack'
              ? 'Use the approval controls to continue or cancel.'
              : 'Reply /approve or /deny to this message.'
        : `Request ID: ${approval.request_id}. Please approve via CLI: POST /v1/runtime/approvals/approve`)
    )
  }

  if (canApproveViaChannel) {
    return (
      `Tool \`${approval.tool_name}\` requires approval. ` +
      `Parameters: ${paramSummary}. ` +
      (addressing.kind === 'telegram-group'
        ? telegramGroupToolSentence(addressing.botUsername)
        : addressing.kind === 'buttons-only'
          ? APPROVAL_BUTTONS_ONLY_SENTENCE
          : channelType === 'slack'
            ? `Use the approval controls to continue or cancel.`
            : `Reply /approve or /deny to this message.`)
    )
  }

  return (
    `Tool \`${approval.tool_name}\` requires approval. ` +
    `Parameters: ${paramSummary}. ` +
    `Request ID: ${approval.request_id}. ` +
    `Please approve via CLI: POST /v1/runtime/approvals/approve`
  )
}
