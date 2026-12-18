/**
 * Per-host wake state for suspended stateless hosts.
 *
 * Only two facts are stored per host: when the host last proved it answers
 * (`lastAliveAt`) and the latest wake that was asked of it (`wake`). The phase
 * the UI and the reconcile read is derived from them on every read:
 *
 *   pending = wake !== null && (lastAliveAt === null || lastAliveAt < wake.requestedAt)
 *   waking  = pending && !wake.expired
 *   failed  = pending &&  wake.expired
 *   idle    = !pending
 *
 * So any proof of life after the wake was asked leaves the host idle, also
 * from `failed`, and an `expired` written late over a host that already
 * answered is never seen. A timer acts only for the `attempt` that armed it:
 * the deadline writes `expired`, or `lastAliveAt` when its status probe gets a
 * 200; the 45s re-emission writes nothing, except clearing the wake when the
 * host turns out not to be stateless (`not-stateless`).
 *
 * Proof of life is an answer from the host itself (a transcript read, an
 * accepted send, an activity-stream `open`/`activity`, a status probe 200).
 * The wake route's `active` is not: it reflects the host CR, which can be
 * active or draining while the pod does not answer.
 *
 * Instants come from a monotonic clock (`performance.now()`), not the wall
 * clock. Clamping a wall clock that steps back (NTP, resume) is not enough: it
 * freezes, so a wake emitted after a proof of life would tie with it and be
 * discarded until the wall clock caught up. A wake answer is placed at its
 * emission, `now - ageMs`, using the age main measured on its monotonic clock.
 */
import type { WakeHostResult, WakeHostStatus } from '../../../src/types'
import { isAuthorizationError } from './format'

export type HostWakePhase = 'idle' | 'waking' | 'failed'

/**
 * `intent`: the user opened a session, picked an agent or pressed Retry.
 * `availability`: a reconcile failed with an availability error on an idle host.
 * `reemit`: the store's own single re-emission while waking.
 */
export type WakeReason = 'intent' | 'availability' | 'reemit'

export type RequestWakeResult = WakeHostStatus | 'access-denied' | 'held'

export interface RequestWakeOutcome {
  result: RequestWakeResult
  /**
   * The answer would have written the host's state but was dropped: the scope
   * changed (`scope`), the host proved alive after the request was emitted
   * (`alive`), or a wake emitted at or after it is already recorded (`older`).
   */
  discardedBy?: 'scope' | 'alive' | 'older'
  /** The 401/403 the wake rejected with, for the caller to classify. */
  error?: unknown
}

export interface HostWakeStoreDeps {
  wakeHost: (agentRef: string, options: { fresh: boolean }) => Promise<WakeHostResult>
  /** Resolves only on a 200 from the host. */
  getHostStatus: (agentRef: string, options: { timeoutMs: number }) => Promise<unknown>
  isHostAccessBlocked: (agentRef: string) => boolean
  /** Monotonic clock in ms; defaults to `performance.now`. */
  now?: () => number
}

export interface HostWakeStore {
  hostWakePhase: (agentRef: string) => HostWakePhase
  requestWake: (
    agentRef: string,
    options: { fresh?: boolean; reason: WakeReason }
  ) => Promise<RequestWakeOutcome>
  /** `capturedScopeGeneration` is read when the request (or stream) that proved life was issued. */
  noteHostAlive: (agentRef: string, capturedScopeGeneration: number) => void
  scopeGeneration: () => number
  /** Auth or team scope changed: forget every host and cancel every timer. */
  resetScope: () => void
  subscribe: (listener: () => void) => () => void
  /** Changes on every write; the `useSyncExternalStore` snapshot. */
  getVersion: () => number
  /** Fires on every accepted proof of life, with the host it was for. */
  subscribeHostAlive: (listener: (agentRef: string) => void) => () => void
  /**
   * The store's clock reading of the host's last accepted proof of life, or
   * null. Only comparable with another reading of the same store.
   */
  lastAliveAt: (agentRef: string) => number | null
  dispose: () => void
}

