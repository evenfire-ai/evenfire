import type {
  ChannelAttachmentInventoryRow,
  EndObsoleteApprovalSessionResult,
  InsertChannelAttachmentResult,
  ModelSelectionWriteOutcome,
  ReapedSession,
  RetainedChannelAttachmentRow,
  SweptChannelAttachmentRef,
} from '../../db/worker/protocol'
import type { ApprovalMode } from '../approval/approvalMode'
import {
  type Conversation,
  ConversationState,
  type PendingApproval,
  type Turn,
  type TurnToolCall,
} from '../types'
import { type PendingApprovalSummary, summarizePendingApproval } from './pendingApprovalView'
import { sessionPartsFromPrefixedKey, userIdFromRpcPrefix } from './sessionKeyParts'

/**
 * Token usage from a SINGLE LLM call, accumulated additively into the durable
 * per-session counters (`sessions.input_tokens` / `output_tokens` /
 * `cache_read_tokens` / `cache_write_tokens`).
 *
 * `cache_*` are intentionally `number | undefined` (NOT normalized to 0):
 * `undefined` ⇔ the provider does not report cache info (OpenAI / zai / bailian),
 * a number (0 or +) ⇔ it does (Anthropic). This distinction drives whether the
 * desktop shows the cache breakdown — see `Conversation.cacheTokensReported`.
 * Normalization to 0 happens only at the SQLite boundary (NOT NULL columns).
 */
export interface SessionTokenUsage {
  input_tokens: number
  output_tokens: number
  cache_read_tokens?: number
  cache_write_tokens?: number
}

/**
 * Optional metadata supplied by callers when creating a new session. Lets
 * the durable store project the sessionKey into indexable columns
 * (user_id, channel_type, channel_id, thread_id, source, team_id). All
 * fields are optional — the in-memory store ignores them; the SQLite store
 * derives any missing pieces from the sessionKey itself, except
 * `channel_type`, which is written only from `channelType` (null when absent).
 */
export interface GetOrCreateOptions {
  userId?: string
  channelType?: string
  channelId?: string
  threadId?: string
  source?: string
  teamId?: string | null
  model?: string
  /**
   * Stored approval mode for a session this call creates. Ignored when the
   * session is loaded from the store or already cached.
   */
  approvalMode?: ApprovalMode
  /**
   * Migration 020 — live verified linked user ID for external channel sessions.
   * Persisted onto `sessions.linked_user_id` when creating a session.
   */
  linkedUserId?: string | null
}

export interface PersistedSessionListing {
  sessionKey: string
  channelType?: string | null
  approval: PendingApproval
  taskId: string
  sourceMessage?: Record<string, unknown>
  /** Absolute expiration time in epoch milliseconds, from the persisted
   *  `expires_at` column. Surfaced here (rather than on `PendingApproval`)
   *  because the TTL is a persistence concern; in-memory approvals enforce
   *  expiration via the agent's timer instead. Consumed by
   *  `SqliteColdStartLoader` for the B7 TTL filter. */
  expiresAt?: number
}

export type EvictCallback = (sessionKey: string, conversation: Conversation) => void

export interface SessionListCursor {
  updatedAt: Date
  key: string
}

export interface SessionListQuery {
  limit?: number
  cursor?: SessionListCursor
  /**
   * Explicit scoped agent for prefixes shaped as `${user}:rpc:${agent}:`.
   * This avoids re-inferring scoped intent from ambiguous keys such as
   * `${user}:rpc:rpc:`.
   */
  agent?: string
}

export interface SessionMessagesQuery {
  limit?: number
  beforeTurn?: number
  afterTurn?: number
}

