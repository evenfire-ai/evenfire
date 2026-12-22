import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import type { ApprovalInputPreview } from '@/uiTypes'
import type {
  CatalogSessionItem,
  PendingApprovalLite as RpcPendingApprovalLite,
  SessionLifecycleState,
  SessionMessagesResult,
  SessionTokensLite,
} from '../../../../src/types'

type PendingApprovalLite = RpcPendingApprovalLite & { inputPreview?: ApprovalInputPreview }

/**
 * SessionFSM — pure reducer for the per-chat session lifecycle projection
 * (spec-v2 §4.1). Replaces the ad-hoc `setSessionStateByChatKey` mutations
 * scattered across the god-hook with a single, testable state machine keyed by
 * `chatKey` (`agentRef::chatId`).
 *
 * The reducer is pure: it returns the next state plus a list of *effect
 * descriptors* (notification emission, unread mirror to disk, coordinator
 * release, reconcile scheduling). A thin effects module (the hook) is the only
 * thing that acts on them — the reducer itself performs no I/O.
 *
 * Cardinal rules (each covered by a transition test):
 *  - R1 stale-drop: a `taskId`-bearing stream event whose `taskId` ≠ the chat's
 *    current `activeTaskId` (when one is known) is discarded — a late event from
 *    a superseded task can never mutate the active task's state. Staleness is
 *    keyed on `taskId` alone: the tracker is the single writer per chatKey and
 *    always fires `onTracker*` with the current task's id, so a mismatch means a
 *    superseded/duplicate event. (The former `epoch` guard on these events was
 *    vacuous — no dispatch site ever supplied an epoch — so it was removed.)
 *  - R2 snapshot-never-degrades: a `SERVER_SNAPSHOT` captured before a newer
 *    local `SEND_STARTED` (stale `snapshotEpoch`) is dropped; and an idle/parity
 *    snapshot never downgrades a live in-flight phase (mirrors
 *    `mergeSeededSessionStates`). `epoch` still exists for THIS rule (bumped on
 *    every `SEND_STARTED`, compared against `snapshotEpoch`).
 *  - R3 approval decisions: only `server`/`stream` sources set
 *    `awaiting_approval`; a local `APPROVAL_DECIDED` optimistically moves to
 *    `processing`; a following `APPROVAL_DECISION_FAILED` reverts UNLESS a
 *    later stream/server event already arrived for the task or the requestId no
 *    longer matches (suppression — a decision that reached the server must not
 *    resurrect the gate).
 *  - R4 stream-loss is not terminal: recovery routes through `reconcileChat`,
 *    which flips `syncing` via `RECONCILE_STARTED` and schedules the re-derive.
 *  - R5 teardown: `CHAT_DELETED` removes the entry and emits a
 *    `coordinator_release` effect.
 */

export type SessionPhase = 'idle' | 'sending' | 'processing' | 'awaiting_approval' | 'offline'

export interface SessionFsmState {
  phase: SessionPhase
  activeTaskId?: string
  /** Monotonic per-chatKey; bumped on every `SEND_STARTED`. Drives R1/R2. */
  epoch: number
  pendingApproval?: PendingApprovalLite
  /** True while a reconcile is in flight for this chat (badge). */
  syncing: boolean
  /** Persisted-to-disk badge mirror (GAP-N2). The reducer only flips the flag;
   *  the effect writes it through. */
  unreadTerminal: boolean
  tokens?: SessionTokensLite
  /** Underlying server lifecycle when `phase==='offline'`, so the UI can still
   *  show Running/Awaiting beneath the offline banner. */
  offlineUnderlying?: SessionLifecycleState
  /** R3 bookkeeping — an optimistic local decision awaiting server/stream
   *  confirmation. `superseded` is set once any stream/server event for the task
   *  arrives after the decision. NOT projected to the UI. */
  decision?: {
    requestId: string
    approval?: PendingApprovalLite
    catalogConnect?: CatalogConnect
    superseded: boolean
  }
  /** GAP-N3 dedupe — the last approval for which a notification was emitted.
   *  A missing `requestId` matches any request of the task: the badge already
   *  showed that approval, so its first live descriptor must not notify again.
   *  NOT projected. */
  notified?: { taskId: string; requestId?: string }
  /** 'catalog' when the last phase change came from a session catalog page; such
   *  an entry is a badge the user has not touched here. NOT projected. */
  source?: 'catalog' | 'local'
  /**
   * The connect a catalog page says the entry's approval waits on, for a chat
   * with no local descriptor. Only an OAuth completion for that server reads
   * it (to resume the task); no card, badge or notification does. Kept only
   * while the entry awaits that same task with no local descriptor.
   */
  catalogConnect?: CatalogConnect
}

