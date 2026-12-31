import {
  type RenewalTrigger,
  SessionCore,
  type SessionCoreEvent,
  type SessionEnvironment,
  SessionUnavailableError,
  type SessionVerdict,
  type SessionWaitOptions,
} from '../../src/session/sessionCore.js'
import {
  type SessionCredential,
  readSessionCredential,
} from '../../src/session/sessionCredential.js'
import type { SessionRenewalState } from '../../src/types.js'
import type { SimClock, TimerId } from './simClock.js'
import {
  ConnectionLost,
  type Route,
  type SimNetwork,
  type SimProcess,
  type SimReply,
  type SimRequest,
  restBaseUrlOf,
} from './simNetwork.js'
import type { SimTokenStore, StoreOperation } from './simTokenStore.js'

export const PART_BYTES = 2 * 1024 * 1024
export const LEGACY_UPLOAD_BYTES = 8 * 1024 * 1024
/** Label of the timers of the core. */
export const CORE_TIMER = 'core'

const RETRY_DELAY_MS = 250
const ME_TIMEOUT_MS = 60_000
const RESTORE_USE_MARGIN_MS = 5_000
const ME_SAYS_OVER = new Set([401, 403, 410])
const forever = <T>() => new Promise<T>(() => {})

/** One renewal as the network saw it: the attempts sent in one turn of the commit queue. */
export type RenewalEpisode = {
  sid: string
  jti: string
  /** Tags of its requests. */
  attempts: string[]
  startedAt: number
  startedAtClientClock: number
  endedAt?: number
  endedAtClientClock?: number
  endedOrder?: number
  /** Answer to the last attempt; undefined when there was none. */
  status?: number
  retryAfterMs?: number
  /** Known at its end. */
  trigger?: RenewalTrigger
  overLargeBody?: boolean
}

export type Installed = {
  token: string
  sid: string
  jti: string
  expiresAtMs: number
  via: 'login' | 'renewal' | 'restore'
  at: number
  order: number
  skewMs: number
}

type Upload = {
  sid: string
  /** Ends what is being sent; `boundary` also ends the control requests. */
  transfer: AbortController
  boundary: AbortController
  suspended: boolean
  settled: boolean
  canceled: boolean
  /** Local work that an abort cannot cut. */
  lagMs: number
  done: Promise<void>
  control: Promise<void> | null
}

/** A logout, from the click on. Only a desktop that tells the server of them records them. */
export type Logout = {
  /** When it got its turn in the commit queue, and what it found there. */
  order?: number
  sid?: string
  endedOrder?: number
  /** Reads that the keychain had refused by then. */
  readsRefused?: number
  /** Its removal of the saved token, and when that ended. */
  clear?: StoreOperation
  clearedAt?: number
}

/** A sign-in: its request, and whether the app has finished with the answer. */
export type SignIn = { tag?: string; settled: boolean }

export type SendOutcome = 'ok' | 'refused' | 'failed' | 'lost' | SessionUnavailableError['reason']

export type SendOptions = {
  route?: Route
  kind?: string
  bodyBytes?: number
  bytesPerSecond?: number
  sid?: string
  userId?: string
  signal?: AbortSignal
  /** The first connection breaks after this long and the client sends the request once more. */
  cutAfterMs?: number
}

/** A stream that the desktop keeps open: the notifications or the watch of files. */
type LongLived = {
  wanted: boolean
  open: { token: string; close: () => void } | null
  connecting: boolean
  timer: TimerId | null
  attempts: number
}

/**
 * The main process around the real `SessionCore`: the commit queue, the login, the restore, the
 * environment change and the requests, each reduced to what the session sees of it. It decides
 * nothing about the token; it does what `AppService` has to do with the core.
 */
