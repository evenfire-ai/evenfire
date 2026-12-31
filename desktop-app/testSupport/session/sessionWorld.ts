import { readSessionCredential } from '../../src/session/sessionCredential.js'
import type { SessionServerFaults } from './fakeSessionServer.js'
import { SimClock } from './simClock.js'
import { type ModelDesktop, SimDesktop } from './simDesktop.js'
import { SimNetwork, type StepScheduler } from './simNetwork.js'
import { type ModelStore, SimTokenStore } from './simTokenStore.js'

/** The delay of the app between two restores that failed. */
export const RESTORE_RETRY_MS = 5_000

/** No instant needs as many timers and steps. */
const MAX_TURNS_IN_ONE_INSTANT = 5_000

export type WorldFault = 'policy' | 'minimumVersion'

/** Lets everything that waits for no step and no timer go on. */
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))

type EnvironmentState = { active: 0 | 1; saved: 0 | 1 }

/** The desktop under test, with its keychain. The simulated one unless a test brings another. */
export type WorldApp<Desktop extends ModelDesktop = ModelDesktop> = {
  environment: EnvironmentState
  store: ModelStore
  start(processId: number): Desktop
  flush(): Promise<void>
  /**
   * The app decides whether a question comes too soon after a restore that failed: every one gets to
   * it, and only those that send something count. Otherwise the world holds them back.
   */
  pacesRestores?: boolean
}

export type CreateApp<Desktop extends ModelDesktop> = (
  clock: SimClock,
  network: SimNetwork
) => WorldApp<Desktop>

function simulatedApp(clock: SimClock, network: SimNetwork): WorldApp<SimDesktop> {
  const environment: EnvironmentState = { active: 0, saved: 0 }
  const store = new SimTokenStore(clock, network)
  const start = (id: number) => new SimDesktop(id, clock, network, store, environment)
  return { environment, store, start, flush: nextTurn }
}

/**
 * One desktop, its two servers, the network, the keychain and the clocks, and everything that can
 * happen to them. It records what the oracle needs and judges nothing.
 */
export class SessionWorld<Desktop extends ModelDesktop = SimDesktop> {
  readonly clock = new SimClock()
  readonly network: SimNetwork
  readonly store: ModelStore
  readonly environment: EnvironmentState
  desktop: Desktop
  /** Every process of the app, the running one last. */
  readonly processes: Desktop[] = []
  readonly trace: string[] = []
  /** The reference: the session that the desktop must hold, from what the user did. */
  expectedSid: string | null = null
  asleep = false
  readonly sleeps: { from: number; to: number; wokeAt?: number }[] = []
  readonly skews: { at: number; order: number; skewMs: number }[] = []
  /** When each fault of the server was on. */
  readonly faultWindows: { fault: WorldFault; from: number; to?: number }[] = []
  readonly restores: { process: number; env: number; at: number }[] = []
  /** What each start of the app read, and what it was allowed to read. */
  readonly startReads: { read: string | null; allowed: (string | null)[] }[] = []
  /** Starts with a saved token that the server had already replaced. */
  readonly startsBehind: { sid: string; jti: string; at: number }[] = []
  /** When each process ended. */
  readonly processEnds: { process: number; at: number; order: number }[] = []
  /** Seen at an instant that a later rest would hide. */
  readonly violations: string[] = []
  private readonly app: WorldApp<Desktop>
  private restoring: Desktop | null = null
  private readonly start: number

  constructor(
    readonly scheduler: StepScheduler,
    options: { maxLatencyMs?: number; createApp?: CreateApp<Desktop> } = {}
  ) {
    this.network = new SimNetwork(this.clock, scheduler, options.maxLatencyMs)
    const createApp = options.createApp ?? (simulatedApp as unknown as CreateApp<Desktop>)
    this.app = createApp(this.clock, this.network)
    this.store = this.app.store
    this.environment = this.app.environment
    this.start = this.clock.serverNow()
    this.desktop = this.startProcess()
  }

  private startProcess(): Desktop {
    const desktop = this.app.start(this.processes.length + 1)
    this.processes.push(desktop)
    return desktop
  }

  /** Lets the app finish what needs neither a step nor a timer. */
  flush(): Promise<void> {
    return this.app.flush()
  }

  note(line: string): void {
    this.trace.push(`[${((this.clock.serverNow() - this.start) / 1000).toFixed(1)}s] ${line}`)
  }

  get token(): string | null {
    return this.desktop.core.credential?.token ?? null
  }

