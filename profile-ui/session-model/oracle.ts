import type { Token } from './fakeServer'
import { INES, type Op, type Request, type Seen, type Tab, type World } from './world'

/**
 * The limits as the design states them. Written here and not imported: an oracle that measures with
 * the ruler of the implementation accepts any value the implementation has.
 */
export const LIMITS = {
  /** One `/me` or one renew. */
  step: 4_000,
  /** One request with credentials, or a sign-out. */
  credential: 10_000,
  turn: 14_000,
  wait: 15_000,
  renewals: 2,
  /** Age of the 401 of `/me` that allows a renew. */
  meAge: 5_000,
  /** Age of the click that allows sending it again. */
  clickAge: 60_000,
}

const SESSION_ROUTES = new Set([
  '/data',
  '/mutate',
  '/me',
  '/me/profile',
  '/me/password',
  '/auth/session/renew',
  '/invitations/password',
])
const ISSUES_SESSION = new Set([
  '/auth/password-login',
  '/invitations/accept',
  '/invitations/password',
])
const SIGN_INS = ['/auth/password-login', '/invitations/accept', 'oidc']
const REPLAYED = new Set(['get', 'silent', 'mutate', 'me', 'save'])
/** What is not sent long after its click. The forms that wait for a turn have a route of their own. */
const MUTATIONS = new Set(['mutate', 'save', 'password', 'invitation-password'])
const FORM_ROUTES: Record<string, string> = {
  login: '/auth/password-login',
  accept: '/invitations/accept',
  reset: '/invitations/password-reset',
}
/** Why a renew whose answer never arrived is an accepted loss, by what cut it. */
const LOST: Record<string, string> = {
  close: 'the page that renewed was closed',
  reload: 'the page that renewed was reloaded',
  navigation: 'the page that renewed went elsewhere',
  network: 'the network dropped',
  sleep: 'the network dropped while asleep',
  deadline: 'out of time',
  'proxy cut': 'out of time',
  '503 applied': 'a 503 after rotating',
}

/** What cut the answer of this renew, if it is one of the accepted losses. */
export const acceptedLoss = (renew: Request): string | undefined =>
  LOST[renew.dead ?? (renew.status === 503 ? '503 applied' : '')]

type NoLock =
  | 'no exclusion (no Web Locks)'
  | 'no exclusion (stopped owner)'
  | 'no exclusion (queue of slow turns)'
/** Outcomes that tell the person that nothing was done. */
const NOTHING_DONE = new Set([
  'unavailable',
  'rejected',
  'stale',
  'ended',
  'wrong-password',
  'password-not-changed',
  'other-account',
])

export type Violation = { invariant: string; detail: string }

const requestOp = (r: Request): number | null => {
  if (r.path === '/me/password') return JSON.parse(r.body.currentPassword).op
  return r.body?.op ?? null
}
const show = (r: Request) =>
  `#${r.id} ${r.tab.slot}.${r.tab.generation} ${r.method} ${r.path} ${r.cookie?.name ?? '-'}`

/**
 * Evaluated at rest, over everything that happened in the run. An exception is granted to one event,
 * by what surrounded that event and never by how the run ended, and is counted by its cause.
 */
