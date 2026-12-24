/**
 * MCP Host - Main entry point.
 *
 * This service reads Host CRD configuration and provides LLM access
 * via OpenAI or Claude based on the configuration.
 *
 * Architecture:
 * - Messages from channel-reader are placed in a queue
 * - The agent state machine processes tasks one at a time
 * - The agent can use tools (MCP servers) and create cron jobs
 * - Responses are sent back via callbacks
 *
 * Phase 6: Added approval handler wiring and approval config propagation.
 */
import { createHash } from 'node:crypto'
import * as path from 'node:path'
import { HostActivityHub } from './activityHub'
import { AgentStateMachine, CronScheduler, wireCronDispatch } from './agent'
import type { ResolvedTaskModel } from './agent'
import { agentToolEnvProvider } from './agent/agentToolEnv'
import type { PendingCronResult } from './agent/cronDispatch'
import { createFileReferenceGfsGate } from './agent/fileReferenceGfsGate'
import { createIncomingAdmission, replayedIncomingMessage } from './agent/incomingAdmission'
import { INCOMING_ATTACHMENT_MAX_COUNT } from './agent/incomingAttachments'
import { IncomingDelivery } from './agent/incomingDelivery'
import { workflowAccessDeniedResponseForMessage } from './agent/providerWorkflowAccessGate'
import { applySessionApprovalMode } from './agent/sessionApprovalMode'
import {
  type SessionModelSelectionOptions,
  applySessionModelSelection as applySessionModelSelectionCore,
} from './agent/sessionModelSelection'
import { applySessionTitle as applySessionTitleCore } from './agent/sessionTitle'
import { BudgetClient } from './budget/budgetClient'
// Structured JSON logging — must be first import
import { config } from './config'
import type { AllowlistView } from './config/allowlistCheck'
import { signalHostModelAllowlist } from './config/allowlistCheck'
import { ConfigStore } from './config/configStore'
import {
  contextWindowForModel,
  hostSubsetAllowlistView,
  projectModels,
  resolveSessionModel,
} from './config/modelResolution'
import {
  ContextMapperClient,
  type HostInventory,
  getContextMapperClient,
} from './contextMapperClient'
import { applyHostChange } from './core/approval/hostChange'
import { createHostEventGate } from './core/approval/hostEventGate'
import {
  type ShellClassifierCaller,
  configuredShellClassifierModel,
} from './core/approval/shellClassifier'
import {
  type ConversationStoreHandle,
  SqliteColdStartLoader,
  createConversationStore,
} from './core/conversation/persistence'
import {
  exitOnPersistFailure,
  storeShutdownExitCode,
} from './core/conversation/persistence/persistFailureExit'
import { validateApprovalConfig } from './core/extensions'
import type { ApprovalDecision } from './core/extensions/approvalTypes'
import { BasicSafety } from './core/safety/safety'
import { createSessionTitleRedactor } from './core/safety/sessionTitleRedaction'
import { SessionSearchService } from './core/sessionSearch'
import { SpilloverStorage } from './core/spillover'
import { FsSpilloverResolver } from './core/spillover/fsResolver'
import { isInternalGeneratedArtifactAttachment } from './core/tools/generatedArtifactAttachments'
import { probeGitRead } from './core/tools/gitRead/probe'
import { knownNativeToolNames as knownNativeToolNamesFor } from './core/tools/nativeToolRegistry'
import { WorkflowResultTool } from './core/tools/workflow'
import type { Attachment } from './core/types'
import { ConversationState } from './core/types'
import { wireActivityEvents } from './eventWiring'
import { bootstrapGfsRuntime } from './gfsRuntime'
import {
  resolveGuardrailHookDescriptors,
  withResolvedHookDescriptors,
} from './guardrailHookResolver'
import {
  ChannelAttachmentStore,
  ChannelAttachmentStoreError,
  prepareChannelAttachmentStoreAtBoot,
} from './internalTools/channelAttachmentStore'
import { createGfscClient, inspectGfsToolScopes } from './internalTools/gfsClient'
import { GfsDownloadStore } from './internalTools/gfsDownloadStore'
import { HostWatcher, LlmHookWatcher, getHost, getLlmHook } from './k8sClient'
import { StatelessHeartbeat } from './lifecycle/statelessHeartbeat'
import { TaskLifecycle } from './lifecycle/taskLifecycle'
import { isTerminal } from './lifecycle/types'
import type { TransitionEvent } from './lifecycle/types'
import { SingleTurnProvider, apiKeysFromEnv, createLLMProvider } from './llm'
import { setCodexPlatformJwtReader, setCodexPlatformJwtRefresh } from './llm/codexPlatformJwt'
import { setCodexPolicyBindingReader } from './llm/codexPolicyBinding'
import { FailoverEngine } from './llm/failover/engine'
import { llmFallbackTotal } from './llm/failover/metrics'
import { parseLlmPolicy } from './llm/failover/policy'
import type { FailoverSwitchEvent, FallbackEntry, LlmPolicy } from './llm/failover/types'
import { setGrokPolicyBindingReader } from './llm/grokPolicyBinding'
import { hostPrimaryLlmBindingChanged } from './llm/hostLlmBinding'
import { type ImageInputResolver } from './llm/imageInput'
import { PromptCache } from './llm/promptCache'
import { clerumPromptCacheInvalidationsTotal } from './llm/promptCacheMetrics'
import {
  type ProviderEnvLookup,
  createProviderEnvChangeDetector,
  providerEnvLookup,
} from './llm/providerEnv'
import { ALL_PROVIDERS, type LlmProvider, descriptorFor, isLlmProvider } from './llm/registryCore'
import { logger } from './logger'
import {
  McpManager,
  type McpPrincipal,
  type McpTokenProvider,
  type McpTokenProviderFactory,
  staticTokenProvider,
} from './mcp'
import {
  AuthoritativeMcpFleetCoordinator,
  DEFAULT_MCP_FLEET_RECONCILE_MAX_CONCURRENCY,
  pollAuthoritativeMcpSnapshotIfCurrent,
  reconcileAuthoritativeMcpSnapshot,
  replaceAuthoritativeMcpFleet,
  runAuthoritativeMcpInitialization,
} from './mcp/authoritativeFleet'
import {
  createMcpAuthorityStalenessDeadline,
  handleMcpAuthorityPollFailure,
  isMcpAuthorityStale,
  revokeMcpAuthorityState,
} from './mcp/authorityLifecycle'
import type { HandleMcpAuthorityPollFailureOptions } from './mcp/authorityLifecycle'
import { type BrokerTokenProviderDeps, createBrokerTokenProvider } from './mcp/brokerTokenProvider'
import {
  buildGrantExistenceQueries,
  checkGrantExistence,
  selectRevokedPartitionKeys,
} from './mcp/grantExistenceClient'
import { McpStatusHeartbeat } from './mcp/statusHeartbeat'
import { startMcpInitializationInBackground } from './mcpBackgroundInit'
import {
  IncomingMessageHandler,
  PendingTaskEntry,
  projectHelperCardTaskResultApproval,
  projectTaskResultApproval,
} from './messageHandler'
import {
  configurePluginWorkloadSdkBootstrapIdentity,
  resolvePluginWorkloadSdkBootstrapCapabilityFamily,
} from './pluginWorkloadSdk/bootstrapIdentity'
import { PluginWorkloadSdkBootstrapServer } from './pluginWorkloadSdk/bootstrapServer'
import { sdkOnlyBindingAsPolicy } from './pluginWorkloadSdk/sdkOnlyCodexBinding'
import { sdkOnlyGrokBindingAsPolicy } from './pluginWorkloadSdk/sdkOnlyGrokBinding'
import { maybeCreatePluginWorkloadSdkServer } from './pluginWorkloadSdk/server'
import type { PluginWorkloadSdkServer } from './pluginWorkloadSdk/server/sdkServer'
import { sanitizeError } from './progress/intentExtraction'
import { progressReporterRegistry } from './progress/sseProgressReporter'
import { MessageQueue, Task } from './queue'
import { ResultStore } from './resultStore'
import {
  checkpointMcpHostActionAuthority,
  checkpointMcpHostActivityStreamAuthority,
  runtimeActionCheckpointDecision,
} from './runtime/actionAuthorityCheckpointClient'
import { startPr2ReadinessReporter } from './runtime/pr2ReadinessReporter'
import { isUndeliveredResult, markResultDelivered, readCronResults } from './runtime/resultDelivery'
import { dispatchMcpHostRuntime } from './runtimeDispatch'
import {
  ActivitySnapshotVisibility,
  HostActivityEvent,
  HostActivitySnapshotResponse,
  IncomingMessage,
  MessageResponse,
  ProviderMessageAuthorization,
  ProviderMessageAuthorizationResult,
  ProviderWorkflowApprovalDecision,
  ProviderWorkflowApprovalResolve,
  ProviderWorkflowResultRequest,
  RPCServer,
  RuntimeCallerContext,
  SetModelResult,
  SetTitleResult,
  StatusResponse,
  TelegramWorkflowApprovalVerification,
  WorkflowApprovalMediumEnrollment,
  WorkflowApprovalNotificationClaim,
  WorkflowApprovalNotificationTerminal,
} from './server'
import {
  ChannelAttachmentIngestTracker,
  createChannelAttachmentIngestHandler,
} from './server/channelAttachmentIngest'
import { readerChannelRefused } from './server/readerChannel'
import { createSessionRouteHandlers } from './server/sessionRouteHandlers'
import { pendingApprovalsForStatus } from './server/statusProjection'
import { projectContextBreakdown } from './server/wireProjections'
import { SessionProcessor } from './session'
import { serializeSessionKey } from './session/types.js'
import { catalogSyncHold } from './sessionCatalog/drainGate'
import { SessionCatalogPublisher } from './sessionCatalog/publisher'
import { SessionCatalogRebuilder } from './sessionCatalog/rebuilder'
import { approxDecodedBytes } from './shared/encoding'
import {
  StatelessBootError,
  assertStatelessBootConfig,
  resolveSessionDbPathFrom,
} from './statelessBootGuard'
import { StatelessCronPolicyError, assertStatelessCronPolicyConfig } from './statelessCronPolicy'
import { publishHostPolicies } from './subAgents/hostConfig'
import { ApiKeys, HostCRD, McpServerInfo, ProviderCredentials } from './types'
import { ApprovalPromptHistoryClient } from './usage/approvalPromptHistoryClient'
import {
  GovernedRunReporter,
  UsageReporter,
  createGovernedRunReporter,
} from './usage/usageReporter'
import { VISUAL_INPUT_LIMITS } from './visualInput/policy'
import {
  classifyAuthorizationFailureDetailed,
  communicationChannelRefForIdentity,
  isExternalChannelType,
  logResolveFailure,
  workspaceOrTargetKeyForIdentity,
} from './workflow/channelIdentity'
import { getOutputDir, setOutputDirHostAccessor } from './workflow/internalTools'
import { loadPersistedWorkflowControlToken } from './workflow/mcpHostJwtState'
import { forwardSlackContextSenders } from './workflow/providerSlackContextSendersClient'
import { submitProviderWorkflowApprovalDecision } from './workflow/providerWorkflowApprovalDecisionClient'
import { confirmProviderWorkflowApprovalMediumEnrollment } from './workflow/providerWorkflowApprovalMediumEnrollmentClient'
import {
  claimProviderWorkflowApprovalNotifications,
  recordProviderWorkflowApprovalNotificationTerminal,
} from './workflow/providerWorkflowApprovalNotificationClient'
import { resolvePendingProviderWorkflowApproval } from './workflow/providerWorkflowApprovalResolveClient'
import { confirmProviderWorkflowApprovalTelegramVerification } from './workflow/providerWorkflowApprovalTelegramVerificationClient'
import { resolveProviderWorkflowCallerContext } from './workflow/providerWorkflowCallerContextClient'
import { wireWorkflowApprovalRuntimeRoutes } from './workflow/runtimeApprovalRouteWiring'
import {
  createMcpHostRuntimeAuth,
  workflowControlTokenFromConfig,
} from './workflow/runtimeAuthFactory'
import {
  startRuntimeAuthProactiveRefresh,
  stopRuntimeAuthProactiveRefresh,
} from './workflow/runtimeAuthRefreshScheduler'
import { type McpHostRuntimeAuth, refreshWithRecovery } from './workflow/userApprovalRequester'
import { countSharedOutputs, resolveRpcCallerOutputDir } from './workspace/callerOutputs'
import { resolveCallerRootBinding } from './workspace/callerRootBinding'
import { ScopedWorkspaceProvider } from './workspace/scopedWorkspace'

// Global state
let currentHost: HostCRD | null = null
// Chat-mode artifacts resolve to ${workspacePath}/outputs off the durable PVC
// (D.2b). The closure reads the live `currentHost`, so it picks up the CRD once
// it hydrates async after boot.
setOutputDirHostAccessor(() => currentHost)
let currentKeys: ApiKeys = {}
let currentProvider: SingleTurnProvider | null = null
let configStore: ConfigStore | null = null
// The failover credential slots the installed `configStore` was opened with.
// A Host event decides whether to rebuild by comparing its own slots with
// these, never with `currentPolicy`: an earlier event that is still opening its
// store has already refreshed `currentPolicy`, and that store is dropped when a
// newer event commits first.
let configStoreFallbackSlots: string[] = []
setCodexPolicyBindingReader(() => configStore?.codexPolicyBinding() ?? null)
setGrokPolicyBindingReader(() => configStore?.grokPolicyBinding() ?? null)
// R5 — provider-fallback. `currentPolicy` is the normalized `spec.llmPolicy`
// (null = no failover); `failoverEngine` holds the Host-wide sticky state
// (cooldown + served pair) and is (re)built only when the policy changes.
// `bootFallbackEntry` is set when the PRIMARY was inconstructible at boot and a
// fallback entry is serving in its place (spec §3-R5.10) — cleared once the
// primary key appears and rebuilds.
let currentPolicy: LlmPolicy | null = null
let failoverEngine: FailoverEngine | null = null
let bootFallbackEntry: FallbackEntry | null = null
let hostWatcher: HostWatcher | null = null
let llmHookWatcher: LlmHookWatcher | null = null
let contextMapperPollTimer: ReturnType<typeof setInterval> | null = null
// Periodic guardrail re-resolve — a backstop for dropped LlmHook/Host watch
// events (the LlmHookWatcher is the primary, immediate path). Host edits also
// apply immediately via onHostChange.
let guardrailResolveTimer: ReturnType<typeof setInterval> | null = null
const hostEventGate = createHostEventGate()
const GUARDRAIL_RESOLVE_INTERVAL_MS = 300_000
let contextMapperPollRunner: { trigger(): void; stop(): void } | null = null
let mcpStatusHeartbeat: McpStatusHeartbeat | null = null
// Sibling cadence to the status heartbeat: evicts idle oauth grantScope='user'
// partitions (LRU + TTL, mini-spec §6). McpStatusHeartbeat owns one bounded probe
// round and exposes no pre-tick hook, so eviction runs on its own timer rather
// than being folded into a probe round.
let mcpPartitionEvictionTimer: ReturnType<typeof setInterval> | null = null
let lastServerState: Map<string, string> = new Map()
let rpcServer: RPCServer | null = null
let mcpManager: McpManager | null = null
let contextMapperClient: ContextMapperClient | null = null
let mcpAuthorityLastSuccessAt = 0
let activityHub: HostActivityHub | null = null
let workspaceProvider: ScopedWorkspaceProvider | null = null
let gfsWorkspaceProvider: ScopedWorkspaceProvider | null = null
let gfsDownloadStore: GfsDownloadStore | null = null
let gfsRuntimeStop: (() => Promise<void>) | null = null
let channelAttachmentStore: ChannelAttachmentStore | null = null
const inFlightChannelAttachmentIngests = new ChannelAttachmentIngestTracker()
let channelAttachmentSweepTimer: ReturnType<typeof setInterval> | null = null
const CHANNEL_ATTACHMENT_SWEEP_INTERVAL_MS = 15 * 60 * 1000
let spilloverStorage: SpilloverStorage | null = null
let conversationStoreHandle: ConversationStoreHandle | null = null
let promptCache: PromptCache | null = null
let sessionSearchService: SessionSearchService | null = null

// New state machine components
let messageQueue: MessageQueue | null = null
let taskLifecycle: TaskLifecycle | null = null
let agent: AgentStateMachine | null = null
let cronScheduler: CronScheduler | null = null
let sessionProcessor: SessionProcessor | null = null
let isShuttingDown = false
/** Bound on the reporter flush that precedes a persist-failure exit 1. */
const PERSIST_FAILURE_FLUSH_TIMEOUT_MS = 5_000
let mcpInitializationGeneration = 0
// Stage 3 (stateless-agents) — heartbeat emitter + DRAINING fence holder.
let statelessHeartbeat: StatelessHeartbeat | null = null
// Publishes this host's rpc sessions to the cross-agent catalog. Null in
// memory mode and without runtime credentials (dev mode without HCC).
let sessionCatalogPublisher: SessionCatalogPublisher | null = null
// Runs the catalog rebuilds control-api hands out for this host. Same
// prerequisites as the publisher.
let sessionCatalogRebuilder: SessionCatalogRebuilder | null = null

// Shared mcp-host → control-api auth credential. Built once at startup
// from MCP_HOST_RUNTIME_* env (HCC- or WRC-injected) and passed to every
// consumer (UsageReporter, WorkflowService) so refresh-on-401 propagates.
// Null when env is absent (dev mode without HCC/WRC).
let runtimeAuth: McpHostRuntimeAuth | null = null
let stopPr2ReadinessReporter: (() => void) | null = null
setCodexPlatformJwtReader(() =>
  (runtimeAuth?.accessToken || config.mcpHostRuntimeAccessToken || '').trim()
)
setCodexPlatformJwtRefresh(async () => {
  if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
  if (!runtimeAuth) return
  await refreshWithRecovery(runtimeAuth)
})
let pluginWorkloadSdkServer: PluginWorkloadSdkServer | null = null
let pluginWorkloadSdkBootstrapServer: PluginWorkloadSdkBootstrapServer | null = null
let usageReporter: UsageReporter | null = null
let governedRunReporter: GovernedRunReporter | null = null

// Populated once at startup for approval-config validation warnings.
// Constructed without workspace/cron (optional deps) so the set covers the
// always-registered core tools (file, shell, http_request, system_info, etc.).
//
// Scope note: tools that register conditionally at TaskExecutor time (workspace,
// cron, memory when CLERUM_MEMORY_ENABLED, desktop tools) will be reported as
// "unknown" by validateApprovalConfig if an operator overrides them here. v1
// scope (http_request and the other always-on tools) is unaffected. Widen this
// snapshot if/when overrides are extended past the always-registered set.
// git_read: one synchronous git probe at startup (at most 3 s), memoised, so
// the tool list never changes between tasks.
config.nativeTool.gitRead = probeGitRead()
const knownNativeToolNames: Set<string> = knownNativeToolNamesFor(config.nativeTool)

/**
 * Stores final responses or intermediate approval notifications for tasks
 * that went through the approval flow. Channel-reader polls GET /task/:id/result
 * to retrieve these.
 *
 * - "completed": final response ready for delivery
 * - "waiting_approval": another tool needs approval (multi-approval flow)
 */
const pendingTaskResults = new ResultStore<PendingTaskEntry>(
  10 * 60 * 1000,
  entry => entry.storedAt
)

/**
 * Stores cron task results for channel-reader to poll via GET /cron/results.
 * Channel-reader delivers results to the originating channel and acknowledges
 * via DELETE /cron/results/:id.
 */
const pendingCronResults = new ResultStore<PendingCronResult>(30 * 60 * 1000, entry =>
  entry.timestamp.getTime()
)

/**
 * Cron×stateless in-flight marker set (drained-gauge race fix). Holds the ids
 * of cron tasks that have fired but whose result has not yet been written to
 * `pendingCronResults`. `wireCronDispatch` arms an id at trigger time (before
 * the task runs, hence before completeTurn flips `activeTaskId`), and the
 * TaskLifecycle terminal listener below clears it. It ORs into the heartbeat's
 * `pendingResults` condition so the gauge never reads both `activeTask` and
 * `pendingResults` false during the window between the activeTaskId flip and
 * the cron-result store — a window in which a `drained` report would let HCC
 * suspend the pod and lose the not-yet-stored one-shot result.
 */
const cronResultsInFlight = new Set<string>()

export function resolveHostRef(task?: Task, host: HostCRD | null = currentHost): string {
  return String(task?.sourceMessage?.hostRef || host?.name || config.hostName).trim() || 'unknown'
}

function publishActivity(input: {
  task?: Task
  type: HostActivityEvent['type']
  title: string
  severity?: HostActivityEvent['severity']
  meta?: Record<string, unknown>
}): void {
  if (!activityHub) return
  activityHub.publish({
    hostRef: resolveHostRef(input.task),
    taskId: input.task?.id,
    type: input.type,
    title: input.title,
    severity: input.severity || 'info',
    meta: input.meta,
    authorityV2: input.task?.sourceMessage?.authorityV2,
  })
}

