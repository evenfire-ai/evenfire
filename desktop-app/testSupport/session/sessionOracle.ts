import { readSessionCredential } from '../../src/session/sessionCredential.js'
import { claimsOf } from './fakeSessionServer.js'
import { RESTORE_RETRY_MS, type SessionWorld, type WorldFault } from './sessionWorld.js'
import {
  CORE_TIMER,
  type Installed,
  type Logout,
  type ModelDesktop,
  type RenewalEpisode,
} from './simDesktop.js'
import { BURST_MAX, type RequestRecord, type Route } from './simNetwork.js'

/**
 * Judges a `SessionWorld` from what the servers, the network, the keychain and the user did. From
 * the core it takes only what the app sees: the current token, the renewal state and whether a
 * request can be sent. The times below come from the design, not from the core.
 */
const TOLERANCE_MS = 5_000
export const LARGE_BODY_BYTES = 256 * 1024
const RENEW_MARGIN_MS = 6 * 60_000
export const MAX_DEFERRAL_MS = 5 * 60_000
const RENEW_TIMEOUT_MS = 4_000
const RENEWAL_FLOOR_MS = 30_000
const REVOCATION_TIMEOUT_MS = 4_000
const DEADLINE_TICK_MS = 5 * 60_000
const FIRST_STEP_MS = 30_000
const MAX_STEP_MS = 5 * 60_000
export const OUTDATED_WAIT_MS = 5 * 60_000
/** The least after a renewal that no server answered. */
export const UNANSWERED_WAIT_MS = 5_000

export const renewAt = (credential: { expiresAtMs: number }) =>
  credential.expiresAtMs - RENEW_MARGIN_MS

/** The accepted ways to lose a session, or to keep one too long, that are nobody's defect. */
export type Excuse =
  /** The app ended between a renewal and the save of its token. */
  | 'savedTokenBehind'
  /** The server renewed and no answer with the new token came while it could be asked for again. */
  | 'successorLost'
  /** An attempt that was given up reached the server later than anything could wait. */
  | 'lateAttempt'
  /** A body so slow that the longest deferral ran out with it on its way. */
  | 'deferralExhausted'
  /** A body too small to be counted and so slow that the ingress held it for 10 s. */
  | 'slowSmallBody'
  /** A request that left with the current token, and that the network kept while it was renewed. */
  | 'heldRequest'
  /** The keychain refused to save or to delete, and kept a token. */
  | 'keychainKeptToken'
  /** The client's clock is behind, so an expired token looks fresh to it. */
  | 'clockBehind'
  /** The client's clock is more than 10 s ahead with a large body on its way. */
  | 'clockAhead'
  /** The policy refuses renewals of live sessions. */
  | 'policyOff'
  /** The server asks for a newer app. */
  | 'clientOutdated'
  /** With the clock an hour ahead a token arrives past its deadline, and is renewed more often. */
  | 'bornPastDeadline'

export type ExcuseRecord = {
  excuse: Excuse
  /** An excuse covers this session, and this token or request when it names one. Nothing else. */
  sid: string
  jti?: string
  tag?: string
  from: number
}

const EXCUSES_SESSION: Excuse[] = [
  'savedTokenBehind',
  'successorLost',
  'lateAttempt',
  'deferralExhausted',
  'slowSmallBody',
  'heldRequest',
  'keychainKeptToken',
  'clockAhead',
  'policyOff',
  'clientOutdated',
]
const EXCUSES_REUSE: Excuse[] = EXCUSES_SESSION.filter(
  e => e !== 'policyOff' && e !== 'clientOutdated'
)
/** What the client waits for a `Retry-After`, which it bounds, or ignores if it is no time. */
const waitAsked = ({ retryAfterMs = 0 }: RenewalEpisode) =>
  Number.isFinite(retryAfterMs) ? Math.min(retryAfterMs, MAX_STEP_MS) : 0

const ENDS_WITH_FAULT: Partial<Record<Excuse, WorldFault>> = {
  policyOff: 'policy',
  clientOutdated: 'minimumVersion',
}

const CONSUMER_ROUTES = new Set<Route>(['protected', 'notifications', 'watchOpen', 'watchPut'])
const SESSION_REFUSED = new Set([401, 403, 410])

/** `findLastIndex` and `findLast`, which the library of this package's compiler lacks. */
function lastIndex<T>(list: T[], matches: (item: T, i: number, all: T[]) => boolean): number {
  for (let i = list.length - 1; i >= 0; i -= 1) if (matches(list[i]!, i, list)) return i
  return -1
}
const lastOf = <T>(list: T[], matches: (item: T, i: number, all: T[]) => boolean): T | undefined =>
  list[lastIndex(list, matches)]

const isLarge = (r: RequestRecord) => r.bodyBytes >= LARGE_BODY_BYTES
/** The wait after a renewal without successor: `ms` from `since`, by whichever clock goes further. */
type Wait = { since: Instant; ms: number; answered: boolean }
/** A jump of the clock may share its millisecond with something else; `order` tells them apart. */
type Instant = { at: number; order: number }
const endOf = (e: RenewalEpisode): Instant => ({ at: e.endedAt!, order: e.endedOrder! })
/** A user who needs the session, or a machine that woke up. */
const mayGoEarly = ({ trigger }: RenewalEpisode) => trigger === 'use' || trigger === 'wake'

const renewed = (e: RenewalEpisode | undefined) => e?.endedAt !== undefined && e.status === 200

export class SessionOracle {
  readonly excuses: ExcuseRecord[] = []

  constructor(readonly world: SessionWorld<ModelDesktop>) {}

  private get log(): RequestRecord[] {
    return this.world.network.log
  }

  private name(id: string | undefined): string {
    return this.world.network.nameOf(id)
  }

  private get reuses() {
    return this.world.network.servers.flatMap(s => s.reuses)
  }

  private get policyRefusals() {
    return this.world.network.servers.flatMap(s => s.policyRefusals)
  }

  // ─── Excuses ───────────────────────────────────────────────────────────────

  private excuse(record: ExcuseRecord): void {
    const same = (e: ExcuseRecord) =>
      e.excuse === record.excuse &&
      e.sid === record.sid &&
      e.jti === record.jti &&
      e.tag === record.tag
    if (!this.excuses.some(same)) this.excuses.push(record)
  }