export interface ConversationSessionSummary {
  key: string
  agent: string
  chatId: string
  state: ConversationState
  activeTaskId?: string
  // U5 — includes the connect_required discriminator (reason/mcpServerName)
  // so the REST rejoin snapshot lets the desktop rebuild a "Connect <server>"
  // suspension, not a generic approval. Absent reason ⇒ generic approval.
  pendingApproval?: PendingApprovalSummary
  turnCount: number
  messageCount: number
  lastActivityAt: Date
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  cacheTokensReported?: boolean
  /** Server-authoritative session title (spec 15). `undefined` until a turn sets the auto-title or a rename. */
  title?: string
  /** Stored `sessions.approval_mode`. Not the ceiling, cap, or effective mode. */
  approvalMode?: ApprovalMode
  /** Stored `sessions.channel_type`. Absent when the column is null. */
  channelType?: string
  /** Stored model selections, so a listing can resolve the classifier without a provider. */
  modelSelections?: Record<string, string>
}

// NOTE (spec 15 debt): `ConversationSessionMessages` inherits `title?` from the
// summary via Omit, but the messages projections (`getSessionMessagesByKey`) do
// NOT populate it and the `/messages` wire does not emit it — Fase A only
// projects `title` on the LIST endpoint. Left unpopulated on purpose; threading
// it through the two messages paths would add surface with no observable effect.
export interface ConversationSessionMessages extends Omit<
  ConversationSessionSummary,
  'lastActivityAt' | 'turnCount' | 'messageCount'
> {
  turns: Turn[]
  totalTurns: number
  firstTurnNumber?: number
  lastTurnNumber?: number
}

function compareSessionSummaries(
  left: Pick<ConversationSessionSummary, 'key' | 'lastActivityAt'>,
  right: Pick<ConversationSessionSummary, 'key' | 'lastActivityAt'>
): number {
  const byUpdated = right.lastActivityAt.getTime() - left.lastActivityAt.getTime()
  if (byUpdated) return byUpdated
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
}

function afterSessionCursor(
  summary: Pick<ConversationSessionSummary, 'key' | 'lastActivityAt'>,
  cursor: SessionListCursor | undefined
): boolean {
  if (!cursor) return true
  const updatedAt = summary.lastActivityAt.getTime()
  const cursorUpdatedAt = cursor.updatedAt.getTime()
  return updatedAt < cursorUpdatedAt || (updatedAt === cursorUpdatedAt && summary.key > cursor.key)
}

export function boundedTurns(turns: Turn[], query: SessionMessagesQuery = {}): Turn[] {
  const limit =
    query.limit === undefined
      ? undefined
      : Number.isInteger(query.limit) && query.limit > 0
        ? query.limit
        : 0
  const eligibleTurns =
    query.afterTurn !== undefined
      ? turns.filter(turn => turn.number > query.afterTurn!)
      : query.beforeTurn !== undefined
        ? turns.filter(turn => turn.number < query.beforeTurn!)
        : turns
  return limit === undefined
    ? eligibleTurns
    : query.afterTurn !== undefined
      ? eligibleTurns.slice(0, limit)
      : limit === 0
        ? []
        : eligibleTurns.slice(-limit)
}

function sessionMessagesFromConversation(
  key: string,
  prefix: string,
  conversation: Conversation,
  query: SessionMessagesQuery = {}
): ConversationSessionMessages | undefined {
  const parts = sessionPartsFromPrefixedKey(key, prefix)
  if (!parts) return undefined
  const turns = boundedTurns(conversation.turns, query)
  return {
    key,
    agent: parts.agent,
    chatId: parts.chatId,
    state: conversation.state,
    activeTaskId: conversation.activeTaskId,
    pendingApproval: conversation.pending_approval
      ? summarizePendingApproval(conversation.pending_approval)
      : undefined,
    turns,
    totalTurns: conversation.turns.length,
    firstTurnNumber: conversation.turns[0]?.number,
    lastTurnNumber: conversation.turns.at(-1)?.number,
    input_tokens: conversation.input_tokens,
    output_tokens: conversation.output_tokens,
    cache_read_tokens: conversation.cache_read_tokens,
    cache_write_tokens: conversation.cache_write_tokens,
    cacheTokensReported: conversation.cacheTokensReported,
    approvalMode: conversation.approval_mode,
    ...(conversation.channel_type !== undefined ? { channelType: conversation.channel_type } : {}),
    ...(conversation.modelSelections !== undefined
      ? { modelSelections: conversation.modelSelections }
      : {}),
  }
}

