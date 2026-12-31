import { decodeJwtPayload } from '../../src/gfs/watchProtocol.js'
import { SESSION_TOKEN_TTL_SECONDS, sessionUuid, testSessionToken } from '../sessionTokens.js'

/**
 * How the edge and control-api treat a V2 session, in memory and on a given clock. Every answer
 * here was observed on the real services; `sessionServerConformance.test.ts` replays the recorded
 * observations against this class.
 *
 * - The database clock is truncated to the second, so a replaced token is accepted for 10 to 11 s.
 * - Any other token of the session that is not the current one ends the whole session.
 * - `/me` and the protected routes refuse an expired token before looking at the session, so they
 *   end nothing. A renewal and a logout do look at it: an expired token of a live session is
 *   renewed.
 * - A renewal inside those 10 s answers with the token that is already the current one.
 *
 * When several faults are on, the first of control-api down, service credential, minimum version,
 * policy and database answers.
 */

export const TOKEN_TOLERANCE_MS = 5_000
const OVERLAP_MS = 10_000
const IDLE_MS = 14 * 24 * 3_600_000
const ABSOLUTE_MS = 30 * 24 * 3_600_000
const NOTIFICATIONS_MAX_LIFE_MS = 10 * 60_000

export type SessionClaims = {
  sub: string
  sid: string
  jti: string
  sv: number
  iat: number
  exp: number
  email: string
}

export const claimsOf = (token: string): SessionClaims =>
  decodeJwtPayload(token) as unknown as SessionClaims

export type SessionRow = {
  sid: string
  userId: string
  sv: number
  currentJti: string
  currentIssuedAtMs: number
  priorJti: string | null
  priorJtiExpiresAtMs: number | null
  idleExpiresAtMs: number
  absoluteExpiresAtMs: number
  revocationReason: string | null
}

export type Reply = { status: number; body: unknown; headers: Record<string, string> }

export type SessionServerFaults = {
  /** control-api refuses the credential of the edge itself. */
  credentialRefused: boolean
  /** The policy asks for a newer client than this one. */
  minimumVersion: boolean
  /** The policy issues no V2 session, or does not accept one either. */
  policyOff: 'issuance' | 'acceptance' | null
  databaseDown: boolean
  controlApiDown: boolean
  /** Routes that answer 401 for a reason of their own: the session is alive and can be renewed. */
  refusingRoutes: ReadonlySet<string>
}

export const noFaults = (): SessionServerFaults => ({
  credentialRefused: false,
  minimumVersion: false,
  policyOff: null,
  databaseDown: false,
  controlApiDown: false,
  refusingRoutes: new Set(),
})

/** Wrong on purpose: the conformance test must tell each of them from the real servers. */
export type ServerDrift =
  | 'overlapNotTruncated'
  | 'overlapOfElevenSeconds'
  | 'expiredTokenEndsSession'
  | 'renewalInOverlapRotates'
  | 'expiredTokenIsNotRenewed'
  | 'logoutAnswers401'
  | 'refusedCredentialWithoutRetryAfter'
  | 'minimumVersionShownByMe'

type Route = 'login' | 'renew' | 'me' | 'protected' | 'logout'

const reply = (status: number, error: unknown, retryAfter?: string): Reply => ({
  status,
  body: { error },
  headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
})

export class FakeSessionServer {
  readonly rows = new Map<string, SessionRow>()
  /** Requests that presented a replaced token outside its overlap, and ended the session. */
  readonly reuses: { sid: string; jti: string; tag: string; atMs: number }[] = []
  /** Renewals refused by the policy, with the session alive. */
  readonly policyRefusals: { sid: string; tag: string; atMs: number }[] = []
  private readonly names = new Map<string, string>()

  /** `prefix` keeps the ids of two servers apart; `faults` lets them share theirs. */
  constructor(
    private readonly now: () => number,
    private readonly options: { prefix?: string; drift?: ServerDrift } = {},
    readonly faults: SessionServerFaults = noFaults()
  ) {}

  private drifts(drift: ServerDrift): boolean {
    return this.options.drift === drift
  }

  private newId(kind: 'sid' | 'jti'): string {
    const name = `${this.options.prefix ?? ''}${kind}-${this.names.size + 1}`
    const id = sessionUuid(name)
    this.names.set(id, name)
    return id
  }

  /** The readable name of a `sid` or `jti` of this server. */
  nameOf(id: string): string | undefined {
    return this.names.get(id)
  }

  private dbNow(): number {
    return this.drifts('overlapNotTruncated') ? this.now() : Math.floor(this.now() / 1000) * 1000
  }

