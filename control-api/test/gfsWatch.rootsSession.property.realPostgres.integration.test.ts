import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import type { GfsKey, Uuid } from '../src/services/gfsWatch/keys.js'
import type { WatchOpenOutcome } from '../src/services/gfsWatch/registry.js'
import { registryTestDatabase } from './helpers/gfsWatchRegistryEnv.js'
import type {
  BuiltRegistry,
  FakeSocket,
  RegistryHarness,
  TestUser,
  TestV2Session,
} from './helpers/gfsWatchRegistryHarness.js'
import { type Loaded, loadHelpers } from './helpers/gfsWatchRegistryLoad.js'
import './realPostgres.requirement.ts'

// Loaded after the env helper has pointed the core pool at this suite's
// database; see gfsWatchRegistryLoad.ts.
let flushMicrotasks!: Loaded['flushMicrotasks'],
  createRegistryHarness!: Loaded['createRegistryHarness'],
  nextEv!: Loaded['nextEv'],
  quoteIdent!: Loaded['quoteIdent'],
  restInvariantViolations!: Loaded['restInvariantViolations'],
  sleep!: Loaded['sleep']

// Model-based test of the session hint and the roots window (sibling of T-M3)
// on the real registry: real Postgres with the real users, gfs_authz_changed
// and gfs_resource_changed triggers fed by real writes (revoke-all, password
// change and retirement through their services, renames and inserts of the
// tree), the confirmation and the grantee query on the real watch pool, real
// sessions. fc.scheduler decides when each confirmation and grantee query is
// let through; fc.commands interleaves opens, departures, true and forged
// session hints, unreadable ones, roots changes, failed confirmations,
// listener losses (E11) and clock advances with them.
//
// Every user has a V1 session and two V2 ones, and any of them can hold a
// stream. V2 sessions rotate, end one by one (which emits no hint), and are
// replaced by logins that purge the ended rows. The observation of an open is
// scheduled too, and so is the gap between it and `ready`, where only the hint
// can stop a stream without keys. The notifications can be kept back, so a hint
// can arrive long after its write, with opens, rotations and logins in between.
//
// Reference model, deliberately trivial: which user each lifecycle write
// moved, which users a rename reaches (the grants are fixed for the suite),
// and the instant of every frame.
//
// Checked at rest: I14 (a session_expired only after a real lifecycle write
// of that user; every stream admitted before such a write is closed; no
// changed or roots_changed written while the user is held), I35 (no hold, no
// pending reason, no confirmation in flight), I38 (every pending timer has
// its handle), the roots ceiling (two roots_changed of one stream are at
// least 2 s apart) and roots reach (a roots_changed only after a change the
// stream's principal lists). I36 and the handle half of I38 after every
// command.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

/** A V2 session of a user and the instant it ended, alone or with all the others. */
type V2Model = {
  session: TestV2Session
  endedEv: number | null
  closedEv: number | null
  /** Instants after which the tokens it had before no longer count. */
  supersededEvs: number[]
}

type ConnModel = {
  user: number
  v2: V2Model | null
  /** Just before the open was requested. */
  askedEv: number
  socket: FakeSocket
  keyless: boolean
  /** Between the observation of the open and its decision, held there by the scheduler. */
  gap: { from: number; to: number | null } | null
  outcome: WatchOpenOutcome | null
  evs: number[]
  times: number[]
}

type Real = {
  b: BuiltRegistry
  s: fc.Scheduler
  conns: ConnModel[]
  /** user → instants just before each real lifecycle write of it. */
  writes: { user: number; ev: number }[]
  /** Instants at which a confirmation failed or an unreadable hint arrived. */
  failEvs: number[]
  /**
   * Instants just before each roots change and once its write was dispatched,
   * with the users whose roots it changes.
   */
  rootsEvents: { ev: number; evAfter: number; users: Set<number> }[]
  retired: Set<number>
  /**
   * The registry observed at many instants: which users were retained (held,
   * or pending a reauthorization, either of which makes `send` drop a roots
   * notice) and whether no roots notice could still be on its way.
   */
  samples: { ev: number; held: Set<number>; rootsIdle: boolean }[]
  failures: string[]
  /** user → its two V2 sessions. */
  v2: V2Model[][]
  /** Virtual instants of the confirmation queries. */
  confirmedAt: number[]
  /** The same queries on the event counter. */
  confirmedEvs: number[]
}

const VICTIM = 3
/** '0' leaves the fixed sequences out, to see what the random runs find alone. */
const FIXED = process.env.GFS_WATCH_MODEL_FIXED !== '0'
/** The fixed `examples` of the property. */
const EXAMPLES = FIXED ? 11 : 0
const RUNS = Number(process.env.GFS_WATCH_MODEL_RUNS ?? 30)
const SEED = process.env.GFS_WATCH_MODEL_SEED
const SHRINK = process.env.GFS_WATCH_MODEL_SHRINK === '1'

