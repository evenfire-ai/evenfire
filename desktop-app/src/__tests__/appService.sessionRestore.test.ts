/**
 * How a session begins in AppService: a sign-in asks for one that can be renewed, and a start takes
 * the saved token up again, renewing it first when it expired.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanupNativeCommitTestHarness } from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type AppSession,
  type AppSessionOptions,
  ME,
  RENEW,
  RENEWAL_AT_MS,
  TEAM,
  createAppSession,
  oldKindOfToken,
  outcomeOf,
} from '../../testSupport/session/appServiceSession.js'
import { claimsOf } from '../../testSupport/session/fakeSessionServer.js'
import { sessionUuid } from '../../testSupport/sessionTokens.js'

const MIN = 60_000
const HOUR = 60 * MIN
const LOGIN = 'POST /api/v1/auth/password-login'

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

/** The app just started, with a disk that keeps what it is told. `saved` was issued `age` ago. */
async function started({ age = 0, saved = '' } = {}, options?: AppSessionOptions) {
  const session = await createAppSession(options)
  const token = saved || session.server.issue('user-a')
  const disk = { token: token as string | null }
  const { tokenStore } = session
  tokenStore.getSessionToken.mockImplementation(async () => disk.token)
  tokenStore.setSessionToken.mockImplementation(async (next: string) => void (disk.token = next))
  tokenStore.clearSessionToken.mockImplementation(async () => {
    disk.token = null
    return { tokenLeft: false }
  })
  if (age > 0) session.clock.sleep(age)
  return { ...session, disk, token, open: () => session.app.getSessionState() }
}
type Started = Awaited<ReturnType<typeof started>>

const routes = (session: AppSession) => session.requests().map(({ route }) => route)
const signedOut = { authenticated: false, me: null }

function expectSignedOut(session: Started, exits: string[] = []) {
  expect(session.internals.sessionToken).toBeNull()
  expect(session.internals.me).toBeNull()
  // The window never showed that session, so its end is no exit.
  expect(session.sessionEnded.mock.calls.map(([exit]) => exit.reason)).toEqual(exits)
}

