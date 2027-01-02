/**
 * The V2 session as `external-rest-api` in front of `control-api` serves it, one row per session.
 * `control-api/test/profileSessionFakeServer.realPostgres` compares every route of this file, with
 * the cookies a browser can present and with control-api failing, with the real pair: status, error
 * code, cookie, whose data `/me` and a sign-in bring, `expiresInSeconds`, and the sessions, passwords
 * and invitation left behind, on both sides of each time limit.
 *
 * Not compared with anything: clocks that disagree (`edgeAhead`), requests that cross each other, a
 * database that is down, a control-api that never answers, the other fields of the bodies (of an
 * acceptance, all but `replay`), and more than four cookies on the routes that ignore them, the
 * sign-in and the reset.
 *
 * Known to differ: a person has 20 live sessions at most and one more ends the one that has
 * gone unused the longest. Here there is no limit, and no run comes close to it.
 */
export const TOKEN_S = 3_600
export const SKEW_S = 5
export const OVERLAP_S = 10
export const IDLE_S = 14 * 86_400
export const ABSOLUTE_S = 30 * 86_400

export type User = { id: string; email: string }
export type Token = { name: string; sid: string; iat: number; exp: number }
export type SessionRow = {
  sid: string
  user: User
  current: Token
  previous: Token | null
  /** When `previous` stops being accepted. */
  overlapUntil: number
  idleUntil: number
  absoluteUntil: number
  revoked: null | string
}
export type Answer = {
  status: number
  body: unknown
  /** `undefined` leaves the cookie alone, `null` deletes it. */
  cookie?: Token | null
  /** Why the session was refused: not in the answer, only for the oracle. */
  why?: Refusal
}
export type Refusal =
  | 'no cookie'
  | 'edge clock'
  | 'expired'
  | 'revoked'
  | 'idle'
  | 'reuse'
  | 'v2 off'
/**
 * How control-api fails: it does not answer, breaks, or is over one of its limits. The limit of its
 * routes for the edge answers a text, that of a sign-in a JSON, and the edge tells them apart.
 */
export type Outage = 'down' | '500' | '429' | '429 json'
export type Effect = { op: number; user: User; kind: string; at: number }

export type ServerEvent =
  | { type: 'rotated'; sid: string; from: Token; to: Token; valid: boolean }
  | { type: 'same-successor'; sid: string; from: Token }
  | { type: 'reuse'; sid: string; token: Token; path: string }
  | { type: 'revoked'; sid: string; reason: string }

/** Before anything else of the request, also before looking at the session. */
const ACCOUNT_CHANGED = { status: 409, body: { error: { code: 'session_account_changed' } } }
const WRONG_PASSWORD = { status: 401, body: { error: 'Invalid current password' } }

export class FakeServer {
  readonly sessions = new Map<string, SessionRow>()
  readonly effects: Effect[] = []
  /** Attempts at the current password of an account that the server evaluated, by operation. */
  readonly attempts: { op: number; user: User; right: boolean }[] = []
  /** Who has used their invitation: there is one for each person. */
  readonly accepted = new Set<string>()
  /** Who has no password yet, and so cannot sign in with one nor change it. */
  readonly passwordless = new Set<string>()
  private readonly usedResets = new Set<string>()
  issuesV2 = true
  private serial = 0
  private why: Refusal | undefined

  private unauthorized(why = this.why): Answer {
    return { status: 401, body: { error: 'Unauthorized' }, why }
  }

  private invalidSession(): Answer {
    return { status: 401, body: { error: { code: 'invalid_session' } }, why: this.why }
  }

  private refuse(why: Refusal): null {
    this.why = why
    return null
  }

  constructor(
    /** Seconds. */
    readonly now: () => number,
    readonly users: User[],
    /** Seconds the edge's clock is ahead of control-api's. */
    readonly edgeAhead: number,
    readonly emit: (event: ServerEvent) => void
  ) {}

  private token(sid: string): Token {
    this.serial += 1
    return { name: `t${this.serial}`, sid, iat: this.now(), exp: this.now() + TOKEN_S }
  }

  open(user: User): Token {
    const sid = `s${this.sessions.size + 1}`
    const current = this.token(sid)
    this.sessions.set(sid, {
      sid,
      user,
      current,
      previous: null,
      overlapUntil: -Infinity,
      idleUntil: this.now() + IDLE_S,
      absoluteUntil: this.now() + ABSOLUTE_S,
      revoked: null,
    })
    return current
  }

  /** The user of the session a cookie belongs to, if that session is alive. */
  alive(token: Token | null): User | null {
    const row = token && this.sessions.get(token.sid)
    if (!row || row.revoked) return null
    return this.now() < row.idleUntil && this.now() < row.absoluteUntil ? row.user : null
  }

  revoke(row: SessionRow, reason: string): void {
    if (row.revoked) return
    row.revoked = reason
    this.emit({ type: 'revoked', sid: row.sid, reason })
  }

  revokeUser(user: User, reason: string): void {
    for (const row of this.sessions.values()) if (row.user.id === user.id) this.revoke(row, reason)
  }