  names(): Excuse[] {
    return [...new Set(this.excuses.map(e => e.excuse))]
  }

  /** Whether something excuses the session `sid` at that instant. */
  private isExcused(sid: string, at = this.world.clock.serverNow()): boolean {
    return this.excuses.some(
      e =>
        e.sid === sid &&
        EXCUSES_SESSION.includes(e.excuse) &&
        e.from <= at &&
        this.endOfExcuse(e) >= at
    )
  }

  /** The excuses that come from a fault of the server end with it; what the rest did lasts. */
  private endOfExcuse(e: ExcuseRecord): number {
    const fault = ENDS_WITH_FAULT[e.excuse]
    if (!fault) return Infinity
    const window = this.world.faultWindows.find(
      w => w.fault === fault && w.from <= e.from && (w.to ?? Infinity) >= e.from
    )
    if (window?.to === undefined) return Infinity
    return e.excuse === 'policyOff' ? this.endOfRefusedCheck(e, window.to) : window.to
  }

  /**
   * The renewal that the policy refused leaves a question to `/me`, which may be answered, and may
   * end the session, after the policy is on again.
   */
  private endOfRefusedCheck(e: ExcuseRecord, off: number): number {
    const refusal = this.log.find(l => l.tag === e.tag)
    const process = this.world.processes.find(p => p.process.id === refusal?.process)
    const episode = process?.episodes.find(x => x.attempts.includes(e.tag!))
    if (!refusal || !process || !episode) return off
    const last = this.log.find(l => l.tag === episode.attempts.at(-1))!
    const endedAt = process.ended.find(x => x.sid === e.sid && x.by === 'server')?.at
    const questions = this.log.filter(
      l => l.route === 'me' && l.token === refusal.token && l.order > last.order
    )
    // A restore asked `/me` first: the refusal itself ended the session, once the disk was clear.
    if (episode.trigger === 'restore' && endedAt !== undefined && questions.length === 0)
      return Math.max(off, endedAt)
    // The renewal asked in the instant of its refusal. Others may have asked before the policy came
    // back or while that first question had no answer. A later one belongs to somebody else.
    const first = questions.find(l => l.dispatchedAt === episode.endedAt)
    const until = Math.max(off, first ? (first.endedAt ?? Infinity) : 0)
    const own = questions.filter(l => l.answeredAt !== undefined && l.dispatchedAt <= until)
    const ends = own.map(l => {
      const endedByIt =
        endedAt !== undefined && endedAt >= l.answeredAt! && SESSION_REFUSED.has(l.status ?? 0)
      return endedByIt ? endedAt : l.answeredAt!
    })
    return Math.max(off, ...ends)
  }

  private skewAt(at: number): number {
    return lastOf(this.world.skews, s => s.at <= at)?.skewMs ?? 0
  }

  /** By order and not by instant: a jump may come and go in the instant of the dispatch. */
  private maxSkewDuring(request: RequestRecord): number {
    const before = lastOf(this.world.skews, s => s.order <= request.order)?.skewMs ?? 0
    const during = this.world.skews.filter(
      s => s.order > request.order && s.order <= (request.arrivedOrder ?? Infinity)
    )
    return Math.max(before, ...during.map(s => s.skewMs))
  }

  private clockWentBack(from: number, to: number, by: 'at' | 'order' = 'at'): boolean {
    return this.world.skews.some(
      (s, i, all) => s[by] >= from && s[by] <= to && s.skewMs < (all[i - 1]?.skewMs ?? 0)
    )
  }

  private jumpedBetween(from: number, to: number): boolean {
    return this.world.skews.some(s => s.at >= from && s.at <= to)
  }

  private awakeBetween(from: number, to: number): number {
    const asleep = this.world.sleeps.reduce(
      (sum, s) => sum + Math.max(0, Math.min(to, s.to) - Math.max(from, s.from)),
      0
    )
    return Math.max(0, to - from) - asleep
  }

  /** Finds the excuses in what happened, never in the outcome that is being judged. */
  private findExcuses(): void {
    for (const { sid, jti, at } of this.world.startsBehind)
      this.excuse({ excuse: 'savedTokenBehind', sid, jti, from: at })
    // The last request of a process may reach the server after its end.
    for (const { process, order } of this.world.processEnds)
      for (const l of this.log)
        if (l.process === process && l.route === 'renew' && l.status === 200)
          if (l.arrivedOrder! > order)
            this.excuse({
              excuse: 'savedTokenBehind',
              sid: l.sid!,
              jti: l.jti,
              from: l.arrivedAt!,
            })
    for (const reuse of this.reuses) this.excuseReuse(reuse)
    for (const process of this.world.processes) {
      for (const episode of process.episodes) this.excuseEpisode(episode)
      for (const i of process.installed) {
        const due = renewAt(i)
        // By the server's clock it was fresh; by the client's, not.
        if (i.via !== 'restore' && i.at < due && i.at + i.skewMs >= due)
          this.excuse({ excuse: 'bornPastDeadline', sid: i.sid, jti: i.jti, from: i.at })
      }
    }
    for (const operation of this.world.store.operations) {
      if (!operation.kept) continue
      for (const token of [operation.kept, operation.token])
        if (token) this.excuse({ excuse: 'keychainKeptToken', sid: claimsOf(token).sid, from: 0 })
    }
    for (const { sid, tag, atMs } of this.policyRefusals)
      this.excuse({ excuse: 'policyOff', sid, tag, from: atMs })
    for (const l of this.log)
      if (l.route === 'renew' && l.status === 426)
        this.excuse({ excuse: 'clientOutdated', sid: l.sid!, from: l.arrivedAt! })
  }

