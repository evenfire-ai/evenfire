import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import type { GfsKey, Uuid } from '../src/services/gfsWatch/keys.js'
import type { WatchConnection, WatchOpenOutcome } from '../src/services/gfsWatch/registry.js'
import { registryTestDatabase } from './helpers/gfsWatchRegistryEnv.js'
import type {
  BuiltRegistry,
  FakeSocket,
  GfscDecision,
  RegistryHarness,
  TestUser,
  TestV2Session,
} from './helpers/gfsWatchRegistryHarness.js'
import { type Loaded, loadHelpers } from './helpers/gfsWatchRegistryLoad.js'
import './realPostgres.requirement.ts'

// src/db.ts reads its connection string when first evaluated, and the
// harness and clock reach it through their static imports. They are loaded
// only after the static import of the env helper above has pointed the core
// pool at this suite's database; a static import would let the import sorter
// place them ahead of it.
let flushMicrotasks!: Loaded['flushMicrotasks'],
  createRegistryHarness!: Loaded['createRegistryHarness'],
  nextEv!: Loaded['nextEv'],
  quoteIdent!: Loaded['quoteIdent'],
  restInvariantViolations!: Loaded['restInvariantViolations'],
  sleep!: Loaded['sleep'],
  waitForListenerReady!: Loaded['waitForListenerReady']

// Model-based test of the GFS watch registry (§2–§3) on the real stack: real
// Postgres with the dedicated LISTEN and the real resource trigger, real
// sessions, mint and readGfsc, and a stand-in gfsc that answers with gfsc's
// own envelope. fc.scheduler decides the order in which the ancestry query,
// every mint and every gfsc read are let through; fc.commands interleaves
// opens, routed commands (valid, duplicated, out of order, forged), moves,
// renames, decision changes, client departures, T_auth, query failures and
// listener losses with them.
//
// Streams belong to V1 and V2 sessions and live on two registries over one
// database, so every command reaches a replica that does not own its stream.
// V2 commands go through the real PUT route, with the token the session has at
// that moment; forged ones are written to the channel. The wall clock starts at
// the real time, so a stream opened with a token about to expire closes.
//
// Reference model, deliberately trivial: a key may be `accepted` only if the
// op that accepted it read its resource as a 2xx under an `allow` decision,
// the key is of its resource's kind, and no ancestry change of its chain
// landed within the six seconds before that op started or while it ran. It is
// checked on every decision a stream wrote, closed streams included.
// Everything else is checked as an invariant at rest.
//
// Delivery safety is judged on what the client receives, not on registry
// state: every key of a `changed` frame must be `accepted` in the newest
// decision frame (`ready` or `subscriptions`) the client had received on that
// stream. A key added by a command whose decision has not arrived is not in
// that set, so the same check covers keys of the op in flight. Keys accepted
// by that decision and later denied by gfsc still count: nothing revokes a
// standing acceptance mid-stream, the reopen decides again.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
const RUNS = Number(process.env.GFS_WATCH_MODEL_RUNS ?? 25)
const SEED = process.env.GFS_WATCH_MODEL_SEED
const SHRINK = process.env.GFS_WATCH_MODEL_SHRINK === '1'
/** '0' leaves the fixed sequences out, to see what the random runs find alone. */
const FIXED = process.env.GFS_WATCH_MODEL_FIXED !== '0'

/** A V2 session and the instant it was ended. */
type V2Model = { user: TestUser; session: TestV2Session; endedEv: number | null }

type ConnModel = {
  user: TestUser
  v2: V2Model | null
  b: BuiltRegistry
  /** Virtual instant at which the token of the open expires. */
  expVt: number
  socket: FakeSocket
  outcome: WatchOpenOutcome | null
  conn: WatchConnection | undefined
  openKeys: GfsKey[]
  /** seq → keys and request id of every legitimate command sent. */
  puts: Map<number, { keys: GfsKey[]; r: string; ev: number }>
  openRequestId: string
  maxSeq: number
  lastSeqSeen: number
  /**
   * Decision frames with their event number and the instant their op started:
   * a delta queued behind an op in flight, or an open still authenticating,
   * starts later than the test asked for it.
   */
  decisions: { frame: Record<string, unknown>; ev: number; opStartVt: number | null }[]
  closing: { reason: string; ev: number; vt: number } | null
  lastFrameVt: number
  readyVt: number
  rotated: boolean
  /** `accepted` of the newest decision frame received, or null before `ready`. */
  lastAccepted: Set<GfsKey> | null
}

type Real = {
  /** The first of the two registries, whose clock the other follows. */
  b: BuiltRegistry
  bs: BuiltRegistry[]
  v2: V2Model[]
  wall0: number
  s: fc.Scheduler
  users: TestUser[]
  conns: ConnModel[]
  moves: { rid32: string; ev: number; vt: number }[]
  fixture: Fixture
  failures: string[]
  pParent: string
}

type Fixture = {
  p: string
  q: string
  f1: string
  f2: string
  g: string
  denied: string
  keys: GfsKey[]
  kindOf: Map<string, 'file' | 'dir'>
}

