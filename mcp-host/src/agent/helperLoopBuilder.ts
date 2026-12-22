import type { TaskBrakeConfig } from '../budget/taskBrake'
import type { ApprovalModeInputs } from '../core/approval/gateCause'
import { AttachmentReadLedger } from '../core/attachments/attachmentReadBudget'
import type { PressureContextManagerOptions } from '../core/extensions/contextManager'
import type { ToolLaneGuardrail } from '../core/guardrails'
import type {
  ContextManager,
  LlmPort,
  ReasoningPort,
  Safety,
  ToolRegistry,
} from '../core/interfaces'
import type { SimpleEventEmitter } from '../core/orchestration/eventEmitter'
import { type LoopConfig, buildLoopConfig } from '../core/orchestration/loopConfig'
import { mergeCollectedAttachments } from '../core/orchestration/toolUseLoopMessages'
import type { SpilloverStorage } from '../core/spillover'
import type { TokenCounter } from '../core/tokenizer/tokenCounter'
import type { Attachment, ChatMessage, Conversation, ToolDefinition } from '../core/types'
import { createHelperContextManager } from '../subAgents/helperContextManager'
import { createHelperConversation } from '../subAgents/helperConversation'
import { type HelperGovernedSink, createHelperEventEmitter } from '../subAgents/helperEvents'
import { helperTaskMessages, loadHelperIdentity } from '../subAgents/helperPrompt'
import { HELPER_MAX_ITERATIONS } from '../subAgents/limits'
import type { HelperModelGate } from '../subAgents/modelGate'
import { type DeniedReason, type SpawnDenials, withSpawnDenials } from '../subAgents/spawnDenials'
import { isHelperToolAllowed } from '../subAgents/toolPolicy'
import type { VisualInputContext } from '../visualInput/policy'
import type { Workspace } from '../workspace/service'
import type { TaskToolRegistry } from './taskExecutor'

/**
 * Settings of the parent's loop config a helper loop reuses as they are. The
 * parent executor records them each time it builds its own loop config.
 */
export interface SharedLoopSettings {
  servedProviderName?: () => string | undefined
  resolveCapability: VisualInputContext['resolveCapability']
  measureToolMessage?: (m: ChatMessage) => number
  guardrails?: ToolLaneGuardrail
  imageSourceIdentity: boolean
  providerName: string
  parentContextManagerOptions: PressureContextManagerOptions
  contextMaxTokens: number
  /** chainUsesOauthBroker over the executor's provider and its failover chain. */
  oauthBroker: boolean
}

/** What a helper registry changes against the parent's registry build. */
export interface HelperRegistryOptions {
  conversation: Conversation
  toolNameFilter: (name: string) => boolean
  attachmentLedger: AttachmentReadLedger
  fileNamePrefix: string
}

/** The parent executor's construction code, as a helper loop needs it. */
export interface HelperLoopContext {
  taskId: string
  parentConversation: Conversation
  workspace: Workspace | undefined
  coreEvents: SimpleEventEmitter
  createToolRegistry(opts: HelperRegistryOptions): Promise<TaskToolRegistry>
  createLlmPort(opts: {
    signal: AbortSignal
    usageConversation: Conversation
    breakdownConversation: Conversation
  }): LlmPort
  createReasoning(
    llmPort: LlmPort,
    identity: string,
    discoverableNatives: ToolDefinition[],
    breakdownConversation: Conversation
  ): { reasoning: ReasoningPort; systemPromptFor: (tools: ToolDefinition[]) => string }
  approvalModeInputs(): ApprovalModeInputs | undefined
  safety: Safety
  shared: SharedLoopSettings
  /** The parent's authorityV2 wrappers, present only on an authorityV2 turn. */
  wrapAuthority?: {
    toolRegistry(registry: ToolRegistry): ToolRegistry
    contextManager(contextManager: ContextManager): ContextManager
  }
  visualInput: VisualInputContext
  spillover: { storage?: SpilloverStorage; scope?: LoopConfig['spilloverScope'] }
  taskBrake?: TaskBrakeConfig
  toolTimeout: number
  createTokenCounter(): TokenCounter
  consumeParentIteration(): void
  governed: HelperGovernedSink
  modelGate: HelperModelGate
}

export interface HelperLoopSpec {
  helperKey: string
  index: number
  task: string
  context: string
  signal: AbortSignal
  /**
   * The spawn's denial set, present when approval cards apply. A call in it
   * is refused before the approval chain sees it, and `onSpawnDenied` fires.
   */
  spawnDenials?: SpawnDenials
  onSpawnDenied?: (toolName: string, params: Record<string, unknown>, reason: DeniedReason) => void
}

export interface HelperLoop {
  config: LoopConfig
  initialMessages: ChatMessage[]
  files: Attachment[]
  registry: ToolRegistry
  iterationsUsed: () => number
  /**
   * Records that a person allowed the helper's call `toolCallId` under
   * approval request `requestId`; the call's governed `tool_call` event
   * carries the id, once.
   */
  correlateApproval(toolCallId: string, requestId: string): void
}

/**
 * LoopConfig fields whose helper value is not the parent's: helper limits,
 * helper state, or helper prompt. Every other field the parent sets is set
 * for helpers too (the parity test reads this list).
 */