  private excuseReuse(reuse: { sid: string; jti: string; tag: string; atMs: number }): void {
    const request = this.log.find(l => l.tag === reuse.tag)
    if (!request) return
    const { sid, jti, tag, atMs: from } = reuse
    const excuse = (name: Excuse) => this.excuse({ excuse: name, sid, jti, tag, from })
    // Given up by its timeout or by the end of its process.
    const end = this.world.processEnds.find(e => e.process === request.process)
    const givenUp = Math.min(request.endedOrder ?? Infinity, end?.order ?? Infinity)
    if (request.route === 'renew' && givenUp < request.arrivedOrder!) excuse('lateAttempt')
    if (request.route !== 'renew' && request.bodyBytes === 0)
      if (request.arrivedAt! - request.dispatchedAt >= 10_000 && this.leftWithCurrentToken(request))
        excuse('heldRequest')
    if (request.bodyBytes === 0) return
    if (!isLarge(request)) return excuse('slowSmallBody')
    if (request.bytesPerSecond < 100_000 && this.deferralRanOutOver(request))
      excuse('deferralExhausted')
    if (this.maxSkewDuring(request) > 10_000) excuse('clockAhead')
  }

  private leftWithCurrentToken({ process, order, jti }: RequestRecord): boolean {
    const { installed } = this.world.processes.find(p => p.process.id === process)!
    return lastOf(installed, i => i.order <= order)?.jti === jti
  }

  /** A renewal went over `request` after a deferral that began at the deadline or later. */
  private deferralRanOutOver(request: RequestRecord): boolean {
    const from = claimsOf(request.token!).exp * 1000 - RENEW_MARGIN_MS + MAX_DEFERRAL_MS
    const process = this.world.processes.find(p => p.process.id === request.process)
    return process!.episodes.some(
      e =>
        e.jti === request.jti &&
        e.startedAtClientClock >= from &&
        request.dispatchedAt <= e.startedAt &&
        (request.endedAt ?? Infinity) > e.startedAt
    )
  }

  private excuseEpisode(episode: RenewalEpisode): void {
    if (episode.endedAt === undefined) return
    const { sid, jti, endedAt, status } = episode
    const attempts = episode.attempts.map(tag => this.log.find(l => l.tag === tag)!)
    const last = attempts.at(-1)!
    if (renewed(episode)) {
      // Inside the overlap the server answered with the token it already had, and then an earlier
      // attempt, given up, reached it once the overlap was over and replaced that token.
      const late = attempts.find(
        a => a.status === 200 && a.arrivedOrder! > last.arrivedOrder! && a.issued !== last.issued
      )
      if (late)
        this.excuse({
          excuse: 'lateAttempt',
          sid,
          jti: claimsOf(last.issued!).jti,
          from: late.arrivedAt!,
        })
      return
    }
    const earlier = attempts.slice(0, -1)
    if (status === undefined && attempts.some(a => a.status === 200 && a.arrivedAt! <= endedAt))
      this.excuse({ excuse: 'successorLost', sid, jti, from: endedAt })
    const byPolicy = status === 401 && this.policyRefusals.some(p => p.tag === last.tag)
    // An earlier attempt renewed, its answer was lost and the last answer brought no token. It
    // excuses only the next use of that token, the one that ends the session.
    const lostEarlier = earlier.some(
      a => a.status === 200 && a.arrivedOrder! < (last.arrivedOrder ?? Infinity)
    )
    if (status !== undefined && (status !== 401 || byPolicy) && lostEarlier) {
      const next = this.reuses
        .filter(r => r.sid === sid && r.jti === jti && r.atMs >= endedAt)
        .sort((a, b) => a.atMs - b.atMs)[0]
      if (next) this.excuse({ excuse: 'successorLost', sid, jti, tag: next.tag, from: endedAt })
    }
    // A later attempt was that next use: the clock went back, so it could not tell that the time
    // to ask again was over.
    const lost = earlier.find(a => a.status === 200 && a.answeredAt === undefined)
    const again = attempts.find(a => a.order > (lost?.order ?? Infinity) && a.status === 401)
    const reuse = this.reuses.find(r => r.tag === again?.tag)
    if (reuse && again && this.clockWentBack(attempts[0]!.order, again.order, 'order'))
      this.excuse({ excuse: 'successorLost', sid, jti, tag: again.tag, from: reuse.atMs })
    for (const [i, a] of attempts.entries()) {
      if (a.status !== 200 || !a.givenUp) continue
      const later = attempts.slice(i + 1).map(x => x.arrivedOrder)
      const decidedBefore =
        later.some(o => o !== undefined && o < a.arrivedOrder!) &&
        !later.some(o => o !== undefined && o > a.arrivedOrder!)
      if (a.arrivedAt! > endedAt || decidedBefore)
        this.excuse({ excuse: 'lateAttempt', sid, jti, from: a.arrivedAt! })
    }
  }

  /**
   * Refusals that the desktop does not act on, because a large body of the same token was on its
   * way and nothing proved that the token had expired. A revocation behind one of them is learnt at
   * the first refusal after that body, or at the deadline.
   */
  withheldRefusals(): { sid: string; tag: string; from: number; until: number }[] {
    const out: { sid: string; tag: string; from: number; until: number }[] = []
    for (const l of this.log) {
      if (!CONSUMER_ROUTES.has(l.route) || l.status !== 401 || l.answeredAt === undefined) continue
      const from = l.answeredAt
      const expiresAt = claimsOf(l.token!).exp * 1000
      const skew = this.skewAt(from)
      if (from + skew >= expiresAt + TOLERANCE_MS) continue
      const process = this.world.processes.find(p => p.process.id === l.process)!
      if (lastOf(process.installed, i => i.order <= l.answeredOrder!)?.token !== l.token) continue
      const bodies = this.log.filter(
        b => b !== l && b.jti === l.jti && b.process === l.process && isLarge(b)
      )
      const endOf = (b: RequestRecord) => b.endedAt ?? Infinity
      const around = bodies.filter(
        b => b.order < l.answeredOrder! && (b.endedOrder ?? Infinity) > l.answeredOrder!
      )
      if (around.length === 0) continue
      let bodiesEnd = Math.max(...around.map(endOf))
      for (;;) {
        const open = bodies.filter(b => b.dispatchedAt <= bodiesEnd && endOf(b) > bodiesEnd)
        if (open.length === 0) break
        bodiesEnd = Math.max(...open.map(endOf))
      }
      const end = Math.min(bodiesEnd, expiresAt + TOLERANCE_MS - skew)
      const contact = this.log.find(
        c => c.sid === l.sid && c.answeredAt! > end && SESSION_REFUSED.has(c.status ?? 0)
      )
      // After a jump ahead, the deadline notices at its next look at the clock.
      const jump = lastOf(
        this.world.skews,
        (s, i, all) => s.at <= from && s.skewMs > (all[i - 1]?.skewMs ?? 0)
      )
      const noticed = (jump?.at ?? -Infinity) + DEADLINE_TICK_MS
      const deadline =
        Math.max(expiresAt - RENEW_MARGIN_MS - skew, noticed) + MAX_DEFERRAL_MS + RENEW_TIMEOUT_MS
      out.push({
        sid: l.sid!,
        tag: l.tag,
        from,
        until: Math.min(contact?.answeredAt ?? Infinity, deadline),
      })
    }
    return out
  }

