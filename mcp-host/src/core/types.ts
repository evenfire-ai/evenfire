/**
 * Core data types for the Clerum agent architecture.
 *
 * These types define the wire protocol and internal data structures
 * used across all layers (Provider, Reasoning, Orchestration, Agent Core).
 *
 * Phase 1: Pure type definitions — no runtime behavior changes.
 */
import type { FileReferenceDigest, FileReferenceV1 } from '@clerum/gfs-interaction-policy'
import type { LlmProviderId } from '@clerum/llm-providers'
import type { IncomingMessage as HostIncomingMessage } from '../server/types'
import type { GfsImageSource } from '../visualInput/policy'
import type { ApprovalMode } from './approval/approvalMode'
import type { GateCause } from './approval/gateCause'
import type { ShellCardDescriptor } from './approval/shellCard'
import type { AttachmentReadLedgerSnapshot } from './attachments/attachmentReadBudget'
import type { SystemPromptParts } from './reasoning/systemPrompt'

// ─── Message Types ──────────────────────────────────────────

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool'

/**
 * Wire provenance of an image part (issue #650). The Host resolves it from the
 * trusted attachment that produced the bytes, and the Codex V2 contract carries
 * it so a visual part stays attributable to the message or tool call it came
 * from. Provenance never reaches a provider that maps parts field by field.
 */
export type MessageContentImageSource =
  | { kind: 'attachment'; attachmentId: string; messageId: string }
  | { kind: 'tool'; attachmentId: string; toolCallId: string }

/** sourceIdentityOnly is internal projection metadata; it never belongs to the provider wire. */
export type MessageContentPart =
  | { type: 'text'; text: string; sourceIdentityOnly?: true }
  | {
      type: 'image'
      mimeType: 'image/jpeg' | 'image/png'
      data: string
      /** Extra source copy, omitted from the legacy view while another current frame represents it. */
      sourceIdentityOnly?: true
      /** Producer-measured image shape; used by provider-attempt policy without redecoding. */
      width?: number
      height?: number
      /** Optional producer-attached display name for channel-retained demotion notices. */
      filename?: string
      /** Strict container framing check result from /ingest; only true images may reach providers. */
      visualValid?: boolean
      /**
       * Optional so pre-#650 producers and provider translators keep compiling;
       * `codexSubscription` rejects an image part without a usable source
       * instead of shipping an unattributable frame.
       */
      source?: MessageContentImageSource | GfsImageSource
    }

export interface ChatMessage {
  role: MessageRole
  content: string
  /**
   * Set when the turn carries images (user attachments or tool-result frames).
   * Invariant: when parts are present, `content` is the '\n'-join of the text
   * parts. The Codex V2 parser enforces that equality, and the local producers
   * below keep both fields in sync.
   */
  contentParts?: MessageContentPart[]
  /**
   * Issue #654 / #1640 — distinguishes non-Desktop image origins:
   * - `'tool_result'`: screenshots/images returned by tools (withheld on non-vision models).
   * - `'channel_retained'`: images retained from Telegram/Slack/Teams in `ChannelAttachmentStore`
   *   (demoted gracefully on non-vision models, failover, invalid framing, or visual-limit overflow).
   * Absent for Desktop `rpc` user inline images, which retain `#654/#669` hard-refusal.
   */
  imageOrigin?: 'tool_result' | 'channel_retained'
  tool_call_id?: string
  name?: string
  tool_calls?: ToolCall[] | null
  /**
   * Provider reasoning that must accompany the assistant tool call on the next
   * OpenAI-compatible request. ZAI GLM reasoning models require this field to
   * remain on the same tool-call message; it is absent for providers that do
   * not return reasoning.
   */
  reasoning_content?: string | null
  /** Opaque provider state that must travel with this assistant tool-call message. */
  provider_continuation?: ProviderContinuation
  /**
   * IronClaw invariant #2 (P.3, Opción D): lateral field that points at a
   * spillover blob written by T1.5. `content` always stays a string (a rich
   * summary if the blob exists, the literal output otherwise) so the wire
   * format never breaks. The resolver swaps in the full body at resume time.
   */
  spillover_ref?: string
  /**
   * Host-only, never sent to a provider: the message belongs to a turn that
   * looked up the channel directory.
   */
  directoryTurn?: true
  /**
   * Host-only, never sent to a provider: on the last message of an approval's
   * snapshot, why shared memory is closed for the suspended turn. Absent when
   * it is open.
   */
  directoryState?: 'closed' | 'marked'
}

