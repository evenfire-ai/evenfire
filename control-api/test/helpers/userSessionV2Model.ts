import type { Row } from './userSessionV2World.js'

// Reference model of the V2 session contract, written from the contract and sharing no code with
// the service. A state is what the user's sessions are; an operation is a list of atomic steps.
//
// Concurrent operations are judged by searching an order of their steps that explains every reply
// and the rows at rest. A step can only be placed where its transaction ran: two steps whose
// transactions did not overlap keep their real order. Times are in virtual seconds: the wall clock
// plus every elapse the test applied.

const TTL = 3_600
const OVERLAP = 10
const IDLE = 14 * 86_400
const ABSOLUTE = 30 * 86_400
const MAX_SESSIONS = 20
/** The service works in whole seconds; within this distance of a limit both answers are right. */
const SLACK = 1.5

export { TTL }

export type MSession = {
  sv: number
  cur: string
  prior: string | null
  rotatedAt: number | null
  used: number
  born: number
  revoked: string | null
}
export type MState = {
  off: number
  user: 'active' | 'retired' | 'deleted'
  s: Record<string, MSession>
  /** A login between choosing the session it closes and closing it. It holds the user's lock. */
  login?: { sid: string; victim: string | null; renewed: boolean }
}

export type Presented = { sid: string; jti: string; sv: number; expired: boolean }
export type Observed = { status: number; jti?: string; revoked?: boolean }
type Local = { active?: boolean }
type Next = { st: MState; local: Local; reply?: Observed }
export type Step = {
  enter: number
  exit: number
  wall: number
  run: (st: MState, local: Local, t: number) => Next[]
}
export type Operation = { name: string; steps: Step[]; observed: Observed | null }

/** Whether `t` is past `limit`; both when it is too close to tell. */
function past(t: number, limit: number, slack = SLACK): boolean[] {
  if (t > limit + slack) return [true]
  if (t < limit - slack) return [false]
  return [true, false]
}

const put = (st: MState, sid: string, over: Partial<MSession>): MState => ({
  ...st,
  s: { ...st.s, [sid]: { ...st.s[sid]!, ...over } },
})
const revoke = (st: MState, sid: string, reason: string) =>
  put(st, sid, { revoked: reason, sv: st.s[sid]!.sv + 1 })

/** The overlap is 10 s counted in whole seconds, so it lasts between 10 and 11. */
export const overlapOver = (s: MSession, t: number): boolean[] =>
  s.rotatedAt === null ? [true] : past(t, s.rotatedAt + OVERLAP + 0.5, 1)

type Verdict = { st: MState; as: 'current' | 'prior' | null }

/** What a well-signed token is worth against the row, and what judging it does to the row. */
function judge(st: MState, p: Presented, t: number, active: boolean): Verdict[] {
  const s = st.s[p.sid]
  if (!active || !s || s.revoked || p.sv !== s.sv) return [{ st, as: null }]
  const out: Verdict[] = []
  for (const absolute of past(t, s.born + ABSOLUTE)) {
    if (absolute) {
      out.push({ st: revoke(st, p.sid, 'absolute_expired'), as: null })
      continue
    }
    for (const idle of past(t, s.used + IDLE)) {
      if (idle) out.push({ st: revoke(st, p.sid, 'idle_expired'), as: null })
      else if (p.jti === s.cur) out.push({ st, as: 'current' })
      else if (p.jti === s.prior) {
        for (const over of overlapOver(s, t)) {
          if (over) out.push({ st: revoke(st, p.sid, 'representation_reuse'), as: null })
          else out.push({ st, as: 'prior' })
        }
      } else out.push({ st: revoke(st, p.sid, 'representation_reuse'), as: null })
    }
  }
  return out
}

const same = (st: MState, local: Local): Next[] => [{ st, local }]

/**
 * The user is read when the statement starts and the session row after its lock, so a retirement
 * that commits while the request waits for the row is not seen by it.
 */
export const readUser: Step['run'] = (st, local) =>
  same(st, { ...local, active: st.user === 'active' })

export const useStep =
  (p: Presented): Step['run'] =>
  (st, local, t) =>
    judge(st, p, t, local.active!).map(v => ({
      st: v.as ? put(v.st, p.sid, { used: t }) : v.st,
      local,
      reply: { status: v.as ? 200 : 401 },
    }))