  /** The session is over, and the refusal that said so was withheld. */
  private mayBeUnaware(sid: string): boolean {
    if (this.world.serverAlive(sid)) return false
    const now = this.world.clock.serverNow()
    return this.withheldRefusals().some(w => w.sid === sid && w.from <= now && now <= w.until)
  }

  // ─── What the app sees of the core ─────────────────────────────────────────

  /** The core refuses to send although there is a session. */
  isSuspended(desktop: ModelDesktop = this.world.desktop): boolean {
    const { core } = desktop
    let sends = false
    // The request is called in this very step, or not at all.
    core
      .sendInCommit(async () => {
        sends = true
      })
      .catch(() => undefined)
    return core.credential !== null && !sends
  }

  // ─── Invariants ────────────────────────────────────────────────────────────

  /** What must hold at every rest. */
  atRest(): string[] {
    this.findExcuses()
    const out = [
      ...this.world.violations,
      ...this.reuseViolations(),
      ...this.expiryViolations(),
      ...this.requestViolations(),
      ...this.renewalViolations(),
      ...this.diskViolations(),
      ...this.world.processes.flatMap(desktop => [
        ...this.logoutViolations(desktop),
        ...this.signInViolations(desktop),
      ]),
    ]
    out.push(...this.repeatedEnds())
    const { shownUser, core, queueDepth } = this.world.desktop
    if (shownUser !== undefined && queueDepth === 0)
      if (shownUser !== (core.credential?.userId ?? null))
        out.push('the app shows another user than the one of its token')
    const deadlock = this.world.deadlock(this.world.desktop, true)
    if (deadlock) out.push(deadlock)
    return out
  }

  private askedToEnd({ process }: ModelDesktop): RequestRecord[] {
    return this.log.filter(l => l.route === 'logout' && l.process === process.id)
  }

  /**
   * A logout tells the server once, with the token that it has and as soon as the disk is empty,
   * and does not wait long for the answer. Only a request that got lost or an error of the server
   * excuses a session that is alive after it.
   */
  private logoutViolations(desktop: ModelDesktop): string[] {
    const { logouts, process } = desktop
    if (!logouts) return []
    const out: string[] = []
    const asked = this.askedToEnd(desktop)
    const during = (l: RequestRecord, { order, endedOrder = Infinity }: Logout) =>
      order !== undefined && l.order > order && l.order < endedOrder
    for (const logout of logouts) {
      const { sid, clearedAt, endedOrder } = logout
      if (!sid) continue
      const sent = this.log.filter(l => l.process === process.id && during(l, logout))
      if (sent.some(l => l.route === 'renew')) out.push('a logout renewed the token')
      if (sent.some(l => l.tag.startsWith('part#'))) out.push('a part left after the logout')
      const own = asked.filter(l => l.sid === sid && during(l, logout))
      if (own.length > 1) out.push('a logout asked the server twice')
      const [request] = own
      if (!request) {
        if (endedOrder !== undefined) out.push('a logout did not tell the server')
        continue
      }
      if (request.status === 200 && this.world.serverAlive(sid))
        out.push(`${this.name(sid)} outlived its logout`)
      if (clearedAt === undefined || clearedAt > request.dispatchedAt)
        out.push('a logout told the server before the disk was empty')
      else if (this.awakeBetween(clearedAt, request.dispatchedAt) > 0)
        out.push('a logout told the server long after the disk was empty')
      const until = request.endedAt ?? (process.alive ? this.world.clock.serverNow() : 0)
      if (this.awakeBetween(request.dispatchedAt, until) > REVOCATION_TIMEOUT_MS)
        out.push('a logout waited too long for the server')
    }
    for (const l of asked)
      if (desktop.installed.some(i => i.sid === l.sid) && !logouts.some(x => during(l, x)))
        out.push(`${l.tag} ended a session that the user had not left`)
    return out
  }

  /** The session of a sign-in that the app did not take is ended, and its token goes nowhere else. */
  private signInViolations(desktop: ModelDesktop): string[] {
    const out: string[] = []
    const asked = this.askedToEnd(desktop)
    for (const { tag, settled } of desktop.signIns ?? []) {
      const { issued, answeredAt } = this.log.find(l => l.tag === tag) ?? {}
      if (!settled || !issued || answeredAt === undefined) continue
      const { sid } = claimsOf(issued)
      if (desktop.installed.some(i => i.sid === sid)) continue
      const own = asked.filter(l => l.sid === sid)
      if (own.length !== 1)
        out.push(`the server was asked ${own.length} times to end an unused session`)
      else if (own[0]!.status === 200 && this.world.serverAlive(sid))
        out.push(`${this.name(sid)} was never used and is alive`)
      const elsewhere = this.world.processes.some(p => p.installed.some(i => i.sid === sid))
      if (elsewhere || this.world.store.operations.some(o => o.token === issued))
        out.push('the token of a sign-in that the app did not take was kept')
    }
    return out
  }

  /** A session ends once, unless a start took it up again: the app had quit before the disk forgot. */
  private repeatedEnds(): string[] {
    const ends = this.world.processes.flatMap(p => p.ended)
    const installed = this.world.processes.flatMap(p => p.installed)
    return ends
      .filter((end, i) => {
        const before = lastOf(ends.slice(0, i), e => e.sid === end.sid)
        if (!before || this.isExcused(end.sid)) return false
        return !installed.some(
          x =>
            x.sid === end.sid &&
            x.via === 'restore' &&
            x.order > before.order &&
            x.order < end.order
        )
      })
      .map(({ sid }) => `ended again: ${this.name(sid)}`)
  }