export class SimDesktop {
  readonly process: SimProcess
  readonly core: SessionCore
  userName: string | null = null
  readonly states: { state: SessionRenewalState; at: number }[] = []
  readonly events: SessionCoreEvent[] = []
  readonly episodes: RenewalEpisode[] = []
  readonly installed: Installed[] = []
  /** Sessions this process ended or found ended, and when. */
  readonly ended: { sid: string; at: number; order: number; by: 'server' | 'user' }[] = []
  /** Renewals that each restore sent. */
  readonly restoreRenewals: number[] = []
  /** The sections of the core that ended, each with its wait for the queue. */
  readonly coreSections: { from: number; to: number }[] = []
  readonly uploads = new Set<Upload>()
  readonly allUploads: Upload[] = []
  loginFaults = { uploadsDoNotStop: false }
  readonly notifications: LongLived = idleStream()
  readonly watch: LongLived & {
    stopped: { rechecks: number } | null
    checks: number[]
  } = { ...idleStream(), stopped: null, checks: [] }

  private queue: Promise<unknown> = Promise.resolve()
  /** Sections queued or running. */
  queueDepth = 0
  /** Monotonic instant at which the running section got the queue. */
  queueHeldSince: number | null = null
  /** When nobody held the queue nor waited for it. */
  readonly queueIdle: { order: number; from: number; to?: number }[] = []
  private readonly timers = new Set<TimerId>()
  private openEpisode: RenewalEpisode | null = null
  private inRestore = false
  private lastRecheck = -Infinity
  private generation = 0
  private environmentBinding = 0
  private loginsRunning = 0
  private uploadsBlocked = true
  private uploadEpoch = 0

  constructor(
    id: number,
    private readonly clock: SimClock,
    private readonly network: SimNetwork,
    private readonly store: SimTokenStore,
    /** The active environment, which outlives the process. */
    private readonly environment: { active: 0 | 1; saved: 0 | 1 }
  ) {
    this.process = { id, alive: true }
    this.queueIdle.push({ order: network.nextOrder(), from: clock.monoNow() })
    this.core = new SessionCore({
      clock: {
        now: () => clock.clientNow(),
        monotonic: () => clock.monoNow(),
        setTimeout: (fn, ms) => this.setTimer(fn, ms, CORE_TIMER),
        clearTimeout: handle => this.clearTimer(handle as TimerId),
      },
      runInCommit: operation => this.runForCore(operation),
      activeEnvironment: () => this.activeEnvironment(),
      sameEnvironment: (a, b) => a.envKey === b.envKey && a.restBaseUrl === b.restBaseUrl,
      requestRenewal: (token, restBaseUrl, signal) =>
        this.requestRenewal(token, restBaseUrl, signal),
      requestMe: (token, restBaseUrl, signal) =>
        this.askMe(this.inRestore ? 'me-restore' : 'me', token, restBaseUrl, signal),
      persist: ({ token }) => this.store.save(this.process, this.environment.active, token),
      endSession: credential => this.endSession(credential),
      onRenewed: credential => this.onRenewed(credential),
      onRenewalState: state => this.states.push({ state, at: clock.serverNow() }),
      onEvent: event => this.onEvent(event),
    })
  }

  // ─── Process ───────────────────────────────────────────────────────────────

  private setTimer(fn: () => void, ms: number, label: string): TimerId {
    // What a dead process still had to do goes on in this one. It leaves no timer behind.
    if (!this.process.alive) return 0
    const id = this.clock.setTimeout(
      () => {
        this.timers.delete(id)
        if (this.process.alive) fn()
      },
      ms,
      label
    )
    this.timers.add(id)
    return id
  }

  private clearTimer(id: TimerId | null): void {
    if (id === null) return
    this.clock.clearTimeout(id)
    this.timers.delete(id)
  }

  private pause(ms: number, label: string): Promise<void> {
    return new Promise(resolve => this.setTimer(resolve, ms, label))
  }

  kill(): void {
    this.network.dropProcess(this.process)
    this.process.alive = false
    for (const id of this.timers) this.clock.clearTimeout(id)
    this.notifications.open?.close()
    this.watch.open?.close()
  }

  private activeEnvironment(): SessionEnvironment {
    const { active } = this.environment
    return { envKey: `env-${active}`, restBaseUrl: restBaseUrlOf(active) }
  }

