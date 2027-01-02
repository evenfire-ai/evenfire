import { NoAnswerError } from '../sessionErrors'
import {
  ACCOUNT_SWITCHED,
  CLICK_AGE_MS,
  CREDENTIAL_MS,
  EXPECTED_USER_HEADER,
  SESSION_ACCOUNT_CHANGED,
  SESSION_LOCK,
  STEP_MS,
} from './constants'
import { createLogoutFence } from './fence'
import { resolveSession, userIn } from './resolveSession'
import { type Method, type Turn, createTurns, requestInit } from './turn'
import type {
  Answer,
  InvitationOutcome,
  LoginOutcome,
  LogoutResult,
  PasswordOutcome,
  RequestOptions,
  RequestOutcome,
  SessionDeps,
  SessionUser,
  StopCause,
  Verdict,
} from './types'

type Waiter = { silent: boolean; settle: (verdict: Verdict) => void }
type Flight = { epoch: number; waiters: Waiter[] }

const DROPPED: RequestOutcome = { kind: 'dropped' }

const responded = (answer: Answer): RequestOutcome =>
  'error' in answer ? { kind: 'no-answer', error: answer.error } : { kind: 'response', ...answer }

/** The edge did nothing: the cookie is of another account than the page that asked. */
function isOfAnotherAccount({ status, body }: Answer): boolean {
  const error = (body as { error?: { code?: unknown } | null } | null)?.error
  return status === 409 && error?.code === SESSION_ACCOUNT_CHANGED
}

const isOver = (verdict: Verdict): boolean =>
  verdict.kind === 'ended' || (verdict.kind === 'stopped' && verdict.cause === 'signed-out')

/** How a request ends when its session was not found alive. */
function withoutReplay(verdict: Exclude<Verdict, { kind: 'live' }>): RequestOutcome {
  if (isOver(verdict)) return { kind: 'ended' }
  if (verdict.kind === 'rejected') return { kind: 'rejected' }
  return verdict.kind === 'stopped' ? DROPPED : { kind: 'unavailable' }
}

/**
 * The session of one page. All the pages of a browser share one cookie that no script can read, so
 * whatever may replace that cookie takes a turn, and whether the session lives is asked to `/me`.
 */
