/**
 * Scenarios written against a driver, so that the same ones run on the real edge and control-api
 * and on `FakeSessionServer`. Each returns an observation made only of values both can produce.
 *
 * `fixtures/session-server/observed.json` holds what the real servers answered: the result of
 * `runConformance` over a driver that is not in this repository. To record it again, write one that
 * - runs control-api on a real PostgreSQL with every migration applied, and external-rest-api in
 *   front of it as another process, with a service credential that control-api accepts;
 * - turns on issuing and accepting V2 sessions in the policy that control-api compiles, and signs
 *   and backdates tokens with the signer of control-api;
 * - reads `row` from the table of user sessions, and sends every request to external-rest-api;
 * - lets real time pass in `sleepUntil`, because the overlap of two tokens is measured in it.
 * It takes about a minute and a half. This file imports nothing, so a test of control-api can take a
 * copy of it.
 */

export type DriverReply = {
  status: number
  body: unknown
  headers: Record<string, string | undefined>
}

export type RowView = {
  currentJti: string
  priorJti: string | null
  priorJtiExpiresAtMs: number | null
  revoked: boolean
  reason: string | null
  sv: number
}

/**
 * `credentialRefused`: control-api refuses the credential of the edge. `minimumVersion`: the policy
 * asks for a newer client. `issuanceOff`: the policy issues no V2 session. `databaseDown`:
 * control-api is up and its PostgreSQL is not.
 */
export type ServerFault = 'credentialRefused' | 'minimumVersion' | 'issuanceOff' | 'databaseDown'

export interface ServerDriver {
  readonly name: string
  issue(): Promise<{ token: string; sid: string; jti: string }>
  /** Two password logins of one user. */
  twoLogins(): Promise<[string, string]>
  renew(token: string): Promise<DriverReply>
  me(token: string): Promise<DriverReply>
  logout(token?: string): Promise<DriverReply>
  /** A protected route of the edge that asks control-api: GET /api/v1/me/contexts. */
  protectedRoute(token: string): Promise<DriverReply>
  /** The password login of a new user. */
  login(): Promise<DriverReply>
  /** Turns one fault on; null turns them all off. */
  fault(f: ServerFault | null): Promise<void>
  row(sid: string): Promise<RowView>
  backdate(token: string, secondsAgo: number): Promise<string>
  now(): number
  sleepUntil(ms: number): Promise<void>
  /**
   * Sends `totalBytes` with `token`, `chunk` bytes every `everyMs`, renews the session as soon as
   * the server has checked the token, and tells when that was (in ms from the headers) and whether
   * the session ended.
   */
  slowBody(
    token: string,
    sid: string,
    opts: { totalBytes: number; chunk: number; everyMs: number }
  ): Promise<{ validatedAtMs: number; revokedAfter: boolean }>
  /** Stops control-api behind the edge. Irreversible: run last. */
  stopControlApi(): Promise<void>
}

const claims = (token: string) =>
  JSON.parse(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/'))) as {
    sid: string
    jti: string
    exp: number
  }
const sid = (token: string) => claims(token).sid
const jti = (token: string) => claims(token).jti
const exp = (token: string) => claims(token).exp
const tokenOf = (r: DriverReply) => (r.body as { token?: string } | null)?.token ?? null

export type Observation = Record<string, unknown>

/** What the desktop reads of an answer: status, error code and Retry-After. */
const shape = (r: DriverReply) => {
  const body = r.body as { error?: unknown } | null
  const err = body?.error
  return {
    status: r.status,
    error: typeof err === 'string' ? err : ((err as { code?: string } | undefined)?.code ?? null),
    retryAfter: r.headers['retry-after'] ?? null,
  }
}

/** Every route the desktop presents a session token to, under one fault. */
async function underFault(d: ServerDriver, f: ServerFault): Promise<Observation> {
  const a = await d.issue()
  await d.fault(f)
  const renew = shape(await d.renew(a.token))
  const me = shape(await d.me(a.token))
  const protectedRoute = shape(await d.protectedRoute(a.token))
  const login = shape(await d.login())
  const logout = shape(await d.logout(a.token))
  await d.fault(null)
  const r = await d.row(a.sid)
  const renewAfter = await d.renew(a.token)
  return {
    renew,
    me,
    protectedRoute,
    login,
    logout,
    rotatedUnderFault: r.currentJti !== a.jti,
    revokedByLogout: r.revoked,
    reason: r.reason,
    renewAfter: renewAfter.status,
  }
}