describe('a start with a saved session', () => {
  it('goes on with its token, and renews it when that token is due', async () => {
    const session = await started({ age: 58 * MIN })
    expect(await session.open()).toMatchObject({ authenticated: true })
    expect(routes(session)).toEqual([ME])
    // Due four minutes ago by its own `exp`, not an hour after this start.
    await session.advance(1_000)
    expect(session.renewals()).toBe(1)
  })

  it('takes the user id of `/me` in either of its spellings', async () => {
    const session = await started()
    const id = sessionUuid('user-a').replace(/-/g, '').toUpperCase()
    session.overrides.set(ME, {
      status: 200,
      body: { id, email: 'user-a@example.test', teamId: null },
    })
    expect(await session.open()).toMatchObject({ authenticated: true, me: { id } })
    expect(session.disk.token).toBe(session.token)
  })

  it('renews an expired token once, and saves the new one before anybody uses it', async () => {
    const session = await started({ age: 9 * HOUR })
    let release!: () => void
    const keychain = new Promise<void>(resolve => (release = resolve))
    session.tokenStore.setSessionToken.mockImplementation(async (next: string) => {
      await keychain
      session.disk.token = next
    })
    let answer: unknown = 'pending'
    const opening = session.open().then(state => (answer = state))
    await session.settle()
    expect(answer).toBe('pending')
    expect(routes(session)).toEqual([RENEW])

    release()
    await opening
    expect(answer).toMatchObject({ authenticated: true, me: { id: sessionUuid('user-a') } })
    expect(routes(session)).toEqual([RENEW, ME])
    expect(session.disk.token).toBe(session.internals.sessionToken)
    expect(claimsOf(session.disk.token!)).toMatchObject({ sid: claimsOf(session.token).sid })
    expect(session.tokenStore.setSessionToken).toHaveBeenCalledWith(
      session.disk.token,
      session.runtimeConfig.getActiveEnvKey()
    )
    // The renewed token has an hour ahead of it.
    await session.advance(RENEWAL_AT_MS - MIN)
    expect(session.renewals()).toBe(1)
    expect(session.server.reuses).toEqual([])
  })

  it('opens the file watch as the user of the session', async () => {
    const openedAs: unknown[] = []
    const session: Started = await started(
      {},
      {
        watchFetch: async () => {
          openedAs.push(session.internals.me?.id)
          return new Response(null, { status: 503 })
        },
      }
    )
    await session.open()
    await session.settle()
    expect(openedAs).toEqual([sessionUuid('user-a')])
  })

  it('renews a token that `/me` refused although this clock sees it fresh', async () => {
    const session = await started({ age: 90 * MIN })
    session.clock.clientSkewMs = -45 * MIN
    expect(await session.open()).toMatchObject({ authenticated: true })
    expect(routes(session)).toEqual([ME, RENEW, ME])
  })

  it.each([
    ['its token expired', 9 * HOUR, [RENEW, ME]],
    ['its token did not', 0, [ME, RENEW]],
  ])('forgets a session that ended elsewhere when %s', async (_what, age, asked) => {
    const session = await started({ age })
    session.server.endElsewhere(claimsOf(session.token).sid)
    expect(await session.open()).toMatchObject(signedOut)
    expect(routes(session)).toEqual(asked)
    expect(session.disk.token).toBeNull()
    expectSignedOut(session)
  })

  it('forgets a token of the old kind without showing it to anybody', async () => {
    const session = await started({ saved: oldKindOfToken('user-a') })
    expect(await session.open()).toMatchObject(signedOut)
    expect(session.requests()).toEqual([])
    expect(session.disk.token).toBeNull()
    expect(session.tokenStore.clearSessionToken).toHaveBeenCalledWith(
      session.runtimeConfig.getActiveEnvKey(),
      { legacyEnvKeys: expect.any(Array) }
    )
    expectSignedOut(session)
  })

  it.each([
    ['the server is down', (s: Started) => (s.server.faults.databaseDown = true)],
    ['nothing answers', (s: Started) => s.setOffline(true)],
  ])('keeps the token when %s, and tries again at the next question', async (_what, breakIt) => {
    const session = await started({ age: 9 * HOUR })
    breakIt(session)
    const opening = session.open()
    await session.advance(20_000)
    expect(await opening).toMatchObject(signedOut)
    expect(session.disk.token).toBe(session.token)
    expectSignedOut(session)

    // The wait after a failed renewal is for the renewer. A window that asks does not wait it out.
    session.server.faults.databaseDown = false
    session.setOffline(false)
    expect(await session.open()).toMatchObject({ authenticated: true })
  })

  it('asks nobody again for five seconds after it failed, whatever the wall clock does', async () => {
    const session = await started()
    session.server.faults.databaseDown = true
    await session.open()
    session.server.faults.databaseDown = false
    const from = session.requests().length
    session.clock.clientSkewMs = HOUR
    expect(await session.open()).toMatchObject(signedOut)
    expect(session.requests()).toHaveLength(from)

    session.clock.clientSkewMs = -2 * HOUR
    await session.advance(5_000)
    expect(await session.open()).toMatchObject({ authenticated: true })
  })

  it('keeps the token when only the renewal is refused, and renews it later', async () => {
    const session = await started({ age: 61 * MIN })
    session.clock.clientSkewMs = -1
    session.server.faults.policyOff = 'issuance'
    session.overrides.set(ME, { status: 503 })
    expect(await session.open()).toMatchObject(signedOut)
    expect(routes(session)).toEqual([RENEW, ME])
    expect(session.disk.token).toBe(session.token)

    session.server.faults.policyOff = null
    session.overrides.delete(ME)
    await session.advance(6_000)
    expect(await session.open()).toMatchObject({ authenticated: true })
  })
})

describe('a start whose answers do not fit', () => {
  it.each([
    ['another user', { id: sessionUuid('user-b'), email: 'b@example.test', teamId: null }],
    ['nobody', { email: 'a@example.test', teamId: null }],
    ['an empty answer', null],
  ])('installs nothing when `/me` names %s, and keeps the token', async (_who, body) => {
    const session = await started()
    session.overrides.set(ME, { status: 200, body })
    expect(await session.open()).toMatchObject(signedOut)
    expect(session.disk.token).toBe(session.token)
    expectSignedOut(session)

    // It was the answer that was wrong, not the session.
    session.overrides.delete(ME)
    await session.advance(5_000)
    expect(await session.open()).toMatchObject({ me: { id: sessionUuid('user-a') } })
  })

  it('keeps the renewed token when `/me` refuses it', async () => {
    const session = await started({ age: 9 * HOUR })
    session.overrides.set(ME, { status: 401 })
    expect(await session.open()).toMatchObject(signedOut)
    expect(routes(session)).toEqual([RENEW, ME])
    // The saved one is the only one that the server still accepts.
    expect(session.disk.token).not.toBe(session.token)
    expect(session.server.me(session.disk.token!).status).toBe(200)
    expectSignedOut(session)
  })
})