export const renewStep =
  (p: Presented, successor: string | null): Step['run'] =>
  (st, local, t) =>
    judge(st, p, t, local.active!).flatMap((v): Next[] => {
      if (!v.as) return [{ st: v.st, local, reply: { status: 401 } }]
      const s = v.st.s[p.sid]!
      const { login } = v.st
      const chosen = login?.victim === p.sid ? { login: { ...login, renewed: true } } : {}
      if (v.as === 'prior') return [{ st: v.st, local, reply: { status: 200, jti: s.cur } }]
      return overlapOver(s, t).map(over =>
        over
          ? {
              st: {
                ...put(v.st, p.sid, {
                  prior: s.cur,
                  cur: successor ?? 'unknown',
                  rotatedAt: t,
                  used: t,
                }),
                ...chosen,
              },
              local,
              reply: { status: 200, jti: successor ?? 'unknown' },
            }
          : {
              st: { ...put(v.st, p.sid, { used: t }), ...chosen },
              local,
              reply: { status: 200, jti: s.cur },
            }
      )
    })

/** The first transaction of a logout only judges: a logout is not a use. */
export const logoutJudge =
  (p: Presented): Step['run'] =>
  (st, local, t) =>
    judge(st, p, t, local.active!).map(v => ({
      st: v.st,
      local,
      ...(v.as ? {} : { reply: { status: 401 } }),
    }))

/** Such a step waits while a login holds the user's lock. */
const underUserLock =
  (run: Step['run']): Step['run'] =>
  (st, local, t) =>
    st.login ? [] : run(st, local, t)

/** The second one judges again under the user's lock and revokes. */
export const logoutRevoke = (p: Presented): Step['run'] =>
  underUserLock((st, local, t) =>
    judge(st, p, t, st.user === 'active').map(v => ({
      st: v.as ? revoke(v.st, p.sid, 'logout') : v.st,
      local,
      reply: { status: 200, revoked: v.as !== null },
    }))
  )

const unpurged = (st: MState, t: number) =>
  Object.fromEntries(
    Object.entries(st.s).filter(([, s]) => !s.revoked && !past(t, s.born + ABSOLUTE)[0])
  )

/** The sessions used longest ago: within one second any of them may be the one. */
function leastUsed(sessions: Record<string, MSession>): string[] {
  const oldest = Math.min(...Object.values(sessions).map(s => s.used))
  return Object.keys(sessions).filter(sid => sessions[sid]!.used <= oldest + SLACK)
}

/** At the limit a login first chooses the session to close, and then waits for its row. */
export const loginChoose = (sid: string): Step['run'] =>
  underUserLock((st, local, t) => {
    const live = unpurged(st, t)
    const victims = Object.keys(live).length < MAX_SESSIONS ? [null] : leastUsed(live)
    return victims.map(victim => ({
      st: { ...st, login: { sid, victim, renewed: false } },
      local,
    }))
  })

/**
 * It closes the one it chose, even if a renewal got to the row first and the session is no longer
 * the least used.
 */
export const loginStep =
  (sid: string, jti: string): Step['run'] =>
  ({ login, ...st }, local, t) => {
    if (login?.sid !== sid) return []
    const live = unpurged(st, t)
    const { victim, renewed } = login
    if (Object.keys(live).length < MAX_SESSIONS !== (victim === null)) return []
    if (victim !== null && !(live[victim] && (renewed || leastUsed(live).includes(victim)))) {
      return []
    }
    const kept = { ...st, s: live }
    const fresh: MSession = {
      sv: 1,
      cur: jti,
      prior: null,
      rotatedAt: null,
      used: t,
      born: t,
      revoked: null,
    }
    const { s } = victim === null ? kept : revoke(kept, victim, 'session_limit')
    return [{ st: { ...st, s: { ...s, [sid]: fresh } }, local, reply: { status: 200 } }]
  }

export const revokeAllStep: Step['run'] = underUserLock((st, local) => {
  if (st.user === 'deleted') return [{ st, local, reply: { status: 200 } }]
  let next = st
  for (const [sid, s] of Object.entries(st.s)) {
    if (!s.revoked) next = revoke(next, sid, 'security_event')
  }
  return [{ st: next, local, reply: { status: 200 } }]
})