  /** A renewal has sent a request and has not ended: its timers and its answer will end it. */
  get renewing(): boolean {
    return this.openEpisode !== null
  }

  /** The commit queue of `AppService`: one section at a time, whatever became of the last. */
  commit<T>(operation: () => Promise<T>): Promise<T> {
    if (this.queueDepth === 0) this.queueIdle.at(-1)!.to = this.clock.monoNow()
    this.queueDepth += 1
    const section = () => {
      this.queueHeldSince = this.clock.monoNow()
      return operation()
    }
    const result = this.queue.then(section, section)
    const done = () => {
      this.queueDepth -= 1
      this.queueHeldSince = null
      if (this.queueDepth === 0)
        this.queueIdle.push({ order: this.network.nextOrder(), from: this.clock.monoNow() })
    }
    this.queue = result.then(done, done)
    return result
  }

  private runForCore<T>(operation: () => Promise<T>): Promise<T> {
    const from = this.clock.serverNow()
    const section = this.commit(operation)
    const ended = () => void this.coreSections.push({ from, to: this.clock.serverNow() })
    section.then(ended, ended)
    return section
  }

  // ─── What the core asks for ────────────────────────────────────────────────

  private async requestRenewal(
    token: string,
    restBaseUrl: string,
    signal: AbortSignal
  ): Promise<SimReply> {
    const { sid, jti } = readSessionCredential(token)!
    this.openEpisode ??= this.startEpisode(sid, jti)
    const episode = this.openEpisode
    const sent = this.network.log.length
    delete episode.status
    delete episode.retryAfterMs
    const request = { route: 'renew', token, restBaseUrl, signal } as const
    const answer = this.network.request(this.process, request)
    episode.attempts.push(this.network.log[sent]!.tag)
    const reply = await answer
    episode.status = reply.status
    episode.retryAfterMs = reply.retryAfterMs
    return reply
  }

  /** The client gives up a request without an answer after a minute. */
  private async askMe(
    kind: string,
    token: string,
    restBaseUrl: string,
    callerSignal?: AbortSignal
  ): Promise<SimReply> {
    const abort = new AbortController()
    const { signal } = abort
    callerSignal?.addEventListener('abort', () => abort.abort(), { once: true })
    const timer = this.setTimer(() => abort.abort(), ME_TIMEOUT_MS, 'meTimeout')
    try {
      const request = { route: 'me', kind, token, restBaseUrl, signal } as const
      return await this.network.request(this.process, request)
    } finally {
      this.clearTimer(timer)
    }
  }

  private startEpisode(sid: string, jti: string): RenewalEpisode {
    const episode: RenewalEpisode = {
      sid,
      jti,
      attempts: [],
      startedAt: this.clock.serverNow(),
      startedAtClientClock: this.clock.clientNow(),
    }
    this.episodes.push(episode)
    return episode
  }

  private onEvent(event: SessionCoreEvent): void {
    this.events.push(event)
    if (event.type !== 'renewal') return
    const episode = this.openEpisode!
    this.openEpisode = null
    episode.trigger = event.trigger
    episode.overLargeBody = event.overLargeBody
    episode.endedAt = this.clock.serverNow()
    episode.endedAtClientClock = this.clock.clientNow()
    episode.endedOrder = this.network.nextOrder()
  }

  private noteInstalled(credential: SessionCredential, via: Installed['via']): void {
    const { token, sid, jti, expiresAtMs } = credential
    this.installed.push({
      token,
      sid,
      jti,
      expiresAtMs,
      via,
      at: this.clock.serverNow(),
      order: this.network.nextOrder(),
      skewMs: this.clock.clientSkewMs,
    })
  }

  private onRenewed(credential: SessionCredential): void {
    this.noteInstalled(credential, 'renewal')
    if (this.watch.stopped) {
      this.clearTimer(this.watch.timer)
      this.watch.timer = null
    }
    this.watch.stopped = null
    this.watch.checks = []
    if (this.watch.timer === null) void this.openWatch()
  }

