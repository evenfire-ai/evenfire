import type { Scheduler } from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { type SessionCoordinator, createSessionCoordinator } from '../lib/sessionCoordinator'
import type { SessionDeps, SessionUser } from '../lib/sessionCoordinator/types'
import {
  type Answer,
  FakeServer,
  type Outage,
  type Refusal,
  type ServerEvent,
  type Token,
  type User,
} from './fakeServer'

export const ANA: User = { id: 'ana', email: 'ana@example.test' }
export const LUIS: User = { id: 'luis', email: 'luis@example.test' }
export const INES: User = { id: 'ines', email: 'ines@example.test' }

/** What happens to the next request of a route. */
export type Fault =
  | '503'
  /** The change is applied and the answer is a 503. */
  | '503-applied'
  /** Too many requests: refused before anything changes. */
  | '429'
  /** The edge is well and control-api does not answer, breaks, or is over its limit. */
  | 'api-down'
  | 'api-500'
  | 'api-429'
  /** The headers arrive, with their cookie, and the body does not. */
  | 'cut-body'
  /** The headers arrive, with their cookie, and the body stays on its way until somebody gives up. */
  | 'stall-body'
  /** The answer arrives whole, and its body is not JSON. */
  | 'garbled'
  | 'lost-before'
  | 'lost-after'
  /** No answer until somebody gives up; the server never sees it, or sees it and answers late. */
  | 'hang-before'
  | 'hang-after'
export type LockMode = 'ok' | 'absent' | 'rejects'
/** `full`: reads work and writes throw. `blocked`: everything throws. */
export type StorageMode = 'ok' | 'full' | 'blocked'
export type WorldOptions = {
  tabs: number
  locks: LockMode
  edgeAhead: number
  cookie: 'ana' | 'none'
  /**
   * When a request takes its cookie: when the script queues it (Chromium) or when it leaves the
   * browser (WebKit), where requests leave in the order in which they were queued.
   */
  cookieAt?: 'queued' | 'sent'
  storage?: StorageMode
}

const OUTAGES: Partial<Record<Fault, Outage>> = {
  'api-down': 'down',
  'api-500': '500',
  'api-429': '429',
}

/** Next's rewrite gives up on the edge here. */
export const PROXY_CUT_MS = 30_000
/** The browser attends a lock request at any moment before this: it does not keep one for seconds. */
const LOCK_ATTENDED_MS = 500

export type Request = {
  id: number
  tab: Tab
  method: string
  path: string
  cookie: Token | null
  body: any
  seq: number
  /** When it took its cookie. */
  leftSeq: number
  mono: number
  wall: number
  /**
   * The action whose code sent it. Without the lock the turns of one page overlap, and their
   * requests cannot be told apart by when they left. A renewal belongs to whoever opened it.
   */
  op: Op | null
  /** Sent by a turn of the coordinator, with or without the lock. */
  inTurn: boolean
  /** Sent by code that had the session lock at that moment. */
  locked: boolean
  /** A sign-out leaves first; this is when its page got the lock for it. */
  coveredSeq: number | null
  /** A sign-out not confirmed yet, as this page can know it. */
  fenced: boolean
  asksV2: boolean
  /** For whom it says it is, if it does. */
  expectedUser: string | null
  idempotencyKey: string | null
  keepalive: boolean
  credentials: string | undefined
  cache: string | undefined
  /** The browser no longer takes its answer. */
  dead: null | string
  settled: boolean
  /** When its own deadline cut it. */
  cutMono: number | null
  arrivedSeq: number | null
  status: number | null
  why: Refusal | null
  rotated: Token | null
  /** When its headers arrived, with their cookie. */
  landedSeq: number | null
  /** When the script of its page got its body. */
  readSeq: number | null
  garbled: boolean
}

export type Op = {
  id: number
  kind: string
  tab: Tab
  seq: number
  wall: number
  user: SessionUser | null
  right?: boolean
  outcome: any
  outcomeSeq: number | null
  outcomeMono: number
  outcomeWall: number
  /** What the page showed right after telling how it ended. */
  viewAfter: Tab['view'] | null
  /** Requests that had left when the click gave the control back. */
  sentInClick: Request[]
}