/**
 * Storage-level abstraction for the session-keyed conversation map.
 *
 * The interface is intentionally mixed sync + async:
 *
 *  - **Sync hot path**: `get/set/has/listByPrefix/pin/unpin` hit the RAM
 *    cache only. `get` returns `undefined` on a cache miss; cold callers
 *    must use `getOrLoad`.
 *  - **Async cold path**: `getOrLoad/prefetchUserSessions/loadAllPendingApprovals`
 *    consult the durable backing store (SQLite). They populate the RAM
 *    cache as a side effect.
 *  - **Persist hooks**: `persist*` are called by `ConversationManager` after
 *    state mutations. The in-memory store no-ops them; the SQLite store
 *    enqueues writes to the worker thread (`enqueueAsync` by default,
 *    `enqueueSync` for IronClaw-critical methods such as `persistSuspend` /
 *    `persistApprovalResolved`).
 *
 * **Reference-identity invariant**: `get` and `listByPrefix` MUST return the
 * exact object reference that was last passed to `set`. `ConversationManager`
 * mutates `Conversation` objects in place. Sessions that the LRU cache
 * pins (state !== Idle or pending_approval !== undefined) preserve identity
 * across their lifetime. Sessions that are Idle and get evicted lose identity
 * — callers that may face a cold load MUST use `getOrLoad` and accept that
 * the returned object is a fresh reconstruction.
 */
export interface ConversationStore {
  // ─── Sync RAM-only path ─────────────────────────────────────────────

  get(key: string): Conversation | undefined
  set(key: string, value: Conversation, opts?: { pinned?: boolean }): void
  has(key: string): boolean
  listByPrefix(prefix: string): Array<{ key: string; conversation: Conversation }>

  /** Toggle the pinned flag for an existing entry. */
  pin(key: string): void
  unpin(key: string): void

  /** Register a callback fired when an entry is LRU-evicted (NOT on delete). */
  onEvict(cb: EvictCallback): void

  // ─── Async durable path ─────────────────────────────────────────────

  /** Load from durable storage if not in cache. Returns `undefined` when
   *  the sessionKey is unknown. Hits the cache first; on miss, queries the
   *  worker, reconstructs the Conversation, and inserts into cache. */
  getOrLoad(key: string): Promise<Conversation | undefined>

  /** Prefetch every session whose sessionKey starts with `prefix`. Used by
   *  list endpoints. Idempotent per prefix. */
  prefetchUserSessions(prefix: string): Promise<void>

  /**
   * Return bounded session summaries without hydrating complete transcripts.
   * Full turns are intentionally reserved for `getOrLoad` / message endpoints.
   */
  listSessionSummariesByPrefix(
    prefix: string,
    query?: SessionListQuery
  ): Promise<ConversationSessionSummary[]>

  /**
   * Return a bounded transcript window for one exact session key.
   * Durable stores should fetch only the requested turn window.
   */
  getSessionMessagesByKey(
    key: string,
    prefix: string,
    query?: SessionMessagesQuery
  ): Promise<ConversationSessionMessages | undefined>

  /** Cold-start sweep: load every session with a pending_approval row,
   *  pin them in cache, and return enough metadata for the
   *  `AgentStateMachine` cold-start to wire up `approvalMap`. */
  loadAllPendingApprovals(): Promise<PersistedSessionListing[]>

  /** D.2 — boot-time sweep: transition every session left in 'processing'
   *  (its reporter died with the previous pod) to 'idle', clear active_task_id,
   *  and append a synthetic interruption message. Returns the reaped sessions.
   *  Optional: durable stores implement it; `InMemoryConversationStore` is a
   *  no-op (nothing survives a restart in RAM, so there's nothing to reap). */
  reapProcessingSessions?(now: number): Promise<ReapedSession[]>