  /** The end of a session that the server ended. */
  private async endSession({ sid }: SessionCredential): Promise<void> {
    await this.suspendUploads()
    this.forgetSession()
    await this.store.clear(this.process, this.environment.active)
    this.noteEnded(sid, 'server')
  }

  private noteEnded(sid: string, by: 'server' | 'user'): void {
    this.ended.push({ sid, at: this.clock.serverNow(), order: this.network.nextOrder(), by })
  }

  private forgetSession(): void {
    this.generation += 1
    this.userName = null
    this.core.clear()
    this.stopStreams()
  }

  // ─── Requests ──────────────────────────────────────────────────────────────

  /** A request of the user or of a flow, with the single retry of a broken connection. */
  async send(options: SendOptions = {}): Promise<SendOutcome> {
    const userId = options.userId ?? this.core.credential?.userId
    for (let retry = false; ; retry = true) {
      const cutAfterMs = retry ? undefined : options.cutAfterMs
      const outcome = await this.sendOnce({ ...options, userId, cutAfterMs })
      if (outcome !== 'lost' || cutAfterMs === undefined) return outcome
      await this.pause(RETRY_DELAY_MS, 'retry')
    }
  }

  private async sendOnce(options: SendOptions): Promise<SendOutcome> {
    const { sid, userId, bodyBytes, signal } = options
    let presented = ''
    return this.outcomeOf(
      this.core.send(
        access => {
          presented = access.token
          return this.network.request(this.process, this.requestOf(options, access))
        },
        { sid, userId, bodyBytes, signal }
      ),
      () => this.core.onRefused(presented, signal)
    )
  }

  private requestOf(
    options: SendOptions,
    access: { token: string; restBaseUrl: string }
  ): SimRequest {
    const { route = 'protected', kind, bodyBytes, bytesPerSecond, signal, cutAfterMs } = options
    return {
      ...access,
      route,
      kind,
      bodyBytes,
      bytesPerSecond,
      signal,
      cutAfterMs,
      forSid: options.sid,
    }
  }

  private async outcomeOf(
    reply: Promise<SimReply>,
    onRefused: () => Promise<SessionVerdict>
  ): Promise<SendOutcome> {
    try {
      const { status } = await reply
      if (status === 401) await onRefused()
      return status === 200 ? 'ok' : status === 401 ? 'refused' : 'failed'
    } catch (error) {
      if (error instanceof SessionUnavailableError) return error.reason
      if (error instanceof ConnectionLost) return 'lost'
      throw error
    }
  }

  /** An operation of two requests: both belong to the session it started in. */
  async twoSteps(): Promise<SendOutcome> {
    const sid = this.core.credential?.sid
    if (!sid) return 'ended'
    const first = await this.send({ kind: 'step', sid })
    return first === 'ok' ? this.send({ kind: 'step', sid }) : first
  }

  /** A request sent and awaited with the commit queue held: approving or starting a workflow. */
  async sendHoldingQueue(cutAfterMs?: number): Promise<SendOutcome> {
    let sid: string
    try {
      ;({ sid } = await this.core.ready())
    } catch (error) {
      if (error instanceof SessionUnavailableError) return error.reason
      throw error
    }
    return this.commit(async () => {
      for (let retry = false; ; retry = true) {
        let presented = ''
        const cut = retry ? undefined : cutAfterMs
        const outcome = await this.outcomeOf(
          this.core.sendInCommit(
            access => {
              presented = access.token
              const options = { kind: 'holding', sid, cutAfterMs: cut }
              return this.network.request(this.process, this.requestOf(options, access))
            },
            { sid }
          ),
          async () => {
            void this.core.onRefused(presented)
            return 'inconclusive'
          }
        )
        if (outcome !== 'lost' || cut === undefined) return outcome
        await this.pause(RETRY_DELAY_MS, 'retry')
      }
    })
  }