/** A catalog page's `pendingConnect`, pinned to the task the same page named. */
export interface CatalogConnect {
  mcpServerName: string
  requestId: string
  taskId: string
}

export const initialSessionFsmState: SessionFsmState = {
  phase: 'idle',
  epoch: 0,
  syncing: false,
  unreadTerminal: false,
}

export type SessionFsmEvent =
  /** Local send began (task id not yet known). Bumps the epoch. */
  | { type: 'SEND_STARTED'; taskId?: string }
  /** The POST returned a task id. */
  | { type: 'TASK_CREATED'; taskId: string }
  | { type: 'STREAM_SUSPENDED'; taskId: string; approval: PendingApprovalLite }
  | { type: 'STREAM_RESUMED'; taskId: string }
  | {
      type: 'STREAM_TERMINAL'
      taskId: string
      status: 'completed' | 'failed' | 'cancelled'
      /** When explicitly `false`, a terminal on a non-visible chat marks unread. */
      chatVisible?: boolean
    }
  | {
      type: 'SERVER_SNAPSHOT'
      state: SessionLifecycleState
      activeTaskId?: string
      pendingApproval?: PendingApprovalLite
      tokens?: SessionTokensLite
      /** The epoch captured when the reconcile fetch STARTED (R2). */
      snapshotEpoch?: number
      /**
       * Set only by `settleIdleSnapshot`, when the Host itself answered `idle`.
       * The reconcile also settles as idle a live answer without a task, or one
       * without a state, and those must not lower a catalog badge.
       */
      hostSaidIdle?: boolean
    }
  | { type: 'APPROVAL_DECIDED'; taskId: string; requestId: string; decision: 'approve' | 'deny' }
  | { type: 'APPROVAL_DECISION_FAILED'; taskId: string; requestId: string }
  | { type: 'RECONCILE_STARTED' }
  | { type: 'RECONCILE_FINISHED' }
  | { type: 'WENT_OFFLINE'; underlying?: SessionLifecycleState }
  | { type: 'BACK_ONLINE' }
  | { type: 'CHAT_OPENED' }
  | { type: 'CHAT_DELETED' }
  | { type: 'RESET' }
  /** One session catalog row; `issueSeq`/`issuedAt` are taken when the page was requested. */
  | {
      type: 'CATALOG_SNAPSHOT'
      state: string | null
      activeTaskId?: string
      pendingApproval: boolean
      pendingConnect?: { mcpServerName: string; requestId: string }
      tokens?: SessionTokensLite
      issueSeq: number
      issuedAt: number
    }

export type SessionFsmEffect =
  | { type: 'emit_approval_notification'; taskId: string; requestId: string; displayName: string }
  | { type: 'mark_unread' }
  | { type: 'clear_unread' }
  | { type: 'coordinator_release' }
  | { type: 'schedule_reconcile'; reason: string }

export interface SessionFsmReducerResult {
  /** `null` means the entry is torn down (removed from the store map). */
  state: SessionFsmState | null
  effects: SessionFsmEffect[]
  /** Set for a `CATALOG_SNAPSHOT` that the catalog rules let through. */
  catalogApplied?: boolean
  /** Set when the event was dropped as obsolete (R1, or R2 by epoch). */
  discarded?: boolean
}

/**
 * Per-chat bookkeeping for the session catalog, kept by the store next to the
 * projected state: changing it must not re-render the badges, and it outlives a
 * `RESET` (a held or revoked Host) so a page the outbox has not caught up with
 * still cannot revive what this device just saw. Removed with the chat
 * (`CHAT_DELETED`) and by `store.reset()` (a new authority scope). After a scope
 * reset the sequence floor refuses pages requested earlier, but a page requested
 * later is not held back by the grace, so within the outbox lag it can still
 * show an approval this device decided before the scope changed.
 */
export interface SessionFsmCatalogClock {
  /** Wall clock of the last event other than `CATALOG_SNAPSHOT`, or null. */
  lastLocalEventAt: number | null
  /** `issueSeq` of the last `CATALOG_SNAPSHOT` applied. */
  lastCatalogSeq: number
}

export const initialSessionFsmCatalogClock: SessionFsmCatalogClock = {
  lastLocalEventAt: null,
  lastCatalogSeq: 0,
}