export function violations(w: World): Violation[] {
  const out: Violation[] = []
  const bad = (invariant: string, detail: string) => void out.push({ invariant, detail })
  const excuse = (f: string, what: string) => w.count(`accepted ${f}: ${what}`)

  const server = w.seen.filter((e): e is Seen & { type: 'server' } => e.type === 'server')
  const expired = w.seen.filter(
    (e): e is Seen & { type: 'wait-expired' } => e.type === 'wait-expired'
  )
  const opById = new Map(w.ops.map(op => [op.id, op]))
  const attempts = new Map<number, Request[]>()
  for (const r of w.requests) {
    const id = requestOp(r)
    if (id !== null) attempts.set(id, [...(attempts.get(id) ?? []), r])
  }
  /** The sign-outs that somebody clicked; the others are of the invitation form. */
  const clicked = new Set(w.ops.filter(op => op.kind === 'logout').flatMap(op => op.sentInClick))
  const userOf = (token: Token) => w.server.sessions.get(token.sid)!.user
  /** Whether a token's session had not been revoked yet at that moment. */
  const aliveAt = (token: Token, seq: number) =>
    !server.some(e => e.event.type === 'revoked' && e.event.sid === token.sid && e.seq < seq)
  /**
   * Why this request could be sent without the exclusion of the lock, or `null` if it had it or
   * should have had it. A turn goes on alone only during the turn that follows an expired wait.
   */
  const alone = (
    r: Request | null
  ): 'external sign-in' | NoLock | 'sign-out without the lock' | null => {
    if (!r) return 'external sign-in' // A sign-in by navigation cannot have the lock.
    if (r.locked) return null
    if (w.options.locks !== 'ok') return 'no exclusion (no Web Locks)'
    const gaveUp = expired
      .filter(
        e => e.tab === r.tab && e.seq < r.seq && (r.tab.froze || r.mono - e.mono <= LIMITS.turn)
      )
      .at(-1)
    if (gaveUp)
      return gaveUp.stopped ? 'no exclusion (stopped owner)' : 'no exclusion (queue of slow turns)'
    return r.path === '/auth/logout' && r.coveredSeq === null ? 'sign-out without the lock' : null
  }
  /** Why a cookie could be written between two instants under the feet of whoever had the lock. */
  const intruder = (from: number, to: number) => {
    const x = w.writes
      .filter(
        y => !y.locked && y.source !== 'start' && alone(y.request) && y.seq > from && y.seq < to
      )
      .at(-1)
    return x ? alone(x.request) : null
  }
  /** Of its own turn: one that gave up waiting may overlap, in the same page, the one with the lock. */
  const lastMe = (r: Request) =>
    w.requests
      .filter(
        x =>
          x.tab === r.tab && x.path === '/me' && x.inTurn && x.locked === r.locked && x.seq < r.seq
      )
      .at(-1)

  // ── Safety ────────────────────────────────────────────────────────────

  // account · Nothing is sent again, and no password is tried, in somebody else's account. The password
  // of one is wrong for another, so there an attempt is all there is to see.
  const astray = w.server.attempts.filter(a => a.user.id !== opById.get(a.op)!.user?.id)
  for (const e of [...w.server.effects, ...astray.map(a => ({ ...a, kind: 'password' }))]) {
    if (e.kind === 'invitation-password') {
      if (e.user.id !== INES.id) bad('account', `invitation password set for ${e.user.id}`)
      continue
    }
    const op = opById.get(e.op)!
    if (e.user.id === op.user?.id) continue
    const sent = attempts.get(e.op)!
    const checked = e.kind === 'password' || sent.length > 1
    const r = sent.at(-1)!
    if (!checked && e.kind !== 'profile') {
      // The cookie changed after the page asked who it was, and this got no 401.
      const asked = w.requests.filter(
        x =>
          x.tab === op.tab &&
          x.path === '/me' &&
          x.status === 200 &&
          !x.garbled &&
          !x.dead &&
          x.landedSeq! < op.seq &&
          userOf(x.cookie!).id === op.user?.id
      )
      if (w.writes.some(x => x.seq > (asked.at(-1)?.leftSeq ?? 0) && x.seq < r.leftSeq)) {
        excuse('first send', 'account, first sent with the cookie of somebody else')
        continue
      }
    } else if (checked && e.kind !== 'profile') {
      // The first check after the refusal: turns without the lock may overlap in one page.
      const from = w.requests.find(
        x => x.tab === r.tab && x.path === '/me' && x.inTurn && x.seq > op.seq && x.seq < r.seq
      )
      const last = lastMe(r)!
      const by = intruder(last.leftSeq, r.leftSeq)
      if (by) {
        excuse(
          by === 'external sign-in' ? 'external sign-in before the replay' : by,
          'account, written without the lock between /me and the replay'
        )
        continue
      }
      const free = from ? alone(from) : null
      if (free && w.writes.some(y => y.seq > from!.leftSeq && y.seq < r.leftSeq)) {
        excuse(free, 'account, replay without the lock')
        continue
      }
    }
    bad('account', `${e.kind} of ${op.user?.id} applied to ${e.user.id} by ${show(r)}`)
  }

  // once · One effect and one evaluated password attempt per action.
  const effects = new Map<number, number>()
  for (const e of w.server.effects) effects.set(e.op, (effects.get(e.op) ?? 0) + 1)
  for (const [op, n] of effects) if (n > 1) bad('once', `op ${op} applied ${n} times`)
  const tried = new Map<number, number>()
  for (const a of w.server.attempts) tried.set(a.op, (tried.get(a.op) ?? 0) + 1)
  for (const [op, n] of tried) if (n > 1) bad('once', `password attempt ${op} evaluated ${n} times`)
  /** The requests of one submit of the invited password, in order. */
  const submits = (op: Op) => attempts.get(op.id) ?? []
  // A 503 may come after the password was saved: the form is not sent again by itself.
  for (const op of w.ops) {
    if (op.kind !== 'invitation-password') continue
    const at = submits(op).findIndex(r => r.status === 503)
    if (at >= 0 && at < submits(op).length - 1)
      bad('once', `op ${op.id} was sent again after a 503`)
  }
  // What is sent again says that it is the same: whoever counts it by its key counts it once.
  for (const [op, sent] of attempts) {
    if (new Set(sent.map(r => r.idempotencyKey)).size > 1) bad('once', `op ${op} changed its key`)
  }
  // And nobody is told that nothing was done when it was.
  for (const op of w.ops) {
    // After a 503 the invitation says that the session is over, or whose it is: neither says
    // anything of the password, which may be saved.
    if (
      op.kind === 'invitation-password' &&
      ['ended', 'other-account'].includes(op.outcome?.kind) &&
      submits(op).at(-1)?.status === 503
    )
      continue
    if (op.outcome && NOTHING_DONE.has(op.outcome.kind) && effects.has(op.id)) {
      bad('once', `op ${op.id} ${op.kind} was applied and ended as ${op.outcome.kind}`)
    }
  }

  // fence · With the sign-out fence up no session request leaves.
  for (const r of w.requests) {
    if (r.fenced && SESSION_ROUTES.has(r.path)) bad('fence', `fenced ${show(r)}`)
  }
  // And what the pages read is what the answers say: neither lifted early nor left behind.
  if (w.options.storage === 'ok' && w.fenceLeft() !== w.fenceUp()) {
    bad('fence', `the fence was left ${w.fenceLeft() ? 'up' : 'down'}`)
  }

  // sign-out · What was clicked before a sign-out is not sent after it.
  for (const e of w.seen) {
    if (e.type !== 'logout-click') continue
    for (const [id, sent] of attempts) {
      const op = opById.get(id)!
      if (op.seq > e.seq) continue
      for (const r of sent) {
        if (r.seq < e.seq) continue
        if (op.tab === e.tab) bad('sign-out', `${show(r)} left after its page signed out`)
        // Without a cookie, what proves who asks is the link of the invitation, not the session.
        else if (!r.cookie) w.count('action by link after the sign-out of another page')
        else if (!w.server.effects.some(x => x.op === id)) {
          w.count('click before the sign-out of another page, without effect')
        } else {
          const entered = w.writes.some(
            x => SIGN_INS.includes(x.source) && x.seq > e.seq && x.seq < r.leftSeq
          )
          if (entered && r.wall - op.wall <= LIMITS.clickAge) {
            excuse(
              'signed out elsewhere',
              'sign-out, clicked in a page, signed out in another and in again'
            )
          } else if (
            w.options.storage !== 'ok' &&
            aliveAt(r.cookie, r.arrivedSeq!) &&
            r.wall - op.wall <= LIMITS.clickAge
          ) {
            // The other page could not leave the fence where this one reads it, and its sign-out had
            // not reached the server.
            excuse(
              'signed out elsewhere',
              'sign-out, without localStorage, the sign-out of another page was on its way'
            )
          } else
            bad('sign-out', `${show(r)} ran after the sign-out of ${e.tab.slot}, with no sign-in`)
        }
      }
    }
  }

  // signed-out · A confirmed sign-out leaves nothing that authenticates.
  for (const e of w.seen) {
    if (e.type !== 'logout-click' || !e.op.outcome?.confirmed) continue
    const sent = w.requests.find(
      r => r.path === '/auth/logout' && r.tab === e.tab && r.seq > e.seq
    )!
    if (aliveAt(sent.cookie!, e.op.outcomeSeq!)) {
      bad('signed-out', `sign-out confirmed and ${sent.cookie!.sid} alive`)
    }
    for (const x of w.writes) {
      if (x.seq < sent.landedSeq!) continue
      if (SIGN_INS.includes(x.source)) break
      if (!x.after || !aliveAt(x.after, x.seq)) continue
      // The session was in the cookie already: what brought it back was judged before.
      if (x.before?.sid === x.after.sid) continue
      // Somebody entered while a renew of the previous account was on its way.
      const by = alone(x.request) ?? intruder(x.request!.seq, x.seq)
      if (by) excuse(by, 'signed-out, a renew brings a live cookie back after the sign-out')
      else bad('signed-out', `${x.after.name} authenticates after sign-out`)
    }
  }

  // reuse · No request of ours kills a live session.  renewal · No token still in force is rotated.
  for (const r of w.requests) {
    if (r.path !== '/auth/session/renew') continue
    const me = lastMe(r)
    if (!me) {
      bad('renewal', `${show(r)} left without asking /me`)
      continue
    }
    const age = r.wall - me.wall
    // Without the lock two turns of one page overlap, and the last `/me` may be of the other.
    const fresh = (x: Request) =>
      x.tab === r.tab &&
      x.path === '/me' &&
      x.inTurn &&
      x.status === 401 &&
      x.landedSeq! < r.seq &&
      r.wall - x.wall >= 0 &&
      r.wall - x.wall <= LIMITS.meAge
    if (alone(r) && w.requests.some(fresh)) continue
    if (age < 0 || age > LIMITS.meAge) bad('renewal', `${show(r)} left ${age} ms after its /me`)
  }
  // A renew cut by us loses its cookie: it always had its whole step.
  for (const r of w.requests) {
    if (r.path !== '/auth/session/renew' || r.cutMono === null) continue
    if (r.cutMono - r.mono < LIMITS.step)
      bad('reuse', `${show(r)} cut after ${r.cutMono - r.mono} ms`)
  }
  const forced = new Map<string, string>()
  for (const { event, request, seq } of server) {
    if (event.type !== 'rotated' || !event.valid || !request) continue
    const me = lastMe(request)
    const overlapped = w.requests.find(
      x =>
        x.path === '/auth/session/renew' &&
        x !== request &&
        alone(x) &&
        x.seq < seq &&
        (x.arrivedSeq ?? 0) > (me?.seq ?? 0)
    )
    const by =
      me?.why === 'edge clock'
        ? 'server setup'
        : (intruder(me?.leftSeq ?? 0, request.leftSeq) ??
          alone(request) ??
          (overlapped ? alone(overlapped) : null))
    if (by) excuse(by, 'renewal, renews a token in force')
    else bad('renewal', `${show(request)} rotated a valid token`)
    forced.set(event.from.name, by ?? 'bad')
  }
  for (const { event, request, seq } of server) {
    // A sign-out with a superseded token ends its own session, which is what it was sent for.
    if (event.type !== 'reuse' || !request || request.path === '/auth/logout') continue
    const rotation = server.find(x => x.event.type === 'rotated' && x.event.from === event.token)
    const by = rotation?.request
    if (!by) {
      bad('reuse', `${show(request)} revoked by reuse with no rotation`)
      continue
    }
    const arrived = w.writes.some(
      x =>
        x.after?.sid === event.sid &&
        x.after !== event.token &&
        x.seq > by.seq &&
        x.seq < Math.min(seq, request.leftSeq)
    )
    const lost = !arrived && acceptedLoss(by)
    const free = alone(request) ?? alone(by)
    if (lost) {
      const others = !by.tab.alive && request.tab.slot !== by.tab.slot
      excuse('lost renewal', `reuse, ${lost}${others ? ', and another page pays for it' : ''}`)
    } else if (forced.has(event.token.name)) {
      excuse(forced.get(event.token.name)!, 'reuse, a token in force had been renewed')
    } else if (free) excuse(free, 'reuse, without the lock')
    else bad('reuse', `${show(request)} killed ${event.sid}; rotated by ${show(by)}`)
  }

  // person · A page never goes from one person to another without unloading or signing in.
  for (const e of w.seen) {
    if (e.type === 'shown' && e.from && !e.signedIn)
      bad('person', `${e.from.id} became ${e.to.id} in place`)
    // What the page shows, and not only who it says it belongs to.
    if (e.type === 'painted' && e.page?.id !== e.me.id)
      bad('person', `the page of ${e.page?.id} painted ${e.me.id}`)
  }

  // cookie · An answer of one session does not overwrite or delete the cookie of another.
  /** What is accepted to do it to a sign-in by navigation, which cannot wait for a turn. */
  const beatsExternal = (r: Request, source: string): string | null => {
    if (source === '/auth/session/renew') return 'a renew'
    if (source === '/invitations/password-reset') return 'a reset'
    if (source !== '/auth/logout') return null
    if (!clicked.has(r)) return 'the form of an invitation that is over'
    return r.coveredSeq !== null ? 'a sign-out with the lock' : 'a sign-out without the lock'
  }
  const FROM_OTHER_TAB = new Set([
    'a reset',
    'a sign-out with the lock',
    'a sign-out without the lock',
  ])
  for (const x of w.writes) {
    const r = x.request
    if (!r || !x.before || !r.cookie || x.before.sid === r.cookie.sid) continue
    // Only a sign-in may replace somebody else's cookie.
    if (SIGN_INS.includes(x.source)) continue
    const over = w.writes.filter(y => y.seq < x.seq && y.after === x.before).at(-1)!
    // Who opened the session that loses its cookie, and whether it entered meanwhile.
    const entry = w.writes.find(y => y.after?.sid === x.before!.sid)!
    const free = alone(r) ?? alone(over.request)
    const asked = w.seen.find(
      e => e.type === 'lock-asked' && e.ifAvailable && e.tab === r.tab && e.seq > r.seq
    ) as (Seen & { type: 'lock-asked' }) | undefined
    const how = beatsExternal(r, x.source)
    const elsewhere = r.tab.slot !== over.slot
    if (over.source === 'oidc' && how && (!FROM_OTHER_TAB.has(how) || elsewhere)) {
      excuse('external sign-in', `cookie, ${how} beats an external sign-in`)
    } else if (over.source === 'oidc' && x.source === '/invitations/password' && elsewhere) {
      excuse('external sign-in', 'cookie, saving an invited password beats an external sign-in')
    } else if (
      how &&
      over.request?.cookie &&
      over.before &&
      over.request.cookie.sid !== over.before.sid &&
      w.writes.some(y => y.source === 'oidc' && y.after === over.before)
    ) {
      // What this answer deletes had already been written over that sign-in.
      excuse(
        'external sign-in',
        `cookie, ${how} deletes what a renew wrote over an external sign-in`
      )
    } else if (
      clicked.has(r) &&
      ['/auth/password-login', '/invitations/accept'].includes(entry.source) &&
      entry.seq > r.leftSeq &&
      entry.request!.tab !== r.tab &&
      (asked ? !asked.granted || over.seq < asked.seq : !r.tab.alive)
    ) {
      // Written while the sign-out was on its way; its page asked for the lock and it was taken, or
      // was gone before the browser attended it.
      const whose =
        entry.source === '/invitations/accept' ? 'an invitation just accepted' : 'a sign-in'
      excuse(
        'sign-out without the lock',
        `cookie, a sign-out without the lock deletes the cookie of ${whose} in another page`
      )
    } else if (free && free !== 'sign-out without the lock' && free !== 'external sign-in')
      excuse(free, `cookie, ${x.source}: one of the two without the lock`)
    else bad('cookie', `${show(r)} overwrote ${x.before.name}, written by ${over.source}`)
  }

  // session-over · «Session over» takes two refusals, the renew and the `/me` after it, or a sign-out.
  for (const e of w.seen) {
    if (e.type !== 'ended' || e.excused) continue
    const signedOut = w.ops.filter(o => o.tab === e.tab && o.kind === 'logout' && o.seq < e.seq)
    const own = signedOut.at(-1)
    const back = w.ops.some(
      o =>
        own &&
        o.tab === e.tab &&
        ['login', 'accept', 'reset'].includes(o.kind) &&
        o.seq > own.seq &&
        o.outcome?.status === 200 &&
        !o.outcome.body?.replay &&
        o.outcomeSeq! < e.seq
    )
    if (own && !back && !(own.outcome?.confirmed && own.outcomeSeq! < e.seq)) {
      w.count('session over by the fence in memory of its own sign-out')
      continue
    }
    const mine = w.requests.filter(
      r =>
        r.tab === e.tab &&
        r.inTurn &&
        r.seq < e.seq &&
        ['/me', '/auth/session/renew'].includes(r.path)
    )
    const me = mine.filter(r => r.path === '/me' && r.landedSeq).at(-1)
    const renew = mine.filter(r => r.path === '/auth/session/renew').at(-1)
    // Turns of one page overlap only without the lock, and then the last requests may be of two.
    const mixed = mine
      .filter(r => r.mono >= mine.at(-1)!.mono - LIMITS.turn)
      .map(alone)
      .find(Boolean)
    const refused = mixed
      ? mine.some(
          r =>
            r.status === 401 &&
            r.path === '/auth/session/renew' &&
            mine.some(x => x.path === '/me' && x.status === 401 && x.seq > r.landedSeq!)
        )
      : mine.at(-1) === me && me?.status === 401 && renew?.status === 401
    if (!refused) {
      bad('session-over', `${e.tab.slot}.${e.tab.generation} ended without both refusals`)
      continue
    }
    if (!e.alive) continue
    const by =
      me?.why === 'edge clock' || renew?.why === 'v2 off'
        ? 'server setup'
        : (intruder(mine.at(-2)?.leftSeq ?? 0, e.seq) ?? mixed ?? null)
    if (by) excuse(by, 'session-over, over with another live session in the cookie')
    else bad('session-over', `${e.tab.slot}.${e.tab.generation} ended ${e.alive.id}'s live session`)
  }

  // Nor does the invitation form close a session that was alive: it deletes the cookie of a dead one.
  for (const { event, request } of server) {
    if (event.type !== 'revoked' || event.reason !== 'logout') continue
    if (!request || clicked.has(request)) continue
    const mine = w.requests.filter(r => r.tab === request.tab && r.seq < request.seq)
    const renew = mine.filter(r => r.path === '/auth/session/renew').at(-1)
    const by =
      renew?.why === 'v2 off'
        ? 'server setup'
        : // Since the renew: the cookie it was refused for is not the one of the last `/me`.
          (intruder(renew?.leftSeq ?? 0, request.leftSeq) ?? alone(request))
    if (by) excuse(by, 'session-over, the invitation form closes a live session')
    else bad('session-over', `${show(request)} closed the live session ${event.sid}`)
  }

  // age · Nothing that changes something is sent, or sent again, a minute after its click.
  for (const op of w.ops) {
    const route = FORM_ROUTES[op.kind]
    if (!route && !MUTATIONS.has(op.kind)) continue
    const sent = route
      ? w.requests.filter(
          r =>
            r.tab === op.tab &&
            r.path === route &&
            r.seq > op.seq &&
            r.seq < (op.outcomeSeq ?? Infinity)
        )
      : (attempts.get(op.id) ?? [])
    for (const r of sent) {
      const age = r.wall - op.wall
      if (age < 0 || age > LIMITS.clickAge) bad('age', `${show(r)} sent ${age} ms after the click`)
    }
    const last = sent.at(-1)
    if (op.kind !== 'invitation-password' || sent.length < 2 || last!.cutMono === null) continue
    // Cut short, it may be saved without the person knowing: it left with its whole time ahead.
    const ms = last!.cutMono - last!.mono
    if (ms < LIMITS.credential) bad('age', `${show(last!)} was sent again with ${ms} ms`)
  }

  // wrong-password · «Wrong password» is only said of a wrong password.
  for (const op of w.ops) {
    if (op.kind !== 'password' || op.outcome?.kind !== 'wrong-password' || !op.right) continue
    const put = attempts.get(op.id)!.at(-1)!
    // The token died on the way and another turn brought a new cookie before this one asked. A turn
    // of this page counts as another if it had asked `/me` again before the one that decided.
    const other = w.writes.find(
      x =>
        x.after &&
        x.seq > put.leftSeq &&
        x.seq < op.outcomeSeq! &&
        (x.request?.tab !== op.tab ||
          w.requests.filter(
            r =>
              r.tab === op.tab &&
              r.path === '/me' &&
              r.inTurn &&
              r.seq > x.seq &&
              r.seq < op.outcomeSeq!
          ).length > 1)
    )
    // An edge whose clock is behind refuses a new token, not one that expires: not this case.
    const why =
      put.why === 'expired'
        ? 'the token expired on the way'
        : put.why === 'edge clock' && w.options.edgeAhead > 0
          ? 'a fast edge took it for expired'
          : null
    // Or the same person signed in in another tab between the two `/me` around the change.
    const asked = w.requests.filter(
      r => r.tab === op.tab && r.path === '/me' && r.status === 200 && !r.dead
    )
    const checked = asked.filter(r => r.seq < put.seq).at(-1)!
    const decided = asked.filter(r => r.seq > put.seq && r.seq < op.outcomeSeq!).at(-1)!
    const entry = w.writes.find(
      x =>
        SIGN_INS.includes(x.source) &&
        x.after!.sid === decided.cookie!.sid &&
        x.slot !== op.tab.slot &&
        x.seq > checked.leftSeq &&
        x.seq < decided.leftSeq &&
        userOf(x.after!).id === op.user?.id
    )
    // Whichever tab signed out, except the one that changes the password.
    const closed = ['revoked', 'no cookie'].includes(put.why!)
      ? [...clicked].filter(
          r =>
            r.tab.slot !== op.tab.slot &&
            r.cookie?.sid === checked.cookie!.sid &&
            r.arrivedSeq !== null &&
            r.arrivedSeq < put.arrivedSeq!
        )
      : []
    // Or somewhere else: another device, or an administrator.
    const elsewhere =
      put.why === 'revoked' &&
      server.some(
        e =>
          e.event.type === 'revoked' &&
          e.event.reason === 'elsewhere' &&
          e.event.sid === checked.cookie!.sid &&
          e.seq > checked.leftSeq &&
          e.seq < put.arrivedSeq!
      )
    if (entry && (put.why === 'expired' || closed.length > 0 || elsewhere)) {
      const how = elsewhere
        ? 'the session was closed on another device and the same person signed in in another page'
        : closed.length === 0
          ? 'the token expired on the way and the same person signed in in another page'
          : closed.some(r => r.tab.slot === entry.slot)
            ? 'the session was closed in another page and the same person signed in there'
            : 'the session was closed in one page and the same person signed in in a third'
      excuse('refused on the way', `wrong-password, ${how}`)
    } else if (why && other?.source === '/auth/session/renew') {
      const where = other.request?.tab === op.tab ? 'the same' : 'another'
      excuse('refused on the way', `wrong-password, ${why} and ${where} page renewed`)
    } else bad('wrong-password', `op ${op.id} was right (${put.why})`)
  }

  // ── Liveness ────────────────────────────────────────────────────────────

  // ends · Every action ends.  lock-free · No turn stays open.
  for (const op of w.ops) {
    if (op.tab.alive && !op.tab.frozen && !op.outcome)
      bad('ends', `op ${op.id} ${op.kind} never ended`)
  }
  if ((w.lockIsHeld() || w.lockWaiters()) && !w.tabs.some(t => t.frozen)) {
    bad('lock-free', `lock held ${w.lockIsHeld()}, ${w.lockWaiters()} waiting`)
  }

  // sign-out-in-click · A sign-out leaves in the click, before the click gives the control back.
  for (const op of w.ops) {
    if (op.kind === 'logout' && op.sentInClick[0]?.path !== '/auth/logout') {
      bad('sign-out-in-click', `sign-out of ${op.tab.slot} did not leave in the click`)
    }
  }

  /** Nothing else of its page ran at the same time: the requests in between are its own. */
  const onlyOne = (op: Op) =>
    !w.ops.some(
      o =>
        o !== op &&
        o.tab === op.tab &&
        o.seq < op.outcomeSeq! &&
        (o.outcomeSeq ?? Infinity) > op.seq
    )
  // invited · The invited person, with a live session, is never told it is somebody else's.
  for (const op of w.ops) {
    if (op.kind !== 'invitation-password') continue
    if (!['dropped', 'other-account'].includes(op.outcome?.kind)) continue
    const me = w.requests
      .filter(r => r.tab === op.tab && r.path === '/me' && r.seq > op.seq && r.seq < op.outcomeSeq!)
      .at(-1)
    const user = me?.cookie && w.server.sessions.get(me.cookie.sid)!.user
    if (onlyOne(op) && me?.status === 200 && user?.id === INES.id) {
      bad('invited', `op ${op.id} ${op.outcome.kind} although /me said ines`)
    }
  }
  // Somebody else's session: named, and left as it was.
  for (const op of w.ops) {
    if (op.kind !== 'invitation-password' || !op.outcome || !onlyOne(op)) continue
    const mine = w.requests.filter(
      r => r.tab === op.tab && r.inTurn && r.seq > op.seq && r.seq < op.outcomeSeq!
    )
    const last = mine.at(-1)
    const read = last?.path === '/me' && last.status === 200 && !last.dead && !last.garbled
    const owner = read && userOf(last.cookie!)
    if (owner && owner.id !== INES.id && op.outcome.email !== owner.email) {
      const moved = w.seen.some(
        e =>
          ['logout-click', 'wait-expired'].includes(e.type) &&
          e.seq > op.seq &&
          e.seq < op.outcomeSeq!
      )
      if (!moved)
        bad('invited', `op ${op.id} did not name ${owner.id}: ${JSON.stringify(op.outcome)}`)
    }
    // The server does not say whose cookie it refuses: the page asks, unless it ran out of time.
    if (last?.path === '/invitations/password' && last.status === 403 && !last.dead) {
      const moved = w.seen.some(
        e => e.type === 'logout-click' && e.seq > op.seq && e.seq < op.outcomeSeq!
      )
      if (!moved && op.outcomeMono - mine[0]!.mono < LIMITS.turn) {
        bad('invited', `op ${op.id} did not ask whose session it was`)
      }
    }
    if (op.outcome.kind !== 'other-account') continue
    if (!owner || owner.email !== op.outcome.email)
      bad('invited', `op ${op.id} named the wrong account`)
    if (mine.some(r => r.path === '/auth/logout')) bad('invited', `op ${op.id} signed somebody out`)
    if (w.seen.some(e => e.type === 'reload' && e.tab === op.tab && e.seq < op.outcomeSeq!)) {
      bad('invited', `op ${op.id} reloaded the page`)
    }
  }

  // A wait is longer than one turn: it takes a stopped owner or several slow turns to run out.
  for (const e of expired) {
    if (!e.stopped && e.turns < 2) {
      bad(
        'lock-time',
        `${e.tab.slot}.${e.tab.generation} gave up on ${e.turns} turn of a live page`
      )
    }
  }
  // page · «Session over» leaves the page at the sign-in form. The pages say nothing else: they count
  // on that form being there.
  for (const op of w.ops) {
    if (op.outcome?.kind !== 'ended' || op.kind === 'silent') continue
    const told = w.seen.some(
      e =>
        (e.type === 'ended' || e.type === 'logout-click') &&
        e.tab === op.tab &&
        e.seq > op.seq &&
        e.seq < op.outcomeSeq!
    )
    // The invitation is public: it shows its own last screen, and stops being anybody's page.
    const left = op.kind === 'invitation-password' || op.viewAfter === 'signin'
    if (!told || !left) {
      bad('page', `op ${op.id} ${op.kind} ended and its page stayed ${op.viewAfter}`)
    }
  }

  // lock-time · Nobody has the lock longer than a turn lasts.
  let granted: (Seen & { type: 'lock-granted' }) | null = null
  for (const e of w.seen) {
    if (e.type === 'lock-granted') granted = e
    if (e.type !== 'lock-released' || !granted || granted.tab.froze) continue
    const ms = e.mono - granted.mono
    if (ms > LIMITS.turn)
      bad('lock-time', `${e.tab.slot}.${e.tab.generation} had the lock for ${ms} ms`)
  }

  // silence · An action is only discarded when its page moved on; otherwise the person is told.
  for (const op of w.ops) {
    if (op.outcome?.kind !== 'dropped') continue
    const moved =
      w.seen.some(
        e =>
          ['reload', 'logout-click', 'ended'].includes(e.type) &&
          (e as { tab: Tab }).tab === op.tab &&
          (e.seq > op.seq || e.type === 'reload') &&
          e.seq < op.outcomeSeq!
      ) ||
      w.ops.some(
        o =>
          o.tab === op.tab &&
          ['login', 'accept', 'reset', 'invitation-password'].includes(o.kind) &&
          o !== op &&
          o.seq < op.outcomeSeq! &&
          (o.outcomeSeq ?? Infinity) > op.seq &&
          // A refused one leaves the page as it was; a pending one may have changed it already.
          (!o.outcome || o.outcome.status === 200 || o.outcome.kind === 'ended')
      )
    if (!moved) bad('silence', `op ${op.id} ${op.kind} discarded in silence`)
    if (op.kind !== 'invitation-password') continue
    // The public page looks the same after its session ends, so there only a reload excuses silence.
    const reloads = w.seen.some(
      e => e.type === 'reload' && e.tab === op.tab && e.seq < op.outcomeSeq!
    )
    if (!reloads) bad('silence', `op ${op.id} of the invitation discarded in silence`)
  }

  // dead-cookie · When the invited person's session is over, the cookie that blocks the page is deleted,
  // however the action ended. Whether it was over is what the server knows, not what the page says:
  // the edge answers a 401 or a 503 depending on the token, and a 429 before looking at it.
  for (const op of w.ops) {
    if (op.kind !== 'invitation-password' || !op.outcome) continue
    const dead = submits(op).find(
      r =>
        r.cookie &&
        [401, 429, 503].includes(r.status!) &&
        !r.dead &&
        !aliveAt(r.cookie, r.arrivedSeq!)
    )
    const mine = w.requests.filter(r => r.op === op)
    const over = op.outcome.kind === 'ended' && mine.some(r => r.path === '/auth/session/renew')
    if (!dead && !over) continue
    if (mine.some(r => r.path === '/auth/logout')) continue
    // A sign-out or a sign-in elsewhere replaces it instead, and a page that reloads asks again.
    if (
      w.seen.some(
        e =>
          (e.type === 'logout-click' || (e.type === 'reload' && e.tab === op.tab)) &&
          e.seq > op.seq &&
          e.seq < op.outcomeSeq!
      ) ||
      w.writes.some(
        x =>
          dead &&
          x.after?.sid !== dead.cookie!.sid &&
          x.seq > dead.leftSeq &&
          x.seq < op.outcomeSeq!
      )
    )
      continue
    /**
     * What kept the page from knowing, or `null` if it could have known. The form stays then, and
     * the next attempt deletes the cookie. Only the last step counts: it is where the page gave up.
     */
    const unclear = (): string | null => {
      const last = mine.at(-1)!
      if (last.path === '/invitations/password' && last.status === 429) return 'a 429 of the send'
      if (!['/me', '/auth/session/renew'].includes(last.path)) return null
      if (last.dead) return last.cutMono === null ? 'without an answer' : 'out of time'
      if (last.path === '/me' && last.status === 404) return 'the 404 of /me'
      if (last.status! >= 500) return 'a 5xx'
      if (last.status === 429) return 'a 429'
      if (last.path !== '/me' || last.status !== 401) return null
      const age = op.outcomeWall - last.wall
      if (age < 0 || age > LIMITS.meAge) return 'the 401 of /me was old'
      const renews = mine.filter(r => r.path === '/auth/session/renew')
      const lost = renews.some(r => r.dead)
      return lost && renews.length === LIMITS.renewals
        ? 'both renews, one of them without an answer'
        : null
    }
    // The turn had no time left for a renew.
    const spent = LIMITS.turn - (op.outcomeMono - mine[0]!.mono) < LIMITS.step
    const why = op.outcome.kind === 'ended' ? null : unclear()
    // Renewed and sent again, its session ends and its new token stops being valid on the way. The
    // page does not ask a third time: it is an error, and the next attempt deletes the cookie.
    const again = submits(op)[1]
    const twice =
      op.outcome.kind === 'rejected' &&
      again === mine.at(-1) &&
      again?.status === 401 &&
      !aliveAt(again.cookie!, again.arrivedSeq!)
    if (spent) excuse('dead-cookie', 'the turn ran out')
    else if (why) excuse('dead-cookie', `nothing could be concluded, ${why}`)
    else if (twice) excuse('dead-cookie', 'the second send got another 401')
    else bad('dead-cookie', `op ${op.id} kept its cookie and ended as ${op.outcome.kind}`)
  }

  // silent · Only a request the person is waiting for ends the session, never a silent one.
  for (const e of w.seen) {
    if (e.type !== 'ended') continue
    const asked = w.ops.some(
      o =>
        o.tab === e.tab &&
        o.kind !== 'silent' &&
        o.seq < e.seq &&
        (o.outcomeSeq === null || (o.outcomeSeq > e.seq && o.outcome.kind === 'ended'))
    )
    if (!asked) bad('silent', `${e.tab.slot}.${e.tab.generation} signed out by a silent request`)
  }

  /**
   * A sign-in changes its page and then asks `/me`, so that request dates the change and the end of
   * the action does not. An acceptance ends as soon as it has changed the page.
   */
  const tookEffect = (op: Op) => {
    const mine = w.requests.filter(
      r => r.tab === op.tab && r.inTurn && r.seq > op.seq && r.seq < op.outcomeSeq!
    )
    const entry = mine.find(r => r.path === FORM_ROUTES.login)
    const me =
      op.kind === 'login' &&
      mine.find(r => r.path === '/me' && r.locked === entry!.locked && r.seq > entry!.readSeq!)
    return me ? me.seq : op.outcomeSeq!
  }
  /** After deciding to reload, this same tab signed out, signed in or accepted an invitation. */
  const changedByItself = (reload: { seq: number; tab: Tab }, before: number) =>
    w.ops.find(
      o =>
        o.tab.storage === reload.tab.storage &&
        (o.kind === 'logout'
          ? o.seq > reload.seq && o.seq < before
          : ['login', 'accept'].includes(o.kind) &&
            o.outcome?.status === 200 &&
            !o.outcome.body?.replay &&
            tookEffect(o) > reload.seq &&
            tookEffect(o) < before)
    )
  // The notice of a reload: once, in the page that reloaded, with the account it shows now.
  for (const e of w.seen) {
    if (e.type !== 'notice') continue
    // The reloads share the storage of the tab; one that never finished leaves its notice for the next.
    const reloads = w.seen.filter(x => x.type === 'reload' && x.tab.storage === e.tab.storage)
    const given = w.seen.filter(
      x => x.type === 'notice' && x.tab.storage === e.tab.storage && x.seq <= e.seq
    )
    if (given.length > reloads.length) {
      bad('page', `${e.tab.slot}.${e.tab.generation} gave a notice without a reload`)
    }
    if (w.seen.filter(x => x.type === 'notice' && x.tab === e.tab).length > 1) {
      bad('page', `${e.tab.slot}.${e.tab.generation} gave the notice twice`)
    }
    const last = reloads.filter(x => x.seq < e.seq).at(-1) as { seq: number; tab: Tab } | undefined
    if (!last) continue
    const since = changedByItself(last, e.seq)
    if (since) bad('page', `the notice came after a ${since.kind} of the same page`)
    // «Unsaved changes were discarded»: nothing the settings form saved went to the other account.
    for (const x of w.server.effects) {
      const op = opById.get(x.op)
      if (op?.tab !== last.tab || x.user.id === op.user?.id) continue
      if (x.kind === 'profile') bad('page', `the notice calls discarded what op ${op.id} saved`)
      else {
        // Sent once, it was the first request with somebody else's cookie; twice, a replay.
        const sent = attempts.get(x.op)!
        const by =
          sent.length === 1
            ? 'first send'
            : (alone(sent.at(-1)!) ?? 'external sign-in before the replay')
        excuse(by, 'notice after a click that did run in the other account')
      }
    }
  }
  for (const e of w.seen) {
    if (e.type !== 'reload' || w.options.storage !== 'ok') continue
    const next = w.everyTab.find(
      t => t.storage === e.tab.storage && t.generation === e.tab.generation + 1
    )
    const first = next && w.ops.find(o => o.tab === next && o.kind === 'check' && o.outcome)
    if (first && changedByItself(e as { seq: number; tab: Tab }, first.outcomeSeq!)) continue
    if (first?.outcome.status === 200 && !w.seen.some(x => x.type === 'notice' && x.tab === next)) {
      bad('page', `${next!.slot}.${next!.generation} changed account without the notice`)
    }
  }

  // ── Cost ────────────────────────────────────────────────────────────────

  // replay · One replay per action; none for a password.
  for (const [id, sent] of attempts) {
    const op = opById.get(id)!
    const max = REPLAYED.has(op.kind) || op.kind === 'invitation-password' ? 2 : 1
    if (sent.length > max) bad('replay', `op ${id} ${op.kind} sent ${sent.length} times`)
  }
  // turn-cost · Per turn, 1 renew and 3 `/me`; 2 and 4 if something failed.
  for (const tab of w.everyTab) {
    const mine = w.requests.filter(r => r.tab === tab)
    const starts = w.seen.filter(e => e.type === 'lock-granted' && e.tab === tab).map(e => e.seq)
    for (let i = 0; i < starts.length; i += 1) {
      const inside = mine.filter(
        r => r.seq > starts[i]! && r.seq < (starts[i + 1] ?? Infinity) && r.locked && r.inTurn
      )
      const mes = inside.filter(r => r.path === '/me')
      const renews = inside.filter(r => r.path === '/auth/session/renew')
      // The invited password that gets a 503 when it is sent again finds out for the second time.
      const clean = inside.every(
        r =>
          !r.dead &&
          r.status !== null &&
          !r.garbled &&
          !(r.path === '/invitations/password' && r.status === 503)
      )
      if (renews.length > (clean ? 1 : LIMITS.renewals))
        bad('turn-cost', `${renews.length} renews in a turn`)
      // One more if the computer slept in a `/me`, which is asked again, and the session was closed
      // before the invited password was sent for the second time.
      const slept = mes.some(r => {
        const next = inside[inside.indexOf(r) + 1]
        const age = next?.path === '/me' ? next.wall - r.wall : 0
        return r.status === 401 && (age < 0 || age > LIMITS.meAge)
      })
      const sends = inside.filter(r => r.path === '/invitations/password')
      const closed = sends[1]?.status === 503 && !aliveAt(sends[1].cookie!, sends[1].arrivedSeq!)
      const most = clean ? 3 : slept && closed ? 5 : 4
      if (mes.length > most) bad('turn-cost', `${mes.length} /me in a turn`)
    }
  }
  // one-renewal · One renew on its way per browser.
  if (w.options.locks === 'ok') {
    const renews = w.requests.filter(r => r.path === '/auth/session/renew')
    for (const a of renews) {
      const open = renews.find(
        b => b !== a && b.seq < a.seq && !b.dead && (b.landedSeq === null || b.landedSeq > a.seq)
      )
      if (!open) continue
      const free = alone(a) ?? alone(open)
      if (free) excuse(free, 'one-renewal, two renews at once')
      else bad('one-renewal', `${show(a)} while ${show(open)} was on its way`)
    }
  }

  // contract · Exactly the requests that issue a session ask for the V2 contract.
  for (const r of w.requests) {
    if (r.asksV2 !== ISSUES_SESSION.has(r.path)) bad('contract', `${show(r)} asks V2: ${r.asksV2}`)
  }
  return out
}