export const retireStep = (keepRow: boolean): Step['run'] =>
  underUserLock((st, local) => [
    {
      st: keepRow ? { ...st, user: 'retired' } : { ...st, user: 'deleted', s: {} },
      local,
      reply: { status: 200 },
    },
  ])

export const elapseStep =
  (seconds: number): Step['run'] =>
  (st, local) => [{ st: { ...st, off: st.off + seconds }, local, reply: { status: 200 } }]

const explains = (reply: Observed, seen: Observed) =>
  reply.status === seen.status &&
  (seen.jti === undefined || reply.jti === seen.jti) &&
  (seen.revoked === undefined || reply.revoked === seen.revoked)

/** Every state some order of the steps can end in, given what each operation answered. */
export function explain(start: MState[], ops: Operation[]): MState[] {
  const done = new Map<string, MState>()
  const seen = new Set<string>()
  const visit = (st: MState, at: number[], locals: Local[]): void => {
    const key = JSON.stringify([st, at, locals])
    if (seen.has(key)) return
    seen.add(key)
    let finished = true
    for (let i = 0; i < ops.length; i += 1) {
      const step = ops[i]!.steps[at[i]!]
      if (!step) continue
      finished = false
      const blocked = ops.some(
        (o, j) => j !== i && o.steps[at[j]!] && o.steps[at[j]!]!.exit < step.enter
      )
      if (blocked) continue
      for (const n of step.run(st, locals[i]!, st.off + step.wall / 1_000)) {
        const observed = ops[i]!.observed
        const last = at[i]! === ops[i]!.steps.length - 1
        // An operation without an observed reply was cut: its steps ran, its answer is unknown.
        if (observed) {
          if (n.reply ? !explains(n.reply, observed) : last) continue
        }
        const nextAt = [...at]
        nextAt[i] = n.reply ? ops[i]!.steps.length : at[i]! + 1
        const nextLocals = [...locals]
        nextLocals[i] = n.local
        visit(n.st, nextAt, nextLocals)
      }
    }
    if (finished) done.set(JSON.stringify(st), st)
  }
  for (const st of start) {
    visit(
      st,
      ops.map(() => 0),
      ops.map(() => ({}))
    )
  }
  return [...done.values()]
}

/** Differences between a model state and the rows, as text. */
export function differences(st: MState, rows: Row[], wall: number): string[] {
  const t = st.off + wall / 1_000
  const v: string[] = []
  const near = (what: string, a: number, b: number) => {
    if (Math.abs(a - b) > 2.5) v.push(`${what}: row ${Math.round(a)}, model ${Math.round(b)}`)
  }
  for (const sid of new Set([...Object.keys(st.s), ...rows.map(r => r.sid)])) {
    const s = st.s[sid]
    const r = rows.find(x => x.sid === sid)
    if (!s || !r) {
      v.push(`${sid}: ${s ? 'row missing' : 'row not in the model'}`)
      continue
    }
    if (r.current_jti !== s.cur) v.push(`${sid} current jti`)
    if (r.prior_jti !== s.prior) v.push(`${sid} prior jti`)
    if (r.revocation_reason !== s.revoked) {
      v.push(`${sid} revocation: row ${r.revocation_reason}, model ${s.revoked}`)
    }
    if (r.session_version !== s.sv) v.push(`${sid} sv: row ${r.session_version}, model ${s.sv}`)
    near(`${sid} last use`, r.used_ago, t - s.used)
    near(`${sid} absolute limit`, r.absolute_in, s.born + ABSOLUTE - t)
    near(`${sid} idle limit`, r.idle_in, Math.min(s.used + IDLE, s.born + ABSOLUTE) - t)
  }
  return v
}

/** The model takes the row's whole-second instants, so its drift never accumulates. */
export function adopt(st: MState, rows: Row[], wall: number): MState {
  const t = st.off + wall / 1_000
  let next = st
  for (const r of rows) {
    next = put(next, r.sid, { used: t - r.used_ago, born: t + r.absolute_in - ABSOLUTE })
  }
  return next
}