export const WAKE_REEMIT_AFTER_MS = 45_000
export const WAKE_DEADLINE_MS = 90_000
export const PROBE_TIMEOUT_MS = 10_000

interface WakeRecord {
  requestedAt: number
  attempt: number
  deadlineAt: number
  expired: boolean
}

interface HostState {
  lastAliveAt: number | null
  wake: WakeRecord | null
}

/**
 * Module-wide and never reset, not even with the scope, so a timer armed for
 * an attempt of a previous store or scope can never match a newer one.
 */
let attemptCounter = 0

type Write = 'arm' | 'arm-expired' | 'clear' | 'none'

function isPending(state: HostState | undefined): boolean {
  if (!state?.wake) return false
  return state.lastAliveAt === null || state.lastAliveAt < state.wake.requestedAt
}

function writeFor(status: WakeHostStatus, reason: WakeReason, pending: boolean): Write {
  if (status === 'not-stateless') return 'clear'
  if (reason === 'reemit') return 'none'
  switch (status) {
    case 'wake-requested':
      return 'arm'
    case 'rate-limited':
    case 'active':
      // On a pending host the user's intent restarts the wait; on an idle one
      // the host either answers already or the reconcile will ask again.
      return reason === 'availability' || pending ? 'arm' : 'none'
    case 'unavailable':
      return reason === 'availability' ? 'arm-expired' : 'none'
  }
}