  private reuseViolations(): string[] {
    return this.reuses
      .filter(
        r =>
          !this.excuses.some(
            e =>
              EXCUSES_REUSE.includes(e.excuse) &&
              e.sid === r.sid &&
              (e.tag === undefined ? e.jti === undefined || e.jti === r.jti : e.tag === r.tag) &&
              e.from <= r.atMs
          )
      )
      .map(r => `replaced token presented: ${r.tag} with ${this.name(r.jti)}`)
  }

  /** A clock behind, or one that was until less than a tick of the deadline ago. */
  private clockIsBehind(): boolean {
    const { skews, clock } = this.world
    if (clock.clientSkewMs < -TOLERANCE_MS) return true
    const behind = lastIndex(skews, s => s.skewMs < -TOLERANCE_MS)
    const corrected = behind < 0 ? undefined : skews[behind + 1]
    return (
      corrected !== undefined &&
      this.awakeBetween(corrected.at, clock.serverNow()) <= DEADLINE_TICK_MS
    )
  }

  private expiryViolations(): string[] {
    const { world } = this
    const { desktop } = world
    const out: string[] = []
    const credential = desktop.core.credential
    const busy = desktop.queueDepth > 0
    if (credential && !busy) {
      const expired = !world.network.servers[0].notExpired(credential.token)
      if (expired && !world.asleep && !this.isSuspended())
        if (this.clockIsBehind())
          this.excuse({
            excuse: 'clockBehind',
            sid: credential.sid,
            jti: credential.jti,
            from: world.clock.serverNow(),
          })
        else out.push(`expired token in use: ${this.name(credential.jti)}`)
      const deadlines = world.clock.pendingTimers().filter(t => t.label === CORE_TIMER)
      if (deadlines.length !== 1) out.push(`${deadlines.length} deadlines armed`)
      else if (deadlines[0]!.at - world.clock.monoNow() > DEADLINE_TICK_MS)
        out.push('the deadline looks at the clock too late')
    }
    const suspended = this.expectedSuspension(desktop)
    if (!busy && credential && suspended !== null && suspended !== this.isSuspended())
      out.push(suspended ? 'a session that should be suspended' : 'a session suspended for nothing')
    const state = this.expectedState(desktop)
    if (!busy && desktop.core.renewalState !== state)
      out.push(`renewal state ${desktop.core.renewalState} instead of ${state}`)
    if ((desktop.states.at(-1)?.state ?? 'ok') !== desktop.core.renewalState)
      out.push('a change of the renewal state was not told')
    for (const process of world.processes) out.push(...this.sentWhileSuspended(process))
    return out
  }

  /**
   * Whether the session has to be suspended, from the clocks, the network and the `exp` of the
   * token. Null when it may be either: the client's clock went past the end of the token and came
   * back, or has only just gone.
   */
  private expectedSuspension(desktop: ModelDesktop): boolean | null {
    const { world } = this
    const jti = desktop.core.credential?.jti
    const token = lastOf(desktop.installed, i => i.jti === jti)
    if (!token) return null
    const over = token.expiresAtMs + TOLERANCE_MS
    const now = world.clock.serverNow()
    const failedOver = desktop.episodes.some(
      e =>
        e.jti === jti &&
        e.trigger !== 'restore' &&
        e.endedAt !== undefined &&
        e.endedAt >= token.at &&
        !renewed(e) &&
        e.endedAtClientClock! >= over
    )
    if (failedOver) return true
    // The first instant, since the token was installed, at which the client's clock passed `over`.
    const later = world.skews.filter(s => s.order > token.order)
    const spans = [{ at: token.at, skewMs: token.skewMs }, ...later]
    const passed = spans.map((s, i) => {
      const at = Math.max(s.at, over - s.skewMs)
      return at <= (spans[i + 1]?.at ?? now) ? at : null
    })
    const first = passed.find(at => at !== null)
    if (first === undefined || first === null) return false
    const since = passed.at(-1) ?? null
    if (since === null || world.asleep) return null
    // Awake, the deadline looks at the clock every 5 min, and not before the floor of a renewal.
    return this.awakeBetween(since, now) > DEADLINE_TICK_MS + RENEWAL_FLOOR_MS ? true : null
  }

  private expectedState(desktop: ModelDesktop): string {
    const sid = desktop.core.credential?.sid
    if (!sid) return 'ok'
    const own = desktop.episodes.filter(e => e.sid === sid && e.endedAt !== undefined)
    const since = own.slice(lastIndex(own, renewed) + 1)
    if (since.some(e => e.status === 426)) return 'upgrade'
    return (this.expectedSuspension(desktop) ?? this.isSuspended(desktop)) ? 'unrenewed' : 'ok'
  }

  /**
   * A renewal failed with the token certainly expired: until one works, nobody presents it. A
   * restore that installs it again has asked `/me` first.
   */
  private sentWhileSuspended(desktop: ModelDesktop): string[] {
    const { episodes, installed, process } = desktop
    return episodes.flatMap((e, i) => {
      const token = installed.find(x => x.jti === e.jti)
      if (!token || e.endedAt === undefined || renewed(e) || e.trigger === 'restore') return []
      if (e.endedAtClientClock! < token.expiresAtMs + TOLERANCE_MS) return []
      const next = episodes.slice(i + 1).find(x => x.jti === e.jti && renewed(x))
      const restored = installed.find(x => x.jti === e.jti && x.at >= e.endedAt!)
      const until = Math.min(next?.startedAt ?? Infinity, restored?.at ?? Infinity)
      return this.log
        .filter(
          l =>
            l.process === process.id &&
            l.jti === e.jti &&
            CONSUMER_ROUTES.has(l.route) &&
            l.dispatchedAt > e.endedAt! &&
            l.dispatchedAt < until
        )
        .slice(0, 1)
        .map(l => `${l.tag} presented a token that could not be renewed`)
    })
  }

