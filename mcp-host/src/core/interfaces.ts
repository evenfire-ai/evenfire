/**
 * Core interfaces for the Clerum agent architecture.
 *
 * Seven layer boundaries + extension points + supporting types.
 * Each interface represents a clean boundary between architectural layers.
 *
 * Phase 1: Pure interface definitions — no implementations.
 */
import type { ImageInputCapability, VisualInputContext } from '../visualInput/policy'
import type { GateCause } from './approval/gateCause'
import type { TokenCounter } from './tokenizer/tokenCounter'
import type { GitReadAvailability } from './tools/gitRead/probe'
import {
  AgentEvent,
  ChatMessage,
  CompletionRequest,
  CompletionResponse,
  Conversation,
  IncomingMessage,
  OutgoingResponse,
  PendingApproval,
  ReasoningContext,
  RespondResult,
  SanitizedOutput,
  StatusUpdate,
  ToolCompletionRequest,
  ToolCompletionResponse,
  ToolDefinition,
  ToolOutput,
  ToolResult,
  ValidationResult,
} from './types'

// ─── LLM Port ───────────────────────────────────────────────

export interface LlmPort {
  getImageInputCapability?(signal?: AbortSignal): Promise<ImageInputCapability>
  complete(request: CompletionRequest): Promise<CompletionResponse>
  completeWithTools(request: ToolCompletionRequest): Promise<ToolCompletionResponse>
  modelName(): string
  /**
   * Provider-aware token counter. Optional only for legacy callers in tests
   * that build a minimal `LlmPort`; production wiring (P.2) always provides
   * one. Consumers that need an authoritative pre-flight count call
   * `getTokenCounter()?.count(...)` and fall back to the heuristic when
   * absent.
   */
  getTokenCounter?(): TokenCounter
  /** Counters for all destinations that may receive this turn's paged output. */
  getToolTokenCounters?(): readonly TokenCounter[]
}

// ─── Reasoning ──────────────────────────────────────────────

export interface ReasoningPort {
  respondWithTools(context: ReasoningContext): Promise<RespondResult>
  continueWithToolResults(context: ReasoningContext, results: ToolResult[]): Promise<RespondResult>
}

export interface ReasoningFactory {
  create(systemPrompt?: string): ReasoningPort
}

// ─── Tool Registry ──────────────────────────────────────────

export interface ToolRegistry {
  get(name: string): Tool | null
  listDefinitions(): ToolDefinition[]
  register(tool: Tool): void
}

export type ToolTraceKind = 'internal_tool' | 'mcp_server_tool' | 'workflow'

export interface ToolTraceDescriptor {
  kind: ToolTraceKind
  sourceRef: string | null
}

export interface RequestImageUsage {
  images: number
  /** Decoded image bytes. */
  bytes: number
  /**
   * Longest side of any image already in the request, or Infinity when one
   * carries no geometry; 0 when there is none.
   */
  maxSide: number
}

/**
 * Passed to Tool.execute() for tools that stream output during execution.
 * Tools that opt in (via supportsProgressOutput() === true) call onOutput()
 * as stdout/stderr chunks become available. The consumer (the tool-use loop's
 * progress watcher) buffers these into a RingBuffer and publishes periodic
 * `tool_progress` SSE events.
 */
export interface ExecutionContext {
  /** Execution budget, excluding bounded termination cleanup. */
  timeoutMs?: number
  signal?: AbortSignal
  visualInput?: VisualInputContext
  /**
   * Images the model request already carries when this call runs: every image
   * part of the conversation plus the images of earlier results in this batch.
   * An upper bound (no deduplication). Absent when the caller has no request
   * context.
   */
  requestImages?: RequestImageUsage
  /** Pure estimate of the complete sanitized/wrapped message for this call. */
  measureResult?: (content: string) => number
  /**
   * Tool calls this as output becomes available (not required to be line-aligned
   * — the ring buffer handles line boundaries).
   */
  onOutput(chunk: string): void
}

/**
 * Workspace paths a tool call reads, as the model wrote them (the same form
 * `file_read {path}` takes).
 * - `subtrees`: a path may be a directory, and the call reads all of it.
 * - `wholeWorkspace`: the call's reads are not bounded by `paths`.
 */
export interface FileReads {
  readonly paths: readonly string[]
  readonly subtrees?: true
  readonly wholeWorkspace?: true
}

export interface ToolEmissionContext {
  measureContent(content: string): number
  renderContent(content: string): string
}