  /** The save of the editor: it leaves with the queue held and frees it with the body on its way. */
  async editorSave(bodyBytes: number, bytesPerSecond: number): Promise<SendOutcome> {
    let presented = ''
    const save = async () => {
      const { sid } = await this.core.ready()
      const started = await this.commit(async () => {
        const reply = this.core.sendInCommit(
          access => {
            presented = access.token
            const options = { kind: 'editor', sid, bodyBytes, bytesPerSecond }
            return this.network.request(this.process, this.requestOf(options, access))
          },
          { sid, bodyBytes }
        )
        reply.catch(() => undefined) // awaited below, once the queue is free
        return { reply }
      })
      return started.reply
    }
    return this.outcomeOf(save(), () => this.core.onRefused(presented))
  }

  // ─── Uploads ───────────────────────────────────────────────────────────────

  startUpload(kind: 'part' | 'legacy', parts: number, bytesPerSecond: number, lagMs: number): void {
    const sid = this.core.credential?.sid
    if (!sid || this.uploadsBlocked) return
    const upload: Upload = {
      sid,
      transfer: new AbortController(),
      boundary: new AbortController(),
      suspended: false,
      settled: false,
      canceled: false,
      lagMs,
      done: Promise.resolve(),
      control: null,
    }
    this.uploads.add(upload)
    this.allUploads.push(upload)
    upload.done = this.runUpload(upload, kind, parts, bytesPerSecond)
  }

  private async runUpload(
    upload: Upload,
    kind: 'part' | 'legacy',
    parts: number,
    bytesPerSecond: number
  ): Promise<void> {
    const bodyBytes = kind === 'part' ? PART_BYTES : LEGACY_UPLOAD_BYTES
    const body = { kind, bodyBytes, bytesPerSecond }
    for (let part = 0; part < parts; part += 1)
      if ((await this.uploadRequest(upload, upload.transfer.signal, body)) !== 'ok') break
    if (upload.suspended && upload.lagMs > 0) await this.pause(upload.lagMs, 'uploadLag')
    upload.settled = true
    if (!upload.suspended && !upload.canceled) this.uploads.delete(upload)
  }

  private async uploadRequest(
    upload: Upload,
    signal: AbortSignal,
    body: SendOptions
  ): Promise<SendOutcome | 'aborted'> {
    const epoch = this.uploadEpoch
    if (this.uploadsBlocked) return 'aborted'
    try {
      const outcome = await this.sendOnce({ ...body, sid: upload.sid, signal })
      return epoch === this.uploadEpoch ? outcome : 'aborted'
    } catch (error) {
      if (signal.aborted) return 'aborted'
      throw error
    }
  }

  /** Cuts the transfer and tells the server with another request, which only a suspension cuts. */
  cancelUpload(): void {
    const upload = [...this.uploads].find(u => !u.settled && !u.suspended && !u.canceled)
    if (!upload || this.uploadsBlocked) return
    upload.canceled = true
    upload.transfer.abort()
    upload.control = this.uploadRequest(upload, upload.boundary.signal, { kind: 'uploadDelete' })
      .then(() => undefined)
      .finally(() => {
        if (!upload.suspended) this.uploads.delete(upload)
      })
  }

  /** Stops every upload and waits for them all, with the queue held. */
  private async suspendUploads(): Promise<void> {
    this.uploadsBlocked = true
    this.uploadEpoch += 1
    const uploads = [...this.uploads]
    for (const upload of uploads) {
      upload.suspended = true
      upload.transfer.abort()
      upload.boundary.abort()
    }
    await Promise.all(uploads.flatMap(upload => [upload.done, upload.control]))
    this.uploads.clear()
  }

  // ─── Login, logout and environment ─────────────────────────────────────────