/**
 * Authoritative text of a message whose parts are present. Codex V2 defines
 * `content` as the '\n'-join of the text parts, so producers and the provider
 * adapter derive it from the same place instead of trusting two copies that can
 * disagree after redaction.
 */
export function textContentFromParts(parts: MessageContentPart[]): string {
  return parts
    .filter((part): part is Extract<MessageContentPart, { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('\n')
}

/**
 * Prepend `prefix` to the text carried by `parts` without reordering them. The
 * `<turn-context>` block uses this so a message with images keeps `content` and
 * its text parts equal after the prepend.
 */
export function prependTextToParts(
  parts: MessageContentPart[],
  prefix: string
): MessageContentPart[] {
  const index = parts.findIndex(part => part.type === 'text')
  if (index < 0) return [{ type: 'text', text: prefix }, ...parts]
  return parts.map((part, i) =>
    i === index && part.type === 'text' ? { ...part, text: prefix + part.text } : part
  )
}

/**
 * Opaque reasoning state a provider returned with a tool-call turn, replayed on
 * the next request of the same tool loop so the model does not re-derive it.
 */
export interface ProviderContinuation {
  /**
   * Replayed only to a driver with the same four fields. `epoch` identifies the
   * driver instance: `{provider, model}` alone cannot tell two credentials, or a
   * cold resume, apart, and a blob is only valid for the account that made it.
   */
  owner: {
    provider: LlmProviderId
    protocol: 'openai-responses'
    model: string
    epoch: string
  }
  /**
   * Original output order. Reasoning items are opaque and never interpreted or
   * shown. Function calls and the message are markers only: their content comes
   * from the same ChatMessage's `tool_calls` and `content` at encode time, so
   * the message stays the single source of truth for what is replayed.
   */
  layout: readonly (
    | { kind: 'reasoning'; item: unknown }
    | { kind: 'function_call'; call_id: string; id: string }
    | { kind: 'message'; id: string }
  )[]
  /**
   * Digest of the decoded `{tool_calls, hasContent}`. A message whose calls or
   * text-presence changed after decode no longer matches, and its layout is not
   * replayed.
   */
  digest: string
}

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown> // JSON Schema
}

export interface Attachment {
  id: string
  kind: 'image' | 'file'
  mimeType: string
  encoding: 'base64'
  dataBase64: string
  filename?: string
  caption?: string
  width?: number
  height?: number
  sourceTool?: string
  lane?: 'workflow_result' | 'internal_generated_artifact' | 'tool_image'
  artifactFormat?: string
  artifactName?: string
  sizeBytes?: number
  redactionState?: 'applied' | 'scanned' | 'skipped:binary'
  producer?: string
  /** Producer-validated provenance; never supplied by model arguments. */
  visualSource?: GfsImageSource
  /** Inline `kind:'file'` only: media type the host detected from the bytes. */
  detectedMediaType?: string
  /** Inline `kind:'file'` only: digest the host recomputed and verified. */
  digest?: FileReferenceDigest
  /**
   * Inline `kind:'file'` only, set by admission. Internal: it is described to
   * the model through the turn context and never serialized as content.
   */
  fileReference?: FileReferenceV1
}

/** #666 R4-M2 — file-attachment metadata kept for durable resume, no bytes. */
export type ResumeFileAttachment = Omit<Attachment, 'dataBase64'> & { kind: 'file' }

/**
 * #666 R4-M2 — the source message persisted with an approval so a cold
 * restart rebuilds the file-reference pins and attachment lines. Image
 * attachments are dropped (their content lives in the frozen snapshot) and
 * inline file bytes (dataBase64) never persist.
 */
export type ResumeSourceMessage = Pick<
  HostIncomingMessage,
  | 'content'
  | 'readableContent'
  | 'mentions'
  | 'channelConversation'
  | 'channelType'
  | 'channelId'
  | 'sender'
  | 'senderName'
  | 'timestamp'
  | 'messageId'
  | 'hostRef'
  | 'threadId'
  | 'replyThreadId'
  | 'imageModel'
  | 'fileReferenceResolutions'
  | 'locationReferenceResolutions'
  | 'authorityV2'
  | 'channelAttachmentIds'
  | 'attachmentIngestErrors'
> & {
  /** Only the team scope survives; the channel's raw payload is not persisted. */
  metadata?: { teamId: string }
  attachments?: ResumeFileAttachment[]
  /** Issue #1640 (X11) — originating verified linked user ID; a cold boot restores it as `admittedLinkedUserId` for the channel reconcile's identity scope. */
  linkedUserId?: string
  /** Issue #1640 (X11) — minimal allowlisted provider identity; the channel reconcile's identity scope reads it on a rehydrated approval. */
  providerIdentity?: HostIncomingMessage['providerIdentity']
}

// ─── Completion Types ───────────────────────────────────────

export enum FinishReason {
  Stop = 'stop',
  Length = 'length',
  ToolUse = 'tool_use',
  ContentFilter = 'content_filter',
  Unknown = 'unknown',
}

export interface TokenUsage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
  /**
   * T2.2 (P1-006). Anthropic-only today (other providers leave these unset).
   * `cache_read_tokens` ≡ `cache_read_input_tokens` from the SDK;
   * `cache_write_tokens` ≡ `cache_creation_input_tokens`.
   */
  cache_read_tokens?: number
  cache_write_tokens?: number
}