  get sid(): string | null {
    return this.desktop.core.credential?.sid ?? null
  }

  serverAlive(sid: string): boolean {
    return this.network.issuerOf(sid).alive(sid)
  }

  serverAccepts(token: string): boolean {
    return this.network.issuerOf(readSessionCredential(token)?.sid).accepts(token)
  }

  // ─── What the user and the system do. None of it waits for its result. ─────

  login(userName: string): void {
    const { desktop } = this
    void desktop.login(userName).then(outcome => {
      this.note(`sign-in of ${userName}: ${outcome}`)
      if (outcome === 'installed' && desktop.process.alive)
        this.expectedSid = desktop.core.credential?.sid ?? null
    })
  }

  logout(): void {
    const { desktop } = this
    void desktop.logout().then(() => {
      if (desktop.process.alive) this.expectedSid = null
    })
  }

  switchEnvironment(failsBefore = false): void {
    const { desktop } = this
    void desktop.switchEnvironment(failsBefore).then(outcome => {
      if (desktop.process.alive && outcome === 'switched') this.expectedSid = null
    })
  }

  /** The window asks for the session: without one, the app tries to restore it. */
  askForSession(): void {
    const { desktop } = this
    if (this.app.pacesRestores) return this.restore()
    if (desktop.core.credential || this.restoring === desktop) return
    const last = this.restores.at(-1)
    const recent =
      last?.process === desktop.process.id &&
      last.env === this.environment.active &&
      this.clock.monoNow() - last.at < RESTORE_RETRY_MS
    if (!recent) this.restore()
  }

  private restore(): void {
    const { desktop } = this
    this.restoring = desktop
    const restore = {
      process: desktop.process.id,
      env: this.environment.active,
      at: this.clock.monoNow(),
    }
    const count = () => {
      if (!this.restores.includes(restore)) this.restores.push(restore)
    }
    if (!this.app.pacesRestores) count()
    void desktop.restore(count).then(outcome => {
      if (this.restoring === desktop) this.restoring = null
      this.note(`restore: ${outcome}`)
      if (outcome === 'restored' && desktop.process.alive)
        this.expectedSid = desktop.core.credential?.sid ?? null
    })
  }

  /** The app ends and starts again. A quit waits for the writes to the keychain; a crash, not. */
  async restart(quit: boolean): Promise<void> {
    const old = this.desktop
    const asked = this.network.nextOrder()
    if (quit) {
      const mine = [...this.store.pending]
        .filter(([, p]) => p === old.process)
        .map(([call]) => call)
      if (mine.length > 0) {
        this.store.answerNow()
        await this.scheduler.waitFor(Promise.allSettled(mine))
        await this.app.flush()
      }
    }
    // Killing the app is the way out of a deadlock: it does not erase it.
    const deadlock = this.deadlock(old, false)
    if (deadlock) this.violations.push(deadlock)
    old.kill()
    this.processEnds.push({
      process: old.process.id,
      at: this.clock.serverNow(),
      order: this.network.nextOrder(),
    })
    this.environment.active = this.environment.saved
    const env = this.environment.active
    const saved = this.store.slots[env]
    const { sid = null, jti = '' } = (saved && readSessionCredential(saved)) || {}
    this.expectedSid = sid && this.serverAlive(sid) ? sid : null
    if (sid && this.leftInTheMiddle(old, sid, quit, asked))
      this.violations.push(
        'the app ended in the middle of a logout, and the disk still had its token'
      )
    if (this.expectedSid && this.network.issuerOf(sid!).rows.get(sid!)!.currentJti !== jti)
      this.startsBehind.push({ sid: sid!, jti, at: this.clock.serverNow() })
    this.startReads.push({
      read: this.store.failing.read ? null : saved,
      allowed: this.readable(env),
    })
    this.desktop = this.startProcess()
    this.restore()
  }

  /**
   * A crash may cut the removal half way, and a keychain may refuse it. Nothing else excuses it. A
   * logout that got its turn once the app was quitting came too late.
   */
  private leftInTheMiddle(
    { logouts = [] }: Desktop,
    sid: string,
    quit: boolean,
    asked: number
  ): boolean {
    const logout = logouts.find(l => l.sid === sid && l.endedOrder === undefined)
    if (!logout || logout.order! > asked) return false
    const { clear } = logout
    return !clear || (clear.kept === null && (clear.done || quit))
  }

  /** What the store may answer: the last token saved or nothing, or what a refusal kept. */
  private readable(env: number): (string | null)[] {
    const done = this.store.operations.filter(o => o.env === env && o.done)
    const last = done.at(-1)
    return [null, last?.token ?? null, last?.kept ?? null]
  }