describe('a start whose renewal was refused and whose `/me` does not answer', () => {
  async function unanswered() {
    const session = await started({ age: 9 * HOUR })
    session.server.endElsewhere(claimsOf(session.token).sid)
    const me = session.hold(ME)
    const opening = session.open()
    await me.reached
    return { ...session, opening, answerNow: me.release }
  }

  it('concludes nothing after 5 s, and keeps the token', async () => {
    const session = await unanswered()
    let answer: unknown = 'pending'
    void session.opening.then(state => (answer = state))
    await session.advance(4_999)
    expect(answer).toBe('pending')
    await session.advance(1)
    expect(answer).toMatchObject(signedOut)
    expect(session.disk.token).toBe(session.token)
    expectSignedOut(session)
    // Nor does the question stay behind, to reach the server when the token has been replaced.
    session.answerNow()
    await session.settle()
    expect(session.requests().at(-1)).toMatchObject({ route: ME, status: null })
  })

  it('lets a sign-in through after 5 s', async () => {
    const session = await unanswered()
    const signingIn = session.signIn('user-b')
    await session.advance(4_999)
    expect(session.logins()).toBe(0)
    await session.advance(1)
    expect(await signingIn).toMatchObject({ me: { id: sessionUuid('user-b') } })
    await session.opening
    expect(session.disk.token).toBe(session.internals.sessionToken)
  })
})

describe('a start that somebody else overtakes', () => {
  async function refusedMeanwhile(overtake: (session: Started) => Promise<unknown>) {
    const session = await started({ age: 90 * MIN })
    session.clock.clientSkewMs = -45 * MIN
    const me = session.hold(ME)
    const opening = session.open()
    await me.reached
    const overtaking = overtake(session)
    await session.settle()
    me.release()
    return { ...session, overtaking, opening }
  }

  it('does not renew nor write over the session of a sign-in', async () => {
    const session = await refusedMeanwhile(s => s.signIn('user-b'))
    await session.overtaking
    expect(await session.opening).toMatchObject({ me: { id: sessionUuid('user-b') } })
    expect(session.renewals()).toBe(0)
    expect(session.disk.token).toBe(session.internals.sessionToken)
    expect(claimsOf(session.disk.token!).sub).toBe(sessionUuid('user-b'))
  })

  it('leaves the saved token to a sign-in still on its way, also if that one fails', async () => {
    const session = await started({ age: 90 * MIN })
    session.clock.clientSkewMs = -45 * MIN
    const [me, login] = [session.hold(ME), session.hold(LOGIN)]
    const opening = session.open()
    await me.reached
    const signingIn = outcomeOf(session.signIn('user-b'))
    await login.reached
    me.release()
    expect(await opening).toMatchObject(signedOut)
    expect(session.renewals()).toBe(0)
    login.release('network')
    await signingIn
    expect(session.disk.token).toBe(session.token)
  })

  it('does not bring back a session that a logout removed', async () => {
    const session = await refusedMeanwhile(s => s.app.logout())
    await session.overtaking
    expect(await session.opening).toMatchObject(signedOut)
    expect(session.renewals()).toBe(0)
    expect(session.disk.token).toBeNull()
  })

  it('does not install a renewed token over a logout that came while `/me` answered', async () => {
    const session = await started({ age: 9 * HOUR })
    const me = session.hold(ME)
    const opening = session.open()
    await me.reached
    await session.app.logout()
    me.release()
    expect(await opening).toMatchObject(signedOut)
    expect(session.disk.token).toBeNull()
    expectSignedOut(session, ['logout'])
  })

  it('does not take the token to the environment that the user chose meanwhile', async () => {
    const session = await refusedMeanwhile(s => s.service.selectRuntimeConfig(s.optionB.id))
    await session.overtaking
    await session.opening
    expect(session.renewals()).toBe(0)
    expect(session.tokenStore.setSessionToken).not.toHaveBeenCalled()
    expectSignedOut(session)
  })
})