  async login(userName: string): Promise<'installed' | 'aborted' | 'failed'> {
    this.core.loginStarted()
    this.loginsRunning += 1
    const { generation, environmentBinding } = this
    const environment = this.activeEnvironment()
    const env = this.environment.active
    try {
      const { status, token } = await this.network.request(this.process, {
        route: 'login',
        userName,
        restBaseUrl: environment.restBaseUrl,
      })
      if (status !== 200) return 'failed'
      return await this.commit(async () => {
        if (this.generation !== generation || this.environmentBinding !== environmentBinding)
          return 'aborted'
        if (this.core.credential) await this.suspendUploads()
        if (this.core.credential && this.loginFaults.uploadsDoNotStop) {
          this.uploadsBlocked = false
          return 'aborted'
        }
        this.generation += 1
        this.stopStreams()
        this.noteInstalled(this.core.install(token!, environment)!, 'login')
        this.userName = userName
        this.uploadsBlocked = false
        await this.store.save(this.process, env, token!).catch(() => undefined)
        return 'installed'
      })
    } catch (error) {
      if (error instanceof ConnectionLost) return 'failed'
      throw error
    } finally {
      await this.commit(async () => {
        this.loginsRunning -= 1
        this.core.loginSettled()
      })
    }
  }

  /** Local: it tells the server nothing. */
  logout(): Promise<void> {
    return this.commit(async () => {
      const sid = this.core.credential?.sid
      await this.suspendUploads()
      this.forgetSession()
      await this.store.clear(this.process, this.environment.active)
      if (sid) this.noteEnded(sid, 'user')
    })
  }

  /**
   * The active URL changes in the middle of the save, with a disk write still ahead, and only then
   * is the session cleared. A failure before that leaves everything as it was.
   */
  switchEnvironment(failsBefore = false): Promise<'switched' | 'unchanged'> {
    return this.commit(async () => {
      this.environmentBinding += 1
      this.generation += 1
      const sid = this.core.credential?.sid
      await this.suspendUploads()
      await this.saveConfiguration()
      if (failsBefore) {
        this.uploadsBlocked = !sid
        return 'unchanged'
      }
      const old = this.environment.active
      this.environment.active = old === 0 ? 1 : 0
      await this.saveConfiguration()
      this.environment.saved = this.environment.active
      this.forgetSession()
      await this.store.clear(this.process, old)
      if (sid) this.noteEnded(sid, 'user')
      return 'switched'
    })
  }

  private async saveConfiguration(): Promise<void> {
    await this.network.step('configuration', 200)
    if (!this.process.alive) await forever()
  }

  // ─── Restore ───────────────────────────────────────────────────────────────

  async restore(): Promise<'restored' | 'none' | 'ended' | 'lost' | 'deferred' | 'unsupported'> {
    const { generation } = this
    const episodes = this.episodes.length
    const env = this.environment.active
    const environment = this.activeEnvironment()
    const token = await this.commit(() => this.store.read(this.process, env))
    if (!token) return 'none'
    const saved = readSessionCredential(token)
    if (!saved) return 'unsupported'
    const fresh = this.clock.clientNow() < saved.expiresAtMs - RESTORE_USE_MARGIN_MS
    const me = fresh ? await this.askMeToRestore(token, environment) : null
    return this.commit(async () => {
      const lost =
        this.generation !== generation ||
        this.loginsRunning > 0 ||
        this.core.credential !== null ||
        this.environment.active !== env
      if (lost) return 'lost'
      if (me === 'unknown') return 'deferred'
      let restored = token
      if (me !== 'alive') {
        this.inRestore = true
        const recovery = await this.core.recoverInCommit(saved, environment, me === 'over')
        this.inRestore = false
        this.restoreRenewals.push(this.episodes.length - episodes)
        if (recovery.kind === 'inconclusive') return 'deferred'
        if (recovery.kind === 'ended') {
          await this.store.clear(this.process, env)
          this.noteEnded(saved.sid, 'server')
          return 'ended'
        }
        restored = recovery.token
      }
      const credential = this.core.install(restored, environment)!
      this.generation += 1
      this.uploadsBlocked = false
      this.noteInstalled(credential, 'restore')
      if (this.notifications.wanted) void this.openNotifications()
      if (this.watch.wanted) void this.openWatch()
      return 'restored'
    })
  }