/**
 * Per-call attribution context for the usage reporter. Static fields like
 * host_ref and context_ref are owned by the adapter; the dimensions that
 * vary per task (source_kind, user_id, etc.) come from the call site.
 */
export interface UsageContext {
  source_kind: 'channel' | 'desktop' | 'workflow' | 'cron' | 'unknown' | 'plugin_workload_sdk'
  /** Immutable ingress trace identity. It is carried to usage ingestion, not treated as DB authority. */
  traceContext?: TraceContextV1 | null
  team_id?: string | null
  user_id?: string | null
  sender?: string | null
  channel_type?: string | null
  recipe_name?: string | null
  cron_job_id?: string | null
  task_id?: string | null
  iteration?: number | null
}

export interface CompletionRequest {
  messages: ChatMessage[]
  max_tokens?: number
  temperature?: number
  stop_sequences?: string[]
  /** Abort signal forwarded to the underlying LLM HTTP call. */
  signal?: AbortSignal
  /** Optional attribution for the usage reporter. Adapter no-ops when absent. */
  usageContext?: UsageContext
  /**
   * T2.2 — Tiered system prompt. When set, `messages` MUST NOT carry a
   * `role:'system'` entry — the parts go through the cache-aware path
   * (cache_control breakpoints on Anthropic, concat for other providers).
   * Leaving this `undefined` preserves the legacy single-string path.
   */
  systemPromptParts?: SystemPromptParts
}

export interface CompletionResponse {
  content: string
  usage: TokenUsage
  /** True only when the provider response carried authoritative token counters. */
  usage_reported?: boolean
  finish_reason: FinishReason
  /**
   * Physical ledger identity when the provider authorized a spend (Codex).
   * Absent for static-credential providers that use a separate ticket issuer.
   */
  providerAttemptId?: string
  providerAttemptIndex?: number
}

export interface ToolCompletionRequest {
  messages: ChatMessage[]
  tools: ToolDefinition[]
  max_tokens?: number
  temperature?: number
  tool_choice?: 'auto' | 'none' | 'required'
  /** Abort signal forwarded to the underlying LLM HTTP call. */
  signal?: AbortSignal
  /** Optional attribution for the usage reporter. Adapter no-ops when absent. */
  usageContext?: UsageContext
  /**
   * T2.2 — Tiered system prompt. When set, `messages` MUST NOT carry a
   * `role:'system'` entry — see `CompletionRequest.systemPromptParts`.
   */
  systemPromptParts?: SystemPromptParts
}

export interface ToolCompletionResponse {
  content: string | null
  tool_calls: ToolCall[] | null
  reasoning_content?: string | null
  provider_continuation?: ProviderContinuation
  usage: TokenUsage
  /** True only when the provider response carried authoritative token counters. */
  usage_reported?: boolean
  finish_reason: FinishReason
}

// ─── Reasoning Types ────────────────────────────────────────

export interface ReasoningContext {
  messages: ChatMessage[]
  available_tools: ToolDefinition[]
  job_description?: string
  current_state?: string
  /** Abort signal forwarded down to the LLM HTTP call. */
  signal?: AbortSignal
}

