import { type SessionCredential, readSessionCredential } from './sessionCredential.js'

/**
 * One renewal of a session token, with its retries, and the wait that follows one that brought no
 * new token. Neither knows which session is installed nor what a failure means for it.
 */

export type SessionClock = {
  /** Wall clock, in milliseconds. */
  now(): number
  /** A clock that nobody can set back, in milliseconds. */
  monotonic(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type RenewalReply = {
  status: number
  /** The new token of a 200. */
  token?: string
  /** The answer's `Retry-After`. */
  retryAfterMs?: number
}

/** Rejects when no answer came. */
export type RenewalRequest = (signal: AbortSignal) => Promise<RenewalReply>

export type RenewalFailure = {
  /** `refused` is a 401; `unanswered`, no answer to the last attempt; `failed`, any other one. */
  kind: 'refused' | 'unanswered' | 'failed'
  /** Whether the server answered any attempt: the last one may be the only one that it did not. */
  answered: boolean
  status?: number
  retryAfterMs?: number
}
export type RenewalResult = { kind: 'renewed'; credential: SessionCredential } | RenewalFailure

/**
 * The server accepts a replaced token for 10 s. An attempt without an answer may have replaced it,
 * and the next one then gets the same new token, but only inside those 10 s: later, presenting the
 * old token ends the session.
 */
const SERVER_OVERLAP_MS = 10_000
const RENEW_TIMEOUT_MS = 4_000
const RETRY_WINDOW_MS = SERVER_OVERLAP_MS - RENEW_TIMEOUT_MS
const RETRY_PAUSE_MS = 500
const MAX_ATTEMPTS = 4

/** A wrong `Retry-After` must not stop the renewals of a session for hours. */
const MAX_RETRY_AFTER_MS = 5 * 60_000

/** Undefined, as if the server had sent none, for anything that is not a time to wait. */
function validRetryAfter(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms >= 0
    ? Math.min(ms, MAX_RETRY_AFTER_MS)
    : undefined
}

type NoAnswer = 'timeout' | 'network'
type Attempt = RenewalReply | NoAnswer

/** What `request` answers, and nothing later than `ms`. Never rejects. */
export function answerWithin<T>(
  clock: SessionClock,
  ms: number,
  request: (signal: AbortSignal) => Promise<T>
): Promise<T | NoAnswer> {
  return new Promise(resolve => {
    const abort = new AbortController()
    const timer = clock.setTimeout(() => {
      resolve('timeout')
      abort.abort()
    }, ms)
    const settle = (answer: T | NoAnswer) => {
      clock.clearTimeout(timer)
      resolve(answer)
    }
    // The error itself is dropped: whatever it was, no answer came, and the caller reports that.
    void (async () => request(abort.signal))().then(settle, () => settle('network'))
  })
}

async function attemptOnce(clock: SessionClock, request: RenewalRequest): Promise<Attempt> {
  const attempt = await answerWithin(clock, RENEW_TIMEOUT_MS, request)
  return typeof attempt === 'string'
    ? attempt
    : { ...attempt, retryAfterMs: validRetryAfter(attempt.retryAfterMs) }
}

function resultOf(attempt: Attempt, renewed: SessionCredential, answered: boolean): RenewalResult {
  if (typeof attempt === 'string') return { kind: 'unanswered', answered }
  const { status, retryAfterMs } = attempt
  if (status === 401) return { kind: 'refused', answered, status }
  if (status !== 200) return { kind: 'failed', answered, status, retryAfterMs }
  const credential = readSessionCredential(attempt.token)
  return credential?.sid === renewed.sid && credential.userId === renewed.userId
    ? { kind: 'renewed', credential }
    : { kind: 'failed', answered, status }
}

export async function renewWithRetries(
  credential: SessionCredential,
  clock: SessionClock,
  request: RenewalRequest
): Promise<{ result: RenewalResult; attempts: number }> {
  // On the wall clock, which goes on while the machine sleeps, like the server's 10 s.
  const firstSentAt = clock.now()
  let mayHaveRenewed = false
  let answered = false
  for (let attempts = 1; ; attempts += 1) {
    const attempt = await attemptOnce(clock, request)
    if (typeof attempt === 'string') mayHaveRenewed = true
    else answered = true
    if (attempts === MAX_ATTEMPTS || !worthRetrying(attempt, mayHaveRenewed))
      return { result: resultOf(attempt, credential, answered), attempts }
    if (attempt !== 'timeout')
      await new Promise<void>(resolve => clock.setTimeout(resolve, RETRY_PAUSE_MS))
    if (clock.now() - firstSentAt >= RETRY_WINDOW_MS)
      return { result: resultOf(attempt, credential, answered), attempts }
  }
}

function worthRetrying(attempt: Attempt, mayHaveRenewed: boolean): boolean {
  if (typeof attempt === 'string') return true
  const { status, retryAfterMs } = attempt
  // The server asked for a pause and did not look at the token. An earlier attempt it did not
  // answer may have replaced it, and then waiting costs the session.
  if (status === 429 || (status === 503 && retryAfterMs !== undefined)) return mayHaveRenewed
  return status >= 500
}

const FIRST_STEP_MS = 30_000
const MAX_STEP_MS = 5 * 60_000
const OUTDATED_CLIENT_WAIT_MS = 5 * 60_000
/** The least between a renewal that nobody answered and the next one. */
const UNANSWERED_WAIT_MS = 5_000

type Hold = {
  sid: string
  until: number
  armedAt: number
  lengthMs: number
  /** How long the next failure without a longer reason waits. */
  stepMs: number
  outdated: boolean
  /** On the monotonic clock, when the last renewal ended, if the server answered none of it. */
  unansweredAt: number | null
}

/**
 * How long a session waits before it asks for another renewal after one that brought no token. It
 * belongs to the session: another one starts from zero.
 */
export class RenewalHold {
  private hold: Hold | null = null

  constructor(private readonly clock: SessionClock) {}

  private of(sid: string): Hold | null {
    return this.hold?.sid === sid ? this.hold : null
  }

  /**
   * What is left of the wait. It ends on whichever clock gets there first: the wall clock counts a
   * sleep, and the monotonic one keeps a wall clock set back from making the wait longer. In whole
   * milliseconds: added to a date, a small fraction is lost, and the next try would be now, again.
   */
  leftMs(sid: string): number {
    const hold = this.of(sid)
    if (!hold) return 0
    const byWall = hold.until - this.clock.now()
    const byMonotonic = hold.lengthMs - (this.clock.monotonic() - hold.armedAt)
    return Math.ceil(Math.max(0, Math.min(byWall, byMonotonic)))
  }

  /**
   * What is left until the wait gives way to a user who needs the session now, or to a machine that
   * woke up. The wait spares a server that said no, and then it never does. When nobody answered it
   * was the network, and that may come back at any moment.
   */
  yieldsInMs(sid: string): number {
    const since = this.of(sid)?.unansweredAt ?? null
    if (since === null) return Infinity
    return Math.max(0, UNANSWERED_WAIT_MS - (this.clock.monotonic() - since))
  }

  /** When to try again: the end of the wait, or a new one if it is over. */
  nextTryMs(sid: string): number {
    return this.leftMs(sid) || (this.of(sid)?.stepMs ?? FIRST_STEP_MS)
  }

  /**
   * The server said this version of the app is too old. It lasts until a renewal succeeds: a
   * failure of another kind in between says nothing about the version.
   */
  isOutdated(sid: string): boolean {
    return this.of(sid)?.outdated ?? false
  }

  /** `early`: the renewal went out before the end of the wait, because it yielded. */
  start(sid: string, failure: RenewalFailure, early = false): void {
    const previous = this.of(sid)
    const unansweredAt = failure.answered ? null : this.clock.monotonic()
    if (early && previous && unansweredAt !== null) {
      // It changes nothing: who insists without a network must not lengthen the wait of the rest.
      // It only keeps the least distance to the renewal that comes at the end of that wait.
      const lengthMs = Math.max(this.leftMs(sid), UNANSWERED_WAIT_MS)
      const until = this.clock.now() + lengthMs
      this.hold = { ...previous, until, armedAt: unansweredAt, lengthMs, unansweredAt }
      return
    }
    const step = previous?.stepMs ?? FIRST_STEP_MS
    const tooOld = failure.status === 426
    const lengthMs = tooOld ? OUTDATED_CLIENT_WAIT_MS : Math.max(failure.retryAfterMs ?? 0, step)
    this.hold = {
      sid,
      until: this.clock.now() + lengthMs,
      armedAt: this.clock.monotonic(),
      lengthMs,
      stepMs: tooOld ? step : Math.min(MAX_STEP_MS, step * 2),
      outdated: tooOld || (previous?.outdated ?? false),
      unansweredAt,
    }
  }

  clear(sid: string): void {
    if (this.of(sid)) this.hold = null
  }
}
