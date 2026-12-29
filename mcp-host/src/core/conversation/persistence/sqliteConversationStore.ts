/**
 * `SqliteConversationStore` — write-through RAM + SQLite implementation.
 *
 * Layout:
 *   - `cache: PinnedLRUMap<sessionKey, Conversation>` is the hot path. Live
 *     references — `ConversationManager` mutates these in place.
 *   - `PersistQueue` fronts the worker thread. `enqueueAsync` for the hot
 *     path (preserves per-sessionKey ordering); `enqueueSync` for the
 *     IronClaw-critical persistSuspend/persistApprovalResolved.
 *
 * Sessions with `state !== Idle` or `pending_approval !== undefined` are
 * **pinned**: the LRU never evicts them, identity stays stable across the
 * session's lifetime. Sessions in Idle relax this — they can be evicted
 * and rehydrated; callers that may face a cold load MUST use `getOrLoad`.
 */
import { Counter, Gauge, Histogram } from 'prom-client'
import type {
  ChannelAttachmentInventoryRow,
  EndObsoleteApprovalSessionResult,
  InsertChannelAttachmentResult,
  LoadAllPendingApprovalsRow,
  ModelSelectionWriteOutcome,
  PendingApprovalRow,
  PersistedSession,
  PersistedSessionMessagePage,
  PersistedSessionSummary,
  ReapedSession,
  RetainedChannelAttachmentRow,
  SessionRow,
  SweptChannelAttachmentRef,
} from '../../../db/worker/protocol'
import { logger } from '../../../logger'
import { parseSessionKey } from '../../../session/types'
import { projectGfsApproval } from '../../../visualInput/suspension'
import { type ApprovalMode, normalizeApprovalMode } from '../../approval/approvalMode'
import { ConversationError, ConversationErrorCode } from '../../errors'
import {
  type ChatMessage,
  type Conversation,
  ConversationState,
  type PendingApproval,
  type TurnToolCall,
} from '../../types'
import {
  type ConversationSessionMessages,
  type ConversationSessionSummary,
  type ConversationStore,
  type EvictCallback,
  type GetOrCreateOptions,
  type PersistedSessionListing,
  type SessionListQuery,
  type SessionMessagesQuery,
  type SessionTokenUsage,
  boundedTurns,
} from '../conversationStore'
import { serializeDenials } from '../denialPolicy'
import { copyPendingApprovalDisplayNameOverride } from '../pendingApprovalView'
import { summarizePendingApproval, summarizePendingApprovalRow } from '../pendingApprovalView'
import {
  sessionPartsFromPrefixedKey,
  userIdFromRpcPrefix,
  userIdFromStructuredSessionKey,
} from '../sessionKeyParts'
import type { PersistQueue } from './persistQueue'
import { CacheOverflowError, PinnedLRUMap } from './pinnedLruMap'
import {
  type ReconstructResult,
  groupMessagesIntoTurns,
  parseModelSelections,
  reconstructConversation,
  reconstructPendingApproval,
} from './reconstruct'

const cacheHitsCounter = (() => {
  try {
    return new Counter({
      name: 'clerum_conversation_cache_hits_total',
      help: 'Cache hits on the conversation store RAM tier',
    })
  } catch {
    return undefined
  }
})()

const cacheMissesCounter = (() => {
  try {
    return new Counter({
      name: 'clerum_conversation_cache_misses_total',
      help: 'Cache misses on the conversation store RAM tier',
    })
  } catch {
    return undefined
  }
})()

const cacheEvictionsCounter = (() => {
  try {
    return new Counter({
      name: 'clerum_conversation_cache_evictions_total',
      help: 'LRU evictions from the conversation store RAM tier',
    })
  } catch {
    return undefined
  }
})()

const pinnedCountGauge = (() => {
  try {
    return new Gauge({
      name: 'clerum_lru_pinned_count',
      help: 'Number of pinned conversation entries in the LRU cache',
    })
  } catch {
    return undefined
  }
})()