export type CookieWrite = {
  seq: number
  request: Request | null
  source: string
  before: Token | null
  after: Token | null
  locked: boolean
  /** The tab it came through; an external sign-in has no request that says it. */
  slot: number | null
}

type LockRequest = {
  id: number
  op: Op | null
  tab: Tab
  ifAvailable: boolean
  callback: (lock: unknown) => Promise<unknown>
  resolve: (value: any) => void
  reject: (error: unknown) => void
  aborted: boolean
}

export type Tab = {
  slot: number
  generation: number
  alive: boolean
  frozen: boolean
  /** It has been frozen at some point: its script ran late. */
  froze: boolean
  /** `unavailable`: it could not know whether there is a session. Try again, or sign out. */
  view: 'loading' | 'in' | 'signin' | 'unavailable'
  shown: SessionUser | null
  /** The person whose data the settings form shows, as its own read of `/me` brought them. */
  profile: SessionUser | null
  coordinator: SessionCoordinator
  inbox: (() => void)[]
  /** `sessionStorage`. */
  storage: Map<string, string>
  /** It went to another public page: the sign-in form is not there, and what it sent goes on. */
  elsewhere: boolean
  /** It signed out, and nothing has lifted the fence in its memory. */
  fencedInMemory: boolean
}

export type Seen = { seq: number } & (
  | ({ type: 'server'; request: Request | null } & { event: ServerEvent })
  | { type: 'ended'; tab: Tab; alive: User | null; excused: boolean }
  | { type: 'notice'; tab: Tab; me: SessionUser }
  | { type: 'reload'; tab: Tab }
  | { type: 'lock-asked'; tab: Tab; ifAvailable: boolean; granted: boolean | null; busy: boolean }
  | { type: 'lock-granted'; tab: Tab; mono: number }
  | { type: 'lock-released'; tab: Tab; mono: number }
  | { type: 'wait-expired'; tab: Tab; mono: number; stopped: boolean; turns: number }
  | { type: 'painted'; tab: Tab; page: SessionUser | null; me: SessionUser }
  | { type: 'shown'; tab: Tab; from: SessionUser | null; to: SessionUser; signedIn: boolean }
  | { type: 'logout-click'; tab: Tab; op: Op }
)

/** The answers that prove that the session behind the fence is gone or replaced. */
function liftsFence(path: string, body: any): boolean {
  if (!body) return false
  if (path === '/invitations/password-reset') return true
  if (path === '/auth/logout') return body.sessionPresented === true
  if (path === '/invitations/accept') return !body.replay
  return path === '/auth/password-login'
}

/**
 * The lock whose callback the running code belongs to, and the action. One for every world: with a
 * new one in each, a long run takes three times as long.
 */
const running = new AsyncLocalStorage<{ lock: LockRequest | null; op: Op | null }>()

export class World {
  seq = 0
  /** Milliseconds. The server's clock, what clients add to it, and the clock of their timers. */
  serverMs = 1_000_000_000
  wallOffset = 0
  mono = 0
  offline = false
  jar: Token | null = null
  /**
   * When the fence of the browser had to be up, by the clicks and the answers. The coordinator is
   * what is being judged, so nothing is decided by the mark it leaves in `localStorage`.
   */
  private readonly fences: { from: number; to: number | null; task: number }[] = []
  /** Everything between two `flush` happens at once, whatever order it is written in. */
  private task = 0
  readonly server: FakeServer
  readonly storage = new Map<string, string>()
  readonly tabs: Tab[] = []
  readonly everyTab: Tab[] = []
  readonly requests: Request[] = []
  readonly ops: Op[] = []
  readonly writes: CookieWrite[] = []
  readonly seen: Seen[] = []
  readonly faults: { path: string; fault: Fault }[] = []
  readonly counts = new Map<string, number>()
  private timers: { at: number; tab: Tab | null; fn: () => void }[] = []
  private held: LockRequest | null = null
  /** Every time somebody had the lock, and whether its page was frozen at some moment of it. */
  private readonly holds: { tab: Tab; to: number; stopped: boolean }[] = []
  private queue: LockRequest[] = []
  private serverRequest: Request | null = null
  private opSerial = 0