export const HELPER_LOOP_CONFIG_DIFFERS: ReadonlySet<keyof LoopConfig> = new Set<keyof LoopConfig>([
  'progressReporter',
  'toolProgressInterval',
  'maxIterations',
  'workflowTriggerRecovery',
  'spilloverKeyPrefix',
  'skipContextManager',
  'systemPromptFor',
  'reasoning',
  'conversation',
  'events',
  'contextManager',
  'onAttachments',
  // The parent's model-only text (the Slack channel context block or, on a Slack
  // turn without one, the sentences that still apply, such as the one about
  // names) belongs to the member's turn; a helper's loop never carries it.
  'modelOnlyContext',
  // Computed from the member's message; a helper's request holds no such message.
  'workflowIntentText',
])

/**
 * One helper's tool-use loop, built from the parent executor's own
 * construction code: the parent's approval closures, guardrail, LLM lane,
 * secret redactor and authority wrappers, over a filtered registry, the
 * helper conversation view, the helper prompt and the helper limits. With
 * `spec.spawnDenials`, the loop controller refuses the spawn's denied calls
 * first (`withSpawnDenials`).
 */
export async function buildHelperLoop(
  ctx: HelperLoopContext,
  spec: HelperLoopSpec
): Promise<HelperLoop> {
  const conversation = createHelperConversation(ctx.parentConversation)
  const tools = await ctx.createToolRegistry({
    conversation,
    toolNameFilter: isHelperToolAllowed,
    attachmentLedger: new AttachmentReadLedger(),
    fileNamePrefix: `h${spec.index + 1}-`,
  })
  const port = ctx.createLlmPort({
    signal: spec.signal,
    usageConversation: ctx.parentConversation,
    breakdownConversation: conversation,
  })
  const { reasoning, systemPromptFor } = ctx.createReasoning(
    port,
    await loadHelperIdentity(ctx.workspace),
    tools.discoverableNatives,
    conversation
  )
  const events = createHelperEventEmitter({
    taskId: ctx.taskId,
    helperKey: spec.helperKey,
    coreEvents: ctx.coreEvents,
    consumeParentIteration: ctx.consumeParentIteration,
    governed: ctx.governed,
  })
  const contextManager = createHelperContextManager({
    parentOptions: ctx.shared.parentContextManagerOptions,
    maxTokens: ctx.shared.contextMaxTokens,
    llmPort: port,
    // The helper adapter's own counter, so a helper's observed usage never
    // becomes the parent's last observed input tokens.
    tokenCounter: port.getTokenCounter?.() ?? ctx.createTokenCounter(),
    events,
    taskId: ctx.taskId,
  })
  const nativeNames = tools.nativeNames

  const config = buildLoopConfig({
    reasoning,
    toolRegistry: ctx.wrapAuthority?.toolRegistry(tools.registry) ?? tools.registry,
    safety: ctx.safety,
    events,
    conversation,
    loopController: spec.spawnDenials
      ? withSpawnDenials(
          tools.loopController,
          spec.spawnDenials,
          // Without a listener the refusal itself is the whole effect.
          spec.onSpawnDenied ?? (() => {})
        )
      : tools.loopController,
    isVerifiedInternalTool: name => nativeNames.has(name),
    contextManager: ctx.wrapAuthority?.contextManager(contextManager) ?? contextManager,
    progressReporter: undefined,
    maxIterations: HELPER_MAX_ITERATIONS,
    toolTimeout: ctx.toolTimeout,
    toolProgressInterval: 0,
    guardrails: ctx.shared.guardrails,
  })
  config.abortSignal = spec.signal
  config.providerName = ctx.shared.providerName
  if (ctx.shared.servedProviderName) config.servedProviderName = ctx.shared.servedProviderName
  config.visualInput = ctx.visualInput
  config.systemPromptFor = systemPromptFor
  config.imageSourceIdentity = ctx.shared.imageSourceIdentity
  const files: Attachment[] = []
  config.onAttachments = attachments => mergeCollectedAttachments(files, attachments)
  config.executionMode = 'interactive'
  const approvalMode = helperApprovalMode(ctx, spec.signal)
  if (approvalMode) config.approvalMode = approvalMode
  config.spilloverStorage = ctx.spillover.storage
  if (ctx.spillover.scope) config.spilloverScope = ctx.spillover.scope
  config.taskId = ctx.taskId
  config.spilloverKeyPrefix = `h${spec.helperKey}-`
  if (ctx.shared.measureToolMessage) config.measureToolMessage = ctx.shared.measureToolMessage
  config.bridge = tools.bridge
  if (ctx.taskBrake) config.taskBrake = ctx.taskBrake
  config.workflowTriggerRecovery = false

  return {
    config,
    initialMessages: helperTaskMessages(spec.task, spec.context),
    files,
    registry: tools.registry,
    iterationsUsed: () => events.iterations(),
    correlateApproval: (toolCallId, requestId) => events.correlateApproval(toolCallId, requestId),
  }
}

/**
 * The parent's live approval inputs, with each classifier call run through
 * the Host's helper model gate and cancelled by the helper's signal.
 */
function helperApprovalMode(
  ctx: HelperLoopContext,
  signal: AbortSignal
): ApprovalModeInputs | undefined {
  const inner = ctx.approvalModeInputs()
  if (!inner) return undefined
  return {
    ...inner,
    classify: async (call, description) => {
      if (signal.aborted) return 'CANCELLED'
      try {
        return await ctx.modelGate.run(() => inner.classify(call, description, signal), {
          signal,
          carriesImage: false,
          oauthBroker: ctx.shared.oauthBroker,
        })
      } catch (error) {
        // The gate's wait rejects once the helper's signal fires; that is a
        // cancellation, as the classifier itself reports it. Anything else
        // is a fault and propagates.
        if (signal.aborted) return 'CANCELLED'
        throw error
      }
    },
  }
}