  private tokenOf(row: SessionRow, email: string): string {
    const iat = row.currentIssuedAtMs / 1000
    return testSessionToken('fake server', {
      userId: row.userId,
      email,
      sid: row.sid,
      jti: row.currentJti,
      sv: row.sv,
      iat,
      exp: iat + SESSION_TOKEN_TTL_SECONDS,
    })
  }

  issue(userName: string): string {
    const now = Math.floor(this.now() / 1000) * 1000
    const row: SessionRow = {
      sid: this.newId('sid'),
      userId: sessionUuid(userName),
      sv: 1,
      currentJti: this.newId('jti'),
      currentIssuedAtMs: now,
      priorJti: null,
      priorJtiExpiresAtMs: null,
      idleExpiresAtMs: now + IDLE_MS,
      absoluteExpiresAtMs: now + ABSOLUTE_MS,
      revocationReason: null,
    }
    this.rows.set(row.sid, row)
    return this.tokenOf(row, `${userName}@example.test`)
  }

  /** The same token as if it had been issued `secondsAgo`. */
  backdate(token: string, secondsAgo: number): string {
    const { sub, sid, jti, sv, email } = claimsOf(token)
    const iat = Math.floor(this.now() / 1000) - secondsAgo
    const exp = iat + SESSION_TOKEN_TTL_SECONDS
    return testSessionToken('fake server', { userId: sub, email, sid, jti, sv, iat, exp })
  }

  /** Null for a token this server did not sign. */
  private verified(token: string | undefined): SessionClaims | null {
    const claims = token ? claimsOf(token) : null
    if (!claims?.sid) return null
    const { sub, sid, jti, sv, iat, exp, email } = claims
    const own = testSessionToken('fake server', { userId: sub, email, sid, jti, sv, iat, exp })
    return own === token ? claims : null
  }

  private revoke(row: SessionRow, reason: string): void {
    if (row.revocationReason !== null) return
    row.revocationReason = reason
    row.sv += 1
  }

  /** The session of `claims` if it accepts them; ends it when they are a replaced token. */
  private sessionOf(claims: SessionClaims, touch: boolean, tag: string): SessionRow | null {
    const row = this.rows.get(claims.sid)
    const now = this.dbNow()
    if (!row || row.revocationReason !== null || row.sv !== claims.sv) return null
    if (now >= row.absoluteExpiresAtMs || now >= row.idleExpiresAtMs) {
      this.revoke(row, now >= row.absoluteExpiresAtMs ? 'absolute_expired' : 'idle_expired')
      return null
    }
    const inOverlap = row.priorJtiExpiresAtMs !== null && now <= row.priorJtiExpiresAtMs
    if (claims.jti !== row.currentJti && !(claims.jti === row.priorJti && inOverlap)) {
      this.revoke(row, 'representation_reuse')
      this.reuses.push({ sid: row.sid, jti: claims.jti, tag, atMs: this.now() })
      return null
    }
    if (touch) row.idleExpiresAtMs = Math.min(row.absoluteExpiresAtMs, now + IDLE_MS)
    return row
  }

  private faultReply(route: Route): Reply | null {
    const { faults } = this
    if (faults.controlApiDown) {
      if (route === 'me') return reply(404, 'User not found')
      if (route === 'login') return reply(503, { code: 'authority_unavailable' }, '2')
      return reply(500, { code: 'internal_error' })
    }
    if (faults.credentialRefused)
      return this.drifts('refusedCredentialWithoutRetryAfter')
        ? reply(503, 'authority_unavailable')
        : reply(503, 'authority_unavailable', '2')
    if (faults.minimumVersion && route !== 'logout')
      return route === 'me' && !this.drifts('minimumVersionShownByMe')
        ? reply(404, 'User not found')
        : reply(426, 'upgrade_required')
    const refusedByPolicy =
      (faults.policyOff !== null && route === 'renew') ||
      (faults.policyOff === 'acceptance' && (route === 'me' || route === 'protected'))
    if (refusedByPolicy)
      // The renewal looks at the token first.
      return route === 'renew' ? null : reply(401, { code: 'invalid_session' })
    if (faults.databaseDown)
      return reply(
        503,
        route === 'login' ? 'authority_unavailable' : 'session_backend_unavailable',
        '2'
      )
    if (faults.policyOff && route === 'login') return reply(426, 'upgrade_required')
    return null
  }