  constructor(
    readonly s: Scheduler,
    readonly options: WorldOptions
  ) {
    this.server = new FakeServer(
      () => this.serverMs / 1_000,
      [ANA, LUIS, INES],
      options.edgeAhead,
      event => {
        this.note({ type: 'server', event, request: this.serverRequest })
        if (event.type === 'rotated' && this.serverRequest) this.serverRequest.rotated = event.to
      }
    )
    // Ines was invited: she has an account and no password.
    this.server.passwordless.add(INES.id)
    if (options.cookie === 'ana') this.writeCookie(this.server.open(ANA), 'start', null, true)
    for (let slot = 0; slot < options.tabs; slot += 1) this.openTab(slot)
  }

  count(what: string): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1)
  }

  note(event: DistributiveOmit<Seen, 'seq'>): void {
    this.seen.push({ ...event, seq: ++this.seq } as Seen)
  }

  // ── Time ─────────────────────────────────────────────────────────────────

  wall = (): number => this.serverMs + this.wallOffset

  after(tab: Tab | null, ms: number, fn: () => void): () => void {
    const timer = { at: this.mono + ms, tab, fn }
    this.timers.push(timer)
    return () => {
      this.timers = this.timers.filter(t => t !== timer)
    }
  }

  private due(limit: number) {
    return this.timers
      .filter(t => t.at <= limit && !(t.tab && (!t.tab.alive || t.tab.frozen)))
      .sort((a, b) => a.at - b.at)[0]
  }

  async advance(ms: number): Promise<void> {
    const until = this.mono + ms
    for (;;) {
      const timer = this.due(until)
      const to = timer ? Math.max(timer.at, this.mono) : until
      this.serverMs += to - this.mono
      this.mono = to
      if (!timer) return
      this.timers = this.timers.filter(t => t !== timer)
      timer.fn()
      await this.flush()
    }
  }

  /** The computer sleeps: timers stop, the world does not. */
  sleep(ms: number, dropsNetwork: boolean): void {
    this.serverMs += ms
    if (!dropsNetwork) return
    for (const r of this.requests) {
      if (!r.settled && !r.dead) this.drop(r, 'sleep')
    }
  }

  flush(): Promise<void> {
    return new Promise(resolve =>
      setImmediate(() => {
        this.task += 1
        resolve()
      })
    )
  }

  async step(n: number): Promise<void> {
    for (let i = 0; i < n && this.s.count() > 0; i += 1) {
      await this.s.waitNext(1)
      await this.flush()
    }
  }

  /** Runs until nothing is on its way and no timer is left that could bring something. */
  async settle(): Promise<void> {
    await this.flush()
    for (let i = 0; i < 5_000; i += 1) {
      if (this.s.count() > 0) await this.step(1)
      else {
        const next = this.due(Infinity)
        if (!next) return
        await this.advance(Math.max(0, next.at - this.mono))
      }
    }
    throw new Error('the world does not come to rest')
  }

  private later(label: string, fn: () => void): void {
    void this.s.schedule(Promise.resolve(), label).then(fn)
  }

  // ── Browser ──────────────────────────────────────────────────────────────

  writeCookie(
    after: Token | null,
    source: string,
    request: Request | null,
    locked: boolean,
    slot = request?.tab.slot ?? null
  ): void {
    this.writes.push({ seq: ++this.seq, request, source, before: this.jar, after, locked, slot })
    this.jar = after
  }

  private toScript(tab: Tab, fn: () => void): void {
    if (!tab.alive) return
    if (tab.frozen) tab.inbox.push(fn)
    else fn()
  }

  private drop(r: Request, why: string): void {
    r.dead = why
    this.rejects.get(r)?.(new TypeError('Failed to fetch'))
  }
  private readonly rejects = new Map<Request, (error: unknown) => void>()

  private fetchFrom(tab: Tab, path: string, init: RequestInit): Promise<any> {
    if (!tab.alive) return new Promise(() => {})
    return new Promise((resolve, reject) => {
      const r: Request = {
        id: this.requests.length + 1,
        tab,
        method: String(init.method),
        path,
        cookie: this.jar,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        seq: ++this.seq,
        leftSeq: this.seq,
        mono: this.mono,
        wall: this.wall(),
        op: running.getStore()?.op ?? null,
        inTurn: init.signal !== undefined,
        locked: this.held !== null && running.getStore()?.lock === this.held,
        coveredSeq: null,
        fenced: this.fenceUp() || tab.fencedInMemory,
        asksV2: new Headers(init.headers).get('x-evenfire-session-contract') === 'v2',
        expectedUser: new Headers(init.headers).get('x-evenfire-expected-user'),
        idempotencyKey: new Headers(init.headers).get('idempotency-key'),
        keepalive: init.keepalive === true,
        credentials: init.credentials,
        cache: init.cache,
        dead: null,
        settled: false,
        cutMono: null,
        arrivedSeq: null,
        status: null,
        why: null,
        rotated: null,
        landedSeq: null,
        readSeq: null,
        garbled: false,
      }
      this.requests.push(r)
      // The script gets the headers first and the body, or its failure, apart.
      let deliver: ((text: string) => void) | null = null
      let fail = reject
      const headers = (status: number) =>
        this.toScript(tab, () => {
          const body = new Promise<string>((ok, no) => {
            deliver = ok
            fail = no
          })
          // Nobody may be reading it yet when it fails.
          body.catch(() => {})
          resolve({ status, statusText: '', text: () => body })
        })
      const settle = (fn: () => void) => {
        if (r.settled) return
        r.settled = true
        this.rejects.delete(r)
        cancelCut()
        this.toScript(tab, () => {
          r.readSeq = ++this.seq
          fn()
        })
      }
      this.rejects.set(r, error => settle(() => fail(error)))
      const cancelCut = this.after(null, PROXY_CUT_MS, () => {
        r.dead ??= 'proxy cut'
        // With the headers already sent, all that Next can do is to cut the body.
        if (r.landedSeq !== null) return settle(() => fail(new TypeError('terminated')))
        headers(504)
        settle(() => deliver!(''))
      })
      init.signal?.addEventListener('abort', () => {
        r.dead ??= 'deadline'
        if (!r.settled) r.cutMono = this.mono
        settle(() => fail(new DOMException('aborted', 'AbortError')))
      })

      const index = this.faults.findIndex(f => f.path === path)
      const fault = index < 0 ? null : this.faults.splice(index, 1)[0]!.fault
      const label = `${tab.slot}.${tab.generation} ${r.method} ${path} #${r.id}`
      const leave = () =>
        this.later(`${label} arrives`, () => {
          if (r.dead === 'never sent') return
          if (this.offline || fault === 'lost-before') return this.drop(r, 'network')
          if (fault === 'hang-before') return
          r.arrivedSeq = ++this.seq
          let answer: Answer
          const outage = fault && OUTAGES[fault]
          if (outage) {
            // Only a sign-in is limited by a route that answers in JSON.
            const kind = outage === '429' && path === '/auth/password-login' ? '429 json' : outage
            answer = this.server.fail(kind, r.method, path, r.cookie, r.body, r.expectedUser)
          } else if (fault === '503' || fault === '429') {
            answer = { status: Number(fault), body: { error: 'authority_unavailable' } }
            if (path === '/auth/logout') answer.cookie = null
          } else {
            this.serverRequest = r
            answer = this.server.handle(r.method, path, r.cookie, r.body, r.asksV2, r.expectedUser)
            this.serverRequest = null
            if (fault === '503-applied') answer = { status: 503, body: {} }
          }
          if (fault === 'lost-after') return this.drop(r, 'network')
          if (fault === 'hang-after') return
          this.later(`${label} headers ${answer.status}`, () => {
            if (r.dead && !(r.keepalive && r.dead !== 'network' && r.dead !== 'sleep')) return
            r.status = answer.status
            r.why = answer.why ?? null
            r.landedSeq = ++this.seq
            r.garbled = fault === 'garbled'
            if (answer.cookie !== undefined) this.writeCookie(answer.cookie, path, r, r.locked)
            headers(answer.status)
            if (fault === 'stall-body') return
            if (fault === 'cut-body') return this.drop(r, 'body cut')
            this.later(`${label} body`, () => {
              settle(() => {
                const text = r.garbled ? '<html>' : JSON.stringify(answer.body)
                // The invitation form deletes a dead cookie with the same request, and that says
                // nothing about a sign-out that somebody clicked.
                const counts = path !== '/auth/logout' || this.wasClicked(r)
                if (
                  counts &&
                  answer.status === 200 &&
                  liftsFence(path, r.garbled ? null : answer.body)
                ) {
                  tab.fencedInMemory = false
                  this.lowerFence()
                }
                deliver!(text)
              })
            })
          })
        })
      if (this.options.cookieAt !== 'sent') return leave()
      this.outbox.push({ r, leave })
      this.later('a queued request leaves', () => {
        const next = this.outbox.shift()!
        // A page takes with it what it had not sent yet.
        if (next.r.dead) return
        next.r.cookie = this.jar
        next.r.leftSeq = ++this.seq
        next.leave()
      })
    })
  }

  private readonly outbox: { r: Request; leave: () => void }[] = []

  fenceUp(): boolean {
    return this.fences.at(-1)?.to === null
  }
  /**
   * Whether a page may have seen the fence up since that moment. The page that lifts it does so a
   * little after reading the answer, in the same task, and another one may look in between.
   */
  private fenceSeen(since: number): boolean {
    return this.fences.some(f => f.to === null || f.to > since || f.task === this.task)
  }
  private raiseFence(): void {
    if ((this.options.storage ?? 'ok') === 'ok' && !this.fenceUp()) {
      this.fences.push({ from: ++this.seq, to: null, task: -1 })
    }
  }
  private lowerFence(): void {
    const up = this.fences.at(-1)
    if (up?.to !== null) return
    up.to = ++this.seq
    up.task = this.task
  }
  private wasClicked(r: Request): boolean {
    return this.ops.some(op => op.kind === 'logout' && op.sentInClick.includes(r))
  }
  /** The mark other pages read. */
  fenceLeft(): boolean {
    return this.storage.get('profile_logout_unconfirmed') === 'true'
  }

  // ── Web Locks ────────────────────────────────────────────────────────────

  lockIsHeld(): boolean {
    return this.held !== null
  }
  lockWaiters(): number {
    return this.queue.length
  }

  private locksFor(tab: Tab): SessionDeps['locks'] {
    if (this.options.locks === 'absent') return null
    if (this.options.locks === 'rejects') {
      return { request: async () => Promise.reject(new DOMException('no', 'SecurityError')) }
    }
    return {
      request: (_name, options, callback) =>
        new Promise((resolve, reject) => {
          const askedAt = this.mono
          const signOut = options.ifAvailable
            ? this.requests.filter(r => r.tab === tab && r.path === '/auth/logout').at(-1)
            : undefined
          const l: LockRequest = {
            id: ++this.seq,
            op: running.getStore()?.op ?? null,
            tab,
            ifAvailable: options.ifAvailable === true,
            callback,
            resolve,
            reject,
            aborted: false,
          }
          options.signal?.addEventListener('abort', () => {
            if (this.held === l) return
            l.aborted = true
            this.queue = this.queue.filter(q => q !== l)
            const during = this.holds.filter(h => h.to > askedAt)
            const stopped = during.some(h => h.stopped)
            this.note({
              type: 'wait-expired',
              tab,
              mono: this.mono,
              stopped,
              turns: during.length,
            })
            this.toScript(tab, () => reject(new DOMException('aborted', 'AbortError')))
          })
          let attended = false
          const attend = () => {
            if (attended) return
            attended = true
            cancelAttend()
            if (!tab.alive || l.aborted) return
            if (l.ifAvailable) {
              const free = !this.held && this.queue.length === 0
              this.note({ type: 'lock-asked', tab, ifAvailable: true, granted: free, busy: !free })
              if (free && signOut && !signOut.locked) signOut.coveredSeq = this.seq
              if (free) this.grant(l)
              else this.toScript(tab, () => void callback(null).then(resolve, reject))
              return
            }
            this.note({
              type: 'lock-asked',
              tab,
              ifAvailable: false,
              granted: null,
              busy: this.held !== null,
            })
            this.queue.push(l)
            this.next()
          }
          const cancelAttend = this.after(null, LOCK_ATTENDED_MS, attend)
          this.later(`${tab.slot}.${tab.generation} asks for the lock`, attend)
        }),
    }
  }

  private next(): void {
    if (this.held) return
    const l = this.queue.shift()
    if (l) this.grant(l)
  }

  private grant(l: LockRequest): void {
    this.held = l
    this.holds.push({ tab: l.tab, to: Infinity, stopped: l.tab.frozen })
    this.note({ type: 'lock-granted', tab: l.tab, mono: this.mono })
    const release = () => {
      if (this.held !== l) return
      this.held = null
      this.holds.at(-1)!.to = this.mono
      this.note({ type: 'lock-released', tab: l.tab, mono: this.mono })
      this.next()
    }
    this.toScript(l.tab, () => {
      running
        .run({ lock: l, op: l.op }, () => l.callback({}))
        .then(
          value => {
            release()
            l.resolve(value)
          },
          error => {
            release()
            l.reject(error)
          }
        )
    })
  }

  // ── Tabs ─────────────────────────────────────────────────────────────────

  private storageOf(map: () => Map<string, string>): SessionDeps['storage'] {
    const mode = this.options.storage ?? 'ok'
    const no = () => {
      throw new DOMException('no', mode === 'full' ? 'QuotaExceededError' : 'SecurityError')
    }
    return {
      getItem: key => (mode === 'blocked' ? no() : (map().get(key) ?? null)),
      setItem: (key, value) => (mode === 'ok' ? void map().set(key, value) : no()),
      removeItem: key => (mode === 'blocked' ? no() : void map().delete(key)),
    }
  }

  /** `kept`: the page of this slot loads again and keeps its `sessionStorage`. */
  openTab(slot: number, kept = false): Tab {
    const generation = (this.tabs[slot]?.generation ?? 0) + 1
    const tab: Tab = {
      slot,
      generation,
      alive: true,
      frozen: false,
      froze: false,
      view: 'loading',
      shown: null,
      profile: null,
      coordinator: null as never,
      inbox: [],
      storage: kept ? this.tabs[slot]!.storage : new Map(),
      elsewhere: false,
      fencedInMemory: false,
    }
    tab.coordinator = createSessionCoordinator({
      fetch: (path, init) => this.fetchFrom(tab, path.replace(/^\/api\/v1/, ''), init),
      issuanceHeaders: { 'x-evenfire-session-contract': 'v2' },
      locks: this.locksFor(tab),
      storage: this.storageOf(() => this.storage),
      tabStorage: this.storageOf(() => tab.storage),
      clock: {
        wall: this.wall,
        mono: () => this.mono,
        after: (ms, fn) => this.after(tab, ms, fn),
      },
      accountSwitch: {
        reload: () => {
          this.note({ type: 'reload', tab })
          // The navigation starts after the running script, like the browser's.
          this.later(`${slot}.${generation} reloads`, () => {
            if (!tab.alive) return
            this.closeTab(tab, 'reload', false)
            this.openTab(slot, true)
          })
        },
        announce: me => this.note({ type: 'notice', tab, me }),
      },
      onSessionEnded: () => {
        this.note({
          type: 'ended',
          tab,
          alive: this.server.alive(this.jar),
          // Since the last thing this page did or read: it may have seen the fence just before the
          // answer that lowers it.
          excused: this.fenceSeen(
            Math.max(
              ...this.ops.filter(o => o.tab === tab).map(o => o.seq),
              ...this.requests.filter(r => r.tab === tab).map(r => r.readSeq ?? 0)
            )
          ),
        })
        tab.view = 'signin'
        tab.shown = null
        tab.profile = null
      },
    })
    this.tabs[slot] = tab
    this.everyTab.push(tab)
    this.run('check', tab, () => tab.coordinator.checkSession())
    return tab
  }

  closeTab(tab: Tab, why: string, queuedDie: boolean): void {
    tab.alive = false
    tab.inbox = []
    for (const r of this.requests) {
      if (r.tab !== tab || r.settled || r.dead) continue
      r.dead = queuedDie && r.arrivedSeq === null ? 'never sent' : why
    }
    this.timers = this.timers.filter(t => t.tab !== tab)
    this.queue = this.queue.filter(l => l.tab !== tab)
    if (this.held?.tab === tab) {
      this.held = null
      this.holds.at(-1)!.to = this.mono
      this.note({ type: 'lock-released', tab, mono: this.mono })
      this.next()
    }
  }

  freeze(tab: Tab): void {
    tab.frozen = true
    tab.froze = true
    if (this.held?.tab !== tab) return
    this.holds.at(-1)!.stopped = true
    this.count('frozen with the lock')
  }

  thaw(tab: Tab): void {
    tab.frozen = false
    const inbox = tab.inbox
    tab.inbox = []
    for (const fn of inbox) fn()
  }

  /** Runs what a click does and records how it ended. */
  run(kind: string, tab: Tab, start: (op: Op) => Promise<any>, right?: boolean): Op {
    const op: Op = {
      id: ++this.opSerial,
      kind,
      tab,
      seq: ++this.seq,
      wall: this.wall(),
      user: tab.shown,
      right,
      outcome: null,
      outcomeSeq: null,
      outcomeMono: 0,
      outcomeWall: 0,
      viewAfter: null,
      sentInClick: [],
    }
    this.ops.push(op)
    if (kind === 'logout') {
      tab.view = 'signin'
      tab.shown = null
      tab.profile = null
      tab.fencedInMemory = true
      this.raiseFence()
      this.note({ type: 'logout-click', tab, op })
    }
    const before = this.requests.length
    const lock = running.getStore()?.lock ?? null
    const ended = running.run({ lock, op }, () => start(op))
    op.sentInClick = this.requests.slice(before)
    void ended.then(outcome => {
      op.outcome = outcome
      op.outcomeSeq = ++this.seq
      op.outcomeMono = this.mono
      op.outcomeWall = this.wall()
      this.show(op)
      op.viewAfter = tab.view
    })
    return op
  }

  pending(tab: Tab, kind: string): boolean {
    return this.ops.some(op => op.tab === tab && op.kind === kind && !op.outcome)
  }

  /** Who a page takes itself to belong to after an answer, which is all the coordinator tells it. */
  private ownerAfter(op: Op): SessionUser | null {
    const { tab, kind, outcome } = op
    const answered = (o: Op) => o.outcome?.kind === 'response' && o.outcome.status === 200
    const leaves = (o: Op) =>
      ['accept', 'reset', 'invitation-password'].includes(o.kind) &&
      answered(o) &&
      !o.outcome.body.replay
    if (!answered(op)) return tab.shown
    if (leaves(op)) return null
    if (kind === 'check' || kind === 'me') return outcome.body
    if (kind !== 'login') return tab.shown
    // The pages send one form at a time. Here two can overlap, and the other one had the last word.
    const left = this.ops.some(o => o.tab === tab && leaves(o) && o.outcomeSeq! > op.seq)
    return left ? tab.shown : (outcome.me ?? outcome.body.me)
  }

  private show(op: Op): void {
    const { tab, kind, outcome } = op
    // Signing in supersedes a check on its way, as the provider does today: its answer does not
    // replace the form, or the page would offer to sign out with a sign-in still in flight.
    if (tab.view === 'signin' && kind !== 'login' && this.pending(tab, 'login')) return
    const before = tab.shown
    const now = this.ownerAfter(op)
    if (now && now.id !== tab.shown?.id) {
      this.note({
        type: 'shown',
        tab,
        from: tab.shown,
        to: now,
        signedIn: kind === 'login' || this.pending(tab, 'login'),
      })
      tab.shown = now
    }
    if (now) {
      tab.view = 'in'
      if (kind === 'me' && outcome.status === 200) {
        this.note({ type: 'painted', tab, page: before ?? now, me: outcome.body })
        tab.profile = outcome.body
      }
      return
    }
    tab.shown = null
    tab.profile = null
    if (kind === 'check' && ['unavailable', 'rejected'].includes(outcome.kind)) {
      tab.view = 'unavailable'
    } else if (tab.view !== 'unavailable') tab.view = 'signin'
  }

  /** Tabs that are at the provider: they come back by themselves, and nobody opens them again. */
  readonly away = new Set<number>()

  /** Sign-in by navigation: the page unloads and the cookie comes with the redirect, no lock. */
  oidc(tab: Tab, user: User): void {
    this.closeTab(tab, 'navigation', false)
    this.away.add(tab.slot)
    this.later(`oidc ${user.id} answers`, () => {
      this.away.delete(tab.slot)
      this.writeCookie(this.server.open(user), 'oidc', null, false, tab.slot)
      this.storage.delete('profile_logout_unconfirmed')
      this.lowerFence()
      this.openTab(tab.slot, true)
    })
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
