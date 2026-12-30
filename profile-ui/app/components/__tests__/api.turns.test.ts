import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AuthExpiredError,
  acceptInvitation,
  apiSend,
  checkSession,
  loginWithPassword,
  logoutProfileUI,
  setGlobalAuthErrorHandler,
  setupAcceptedInvitationPasswordWithToken,
  setupInvitationPasswordWithToken,
} from '@lib/api'
import { createSessionCoordinator } from '@lib/sessionCoordinator'
import { browserSessionDeps } from '@lib/sessionCoordinator/browser'
import { NoAnswerError } from '@lib/sessionErrors'
import {
  type Answer,
  OTHER_USER,
  PAGE_USER,
  edge,
  loginAnswer,
  resetBrowser,
  resetPage,
  rest,
  toResponse,
} from './__fixtures__/profileSessionRig'
import { installWebLocks } from './__fixtures__/webLocks'

const TOO_LONG = 'The server took too long to respond. Try again.'
const refused: Answer = { status: 401, body: { error: 'Unauthorized' } }
const signedOut: Answer = { status: 200, body: { ok: true, sessionPresented: true } }

const login = () => loginWithPassword(PAGE_USER.email, 'fixture-password')
const accept = () => acceptInvitation('synthetic-link', 'invitee@example.test')
const reset = () =>
  setupInvitationPasswordWithToken('synthetic-link', 'a@example.test', 'i', 'fixture-password')

const invitedPassword = () =>
  setupAcceptedInvitationPasswordWithToken('link', 'a@example.test', 'i', 'fixture-password')

const LOGIN = 'POST /auth/password-login'
const ACCEPT = 'POST /invitations/accept'
const RESET = 'POST /invitations/password-reset'
const INVITED = 'POST /invitations/password'
const LOGOUT = 'POST /auth/logout'
const forms: Array<[string, string, () => Promise<unknown>]> = [
  ['a sign-in', LOGIN, login],
  ['accepting an invitation', ACCEPT, accept],
  ['recovering a password', RESET, reset],
]
/** The last one needs the session of the cookie, so an unconfirmed sign-out blocks it. */
const allForms: typeof forms = [...forms, ['setting an invited password', INVITED, invitedPassword]]

let sent: string[]
/** The session contract each route asked for. */
let contracts: Record<string, string | null>
/** What waits for the test to answer it, by route. */
let waiting: Record<string, (answer: Answer) => void>
let answers: Record<string, Answer | 'wait'>
let locks: ReturnType<typeof installWebLocks>

beforeEach(async () => {
  locks = installWebLocks()
  resetBrowser()
  setGlobalAuthErrorHandler(() => undefined)
  sent = []
  contracts = {}
  waiting = {}
  answers = {
    'GET /me': edge('me'),
    [LOGIN]: loginAnswer(PAGE_USER),
    [ACCEPT]: { status: 200, body: { status: 'accepted' } },
    [RESET]: { status: 200, body: { passwordUpdated: true } },
    [INVITED]: { status: 200, body: { passwordUpdated: true } },
    [LOGOUT]: signedOut,
  }
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const route = `${init.method} ${input.replace('/external-rest-api/api/v1', '')}`
    sent.push(route)
    contracts[route] = new Headers(init.headers).get('x-evenfire-session-contract')
    const answer = answers[route]!
    if (answer !== 'wait') return toResponse(answer)
    return new Promise<Response>((done, fail) => {
      waiting[route] = late => done(toResponse(late))
      init.signal?.addEventListener('abort', () => fail(new DOMException('', 'AbortError')))
    })
  })
  await checkSession()
  sent.length = 0
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  locks.remove()
})

it('only what may issue a session asks for one that can renew', async () => {
  await login()
  await accept()
  await invitedPassword()
  await reset()
  await logoutProfileUI()
  expect(contracts).toEqual({
    'GET /me': null,
    [LOGIN]: 'v2',
    [ACCEPT]: 'v2',
    [INVITED]: 'v2',
    [RESET]: null,
    [LOGOUT]: null,
  })
})