const WORKFLOW_FILE_ATTACHMENT_MIME_BY_EXT = new Map([
  ['json', 'application/json'],
  ['txt', 'text/plain'],
  ['md', 'text/markdown'],
  ['csv', 'text/csv'],
  ['pdf', 'application/pdf'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
])

function attachmentExtension(filename: string | undefined): string {
  if (!filename) return ''
  const idx = filename.lastIndexOf('.')
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : ''
}

function isAllowedWorkflowFileAttachment(attachment: Attachment): boolean {
  if (attachment.kind !== 'file') return false
  if (attachment.sourceTool !== 'workflow_result') return false
  const expected = WORKFLOW_FILE_ATTACHMENT_MIME_BY_EXT.get(
    attachmentExtension(attachment.filename)
  )
  if (!expected) return false
  return attachment.mimeType.split(';', 1)[0]?.toLowerCase() === expected
}

function sanitizeAttachments(raw: Attachment[] | undefined): Attachment[] | undefined {
  if (!raw || raw.length === 0) {
    return undefined
  }

  const sanitized: Attachment[] = []
  for (const attachment of raw) {
    if (sanitized.length >= config.attachmentMaxCount) {
      break
    }
    const supportedImage =
      config.enableResponseAttachments &&
      attachment.kind === 'image' &&
      attachment.mimeType === 'image/jpeg'
    const supportedFile =
      isAllowedWorkflowFileAttachment(attachment) ||
      (config.enableResponseAttachments && isInternalGeneratedArtifactAttachment(attachment))
    if (!supportedImage && !supportedFile) {
      logger.warn({ mimeType: attachment.mimeType }, '[Main] Dropping unsupported attachment type:')
      continue
    }
    if (attachment.encoding !== 'base64' || typeof attachment.dataBase64 !== 'string') {
      logger.warn({}, '[Main] Dropping attachment with unsupported encoding')
      continue
    }

    const decodedBytes = approxDecodedBytes(attachment.dataBase64)
    if (decodedBytes > config.attachmentMaxBytes) {
      logger.warn(
        { decodedBytes: decodedBytes, attachmentMaxBytes: config.attachmentMaxBytes },
        '[Main] Dropping oversized attachment ( bytes > )'
      )
      continue
    }

    sanitized.push(attachment)
  }

  return sanitized.length > 0 ? sanitized : undefined
}

/**
 * Project the ConfigStore's active-provider credential bag into the `ApiKeys`
 * shape. ConfigStore exposes the full multi-slot credential bag (keyed by slot
 * dataKey) for the configured provider; this helper routes it into the matching
 * provider field that `createLLMProvider` reads. Multi-slot (R4): Bedrock's two
 * keys travel together in the same bag.
 */
function apiKeysFromConfigStore(store: ConfigStore): ApiKeys {
  const llm = store.llmCredentials()
  if (!llm) return {}
  return { [llm.provider]: llm.credentials }
}

/**
 * The non-secret provider env for `provider` (AWS_REGION, Vertex project/
 * location, Azure endpoint/api-version), resolved from the live ConfigStore —
 * per-Host `host-<ref>-env` / `-env-secret` first, then process.env. Restricted
 * to the provider's declared non-secret names and kept in-process (never
 * written to process.env, so it cannot reach a tool subprocess). Undefined
 * without a ConfigStore (dev mode) → drivers read process.env.
 */
function hostProviderEnv(provider: string | undefined): ProviderEnvLookup | undefined {
  const store = configStore
  if (!store || !provider || !isLlmProvider(provider)) return undefined
  return providerEnvLookup(provider, name => store.get(name))
}

// ─── R5 — provider fallback ────────────────────────────────────────────────

/** Structured WARN on every failover switch (no secrets). */
function warnOnFailoverSwitch(event: FailoverSwitchEvent): void {
  logger.warn(
    {
      level: 'warn',
      event: 'llm_fallback_switch',
      fromProvider: event.from.provider,
      fromModel: event.from.model,
      toProvider: event.to.provider,
      toModel: event.to.model,
      reason: event.reason,
    },
    'Host runtime event'
  )
}

/**
 * Set `currentPolicy`/`failoverEngine` from the Host's `spec.llmPolicy`. The
 * engine is rebuilt (resetting sticky cooldown) only when the policy actually
 * changed, so an unrelated Host edit doesn't wipe an active failover state.
 */
function refreshFailoverPolicy(host: HostCRD): void {
  const next = parseLlmPolicy(host.spec.llmPolicy)
  const changed = JSON.stringify(next) !== JSON.stringify(currentPolicy)
  currentPolicy = next
  if (!next) {
    failoverEngine = null
    bootFallbackEntry = null
    return
  }
  if (!failoverEngine) {
    failoverEngine = new FailoverEngine(next, { onSwitch: warnOnFailoverSwitch })
  } else if (changed) {
    failoverEngine.setPolicy(next)
    bootFallbackEntry = null
  }
}

/**
 * The Secret dataKeys the failover policy needs loaded from the LLM Secret: each
 * fallback's explicit `credentialSlot` override PLUS every fallback provider's
 * normal slot dataKeys (for cross-provider fallbacks the active-provider load
 * never touches). Fed to the ConfigStore, exposed via `fallbackSlotValue` only.
 */
function fallbackCredentialSlotsFor(policy: LlmPolicy | null): string[] {
  if (!policy) return []
  const set = new Set<string>()
  for (const entry of policy.fallbacks) {
    if (entry.credentialSlot) set.add(entry.credentialSlot)
    if (isLlmProvider(entry.provider)) {
      for (const slot of descriptorFor(entry.provider).credentialSlots) set.add(slot.dataKey)
    }
  }
  return [...set]
}

/**
 * Build the credential bag for a fallback entry from the LIVE ConfigStore
 * fallback-slot values (same `chatllm-api-keys` Secret). The entry's optional
 * `credentialSlot` overrides the provider's PRIMARY slot source; the remaining
 * (multi-slot) slots read their normal dataKeys. Returns null when any required
 * slot is absent → the engine skips that entry.
 */
function buildFallbackCredentials(
  store: ConfigStore,
  entry: FallbackEntry
): ProviderCredentials | null {
  if (!isLlmProvider(entry.provider)) return null
  const slots = descriptorFor(entry.provider).credentialSlots
  const creds: ProviderCredentials = {}
  slots.forEach((slot, i) => {
    const dataKey = i === 0 && entry.credentialSlot ? entry.credentialSlot : slot.dataKey
    const value = store.fallbackSlotValue(dataKey)
    if (value) creds[slot.dataKey] = value
  })
  for (const slot of slots) {
    if (slot.required && !creds[slot.dataKey]) return null
  }
  return creds
}

/**
 * R5.3 — the fallback provider factory. Builds a fresh provider for `entry`
 * from the live ConfigStore keys (rotation-safe: rebuilt per attempt). Returns
 * null when unconstructible (missing slot / unknown provider). Shared by the
 * per-task/-compact wrappers (via {@link currentFailoverSupport}) and the boot
 * resolver.
 */
function buildFallbackProvider(entry: FallbackEntry): SingleTurnProvider | null {
  if (!configStore) return null
  const creds = buildFallbackCredentials(configStore, entry)
  if (!creds) return null
  return createLLMProvider(
    { [entry.provider]: creds },
    { provider: entry.provider as LlmProvider, name: entry.model },
    { env: hostProviderEnv(entry.provider) }
  )
}

/**
 * The current {@link ExecutorFailoverSupport} for the agent, or null when no
 * policy. The engine and the port builder MUST share one index space, so the
 * FULL policy is always used (never sliced): the engine iterates every target
 * and `buildFallbackPort(index)` indexes the same full `fallbacks` array. When
 * serving via a boot fallback (primary inconstructible), the earlier entries are
 * still unconstructible → `buildProvider` returns null and the engine skips
 * them; the boot entry (== the effective primary) may be retried once as a
 * harmless duplicate, then iteration advances to the later entries.
 */
function currentFailoverSupport(): {
  engine: FailoverEngine
  policy: LlmPolicy
  buildProvider: (entry: FallbackEntry) => SingleTurnProvider | null
  contextWindowForPair: (provider: string, model: string) => number | undefined
} | null {
  if (!failoverEngine || !currentPolicy) return null
  return {
    engine: failoverEngine,
    policy: currentPolicy,
    buildProvider: buildFallbackProvider,
    contextWindowForPair: (provider, model) =>
      contextWindowForModel(allowlistView(), provider, model),
  }
}

/**
 * R2 — the allowlist view for the resolver/endpoints. In dev mode (no
 * ConfigStore) present an unavailable allowlist so only the Host default is
 * permitted (degraded-explicit), consistent with real K8s bootstrap.
 */
const UNAVAILABLE_ALLOWLIST: AllowlistView = {
  allowlistAvailable: () => false,
  allowedModels: () => new Map(),
}
function allowlistView(): AllowlistView {
  return configStore ?? UNAVAILABLE_ALLOWLIST
}

// Read the live global catalog for physical attempts. The selectable subset
// remains enforced at selection admission, not expanded into a failover policy.
const resolveImageInput: ImageInputResolver = (provider, model) => {
  const view = allowlistView()
  const entry = view
    .allowedModels()
    .get(provider)
    ?.find(candidate => candidate.model === model)
  if (!entry) return undefined
  return { capability: entry.imageInput }
}

/**
 * T3a — the allowlist view the end-user-facing R2 model endpoints project/
 * validate against: the global {@link allowlistView} narrowed to this Host's
 * `spec.allowedModels` subset (live intersection; absent/empty = full global).
 * Only the user-selection surface (`GET /v1/runtime/models` + the
 * `applySessionModelSelection` write gate) uses this; the per-task resolver
 * (`resolveTaskModel`) and the R5 failover engine keep the unfiltered global
 * view BY DESIGN — `spec.allowedModels` gates only what a user may SELECT, not
 * what already-saved selections resolve to at execution time. Consequence: if an
 * operator NARROWS the subset to drop a pair a session already saved (still
 * globally enabled), `GET /v1/runtime/models` reports it `blocked`/fell-back
 * while the running task still serves it until the user re-selects. That model
 * stays globally allowed (no privilege escalation), and the write gate keeps
 * `modelSelections` from ever persisting an out-of-subset pair in the first
 * place. To make the subset an execution boundary too, switch this resolver to
 * `hostAllowlistView()` — deliberately NOT done here (out of R2 scope).
 */
function hostAllowlistView(): AllowlistView {
  return hostSubsetAllowlistView(allowlistView(), currentHost?.spec.allowedModels)
}

let shellClassifierCache: {
  fingerprint: string
  model: string
  caller: ShellClassifierCaller
} | null = null

/**
 * Dedicated shell classifier for a Host whose model provider is OpenAI. The
 * ConfigStore holds only the Host provider's credentials
 * (`apiKeysFromConfigStore`), so any other provider has no OpenAI key here.
 * Dev mode reads every provider's key from the env, so an OPENAI_API_KEY
 * there is used whatever the Host model. The chat model is not the judge. No
 * OpenAI key, or a provider that cannot be built, returns null and admission
 * keeps the chat or failover pair. The credential is hashed only as a cache
 * key and is never logged.
 */
function shellClassifierCaller(): ShellClassifierCaller | null {
  const keys = configStore ? apiKeysFromConfigStore(configStore) : currentKeys
  const credential = keys.openai?.['openai-api-key']
  if (typeof credential !== 'string' || credential.length === 0) {
    shellClassifierCache = null
    return null
  }
  const model = configuredShellClassifierModel(currentHost?.spec.approval?.shellClassifierModel)
  const fingerprint = createHash('sha256').update(credential).digest('hex')
  if (shellClassifierCache?.fingerprint === fingerprint && shellClassifierCache.model === model) {
    return shellClassifierCache.caller
  }
  const provider = createLLMProvider(
    keys,
    { provider: 'openai', name: model },
    { env: hostProviderEnv('openai') }
  )
  if (!provider) {
    // createLLMProvider already logged the construction failure.
    shellClassifierCache = null
    return null
  }
  const caller: ShellClassifierCaller = {
    provider,
    providerType: provider.getProviderType(),
    modelName: model,
  }
  shellClassifierCache = { fingerprint, model, caller }
  return caller
}

/**
 * R2.9(a) — build a provider instance for a specific model within the Host's
 * configured provider, reading the LIVE ConfigStore keys. Called per task by
 * {@link resolveTaskModel}, so a key rotation never reverts a session's
 * selection: the next task rebuilds with the new key. Returns null when no Host
 * model is configured or the key/provider is unavailable.
 */
function buildProviderForModel(model: string): SingleTurnProvider | null {
  const modelCfg = currentHost?.spec.model
  if (!modelCfg?.provider) return null
  const keys = configStore ? apiKeysFromConfigStore(configStore) : currentKeys
  return createLLMProvider(
    keys,
    { provider: modelCfg.provider, name: model },
    { env: hostProviderEnv(modelCfg.provider) }
  )
}

/**
 * The `(provider, model)` pair a task for these selections runs with, without
 * building a provider. The task model resolver and the session read both use
 * it, so a session view reports the pair admission judges.
 *
 * R5.10 — boot fallback: the primary is inconstructible, so the boot fallback
 * pair serves (cross-provider → ignore the session selection, R5.4). Otherwise
 * the session's model on the Host provider, resolved against the global
 * allowlist view like every task.
 */
function taskModelPair(
  selections: Record<string, string> | undefined
): { provider: string; model: string } | null {
  const modelCfg = currentHost?.spec.model
  if (!modelCfg?.provider || !modelCfg.name) return null
  if (bootFallbackEntry && currentProvider) {
    return { provider: bootFallbackEntry.provider, model: bootFallbackEntry.model }
  }
  const { model } = resolveSessionModel(
    allowlistView(),
    modelCfg.provider,
    modelCfg.name,
    selections
  )
  return { provider: modelCfg.provider, model }
}

/**
 * R2 — the per-task model resolver injected into the agent. Turns a session's
 * saved `{ provider → model }` selection into the concrete provider instance +
 * effective model + context window for the task. Falls back to the Host default
 * when the saved model is no longer allowed (blocked) or absent.
 */
function resolveTaskModel(
  selections: Record<string, string> | undefined
): ResolvedTaskModel | null {
  const modelCfg = currentHost?.spec.model
  const pair = taskModelPair(selections)
  if (!modelCfg || !pair) return null
  const { model } = pair
  const contextWindowTokens = contextWindowForModel(allowlistView(), pair.provider, model)
  // R5.10 — the boot fallback pair serves on the boot provider. The runtime
  // failover engine (currentFailoverSupport) still advances from here.
  if (bootFallbackEntry && currentProvider) {
    return { provider: currentProvider, model, contextWindowTokens }
  }
  // Hot-path short-circuit (review nit): when the resolution lands on the Host
  // default, reuse the process provider instead of constructing a fresh
  // instance per task. Rotation-safe: onChange rebuilds currentProvider too.
  if (model === modelCfg.name && currentProvider) {
    return { provider: currentProvider, model, contextWindowTokens }
  }
  const provider = buildProviderForModel(model)
  if (!provider) return null
  return { provider, model, contextWindowTokens }
}

interface OpenedConfigStore {
  store: ConfigStore
  /** The failover credential slots this store loads. */
  fallbackSlots: string[]
}

/**
 * (Re)create the ConfigStore for the current Host. Used at boot and on
 * Host CRD changes that flip `spec.secretRef` (which would also have
 * triggered a Deployment rollout in HCC, but we re-create here anyway
 * so a soft secretRef change without HCC also picks up correctly).
 */
async function openConfigStore(host: HostCRD): Promise<OpenedConfigStore> {
  const provider = host.spec.model?.provider ?? null
  const fallbackSlots = fallbackCredentialSlotsFor(currentPolicy)
  const store = new ConfigStore({
    namespace: config.namespace,
    hostRef: host.name,
    llmSecretRef: host.spec.secretRef ?? null,
    provider,
    connectionRef: host.spec.model?.connectionRef ?? null,
    allowlistConfigMapName: config.llmAllowlistConfigMapName,
    // R5 — load the failover policy's referenced credential slots from the same
    // LLM Secret (kept out of the effective env; read via fallbackSlotValue).
    fallbackCredentialSlots: fallbackSlots,
  })
  await store.start()
  return { store, fallbackSlots }
}

function installConfigStore(opened: OpenedConfigStore, host: HostCRD): void {
  const { store } = opened
  if (configStore && configStore !== store) configStore.stop()
  configStore = store
  configStoreFallbackSlots = opened.fallbackSlots
  currentKeys = apiKeysFromConfigStore(store)
  const provider = host.spec.model?.provider ?? null

  // R3.7 — non-disruptive signal: warn (+ metric) if this Host's configured
  // model is not in the operator allowlist. No enforcement here; the hard gate
  // lives in control-api/WRC. Re-checked on every allowlist reload below.
  signalHostModelAllowlist(store, host.spec.model)

  // Host → Environment edits (host-<ref>-env CM / -env-secret) fire only
  // `envChanged`. Rebuild the provider when one of ITS declared non-secret env
  // values (AWS_REGION, VERTEX_*, AZURE_OPENAI_*) actually changed; unrelated
  // env edits keep the live provider. The store is rebuilt on a provider change,
  // so the detector is per (store, provider).
  const providerEnvChanged =
    provider && isLlmProvider(provider)
      ? createProviderEnvChangeDetector(provider, name => store.get(name))
      : () => false

  // Hot reload: rebuild the LLM provider on key rotation. The agent receives
  // a swapped provider via setLLMProvider; in-flight requests finish on the
  // old client (already dispatched), the next task uses the new one.
  store.onChange(({ llmKeyChanged, envChanged, allowlistChanged }) => {
    // R3.7 — re-evaluate the Host model against the freshly-loaded allowlist.
    if (allowlistChanged && currentHost) signalHostModelAllowlist(store, currentHost.spec.model)
    // Always consult the detector on envChanged so its baseline tracks the
    // latest values even when a key rotation triggers the rebuild instead.
    const providerConfigChanged = envChanged && providerEnvChanged()
    if ((!llmKeyChanged && !providerConfigChanged) || !currentHost) return
    const keys = apiKeysFromConfigStore(store)
    currentKeys = keys
    const next = createLLMProvider(keys, currentHost.spec.model, {
      env: hostProviderEnv(currentHost.spec.model?.provider),
    })
    if (!next) {
      logger.error(
        {},
        '[Main] LLM provider rebuild failed after LLM config change — Host may be degraded'
      )
      return
    }
    currentProvider = next
    // R5.10 — the primary is now constructible again (key rotated/fixed): clear
    // any boot fallback so tasks resume on the primary, and clear the sticky
    // cooldown so the recovered primary is retried immediately instead of
    // waiting out a cooldown it never truly earned (the key was missing/invalid,
    // the provider was not "down"). Status stops reporting the boot fallback.
    bootFallbackEntry = null
    failoverEngine?.clearCooldown()
    if (agent) {
      agent.setLLMProvider(next, currentHost.spec.model?.name)
      logger.info(
        { llmKeyChanged, providerConfigChanged },
        '[Main] LLM provider rebuilt and re-attached to agent (LLM config changed)'
      )
    } else {
      logger.info({}, '[Main] LLM provider rebuilt (agent not ready yet, will use on init)')
    }
  })
}

async function ensureConfigStore(host: HostCRD): Promise<ConfigStore> {
  const opened = await openConfigStore(host)
  installConfigStore(opened, host)
  return opened.store
}

/**
 * Initialize or update the LLM provider based on host configuration.
 *
 * `llmConfigChanged` (R5.10) — set by `onHostChange` ONLY when the primary's
 * credential surface actually changed (secretRef/provider), so a recovered
 * primary can clear a sticky runtime cooldown. It is deliberately NOT set on
 * unrelated Host edits (channels/approval/personalization…), which also reinit
 * the provider but must NOT wipe an active cooldown (would defeat the V13
 * anti-flapping invariant). Boot callers omit it — the engine has no cooldown
 * yet, so clearing there would be a no-op.
 */
async function initializeProvider(
  host: HostCRD,
  keys: ApiKeys,
  opts?: { llmConfigChanged?: boolean }
): Promise<void> {
  currentKeys = keys

  logger.info({ host: host.spec.host }, '[Main] Initializing provider for host:')
  logger.info({ model: host.spec.model }, '[Main] Model config:')
  logger.info({ contextRef: host.spec.contextRef }, '[Main] Context ref:')

  currentProvider = createLLMProvider(keys, host.spec.model, {
    env: hostProviderEnv(host.spec.model?.provider),
  })
  bootFallbackEntry = null

  // R5.10 — boot with fallback (Q8 ratified): if the PRIMARY is inconstructible
  // at boot (key/slot absent), resolve the first constructible fallback entry
  // and serve by it (badge/metric/WARN from the first message). Degraded
  // `llm_key_missing` is reserved for when NO entry (primary nor fallbacks) is
  // constructible. A key that is present-but-invalid (401) is not detectable at
  // boot; it surfaces on the first task and the runtime failover handles it.
  let effectiveModel = host.spec.model?.name
  if (!currentProvider && currentPolicy?.fallbacks.length) {
    for (const entry of currentPolicy.fallbacks) {
      const provider = buildFallbackProvider(entry)
      if (!provider) continue
      currentProvider = provider
      bootFallbackEntry = entry
      effectiveModel = entry.model
      // servedBy status in boot-fallback mode is projected from
      // `bootFallbackEntry` directly (getStatus); the engine's runtime served
      // state is set by engine.run once tasks start.
      llmFallbackTotal.inc({
        from: `${host.spec.model?.provider ?? 'unknown'}/${host.spec.model?.name ?? 'unknown'}`,
        to: `${entry.provider}/${entry.model}`,
        reason: 'boot',
      })
      logger.warn(
        {
          level: 'warn',
          event: 'llm_fallback_boot',
          fromProvider: host.spec.model?.provider ?? null,
          fromModel: host.spec.model?.name ?? null,
          toProvider: entry.provider,
          toModel: entry.model,
        },
        'Host runtime event'
      )
      break
    }
  }

  if (currentProvider) {
    logger.info(
      {
        detail: bootFallbackEntry
          ? '[Main] LLM primary inconstructible — serving via boot fallback'
          : '[Main] LLM provider initialized successfully',
      },
      'Host runtime status'
    )

    // R5.10 — the primary's credentials just changed (secretRef/provider) and it
    // is constructible again while NOT in boot-fallback mode. Clear any sticky
    // RUNTIME cooldown the engine may still hold from a prior failure so the
    // recovered primary is retried on the very next task instead of waiting it
    // out. The `store.onChange` clearCooldown path (ensureConfigStore) only fires
    // on a key rotation of an ALREADY-built ConfigStore; a `secretRefChanged`
    // rebuilds the store fresh, so its onChange never runs for the fix — this is
    // the path that covers that gap. Gated on `llmConfigChanged` so an unrelated
    // Host edit (which also reinitializes the provider) does NOT wipe a still-
    // valid cooldown of a genuinely-down primary (anti-flapping, V13).
    if (!bootFallbackEntry && opts?.llmConfigChanged) {
      failoverEngine?.clearCooldown()
    }

    // Update agent with new provider
    if (agent) {
      agent.setLLMProvider(currentProvider, effectiveModel)
    }
  } else {
    logger.error({}, '[Main] Failed to initialize LLM provider')
  }
}

/**
 * Publish this host's approval policy and sub-agents switch (see
 * publishHostPolicies). Effective tools stay
 * `spec.approval || CLERUM_APPROVAL_CONFIG`. The ceiling and the channel switch
 * read `spec.approval` alone, except dev mode, which passes the env config. The
 * approver policy in the channel cap reads the effective policy.
 * Runs before credential reconciliation so a later event cannot be overwritten
 * by an older completion.
 */
function publishApproval(host: HostCRD): void {
  if (!agent) return
  publishHostPolicies(agent, host, {
    approvalConfig: config.approvalConfig,
    devMode: config.devMode,
    knownNativeToolNames,
    httpAllowlist: config.nativeTool.httpAllowlist,
  })
}

const mcpFleetCoordinator = new AuthoritativeMcpFleetCoordinator(
  DEFAULT_MCP_FLEET_RECONCILE_MAX_CONCURRENCY,
  DEFAULT_MCP_FLEET_RECONCILE_MAX_CONCURRENCY,
  true
)

/**
 * Admit development MCP servers independently.
 *
 * McpManager.addServer propagates connection failures so production fleet
 * reconciliation can leave a failed revision retryable. Development startup
 * has no authoritative polling loop, so one unavailable optional server must
 * not prevent the remaining servers or the host itself from starting.
 */
export async function admitDevelopmentMcpServers(
  servers: McpServerInfo[],
  manager: Pick<McpManager, 'addServer'>
): Promise<void> {
  for (const server of servers) {
    try {
      await manager.addServer(server)
    } catch (error) {
      logger.error(
        { name: server.name, err: error },
        '[Main] Dev MCP server admission failed; continuing:'
      )
    }
  }
}

/**
 * Idle timeout (ms) for oauth grantScope='user' partitions. Bounds revocation
 * latency for a revoked grant (mini-spec §6): an idle per-user connection is
 * evicted after this window; a live one keeps its short-lived access token.
 */
const OAUTH_USER_PARTITION_IDLE_MS = 15 * 60 * 1000
/** Hard cap on live oauth-user partitions per manager (LRU eviction beyond it). */
const OAUTH_USER_PARTITION_MAX = 500

/**
 * Build the per-connection token-provider factory used by the McpManager for
 * oauth servers. Static servers do NOT use this (the manager builds their static
 * provider from the revision-locked getAuthToken route). The sabor is read from
 * the HCC v2 inventory field `server.authKind` (mini-spec §3.2) — never from
 * `auth.type`/`oauth.grantScope`, which the v2 contract no longer emits:
 *
 *  - authKind='oauth-user', principal=userId  → broker (server, {userId})
 *  - authKind='oauth-user', principal=SHARED   → token-less representative
 *  - authKind='oauth-context', principal=any    → broker (server, {}); control-api
 *    resolves the shared grant from the authenticated Host's context (its
 *    `spec.contextRef`, bound server-side), so mcp-host transports NO context
 *    identity (invariant I1).
 *  - anything else (static/none/absent)         → token-less; manager owns static.
 *
 * The broker is reached via the workflow-approval gateway (decision #6/B): a
 * POST-only L7 allowlisted location, NOT a new direct egress to control-api.
 */
function createMcpTokenProviderFactory(): McpTokenProviderFactory {
  return (server: McpServerInfo, principal: McpPrincipal): McpTokenProvider => {
    if (server.authKind === 'oauth-context') {
      // Shared identity — one broker grant per (server, context). control-api
      // takes the context from the authenticated Host's binding (authoritative),
      // so mcp-host omits the contextId entirely.
      return createBrokerTokenProvider(server, {}, brokerTokenProviderDeps())
    }
    if (server.authKind === 'oauth-user') {
      if (principal.kind === 'user') {
        return createBrokerTokenProvider(
          server,
          { userId: principal.userId },
          brokerTokenProviderDeps()
        )
      }
      // SHARED principal on a per-user oauth server = catalog representative.
      return staticTokenProvider(undefined)
    }
    // static / none / absent authKind: static providers are built by the manager.
    return staticTokenProvider(undefined)
  }
}

/**
 * Broker deps shared by every per-connection token provider: reads the gateway
 * URL and mcp-host control JWT at call time (so token rotation is picked up).
 * See mcp/brokerTokenProvider.ts for the fail-closed contract.
 *
 * The control JWT has a ~10 min TTL and is rotated in-pod by the workflow-auth
 * self-refresh, which persists the rotated value to the runtime state file. The
 * config value (env / mounted Secret file) is only the boot seed and is NOT
 * rotated at that cadence, so reading it alone yields a 401 from the broker once
 * the first token expires. Read the live persisted source on every call, exactly
 * like core/tools/workflowTokenProvider.ts does for the workflow broker tools;
 * loadPersistedWorkflowControlToken falls back to the config seed when the state
 * file does not exist yet (early boot, dev mode) or fails its runtime-binding /
 * freshness checks. An empty result normalizes to undefined so the broker keeps
 * failing closed instead of sending `Bearer `.
 */
export function brokerTokenProviderDeps(): BrokerTokenProviderDeps {
  return {
    gatewayUrl: () => config.mcpHostGatewayUrl,
    controlToken: () => {
      // No seed at all => fail closed. Calling loadPersistedWorkflowControlToken
      // with '' reaches its "no fallback binding to compare against" branch,
      // where ANY persisted token with well-formed binding claims is accepted
      // without being cross-checked against the pod's mounted identity. The seed
      // is what makes that cross-check possible, so without it there is nothing
      // to validate the state file against and the broker must send nothing.
      const seed = workflowControlTokenFromConfig()?.trim()
      if (!seed) return undefined
      return loadPersistedWorkflowControlToken(seed) || undefined
    },
    // Reactive recovery on a control-api 401, same as every sibling consumer
    // (setupUsageReporting wires `refreshOnUnauthorized: () => refreshWithRecovery(auth)`
    // into UsageReporter / GovernedRunReporter / ApprovalPromptHistoryClient).
    // Reading `runtimeAuth` at call time — not capturing it — matters: the broker
    // factory is built during MCP init, which can run before setupUsageReporting
    // assigns it. Without the shared auth there is nothing to refresh, and the
    // broker keeps its previous behaviour of throwing on 401.
    refreshControlToken: async () => {
      const auth = runtimeAuth
      if (!auth) return
      await refreshWithRecovery(auth)
    },
  }
}

function ensureAuthenticatedContextMapperClient(): ContextMapperClient {
  if (contextMapperClient) return contextMapperClient
  if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
  if (!runtimeAuth) {
    throw new Error('MCP Host runtime authentication is required for HCC inventory')
  }
  const auth = runtimeAuth
  contextMapperClient = getContextMapperClient({
    getAccessToken: () => auth.accessToken,
    refreshOnUnauthorized: () => refreshWithRecovery(auth),
    onCallerAuthorizationFailure: status => revokeMcpAuthority(`caller_${status}`, true),
  })
  return contextMapperClient
}

export { createMcpAuthorityStalenessDeadline, isMcpAuthorityStale }

type McpAuthorityPollFailureCallbacks = Pick<
  HandleMcpAuthorityPollFailureOptions,
  'revoke' | 'onCallerAuthorizationRejected' | 'onInventoryAuthorityRevoked' | 'onUnavailable'
>

/**
 * Build the fail-closed polling options from the live main-process state.
 * Keeping this adapter explicit gives the wiring a small, deterministic test
 * seam instead of leaving the staleness/revocation callbacks as an untested
 * inline object inside the timer callback.
 */
export function createMcpAuthorityPollFailureOptions(
  dependencies: McpAuthorityPollFailureCallbacks & {
    getManager: () => unknown | null
    lastSuccessAt: () => number
    now?: () => number
  }
): HandleMcpAuthorityPollFailureOptions {
  return {
    hasPublishedManager: () => dependencies.getManager() !== null,
    lastSuccessAt: dependencies.lastSuccessAt,
    now: dependencies.now ?? Date.now,
    maxStalenessMs: config.hccAuthorityMaxStalenessMs,
    revoke: dependencies.revoke,
    onCallerAuthorizationRejected: dependencies.onCallerAuthorizationRejected,
    onInventoryAuthorityRevoked: dependencies.onInventoryAuthorityRevoked,
    onUnavailable: dependencies.onUnavailable,
  }
}

const mcpAuthorityStalenessDeadline = createMcpAuthorityStalenessDeadline(
  config.hccAuthorityMaxStalenessMs,
  () => {
    if (!isShuttingDown && !config.devMode && mcpManager) {
      revokeMcpAuthority('authority_stale_deadline', true)
    }
  }
)

function recordMcpAuthoritySuccess(successAt: number = Date.now()): void {
  mcpAuthorityLastSuccessAt = successAt
  if (!config.devMode) mcpAuthorityStalenessDeadline.recordSuccess(successAt)
}

/**
 * Revoke the complete locally-published MCP authority before awaiting any
 * transport cleanup. A fresh poller may recover later with a newly verified
 * Host JWT and live Host -> Context grant snapshot.
 */
function revokeMcpAuthority(reason: string, restartPolling: boolean): void {
  revokeMcpAuthorityState({
    reason,
    restartPolling,
    invalidateInitialization: () => {
      mcpInitializationGeneration += 1
    },
    stopPolling: stopContextMapperPolling,
    clearStalenessDeadline: () => mcpAuthorityStalenessDeadline.clear(),
    withdrawManager: () => {
      const closingManager = mcpManager
      mcpManager = null
      return closingManager
    },
    clearServerState: () => {
      lastServerState = new Map()
    },
    clearLastSuccess: () => {
      mcpAuthorityLastSuccessAt = 0
    },
    coordinator: mcpFleetCoordinator,
    onCleanupFailure: () =>
      logger.error({ reason: reason }, '[Main] MCP authority cleanup failed (reason=)'),
    onRevoked: () => logger.warn({ reason: reason }, '[Main] MCP authority revoked (reason=)'),
    shouldRestartPolling: () => !isShuttingDown && !config.devMode,
    startPolling: startContextMapperPolling,
  })
}

async function initializeMcpServers(): Promise<void> {
  logger.info({}, '[Main] Initializing authenticated MCP server inventory')
  const initializationGeneration = ++mcpInitializationGeneration
  const isInitializationCurrent = (): boolean =>
    !isShuttingDown && mcpInitializationGeneration === initializationGeneration

  const replaceFleet = async (inventory: HostInventory): Promise<void> => {
    const previousManager = mcpManager
    await replaceAuthoritativeMcpFleet({
      servers: inventory.servers,
      previousManager,
      createManager: () =>
        new McpManager(
          config.mcpProxyEnabled ? config.mcpProxyUrl : undefined,
          undefined,
          createMcpTokenProviderFactory(),
          {
            grantExistence: (queries, { timeoutMs }) =>
              checkGrantExistence({ ...brokerTokenProviderDeps(), timeoutMs }, queries),
            userPartitionMax: OAUTH_USER_PARTITION_MAX,
            catalogBootstrap: config.mcpCatalogBootstrap,
          }
        ),
      getAuthToken: async (serverName, expectedRevision) => {
        return ensureAuthenticatedContextMapperClient().getAuthToken(serverName, expectedRevision)
      },
      installFleet: (nextManager, nextServerState) => {
        nextManager.setContextDescription(inventory.contextDescription)
        mcpManager = nextManager
        lastServerState = nextServerState
        recordMcpAuthoritySuccess()
        agent?.setMcpManager(nextManager)
      },
      coordinator: mcpFleetCoordinator,
      onColdStartPublished: () => ensureContextMapperPolling(),
      isPreviousManagerCurrent: () => mcpManager === previousManager,
      isFleetLifecycleCurrent: isInitializationCurrent,
    })
  }

  // In production mode, fetch an authoritative snapshot before replacing the
  // current fleet. An unavailable Context Mapper leaves the prior state intact.
  if (!config.devMode) {
    const client = ensureAuthenticatedContextMapperClient()

    await runAuthoritativeMcpInitialization({
      client,
      replaceFleet,
      isCurrent: isInitializationCurrent,
    })
  } else {
    await replaceFleet({ servers: [] })
  }

  // Successful discovery always installs a manager, including an
  // authoritative HTTP 200 empty snapshot.
  if (!mcpManager) {
    throw new Error('MCP manager was not installed after authoritative discovery')
  }
  const connectedServers = mcpManager.getConnectedServers()
  logger.info(
    {
      detail: config.devMode
        ? `[Main] Connected to ${connectedServers.length} MCP server(s)`
        : `[Main] Published the initial MCP fleet manager with ${connectedServers.length} currently connected server(s); background reconciliation may still be in progress`,
    },
    'Host runtime status'
  )

  if (connectedServers.length > 0) {
    const tools = mcpManager.getAllTools()
    logger.info({ length: tools.length }, '[Main] Total tools available:')
  }

  // Update agent with MCP manager
  if (agent) {
    agent.setMcpManager(mcpManager)
  }
}

/**
 * The body of one context-mapper poll, with the module state it reads passed
 * in, so tests run the real order of checks (#1491): a cold start retries the
 * authoritative initialization; otherwise the snapshot is fetched, published
 * only into the manager that was current when the poll started, and success
 * is recorded only while that manager is still current. Any failure goes to
 * `onFailure`.
 */
export async function runContextMapperPoll<M>(deps: {
  getManager: () => M | null
  isShuttingDown: () => boolean
  initialize: () => Promise<void>
  pollServers: () => Promise<HostInventory>
  reconcile: (inventory: HostInventory, manager: M) => Promise<void>
  recordSuccess: () => void
  onFailure: (error: unknown) => void
}): Promise<void> {
  try {
    // Cold-start discovery failures intentionally leave the manager unset.
    // Retry the authoritative initialization instead of declaring an empty
    // fleet or permanently no-oping every reconciliation tick.
    const manager = deps.getManager()
    if (!manager) {
      await deps.initialize()
      return
    }

    await pollAuthoritativeMcpSnapshotIfCurrent({
      poll: deps.pollServers,
      // A delayed fetch may resolve after shutdown or after a manager swap.
      // Never publish that stale snapshot into a closed/retired manager.
      isCurrent: () => !deps.isShuttingDown() && deps.getManager() === manager,
      reconcile: inventory => deps.reconcile(inventory, manager),
    })
    if (!deps.isShuttingDown() && deps.getManager() === manager) {
      deps.recordSuccess()
    }
  } catch (error) {
    deps.onFailure(error)
  }
}

type ContextMapperPollManager = Parameters<typeof reconcileAuthoritativeMcpSnapshot>[0]['manager'] &
  Pick<McpManager, 'setContextDescription'>

/**
 * The module state one context-mapper poll reads and writes. This module
 * binds the poll to its live state when it loads; a test passes its own, so
 * the adapter below is the code both run.
 */
export type ContextMapperPollState<M extends ContextMapperPollManager> = {
  getClient: () => Pick<ContextMapperClient, 'pollServers' | 'getAuthToken'> | null
  getManager: () => M | null
  isShuttingDown: () => boolean
  initialize: () => Promise<void>
  getServerState: () => Map<string, string>
  coordinator: AuthoritativeMcpFleetCoordinator
  recordSuccess: () => void
  lastSuccessAt: () => number
  revoke: (reason: string, restartPolling: boolean) => void
}

/**
 * Bind the poll body (runContextMapperPoll) to the state of one process:
 * which client is polled, which manager and server state the snapshot is
 * reconciled into, what records a success, and what a failure revokes.
 */
export function createContextMapperPoll<M extends ContextMapperPollManager>(
  state: ContextMapperPollState<M>
): () => Promise<void> {
  return async () => {
    if (!state.getClient()) return

    await runContextMapperPoll<M>({
      getManager: () => state.getManager(),
      isShuttingDown: () => state.isShuttingDown(),
      initialize: () => state.initialize(),
      pollServers: () => state.getClient()!.pollServers(),
      reconcile: (inventory, manager) => {
        // Before the first await, while the manager is known to be current: a
        // slow connector must not delay it or bring it back to a closed fleet.
        manager.setContextDescription(inventory.contextDescription)
        return reconcileAuthoritativeMcpSnapshot({
          servers: inventory.servers,
          manager,
          serverState: state.getServerState(),
          getAuthToken: (serverName, expectedRevision) =>
            state.getClient()!.getAuthToken(serverName, expectedRevision),
          coordinator: state.coordinator,
        })
      },
      recordSuccess: () => state.recordSuccess(),
      onFailure: error =>
        handleMcpAuthorityPollFailure(
          error,
          createMcpAuthorityPollFailureOptions({
            getManager: () => state.getManager(),
            lastSuccessAt: () => state.lastSuccessAt(),
            revoke: (reason, restartPolling) => state.revoke(reason, restartPolling),
            onCallerAuthorizationRejected: () =>
              logger.warn({}, '[Main] HCC poll rejected caller authority'),
            onInventoryAuthorityRevoked: () =>
              logger.warn({}, '[Main] HCC inventory no longer resolves live Host authority'),
            onUnavailable: () =>
              logger.error({}, '[Main] HCC authority poll failed (reason=unavailable)'),
          })
        ),
    })
  }
}

/**
 * The live module state the context-mapper poll is bound to when this module
 * loads. Documented limit (#1491): these bindings read module-private
 * variables that no test can set, and their types accept null or an empty
 * value, so the type checker does not detect a binding to the wrong variable.
 * Tests check recordSuccess, lastSuccessAt and revoke through this object
 * (main.contextMapperPollAdapter.test.ts, A7), and initialize, getClient and
 * getManager (main.contextDescription.test.ts); the others are not covered.
 */
export const contextMapperPollState: ContextMapperPollState<McpManager> = {
  getClient: () => contextMapperClient,
  getManager: () => mcpManager,
  isShuttingDown: () => isShuttingDown,
  initialize: () => initializeMcpServers(),
  getServerState: () => lastServerState,
  coordinator: mcpFleetCoordinator,
  recordSuccess: () => recordMcpAuthoritySuccess(),
  lastSuccessAt: () => mcpAuthorityLastSuccessAt,
  revoke: (reason, restartPolling) => revokeMcpAuthority(reason, restartPolling),
}

/**
 * Poll context-mapper for McpServer changes.
 */
const pollContextMapper = createContextMapperPoll(contextMapperPollState)

/**
 * Serialize periodic polling while coalescing any number of overlapping ticks
 * into at most one trailing run. This keeps reconciliation bounded without
 * losing the latest post-flight snapshot opportunity.
 */
export function createCoalescedPollRunner(poll: () => Promise<void>): {
  trigger(): void
  stop(): void
} {
  let inFlight = false
  let trailing = false
  let stopped = false

  const trigger = (): void => {
    if (stopped) return
    if (inFlight) {
      trailing = true
      return
    }

    inFlight = true
    void poll()
      .catch(error => {
        logger.error({ err: error }, '[Main] Context Mapper poll runner failed:')
      })
      .finally(() => {
        inFlight = false
        if (trailing && !stopped) {
          trailing = false
          trigger()
        }
      })
  }

  return {
    trigger,
    stop: () => {
      stopped = true
      trailing = false
    },
  }
}

/**
 * Start polling context-mapper for McpServer changes.
 */
export function startContextMapperPolling(): void {
  if (isShuttingDown) return
  // Re-entry replaces the complete producer/runner pair. Stopping only the
  // runner would leave the previous interval dispatching into the new runner.
  stopContextMapperPolling()

  logger.info(
    { contextMapperPollInterval: config.contextMapperPollInterval },
    '[Main] Starting context-mapper polling (interval: ms)'
  )

  contextMapperPollRunner = createCoalescedPollRunner(() => pollContextMapper())
  contextMapperPollTimer = setInterval(() => {
    contextMapperPollRunner?.trigger()
  }, config.contextMapperPollInterval)
}

export function ensureContextMapperPolling(): void {
  if (isShuttingDown || (contextMapperPollTimer && contextMapperPollRunner)) return
  startContextMapperPolling()
}

/**
 * Stop polling context-mapper.
 */
export function stopContextMapperPolling(): void {
  if (contextMapperPollTimer) {
    logger.info({}, '[Main] Stopping context-mapper polling')
    clearInterval(contextMapperPollTimer)
    contextMapperPollTimer = null
  }
  contextMapperPollRunner?.stop()
  contextMapperPollRunner = null
}

// Guards against a slow grant-existence batch overlapping the next tick: a
// sweep in flight makes the following tick a no-op rather than stacking a
// second concurrent batch (the tick cadence < the fetch timeout in the worst
// case).
let grantRevocationSweepInFlight = false

/**
 * Hot-revocation grant-sweep (mini-spec 13 §4.1/§4.2). On the eviction timer's
 * cadence, ask control-api whether the manager's live OAuth partitions still
 * have a grant, and evict the ones that no longer do. control-api is the sole
 * authority (D4): mcp-host asks, never recomputes "connected".
 *
 * Fail-OPEN on any transient error (unconfigured gateway/token, 5xx/timeout/403,
 * network): `checkGrantExistence` throws, we conserve EVERY partition, and the
 * 15-min idle-evict remains the backstop. Only a definitive `exists:false`
 * evicts. In-flight is respected inside `evictRevokedPartitions` exactly as in
 * the idle sweep — a partition with a live tool call is skipped this tick and
 * re-evaluated next tick, never queued for deferred eviction.
 */
async function runGrantRevocationSweep(manager: McpManager): Promise<void> {
  if (grantRevocationSweepInFlight) return
  const partitions = manager.listLiveOAuthPartitions()
  if (partitions.length === 0) return
  grantRevocationSweepInFlight = true
  try {
    const results = await checkGrantExistence(
      brokerTokenProviderDeps(),
      buildGrantExistenceQueries(partitions)
    )
    // A lifecycle swap (context change / revocation) may have replaced the
    // manager while the batch was in flight; the successor sweeps its own
    // partitions next tick. Never mutate a superseded manager.
    if (mcpManager !== manager) return
    const evicted = manager.evictRevokedPartitions(selectRevokedPartitionKeys(partitions, results))
    if (evicted > 0) {
      logger.info({ evicted: evicted }, '[Main] Grant-sweep evicted revoked oauth MCP partition(s)')
    }
  } catch (err: unknown) {
    // Fail-OPEN: a control-api/gateway blip must not tear down live sessions.
    // The thrown error never carries a token (see grantExistenceClient).
    logger.warn(
      { err: err },
      '[Main] MCP grant-revocation sweep failed; conserving partitions (fail-open):'
    )
  } finally {
    grantRevocationSweepInFlight = false
  }
}

/**
 * Start periodic MCP status heartbeat. Keeps `observedAt` fresh on every
 * connected server and classifies tools/list failures without interrupting
 * the connection (spec §4.5, §7.1).
 */
function startMcpStatusHeartbeat(): void {
  if (mcpStatusHeartbeat) return
  const interval = config.mcpStatusHeartbeatInterval
  const timeoutMs = config.mcpStatusHeartbeatTimeoutMs
  logger.info(
    { interval: interval, timeoutMs: timeoutMs },
    '[Main] Starting MCP status heartbeat (interval: ms, timeout: ms)'
  )
  mcpStatusHeartbeat = new McpStatusHeartbeat({
    intervalMs: interval,
    timeoutMs,
    getRefresher: () => mcpManager,
    onError: (err: unknown) => {
      logger.error({ err: err }, '[Main] MCP status heartbeat failed:')
    },
  })
  mcpStatusHeartbeat.start()
  // Evict idle oauth grantScope='user' partitions on the heartbeat's cadence.
  // SHARED/static/representative partitions are exempt (manager.evictIdleUserPartitions).
  mcpPartitionEvictionTimer = setInterval(() => {
    if (!mcpManager) return
    try {
      const evicted = mcpManager.evictIdleUserPartitions(
        OAUTH_USER_PARTITION_IDLE_MS,
        OAUTH_USER_PARTITION_MAX
      )
      if (evicted > 0) {
        logger.info({ evicted: evicted }, '[Main] Evicted idle oauth per-user MCP partition(s)')
      }
    } catch (err: unknown) {
      logger.error({ err: err }, '[Main] MCP per-user partition eviction failed:')
    }
    // Then the hot-revocation grant-sweep (mini-spec 13): ask control-api whether
    // the live OAuth partitions still have a grant and evict the revoked ones.
    // Async + self-guarded; fails open on any error (see runGrantRevocationSweep).
    void runGrantRevocationSweep(mcpManager)
  }, interval)
}

function stopMcpStatusHeartbeat(): void {
  if (mcpStatusHeartbeat) {
    logger.info({}, '[Main] Stopping MCP status heartbeat')
    mcpStatusHeartbeat.stop()
    mcpStatusHeartbeat = null
  }
  if (mcpPartitionEvictionTimer) {
    clearInterval(mcpPartitionEvictionTimer)
    mcpPartitionEvictionTimer = null
  }
}

/**
 * Handle host configuration change.
 */
/**
 * Resolve the current Host's installed-hook references (§8.2) into runtime
 * descriptors and apply them to the agent. Live-callable: run at boot, on every
 * Host change (onHostChange), on a referenced-LlmHook change (LlmHookWatcher),
 * and on a periodic backstop tick — so an admin edit takes effect without a pod
 * restart.
 */
async function applyResolvedGuardrails(): Promise<void> {
  if (!agent) return
  const hostGuardrails = currentHost?.spec.guardrails ?? config.guardrailsConfig
  const resolved = await resolveGuardrailHookDescriptors(hostGuardrails, {
    getLlmHook,
    llmHooksNamespace: config.llmHooksNamespace,
  }).catch(err => {
    logger.error(
      { err: err },
      '[Main] Guardrail hook resolution failed; running without installed hooks:'
    )
    return []
  })
  agent.setGuardrailsConfig(withResolvedHookDescriptors(hostGuardrails, resolved))
}

/**
 * Host watch handler. Exported so tests drive this handler, not a copy of it.
 */
export async function onHostChange(host: HostCRD): Promise<void> {
  logger.info({ name: host.name }, '[Main] Host configuration changed:')

  const contextChanged =
    currentHost !== null && currentHost.spec.contextRef !== host.spec.contextRef
  const { providerChanged, secretRefChanged, modelChanged, connectionRefChanged } =
    hostPrimaryLlmBindingChanged(
      currentHost
        ? {
            provider: currentHost.spec.model?.provider,
            name: currentHost.spec.model?.name,
            connectionRef: currentHost.spec.model?.connectionRef,
            secretRef: currentHost.spec.secretRef,
          }
        : null,
      {
        provider: host.spec.model?.provider,
        name: host.spec.model?.name,
        connectionRef: host.spec.model?.connectionRef,
        secretRef: host.spec.secretRef,
      }
    )

  if (contextChanged) {
    // The old Context's authority must disappear before any asynchronous Host
    // reconciliation. HCC derives the new Context from the authenticated Host,
    // so discovery can restart independently while provider state catches up.
    revokeMcpAuthority('context_changed', false)
    startMcpInitializationInBackground({
      initialize: () => initializeMcpServers(),
      afterInitialAttempt: () => ensureContextMapperPolling(),
    })
  }

  // R5 — refresh the failover policy BEFORE (re)building the ConfigStore so the
  // fallback credential slots are loaded. The slots are compared with the ones
  // the installed store holds, and provider/secretRef/connectionRef with the
  // committed Host, so an event that overlaps an uncommitted rebuild still
  // rebuilds when the installed store does not match it.
  const stagedStores = new Map<HostCRD, OpenedConfigStore>()
  await applyHostChange(host, {
    gate: hostEventGate,
    publishApproval,
    ensureConfigStore: async eventHost => {
      refreshFailoverPolicy(eventHost)
      const fallbackSlotsChanged =
        JSON.stringify(configStoreFallbackSlots) !==
        JSON.stringify(fallbackCredentialSlotsFor(currentPolicy))
      if (
        !configStore ||
        providerChanged ||
        secretRefChanged ||
        connectionRefChanged ||
        fallbackSlotsChanged
      ) {
        logger.info(
          {},
          '[Main] Rebuilding ConfigStore (provider/secretRef/connectionRef/failover slots changed)'
        )
        stagedStores.set(eventHost, await openConfigStore(eventHost))
      }
    },
    commitHost: eventHost => {
      const staged = stagedStores.get(eventHost)
      if (staged) {
        installConfigStore(staged, eventHost)
        // Only an installed store leaves the map; one whose install threw is
        // stopped by the cleanup below.
        stagedStores.delete(eventHost)
      } else if (configStore) currentKeys = apiKeysFromConfigStore(configStore)
      currentHost = eventHost
      // R5.10 — only a primary credential-surface change may clear a sticky
      // runtime cooldown. A stale completion does not reach this assignment.
      return initializeProvider(eventHost, currentKeys, {
        llmConfigChanged: secretRefChanged || providerChanged || connectionRefChanged,
      }).then(async () => {
        // PMC-2 — the cached `stable` tier embeds the model+provider runtime line
        // (see DefaultPromptBuilder). A model/provider/secretRef swap must invalidate
        // the prompt cache REGARDLESS of personalization, otherwise the next turn
        // keeps serving the OLD model:/provider: line until eviction.
        if (providerChanged || secretRefChanged || modelChanged || connectionRefChanged) {
          promptCache?.invalidateAll('model_change')
        }
        if (workspaceProvider && eventHost.spec.personalization?.enabled) {
          try {
            await workspaceProvider.collectiveWorkspace.applyAdminIdentityFiles(
              eventHost.spec.personalization
            )
            // T2.2 §5.7 — identity files just got rewritten; drop every cached
            // `parts` so the next turn rebuilds the `stable` tier from the new
            // identity content.
            promptCache?.invalidateAll('identity_reconciled')
            logger.info({}, '[Main] Identity files reconciled from CRD')
          } catch (err) {
            logger.error({ err: err }, '[Main] Failed to apply identity files:')
          }
        }
        // Re-resolve guardrails so a Host.spec.guardrails edit takes effect
        // without a restart (§8.2 "resolution is live").
        await applyResolvedGuardrails()
      })
    },
  }).finally(() => {
    // Runs on success and on a throw. A store this event opened but never
    // installed is stopped so its watches do not stay live: a newer event
    // committed first, or the commit threw before the install finished. The
    // store in use is never stopped here. The rejection still propagates.
    for (const abandoned of stagedStores.values()) {
      if (abandoned.store !== configStore) abandoned.store.stop()
    }
    stagedStores.clear()
  })
}

/**
 * Handle host deletion.
 */
function onHostDelete(): void {
  logger.info({}, '[Main] Host CRD deleted, shutting down')
  revokeMcpAuthority('host_deleted', false)
  currentHost = null
  currentProvider = null
  process.exit(1)
}

/**
 * Build the shared McpHostRuntimeAuth and the UsageReporter once. Skips
 * silently when the runtime-token env vars aren't set (dev mode without
 * HCC/WRC) — features that need auth degrade to "disabled" individually.
 */
function setupUsageReporting(): void {
  if (!agent || !currentHost) return
  if (usageReporter) return // already wired

  if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
  if (!runtimeAuth) {
    logger.info({}, '[Main] LLM usage reporting disabled — MCP_HOST_RUNTIME_* env not set')
    return
  }

  const auth = runtimeAuth
  // Keep the runtime-auth chain alive even when this host is idle, so an
  // unconsumed refresh token never expires beyond grace into an unrecoverable
  // pod that HCC cannot detect as NotReady.
  startRuntimeAuthProactiveRefresh(auth)
  governedRunReporter = createGovernedRunReporter(config.governedTracingEnabled, {
    baseUrl: auth.baseUrl,
    getAccessToken: () => auth.accessToken,
    refreshOnUnauthorized: () => refreshWithRecovery(auth),
  })
  usageReporter = new UsageReporter({
    baseUrl: auth.baseUrl,
    getAccessToken: () => auth.accessToken,
    refreshOnUnauthorized: () => refreshWithRecovery(auth),
  })

  // host_ref must match the runtime JWT's hostRefs[0]. HCC stamps the
  // actual Host CRD name there; control-api rejects usage batches that
  // drift from that claim.
  agent.setUsageReporter(usageReporter, {
    host_ref: auth.hostRef,
    context_ref: currentHost.spec.contextRef ?? null,
    llm_secret_name: currentHost.spec.secretRef ?? null,
  })
  if (governedRunReporter) agent.setGovernedRunReporter(governedRunReporter)
  agent.setApprovalPromptHistoryClient(
    new ApprovalPromptHistoryClient({
      baseUrl: auth.baseUrl,
      getAccessToken: () => auth.accessToken,
      refreshOnUnauthorized: () => refreshWithRecovery(auth),
      enabled: config.approvalPromptHistoryEnabled,
      maxBytes: config.approvalPromptHistoryMaxBytes,
    })
  )
  logger.info(
    { name: currentHost.name, baseUrl: auth.baseUrl },
    '[Main] LLM usage reporting wired (host=, gateway=)'
  )

  // P1 token budgets (§5.1) — reuse the SAME shared McpHostRuntimeAuth (bearer +
  // auto-refresh) and base URL the UsageReporter posts through. Gated on the
  // flag; the per-task wiring in SessionProcessor is gated too, so flag-off is a
  // true no-op with no network.
  if (config.budgetsEnabled) {
    const budgetClient = new BudgetClient({
      baseUrl: auth.baseUrl,
      getAccessToken: () => auth.accessToken,
      refreshOnUnauthorized: () => refreshWithRecovery(auth),
    })
    // host_ref MUST be auth.hostRef (the Host CRD name in the runtime JWT),
    // the same value usage is recorded under (see setUsageReporter above). Using
    // currentHost.spec.host instead would not match usage_events.host_ref, so a
    // host-scoped budget would silently never match — a block-budget bypass.
    agent.setBudgetCheck(budgetClient, () =>
      currentHost
        ? {
            host_ref: auth.hostRef,
            context_ref: currentHost.spec.contextRef ?? null,
            llm_secret_name: currentHost.spec.secretRef ?? null,
          }
        : null
    )
    logger.info({}, '[Main] Token budget enforcement wired (CLERUM_BUDGETS_ENABLED=true)')
  }
}

/**
 * Resolve the absolute path where `state.db` should live. D3 §1.2 precedence:
 * `CLERUM_SESSION_DB_DIR` (the workspace PVC root, injected by HCC) → explicit
 * `CLERUM_SESSION_DB_PATH` → the workspace PVC → tmpdir fallback (dev/test
 * only; forbidden — throws — under the stateless lifecycle).
 */
function resolveSessionDbPath(): string {
  const memoryCfg = currentHost?.spec.memory || config.memory
  const wp = memoryCfg?.workspacePath ?? config.memory.workspacePath
  return resolveSessionDbPathFrom({
    statelessLifecycle: config.statelessLifecycle,
    sessionDbDir: config.sessionDbDir,
    sessionDbPath: config.sessionDbPath,
    workspaceMemoryEnabled: memoryCfg?.enabled === true,
    workspacePath: wp ?? '',
    tmpFallbackPath: path.join(require('node:os').tmpdir(), 'clerum-state.db'),
  })
}

/**
 * Build the conversation store handle (and wire the cold-start loader when
 * SQLite is enabled). Returns null when the operator is still on the legacy
 * `memory` mode — main.ts keeps the default in-memory store inside the
 * agent's ConversationManager.
 */
async function initializeConversationStore(): Promise<ConversationStoreHandle | null> {
  if (!agent) return null
  if (config.sessionStoreMode === 'memory') {
    logger.info({}, '[Main] Conversation store: memory (legacy fallback)')
    return null
  }

  const dbPath = resolveSessionDbPath()
  const memoryCfg = currentHost?.spec.memory || config.memory
  if (!memoryCfg?.enabled) {
    logger.warn(
      { dbPath: dbPath },
      '[Main] SQLite state will be ephemeral — workspace memory is disabled. dbPath='
    )
  }

  // D3 §1.1 — durability barrier (PRAGMA synchronous = FULL): always on under
  // the stateless lifecycle; always-on Hosts opt in via CLERUM_DB_BARRIER_MODE=full.
  const barrierMode = config.statelessLifecycle || config.dbBarrierModeFull
  const handle = createConversationStore({
    mode: config.sessionStoreMode,
    dbPath,
    cacheSize: config.conversationCacheSize,
    syncTimeoutMs: config.dbPersistSyncTimeoutMs,
    asyncTimeoutMs: config.dbPersistAsyncTimeoutMs,
    stallTimeoutMs: config.dbWorkerStallTimeoutMs,
    checkpointEveryWrites: config.dbCheckpointEveryWrites,
    heartbeatMs: config.dbWorkerHeartbeatMs,
    pendingApprovalTtlMs: config.pendingApprovalTtlMs,
    barrierMode,
    onWriteAcked: () => sessionCatalogPublisher?.nudge(),
    onPersistFailure: exitOnPersistFailure(() => isShuttingDown, {
      // Flush buffered usage and governed-run events before the exit 1.
      // Marking the Host as shutting down keeps a SIGTERM during the flush
      // from starting the graceful shutdown path as a second, concurrent
      // shutdown.
      beforeExit: async () => {
        isShuttingDown = true
        usageReporter?.stop()
        governedRunReporter?.stop()
        await Promise.all([usageReporter?.drain(), governedRunReporter?.drain()])
      },
      beforeExitTimeoutMs: PERSIST_FAILURE_FLUSH_TIMEOUT_MS,
    }),
  })

  agent.setConversationStore(handle.store)
  logger.info(
    {
      detail:
        `[Main] Conversation store mode=${handle.mode} dbPath=${dbPath} ` +
        `cacheSize=${config.conversationCacheSize} barrierMode=${barrierMode ? 'full' : 'normal'}`,
    },
    'Host runtime status'
  )

  // Wire the cold-start loader so `agent.bootstrap()` (called below) can
  // pull pending_approvals from durable storage before SessionProcessor
  // accepts new traffic (boot order P1-010 §16.3).
  const spilloverResolver =
    spilloverStorage !== null ? new FsSpilloverResolver({ storage: spilloverStorage }) : undefined
  const loader = new SqliteColdStartLoader(handle.store, {
    spilloverResolver,
    onExpired: entry => {
      logger.warn(
        { request_id: entry.request_id },
        '[Main] Cold-start: dropping approval {request_id} — spillover ref expired'
      )
    },
  })
  agent.setColdStartLoader(loader)

  return handle
}

/**
 * The agent state machine, with the per-task sources it reads from this
 * module.
 */
function createAgent(queue: MessageQueue, lifecycle: TaskLifecycle): AgentStateMachine {
  const created = new AgentStateMachine(queue, lifecycle, {
    maxTaskDuration: config.agentMaxTaskDuration,
    maxToolCallsPerTask: config.agentMaxToolCallsPerTask,
    autoStart: true,
    taskDelay: config.agentTaskDelay,
    approvalTimeout: config.agentApprovalTimeout,
  })

  // R2 — inject the per-task model resolver. Closes over the module globals
  // (currentHost + configStore) so it always reads the live keys/allowlist; a
  // key rotation or allowlist reload is picked up on the next task with no
  // re-wiring.
  created.setTaskModelResolver(resolveTaskModel)
  created.setImageInputResolver(resolveImageInput)
  created.setAgentNameProvider(() => currentHost?.spec.host)

  // R5 — inject the provider-fallback support. Closes over the module globals
  // (currentPolicy/failoverEngine/bootFallbackEntry + configStore) so each task
  // reads the live policy + sticky failover state. Null when no policy.
  created.setFailoverSupport(currentFailoverSupport)
  created.setShellClassifierProvider(shellClassifierCaller)
  created.setPendingTaskResults(pendingTaskResults)
  return created
}

/**
 * Initialize the message queue and agent.
 */
async function initializeAgent(): Promise<void> {
  logger.info({}, '[Main] Initializing message queue and agent')

  // Create message queue
  messageQueue = new MessageQueue(config.agentMaxQueueSize)
  activityHub = new HostActivityHub(config.activityBufferSize, config.activityMaxEventBytes)

  // Create TaskLifecycle and inject into message queue (Phase A.6 dual-write)
  taskLifecycle = new TaskLifecycle()
  messageQueue.setLifecycle(taskLifecycle)

  // Create agent state machine. Set once here (the agent is created once).
  agent = createAgent(messageQueue, taskLifecycle)

  logger.info(
    {
      agentTaskDelay: config.agentTaskDelay,
      agentMaxTaskDuration: config.agentMaxTaskDuration,
      agentMaxToolCallsPerTask: config.agentMaxToolCallsPerTask,
      agentMaxQueueSize: config.agentMaxQueueSize,
      agentApprovalTimeout: config.agentApprovalTimeout,
    },
    '[Main] Agent config: taskDelay=ms, maxTaskDuration=ms, maxToolCalls=, maxQueueSize=, approvalTimeout=ms'
  )

  // Phase 6: publish approval once. Host changes publish again from onHostChange,
  // before credential reconciliation. initializeProvider does not.
  const approvalCfg = currentHost?.spec.approval || config.approvalConfig
  if (currentHost) publishApproval(currentHost)
  else {
    // Defensive default with no production producer: both boot paths
    // (startDevMode, startProductionMode) set `currentHost` before
    // `initializeAgent()`. Outside dev mode `hostLoaded` is false here, so the
    // ceiling would read manual until the first Host event.
    agent.setApprovalConfig(
      approvalCfg,
      config.devMode ? config.approvalConfig : undefined,
      config.devMode
    )
    validateApprovalConfig(approvalCfg, knownNativeToolNames, config.nativeTool.httpAllowlist)
  }

  // Guardrails (spec §5/§6) — resolve installed-hook references (§8.2) into
  // runtime descriptors so the LLM lane actually calls the hook pods.
  await applyResolvedGuardrails()
  if (!guardrailResolveTimer) {
    guardrailResolveTimer = setInterval(
      () => void applyResolvedGuardrails(),
      GUARDRAIL_RESOLVE_INTERVAL_MS
    )
  }
  logger.info(
    {
      detail: config.enableApproval ? 'ENABLED' : 'DISABLED',
      detail1: approvalCfg?.defaultPolicy || 'none/cli_only',
    },
    '[Main] Approval system: (policy: )'
  )

  // Shell-tool subprocesses see the ConfigStore user-env snapshot at spawn
  // time. `userEnvSnapshot()` deliberately omits the LLM provider key —
  // that key is read in-process by the LLM client and has no business in a
  // child shell. The output sanitizer (configured via secretEntriesProvider
  // below) still includes it as defense-in-depth, so any path that does
  // print the value gets it redacted before it leaves mcp-host.
  agent.setDynamicEnvProvider(() => agentToolEnvProvider(configStore))
  agent.setSecretEntriesProvider(() => configStore?.listSecretEntries() ?? [])
  agent.setActionAuthorityCheckpoint(async binding => {
    const auth = runtimeAuth
    if (!auth) return 'unavailable'
    const result = await checkpointMcpHostActionAuthority(binding, auth)
    return runtimeActionCheckpointDecision(result)
  })

  const gfsRuntime = await bootstrapGfsRuntime(config.nativeTool.workspacePath)
  gfsWorkspaceProvider = gfsRuntime.workspaceProvider
  gfsDownloadStore = gfsRuntime.store
  gfsRuntimeStop = () => gfsRuntime.stop()
  agent.setGfsWorkspaceProvider(gfsWorkspaceProvider)
  agent.setGfsDownloadStore(gfsDownloadStore)

  // Phase 7–8: Create WorkspaceService when memory is enabled
  const memoryCfg = currentHost?.spec.memory || config.memory
  if (memoryCfg?.enabled) {
    const workspacePath = memoryCfg.workspacePath ?? config.memory.workspacePath ?? './workspace'
    workspaceProvider = new ScopedWorkspaceProvider(workspacePath)
    agent.setWorkspaceProvider(workspaceProvider)
    logger.info({ workspacePath: workspacePath }, '[Main] Workspace memory enabled at:')

    // Dev mode has no Host CRD watch, so apply env-sourced personalization here.
    // In production, the Host watch also applies this path on every CRD update.
    const personalizationCfg = currentHost?.spec.personalization || config.personalization
    if (personalizationCfg?.enabled) {
      workspaceProvider.collectiveWorkspace
        .applyAdminIdentityFiles(personalizationCfg)
        .then(() => {
          // T2.2 §5.7 — boot-time apply runs BEFORE the PromptCache is
          // constructed (further down in initializeAgent), so this `?.` is
          // intentionally a no-op today. The runtime reconcile path lives
          // in `onHostChange` and fires the actual invalidation there.
          promptCache?.invalidateAll('identity_reconciled')
        })
        .catch(err => {
          logger.error({ err: err }, '[Main] Failed to apply identity files at startup:')
        })
    }

    // T1.5 — Tool-result spillover. Persists oversized tool outputs under
    // `${workspacePath}/spillover/<task_id>/<tool_call_id>.json`. The
    // workspace PVC is also the natural lifetime boundary for the blobs
    // (same Pod lifetime + same TTL semantics). When memory is disabled we
    // simply skip the feature; the loop ships content inline.
    if (config.toolSpilloverEnabled) {
      spilloverStorage = new SpilloverStorage({
        workspacePath,
        thresholdBytes: config.toolSpilloverThresholdBytes,
        ttlMs: config.spilloverTtlMs,
        gcIntervalMs: config.spilloverGcIntervalMs,
      })
      // Lazy boot sweep (best-effort; failures are logged inside).
      spilloverStorage.sweep().catch(err => {
        logger.error({ err: err }, '[Main] Spillover boot sweep failed (non-fatal):')
      })
      spilloverStorage.startGc()
      agent.setSpilloverStorage(spilloverStorage)
      logger.info(
        {
          toolSpilloverThresholdBytes: config.toolSpilloverThresholdBytes,
          spilloverTtlMs: config.spilloverTtlMs,
        },
        '[Main] Spillover storage enabled (threshold=B, ttl=ms)'
      )
    }
  }

  // Create cron scheduler and inject into agent
  cronScheduler = new CronScheduler(messageQueue, { statelessLifecycle: config.statelessLifecycle })
  agent.setCronScheduler(cronScheduler)

  // Wire activity events (agent, queue, core events -> activity hub)
  wireActivityEvents(agent, messageQueue, publishActivity)

  // Set providers if already initialized
  if (currentProvider) {
    agent.setLLMProvider(currentProvider, currentHost?.spec.model?.name)
  }
  if (mcpManager) {
    agent.setMcpManager(mcpManager)
  }

  // LLM usage reporting — wires the bounded ring buffer + 60s flusher to
  // POST /api/v1/internal/usage/llm/events through the workflow-approval
  // gateway. Disabled silently when the runtime token env vars aren't
  // injected (dev mode without HCC/WRC).
  setupUsageReporting()

  // Create SessionProcessor for session-based dispatch.
  // AgentStateMachine now delegates to per-task TaskExecutors, making concurrent
  // execution safe. Default maxConcurrent=3, configurable via CLERUM_MAX_CONCURRENT_SESSIONS.
  const maxConcurrent = parseInt(process.env.CLERUM_MAX_CONCURRENT_SESSIONS || '3', 10)
  sessionProcessor = new SessionProcessor({
    maxConcurrent,
    taskDelayMs: config.agentTaskDelay,
    executor: async (task: Task) => {
      return agent!.executeTask(task)
    },
    lifecycle: taskLifecycle!,
    // P1 token budgets (§5.1, §5.3): wire the pre-task check + denial delivery
    // ONLY when the flag is on so flag-off dispatch keeps its synchronous,
    // network-free path.
    ...(config.budgetsEnabled
      ? {
          checkTaskBudget: (task: Task) => agent!.checkTaskBudget(task),
          onBudgetDenied: (task: Task, reason?: string) => agent!.handleBudgetDenied(task, reason),
        }
      : {}),
  })
  agent.setSessionProcessor(sessionProcessor)

  wireCronDispatch(cronScheduler, {
    sessionProcessor,
    pendingCronResults,
    sanitizeAttachments,
    cronResultsInFlight,
  })

  // Cron×stateless drained-gauge race fix: clear the in-flight marker on the
  // task's terminal lifecycle transition. On success this fires AFTER the cron
  // responseCallback has stored the result in pendingCronResults (which then
  // pins the gauge on its own), closing the window without double-counting; on
  // failure/cancel it fires with no result produced, correctly unpinning. A
  // non-cron task's id is simply never in the set, so this is a cheap no-op for
  // channel/sync/async tasks.
  taskLifecycle!.on('transition', (event: TransitionEvent) => {
    if (isTerminal(event.to)) {
      cronResultsInFlight.delete(event.taskId)
    }
  })

  // T2.1 — Construct the durable conversation store (no-op in `memory`
  // mode) and wire the SqliteColdStartLoader before bootstrap. This MUST
  // happen before agent.bootstrap() so pending_approvals can rehydrate.
  conversationStoreHandle = await initializeConversationStore()

  // Issue #1640 (X3/X4) — Construct Host-owned PVC channel attachment store,
  // initialize it from the attachment inventory (X704: quota totals and blob
  // owners, orphan `.bin` removal), clean up orphan `.partial` files from any
  // previous crash, and schedule periodic expiry sweeps. Fails closed in
  // `memory` sessionStoreMode.
  const attachmentWorkspaceRoot =
    memoryCfg?.workspacePath ?? config.memory.workspacePath ?? config.nativeTool.workspacePath
  channelAttachmentStore = new ChannelAttachmentStore({
    hostWorkspaceRoot: attachmentWorkspaceRoot,
    sessionStoreMode: config.sessionStoreMode,
    maxFileBytes: config.channelAttachmentMaxBytes,
  })
  agent.setChannelAttachmentStore(channelAttachmentStore)
  if (channelAttachmentStore.isAvailable() && conversationStoreHandle) {
    const activeAttachmentStore = channelAttachmentStore
    const activeConversationStore = conversationStoreHandle.store
    if (activeConversationStore.listChannelAttachmentInventory) {
      await prepareChannelAttachmentStoreAtBoot(activeAttachmentStore, {
        listChannelAttachmentInventory:
          activeConversationStore.listChannelAttachmentInventory.bind(activeConversationStore),
      })
    }
    if (activeConversationStore.sweepExpiredChannelAttachments) {
      const sweeper = {
        sweepExpiredChannelAttachments:
          activeConversationStore.sweepExpiredChannelAttachments.bind(activeConversationStore),
      }
      channelAttachmentSweepTimer = setInterval(() => {
        void activeAttachmentStore
          .sweepExpired(sweeper, { partialGraceWindowMs: 5 * 60 * 1000 })
          .catch(err => {
            logger.warn(
              { err },
              '[Main] Channel attachment periodic expiry sweep failed (non-fatal):'
            )
          })
      }, CHANNEL_ATTACHMENT_SWEEP_INTERVAL_MS)
      channelAttachmentSweepTimer.unref()
    }
  }

  // T3.1 — Session search. Requires SQLite persistence (the FTS5 index lives
  // there) AND the feature flag. In `memory` mode there is no `persistQueue`
  // so the tool/endpoint simply stay unregistered.
  const persistQueue = conversationStoreHandle?.persistQueue
  if (config.sessionSearchEnabled && persistQueue) {
    sessionSearchService = new SessionSearchService({ persistQueue })
    agent.setSessionSearchService(sessionSearchService)

    // Boot-only retention sweep (T3.1 §8). Failures are non-fatal so a
    // corrupt DB does not block traffic — the metric / log surfaces the issue.
    // Awaited before bootstrap: the sweep runs in batches that delete an
    // expired session's messages before the session row, so no load may run
    // between them. It therefore counts against the Host startup window.
    try {
      const deleted = await sessionSearchService.sweepRetention(config.searchRetentionDays)
      logger.info(
        {
          event: 'search_retention_sweep',
          deleted_sessions: deleted,
          retention_days: config.searchRetentionDays,
        },
        'Host runtime event'
      )
    } catch (err) {
      logger.error({ err: err }, '[Main] Session search retention sweep failed (non-fatal):')
    }
    logger.info(
      { searchRetentionDays: config.searchRetentionDays },
      '[Main] Session search enabled (retentionDays=)'
    )
  }

  // T2.2 — Process-wide system-prompt cache. Built unconditionally so the
  // observer counters surface invalidation reasons even when the cache flag
  // is OFF (still RAM-cheap: empty map when nobody calls set). Hooks
  // `onEvict` on the conversation store so dropping a session from the LRU
  // also drops its prompt cache entry.
  if (workspaceProvider) {
    const cache = new PromptCache({
      onInvalidate: (key, reason) => {
        clerumPromptCacheInvalidationsTotal.inc({ reason })
        logger.info({ key: key, reason: reason }, '[PromptCache] invalidate sessionKey= reason=')
      },
    })
    promptCache = cache
    conversationStoreHandle?.store?.onEvict?.(sessionKey => cache.drop(sessionKey))
    agent.setPromptCache(cache)
    logger.info(
      { detail: config.promptCacheEnabled ? 'on' : 'off' },
      '[Main] Prompt cache wired (flag=)'
    )
  }

  // P.3 invariant #3: rehydrate pending_approvals from durable storage
  // BEFORE SessionProcessor accepts new traffic. No-op when the cold-start
  // loader is still the NoOp default (memory mode).
  //
  // Fail closed: accepting traffic with durable approvals present but no
  // reconstructed executor would strand decisions and break trace continuity.
  await agent.bootstrap()

  // Start the agent
  agent.start()
  cronScheduler.start()

  logger.info({}, '[Main] Agent and cron scheduler started')
}

// R2 — thin wrapper that injects live process state (current Host model config,
// allowlist snapshot, conversation manager) into the shared, dependency-injected
// `applySessionModelSelectionCore`. Both the `POST /v1/runtime/model` route
// (`handleSetModel`) and the piggybacked `message.model` path in
// `handleIncomingMessage` go through here so they cannot diverge.
function applySessionModelSelection(
  userSub: string,
  hostRef: string,
  chatId: string | undefined,
  model: string,
  expectedRevision?: number,
  options?: SessionModelSelectionOptions
): Promise<SetModelResult> {
  return applySessionModelSelectionCore(
    {
      modelCfg: currentHost?.spec.model,
      // T3a — validate the requested model against the host SUBSET
      // (spec.allowedModels ∩ global), not the full global. Covers both the
      // `POST /v1/runtime/model` route and the piggybacked `message.model` write.
      allowlistView: hostAllowlistView(),
      convManager: agent!.getConversationManager(),
    },
    userSub,
    hostRef,
    chatId,
    model,
    expectedRevision,
    options
  )
}

// Spec 15 Fase B — thin wrapper that injects the conversation manager into the
// shared `applySessionTitleCore` (sanitize/validate title, resolve by exact key
// scoped to the user, overwrite `sessions.title`). `agentName` is the rpc
// channelId slot (matches the session-read routes), not the Agent instance.
function applySessionTitle(
  userSub: string,
  agentName: string,
  chatId: string,
  title: string
): Promise<SetTitleResult> {
  return applySessionTitleCore(
    { convManager: agent!.getConversationManager() },
    userSub,
    agentName,
    chatId,
    title
  )
}

/**
 * The session views' title redactor. It also redacts a helper card's display
 * name and input preview wherever a client reads the card: the session views,
 * a task-result poll and a synchronous message's response.
 */
const redactTitle = createSessionTitleRedactor(operatorSecretEntries)

/**
 * A helper sub-agent's open card of this task as a client reads it, or
 * undefined when none is open. Built on each read from the broker and never
 * stored; once the card is decided, expires or is withdrawn, the broker no
 * longer returns it.
 */
function helperCardApproval(
  taskId: string,
  redact: (text: string) => string
): MessageResponse['approval'] {
  const helperCard = agent?.openHelperCardForTask(taskId)
  if (!helperCard) return undefined
  return projectHelperCardTaskResultApproval(taskId, helperCard.card, helperCard.userId, redact)
}

/** Test seam: the synchronous message timeout. Undefined keeps the handler's default. */
let syncMessageTimeoutMs: number | undefined

/**
 * Handle incoming message from channel-reader.
 *
 * Two-phase response for approval flow:
 * - Phase 1: If a tool needs approval, resolve immediately with status "waiting_approval"
 *   and the notification text. Channel-reader sends the notification to the user.
 *   A helper sub-agent's card that is the turn's first card resolves it the same
 *   way, as a task-result poll shows that card.
 * - Phase 2: After approval/denial, the final response is stored in pendingTaskResults
 *   for channel-reader to poll via GET /task/:id/result.
 */
const incomingDelivery = new IncomingDelivery()

function dispatchIncomingMessage(
  message: IncomingMessage,
  options?: { async?: boolean }
): MessageResponse | Promise<MessageResponse> {
  const handler = new IncomingMessageHandler(message, {
    messageQueue: messageQueue!,
    agent,
    pendingTaskResults,
    getModel: () => currentHost?.spec.model?.name || 'unknown',
    sanitizeAttachments,
    sessionProcessor: sessionProcessor ?? undefined,
    taskLifecycle: taskLifecycle!,
    ...(syncMessageTimeoutMs !== undefined ? { timeoutMs: syncMessageTimeoutMs } : {}),
    ...(agent
      ? {
          helperCards: {
            events: agent.getCoreEvents(),
            approval: taskId => helperCardApproval(taskId, redactTitle),
          },
        }
      : {}),
  })

  if (options?.async) {
    return handler.executeAsync()
  }

  return handler.execute()
}

async function handleIncomingMessage(
  message: IncomingMessage,
  options?: { async?: boolean }
): Promise<MessageResponse> {
  // Issue #1640 (X11, R82/R88): resolve live `linkedUserId` BEFORE
  // `incomingDelivery.run` / `messageQueue.admit` for external channel messages
  // carrying `providerIdentity` or `channelAttachmentIds`, and stamp
  // `admittedLinkedUserId` so `deliveryKeyOf`, `TaskRecord`, and `TaskExecutor`
  // all bind to the verified caller identity.
  let effectiveMessage = message
  if (
    isExternalChannelType(message.channelType) &&
    (message.providerIdentity || (message.channelAttachmentIds?.length ?? 0) > 0)
  ) {
    const model = currentHost?.spec.model?.name || 'unknown'
    const provider = currentHost?.spec.model?.provider ?? 'unknown'
    const deniedText =
      workflowAccessDeniedResponseForMessage(message) ??
      'Could not verify this channel conversation for your Clerum account.'
    if (!message.providerIdentity) {
      return {
        success: false,
        status: 'completed',
        response: deniedText,
        error: {
          code: 'CHANNEL_IDENTITY_UNRESOLVED',
          message: deniedText,
          retryable: false,
          provider,
        },
        model,
      }
    }
    const identity = message.providerIdentity
    try {
      const { callerContext } = await resolveProviderWorkflowCallerContext(
        message,
        { channelProfile: false },
        key => process.env[key],
        message.traceContext
      )
      const liveLinkedUserId = callerContext?.targetUserId?.trim() ?? ''
      if (!liveLinkedUserId) {
        await agent?.reconcileChannelIdentity({
          medium: identity.medium,
          workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
          providerUserId: identity.providerUserId,
          channelScope: null,
          liveLinkedUserId: null,
        })
        return {
          success: false,
          status: 'completed',
          response: deniedText,
          error: {
            code: 'CHANNEL_IDENTITY_UNRESOLVED',
            message: deniedText,
            retryable: false,
            provider,
          },
          model,
        }
      }
      await agent?.reconcileChannelIdentity({
        medium: identity.medium,
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
        providerUserId: identity.providerUserId,
        channelScope: null,
        liveLinkedUserId,
      })
      effectiveMessage = { ...message, admittedLinkedUserId: liveLinkedUserId }
    } catch (error) {
      const kind = classifyAuthorizationFailureDetailed(error)
      if (kind === 'account_unresolved' || kind === 'channel_access_denied') {
        await agent?.reconcileChannelIdentity({
          medium: identity.medium,
          workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
          providerUserId: identity.providerUserId,
          channelScope: kind === 'channel_access_denied' ? identity.providerChannelId : null,
          liveLinkedUserId: null,
          communicationChannelRef:
            kind === 'channel_access_denied' ? communicationChannelRefForIdentity(identity) : null,
        })
        return {
          success: false,
          status: 'completed',
          response: deniedText,
          error: {
            code: 'CHANNEL_IDENTITY_UNRESOLVED',
            message: deniedText,
            retryable: false,
            provider,
          },
          model,
        }
      }
      logResolveFailure(kind, identity, {
        fields: { channelType: message.channelType, err: error },
        message:
          '[Main] Transient error resolving external-channel sender identity before admission:',
      })
      return {
        success: false,
        error: {
          code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE',
          message: 'Unable to verify sender identity right now. Please try again.',
          retryable: true,
          provider,
        },
        model,
      }
    }
  }

  if (!messageQueue) return prepareIncomingMessage(effectiveMessage, options)
  return incomingDelivery.run(
    effectiveMessage,
    messageQueue,
    () => prepareIncomingMessage(effectiveMessage, options),
    () => dispatchIncomingMessage(replayedIncomingMessage(effectiveMessage), options)
  )
}

// Issue #666 — file references are re-authorized with the Host's own GFS
// token. The scope is read per message, as the tool registry reads it per
// registration; the retry budget is the admission deadline, not a tool timeout.
const fileReferenceGfsEnv = { get: (key: string): string | undefined => process.env[key] }
const fileReferenceGfsGate = createFileReferenceGfsGate({
  inspectScopes: () => inspectGfsToolScopes(fileReferenceGfsEnv),
  approvalTools: () => (currentHost?.spec.approval || config.approvalConfig)?.tools,
  client: createGfscClient(fileReferenceGfsEnv, {
    maxRetryWaitMs: VISUAL_INPUT_LIMITS.validationTimeoutMs,
  }),
  logger,
})

const prepareIncomingMessage = createIncomingAdmission({
  limits: {
    maxCount: INCOMING_ATTACHMENT_MAX_COUNT,
    maxBytes: config.attachmentMaxBytes,
    maxFileBytes: config.attachmentFileMaxBytes,
  },
  queueReady: () => Boolean(messageQueue),
  degradedReason: computeDegradedReason,
  hostProvider: () => currentHost?.spec.model?.provider,
  getConversationByKey: (key, userId) =>
    agent!.getConversationManager().getSessionByKeyForUserAsync(key, userId),
  resolveTaskModel,
  resolveImageInput,
  applySessionModelSelection,
  dispatch: dispatchIncomingMessage,
  getConversationManager: () => agent!.getConversationManager(),
  approvalSnapshot: () => agent!.approvalSnapshot(),
  fileReferenceGfs: fileReferenceGfsGate,
  gfsSurfaceRuntimeCapability: message => {
    const callerRootBinding = resolveCallerRootBinding(gfsWorkspaceProvider, message)
    if (callerRootBinding.failureCode) {
      logger.warn(
        {
          component: 'gfs-runtime',
          event: 'gfs_caller_root_unavailable',
          code: callerRootBinding.failureCode,
        },
        'GFS caller workspace unavailable; managed delivery and shell stay disabled'
      )
    }
    const callerWorkspacePath = callerRootBinding.root
    const shellApprovalEnabled =
      (currentHost?.spec.approval || config.approvalConfig)?.tools?.shell_exec !== false
    const workspaceFile = Boolean(
      config.enableApproval &&
      message.sender &&
      gfsDownloadStore?.isAvailable() &&
      callerWorkspacePath &&
      shellApprovalEnabled
    )
    return {
      workspaceFile,
      localExecutor: workspaceFile,
      // Visual support is decided per physical provider attempt, never here.
      visual: false,
    }
  },
  logger,
})

function sourceMatchesRuntimeCaller(
  source: { channelType?: string | null; channelId?: string | null; sender?: string | null },
  caller?: RuntimeCallerContext
): boolean {
  if (!caller) return false

  if (caller.caller === 'rpc-proxy') {
    return source.channelType === 'rpc' && !!caller.userId && source.sender === caller.userId
  }

  return (
    source.channelType === caller.channelType &&
    source.channelId === caller.channelId &&
    source.sender === caller.sender
  )
}

function logRuntimeOwnershipMismatch(
  route: string,
  taskId: string,
  caller: RuntimeCallerContext,
  source: { channelType?: string | null; channelId?: string | null; sender?: string | null }
): void {
  logger.warn(
    {
      event: 'runtime_task_ownership_mismatch',
      route,
      taskId,
      caller: caller.caller,
      callerUserId: caller.userId ?? null,
      callerChannelType: caller.channelType ?? null,
      callerChannelId: caller.channelId ?? null,
      callerSender: caller.sender ?? null,
      taskChannelType: source.channelType ?? null,
      taskChannelId: source.channelId ?? null,
      taskSender: source.sender ?? null,
    },
    'Host runtime event'
  )
}

function runtimeCallerCanReadTask(
  taskId: string,
  caller: RuntimeCallerContext | undefined,
  route: string
): boolean {
  if (!caller) return false

  // A reader caller reads only tasks of its own channel, so it names a
  // non-empty channel type other than rpc. A Desktop task has channel type
  // rpc and is read through rpc-proxy.
  if (caller.caller !== 'rpc-proxy' && readerChannelRefused(caller.channelType)) {
    logger.warn(
      {
        event: 'runtime_reader_channel_refused',
        route,
        taskId,
        caller: caller.caller,
        callerChannelType: caller.channelType ?? null,
      },
      'Host runtime event'
    )
    return false
  }

  const pending = pendingTaskResults.get(taskId)
  if (pending) {
    const matches = sourceMatchesRuntimeCaller(pending.source, caller)
    if (!matches) logRuntimeOwnershipMismatch(route, taskId, caller, pending.source)
    return matches
  }

  const record = taskLifecycle?.get(taskId)
  if (!record) return false

  const source = {
    channelType: record.submittedChannelType,
    channelId: record.submittedChannelId,
    sender: record.submittedBy,
  }
  const matches = sourceMatchesRuntimeCaller(source, caller)
  if (!matches) logRuntimeOwnershipMismatch(route, taskId, caller, source)
  return matches
}

/**
 * Handle task result polling: channel-reader after an approval flow, and an
 * rpc-proxy client (the Desktop or an API client) for its own `rpc` task.
 *
 * The stored entry answers first: the parent's own card (`waiting_approval`)
 * or the final result. While the parent runs, a helper sub-agent's open card
 * has no stored entry; the poll then shows that card as `waiting_approval`,
 * built at read time from the broker, so a client that reads no progress
 * stream still gets the request id to decide. The read check runs first, so
 * only a caller that may read the task sees its card. `redact` is the
 * session views' title redactor, which also redacts a helper card there.
 */
async function handleTaskResult(
  taskId: string,
  caller: RuntimeCallerContext | undefined,
  redact: (text: string) => string
): Promise<MessageResponse | null> {
  if (!runtimeCallerCanReadTask(taskId, caller, 'task_result')) return null

  const result = pendingTaskResults.get(taskId)
  if (result) {
    // Issue #1640 (X11/R79): re-verify live linked identity on ALL external
    // channel pendingTaskResults statuses (waiting_approval, completed, failed)
    // before returning any response, attachments, or approval payload.
    if (
      isExternalChannelType(result.source.channelType) &&
      (result.linkedUserId || result.providerIdentity)
    ) {
      const provider = currentHost?.spec.model?.provider ?? 'unknown'
      if (!result.linkedUserId || !result.providerIdentity) {
        pendingTaskResults.delete(taskId)
        return {
          success: false,
          status: 'completed',
          error: {
            code: 'approval_identity_revoked',
            message: 'Your channel account link is no longer active.',
            retryable: false,
            provider,
          },
          model: result.model,
        }
      }
      const identity = result.providerIdentity
      try {
        const { callerContext: liveContext } = await resolveProviderWorkflowCallerContext(
          {
            content: '',
            channelType: identity.medium,
            channelId: result.source.channelId,
            sender: result.source.sender,
            timestamp: new Date().toISOString(),
            messageId: `task-result-verify-${taskId}`,
            hostRef: identity.providerTarget?.hostRef || currentHost?.name || config.hostName,
            providerIdentity: identity,
          },
          { channelProfile: false },
          key => process.env[key]
        )
        const liveLinkedUserId = liveContext?.targetUserId?.trim() ?? ''
        if (!liveLinkedUserId) {
          pendingTaskResults.delete(taskId)
          await agent?.reconcileChannelIdentity({
            medium: identity.medium,
            workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
            providerUserId: identity.providerUserId,
            channelScope: null,
            liveLinkedUserId: null,
          })
          return {
            success: false,
            status: 'completed',
            error: {
              code: 'approval_identity_revoked',
              message: 'Your channel account link is no longer active.',
              retryable: false,
              provider,
            },
            model: result.model,
          }
        }
        if (liveLinkedUserId !== result.linkedUserId) {
          pendingTaskResults.delete(taskId)
          await agent?.reconcileChannelIdentity({
            medium: identity.medium,
            workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
            providerUserId: identity.providerUserId,
            channelScope: null,
            liveLinkedUserId,
          })
          return {
            success: false,
            status: 'completed',
            error: {
              code: 'approval_identity_mismatch',
              message: 'Your channel account link changed.',
              retryable: false,
              provider,
            },
            model: result.model,
          }
        }
      } catch (error) {
        const kind = classifyAuthorizationFailureDetailed(error)
        if (kind === 'account_unresolved' || kind === 'channel_access_denied') {
          pendingTaskResults.delete(taskId)
          await agent?.reconcileChannelIdentity({
            medium: identity.medium,
            workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
            providerUserId: identity.providerUserId,
            channelScope: kind === 'channel_access_denied' ? identity.providerChannelId : null,
            liveLinkedUserId: null,
            communicationChannelRef:
              kind === 'channel_access_denied'
                ? communicationChannelRefForIdentity(identity)
                : null,
          })
          return {
            success: false,
            status: 'completed',
            error: {
              code: 'approval_identity_revoked',
              message: 'Your channel account link is no longer active.',
              retryable: false,
              provider,
            },
            model: result.model,
          }
        }
        // Transient broker error or a missing Slack scope: keep entry intact and
        // do not disclose body.
        logResolveFailure(kind, identity, {
          fields: { taskId, channelType: result.source.channelType, err: error },
          message: '[Main] Transient error verifying identity for task result poll:',
        })
        return {
          success: true,
          status: 'pending',
        }
      }
    }

    if (result.status === 'waiting_approval' && result.approval) {
      // Another tool needs approval — return notification for channel-reader
      return {
        success: true,
        status: 'waiting_approval',
        approval: projectTaskResultApproval(taskId, result.approval),
        model: result.model,
      }
    }

    // Return the stored result with structured error when present.
    // Phase 2 (LLM error handling) writes `error: TaskError` for LLM
    // failures; previously this handler hardcoded success:true and
    // never returned the error field.
    const response: MessageResponse = {
      success: !result.error,
      status: 'completed',
      response: result.response,
      attachments: result.attachments,
      error: result.error,
      model: result.model,
    }
    // D8 delivered-on-read: this poll RETURNED the terminal result to its
    // verified owner — from here the entry is recoverability cache, not
    // pending work. Stamp it (idempotent, NO delete: repeat polls keep
    // replaying it for the TTL) so the stateless pendingResults gauge unpins
    // now instead of blocking suspend for the full 10-min TTL.
    markResultDelivered(result)
    // Desktop can have multiple task-result readers for the same turn: the
    // tracker, stream recovery, and the chat renderer can all reconcile the
    // durable task result. Keep task file attachments idempotent for the
    // ResultStore TTL so the first poll cannot consume the downloadable file
    // before the visible chat bubble renders it.
    return response
  }

  if (taskLifecycle?.getStatus(taskId) === 'cancelled') {
    return {
      success: false,
      status: 'cancelled',
    }
  }

  // A helper's open card: projected on each read, never stored.
  const helperCard = helperCardApproval(taskId, redact)
  if (helperCard) {
    return {
      success: true,
      status: 'waiting_approval',
      approval: helperCard,
      model: currentHost?.spec.model?.name || 'unknown',
    }
  }

  // Task still processing or not found
  return {
    success: true,
    status: 'pending',
  }
}

/**
 * Phase 6: Handle approval/denial decisions from /approve and /deny endpoints.
 */
async function handleApprovalDecision(decision: ApprovalDecision): Promise<{
  success: boolean
  error?: string
  code?: 'denial_not_saved' | 'approval_not_pending'
}> {
  if (!agent) {
    return { success: false, error: 'Agent not initialized' }
  }

  const action = decision.approved ? 'approve' : 'deny'
  logger.info(
    { action: action, userId: decision.userId, requestId: decision.requestId },
    '[Main] Processing from userId= requestId='
  )

  const result = decision.approved
    ? await agent.handleApproval(
        decision.userId,
        decision.requestId,
        decision.alwaysApprove,
        decision.channelType,
        decision.channelId,
        decision.shellAction
      )
    : await agent.handleDenial(
        decision.userId,
        decision.requestId,
        decision.channelType,
        decision.channelId
      )

  if (!result.success) {
    logger.error({ action: action, err: new Error(result.error) }, '[Main] failed:')
  } else {
    logger.info(
      { action: action, requestId: decision.requestId },
      '[Main] succeeded for requestId='
    )
  }
  return result
}

async function handleProviderWorkflowApprovalDecision(
  decision: ProviderWorkflowApprovalDecision
): Promise<{
  success: boolean
  duplicate?: boolean
  status?: string
  run?: Record<string, unknown> | null
  error?: string
}> {
  logger.info(
    {
      detail:
        `[Main] Processing provider workflow approval decision ${decision.decision} ` +
        `requestId=${decision.approvalRequestId} medium=${decision.providerIdentity.medium}`,
    },
    'Host runtime status'
  )
  return submitProviderWorkflowApprovalDecision(decision, runtimeAuth)
}

/**
 * An unlinked or access-denied identity reaches us as a THROWN 404/403 from the
 * broker, not as a null context. Only these map to 'unresolved'; everything else
 * (5xx, timeouts, network failures, unrecognized codes, and a Slack app without
 * the users:read.email scope, class 'configuration') is 'error'. channel-reader
 * then does not process the message and tries to tell the sender so, without saying
 * they are unlinked, so a control-api outage never tells linked users they are
 * unlinked.
 */
export function classifyAuthorizationFailure(error: unknown): 'unresolved' | 'error' {
  const kind = classifyAuthorizationFailureDetailed(error)
  return kind === 'account_unresolved' || kind === 'channel_access_denied' ? 'unresolved' : 'error'
}

export async function handleProviderMessageAuthorization(
  input: ProviderMessageAuthorization
): Promise<ProviderMessageAuthorizationResult> {
  const identity = input.providerIdentity
  try {
    const { callerContext: context } = await resolveProviderWorkflowCallerContext(
      {
        content: '',
        channelType: identity.medium,
        channelId: identity.providerChannelId,
        sender: identity.providerUserId,
        timestamp: new Date().toISOString(),
        messageId: identity.providerEventId || 'provider-authorization',
        hostRef: identity.providerTarget?.hostRef || '',
        providerIdentity: identity,
      },
      { channelProfile: false },
      key => process.env[key],
      undefined,
      input.message
    )
    const liveLinkedUserId = context?.targetUserId?.trim() ?? ''
    if (liveLinkedUserId) {
      await agent?.reconcileChannelIdentity({
        medium: identity.medium,
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
        providerUserId: identity.providerUserId,
        channelScope: null,
        liveLinkedUserId,
      })
      return { authorized: true }
    }
    // A null context is unreachable for validated Slack traffic: channel-reader's
    // handoff validation already rejects malformed provider identities before this
    // runs. Treat it as 'error' (fail closed, never reported as unlinked) rather than invent a
    // reason we cannot substantiate.
    return { authorized: false, reason: 'error' }
  } catch (error) {
    const detailed = classifyAuthorizationFailureDetailed(error)
    const reason =
      detailed === 'account_unresolved' || detailed === 'channel_access_denied'
        ? 'unresolved'
        : 'error'
    if (detailed === 'account_unresolved') {
      await agent?.reconcileChannelIdentity({
        medium: identity.medium,
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
        providerUserId: identity.providerUserId,
        channelScope: null,
        liveLinkedUserId: null,
      })
    } else if (detailed === 'channel_access_denied') {
      await agent?.reconcileChannelIdentity({
        medium: identity.medium,
        workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
        providerUserId: identity.providerUserId,
        channelScope: identity.providerChannelId,
        liveLinkedUserId: null,
        communicationChannelRef: communicationChannelRefForIdentity(identity),
      })
    }
    logResolveFailure(detailed, identity, {
      fields: { reason: reason, err: error },
      message: '[Main] Provider message authorization failed closed ():',
    })
    if (detailed === 'account_unresolved') {
      return { authorized: false, reason, noticeReason: 'no_match' }
    }
    if (detailed === 'channel_access_denied') {
      return { authorized: false, reason, noticeReason: 'missing_channel_grant' }
    }
    return { authorized: false, reason }
  }
}

async function handleProviderWorkflowApprovalResolve(
  input: ProviderWorkflowApprovalResolve
): Promise<
  | { status: 'found'; approvalRequestId: string }
  | { status: 'not_found' }
  | { status: 'ambiguous' }
  | { status: 'error'; error: string }
> {
  logger.info(
    {
      detail:
        `[Main] Resolving provider workflow approval recipe=${input.recipeName} ` +
        `medium=${input.providerIdentity.medium}`,
    },
    'Host runtime status'
  )
  return resolvePendingProviderWorkflowApproval(input, runtimeAuth)
}

async function handleProviderWorkflowResultRequest(
  input: ProviderWorkflowResultRequest
): Promise<MessageResponse> {
  const message: IncomingMessage = {
    content: input.workflowRunId
      ? 'Download the completed workflow result'
      : `Download workflow result for ${input.workflowName}`,
    channelType: input.source.channelType,
    channelId: input.source.channelId,
    sender: input.source.sender,
    timestamp: input.source.timestamp,
    messageId: input.source.messageId,
    hostRef: input.providerIdentity.providerTarget?.hostRef ?? currentHost?.name ?? config.hostName,
    threadId: input.source.threadId,
    providerIdentity: input.providerIdentity,
  }
  let context: Awaited<ReturnType<typeof resolveProviderWorkflowCallerContext>>['callerContext']
  try {
    const resolution = await resolveProviderWorkflowCallerContext(
      message,
      { channelProfile: false },
      key => process.env[key]
    )
    context = resolution.callerContext
  } catch (error) {
    logResolveFailure(classifyAuthorizationFailureDetailed(error), input.providerIdentity, {
      fields: { err: error },
      message: '[Main] Provider workflow result access failed closed:',
    })
    context = null
  }
  if (!context?.targetUserId && !context?.targetTeamId) {
    return {
      success: false,
      status: 'completed',
      response:
        'Could not verify this provider conversation for workflow result access. Use the verified conversation connected to your Clerum account.',
      error: {
        code: 'WORKFLOW_RESULT_UNAUTHORIZED',
        message: 'Provider workflow result access is not authorized',
        retryable: false,
        provider: currentHost?.spec.model?.provider ?? 'unknown',
      },
      model: currentHost?.spec.model?.name ?? 'unknown',
    }
  }

  const env = agentToolEnvProvider(configStore)
  const tool = new WorkflowResultTool({
    getEnv: key => env[key] ?? process.env[key],
    workflowCallerContext: context,
  })
  const result = input.workflowRunId
    ? await tool.executeForRun(input.workflowRunId, input.artifactName)
    : await tool.execute({ name: input.workflowName })
  return {
    success: !result.is_error,
    status: 'completed',
    response: result.content,
    attachments: result.attachments,
    ...(result.is_error
      ? {
          error: {
            code: 'WORKFLOW_RESULT_UNAVAILABLE',
            message: result.content,
            retryable: true,
            provider: currentHost?.spec.model?.provider ?? 'unknown',
          },
        }
      : {}),
    model: currentHost?.spec.model?.name ?? 'workflow_result',
  }
}

async function handleWorkflowApprovalNotificationClaim(input: WorkflowApprovalNotificationClaim) {
  return claimProviderWorkflowApprovalNotifications(input, runtimeAuth)
}

async function handleWorkflowApprovalNotificationTerminal(
  id: string,
  action: 'ack' | 'fail',
  input: WorkflowApprovalNotificationTerminal
) {
  return recordProviderWorkflowApprovalNotificationTerminal(id, action, input, runtimeAuth)
}

async function handleWorkflowApprovalMediumEnrollment(input: WorkflowApprovalMediumEnrollment) {
  return confirmProviderWorkflowApprovalMediumEnrollment(input, runtimeAuth)
}

async function handleTelegramWorkflowApprovalVerification(
  input: TelegramWorkflowApprovalVerification
) {
  return confirmProviderWorkflowApprovalTelegramVerification(input, runtimeAuth)
}

/**
 * Get pending cron results for channel-reader to deliver.
 */
function getCronResults(caller?: RuntimeCallerContext): Array<PendingCronResult & { id: string }> {
  const entries = pendingCronResults.entries()
  const filteredEntries =
    caller?.caller === 'channel-reader' && caller.channelType && caller.channelId && caller.sender
      ? entries.filter(([, entry]) => sourceMatchesRuntimeCaller(entry.origin, caller))
      : entries

  return readCronResults(filteredEntries)
}

/**
 * Acknowledge delivery of a cron result (called by channel-reader after sending).
 */
function acknowledgeCronResult(taskId: string, caller?: RuntimeCallerContext): boolean {
  const entry = pendingCronResults.get(taskId)
  if (!entry) return false

  if (!sourceMatchesRuntimeCaller(entry.origin, caller)) {
    if (caller) logRuntimeOwnershipMismatch('cron_result_ack', taskId, caller, entry.origin)
    return false
  }

  return pendingCronResults.delete(taskId)
}

/**
 * Get current system status.
 */
async function getStatus(): Promise<StatusResponse> {
  const agentStats = agent?.getStats() || {
    state: 'uninitialized',
    currentTaskId: null,
    tasksProcessed: 0,
    tasksSucceeded: 0,
    tasksFailed: 0,
    totalToolCalls: 0,
    uptime: 0,
    lastTaskCompletedAt: null,
  }

  const queueStats = messageQueue?.getStats() || {
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    total: 0,
  }

  const cronJobs = cronScheduler?.getAllJobs().length || 0

  // Phase 6: Include pending approvals, projected to their start time only
  const pendingApprovals = pendingApprovalsForStatus(agent)

  const mcpServers = mcpManager ? mcpManager.status.snapshot() : []
  const degraded = computeDegradedReason()

  // R2 — project the Host's configured (default) provider/model. Optional field;
  // the per-session selection is served separately by GET /v1/runtime/models.
  const modelCfg = currentHost?.spec.model
  const model =
    modelCfg?.provider && modelCfg.name
      ? { provider: modelCfg.provider, name: modelCfg.name }
      : undefined

  // R5 — project the pair currently serving when a failover policy is wired.
  // `fallback: true` drives the desktop "operating with fallback" badge. In
  // boot-fallback mode the engine treats the boot entry as its "primary", so its
  // servedBy would read fallback:false after the first task — project the boot
  // fallback directly to keep the badge on until the real primary recovers.
  let servedBy: StatusResponse['servedBy']
  if (currentPolicy) {
    if (bootFallbackEntry && currentProvider) {
      servedBy = {
        provider: bootFallbackEntry.provider,
        name: bootFallbackEntry.model,
        fallback: true,
      }
    } else {
      const served = failoverEngine?.servedBy()
      servedBy = served
        ? { provider: served.provider, name: served.model, fallback: served.fallback }
        : undefined
    }
  }

  return {
    agent: {
      state: agentStats.state,
      currentTaskId: agentStats.currentTaskId,
      tasksProcessed: agentStats.tasksProcessed,
      tasksSucceeded: agentStats.tasksSucceeded,
      tasksFailed: agentStats.tasksFailed,
      uptime: agentStats.uptime,
    },
    queue: {
      pending: queueStats.pending,
      processing: queueStats.processing,
      completed: queueStats.completed,
      failed: queueStats.failed,
    },
    cronJobs,
    pendingApprovals,
    mcpServers,
    degraded,
    model,
    servedBy,
  }
}

/**
 * Returns the current degraded reason or null when the Host is healthy.
 *
 * Today the only condition is `llm_key_missing`: ConfigStore exists (we are
 * running in a real K8s context, not dev mode) but cannot resolve the
 * provider key. ConfigStore keeps watching, so the host flips back to
 * healthy automatically once the operator fixes the Secret.
 */
function computeDegradedReason(): StatusResponse['degraded'] {
  if (!configStore) return null // dev mode or pre-init
  if (configStore.isLlmKeyConfigured()) return null
  // R5.10 — serving via a boot fallback is NOT degraded: the primary key is
  // absent but a constructible fallback entry is answering. Degraded
  // `llm_key_missing` is reserved for when NO entry (primary nor fallbacks) is
  // constructible.
  if (bootFallbackEntry && currentProvider) return null
  return {
    reason: 'llm_key_missing',
    message:
      'LLM API key is missing or the referenced Secret does not contain a key for the configured provider.',
  }
}

async function getActivitySnapshot(
  limit: number,
  sinceEventId?: string,
  visibility?: ActivitySnapshotVisibility
): Promise<HostActivitySnapshotResponse> {
  const hostRef = resolveHostRef()
  if (!activityHub) {
    return { hostRef, version: '1.0', items: [], nextCursor: null }
  }
  return activityHub.snapshot(hostRef, limit, sinceEventId, visibility)
}

function subscribeActivity(onEvent: (event: HostActivityEvent) => void): {
  hostRef: string
  unsubscribe: () => void
} {
  const hostRef = resolveHostRef()
  if (!activityHub) {
    return { hostRef, unsubscribe: () => undefined }
  }
  return { hostRef, unsubscribe: activityHub.subscribe(onEvent) }
}

/**
 * Start the RPC server.
 */
/**
 * Chat files generated before they became per user stay where they were,
 * unserved and untouched; one line says how many there are.
 */
function logSharedOutputs(): void {
  if (process.env.CLERUM_OUTPUT_DIR) {
    logger.warn(
      { component: 'GeneratedOutputs' },
      'CLERUM_OUTPUT_DIR is not used in chat; generated files go to each caller folder'
    )
  }
  countSharedOutputs(getOutputDir()).then(
    found => {
      if (found?.files) {
        logger.info(
          { component: 'GeneratedOutputs', files: found.files, bytes: found.bytes },
          'Files from the former shared output folder are no longer listed or served'
        )
      }
    },
    (err: unknown) =>
      logger.warn(
        { component: 'GeneratedOutputs', code: (err as NodeJS.ErrnoException)?.code },
        'Could not count the former shared output folder'
      )
  )
}

async function startRPCServer(): Promise<void> {
  const port = config.serverPort
  rpcServer = new RPCServer(port)
  // agent is guaranteed non-null here: initializeAgent() runs before startRPCServer()
  // in both startDevMode and startProductionMode.
  // Use the durable (async) variants so sessions evicted from the in-memory
  // LRU — or, under sqlite/dual, any session after a pod restart — still
  // surface from SQLite. The sync RAM-only accessors would 404 persisted
  // sessions, defeating the persistence feature. The route already awaits.
  // D.1 — the shared session-liveness projection (`sessionStateView`) and the
  // two session-read handlers now live in `createSessionRouteHandlers`
  // (src/server/sessionRouteHandlers.ts) so they can be unit-tested against a
  // real ConversationManager. `redactToolError` stays here (it closes over the
  // operator secret list) and is injected into the factory below.

  // #582: redact a persisted tool error before it reaches the `/messages` wire,
  // mirroring the live SSE path exactly: `sanitizeOutput` scrubs secret values
  // (operator-configured + built-in patterns), then `sanitizeError` strips
  // stacks/paths and truncates. The persisted `tc.error` is raw at rest
  // (reconstruct.ts), so this is the enforcement point for the P1-1 boundary.
  const toolErrorSafety = new BasicSafety(() => configStore?.listSecretEntries() ?? [])
  const redactToolError = (toolName: string, rawError: string): string =>
    sanitizeError(toolErrorSafety.sanitizeOutput(toolName, rawError).content)

  const { handleSessionsList, handleSessionMessages } = createSessionRouteHandlers({
    getConversationManager: () => agent!.getConversationManager(),
    redactToolError,
    redactTitle,
    approvalSnapshot: () => agent!.approvalSnapshot(),
    openHelperCard: sessionKey => agent!.openHelperCardForSession(sessionKey),
    sessionModel: selections => {
      const pair = taskModelPair(selections)
      // No Host model means no task can run; 'unknown' reads as "no classifier".
      return pair
        ? { providerType: pair.provider, modelName: pair.model }
        : { providerType: 'unknown', modelName: 'unknown' }
    },
    servedModel: () => failoverEngine?.servedBy() ?? null,
    shellClassifierPair: () => {
      const caller = shellClassifierCaller()
      return caller ? { providerType: caller.providerType, modelName: caller.modelName } : null
    },
  })

  const handleContextBreakdown = async (userSub: string, agentName: string, chatId: string) => {
    const convManager = agent!.getConversationManager()
    // Same O(1) key lookup + ownership check as handleSessionMessages: userSub
    // comes from the verified edge caller and must match persisted ownership.
    const key = `${userSub}:rpc:${agentName}:${chatId}`
    const conversation = await convManager.getSessionByKeyForUserAsync(key, userSub)
    if (!conversation) return null
    // `breakdown: null` when the session exists but has no snapshot yet (cold-load
    // before the first turn) — distinct from the 404 the route returns for a
    // non-existent / cross-user session.
    return { breakdown: projectContextBreakdown(conversation) ?? null }
  }

  // R2 — GET /v1/runtime/models. Projects the in-memory allowlist for the Host's
  // provider + the per-session selection (when chatId is passed). The session
  // key is built server-side from the verified edge user + hostRef (never a
  // client param), same anti-enumeration contract as the other session reads.
  //
  // KEY-DERIVATION CONTRACT: the "agent" slot is `hostRef`. This MUST match the
  // task's session key, whose `channelId` slot the desktop app populates with the
  // same rpc `hostRef` (desktop-app appService: `channelId: targetHostRef`), so
  // `resolveTaskSessionKey` and this lookup resolve the same row. hostRef comes
  // from the edge caller (guard-pinned to this pod), never the client body — so
  // this is stricter than /messages (which trusts the client `:agent` param).
  const handleModelsList = async (userSub: string, hostRef: string, chatId: string | undefined) => {
    const modelCfg = currentHost?.spec.model
    const provider = modelCfg?.provider ?? 'unknown'
    const hostDefault = modelCfg?.name ?? 'unknown'
    // T3a — project the host's SUBSET (spec.allowedModels ∩ global), not the
    // full global, so the desktop selector only offers what this host allows.
    const view = hostAllowlistView()
    const { degraded, models } = projectModels(view, provider, hostDefault)
    let sessionModel: string | null = null
    let modelSelectionRevision = 0
    let sessionModelBlocked: string | undefined
    if (chatId && modelCfg?.provider && modelCfg.name) {
      const key = serializeSessionKey({
        userId: userSub,
        channelType: 'rpc',
        channelId: hostRef,
        threadId: chatId,
      })
      const conversation = await agent!
        .getConversationManager()
        .getSessionByKeyForUserAsync(key, userSub)
      const saved = conversation?.modelSelections?.[provider]
      modelSelectionRevision = conversation?.modelSelectionRevision ?? 0
      if (saved) {
        const resolution = resolveSessionModel(
          view,
          provider,
          hostDefault,
          conversation!.modelSelections
        )
        // Saved-but-no-longer-allowed → fall back to the Host default and surface
        // the stale choice as `sessionModelBlocked` so the UI can explain it.
        if (resolution.blocked) sessionModelBlocked = resolution.blocked
        else sessionModel = saved
      }
    }
    return {
      provider,
      hostDefault,
      sessionModel,
      sessionModelBlocked,
      modelSelectionRevision,
      degraded,
      models,
    }
  }

  // R2 — POST /v1/runtime/model. Thin route adapter over the shared
  // `applySessionModelSelection` core (validate model ∈ allowlist, fail-closed;
  // degraded → only the Host default; persist the per-session selection; report
  // next-task effectivity). The same core also runs for a piggybacked
  // `message.model` in `handleIncomingMessage`, so the two paths cannot diverge.
  const handleSetModel = (
    userSub: string,
    hostRef: string,
    chatId: string,
    model: string,
    expectedRevision?: number
  ) => applySessionModelSelection(userSub, hostRef, chatId, model, expectedRevision)

  // Spec 15 Fase B — PATCH /v1/runtime/sessions/:agent/:chatId/name rename adapter.
  const handleSetTitle = (userSub: string, agentName: string, chatId: string, title: string) =>
    applySessionTitle(userSub, agentName, chatId, title)

  const handleSetApprovalMode = (
    userSub: string,
    agentName: string,
    chatId: string,
    mode: string
  ) =>
    applySessionApprovalMode(
      {
        convManager: agent!.getConversationManager(),
        approvalSnapshot: () => agent!.approvalSnapshot(),
      },
      userSub,
      agentName,
      chatId,
      mode
    )

  rpcServer.onMessage(handleIncomingMessage)
  // Issue #1640 (X4) — streaming inbound channel attachment ingest route.
  rpcServer.onChannelAttachmentIngest(
    createChannelAttachmentIngestHandler({
      store:
        channelAttachmentStore ??
        new ChannelAttachmentStore({ hostWorkspaceRoot: null, sessionStoreMode: 'memory' }),
      insertAttachment: async row => {
        const store = conversationStoreHandle?.store
        if (!store?.insertChannelAttachment) {
          throw new ChannelAttachmentStoreError(
            'channel_attachment_store_unavailable',
            'Durable conversation store is unavailable for channel attachments'
          )
        }
        return store.insertChannelAttachment(row)
      },
      resolveCallerContext: async msg => {
        const { callerContext } = await resolveProviderWorkflowCallerContext(
          msg,
          { channelProfile: false },
          key => process.env[key],
          msg.traceContext
        )
        return callerContext
      },
      lifecycleGate: {
        isIntakeFenced: () => statelessHeartbeat?.isIntakeFenced() ?? false,
        noteIntakeActivity: () => {
          statelessHeartbeat?.noteIntakeActivity()
        },
        noteFencedIntake: () => {
          statelessHeartbeat?.noteFencedIntake()
        },
      },
      tracker: inFlightChannelAttachmentIngests,
      maxBytes: config.channelAttachmentMaxBytes,
      ttlHours: config.channelAttachmentTtlHours,
      sessionStoreMode: config.sessionStoreMode,
    })
  )
  rpcServer.setArtifactSecretEntriesProvider(() => configStore?.listSecretEntries() ?? [])
  // Generated files are per user: each Desktop user lists and downloads only
  // their own folder under the Host's caller roots.
  rpcServer.setChatArtifactDirResolver(userId =>
    gfsWorkspaceProvider
      ? resolveRpcCallerOutputDir(gfsWorkspaceProvider.baseRootPath, userId)
      : { failureCode: 'ENOENT' }
  )
  if (process.env.CLERUM_WORKFLOW_ENABLED !== 'true') logSharedOutputs()
  rpcServer.onStatus(getStatus)
  rpcServer.onActivitySnapshot(getActivitySnapshot)
  rpcServer.onActivityStream(subscribeActivity)
  rpcServer.onActivityStreamCheckpoint(async binding => {
    const auth = runtimeAuth
    if (!auth) return 'unavailable'
    try {
      return runtimeActionCheckpointDecision(
        await checkpointMcpHostActivityStreamAuthority(binding, auth)
      )
    } catch {
      return 'unavailable'
    }
  })
  rpcServer.onApproval(handleApprovalDecision)
  wireWorkflowApprovalRuntimeRoutes(rpcServer, {
    providerMessageAuthorization: handleProviderMessageAuthorization,
    slackContextSenders: input => forwardSlackContextSenders(input),
    providerWorkflowApprovalDecision: handleProviderWorkflowApprovalDecision,
    providerWorkflowApprovalResolve: handleProviderWorkflowApprovalResolve,
    workflowApprovalNotificationClaim: handleWorkflowApprovalNotificationClaim,
    workflowApprovalNotificationTerminal: handleWorkflowApprovalNotificationTerminal,
    workflowApprovalMediumEnrollment: handleWorkflowApprovalMediumEnrollment,
    telegramWorkflowApprovalVerification: handleTelegramWorkflowApprovalVerification,
  })
  rpcServer.onProviderWorkflowResultRequest(handleProviderWorkflowResultRequest)
  rpcServer.onTaskResult((taskId, caller) => handleTaskResult(taskId, caller, redactTitle))
  rpcServer.onCronResults(getCronResults)
  rpcServer.onCronResultAck(acknowledgeCronResult)
  rpcServer.onSessionsList(handleSessionsList)
  rpcServer.onSessionMessages(handleSessionMessages)
  rpcServer.onContextBreakdown(handleContextBreakdown)
  rpcServer.onModelsList(handleModelsList)
  rpcServer.onSetModel(handleSetModel)
  rpcServer.onSetTitle(handleSetTitle)
  rpcServer.onSetApprovalMode(handleSetApprovalMode)
  // T3.1 — session search REST endpoint. Only wired when the feature is
  // enabled and the SQLite backend is live; otherwise the route returns 501
  // through `handleSessionSearchRoute`; in this release the edge guard answers
  // 401 before the handler runs, so the route returns neither 200 nor 501
  // until V2 edge assertions are accepted.
  if (sessionSearchService) {
    const service = sessionSearchService
    rpcServer.onSessionSearch(async req => {
      const result = await service.search(
        {
          query: req.query,
          userId: req.userSub,
          channelType: req.scope === 'this_channel' ? req.channelType : undefined,
          since: req.since,
          limit: req.limit,
        },
        'rest'
      )
      return result
    })
  }
  // T1.1 — operator-triggered compaction. Delegates to the agent so the same
  // PressureContextManager wiring (workspace, llmPort, tokenCounter) used by
  // the in-loop path drives the manual one. Result kinds map to HTTP codes
  // inside `handleCompactionRoute`.
  rpcServer.onCompaction(async req => agent!.compactSession(req))
  rpcServer.onProgressStream(async (taskId, onEvent, caller) => {
    if (!runtimeCallerCanReadTask(taskId, caller, 'task_progress_stream')) return null

    // Wait up to 3 minutes for the reporter to appear. Channel-origin tasks can
    // sit behind an LLM-bound queue item; ending early leaves the provider UI
    // stuck without the terminal event.
    // where the Desktop App opens the progress stream before the agent dequeues
    // the task and creates the SseProgressReporter.
    const reporter = await progressReporterRegistry.waitFor(taskId, 180_000)
    if (!reporter) return null
    const unsubscribe = reporter.subscribe(onEvent)
    return { unsubscribe }
  })
  rpcServer.onCancel((taskId, requesterUserId) => {
    logger.info(
      {
        event: 'cancel_requested',
        taskId,
        requesterUserId: requesterUserId ?? null,
        origin: 'user', // HTTP-initiated cancels are always user-originated. Shutdown drain logs 'system' from stateMachine.stop().
      },
      'Host runtime event'
    )

    // Ownership check: if the record carries a submittedBy identity AND the
    // requester identity is provided, they must match.
    // Fail-open when either side is absent for back-compat — internal tasks have no
    // submitter, and older rpc-proxy versions didn't pass userId. New rpc-proxy always
    // passes userId so this narrows over time.
    const existing = taskLifecycle!.get(taskId)
    if (
      existing &&
      existing.submittedBy &&
      requesterUserId &&
      existing.submittedBy !== requesterUserId
    ) {
      logger.warn(
        {
          event: 'cancel_ownership_mismatch',
          taskId,
          submittedBy: existing.submittedBy,
          requester: requesterUserId,
        },
        'Host runtime event'
      )
      // Do NOT leak task existence to unauthorized requesters
      return 'not_found'
    }

    const outcome = taskLifecycle!.transition(taskId, 'cancelled', 'user_requested')

    if (outcome.kind === 'applied') {
      logger.info(
        {
          event: 'cancel_applied',
          taskId,
          from_state: outcome.from,
          reason: outcome.reason,
        },
        'Host runtime event'
      )
      return 'cancelled'
    }
    if (outcome.kind === 'already_terminal') {
      logger.info(
        {
          event: 'already_terminal',
          taskId,
          current_state: outcome.state,
          requested_transition: 'cancelled',
        },
        'Host runtime event'
      )
      return 'already_terminal'
    }
    if (outcome.kind === 'not_found') {
      return 'not_found'
    }
    // kind === 'illegal' — should never happen for cancel
    logger.error({ outcome: outcome }, '[cancel] illegal transition')
    return 'not_found'
  })
  await rpcServer.start()
}

function operatorSecretEntries(): Array<{ name: string; value: string }> {
  return configStore?.listSecretEntries() ?? []
}

/** Bound on the catalog cycle the drain runs after its final checkpoint. */
const SESSION_CATALOG_FLUSH_TIMEOUT_MS = 10_000
/** Bound on waiting for a catalog cycle in flight at shutdown. */
const SESSION_CATALOG_STOP_TIMEOUT_MS = 2_000

/**
 * Start publishing this host's rpc sessions to the cross-agent catalog. Needs
 * the durable store (the outbox lives in state.db) and the runtime
 * credentials; without them the host simply stays out of the catalog. Must run
 * before the stateless heartbeat, whose drain gate reads it.
 */
function startSessionCatalogPublisher(): void {
  const persistQueue = conversationStoreHandle?.persistQueue
  if (!persistQueue) return
  const gatewayBaseUrl = config.mcpHostGatewayUrl
  if (!gatewayBaseUrl || !config.hostName) {
    logger.info({}, '[Main] Session catalog publisher disabled: no gateway URL or host name')
    return
  }
  let auth: McpHostRuntimeAuth | null
  try {
    if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
    auth = runtimeAuth
  } catch (err) {
    logger.error({ err }, '[Main] Session catalog publisher disabled: invalid runtime credentials')
    return
  }
  if (!auth) {
    logger.info({}, '[Main] Session catalog publisher disabled: no runtime credentials')
    return
  }
  const publisherAuth = auth
  startRuntimeAuthProactiveRefresh(publisherAuth)
  sessionCatalogPublisher = new SessionCatalogPublisher({
    hostRef: config.hostName,
    gatewayBaseUrl,
    runOp: op => persistQueue.enqueueSync(op),
    getAccessToken: () => {
      const token = publisherAuth.accessToken?.trim()
      if (!token) throw new Error('runtime access token is unavailable for the session catalog')
      return token
    },
    refreshOnUnauthorized: () => refreshWithRecovery(publisherAuth),
    redactTitle: createSessionTitleRedactor(operatorSecretEntries),
    drainHoldMs: config.sessionCatalogDrainHoldMs,
    // Read on each answer: the rebuilder is created below.
    getSnapshotPageWatermarks: () => sessionCatalogRebuilder,
  })
  sessionCatalogPublisher.start()
  logger.info({ hostRef: config.hostName }, '[Main] Session catalog publisher started')

  // After the publisher: its first poll may start a rebuild right away.
  sessionCatalogRebuilder = new SessionCatalogRebuilder({
    hostRef: config.hostName,
    gatewayBaseUrl,
    runOp: op => persistQueue.enqueueSync(op),
    getAccessToken: () => {
      const token = publisherAuth.accessToken?.trim()
      if (!token) throw new Error('runtime access token is unavailable for the session catalog')
      return token
    },
    refreshOnUnauthorized: () => refreshWithRecovery(publisherAuth),
    redactTitle: createSessionTitleRedactor(operatorSecretEntries),
    // Created right after this; a host that is not stateless has none and is
    // always active.
    getLifecycleState: () => statelessHeartbeat?.getState() ?? 'active',
    holdMs: config.sessionCatalogRebuildHoldMs,
    pollIntervalMs: config.sessionCatalogRebuildPollMs,
  })
  sessionCatalogRebuilder.start()
}

/**
 * Stage 3 (stateless-agents) — start the push heartbeat emitter and wire the
 * reversible DRAINING fence into the runtime intake route. No-op unless
 * CLERUM_STATELESS_LIFECYCLE=true. Fails loud on missing prerequisites: a
 * stateless Host that cannot report activity would poison HCC's suspend
 * decisions, so degrading silently is not an option.
 */
function startStatelessHeartbeat(): void {
  if (!config.statelessLifecycle) return
  if (!rpcServer) {
    throw new Error(
      '[Main] startStatelessHeartbeat requires the RPC server to be constructed first'
    )
  }
  const handle = conversationStoreHandle
  if (!handle) {
    throw new Error(
      '[Main] CLERUM_STATELESS_LIFECYCLE=true requires CLERUM_SESSION_STORE=sqlite|dual — ' +
        'the heartbeat activity conditions come from the durable conversation store'
    )
  }
  const persistQueue = handle.persistQueue
  if (!persistQueue) {
    throw new Error(
      '[Main] stateless heartbeat requires the sqlite persist queue for the final drain checkpoint'
    )
  }
  // Guaranteed by the startup guard; re-checked here so this function fails
  // loud even if invoked outside the guarded boot path.
  const gatewayBaseUrl = config.mcpHostGatewayUrl
  if (!gatewayBaseUrl) {
    throw new Error(
      '[Main] CLERUM_STATELESS_LIFECYCLE=true requires MCP_HOST_GATEWAY_URL — the heartbeat ' +
        "targets control-api's /mcp-host facade via the workflow-approval gateway"
    )
  }
  // Share the refreshing runtime-auth holder used by every other runtime
  // consumer (approvals, usage). auth.accessToken is updated IN PLACE by the
  // refresh path (persistRotatedTokens handles rotation-on-use), so the
  // heartbeat always presents a live token — unlike a static process.env read,
  // which freezes at boot and 401s once the ~300s access token expires.
  if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
  const heartbeatAuth = runtimeAuth!
  // Arm the proactive refresher HERE — the heartbeat is a first-class runtime
  // token consumer and must not depend on setupUsageReporting()/workflow mode
  // (which early-return in a conversational stateless host) to keep the shared
  // access token live. Idempotent: safe to double-arm if another path already did.
  startRuntimeAuthProactiveRefresh(heartbeatAuth)
  const heartbeat = new StatelessHeartbeat({
    enabled: true,
    hostRef: config.hostName,
    podUid: config.podUid,
    gatewayBaseUrl,
    intervalMs: config.statelessHeartbeatIntervalMs,
    // Read the CURRENT access token from the shared runtime-auth holder each
    // tick. It is refreshed in place by the runtime auth path, so an expired
    // boot token is transparently replaced (env vars, by contrast, never
    // update in a live process).
    getAccessToken: () => {
      const token = heartbeatAuth.accessToken?.trim()
      if (!token) {
        throw new Error('runtime access token is unavailable for the stateless heartbeat')
      }
      return token
    },
    // M3 self-heal: on a 401/403 heartbeat response, refresh the shared runtime
    // token once and retry — the same recovery path UsageReporter and
    // BudgetClient use. Mutates heartbeatAuth.accessToken in place, so the
    // retry (and every later tick) presents the refreshed token.
    refreshOnUnauthorized: () => refreshWithRecovery(heartbeatAuth),
    // D8 conditions. Sessions in Processing / AwaitingApproval are pinned in
    // the store's RAM cache (reconcilePinning), so the in-RAM scan cannot
    // miss an active or awaiting session.
    getConditions: () => {
      let activeTask = inFlightChannelAttachmentIngests.count > 0
      let awaitingApproval = false
      for (const { conversation } of handle.store.listByPrefix('')) {
        if (
          conversation.state === ConversationState.Processing ||
          conversation.activeTaskId !== undefined
        ) {
          activeTask = true
        }
        if (conversation.state === ConversationState.AwaitingApproval) {
          awaitingApproval = true
        }
      }
      return {
        activeTask,
        awaitingApproval,
        // pendingResults counts only GENUINELY-pending work — results nobody
        // has consumed yet. C3 inline-delivered sync results (deliveredInline)
        // were already returned on the caller's socket and live in
        // pendingTaskResults only for socket-death poll recovery; they must be
        // excluded here or every sync turn would pin the gauge and block
        // drain/suspend. The same principle extends to delivered-on-read
        // entries (deliveredAt): a result the owner already FETCHED via
        // GET /v1/runtime/tasks/:id/result or GET /cron/results is
        // recoverability cache, not pending work (runtime/resultDelivery.ts).
        // Genuinely UNDELIVERED async/cron results still pin the gauge until
        // TTL — the spec's hard block for results that would be LOST on
        // suspend is unchanged.
        pendingResults:
          pendingTaskResults.countWhere(isUndeliveredResult) > 0 ||
          pendingCronResults.countWhere(isUndeliveredResult) > 0 ||
          // Cron×stateless race fix: a fired-but-not-yet-stored one-shot cron
          // result pins the gauge for the window between the activeTaskId flip
          // and pendingCronResults.set (see cronResultsInFlight declaration).
          cronResultsInFlight.size > 0,
        // Cron×stateless: an ENABLED schedule pins the idle gauge — a
        // suspended pod cannot fire cron. Cheapest fresh introspection of the
        // scheduler store per tick (in-RAM jobs-map scan); no scheduler wired
        // means no schedules exist on this host.
        activeCronSchedules: cronScheduler !== null && cronScheduler.hasEnabledJobs(),
        catalogSync: catalogSyncHold(sessionCatalogPublisher, sessionCatalogRebuilder, Date.now()),
      }
    },
    flushFinalCheckpoint: async () => {
      await inFlightChannelAttachmentIngests.waitForAll()
      await persistQueue.drain()
    },
    // The final checkpoint may have left catalog rows the last cycle has not
    // counted; one more cycle, bounded, refreshes the gate before the re-check.
    flushCatalog: () =>
      sessionCatalogPublisher?.flushNow({ timeoutMs: SESSION_CATALOG_FLUSH_TIMEOUT_MS }) ??
      Promise.resolve(),
  })
  rpcServer.setLifecycleGate(heartbeat)
  heartbeat.start()
  statelessHeartbeat = heartbeat
  logger.info(
    {
      detail:
        `[Main] Stateless heartbeat started (interval=${config.statelessHeartbeatIntervalMs}ms, ` +
        `target=${config.mcpHostGatewayUrl})`,
    },
    'Host runtime status'
  )
}

/**
 * Graceful shutdown handler.
 */
async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    logger.info({}, '[Main] Shutdown already in progress...')
    return
  }
  isShuttingDown = true
  mcpInitializationGeneration += 1

  logger.info({ signal: signal }, '[Main] Received , shutting down')

  // Fence MCP authority and detach live tools before any awaited shutdown
  // phase. Delayed polls and in-flight connects cannot reopen a closed manager.
  const closingMcpManager = mcpManager
  if (closingMcpManager) {
    mcpFleetCoordinator.closeManager(closingMcpManager)
  }
  const mcpClosePromise = closingMcpManager?.close(cleanup =>
    mcpFleetCoordinator.scheduleCleanup(cleanup)
  )

  // Stop components in order
  stopRuntimeAuthProactiveRefresh()
  stopPr2ReadinessReporter?.()
  hostWatcher?.stop()
  llmHookWatcher?.stop()
  configStore?.stop()
  stopContextMapperPolling()
  mcpAuthorityStalenessDeadline.clear()
  stopMcpStatusHeartbeat()
  statelessHeartbeat?.stop()
  // The outbox is durable: whatever is unsent goes out after the next start.
  // Stop scheduling now; the bounded wait for a cycle in flight runs alongside
  // the rest of the shutdown and is awaited only before the store closes, so a
  // hung control-api cannot eat into the grace period the store drain needs.
  const catalogPublisherStopped = Promise.all([
    sessionCatalogPublisher?.stop({ timeoutMs: SESSION_CATALOG_STOP_TIMEOUT_MS }),
    sessionCatalogRebuilder?.stop({ timeoutMs: SESSION_CATALOG_STOP_TIMEOUT_MS }),
  ])
  if (guardrailResolveTimer) {
    clearInterval(guardrailResolveTimer)
    guardrailResolveTimer = null
  }
  if (channelAttachmentSweepTimer) {
    clearInterval(channelAttachmentSweepTimer)
    channelAttachmentSweepTimer = null
  }

  if (agent) {
    await agent.stop()
  }

  // Best-effort drain of the LLM usage buffer before the process exits.
  // Without this a routine rolling deploy loses up to a minute of buffered
  // events per pod.
  if (usageReporter) {
    try {
      usageReporter.stop()
      await usageReporter.drain()
    } catch (err) {
      logger.warn({ err: err }, '[Main] UsageReporter drain failed during shutdown:')
    }
  }
  if (governedRunReporter) {
    try {
      governedRunReporter.stop()
      await governedRunReporter.drain()
    } catch (err) {
      logger.warn({ err: err }, '[Main] GovernedRunReporter drain failed during shutdown:')
    }
  }

  cronScheduler?.stop()
  spilloverStorage?.stopGc()
  await mcpClosePromise
  await mcpFleetCoordinator.drainForShutdown()
  await pluginWorkloadSdkBootstrapServer?.stop()
  await pluginWorkloadSdkServer?.stop()
  await rpcServer?.stop()
  await inFlightChannelAttachmentIngests.waitForAll()

  // T2.1 — drain pending DB writes, then terminate the SQLite worker. A
  // write that could not be persisted makes the process exit 1.
  let exitCode = 0
  await catalogPublisherStopped
  if (conversationStoreHandle) {
    const handle = conversationStoreHandle
    exitCode = await storeShutdownExitCode(() => handle.shutdown())
  }

  if (gfsRuntimeStop) {
    try {
      await gfsRuntimeStop()
    } catch (err) {
      logger.warn({ err: err }, '[Main] GFS download store shutdown raised:')
    } finally {
      gfsRuntimeStop = null
    }
  }

  process.exit(exitCode)
}