function mapServerStateToPhase(state: SessionLifecycleState): SessionPhase {
  switch (state) {
    case 'processing':
      return 'processing'
    case 'awaiting_approval':
      return 'awaiting_approval'
    default:
      return 'idle'
  }
}

function mapPhaseToServerState(phase: SessionPhase): SessionLifecycleState {
  switch (phase) {
    case 'processing':
    case 'sending':
      return 'processing'
    case 'awaiting_approval':
      return 'awaiting_approval'
    default:
      return 'idle'
  }
}

/**
 * R1: a taskId-bearing stream event for a task that is NOT the chat's current
 * `activeTaskId` cannot mutate the active task's projection, so it is dropped.
 * Guarded on a KNOWN active task: when `activeTaskId` is undefined (no live task
 * recorded yet — e.g. a badge freshly seeding before its `activeTaskId` lands) a
 * live event is processed rather than dropped, so only a genuine cross-task
 * mismatch is ever discarded. A matching taskId is never stale (a live task's own
 * SSE may lag after a reconnect). Staleness is keyed on taskId alone — the tracker
 * (single writer per chatKey) always fires `onTracker*` with the current task's
 * id, so a mismatch is a superseded/duplicate event.
 */
function isStale(state: SessionFsmState, taskId: string | undefined): boolean {
  if (!taskId || !state.activeTaskId) return false
  return taskId !== state.activeTaskId
}

/** Mark a pending optimistic decision as superseded by a real stream/server event. */
function markDecisionSuperseded(
  decision: SessionFsmState['decision']
): SessionFsmState['decision'] {
  if (!decision) return undefined
  return { ...decision, superseded: true }
}

/**
 * A catalog page lags behind what this device saw while the outbox catches up.
 * It replaces the phase (also downwards, unlike `SERVER_SNAPSHOT`) only when it
 * is newer than the last page applied and no local event falls within that lag.
 * One exception: a page that shows the task of the card this device holds as
 * live without an approval does not drop the card; it asks for a read of the
 * live session, whose `SERVER_SNAPSHOT` decides.
 */
function reduceCatalogSnapshot(
  state: SessionFsmState,
  event: Extract<SessionFsmEvent, { type: 'CATALOG_SNAPSHOT' }>,
  clock: SessionFsmCatalogClock
): SessionFsmReducerResult {
  if (event.issueSeq <= clock.lastCatalogSeq) return { state, effects: [] }
  if (
    clock.lastLocalEventAt !== null &&
    event.issuedAt - clock.lastLocalEventAt < CATALOG_LAG_GRACE_MS
  ) {
    return { state, effects: [] }
  }
  // A live approval of the same task keeps its descriptor and its dedupe: a
  // page without a request id cannot tell which request is pending. A page whose
  // connect names another request than the local descriptor can: it passed the
  // grace, so it is newer than every local event, and the local one is stale.
  const sameTaskApproval =
    event.pendingApproval &&
    state.phase === 'awaiting_approval' &&
    event.activeTaskId !== undefined &&
    event.activeTaskId === state.activeTaskId
  const staleLocalDescriptor =
    state.pendingApproval !== undefined &&
    event.pendingConnect !== undefined &&
    event.pendingConnect.requestId !== state.pendingApproval.requestId
  if (sameTaskApproval && !staleLocalDescriptor) {
    // Without a local descriptor the task may have moved to another request
    // between two pages, so the page's connect replaces the previous one.
    const next = state.pendingApproval
      ? state
      : normalizeCatalogConnect({
          ...state,
          catalogConnect: catalogConnectOf(event),
        })
    return {
      state: sameVisibleState(state, next) ? state : next,
      effects: [],
      catalogApplied: true,
    }
  }
  // The catalog lists a session's stored state, and a helper's card is never
  // stored: its task stays `processing` there while the Host still holds the
  // card. So a page that shows the card's task live without an approval cannot
  // tell an open card from a decided or expired one. The card stays until the
  // live session answers: its snapshot keeps it, replaces it or drops it. The
  // page is not applied, so a later page asks again if no read ran; the read
  // itself is local activity, which holds the next pages for the grace.
  if (
    !event.pendingApproval &&
    state.phase === 'awaiting_approval' &&
    state.pendingApproval !== undefined &&
    event.activeTaskId !== undefined &&
    event.activeTaskId === state.activeTaskId &&
    mapServerStateToPhase(event.state as SessionLifecycleState) !== 'idle'
  ) {
    return {
      state,
      effects: [{ type: 'schedule_reconcile', reason: 'catalog_card_unlisted' }],
    }
  }
  // A badge-armed dedupe belongs to one task: another task's page drops it.
  const keptNotified =
    isBadgeDedupe(state.notified) && state.notified?.taskId !== event.activeTaskId
      ? undefined
      : state.notified
  const next: SessionFsmState = {
    ...state,
    phase: event.pendingApproval
      ? 'awaiting_approval'
      : mapServerStateToPhase(event.state as SessionLifecycleState),
    activeTaskId: event.activeTaskId,
    // The page carries no descriptor; the card's detail arrives when the chat opens.
    pendingApproval: undefined,
    tokens: event.tokens ?? state.tokens,
    offlineUnderlying: undefined,
    decision: markDecisionSuperseded(state.decision),
    notified: keptNotified,
    source: 'catalog',
    catalogConnect: event.pendingApproval ? catalogConnectOf(event) : undefined,
  }
  // The dedupe is keyed by task: a page without one arms nothing, so the first
  // live descriptor of that approval notifies once more.
  if (event.pendingApproval && event.activeTaskId !== undefined && !state.pendingApproval) {
    next.notified = { taskId: event.activeTaskId }
  }
  const settled = normalizeCatalogConnect(expireBadgeDedupe(next))
  // The same page again changes nothing: keep the entry, so no badge re-renders.
  return {
    state: sameVisibleState(state, settled) ? state : settled,
    effects: [],
    catalogApplied: true,
  }
}