export type RespondResult =
  | { type: 'text'; content: string }
  | {
      type: 'tool_calls'
      calls: ToolCall[]
      content?: string
      reasoning_content?: string | null
      provider_continuation?: ProviderContinuation
      usage?: TokenUsage
    }
  | {
      /**
       * The provider stopped at its output limit while emitting tool calls, so
       * at least the last call's arguments may be partial. The loop decides
       * whether to ask the model to recover or to end the turn.
       */
      type: 'truncated_tool_calls'
      calls: ToolCall[]
      content?: string
      reasoning_content?: string | null
      usage?: TokenUsage
      usage_reported?: boolean
      /** Model that produced the response, for diagnostics. */
      model?: string
    }
  | { type: 'need_approval'; approval: PendingApproval }
  | { type: 'error'; error: Error }

// ─── Tool Execution Types ───────────────────────────────────

export interface ToolResult {
  tool_call_id: string
  name: string
  content: string
  is_error: boolean
  attachments?: Attachment[]
  metadata?: Record<string, unknown>
  /** Token estimate of the final model-visible message; not part of its content. */
  emittedMessageCost?: number
  /**
   * Pre-sanitization content for user-facing output preview.
   * WARNING: bypasses the XML safety wrapper. Do NOT use in LLM messages.
   * Intentionally unsanitized so the UI shows the real tool output, not the wrapped version.
   */
  rawContent?: string
  /**
   * IronClaw invariant #2 (P.3, Opción D): when T1.5 lands, this carries a
   * `spillover://<task_id>/<tool_call_id>` URI that the resolver swaps in at
   * resume time. Undefined for inline results, and for a result that went
   * through a post_tool_use hook, which saw only the summary.
   */
  spillover_ref?: string
  /**
   * Set only by a trusted tool's `finalizeResult` (after the safety transform):
   * the turn ends after this batch with `message` as the reply, and no further
   * model call is made. Later calls of the batch are answered without running.
   */
  stopTurn?: { message: string }
  /**
   * Set on a result a pending approval carries from an earlier batch of its
   * turn: the approval's `context_snapshot` already holds this result's tool
   * message, so a resume must not append it again. Tool-call ids cannot tell
   * the batches apart, because some drivers restart them on every response.
   */
  answeredInSnapshot?: true
}

export interface ToolOutput {
  content: string
  duration_ms: number
  is_error: boolean
  attachments?: Attachment[]
  metadata?: Record<string, unknown>
}

// ─── Safety Types ───────────────────────────────────────────

export interface ValidationResult {
  is_valid: boolean
  errors: string[]
}

export interface SanitizedOutput {
  content: string
  was_modified: boolean
  warnings: string[]
}

// ─── Channel Types ──────────────────────────────────────────

export const TRACE_CONTEXT_MAX_CORRELATION_REFS = 16
export const TRACE_CONTEXT_MAX_CORRELATION_REF_LENGTH = 256

export interface TraceContextV1 {
  version: 1
  runId: string
  sessionId?: string | null
  origin: 'channel_event' | 'direct_chat' | 'api'
  correlationRefs: readonly string[]
}

export function isTraceContextV1(value: unknown): value is TraceContextV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false

  const context = value as Record<string, unknown>
  const allowedKeys = new Set(['version', 'runId', 'sessionId', 'origin', 'correlationRefs'])
  if (Object.keys(context).some(key => !allowedKeys.has(key))) return false
  if (context.version !== 1) return false
  if (typeof context.runId !== 'string' || context.runId.trim().length === 0) return false
  if (
    context.sessionId !== undefined &&
    context.sessionId !== null &&
    (typeof context.sessionId !== 'string' || context.sessionId.trim().length === 0)
  ) {
    return false
  }
  if (!['channel_event', 'direct_chat', 'api'].includes(context.origin as string)) return false
  if (!Array.isArray(context.correlationRefs)) return false
  if (context.correlationRefs.length > TRACE_CONTEXT_MAX_CORRELATION_REFS) return false

  return context.correlationRefs.every(
    ref =>
      typeof ref === 'string' &&
      ref.length > 0 &&
      ref.length <= TRACE_CONTEXT_MAX_CORRELATION_REF_LENGTH
  )
}

export interface IncomingMessage {
  id: string
  channel: string
  user_id: string
  content: string
  metadata: Record<string, unknown>
  received_at: Date
  traceContext?: TraceContextV1 | null
}

export interface OutgoingResponse {
  content: string
  metadata?: Record<string, unknown>
}

export type StatusUpdateType = 'thinking' | 'tool_started' | 'tool_completed' | 'approval_needed'