  private expired(token: Token, ahead = 0): boolean {
    return this.now() + ahead >= token.exp + SKEW_S
  }

  /** The row that accepts this token now; a superseded token revokes it. */
  private accept(token: Token, path: string): SessionRow | null {
    const row = this.sessions.get(token.sid)
    if (!row || row.revoked) return this.refuse('revoked')
    if (this.now() >= row.idleUntil || this.now() >= row.absoluteUntil) {
      this.revoke(row, 'expired')
      return this.refuse('idle')
    }
    if (token === row.current) return row
    if (token === row.previous && this.now() < row.overlapUntil) return row
    this.emit({ type: 'reuse', sid: row.sid, token, path })
    this.revoke(row, 'reuse')
    return this.refuse('reuse')
  }

  /** The edge's own check. It only looks at the token, and never touches the session. */
  private passesEdge(token: Token | null): token is Token {
    if (!token) this.why = 'no cookie'
    else if (this.expired(token)) this.why = 'expired'
    else if (this.expired(token, this.edgeAhead)) this.why = 'edge clock'
    else if (token.iat > this.now() + this.edgeAhead + SKEW_S) this.why = 'edge clock'
    else return true
    return false
  }

  /** What control-api does with a token that the edge let through. */
  private authorize(token: Token, path: string): User | null {
    const row = this.accept(token, path)
    if (!row) return null
    row.idleUntil = this.now() + IDLE_S
    return row.user
  }

  /**
   * A cookie, if there is one, is the only proof considered. Without it the link proves who asks, as
   * long as the invitation is pending: it accepts it and sets the password in one request.
   */
  private invitationPassword(
    path: string,
    cookie: Token | null,
    body: any,
    asksV2: boolean
  ): Answer {
    let user: User | null
    if (cookie) {
      if (!this.passesEdge(cookie)) return this.unauthorized()
      user = this.authorize(cookie, path)
      // The edge takes control-api's 401 for an outage, so a session that is over looks like one.
      if (!user) return { status: 503, body: { error: 'authority_unavailable' }, why: this.why }
    } else {
      if (!body.token || !body.email) return this.unauthorized('no cookie')
      user = this.users.find(u => u.email === body.email)!
      if ((asksV2 && !this.issuesV2) || this.accepted.has(user.id)) {
        const code = 'invitation_not_pending'
        return { status: 400, body: { error: 'Invitation is not pending', code } }
      }
      this.accepted.add(user.id)
      this.open(user)
    }
    if (user.id !== body.invitationId) {
      return { status: 403, body: { error: 'Invitation is invalid or unavailable' } }
    }
    if (!this.accepted.has(user.id)) {
      const error = 'Invitation must be accepted before setting a password'
      return { status: 409, body: { error } }
    }
    if (!this.passwordless.has(user.id)) {
      const error = 'This account already has a password'
      return { status: 409, body: { error, code: 'password_already_set' } }
    }
    this.passwordless.delete(user.id)
    this.effects.push({ op: body.op, user, kind: 'invitation-password', at: this.now() })
    this.revokeUser(user, 'password')
    return { status: 200, body: { passwordUpdated: true }, cookie: null }
  }

  /**
   * What the edge answers by itself while control-api fails, where nothing changes. It still refuses
   * a token that expired, so only a valid one gets the 404 of `/me`.
   */
  fail(
    kind: Outage,
    method: string,
    path: string,
    cookie: Token | null,
    body: any,
    expectedUser: string | null = null
  ): Answer {
    const plain: Answer = {
      down: { status: 500, body: { error: { code: 'internal_error' } } },
      '500': { status: 500, body: { error: 'Internal Server Error' } },
      '429': { status: 502, body: { error: 'Upstream returned non-JSON body' } },
      '429 json': { status: 429, body: { error: 'rate_limited' } },
    }[kind]
    const credentials: Answer =
      kind === '429 json'
        ? { status: 429, body: { error: 'rate_limited' } }
        : { status: 503, body: { error: 'authority_unavailable' } }
    switch (path) {
      case '/auth/session/renew':
        return cookie ? plain : this.unauthorized('no cookie')
      case '/auth/logout':
        return cookie ? { ...plain, cookie: null } : this.handle(method, path, cookie, body)
      case '/auth/password-login':
        return credentials
      case '/invitations/password-reset':
        if (kind === '429 json') return credentials
        return { status: 503, body: { error: 'recovery_outcome_unknown' } }
      case '/invitations/accept':
        // The edge says this of whatever it cannot name, a control-api that is down included.
        return { status: 400, body: { error: 'Invitation is not pending' } }
      case '/invitations/password':
        // With the link, control-api is asked about it before anybody looks at the cookie.
        return body.token || this.passesEdge(cookie) ? credentials : this.unauthorized()
    }
    if (!this.passesEdge(cookie)) {
      return path === '/me' ? this.invalidSession() : this.unauthorized()
    }
    if (path === '/me') return { status: 404, body: { error: 'User not found' } }
    const owner = this.sessions.get(cookie.sid)?.user
    if (expectedUser !== null && expectedUser !== owner?.id) return ACCOUNT_CHANGED
    if (path === '/me/profile' && body.userId && body.userId !== owner?.id) {
      return { status: 403, body: { error: 'You can only update your own profile details' } }
    }
    return path === '/me/password' ? credentials : plain
  }