  /** D.8 (F7) — boot-time sweep: transition every session left in
   *  'awaiting_approval' whose approval can no longer resolve (all expired, or
   *  orphaned) to 'idle', delete the stale approval row(s), clear active_task_id,
   *  and append a synthetic interruption message. Returns the reaped sessions.
   *  Optional, same rationale as reapProcessingSessions. */
  reapExpiredAwaitingApprovalSessions?(now: number): Promise<ReapedSession[]>

  /** Legacy operator recovery sweep for every awaiting approval. Normal boot
   *  uses the expired-only sweep and reconstructs live executors. */
  reapAwaitingApprovalSessions?(now: number): Promise<ReapedSession[]>

  // ─── Persist hooks invoked by `ConversationManager` ─────────────────

  /** Called once per new conversation (right after `set`). */
  persistSessionCreate(conv: Conversation, opts: GetOrCreateOptions): Promise<void> | void
  /** Called when a turn starts (user message appended). D3: durable stores
   *  commit the user message + state flip as ONE transaction and return a
   *  promise the caller MUST await (the durability barrier for retry
   *  semantics); the in-memory store stays a sync no-op. */
  persistTurnStart(conv: Conversation, userInput: string, autoTitle?: string): Promise<void> | void
  /** Called when a turn completes (assistant final response appended). D3:
   *  durable stores commit the assistant message + state flip +
   *  `active_task_id` clear as ONE transaction and return a promise the
   *  caller MUST await before ACKing the client; the in-memory store stays a
   *  sync no-op. */
  persistTurnComplete(conv: Conversation, response: string): Promise<void> | void
  /** Called when a turn is cancelled (synthetic response injected). Durable
   *  stores delete the `pendingRequestId` approval row, when one is given, in
   *  the same transaction as the cancel message and the state flip; the
   *  in-memory store stays a sync no-op. */
  persistTurnCancel(conv: Conversation, pendingRequestId?: string): Promise<void> | void
  /** Called when a turn fails (no response written). */
  persistTurnFail(conv: Conversation): Promise<void> | void
  /** Called when a tool call records a result. */
  persistToolCall(conv: Conversation, toolCall: TurnToolCall): Promise<void> | void

  /**
   * T2.2 — Persist the freshly built `system_prompt_stable_hash` for this
   * conversation. Async (enqueued via the worker); a slow DB does not block
   * the LLM call. In-memory stores no-op.
   */
  persistSystemPromptStableHash(conv: Conversation, stableHash: string): Promise<void> | void

  /**
   * R2 / #654 — compare-and-swap write of the per-session `{ provider → model }`
   * selection: the map plus the monotonic `model_selection_revision` that guards
   * it, committed as ONE durable write.
   *
   * `expectedRevision` is the CAS base the caller read:
   *   - a number → the write lands only while the stored revision still equals
   *     it. Otherwise the row is untouched and the caller receives
   *     `applied: false` with the revision that won.
   *   - `undefined` → the legacy unconditional write (last-write-wins). It STILL
   *     increments the revision, so an accepted straggler invalidates any CAS
   *     that was armed against the previous value.
   *
   * Callers MUST await the outcome before ACKing a selection to the user: the
   * write is the durability barrier this method exists to provide (the previous
   * fire-and-forget enqueue could fail silently and leave RAM ahead of disk).
   *
   * The store does NOT mutate the `Conversation`: it only decides and persists.
   * `ConversationManager` mirrors the accepted outcome into RAM, so a conflicting
   * write can never leave RAM holding a selection the row does not contain.
   */
  applyModelSelection(
    conv: Conversation,
    provider: string,
    model: string,
    expectedRevision?: number
  ): Promise<ModelSelectionWriteOutcome> | ModelSelectionWriteOutcome