export interface StatusUpdate {
  type: StatusUpdateType
  detail?: string
}

// ─── Conversation Types ─────────────────────────────────────

export enum ConversationState {
  Idle = 'idle',
  Processing = 'processing',
  AwaitingApproval = 'awaiting_approval',
}

export interface Conversation {
  id: string
  user_id: string
  /**
   * The serialized session key this conversation is stored under
   * (`<userId>:<channelType>:<channelId>[:<threadId>]` — see `session.ts`).
   *
   * Distinct from `user_id`, which is the bare identity (`msg.sender`). The
   * store's LRU/evict key, `getSessionByKey`, the executor-busy guard, and the
   * prompt-cache key all key on THIS value, so they must agree. Optional for
   * back-compat with conversations created before this field existed; callers
   * fall back to `user_id` when absent.
   */
  session_key?: string
  state: ConversationState
  turns: Turn[]
  pending_approval?: PendingApproval
  auto_approved_tools: Set<string>
  /**
   * Exact tool names denied in this conversation → the user who denied each
   * (null when unknown). Checked before any allowlist and persisted on
   * `sessions.denied_tools`. Read and change it only through denialPolicy.
   */
  denials?: Map<string, string | null>
  /**
   * Session-scoped tools (SESSION_SCOPED_APPROVAL_TOOLS) approved without
   * "always" during the current task. Every later call of the task proceeds,
   * including after resumes; `startTurn` clears it when the next user message
   * starts a new task. Ephemeral (like `auto_approved_tools`): not persisted,
   * so a cold resume asks again. Absent until the first such approval.
   */
  task_approved_tools?: Set<string>
  /**
   * Typed git shell commands this task already redirected to `git_read`
   * (trimmed, whitespace collapsed). Sending the same command again takes the
   * normal path. Cleared
   * with `task_approved_tools`; ephemeral, so a cold resume may redirect once more.
   */
  task_git_redirected?: Set<string>
  /** A redirect happened; the next model turn's batch is counted for compliance. */
  git_redirect_pending?: boolean
  /**
   * Guardrail doom-loop counter (spec §6.4) — tracks consecutive identical
   * `(resolved tool, effective-input)` tool calls across turns within a task.
   * Ephemeral (like `auto_approved_tools`): not persisted; resets on resume.
   * Absent until the first guarded tool call.
   */
  guardrail_doom_loop?: { lastKey?: string; count: number }
  created_at: Date
  updated_at: Date
  /**
   * Server-authoritative session title (spec 15). Materialized from the user
   * input (redacted + truncated) of turn 1, or of a later external-channel turn
   * while the conversation has no title, and projected to the desktop
   * catalog. RAM mirror of the durable `sessions.title` column, rehydrated on
   * cold-load (`reconstruct.ts`). Kept in RAM for dual-store projection parity.
   * `undefined` until a turn materializes it (or a rename sets it).
   */
  title?: string
  /**
   * D.1 — task currently in flight for this conversation. Set on `startTurn`,
   * cleared on any terminal transition (complete/fail/cancel). Lives in RAM
   * (like `state` / `pending_approval`) and is mirrored to the durable
   * `sessions.active_task_id` column so `GET /v1/runtime/sessions` can tell the
   * desktop which task to re-subscribe to. Ephemeral by design: not persisted
   * on the `Turn`, repopulated from SQLite on cold-load (see `reconstruct.ts`).
   */
  activeTaskId?: string
  /** Correlation context for the active turn only. Cleared on every terminal transition. */
  traceContext?: TraceContextV1 | null
  /**
   * T1.4 anti-thrash bookkeeping. Lives on `Conversation` (not in a per-process
   * map) so the lifetime is scoped to the task naturally: reset in
   * `handleLoopResult` terminal cases. Optional for back-compat.
   */
  compactionState?: CompactionState
  /**
   * Lifetime token totals for this session — a RAM mirror of the durable
   * `sessions.*_tokens` columns. Maintained by `ConversationManager.recordSessionUsage`
   * (additive on each LLM call) and rehydrated from SQLite on cold-load
   * (`reconstruct.ts`). Optional for back-compat with sessions created before
   * this existed; consumers treat `undefined` as 0.
   */
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  /**
   * True once ANY LLM call in this session reported cache token info (providers
   * with native prompt caching like Anthropic populate `cache_*`; others leave
   * them undefined). Drives whether
   * the desktop shows the cache breakdown. On cold-load it is derived from
   * whether the persisted cache columns are > 0 (see `reconstruct.ts`).
   */
  cacheTokensReported?: boolean
  /**
   * Snapshot of the prompt composition sent in the last turn. Ephemeral (RAM
   * only); recomputed every turn by the `ReasoningPort`. Null until the first
   * turn of the session (a cold-load has no "current prompt" yet). See
   * `.specs/mcp-session-persistence/context-window-breakdown-plan.md`.
   */
  contextBreakdown?: ContextBreakdown
  /**
   * Dynamic-tool-loading (F3.1, LOCKED #6): the LATCHED `bridgeActive` decision
   * for this session. Computed once — on the first `DeferrableToolController.
   * refreshTools` of the session — and frozen thereafter so the advertised
   * `tools[]` stays byte-stable for the whole session (a new `TaskExecutor` is
   * built per task/turn, so the latch must live on the session-scoped
   * `Conversation`, not on the per-task controller instance).
   *
   * Ephemeral RAM only (like `activeTaskId` / `contextBreakdown`): NOT a DB
   * column and NOT rehydrated in `reconstruct.ts` (LOCKED #3 forbids DB/
   * migration state for dynamic tools). On a cold-load it is recomputed on the
   * first turn — fine, because the recompute reads the same flag+threshold and
   * the catalog is stable enough across a cold-load boundary. `undefined` means
   * "not yet latched".
   */
  dynamicToolsBridgeActive?: boolean
  /**
   * R2 — the user's saved per-provider model selection for this session, keyed
   * by provider id (`{ provider → model }`). Durable: mirrored to the
   * `sessions.model_selections` column and rehydrated on cold-load
   * (`reconstruct.ts`). The per-task resolver reads the entry for the Host's
   * active provider; if it is still permitted by the allowlist it becomes the
   * effective model, otherwise the resolver falls back to the Host default and
   * the GET /models projection surfaces it as `sessionModelBlocked`. A map (not
   * a scalar) so it stays forward-compatible with the fallback model (R5.4) and
   * a future cross-provider selector without another migration. Optional /
   * `undefined` ⇔ no selection (today's behaviour).
   */
  modelSelections?: Record<string, string>
  /**
   * #654 (migration 015) — durable revision of `modelSelections` for this
   * session, mirrored from `sessions.model_selection_revision` and rehydrated on
   * cold-load. It is the compare-and-swap token of the selection write: the
   * writer sends the revision it read, and a write whose base is already stale
   * is rejected instead of overwriting the row that got there first. `undefined`
   * ⇔ the row has not been read yet; the durable default is 0.
   */
  modelSelectionRevision?: number
  /**
   * Stored approval mode (`sessions.approval_mode`, migration 019). Unknown
   * or missing values read as `manual`. This is the stored choice, not the
   * effective mode.
   */
  approval_mode: ApprovalMode
  /**
   * Channel type loaded from `sessions.channel_type`. Set at creation from
   * the caller's `channelType`, never from the parsed session key. Absent
   * when the column is null.
   */
  channel_type?: string
  /**
   * Migration 020 — live verified linked user ID for external channel sessions.
   * Absent on Desktop `rpc` sessions and legacy pre-migration-020 rows.
   */
  linked_user_id?: string | null
  /**
   * Last effective mode applied to this in-memory session. Unset until the
   * first sync. Not persisted.
   */
  last_effective_approval_mode?: ApprovalMode
  /**
   * Auto-mode shell grants for this chat. Memory only: a cold reconstruct
   * starts with `wholeTool: false` and an empty command set.
   */
  auto_shell_grants: { wholeTool: boolean; commands: Set<string> }
}

