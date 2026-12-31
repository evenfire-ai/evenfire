import { parseTaskKey } from '@contexts/AgentTaskTrackerContext'
import { isSessionUnconfirmed } from '@lib/gfsGrantErrors'
import { hostApprovalModeEpoch } from '@lib/hostApprovalModeStore'
import {
  type HostWakePhase,
  type HostWakeStore,
  PROBE_TIMEOUT_MS,
  type RequestWakeOutcome,
  type WakeReason,
} from '@lib/hostWakeStore'
import type { SessionMessagesQuery, SessionMessagesResult } from '../../../../src/types'
import type { SessionFsmStore } from './sessionFsm'

/**
 * `reconcileChat` — the single gate to `loadSessionMessages` (+ `getTaskResult`)
 * for every recovery path (spec-v2 §4.3). It is single-flight per chatKey (a
 * second invocation while one runs coalesces onto the same promise) and routes
 * the server truth through the four precedence branches, dispatching
 * `SERVER_SNAPSHOT`/`RECONCILE_*` to the FSM. The side-effectful branch bodies
 * (attach a live stream, materialize/persist idle turns + durable result, hide
 * protected data after an authorization rejection) are injected.
 *
 * Telemetry (§4.8): one `stream_recovery` emission per `RECONCILE_FINISHED`,
 * carrying `{reason, outcome}` and preserving the existing outcome names
 * (`reconcile_rejoined`, `rejoin_capped_offline`, `reconcile_replaced`,
 * `recovered_from_task_result`, `fell_through_to_resend`) plus `revoked`,
 * `stale_drop`, `offline`, and `error`.
 */

/** Precedence-branch outcomes (stable telemetry names + Fase-3 additions). */
export type ReconcileOutcome =
  | 'reconcile_rejoined'
  | 'rejoin_capped_offline'
  | 'reconcile_replaced'
  | 'recovered_from_task_result'
  /** Durable per-task result recovered but it was an ERROR (budget deny etc.) —
   *  distinct from a durable reply so the loud caller paints the stepper red, not
   *  green (§4.8 new outcome name). */
  | 'recovered_error'
  | 'fell_through_to_resend'
  | 'stale_drop'
  | 'revoked'
  | 'authority_unverified'
  | 'offline'
  | 'error'
  | 'noop'
  /** Wake-aware runs only: the host is asleep and a wake is pending. */
  | 'waking'
  /** Wake-aware runs only: the pending wake ran past its deadline. */
  | 'failed'

/**
 * The host-wake side of a wake-aware reconcile. Optional so a deployment (or
 * test) without the wake store keeps the plain offline behaviour.
 */
export interface ReconcileWakeDeps {
  hostWakePhase: (agentRef: string) => HostWakePhase
  requestWake: (
    agentRef: string,
    options: { fresh: boolean; reason: WakeReason }
  ) => Promise<RequestWakeOutcome>
  scopeGeneration: () => number
  /**
   * Wake-free status probe. Resolves `true` on a 200 (already recorded as a
   * proof of life), `false` on any other answer or the probe timeout.
   */
  probeHostAlive: (agentRef: string) => Promise<boolean>
  /**
   * Spends the opening's single availability wake. `false` when that opening
   * already spent it and no settled reconcile or Retry restored it since.
   */
  spendAvailabilityWake: (opening: symbol) => boolean
}

/**
 * The wake deps over a (possibly replaced) store. `spentOpenings` is the V20
 * record the opening's owner also clears when it gives the wake back.
 */
export function createReconcileWakeDeps(options: {
  store: () => HostWakeStore | undefined
  getHostStatus: (agentRef: string, options: { timeoutMs: number }) => Promise<unknown>
  spentOpenings: Set<symbol>
}): ReconcileWakeDeps {
  const { store, getHostStatus, spentOpenings } = options
  return {
    hostWakePhase: agentRef => store()?.hostWakePhase(agentRef) ?? 'idle',
    requestWake: async (agentRef, wakeOptions) =>
      store()?.requestWake(agentRef, wakeOptions) ?? { result: 'held' },
    scopeGeneration: () => store()?.scopeGeneration() ?? -1,
    probeHostAlive: async agentRef => {
      const current = store()
      if (!current) return false
      const scope = current.scopeGeneration()
      try {
        await getHostStatus(agentRef, { timeoutMs: PROBE_TIMEOUT_MS })
      } catch {
        return false
      }
      current.noteHostAlive(agentRef, scope)
      return true
    },
    spendAvailabilityWake: opening => {
      if (spentOpenings.has(opening)) return false
      spentOpenings.add(opening)
      return true
    },
  }
}