export function createHostWakeStore(deps: HostWakeStoreDeps): HostWakeStore {
  const monotonicNow = deps.now ?? (() => performance.now())
  const hosts = new Map<string, HostState>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const listeners = new Set<() => void>()
  const aliveListeners = new Set<(agentRef: string) => void>()
  let generation = 0
  // A disposed store keeps no timers and writes nothing, even for a wake
  // answer that was already in flight when it was disposed.
  let disposed = false
  let version = 0
  let lastClock = Number.NEGATIVE_INFINITY

  const clockNow = (): number => {
    lastClock = Math.max(lastClock, monotonicNow())
    return lastClock
  }

  const notify = (): void => {
    version += 1
    for (const listener of [...listeners]) listener()
  }

  const stateOf = (agentRef: string): HostState => {
    let state = hosts.get(agentRef)
    if (!state) {
      state = { lastAliveAt: null, wake: null }
      hosts.set(agentRef, state)
    }
    return state
  }

  const phaseOf = (state: HostState | undefined): HostWakePhase => {
    if (!isPending(state)) return 'idle'
    return state?.wake?.expired ? 'failed' : 'waking'
  }

  const schedule = (delayMs: number, run: () => void): void => {
    if (disposed) return
    const timer = setTimeout(
      () => {
        timers.delete(timer)
        run()
      },
      Math.max(0, delayMs)
    )
    timers.add(timer)
  }

  const isCurrentAttempt = (agentRef: string, attempt: number, scope: number): boolean =>
    scope === generation && hosts.get(agentRef)?.wake?.attempt === attempt

  const markExpired = (agentRef: string, attempt: number, scope: number): void => {
    if (!isCurrentAttempt(agentRef, attempt, scope)) return
    const state = stateOf(agentRef)
    if (!state.wake || state.wake.expired) return
    state.wake = { ...state.wake, expired: true }
    notify()
  }

  const onReemit = (agentRef: string, attempt: number, scope: number): void => {
    if (!isCurrentAttempt(agentRef, attempt, scope)) return
    if (phaseOf(hosts.get(agentRef)) !== 'waking') return
    if (deps.isHostAccessBlocked(agentRef)) return
    void requestWake(agentRef, { fresh: true, reason: 'reemit' })
  }

  const onDeadline = async (agentRef: string, attempt: number, scope: number): Promise<void> => {
    if (!isCurrentAttempt(agentRef, attempt, scope)) return
    if (!isPending(hosts.get(agentRef))) return
    // A held host is not probed: a 403 there is not "did not wake".
    if (deps.isHostAccessBlocked(agentRef)) {
      markExpired(agentRef, attempt, scope)
      return
    }
    try {
      await deps.getHostStatus(agentRef, { timeoutMs: PROBE_TIMEOUT_MS })
    } catch {
      markExpired(agentRef, attempt, scope)
      return
    }
    noteHostAlive(agentRef, scope)
  }

  const arm = (agentRef: string, emittedAt: number, expired: boolean): void => {
    if (disposed) return
    const state = stateOf(agentRef)
    attemptCounter += 1
    const attempt = attemptCounter
    const scope = generation
    state.wake = {
      requestedAt: emittedAt,
      attempt,
      deadlineAt: expired ? emittedAt : emittedAt + WAKE_DEADLINE_MS,
      expired,
    }
    notify()
    // A wake born expired arms nothing: its deadline has passed, and re-emitting
    // would repeat a wake that just failed. Retry or a proof of life is the way out.
    if (expired) return
    const now = clockNow()
    schedule(emittedAt + WAKE_REEMIT_AFTER_MS - now, () => onReemit(agentRef, attempt, scope))
    schedule(emittedAt + WAKE_DEADLINE_MS - now, () => {
      void onDeadline(agentRef, attempt, scope)
    })
  }

  async function requestWake(
    agentRef: string,
    options: { fresh?: boolean; reason: WakeReason }
  ): Promise<RequestWakeOutcome> {
    if (deps.isHostAccessBlocked(agentRef)) return { result: 'held' }
    const scope = generation
    let answer: WakeHostResult
    try {
      answer = await deps.wakeHost(agentRef, { fresh: options.fresh === true })
    } catch (error) {
      if (isAuthorizationError(error)) return { result: 'access-denied', error }
      // The bridge itself failed: no answer about the host, emitted just now.
      answer = { status: 'unavailable', reason: 'network-error', ageMs: 0 }
    }
    const emittedAt = clockNow() - Math.max(0, answer.ageMs)
    const result: RequestWakeResult = answer.status
    const state = hosts.get(agentRef)
    const write = writeFor(answer.status, options.reason, isPending(state))
    if (write === 'none') return { result }
    if (scope !== generation) return { result, discardedBy: 'scope' }
    if (state?.lastAliveAt != null && state.lastAliveAt >= emittedAt) {
      return { result, discardedBy: 'alive' }
    }
    if (state?.wake && state.wake.requestedAt >= emittedAt) {
      return { result, discardedBy: 'older' }
    }
    if (write === 'clear') {
      if (state?.wake) {
        state.wake = null
        notify()
      }
      return { result }
    }
    arm(agentRef, emittedAt, write === 'arm-expired')
    return { result }
  }

  function noteHostAlive(agentRef: string, capturedScopeGeneration: number): void {
    if (disposed || capturedScopeGeneration !== generation) return
    const state = stateOf(agentRef)
    const at = clockNow()
    state.lastAliveAt = state.lastAliveAt === null ? at : Math.max(state.lastAliveAt, at)
    notify()
    for (const listener of [...aliveListeners]) listener(agentRef)
  }

  const cancelTimers = (): void => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }

  return {
    hostWakePhase: agentRef => phaseOf(hosts.get(agentRef)),
    lastAliveAt: agentRef => hosts.get(agentRef)?.lastAliveAt ?? null,
    requestWake,
    noteHostAlive,
    scopeGeneration: () => generation,
    resetScope: () => {
      generation += 1
      hosts.clear()
      cancelTimers()
      notify()
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getVersion: () => version,
    subscribeHostAlive: listener => {
      aliveListeners.add(listener)
      return () => aliveListeners.delete(listener)
    },
    dispose: () => {
      disposed = true
      generation += 1
      cancelTimers()
      listeners.clear()
      aliveListeners.clear()
    },
  }
}
