import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import {
  type MState,
  type Observed,
  type Operation,
  type Presented,
  type Step,
  adopt,
  differences,
  elapseStep,
  explain,
  loginChoose,
  loginClose,
  loginPurge,
  logoutJudge,
  logoutRevoke,
  overlapOver,
  readUser,
  renewStep,
  retireStep,
  revokeAllStep,
  useStep,
} from './helpers/userSessionV2Model.js'
import {
  type Flow,
  type Reply,
  type Row,
  type SessionUser,
  type UserSessionV2World,
  createUserSessionV2World,
  tick,
  userSessionV2Database,
} from './helpers/userSessionV2World.js'
import './realPostgres.requirement.ts'

// Model-based test of the V2 user session on the real control-api routes and a real Postgres.
// fc.commands interleaves logins, renewals, logouts, ordinary requests, close-all, retirements and
// the passing of time; fc.scheduler decides when each of their transactions starts, and a second
// connection can hold the session rows so that several of them queue on the lock.
//
// Reference model and the search that explains concurrent replies: helpers/userSessionV2Model.ts.
// On top of it, each invariant of the contract is checked on what the requests answered and on the
// rows at rest, so that a failure names the promise that broke.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip
const RUNS = Number(process.env.USER_SESSION_MODEL_RUNS ?? 40)
const SEED = process.env.USER_SESSION_MODEL_SEED
const SHRINK = process.env.USER_SESSION_MODEL_SHRINK === '1'
/** '0' leaves the fixed sequences out, to see what the random runs find alone. */
const FIXED = process.env.USER_SESSION_MODEL_FIXED !== '0'

const DAY = 86_400
const TOKEN_LIFE = 3_605
type Kind = 'renew' | 'logout' | 'use' | 'login' | 'revokeAll' | 'retire' | 'elapse'
/** The requests that judge the session whatever the age of the token. Any other refuses it. */
const JUDGES_EXPIRED: readonly Kind[] = ['renew', 'logout']
type Carrier = 'current' | 'prior' | 'old' | 'otherSv'

type Op = {
  kind: Kind
  label: string
  flow: Flow
  presented?: Presented
  /** What the token was at rest, before its batch. */
  worth?: 'current' | 'prior' | 'superseded' | 'unclear' | null
  over: boolean
  promise: Promise<unknown>
  reply?: Reply
  issued?: { sid: string; jti: string }
  expiresOff?: number
  keepRow?: boolean
  seconds?: number
  stamps: { enter: number; exit: number; wall: number }
  waitedForLock: boolean
}

type Chain = { claims: ReturnType<UserSessionV2World['claimsOf']>; jtis: string[] }

type Real = {
  u: SessionUser
  s: fc.Scheduler
  state: MState
  rows: Row[]
  ops: Op[]
  hold: Awaited<ReturnType<UserSessionV2World['holdRows']>> | null
  off: number
  chains: Map<string, Chain>
  issuedAt: Map<string, number>
  failures: string[]
  leaving: boolean
}