  private async askMeToRestore(
    token: string,
    { restBaseUrl }: SessionEnvironment
  ): Promise<'alive' | 'over' | 'unknown'> {
    try {
      const { status } = await this.askMe('me-restore', token, restBaseUrl)
      return status === 200 ? 'alive' : ME_SAYS_OVER.has(status) ? 'over' : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  // ─── Streams ───────────────────────────────────────────────────────────────

  wake(): void {
    this.core.onWake()
    if (this.notifications.wanted) void this.openNotifications()
    if (this.watch.wanted && this.watch.timer !== null) void this.openWatch()
  }

  /** The machine goes to sleep: the open streams break. */
  loseStreams(): void {
    for (const stream of [this.notifications, this.watch]) {
      if (!stream.open) continue
      stream.open.close()
      stream.open = null
      this.reopenLater(stream)
    }
  }

  private stopStreams(): void {
    for (const stream of [this.notifications, this.watch]) {
      stream.wanted = false
      stream.open?.close()
      stream.open = null
      this.clearTimer(stream.timer)
      stream.timer = null
      stream.attempts = 0
    }
    this.watch.stopped = null
    this.watch.checks = []
  }

  private reopenLater(
    stream: LongLived,
    ms = Math.min(15_000, 1_000 * 2 ** stream.attempts)
  ): void {
    if (!stream.wanted || stream.timer !== null) return
    stream.attempts += 1
    stream.timer = this.setTimer(
      () => {
        stream.timer = null
        void (stream === this.watch ? this.openWatch() : this.openNotifications())
      },
      ms,
      'reopen'
    )
  }

  /** The user opens the screen that needs the stream. */
  startNotifications(): void {
    if (!this.core.credential) return
    this.notifications.wanted = true
    void this.openNotifications()
  }

  startWatch(): void {
    // The app has a single watch, and `recheck` may have just asked in its name.
    if (!this.core.credential || this.clock.monoNow() - this.lastRecheck < 30_000) return
    this.watch.wanted = true
    void this.openWatch()
  }

  private async openNotifications(): Promise<void> {
    const stream = this.notifications
    if (!stream.wanted || stream.open || stream.connecting) return
    stream.connecting = true
    let token = ''
    const outcome = await this.outcomeOf(
      this.core.send(access => {
        token = access.token
        return this.network.request(this.process, { ...access, route: 'notifications' })
      }),
      () => this.core.onRefused(token)
    )
    stream.connecting = false
    if (!stream.wanted || this.core.credential === null) return
    if (outcome !== 'ok') return this.reopenLater(stream)
    stream.attempts = 0
    const openedAt = this.clock.serverNow()
    let timer: TimerId
    const beat = () => {
      const server = this.network.issuerOf(readSessionCredential(token)!.sid)
      if (server.keepsNotifications(token, openedAt)) {
        timer = this.clock.setTimeout(beat, 25_000, 'heartbeat')
        return
      }
      if (stream.open?.token !== token || !this.process.alive) return
      stream.open = null
      this.reopenLater(stream)
    }
    timer = this.clock.setTimeout(beat, 25_000, 'heartbeat')
    stream.open = { token, close: () => this.clock.clearTimeout(timer) }
  }

  private async openWatch(): Promise<void> {
    const { watch } = this
    if (!watch.wanted || watch.open || watch.connecting || watch.stopped) return
    this.clearTimer(watch.timer)
    watch.timer = null
    watch.connecting = true
    const abort = new AbortController()
    const deadline = this.setTimer(() => abort.abort(new ConnectionLost()), 20_000, 'openDeadline')
    let token = ''
    let refused = false
    const outcome = await this.outcomeOf(
      this.core.send(
        access => {
          token = access.token
          const { signal } = abort
          return this.network.request(this.process, { ...access, route: 'watchOpen', signal })
        },
        { signal: abort.signal }
      ),
      async () => {
        refused = true
        return 'inconclusive'
      }
    )
    this.clearTimer(deadline)
    watch.connecting = false
    if (!watch.wanted) return
    if (refused) return this.watchRefused(token)
    if (outcome !== 'ok') return this.reopenLater(watch)
    watch.attempts = 0
    // The server closes it at the `exp` of the token that opened it, and only then.
    const { expiresAtMs } = readSessionCredential(token)!
    const end = this.clock.setTimeout(
      () => {
        if (watch.open?.token !== token || !this.process.alive) return
        watch.open = null
        this.watchRefused(token)
      },
      expiresAtMs - this.clock.serverNow(),
      'watchEnd'
    )
    watch.open = { token, close: () => this.clock.clearTimeout(end) }
  }

  /** The watch changes its files with a request of its own. */
  async watchPut(): Promise<void> {
    if (!this.watch.open) return
    const abort = new AbortController()
    const deadline = this.setTimer(() => abort.abort(new ConnectionLost()), 5_000, 'putDeadline')
    let token = ''
    await this.outcomeOf(
      this.core.send(
        access => {
          token = access.token
          const { signal } = abort
          return this.network.request(this.process, { ...access, route: 'watchPut', signal })
        },
        { signal: abort.signal }
      ),
      async () => {
        if (this.watch.open && this.core.credential?.token === token) this.watchRefused(token)
        return 'inconclusive'
      }
    )
    this.clearTimer(deadline)
  }

  /** The question of a watch that stopped earlier, when no other watch is asking its own. */
  recheck(): void {
    const now = this.clock.monoNow()
    if (!this.core.credential || this.watch.wanted || now - this.lastRecheck < 30_000) return
    this.lastRecheck = now
    void this.core.checkSession()
  }

  /** The watch stops and asks, unless the session has another token by now. */
  private watchRefused(token: string): void {
    const { watch } = this
    watch.open?.close()
    watch.open = null
    this.clearTimer(watch.timer)
    watch.timer = null
    if (this.core.credential?.token !== token) return void this.openWatch()
    watch.stopped = { rechecks: 0 }
    void this.checkWatch(watch.stopped)
  }

  private async checkWatch(stopped: { rechecks: number }): Promise<void> {
    const { watch, core } = this
    const now = this.clock.clientNow()
    watch.checks = watch.checks.filter(at => at <= now && now - at < 30_000)
    if (watch.checks.length >= 4)
      return this.checkWatchLater(stopped, watch.checks[0]! + 30_000 - now)
    watch.checks.push(now)
    const token = core.credential?.token ?? ''
    const verdict = await (stopped.rechecks === 0 ? core.onRefused(token) : core.checkSession())
    if (watch.stopped !== stopped) return
    if (verdict === 'alive') {
      watch.stopped = null
      return this.reopenLater(watch)
    }
    stopped.rechecks += 1
    this.checkWatchLater(stopped, Math.min(60_000, 5_000 * 2 ** (stopped.rechecks - 1)))
  }

  private checkWatchLater(stopped: { rechecks: number }, ms: number): void {
    this.watch.timer = this.setTimer(
      () => {
        this.watch.timer = null
        if (this.watch.stopped === stopped) void this.checkWatch(stopped)
      },
      ms,
      'recheck'
    )
  }
}

/** What the world does to a desktop and what the oracle reads of it. */
export type ModelDesktop = Pick<
  SimDesktop,
  | 'process'
  | 'core'
  | 'states'
  | 'episodes'
  | 'installed'
  | 'ended'
  | 'restoreRenewals'
  | 'coreSections'
  | 'queueDepth'
  | 'queueHeldSince'
  | 'queueIdle'
  | 'renewing'
  | 'kill'
  | 'login'
  | 'logout'
  | 'switchEnvironment'
  | 'wake'
  | 'loseStreams'
  | 'send'
> & {
  /** `onRequest` hears of each request that this call sends. */
  restore(onRequest: () => void): ReturnType<SimDesktop['restore']>
  readonly logouts?: Logout[]
  readonly signIns?: SignIn[]
  /** Whose session the app shows, in a desktop that keeps it apart from the token. */
  readonly shownUser?: string | null
  loginFaults: { uploadsDoNotStop: boolean }
  readonly notifications: { wanted: boolean; open: { token: string } | null }
  readonly watch: { wanted: boolean; open: { token: string } | null }
}

function idleStream(): LongLived {
  return { wanted: false, open: null, connecting: false, timer: null, attempts: 0 }
}
