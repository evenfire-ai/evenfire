import type { SessionRenewalState } from '../types.js'
import { type SessionCredential, readSessionCredential } from './sessionCredential.js'
import {
  RenewalHold,
  type RenewalReply,
  type RenewalResult,
  type SessionClock,
  renewWithRetries,
} from './sessionRenewal.js'

/**
 * The owner of the session token in the main process. It keeps the current token, renews it before
 * it expires, hands it to every request at the moment it is sent, and decides when the server has
 * ended the session.
 *
 * The server replaces the token on each renewal and ends the whole session when a replaced one is
 * presented more than 10 seconds later, so nobody else may keep a copy.
 *
 * The commit queue (`runInCommit`) serializes everything that installs, replaces or clears a
 * session. A renewal runs inside it. The methods that say so must be called with the queue held;
 * none of them waits for it. All the others may wait for it, so code that holds the queue must not
 * await them: neither would ever finish.
 */

export type SessionEnvironment = { envKey: string; restBaseUrl: string }

/**
 * What came out of asking whether a refused token means that the session is over. `ended` is
 * answered only when there is no session left here. `superseded`: the refused token was not the
 * current one, which says nothing about the session.
 */
export type SessionVerdict = 'ended' | 'alive' | 'inconclusive' | 'superseded'

export type RenewalTrigger = 'deadline' | 'wake' | 'use' | 'refusal' | 'restore'

/** For the log. No token, session id or date. */
export type SessionCoreEvent =
  | {
      type: 'renewal'
      trigger: RenewalTrigger
      outcome: RenewalResult['kind']
      status?: number
      attempts: number
      /** It went ahead with a large request still being sent, because it could wait no longer. */
      overLargeBody: boolean
    }
  | {
      type: 'persistFailed' | 'endFailed' | 'checkFailed' | 'listenerFailed'
      error: { name: string; code?: string }
    }

export type SessionCoreDeps = {
  clock: SessionClock
  /** Runs `operation` alone in the commit queue. */
  runInCommit: <T>(operation: () => Promise<T>) => Promise<T>
  activeEnvironment: () => SessionEnvironment
  /** The comparison that decides, on an environment change, whether the session is cleared. */
  sameEnvironment: (a: SessionEnvironment, b: SessionEnvironment) => boolean
  /**
   * Both answer with any HTTP status, and reject only when there was no answer. `requestMe` needs a
   * limit of its own: here only a caller that holds the commit queue gives it a `signal`.
   */
  requestRenewal: (token: string, restBaseUrl: string, signal: AbortSignal) => Promise<RenewalReply>
  requestMe: (
    token: string,
    restBaseUrl: string,
    signal?: AbortSignal
  ) => Promise<{ status: number }>
  /**
   * Saves a renewed token for the environment of its session, whichever one is active. The renewal
   * does not end before it settles.
   */
  persist: (credential: SessionCredential, environment: SessionEnvironment) => Promise<void>
  /** Ends the session in the app, `clear` included. Runs with the commit queue held. */
  endSession: (credential: SessionCredential) => Promise<void>
  /** The session has another token. Nothing else about it changed. */
  onRenewed: (credential: SessionCredential) => void
  onRenewalState: (state: SessionRenewalState) => void
  /** What it throws is dropped, so it must report its own failures. */
  onEvent: (event: SessionCoreEvent) => void
}

export type SessionUnavailableReason =
  /** There is no session. */
  | 'ended'
  /** The session is not the one the request was for. */
  | 'other-session'
  /** The active environment is not the one of the session. */
  | 'other-environment'
  /** The session goes on, but its token expired and could not be renewed. */
  | 'suspended'

/** The request was not sent. */
export class SessionUnavailableError extends Error {
  constructor(readonly reason: SessionUnavailableReason) {
    super(`The request was not sent: session ${reason}`)
    this.name = 'SessionUnavailableError'
  }
}

export type SessionRequestOptions = {
  /** Size of the request's body. */
  bodyBytes?: number
  /** Send it only in this session, or only in a session of this user. */
  sid?: string
  userId?: string
}
export type SessionWaitOptions = SessionRequestOptions & {
  /** Ends this caller's wait, also when it aborted before the wait began. */
  signal?: AbortSignal
}