describe('a sign-in', () => {
  it('arms the renewal with the `exp` of its token', async () => {
    const session = await createAppSession()
    await session.signIn()
    expect(session.sid()).toEqual(expect.any(String))
    await session.advance(RENEWAL_AT_MS - 1_000)
    expect(session.renewals()).toBe(0)
    await session.advance(2_000)
    expect(session.renewals()).toBe(1)
  })

  it('fails when the server refuses this version, and does not ask for less', async () => {
    const session = await createAppSession()
    await session.signIn()
    const { sessionToken } = session.internals
    session.server.faults.policyOff = 'issuance'
    const from = session.requests().length
    session.tokenStore.setSessionToken.mockClear()

    expect(await outcomeOf(session.signIn('user-b'))).toMatch(/ httpStatus=426$/)
    expect(session.logins()).toBe(2)
    expect(session.requests()).toHaveLength(from)
    expect(session.internals.sessionToken).toBe(sessionToken)
    expect(session.tokenStore.setSessionToken).not.toHaveBeenCalled()
  })

  it('fails when the server issues a session of the old kind, and touches nothing', async () => {
    const session = await createAppSession()
    await session.signIn()
    const { sessionToken, gfsAuthEpoch, sandboxUiSessionEpoch } = session.internals
    session.tokenStore.setSessionToken.mockClear()
    session.overrides.set(LOGIN, {
      status: 200,
      body: { token: oldKindOfToken('user-b'), me: { id: sessionUuid('user-b') } },
    })

    expect(await outcomeOf(session.signIn('user-b'))).toMatch(/ signInSession=unsupported$/)
    expect(session.internals).toMatchObject({ sessionToken, gfsAuthEpoch, sandboxUiSessionEpoch })
    expect(session.app.getCachedUserId()).toBe(sessionUuid('user-a'))
    expect(session.tokenStore.setSessionToken).not.toHaveBeenCalled()
  })
})

describe('a sign-in with an unusable answer', () => {
  const profileOf = (name: string, more = {}) => ({
    id: sessionUuid(name),
    email: `${name}@example.test`,
    teamId: null,
    ...more,
  })
  const unusable: [string, (token: string) => unknown][] = [
    ['the profile of another user', token => ({ token, me: profileOf('user-c') })],
    ['no profile', token => ({ token })],
    ['a profile without a user', token => ({ token, me: { ...profileOf('user-b'), id: '' } })],
    ['a profile of another shape', token => ({ token, me: profileOf('user-b', { teamId: {} }) })],
    ['a profile without an address', token => ({ token, me: { id: sessionUuid('user-b') } })],
    ['no token', () => ({ me: profileOf('user-b') })],
    ['nothing', () => null],
  ]

  it.each(unusable)('fails with %s, and leaves the session in use', async (_what, body) => {
    const session = await started()
    await session.signIn('user-a')
    const { sessionToken, me, gfsAuthEpoch, gfsDispatchBlocked, sandboxUiSessionEpoch } =
      session.internals
    session.overrides.set(LOGIN, { status: 200, body: body(session.server.issue('user-b')) })
    expect(await outcomeOf(session.signIn('user-b'))).toBe(
      'The server answered the sign-in with no usable session'
    )
    expect(session.internals).toMatchObject({
      sessionToken,
      me,
      gfsAuthEpoch,
      gfsDispatchBlocked,
      sandboxUiSessionEpoch,
    })
    expect(session.disk.token).toBe(sessionToken)
    expect(session.sessionEnded).not.toHaveBeenCalled()

    // It goes on being renewed, and saved.
    await session.advance(RENEWAL_AT_MS + 1_000)
    expect(session.renewals()).toBe(1)
    expect(session.disk.token).toBe(session.internals.sessionToken)
    expect(claimsOf(session.disk.token!).sub).toBe(sessionUuid('user-a'))
  })

  it('leaves on the disk the session that a start could not take up', async () => {
    const session = await started()
    session.server.faults.databaseDown = true
    await session.open()
    session.server.faults.databaseDown = false
    session.overrides.set(LOGIN, {
      status: 200,
      body: { token: session.server.issue('user-b'), me: profileOf('user-c') },
    })
    await outcomeOf(session.signIn('user-b'))
    expect(session.disk.token).toBe(session.token)
    expectSignedOut(session)
  })

  it('takes a user id in either of its spellings', async () => {
    const session = await started()
    const me = profileOf('user-b', { id: sessionUuid('user-b').replace(/-/g, '').toUpperCase() })
    session.overrides.set(LOGIN, {
      status: 200,
      body: { token: session.server.issue('user-b'), me },
    })
    expect(await session.signIn('user-b')).toMatchObject({ authenticated: true })
  })
})

it('never takes a token of the old kind for the session, whoever answers with it', async () => {
  const session = await createAppSession()
  await session.signIn()
  const old = oldKindOfToken('user-a')
  session.overrides.set('POST /api/v1/me/switch-team', {
    status: 200,
    body: { token: old, team: { ...TEAM, role: 'member' } },
  })
  expect(await outcomeOf(session.app.switchTeam(TEAM.id))).toEqual(
    expect.stringMatching(/ signInSession=unsupported$/)
  )
  await session.settle()
  expect(session.internals.sessionToken).not.toBe(old)
  expect(session.tokenStore.setSessionToken).not.toHaveBeenCalledWith(old, expect.anything())
  expect(session.requests().filter(({ token }) => token === old)).toEqual([])
})