  wake(): void {
    for (const sleep of this.sleeps) sleep.wokeAt ??= this.clock.serverNow()
    this.asleep = false
    this.desktop.wake()
  }

  async sleep(ms: number): Promise<void> {
    this.asleep = true
    this.network.dropConnections()
    this.desktop.loseStreams()
    await this.app.flush()
    const from = this.clock.serverNow()
    this.sleeps.push({ from, to: from + ms })
    this.clock.sleep(ms)
  }

  /** The client's wall clock jumps by `ms`. */
  skew(ms: number): void {
    this.clock.clientSkewMs += ms
    this.skews.push({
      at: this.clock.serverNow(),
      order: this.network.nextOrder(),
      skewMs: this.clock.clientSkewMs,
    })
  }

  endSessionElsewhere(): void {
    const { sid } = this
    if (sid) this.network.issuerOf(sid).endElsewhere(sid)
  }

  fault(change: Partial<SessionServerFaults>): void {
    Object.assign(this.network.faults, change)
    this.toggle('policy', this.network.faults.policyOff !== null)
    this.toggle('minimumVersion', this.network.faults.minimumVersion)
  }

  private toggle(fault: WorldFault, on: boolean): void {
    const open = this.faultWindows.find(w => w.fault === fault && w.to === undefined)
    if (on && !open) this.faultWindows.push({ fault, from: this.clock.serverNow() })
    if (!on && open) open.to = this.clock.serverNow()
  }

  // ─── Time ──────────────────────────────────────────────────────────────────

  /** Lets `ms` pass. Timers run, and so does every step whose time is over. */
  async advance(ms: number): Promise<void> {
    const target = this.clock.monoNow() + ms
    for (let still = { at: -1, turns: 0 }; ; still.turns += 1) {
      const at = this.clock.monoNow()
      if (at !== still.at) still = { at, turns: 0 }
      if (still.turns > MAX_TURNS_IN_ONE_INSTANT) throw new Error('timers that never let time pass')
      await this.app.flush()
      const timer = this.clock.nextTimerAt() ?? Infinity
      let step: { p: Promise<unknown>; at: number } = { p: Promise.resolve(), at: Infinity }
      for (const [p, at] of this.network.bounded) if (at < step.at) step = { p, at }
      if (Math.min(timer, step.at) > target) break
      if (step.at <= timer) {
        this.clock.moveTo(step.at)
        await this.scheduler.waitFor(step.p)
      } else this.clock.fireNextDue(target)
    }
    this.clock.moveTo(target)
    await this.app.flush()
  }

  /** Until the client's clock is `offsetMs` past `at`. */
  async advanceTo(at: number, offsetMs = 0): Promise<void> {
    const ms = at + offsetMs - this.clock.clientNow()
    if (ms > 0) await this.advance(ms)
  }

  /** Rest: every step is done and no timer is due. */
  async settle(): Promise<void> {
    for (let round = 0; round < 10_000; round += 1) {
      await this.app.flush()
      if (this.scheduler.count() > 0) await this.scheduler.waitIdle()
      else if (!this.clock.fireNextDue(this.clock.monoNow())) {
        await this.app.flush()
        if (this.scheduler.count() === 0) return
      }
    }
    throw new Error('no rest after 10000 rounds')
  }

  /** `settle`, `ms` of time, and `settle` again. */
  async run(ms: number): Promise<void> {
    await this.settle()
    await this.advance(ms)
    await this.settle()
  }

  // ─── Deadlock ──────────────────────────────────────────────────────────────

  /**
   * A section holds the commit queue and nothing is left that can end it. At rest nothing at all is
   * pending; otherwise it has held the queue longer than any section lasts while what is pending
   * belongs to others.
   */
  deadlock(desktop: ModelDesktop, atRest: boolean): string | null {
    const since = desktop.queueHeldSince
    if (since === null || !desktop.process.alive) return null
    const endsBySelf = ['uploadLag', 'meTimeout', 'cut', 'retry', 'keychain', 'section']
    const timers = this.clock.pendingTimers().map(t => t.label)
    if (timers.some(label => endsBySelf.includes(label))) return null
    const idle =
      !desktop.renewing && this.scheduler.count() === 0 && this.network.bounded.size === 0
    if (!(atRest && idle) && this.clock.monoNow() - since <= 60_000) return null
    return 'deadlock: the commit queue is held by a section that nothing can end'
  }
}
