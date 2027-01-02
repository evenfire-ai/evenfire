import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AuthExpiredError,
  acceptInvitation,
  apiGet,
  apiSend,
  checkSession,
  clearUnconfirmedLogout,
  logoutProfileUI,
  resetSession,
  setGlobalAuthErrorHandler,
  setupAcceptedInvitationPasswordWithToken,
  setupInvitationPasswordWithToken,
  updatePassword,
} from '@lib/api'
import { RequestDroppedError, RequestNotCompletedError } from '@lib/sessionErrors'
import { PAGE_USER, edge, meOfOther, toResponse } from './__fixtures__/profileSessionRig'

/** What the coordinator gets from a real page: its lock, its clocks, its network. */
describe('the session of a page', () => {
  let sent: string[]
  let inits: RequestInit[]
  let answers: Record<string, () => Response | Promise<Response>>
  const ended = vi.fn()

  const v1: typeof answers = {
    'GET /me': () => toResponse(edge('meWithoutSession')),
    'POST /auth/session/renew': () => toResponse(edge('renewRefused')),
    'POST /members/invite': () => toResponse({ status: 401, body: { error: 'Unauthorized' } }),
  }

  beforeEach(async () => {
    window.localStorage.clear()
    clearUnconfirmedLogout()
    resetSession()
    setGlobalAuthErrorHandler(ended)
    ended.mockReset()
    sent = []
    inits = []
    answers = { ...v1, 'GET /me': () => toResponse(edge('me')) }
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const route = `${init.method} ${input.replace('/external-rest-api/api/v1', '')}`
      sent.push(route)
      inits.push(init)
      const aborted = new Promise<never>((_ok, fail) =>
        init.signal?.addEventListener('abort', () => fail(new DOMException('', 'AbortError')))
      )
      return Promise.race([answers[route]!(), aborted])
    })
    await checkSession()
    sent.length = 0
    inits.length = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(window.navigator, 'locks')
  })

  const invite = () => apiSend('POST', '/api/v1/members/invite', { name: 'fixture' })

  it('that the server does not renew costs three requests more, and ends as before', async () => {
    answers = { ...v1 }
    await expect(invite()).rejects.toBeInstanceOf(AuthExpiredError)
    expect(sent).toEqual(['POST /members/invite', 'GET /me', 'POST /auth/session/renew', 'GET /me'])
    expect(ended).toHaveBeenCalledTimes(1)
  })

  it('costs one request while it is in force', async () => {
    answers['GET /members'] = () => toResponse({ status: 200, body: { items: [] } })
    await expect(apiGet('/api/v1/members')).resolves.toEqual({ items: [] })
    expect(sent).toEqual(['GET /members'])
  })

  it('asks, renews and sends again under the lock of the browser', async () => {
    let held = false
    const underLock: Record<string, boolean[]> = {}
    const request = vi.fn(async (_name: string, _options: object, run: () => Promise<unknown>) => {
      held = true
      await run()
      // The browser frees the lock after the callback, and what was sent before is on its way.
      held = false
    })
    Object.defineProperty(window.navigator, 'locks', { configurable: true, value: { request } })
    resetSession()
    await checkSession()
    sent.length = 0

    let renewed = false
    const note = (route: string, answer: Response) => {
      ;(underLock[route] ??= []).push(held)
      return answer
    }
    answers = {
      'GET /me': () => note('me', toResponse(edge(renewed ? 'me' : 'meSessionEnded'))),
      'POST /auth/session/renew': () => {
        renewed = true
        return note('renew', toResponse(edge('renewed')))
      },
      'POST /members/invite': () =>
        note('invite', toResponse({ status: renewed ? 200 : 401, body: { sent: renewed } })),
    }
    await expect(invite()).resolves.toEqual({ sent: true })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]![0]).toBe('profile_session')
    expect(underLock).toEqual({ invite: [false, true], me: [true, true], renew: [true] })
    expect(inits.some(init => init.keepalive)).toBe(false)
  })

  it('is not concluded from a /me that nobody answers in 4 s', async () => {
    vi.useFakeTimers()
    answers = { ...v1, 'GET /me': () => new Promise(() => {}) }
    const outcome = invite().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(sent).toHaveLength(2)
    let settled = false
    void outcome.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const error = await outcome
    expect(error).toBeInstanceOf(RequestNotCompletedError)
    expect((error as Error).message).toBe(
      "We couldn't confirm your session. Your request was not completed. Try again in a moment."
    )
    expect(ended).not.toHaveBeenCalled()
  })

  it('goes with every change, and with nothing else', async () => {
    const ok = () => toResponse({ status: 200, body: {} })
    for (const route of [
      'PATCH /members/a/teams/b/role',
      'DELETE /members/a',
      'GET /members',
      'POST /auth/logout',
    ]) {
      answers[route] = ok
    }
    answers['POST /members/invite'] = ok
    answers['PUT /me/password'] = () => toResponse(edge('passwordChanged'))
    await invite()
    await apiSend('PATCH', '/api/v1/members/a/teams/b/role', { role: 'member' })
    // What the caller adds goes too, and does not replace it.
    const own = { 'Idempotency-Key': 'fixture-key', 'X-Evenfire-Expected-User': 'somebody' }
    await apiSend('DELETE', '/api/v1/members/a', {}, {}, own)
    await updatePassword('fixture', 'fixture-next')
    await apiGet('/api/v1/members')
    await logoutProfileUI()

    const names = inits.map(init => new Headers(init.headers).get('x-evenfire-expected-user'))
    const { id } = PAGE_USER
    expect(sent.map((route, i) => [route, names[i]])).toEqual([
      ['POST /members/invite', id],
      ['PATCH /members/a/teams/b/role', id],
      ['DELETE /members/a', id],
      ['GET /me', null],
      ['PUT /me/password', id],
      ['GET /members', null],
      ['POST /auth/logout', null],
    ])
    expect(new Headers(inits[2]!.headers).get('idempotency-key')).toBe('fixture-key')
  })

  it('sends nothing again for a page that did not know whose it was', async () => {
    answers['POST /invitations/accept'] = () => toResponse({ status: 200, body: {} })
    await acceptInvitation('synthetic-link', 'invitee@example.test')
    sent.length = 0
    answers['GET /me'] = () => toResponse(meOfOther)
    await expect(invite()).rejects.toBeInstanceOf(RequestDroppedError)
    expect(sent).toEqual(['POST /members/invite', 'GET /me'])
    expect(new Headers(inits.at(-2)!.headers).has('x-evenfire-expected-user')).toBe(false)

    resetSession()
    sent.length = 0
    await expect(updatePassword('fixture', 'fixture-next')).rejects.toBeInstanceOf(
      RequestDroppedError
    )
    expect(sent).toEqual(['GET /me'])
  })

  it.each([
    [3_000, 2],
    [3_001, 1],
  ])('with a second /me of %i ms, renews %i times in a turn', async (ms, renews) => {
    vi.useFakeTimers()
    const after = (delay: number) =>
      new Promise<Response>(done =>
        setTimeout(() => done(toResponse(edge('meSessionEnded'))), delay)
      )
    const delays = [3_000, ms]
    answers = {
      ...v1,
      'GET /me': () => after(delays.shift() ?? 0),
      // Nobody answers it, so each one spends its 4 s.
      'POST /auth/session/renew': () => new Promise(() => {}),
    }
    const outcome = invite().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await outcome).toBeInstanceOf(RequestNotCompletedError)
    expect(sent.filter(route => route === 'POST /auth/session/renew')).toHaveLength(renews)
  })

  it('does not send a click from more than a minute ago', async () => {
    const now = Date.now()
    answers['GET /me'] = () => {
      vi.spyOn(Date, 'now').mockReturnValue(now + 61_000)
      return toResponse(edge('me'))
    }
    vi.spyOn(Date, 'now').mockReturnValue(now)
    await expect(invite()).rejects.toThrow(
      'Your request waited too long and was not sent. Try again.'
    )
    vi.restoreAllMocks()
    expect(sent).toEqual(['POST /members/invite', 'GET /me'])
    expect(ended).not.toHaveBeenCalled()
  })

  it.each<[string, string, () => Promise<unknown>]>([
    [
      'an invitation is accepted',
      'POST /invitations/accept',
      () => acceptInvitation('synthetic-link', 'invitee@example.test'),
    ],
    [
      'a password is recovered',
      'POST /invitations/password-reset',
      () => setupInvitationPasswordWithToken('synthetic-link', 'a@example.test', 'i', 'fixture'),
    ],
    [
      'an invited password is set',
      'POST /invitations/password',
      () =>
        setupAcceptedInvitationPasswordWithToken(
          'synthetic-link',
          'a@example.test',
          'i',
          'fixture'
        ),
    ],
  ])('discards a refusal from before %s', async (_name, route, change) => {
    let refuse!: (response: Response) => void
    answers['POST /members/invite'] = () => new Promise(done => (refuse = done))
    answers[route] = () => toResponse({ status: 200, body: {} })
    const late = invite().catch((error: unknown) => error)
    await change()
    const before = [...sent]
    refuse(toResponse({ status: 401, body: { error: 'Unauthorized' } }))
    expect(await late).toBeInstanceOf(RequestDroppedError)
    expect(sent).toEqual(before)
    expect(ended).not.toHaveBeenCalled()
  })

  it('is over for the page when the invited password finds it so, after deleting its cookie', async () => {
    answers = { ...v1, 'POST /invitations/password': v1['POST /members/invite']! }
    answers['POST /auth/logout'] = () =>
      toResponse({ status: 200, body: { ok: true, sessionPresented: true } })
    await expect(
      setupAcceptedInvitationPasswordWithToken('synthetic-link', 'a@example.test', 'i', 'fixture')
    ).rejects.toBeInstanceOf(AuthExpiredError)
    expect(sent).toEqual([
      'POST /invitations/password',
      'GET /me',
      'POST /auth/session/renew',
      'GET /me',
      'POST /auth/logout',
    ])
    expect(ended).toHaveBeenCalledTimes(1)
  })

  it('keeps the error of the network, and does not send again', async () => {
    const failure = new TypeError('Failed to fetch')
    answers['POST /members/invite'] = () => Promise.reject(failure)
    await expect(invite()).rejects.toBe(failure)
    expect(sent).toEqual(['POST /members/invite'])
  })
})