/**
 * Start the MCP Host service in dev mode.
 */
async function startDevMode(): Promise<void> {
  logger.info({}, '[Main] Starting in DEV MODE')

  // Use API keys from environment variables. Registry-driven: read each
  // provider's credential slots by env var (ALL_PROVIDERS order = dev priority).
  // Multi-slot (R4): a provider is "available" only when all its required slots
  // are present in the env (e.g. Bedrock needs both AWS keys).
  const keys = apiKeysFromEnv()

  if (ALL_PROVIDERS.every(p => !keys[p])) {
    const allSlotNames = ALL_PROVIDERS.flatMap(p =>
      descriptorFor(p).credentialSlots.map(s => s.envName)
    )
    throw new Error(
      `Dev mode requires the credential env var(s) of one provider: ${allSlotNames.join(', ')}`
    )
  }

  let hostSpec = config.devHostConfig!

  // Auto-detect provider from available API keys if not explicitly set.
  // ALL_PROVIDERS preserves the priority order
  // (openai > claude > zai > bailian > vertex > bedrock).
  if (!hostSpec.model) {
    // Safe `!`: the `ALL_PROVIDERS.every(p => !keys[p])` throw-guard above
    // already proved at least one key is present.
    const provider = ALL_PROVIDERS.find(p => keys[p])!
    const defaultModel = descriptorFor(provider).defaultModel
    if (!defaultModel) {
      throw new Error(`[Main] auto-detected provider '${provider}' requires an explicit model`)
    }
    hostSpec = {
      ...hostSpec,
      model: { provider, name: defaultModel },
    }
    logger.info(
      { provider: provider },
      '[Main] Auto-detected provider: (based on available API key)'
    )
  }

  // Phase 6: Attach approval config to host spec if provided via env var
  if (config.approvalConfig && !hostSpec.approval) {
    hostSpec = {
      ...hostSpec,
      approval: config.approvalConfig,
    }
  }

  const host: HostCRD = {
    name: config.hostName,
    namespace: config.namespace,
    spec: hostSpec,
  }

  // R5 — parse `spec.llmPolicy` (dev mode has no ConfigStore, so fallback
  // providers won't build — failover stays inert, byte-identical to today).
  refreshFailoverPolicy(host)
  currentHost = host
  await initializeProvider(host, keys)

  // Initialize MCP manager
  mcpManager = new McpManager(
    config.mcpProxyEnabled ? config.mcpProxyUrl : undefined,
    undefined,
    createMcpTokenProviderFactory(),
    {
      grantExistence: (queries, { timeoutMs }) =>
        checkGrantExistence({ ...brokerTokenProviderDeps(), timeoutMs }, queries),
      userPartitionMax: OAUTH_USER_PARTITION_MAX,
      catalogBootstrap: config.mcpCatalogBootstrap,
    }
  )

  if (config.devMcpServers && config.devMcpServers.length > 0) {
    logger.info({ length: config.devMcpServers.length }, '[Main] Adding dev MCP server(s)')
    await admitDevelopmentMcpServers(config.devMcpServers, mcpManager)

    const tools = mcpManager.getAllTools()
    logger.info({ length: tools.length }, '[Main] Total tools available:')
  } else {
    logger.info({}, '[Main] No MCP servers configured in dev mode')
  }

  // Initialize agent (after provider and MCP manager are ready)
  await initializeAgent()

  // Start MCP status heartbeat (dev parity with production — spec §9.5)
  startMcpStatusHeartbeat()

  // Start RPC server
  await startRPCServer()

  // Before the heartbeat: its drain gate reads the publisher.
  startSessionCatalogPublisher()

  // Stage 3 — stateless lifecycle heartbeat + reversible DRAINING fence.
  startStatelessHeartbeat()

  logger.info({ detail: config.enableApproval ? 'ENABLED' : 'DISABLED' }, '[Main] Approval system:')
  logger.info({}, '[Main] MCP Host running in dev mode. Press Ctrl+C to exit.')
  logger.info({}, '[Main] Waiting for messages from channel-reader...')

  // Handle graceful shutdown
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

/**
 * Start the MCP Host service in production mode.
 */
async function startProductionMode(): Promise<void> {
  logger.info({}, '[Main] Starting in PRODUCTION MODE')
  logger.info({ hostName: config.hostName }, '[Main] Host name:')
  logger.info({ namespace: config.namespace }, '[Main] Namespace:')
  logger.info({}, 'Context mapper configured')

  const host = await getHost(config.hostName)

  if (!host) {
    logger.error({ hostName: config.hostName }, '[Main] Host CRD not found:')
    process.exit(1)
  }

  // R5 — parse `spec.llmPolicy` BEFORE the ConfigStore so its referenced
  // fallback credential slots are loaded from the LLM Secret at boot.
  refreshFailoverPolicy(host)
  await ensureConfigStore(host)
  const keys = apiKeysFromConfigStore(configStore!)

  currentHost = host
  await initializeProvider(host, keys)

  // §3.14 (stateless agents) — Ready never waits for MCP. The agent and the
  // RPC server (readiness route /v1/runtime/health) come up FIRST; MCP
  // discovery/connections run in the background below. initializeAgent()
  // tolerates a null mcpManager, and initializeMcpServers() wires the manager
  // into the agent when it lands (agent.setMcpManager).
  await initializeAgent()

  // Start watching for Host changes
  hostWatcher = new HostWatcher(config.hostName)
  await hostWatcher.start(onHostChange, onHostDelete)

  // Watch this tenant's LlmHook CRs so a hook-CR edit (caps/path/failMode/target)
  // that the current Host references re-resolves guardrails live (§8.2), without
  // a restart. Namespace-scoped, so only this tenant's hooks are surfaced.
  llmHookWatcher = new LlmHookWatcher()
  await llmHookWatcher.start(name => {
    const hooks = (
      currentHost?.spec.guardrails as { hooks?: Record<string, Array<{ id?: string }>> } | undefined
    )?.hooks
    const referenced =
      !!hooks &&
      Object.values(hooks).some(refs => Array.isArray(refs) && refs.some(r => r?.id === name))
    if (referenced) {
      logger.info({ name: name }, '[Main] Referenced LlmHook changed — re-resolving guardrails')
      void applyResolvedGuardrails()
    }
  })

  // Start MCP status heartbeat (keeps observedAt fresh for the desktop poll;
  // each tick no-ops until the MCP manager exists)
  startMcpStatusHeartbeat()

  // Start RPC server — readiness answers from here on
  await startRPCServer()

  // Before the heartbeat: its drain gate reads the publisher.
  startSessionCatalogPublisher()

  // Stage 3 — stateless lifecycle heartbeat + reversible DRAINING fence.
  startStatelessHeartbeat()

  // MCP discovery/connections — in the background, AFTER readiness (§3.14).
  // A failed initial attempt is logged loudly; the context-mapper poll then
  // reconciles the catalog (the platform tolerates the 'connecting' sweep).
  startMcpInitializationInBackground({
    initialize: () => initializeMcpServers(),
    afterInitialAttempt: () => ensureContextMapperPolling(),
  })

  logger.info({ detail: config.enableApproval ? 'ENABLED' : 'DISABLED' }, '[Main] Approval system:')
  logger.info({}, '[Main] MCP Host running. Press Ctrl+C to exit.')
  logger.info({}, '[Main] Waiting for messages from channel-reader...')

  // Handle graceful shutdown
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

/**
 * Start the dedicated stepless Plugin Workload SDK runtime. This is neither a
 * WorkflowService nor a standalone Host: port 8080 exposes only health and the
 * WRC-authenticated public bootstrap identity, while port 8099 serves the
 * workload SDK. Prompt credentials remain behind the per-attempt WRC broker.
 */
async function startPluginWorkloadSdkOnlyMode(): Promise<void> {
  if (!config.pluginWorkloadSdkEnabled || config.pluginWorkloadSdkRuntimeMode !== 'sdk-only') {
    throw new Error(
      'sdk-only runtime requires PLUGIN_WORKLOAD_SDK_ENABLED=true and PLUGIN_WORKLOAD_SDK_RUNTIME_MODE=sdk-only'
    )
  }

  logger.info(
    { workflowRecipeName: config.workflowRecipeName },
    '[Main] Starting in SDK-ONLY MODE (recipe: )'
  )
  setCodexPolicyBindingReader(() => sdkOnlyBindingAsPolicy())
  setGrokPolicyBindingReader(() => sdkOnlyGrokBindingAsPolicy())

  if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
  if (!runtimeAuth) {
    throw new Error(
      'sdk-only runtime requires MCP_HOST_RUNTIME_ACCESS_TOKEN, MCP_HOST_RUNTIME_REFRESH_TOKEN and MCP_HOST_GATEWAY_URL'
    )
  }
  startRuntimeAuthProactiveRefresh(runtimeAuth)

  if (!usageReporter) {
    const auth = runtimeAuth
    usageReporter = new UsageReporter({
      baseUrl: auth.baseUrl,
      getAccessToken: () => auth.accessToken,
      refreshOnUnauthorized: () => refreshWithRecovery(auth),
    })
  }

  let bootstrapContext: { provider: LlmProvider; defaultModel: string } | null = null
  pluginWorkloadSdkServer = maybeCreatePluginWorkloadSdkServer(config, runtimeAuth, {
    getLlmContext: () => bootstrapContext,
    usageReporter,
  })
  if (!pluginWorkloadSdkServer) {
    throw new Error('sdk-only runtime activation gate rejected the Plugin Workload SDK server')
  }

  await pluginWorkloadSdkServer.start()
  pluginWorkloadSdkBootstrapServer = new PluginWorkloadSdkBootstrapServer({
    port: config.serverPort,
    configure: request =>
      configurePluginWorkloadSdkBootstrapIdentity(request, {
        capabilityFamily: resolvePluginWorkloadSdkBootstrapCapabilityFamily(
          config.pluginWorkloadSdkCapabilities
        ),
        onConfigured: context => {
          bootstrapContext = context
        },
        verify: async (provider, model) => {
          if (!pluginWorkloadSdkServer) return null
          try {
            return await pluginWorkloadSdkServer.verifyPromptBridgeBootstrapV2(provider, model)
          } catch {
            return null
          }
        },
        verifyClientNotifications: async () => {
          if (!pluginWorkloadSdkServer) return null
          try {
            return await pluginWorkloadSdkServer.verifyClientNotificationsBootstrap()
          } catch {
            return null
          }
        },
      }),
  })
  try {
    // Kubernetes readiness becomes reachable only after the SDK listener and
    // the bootstrap surface are both bound, preventing a Ready-but-unusable Pod.
    await pluginWorkloadSdkBootstrapServer.start()
  } catch (err) {
    await pluginWorkloadSdkServer.stop()
    pluginWorkloadSdkServer = null
    throw err
  }

  logger.info({}, '[Main] SDK-only mcp-host ready — waiting for WRC identity bootstrap')
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

/**
 * Main entry point.
 */
async function main(): Promise<void> {
  logger.info({ detail: '='.repeat(50) }, 'Host runtime status')
  logger.info({}, 'MCP Host - Starting')
  logger.info({ detail: '='.repeat(50) }, 'Host runtime status')

  // M-18: Startup validation — crash-fail if auth is enabled but keys are missing.
  // Silently disabling auth leaves workflow endpoints unauthenticated with no indication
  // in metrics or logs that auth is off. In workflow mode this is always a misconfiguration.
  if (config.enableAuth && !config.authJwtPublicKey) {
    logger.error(
      {},
      '[Main] FATAL: enableAuth=true but CLERUM_AUTH_JWT_PUBLIC_KEY is not set — refusing to start'
    )
    process.exit(1)
  }
  if (
    config.enableAuth &&
    (config.runtimeKind === 'workflow' || config.runtimeKind === 'sdk-only') &&
    !config.wrcPublicKey
  ) {
    logger.error(
      { runtimeKind: config.runtimeKind },
      '[Main] FATAL: enableAuth=true in mode but WRC_PUBLIC_KEY_PEM is not set — refusing to start'
    )
    process.exit(1)
  }

  // D3 §1.3 — stateless lifecycle boot guard. A stateless Host whose session
  // db configuration cannot guarantee durability must not start: it would
  // silently lose every session on the next suspend.
  try {
    assertStatelessBootConfig({
      statelessLifecycle: config.statelessLifecycle,
      sessionStoreModeRaw: config.sessionStoreModeRaw,
      sessionDbDir: config.sessionDbDir,
      sessionDbPath: config.sessionDbPath,
      workspaceMemoryEnabled: config.memory.enabled,
      workspacePath: config.memory.workspacePath ?? '',
    })
  } catch (err) {
    if (err instanceof StatelessBootError) {
      logger.error({ err: err }, '[Main] FATAL:')
      process.exit(1)
    }
    throw err
  }

  try {
    assertStatelessCronPolicyConfig({
      statelessLifecycle: config.statelessLifecycle,
      enableApproval: config.enableApproval,
    })
  } catch (err) {
    if (err instanceof StatelessCronPolicyError) {
      logger.error({ err: err }, '[Main] FATAL:')
      process.exit(1)
    }
    throw err
  }

  // Stateless heartbeat target — same fail-loud posture as the boot guard
  // above. The emitter authenticates toward control-api's /mcp-host facade
  // through the workflow-approval gateway; without the gateway URL a
  // stateless Host could never report activity and would poison HCC's
  // suspend decisions.
  if (config.statelessLifecycle && !config.mcpHostGatewayUrl) {
    logger.error(
      {},
      '[Main] FATAL: CLERUM_STATELESS_LIFECYCLE=true but MCP_HOST_GATEWAY_URL is not set — refusing to start'
    )
    process.exit(1)
  }

  // Workflow approval: if workflow mode is active, all three approval env vars must be set.
  // Without them, steps that require approval cannot request gating from control-api.
  if (config.runtimeKind === 'workflow') {
    const missingApprovalVars: string[] = []
    if (!config.mcpHostRuntimeAccessToken) missingApprovalVars.push('MCP_HOST_RUNTIME_ACCESS_TOKEN')
    if (!config.mcpHostRuntimeRefreshToken)
      missingApprovalVars.push('MCP_HOST_RUNTIME_REFRESH_TOKEN')
    if (!config.mcpHostGatewayUrl) missingApprovalVars.push('MCP_HOST_GATEWAY_URL')
    if (!config.mcpHostWorkflowControlTokenFile && !config.mcpHostWorkflowControlToken) {
      missingApprovalVars.push('MCP_HOST_WORKFLOW_CONTROL_TOKEN_FILE')
    }
    if (missingApprovalVars.length > 0) {
      logger.error(
        { detail: missingApprovalVars.join(', ') },
        '[Main] FATAL: Workflow mode enabled but runtime token vars missing: — refusing to start'
      )
      process.exit(1)
    }
  }

  // M-11: Workflow mode — dispatch keeps the existing workflow startup
  // contract isolated from the stepless SDK-only runtime.
  await dispatchMcpHostRuntime(config.runtimeKind, {
    sdkOnly: startPluginWorkloadSdkOnlyMode,
    workflow: async () => {
      logger.info(
        { workflowRecipeName: config.workflowRecipeName },
        '[Main] Starting in WORKFLOW MODE (recipe: )'
      )

      const { WorkflowService } = await import('./workflow/workflowService')
      const { McpClient, staticTokenProvider } = await import('./mcp/client')

      rpcServer = new RPCServer(config.serverPort)

      // Inject a real HTTP MCP client factory so steps that declare mcpServers can
      // actually connect to them. Without this, WorkflowService uses a default factory
      // that always throws "No MCP client factory configured" (bug fix).
      const mcpClientFactory = (server: { name: string; url: string; authToken?: string }) => {
        const info = {
          name: server.name,
          transport: { type: 'streamableHttp' as const, url: server.url },
          enabled: true,
          status: { deployed: true, ready: true },
        } as McpServerInfo
        const client = new McpClient(info, staticTokenProvider(server.authToken))
        return {
          connect: (options?: { timeoutMs?: number; signal?: AbortSignal }) =>
            client.connect(options),
          listTools: async (options?: { timeoutMs?: number; signal?: AbortSignal }) =>
            (await client.listTools(options)).map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          callTool: async (
            toolName: string,
            args: Record<string, unknown>,
            options?: { timeoutMs?: number; signal?: AbortSignal }
          ) => {
            const raw = await client.callTool(toolName, args, options)
            return raw as { content: unknown; isError?: boolean }
          },
          disconnect: () => client.disconnect(),
        }
      }

      // Build the shared runtime auth once so WorkflowService and any
      // subsequent UsageReporter wiring share the refreshed access token.
      if (!runtimeAuth) runtimeAuth = createMcpHostRuntimeAuth()
      if (runtimeAuth) startRuntimeAuthProactiveRefresh(runtimeAuth)

      // Wire a UsageReporter for workflow mode so each LLM round-trip in
      // executeStep ships an LlmUsageEvent (source_kind='workflow') to
      // control-api. Without this the recipe's spend stays local to the
      // step response and never lands in usage_events / the dashboard.
      if (runtimeAuth && !usageReporter) {
        const auth = runtimeAuth
        usageReporter = new UsageReporter({
          baseUrl: auth.baseUrl,
          getAccessToken: () => auth.accessToken,
          refreshOnUnauthorized: () => refreshWithRecovery(auth),
        })
      }

      // Plugin Workload SDK LLM binding: a push-style holder updated by
      // WorkflowService.configure() — never a public getter, so the apiKey
      // stays unreachable through the service's public API surface.
      let pluginSdkLlmContext: {
        provider: LlmProvider
        defaultModel: string
      } | null = null

      const workflowService = new WorkflowService(config.workflowRecipeName, {
        mcpClientFactory,
        runtimeAuth,
        usageReporter,
        onLlmConfigured: context => {
          pluginSdkLlmContext = context
        },
        onPluginWorkloadSdkBootstrapConfigured: context => {
          pluginSdkLlmContext = context
        },
        verifyPluginWorkloadSdkBootstrapV2: async (provider, model) => {
          if (!pluginWorkloadSdkServer) return null
          try {
            return await pluginWorkloadSdkServer.verifyPromptBridgeBootstrapV2(provider, model)
          } catch {
            return null
          }
        },
        verifyPluginWorkloadSdkClientNotifications: async () => {
          if (!pluginWorkloadSdkServer) return null
          try {
            return await pluginWorkloadSdkServer.verifyClientNotificationsBootstrap()
          } catch {
            return null
          }
        },
      })
      rpcServer.setWorkflowService(workflowService)
      wireWorkflowApprovalRuntimeRoutes(rpcServer, {
        providerMessageAuthorization: handleProviderMessageAuthorization,
        slackContextSenders: input => forwardSlackContextSenders(input),
        providerWorkflowApprovalDecision: handleProviderWorkflowApprovalDecision,
        providerWorkflowApprovalResolve: handleProviderWorkflowApprovalResolve,
        workflowApprovalNotificationClaim: handleWorkflowApprovalNotificationClaim,
        workflowApprovalNotificationTerminal: handleWorkflowApprovalNotificationTerminal,
        workflowApprovalMediumEnrollment: handleWorkflowApprovalMediumEnrollment,
        telegramWorkflowApprovalVerification: handleTelegramWorkflowApprovalVerification,
      })
      await rpcServer.start()

      // Plugin Workload SDK: only recipe-bound mcp-hosts inside
      // sandbox-recipes pass the triple activation gate; everyone else logs
      // the structured reason and continues without the SDK. The LLM binding
      // comes from WorkflowService (POST /configure delivers the API key).
      pluginWorkloadSdkServer = maybeCreatePluginWorkloadSdkServer(config, runtimeAuth, {
        getLlmContext: () => pluginSdkLlmContext,
        usageReporter,
      })
      if (pluginWorkloadSdkServer) {
        await pluginWorkloadSdkServer.start()
      }

      logger.info({}, '[Main] Workflow mcp-host ready — waiting for /configure from WRC')
      process.once('SIGTERM', () => shutdown('SIGTERM'))
      process.once('SIGINT', () => shutdown('SIGINT'))
    },
    standalone: async () => {
      if (config.devMode) {
        await startDevMode()
      } else {
        await startProductionMode()
      }
    },
  })
  if (runtimeAuth) stopPr2ReadinessReporter = startPr2ReadinessReporter(runtimeAuth)
}

// Run main only when this module is the executable entry point. Keeping imports
// side-effect free allows the authoritative initialization contract to be
// regression-tested without starting the service.
/**
 * Test seams for main's own RPC wiring. A suite installs the agent and starts
 * the RPC server main wires, so it exercises main's handlers instead of copies
 * of them. Production never calls these.
 */
export const mainRpcTestSeams = {
  setAgent(next: AgentStateMachine | null): void {
    agent = next
  },
  /** The agent initializeAgent builds, without the rest of the boot. */
  createAgent(queue: MessageQueue, lifecycle: TaskLifecycle): AgentStateMachine {
    return createAgent(queue, lifecycle)
  },
  setMessageQueue(next: MessageQueue | null): void {
    messageQueue = next
  },
  setTaskLifecycle(next: TaskLifecycle | null): void {
    taskLifecycle = next
  },
  failoverEngine(): FailoverEngine | null {
    return failoverEngine
  },
  /** Undefined restores the handler's default timeout. */
  setSyncMessageTimeoutMs(ms: number | undefined): void {
    syncMessageTimeoutMs = ms
  },
  async startRPCServer(): Promise<RPCServer> {
    await startRPCServer()
    return rpcServer!
  },
}

if (require.main === module) {
  // Global crash guards (defense-in-depth): a throw that escapes a stray event
  // listener (e.g. a transport listener) must be LOGGED, not a silent process
  // exit. uncaughtException leaves the process in an undefined state, so we log
  // and exit non-zero for a clean k8s restart; an unhandledRejection is logged
  // for triage but is not treated as fatal on its own.
  process.on('uncaughtException', (err, origin) => {
    logger.error({ origin: origin, err: err }, '[Main] FATAL uncaughtException ():')
    process.exit(1)
  })
  process.on('unhandledRejection', reason => {
    logger.error(
      { err: reason instanceof Error ? reason : new Error('Unhandled rejection') },
      '[Main] unhandledRejection:'
    )
  })
  main().catch(error => {
    logger.error({ err: error }, '[Main] Fatal error:')
    process.exit(1)
  })
}

// Export for external access
export { messageQueue, agent, cronScheduler }