  /**
   * Persist `sessions.approval_mode` and then mirror it on `conv`. SQLite
   * awaits `enqueueSync` before the mirror changes. A failed write leaves the
   * previous mode in place.
   */
  persistApprovalMode(conv: Conversation, mode: ApprovalMode): Promise<void>

  /**
   * Spec 15 Fase B — persist a user rename (`sessions.title` overwrite). Async
   * (enqueued via the worker), keyed by sessionKey. In-memory stores no-op (the
   * title already lives on the Conversation object). Optional so legacy stores
   * don't have to implement it.
   */
  persistTitle?(conv: Conversation): Promise<void> | void

  /**
   * Accumulate the token usage of ONE LLM call into the durable per-session
   * counters. Additive (`col = col + delta`). Async (enqueued via the worker);
   * a slow DB never blocks the LLM path. In-memory stores no-op. Optional so
   * legacy/in-memory stores don't have to implement it.
   */
  persistSessionUsage?(conv: Conversation, usage: SessionTokenUsage): Promise<void> | void

  /** Sync write-through: pending_approval must be durable before notifying
   *  the user (channel callback may happen immediately). */
  persistSuspend(conv: Conversation, approval: PendingApproval): Promise<void>
  /** Sync write-through: approval state change before returning 200 to the
   *  client and resuming the executor. */
  persistApprovalResolved(
    conv: Conversation,
    requestId: string,
    decision: 'approve' | 'deny' | 'cancel'
  ): Promise<void>
  /** Sync write-through of the denial list alone. Unlike `persistApprovalResolved`
   *  it leaves the active task id, the trace context and the pending approval row
   *  as they are, because the turn it belongs to is still running. */
  persistDeniedTools(conv: Conversation): Promise<void>

  /** Migration 020 — durable channel attachment ops and the atomic end of an obsolete session. */
  insertChannelAttachment?(
    row: RetainedChannelAttachmentRow
  ): Promise<InsertChannelAttachmentResult>
  /** X402: the newest `limit` active rows, newest first. */
  listActiveChannelAttachments?(
    sessionKey: string,
    linkedUserId: string,
    limit: number,
    nowEpoch?: number
  ): Promise<RetainedChannelAttachmentRow[]>
  getChannelAttachmentForOwner?(
    attachmentId: string,
    sessionKey: string,
    linkedUserId: string,
    nowEpoch?: number
  ): Promise<RetainedChannelAttachmentRow | null>
  sweepExpiredChannelAttachments?(
    nowEpoch?: number,
    limit?: number
  ): Promise<SweptChannelAttachmentRef[]>
  /** X703: every stored channel attachment row (path, owner, size), unfiltered. */
  listChannelAttachmentInventory?(): Promise<ChannelAttachmentInventoryRow[]>
  /** Required (X115): every store ends an obsolete approval session atomically;
   *  callers never substitute a pending-approval clear for it. */
  endObsoleteApprovalSession(params: {
    sessionId?: string
    sessionKey?: string
    endReason: string
    endedAt?: number
  }): Promise<EndObsoleteApprovalSessionResult>

  /** Optional shutdown drain. Implementations without a worker may no-op. */
  shutdown?(): Promise<void>
}

function refusedRpcEnd(): EndObsoleteApprovalSessionResult {
  return { ended: false, sessionId: null, refused: 'rpc_session' }
}

export class InMemoryConversationStore implements ConversationStore {
  private readonly map = new Map<string, Conversation>()
  private readonly evictCallbacks: EvictCallback[] = []

  get(key: string): Conversation | undefined {
    return this.map.get(key)
  }

  set(key: string, value: Conversation, _opts?: { pinned?: boolean }): void {
    this.map.set(key, value)
  }

  has(key: string): boolean {
    return this.map.has(key)
  }

  listByPrefix(prefix: string): Array<{ key: string; conversation: Conversation }> {
    const out: Array<{ key: string; conversation: Conversation }> = []
    for (const [key, conversation] of this.map) {
      if (key.startsWith(prefix)) {
        out.push({ key, conversation })
      }
    }
    return out
  }