describeRealPostgres('GFS watch session hint and roots window model', () => {
  let adminPool: Pool | undefined
  let h: RegistryHarness
  let resolveAuthority: typeof import('../src/gfs/externalAuthority.js').resolveExternalGfsAuthorityForSession
  let users: TestUser[]
  let dirs: string[]
  let file: string
  let linkingFlag: boolean
  let unhandled: unknown[] = []
  const onUnhandled = (e: unknown) => unhandled.push(e)

  beforeAll(async () => {
    resolveAuthority = (await import('../src/gfs/externalAuthority.js'))
      .resolveExternalGfsAuthorityForSession
    ;({
      flushMicrotasks,
      createRegistryHarness,
      nextEv,
      quoteIdent,
      restInvariantViolations,
      sleep,
    } = await loadHelpers())
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(registryTestDatabase)}`)
    h = await createRegistryHarness(adminUrl!)
    linkingFlag = h.modules.config.config.desktopGfsOperatorLinkingEnabled
    h.modules.config.config.desktopGfsOperatorLinkingEnabled = true
    users = [await h.createUser(), await h.createUser(), await h.createUser()]
    // User 2 is a linked operator; D0 is a root of user 0, D1 of the team (users 0 and 1).
    await h.authz.link(users[2]!.userId, await h.authz.createAdmin())
    const team = await h.authz.createTeam()
    await h.authz.join(team, users[0]!.userId)
    await h.authz.join(team, users[1]!.userId)
    dirs = [await h.tree.add('directory'), await h.tree.add('directory')]
    await h.authz.grant(dirs[0]!, 'user', users[0]!.userId)
    await h.authz.share(dirs[1]!, 'team', team)
    file = await h.tree.add('file', dirs[0])
    process.on('unhandledRejection', onUnhandled)
    process.on('uncaughtException', onUnhandled)
  }, 120_000)

  afterAll(async () => {
    try {
      process.off('unhandledRejection', onUnhandled)
      process.off('uncaughtException', onUnhandled)
      if (h) h.modules.config.config.desktopGfsOperatorLinkingEnabled = linkingFlag
      await h?.teardown()
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [registryTestDatabase]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(registryTestDatabase)}`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  const key = () => h.key('file', file) as GfsKey
  /** Users whose root listing a rename of D<i> changes. */
  const rootUsersOf = (dir: number) => new Set(dir === 0 ? [0] : [0, 1])
  const isOperator = (user: number) => user === 2

  // ─── Invariant predicates ────────────────────────────────────────────────

  function i36(b: BuiltRegistry): string[] {
    const st = b.registry.state
    const w = st.windows()
    const v: string[] = []
    const uids = new Set<Uuid>([
      ...st.holdUsers.keys(),
      ...w.sessionPending,
      ...w.failClosedPending,
      ...w.sessionConfirming.flatMap(u => [...u]),
    ])
    for (const uid of uids) {
      const expected =
        (w.sessionPending.has(uid) ? 1 : 0) +
        w.sessionConfirming.filter(u => u.has(uid)).length +
        (w.failClosedPending.has(uid) ? 1 : 0)
      const n = st.holdUsers.get(uid) ?? 0
      if (n !== expected) v.push(`I36: ${uid} held ${n}, reasons ${expected}`)
    }
    return v
  }

  const WINDOW_HANDLES = [
    'authzWindow',
    'expansionRetry',
    'failClosedTimer',
    'rootsWindow',
    'sessionWindow',
  ] as const

  function i38Handles(b: BuiltRegistry): string[] {
    const w = b.registry.state.windows()
    const v: string[] = []
    for (const name of WINDOW_HANDLES) {
      if ((w[name] !== null) !== b.clock.isPending(w[name])) v.push(`I38: ${name} handle/pending`)
    }
    for (const conn of b.registry.state.byConnId.values()) {
      const t = conn.timers.rootsTrailing
      if ((t !== null) !== b.clock.isPending(t)) v.push(`I38: ${conn.connId} rootsTrailing`)
    }
    return v
  }

  function i38Count(b: BuiltRegistry): string[] {
    const st = b.registry.state
    const w = st.windows()
    const l = st.listener
    let expected = 0
    for (const t of [l.pingInterval, l.echoInterval, l.tConnect, l.reconnectTimer]) {
      if (t !== null) expected += 1
    }
    for (const name of WINDOW_HANDLES) if (w[name] !== null) expected += 1
    for (const conn of st.byConnId.values()) {
      for (const t of Object.values(conn.timers)) if (t !== null) expected += 1
      if (conn.op) expected += (conn.op.tAuth ? 1 : 0) + (conn.op.tSrv ? 1 : 0)
    }
    const pending = b.clock.pendingCount()
    return pending === expected ? [] : [`I38: ${pending} timers pending, ${expected} handles`]
  }

  function i35(b: BuiltRegistry): string[] {
    const st = b.registry.state
    const w = st.windows()
    const v: string[] = []
    if (st.holdUsers.size > 0) v.push(`I35: holdUsers ${[...st.holdUsers.keys()]}`)
    if (w.sessionPending.size > 0) v.push('I35: sessionPending')
    if (w.failClosedPending.size > 0) v.push('I35: failClosedPending')
    if (w.sessionConfirming.length > 0) v.push('I35: confirmation in flight')
    return v
  }

  function quiet(b: BuiltRegistry): boolean {
    const w = b.registry.state.windows()
    const g = b.gates
    return (
      WINDOW_HANDLES.every(n => w[n] === null) &&
      w.sessionConfirming.length === 0 &&
      w.reauthUsers.size === 0 &&
      w.reauthConns.size === 0 &&
      [...b.registry.state.byConnId.values()].every(c => c.timers.rootsTrailing === null) &&
      [g.expansion, g.roots, g.session].every(x => x.calls === x.done)
    )
  }

  // ─── Retention intervals ─────────────────────────────────────────────────

  function sample(real: Real): void {
    const st = real.b.registry.state
    const w = st.windows()
    const held = new Set<number>()
    users.forEach((u, i) => {
      if ((st.holdUsers.get(u.userId) ?? 0) > 0 || w.reauthUsers.has(u.userId)) held.add(i)
    })
    for (const m of real.conns) {
      const conn = real.b.connOf(m.socket)
      if (conn && w.reauthConns.has(conn)) held.add(m.user)
    }
    const g = real.b.gates.roots
    const rootsIdle =
      w.rootsWindow === null &&
      g.calls === g.done &&
      [...st.byConnId.values()].every(c => c.timers.rootsTrailing === null)
    real.samples.push({ ev: nextEv(), held, rootsIdle })
  }

  /**
   * Intervals in which the user may have been retained. A hold starts and
   * ends between samples, so each run of held samples is widened to the
   * unheld samples around it: the interval can only be too long, never miss
   * a retention.
   */
  function heldIntervals(real: Real, user: number): [number, number][] {
    const out: [number, number][] = []
    let start: number | null = null
    let lastUnheld = 0
    for (const x of real.samples) {
      if (x.held.has(user)) {
        if (start === null) start = lastUnheld
      } else {
        if (start !== null) out.push([start, x.ev])
        start = null
        lastUnheld = x.ev
      }
    }
    if (start !== null) out.push([start, Number.POSITIVE_INFINITY])
    return out
  }

  /** From just before the change until no window, grantee query or trailing notice is left. */
  function flushSpan(real: Real, e: Real['rootsEvents'][number]): [number, number] {
    const end = real.samples.find(x => x.ev > e.evAfter && x.rootsIdle)?.ev
    return [e.ev, end ?? Number.POSITIVE_INFINITY]
  }

  // ─── Commands ────────────────────────────────────────────────────────────

  function track(real: Real, m: ConnModel): void {
    m.socket.onFrame = (f, ev) => {
      sample(real)
      m.evs.push(ev)
      m.times.push(real.b.clock.now())
      // I14: nothing a retention suppresses is written while the user is held.
      if (f.type === 'changed' || f.type === 'roots_changed') {
        const uid = users[m.user]!.userId
        if ((real.b.registry.state.holdUsers.get(uid) ?? 0) > 0) {
          real.failures.push(`I14: ${String(f.type)} written to held u${m.user}`)
        }
      }
    }
  }

  const alive = (v: V2Model) => v.endedEv === null && v.closedEv === null
  const newV2 = async (user: number): Promise<V2Model> => ({
    session: await h.v2.issue(users[user]!),
    endedEv: null,
    closedEv: null,
    supersededEvs: [],
  })

  /** Hands over what was kept, before anything that waits for a notification. */
  function flushHints(real: Real): void {
    if (real.b.notifications.kept() > 0) coverage.hintsDeliveredLate += 1
    real.b.notifications.deliver()
  }

  class OpenCmd implements fc.AsyncCommand<object, Real> {
    /** `v2` is the index of a V2 session of the user; without it, the V1 one. */
    constructor(
      readonly user: number,
      readonly v2?: number,
      readonly keyless = false
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      if (real.retired.has(this.user)) return
      const v2 = this.v2 === undefined ? null : real.v2[this.user]![this.v2]!
      if (v2 && !alive(v2)) return
      const askedEv = nextEv()
      const keyless = this.keyless || isOperator(this.user)
      const o = real.b.open(v2?.session ?? users[this.user]!, keyless ? [] : [key()])
      const m: ConnModel = {
        user: this.user,
        v2,
        askedEv,
        socket: o.socket,
        keyless,
        gap: null,
        outcome: null,
        evs: [],
        times: [],
      }
      track(real, m)
      real.conns.push(m)
      void o.outcome.then(out => {
        m.outcome = out
      })
      await sleep(2)
    }
    toString = () =>
      `Open(u${this.user}${this.v2 === undefined ? '' : `, v2 #${this.v2}`}${this.keyless ? ', no keys' : ''})`
  }

  /** Lets steps through until an open is held between its observation and `ready`. */
  class ReachGapCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < 200 && real.conns.some(c => c.outcome === null); i += 1) {
        if (real.conns.some(c => c.gap && c.gap.to === null)) return
        if (real.s.count() > 0) await real.s.waitOne()
        await sleep(3)
      }
    }
    toString = () => 'ReachGap'
  }

  /** Renews a V2 session; with `late`, past the overlap of the token it had. */
  class RotateCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly user: number,
      readonly v2: number,
      readonly late: boolean
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const v = real.v2[this.user]![this.v2]!
      if (!alive(v) || real.retired.has(this.user)) return
      if (this.late) v.supersededEvs.push(nextEv())
      await h.v2.rotate(v.session, this.late)
    }
    toString = () => `Rotate(u${this.user} #${this.v2}${this.late ? ', overlap over' : ''})`
  }

  /** Ends one V2 session: no trigger speaks for it. */
  class EndOneCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly user: number,
      readonly v2: number
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const v = real.v2[this.user]![this.v2]!
      if (!alive(v) || real.retired.has(this.user)) return
      v.endedEv = nextEv()
      await h.v2.end(v.session, 'logout')
    }
    toString = () => `Logout(u${this.user} #${this.v2})`
  }

  /** A new login in place of an ended V2 session; it purges every ended row of the user. */
  class LoginCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly user: number,
      readonly v2: number
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      if (real.retired.has(this.user) || alive(real.v2[this.user]![this.v2]!)) return
      real.v2[this.user]![this.v2] = await newV2(this.user)
    }
    toString = () => `Login(u${this.user} #${this.v2})`
  }

  /** Keeps every notification back until some are delivered. */
  class HoldHintsCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    run = async (_m: object, real: Real) => real.b.notifications.hold()
    toString = () => 'HoldHints'
  }
  class DeliverHintsCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    run = async (_m: object, real: Real) => {
      await sleep(3)
      flushHints(real)
    }
    toString = () => 'DeliverHints'
  }

  class GoneCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly conn: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      if (real.conns.length) real.conns[this.conn % real.conns.length]!.socket.emitGone()
    }
    toString = () => `Gone(${this.conn})`
  }

  class SettleOpensCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < 200 && real.conns.some(c => c.outcome === null); i += 1) {
        if (real.s.count() > 0) await real.s.waitOne()
        await sleep(3)
      }
    }
    toString = () => 'SettleOpens'
  }

  /** A real lifecycle write: the users trigger emits the hint. */
  class LifecycleCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly user: number,
      readonly writer: 'revoke-all' | 'password' | 'retire' | 'retire-kept',
      /** Signs the V2 sessions in again at once, which purges the rows just revoked. */
      readonly relogin = false
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const retires = this.writer === 'retire' || this.writer === 'retire-kept'
      const u = retires ? VICTIM : this.user
      if (real.retired.has(u)) return
      const ev = nextEv()
      real.writes.push({ user: u, ev })
      for (const v of real.v2[u]!) if (alive(v)) v.closedEv = ev
      const uid = users[u]!.userId
      if (retires) {
        await h.lifecycle.retire(uid, this.writer === 'retire-kept')
        real.retired.add(u)
      } else if (this.writer === 'password') await h.lifecycle.changePassword(uid)
      else await h.lifecycle.revokeAll(uid)
      if (this.relogin && !retires) {
        real.v2[u] = [await newV2(u), await newV2(u)]
        coverage.purgedBeforeHint += 1
      }
      if (!real.b.notifications.holding()) await h.barrier()
      if (!retires) users[u] = await h.reissue(users[u]!)
    }
    toString = () =>
      this.writer === 'retire' || this.writer === 'retire-kept'
        ? `${this.writer}(victim)`
        : `${this.writer}(u${this.user}${this.relogin ? ', and login' : ''})`
  }

  class ForgedHintCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly user: number,
      readonly state: 'active' | 'retired' | 'deleted',
      readonly delta: number
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      flushHints(real)
      const u = users[this.user]!
      const g = (await h.lifecycle.version(u.userId))?.version ?? 1
      const v = Math.max(1, g + this.delta)
      await h.writer.query(`SELECT pg_notify('gfs_watch_session', $1)`, [
        `${u.userId}:${this.state}:${v}`,
      ])
      await h.barrier()
    }
    toString = () =>
      `Forged(u${this.user}:${this.state}:g${this.delta >= 0 ? '+' : ''}${this.delta})`
  }

  class InvalidHintCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      flushHints(real)
      real.failEvs.push(nextEv())
      await h.writer.query(`SELECT pg_notify('gfs_watch_session', 'garbage')`)
      await h.barrier()
    }
    toString = () => 'InvalidHint'
  }

  class RenameCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly dir: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      flushHints(real)
      const ev = nextEv()
      await h.tree.rename(dirs[this.dir]!)
      await h.barrier()
      real.rootsEvents.push({ ev, evAfter: nextEv(), users: rootUsersOf(this.dir) })
    }
    toString = () => `Rename(D${this.dir})`
  }

  /** op = i: only the linked operator's listing changes. */
  class InsertCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      flushHints(real)
      const ev = nextEv()
      await h.tree.add('file', dirs[0])
      await h.barrier()
      real.rootsEvents.push({ ev, evAfter: nextEv(), users: new Set() })
    }
    toString = () => 'Insert'
  }

  class SessionFailCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly n: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      const gate = real.b.gates.session
      let left = this.n
      gate.failWith = () => {
        left -= 1
        if (left <= 0) gate.mode = 'pass'
        real.failEvs.push(nextEv())
        return new Error('Connection terminated unexpectedly')
      }
      gate.mode = 'fail'
    }
    toString = () => `SessionFail(${this.n})`
  }

  class ListenerLossCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      flushHints(real)
      const terminated = await h.terminateListener()
      for (let i = 0; i < 400 && real.b.registry.listenerReady(); i += 1) await sleep(5)
      if (terminated !== 1 || real.b.registry.listenerReady()) {
        real.failures.push(`harness: listener loss not induced (${terminated} backends ended)`)
        return
      }
      real.b.clock.advance(1_200)
      for (let i = 0; i < 1_000 && !real.b.registry.listenerReady(); i += 1) await sleep(5)
    }
    toString = () => 'ListenerLoss'
  }

  class AdvanceCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly ms: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      // The echo of the listener's ping is kept too: longer than this, it would look dead.
      if (this.ms > 600) flushHints(real)
      await real.b.advance(this.ms)
    }
    toString = () => `Advance(${this.ms})`
  }

  class StepCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly n: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < this.n; i += 1) {
        if (real.s.count() > 0) await real.s.waitOne()
        await sleep(3)
      }
    }
    toString = () => `Step(${this.n})`
  }

  // ─── Rest ────────────────────────────────────────────────────────────────

  /** No scheduled step, op, open, expansion, grantee query or confirmation in flight. */
  async function settle(real: Real, rounds = 300): Promise<void> {
    const g = real.b.gates
    const idle = () =>
      real.s.count() === 0 &&
      real.b.registry.state.opsInFlight.size === 0 &&
      !real.conns.some(c => c.outcome === null) &&
      [g.expansion, g.roots, g.session].every(x => x.calls === x.done) &&
      real.b.registry.state.windows().sessionConfirming.length === 0
    for (let i = 0; i < rounds; i += 1) {
      if (real.s.count() > 0) await real.s.waitAll()
      await sleep(3)
      await flushMicrotasks()
      sample(real)
      if (idle()) {
        await sleep(5)
        await flushMicrotasks()
        if (idle()) return
      }
    }
    throw new Error('model run did not reach rest')
  }

  async function rest(real: Real): Promise<void> {
    real.b.gates.session.mode = 'pass'
    await sleep(3)
    flushHints(real)
    await h.barrier()
    await settle(real)
    for (const ms of [300, 600, 2_100, 300, 5_100, 300]) {
      await real.b.advance(ms)
      await settle(real)
    }
    for (let i = 0; i < 20 && !quiet(real.b); i += 1) {
      await real.b.advance(600)
      await settle(real)
    }
    if (!quiet(real.b)) throw new Error('registry windows did not drain')
  }

  // ─── Reference model ─────────────────────────────────────────────────────

  function checkModel(real: Real, checked: { n: number }): string[] {
    const v: string[] = []
    for (const m of real.conns) {
      const conn = real.b.connOf(m.socket)
      const admitted = m.socket.admittedEv
      if (m.outcome === null) v.push('open did not resolve')
      const writesOfUser = real.writes.filter(w => w.user === m.user)
      const v2 = m.v2
      const isOpen = conn !== undefined && conn.phase !== 'closed'
      if (v2 && isOpen && (v2.closedEv !== null || real.retired.has(m.user))) {
        v.push(`closed session: v2 stream of u${m.user} open, its session closed at ${v2.closedEv}`)
      }
      if (v2 && isOpen && v2.endedEv !== null) coverage.v2OpenAfterLogout += 1
      if (
        v2 &&
        m.outcome?.kind === 'reply' &&
        m.outcome.status === 401 &&
        alive(v2) &&
        !real.retired.has(m.user) &&
        !v2.supersededEvs.some(e => e > m.askedEv)
      ) {
        v.push(`v2 open of a live session of u${m.user} answered 401`)
      }
      /** Whether a write before `ev` may have ended the session of this stream. */
      const endedBefore = (ev: number) =>
        v2
          ? [v2.closedEv, v2.endedEv].some(e => e !== null && e < ev)
          : writesOfUser.some(w => w.ev < ev)
      // I14 liveness: a stream admitted before a lifecycle write of its user is closed.
      for (const w of writesOfUser) {
        if (admitted !== null && admitted < w.ev && conn && conn.phase !== 'closed') {
          v.push(`I14: u${m.user} admitted at ${admitted} open after its write at ${w.ev}`)
        }
      }
      let lastRoots = Number.NEGATIVE_INFINITY
      m.socket.frames.forEach((f, i) => {
        const ev = m.evs[i] ?? 0
        if (f.type === 'stream.closing' && f.reason === 'session_expired') {
          // I14 safety: no hint, forged or not, ends a session the row keeps.
          if (!endedBefore(ev)) {
            v.push(`I14: session_expired to u${m.user} at ${ev} with no lifecycle write`)
          }
        }
        if (f.type === 'stream.closing' && f.reason === 'reauthorize') {
          const explained =
            real.failEvs.some(e => e < ev) || writesOfUser.some(w => w.ev < ev) || endedBefore(ev)
          if (!explained) v.push(`reauthorize to u${m.user} at ${ev} with no cause`)
        }
        if (f.type === 'roots_changed') {
          const t = m.times[i]!
          if (t - lastRoots < 2_000) v.push(`roots ceiling: u${m.user} ${t - lastRoots} ms apart`)
          lastRoots = t
          const reached = real.rootsEvents.some(
            e => e.ev < ev && (isOperator(m.user) || e.users.has(m.user))
          )
          if (!reached) v.push(`roots reach: u${m.user} at ${ev} with no change it lists`)
        }
      })
      // Roots liveness: a change the stream lists, after its ready, is announced
      // by rest, unless the user may have been retained while that change was
      // being flushed (a retained notice is dropped by design: the client
      // refetches its roots on every ready).
      const readyAt = m.socket.frames.findIndex(f => f.type === 'ready')
      const open = conn !== undefined && conn.phase !== 'closed'
      if (readyAt >= 0 && open) {
        const readyEv = m.evs[readyAt]!
        const held = heldIntervals(real, m.user)
        for (const e of real.rootsEvents) {
          if (e.ev <= readyEv || !(isOperator(m.user) || e.users.has(m.user))) continue
          const [from, to] = flushSpan(real, e)
          if (held.some(([a, z]) => a < to && z > from)) continue
          checked.n += 1
          const announced = m.socket.frames.some(
            (f, i) => f.type === 'roots_changed' && m.evs[i]! > e.ev
          )
          if (!announced) v.push(`roots liveness: u${m.user} never told of the change at ${e.ev}`)
        }
      }
    }
    return v
  }

  /** Liveness checks per run; the fixed examples must each make at least one. */
  const livenessPerRun: number[] = []

  const coverage = {
    sessionExpired: 0,
    reauthorizeOnFail: 0,
    confirmations: 0,
    falseHintsResolved: 0,
    rootsFrames: 0,
    operatorRoots: 0,
    listenerLost: 0,
    v2Expired: 0,
    v2KeptAfterFalseHint: 0,
    v2KeptAfterRotation: 0,
    v2OpenAfterLogout: 0,
    v1AndV2OfOneUser: 0,
    purgedBeforeHint: 0,
    hintsDeliveredLate: 0,
    retiredKept: 0,
    closedInOpeningGap: 0,
    confirmedInOpeningGap: 0,
  }
  /** Runs that reached each of the above. */
  const runsReaching: Record<string, number> = {}

  const userIdx = fc.nat(2)
  const v2Idx = fc.tuple(fc.nat(VICTIM), fc.nat(1))
  const lifecycle = fc
    .tuple(
      userIdx,
      fc.constantFrom('revoke-all', 'revoke-all', 'password', 'retire', 'retire-kept'),
      fc.boolean()
    )
    .map(([u, w, relogin]) => new LifecycleCmd(u, w as LifecycleCmd['writer'], relogin))
  const forged = fc
    .tuple(
      fc.nat(VICTIM),
      fc.constantFrom('active', 'retired', 'deleted'),
      fc.integer({ min: -1, max: 1 })
    )
    .map(([u, st, d]) => new ForgedHintCmd(u, st as 'active' | 'retired' | 'deleted', d))
  const commands = [
    fc.nat(VICTIM).map(u => new OpenCmd(u)),
    userIdx.map(u => new OpenCmd(u)),
    v2Idx.map(([u, i]) => new OpenCmd(u, i)),
    v2Idx.map(([u, i]) => new OpenCmd(u, i)),
    v2Idx.map(([u, i]) => new OpenCmd(u, i, true)),
    fc.tuple(v2Idx, fc.boolean()).map(([[u, i], late]) => new RotateCmd(u, i, late)),
    fc.tuple(v2Idx, fc.boolean()).map(([[u, i], late]) => new RotateCmd(u, i, late)),
    v2Idx.map(([u, i]) => new EndOneCmd(u, i)),
    v2Idx.map(([u, i]) => new LoginCmd(u, i)),
    fc.constant(new HoldHintsCmd()),
    fc.constant(new DeliverHintsCmd()),
    fc.constant(new SettleOpensCmd()),
    fc.constant(new SettleOpensCmd()),
    fc.nat(5).map(c => new GoneCmd(c)),
    lifecycle,
    forged,
    fc.constant(new InvalidHintCmd()),
    fc.nat(1).map(d => new RenameCmd(d)),
    fc.constant(new InsertCmd()),
    fc.integer({ min: 1, max: 2 }).map(n => new SessionFailCmd(n)),
    fc.constant(new ListenerLossCmd()),
    fc.constantFrom(250, 600, 2_000, 5_000).map(ms => new AdvanceCmd(ms)),
    fc.integer({ min: 1, max: 4 }).map(n => new StepCmd(n)),
  ]

  type Cmd = fc.AsyncCommand<object, Real>
  /** Prints as its commands, so a counterexample can be read and replayed. */
  class Program {
    constructor(readonly cmds: Cmd[]) {}
    [fc.toStringMethod] = () => this.cmds.map(String).join(', ')
  }
  // Single commands reach a confirmation in few runs, so the usual sequences are drawn whole too.
  const windowed = (c: Cmd): Cmd[] => [c, new AdvanceCmd(250), new StepCmd(2)]
  const block: fc.Arbitrary<Cmd[]> = fc.oneof(
    { weight: 6, arbitrary: fc.oneof(...(commands as fc.Arbitrary<Cmd>[])).map(c => [c]) },
    {
      weight: 2,
      arbitrary: v2Idx.map(([u, i]): Cmd[] => [new OpenCmd(u, i), new SettleOpensCmd()]),
    },
    {
      weight: 2,
      arbitrary: fc
        .tuple(v2Idx, fc.boolean())
        .map(([[u, i], settled]): Cmd[] => [
          new OpenCmd(u, i),
          ...(settled ? [new SettleOpensCmd()] : []),
          new RotateCmd(u, i, true),
        ]),
    },
    { weight: 2, arbitrary: forged.map(windowed) },
    { weight: 1, arbitrary: lifecycle.map(windowed) },
    { weight: 1, arbitrary: lifecycle.map((c): Cmd[] => [new HoldHintsCmd(), c]) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(v2Idx, fc.constantFrom('revoke-all', 'password', 'retire', 'retire-kept'))
        .map(([[u, i], writer]): Cmd[] => [
          new OpenCmd(writer.startsWith('retire') ? VICTIM : u, i, true),
          new ReachGapCmd(),
          new LifecycleCmd(u, writer as LifecycleCmd['writer']),
        ]),
    },
    {
      weight: 1,
      arbitrary: v2Idx.map(([u, i]): Cmd[] => [
        new OpenCmd(u, i, true),
        new ReachGapCmd(),
        new ForgedHintCmd(u, 'active', 1),
        new AdvanceCmd(250),
        new StepCmd(1),
      ]),
    }
  )
  const program = fc
    .array(block, { minLength: 3, maxLength: 14 })
    .map(blocks => new Program(blocks.flat()))

  const ex = (seed: number, cmds: unknown[]): [fc.Scheduler, Program] => [
    fc.sample(fc.scheduler(), { seed, numRuns: 1 })[0]!,
    new Program(cmds as Cmd[]),
  ]

  it('keeps I14, I35, I36, I38 and the roots ceiling under scheduled confirmations and grantee queries', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), program, async (s, { cmds }) => {
        // The victim is fresh in every run: its retirement is permanent.
        users[VICTIM] = await h.createUser()
        const b = await h.build({
          resolveAuthority: async a => {
            const resolved = await resolveAuthority(a)
            const m = real.conns.find(c => c.socket.conn?.authentication === a)
            if (m) m.gap = { from: nextEv(), to: null }
            if (scheduling) await hook('authority')
            if (m) m.gap!.to = nextEv()
            return resolved
          },
        })
        let scheduling = true
        const real: Real = {
          b,
          s,
          conns: [],
          writes: [],
          failEvs: [],
          rootsEvents: [],
          retired: new Set(),
          samples: [],
          failures: [],
          v2: [],
          confirmedAt: [],
          confirmedEvs: [],
        }
        for (let u = 0; u <= VICTIM; u += 1) real.v2.push([await newV2(u), await newV2(u)])
        const coverage0 = { ...coverage }
        const hook = (label: string) => {
          sample(real)
          return s.schedule(Promise.resolve(label)).then(() => {
            sample(real)
          })
        }
        b.gates.session.hook = label => {
          real.confirmedAt.push(b.clock.now())
          real.confirmedEvs.push(nextEv())
          return hook(label)
        }
        b.gates.observe.hook = hook
        b.gates.roots.hook = hook
        const confirm0 = b.gates.session.done
        let stopped = false
        const stop = async () => {
          if (stopped) return
          stopped = true
          b.gates.session.hook = null
          b.gates.roots.hook = null
          b.gates.observe.hook = null
          scheduling = false
          await b.stop()
        }
        try {
          const wrapped = cmds.map(c => ({
            check: () => true,
            run: async (m: object, r: Real) => {
              await c.run(m, r)
              await flushMicrotasks()
              sample(r)
              r.failures.push(...i36(r.b).map(x => `${x} after ${c.toString()}`))
              r.failures.push(...i38Handles(r.b).map(x => `${x} after ${c.toString()}`))
              r.failures.push(...i38Count(r.b).map(x => `${x} after ${c.toString()}`))
            },
            toString: () => c.toString(),
          }))
          await fc.asyncModelRun(() => ({ model: {}, real }), wrapped)
          await rest(real)
          sample(real)
          const checked = { n: 0 }
          const closed = real.conns.flatMap(c => {
            const conn = b.connOf(c.socket)
            return conn && conn.phase === 'closed' ? [conn] : []
          })
          // The rest state and the model are read before stop, which closes
          // every stream; the socket checks after it, so its writes count.
          const atRest = [
            ...real.failures,
            ...restInvariantViolations(b, closed),
            ...checkModel(real, checked),
            ...i35(b),
            ...i36(b),
            ...i38Handles(b),
            ...i38Count(b),
          ]
          livenessPerRun.push(checked.n)
          // One confirmation per window, however many users and streams it holds.
          real.confirmedAt.forEach((t, i) => {
            if (i > 0 && t - real.confirmedAt[i - 1]! < 250) {
              atRest.push(`cost: two confirmations ${t - real.confirmedAt[i - 1]!} ms apart`)
            }
          })
          for (const m of real.conns) {
            const reasons = m.socket.framesOf('stream.closing').map(f => f.reason)
            coverage.sessionExpired += reasons.filter(r => r === 'session_expired').length
            coverage.listenerLost += reasons.filter(r => r === 'listener_lost').length
            if (reasons.includes('reauthorize') && real.failEvs.length > 0) {
              coverage.reauthorizeOnFail += 1
            }
            const n = m.socket.framesOf('roots_changed').length
            coverage.rootsFrames += n
            if (isOperator(m.user)) coverage.operatorRoots += n
          }
          const confirmations = b.gates.session.done - confirm0
          coverage.confirmations += confirmations
          if (confirmations > 0 && real.writes.length === 0 && real.failEvs.length === 0) {
            coverage.falseHintsResolved += 1
          }
          for (const m of real.conns) {
            const conn = b.connOf(m.socket)
            if (!m.v2 || !conn) continue
            const { gap } = m
            if (
              m.keyless &&
              gap?.to &&
              real.writes.some(w => w.user === m.user && w.ev > gap.from && w.ev < gap.to!)
            ) {
              coverage.closedInOpeningGap += 1
            }
            // A stream means the hold was released, so the confirmation ended inside the gap.
            if (
              gap?.to &&
              m.outcome?.kind === 'stream' &&
              real.confirmedEvs.some(e => e > gap.from && e < gap.to!)
            ) {
              coverage.confirmedInOpeningGap += 1
            }
            if (m.socket.framesOf('stream.closing').some(f => f.reason === 'session_expired')) {
              coverage.v2Expired += 1
            }
            if (conn.phase !== 'ready') continue
            if (confirmations > 0) coverage.v2KeptAfterFalseHint += 1
            if (m.v2.supersededEvs.some(e => e > (m.socket.admittedEv ?? 0)) && confirmations > 0) {
              coverage.v2KeptAfterRotation += 1
            }
            if (real.conns.some(o => !o.v2 && o.user === m.user && o.socket.frames.length > 0)) {
              coverage.v1AndV2OfOneUser += 1
            }
          }
          if (
            real.retired.size > 0 &&
            (await h.lifecycle.version(users[VICTIM]!.userId)) !== null &&
            real.conns.some(m => m.v2 && m.user === VICTIM && m.socket.framesOf('ready').length > 0)
          ) {
            coverage.retiredKept += 1
          }
          for (const [name, n] of Object.entries(coverage)) {
            if (n > coverage0[name as keyof typeof coverage]) {
              runsReaching[name] = (runsReaching[name] ?? 0) + 1
            }
          }
          await stop()
          const violations = [
            ...atRest,
            ...b.violations(),
            ...unhandled.map(e => `unhandled: ${String(e)}`),
          ]
          unhandled = []
          expect(violations).toEqual([])
        } finally {
          await stop()
        }
      }),
      {
        ...(SEED === undefined ? {} : { seed: Number(SEED) }),
        numRuns: RUNS + EXAMPLES,
        endOnFailure: !SHRINK,
        ...(SHRINK ? { interruptAfterTimeLimit: 180_000 } : {}),
        verbose: 1,
        // Fixed sequences that reach every path whatever the random runs draw:
        // a false hint overlapping a true write with the confirmation held;
        // a failed confirmation and an unreadable hint; roots changes inside
        // the ceiling with the user held across the trailing; a listener loss
        // with a confirmation and a grantee query in flight; a retirement.
        examples: !FIXED
          ? []
          : [
              ex(7, [
                new OpenCmd(0),
                new OpenCmd(1),
                new OpenCmd(2),
                new SettleOpensCmd(),
                new ForgedHintCmd(0, 'retired', 0),
                new AdvanceCmd(250),
                new LifecycleCmd(0, 'revoke-all'),
                new StepCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
                new OpenCmd(0),
                new SettleOpensCmd(),
                new ForgedHintCmd(1, 'active', 1),
                new AdvanceCmd(600),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              ex(11, [
                new OpenCmd(0),
                new OpenCmd(1),
                new OpenCmd(2),
                new SettleOpensCmd(),
                new SessionFailCmd(1),
                new ForgedHintCmd(1, 'deleted', 0),
                new AdvanceCmd(250),
                new StepCmd(1),
                new InvalidHintCmd(),
                new AdvanceCmd(600),
                new OpenCmd(1),
                new SettleOpensCmd(),
                new LifecycleCmd(1, 'password'),
                new AdvanceCmd(250),
                new StepCmd(2),
                new AdvanceCmd(5_000),
                new StepCmd(2),
                // The fail-closed reopened everyone: a fresh stream to tell.
                new OpenCmd(2),
                new SettleOpensCmd(),
                new RenameCmd(0),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              ex(13, [
                new OpenCmd(0),
                new OpenCmd(2),
                new SettleOpensCmd(),
                new RenameCmd(0),
                new AdvanceCmd(250),
                new StepCmd(2),
                new ForgedHintCmd(0, 'retired', 0),
                new RenameCmd(1),
                new InsertCmd(),
                new AdvanceCmd(250),
                new StepCmd(1),
                new AdvanceCmd(2_000),
                new StepCmd(2),
                new RenameCmd(0),
                new AdvanceCmd(250),
              ]),
              // Hints and roots changes accumulating in one window each.
              ex(19, [
                new OpenCmd(0),
                new OpenCmd(1),
                new OpenCmd(2),
                new SettleOpensCmd(),
                new RenameCmd(1),
                new RenameCmd(0),
                new InsertCmd(),
                new AdvanceCmd(250),
                new StepCmd(2),
                new AdvanceCmd(2_000),
                new StepCmd(2),
                new ForgedHintCmd(1, 'retired', 0),
                new ForgedHintCmd(1, 'deleted', 0),
                new ForgedHintCmd(0, 'active', 1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              ex(17, [
                new OpenCmd(0),
                new OpenCmd(1),
                new OpenCmd(VICTIM),
                new SettleOpensCmd(),
                new ForgedHintCmd(0, 'retired', 0),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new ListenerLossCmd(),
                new OpenCmd(1),
                new SettleOpensCmd(),
                new StepCmd(3),
                new LifecycleCmd(0, 'retire'),
                new AdvanceCmd(600),
                new StepCmd(3),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              // A renewed session, a false hint and a true one that arrives after a login purged the
              // rows it speaks of; V1 and V2 streams of one user.
              ex(23, [
                new OpenCmd(0),
                new OpenCmd(0, 0),
                new OpenCmd(0, 1),
                new OpenCmd(1, 0),
                new SettleOpensCmd(),
                new RotateCmd(0, 0, true),
                new RotateCmd(1, 0, true),
                new ForgedHintCmd(0, 'retired', 0),
                new AdvanceCmd(250),
                new StepCmd(2),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
                new HoldHintsCmd(),
                new LifecycleCmd(0, 'revoke-all', true),
                new OpenCmd(0, 1),
                new SettleOpensCmd(),
                new DeliverHintsCmd(),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              // A retirement that keeps the user row and leaves its sessions unrevoked.
              ex(29, [
                new OpenCmd(VICTIM, 0),
                new OpenCmd(1, 1),
                new SettleOpensCmd(),
                new LifecycleCmd(0, 'retire-kept'),
                new AdvanceCmd(250),
                new StepCmd(2),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              // One session ends: its stream may stay until another hint of the user.
              ex(31, [
                new OpenCmd(1, 0),
                new OpenCmd(1, 1),
                new SettleOpensCmd(),
                new EndOneCmd(1, 0),
                new LoginCmd(1, 0),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              // A close-all between the authentication of an open and its observation, its hint late.
              ex(37, [
                new OpenCmd(1, 0),
                new SettleOpensCmd(),
                new HoldHintsCmd(),
                new OpenCmd(0, 0),
                new LifecycleCmd(0, 'password'),
                new StepCmd(2),
                new DeliverHintsCmd(),
                new AdvanceCmd(250),
                new StepCmd(2),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              // The same after the observation of an open without keys: only the hint is left.
              ex(41, [
                new OpenCmd(0, 0),
                new SettleOpensCmd(),
                new OpenCmd(1, 0, true),
                new ReachGapCmd(),
                new LifecycleCmd(1, 'revoke-all'),
                new SettleOpensCmd(),
                new AdvanceCmd(250),
                new StepCmd(2),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
              // A false hint in that gap, confirmed before the open ends.
              ex(43, [
                new OpenCmd(0, 0),
                new SettleOpensCmd(),
                new OpenCmd(1, 0, true),
                new ReachGapCmd(),
                new ForgedHintCmd(1, 'active', 1),
                new AdvanceCmd(250),
                new StepCmd(1),
                new SettleOpensCmd(),
                new RenameCmd(1),
                new AdvanceCmd(250),
                new StepCmd(2),
              ]),
            ],
      }
    )
    if (process.env.GFS_WATCH_MODEL_STATS) {
      writeFileSync(
        process.env.GFS_WATCH_MODEL_STATS,
        JSON.stringify({ runs: livenessPerRun.length, runsReaching, coverage }, null, 1)
      )
    }
    if (FIXED) expect(Object.entries(coverage).filter(([, n]) => n === 0)).toEqual([])
    // fast-check runs the examples first, in order.
    expect(livenessPerRun.slice(0, EXAMPLES)).toEqual(
      livenessPerRun.slice(0, EXAMPLES).map(n => Math.max(n, 1))
    )
    expect(livenessPerRun.length).toBeGreaterThan(EXAMPLES)
  }, 900_000)
})
