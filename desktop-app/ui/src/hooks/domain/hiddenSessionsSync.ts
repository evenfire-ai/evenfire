import {
  CATALOG_HIDE_BACKOFF_BASE_MS,
  CATALOG_HIDE_BACKOFF_MAX_MS,
  CATALOG_HIDE_BATCH_PAUSE_MS,
  CATALOG_HIDE_BATCH_SIZE,
  CATALOG_HIDE_RETRY_MS,
  CATALOG_RETRY_AFTER_FLOOR_MS,
} from '@constants/sessionCatalog'
import { catalogRetryAfterMs } from '@lib/catalogErrors'
import { httpErrorStatus } from '@lib/format'
import type {
  CatalogHideItem,
  CatalogHideResult,
  ChatAuthorityScope,
  ChatTombstoneAck,
  ChatTombstoneKey,
} from '../../../../src/types'

export interface HiddenSessionsSyncDeps {
  listUnacked: (scope: ChatAuthorityScope) => Promise<ChatTombstoneKey[]>
  hide: (scope: ChatAuthorityScope, items: CatalogHideItem[]) => Promise<CatalogHideResult>
  ack: (scope: ChatAuthorityScope, acks: ChatTombstoneAck[]) => Promise<void>
  warn: (message: string, detail: Record<string, unknown>) => void
  now: () => number
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

export interface HiddenSessionsSync {
  /** A scope entered (login, team switch, user switch); `sameUser` keeps the user's windows. */
  enterScope: (next: { generation: number; scope: ChatAuthorityScope; sameUser: boolean }) => void
  leaveScope: () => void
  /** A reason to push the unacknowledged deletions (a local delete, `online`). */
  trigger: () => void
  dispose: () => void
}

/** How a pass ended: only `window` leaves the next pass to the timer. */
type PassEnd = 'done' | 'retry' | 'window' | 'stopped'

/**
 * Pushes the local deletions the session catalog has not acknowledged, so other
 * devices stop listing them. One pass at a time; a trigger during a pass marks
 * it dirty and one more pass follows, so a deletion made while a batch is in
 * flight is not left behind.
 *
 * Every pass captures the scope generation when it starts and re-checks it
 * before each batch and before acknowledging: an answer that crossed a scope
 * change is never written to the new scope. The rate-limit window and the 4xx
 * backoff belong to the user, like control-api's limiter: a team switch keeps
 * them, a user switch starts clean.
 */
export function createHiddenSessionsSync(deps: HiddenSessionsSyncDeps): HiddenSessionsSync {
  let current: { generation: number; scope: ChatAuthorityScope } | null = null
  // Changes with every user switch or logout, never with a team switch.
  let userEpoch = 0
  let inFlight = false
  let dirty = false
  let disposed = false
  let blockedUntil = 0
  let backoffAttempt = 0
  let timer: unknown = null
  let pauseTimer: unknown = null

  const clearTimer = () => {
    if (timer !== null) deps.clearTimer(timer)
    timer = null
  }

  const armTimer = (ms: number) => {
    clearTimer()
    timer = deps.setTimer(() => {
      timer = null
      // The window this timer closes is over even if the wall clock reads a
      // little earlier (a timer firing early, a clock step back): judged by
      // `now()` the trigger would only mark the sync dirty, with no timer left.
      blockedUntil = 0
      trigger()
    }, ms)
  }

  const openWindow = (ms: number) => {
    blockedUntil = deps.now() + ms
    armTimer(ms)
  }

  const pause = (ms: number) =>
    new Promise<void>(resolve => {
      pauseTimer = deps.setTimer(() => {
        pauseTimer = null
        resolve()
      }, ms)
    })

  const resetUserWindows = () => {
    userEpoch += 1
    blockedUntil = 0
    backoffAttempt = 0
    clearTimer()
  }

  const backOff = () => {
    const wait = Math.min(
      CATALOG_HIDE_BACKOFF_BASE_MS * 2 ** backoffAttempt,
      CATALOG_HIDE_BACKOFF_MAX_MS
    )
    backoffAttempt += 1
    openWindow(wait)
  }

  /**
   * A failure retried later without backoff (network, 5xx, an answer main
   * refused, a store error). Logged once per pass, without keys, so a failure
   * that repeats every retry is visible.
   */
  const retryLater = (stage: 'list' | 'hide' | 'ack', error: unknown): PassEnd => {
    deps.warn('[session-catalog] hide sync failed; retrying later', {
      stage,
      status: httpErrorStatus(error) ?? null,
    })
    armTimer(CATALOG_HIDE_RETRY_MS)
    return 'retry'
  }

  /** A failed POST. `sameScope` is false after a team switch of the same user. */
  const classifyFailure = (error: unknown, sameScope: boolean): PassEnd => {
    const status = httpErrorStatus(error)
    if (status === 429) {
      openWindow(Math.max(catalogRetryAfterMs(error) ?? 0, CATALOG_RETRY_AFTER_FLOOR_MS))
      return 'window'
    }
    // An expired session is the session path's to recover; the next login retries.
    if (status === 401) return 'stopped'
    if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
      deps.warn('[session-catalog] hide batch refused', { status })
      backOff()
      return 'window'
    }
    // The new scope has its own trigger; the outage retry belongs to it.
    if (!sameScope) return 'stopped'
    return retryLater('hide', error)
  }