  pin(_key: string): void {
    /* in-memory store has no LRU — pinning is a no-op */
  }

  unpin(_key: string): void {
    /* no-op */
  }

  onEvict(cb: EvictCallback): void {
    this.evictCallbacks.push(cb)
  }

  async getOrLoad(key: string): Promise<Conversation | undefined> {
    return this.map.get(key)
  }

  async prefetchUserSessions(_prefix: string): Promise<void> {
    /* nothing to prefetch — everything that exists is already in RAM */
  }

  async listSessionSummariesByPrefix(
    prefix: string,
    query: SessionListQuery = {}
  ): Promise<ConversationSessionSummary[]> {
    const userId = userIdFromRpcPrefix(prefix, query.agent)
    if (!userId) return []
    const summaries: ConversationSessionSummary[] = []
    for (const { key, conversation } of this.listByPrefix(prefix)) {
      if (conversation.user_id !== userId) continue
      const parts = sessionPartsFromPrefixedKey(key, prefix, query.agent)
      if (!parts) continue
      summaries.push({
        key,
        agent: parts.agent,
        chatId: parts.chatId,
        state: conversation.state,
        activeTaskId: conversation.activeTaskId,
        pendingApproval: conversation.pending_approval
          ? summarizePendingApproval(conversation.pending_approval)
          : undefined,
        turnCount: conversation.turns.length,
        messageCount: conversation.turns.reduce(
          (total, turn) => total + 1 + (turn.response === undefined ? 0 : 1),
          0
        ),
        lastActivityAt: conversation.updated_at,
        input_tokens: conversation.input_tokens,
        output_tokens: conversation.output_tokens,
        cache_read_tokens: conversation.cache_read_tokens,
        cache_write_tokens: conversation.cache_write_tokens,
        cacheTokensReported: conversation.cacheTokensReported,
        // Auto-title (spec 15) — hot/memory projection.
        title: conversation.title,
        approvalMode: conversation.approval_mode,
        ...(conversation.channel_type !== undefined
          ? { channelType: conversation.channel_type }
          : {}),
        ...(conversation.modelSelections !== undefined
          ? { modelSelections: conversation.modelSelections }
          : {}),
      })
    }

    const filtered = summaries
      .filter(summary => afterSessionCursor(summary, query.cursor))
      .sort(compareSessionSummaries)
    const limit =
      query.limit === undefined
        ? undefined
        : Number.isInteger(query.limit) && query.limit > 0
          ? query.limit
          : 0
    return limit === undefined ? filtered : filtered.slice(0, limit)
  }

  async getSessionMessagesByKey(
    key: string,
    prefix: string,
    query: SessionMessagesQuery = {}
  ): Promise<ConversationSessionMessages | undefined> {
    const conversation = this.map.get(key)
    const userId = userIdFromRpcPrefix(prefix)
    if (!conversation || !userId || conversation.user_id !== userId) return undefined
    return sessionMessagesFromConversation(key, prefix, conversation, query)
  }

  async loadAllPendingApprovals(): Promise<PersistedSessionListing[]> {
    const out: PersistedSessionListing[] = []
    for (const [sessionKey, conv] of this.map) {
      if (conv.pending_approval) {
        if (!conv.activeTaskId) {
          throw new Error(`Pending approval ${conv.pending_approval.request_id} has no active task`)
        }
        out.push({
          sessionKey,
          approval: conv.pending_approval,
          taskId: conv.activeTaskId,
          ...(conv.pending_approval.sourceMessage
            ? { sourceMessage: conv.pending_approval.sourceMessage }
            : {}),
        })
      }
    }
    return out
  }