/** A dedupe armed by a catalog badge: it names the task but not the request. */
function isBadgeDedupe(notified: SessionFsmState['notified']): boolean {
  return notified !== undefined && notified.requestId === undefined
}

/** The phase beneath `offline`, which going offline and back does not change. */
function underlyingPhase(state: SessionFsmState): SessionPhase {
  return state.phase === 'offline'
    ? mapServerStateToPhase(state.offlineUnderlying ?? 'idle')
    : state.phase
}

/**
 * A badge-armed dedupe only stands for the approval the badge showed: once the
 * entry leaves `awaiting_approval`, that approval was resolved somewhere, and
 * the next one of the same task must notify.
 */
function expireBadgeDedupe(next: SessionFsmState): SessionFsmState {
  if (!isBadgeDedupe(next.notified)) return next
  if (underlyingPhase(next) === 'awaiting_approval') return next
  return { ...next, notified: undefined }
}

function catalogConnectOf(
  event: Extract<SessionFsmEvent, { type: 'CATALOG_SNAPSHOT' }>
): CatalogConnect | undefined {
  if (!event.pendingConnect || event.activeTaskId === undefined) return undefined
  return {
    mcpServerName: event.pendingConnect.mcpServerName,
    requestId: event.pendingConnect.requestId,
    taskId: event.activeTaskId,
  }
}

/**
 * A catalog connect only stands for the approval the page saw: an entry that
 * left `awaiting_approval` (beneath `offline`), got a local descriptor, or
 * moved to another task drops it, so a completion never resumes a request of
 * another task or one already decided here.
 */
function normalizeCatalogConnect(next: SessionFsmState): SessionFsmState {
  const connect = next.catalogConnect
  if (!connect) return next
  if (
    underlyingPhase(next) === 'awaiting_approval' &&
    next.pendingApproval === undefined &&
    connect.taskId === next.activeTaskId
  ) {
    return next
  }
  return { ...next, catalogConnect: undefined }
}

function sameCatalogConnect(a?: CatalogConnect, b?: CatalogConnect): boolean {
  return (
    a?.mcpServerName === b?.mcpServerName &&
    a?.requestId === b?.requestId &&
    a?.taskId === b?.taskId
  )
}

function sameVisibleState(a: SessionFsmState, b: SessionFsmState): boolean {
  return (
    sameCatalogConnect(a.catalogConnect, b.catalogConnect) &&
    a.phase === b.phase &&
    a.activeTaskId === b.activeTaskId &&
    a.pendingApproval === b.pendingApproval &&
    a.tokens === b.tokens &&
    a.offlineUnderlying === b.offlineUnderlying &&
    a.source === b.source &&
    a.notified?.taskId === b.notified?.taskId &&
    a.notified?.requestId === b.notified?.requestId &&
    a.decision?.requestId === b.decision?.requestId &&
    a.decision?.superseded === b.decision?.superseded
  )
}