describeRealPostgres('V2 user session model', () => {
  let w: UserSessionV2World
  /** Runs in which each path was reached, and how many times over all of them. */
  const reached: Record<string, { runs: number; times: number }> = {}
  let hits = new Set<string>()
  const hit = (name: string) => {
    const r = (reached[name] ??= { runs: 0, times: 0 })
    r.times += 1
    if (!hits.has(name)) r.runs += 1
    hits.add(name)
  }
  let runs = 0

  let adminPool: Pool | undefined
  const database = userSessionV2Database()
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    w = await createUserSessionV2World(adminUrl!, database)
  }, 120_000)
  afterAll(async () => {
    try {
      if (process.env.USER_SESSION_MODEL_STATS) {
        writeFileSync(
          process.env.USER_SESSION_MODEL_STATS,
          JSON.stringify({ runs, reached }, null, 1)
        )
      }
      await w?.close()
      await adminPool?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  const now = (real: Real) => real.off + Date.now() / 1_000

  // ─── Batches ─────────────────────────────────────────────────────────────

  async function quiesce(real: Real): Promise<void> {
    for (const op of real.ops) {
      if ((await w.parked(op.flow, () => op.over)) === 'lock') op.waitedForLock = true
    }
  }

  async function release(real: Real): Promise<void> {
    const hold = real.hold
    if (!hold) return
    real.hold = null
    await hold.release()
    await quiesce(real)
  }

  function start(
    real: Real,
    op: Omit<Op, 'over' | 'promise' | 'stamps' | 'waitedForLock'>,
    work: () => Promise<unknown>
  ) {
    const full: Op = {
      ...op,
      over: false,
      waitedForLock: false,
      stamps: { enter: tick(), exit: 0, wall: 0 },
      promise: Promise.resolve(),
    }
    real.ops.push(full)
    full.promise = work()
      .then(
        () => {},
        e => {
          real.failures.push(`${op.label} threw ${String(e)}`)
        }
      )
      .then(() => {
        full.stamps.exit = tick()
        full.stamps.wall = Date.now()
        full.over = true
      })
    return full
  }

  const gated = (real: Real, over: Partial<Flow> = {}) =>
    w.newFlow({ gate: label => real.s.schedule(Promise.resolve(label)), ...over })

  /** Keeps a batch small enough to search every order of its steps. */
  async function room(real: Real): Promise<void> {
    if (real.ops.length >= 7 || real.ops.filter(o => !o.over).length >= 4) await rest(real)
  }

  /** Lets everything in flight finish and judges the batch. */
  async function rest(real: Real): Promise<void> {
    await release(real)
    for (let i = 0; real.ops.some(o => !o.over); i += 1) {
      if (real.s.count() > 0) await real.s.waitOne()
      await quiesce(real)
      if (i > 100) throw new Error('the batch did not reach rest')
    }
    if (real.ops.length === 0) return
    const ops = real.ops
    real.ops = []
    const before = real.rows
    const from = real.state
    const rows = await w.rows(real.u.userId)
    const wall = Date.now()
    const found = invariants(real, ops, before, rows)
    const ends = explain([from], ops.map(operationOf))
    if (ends.length === 0) found.push(`model: no order explains ${ops.map(describeOp).join('; ')}`)
    const gaps = ends.map(st => differences(st, rows, wall))
    const match = gaps.findIndex(g => g.length === 0)
    if (ends.length > 0 && match < 0) {
      found.push(
        `model: rows differ after ${ops.map(describeOp).join('; ')}: ${gaps[0]!.join(', ')}`
      )
    }
    cover(ops, before, rows)
    if (found.length > 0) {
      real.failures.push(...found)
      throw new Error(real.failures.join('\n'))
    }
    if (real.failures.length > 0) throw new Error(real.failures.join('\n'))
    real.rows = rows
    real.state = adopt(ends[match]!, rows, wall)
    for (const r of rows) {
      const jtis = real.chains.get(r.sid)?.jtis
      for (const jti of [r.prior_jti, r.current_jti]) {
        if (jtis && jti && !jtis.includes(jti)) {
          jtis.push(jti)
          real.issuedAt.set(jti, now(real) - (jti === r.current_jti ? r.issued_ago : 0))
        }
      }
    }
  }

  /** Refused for the age of its token, before the session is looked at. */
  const refusedByAge = (o: Op) => !!o.presented?.expired && !JUDGES_EXPIRED.includes(o.kind)

  const describeOp = (o: Op) =>
    `${o.label} -> ${o.reply?.status ?? 'done'} (${o.flow.txs.length} tx${o.waitedForLock ? ', waited' : ''})`

  const observedOf = (o: Op): Observed | null => {
    if (!o.reply) return { status: 200 }
    // Only an injected fault may answer 503, and its effect is judged on the rows.
    if (o.reply.status === 503 && (o.flow.cutTx !== undefined || o.flow.failTx !== undefined)) {
      return null
    }
    return {
      status: o.reply.status,
      ...(o.kind === 'renew' && o.reply.status === 200
        ? { jti: w.claimsOf(o.reply.body.token).jti }
        : {}),
      ...(o.kind === 'logout' && o.reply.status === 200 ? { revoked: o.reply.body.revoked } : {}),
    }
  }

  function operationOf(o: Op): Operation {
    const name = o.label
    const observed = observedOf(o)
    const whole = (run: Step['run']): Operation => ({
      name,
      observed,
      steps: [{ ...o.stamps, run }],
    })
    if (o.kind === 'elapse') return whole(elapseStep(o.seconds!))
    if (o.kind === 'retire') return whole(retireStep(o.keepRow!))
    if (o.kind === 'revokeAll') return whole(revokeAllStep)
    if (o.kind === 'login') {
      const { sid, jti } = o.issued!
      return {
        name,
        observed,
        steps: [loginPurge(sid), loginChoose(sid), loginClose(sid, jti)].map(run => ({
          ...o.stamps,
          run,
        })),
      }
    }
    const p = o.presented!
    if (refusedByAge(o)) {
      return whole((st, local) => [{ st, local, reply: { status: 401 } }])
    }
    // A step runs in the first transactions of its request, wherever later ones end: a request that
    // decides twice is judged on its first decision.
    const at = (i: number, run: Step['run']): Step[] => {
      const tx = o.flow.txs[i]
      if (!tx || tx.exit === null || o.flow.failTx === i) return []
      return [{ enter: tx.enter!, exit: tx.exit, wall: tx.exitWall!, run }]
    }
    if (o.kind === 'use')
      return { name, observed, steps: [...at(0, readUser), ...at(0, useStep(p))] }
    if (o.kind === 'renew') {
      const successor =
        o.reply!.status === 200
          ? w.claimsOf(o.reply!.body.token).jti
          : (o.flow.txs[0]?.appliedJti ?? null)
      return { name, observed, steps: [...at(0, readUser), ...at(0, renewStep(p, successor))] }
    }
    return {
      name,
      observed,
      steps: [...at(0, readUser), ...at(0, logoutJudge(p)), ...at(1, logoutRevoke(p))],
    }
  }

  // ─── Invariants of the contract ──────────────────────────────────────────

  const alive = (r: Row | undefined) => !!r && !r.revoked && r.idle_in > 0 && r.absolute_in > 0

  function invariants(real: Real, ops: Op[], before: Row[], after: Row[]): string[] {
    const v: string[] = []
    const row = (rows: Row[], sid: string) => rows.find(r => r.sid === sid)
    const elapsed = ops.some(o => o.kind === 'elapse')
    const userGone = real.leaving
    for (const r of before) {
      const next = row(after, r.sid)
      if (r.revoked && next && (!next.revoked || next.revocation_reason !== r.revocation_reason)) {
        v.push(
          `a revoked session changed: ${r.sid} was ${r.revocation_reason} and is ${next.revocation_reason}`
        )
      }
      if (
        r.revoked &&
        ops.some(o => o.kind === 'renew' && o.presented!.sid === r.sid && o.reply!.status === 200)
      ) {
        v.push(`a revoked session was renewed`)
      }
    }
    for (const r of after) {
      if (r.idle_in > r.absolute_in + 0.01) v.push(`${r.sid} idles past its absolute limit`)
    }
    for (const o of ops) {
      const p = o.presented
      if (!p) continue
      const status = o.reply!.status
      const txs = o.flow.txs
      const faulty = o.flow.cutTx !== undefined || o.flow.failTx !== undefined
      const next = row(after, p.sid)
      if (refusedByAge(o) && (status !== 401 || txs.length > 0)) {
        v.push(`expired token: ${o.label} answered ${status} with ${txs.length} transactions`)
      }
      // Without a transaction there is no step for the model to judge.
      if (!refusedByAge(o) && txs.length === 0) {
        v.push(`${o.label} answered ${status} without looking at the session`)
      }
      if (
        o.worth === 'superseded' &&
        !refusedByAge(o) &&
        status !== 503 &&
        !userGone &&
        alive(next)
      ) {
        v.push(`${o.label} presented a superseded token and the session lives`)
      }
      if (o.kind === 'logout' && status === 200 && !userGone && alive(next)) {
        v.push(`${o.label} answered 200 and the session lives`)
      }
      if (
        o.kind === 'renew' &&
        ops.length === 1 &&
        !faulty &&
        !userGone &&
        (o.worth === 'current' || o.worth === 'prior') &&
        alive(row(before, p.sid)) &&
        status !== 200
      ) {
        v.push(`${o.label} of a live session answered ${status}`)
      }
      if (o.kind === 'renew' && txs.length > 1) {
        v.push(`${o.label} took ${txs.length} transactions`)
        if (status === 401 && txs[1]!.writes.length > 0) {
          v.push(`${o.label} passed one decision and revoked in another`)
        }
      }
      if (o.kind === 'use' && status === 200) {
        if (txs.length !== 1 || txs[0]!.writes.length !== 1) {
          v.push(`${o.label} took ${txs.length} transactions, ${txs[0]?.writes.length} writes`)
        }
      }
      if (o.kind === 'logout') {
        const uses = txs.flatMap(t => t.writes).filter(x => /SET\s+last_used_at/.test(x))
        if (uses.length > 0) v.push(`${o.label} counted as a use`)
        if (txs.length > 2) v.push(`${o.label} took ${txs.length} transactions`)
      }
      if (o.kind === 'renew' && status === 200 && !elapsed) {
        const c = w.claimsOf(o.reply!.body.token)
        if (Math.abs(o.expiresOff!) > 2) {
          v.push(`renew: expiresInSeconds is ${o.expiresOff} s away from the token's exp`)
        }
        if (c.sid !== p.sid || c.sv !== p.sv) v.push(`renew: the successor changed sid or sv`)
      }
      if (status === 503) {
        if (!faulty) v.push(`${o.label} answered 503 with no fault`)
        if (
          o.kind === 'renew' &&
          (o.reply!.body.error !== 'session_backend_unavailable' ||
            o.reply!.headers.get('retry-after') !== '2')
        ) {
          v.push(`renew: 503 ${JSON.stringify(o.reply!.body)}`)
        }
      }
    }
    if (!elapsed) {
      for (const sid of new Set(ops.map(o => o.presented?.sid))) {
        const jtis = new Set(
          ops
            .filter(o => o.kind === 'renew' && o.presented!.sid === sid && o.reply!.status === 200)
            .map(o => w.claimsOf(o.reply!.body.token).jti)
        )
        if (jtis.size > 1) v.push(`${jtis.size} successors in one overlap`)
      }
    }
    return v
  }

  function cover(ops: Op[], before: Row[], after: Row[]): void {
    const reason = (rows: Row[], sid: string) => rows.find(r => r.sid === sid)?.revocation_reason
    const elapse13 = ops.find(o => o.kind === 'elapse' && o.seconds === 13)
    for (const o of ops) {
      const p = o.presented
      if (o.waitedForLock) hit(`${o.kind}: waited for the row`)
      if (o.kind === 'login') {
        if (after.length < before.length + ops.filter(x => x.kind === 'login').length)
          hit('login: purged')
        if (after.some(r => r.revocation_reason === 'session_limit')) hit('login: session limit')
      }
      if (!p) continue
      const ok = o.reply!.status === 200
      const age = p.expired ? 'expired' : 'valid'
      const closed = after.find(r => r.sid === p.sid && r.revocation_reason === 'session_limit')
      if (closed && reason(before, p.sid) === null) {
        if (closed.session_version === 3) {
          hit('login: closed the session it had chosen, ended meanwhile')
        } else if (after.some(r => r.used_ago > closed.used_ago + 2.5)) {
          hit(`login: closed the session it had chosen, ${o.kind} meanwhile`)
        }
      }
      if (
        reason(before, p.sid) === null &&
        reason(after, p.sid) === 'representation_reuse' &&
        after.length === before.length + 1 - before.filter(r => r.revoked).length &&
        before.filter(r => !r.revoked).length === 20 &&
        ops.some(x => x.kind === 'login') &&
        !after.some(r => r.revocation_reason === 'session_limit')
      ) {
        hit('login: closed none, because one ended after the purge')
      }
      if (o.kind === 'renew' && ok) {
        hit(`renew 200: ${age} ${o.worth === 'prior' ? 'prior' : 'current'}`)
        if (
          w.claimsOf(o.reply!.body.token).jti === before.find(r => r.sid === p.sid)?.current_jti
        ) {
          hit('renew 200: same successor in the overlap')
        }
      }
      if (
        ops.filter(x => x.kind === 'renew' && x.presented!.sid === p.sid).length > 1 &&
        o.kind === 'renew'
      ) {
        hit('renew: concurrent on one session')
      }
      if (
        o.worth === 'superseded' &&
        reason(before, p.sid) === null &&
        reason(after, p.sid) === 'representation_reuse' &&
        !refusedByAge(o)
      ) {
        hit(`reuse: ${o.kind} with a ${age} superseded token`)
      }
      if (
        o.waitedForLock &&
        elapse13 &&
        o.worth !== 'superseded' &&
        reason(after, p.sid) === 'representation_reuse'
      ) {
        hit('reuse: the overlap ended while waiting for the row')
      }
      if (
        o.waitedForLock &&
        reason(before, p.sid) === null &&
        !ok &&
        ['logout', 'security_event'].includes(reason(after, p.sid) ?? '')
      ) {
        hit('refused: revoked while waiting for the row')
      }
      if (refusedByAge(o)) hit(`refused: ${o.kind} with an expired token`)
      if (o.kind === 'logout' && ok) hit(`logout 200: ${age} ${o.worth}`)
      const [t1, t2] = o.flow.txs
      if (o.kind === 'logout' && t1?.exit && t2?.enter) {
        const between = ops.some(
          x =>
            x !== o &&
            x.stamps.wall > 0 &&
            (x.flow.txs[0]?.exit ?? x.stamps.exit) > t1.exit! &&
            (x.flow.txs[0]?.enter ?? x.stamps.enter) < t2.enter!
        )
        if (between) hit('logout: another operation between its transactions')
      }
      if (o.flow.cutTx !== undefined && o.reply!.status === 503) hit(`cut commit: ${o.kind}`)
      if (o.flow.failTx !== undefined && o.reply!.status === 503)
        hit(`failed transaction: ${o.kind}`)
      if (p.sv !== 1) hit('other sv')
      for (const limit of ['idle_expired', 'absolute_expired']) {
        if (reason(before, p.sid) === null && reason(after, p.sid) === limit) hit(limit)
      }
      if (ops.some(x => x.kind === 'retire')) hit('retirement concurrent with a request')
    }
    if (ops.length > 1) hit('batch with concurrency')
  }

  /** Prints as its commands, so a counterexample can be read and replayed. */
  class Program {
    constructor(readonly cmds: fc.AsyncCommand<object, Real>[]) {}
    toString = () => this.cmds.map(String).join(', ');
    [fc.toStringMethod] = () => this.toString()
  }

  // ─── Commands ────────────────────────────────────────────────────────────

  class PresentCmd implements fc.AsyncCommand<object, Real> {
    constructor(
      readonly kind: 'renew' | 'logout' | 'use',
      readonly session: number,
      readonly carrier: Carrier,
      readonly expired: boolean,
      readonly fault: 'none' | 'cut' | 'fail' = 'none'
    ) {}
    check = () => true
    async run(_m: object, real: Real) {
      await room(real)
      // A token of a session that ended says little, so most of them follow a new login.
      if (real.ops.length === 0 && !real.leaving && this.carrier !== 'otherSv') {
        const last = real.state.s[[...real.chains.keys()].at(-1)!]
        if (!last || last.revoked) {
          await new LoginCmd().run({}, real)
          await rest(real)
        }
      }
      const sids = [...real.chains.keys()]
      const sid = sids.at(-1 - (this.session % Math.min(2, sids.length)))!
      const chain = real.chains.get(sid)!
      const back = { current: 1, otherSv: 1, prior: 2, old: 3 }[this.carrier]
      const jti = chain.jtis.at(-back) ?? chain.jtis[0]!
      const age = Math.max(0, Math.floor(now(real) - real.issuedAt.get(jti)!))
      const ago = age + (this.expired ? 3_700 : 0)
      const sv = this.carrier === 'otherSv' ? 2 : 1
      const token = w.sign({ ...chain.claims, jti }, { ago, sv })
      const presented = { sid, jti, sv, expired: ago > TOKEN_LIFE }
      const last = this.kind === 'logout' ? 1 : 0
      const flow = gated(real, {
        sid,
        ...(this.fault === 'cut' ? { cutTx: last } : {}),
        ...(this.fault === 'fail' ? { failTx: last } : {}),
      })
      const model = real.state.s[sid]
      const unclear = real.ops.length > 0
      const worth =
        !model || model.revoked || sv !== 1
          ? null
          : jti === model.cur
            ? 'current'
            : jti === model.prior
              ? overlapOver(model, now(real)).length > 1
                ? 'unclear'
                : overlapOver(model, now(real))[0]
                  ? 'superseded'
                  : 'prior'
              : 'superseded'
      const op = start(
        real,
        {
          kind: this.kind,
          label: `${this.kind}(${this.carrier}${presented.expired ? ', expired' : ''}${this.fault === 'none' ? '' : `, ${this.fault}`})`,
          flow,
          presented,
          // Inside a batch only a superseded token keeps its worth whatever the others do.
          worth: unclear && worth !== 'superseded' ? 'unclear' : worth,
        },
        async () => {
          const r = await w.send(this.kind, token, flow).reply
          op.reply = r
          if (r.status === 200 && this.kind === 'renew') {
            op.expiresOff =
              w.claimsOf(r.body.token).exp -
              Math.floor(Date.now() / 1_000) -
              r.body.expiresInSeconds
          }
        }
      )
      await quiesce(real)
    }
    toString = () =>
      `${this.kind}(s${this.session}, ${this.carrier}${this.expired ? ', expired' : ''}${this.fault === 'none' ? '' : `, ${this.fault}`})`
  }

  class LoginCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly fill = false) {}
    check = () => true
    async run(_m: object, real: Real) {
      if (real.leaving) return
      await room(real)
      if (this.fill) await rest(real)
      const n = this.fill ? 20 - real.rows.filter(r => !r.revoked).length : 1
      for (let i = 0; i < n; i += 1) {
        const flow = this.fill ? w.newFlow() : gated(real)
        const op = start(real, { kind: 'login', label: 'login', flow }, async () => {
          const token = await w.run(flow, () => w.login(real.u))
          const claims = w.claimsOf(token)
          op.issued = { sid: claims.sid, jti: claims.jti }
          if (this.fill) return
          real.chains.set(claims.sid, { claims, jtis: [claims.jti] })
          real.issuedAt.set(claims.jti, now(real))
        })
        if (this.fill) {
          await op.promise
          if (real.ops.length >= 6) await rest(real)
        }
      }
      await quiesce(real)
    }
    toString = () => (this.fill ? 'fill to 20 sessions' : 'login')
  }

  class RevokeAllCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    async run(_m: object, real: Real) {
      if (real.leaving) return
      await room(real)
      const flow = gated(real)
      start(real, { kind: 'revokeAll', label: 'close all', flow }, () =>
        w.run(flow, () => w.sessions.revokeAllUserSessions(real.u.userId, 'security_event'))
      )
      await quiesce(real)
    }
    toString = () => 'close all'
  }

  class RetireCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly keepRow: boolean) {}
    check = () => true
    async run(_m: object, real: Real) {
      if (real.leaving) return
      // The login routes refuse a retired user before the producer used here; a login still in
      // flight would skip that refusal.
      if (real.ops.some(o => o.kind === 'login' && !o.over)) await rest(real)
      await room(real)
      real.leaving = true
      const flow = gated(real)
      start(
        real,
        {
          kind: 'retire',
          label: this.keepRow ? 'retire' : 'delete user',
          flow,
          keepRow: this.keepRow,
        },
        () => w.run(flow, () => w.retire(real.u.userId, this.keepRow))
      )
      await quiesce(real)
    }
    toString = () => (this.keepRow ? 'retire' : 'delete user')
  }

  class ElapseCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly seconds: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      // No request waits longer than the pool and the statement allow.
      if (this.seconds > 13) await rest(real)
      else await room(real)
      // Moving a row of a later login while holding the others can close a lock cycle with a
      // close-all. No writer of the service takes several rows without the lock of their user.
      const { hold } = real
      if (hold && (await w.rows(real.u.userId)).some(x => !hold.sids.has(x.sid))) await rest(real)
      const op = start(
        real,
        {
          kind: 'elapse',
          label: `${this.seconds} s pass`,
          flow: w.newFlow(),
          seconds: this.seconds,
        },
        async () => {
          await w.age(real.hold?.client ?? w.side, real.u.userId, this.seconds)
          real.off += this.seconds
        }
      )
      await op.promise
      // Judged at once when nothing else runs, so the next token's worth is known.
      if (!real.hold && real.ops.every(o => o.over)) await rest(real)
    }
    toString = () => `elapse(${this.seconds})`
  }

  class HoldCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly onlyEnded = false) {}
    check = () => true
    async run(_m: object, real: Real) {
      real.hold ??= await w.holdRows(real.u.userId, this.onlyEnded)
    }
    toString = () => (this.onlyEnded ? 'hold ended rows' : 'hold rows')
  }
  class ReleaseCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    run = (_m: object, real: Real) => release(real)
    toString = () => 'release rows'
  }
  class StepCmd implements fc.AsyncCommand<object, Real> {
    constructor(readonly n: number) {}
    check = () => true
    async run(_m: object, real: Real) {
      for (let i = 0; i < this.n && real.s.count() > 0; i += 1) {
        await real.s.waitOne()
        await quiesce(real)
      }
    }
    toString = () => `step(${this.n})`
  }
  class RestCmd implements fc.AsyncCommand<object, Real> {
    check = () => true
    run = (_m: object, real: Real) => rest(real)
    toString = () => 'rest'
  }

  type Cmd = fc.AsyncCommand<object, Real>
  const carrier = fc.constantFrom<Carrier>(
    ...['current', 'current', 'current', 'prior', 'prior', 'prior', 'old', 'old'].map(
      c => c as Carrier
    ),
    'otherSv'
  )
  const fault = fc.constantFrom<'none' | 'cut' | 'fail'>(
    ...Array.from({ length: 7 }, () => 'none' as const),
    'cut',
    'fail'
  )
  const present = (kind: 'renew' | 'logout' | 'use') =>
    fc
      .tuple(fc.constantFrom(0, 0, 0, 1), carrier, fc.boolean(), fault)
      .map(([s, c, e, f]) => new PresentCmd(kind, s, c, e, kind === 'use' ? 'none' : f))
  const request = fc.oneof(
    { weight: 5, arbitrary: present('renew') },
    { weight: 2, arbitrary: present('logout') },
    { weight: 2, arbitrary: present('use') }
  )
  const rotate = new PresentCmd('renew', 0, 'current', false)
  const list = (a: fc.Arbitrary<Cmd>) => a.map(c => [c])
  /** Several operations queued on the row, with time passing or not while they wait. */
  const queue = fc
    .tuple(
      fc.array(
        fc.oneof(
          { weight: 8, arbitrary: request as fc.Arbitrary<Cmd> },
          { weight: 1, arbitrary: fc.constant<Cmd>(new RevokeAllCmd()) },
          { weight: 1, arbitrary: fc.constant<Cmd>(new LoginCmd()) }
        ),
        { minLength: 1, maxLength: 3 }
      ),
      fc.constantFrom(0, 3, 13, 13),
      fc.integer({ min: 1, max: 4 })
    )
    .map(([cmds, seconds, steps]): Cmd[] => [
      new HoldCmd(),
      ...cmds,
      new StepCmd(steps),
      ...(seconds ? [new ElapseCmd(seconds)] : []),
      new ReleaseCmd(),
    ])
  const block: fc.Arbitrary<Cmd[]> = fc.oneof(
    { weight: 10, arbitrary: list(request) },
    { weight: 4, arbitrary: queue },
    { weight: 3, arbitrary: fc.constant<Cmd[]>([rotate, new RestCmd()]) },
    { weight: 2, arbitrary: fc.constant<Cmd[]>([rotate, new RestCmd(), new ElapseCmd(13)]) },
    {
      weight: 3,
      arbitrary: list(fc.constantFrom(3, 13, 13, 3_700, 3_700).map(s => new ElapseCmd(s))),
    },
    {
      weight: 1,
      arbitrary: list(fc.constantFrom(8 * DAY, 15 * DAY, 17 * DAY).map(s => new ElapseCmd(s))),
    },
    {
      weight: 1,
      arbitrary: fc.constant<Cmd[]>([
        new ElapseCmd(8 * DAY),
        new PresentCmd('use', 0, 'current', false),
        new ElapseCmd(8 * DAY),
        new PresentCmd('use', 0, 'current', false),
      ]),
    },
    { weight: 5, arbitrary: list(fc.integer({ min: 1, max: 3 }).map(n => new StepCmd(n))) },
    { weight: 4, arbitrary: list(fc.constant(new RestCmd())) },
    { weight: 1, arbitrary: list(fc.constant(new RevokeAllCmd())) },
    { weight: 1, arbitrary: list(fc.constantFrom(false, false, true).map(f => new LoginCmd(f))) },
    {
      weight: 1,
      arbitrary: list(fc.constantFrom(false, false, false, true, true).map(k => new RetireCmd(k))),
    }
  )
  const program = fc.array(block, { minLength: 4, maxLength: 16 }).map(b => new Program(b.flat()))

  const renew = (c: Carrier, expired = false, f: 'none' | 'cut' | 'fail' = 'none') =>
    new PresentCmd('renew', 0, c, expired, f)
  const logout = (c: Carrier, expired = false, f: 'none' | 'cut' | 'fail' = 'none') =>
    new PresentCmd('logout', 0, c, expired, f)
  const use = (c: Carrier, expired = false) => new PresentCmd('use', 0, c, expired)
  const at = (seconds: number) => new ElapseCmd(seconds)
  const calm = new RestCmd()
  // Fixed sequences that reach every path, so the coverage check does not depend on the draw.
  const fixed: fc.AsyncCommand<object, Real>[][] = [
    // A computer that wakes up: expired current, its retry, and a late copy.
    [
      at(3_700),
      renew('current'),
      calm,
      at(3),
      renew('prior', true),
      calm,
      at(13),
      renew('prior', true),
      calm,
    ],
    // The overlap ends while an accepted retry queues on the row.
    [
      renew('current'),
      calm,
      new HoldCmd(),
      renew('prior'),
      new StepCmd(1),
      at(13),
      new ReleaseCmd(),
      calm,
    ],
    // Several renewals of one token, and a logout and a close-all behind them.
    [
      new HoldCmd(),
      renew('current'),
      renew('current', true),
      logout('current'),
      new StepCmd(3),
      new ReleaseCmd(),
      calm,
      new LoginCmd(),
      calm,
      new HoldCmd(),
      renew('current'),
      new RevokeAllCmd(),
      use('current'),
      new StepCmd(3),
      calm,
      new LoginCmd(),
      calm,
    ],
    // A rotation and the end of its overlap between the two transactions of a logout.
    [logout('current', true), new StepCmd(1), renew('current'), new StepCmd(2), at(13), calm],
    [
      renew('current'),
      calm,
      logout('prior', true),
      calm,
      new LoginCmd(),
      calm,
      renew('current'),
      calm,
      at(13),
      logout('prior', true),
      calm,
    ],
    [
      renew('current'),
      calm,
      at(13),
      use('prior', true),
      calm,
      use('prior'),
      calm,
      new LoginCmd(),
      calm,
      use('current'),
      calm,
      renew('otherSv'),
      calm,
    ],
    [
      renew('current', false, 'cut'),
      calm,
      renew('prior'),
      calm,
      logout('current', true, 'fail'),
      calm,
      logout('current', true, 'cut'),
      calm,
    ],
    [
      at(5),
      new LoginCmd(true),
      at(5),
      new LoginCmd(),
      calm,
      at(8 * DAY),
      use('current'),
      calm,
      at(15 * DAY),
      renew('current'),
      calm,
    ],
    // The 21st login chooses the session used longest ago while its renewal is first in the queue
    // for the row, and a close-all waits behind the login.
    [
      at(5),
      new LoginCmd(true),
      calm,
      at(13),
      new HoldCmd(),
      renew('current', true),
      new StepCmd(1),
      new LoginCmd(),
      new StepCmd(1),
      new RevokeAllCmd(),
      new StepCmd(1),
      at(13),
      new ReleaseCmd(),
      calm,
    ],
    // The same login, when what comes first for that session is an ordinary request.
    [
      at(5),
      new LoginCmd(true),
      calm,
      at(13),
      new HoldCmd(),
      use('current'),
      new StepCmd(1),
      new LoginCmd(),
      new StepCmd(1),
      new ReleaseCmd(),
      calm,
    ],
    // The same, when it is a superseded token, which ends that session first.
    [
      renew('current'),
      calm,
      at(13),
      renew('current'),
      calm,
      at(13),
      new LoginCmd(true),
      calm,
      at(13),
      new HoldCmd(),
      renew('old'),
      new StepCmd(1),
      new LoginCmd(),
      new StepCmd(1),
      new ReleaseCmd(),
      calm,
    ],
    // The same, when that session turns out to have been idle for too long.
    [
      at(5),
      new LoginCmd(true),
      calm,
      at(15 * DAY),
      new HoldCmd(),
      renew('current'),
      new StepCmd(1),
      new LoginCmd(),
      new StepCmd(1),
      new ReleaseCmd(),
      calm,
    ],
    // A session ends after the login deleted the ended ones and before it counts the rest, so it
    // closes none, and the row of the one that ended stays.
    [
      new LoginCmd(true),
      calm,
      renew('current'),
      calm,
      at(13),
      new LoginCmd(),
      calm,
      renew('current'),
      calm,
      at(13),
      renew('current'),
      calm,
      at(13),
      new HoldCmd(true),
      new LoginCmd(),
      new StepCmd(1),
      renew('old'),
      new StepCmd(1),
      new ReleaseCmd(),
      calm,
    ],
    [
      at(8 * DAY),
      use('current'),
      calm,
      at(8 * DAY),
      use('current'),
      calm,
      at(8 * DAY),
      use('current'),
      calm,
      at(8 * DAY),
      renew('current'),
      calm,
    ],
    [
      new HoldCmd(),
      renew('current'),
      new StepCmd(1),
      new RetireCmd(true),
      new StepCmd(1),
      new ReleaseCmd(),
      calm,
      renew('current'),
      calm,
    ],
    [
      renew('current'),
      use('current'),
      new RetireCmd(false),
      new StepCmd(3),
      calm,
      renew('current', true),
      calm,
    ],
    [
      renew('current'),
      calm,
      at(13),
      logout('prior'),
      calm,
      new LoginCmd(),
      calm,
      logout('current'),
      calm,
      new LoginCmd(),
      calm,
      renew('current'),
      calm,
      logout('prior'),
      calm,
    ],
  ]

  it('keeps the session contract under scheduled transactions', async () => {
    const seeded = (seed: number) => fc.sample(fc.scheduler(), { seed, numRuns: 1 })[0]!
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), program, async (s, { cmds }) => {
        runs += 1
        hits = new Set()
        const u = await w.newUser()
        const real: Real = {
          u,
          s,
          state: { off: 0, user: 'active', s: {} },
          rows: [],
          ops: [],
          hold: null,
          off: 0,
          chains: new Map(),
          issuedAt: new Map(),
          failures: [],
          leaving: false,
        }
        try {
          await fc.asyncModelRun(() => ({ model: {}, real }), [new LoginCmd(), calm, ...cmds, calm])
        } finally {
          // A failed batch may leave requests behind a gate or a held row.
          await real.hold?.release().catch(() => {})
          for (let i = 0; i < 200 && real.ops.some(o => !o.over); i += 1) {
            if (s.count() > 0) await s.waitOne()
            else await new Promise(r => setTimeout(r, 5))
          }
        }
      }),
      {
        ...(SEED === undefined ? {} : { seed: Number(SEED) }),
        numRuns: RUNS + (FIXED ? fixed.length : 0),
        ...(SHRINK ? { interruptAfterTimeLimit: 120_000 } : {}),
        endOnFailure: !SHRINK,
        verbose: 1,
        examples: (FIXED ? fixed : []).map((cmds, i) => [seeded(i + 1), new Program(cmds)]),
      }
    )
    if (FIXED) expect(PATHS.filter(p => !reached[p])).toEqual([])
  }, 1_800_000)

  const PATHS = [
    'login: closed the session it had chosen, renew meanwhile',
    'login: closed the session it had chosen, use meanwhile',
    'login: closed the session it had chosen, ended meanwhile',
    'login: closed none, because one ended after the purge',
    'renew 200: valid current',
    'renew 200: expired current',
    'renew 200: valid prior',
    'renew 200: expired prior',
    'renew 200: same successor in the overlap',
    'renew: concurrent on one session',
    'renew: waited for the row',
    'logout: waited for the row',
    'use: waited for the row',
    'revokeAll: waited for the row',
    'reuse: renew with a expired superseded token',
    'reuse: logout with a valid superseded token',
    'reuse: logout with a expired superseded token',
    'reuse: use with a valid superseded token',
    'reuse: the overlap ended while waiting for the row',
    'refused: revoked while waiting for the row',
    'logout 200: valid current',
    'logout 200: valid prior',
    'logout 200: expired current',
    'logout 200: expired prior',
    'refused: use with an expired token',
    'logout: another operation between its transactions',
    'cut commit: renew',
    'failed transaction: logout',
    'idle_expired',
    'absolute_expired',
    'other sv',
    'login: purged',
    'login: session limit',
    'retirement concurrent with a request',
  ]
})