export interface Tool {
  name(): string
  description(): string
  parametersSchema(): Record<string, unknown>
  execute(params: Record<string, unknown>, context?: ExecutionContext): Promise<ToolOutput>
  requiresSanitization(): boolean
  requiresApproval(): boolean
  /** Optional live parameter validation, run before approval and rechecked by
   * the implementation at dispatch when its schema can change while suspended. */
  validateParams?(params: Record<string, unknown>): ValidationResult | Promise<ValidationResult>
  /**
   * Optional. Other native tool names whose CRD `tools.<name>: true` override
   * also forces a card for this call. A `false` on those names never loosens
   * this tool.
   */
  approvalAlso?(params: Record<string, unknown>): readonly string[]
  /**
   * Optional. The workspace files this call reads, so guardrail `file_read`
   * rules apply to them (rules only; hooks are not called). A single path gets
   * what `file_read` on it gets. A subtree or whole-workspace read can be
   * stricter: a rule counts as covering every file in it only when that is
   * proven. `undefined` means the call reads no file content.
   */
  fileReads?(params: Record<string, unknown>): FileReads | undefined
  /**
   * Safe, producer-owned classification for governed replay. This must never
   * include tool arguments or output. Native tools may omit it and are then
   * classified as internal by the orchestration layer.
   */
  traceDescriptor?(params: Record<string, unknown>, output?: ToolOutput): ToolTraceDescriptor
  /**
   * Optional. Return true if this tool writes to `context.onOutput()` during
   * execute(). Signals the tool-use loop to attach a progress watcher.
   * Tools that don't opt in get zero runtime overhead from this feature.
   */
  supportsProgressOutput?(): boolean
  /** Local implementation-owned bounded cleanup after execution is stopped. */
  timeoutCleanupMs?(): number
  /**
   * Optional. Return true when the tool's output is bounded by its own
   * contract (the caller chose the page, or the output is a blob already
   * spilled once), so the tool loop ships it inline instead of replacing it
   * with a spillover summary. Tools that do not opt in are spilled at the
   * configured threshold.
   */
  spilloverExempt?(): boolean
  /**
   * Optional. This tool's own execution deadline in milliseconds. When present
   * it replaces `LoopConfig.toolTimeout` for this tool only.
   */
  executionTimeoutMs?(): number
  /** Final budget/revocation fence, after result transforms and before publication. */
  finalizeResult?(
    result: ToolResult,
    context: ToolEmissionContext
  ): ToolResult | Promise<ToolResult>
  /**
   * True when the concrete producer owns abort/timeout settlement and callers
   * must await that promise instead of racing cancellation cleanup. Used by
   * physical-execution tools whose late effects must be fenced before release.
   */
  joinsAbortSettlement?(): boolean
}

// ─── Channel ────────────────────────────────────────────────

export interface Channel {
  receive(): AsyncIterable<IncomingMessage>
  respond(original: IncomingMessage, response: OutgoingResponse): Promise<void>
  sendStatus(status: StatusUpdate): void
}

// ─── Safety ─────────────────────────────────────────────────

export interface Safety {
  validateInput(input: string): ValidationResult
  validateToolParams(toolName: string, params: Record<string, unknown>): ValidationResult
  sanitizeOutput(toolName: string, output: string): SanitizedOutput
  wrapForLlm(toolName: string, content: string, wasSanitized: boolean): string
  /** Same sanitizer and wrapper, without per-call observability effects. */
  previewOutputForLlm?(toolName: string, content: string): string
}

// ─── Storage ────────────────────────────────────────────────

export interface Storage {
  loadConversation(id: string): Promise<Conversation | null>
  saveConversation(conversation: Conversation): Promise<void>
  loadSystemPrompt(): Promise<string | null>
}

// ─── Event Emitter ──────────────────────────────────────────

export interface AgentEventEmitter {
  emit(event: AgentEvent): void
  on(type: AgentEvent['type'], handler: (event: AgentEvent) => void): void
  off(type: AgentEvent['type'], handler: (event: AgentEvent) => void): void
}

// ─── Extension Points ───────────────────────────────────────

export interface PromptBuilder {
  buildSystemPrompt(
    tools: ToolDefinition[],
    identity?: string,
    metadata?: Record<string, unknown>
  ): ChatMessage
}

export interface ToolOutputProcessor {
  beforeExecution(toolName: string, params: Record<string, unknown>): ValidationResult
  afterExecution(toolName: string, output: ToolOutput): string
  /** Pure preparation for bounded native tools; never executes a tool or hook. */
  previewForLlm?(toolName: string, content: string): string
}