  private requestViolations(): string[] {
    const out: string[] = []
    const asked = new Map<string, RequestRecord[]>()
    for (const l of this.log) {
      const issuer = this.world.network.servers.findIndex(s => l.sid && s.rows.has(l.sid))
      if (issuer >= 0 && issuer !== l.env)
        out.push(`${l.tag} took a token to the server of another environment`)
      if (l.forSid && l.sid !== l.forSid)
        out.push(`${l.tag} of ${this.name(l.forSid)} presented a token of ${this.name(l.sid)}`)
      if (!l.tag.startsWith('me#')) continue
      const key = `${l.process} ${l.token}`
      asked.set(key, [...(asked.get(key) ?? []), l])
    }
    for (const questions of asked.values()) {
      const windows = questions.map((first, i) =>
        questions.slice(i).filter(l => l.dispatchedAt - first.dispatchedAt < 30_000)
      )
      if (windows.some(w => w.length > 5))
        out.push('/me asked more than 5 times in 30 s with one token')
      else if (windows.some(w => w.length === 5 && !this.hasTwoChecksAndRefusedWatch(w)))
        out.push('/me asked more than 4 times in 30 s with one token')
    }
    for (const route of this.world.network.runaways)
      out.push(`more than ${BURST_MAX} requests in one instant: ${route}`)
    for (const process of this.world.processes) {
      if (process.restoreRenewals.some(n => n > 1)) out.push('a restore renewed more than once')
      const renewals = this.log.filter(l => l.route === 'renew' && l.process === process.process.id)
      if (renewals.some((r, i) => i > 0 && !(renewals[i - 1]!.endedOrder! < r.order)))
        out.push('two renewals at once')
    }
    for (const [i, b] of this.world.restores.entries()) {
      const a = this.world.restores[i - 1]
      if (a?.process === b.process && a.env === b.env && b.at - a.at < RESTORE_RETRY_MS)
        out.push('a restore repeated too soon')
    }
    return out
  }

  /**
   * The one way to a fifth question. A renewal brings the token and asks with it once it is saved;
   * another renewal of that token is refused and asks too, whatever it was that wanted it. Meanwhile
   * a watch that is refused although the session is alive asks for itself.
   */
  private hasTwoChecksAndRefusedWatch(window: RequestRecord[]): boolean {
    const { process, token } = window[0]!
    const own = this.log.filter(l => l.process === process)
    const brought = own.find(l => l.route === 'renew' && l.issued === token)
    const next = own.find(
      l =>
        l.route === 'renew' &&
        l.token === token &&
        l.order > window[0]!.order &&
        l.order < window.at(-1)!.order
    )
    if (brought?.answeredAt === undefined || next === undefined) return false
    if (window[0]!.order < brought.answeredOrder!) return false
    return own.some(
      l =>
        (l.route === 'watchOpen' || l.route === 'watchPut') &&
        l.token === token &&
        l.status === 401 &&
        l.order > window[0]!.order &&
        window.some(me => me.status === 200 && me.order > (l.answeredOrder ?? Infinity))
    )
  }

  private renewalViolations(): string[] {
    const out: string[] = []
    for (const desktop of this.world.processes) {
      const perToken = new Map<string, number>()
      const seen = new Set<string>()
      for (const e of desktop.episodes) {
        const tooSoon = this.renewedTooSoon(desktop, e)
        if (tooSoon) out.push(tooSoon)
        if (!seen.has(e.jti)) {
          seen.add(e.jti)
          const late = this.renewedLate(desktop, e)
          if (late) out.push(late)
        }
        if (!renewed(e) || this.wasRefused(desktop, e)) continue
        if (
          this.sameTokenWithClockAhead(desktop, e) &&
          !(e.trigger === 'deadline' && this.underFloor(desktop, e))
        )
          continue
        perToken.set(e.jti, (perToken.get(e.jti) ?? 0) + 1)
      }
      for (const [jti, count] of perToken)
        if (count > 1 && !this.keychainKept(desktop, jti))
          out.push(`${count} renewals of ${this.name(jti)}`)
    }
    return out
  }

  /** Somebody refused that very token before its renewal. */
  private wasRefused(desktop: ModelDesktop, e: RenewalEpisode): boolean {
    return (
      e.trigger === 'refusal' &&
      this.log.some(
        l =>
          l.process === desktop.process.id &&
          l.jti === e.jti &&
          l.route !== 'renew' &&
          l.status === 401 &&
          (l.answeredAt ?? Infinity) <= e.startedAt
      )
    )
  }

  /**
   * Time awake from the renewal that brought `token`, if any, until `at`. For 30 s nobody acts on a
   * refusal of that token: the server had just said that the session was alive.
   */
  private sinceRenewal(
    process: number,
    token: string | undefined,
    until: { at: number; order: number }
  ): number {
    const renewal = lastOf(
      this.log,
      r =>
        r.route === 'renew' &&
        r.process === process &&
        r.issued === token &&
        r.answeredOrder! < until.order
    )
    return renewal ? this.awakeBetween(renewal.answeredAt!, until.at) : Infinity
  }

  private keychainKept(desktop: ModelDesktop, jti: string): boolean {
    const sid = desktop.episodes.find(e => e.jti === jti)!.sid
    return this.excuses.some(e => e.excuse === 'keychainKeptToken' && e.sid === sid)
  }

  /** Renewed less than 30 s after the renewal that brought that very token. */
  private underFloor(desktop: ModelDesktop, e: RenewalEpisode): boolean {
    const { token, order } = this.log.find(l => l.tag === e.attempts[0])!
    const until = { at: e.startedAt, order }
    return this.sinceRenewal(desktop.process.id, token, until) < RENEWAL_FLOOR_MS - 1
  }

  private renewedTooSoon(desktop: ModelDesktop, e: RenewalEpisode): string | null {
    if ((e.trigger === 'deadline' || e.trigger === 'refusal') && this.underFloor(desktop, e))
      return `renewed (${e.trigger}) within 30 s of the renewal that brought the token`
    const own = desktop.episodes.slice(0, desktop.episodes.indexOf(e))
    const wait = this.waitAfter(own.filter(x => x.sid === e.sid))
    // Each call of a restore may renew once, and a jump of the clock may end the wait.
    if (!wait || e.trigger === 'restore' || e.trigger === undefined) return null
    if (this.jumpedBetween(wait.since.at, e.startedAt)) return null
    const left = this.leftOf(wait, this.startOf(e))
    if (left <= 1) return null
    if (mayGoEarly(e) && !wait.answered) {
      const since = this.awakeBetween(wait.since.at, e.startedAt)
      if (since > UNANSWERED_WAIT_MS - 1) return null
      return `renewed ${since} ms after a renewal that nobody answered`
    }
    return `renewed (${e.trigger}) ${left} ms before the end of its wait of ${wait.ms} ms`
  }