export function createSessionCoordinator(deps: SessionDeps) {
  const { accountSwitch, clock } = deps
  const fence = createLogoutFence(deps.storage)
  const { send, newTurn, inTurn } = createTurns(deps)

  let identity: SessionUser | null = null
  // Goes up on every sign-in and sign-out of this page. `me.id` cannot tell two sessions of the same
  // person apart, so what was sent before one of them is discarded by epoch.
  let epoch = 0
  let reloading = false
  let flight: Flight | null = null
  let ownLogout: Promise<unknown> | null = null

  const signedOutElsewhere = (): StopCause | null => (fence.isUp() ? 'signed-out' : null)

  function tooOld(clickedAt: number): boolean {
    const age = clock.wall() - clickedAt
    return age < 0 || age > CLICK_AGE_MS
  }

  // ── Who the page belongs to ──────────────────────────────────────────────

  /**
   * What was sent before this is discarded. Who is signed in is unknown until the next `/me`, so
   * there is no longer a reason to reload: the user may have cancelled it and signed out instead.
   */
  function forgetIdentity(): void {
    epoch += 1
    identity = null
    reloading = false
  }

  /** The server has just issued a session for this person to this page. */
  function signedIn(user: SessionUser): void {
    fence.lower()
    takeSwitchMark()
    forgetIdentity()
    identity = user
  }

  /** Somebody signs out here: nothing uses the cookie until the server confirms it. */
  function signedOut(): boolean {
    const persisted = fence.raise()
    forgetIdentity()
    takeSwitchMark()
    return persisted
  }

  function endSession(): void {
    forgetIdentity()
    takeSwitchMark()
    deps.onSessionEnded()
  }

  /** Reads and clears the mark that `reloadPage` left. */
  function takeSwitchMark(): boolean {
    try {
      const marked = deps.tabStorage.getItem(ACCOUNT_SWITCHED) === 'true'
      if (marked) deps.tabStorage.removeItem(ACCOUNT_SWITCHED)
      return marked
    } catch {
      // Storage is blocked, so there was no mark.
      return false
    }
  }

  function reloadPage(): void {
    reloading = true
    try {
      deps.tabStorage.setItem(ACCOUNT_SWITCHED, 'true')
    } catch {
      // It reloads without the notice.
    }
    accountSwitch.reload()
  }

  /**
   * Every `/me` a page reads ends here, and one that names another person never reaches the page.
   * That holds for `/me` alone: other reads do not say whose data they bring.
   */
  function receiveMe(answer: Answer, sentEpoch: number): RequestOutcome {
    if (reloading || epoch !== sentEpoch) return DROPPED
    const me = userIn(answer.body)
    if (!me) return { kind: 'unavailable' }
    if (identity && identity.id !== me.id) {
      reloadPage()
      return DROPPED
    }
    identity = me
    if (takeSwitchMark()) accountSwitch.announce(me)
    return responded(answer)
  }

  /** What a change carries: whose page it was asked for in, also when it is sent again. */
  const expecting = (userId: string | null): Record<string, string> =>
    userId === null ? {} : { [EXPECTED_USER_HEADER]: userId }

  function receiveChange(answer: Answer, sentEpoch: number): RequestOutcome {
    if (!isOfAnotherAccount(answer)) return responded(answer)
    if (!reloading && epoch === sentEpoch) reloadPage()
    return DROPPED
  }

  // ── Renewal ──────────────────────────────────────────────────────────────

  /**
   * One renewal per page. The waiters are settled with the lock still held, so what they send again
   * is queued with the cookie that was just checked.
   */
  function join(waiter: Waiter): void {
    if (flight && flight.epoch === epoch) {
      flight.waiters.push(waiter)
      return
    }
    const mine: Flight = { epoch, waiters: [waiter] }
    flight = mine
    void inTurn(async turn => {
      const moved = (): StopCause | null =>
        reloading ? 'reloading' : epoch !== mine.epoch ? 'replaced' : null
      let verdict = await resolveSession(turn, clock.wall, () => moved() ?? signedOutElsewhere())
      // Closed to new waiters before anybody hears the verdict.
      if (flight === mine) flight = null
      const cause = moved() ?? (verdict.kind === 'stopped' ? verdict.cause : signedOutElsewhere())
      if (cause) verdict = { kind: 'stopped', cause }
      if (verdict.kind === 'live' && identity && identity.id !== verdict.me.id) {
        reloadPage()
        verdict = { kind: 'stopped', cause: 'reloading' }
      }
      if (isOver(verdict) && mine.waiters.some(w => !w.silent)) endSession()
      for (const w of mine.waiters) w.settle(verdict)
    })
  }

  // ── Requests of a page ───────────────────────────────────────────────────

  /** Refuses a request before it is sent, when this page may not talk for a session. */
  function blocked(silent = false): RequestOutcome | null {
    if (reloading) {
      // Whoever still uses the page cancelled the reload, and it has nothing to show without one.
      if (!silent) accountSwitch.reload()
      return DROPPED
    }
    if (!fence.isUp()) return null
    if (!silent) endSession()
    return { kind: 'ended' }
  }

  /** On a 401 it renews, and the request is sent again once, for the same user. */
  async function request(
    method: Method,
    path: string,
    body?: unknown,
    { silent = false, headers }: RequestOptions = {}
  ): Promise<RequestOutcome> {
    const refusal = blocked(silent)
    if (refusal) return refusal
    const sent = { epoch, userId: identity?.id ?? null, at: clock.wall() }
    const reads = method === 'GET'
    const carried = reads ? headers : { ...headers, ...expecting(sent.userId) }
    const attempt = () => send(path, requestInit(method, body, carried))
    const answered = (answer: Answer): RequestOutcome => {
      if (!reads) return receiveChange(answer, sent.epoch)
      return path === '/api/v1/me' && answer.status === 200
        ? receiveMe(answer, sent.epoch)
        : responded(answer)
    }
    const first = await attempt()
    if (first.status !== 401) return answered(first)
    if (reloading || epoch !== sent.epoch) return DROPPED
    return new Promise(done => {
      join({
        silent,
        settle: verdict => {
          if (verdict.kind !== 'live') return done(withoutReplay(verdict))
          if (sent.userId !== verdict.me.id) return done(DROPPED)
          if (!reads && tooOld(sent.at)) return done({ kind: 'stale' })
          void attempt().then(second =>
            done(second.status === 401 ? { kind: 'rejected' } : answered(second))
          )
        },
      })
    })
  }

  /** `/me` when a page opens, on retry and after saving the profile. */
  async function checkSession(): Promise<RequestOutcome> {
    const refusal = blocked()
    if (refusal) return refusal
    const sentEpoch = epoch
    const first = await send('/api/v1/me', requestInit('GET'))
    if (first.status === 200) return receiveMe(first, sentEpoch)
    if (first.status !== 401) return { kind: 'unavailable' }
    if (reloading || epoch !== sentEpoch) return DROPPED
    return new Promise(done => {
      join({
        silent: false,
        settle: verdict => {
          if (verdict.kind !== 'live') return done(withoutReplay(verdict))
          const text = JSON.stringify(verdict.me)
          done(receiveMe({ status: 200, statusText: 'OK', text, body: verdict.me }, sentEpoch))
        },
      })
    })
  }

  // ── What replaces or deletes the session cookie ──────────────────────────

  /**
   * This page's sign-out leaves without waiting for the lock, and its answer would delete the new
   * cookie: it goes first. The computer may sleep during either wait, so the click has an age when
   * its turn comes.
   */
  async function inSignInTurn<T>(
    run: (turn: Turn, clickedAt: number) => Promise<T | RequestOutcome>
  ): Promise<T | RequestOutcome> {
    const clickedAt = clock.wall()
    await ownLogout
    return inTurn(async turn => (tooOld(clickedAt) ? { kind: 'stale' } : run(turn, clickedAt)))
  }

  /** A 200 that nobody can read: it may have had its effect. */
  const unreadable = (): RequestOutcome => ({ kind: 'no-answer', error: new NoAnswerError() })

  async function login(email: string, password: string): Promise<LoginOutcome> {
    return inSignInTurn<LoginOutcome>(async turn => {
      const reply = await turn.ask('POST', '/api/v1/auth/password-login', CREDENTIAL_MS, {
        email,
        password,
      })
      if (reply.status !== 200) return responded(reply)
      const user = userIn((reply.body as { me?: unknown } | null)?.me)
      if (!user) return unreadable()
      signedIn(user)
      const answer = await turn.ask('GET', '/api/v1/me', STEP_MS)
      const me = answer.status === 200 ? userIn(answer.body) : null
      // Whoever the page is going to show. A late request of the screen before may have ended the
      // session during that wait, and forgotten who signed in.
      identity = me ?? user
      return { ...responded(reply), me }
    })
  }

  async function acceptInvitation(token: string, email: string): Promise<RequestOutcome> {
    return inSignInTurn(async turn => {
      const reply = await turn.ask('POST', '/api/v1/invitations/accept', CREDENTIAL_MS, {
        token,
        email,
      })
      const answer = reply.body as { replay?: boolean } | null
      if (reply.status === 200 && !answer) return unreadable()
      // Accepted before: no session was issued, and the page keeps the one it had.
      if (reply.status === 200 && !answer?.replay) {
        fence.lower()
        takeSwitchMark()
        forgetIdentity()
      }
      return responded(reply)
    })
  }

  async function resetPassword(body: {
    token: string
    email: string
    invitationId: string
    password: string
  }): Promise<RequestOutcome> {
    return inSignInTurn(async turn => {
      const path = '/api/v1/invitations/password-reset'
      const reply = await turn.ask('POST', path, CREDENTIAL_MS, body)
      if (reply.status === 200 && !reply.body) return unreadable()
      if (reply.status === 200) {
        fence.lower()
        forgetIdentity()
      }
      return responded(reply)
    })
  }

  /**
   * The page knows the invited address, not a user id, so the account is compared by email. Somebody
   * else's session is left alone, and so is the page: the person decides whether to sign out.
   */
  async function setInvitationPassword(
    invitedEmail: string,
    body: { invitationId: string; password: string; token?: string; email?: string }
  ): Promise<InvitationOutcome> {
    return inSignInTurn<InvitationOutcome>(async (turn, clickedAt) => {
      const refusal = blocked()
      if (refusal) return refusal
      // Not the epoch: another request of this page may end the session meanwhile, and the person
      // still needs an answer and the dead cookie deleted. Nobody signs in or out of this page while
      // its form is busy, so no other change of epoch can happen here.
      const stop = (): StopCause | null => (reloading ? 'reloading' : signedOutElsewhere())
      const stopped = (cause: StopCause): RequestOutcome => {
        if (cause === 'signed-out') endSession()
        return withoutReplay({ kind: 'stopped', cause })
      }
      const someoneElse = (me: SessionUser) => me.email.toLowerCase() !== invitedEmail.toLowerCase()
      const post = () => turn.ask('POST', '/api/v1/invitations/password', CREDENTIAL_MS, body)
      /** The answer for the person, or `null` if the invited one is signed in. */
      const findOut = async (): Promise<InvitationOutcome | null> => {
        const verdict = await resolveSession(turn, clock.wall, stop)
        if (verdict.kind === 'ended') {
          // The edge refuses this route while a dead cookie is present. Deleting it in the same turn
          // cannot sign out an account that enters afterwards.
          await turn.ask('POST', '/api/v1/auth/logout', CREDENTIAL_MS)
          endSession()
        }
        if (verdict.kind === 'stopped') return stopped(verdict.cause)
        if (verdict.kind !== 'live') return withoutReplay(verdict)
        return someoneElse(verdict.me) ? { kind: 'other-account', email: verdict.me.email } : null
      }
      let reply = await post()
      if (reply.status === 401) {
        const refused = await findOut()
        if (refused) return refused
        // Cut short, it could be saved without the person ever knowing. It has not left yet, so
        // trying again is safe.
        if (tooOld(clickedAt) || turn.left() < CREDENTIAL_MS) return { kind: 'unavailable' }
        reply = await post()
        if (reply.status === 401) return { kind: 'rejected' }
      }
      if (reply.status === 503) {
        // The edge says this of a session that is over while its token has not expired. It is not
        // sent again: a 503 may also come after the password was saved.
        const found = await findOut()
        const unclear = found?.kind === 'unavailable' || found?.kind === 'rejected'
        return found && !unclear ? found : responded(reply)
      }
      if (reply.status === 403) {
        // The server does not say whose cookie it is.
        const before = stop()
        if (before) return stopped(before)
        const me = await turn.ask('GET', '/api/v1/me', STEP_MS)
        const after = stop()
        if (after) return stopped(after)
        const user = me.status === 200 ? userIn(me.body) : null
        if (user && someoneElse(user)) return { kind: 'other-account', email: user.email }
      }
      if (reply.status === 200 && !reply.body) return unreadable()
      if (reply.status === 200) forgetIdentity()
      return responded(reply)
    })
  }

  /**
   * `/me` goes first, so a 401 of the change itself means a wrong password and an attempt is never
   * spent on an expired token. The change reaches the server once at most, and any answer to it is
   * discarded when the page has changed session since: it would act on the one that came next.
   */
  async function changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<PasswordOutcome> {
    const refusal = blocked()
    if (refusal) return refusal
    const sent = { userId: identity?.id ?? null, at: clock.wall() }
    return new Promise(done => {
      const explain = (after: Verdict): PasswordOutcome => {
        // The change was refused, and nothing says whether for the password or the token.
        if (after.kind === 'unknown' || after.kind === 'rejected') {
          return { kind: 'password-not-changed' }
        }
        if (after.kind !== 'live') return withoutReplay(after)
        return { kind: after.refused ? 'password-not-changed' : 'wrong-password' }
      }
      join({
        silent: false,
        settle: before => {
          if (before.kind !== 'live') return done(withoutReplay(before))
          if (sent.userId !== before.me.id) return done(DROPPED)
          if (tooOld(sent.at)) return done({ kind: 'stale' })
          const sentEpoch = epoch
          const change = requestInit(
            'PUT',
            { currentPassword, newPassword },
            expecting(sent.userId)
          )
          void send('/api/v1/me/password', change).then(answer => {
            if (reloading || epoch !== sentEpoch) return done(DROPPED)
            if (answer.status !== 401) return done(receiveChange(answer, sentEpoch))
            join({ silent: false, settle: after => done(explain(after)) })
          })
        },
      })
    })
  }

  /**
   * Leaves in the click itself: asking for the lock first, even a free one, loses the sign-out when
   * the page closes at once. The lock is held afterwards, if it is free, so that nobody signs in
   * before the answer that deletes the cookie.
   */
  function logout(): Promise<LogoutResult> {
    const fencePersisted = signedOut()
    const answered = newTurn()
      .ask('POST', '/api/v1/auth/logout', CREDENTIAL_MS)
      .then(reply => {
        // The edge also answers 200 when the request carried no session, and that revokes nothing.
        const presented = (reply.body as { sessionPresented?: unknown } | null)?.sessionPresented
        const confirmed = reply.status === 200 && presented === true
        if (confirmed) fence.lower()
        const sessionAbsent = reply.status === 200 && presented === false
        return { confirmed, sessionAbsent, fencePersisted }
      })
    ownLogout = answered
    void deps.locks
      ?.request(SESSION_LOCK, { ifAvailable: true }, () => answered)
      .catch(() => {
        // The browser refuses locks. The sign-out has already left, and does not depend on one.
      })
    return answered
  }

  return {
    request,
    checkSession,
    login,
    acceptInvitation,
    resetPassword,
    setInvitationPassword,
    changePassword,
    logout,
    clearUnconfirmedLogout: fence.lower,
    isReloading: () => reloading,
  }
}

export type SessionCoordinator = ReturnType<typeof createSessionCoordinator>