export interface LoopController {
  shouldAccept(content: string, iteration: number): boolean
  onTextRejected(content: string, iteration: number): ChatMessage | null
  /**
   * `refuse` answers the call with `content` as an error result, without a
   * card and without running it (a helper's call the person already refused
   * in this spawn).
   */
  beforeTool(
    toolName: string,
    params: Record<string, unknown>,
    toolCallId?: string
  ):
    | 'proceed'
    | 'skip'
    | { type: 'suspend'; approval: PendingApproval; cause?: GateCause }
    | { type: 'refuse'; content: string }
  onExhaustion(iteration: number): string
  refreshTools(currentTools: ToolDefinition[]): Promise<ToolDefinition[]>
}

/**
 * Options bag accepted by `ContextManager.manage()`. All fields optional —
 * callers that don't need them keep using the binary `manage(messages, conv)`
 * form. P.5 introduces the slots; T1.1 / T3.2 fill them in.
 */
export interface ContextManageOptions {
  /**
   * Optional topic hint. When set, downstream summarizers (T1.1) bias roughly
   * 60% of the summary budget toward content related to this topic. Only
   * honored by the `Summarize` tier.
   */
  focus?: string

  /**
   * Forces a specific compaction tier instead of letting pressure decide.
   * Used by `POST /v1/runtime/compact` (T1.1) and integration tests that need
   * to exercise a single branch deterministically.
   */
  forceTier?: 'summarize' | 'truncate' | 'moveToWorkspace'

  /**
   * P1-012: when true, the `Summarize` tier (T1.1) bypasses the auxiliary LLM
   * (T3.2) and routes directly to the main provider. Used by the
   * `/v1/runtime/compact` endpoint when `focus` is supplied — Haiku-class aux
   * models may not respect the focus-topic budget allocation reliably, so
   * operator-triggered compactions with focus opt into the main LLM.
   * Automatic compactions (no focus) continue to use the auxiliary port.
   */
  useMainLlm?: boolean

  /**
   * Tool definitions that travel with the next request. They share the
   * request byte cap with the messages, so pressure counts them too (#731).
   * The loop passes the registry's full list, a superset of what it presents,
   * so the count errs high.
   */
  tools?: ToolDefinition[]

  /**
   * The system prompt that travels with the next request: identity files, the
   * daily-log snapshot and the tool guidance. It is not part of `messages` (the
   * reasoning port prepends it or ships it out of band), yet it shares the
   * request cap, so pressure counts it as one system message.
   */
  systemPrompt?: string

  /**
   * Model-only text the loop projects onto the next request (the Slack channel
   * context block or, on a Slack turn without one, the sentences that still
   * apply, such as the one about names). Like `systemPrompt` it is not part of
   * `messages` yet shares the request cap, so pressure counts it the same way.
   */
  modelOnlyText?: string
}

export interface ContextManager {
  /**
   * P.5 canonical signature. `conversation` is required so downstream plans
   * (T1.4 anti-thrash counter, T2.2 prompt cache invalidation) can read/write
   * per-session state without a silent bypass. The defensive guard against
   * compaction during a pending approval (IronClaw invariant #1) lives in the
   * implementations — `manage()` returns a passthrough when
   * `conversation.pending_approval !== undefined`.
   */
  manage(
    messages: ChatMessage[],
    conversation: Conversation,
    options?: ContextManageOptions
  ): ChatMessage[] | Promise<ChatMessage[]>
}

// ─── Native Tool Config ─────────────────────────────────────

export interface NativeToolConfig {
  workspacePath: string
  shellTimeout: number
  toolTimeout: number
  toolProgressInterval: number
  httpAllowlist: string[]
  envAllowlist: string[]
  memoryMaxSize: number
  /** Cron×stateless (CLERUM_STATELESS_LIFECYCLE): steers the cron_manage
   *  stateless notice. Optional so existing construction sites stay valid. */
  statelessLifecycle?: boolean
  /** Per-call byte ceiling and default page of `clerum__attachment_read`
   *  (#666). Registering the tool for a message with `kind:'file'` attachments
   *  requires it. Pages are shipped inline, so the value is measured against
   *  the context budget, not the spillover threshold. */
  attachmentTextReadMaxBytes?: number
  /** The process's git probe (`probeGitRead`). Absent or unavailable: no `git_read`. */
  gitRead?: GitReadAvailability
  /** profile-ui origin for EvenDrive web links in GFS tool results; null or absent means none. */
  profileUiBaseUrl?: string | null
}