describe('a form that changes the session', () => {
  it.each(allForms)('%s waits while another tab has its turn', async (_name, route, submit) => {
    const release = await locks.holdElsewhere()
    const done = submit()
    await rest()
    expect(sent).toEqual([])
    release()
    await done
    expect(sent[0]).toBe(route)
  })

  it.each(allForms)(
    '%s leaves after the answer of the logout of its page',
    async (_n, route, send) => {
      // Without the lock, which would hide it: the logout keeps it when it can.
      locks.remove()
      resetPage()
      answers[LOGOUT] = 'wait'
      const out = logoutProfileUI()
      const done = send()
      await rest()
      expect(sent).toEqual([LOGOUT])
      waiting[LOGOUT]!(signedOut)
      await out
      await done
      expect(sent.slice(0, 2)).toEqual([LOGOUT, route])
    }
  )

  it.each(allForms)(
    '%s that waited more than a minute is not sent',
    async (_name, _route, submit) => {
      const now = Date.now()
      const release = await locks.holdElsewhere()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      const done = submit().catch((error: unknown) => error)
      await rest()
      clock.mockReturnValue(now + 60_001)
      release()
      expect(await done).toMatchObject({
        message: 'Your request waited too long and was not sent. Try again.',
      })
      expect(sent).toEqual([])
    }
  )

  it.each(allForms)('%s is given up after 10 s, when it may be done', async (_n, route, submit) => {
    vi.useFakeTimers()
    answers[route] = 'wait'
    let end: unknown
    void submit().catch((error: unknown) => (end = error))
    await vi.advanceTimersByTimeAsync(9_999)
    expect(sent).toEqual([route])
    expect(end).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(end).toBeInstanceOf(NoAnswerError)
    expect((end as Error).message).toBe(TOO_LONG)
  })

  it.each(forms)(
    '%s says the same of a 200 that nobody can read, and confirms no logout with it',
    async (_name, route, submit) => {
      answers[LOGOUT] = { status: 503, body: '' }
      await logoutProfileUI()
      answers[route] = { status: 200, body: '<html>' }
      await expect(submit()).rejects.toThrow(TOO_LONG)
      expect(sent).toEqual([LOGOUT, route])
      expect(window.localStorage.getItem('profile_logout_unconfirmed')).toBe('true')
      await expect(checkSession()).rejects.toBeInstanceOf(AuthExpiredError)
      expect(sent).toEqual([LOGOUT, route])
    }
  )

  it('a sign-in keeps its turn until it knows who entered', async () => {
    answers['GET /me'] = 'wait'
    const done = login()
    await rest()
    expect(sent).toEqual([LOGIN, 'GET /me'])
    let free = false
    void locks.request('profile_session', {}, async () => void (free = true))
    await rest()
    expect(free).toBe(false)
    waiting['GET /me']!(edge('me'))
    await expect(done).resolves.toEqual(PAGE_USER)
    await rest()
    expect(free).toBe(true)
  })
})

it('a sign-in of another tab does not get between the check and what is sent again', async () => {
  const invite = 'POST /members/invite'
  answers[invite] = refused
  answers['GET /me'] = 'wait'
  const mine = apiSend('POST', '/api/v1/members/invite', { name: 'fixture' })
  await rest()
  expect(sent).toEqual([invite, 'GET /me'])

  const otherTab = createSessionCoordinator(
    browserSessionDeps({ onSessionEnded: () => undefined, onAccountSwitched: () => undefined })
  )
  answers[LOGIN] = loginAnswer(OTHER_USER)
  const theirs = otherTab.login(OTHER_USER.email, 'fixture-password')
  await rest()
  expect(sent).toEqual([invite, 'GET /me'])

  answers[invite] = { status: 200, body: { sent: true } }
  waiting['GET /me']!(edge('me'))
  await expect(mine).resolves.toEqual({ sent: true })
  await rest()
  expect(sent).toEqual([invite, 'GET /me', invite, LOGIN, 'GET /me'])
  waiting['GET /me']!(edge('me'))
  await theirs
})

describe('a logout', () => {
  it.each([
    ['with the lock free', false],
    ['while another tab has it', true],
  ])('is on its way before the click returns, and before the lock: %s', async (_name, busy) => {
    const release = busy ? await locks.holdElsewhere() : null
    const asked = vi.spyOn(window.navigator.locks, 'request').mockImplementation((() => {
      sent.push('lock')
      return Promise.resolve()
    }) as never)
    const done = logoutProfileUI()
    expect(sent).toEqual([LOGOUT, 'lock'])
    expect(asked.mock.calls[0]![1]).toEqual({ ifAvailable: true })
    await expect(done).resolves.toMatchObject({ revocationConfirmed: true })
    release?.()
  })

  it('keeps a free lock until its answer, so nobody signs in before it deletes the cookie', async () => {
    answers[LOGOUT] = 'wait'
    const out = logoutProfileUI()
    await rest()
    let free = false
    void locks.request('profile_session', {}, async () => void (free = true))
    await rest()
    expect(free).toBe(false)
    waiting[LOGOUT]!(signedOut)
    await out
    await rest()
    expect(free).toBe(true)
  })
})

it('the lock of these tests gives nothing to who asks for it only if it is free, and heeds an abort', async () => {
  const gives: string[] = []
  const ask = (name: string, options: { signal?: AbortSignal; ifAvailable?: boolean }) =>
    locks
      .request(
        'profile_session',
        options,
        async lock => void gives.push(`${name}: ${lock !== null}`)
      )
      .catch(() => gives.push(`${name}: aborted`))
  const gone = new AbortController()
  const all = [ask('first', {}), ask('second', { ifAvailable: true }), ask('third', gone)]
  gone.abort()
  await Promise.all(all)
  expect(gives.sort()).toEqual(['first: true', 'second: false', 'third: aborted'])
})