export interface ReconcileChatDeps {
  fsm: SessionFsmStore
  /** Fetch the durable server session state (turns + recovery fields). */
  loadSessionMessages: (
    agentRef: string,
    chatId: string,
    query?: SessionMessagesQuery,
    stillRelevant?: () => boolean
  ) => Promise<SessionMessagesResult | undefined>
  /**
   * Server reports a live (`processing`/`awaiting_approval`) task: seed the
   * snapshot and attach a stream via the coordinator. Returns the outcome
   * (`reconcile_rejoined` on a real attach, `rejoin_capped_offline` when the
   * re-rejoin budget was exhausted). Owns its FSM dispatches (SERVER_SNAPSHOT,
   * WENT_OFFLINE on cap).
   */
  attachLiveTask: (
    chatKey: string,
    resp: SessionMessagesResult,
    snapshotEpoch: number,
    /**
     * The approval-mode store's write sequence taken before the fetch started.
     * The branch notes the response's approval snapshot with it, so a mode
     * write that completed while the read was in flight keeps its label.
     */
    approvalReadEpoch: number,
    /**
     * The gate's live relevance predicate (generation + per-call `isRelevant`).
     * The branch is async — it yields on the hydration await before re-opening a
     * live stream — so it MUST re-check this after the await and bail before any
     * `attach`/dispatch, or a `reset()` (logout / team-switch) mid-await would
     * resurrect a stream in a torn-down session (R-F13 / spec §4.5-3).
     */
    stillRelevant: () => boolean
  ) => Promise<ReconcileOutcome>
  /**
   * Server reports `idle`: seed the snapshot, merge turns (replace-never-append),
   * and — when `taskIdHint` has no covering turn — fall back to the durable
   * `getTaskResult` and persist it locally (GAP-H1). Owns its FSM/persistence.
   */
  settleIdle: (
    chatKey: string,
    resp: SessionMessagesResult,
    snapshotEpoch: number,
    taskIdHint: string | undefined,
    /** Same post-await teardown guard as `attachLiveTask` (see there). */
    stillRelevant: () => boolean
  ) => Promise<ReconcileOutcome>
  /** Hide protected data after an explicit authorization rejection. */
  revokeAccess: (chatKey: string) => void
  holdAccess: (chatKey: string) => void
  isNetworkError: (err: unknown) => boolean
  /**
   * A `host_waking:`/`host_draining:` projection carries no HTTP status, so
   * `isNetworkError` does not see it.
   */
  isHostAvailabilityError?: (err: unknown) => boolean
  isHttp404: (err: unknown) => boolean
  isAuthorizationError: (err: unknown) => boolean
  isConfirmedHostAccessRevoked: (err: unknown) => boolean
  telemetry: (event: string, data: Record<string, unknown>) => void
  /** Guard: `false` aborts the reconcile mid-flight (chat switched away). */
  isStillRelevant?: (chatKey: string) => boolean
  networkRetryAttempts?: number
  networkRetryBackoffMs?: readonly number[]
  wake?: ReconcileWakeDeps
}

export interface ReconcileChatArgs {
  reason: string
  /** The task this reconcile is settling — drives the idle durable fallback. */
  taskIdHint?: string
  /** Bounded page or delta request used by the authoritative transcript fetch. */
  messagesQuery?: SessionMessagesQuery
  /**
   * Per-call relevance guard (in addition to the dep-level `isStillRelevant` and
   * the `reset()` generation). A `switchToChat`-initiated reconcile passes the
   * "chat still active" predicate here so a fast A→B→A switch aborts THIS run
   * mid-fetch — WITHOUT imposing an active-chat requirement on background
   * reconciles (system:resume / bell approval on a non-visible chat), which omit
   * it and stay always-relevant. Replaces the Phase-2 AbortController.
   */
  isRelevant?: () => boolean
  /**
   * The caller opened (or retries) this chat and owns its wake: availability
   * errors are not retried in-run (rpc-proxy already held the read), a pending
   * wake yields `waking`/`failed`, and an idle host gets one availability wake
   * per `opening`. Only the first caller of a run decides its mode.
   */
  wakeAware?: boolean
  /** The opening's token (the chat switch request). Required with `wakeAware`. */
  opening?: symbol
}