describeRealPostgres('GFS watch registry model (T-M2)', () => {
  let adminPool: Pool | undefined
  let h: RegistryHarness
  let users: TestUser[]
  let route: Awaited<ReturnType<RegistryHarness['mountPut']>>
  let unhandled: unknown[] = []
  const onUnhandled = (e: unknown) => unhandled.push(e)

  beforeAll(async () => {
    ;({
      flushMicrotasks,
      createRegistryHarness,
      nextEv,
      quoteIdent,
      restInvariantViolations,
      sleep,
      waitForListenerReady,
    } = await loadHelpers())
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(registryTestDatabase)}`)
    h = await createRegistryHarness(adminUrl!)
    users = [await h.createUser(), await h.createUser()]
    route = await h.mountPut()
    process.on('unhandledRejection', onUnhandled)
    process.on('uncaughtException', onUnhandled)
  }, 120_000)

  afterAll(async () => {
    try {
      process.off('unhandledRejection', onUnhandled)
      process.off('uncaughtException', onUnhandled)
      await route?.close()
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

  async function fixture(): Promise<Fixture> {
    const p = await h.tree.add('directory')
    const q = await h.tree.add('directory')
    const f1 = await h.tree.add('file', p)
    const f2 = await h.tree.add('file', p)
    const g = await h.tree.add('file')
    const denied = await h.tree.add('file', p)
    const missing = randomUUID()
    const kindOf = new Map<string, 'file' | 'dir'>([
      [h.toRid(p), 'dir'],
      [h.toRid(q), 'dir'],
      [h.toRid(f1), 'file'],
      [h.toRid(f2), 'file'],
      [h.toRid(g), 'file'],
      [h.toRid(denied), 'file'],
    ])
    return {
      p,
      q,
      f1,
      f2,
      g,
      denied,
      kindOf,
      keys: [
        h.key('dir', p),
        h.key('file', f1),
        h.key('file', f2),
        h.key('file', g),
        h.key('file', denied),
        h.key('file', missing),
        h.key('file', p),
        h.key('dir', q),
      ],
    }
  }

  const pick = (fx: Fixture, idx: number[]) => [
    ...new Set(idx.map(i => fx.keys[i % fx.keys.length]!)),
  ]

  function track(real: Real, m: ConnModel): void {
    const deniedKey = h.key('file', real.fixture.denied)
    m.socket.onFrame = (frame, ev) => {
      const vt = m.b.clock.now()
      if (frame.type === 'ready') m.readyVt = vt
      // An open that was running at the exp may still announce itself; it must close at once.
      else m.lastFrameVt = vt
      if (frame.type === 'stream.closing') {
        m.closing = { reason: String(frame.reason), ev, vt: m.b.clock.now() }
      }
      if (frame.type === 'ready' || frame.type === 'subscriptions') {
        // The decision is written before its op ends, so the op is still the connection's.
        const op = m.socket.conn?.op
        const opStartVt =
          frame.type === 'ready'
            ? m.socket.admittedVt
            : op?.kind === 'delta'
              ? op.srvDeadline - h.modules.registry.GFS_WATCH_DELTA_SERVER_DEADLINE_MS
              : null
        m.decisions.push({ frame, ev, opStartVt })
        m.lastAccepted = new Set(frame.accepted as GfsKey[])
      }
      if (frame.type !== 'changed') return
      for (const k of frame.keys as GfsKey[]) {
        if (k === deniedKey) real.failures.push(`S1: changed for denied ${k}`)
        if (!m.lastAccepted?.has(k)) {
          const d = m.decisions.at(-1)
          const seq = d ? (d.frame.type === 'ready' ? 0 : d.frame.seq) : 'none'
          real.failures.push(`S1: changed for ${k} not accepted by decision seq ${seq}`)
        }
      }
    }
  }

  const opsInFlight = (real: Real) =>
    real.bs.reduce((n, b) => n + b.registry.state.opsInFlight.size, 0)

  async function settleScheduler(real: Real, rounds = 400): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      if (real.s.count() > 0) await real.s.waitAll()
      await sleep(3)
      await flushMicrotasks()
      const opening = real.conns.some(c => c.outcome === null)
      if (real.s.count() === 0 && opsInFlight(real) === 0 && !opening) {
        await sleep(5)
        if (real.s.count() === 0 && opsInFlight(real) === 0) return
      }
    }
    throw new Error('model run did not reach rest')
  }

  /** Both clocks move alike, so one instant means the same on either registry. */
  async function advance(real: Real, ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 4_000) {
      await Promise.all(real.bs.map(b => b.advance(Math.min(4_000, left))))
    }
  }

  class OpenCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly user: number,
      readonly keys: number[],
      /** Index of a V2 session, two per user; without it, the V1 session. */
      readonly v2?: number,
      /** Opens with a token that has 20 s left. */
      readonly brief = false,
      readonly replica = 0
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const requestId = randomUUID()
      const v2 = this.v2 === undefined ? null : real.v2[this.user * 2 + this.v2]!
      if (v2 && v2.endedEv !== null) return
      const b = real.bs[this.replica]!
      // Counted on the virtual wall clock, which is ahead of the one that verifies the token.
      const left = 20 + Math.floor(real.b.clock.now() / 1_000)
      const brief = v2 && this.brief ? h.v2.expiringIn(v2.session, left) : null
      const holder = brief ?? v2?.session ?? real.users[this.user]!
      const exp = h.claimsOf(holder.token).exp as number
      const o = b.open(holder, pick(real.fixture, this.keys), { requestId })
      const m: ConnModel = {
        user: real.users[this.user]!,
        v2,
        b,
        expVt: exp * 1_000 - real.wall0,
        socket: o.socket,
        outcome: null,
        conn: undefined,
        openKeys: pick(real.fixture, this.keys),
        puts: new Map(),
        openRequestId: requestId,
        maxSeq: 0,
        lastSeqSeen: 0,
        decisions: [],
        lastAccepted: null,
        closing: null,
        lastFrameVt: 0,
        readyVt: 0,
        rotated: false,
      }
      track(real, m)
      real.conns.push(m)
      void o.outcome.then(out => {
        m.outcome = out
        m.conn = b.connOf(o.socket)
      })
      await sleep(2)
      m.conn = b.connOf(o.socket)
    }
    toString = () =>
      `Open(u${this.user}${this.v2 === undefined ? '' : ` v2 #${this.v2}`}${this.brief ? ', 20 s left' : ''}, r${this.replica}, ${this.keys})`
  }

  function connAt(real: Real, i: number): ConnModel | undefined {
    const ready = real.conns.filter(c => c.conn?.phase === 'ready')
    return ready.length ? ready[i % ready.length] : undefined
  }

  type PutVariant =
    | 'next'
    | 'dup'
    | 'older'
    | 'jump'
    | 'foreign'
    | 'gen'
    | 'sibling'
    | 'otherSv'
    | 'otherContract'
    | 'noIdentity'
    | 'bothIdentities'
    | 'raced'

  class PutCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly conn: number,
      readonly keys: number[],
      readonly variant: PutVariant
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const c = connAt(real, this.conn)
      if (!c?.conn) return
      const keys = pick(real.fixture, this.keys)
      const r = randomUUID()
      const { variant } = this
      let s = c.maxSeq + 1
      if (variant === 'dup') s = Math.max(1, c.maxSeq)
      if (variant === 'older') s = Math.max(1, c.maxSeq - 1)
      if (variant === 'jump') s = c.maxSeq + 2_000
      const binding = c.conn.binding
      const connId = c.conn.connId
      const wasReady = c.conn.phase === 'ready'
      const legit = ['next', 'dup', 'older', 'raced'].includes(variant)
      const own = c.v2
      const ended = own !== null && own.endedEv !== null
      // An ended session cannot send a command: its PUT is refused before the channel.
      const sent = legit && !(ended && own)
      if (sent) {
        c.maxSeq = Math.max(c.maxSeq, s)
        if (!c.puts.has(s)) c.puts.set(s, { keys, r, ev: nextEv() })
      }
      const identity =
        binding.sid === undefined
          ? { g: binding.authGeneration }
          : { sid: binding.sid, sv: binding.sv }
      const forge = (over: Record<string, unknown>) =>
        h.notifyForgedCmd({
          ...h.commandPayload({
            c: connId,
            s,
            u: binding.userId,
            ...identity,
            r: r as Uuid,
            keys: new Set(keys),
          } as never),
          ...over,
        })
      const other = real.v2.find(x => x.user.userId !== binding.userId && x.endedEv === null)
      const sibling = real.v2.find(
        x => x.user.userId === binding.userId && x !== own && x.endedEv === null
      )
      const none = { g: undefined, sid: undefined, sv: undefined }
      if (own === null) {
        const over: Partial<Record<PutVariant, Record<string, unknown>>> = {
          foreign: { u: real.users.find(x => x.userId !== binding.userId)!.userId },
          gen: { g: binding.authGeneration! + 1 },
          otherContract: { ...none, sid: sibling?.session.sid ?? randomUUID(), sv: 1 },
          noIdentity: none,
          bothIdentities: { sid: sibling?.session.sid ?? randomUUID(), sv: 1 },
          sibling: { ...none, sid: sibling?.session.sid ?? randomUUID(), sv: 1 },
          otherSv: { g: binding.authGeneration! + 1 },
        }
        await forge(over[variant] ?? {})
      } else if (variant === 'otherSv' || variant === 'gen') {
        await forge({ sv: binding.sv! + 1 })
      } else if (variant === 'otherContract') {
        const g = (await h.lifecycle.version(binding.userId))!.version
        await forge({ ...none, g })
      } else if (variant === 'noIdentity') {
        await forge(none)
      } else if (variant === 'bothIdentities') {
        const g = (await h.lifecycle.version(binding.userId))!.version
        await forge({ g })
      } else {
        const sender = variant === 'foreign' ? other : variant === 'sibling' ? sibling : own
        if (!sender) return
        const status = await route.put(
          sender.session.token,
          r,
          { connId, seq: s, keys },
          variant === 'raced' && !ended
            ? async () => {
                own.endedEv = nextEv()
                await h.v2.end(own.session, 'logout')
              }
            : null
        )
        const expected = ended && sender === own ? 401 : 202
        if (status !== expected) real.failures.push(`PUT ${variant} answered ${status}`)
        if (sender !== own) coverage.v2CommandsOfAnotherSession += 1
        if (variant === 'raced') coverage.v2PutRacedLogout += 1
      }
      const conn = c.conn
      const newest = Math.max(conn.lastSeq, conn.nextCmd?.seq ?? 0)
      if (!sent && variant !== 'jump') {
        coverage.refusedCommands += 1
        if (newest > c.maxSeq) {
          real.failures.push(`a refused ${variant} command moved ${connId} to seq ${newest}`)
        }
      }
      if (sent && wasReady && conn.phase === 'ready') {
        if (newest < s) {
          real.failures.push(
            `a valid ${variant} command, seq ${s}, was not taken${c.rotated ? ' after a rotation' : ''}`
          )
        }
        if (own && c.rotated && variant === 'next') coverage.v2PutAfterRotation += 1
      }
      if (c.conn.lastSeq < c.lastSeqSeen)
        real.failures.push(`I40: lastSeq decreased on ${c.conn.connId}`)
      c.lastSeqSeen = c.conn.lastSeq
      if (c.conn.lastSeq > c.maxSeq)
        real.failures.push(`I19/I40: lastSeq ${c.conn.lastSeq} beyond ${c.maxSeq}`)
    }
    toString = () => `Put(c${this.conn}, ${this.variant}, ${this.keys})`
  }

  /** Renews a V2 session; with `late`, past the overlap of the token its streams opened with. */
  class RotateCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly session: number,
      readonly late: boolean
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const v = real.v2[this.session]!
      if (v.endedEv !== null) return
      await h.v2.rotate(v.session, this.late)
      for (const c of real.conns) if (c.v2 === v) c.rotated = true
    }
    toString = () => `Rotate(#${this.session}${this.late ? ', overlap over' : ''})`
  }

  class EndOneCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly session: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      const v = real.v2[this.session]!
      if (v.endedEv !== null) return
      v.endedEv = nextEv()
      await h.v2.end(v.session, 'logout')
    }
    toString = () => `Logout(#${this.session})`
  }

  class MoveCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly toQ: boolean) {}
    check = () => true
    async run(_m: object, real: Real) {
      const { p, q } = real.fixture
      const target = this.toQ ? q : h.tree.root
      await h.tree.move(p, target)
      await h.barrier()
      // Same parent: the trigger reports no ancestry change (a = 0).
      if (real.pParent !== target) {
        real.moves.push({ rid32: h.toRid(p), ev: nextEv(), vt: real.b.clock.now() })
      }
      real.pParent = target
    }
    toString = () => `Move(P → ${this.toQ ? 'Q' : 'root'})`
  }

  class RenameCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly which: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      const fx = real.fixture
      const target = [fx.f1, fx.f2, fx.g, fx.p, fx.denied][this.which % 5]!
      await h.tree.rename(target)
      await h.barrier()
      // A denied key is indexed between its ancestry query and its read, so a
      // change landing in that window queues it for the next flush.
      const deniedKey = h.key('file', fx.denied)
      if (
        target === fx.denied &&
        real.conns.some(c => c.b.connOf(c.socket)?.pending.has(deniedKey))
      )
        coverage.deniedChangeQueued += 1
    }
    toString = () => `Rename(${this.which})`
  }

  class DecisionCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly which: number,
      readonly decision: GfscDecision
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      const fx = real.fixture
      h.decisions.set(h.toRid([fx.f1, fx.g, fx.p][this.which % 3]!), this.decision)
    }
    toString = () => `Decision(${this.which}, ${this.decision})`
  }

  class GoneCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly conn: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      const c = real.conns.length ? real.conns[this.conn % real.conns.length] : undefined
      c?.socket.emitGone()
    }
    toString = () => `Gone(${this.conn})`
  }

  class StepCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly n: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < this.n; i += 1) {
        if (real.s.count() > 0) await real.s.waitOne()
        await sleep(4)
      }
    }
    toString = () => `Step(${this.n})`
  }

  /** Waits until a boundary call is parked, so a fixed example steps it deterministically. */
  class ParkedCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < 200 && real.s.count() === 0; i += 1) await sleep(5)
    }
    toString = () => 'Parked'
  }

  class SettleCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < 50; i += 1) {
        if (real.s.count() > 0) await real.s.waitAll()
        await sleep(4)
        if (real.s.count() === 0 && opsInFlight(real) === 0) break
      }
    }
    toString = () => 'Settle'
  }

  class AdvanceCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly ms: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      // The flush about to fire holds a change for a key its op already
      // accepted but has not yet announced in a decision frame.
      const early = real.conns.some(c => {
        const conn = c.b.connOf(c.socket)
        if (!conn?.op) return false
        return [...conn.pending].some(
          k => conn.op!.added.has(k) && conn.keys.get(k)?.state === 'accepted'
        )
      })
      if (early && this.ms >= 250) coverage.inFlightChangeQueued += 1
      await advance(real, this.ms)
    }
    toString = () => `Advance(${this.ms})`
  }

  class CteFailCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      const gate = real.b.gates.cte
      gate.failWith = () => {
        gate.mode = 'pass'
        return new Error('Connection terminated unexpectedly')
      }
      gate.mode = 'fail'
    }
    toString = () => 'CteFail'
  }

  class ListenerLostCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      const terminated = await h.terminateListener()
      const anyReady = () => real.bs.some(b => b.registry.listenerReady())
      for (let i = 0; i < 400 && anyReady(); i += 1) await sleep(5)
      if (terminated !== real.bs.length || anyReady()) {
        real.failures.push(`harness: listener loss not induced (${terminated} backends ended)`)
        return
      }
      coverage.listenerLost += 1
      for (const b of real.bs) b.clock.advance(1_200)
      await waitForListenerReady(() => real.bs.every(b => b.registry.listenerReady()))
    }
    toString = () => 'ListenerLost'
  }

  const keyIdx = fc.array(fc.nat(7), { maxLength: 5 })
  const openV2 = fc
    .tuple(fc.nat(1), keyIdx, fc.nat(1), fc.constantFrom(true, false, false), fc.nat(1))
    .map(([u, k, i, brief, replica]) => new OpenCmd(u, k, i, brief, replica))
  const put = fc
    .tuple(
      fc.nat(3),
      keyIdx,
      fc.constantFrom<PutVariant>(
        ...['next', 'next', 'next', 'next', 'next', 'next', 'dup', 'older', 'jump'].map(
          v => v as PutVariant
        ),
        ...(['foreign', 'gen', 'sibling', 'otherSv', 'otherContract'] as const),
        ...(['noIdentity', 'bothIdentities', 'raced'] as const)
      )
    )
    .map(([c, k, v]) => new PutCmd(c, k, v))
  const commands = [
    openV2,
    openV2,
    openV2,
    fc.tuple(fc.nat(3), fc.boolean()).map(([x, late]) => new RotateCmd(x, late)),
    fc.tuple(fc.nat(3), fc.boolean()).map(([x, late]) => new RotateCmd(x, late)),
    fc.nat(3).map(x => new EndOneCmd(x)),
    fc.tuple(fc.nat(1), keyIdx).map(([u, k]) => new OpenCmd(u, k)),
    fc.constant(new SettleCmd()),
    fc.constant(new SettleCmd()),
    put,
    fc.boolean().map(b => new MoveCmd(b)),
    fc.nat(4).map(w => new RenameCmd(w)),
    fc
      .tuple(fc.nat(2), fc.constantFrom<GfscDecision>('allow', 'deny', 'unavailable'))
      .map(([w, d]) => new DecisionCmd(w, d)),
    fc.nat(3).map(c => new GoneCmd(c)),
    fc.integer({ min: 1, max: 6 }).map(n => new StepCmd(n)),
    fc.constantFrom(250, 6_000, 21_000).map(ms => new AdvanceCmd(ms)),
    fc.constant(new CteFailCmd()),
  ]

  function checkModel(real: Real): string[] {
    const v: string[] = []
    for (const m of real.conns) {
      const conn = m.conn
      const vt = m.b.clock.now()
      const end = Math.max(m.expVt, m.readyVt)
      if (m.lastFrameVt > end) v.push(`exp: a frame ${m.lastFrameVt - end} ms past the exp`)
      if (conn && conn.phase !== 'closed' && vt >= m.expVt) {
        v.push(`exp: open ${vt - m.expVt} ms past the exp of its token`)
      }
      if (m.closing?.reason === 'session_expired') {
        if (m.closing.vt < m.expVt) {
          v.push(`exp: session_expired ${m.expVt - m.closing.vt} ms before the exp`)
        } else coverage.closedAtExp += 1
      }
      if (
        m.v2 &&
        m.closing?.reason === 'reauthorize' &&
        real.moves.length === 0 &&
        m.v2.endedEv === null
      ) {
        v.push('renewal: reauthorize to a live session with no ancestry change')
      }
      if (m.outcome === null) v.push('I30: open did not resolve')
      if (
        m.outcome &&
        m.outcome.kind !== 'stream' &&
        conn &&
        m.b.registry.state.byConnId.get(conn.connId) === conn
      ) {
        v.push(`I30: ${m.outcome.kind} outcome but still admitted`)
      }
      if (!conn || conn.phase !== 'ready') continue
      // The effective set is a subset of the newest applied command's keys.
      const base = conn.lastSeq === 0 ? m.openKeys : m.puts.get(conn.lastSeq)?.keys
      if (!base) v.push(`I19: lastSeq ${conn.lastSeq} never sent legitimately`)
      for (const k of conn.keys.keys())
        if (base && !base.includes(k)) v.push(`I21: ${k} not in set ${conn.lastSeq}`)
      // Accepted at rest without being in the last decision frame: accepted
      // by no decision the client saw. What each frame decided is checked
      // over every connection in decisionViolations.
      const last = m.decisions.at(-1)?.frame.accepted as string[] | undefined
      for (const [k, rec] of conn.keys) {
        if (rec.state === 'accepted' && !last?.includes(k))
          v.push(`I6: ${k} accepted without a decision frame`)
      }
    }
    v.push(...decisionViolations(real))
    return v
  }

  /**
   * Each key a frame accepts that the previous frame of its connection did
   * not, with the op that decided it: keys are only accepted by the op that
   * added them, and every op that ends on an open stream writes a frame (a
   * retained user's delta writes none, but in this model retention only
   * ends by closing the stream, so no later frame can surface its keys).
   * Every connection counts, closed ones included: a stream that closes
   * afterwards (a listener loss, a reauthorize, the client leaving) does not
   * make a decision it streamed any less wrong.
   */
  function* newlyAccepted(real: Real) {
    for (const m of real.conns) {
      let previous = new Set<string>()
      for (const d of m.decisions) {
        const accepted = d.frame.accepted as string[]
        const seq = d.frame.type === 'ready' ? 0 : (d.frame.seq as number)
        for (const k of accepted) if (!previous.has(k)) yield { m, d, seq, k }
        previous = new Set(accepted)
      }
    }
  }

  /**
   * I6, I11 and S4 over every decision of every connection. Only P moves, so
   * a key's chain holds P exactly when its resource is P or under it; the
   * indexed chain is gone once the connection closes.
   */
  function decisionViolations(real: Real): string[] {
    const fx = real.fixture
    const underP = new Set<string>([fx.p, fx.f1, fx.f2, fx.denied].map(x => h.toRid(x)))
    const v: string[] = []
    for (const { m, d, seq, k } of newlyAccepted(real)) {
      const r32 = k.slice(k.lastIndexOf('/') + 1)
      const expectedKind = fx.kindOf.get(r32)
      if (expectedKind === undefined || !k.startsWith(`${expectedKind}:`))
        v.push(`I6/I11: ${k} accepted with wrong kind or missing`)
      // gfsc sees the resource, not the key, so an op holding both kinds of
      // a key (dir:P and file:P) reads it twice, and a decision change
      // between the two reads is legitimate: one read of each kind decides
      // its own key. Which one decided k is not observable, so one of them
      // must be a 2xx under `allow`; with a single read, that read.
      const opRequestId = seq === 0 ? m.openRequestId : m.puts.get(seq)?.r
      const ended = m.v2?.endedEv
      if (seq > 0 && ended && m.puts.get(seq)!.ev > ended) {
        v.push(`ended session: ${k} accepted by a command sent after the session ended`)
      }
      const reads = h.reads.filter(
        r => r.rid32 === r32 && r.requestId === opRequestId && r.seq < d.ev
      )
      if (!reads.some(r => r.status === 200 && r.decision === 'allow'))
        v.push(`I6: ${k} accepted at frame ev ${d.ev} after reads ${JSON.stringify(reads)}`)
      // Anchored where the op takes its snapshot of recent ancestry changes:
      // when it starts, not when the test sent its command. Without that
      // instant the window cannot be judged, and falling back to the
      // command's instant would judge it against the wrong one in silence.
      const vt = d.opStartVt
      if (vt === null) v.push(`oracle: ${String(d.frame.type)} ${seq} has no op start instant`)
      if (!underP.has(r32)) continue
      for (const mv of real.moves) {
        if (mv.ev < d.ev && vt !== null && mv.vt > vt - 6_000) {
          v.push(`I6/S4: ${k} accepted despite move ev ${mv.ev} before frame ev ${d.ev}`)
        }
      }
    }
    return v
  }

  const coverage = {
    accepted: 0,
    rejected: 0,
    deferred: 0,
    suspect: 0,
    subscriptions: 0,
    closedReady: 0,
    listenerLost: 0,
    changed: 0,
    deniedChangeQueued: 0,
    inFlightChangeQueued: 0,
    refusedCommands: 0,
    v2PutAfterRotation: 0,
    v2CommandsOfAnotherSession: 0,
    v2PutRacedLogout: 0,
    v2OnSecondReplica: 0,
    closedAtExp: 0,
  }
  const runsReaching: Record<string, number> = {}
  let runs = 0

  function recordCoverage(real: Real): void {
    for (const m of real.conns) {
      if (m.v2 && m.b !== real.b && m.decisions.length > 1) coverage.v2OnSecondReplica += 1
      for (const d of m.decisions) {
        coverage.accepted += (d.frame.accepted as unknown[]).length
        coverage.rejected += (d.frame.rejected as unknown[]).length
        coverage.deferred += (d.frame.deferred as unknown[]).length
        if ((d.frame.retryAfterMs as number) >= 6_000) coverage.suspect += 1
        if (d.frame.type === 'subscriptions') coverage.subscriptions += 1
      }
      if (m.socket.framesOf('stream.closing').length > 0) coverage.closedReady += 1
      coverage.changed += m.socket.framesOf('changed').length
    }
  }

  type Cmd = fc.AsyncCommand<object, Real>
  /** Prints as its commands, so a counterexample can be read and replayed. */
  class Program {
    constructor(readonly cmds: Cmd[]) {}
    [fc.toStringMethod] = () => this.cmds.map(String).join(', ')
  }
  const single = fc.oneof(...(commands as fc.Arbitrary<Cmd>[]))
  // A command says something only to a stream already open, and a listener loss closes them all.
  const block: fc.Arbitrary<Cmd[]> = fc.oneof(
    { weight: 12, arbitrary: single.map(c => [c]) },
    { weight: 8, arbitrary: openV2.map((c): Cmd[] => [c, new SettleCmd()]) },
    { weight: 8, arbitrary: put.map((c): Cmd[] => [c, new SettleCmd()]) },
    {
      weight: 6,
      arbitrary: fc
        .tuple(fc.nat(3), fc.boolean(), put)
        .map(([x, late, c]): Cmd[] => [new RotateCmd(x, late), c]),
    },
    {
      weight: 2,
      arbitrary: openV2.map(({ user, keys, v2, replica }): Cmd[] => [
        new OpenCmd(user, keys, v2, true, replica),
        new SettleCmd(),
        new AdvanceCmd(21_000),
      ]),
    },
    { weight: 1, arbitrary: fc.constant<Cmd[]>([new ListenerLostCmd()]) }
  )
  const program = fc
    .array(block, { minLength: 3, maxLength: 18 })
    .map(blocks => new Program(blocks.flat()))

  const seeded = () => fc.sample(fc.scheduler(), { seed: 1, numRuns: 1 })[0]!
  const asCmds = (cmds: Cmd[]) => new Program(cmds)
  // Fixed sequences that reach every decision and delivery path, so the
  // coverage check below does not depend on what the random runs happen to draw.
  const examples: [fc.Scheduler, Program][] = [
    // An ancestor moves while the open is parked in front of its ancestry
    // query, a delta follows, and the listener is lost with a stream open.
    [
      seeded(),
      asCmds([
        new OpenCmd(0, [1, 4]),
        new MoveCmd(true),
        new SettleCmd(),
        new PutCmd(0, [1, 3], 'next'),
        new SettleCmd(),
        new ListenerLostCmd(),
      ]),
    ],
    // The denied file is renamed after its ancestry query indexed it and
    // before gfsc refuses it: the flush that follows holds a change for a key
    // that ends rejected.
    [
      seeded(),
      asCmds([
        new OpenCmd(0, [1, 4]),
        new ParkedCmd(),
        new StepCmd(1),
        new ParkedCmd(),
        new RenameCmd(4),
        new SettleCmd(),
        new AdvanceCmd(250),
        new SettleCmd(),
      ]),
    ],
    // A delta adds two files; after the first read accepts one, both are
    // renamed and the flush window elapses before the second read answers.
    [
      seeded(),
      asCmds([
        new OpenCmd(0, [1]),
        new SettleCmd(),
        new PutCmd(0, [2, 3], 'next'),
        new ParkedCmd(),
        new StepCmd(1),
        new ParkedCmd(),
        new StepCmd(1),
        new ParkedCmd(),
        new StepCmd(1),
        new RenameCmd(1),
        new RenameCmd(2),
        new AdvanceCmd(250),
        new SettleCmd(),
        new RenameCmd(1),
        new AdvanceCmd(250),
        new SettleCmd(),
      ]),
    ],
    // A listener that has already pinged: its backend's last statement
    // is the ping, no longer the LISTEN.
    [
      fc.sample(fc.scheduler(), { seed: 2, numRuns: 1 })[0]!,
      asCmds([
        new OpenCmd(0, [1]),
        new SettleCmd(),
        new AdvanceCmd(6_000),
        new AdvanceCmd(6_000),
        new ListenerLostCmd(),
        new OpenCmd(1, [3]),
        new SettleCmd(),
      ]),
    ],
    // One delta reads P twice, for dir:P and for file:P, and P's
    // decision turns to deny between the two reads: dir:P is rightly
    // accepted although the op's last read of P was a deny.
    [
      fc.sample(fc.scheduler(), { seed: 11, numRuns: 1 })[0]!,
      asCmds([
        new OpenCmd(0, [1]),
        new SettleCmd(),
        new PutCmd(0, [0, 6], 'next'),
        new StepCmd(1),
        new StepCmd(1),
        new StepCmd(1),
        new DecisionCmd(2, 'deny'),
        new SettleCmd(),
      ]),
    ],
    // Renewals between commands on a stream of the second replica, commands of every other
    // identity, and a logout between the authentication of a command and its delivery.
    [
      seeded(),
      asCmds([
        new OpenCmd(0, [1], 0, false, 1),
        new SettleCmd(),
        new RotateCmd(0, true),
        new PutCmd(0, [1, 2], 'next'),
        new SettleCmd(),
        new RotateCmd(0, false),
        new PutCmd(0, [3], 'next'),
        new SettleCmd(),
        ...(
          [
            'sibling',
            'foreign',
            'otherSv',
            'otherContract',
            'noIdentity',
            'bothIdentities',
          ] as const
        ).map(v => new PutCmd(0, [2], v)),
        new SettleCmd(),
        new PutCmd(0, [2, 3], 'raced'),
        new SettleCmd(),
      ]),
    ],
    // Two streams of one session: the one opened with a token about to expire closes.
    [
      seeded(),
      asCmds([
        new OpenCmd(1, [1], 0, true),
        new OpenCmd(1, [3], 0),
        new SettleCmd(),
        new RotateCmd(2, true),
        new PutCmd(0, [2], 'next'),
        new SettleCmd(),
        new AdvanceCmd(21_000),
        new PutCmd(0, [2], 'next'),
        new SettleCmd(),
      ]),
    ],
  ]

  it('keeps I4, I6, I11, I17, I19, I20, I23–I26, I30, I40 and I42 under scheduled interleavings', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), program, async (s, { cmds }) => {
        h.decisions.clear()
        const wall0 = Date.now()
        const bs = [await h.build({ wall0 }), await h.build({ wall0 })]
        const b = bs[0]!
        runs += 1
        const coverage0 = { ...coverage }
        const v2: V2Model[] = []
        for (const user of [users[0]!, users[0]!, users[1]!, users[1]!]) {
          v2.push({ user, session: await h.v2.issue(user), endedEv: null })
        }
        const fx = await fixture()
        h.decisions.set(h.toRid(fx.denied), 'deny')
        const hook = (label: string) => s.schedule(Promise.resolve(label)).then(() => undefined)
        for (const { gates } of bs) {
          gates.cte.hook = gates.read.hook = gates.mint.hook = hook
        }
        const real: Real = {
          b,
          bs,
          v2,
          wall0,
          s,
          users,
          conns: [],
          moves: [],
          fixture: fx,
          failures: [],
          pParent: h.tree.root,
        }
        let stopped = false
        const stop = async () => {
          if (stopped) return
          stopped = true
          for (const x of bs) {
            x.gates.cte.hook = x.gates.read.hook = x.gates.mint.hook = null
            await x.stop()
          }
        }
        try {
          await fc.asyncModelRun(() => ({ model: {}, real }), cmds)
          b.gates.cte.mode = 'pass'
          await settleScheduler(real)
          await advance(real, 7_000)
          await settleScheduler(real)
          for (const x of bs) x.clock.advance(300)
          await settleScheduler(real)
          const closed = real.conns.flatMap(c =>
            c.conn && c.conn.phase === 'closed' ? [c.conn] : []
          )
          // The rest state and the model are read before stop, which closes
          // every stream; the socket checks after it, so its writes count.
          const atRest = [
            ...real.failures,
            ...bs.flatMap(x =>
              restInvariantViolations(
                x,
                closed.filter(c => real.conns.some(m => m.conn === c && m.b === x))
              )
            ),
            ...checkModel(real),
          ]
          recordCoverage(real)
          for (const [name, n] of Object.entries(coverage)) {
            if (n > coverage0[name as keyof typeof coverage]) {
              runsReaching[name] = (runsReaching[name] ?? 0) + 1
            }
          }
          await stop()
          const violations = [
            ...atRest,
            ...bs.flatMap(x => x.violations()),
            ...unhandled.map(e => `unhandled: ${String(e)}`),
          ]
          unhandled = []
          expect(violations).toEqual([])
        } finally {
          await stop()
        }
      }),
      {
        // fast-check counts the examples inside numRuns; add them back so the
        // number of random runs is the one requested.
        ...(SEED === undefined ? {} : { seed: Number(SEED) }),
        numRuns: RUNS + (FIXED ? examples.length : 0),
        endOnFailure: !SHRINK,
        ...(SHRINK ? { interruptAfterTimeLimit: 180_000 } : {}),
        verbose: 1,
        examples: FIXED ? examples : [],
      }
    )
    if (process.env.GFS_WATCH_MODEL_STATS) {
      writeFileSync(
        process.env.GFS_WATCH_MODEL_STATS,
        JSON.stringify({ runs, runsReaching, coverage }, null, 1)
      )
    }
    // Every decision path must have been exercised, or a green run proves little.
    // The fixed examples alone reach all of them, so this guards the harness
    // and the examples, not how widely the random runs happened to explore.
    if (FIXED) expect(Object.entries(coverage).filter(([, n]) => n === 0)).toEqual([])
  }, 900_000)
})