/** Events that prove this device is following the chat itself (not a catalog page). */
const LOCAL_LIFE_EVENTS: ReadonlySet<SessionFsmEvent['type']> = new Set([
  'SEND_STARTED',
  'TASK_CREATED',
  'STREAM_SUSPENDED',
  'STREAM_RESUMED',
  'STREAM_TERMINAL',
  'SERVER_SNAPSHOT',
  'APPROVAL_DECIDED',
  'APPROVAL_DECISION_FAILED',
])

export function sessionFsmReducer(
  state: SessionFsmState,
  event: SessionFsmEvent,
  clock: SessionFsmCatalogClock = initialSessionFsmCatalogClock
): SessionFsmReducerResult {
  if (event.type === 'CATALOG_SNAPSHOT') return reduceCatalogSnapshot(state, event, clock)
  const result = reduceLocalEvent(state, event)
  if (result.discarded || result.state === null) return result
  let next = normalizeCatalogConnect(expireBadgeDedupe(result.state))
  if (LOCAL_LIFE_EVENTS.has(event.type) && next.source === 'catalog') {
    next = { ...next, source: 'local' }
  }
  return next === result.state ? result : { ...result, state: next }
}

function reduceLocalEvent(
  state: SessionFsmState,
  event: Exclude<SessionFsmEvent, { type: 'CATALOG_SNAPSHOT' }>
): SessionFsmReducerResult {
  switch (event.type) {
    case 'SEND_STARTED':
      return {
        state: {
          ...state,
          phase: 'sending',
          // Bumps the R2 epoch (compared against SERVER_SNAPSHOT's snapshotEpoch).
          epoch: state.epoch + 1,
          // Adopt the new task id (the POST already returned it in prod): R1 then
          // drops a late terminal for the PREVIOUS task, since its taskId no longer
          // matches this `activeTaskId`, instead of downgrading this fresh send.
          activeTaskId: event.taskId,
          pendingApproval: undefined,
          syncing: false,
          offlineUnderlying: undefined,
          decision: undefined,
          notified: undefined,
        },
        effects: [],
      }

    case 'TASK_CREATED':
      return {
        state: {
          ...state,
          phase: 'processing',
          activeTaskId: event.taskId,
          pendingApproval: undefined,
          syncing: false,
        },
        effects: [],
      }

    case 'STREAM_SUSPENDED': {
      if (isStale(state, event.taskId)) return { state, effects: [], discarded: true }
      const effects: SessionFsmEffect[] = []
      const alreadyNotified =
        state.notified?.taskId === event.taskId &&
        (state.notified.requestId === undefined ||
          state.notified.requestId === event.approval.requestId)
      const next: SessionFsmState = {
        ...state,
        phase: 'awaiting_approval',
        activeTaskId: event.taskId,
        pendingApproval: event.approval,
        syncing: false,
        offlineUnderlying: undefined,
        decision: markDecisionSuperseded(state.decision),
      }
      // GAP-N3: notify only on a genuine stream-driven transition, deduped by
      // (taskId, requestId). A sticky re-emit or a repeat suspended is swallowed.
      // U5: a `connect_required` suspension is NOT a tool approval — emitting the
      // generic "approve" notification would let its decide-action resume the task
      // WITHOUT a grant (401 → re-suspend loop). The in-chat "Connect <server>"
      // prompt is its surface; the badge still flips to awaiting_approval below,
      // and the connect completion resumes it via the same approval RPC.
      const isConnectRequired = event.approval.reason === 'connect_required'
      if (!alreadyNotified && !isConnectRequired) {
        effects.push({
          type: 'emit_approval_notification',
          taskId: event.taskId,
          requestId: event.approval.requestId,
          displayName: event.approval.displayName,
        })
        next.notified = { taskId: event.taskId, requestId: event.approval.requestId }
      } else if (alreadyNotified && state.notified?.requestId === undefined) {
        // The badge's approval now has its request: a second one of the task notifies.
        next.notified = { taskId: event.taskId, requestId: event.approval.requestId }
      }
      return { state: next, effects }
    }

    case 'STREAM_RESUMED': {
      if (isStale(state, event.taskId)) return { state, effects: [], discarded: true }
      return {
        state: {
          ...state,
          phase: 'processing',
          activeTaskId: event.taskId,
          pendingApproval: undefined,
          syncing: false,
          decision: markDecisionSuperseded(state.decision),
        },
        effects: [],
      }
    }

    case 'STREAM_TERMINAL': {
      if (isStale(state, event.taskId)) return { state, effects: [], discarded: true }
      const effects: SessionFsmEffect[] = []
      const next: SessionFsmState = {
        ...state,
        phase: 'idle',
        activeTaskId: undefined,
        pendingApproval: undefined,
        syncing: false,
        offlineUnderlying: undefined,
        decision: undefined,
        notified: undefined,
      }
      if (event.status !== 'cancelled' && event.chatVisible === false) {
        if (!state.unreadTerminal) effects.push({ type: 'mark_unread' })
        next.unreadTerminal = true
      }
      return { state: next, effects }
    }

    case 'SERVER_SNAPSHOT': {
      // R2: a snapshot captured before a newer local send must not win.
      if (event.snapshotEpoch != null && event.snapshotEpoch < state.epoch) {
        return {
          state: state.syncing ? { ...state, syncing: false } : state,
          effects: [],
          discarded: true,
        }
      }
      const snapLive = event.state === 'processing' || event.state === 'awaiting_approval'
      const liveInFlight =
        state.phase === 'processing' ||
        state.phase === 'sending' ||
        state.phase === 'awaiting_approval'
      if (liveInFlight && !snapLive) {
        // A catalog badge was never live on this device: only the catalog, which
        // lags on purpose, raised it. A read of the Host that started after the
        // page and before any send outranks it, also downwards. Any other answer
        // is dropped without handing the entry to `local`, so a resume does not
        // wake its Host for it. The reconcile still seals the clock, so only a
        // page issued past the outbox grace corrects it.
        if (state.source === 'catalog') {
          if (event.snapshotEpoch !== state.epoch || event.hostSaidIdle !== true) {
            return {
              state: state.syncing ? { ...state, syncing: false } : state,
              effects: [],
              discarded: true,
            }
          }
        } else {
          // Parity with mergeSeededSessionStates: an idle/parity snapshot never
          // downgrades a live in-flight phase (the snapshot may predate the send).
          return { state: state.syncing ? { ...state, syncing: false } : state, effects: [] }
        }
      }
      const next: SessionFsmState = {
        ...state,
        phase: mapServerStateToPhase(event.state),
        activeTaskId: event.activeTaskId,
        pendingApproval: event.state === 'awaiting_approval' ? event.pendingApproval : undefined,
        tokens: event.tokens ?? state.tokens,
        syncing: false,
        offlineUnderlying: undefined,
        decision: markDecisionSuperseded(state.decision),
      }
      // A snapshot pendingApproval seeds the badge and pre-arms dedupe so a later
      // live STREAM_SUSPENDED for the same request does NOT re-notify — but the
      // snapshot itself never emits a notification.
      if (event.state === 'awaiting_approval' && event.pendingApproval && event.activeTaskId) {
        next.notified = { taskId: event.activeTaskId, requestId: event.pendingApproval.requestId }
      }
      return { state: next, effects: [] }
    }

    case 'APPROVAL_DECIDED': {
      // R3: optimistic move to processing (badge flips immediately, no live
      // stream required). Reconcile confirms convergence.
      return {
        state: {
          ...state,
          phase: 'processing',
          activeTaskId: event.taskId,
          pendingApproval: undefined,
          decision: {
            requestId: event.requestId,
            approval: state.pendingApproval,
            catalogConnect: state.catalogConnect,
            superseded: false,
          },
        },
        effects: [{ type: 'schedule_reconcile', reason: 'approval_decided' }],
      }
    }

    case 'APPROVAL_DECISION_FAILED': {
      // 5(b): reconcile ALWAYS — convergence can't depend on a live stream.
      const reconcile: SessionFsmEffect = {
        type: 'schedule_reconcile',
        reason: 'approval_decision_failed',
      }
      const d = state.decision
      if (!d || d.requestId !== event.requestId) {
        // The requestId no longer matches (a newer approval took over) → suppress.
        return { state, effects: [reconcile] }
      }
      if (d.superseded) {
        // A stream/server event already advanced the task → suppress the revert,
        // clear the bookkeeping (an approve that reached the server must not
        // resurrect the gate).
        return { state: { ...state, decision: undefined }, effects: [reconcile] }
      }
      return {
        state: {
          ...state,
          phase: 'awaiting_approval',
          pendingApproval: d.approval,
          catalogConnect: d.catalogConnect,
          decision: undefined,
        },
        effects: [reconcile],
      }
    }

    case 'RECONCILE_STARTED':
      return { state: state.syncing ? state : { ...state, syncing: true }, effects: [] }

    case 'RECONCILE_FINISHED':
      return { state: state.syncing ? { ...state, syncing: false } : state, effects: [] }

    case 'WENT_OFFLINE':
      return {
        state: {
          ...state,
          phase: 'offline',
          syncing: false,
          // A repeated WENT_OFFLINE (reconcileChat re-dispatches it, without
          // `underlying`, on every network error) must NOT degrade the badge: when
          // already offline, `mapPhaseToServerState('offline')` would return 'idle'
          // and clobber a preserved 'processing'/'awaiting_approval'. Keep the
          // existing `offlineUnderlying` in that case; a caller-supplied one wins.
          offlineUnderlying:
            event.underlying ??
            (state.phase === 'offline'
              ? state.offlineUnderlying
              : mapPhaseToServerState(state.phase)),
        },
        effects: [],
      }

    case 'BACK_ONLINE':
      return {
        state: {
          ...state,
          phase: state.offlineUnderlying
            ? mapServerStateToPhase(state.offlineUnderlying)
            : state.phase === 'offline'
              ? 'idle'
              : state.phase,
          offlineUnderlying: undefined,
          syncing: true,
        },
        effects: [{ type: 'schedule_reconcile', reason: 'back_online' }],
      }

    case 'CHAT_OPENED': {
      if (!state.unreadTerminal) return { state, effects: [] }
      return { state: { ...state, unreadTerminal: false }, effects: [{ type: 'clear_unread' }] }
    }

    case 'CHAT_DELETED':
      // R5: teardown emits the coordinator release as an effect.
      return { state: null, effects: [{ type: 'coordinator_release' }] }

    case 'RESET':
      return { state: null, effects: [] }

    default: {
      // Exhaustiveness guard — every event variant is handled above.
      const _exhaustive: never = event
      void _exhaustive
      return { state, effects: [] }
    }
  }
}