/**
 * Sends one request. It must build its URL and send in the step it is called in, and settle when
 * the request is over, not before: until then its body counts as being sent.
 */
export type SessionRequest<T> = (access: { token: string; restBaseUrl: string }) => Promise<T>

/** The server still accepts a token this long after its `exp`. */
const EXPIRY_TOLERANCE_MS = 5_000
/** A token is renewed before it is used when it has less than this left. */
const USE_MARGIN_MS = 5_000
/** Bodies from this size may still be on their way when the server checks the token. */
export const LARGE_BODY_BYTES = 256 * 1024
const MAX_DEFERRAL_MS = 5 * 60_000
/** Room for the whole deferral and for two attempts before the server refuses the token. */
const RENEW_MARGIN_MS = 6 * 60_000
/**
 * What a renewal has just proved stands for this long: its token is not renewed again because of
 * the deadline, nor because somebody refused it.
 */
const RENEWAL_FLOOR_MS = 30_000
/** The deadline looks at the wall clock again at least this often, in case it was corrected. */
const DEADLINE_TICK_MS = 5 * 60_000
/** Who may renew before the end of a wait that yields. The rest are timers and echoes. */
const EARLY_TRIGGERS: ReadonlySet<RenewalTrigger> = new Set(['use', 'wake'])
/** With the wall clock an hour ahead every token looks expired: the request goes with the last. */
const MAX_GATE_TURNS = 3
/** The longest that a restore keeps the commit queue, and a sign-in behind it, for `/me`. */
const ME_IN_COMMIT_MS = 5_000
/** The answers of `/me` that say the session is over. The rest say nothing about it. */
const ME_SESSION_OVER = new Set([401, 403, 410])

type RenewalOutcome =
  | RenewalResult['kind']
  /** Nothing was sent: */
  | 'no-session'
  | 'superseded'
  | 'not-due'
  | 'held'
  | 'deferred'
  | 'withheld'

/** What came out of renewing a saved token. */
export type SessionRecovery =
  | { kind: 'renewed'; token: string }
  | { kind: 'ended' }
  | { kind: 'inconclusive' }

/** A renewal of `token` that the server refused. Each one is a mark of its own. */
type Refusal = { readonly token: string }

type SharedVerdict = { token: string; verdict: Promise<SessionVerdict> }

/** Its class and code. Never the message, which may quote a header, a URL or a body. */
function describeError(error: unknown): { name: string; code?: string } {
  if (!(error instanceof Error)) return { name: typeof error }
  const { code } = (error.cause instanceof Error ? error.cause : error) as { code?: unknown }
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)
    ? { name: error.name, code }
    : { name: error.name }
}

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('This operation was aborted', 'AbortError')