const rehydrationDurationHistogram = (() => {
  try {
    return new Histogram({
      name: 'clerum_conversation_rehydration_duration_seconds',
      help: 'Time to rehydrate a Conversation from the SQLite store',
      labelNames: ['outcome'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    })
  } catch {
    return undefined
  }
})()

// D.2 — incremented from the MAIN thread (NOT the worker, whose prom-client
// registry is a separate V8 isolate — cross-ref D.2 P2) once per session the
// boot reaper transitioned from processing to idle.
const processingSessionsReapedCounter = (() => {
  try {
    return new Counter({
      name: 'clerum_processing_sessions_reaped_total',
      help: 'Sessions transitioned processing→idle on boot due to an absent reporter',
      labelNames: ['channel_type'] as const,
    })
  } catch {
    return undefined
  }
})()

// D.8 (F7) — incremented from the MAIN thread once per session the boot reaper
// transitioned from awaiting_approval→idle because its approval expired (or was
// orphaned) and can no longer resolve.
const expiredApprovalsReapedCounter = (() => {
  try {
    return new Counter({
      name: 'clerum_expired_approvals_reaped_total',
      help: 'Sessions transitioned awaiting_approval→idle on boot due to an unresolvable approval',
      labelNames: ['channel_type'] as const,
    })
  } catch {
    return undefined
  }
})()

// S1 — incremented once per session an explicit abandon-all recovery moves
// from awaiting_approval to idle while its approval is still live. Kept
// distinct from the expired counter so dashboards do not conflate operator
// recovery with TTL expiry. The metric name remains stable for compatibility.
const restartInterruptedApprovalsReapedCounter = (() => {
  try {
    return new Counter({
      name: 'clerum_restart_interrupted_approvals_reaped_total',
      help: 'Sessions transitioned awaiting_approval→idle by explicit recovery while an approval was still live',
      labelNames: ['channel_type'] as const,
    })
  } catch {
    return undefined
  }
})()

export interface SqliteConversationStoreOptions {
  cacheSize: number
  /** Optional callback invoked when a non-Idle session would have been
   *  evicted — for instrumentation. The pinning logic itself prevents the
   *  eviction; this is just for telemetry. */
  onPinnedBlocked?: (key: string) => void
  /** TTL applied to persisted pending approval rows (`pending_approvals.expires_at`).
   *  Defaults to 7 days when omitted, matching the previous hardcoded value. */
  pendingApprovalTtlMs?: number
}

const DEFAULT_PENDING_APPROVAL_TTL_MS = 7 * 24 * 3600 * 1000

interface SessionOrdinalState {
  nextOrdinal: number
  nextTurnNumber: number
}

function conversationStateFromRow(state: string): ConversationState {
  return state === ConversationState.Processing
    ? ConversationState.Processing
    : state === ConversationState.AwaitingApproval
      ? ConversationState.AwaitingApproval
      : ConversationState.Idle
}

function storedChannelAndModel(
  cached: Conversation | undefined,
  session: SessionRow
): { channelType?: string; modelSelections?: Record<string, string> } {
  const channelType = cached ? cached.channel_type : (session.channel_type ?? undefined)
  const modelSelections = cached
    ? cached.modelSelections
    : parseModelSelections(session.model_selections ?? null)
  return {
    ...(channelType !== undefined ? { channelType } : {}),
    ...(modelSelections !== undefined ? { modelSelections } : {}),
  }
}

export class SqliteConversationStore implements ConversationStore {
  private readonly cache: PinnedLRUMap<string, Conversation>
  private readonly prefetchedPrefixes = new Set<string>()
  private readonly ordinals = new Map<string, SessionOrdinalState>()
  private readonly sessionKeyById = new Map<string, string>()
  private readonly evictCallbacks: EvictCallback[] = []

  constructor(
    private readonly persistQueue: PersistQueue,
    private readonly opts: SqliteConversationStoreOptions
  ) {
    this.cache = new PinnedLRUMap<string, Conversation>(opts.cacheSize)
    this.cache.onEvict((key, value) => {
      cacheEvictionsCounter?.inc()
      this.ordinals.delete(value.id)
      this.sessionKeyById.delete(value.id)
      for (const cb of this.evictCallbacks) {
        try {
          cb(key, value)
        } catch (err) {
          logger.error({ err }, 'Conversation eviction callback failed')
        }
      }
    })
  }

  // ─── Sync RAM-only path ─────────────────────────────────────────────

  get(key: string): Conversation | undefined {
    const hit = this.cache.get(key)
    if (hit) {
      cacheHitsCounter?.inc()
      return hit
    }
    return undefined
  }

  set(key: string, value: Conversation, opts?: { pinned?: boolean }): void {
    // Default pin policy: pinned iff non-Idle or has pending approval.
    const pinned = opts?.pinned ?? (value.state !== 'idle' || value.pending_approval !== undefined)
    this.cache.set(key, value, { pinned })
    this.sessionKeyById.set(value.id, key)
    if (!this.ordinals.has(value.id)) {
      this.ordinals.set(value.id, { nextOrdinal: 0, nextTurnNumber: 1 })
    }
    pinnedCountGauge?.set(this.cache.pinnedCount())
  }

  has(key: string): boolean {
    return this.cache.has(key)
  }

  listByPrefix(prefix: string): Array<{ key: string; conversation: Conversation }> {
    const out: Array<{ key: string; conversation: Conversation }> = []
    for (const [key, conversation] of this.cache.entries()) {
      if (key.startsWith(prefix)) {
        out.push({ key, conversation })
      }
    }
    return out
  }

  pin(key: string): void {
    if (!this.cache.has(key)) {
      logger.warn({ ...this.cache.stats() }, 'Cannot pin unknown conversation')
      return
    }
    this.cache.pin(key)
    pinnedCountGauge?.set(this.cache.pinnedCount())
  }

  unpin(key: string): void {
    this.cache.unpin(key)
    pinnedCountGauge?.set(this.cache.pinnedCount())
  }

  onEvict(cb: EvictCallback): void {
    this.evictCallbacks.push(cb)
  }

  // ─── Async durable path ─────────────────────────────────────────────

  async getOrLoad(sessionKey: string): Promise<Conversation | undefined> {
    const cached = this.cache.get(sessionKey)
    if (cached) {
      cacheHitsCounter?.inc()
      return cached
    }
    cacheMissesCounter?.inc()
    const start = process.hrtime.bigint()
    // Pass `sessionKey` so this read CHAINS after any pending async writes for
    // the same session. Without it, a just-completed Idle session that was
    // evicted while its persistTurnComplete writes were still queued could be
    // reloaded ahead of those writes — reconstructing a Conversation missing
    // the final turn or with stale state, then cached back as authoritative
    // (sqlite-stores-3). The durable store converges, but the in-RAM consumer
    // would read lost context within the window.
    const persisted = await this.persistQueue.enqueueSync<PersistedSession | null>(
      {
        kind: 'load_active_session',
        sessionKey,
      },
      sessionKey
    )
    if (!persisted) {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9
      rehydrationDurationHistogram?.labels('miss').observe(seconds)
      return undefined
    }
    // Another caller can miss the cache for this key while this load is
    // queued, for example a turn start and an approval-mode PATCH after a
    // restart. Its load can cache an object first. Return that object: a
    // second copy would replace it, and a later write through one copy would
    // not reach the other. Returning before the counters are set keeps the
    // cached object's ordinals.
    const raced = this.cache.get(sessionKey)
    if (raced) {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9
      rehydrationDurationHistogram?.labels('hit').observe(seconds)
      return raced
    }
    const reconstructed = reconstructConversation(persisted)
    const { conversation, highestOrdinal } = reconstructed
    const pinned = conversation.state !== 'idle' || conversation.pending_approval !== undefined
    try {
      this.cache.set(sessionKey, conversation, { pinned })
    } catch (err) {
      if (err instanceof CacheOverflowError) {
        // Every slot is pinned and none can be evicted. Degrade rather than
        // propagating to executor task acquisition (which would refuse ALL new
        // sessions host-wide — sqlite-stores-4 / CRIT-4). Return the freshly
        // reconstructed conversation UNCACHED: the read succeeds, the host stays
        // up, and pinnedCountGauge surfaces the saturation for alerting. The
        // root-cause leak is fixed in SqliteColdStartLoader.releaseDropped; this
        // is the last-resort backstop.
        logger.error(
          { err, pinnedCount: this.cache.pinnedCount(), maxSize: this.cache.maxSize },
          'Conversation cache full; returning uncached'
        )
        pinnedCountGauge?.set(this.cache.pinnedCount())
        return conversation
      }
      throw err
    }
    this.sessionKeyById.set(conversation.id, sessionKey)
    this.ordinals.set(conversation.id, {
      nextOrdinal: highestOrdinal + 1,
      nextTurnNumber: this.resumedTurnCounter(reconstructed),
    })
    pinnedCountGauge?.set(this.cache.pinnedCount())
    const seconds = Number(process.hrtime.bigint() - start) / 1e9
    rehydrationDurationHistogram?.labels('hit').observe(seconds)
    return conversation
  }

  async prefetchUserSessions(prefix: string): Promise<void> {
    if (this.prefetchedPrefixes.has(prefix)) return
    // Drain any pending per-session writes for this prefix BEFORE the bulk
    // read, so a just-completed session whose persist writes are still queued
    // isn't reconstructed from stale rows (sqlite-stores-3 — the prefix
    // analogue of the `sessionKey`-chained `getOrLoad` read below). The bulk
    // `list_sessions_by_prefix` op carries no single sessionKey, so it cannot
    // chain via `enqueueSync`; we drain the matching chains explicitly.
    await this.persistQueue.drainPrefix(prefix)
    const rows = await this.persistQueue.enqueueSync<PersistedSession[]>({
      kind: 'list_sessions_by_prefix',
      sessionKeyPrefix: prefix,
    })
    for (const row of rows) {
      const key = row.session.session_key
      if (this.cache.has(key)) continue
      const reconstructed = reconstructConversation(row)
      const { conversation, highestOrdinal } = reconstructed
      const pinned = conversation.state !== 'idle' || conversation.pending_approval !== undefined
      this.cache.set(key, conversation, { pinned })
      this.sessionKeyById.set(conversation.id, key)
      this.ordinals.set(conversation.id, {
        nextOrdinal: highestOrdinal + 1,
        nextTurnNumber: this.resumedTurnCounter(reconstructed),
      })
    }
    pinnedCountGauge?.set(this.cache.pinnedCount())
    this.prefetchedPrefixes.add(prefix)
  }

  async listSessionSummariesByPrefix(
    prefix: string,
    query: SessionListQuery = {}
  ): Promise<ConversationSessionSummary[]> {
    const userId = userIdFromRpcPrefix(prefix, query.agent)
    if (!userId) return []
    await this.persistQueue.drainPrefix(prefix)
    const rows = await this.persistQueue.enqueueSync<PersistedSessionSummary[]>({
      kind: 'list_session_summaries_by_prefix',
      sessionKeyPrefix: prefix,
      userId,
      limit: query.limit,
      cursorUpdatedAt: query.cursor ? query.cursor.updatedAt.getTime() / 1000 : undefined,
      cursorKey: query.cursor?.key,
      agentScoped: query.agent !== undefined,
    })

    const out: ConversationSessionSummary[] = []
    for (const row of rows) {
      const key = row.session.session_key
      const cached = this.cache.get(key)
      const parts = sessionPartsFromPrefixedKey(key, prefix, query.agent)
      if (!parts) continue
      const state = cached ? cached.state : conversationStateFromRow(row.session.state)
      out.push({
        key,
        agent: parts.agent,
        chatId: parts.chatId,
        state,
        activeTaskId: cached ? cached.activeTaskId : (row.session.active_task_id ?? undefined),
        pendingApproval: cached
          ? cached.pending_approval
            ? summarizePendingApproval(cached.pending_approval)
            : undefined
          : row.pending_approval
            ? summarizePendingApprovalRow(row.pending_approval)
            : undefined,
        turnCount: Math.max(0, Math.floor(row.turn_count ?? 0)),
        messageCount: Math.max(0, Math.floor(row.session.message_count ?? 0)),
        lastActivityAt: new Date(row.last_activity_at * 1000),
        input_tokens: row.session.input_tokens,
        output_tokens: row.session.output_tokens,
        cache_read_tokens: row.session.cache_read_tokens,
        cache_write_tokens: row.session.cache_write_tokens,
        cacheTokensReported: row.session.cache_tokens_reported === 1,
        // Auto-title (spec 15) — cold projection. `?? undefined` (never null) so
        // `normalizeParityValue` treats a missing title identically to the memory
        // store (which yields undefined); a null would survive and break parity.
        title: cached ? cached.title : (row.session.title ?? undefined),
        approvalMode: normalizeApprovalMode(
          cached ? cached.approval_mode : row.session.approval_mode
        ),
        ...storedChannelAndModel(cached, row.session),
      })
    }
    return out
  }

  async getSessionMessagesByKey(
    sessionKey: string,
    prefix: string,
    query: SessionMessagesQuery = {}
  ): Promise<ConversationSessionMessages | undefined> {
    const cached = this.cache.get(sessionKey)
    const userId = userIdFromRpcPrefix(prefix)
    if (!userId) return undefined
    const parts = sessionPartsFromPrefixedKey(sessionKey, prefix)
    if (!parts) return undefined
    if (cached) {
      if (cached.user_id !== userId) return undefined
      const turns = boundedTurns(cached.turns, query)
      return {
        key: sessionKey,
        agent: parts.agent,
        chatId: parts.chatId,
        state: cached.state,
        activeTaskId: cached.activeTaskId,
        pendingApproval: cached.pending_approval
          ? summarizePendingApproval(cached.pending_approval)
          : undefined,
        turns,
        totalTurns: cached.turns.length,
        firstTurnNumber: cached.turns[0]?.number,
        lastTurnNumber: cached.turns.at(-1)?.number,
        input_tokens: cached.input_tokens,
        output_tokens: cached.output_tokens,
        cache_read_tokens: cached.cache_read_tokens,
        cache_write_tokens: cached.cache_write_tokens,
        cacheTokensReported: cached.cacheTokensReported,
        approvalMode: cached.approval_mode,
        ...(cached.channel_type !== undefined ? { channelType: cached.channel_type } : {}),
        ...(cached.modelSelections !== undefined
          ? { modelSelections: cached.modelSelections }
          : {}),
      }
    }

    const page = await this.persistQueue.enqueueSync<PersistedSessionMessagePage | null>(
      {
        kind: 'load_session_message_page',
        sessionKey,
        limit: query.limit,
        beforeTurn: query.beforeTurn,
        afterTurn: query.afterTurn,
      },
      sessionKey
    )
    if (!page || page.session.user_id !== userId) return undefined

    const modelSelections = parseModelSelections(page.session.model_selections ?? null)
    return {
      key: sessionKey,
      agent: parts.agent,
      chatId: parts.chatId,
      state: conversationStateFromRow(page.session.state),
      activeTaskId: page.session.active_task_id ?? undefined,
      pendingApproval: page.pending_approval
        ? summarizePendingApprovalRow(page.pending_approval)
        : undefined,
      turns: groupMessagesIntoTurns(page.messages),
      totalTurns: Math.max(0, Math.floor(page.total_turns ?? 0)),
      firstTurnNumber: page.first_turn_number ?? undefined,
      lastTurnNumber: page.last_turn_number ?? undefined,
      input_tokens: page.session.input_tokens,
      output_tokens: page.session.output_tokens,
      cache_read_tokens: page.session.cache_read_tokens,
      cache_write_tokens: page.session.cache_write_tokens,
      cacheTokensReported: page.session.cache_tokens_reported === 1,
      approvalMode: normalizeApprovalMode(page.session.approval_mode),
      ...(page.session.channel_type != null ? { channelType: page.session.channel_type } : {}),
      ...(modelSelections !== undefined ? { modelSelections } : {}),
    }
  }

  async loadAllPendingApprovals(): Promise<PersistedSessionListing[]> {
    const rows = await this.persistQueue.enqueueSync<LoadAllPendingApprovalsRow[]>({
      kind: 'load_all_pending_approvals',
    })
    const out: PersistedSessionListing[] = []
    for (const row of rows) {
      const sessionKey = row.session_key
      const derivedOwner = userIdFromStructuredSessionKey({
        sessionKey,
        channelType: row.ownership.channel_type,
        channelId: row.ownership.channel_id,
        threadId: row.ownership.thread_id,
      })
      if (!derivedOwner || row.ownership.user_id !== derivedOwner) {
        const error = new ConversationError(
          'Pending approval session ownership could not be verified',
          ConversationErrorCode.OwnershipMismatch
        )
        logger.error(
          {
            code: error.code,
            requestId: row.approval.request_id,
            reason: derivedOwner ? 'owner_mismatch' : 'unverifiable_session_suffix',
          },
          'Pending approval ownership rejected'
        )
        continue
      }
      let conv = this.cache.get(sessionKey)
      if (!conv) {
        // Chain after pending per-session writes (same rationale as getOrLoad).
        const persisted = await this.persistQueue.enqueueSync<PersistedSession | null>(
          {
            kind: 'load_active_session',
            sessionKey,
          },
          sessionKey
        )
        if (!persisted) continue
        const reconstructed = reconstructConversation(persisted)
        conv = reconstructed.conversation
        this.cache.set(sessionKey, conv, { pinned: true })
        this.sessionKeyById.set(conv.id, sessionKey)
        this.ordinals.set(conv.id, {
          nextOrdinal: reconstructed.highestOrdinal + 1,
          nextTurnNumber: this.resumedTurnCounter(reconstructed),
        })
      } else {
        this.cache.pin(sessionKey)
      }
      const approval =
        conv.pending_approval ?? reconstructPendingApproval(row.approval as PendingApprovalRow)
      out.push({
        sessionKey,
        channelType: row.ownership.channel_type,
        approval,
        taskId: row.approval.task_id,
        // One parse of the column, typed, in reconstructPendingApproval. The
        // cold-start loader hands this value to the resumed task, so it is the
        // path the file version pins take after a restart.
        sourceMessage: approval.sourceMessage,
        // expires_at is REAL (epoch seconds); convert to ms so the
        // cold-start loader's TTL compare against `Date.now()` is a direct
        // numeric compare.
        expiresAt: row.approval.expires_at * 1000,
      })
    }
    pinnedCountGauge?.set(this.cache.pinnedCount())
    return out
  }

  /**
   * D.2 — boot-time reaper. Delegates the (chunked, transactional) sweep to the
   * worker and increments the Prometheus counter here in the MAIN thread (the
   * worker's prom-client registry is a separate isolate). The worker returns []
   * fast when no session is in 'processing', so there's no extra round-trip
   * cost on the happy path.
   *
   * Also reconciles the RAM cache: a reaped session that happens to be cached
   * (rare at boot, but possible if loadAllPendingApprovals pinned it) gets its
   * in-memory state/activeTaskId cleared so RAM and SQLite stay consistent.
   */
  async reapProcessingSessions(now: number): Promise<ReapedSession[]> {
    const reaped = await this.persistQueue.enqueueSync<ReapedSession[]>({
      kind: 'reap_processing_sessions',
      nowEpoch: now,
    })
    for (const r of reaped) {
      processingSessionsReapedCounter?.inc({ channel_type: r.channelType ?? 'unknown' })
      // If the reaped session is cached, DROP it (not just mutate state): the
      // worker inserted the synthetic message at maxOrdinal+1 directly, so the
      // RAM `ordinals.nextOrdinal` is now stale. Mutating only state/activeTaskId
      // would leave the next startTurn writing at a colliding ordinal
      // (UNIQUE(session_id, ordinal) → silently dropped user message). It would
      // also leave the entry pinned (was 'processing') and never LRU-evictable.
      // Evicting forces a clean cold-load (reconciled state, cleared
      // active_task_id, correct ordinals) on next access. All three deletes are
      // idempotent no-ops when the session isn't cached (the boot happy path).
      this.cache.delete(r.sessionKey)
      this.ordinals.delete(r.sessionId)
      this.sessionKeyById.delete(r.sessionId)
    }
    return reaped
  }

  /**
   * D.8 (F7) — boot-time reaper for sessions stuck in 'awaiting_approval' whose
   * approval can no longer resolve (all expired, or orphaned). Same chunked
   * worker sweep + main-thread counter + cache-evict pattern as
   * reapProcessingSessions. Runs at PHASE 1b, before approval rehydration.
   */
  async reapExpiredAwaitingApprovalSessions(now: number): Promise<ReapedSession[]> {
    const reaped = await this.persistQueue.enqueueSync<ReapedSession[]>({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: now,
    })
    for (const r of reaped) {
      expiredApprovalsReapedCounter?.inc({ channel_type: r.channelType ?? 'unknown' })
      // Same cache reconciliation rationale as reapProcessingSessions: the
      // worker inserted a synthetic message + flipped state directly, so drop
      // any cached entry to force a clean cold-load with correct ordinals.
      this.cache.delete(r.sessionKey)
      this.ordinals.delete(r.sessionId)
      this.sessionKeyById.delete(r.sessionId)
    }
    return reaped
  }

  /**
   * S1 — explicit recovery operation for EVERY session left in
   * 'awaiting_approval', live or expired. Normal boot uses the expired-only
   * operation above and reconstructs valid live executors. This method remains
   * available for an operator-directed abandon-all recovery.
   */
  async reapAwaitingApprovalSessions(now: number): Promise<ReapedSession[]> {
    const reaped = await this.persistQueue.enqueueSync<ReapedSession[]>({
      kind: 'reap_awaiting_approval_sessions',
      nowEpoch: now,
      includeLive: true,
    })
    for (const r of reaped) {
      restartInterruptedApprovalsReapedCounter?.inc({ channel_type: r.channelType ?? 'unknown' })
      this.cache.delete(r.sessionKey)
      this.ordinals.delete(r.sessionId)
      this.sessionKeyById.delete(r.sessionId)
    }
    return reaped
  }

  // ─── Persist hooks ──────────────────────────────────────────────────

  persistSessionCreate(conv: Conversation, opts: GetOrCreateOptions): void {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) {
      logger.warn({ conversationId: conv.id }, 'Missing session key while persisting conversation')
      return
    }
    const parsed = parseSessionKey(sessionKey)
    const row: SessionRow = {
      id: conv.id,
      session_key: sessionKey,
      source: opts.source ?? parsed?.channelType ?? 'internal',
      user_id: opts.userId ?? parsed?.userId ?? conv.user_id ?? null,
      team_id: opts.teamId ?? null,
      // Channel type comes only from the caller. A missing value stays null
      // instead of being parsed out of the session key.
      channel_type: opts.channelType ?? null,
      channel_id: opts.channelId ?? parsed?.channelId ?? null,
      thread_id: opts.threadId ?? parsed?.threadId ?? null,
      // R2 — `model` now records the effective model served (opts.model); the
      // user's saved selection lives in `model_selections`. Both may be null on
      // a brand-new session (no task served, no selection yet).
      model: opts.model ?? null,
      model_selections: conv.modelSelections ? JSON.stringify(conv.modelSelections) : null,
      system_prompt_stable_hash: null,
      parent_session_id: null,
      started_at: conv.created_at.getTime() / 1000,
      ended_at: null,
      end_reason: null,
      message_count: 0,
      tool_call_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cache_tokens_reported: 0,
      title: null,
      state: conv.state,
      active_task_id: conv.activeTaskId ?? null,
      active_trace_context: conv.traceContext ? JSON.stringify(conv.traceContext) : null,
      approval_mode: opts.approvalMode ?? 'manual',
      linked_user_id: opts.linkedUserId ?? conv.linked_user_id ?? null,
    }
    this.persistQueue.enqueueAsync(sessionKey, {
      kind: 'insert_session',
      payload: row,
    })
  }

  /**
   * D3 (stateless-agents) — the user message and the state flip commit as ONE
   * worker op = ONE SQLite transaction, awaited (`enqueueSync`) so the turn
   * only proceeds once the user message passed the durability barrier. Retry
   * semantics depend on it: after a crash, the last persisted user message is
   * the replay anchor, and a torn start (message without `active_task_id`, or
   * vice versa) is impossible by construction.
   */
  async persistTurnStart(conv: Conversation, userInput: string, autoTitle?: string): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.reconcilePinning(sessionKey, conv)
    const state = this.ordinals.get(conv.id) ?? this.initOrdinalState(conv.id)
    const ordinal = state.nextOrdinal++
    const turnNumber = state.nextTurnNumber
    await this.persistQueue.enqueueSync(
      {
        kind: 'persist_turn_boundary',
        message: {
          session_id: conv.id,
          ordinal,
          role: 'user',
          content: userInput,
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: Date.now() / 1000,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: turnNumber,
        },
        sessionId: conv.id,
        state: conv.state,
        // D.1 — mirror the in-RAM activeTaskId (set by startTurn) to the column.
        activeTaskId: conv.activeTaskId ?? null,
        activeTraceContext: conv.traceContext ? JSON.stringify(conv.traceContext) : null,
        // Auto-title (spec 15 / #1640 R32): materialize on turn 1 OR on the
        // first subsequent non-empty user text turn when `title` was skipped
        // (e.g. attachment-only turn 1). The dispatcher runs COALESCE so an
        // already-persisted title or rename is never overwritten.
        title: autoTitle ?? (turnNumber === 1 ? (conv.title ?? undefined) : undefined),
      },
      sessionKey
    )
  }

  /**
   * D3 (stateless-agents) — the final assistant message, the state flip AND
   * the `active_task_id` clear commit as ONE worker op = ONE SQLite
   * transaction, awaited (`enqueueSync`) so the caller (TaskExecutor) only
   * ACKs the client once the turn is durable. A crash between the two former
   * async ops could leave `active_task_id` dirty — which would block a future
   * suspend gate forever — or ACK a turn that was never written.
   */
  async persistTurnComplete(conv: Conversation, response: string): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.reconcilePinning(sessionKey, conv)
    const state = this.ordinals.get(conv.id) ?? this.initOrdinalState(conv.id)
    const ordinal = state.nextOrdinal++
    const turnNumber = state.nextTurnNumber
    // Reserve before the durability await so an immediate follow-up turn cannot
    // reuse this number while the completion boundary is still queued.
    state.nextTurnNumber += 1
    // Stamp the per-turn token total onto the final assistant message (the turn
    // accumulated it in RAM via recordSessionUsage). reconstruct sums these back
    // onto the Turn on cold-load.
    const turn = conv.turns[conv.turns.length - 1]
    await this.persistQueue.enqueueSync(
      {
        kind: 'persist_turn_boundary',
        message: {
          session_id: conv.id,
          ordinal,
          role: 'assistant',
          content: response,
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: Date.now() / 1000,
          token_count: null,
          finish_reason: 'stop',
          spillover_ref: null,
          is_error: 0,
          turn_number: turnNumber,
          input_tokens: turn?.input_tokens ?? null,
          output_tokens: turn?.output_tokens ?? null,
          cache_read_tokens: turn?.cache_read_tokens ?? null,
          cache_write_tokens: turn?.cache_write_tokens ?? null,
        },
        sessionId: conv.id,
        state: conv.state,
        activeTaskId: null, // D.1 — turn complete clears the in-flight task
        activeTraceContext: null,
      },
      sessionKey
    )
  }

  async persistTurnCancel(conv: Conversation, pendingRequestId?: string): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.reconcilePinning(sessionKey, conv)
    const state = this.ordinals.get(conv.id) ?? this.initOrdinalState(conv.id)
    const ordinal = state.nextOrdinal++
    const turnNumber = state.nextTurnNumber
    // cancelTurn() intentionally remains synchronous/fire-and-forget at the
    // ConversationManager boundary. Reserve the next turn number before the
    // first await so an immediate follow-up startTurn cannot reuse this
    // cancelled turn's number while the durable boundary is still queued.
    state.nextTurnNumber += 1
    // Stamp the partial per-turn total accumulated before cancellation.
    const turn = conv.turns[conv.turns.length - 1]
    // ATOMIC boundary (matches persistTurnComplete): the cancel message insert,
    // the state='idle' + activeTaskId=null clear and, when the turn waited for
    // an approval, the deletion of its pending_approvals row commit as ONE
    // transaction. A torn write here (two separate async ops) could crash
    // between them and leave active_task_id dirty on an 'idle' session that NO
    // boot reaper matches — the D8 gate would then report activeWork forever
    // and the Host would never suspend — or leave the approval row on an idle
    // session. One op = no torn state.
    // A failed write leaves the row and the awaiting state, so a restart would
    // bring back the approval the user stopped. Unless a turn has started since
    // the cancel, the catch consumes the row like a failed decision does (state,
    // then the row alone). After a turn has started it deletes the row alone.
    // It always rethrows.
    try {
      await this.persistQueue.enqueueSync(
        {
          kind: 'persist_turn_boundary',
          message: {
            session_id: conv.id,
            ordinal,
            role: 'assistant',
            content: '[Task cancelled by user before completion]',
            content_parts: null,
            tool_call_id: null,
            tool_calls: null,
            tool_name: null,
            timestamp: Date.now() / 1000,
            token_count: null,
            finish_reason: 'stop',
            spillover_ref: null,
            is_error: 0,
            turn_number: turnNumber,
            input_tokens: turn?.input_tokens ?? null,
            output_tokens: turn?.output_tokens ?? null,
            cache_read_tokens: turn?.cache_read_tokens ?? null,
            cache_write_tokens: turn?.cache_write_tokens ?? null,
          },
          sessionId: conv.id,
          state: 'idle',
          activeTaskId: null, // D.1 — cancel clears the in-flight task
          activeTraceContext: null,
          ...(pendingRequestId !== undefined ? { deletePendingRequestId: pendingRequestId } : {}),
        },
        sessionKey
      )
    } catch (err) {
      // Read before any await. A turn started since the cancel has its start
      // write queued behind this one, so the state fallback would run after it
      // and clear that turn's task id: skip the state fallback, and delete the
      // stopped approval's row alone. That delete leaves the new turn's
      // approval, which has another request id. A restart then does not bring
      // the stopped approval back, even if the start write fails too: the boot
      // reaper takes a session left awaiting with no row.
      const noTurnSinceCancel =
        conv.activeTaskId === undefined && conv.state === ConversationState.Idle
      if (pendingRequestId !== undefined && noTurnSinceCancel) {
        // If the store rejects both fallback writes (e.g. a dead worker), the
        // row can still come back on restart, as for a failed decision.
        await this.consumeAfterFailedDecision(conv, pendingRequestId, 'cancel', sessionKey)
      } else if (pendingRequestId !== undefined) {
        await this.persistQueue
          .enqueueSync({ kind: 'delete_pending_approval', requestId: pendingRequestId }, sessionKey)
          .catch(deleteErr => {
            // Logged, not thrown: the caller gets the cancel write's error.
            // The row can then come back on restart, as for a failed decision.
            logger.error(
              { err: deleteErr, requestId: pendingRequestId, sessionId: conv.id },
              'Failed to delete a stopped approval after its cancel write failed'
            )
          })
      }
      throw err
    }
  }

  /**
   * Awaited durability barrier (parity with persistTurnComplete /
   * persistTurnCancel): the failure ACK the caller sends after this resolves
   * must describe a state that is already durable. The former fire-and-forget
   * `enqueueAsync` left a window where a crash after the failure ACK could
   * resurrect a 'processing' session with a dirty active_task_id. A rejected
   * write propagates to the caller — never swallowed — like its siblings.
   */
  async persistTurnFail(conv: Conversation): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.reconcilePinning(sessionKey, conv)
    const state = this.ordinals.get(conv.id) ?? this.initOrdinalState(conv.id)
    // Reserve before the durability await. If persistTurnComplete already
    // reserved this completed turn, keep that reservation rather than skipping
    // another number while failing the same in-RAM turn. After a cold load the
    // counter sits on the open turn's stored number; the turn's number in memory
    // is the floor, so the next turn follows it. The turn count is not a term:
    // legacy rows with no number put it above the stored numbers.
    state.nextTurnNumber = Math.max(state.nextTurnNumber, (conv.turns.at(-1)?.number ?? 0) + 1)
    await this.persistQueue.enqueueSync(
      {
        kind: 'update_session_state',
        sessionId: conv.id,
        state: 'idle',
        activeTaskId: null, // D.1 — fail clears the in-flight task
        activeTraceContext: null,
      },
      sessionKey
    )
  }

  persistToolCall(conv: Conversation, toolCall: TurnToolCall): void {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    const state = this.ordinals.get(conv.id) ?? this.initOrdinalState(conv.id)
    const assistantOrdinal = state.nextOrdinal++
    const toolOrdinal = state.nextOrdinal++
    const turnNumber = state.nextTurnNumber
    const now = Date.now() / 1000
    this.persistQueue.enqueueAsync(sessionKey, {
      kind: 'insert_message',
      payload: {
        session_id: conv.id,
        ordinal: assistantOrdinal,
        role: 'assistant',
        content: null,
        content_parts: null,
        tool_call_id: null,
        tool_calls: JSON.stringify([{ name: toolCall.name, arguments: toolCall.parameters }]),
        tool_name: null,
        timestamp: now,
        token_count: null,
        finish_reason: 'tool_use',
        spillover_ref: null,
        is_error: 0,
        turn_number: turnNumber,
      },
    })
    if (toolCall.result !== undefined || toolCall.error !== undefined) {
      this.persistQueue.enqueueAsync(sessionKey, {
        kind: 'insert_message',
        payload: {
          session_id: conv.id,
          ordinal: toolOrdinal,
          role: 'tool',
          content: toolCall.result ?? toolCall.error ?? null,
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: toolCall.name,
          timestamp: now,
          token_count: null,
          finish_reason: null,
          // B8 fix — was hard-coded to `null`, so the `idx_messages_spillover`
          // index was never populated. The TurnToolCall now carries the
          // lateral; persistToolCall surfaces it through the row.
          spillover_ref: toolCall.spillover_ref ?? null,
          is_error: toolCall.error !== undefined ? 1 : 0,
          turn_number: turnNumber,
        },
      })
    } else {
      // The tool message arrives later — give back the ordinal slot so we
      // don't leave a permanent hole.
      state.nextOrdinal -= 1
    }
  }

  persistSystemPromptStableHash(conv: Conversation, stableHash: string): void {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.persistQueue.enqueueAsync(sessionKey, {
      kind: 'update_session_prompt_stable_hash',
      sessionId: conv.id,
      stableHash,
    })
  }

  /**
   * Accumulate one LLM call's token usage into `sessions.*_tokens`. Enqueued
   * (async) so a slow DB never blocks the LLM path; `enqueueAsync(sessionKey)`
   * preserves the per-session FIFO. The deltas are additive and independent
   * per column, so ordering relative to `insert_message` is irrelevant.
   *
   * IMPORTANT: only the token deltas are sent. `message_count` / `tool_call_count`
   * are bumped exclusively by the `insert_message` op — passing them here too
   * would double-count.
   */
  persistSessionUsage(conv: Conversation, usage: SessionTokenUsage): void {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.persistQueue.enqueueAsync(sessionKey, {
      kind: 'update_session_counters',
      sessionId: conv.id,
      counters: {
        inputTokensDelta: usage.input_tokens,
        outputTokensDelta: usage.output_tokens,
        // NOT NULL columns → normalize undefined (provider without cache) to 0.
        cacheReadTokensDelta: usage.cache_read_tokens ?? 0,
        cacheWriteTokensDelta: usage.cache_write_tokens ?? 0,
        // Sticky "model reports cache" flag — a defined cache field (even 0)
        // means the provider reports cache (Anthropic), undefined means it
        // doesn't (OpenAI/zai/bailian). Persisted so cold-load doesn't have to
        // (lossily) re-derive it from cache_*_tokens > 0.
        cacheReported:
          usage.cache_read_tokens !== undefined || usage.cache_write_tokens !== undefined,
      },
    })
  }

  /**
   * R2 / #654 — durable compare-and-swap of the per-session
   * `{ provider → model }` selection map.
   *
   * `enqueueSync` (not `enqueueAsync`): the caller must not ACK a selection until
   * the row carries it. The sync path also chains AFTER the session's own
   * `insert_session` on the same per-sessionKey FIFO, so a set-model on a
   * brand-new session cannot race the INSERT that creates its row.
   *
   * The worker merges one provider into the durable map under the CAS lock.
   * A stale RAM map never overwrites selections made by another writer.
   *
   * Fails closed when the session id is not in the cache→key index: refusing is
   * the only honest answer, because a write we cannot address is a write we
   * cannot claim.
   */
  async applyModelSelection(
    conv: Conversation,
    provider: string,
    model: string,
    expectedRevision?: number
  ): Promise<ModelSelectionWriteOutcome> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) {
      throw new Error(
        `applyModelSelection: no sessionKey for conversation ${conv.id}; refusing a write with no durable target`
      )
    }
    return this.persistQueue.enqueueSync<ModelSelectionWriteOutcome>(
      {
        kind: 'update_session_model_selections',
        sessionId: conv.id,
        provider,
        model,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      },
      sessionKey
    )
  }

  /**
   * Awaited durability barrier for `sessions.approval_mode`. The mirror moves
   * only after the worker acknowledges the write, and it chains after this
   * session's `insert_session` on the same FIFO.
   */
  async persistApprovalMode(conv: Conversation, mode: ApprovalMode): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) {
      throw new Error(
        `persistApprovalMode: no sessionKey for conversation ${conv.id}; refusing a write with no durable target`
      )
    }
    await this.persistQueue.enqueueSync(
      {
        kind: 'update_session_approval_mode',
        sessionId: conv.id,
        approvalMode: mode,
      },
      sessionKey
    )
    conv.approval_mode = mode
  }

  /**
   * Spec 15 Fase B — persist a user rename. Enqueued (async) and keyed by
   * sessionKey so it chains AFTER the session's own writes on the FIFO chain.
   * `ConversationManager.setTitle` sets `conv.title` (a validated non-empty
   * string) before calling this; the op overwrites `sessions.title` verbatim.
   */
  persistTitle(conv: Conversation): void {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    this.persistQueue.enqueueAsync(sessionKey, {
      kind: 'update_session_title',
      sessionId: conv.id,
      title: conv.title ?? '',
    })
  }

  async persistSuspend(conv: Conversation, approval: PendingApproval): Promise<void> {
    approval = copyPendingApprovalDisplayNameOverride(approval, projectGfsApproval(approval))
    if (conv.pending_approval?.request_id === approval.request_id) {
      conv.pending_approval = approval
    }
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (!sessionKey) return
    if (!conv.activeTaskId) {
      throw new Error(`Cannot persist approval ${approval.request_id} without an active task`)
    }
    this.reconcilePinning(sessionKey, conv)
    const now = Date.now()
    const row: PendingApprovalRow = {
      task_budget: approval.task_budget ? JSON.stringify(approval.task_budget) : null,
      authorization_scope: approval.authorization_scope ?? null,
      request_id: approval.request_id,
      session_id: conv.id,
      task_id: conv.activeTaskId,
      tool_name: approval.tool_name,
      tool_call_id: approval.tool_call_id,
      parameters: JSON.stringify(approval.parameters),
      description: approval.description,
      context_snapshot: JSON.stringify(approval.context_snapshot satisfies ChatMessage[]),
      completed_results: approval.completed_results
        ? JSON.stringify(approval.completed_results)
        : null,
      intent_summary: approval.intent_summary ?? null,
      source_message: approval.sourceMessage ? JSON.stringify(approval.sourceMessage) : null,
      registered_at: now / 1000,
      expires_at:
        (now + (this.opts.pendingApprovalTtlMs ?? DEFAULT_PENDING_APPROVAL_TTL_MS)) / 1000,
      trace_context: approval.traceContext ? JSON.stringify(approval.traceContext) : null,
      // U5 — durable connect_required discriminator + oauth server, so a
      // cold restart rehydrates the reactive-consent suspension (never a generic
      // approval). NULL for the default HITL gate.
      reason: approval.reason ?? null,
      mcp_server_name: approval.mcpServerName ?? null,
    }
    await this.persistQueue.enqueueSync(
      {
        kind: 'insert_pending_approval',
        payload: row,
        replaceRequestId: approval.replaces_request_id,
        markAwaitingApproval: true,
      },
      sessionKey
    )
  }

  async persistApprovalResolved(
    conv: Conversation,
    requestId: string,
    decision: 'approve' | 'deny' | 'cancel'
  ): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (sessionKey) this.reconcilePinning(sessionKey, conv)
    const deniedToolsJson = decision === 'cancel' ? undefined : serializeDenials(conv)
    if (decision === 'cancel') {
      // Today only SqliteColdStartLoader.releaseDropped reaches this arm: its cold
      // load left the counter on the dropped (last) turn, so the next turn starts one
      // past that turn's number. clearPendingApproval does not reach it in
      // production: it has no production caller. The max is defensive: a
      // cancel resolution after persistTurnCancel advanced the counter leaves it.
      // Both arms adjust an existing counter only: a conversation returned uncached
      // (CacheOverflowError in getOrLoad) has none, and creating one here would leak.
      const state = this.ordinals.get(conv.id)
      if (state) {
        state.nextTurnNumber = Math.max(state.nextTurnNumber, (conv.turns.at(-1)?.number ?? 0) + 1)
      }
    } else if (decision === 'deny') {
      // A deny needs AwaitingApproval, so no cancel or completion has advanced the
      // counter and the denied turn's user row sits at it: the next turn is one past.
      // The turn count is no term: legacy rows with no number would put it above memory.
      const state = this.ordinals.get(conv.id)
      if (state) state.nextTurnNumber += 1
    }
    try {
      await this.persistQueue.enqueueSync(
        {
          kind: 'update_session_state',
          sessionId: conv.id,
          state: conv.state,
          // No end stamp: no decision ends the session (approve resumes it, deny
          // and cancel return it to idle), and the retention sweep deletes any
          // session that carries one (#1700).
          // D.1 — approve resumes the SAME task (→ Processing): preserve.
          // deny/cancel are terminal (→ Idle): clear the in-flight task.
          activeTaskId: decision === 'approve' ? undefined : null,
          activeTraceContext: decision === 'approve' ? undefined : null,
          deniedToolsJson,
          // One transaction: the pending row is consumed together with the
          // session/denial outcome.
          deletePendingRequestId: requestId,
        },
        sessionKey
      )
    } catch (err) {
      // The decision is already applied in memory. Consume the pending row so
      // a restart cannot rehydrate an approval for a call that was already
      // decided, then surface the failure. First try with the session state
      // (so the chat is not left awaiting an approval that no longer exists),
      // then the row alone. If the store rejects both (e.g. a dead worker), the
      // row can still come back on restart; the caller already reports the
      // decision as not saved.
      await this.consumeAfterFailedDecision(conv, requestId, decision, sessionKey)
      throw err
    }
  }

  /**
   * Saves only the denial list. The caller's turn is still running, so the
   * active task id, the trace context and the pending approval row are left
   * as they are (they are omitted from the op, which keeps the columns).
   * A failed write rejects.
   */
  async persistDeniedTools(conv: Conversation): Promise<void> {
    const sessionKey = this.sessionKeyById.get(conv.id)
    if (sessionKey) this.reconcilePinning(sessionKey, conv)
    await this.persistQueue.enqueueSync(
      {
        kind: 'update_session_state',
        sessionId: conv.id,
        state: conv.state,
        deniedToolsJson: serializeDenials(conv),
      },
      sessionKey
    )
  }

  private async consumeAfterFailedDecision(
    conv: Conversation,
    requestId: string,
    decision: 'approve' | 'deny' | 'cancel',
    sessionKey: string | undefined
  ): Promise<void> {
    try {
      await this.persistQueue.enqueueSync(
        {
          kind: 'update_session_state',
          sessionId: conv.id,
          state: conv.state,
          activeTaskId: decision === 'approve' ? undefined : null,
          activeTraceContext: decision === 'approve' ? undefined : null,
          deletePendingRequestId: requestId,
        },
        sessionKey
      )
      return
    } catch {
      // Fall through to consuming the row on its own.
    }
    await this.persistQueue
      .enqueueSync({ kind: 'delete_pending_approval', requestId }, sessionKey)
      .catch(deleteErr => {
        logger.error(
          { err: deleteErr, requestId, decision },
          'Failed to consume a pending approval after its decision write failed'
        )
      })
  }

  async insertChannelAttachment(
    row: RetainedChannelAttachmentRow
  ): Promise<InsertChannelAttachmentResult> {
    return this.persistQueue.enqueueSync<InsertChannelAttachmentResult>(
      {
        kind: 'insert_channel_attachment',
        payload: row,
      },
      row.session_key
    )
  }

  async listActiveChannelAttachments(
    sessionKey: string,
    linkedUserId: string,
    limit: number,
    nowEpoch: number = Date.now() / 1000
  ): Promise<RetainedChannelAttachmentRow[]> {
    return this.persistQueue.enqueueSync<RetainedChannelAttachmentRow[]>(
      {
        kind: 'list_active_channel_attachments',
        sessionKey,
        linkedUserId,
        limit,
        nowEpoch,
      },
      sessionKey
    )
  }

  async getChannelAttachmentForOwner(
    attachmentId: string,
    sessionKey: string,
    linkedUserId: string,
    nowEpoch: number = Date.now() / 1000
  ): Promise<RetainedChannelAttachmentRow | null> {
    return this.persistQueue.enqueueSync<RetainedChannelAttachmentRow | null>(
      {
        kind: 'get_channel_attachment_for_owner',
        attachmentId,
        sessionKey,
        linkedUserId,
        nowEpoch,
      },
      sessionKey
    )
  }

  async sweepExpiredChannelAttachments(
    nowEpoch: number = Date.now() / 1000,
    limit?: number
  ): Promise<SweptChannelAttachmentRef[]> {
    return this.persistQueue.enqueueSync<SweptChannelAttachmentRef[]>({
      kind: 'sweep_expired_channel_attachments',
      nowEpoch,
      ...(limit !== undefined ? { limit } : {}),
    })
  }

  async listChannelAttachmentInventory(): Promise<ChannelAttachmentInventoryRow[]> {
    return this.persistQueue.enqueueSync<ChannelAttachmentInventoryRow[]>({
      kind: 'list_channel_attachment_inventory',
    })
  }

  async endObsoleteApprovalSession(params: {
    sessionId?: string
    sessionKey?: string
    endReason: string
    endedAt?: number
  }): Promise<EndObsoleteApprovalSessionResult> {
    const resolvedKey =
      params.sessionKey ??
      (params.sessionId ? this.sessionKeyById.get(params.sessionId) : undefined)
    const result = await this.persistQueue.enqueueSync<EndObsoleteApprovalSessionResult>(
      {
        kind: 'end_obsolete_approval_session',
        ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
        ...(params.sessionKey !== undefined ? { sessionKey: params.sessionKey } : {}),
        endReason: params.endReason,
        endedAt: params.endedAt ?? Date.now() / 1000,
      },
      resolvedKey
    )
    if (result.refused) {
      // The session is still live on disk, so the cache keeps serving it.
      // The session key carries user and channel ids, so only the id is logged.
      const conversationId =
        params.sessionId ?? (resolvedKey ? this.cache.get(resolvedKey)?.id : undefined)
      logger.warn(
        { conversationId, endReason: params.endReason, refused: result.refused },
        'Refused to end a session that may not end'
      )
      return result
    }
    const evictedId = result.sessionId ?? params.sessionId
    if (resolvedKey) {
      const cached = this.cache.get(resolvedKey)
      if (!cached || !evictedId || cached.id === evictedId) {
        this.cache.delete(resolvedKey)
      }
    }
    if (evictedId) {
      const mappedKey = this.sessionKeyById.get(evictedId)
      if (mappedKey) {
        const cached = this.cache.get(mappedKey)
        if (!cached || cached.id === evictedId) {
          this.cache.delete(mappedKey)
        }
      }
      this.ordinals.delete(evictedId)
      this.sessionKeyById.delete(evictedId)
    }
    pinnedCountGauge?.set(this.cache.pinnedCount())
    return result
  }

  async shutdown(): Promise<void> {
    await this.persistQueue.close()
  }

  // ─── Internals ──────────────────────────────────────────────────────

  /**
   * Turn counter for a session rebuilt from disk. An open turn (processing or
   * awaiting approval) already has its user row stored at the highest turn
   * number, so its reply and cancel rows must reuse that number; only an idle
   * session continues at the next one.
   */
  private resumedTurnCounter(reconstructed: ReconstructResult): number {
    if (reconstructed.conversation.state !== ConversationState.Idle) {
      return Math.max(reconstructed.highestTurnNumber, 1)
    }
    return Math.max(reconstructed.highestTurnNumber + 1, 1)
  }

  private initOrdinalState(sessionId: string): SessionOrdinalState {
    const state: SessionOrdinalState = { nextOrdinal: 0, nextTurnNumber: 1 }
    this.ordinals.set(sessionId, state)
    return state
  }

  /**
   * Synchronize the LRU pin flag with the conversation state. Sessions in
   * `Processing` / `AwaitingApproval` (or carrying a `pending_approval`)
   * are pinned; Idle sessions are unpinned. Idempotent.
   */
  private reconcilePinning(sessionKey: string, conv: Conversation): void {
    if (!this.cache.has(sessionKey)) return
    const shouldPin = conv.state !== 'idle' || conv.pending_approval !== undefined
    if (shouldPin && !this.cache.isPinned(sessionKey)) {
      this.cache.pin(sessionKey)
      pinnedCountGauge?.set(this.cache.pinnedCount())
    } else if (!shouldPin && this.cache.isPinned(sessionKey)) {
      this.cache.unpin(sessionKey)
      pinnedCountGauge?.set(this.cache.pinnedCount())
    }
  }
}