  persistSessionCreate(_conv: Conversation, _opts: GetOrCreateOptions): void {
    /* no-op */
  }
  persistTurnStart(_conv: Conversation, _userInput: string, _autoTitle?: string): void {
    /* no-op */
  }
  persistTurnComplete(_conv: Conversation, _response: string): void {
    /* no-op */
  }
  persistTurnCancel(_conv: Conversation, _pendingRequestId?: string): void {
    /* no-op */
  }
  persistTurnFail(_conv: Conversation): void {
    /* no-op */
  }
  persistToolCall(_conv: Conversation, _toolCall: TurnToolCall): void {
    /* no-op */
  }

  persistSystemPromptStableHash(_conv: Conversation, _stableHash: string): void {
    /* no-op */
  }

  /**
   * #654 — RAM-only equivalent of the durable CAS. The map lives on the
   * `Conversation` object and the manager applies the accepted one, so the store
   * only has to arbitrate on the revision. This is the real `memory`-mode
   * contract (the dev default), NOT a silent skip: a stale CAS is refused here
   * exactly as it is in SQLite.
   */
  applyModelSelection(
    conv: Conversation,
    provider: string,
    model: string,
    expectedRevision?: number
  ): ModelSelectionWriteOutcome {
    const current = conv.modelSelectionRevision ?? 0
    if (!Number.isSafeInteger(current) || current < 0 || current === Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid model selection revision')
    }
    if (expectedRevision !== undefined && expectedRevision !== current) {
      return {
        applied: false,
        reason: 'model_selection_conflict',
        modelSelectionRevision: current,
        modelSelections: { ...conv.modelSelections },
      }
    }
    // Memory mode arbitrates synchronously, before the manager's await yields.
    conv.modelSelections = { ...conv.modelSelections, [provider]: model }
    conv.modelSelectionRevision = current + 1
    return {
      applied: true,
      modelSelectionRevision: current + 1,
      modelSelections: { ...conv.modelSelections },
    }
  }

  async persistApprovalMode(conv: Conversation, mode: ApprovalMode): Promise<void> {
    conv.approval_mode = mode
  }

  persistTitle(_conv: Conversation): void {
    /* no-op — RAM-only store keeps the title on the Conversation object */
  }

  persistSessionUsage(_conv: Conversation, _usage: SessionTokenUsage): void {
    /* no-op — RAM-only store does not persist counters */
  }

  async persistSuspend(_conv: Conversation, _approval: PendingApproval): Promise<void> {
    /* no-op */
  }

  async persistApprovalResolved(
    _conv: Conversation,
    _requestId: string,
    _decision: 'approve' | 'deny' | 'cancel'
  ): Promise<void> {
    /* no-op */
  }

  async persistDeniedTools(_conv: Conversation): Promise<void> {
    /* no-op */
  }

  async endObsoleteApprovalSession(params: {
    sessionId?: string
    sessionKey?: string
    endReason: string
    endedAt?: number
  }): Promise<EndObsoleteApprovalSessionResult> {
    // X112: a session id names the target, as the SQLite store resolves it
    // (`selectSessionById` first, dispatcher `end_obsolete_approval_session`).
    // An end addressed to an older id never removes the newer session now under
    // the same key; only a key-only call ends whatever is under the key.
    // A desktop (rpc) session never ends, on every store: the SQLite worker
    // refuses it, and the dual store must not drop here what SQLite keeps.
    if (params.sessionId) {
      for (const [key, conv] of this.map) {
        if (conv.id === params.sessionId) {
          if (conv.channel_type === 'rpc') return refusedRpcEnd()
          this.map.delete(key)
          return { ended: true, sessionId: conv.id }
        }
      }
      return { ended: false, sessionId: null }
    }
    if (params.sessionKey) {
      const existing = this.map.get(params.sessionKey)
      if (!existing) return { ended: false, sessionId: null }
      if (existing.channel_type === 'rpc') return refusedRpcEnd()
      this.map.delete(params.sessionKey)
      return { ended: true, sessionId: existing.id }
    }
    return { ended: false, sessionId: null }
  }
}