/** `wait`, or a rejection as soon as `signal` aborts. The wait goes on for whoever shares it. */
function orAborted<T>(wait: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return wait
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    void wait.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export class SessionCore {
  private current: SessionCredential | null = null
  private environment: SessionEnvironment | null = null
  private renewal: Promise<RenewalOutcome> | null = null
  private deadline: unknown = null
  /**
   * The machine woke up less than 5 s after a renewal that nobody answered. The deadline comes when
   * they are over and stands for that wake-up, unless something renews before.
   */
  private wakeWaits = false
  private readonly hold: RenewalHold
  /** What the last renewal brought, and the instant before which no deadline renews it. */
  private floor: { token: string; until: number } | null = null
  /** The token expired without a successor. Requests get no token until a renewal works. */
  private suspended = false
  /**
   * The last renewal of the current token, if the server refused it, until `/me` answers about it.
   * Only a `/me` sent with the mark in place ends the session or removes the mark. Without a
   * refused renewal, a 401 may just mean that the token expired; and an answer to an earlier
   * question says nothing about this refusal.
   */
  private refusal: Refusal | null = null
  /** Requests with a large body being sent, by the `jti` they presented. */
  private readonly largeBodies = new Map<string, number>()
  /**
   * Since when large bodies have put off the renewal of `jti`. It belongs to the token and not to
   * the count, or a chain of uploads would put it off for ever.
   */
  private deferral: { jti: string; since: number } | null = null
  private refusalCheck: SharedVerdict | null = null
  /**
   * What `/me` says about the last refused renewal. Each one asks for itself, also with the token of
   * an earlier one whose answer is still on its way: that answer would not remove the new mark.
   */
  private refusedRenewalVerdict: Promise<SessionVerdict> | null = null
  private loginsInProgress = 0
  private endedDuringLogin: { credential: SessionCredential; refusal: Refusal } | null = null
  private lastState: SessionRenewalState = 'ok'

  constructor(private readonly deps: SessionCoreDeps) {
    this.hold = new RenewalHold(deps.clock)
  }

  // ─── Session ───────────────────────────────────────────────────────────────

  get credential(): SessionCredential | null {
    return this.current
  }

  get renewalState(): SessionRenewalState {
    if (!this.current) return 'ok'
    if (this.hold.isOutdated(this.current.sid)) return 'upgrade'
    return this.suspended ? 'unrenewed' : 'ok'
  }

  /**
   * Makes `token` the session's, after a login or a restore. Null, and nothing changes, when it is
   * not a V2 session token. Call with the commit queue held.
   */
  install(token: string, environment: SessionEnvironment): SessionCredential | null {
    const credential = readSessionCredential(token)
    if (!credential) return null
    this.replaceSession(credential, environment)
    return credential
  }

  /** The session is over in the app, whoever ended it. Call with the commit queue held. */
  clear(): void {
    this.replaceSession(null, null)
  }

  private replaceSession(
    credential: SessionCredential | null,
    environment: SessionEnvironment | null
  ): void {
    this.current = credential
    this.environment = environment
    this.suspended = false
    this.refusal = null
    if (!credential) this.disarm()
    // A restore was told that the app is too old: the next question does not wait for the deadline.
    else if (this.hold.isOutdated(credential.sid)) {
      this.armNextTry(credential)
      this.suspendIfExpired(credential)
    } else this.armDeadline(credential)
    this.publishState()
  }

  private publishState(): void {
    const state = this.renewalState
    if (state === this.lastState) return
    this.lastState = state
    this.notify(() => this.deps.onRenewalState(state))
  }

  /** A listener that throws must not leave a renewal half done. */
  private notify(listener: () => void): void {
    try {
      listener()
    } catch (error) {
      this.failed('listenerFailed', error)
    }
  }

  private emit(event: SessionCoreEvent): void {
    try {
      this.deps.onEvent(event)
    } catch {
      // There is nowhere left to report it, and a renewal must not lose its token over a log line.
    }
  }

  private failed(
    type: 'persistFailed' | 'endFailed' | 'checkFailed' | 'listenerFailed',
    error: unknown
  ): void {
    this.emit({ type, error: describeError(error) })
  }

  // ─── Requests ──────────────────────────────────────────────────────────────

  /**
   * Sends a request with the current token, once no renewal is on its way and the token has not
   * expired. Rejects with `SessionUnavailableError` when it cannot be sent.
   */
  send<T>(request: SessionRequest<T>, options: SessionWaitOptions = {}): Promise<T> {
    return this.whenReady(options, credential => this.dispatch(credential, request, options))
  }

  /**
   * Whether `ready` has nothing to wait for. A flow that keeps its place in the commit queue asks
   * first: even a wait that ends at once lets others in ahead of it.
   */
  get isReady(): boolean {
    const { current } = this
    return current !== null && !this.renewal && !this.suspended && !this.isLocallyExpired(current)
  }

  /**
   * Waits like `send` and sends nothing. For a flow that will send with the commit queue held: it
   * waits here first and then uses `sendInCommit` with the `sid` of the answer.
   */
  ready(options: SessionWaitOptions = {}): Promise<{ sid: string; userId: string }> {
    return this.whenReady(options, ({ sid, userId }) => ({ sid, userId }))
  }

  /**
   * Sends a request with the current token as it is, in this very step. Call with the commit queue
   * held. The queue may be released before the request ends. If the answer is a 401, call
   * `onRefused` and do not await it with the queue held.
   */
  async sendInCommit<T>(
    request: SessionRequest<T>,
    options: SessionRequestOptions = {}
  ): Promise<T> {
    const credential = this.belonging(options)
    if (this.suspended) throw new SessionUnavailableError('suspended')
    return this.dispatch(credential, request, options)
  }

  /**
   * `deliver` runs in the step of the last check: with an `await` in between, another renewal could
   * start and the request would present a token about to be replaced.
   */
  private async whenReady<T>(
    options: SessionWaitOptions,
    deliver: (credential: SessionCredential) => T | Promise<T>
  ): Promise<T> {
    // A wait may see a login. The request belongs to the session it was made in, if there was one.
    if (!this.current) throw new SessionUnavailableError('ended')
    const wanted = { ...options, sid: options.sid ?? this.current.sid }
    let mayAskAgain = true
    for (let turn = 0; ; turn += 1) {
      while (this.renewal) await orAborted(this.renewal, options.signal)
      if (options.signal?.aborted) throw abortReason(options.signal)
      const credential = this.belonging(wanted)
      const usable = !this.suspended && !this.isLocallyExpired(credential)
      if (usable || !mayAskAgain || turn === MAX_GATE_TURNS) {
        if (this.suspended) throw new SessionUnavailableError('suspended')
        return deliver(credential)
      }
      const outcome = await orAborted(this.renew('use'), options.signal)
      mayAskAgain = outcome === 'renewed' || outcome === 'superseded' || outcome === 'not-due'
    }
  }

  private belonging(wanted: SessionRequestOptions): SessionCredential {
    const credential = this.current
    if (!credential || !this.environment) throw new SessionUnavailableError('ended')
    if (
      (wanted.sid !== undefined && wanted.sid !== credential.sid) ||
      (wanted.userId !== undefined && wanted.userId !== credential.userId)
    )
      throw new SessionUnavailableError('other-session')
    // On an environment change the active URL moves first and the session is cleared after a wait
    // for the disk. In between, the session's token has no server to go to.
    if (!this.deps.sameEnvironment(this.environment, this.deps.activeEnvironment()))
      throw new SessionUnavailableError('other-environment')
    return credential
  }

  private async dispatch<T>(
    { token, jti }: SessionCredential,
    request: SessionRequest<T>,
    { bodyBytes = 0 }: SessionRequestOptions
  ): Promise<T> {
    // Counted before the request leaves and in the same step, so that no renewal can miss it.
    const large = bodyBytes >= LARGE_BODY_BYTES
    if (large) this.largeBodies.set(jti, (this.largeBodies.get(jti) ?? 0) + 1)
    try {
      return await request({ token, restBaseUrl: this.deps.activeEnvironment().restBaseUrl })
    } finally {
      if (large) this.releaseLargeBody(jti)
    }
  }

  private releaseLargeBody(jti: string): void {
    const left = (this.largeBodies.get(jti) ?? 1) - 1
    if (left > 0) {
      this.largeBodies.set(jti, left)
      return
    }
    this.largeBodies.delete(jti)
    if (this.current?.jti !== jti) return
    const waiting = this.deferral?.jti === jti || this.hold.isOutdated(this.current.sid)
    if (waiting) void this.renew('deadline')
  }

  // ─── Expiry ────────────────────────────────────────────────────────────────

  /** Whether it has to be renewed before it is used, a saved one included. */
  isLocallyExpired(credential: SessionCredential): boolean {
    return this.deps.clock.now() >= credential.expiresAtMs - USE_MARGIN_MS
  }

  /**
   * The server refuses this token for its age, as far as this clock can tell. Once suspended it
   * stays so: a clock set back afterwards does not make the token fresh.
   */
  private isCertainlyExpired(credential: SessionCredential): boolean {
    return this.suspended || this.deps.clock.now() >= credential.expiresAtMs + EXPIRY_TOLERANCE_MS
  }

  /** A renewal now would leave a large body to be checked with a token replaced long before. */
  private hasLargeBodyAtRisk(credential: SessionCredential): boolean {
    return this.largeBodies.has(credential.jti) && !this.isCertainlyExpired(credential)
  }

  // ─── Deadline ──────────────────────────────────────────────────────────────

  private disarm(): void {
    if (this.deadline !== null) this.deps.clock.clearTimeout(this.deadline)
    this.deadline = null
  }

  /** Renews when `leftMs`, read again at every tick, runs out. There is only one deadline. */
  private armWhen(leftMs: () => number): void {
    this.disarm()
    const left = () => Math.min(this.wakeLeftMs(), Math.max(this.floorLeftMs(), leftMs()))
    const wait = () => {
      const ms = Math.min(DEADLINE_TICK_MS, Math.ceil(Math.max(0, left())))
      this.deadline = this.deps.clock.setTimeout(() => {
        this.deadline = null
        if (left() > 0) wait()
        // A renewal on its way is what the wake-up asked for: it joins that one as a deadline.
        else void this.renew(this.wakeWaits && !this.renewal ? 'wake' : 'deadline')
      }, ms)
    }
    wait()
  }

  /** What is left for the wake-up that waits, if there is one. */
  private wakeLeftMs(): number {
    return this.wakeWaits && this.current ? this.hold.yieldsInMs(this.current.sid) : Infinity
  }

  private armDeadline(credential: SessionCredential, at = this.renewAt(credential)): void {
    this.wakeWaits = false
    this.armWhen(() => at - this.deps.clock.now())
  }

  /** After a renewal without successor. It never misses the instant at which the token expires. */
  private armNextTry(credential: SessionCredential): void {
    const { clock } = this.deps
    const now = clock.now()
    const next = now + this.hold.nextTryMs(credential.sid)
    const expiry = credential.expiresAtMs + EXPIRY_TOLERANCE_MS
    const at = expiry > now ? Math.min(next, expiry) : next
    const monotonicAt = clock.monotonic() + (at - now)
    this.armWhen(() => Math.min(at - clock.now(), monotonicAt - clock.monotonic()))
  }

  private renewAt(credential: SessionCredential): number {
    return credential.expiresAtMs - RENEW_MARGIN_MS
  }

  /**
   * With the wall clock far ahead, a token arrives past its deadline and so would every successor.
   * Counted from the server's answer: the keychain may take long enough for the token to expire.
   */
  private floorLeftMs(): number {
    if (!this.floor || this.floor.token !== this.current?.token) return 0
    return Math.max(0, this.floor.until - this.deps.clock.monotonic())
  }

  // ─── Renewal ───────────────────────────────────────────────────────────────

  /** The machine woke up. */
  onWake(): void {
    void this.renew('wake')
  }

  /** At most one at a time. Never rejects. */
  private renew(trigger: RenewalTrigger, refusedToken?: string): Promise<RenewalOutcome> {
    if (this.renewal) return this.joinRenewal(this.renewal, trigger, refusedToken)
    const renewal = this.deps
      .runInCommit(() => this.renewInCommit(trigger, refusedToken))
      .finally(() => {
        if (this.renewal === renewal) this.renewal = null
      })
    this.renewal = renewal
    return renewal
  }

  private async joinRenewal(
    renewal: Promise<RenewalOutcome>,
    trigger: RenewalTrigger,
    refusedToken?: string
  ): Promise<RenewalOutcome> {
    const outcome = await renewal
    // That renewal may have begun before the machine slept, and its token expired meanwhile.
    if (trigger === 'wake') return this.renew('wake')
    // It never left, so it says nothing about the refusal.
    if (trigger === 'refusal' && outcome === 'not-due') return this.renew('refusal', refusedToken)
    // This deadline has already fired. If that renewal armed no other, the session has none.
    if (trigger === 'deadline' && this.current && this.deadline === null)
      return this.renew('deadline')
    return outcome
  }

  private async renewInCommit(
    trigger: RenewalTrigger,
    refusedToken?: string
  ): Promise<RenewalOutcome> {
    const credential = this.current
    const { environment } = this
    // Whatever asked for the renewal may be gone by the time the queue is free.
    if (!credential || !environment) return 'no-session'
    if (trigger === 'refusal' && refusedToken !== credential.token) return 'superseded'

    // `/me` is being asked about the last refusal; or the session has to wait.
    const mustWait = this.hold.leftMs(credential.sid) > 0
    const yieldsInMs = this.hold.yieldsInMs(credential.sid)
    const early = mustWait && EARLY_TRIGGERS.has(trigger) && yieldsInMs === 0
    if (this.refusal || (mustWait && !early)) {
      if (trigger === 'wake' && yieldsInMs !== Infinity) this.wakeWaits = true
      this.armNextTry(credential)
      this.suspendIfExpired(credential)
      return 'held'
    }
    const notYet = this.tooEarly(credential, trigger)
    if (notYet) return notYet

    const overLargeBody = this.largeBodies.has(credential.jti)
    const result = await this.requestSuccessor(credential, environment, trigger, {
      overLargeBody,
      early,
    })
    if (this.current !== credential) return 'superseded'
    if (result.kind === 'renewed') {
      await this.installSuccessor(result.credential, environment)
      return 'renewed'
    }
    this.armNextTry(credential)
    this.suspendIfExpired(credential)
    if (result.kind === 'refused') {
      this.refusal = { token: credential.token }
      // Not awaited: what it concludes may need the queue.
      this.refusedRenewalVerdict = this.askMe()
    }
    return result.kind
  }

  /** Why a renewal that nothing else stops is not sent yet, if so. */
  private tooEarly(
    credential: SessionCredential,
    trigger: RenewalTrigger
  ): 'not-due' | 'withheld' | 'deferred' | null {
    const now = this.deps.clock.now()
    const expired = this.suspended || this.isLocallyExpired(credential)
    const renewAt = this.renewAt(credential)
    if (trigger === 'use' && !expired) return 'not-due'
    if (trigger === 'deadline' || trigger === 'wake') {
      const due = expired || this.hold.isOutdated(credential.sid) || now >= renewAt
      if (!due || (trigger === 'deadline' && this.floorLeftMs() > 0)) {
        this.armDeadline(credential)
        return 'not-due'
      }
    }
    if (!this.hasLargeBodyAtRisk(credential)) return null
    // A 401 does not prove that the token expired. Putting the renewal off from here would spend,
    // in the middle of the token's life, the deferral that its deadline may need.
    if (trigger === 'refusal') return 'withheld'
    // Nor does asking again a server that found this app too old: that waits for the body's end.
    if (!expired && now < renewAt) {
      this.armDeadline(credential)
      return 'not-due'
    }
    if (this.deferral?.jti !== credential.jti) this.deferral = { jti: credential.jti, since: now }
    const limit = this.deferral.since + MAX_DEFERRAL_MS
    if (now >= limit) return null
    this.armDeadline(credential, Math.min(limit, credential.expiresAtMs + EXPIRY_TOLERANCE_MS))
    return 'deferred'
  }

  private async requestSuccessor(
    credential: SessionCredential,
    { restBaseUrl }: SessionEnvironment,
    trigger: RenewalTrigger,
    { overLargeBody = false, early = false } = {}
  ): Promise<RenewalResult> {
    this.wakeWaits = false
    const { result, attempts } = await renewWithRetries(credential, this.deps.clock, signal =>
      this.deps.requestRenewal(credential.token, restBaseUrl, signal)
    )
    if (result.kind === 'renewed') {
      this.hold.clear(credential.sid)
      this.floor = {
        token: result.credential.token,
        until: this.deps.clock.monotonic() + RENEWAL_FLOOR_MS,
      }
    } else {
      this.hold.start(credential.sid, result, early)
    }
    this.emit({
      type: 'renewal',
      trigger,
      outcome: result.kind,
      ...(result.kind !== 'renewed' && result.status !== undefined
        ? { status: result.status }
        : {}),
      attempts,
      overLargeBody,
    })
    return result
  }

  private async installSuccessor(
    credential: SessionCredential,
    environment: SessionEnvironment
  ): Promise<void> {
    this.current = credential
    this.suspended = false
    this.notify(() => this.deps.onRenewed(credential))
    this.publishState()
    // Requests wait for this: a token that is used and not saved ends the session if the app quits.
    await this.persist(credential, environment)
    if (this.current === credential) this.armDeadline(credential)
  }

  private async persist(
    credential: SessionCredential,
    environment: SessionEnvironment
  ): Promise<void> {
    try {
      await this.deps.persist(credential, environment)
    } catch (error) {
      // The session goes on in memory with the only token the server accepts.
      this.failed('persistFailed', error)
    }
  }

  private suspendIfExpired(credential: SessionCredential): void {
    if (this.isCertainlyExpired(credential)) this.suspended = true
    this.publishState()
  }

  // ─── Refusals ──────────────────────────────────────────────────────────────

  /**
   * A request that presented `token` got a 401, or `/me` answered 401, 403 or 410 to one that
   * somebody else sent. Renews the token and asks `/me`, once however many requests were refused,
   * and ends the session only if both refuse it. `signal` ends the wait of this caller; the check
   * goes on for the rest.
   */
  onRefused(token: string, signal?: AbortSignal): Promise<SessionVerdict> {
    return orAborted(this.checkRefusal(token), signal)
  }

  private checkRefusal(token: string): Promise<SessionVerdict> {
    const credential = this.current
    if (!credential) return Promise.resolve('ended')
    if (token !== credential.token) return Promise.resolve('superseded')
    if (this.hasLargeBodyAtRisk(credential)) return Promise.resolve('inconclusive')
    // The server has just renewed this session, so it was alive. The refusal has another cause, or
    // the session ended since and a later one will tell. Renewing here would bring a new token to
    // refuse, and then another, for as long as somebody insists.
    if (this.floorLeftMs() > 0) return Promise.resolve('inconclusive')
    return this.shareCheck(token, async () => {
      const outcome = await this.renew('refusal', token)
      const now = this.current
      if (!now) return 'ended'
      if (now.sid !== credential.sid) return 'superseded'
      if (now.token === token) {
        if (outcome === 'refused' && this.refusedRenewalVerdict) return this.refusedRenewalVerdict
        if (outcome === 'held' || outcome === 'withheld' || outcome === 'deferred')
          return 'inconclusive'
        // `/me` would refuse an expired token, and without a refused renewal that proves nothing.
        if (this.isLocallyExpired(now)) return 'inconclusive'
      }
      return this.askMe({ opensCheck: false })
    })
  }

  /** One check at a time for each token, whoever was refused. */
  private shareCheck(token: string, check: () => Promise<SessionVerdict>): Promise<SessionVerdict> {
    if (this.refusalCheck?.token === token) return this.refusalCheck.verdict
    const verdict = check().finally(() => {
      if (this.refusalCheck?.verdict === verdict) this.refusalCheck = null
    })
    this.refusalCheck = { token, verdict }
    return verdict
  }

  /**
   * Asks `/me` about the current token, also while renewals have to wait. For a consumer that
   * stopped after a refusal and wants to know whether to go on.
   */
  async checkSession(): Promise<SessionVerdict> {
    while (this.renewal) await this.renewal
    return this.askMe()
  }

  /** `opensCheck`: a refusal here may start a check of its own; not when this ends one. */
  private async askMe({ again = false, opensCheck = true } = {}): Promise<SessionVerdict> {
    const credential = this.current
    // The answer is about this instant: a refusal that comes while it is on its way is not its own.
    const { environment, refusal } = this
    if (!credential || !environment) return 'ended'
    // An environment change is about to clear the session.
    if (!this.deps.sameEnvironment(environment, this.deps.activeEnvironment()))
      return this.closeRefusal(refusal, 'inconclusive')
    const answer = await this.meAnswer(credential, environment)
    return answer === 'over'
      ? this.concludeOver(credential, refusal, again, opensCheck)
      : this.closeRefusal(refusal, answer)
  }

  private async meAnswer(
    { token }: SessionCredential,
    { restBaseUrl }: SessionEnvironment,
    signal?: AbortSignal
  ): Promise<'alive' | 'over' | 'inconclusive'> {
    try {
      const { status } = await this.deps.requestMe(token, restBaseUrl, signal)
      if (status === 200) return 'alive'
      return ME_SESSION_OVER.has(status) ? 'over' : 'inconclusive'
    } catch (error) {
      this.failed('checkFailed', error)
      return 'inconclusive'
    }
  }

  /** `meAnswer` for a caller that holds the commit queue: it stops waiting before long. */
  private async meAnswerInCommit(
    credential: SessionCredential,
    environment: SessionEnvironment
  ): Promise<'alive' | 'over' | 'inconclusive'> {
    const { clock } = this.deps
    const limit = new AbortController()
    const timer = clock.setTimeout(() => limit.abort(), ME_IN_COMMIT_MS)
    try {
      return await orAborted(this.meAnswer(credential, environment, limit.signal), limit.signal)
    } catch {
      return 'inconclusive'
    } finally {
      clock.clearTimeout(timer)
    }
  }

  /** `/me` did not end the session, so the next renewal goes out again. */
  private closeRefusal(refusal: Refusal | null, verdict: 'alive' | 'inconclusive'): SessionVerdict {
    if (this.refusal === refusal) this.refusal = null
    return verdict
  }

  /** The only place that ends the session because of the server. */
  private async concludeOver(
    credential: SessionCredential,
    refusal: Refusal | null,
    askedAgain: boolean,
    opensCheck: boolean
  ): Promise<SessionVerdict> {
    const { current } = this
    if (!current) return 'ended'
    if (current.sid !== credential.sid) return 'superseded'
    if (current.token !== credential.token)
      return askedAgain ? 'inconclusive' : this.askMe({ again: true, opensCheck })
    // A renewal was refused since `/me` was asked: that refusal has a question of its own.
    if (this.refusal && this.refusal !== refusal) return 'inconclusive'
    if (!this.refusal) {
      // The token may just have expired: only a refused renewal tells.
      if (opensCheck) void this.checkRefusal(credential.token)
      return 'inconclusive'
    }
    const own = this.refusal
    await this.deps.runInCommit(() => this.endInCommit(credential, own))
    return this.current === null ? 'ended' : 'inconclusive'
  }

  private async endInCommit(credential: SessionCredential, refusal: Refusal): Promise<void> {
    if (this.refusal !== refusal) return
    // Ending the session now would cancel a login that began while this waited for the queue.
    if (this.loginsInProgress > 0) {
      this.endedDuringLogin = { credential, refusal }
      return
    }
    try {
      await this.deps.endSession(credential)
    } catch (error) {
      this.failed('endFailed', error)
    }
    if (this.current?.token === credential.token) this.clear()
  }

  // ─── Login and restore ─────────────────────────────────────────────────────

  /**
   * A login replaces the session by itself, and ending the old one meanwhile would cancel it.
   * Until the matching `loginSettled`, a session found over is only remembered.
   */
  loginStarted(): void {
    this.loginsInProgress += 1
  }

  /** The login installed its session or failed. It may be called with the commit queue held. */
  loginSettled(): void {
    this.loginsInProgress -= 1
    const over = this.endedDuringLogin
    if (this.loginsInProgress > 0 || !over) return
    this.endedDuringLogin = null
    // Behind whoever holds the queue: it may ask `/me` again, and no request of this class leaves in
    // a section that did not ask for it.
    void this.deps
      .runInCommit(async () => {})
      .then(() => this.concludeOver(over.credential, over.refusal, false, true))
  }

  /**
   * Renews a saved token that is not installed and that expired or that `/me` refused. It does not
   * wait for an earlier failure and sends one renewal at most. A renewed token is already saved;
   * the caller installs it. `ended` means that the server ended the session: the caller forgets
   * the saved token. Call with the commit queue held: a sign-in waits for the renewal, some 15 s at
   * most, and for `/me`, 5 s at most. Without an answer by then, nothing is concluded.
   */
  async recoverInCommit(
    credential: SessionCredential,
    environment: SessionEnvironment,
    refusedByMe: boolean
  ): Promise<SessionRecovery> {
    const result = await this.requestSuccessor(credential, environment, 'restore')
    if (result.kind === 'renewed') {
      await this.persist(result.credential, environment)
      return { kind: 'renewed', token: result.credential.token }
    }
    if (result.kind !== 'refused') return { kind: 'inconclusive' }
    const over = refusedByMe || (await this.meAnswerInCommit(credential, environment)) === 'over'
    return { kind: over ? 'ended' : 'inconclusive' }
  }
}