/**
 * Public UI projection — the `SessionStateLite` shape the sidebar/header read
 * today. Keeping the projection here lets the god-hook derive
 * `sessionStateByChatKey` from the FSM without changing its public contract.
 */
export interface SessionStateProjection {
  state: SessionLifecycleState
  activeTaskId?: string
  pendingApproval?: PendingApprovalLite
  syncing: boolean
  offlineMode?: boolean
  tokens?: SessionTokensLite
}

export function projectSessionState(fsm: SessionFsmState): SessionStateProjection {
  const underlying =
    fsm.phase === 'offline' ? (fsm.offlineUnderlying ?? 'idle') : mapPhaseToServerState(fsm.phase)
  return {
    state: underlying,
    activeTaskId: fsm.activeTaskId,
    pendingApproval: fsm.phase === 'awaiting_approval' ? fsm.pendingApproval : undefined,
    syncing: fsm.syncing,
    ...(fsm.phase === 'offline' ? { offlineMode: true } : {}),
    ...(fsm.tokens ? { tokens: fsm.tokens } : {}),
  }
}

/**
 * Minimal external store (spec §8-P1: reducer + `useSyncExternalStore`, no new
 * libs). Holds the per-chatKey map, applies the reducer, and returns the effects
 * to the caller (the effects module) to run. `getSnapshot` returns a stable map
 * reference so React only re-renders on an actual change.
 */