export interface ReconcileResult {
  /** Projected for this caller: a non-wake-aware caller sees `waking`/`failed` as `offline`. */
  outcome: ReconcileOutcome
  /** This caller coalesced onto a run another caller started. */
  joined: boolean
  /** The run is wake-aware and belongs to this caller's opening. */
  sameOpening: boolean
  /**
   * The run handed a host answer to `settleIdle`/`attachLiveTask` and did not
   * end in `stale_drop`, whatever outcome name that produced.
   */
  settled: boolean
}

export interface ReconcileChat {
  /**
   * Resolves to the precedence-branch `ReconcileOutcome` so a loud caller (the
   * stream-loss terminal in `onTrackerTerminal`) can decide the follow-up UX —
   * the Resend banner on `fell_through_to_resend`/`error`, the progress/activity
   * repaint + FSM terminal on a settle outcome, or nothing on a rejoin (§4.3 /
   * spec-v2 Paso 2). A coalesced concurrent trigger resolves to the in-flight
   * run's outcome (single-flight); silent callers (switchToChat) just ignore it.
   */
  (chatKey: string, args: ReconcileChatArgs): Promise<ReconcileOutcome>
  /** Same gate, with the per-caller facts a wake-aware caller chains on. */
  detailed: (chatKey: string, args: ReconcileChatArgs) => Promise<ReconcileResult>
  /** Whether a reconcile is currently in flight for the chat (single-flight). */
  isInFlight: (chatKey: string) => boolean
  /**
   * The chats whose last read ended because main could not confirm the session,
   * each one handed over once.
   */
  takeAwaitingSession: () => string[]
  /** Invalidate and detach the current run for one chat while leaving others alone. */
  supersede: (chatKey: string) => void
  /**
   * Abort every in-flight reconcile (logout / team-switch / renderer teardown):
   * bumps a generation so any run past its next relevance check bails BEFORE its
   * side-effectful branch, and drops the coalescing map. Without this a reconcile
   * mid-backoff could resurrect a just-cleared tracker/FSM entry after
   * `releaseAll()`/`fsm.reset()` (security review, defense-in-depth).
   */
  reset: () => void
}

const DEFAULT_RETRY_ATTEMPTS = 3
const DEFAULT_RETRY_BACKOFF_MS = [200, 400, 600] as const

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface RunResult {
  outcome: ReconcileOutcome
  settled: boolean
}

interface InFlightRun {
  promise: Promise<RunResult>
  wakeAware: boolean
  opening: symbol | undefined
}