  /** Whether the client got an answer to any attempt of `e`. */
  private wasAnswered(e: RenewalEpisode): boolean {
    return e.attempts.some(tag => this.log.find(l => l.tag === tag)!.answeredAt !== undefined)
  }

  /** The wait that `episodes`, all of one session, leave behind. Null after a renewal that worked. */
  private waitAfter(episodes: RenewalEpisode[]): Wait | null {
    let step = FIRST_STEP_MS
    let wait: Wait | null = null
    for (const e of episodes) {
      if (e.endedAt === undefined) continue
      if (renewed(e)) {
        step = FIRST_STEP_MS
        wait = null
        continue
      }
      const answered = this.wasAnswered(e)
      const early: boolean =
        wait !== null && !wait.answered && mayGoEarly(e) && this.leftOf(wait, this.startOf(e)) > 0
      if (early && !answered) {
        // Neither the end of the wait nor the length of the next one moves.
        const ms: number = Math.max(this.leftOf(wait!, endOf(e)), UNANSWERED_WAIT_MS)
        wait = { since: endOf(e), ms, answered }
      } else if (e.status === 426) wait = { since: endOf(e), ms: OUTDATED_WAIT_MS, answered }
      else {
        wait = { since: endOf(e), ms: Math.max(step, waitAsked(e)), answered }
        step = Math.min(MAX_STEP_MS, step * 2)
      }
    }
    return wait
  }

  /** The wall clock counts a sleep, and the monotonic one does not go back. */
  private leftOf({ since, ms }: Wait, until: Instant): number {
    const wall = ({ at, order }: Instant) =>
      at + (lastOf(this.world.skews, s => s.order <= order)?.skewMs ?? 0)
    return ms - Math.max(wall(until) - wall(since), this.awakeBetween(since.at, until.at))
  }

  private startOf(e: RenewalEpisode): Instant {
    return { at: e.startedAt, order: this.log.find(l => l.tag === e.attempts[0])!.order }
  }

  /**
   * Whether a request must work now: every server answers, the session is alive, and what stopped
   * the last renewal, if anything did, was the lack of an answer more than 5 s ago.
   */
  mustServe(): boolean {
    const { world } = this
    const { desktop, network, store, clock } = world
    const credential = desktop.core.credential
    if (!credential || !world.serverAlive(credential.sid)) return false
    const { refusingRoutes, policyOff, ...outages } = network.faults
    if (policyOff !== null || refusingRoutes.size > 0) return false
    if (network.down || Object.values(outages).some(Boolean)) return false
    if (network.stallNext || network.slowNext || network.refuseNext || store.slowMs > 0)
      return false
    // An expired token that this clock sees fresh is found out by its refusal, which has to wait.
    if (clock.clientSkewMs < 0 || world.asleep || desktop.queueDepth > 0) return false
    if (this.log.some(l => isLarge(l) && l.endedAt === undefined)) return false
    this.findExcuses()
    if (this.isExcused(credential.sid)) return false
    const own = desktop.episodes.filter(e => e.sid === credential.sid)
    const wait = this.waitAfter(own)
    return wait === null || !wait.answered
  }

  /**
   * The first renewal of a token leaves at its deadline, plus the longest deferral. The time asleep
   * does not count, nor the time that the renewer spent waiting for the queue or saving a token.
   */
  private renewedLate(desktop: ModelDesktop, e: RenewalEpisode): string | null {
    // A restore renews a token that nobody was using until then. A process that ended before its
    // renewal did not say which one it was.
    if (e.trigger === 'restore' || e.trigger === undefined) return null
    const token = lastOf(desktop.installed, i => i.jti === e.jti && i.at <= e.startedAt)
    if (!token) return null
    // What a renewal brings has no deadline in its first 30 s, however old this clock sees it.
    const earliest = token.at + (token.via === 'renewal' ? RENEWAL_FLOOR_MS : 0)
    const due = Math.max(earliest, renewAt(token) - token.skewMs)
    if (this.world.skews.some(s => s.order > token.order && s.at <= e.startedAt)) return null
    const waited = desktop.coreSections.reduce(
      (sum, w) => sum + this.awakeBetween(Math.max(due, w.from), Math.min(e.startedAt, w.to)),
      0
    )
    const elapsed = this.awakeBetween(due, e.startedAt) - waited
    // Without the event of the system, the deadline learns of a sleep when it next looks at the clock.
    const unnoticed = this.world.sleeps.some(
      x => x.to >= token.at && x.from <= e.startedAt && (x.wokeAt ?? Infinity) > x.to
    )
    const notice = unnoticed ? DEADLINE_TICK_MS : 0
    return elapsed > notice + MAX_DEFERRAL_MS + 2 * RENEW_TIMEOUT_MS + 2_000
      ? `renewed ${elapsed} ms after its deadline`
      : null
  }

  /** The server answered with the token it had just issued, which the client's clock sees old. */
  private sameTokenWithClockAhead(desktop: ModelDesktop, e: RenewalEpisode): boolean {
    const own = desktop.installed.find(i => i.jti === e.jti)
    if (!own || e.startedAt >= renewAt(own) || e.startedAtClientClock < renewAt(own)) return false
    return desktop.installed.some(
      i =>
        i.jti === e.jti &&
        (e.trigger === 'restore'
          ? i.via === 'restore' && i.at >= e.endedAt!
          : i.via === 'renewal' && i.at === e.endedAt)
    )
  }

  private diskViolations(): string[] {
    const { store, desktop, environment, startReads } = this.world
    const out = startReads
      .filter(r => !r.allowed.includes(r.read))
      .map(() => 'the app started with an older token than the last one saved')
    const token = this.world.token
    // One that a crash cut short changed nothing.
    const last = lastOf(store.operations, o => o.env === environment.active && o.done)
    // Something is still being written, or the keychain refused the last save.
    if (!token || desktop.queueDepth > 0 || store.waitsForKeychain) return out
    if (last?.kept || store.slots[environment.active] === token) return out
    if (last?.kind === 'save' && last.token === token && store.slots[environment.active] === null)
      return out
    return [...out, 'the saved token is not the one in use']
  }