export interface SessionFsmStore {
  dispatch(chatKey: string, event: SessionFsmEvent): SessionFsmEffect[]
  getState(chatKey: string): SessionFsmState | undefined
  getSnapshot(): Record<string, SessionFsmState>
  subscribe(listener: () => void): () => void
  /** The chat's catalog bookkeeping (see `SessionFsmCatalogClock`). */
  getCatalogClock(chatKey: string): SessionFsmCatalogClock
  /**
   * Refuses every catalog page issued at or below `issueSeq`: an authority scope
   * change must not let a page requested in the previous scope land in the new one.
   */
  raiseCatalogSequenceFloor(issueSeq: number): void
  /**
   * Drops every entry and its bookkeeping (a new authority scope) and raises the
   * catalog floor to the last sequence issued.
   */
  reset(): void
}

/**
 * The `SERVER_SNAPSHOT` the reconcile's idle branch dispatches. That branch
 * settles every answer that is not live with a task, so the mark records
 * whether the Host itself said `idle`.
 */
export function settleIdleSnapshot(
  resp: Pick<SessionMessagesResult, 'state' | 'tokens'>,
  snapshotEpoch: number
): Extract<SessionFsmEvent, { type: 'SERVER_SNAPSHOT' }> {
  return {
    type: 'SERVER_SNAPSHOT',
    state: 'idle',
    tokens: resp.tokens,
    snapshotEpoch,
    hostSaidIdle: resp.state === 'idle',
  }
}