/**
 * Snapshot of the prompt composition sent in the last turn. Ephemeral (RAM);
 * recomputed every turn by the `ReasoningPort`. See context-window-breakdown-plan.
 */
export interface ContextBreakdown {
  /** Raw per-bucket counts (local, countSync). Used as proportions. */
  buckets: {
    messages: number
    /**
     * Token cost of the advertised `tools[]` schemas. With dynamic-tool-loading
     * active (the stable bridge), this reflects natives + the 3 bridge tools
     * only — deferrable MCP schemas LEAVE this array and instead appear
     * transiently in `messages` via `clerum__tool_describe` / `clerum__tool_call`
     * outputs. With native `auto` (#1003) the natives larger than the native
     * discovery budget leave it the same way. So a sharp drop here when either
     * engages is expected, not a breakdown bug.
     */
    systemTools: number
    metaContext: number
    systemPrompt: number
  }
  /** Authoritative provider total (lastObservedInputTokens); Σbuckets until available. */
  totalInputTokens: number
  /** Context window denominator (appConfig.contextMaxTokens). */
  maxTokens: number
  /**
   * 1-based index of the conversation turn (including the in-flight one) during
   * which this snapshot was last (re)captured. Turn-granular, NOT per-LLM-call:
   * `captureBreakdown` runs on every LLM call within a turn (initial + each tool
   * continuation) and overwrites the snapshot, but every overwrite of the same
   * turn records the same number. It counts the in-flight turn, so it is the
   * turn *being processed*, not "completed turns" — beware an off-by-one if ever
   * compared against a completed-turn count. Intended as a debug/staleness marker.
   */
  capturedAtTurn: number
}