  /** What must hold at the end, with every fault gone and time to recover. */
  atTheEnd(): string[] {
    const out = this.atRest()
    const { world } = this
    const { desktop, expectedSid } = world
    const credential = desktop.core.credential
    const suspended = this.isSuspended()
    if (expectedSid && world.serverAlive(expectedSid) && !this.isExcused(expectedSid)) {
      const endedAt = world.processes.flatMap(p => p.ended).find(x => x.sid === expectedSid)?.at
      const excusedThen = endedAt !== undefined && this.isExcused(expectedSid, endedAt)
      if (credential?.sid !== expectedSid && !excusedThen)
        out.push(`live session lost: ${this.name(expectedSid)}`)
      else if (suspended) out.push(`live session suspended: ${this.name(expectedSid)}`)
    }
    if (credential && !this.isExcused(credential.sid) && !this.mayBeUnaware(credential.sid)) {
      if (!world.serverAlive(credential.sid))
        out.push(`ended session still held: ${this.name(credential.sid)}`)
      else if (!suspended) {
        if (!world.serverAccepts(credential.token)) out.push('the server refuses the token in use')
        const { notifications, watch } = desktop
        const { open } = notifications
        if (notifications.wanted && !(open && world.serverAccepts(open.token)))
          out.push('the notifications did not come back')
        if (watch.wanted && !watch.open) out.push('the watch did not come back')
      }
    }
    return [...out, ...this.endsNotTold()]
  }

  /** A session that the server ended was ended here once, unless a later sign-in replaced it. */
  private endsNotTold(): string[] {
    const { installed, ended, core } = this.world.desktop
    const lost = (i: Installed, at: number) =>
      i.via !== 'restore' &&
      !this.world.serverAlive(i.sid) &&
      core.credential?.sid !== i.sid &&
      !this.isExcused(i.sid) &&
      !installed.slice(at + 1).some(n => n.via === 'login' && n.sid !== i.sid) &&
      ended.filter(x => x.sid === i.sid).length !== 1
    return installed.some(lost) ? ['a session ended without being told once'] : []
  }

  /** With the faults gone and no use at all, the renewer recovers a live session by itself. */
  recoveredAlone(): string[] {
    const credential = this.world.desktop.core.credential
    if (!credential || !this.isSuspended() || !this.world.serverAlive(credential.sid)) return []
    if (this.isExcused(credential.sid) || this.clockIsBehind()) return []
    return ['live session suspended although the server answers']
  }

  /**
   * A refusal of the token in use, with its session ended elsewhere, asks for a renewal. Not one
   * that a large body withheld, nor one that came while the session had to wait, while `/me`
   * was answering about a failed renewal, or in the 30 s after the renewal that brought the token.
   */
  unheardRefusals(): string[] {
    const { desktop } = this.world
    const credential = desktop.core.credential
    if (!credential || this.world.serverAlive(credential.sid)) return []
    const mine = this.log.filter(l => l.token === credential.token)
    const withheld = new Set(this.withheldRefusals().map(w => w.tag))
    // A body that left while the refusal waited for the queue withholds it too.
    const bodyMeanwhile = (l: RequestRecord) =>
      mine.some(
        b =>
          isLarge(b) &&
          b.order > l.answeredOrder! &&
          !desktop.queueIdle.some(
            idle =>
              idle.order > l.answeredOrder! &&
              idle.order < b.order &&
              (idle.to ?? Infinity) > idle.from
          )
      )
    return mine
      .filter(l => CONSUMER_ROUTES.has(l.route) && l.status === 401 && l.answeredAt !== undefined)
      .filter(l => l.process === desktop.process.id && !withheld.has(l.tag) && !bodyMeanwhile(l))
      .filter(
        l => !mine.some(r => r.route === 'renew' && (r.answeredAt ?? Infinity) >= l.answeredAt!)
      )
      .filter(
        l =>
          !this.wasWaiting(desktop, credential.sid, { at: l.answeredAt!, order: l.answeredOrder! })
      )
      .filter(l => !mine.some(m => this.closesCheckDuring(desktop, m, l.answeredOrder!)))
      .filter(l => {
        const until = { at: l.answeredAt!, order: l.answeredOrder! }
        return this.sinceRenewal(desktop.process.id, l.token, until) >= RENEWAL_FLOOR_MS
      })
      .map(l => `nobody asked whether the session was over after ${l.tag}`)
  }

  /**
   * `me` is the question that a failed renewal of that token left, still without an answer at
   * `order`: whoever is refused meanwhile joins that check. The question of a recheck opens none.
   */
  private closesCheckDuring(desktop: ModelDesktop, me: RequestRecord, order: number): boolean {
    return (
      me.route === 'me' &&
      me.order < order &&
      (me.endedOrder ?? Infinity) > order &&
      desktop.episodes.some(e => e.jti === me.jti && !renewed(e) && e.endedAt === me.dispatchedAt)
    )
  }

  /** Whether an earlier failure kept the session from renewing at `at`. */
  private wasWaiting(desktop: ModelDesktop, sid: string, at: Instant): boolean {
    const own = desktop.episodes.filter(
      e => e.sid === sid && (e.endedOrder ?? Infinity) <= at.order
    )
    const wait = this.waitAfter(own)
    return wait !== null && this.leftOf(wait, at) >= 0
  }

  /** Whether `token` could still be the current one of its session. For messages. */
  describe(): string {
    const { desktop, trace } = this.world
    const credential = readSessionCredential(this.world.token)
    return [
      `excuses: ${this.names().join(', ') || 'none'}`,
      ...trace.slice(-60),
      `token: ${this.name(credential?.jti)}, state: ${desktop.core.renewalState}`,
      this.log
        .map(l => `${l.tag}:${this.name(l.jti)}:${l.status ?? (l.arrivedAt ? '?' : 'lost')}`)
        .join(' '),
    ].join('\n  ')
  }
}