/**
 * Seed the badges of one published catalog page. Unlike a `SERVER_SNAPSHOT`,
 * a catalog row may lower a phase, so it only lands on an entry this device has
 * left alone for the outbox grace (see `reduceCatalogSnapshot`).
 *
 * Pass only rows a feed published, after its tombstone mask: deleting a chat
 * drops its bookkeeping, so a lagging page that still lists it would otherwise
 * recreate its entry.
 *
 * A row can ask for a read of the live session (`schedule_reconcile`, see
 * `reduceCatalogSnapshot`); `runEffects` carries such effects to the effects
 * runner. Without it they are dropped, and the row stays unapplied.
 */
export function seedCatalogSnapshots(
  fsm: SessionFsmStore,
  items: readonly CatalogSessionItem[],
  page: { issueSeq: number; issuedAt: number },
  runEffects?: (chatKey: string, effects: SessionFsmEffect[]) => void
): void {
  for (const item of items) {
    const chatKey = makeTaskKey(item.agent, item.chatId)
    const effects = fsm.dispatch(chatKey, {
      type: 'CATALOG_SNAPSHOT',
      state: item.state,
      activeTaskId: item.activeTaskId,
      pendingApproval: item.pendingApproval,
      ...(item.pendingConnect ? { pendingConnect: item.pendingConnect } : {}),
      issueSeq: page.issueSeq,
      issuedAt: page.issuedAt,
    })
    if (effects.length > 0) runEffects?.(chatKey, effects)
  }
}

export interface SessionFsmStoreOptions {
  /** Wall clock for `lastLocalEventAt`. */
  now?: () => number
  /** The last catalog request sequence issued (`currentCatalogSequence`). */
  currentCatalogSequence?: () => number
}

export function createSessionFsmStore(options: SessionFsmStoreOptions = {}): SessionFsmStore {
  const now = options.now ?? Date.now
  const currentCatalogSequence = options.currentCatalogSequence ?? (() => 0)
  let map: Record<string, SessionFsmState> = {}
  const clocks = new Map<string, SessionFsmCatalogClock>()
  // Pages requested at or below this sequence belong to an earlier authority scope.
  let catalogSequenceFloor = 0
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of listeners) listener()
  }

  return {
    dispatch(chatKey, event) {
      const known = chatKey in map
      const prev = map[chatKey] ?? initialSessionFsmState
      const clock = clocks.get(chatKey) ?? initialSessionFsmCatalogClock
      const { state, effects, catalogApplied, discarded } = sessionFsmReducer(prev, event, {
        ...clock,
        lastCatalogSeq: Math.max(clock.lastCatalogSeq, catalogSequenceFloor),
      })
      if (event.type === 'CHAT_DELETED') {
        clocks.delete(chatKey)
      } else if (event.type === 'CATALOG_SNAPSHOT') {
        if (catalogApplied) clocks.set(chatKey, { ...clock, lastCatalogSeq: event.issueSeq })
      } else if (event.type !== 'RESET' && !discarded) {
        // A reset or a deletion does not show this device anything newer than the
        // catalog, and an obsolete event shows nothing at all.
        clocks.set(chatKey, { ...clock, lastLocalEventAt: now() })
      }
      if (state === null) {
        if (known) {
          const { [chatKey]: _removed, ...rest } = map
          map = rest
          notify()
        }
        return effects
      }
      // An idle catalog row for a chat with no state projects the same as no entry.
      if (
        !known &&
        event.type === 'CATALOG_SNAPSHOT' &&
        state.phase === 'idle' &&
        !state.notified
      ) {
        return effects
      }
      if (state !== prev) {
        map = { ...map, [chatKey]: state }
        notify()
      }
      return effects
    },
    getState(chatKey) {
      return map[chatKey]
    },
    getSnapshot() {
      return map
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getCatalogClock(chatKey) {
      return clocks.get(chatKey) ?? initialSessionFsmCatalogClock
    },
    raiseCatalogSequenceFloor(issueSeq) {
      catalogSequenceFloor = Math.max(catalogSequenceFloor, issueSeq)
    },
    reset() {
      clocks.clear()
      catalogSequenceFloor = Math.max(catalogSequenceFloor, currentCatalogSequence())
      if (Object.keys(map).length === 0) return
      map = {}
      notify()
    },
  }
}