/**
 * T1.4 — Per-task anti-thrash bookkeeping for `PressureContextManager`.
 *
 * After `INEFFECTIVE_MAX_RUN` consecutive compactions whose `post/pre` token
 * ratio exceeds `INEFFECTIVE_RATIO`, the manager stops attempting compaction
 * for the rest of the task. The existing budgets
 * (`CLERUM_AGENT_MAX_TOOL_CALLS`, `CLERUM_AGENT_MAX_TASK_DURATION`) terminate
 * the task; the context window error (if any) is surfaced as a clean
 * provider-level failure.
 */
export interface CompactionState {
  /** Last observed `post/pre` token ratio. `1.0` ≈ no reduction. */
  lastRatio: number
  /** Compactions in a row with `ratio > INEFFECTIVE_RATIO`. */
  ineffectiveCount: number
  /** True once we crossed the threshold and stopped compacting in this task. */
  stoppedForTask: boolean
}

export interface Turn {
  number: number
  user_input: string
  response?: string
  tool_calls: TurnToolCall[]
  started_at: Date
  completed_at?: Date
  /**
   * Per-turn token usage — the sum of every LLM call made while serving this
   * turn (tool-loop iterations + in-loop compaction). A RAM mirror accumulated
   * by `ConversationManager.recordSessionUsage` while the turn is in flight, and
   * rehydrated from the turn's persisted messages on cold-load (`reconstruct.ts`).
   * Undefined until the turn has had at least one LLM call. `cache_*` stay
   * undefined for providers that don't report cache.
   */
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
}

export interface TurnToolCall {
  name: string
  parameters: Record<string, unknown>
  result?: string
  error?: string
  duration_ms?: number
  /** Lateral channel for T1.5 tool-result spillover. When the persisted
   *  `result` was spilled to disk, this carries the `clerum://spillover/...`
   *  URI so the in-memory consumer can swap in the live blob (or detect
   *  expiration). Mirrored from `ToolResult.spillover_ref`. */
  spillover_ref?: string
}

export interface TaskExecutionBudgetSnapshot {
  elapsedActiveMs: number
  iterationsUsed: number
  durationMs: number
  maxIterations: number
  /** Cumulative source-read work; payloads are not durable task budget data. */
  visualReadBytes?: number
  /**
   * C15/C16 — the turn's attachment read ledger, carried inside this existing
   * JSON column. Data-only counts; no file bytes, no content.
   */
  attachmentReadLedger?: AttachmentReadLedgerSnapshot
}