export const scenarios: Record<string, (d: ServerDriver) => Promise<Observation>> = {
  async oldTokenAfterRenewal(d) {
    const a = await d.issue()
    const b = await d.renew(a.token)
    const t0 = d.now()
    const bt = tokenOf(b)!
    await d.sleepUntil(t0 + 9_000)
    const at9 = (await d.me(a.token)).status
    await d.sleepUntil(t0 + 11_000)
    const at11 = (await d.me(a.token)).status
    const r = await d.row(a.sid)
    const bAfter = (await d.me(bt)).status
    return {
      renewStatus: b.status,
      rotated: jti(bt) !== a.jti,
      sameSid: sid(bt) === a.sid,
      ttl: exp(bt) - exp(a.token) >= 0,
      at9,
      at11,
      reason: r.reason,
      bAfter,
    }
  },

  async renewalInsideOverlap(d) {
    const a = await d.issue()
    const b = tokenOf(await d.renew(a.token))!
    const b2 = tokenOf(await d.renew(b))!
    return { sameJti: jti(b2) === jti(b), sameExp: exp(b2) === exp(b) }
  },

  async endOfOverlap(d) {
    const a = await d.issue()
    const before = d.now()
    await d.renew(a.token)
    const r = await d.row(a.sid)
    const expiry = r.priorJtiExpiresAtMs!
    const msPart = expiry % 1000
    const fromRenewMs = expiry - before
    await d.sleepUntil(expiry + 900)
    const last = (await d.me(a.token)).status
    await d.sleepUntil(expiry + 1_050)
    const after = (await d.me(a.token)).status
    const r2 = await d.row(a.sid)
    return {
      priorIsA: r.priorJti === a.jti,
      msPart,
      windowSecondsFloor: Math.floor(fromRenewMs / 1000) >= 9 && fromRenewMs <= 10_000,
      lastValid: last,
      firstInvalid: after,
      reason: r2.reason,
    }
  },

  async expiredReplacedToken(d) {
    const a = await d.issue()
    const b = tokenOf(await d.renew(a.token))!
    const t0 = d.now()
    await d.sleepUntil(t0 + 11_100)
    const expiredA = await d.backdate(a.token, 3_700)
    const use = await d.me(expiredA)
    const r = await d.row(a.sid)
    const bStill = (await d.me(b)).status
    return { use: use.status, revoked: r.revoked, bStill }
  },

  async threeRenewalsAtOnce(d) {
    const a = await d.issue()
    const out = await Promise.all([d.renew(a.token), d.renew(a.token), d.renew(a.token)])
    const jtis = new Set(out.map(o => jti(tokenOf(o)!)))
    const r = await d.row(a.sid)
    const aStill = (await d.me(a.token)).status
    return {
      statuses: out.map(o => o.status),
      oneSuccessor: jtis.size === 1,
      priorIsA: r.priorJti === a.jti,
      currentIsSuccessor: r.currentJti === [...jtis][0],
      aStill,
    }
  },

  async lateDuplicateRenewal(d) {
    const a = await d.issue()
    await d.renew(a.token)
    const t0 = d.now()
    await d.sleepUntil(t0 + 11_100)
    const late = await d.renew(a.token)
    const r = await d.row(a.sid)
    return { late: late.status, revoked: r.revoked, reason: r.reason }
  },

  async slowBody(d) {
    const a = await d.issue()
    const out = await d.slowBody(a.token, a.sid, { totalBytes: 64, chunk: 4, everyMs: 900 })
    return {
      validatedBeforeBody: out.validatedAtMs >= 0 && out.validatedAtMs < 3_000,
      revokedAfter: out.revokedAfter,
    }
  },

  async logout(d) {
    const a = await d.issue()
    const before = await d.row(a.sid)
    const out = await d.logout(a.token)
    const after = await d.row(a.sid)
    return {
      status: out.status,
      body: out.body,
      reason: after.reason,
      svDelta: after.sv - before.sv,
      meAfter: (await d.me(a.token)).status,
      renewAfter: (await d.renew(a.token)).status,
    }
  },

  async logoutAfterRenewal(d) {
    const a = await d.issue()
    const b = tokenOf(await d.renew(a.token))!
    const out = await d.logout(b)
    const r = await d.row(a.sid)
    return { status: out.status, reason: r.reason, meA: (await d.me(a.token)).status }
  },

  async logoutWithExpiredToken(d) {
    const a = await d.issue()
    const expired = await d.backdate(a.token, 3_700)
    const out = await d.logout(expired)
    const r = await d.row(a.sid)
    return {
      status: out.status,
      body: out.body,
      revoked: r.revoked,
      renewAfter: (await d.renew(expired)).status,
      meLive: (await d.me(a.token)).status,
    }
  },

  async logoutWithoutEffect(d) {
    const a = await d.issue()
    await d.logout(a.token)
    const r1 = await d.row(a.sid)
    const again = await d.logout(a.token)
    const r2 = await d.row(a.sid)
    const live = await d.issue()
    const [h = '', p = '', s = ''] = live.token.split('.')
    const tampered = `${h}.${p}.${s.slice(0, -4)}${s.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`
    const t = await d.logout(tampered)
    const g = await d.logout('not-a-token')
    const n = await d.logout()
    const liveRow = await d.row(live.sid)
    return {
      again: [again.status, again.body],
      svUnchanged: r1.sv === r2.sv,
      tampered: [t.status, t.body],
      garbage: [g.status, g.body],
      noToken: [n.status, n.body],
      liveRevoked: liveRow.revoked,
    }
  },

  async logoutWithReplacedToken(d) {
    const a = await d.issue()
    const b = tokenOf(await d.renew(a.token))!
    const mid = await d.row(a.sid)
    const out = await d.logout(a.token)
    const r = await d.row(a.sid)
    return {
      status: out.status,
      reason: r.reason,
      svDelta: r.sv - mid.sv,
      meB: (await d.me(b)).status,
      renewB: (await d.renew(b)).status,
    }
  },

  async logoutWithReplacedTokenLate(d) {
    const a = await d.issue()
    const b = tokenOf(await d.renew(a.token))!
    const t0 = d.now()
    await d.sleepUntil(t0 + 11_100)
    const out = await d.logout(a.token)
    const r = await d.row(a.sid)
    return { status: out.status, body: out.body, reason: r.reason, meB: (await d.me(b)).status }
  },

  async logoutOfOneOfTwoLogins(d) {
    const [installed, aborted] = await d.twoLogins()
    const out = await d.logout(aborted)
    const ar = await d.row(sid(aborted))
    const ir = await d.row(sid(installed))
    return {
      distinctSids: sid(aborted) !== sid(installed),
      status: out.status,
      abortedReason: ar.reason,
      installedRevoked: ir.revoked,
      meInstalled: (await d.me(installed)).status,
    }
  },

  credentialRefused: d => underFault(d, 'credentialRefused'),
  minimumVersion: d => underFault(d, 'minimumVersion'),
  issuanceOff: d => underFault(d, 'issuanceOff'),
  databaseDown: d => underFault(d, 'databaseDown'),

  async renewalOfExpiredToken(d) {
    const a = await d.issue()
    const old = await d.backdate(a.token, 3_700)
    const me = shape(await d.me(old))
    const b = await d.renew(old)
    const prior = await d.renew(old)
    const r = await d.row(a.sid)
    return {
      me,
      renew: b.status,
      rotated: r.currentJti !== a.jti,
      priorInOverlap: prior.status,
      sameSuccessor: jti(tokenOf(prior)!) === jti(tokenOf(b)!),
      revoked: r.revoked,
    }
  },

  async renewalOfExpiredReplacedToken(d) {
    const a = await d.issue()
    const old = await d.backdate(a.token, 3_700)
    const b = tokenOf(await d.renew(a.token))!
    await d.sleepUntil(d.now() + 11_100)
    const me = (await d.me(old)).status
    const before = (await d.row(a.sid)).revoked
    const late = await d.renew(old)
    const r = await d.row(a.sid)
    return { me, before, late: shape(late), reason: r.reason, heir: (await d.me(b)).status }
  },

  async lifetimeInsideOverlap(d) {
    const a = await d.issue()
    const first = await d.renew(a.token)
    await d.sleepUntil(d.now() + 3_100)
    const again = await d.renew(a.token)
    const left = (r: DriverReply) => (r.body as { expiresInSeconds: number }).expiresInSeconds
    return { first: left(first), againIsLess: left(again) < 3_600 }
  },

  async logoutWithExpiredReplacedToken(d) {
    const a = await d.issue()
    const old = await d.backdate(a.token, 3_700)
    const b = tokenOf(await d.renew(old))!
    const out = await d.logout(old)
    return { status: out.status, reason: (await d.row(a.sid)).reason, heir: (await d.me(b)).status }
  },

  async logoutWithExpiredReplacedTokenLate(d) {
    const a = await d.issue()
    const old = await d.backdate(a.token, 3_700)
    await d.renew(old)
    await d.sleepUntil(d.now() + 11_100)
    const out = await d.logout(old)
    return { status: out.status, body: out.body, reason: (await d.row(a.sid)).reason }
  },

  async logoutWithControlApiDown(d) {
    const a = await d.issue()
    await d.stopControlApi()
    const out = await d.logout(a.token)
    return {
      status: out.status,
      code: (out.body as { error?: { code?: string } } | null)?.error?.code ?? null,
      retryAfter: out.headers['retry-after'] ?? null,
    }
  },
}