/** Situations a run went through; the suite fails if one of them never happens. */
export function tally(w: World): void {
  const once = (what: string, happened: unknown) => {
    if (happened) w.count(what)
  }
  const renews = w.requests.filter(r => r.path === '/auth/session/renew')
  const server = w.seen.filter((e): e is Seen & { type: 'server' } => e.type === 'server')
  const outcomes = (kind: string) => w.ops.filter((o: Op) => o.outcome?.kind === kind)
  const replays = new Map<number, number>()
  for (const r of w.requests) {
    const id = requestOp(r)
    if (id !== null) replays.set(id, (replays.get(id) ?? 0) + 1)
  }
  once(
    'renewal of an expired token',
    server.some(e => e.event.type === 'rotated' && !e.event.valid)
  )
  once(
    'replay after renewing',
    [...replays.values()].some(n => n === 2)
  )
  once(
    'same successor in the overlap',
    server.some(e => e.event.type === 'same-successor')
  )
  once(
    'session revoked by reuse',
    server.some(e => e.event.type === 'reuse')
  )
  once(
    'answer of the renew lost',
    renews.some(r => r.rotated && r.landedSeq === null)
  )
  once(
    'second renew in a turn',
    renews.some(r =>
      renews.some(b => b.tab === r.tab && b.seq < r.seq && b.dead === 'deadline' && r.locked)
    )
  )
  once(
    'another page had already renewed',
    w.seen.some(
      e =>
        e.type === 'lock-granted' &&
        (() => {
          const mine = w.requests.filter(r => r.tab === e.tab && r.locked && r.seq > e.seq)
          return (
            mine[0]?.path === '/me' &&
            mine[0].status === 200 &&
            !mine.some(r => r.path === '/auth/session/renew')
          )
        })()
    )
  )
  once(
    'wait expired',
    w.seen.some(e => e.type === 'wait-expired')
  )
  once(
    'wait expired behind a stopped owner',
    w.seen.some(e => e.type === 'wait-expired' && e.stopped)
  )
  once(
    'wait expired behind slow turns',
    w.seen.some(e => e.type === 'wait-expired' && !e.stopped)
  )
  once(
    'Settings paints its own /me',
    w.seen.some(e => e.type === 'painted')
  )
  once(
    'Settings reads somebody else and reloads',
    outcomes('dropped').some(
      o =>
        o.kind === 'me' &&
        w.seen.some(e => e.type === 'reload' && e.tab === o.tab && e.seq > o.seq) &&
        w.requests.some(r => requestOp(r) === o.id && r.status === 200)
    )
  )
  once(
    'profile saved',
    w.server.effects.some(e => e.kind === 'profile')
  )
  once(
    'profile of another account refused (403)',
    w.ops.some(o => o.kind === 'save' && o.outcome?.status === 403)
  )
  const held = w.ops.filter(o => {
    if (o.kind !== 'invitation-password' || o.outcome?.kind !== 'unavailable') return false
    const last = w.requests.filter(
      r => r.tab === o.tab && r.inTurn && r.seq > o.seq && r.seq < o.outcomeSeq!
    )
    const me = last.at(-1)
    return me?.path === '/me' && me.status === 200 && !me.garbled
  })
  const late = (o: Op) => {
    const age = o.outcomeWall - o.wall
    return age < 0 || age > LIMITS.clickAge
  }
  once('invitation not sent again because of its age', held.some(late))
  once(
    'invitation not sent again for lack of time',
    held.some(o => {
      const first = w.requests.find(r => requestOp(r) === o.id)!
      return LIMITS.turn - (o.outcomeMono - first.mono) < LIMITS.credential
    })
  )
  once(
    'invitation sent while the opening check ends the session',
    w.ops.some(
      o =>
        o.kind === 'invitation-password' &&
        o.outcome &&
        w.seen.some(
          e =>
            e.type === 'ended' &&
            e.tab === o.tab &&
            e.seq > o.seq &&
            e.seq < (w.requests.find(r => requestOp(r) === o.id)?.seq ?? 0)
        )
    )
  )
  once(
    'password changed with its answer discarded',
    outcomes('dropped').some(
      o => o.kind === 'password' && w.server.effects.some(e => e.op === o.id)
    )
  )
  once(
    'unreadable /me',
    w.requests.some(r => r.path === '/me' && r.garbled)
  )
  for (const [path, what] of [
    ['/invitations/accept', 'an acceptance'],
    ['/invitations/password-reset', 'a reset'],
    ['/data', 'a read'],
  ]) {
    once(
      `failure of ${what}`,
      w.requests.some(r => r.path === path && (r.status === 503 || r.status === 429 || r.dead))
    )
  }
  for (const r of w.requests) {
    if (r.path !== '/me' || r.status !== 404) continue
    const put = w.requests.find(x => x.path === '/me/password' && x.op === r.op && x.seq < r.seq)
    if (!r.inTurn) w.count('404 of /me outside a turn')
    else if (r.op?.kind === 'invitation-password') w.count('404 of /me in an invitation')
    else if (r.op?.kind !== 'password') w.count('404 of /me in a renewal')
    else w.count(`404 of /me ${put ? 'after' : 'before'} the password`)
  }
  once('turn of a frozen page', w.counts.has('frozen with the lock'))
  once(
    'cookie of somebody else: reload',
    w.seen.some(e => e.type === 'reload')
  )
  once(
    'session over',
    w.seen.some(e => e.type === 'ended' && !e.alive)
  )
  once(
    'click discarded',
    outcomes('dropped').some(o => ['mutate', 'get'].includes(o.kind))
  )
  once('401 after renewing (rejected)', outcomes('rejected').length)
  once('nothing concluded (unavailable)', outcomes('unavailable').length)
  once('replay too late (stale)', outcomes('stale').length)
  once(
    'form too old before its first send',
    outcomes('stale').some(o => FORM_ROUTES[o.kind] || o.kind === 'invitation-password')
  )
  once(
    'failed reset with the fence up',
    w.requests.some(
      r =>
        r.path === '/invitations/password-reset' &&
        r.fenced &&
        (r.status !== 200 || r.garbled) &&
        w.options.storage === 'ok'
    )
  )
  once(
    'session over with the silent request first',
    w.seen.some(e => {
      if (e.type !== 'ended') return false
      const waiting = w.ops.filter(
        o => o.tab === e.tab && o.seq < e.seq && (o.outcomeSeq ?? Infinity) > e.seq
      )
      return waiting.length > 1 && waiting[0]!.kind === 'silent'
    })
  )
  once(
    'fence of another page leads to the sign-in form',
    w.seen.some(e => e.type === 'ended' && e.excused && !e.tab.fencedInMemory)
  )
  once('wrong current password', outcomes('wrong-password').length)
  once(
    'password with its token renewed first',
    w.ops.some(
      o =>
        o.kind === 'password' &&
        o.outcome?.status === 200 &&
        renews.some(r => r.tab === o.tab && r.seq > o.seq && r.seq < o.outcomeSeq!)
    )
  )
  once(
    'sign-out without the lock',
    w.requests.some(r => r.path === '/auth/logout' && !r.locked && r.coveredSeq === null) &&
      w.options.locks === 'ok'
  )
  once(
    'sign-out with the lock',
    w.requests.some(r => r.path === '/auth/logout' && r.coveredSeq !== null)
  )
  once(
    'unconfirmed sign-out',
    w.ops.some(o => o.kind === 'logout' && o.outcome && !o.outcome.confirmed)
  )
  once(
    'confirmed sign-out',
    w.ops.some(o => o.kind === 'logout' && o.outcome?.confirmed)
  )
  once(
    'sign-in after waiting for the renew of another page',
    w.requests.some(
      r =>
        r.path === '/auth/password-login' &&
        r.locked &&
        renews.some(
          x =>
            x.tab !== r.tab &&
            x.landedSeq !== null &&
            x.landedSeq < r.seq &&
            w.ops.some(
              o => o.kind === 'login' && o.tab === r.tab && o.seq < x.landedSeq! && o.seq > x.seq
            )
        )
    )
  )
  once(
    'invitation with an expired cookie',
    w.ops.some(
      o => o.kind === 'invitation-password' && replays.get(o.id) === 2 && o.outcome?.status === 200
    )
  )
  once(
    'invitation with its session over',
    w.ops.some(o => o.kind === 'invitation-password' && o.outcome?.kind === 'ended')
  )
  const unseen = w.ops.filter(
    o =>
      o.kind === 'invitation-password' &&
      o.outcome?.kind === 'ended' &&
      w.requests.some(r => requestOp(r) === o.id && r.status === 503 && r.why)
  )
  once('invitation with its session over and its token in force (503)', unseen.length)
  once(
    'invitation tried again after being saved without an answer',
    unseen.some(o =>
      w.ops.some(
        x =>
          x.kind === 'invitation-password' &&
          x.tab === o.tab &&
          x.seq < o.seq &&
          x.outcome?.kind === 'no-answer' &&
          w.server.effects.some(e => e.op === x.id)
      )
    )
  )
  once(
    'invitation with a 503 and its session alive',
    w.ops.some(o => {
      if (o.kind !== 'invitation-password' || o.outcome?.status !== 503) return false
      const last = w.requests
        .filter(r => r.tab === o.tab && r.inTurn && r.seq > o.seq && r.seq < o.outcomeSeq!)
        .at(-1)
      return last?.path === '/me' && last.status === 200
    })
  )
  once(
    'body stalled until the limit of its step',
    w.requests.some(r => r.dead === 'deadline' && r.landedSeq !== null)
  )
  const foreign = w.ops.filter(o => o.outcome?.kind === 'other-account')
  const refused = (o: Op, status: number) =>
    w.requests.some(r => requestOp(r) === o.id && r.status === status)
  once(
    'invitation of another account, by the 403',
    foreign.some(o => refused(o, 403))
  )
  once(
    'invitation of another account, after renewing',
    foreign.some(o => refused(o, 401))
  )
  once(
    'sign-out from the invitation of another account',
    foreign.some(o =>
      w.ops.some(l => l.kind === 'logout' && l.tab === o.tab && l.seq > o.outcomeSeq!)
    )
  )
  once(
    'notice of another account after reloading',
    w.seen.some(e => e.type === 'notice')
  )
  once(
    '429 of the renew',
    renews.some(r => r.status === 429)
  )
  once(
    'renew with its body cut',
    renews.some(r => r.dead === 'body cut')
  )
  once('localStorage does not write', w.options.storage === 'full')
  once('localStorage not available', w.options.storage === 'blocked')
  once(
    'unconfirmed sign-out whose fence cannot be saved',
    w.ops.some(
      o => o.kind === 'logout' && o.outcome?.confirmed === false && !o.outcome.fencePersisted
    )
  )
  once(
    'sign-in with V2 off (426)',
    w.requests.some(r => r.status === 426)
  )
  once('request sent and not answered', outcomes('no-answer').length)
  once(
    'session alive after an unconfirmed sign-out',
    w.ops.some(o => {
      if (o.kind !== 'logout' || !o.outcome || o.outcome.confirmed) return false
      const sent = w.requests.find(
        r => r.path === '/auth/logout' && r.tab === o.tab && r.seq > o.seq
      )
      return sent?.cookie && w.server.alive(sent.cookie)
    })
  )
  once(
    'sign-in done by the server and not answered',
    w.ops.some(
      o =>
        ['login', 'accept'].includes(o.kind) &&
        o.outcome?.kind === 'no-answer' &&
        w.requests.some(
          r =>
            r.tab === o.tab &&
            r.seq > o.seq &&
            r.seq < o.outcomeSeq! &&
            SIGN_INS.includes(r.path) &&
            r.arrivedSeq
        )
    )
  )
  once(
    'page closed before the replay',
    w.ops.some(
      o =>
        o.kind === 'mutate' &&
        !o.tab.alive &&
        !o.outcome &&
        replays.get(o.id) === 1 &&
        refused(o, 401)
    )
  )
  once('cookie taken on leaving (WebKit)', w.options.cookieAt === 'sent')
  once('no Web Locks', w.options.locks === 'absent')
  once('Web Locks that refuse', w.options.locks === 'rejects')
  once('clock skew of the edge', w.options.edgeAhead !== 0)
  once(
    'external sign-in with another page renewing',
    w.writes.some(
      x =>
        x.source === 'oidc' && renews.some(r => r.seq < x.seq && (r.landedSeq ?? Infinity) > x.seq)
    )
  )
}