  private authenticated(route: 'me' | 'protected', token: string | undefined, tag: string): Reply {
    const refused = reply(401, { code: 'invalid_session' })
    const claims = this.verified(token)
    if (!claims) return refused
    if (!this.drifts('expiredTokenEndsSession') && !this.notExpired(token!)) return refused
    const fault = this.faultReply(route)
    if (fault) return fault
    const row = this.sessionOf(claims, true, tag)
    if (!row) return refused
    const body = route === 'me' ? { id: row.userId, teamId: null, role: null } : { ok: true }
    return { status: 200, body, headers: {} }
  }

  me(token: string | undefined, tag = 'me'): Reply {
    return this.authenticated('me', token, tag)
  }

  protectedRoute(token: string | undefined, tag = 'protected'): Reply {
    return this.authenticated('protected', token, tag)
  }

  /** The watch refuses a token from its very `exp`, without the tolerance of the other routes. */
  openWatch(token: string, tag: string): Reply {
    const answer = this.protectedRoute(token, tag)
    return answer.status === 200 && this.now() >= claimsOf(token).exp * 1000
      ? reply(401, 'session_invalid')
      : answer
  }

  renew(token: string | undefined, tag = 'renew'): Reply {
    const refused = reply(401, 'Unauthorized')
    const fault = this.faultReply('renew')
    if (fault) return fault
    const claims = this.verified(token)
    if (this.faults.policyOff) {
      if (claims) this.policyRefusals.push({ sid: claims.sid, tag, atMs: this.now() })
      return refused
    }
    if (!claims) return refused
    if (this.drifts('expiredTokenIsNotRenewed') && !this.notExpired(token!)) return refused
    const row = this.sessionOf(claims, true, tag)
    if (!row) return refused
    const now = this.dbNow()
    const inOverlap = row.priorJtiExpiresAtMs !== null && now <= row.priorJtiExpiresAtMs
    if (!inOverlap || this.drifts('renewalInOverlapRotates')) {
      row.priorJti = row.currentJti
      row.priorJtiExpiresAtMs = now + (this.drifts('overlapOfElevenSeconds') ? 11_000 : OVERLAP_MS)
      row.currentJti = this.newId('jti')
      row.currentIssuedAtMs = Math.floor(now / 1000) * 1000
    }
    const expiresInSeconds = SESSION_TOKEN_TTL_SECONDS - (now - row.currentIssuedAtMs) / 1000
    return {
      status: 200,
      body: { token: this.tokenOf(row, claims.email), expiresInSeconds },
      headers: {},
    }
  }

  logout(token: string | undefined, tag = 'logout'): Reply {
    const done = (sessionPresented: boolean): Reply => ({
      status: 200,
      body: { ok: true, sessionPresented },
      headers: {},
    })
    if (!token) return done(false)
    const fault = this.faultReply('logout')
    if (fault) return fault
    const claims = this.verified(token)
    const row = claims && this.sessionOf(claims, false, tag)
    if (row) this.revoke(row, 'logout')
    else if (this.drifts('logoutAnswers401')) return reply(401, 'Unauthorized')
    return done(true)
  }

  login(userName: string): Reply {
    const fault = this.faultReply('login')
    if (fault) return fault
    return {
      status: 200,
      body: { token: this.issue(userName), me: { id: sessionUuid(userName) } },
      headers: {},
    }
  }

  /** The session ended somewhere else: another device, an administrator. */
  endElsewhere(sid: string): void {
    const row = this.rows.get(sid)
    if (row) this.revoke(row, 'logout')
  }

  /** What each heartbeat of the notification stream looks at. It ends nothing. */
  keepsNotifications(token: string, openedAtMs: number): boolean {
    return (
      this.now() - openedAtMs < NOTIFICATIONS_MAX_LIFE_MS &&
      this.notExpired(token) &&
      this.accepts(token)
    )
  }

  alive(sid: string): boolean {
    const row = this.rows.get(sid)
    if (!row || row.revocationReason !== null) return false
    const now = this.dbNow()
    return now < row.idleExpiresAtMs && now < row.absoluteExpiresAtMs
  }

  /** Whether `token` is younger than its `exp` and the tolerance. */
  notExpired(token: string): boolean {
    return Math.floor(this.now() / 1000) * 1000 < claimsOf(token).exp * 1000 + TOKEN_TOLERANCE_MS
  }

  /** Whether `token` is the current one of a live session, or a replaced one in its overlap. */
  accepts(token: string): boolean {
    const { sid, sv, jti } = claimsOf(token)
    const row = this.rows.get(sid)
    if (!row || !this.alive(sid) || row.sv !== sv) return false
    const inOverlap = row.priorJtiExpiresAtMs !== null && this.dbNow() <= row.priorJtiExpiresAtMs
    return jti === row.currentJti || (jti === row.priorJti && inOverlap)
  }
}