/** The last one stops control-api. */
export const scenarioOrder = [
  'oldTokenAfterRenewal',
  'renewalInsideOverlap',
  'endOfOverlap',
  'expiredReplacedToken',
  'threeRenewalsAtOnce',
  'lateDuplicateRenewal',
  'slowBody',
  'logout',
  'logoutAfterRenewal',
  'logoutWithExpiredToken',
  'logoutWithoutEffect',
  'logoutWithReplacedToken',
  'logoutWithReplacedTokenLate',
  'logoutOfOneOfTwoLogins',
  'credentialRefused',
  'minimumVersion',
  'issuanceOff',
  'databaseDown',
  'renewalOfExpiredToken',
  'renewalOfExpiredReplacedToken',
  'lifetimeInsideOverlap',
  'logoutWithExpiredReplacedToken',
  'logoutWithExpiredReplacedTokenLate',
  'logoutWithControlApiDown',
] as const

/** A scenario that throws is observed as such, so that a server that breaks it differs. */
export async function runConformance(
  makeDriver: () => Promise<ServerDriver>
): Promise<Record<string, Observation>> {
  const out: Record<string, Observation> = {}
  const d = await makeDriver()
  for (const name of scenarioOrder)
    out[name] = await scenarios[name]!(d).catch(error => ({ threw: String(error) }))
  return out
}