  const pass = async (): Promise<PassEnd> => {
    const started = current
    if (!started) return 'stopped'
    const { generation, scope } = started
    const epoch = userEpoch
    const live = () => !disposed && current?.generation === generation
    let keys: ChatTombstoneKey[]
    try {
      keys = await deps.listUnacked(scope)
    } catch (error) {
      if (!live()) return 'stopped'
      return retryLater('list', error)
    }
    for (let start = 0; start < keys.length; start += CATALOG_HIDE_BATCH_SIZE) {
      if (start > 0) await pause(CATALOG_HIDE_BATCH_PAUSE_MS)
      if (!live()) return 'stopped'
      const batch = keys.slice(start, start + CATALOG_HIDE_BATCH_SIZE)
      let result: CatalogHideResult
      try {
        result = await deps.hide(
          scope,
          batch.map(key => ({ agent: key.agent, chatId: key.chatId }))
        )
      } catch (error) {
        if (disposed || userEpoch !== epoch) return 'stopped'
        return classifyFailure(error, live())
      }
      if (result.status === 'scope_changed') {
        if (!live()) return 'stopped'
        // Main and this renderer disagree on the identity, and no scope change
        // is coming to fix it: back off loudly instead of failing silently.
        deps.warn('[session-catalog] hide batch refused: identity mismatch', {})
        backOff()
        return 'window'
      }
      if (!live()) return 'stopped'
      const codes = new Map(result.rejected.map(entry => [entry.index, entry.code]))
      const acks: ChatTombstoneAck[] = batch.map((key, index) => {
        const code = codes.get(index)
        return code === undefined ? { ...key } : { ...key, rejectedCode: code }
      })
      try {
        await deps.ack(scope, acks)
      } catch (error) {
        if (!live()) return 'stopped'
        return retryLater('ack', error)
      }
      backoffAttempt = 0
      // `hidden_limit` is settled by its ack: resending would meet the same cap
      // and spend the user's budget. Reported per batch, right after the ack,
      // because a later batch may end the pass and nothing would resend these.
      // Counted only, never the keys.
      const limited = [...codes.values()].filter(code => code === 'hidden_limit').length
      if (limited > 0)
        deps.warn('[session-catalog] hides over the hidden limit', { count: limited })
    }
    return 'done'
  }

  const run = async () => {
    inFlight = true
    try {
      for (;;) {
        dirty = false
        const end = await pass()
        if (end === 'done' && timer !== null && deps.now() >= blockedUntil) clearTimer()
        if (!dirty || disposed || current === null) return
        if (end === 'window' || deps.now() < blockedUntil) return
      }
    } finally {
      inFlight = false
    }
  }

  const trigger = () => {
    if (disposed || current === null) return
    if (inFlight || deps.now() < blockedUntil) {
      // The pass in flight, or the timer at the end of the window, picks it up.
      dirty = true
      return
    }
    void run()
  }

  return {
    enterScope: next => {
      if (disposed) return
      current = { generation: next.generation, scope: next.scope }
      if (!next.sameUser) resetUserWindows()
      trigger()
    },
    leaveScope: () => {
      current = null
      resetUserWindows()
    },
    trigger,
    dispose: () => {
      disposed = true
      current = null
      clearTimer()
      // A pass waiting between batches stays parked; nothing is left to send.
      if (pauseTimer !== null) deps.clearTimer(pauseTimer)
      pauseTimer = null
    },
  }
}