export interface PendingApproval {
  task_budget?: TaskExecutionBudgetSnapshot
  /** Set only by reconstruction of migration-marked legacy rows. */
  legacy_budget?: boolean
  /**
   * Durable grant scope of this request (pending_approvals.authorization_scope).
   * `turn_tools` (the name is historical) marks an ordinary card: approving it
   * may store the tool's exact name (Always approve) or a per-task approval for
   * a session-scoped tool, never anything turn-wide. `exact_invocation` (forced
   * gates, denial re-asks, guardrail and live-tool cards) authorizes only the
   * call it shows. Legacy NULL rows are treated as exact. Every view derives
   * "Always approve" eligibility from this field (pendingApprovalView).
   */
  authorization_scope?: 'turn_tools' | 'exact_invocation'
  /** Internal atomic replacement instruction; not persisted in the snapshot. */
  replaces_request_id?: string
  request_id: string
  tool_name: string
  /** Producer-owned governed replay classification; never inferred by Control UI. */
  tool_kind?: 'internal_tool' | 'mcp_server_tool' | 'workflow'
  /** Safe source reference such as an MCP server name or workflow recipe ref. */
  tool_source_ref?: string | null
  parameters: Record<string, unknown>
  description: string
  tool_call_id: string
  context_snapshot: ChatMessage[]
  /** Results for tools that completed before the suspended tool,
   *  plus synthetic errors for tools after the suspended one (F3). */
  completed_results?: ToolResult[]
  /** Attachments collected before suspension. Kept off the LLM message context
   *  but preserved across approval resume so response-file downloads survive. */
  attachments?: Attachment[]
  /**
   * #666 R4-M2 — the sanitized source message persisted with the approval so a
   * cold restart rebuilds the file-reference pins and attachment metadata.
   * Inline attachment bytes (dataBase64) are stripped before persisting.
   */
  sourceMessage?: ResumeSourceMessage
  /** Intent summary (LLM's explanation of why this tool was called),
   *  captured at suspend time so resumeAfterApproval can preserve it on the
   *  re-emitted tool_start event. */
  intent_summary?: string
  /** Exact active-turn context retained while this approval is pending. */
  traceContext?: TraceContextV1 | null
  /**
   * U5 — suspension reason. Absent / 'approval_required' is the default HITL
   * gate (back-compat). 'connect_required' is a REACTIVE OAuth-consent
   * suspension: the live tool call surfaced a 401 on an oauth mcp-server and the
   * user must (re)connect before the tool can run. Persisted durably so a cold
   * restart rehydrates the right kind of suspension — never a generic approval.
   */
  reason?: 'approval_required' | 'connect_required'
  /** U5 — the oauth mcp-server to connect. Set iff reason==='connect_required'. */
  mcpServerName?: string
  /**
   * Why this card asks again: 'denied' = this exact tool was denied in the
   * chat; 'denials_active' = the tool can start other tools (workflow_trigger,
   * cron_manage create/enable/trigger) while a denial is active. Live only, not
   * persisted.
   */
  reask?: 'denied' | 'denials_active'
  /**
   * The gate cause this card was suspended with, set by `admitToolCall`. A
   * queued helper card's re-check keeps `guardrail_ask` from it. Internal:
   * in memory only, never a wire field or a database column.
   */
  gate_cause?: GateCause
  /**
   * Shell card projection. Absent after a restart; that card is answered as once.
   * Not a database column.
   */
  shellCard?: ShellCardDescriptor
}

// ─── Loop Types ─────────────────────────────────────────────

export type LoopResult =
  | { type: 'response'; content: string; usage: TokenUsage; attachments?: Attachment[] }
  | { type: 'need_approval'; approval: PendingApproval }
  | { type: 'error'; error: Error }
  | {
      type: 'exhaustion'
      reason?: 'iteration_limit' | 'task_budget' | 'turn_stop'
      message: string
      iterations: number
      attachments?: Attachment[]
    }
  | { type: 'cancelled'; reason?: string }

export type AgentEventType =
  | 'state:changed'
  | 'task:started'
  | 'task:completed'
  | 'task:failed'
  | 'tool:called'
  | 'tool:completed'
  | 'tool:approval_needed'
  | 'tool:approval_granted'
  | 'tool:approval_denied'
  | 'loop:iteration'
  | 'loop:completed'
  | 'llm:completed'
  | 'safety:input_blocked'
  | 'safety:output_sanitized'
  | 'guardrail:decision'
  | 'context:compacted'
  | 'compaction:skipped'
  | 'compaction:thrashing'
  | 'compaction:pre_prune_executed'
  | 'spillover:persisted'

export interface AgentEvent {
  type: AgentEventType
  data: Record<string, unknown>
  timestamp: Date
}

// ─── IronClaw Approval Errors (P.3) ─────────────────────────

export interface ApprovalExpiredErrorPayload {
  code: 'approval_expired'
  request_id: string
  task_id: string
  tool_name: string
  /**
   * Failing spillover ref URIs (for ops/audit logs). Do NOT surface in
   * user-facing messages — the URI embeds task_id which could cross-leak
   * in multi-user log aggregators.
   */
  expired_refs: string[]
  /** User-facing message. Localizable downstream. */
  user_message: string
}

export class ApprovalExpiredError extends Error {
  constructor(public readonly payload: ApprovalExpiredErrorPayload) {
    super(payload.user_message)
    this.name = 'ApprovalExpiredError'
  }
}