  /**
   * `asksV2`: the request named the V2 contract. `expectedUser`: for whom it says it is, if it does;
   * only what goes through the common authentication of the edge looks at it, and `/me` does not.
   */
  handle(
    method: string,
    path: string,
    cookie: Token | null,
    body: any,
    asksV2 = true,
    expectedUser: string | null = null
  ): Answer {
    switch (`${method} ${path}`) {
      case 'POST /auth/session/renew': {
        if (!cookie) return this.unauthorized('no cookie')
        if (!this.issuesV2) return this.unauthorized('v2 off')
        const row = this.accept(cookie, path)
        if (!row) return this.unauthorized()
        // The token it replaced gets the current one, and does not count as a use of the session.
        if (cookie === row.current) row.idleUntil = this.now() + IDLE_S
        if (this.now() < row.overlapUntil) {
          this.emit({ type: 'same-successor', sid: row.sid, from: cookie })
        } else {
          const to = this.token(row.sid)
          const valid = !this.expired(cookie)
          row.previous = row.current
          row.current = to
          row.overlapUntil = this.now() + OVERLAP_S
          this.emit({ type: 'rotated', sid: row.sid, from: cookie, to, valid })
        }
        return {
          status: 200,
          body: { expiresInSeconds: row.current.exp - this.now() },
          cookie: row.current,
        }
      }
      case 'POST /auth/logout': {
        const row = cookie && this.accept(cookie, path)
        if (row) this.revoke(row, 'logout')
        return { status: 200, body: { ok: true, sessionPresented: Boolean(cookie) }, cookie: null }
      }
      case 'POST /auth/password-login': {
        if (asksV2 && !this.issuesV2) return { status: 426, body: { error: 'upgrade_required' } }
        const user = this.users.find(u => u.email === body.email)
        if (!user || body.password !== 'right' || this.passwordless.has(user.id)) {
          return { status: 401, body: { error: 'invalid_credentials' } }
        }
        return { status: 200, body: { me: user }, cookie: this.open(user) }
      }
      case 'POST /invitations/accept': {
        // The edge turns every refusal it does not know into this one, also «upgrade required».
        if (asksV2 && !this.issuesV2) {
          return { status: 400, body: { error: 'Invitation is not pending' } }
        }
        const user = this.users.find(u => u.email === body.email)!
        if (this.accepted.has(user.id)) return { status: 200, body: { replay: true } }
        this.accepted.add(user.id)
        return { status: 200, body: { me: user }, cookie: this.open(user) }
      }
      case 'POST /invitations/password-reset': {
        const user = this.users.find(u => u.email === body.email)!
        if (this.usedResets.has(body.token)) {
          return { status: 409, body: { error: 'invitation_not_pending' } }
        }
        this.usedResets.add(body.token)
        this.passwordless.delete(user.id)
        this.revokeUser(user, 'password')
        return { status: 200, body: { passwordUpdated: true }, cookie: null }
      }
      case 'POST /invitations/password':
        return this.invitationPassword(path, cookie, body, asksV2)
    }
    if (!this.passesEdge(cookie)) {
      return path === '/me' ? this.invalidSession() : this.unauthorized()
    }
    const owner = this.sessions.get(cookie.sid)?.user
    if (path !== '/me' && expectedUser !== null && expectedUser !== owner?.id) {
      return ACCOUNT_CHANGED
    }
    if (path === '/me/profile' && body.userId && body.userId !== owner?.id) {
      // The edge compares the person the form was loaded for, when it says so, with the token's. It
      // does so before anybody looks at the session.
      return { status: 403, body: { error: 'You can only update your own profile details' } }
    }
    const user = this.authorize(cookie, path)
    if (!user) {
      if (path === '/me') return this.invalidSession()
      // The edge says the same of a session that is over and of a wrong password.
      if (path === '/me/password') return { ...WRONG_PASSWORD, why: this.why }
      return this.unauthorized()
    }
    if (path === '/me') return { status: 200, body: { id: user.id, email: user.email } }
    if (path === '/me/profile') {
      this.effects.push({ op: body.op, user, kind: 'profile', at: this.now() })
      return { status: 200, body: {} }
    }
    if (path === '/me/password') {
      const typed = JSON.parse(body.currentPassword)
      const op: number = typed.op
      if (this.passwordless.has(user.id)) {
        return { status: 409, body: { error: 'Password is not set' } }
      }
      // The right one of somebody is wrong for anybody else.
      const right: boolean = typed.right && typed.of === user.id
      this.attempts.push({ op, user, right })
      if (!right) return WRONG_PASSWORD
      this.effects.push({ op, user, kind: 'password', at: this.now() })
      this.revokeUser(user, 'password')
      return { status: 200, body: {} }
    }
    if (method !== 'GET') this.effects.push({ op: body.op, user, kind: 'mutation', at: this.now() })
    return { status: 200, body: { owner: user.id } }
  }
}