export function createReconcileChat(deps: ReconcileChatDeps): ReconcileChat {
  const inFlight = new Map<string, InFlightRun>()
  // The best `taskIdHint` seen for the in-flight run per chatKey. A coalesced
  // second caller (single-flight below) would otherwise silently drop its hint,
  // so a hint-less run started first could skip the idle durable `getTaskResult`
  // fallback (GAP-H1) that a later, hint-bearing caller needed. The run reads this
  // at `settleIdle` time, so a hint that arrives before the fetch resolves is
  // still honoured (M6).
  const inFlightHint = new Map<string, string | undefined>()
  const chatGenerations = new Map<string, number>()
  const awaitingSession = new Set<string>()
  const attempts = deps.networkRetryAttempts ?? DEFAULT_RETRY_ATTEMPTS
  const backoff = deps.networkRetryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
  const isHostAvailabilityError = deps.isHostAvailabilityError ?? (() => false)
  // Bumped by `reset()`; a run started under an older generation is no longer
  // relevant (its session/team was torn down).
  let generation = 0

  const isAvailabilityError = (err: unknown) =>
    deps.isNetworkError(err) || isHostAvailabilityError(err)

  async function fetchWithRetry(
    agentRef: string,
    chatId: string,
    stillRelevant: () => boolean,
    wakeAware: boolean,
    query?: SessionMessagesQuery
  ): Promise<SessionMessagesResult | undefined> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (!stillRelevant()) return undefined
      try {
        return await deps.loadSessionMessages(agentRef, chatId, query, stillRelevant)
      } catch (err) {
        // Chat selection may change while this request is pending, but an
        // explicit Host authorization denial still applies to the active scope.
        // The outer catch checks the principal/team generation before revoking.
        if (deps.isAuthorizationError(err)) throw err
        if (!stillRelevant()) return undefined
        // A background recovery (not wake-aware) retries transport and
        // host-availability failures with backoff, so it rides out a cold host
        // (3 holds of up to 48s). A wake-aware run retries nothing in-run, not
        // even a network error: it classifies the failure at once, asks its
        // opening's availability wake when the host reads idle, and its caller
        // schedules the retry (V15) while the banner covers the wait.
        // An unconfirmed session is not about the host: main has just asked for
        // another token, and the next read takes it.
        const retryNow = isSessionUnconfirmed(err) || (!wakeAware && isAvailabilityError(err))
        if (!retryNow || attempt === attempts - 1) throw err
      }
      if (!stillRelevant()) return undefined
      await delay(backoff[attempt] ?? backoff[backoff.length - 1] ?? 600)
    }
    return undefined
  }

  async function run(
    chatKey: string,
    args: ReconcileChatArgs,
    wakeAware: boolean
  ): Promise<RunResult> {
    const startGeneration = generation
    const startChatGeneration = chatGenerations.get(chatKey) ?? 0
    const { agentRef, chatId } = parseTaskKey(chatKey)
    const wake = wakeAware ? deps.wake : undefined
    // Relevant only while (a) no `reset()` happened since this run began AND (b)
    // the injected chat-level guard still holds.
    const stillRelevant = () =>
      generation === startGeneration &&
      (chatGenerations.get(chatKey) ?? 0) === startChatGeneration &&
      (deps.isStillRelevant?.(chatKey) ?? true) &&
      (args.isRelevant?.() ?? true)
    // R2 anchor: the epoch at the START of the fetch, so a snapshot that a newer
    // local SEND_STARTED superseded is dropped by the reducer.
    const snapshotEpoch = deps.fsm.getState(chatKey)?.epoch ?? 0
    // Same anchor for the approval mode: taken before the fetch, not when the
    // branch runs, so a mode write that completes in between wins (R6-MJ2).
    const approvalReadEpoch = hostApprovalModeEpoch(agentRef, chatId)
    awaitingSession.delete(chatKey)
    deps.fsm.dispatch(chatKey, { type: 'RECONCILE_STARTED' })
    let outcome: ReconcileOutcome = 'noop'
    let settled = false
    const wentOffline = () => deps.fsm.dispatch(chatKey, { type: 'WENT_OFFLINE' })

    const classifyAccess = (err: unknown): ReconcileOutcome | null => {
      // An authority rejection applies to the Host, even if the user switched
      // from chat A to B while A's request was pending. The reset generation is
      // the principal/team boundary; an old scope cannot revoke a new one.
      if (!deps.isAuthorizationError(err) || generation !== startGeneration) return null
      const confirmed = deps.isConfirmedHostAccessRevoked(err)
      if (confirmed) deps.revokeAccess(chatKey)
      else deps.holdAccess(chatKey)
      deps.fsm.dispatch(chatKey, { type: 'RESET' })
      return confirmed ? 'revoked' : 'authority_unverified'
    }

    const logFailure = (err: unknown) => {
      // Log the message only (not the raw error object, which may echo a server
      // response body) — matching the tracker's telemetry style.
      console.error('[reconcileChat] failed', {
        chatKey,
        reason: args.reason,
        message: errMessage(err),
      })
    }

    const settle = async (resp: SessionMessagesResult): Promise<ReconcileOutcome> => {
      if (!stillRelevant()) return 'stale_drop'
      const serverLive =
        (resp.state === 'processing' || resp.state === 'awaiting_approval') && !!resp.activeTaskId
      const settledOutcome = serverLive
        ? await deps.attachLiveTask(chatKey, resp, snapshotEpoch, approvalReadEpoch, stillRelevant)
        : await deps.settleIdle(
            chatKey,
            resp,
            snapshotEpoch,
            // Prefer a hint a coalesced caller merged in (M6) over this run's own.
            inFlightHint.get(chatKey) ?? args.taskIdHint,
            stillRelevant
          )
      settled = settledOutcome !== 'stale_drop'
      return settledOutcome
    }

    // Every wake-aware exit that leaves the chat without a transcript writes
    // `offline`, so the active chat shows the wake banner (pending phase) or
    // the offline indicator with Retry (idle phase), whichever way the phase
    // later returns to idle.
    const offlineWithPhase = (): ReconcileOutcome => {
      wentOffline()
      const phase = wake?.hostWakePhase(agentRef) ?? 'idle'
      return phase === 'waking' ? 'waking' : phase === 'failed' ? 'failed' : 'offline'
    }

    /** The host was not asked, so it is not woken. */
    const offlineUntilSession = (): ReconcileOutcome => {
      awaitingSession.add(chatKey)
      wentOffline()
      return 'offline'
    }

    const wakeBranch = async (err: unknown, w: ReconcileWakeDeps): Promise<ReconcileOutcome> => {
      const scope = w.scopeGeneration()
      const stillOurs = () => w.scopeGeneration() === scope && stillRelevant()
      const phase = w.hostWakePhase(agentRef)
      if (phase !== 'idle') {
        if (phase === 'failed' || !deps.isHttp404(err)) return offlineWithPhase()
        // A 404 while waking may be a chat the host does not have (a local
        // draft). A 200 from the status probe proves the host is up, so the
        // 404 is not about sleep and never prolongs `waking`.
        const alive = await w.probeHostAlive(agentRef)
        if (!stillOurs()) return 'stale_drop'
        if (alive) {
          wentOffline()
          return 'offline'
        }
        return offlineWithPhase()
      }
      if (deps.isHttp404(err)) {
        wentOffline()
        return 'offline'
      }
      const opening = args.opening
      if (!opening || !w.spendAvailabilityWake(opening)) {
        wentOffline()
        return 'offline'
      }
      const answer = await w.requestWake(agentRef, { fresh: true, reason: 'availability' })
      if (!stillOurs()) return 'stale_drop'
      // The hold already governs the entry. Defensive: the only wake-aware
      // caller's relevance (isOpeningActive) already fails on a held host, so
      // its run ends in fetchWithRetry or stillOurs() before reaching here;
      // this covers a caller whose relevance does not include the hold.
      if (answer.result === 'held') return 'noop'
      // Re-read the phase instead of comparing attempts: this very request
      // bumps the attempt, and another opening may have armed the wake meanwhile.
      if (w.hostWakePhase(agentRef) !== 'idle') return offlineWithPhase()
      if (answer.result === 'access-denied') {
        // The original error was about availability; the wake is the only
        // answer the server gave about access, so it is classified as one.
        const access = classifyAccess(answer.error)
        if (access) return access
        wentOffline()
        return 'offline'
      }
      if (answer.discardedBy !== 'alive') {
        wentOffline()
        return 'offline'
      }
      // Another chat of this host proved it alive while the wake was in
      // flight: one more read before giving up on this chat.
      let retried: SessionMessagesResult | undefined
      try {
        retried = await deps.loadSessionMessages(
          agentRef,
          chatId,
          args.messagesQuery,
          stillRelevant
        )
      } catch (retryErr) {
        const access = classifyAccess(retryErr)
        if (access) return access
        if (!stillRelevant()) return 'stale_drop'
        if (isSessionUnconfirmed(retryErr)) return offlineUntilSession()
        if (!deps.isHttp404(retryErr) && !isAvailabilityError(retryErr)) {
          logFailure(retryErr)
          wentOffline()
          return 'error'
        }
        wentOffline()
        return 'offline'
      }
      if (!retried) return 'stale_drop'
      try {
        return await settle(retried)
      } catch (settleErr) {
        // Settling may read the durable task result; a Host denial there is
        // the same authority answer as one on the read itself.
        const access = classifyAccess(settleErr)
        if (access) return access
        logFailure(settleErr)
        return 'error'
      }
    }

    const onFetchError = async (err: unknown): Promise<ReconcileOutcome> => {
      const access = classifyAccess(err)
      if (access) return access
      if (!stillRelevant()) return 'stale_drop'
      if (isSessionUnconfirmed(err)) return offlineUntilSession()
      const unreachable = deps.isHttp404(err) || isAvailabilityError(err)
      if (!wake) {
        if (unreachable) {
          // A transcript 404 is anti-enumeration and can also occur while a Host
          // wakes. It does not prove the session was deleted. Keep the local chat,
          // selection and draft for a later successful reconcile.
          wentOffline()
          return 'offline'
        }
        logFailure(err)
        return 'error'
      }
      if (!unreachable) {
        // The host answered with a failure for this chat (e.g. a 500 while
        // warming up). The wake-aware caller is the active chat, so it gets the
        // offline indicator with Retry instead of a bare transcript.
        logFailure(err)
        wentOffline()
        return 'error'
      }
      return wakeBranch(err, wake)
    }

    try {
      let resp: SessionMessagesResult | undefined
      try {
        resp = await fetchWithRetry(
          agentRef,
          chatId,
          stillRelevant,
          wake !== undefined,
          args.messagesQuery
        )
      } catch (err) {
        outcome = await onFetchError(err)
        return { outcome, settled }
      }
      if (!resp) {
        outcome = 'noop'
        return { outcome, settled }
      }
      if (!stillRelevant()) {
        outcome = 'stale_drop'
        return { outcome, settled }
      }
      try {
        outcome = await settle(resp)
      } catch (err) {
        // A failure persisting what the host answered (IPC, disk) is not about
        // the host: a wake-aware caller does not get the offline indicator, since
        // Retry would only buy a fresh wake.
        if (wake && !deps.isAuthorizationError(err)) {
          logFailure(err)
          outcome = 'error'
        } else {
          outcome = await onFetchError(err)
        }
      }
      return { outcome, settled }
    } finally {
      // RESET already tore the entry down on revocation; re-dispatching FINISHED would
      // resurrect an empty entry, so skip the finalizer in that case.
      if (
        outcome !== 'revoked' &&
        outcome !== 'authority_unverified' &&
        generation === startGeneration &&
        (chatGenerations.get(chatKey) ?? 0) === startChatGeneration
      ) {
        deps.fsm.dispatch(chatKey, { type: 'RECONCILE_FINISHED' })
      }
      deps.telemetry('stream_recovery', { reason: args.reason, outcome })
    }
  }

  // One predicate for both the run's mode and each caller's projection: a
  // caller that could not start a wake-aware run does not see its phases.
  const isWakeAwareCall = (args: ReconcileChatArgs): boolean =>
    args.wakeAware === true && args.opening !== undefined && deps.wake !== undefined

  const projectFor = (
    args: ReconcileChatArgs,
    joined: boolean,
    runEntry: InFlightRun,
    result: RunResult
  ): ReconcileResult => {
    const callerWakeAware = isWakeAwareCall(args)
    const outcome =
      !callerWakeAware && (result.outcome === 'waking' || result.outcome === 'failed')
        ? 'offline'
        : result.outcome
    return {
      outcome,
      joined,
      sameOpening:
        runEntry.wakeAware && args.opening !== undefined && runEntry.opening === args.opening,
      settled: result.settled,
    }
  }

  const detailed = (chatKey: string, args: ReconcileChatArgs): Promise<ReconcileResult> => {
    // Single-flight: coalesce a concurrent trigger onto the running promise. The
    // run keeps its first caller's relevance, opening and mode.
    const existing = inFlight.get(chatKey)
    if (existing) {
      // Adopt a taskIdHint the in-flight run lacks so its idle durable fallback
      // (GAP-H1) still fires for this coalesced caller (M6). A run that already has
      // a hint keeps it (first concrete task wins).
      if (args.taskIdHint && !inFlightHint.get(chatKey)) {
        inFlightHint.set(chatKey, args.taskIdHint)
      }
      return existing.promise.then(result => projectFor(args, true, existing, result))
    }
    inFlightHint.set(chatKey, args.taskIdHint)
    const wakeAware = isWakeAwareCall(args)
    const entry: InFlightRun = {
      promise: Promise.resolve({ outcome: 'noop', settled: false }),
      wakeAware,
      opening: wakeAware ? args.opening : undefined,
    }
    const promise = run(chatKey, args, wakeAware).finally(() => {
      // reset() permits a fresh reconcile for the same key while this older
      // promise is still settling. Only clear the entry we actually own.
      if (inFlight.get(chatKey) === entry) {
        inFlight.delete(chatKey)
        inFlightHint.delete(chatKey)
      }
    })
    entry.promise = promise
    inFlight.set(chatKey, entry)
    return promise.then(result => projectFor(args, false, entry, result))
  }

  const reconcile = ((chatKey: string, args: ReconcileChatArgs): Promise<ReconcileOutcome> =>
    detailed(chatKey, args).then(result => result.outcome)) as ReconcileChat
  reconcile.detailed = detailed
  reconcile.isInFlight = (chatKey: string) => inFlight.has(chatKey)
  reconcile.takeAwaitingSession = () => {
    const chatKeys = [...awaitingSession]
    awaitingSession.clear()
    return chatKeys
  }
  reconcile.supersede = (chatKey: string) => {
    if (inFlight.has(chatKey)) {
      deps.fsm.dispatch(chatKey, { type: 'RECONCILE_FINISHED' })
    }
    chatGenerations.set(chatKey, (chatGenerations.get(chatKey) ?? 0) + 1)
    inFlight.delete(chatKey)
    inFlightHint.delete(chatKey)
  }
  reconcile.reset = () => {
    generation += 1
    inFlight.clear()
    inFlightHint.clear()
    chatGenerations.clear()
    awaitingSession.clear()
  }
  return reconcile
}
