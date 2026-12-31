// @vitest-environment node
// The same cases as profile-ui/test/oidcProfileFlow.test.ts, for the copy of the flow
// that signs administrators in. A case that one of them gets belongs in the other.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { OIDC_SIGN_IN_FAILURES, OIDC_SIGN_IN_REFUSALS } from '@constants/oidcSignIn'
import { recordedAnswer, toResponse } from '../../../../test/fixtures/oidcAdminSignIn'
import { GET } from '../callback/route'
import { POST } from '../start/route'

const CONTROL_API = 'http://control-api.example.test'
const CALLBACK = recordedAnswer('configuration ready').body.redirectUri as string
const ORIGIN = new URL(CALLBACK).origin
const STARTED = recordedAnswer('attempts started').body
const STATE = new URL(STARTED.authorizationUrl as string).searchParams.get('state')!
const BINDING = 'A'.repeat(43)
// Computed here, not with the helper of the routes.
const cookieOf = (state: string) =>
  `__Host-ef_admin_oidc_${createHash('sha256').update(state).digest('hex').slice(0, 24)}`
const COOKIE = cookieOf(STATE)
const CLEARED = `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
const SESSION = recordedAnswer('complete signed-in').setCookie[0]!
const PATH = '/api/v1/admin/auth/oidc'

type Call = {
  url: URL
  method: string
  headers: Record<string, string>
  init: RequestInit
  body?: unknown
}
type Answer = Response | (() => Response)

let calls: Call[]

/** Answers as control-api: the configuration, and what the other call gets. */
function controlApi(answer?: Answer, configuration: Answer = recorded('configuration ready')) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input))
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      init,
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
    })
    const chosen = url.pathname.endsWith('/configuration') ? configuration : answer
    if (!chosen) throw new Error(`no answer for ${url.pathname}`)
    return typeof chosen === 'function' ? chosen() : chosen
  })
}

const recorded = (name: string) => () => toResponse(recordedAnswer(name))
const paths = () => calls.map(call => call.url.pathname)
const answered = (body: unknown, cookies: string[] = [], status = 200) =>
  toResponse({
    status,
    body: body as Record<string, unknown>,
    setCookie: cookies,
    retryAfter: null,
  })

/** An attempt that ends in so many seconds. */
const started =
  (seconds = 300, authorizationUrl: unknown = STARTED.authorizationUrl) =>
  () =>
    answered({ authorizationUrl, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() })

const start = (origin: string | null = ORIGIN, url = `${ORIGIN}/api/oidc/start`) =>
  POST(new Request(url, { method: 'POST', headers: origin === null ? {} : { origin } }))

const callback = (
  search = `?state=${STATE}&code=provider-code`,
  headers: Record<string, string> = { cookie: `${COOKIE}=${BINDING}` },
  url = CALLBACK
) => GET(new Request(`${url}${search}`, { headers }))

/** Back on the sign-in page, which has a text for the code, and with these cookies. */
function expectBack(response: Response, code: string, cookies: string[] = []) {
  expect(Object.keys(OIDC_SIGN_IN_FAILURES)).toContain(code)
  expect([response.status, response.headers.get('location')]).toEqual([303, `/?refused=${code}`])
  expect(response.headers.getSetCookie()).toEqual(cookies)
}

/** The page of an attempt that can be tried again: it says how, and has a way out. */
async function expectRepeatPage(response: Response, status: 429 | 503, text: RegExp) {
  expect(response.status).toBe(status)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
  expect(response.headers.get('cache-control')).toBe('no-store')
  // The address of the page has the state and the code. Its link must not pass them on.
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  const page = await response.text()
  expect(page).toMatch(text)
  expect(page).toMatch(/load this page again/i)
  // Neither the state nor the code nor the binding.
  expect(page).not.toMatch(/provider-code|S{32}|A{32}/)
  expect(page.match(/<a .*?<\/a>/g)).toEqual(['<a href="/">Back to the sign-in page</a>'])
}

/** `next start` names its own listener in `request.url`, never the public origin. */
const listener = (protocol: string, path: string) => `${protocol}//localhost${path}`

beforeEach(() => {
  calls = []
  vi.stubEnv('CONTROL_API_INTERNAL_URL', CONTROL_API)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('start', () => {
  it('binds the browser cookie to the state for the provider', async () => {
    controlApi(started())
    const response = await start()

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(STARTED.authorizationUrl)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const [cookie, ...others] = response.headers.getSetCookie()
    expect(others).toEqual([])
    const [, name, binding, age] =
      /^([^=]+)=([\w-]{43}); Path=\/; Max-Age=(\d+); Secure; HttpOnly; SameSite=Lax$/.exec(cookie!)!
    expect(name).toBe(COOKIE)
    expect(Number(age)).toBeGreaterThan(290)
    expect(Number(age)).toBeLessThanOrEqual(300)
    expect(paths()).toEqual([`${PATH}/configuration`, `${PATH}/attempts`])
    expect(calls[1]).toMatchObject({ method: 'POST', body: { browserBinding: binding } })
    expect(calls[1]!.url.origin).toBe(CONTROL_API)
  })

  it('accepts a small clock skew and still caps the cookie', async () => {
    controlApi(started(601))
    const response = await start()
    expect(response.status).toBe(303)
    expect(response.headers.get('set-cookie')).toContain('; Max-Age=600;')
  })

  it.each([
    ['far beyond the lifetime of an attempt', started(720)],
    ['in the past', started(-1)],
    ['that is no date', () => answered({ ...STARTED, expiresAt: 'soon' })],
  ])('refuses an expiry %s', async (_which, answer) => {
    controlApi(answer)
    expectBack(await start(), 'unavailable')
  })

  const changed = (change: (url: URL) => void) => {
    const url = new URL(STARTED.authorizationUrl as string)
    change(url)
    return url.href
  }
  it.each<[string, unknown]>([
    ['nothing', null],
    ['no URL', 'authorize'],
    ['http', changed(url => (url.protocol = 'http:'))],
    ['a user name', changed(url => (url.username = 'name'))],
    ['a password', changed(url => (url.password = 'fixture'))],
    ['a fragment', changed(url => (url.hash = 'fixture'))],
    ['more than 8192 characters', changed(url => url.searchParams.set('x', 'x'.repeat(8192)))],
    ['another response type', changed(url => url.searchParams.set('response_type', 'token'))],
    ['another response mode', changed(url => url.searchParams.set('response_mode', 'fragment'))],
    ['no client', changed(url => url.searchParams.delete('client_id'))],
    [
      'a client that is too long',
      changed(url => url.searchParams.set('client_id', 'c'.repeat(513))),
    ],
    ['another callback', changed(url => url.searchParams.set('redirect_uri', `${ORIGIN}/other`))],
    ['two states', changed(url => url.searchParams.append('state', STATE))],
    ['no challenge', changed(url => url.searchParams.delete('code_challenge'))],
    ['a plain challenge', changed(url => url.searchParams.set('code_challenge_method', 'plain'))],
    ['no nonce', changed(url => url.searchParams.delete('nonce'))],
    ['more scopes', changed(url => url.searchParams.set('scope', 'openid profile email groups'))],
    ['a secret', changed(url => url.searchParams.set('client_secret', 'fixture'))],
  ])('never sends the browser to an address with %s', async (_what, url) => {
    // Up to here the address is right, so the change alone is what is refused.
    controlApi(
      started(
        300,
        changed(() => {})
      )
    )
    expect((await start()).headers.get('location')).toBe(STARTED.authorizationUrl)
    controlApi(started(300, url))
    expectBack(await start(), 'unavailable')
  })

  it.each([
    ['another origin', 'https://attacker.example.test'],
    ['no origin', null],
    ['its own listener', listener('https:', '')],
  ])('refuses a request from %s before it creates an attempt', async (_from, origin) => {
    controlApi(started())
    expectBack(await start(origin, listener('https:', '/api/oidc/start')), 'wrong_address')
    expect(paths()).toEqual([`${PATH}/configuration`])

    // The public origin counts, whatever the listener is called.
    const own = await start(ORIGIN, listener('https:', '/api/oidc/start'))
    expect(own.headers.get('location')).toBe(STARTED.authorizationUrl)
  })

  it.each([
    ['a sign-in that is not ready', recorded('configuration not-ready')],
    [
      'a sign-in that is not ready although it has a callback',
      () => answered({ ...recordedAnswer('configuration ready').body, ready: false }),
    ],
    ['an unreadable answer', () => new Response('<html>')],
    [
      'a callback with another path',
      () => answered({ ...recordedAnswer('configuration ready').body, redirectUri: `${ORIGIN}/` }),
    ],
    [
      'an http callback',
      () =>
        answered({
          ...recordedAnswer('configuration ready').body,
          redirectUri: CALLBACK.replace('https:', 'http:'),
        }),
    ],
  ])('creates no attempt with %s', async (_what, configuration) => {
    controlApi(started(), configuration)
    expectBack(await start(), 'unavailable')
    expect(paths()).toEqual([`${PATH}/configuration`])
  })

  it.each<[string, Answer, string]>([
    ['the provider is away', recorded('complete provider-unavailable'), 'unavailable'],
    ['the provider answers wrongly', recorded('complete provider-incompatible'), 'failed'],
    ['there are too many', recorded('complete rate-limited'), 'too_many_attempts'],
    ['the sign-in was closed', recorded('complete not-ready'), 'unavailable'],
    ['control-api refuses the request', recorded('complete rejected'), 'unverified'],
  ])('returns to the sign-in page when %s', async (_when, answer, code) => {
    controlApi(answer)
    expectBack(await start(), code)
    expect(paths()).toEqual([`${PATH}/configuration`, `${PATH}/attempts`])
  })

  it('says so when the address of control-api is not set', async () => {
    controlApi(started())
    vi.stubEnv('CONTROL_API_INTERNAL_URL', '')
    expectBack(await start(), 'unavailable')
    expect(calls).toEqual([])
  })
})

describe('callback', () => {
  it('ends on the first page with exactly the one session cookie', async () => {
    controlApi(
      () =>
        new Response(JSON.stringify(recordedAnswer('complete signed-in').body), {
          headers: [
            ['set-cookie', SESSION],
            ['set-cookie', 'unrelated=1; Path=/'],
            ['x-upstream', 'control-api'],
          ],
        })
    )
    const response = await callback()

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/')
    expect(response.headers.getSetCookie()).toEqual([SESSION, CLEARED])
    expect([...new Set(response.headers.keys())].sort()).toEqual([
      'cache-control',
      'location',
      'referrer-policy',
      'set-cookie',
      'x-content-type-options',
    ])
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe('')
    expect(paths()).toEqual([`${PATH}/configuration`, `${PATH}/complete`])
  })

  it('completes with its cookie and the issuer', async () => {
    controlApi(recorded('complete signed-in'))
    await callback(`?state=${STATE}&code=provider-code&iss=https%3A%2F%2Fissuer.example.test`)
    expect(calls[1]).toMatchObject({
      method: 'POST',
      body: {
        state: STATE,
        code: 'provider-code',
        browserBinding: BINDING,
        issuer: 'https://issuer.example.test',
      },
    })
  })

  it('refuses a missing binding before completion', async () => {
    controlApi()
    expectBack(await callback(undefined, {}), 'unverified')
    // Any other name is another attempt, or the sign-in of members on the same host.
    const other = COOKIE.replace('_admin', '')
    expectBack(await callback(undefined, { cookie: `${other}=${BINDING}` }), 'unverified')
    const twice = `${COOKIE}=${BINDING}; ${COOKIE}=${BINDING}`
    expectBack(await callback(undefined, { cookie: twice }), 'unverified')
    expectBack(await callback(undefined, { cookie: `${COOKIE}=short` }), 'unverified')
    expect(calls).toEqual([])
  })

  it('leaves the refusal of another binding to control-api', async () => {
    controlApi(recorded('complete rejected'))
    const response = await callback(undefined, { cookie: `${COOKIE}=${'C'.repeat(43)}` })
    expectBack(response, 'unverified', [CLEARED])
    expect(calls[1]!.body).toEqual({
      state: STATE,
      code: 'provider-code',
      browserBinding: 'C'.repeat(43),
    })
  })

  it('cancels only the state with the cookie of this browser', async () => {
    controlApi(recorded('cancel cancelled'))
    const response = await callback(
      `?state=${STATE}&error=access_denied&error_description=must-not-escape`
    )
    expectBack(response, 'cancelled', [CLEARED])
    expect(paths()).toEqual([`${PATH}/configuration`, `${PATH}/cancel`])
    expect(calls[1]!.body).toEqual({ state: STATE, browserBinding: BINDING })
  })

  it.each<[string, Answer, 429 | 503]>([
    ['the provider is away', recorded('complete provider-unavailable'), 503],
    [
      'control-api gives no answer',
      () => {
        throw new Error('fixture outage')
      },
      503,
    ],
    ['the answer is unreadable', () => new Response('<html>'), 503],
    ['there are too many', recorded('complete rate-limited'), 429],
  ])('keeps the cookie for another try when %s', async (_when, answer, status) => {
    controlApi(answer)
    const response = await callback()
    expect(response.headers.get('retry-after')).toBe(status === 429 ? '60' : null)
    await expectRepeatPage(response, status, status === 429 ? /too many/i : /not be finished/)

    controlApi(answer)
    const cancelled = await callback(`?state=${STATE}&error=access_denied`)
    await expectRepeatPage(cancelled, status, status === 429 ? /too many/i : /not be cancelled/)

    // Loading the page again is the same request, and it works once the failure has passed.
    controlApi(recorded('complete signed-in'))
    expect((await callback()).headers.get('location')).toBe('/')
  })

  // The same codes as in Profile UI. control-api can still say that the attempt is used up.
  const passing = [
    'oidc_provider_unavailable',
    'oidc_storage_unavailable',
    'oidc_unavailable',
    'oidc_operation_cancelled',
  ]
  it.each(passing)('takes %s for a failure that passes', async error => {
    for (const body of [{ error }, { error, retrySameAttempt: true }]) {
      controlApi(() => answered(body, [], 503))
      await expectRepeatPage(await callback(), 503, /not be finished/)
    }
    controlApi(() => answered({ error, retrySameAttempt: false }, [], 503))
    expectBack(await callback(), 'failed', [CLEARED])
  })

  it.each<[string, Answer, string?]>([
    ['the attempt is used up', recorded('complete storage-unavailable')],
    ['the provider does not answer as it has to', recorded('complete provider-incompatible')],
    [
      'control-api cannot use its configuration',
      () => answered({ error: 'oidc_configuration_unavailable' }, [], 503),
    ],
    ['the failure has another code', () => answered({ error: 'internal_error' }, [], 500)],
    ['the failure has no code', () => answered({}, [], 503)],
    ['the sign-in was closed', recorded('complete not-ready'), 'unavailable'],
    [
      'the authority cannot be verified',
      recorded('complete authority-unverifiable'),
      'unavailable',
    ],
    ['the outcome is unknown', () => answered({ outcome: 'something_new' }, [SESSION])],
    ['the reason is unlisted', () => answered({ outcome: 'refused', reason: 'new' }, [SESSION])],
    [
      'the reason is a code of this app',
      () => answered({ outcome: 'refused', reason: 'cancelled' }, [SESSION]),
    ],
    [
      'the reason is a name of every object',
      () => answered({ outcome: 'refused', reason: 'constructor' }, [SESSION]),
    ],
    ['there is no session', () => answered({ outcome: 'administrator_signed_in' })],
    [
      'there are two sessions',
      () => answered({ outcome: 'administrator_signed_in' }, [SESSION, SESSION]),
    ],
    [
      'the session is too long',
      () =>
        answered({ outcome: 'administrator_signed_in' }, [
          SESSION.replace('fixture-session', 'x'.repeat(8192)),
        ]),
    ],
  ])('needs a new attempt when %s', async (_when, answer, code = 'failed') => {
    controlApi(answer)
    expectBack(await callback(), code, [CLEARED])
  })

  it('needs a new attempt after an unknown answer to a cancellation', async () => {
    controlApi(() => answered({ outcome: 'unexpected' }))
    expectBack(await callback(`?state=${STATE}&error=access_denied`), 'failed', [CLEARED])
  })

  const refusals = [
    'not_an_administrator',
    'account_disabled',
    'identity_conflict',
    'account_needs_attention',
    'email_claim_missing',
    'email_unverified',
    'not_eligible',
    'no_account',
    'provider_configuration',
  ]
  it('returns to the sign-in page with each refusal, and never with a session', async () => {
    expect(Object.keys(OIDC_SIGN_IN_REFUSALS)).toEqual(refusals)
    const { body } = recordedAnswer('complete not-an-administrator')
    for (const reason of refusals) {
      controlApi(() => answered({ ...body, reason }, [SESSION]))
      const response = await callback()
      expect(response.status, reason).toBe(303)
      expect(response.headers.get('location'), reason).toBe(`/?refused=${reason}`)
      expect(response.headers.getSetCookie(), reason).toEqual([CLEARED])
    }
  })

  it.each([
    ['two states', `?state=${STATE}&state=${STATE}&code=provider-code`],
    ['a malformed state', '?state=short&code=provider-code'],
    ['a state that is too long', `?state=${'S'.repeat(513)}&code=provider-code`],
    ['two codes', `?state=${STATE}&code=provider-code&code=provider-code`],
    ['a code and an error', `?state=${STATE}&code=provider-code&error=access_denied`],
    ['two issuers', `?state=${STATE}&code=provider-code&iss=must-not-escape&iss=must-not-escape`],
    ['an empty issuer', `?state=${STATE}&code=provider-code&iss=`],
    ['an issuer that is too long', `?state=${STATE}&code=provider-code&iss=${'i'.repeat(2049)}`],
    ['a code with a space', `?state=${STATE}&code=provider%20code`],
    ['a code that is too long', `?state=${STATE}&code=${'c'.repeat(4097)}`],
    ['another error', `?state=${STATE}&error=login_required`],
    ['nothing', ''],
  ])('refuses %s without using the attempt up', async (_what, search) => {
    controlApi()
    // This browser has the cookie for the state, whatever the state is.
    const cookie = `${cookieOf(new URLSearchParams(search).get('state') ?? '')}=${BINDING}`
    expectBack(await callback(search, { cookie }), 'unverified')
    expect(calls).toEqual([])
  })

  it('refuses an address that is too long before it asks anybody', async () => {
    controlApi()
    expectBack(await callback(`?state=${STATE}&code=${'c'.repeat(12_288)}`), 'unverified')
    expect(calls).toEqual([])
  })

  // Loading this address again would only say the same. The cookie stays, because going
  // back to the provider can still finish the attempt.
  it.each(['server_error', 'temporarily_unavailable'])(
    'keeps the attempt when the provider says %s',
    async error => {
      controlApi()
      expectBack(await callback(`?state=${STATE}&error=${error}`), 'provider_unavailable')
      expect(calls).toEqual([])
    }
  )

  it.each(['http:', 'https:'])('completes at the internal %s listener', async protocol => {
    controlApi(recorded('complete signed-in'))
    const url = listener(protocol, '/api/oidc/callback')
    const response = await callback(undefined, undefined, url)
    expect(response.headers.get('location')).toBe('/')
    expect(paths()).toEqual([`${PATH}/configuration`, `${PATH}/complete`])

    // A browser on any other host never has the `__Host-` cookie.
    expectBack(await callback(undefined, {}, url), 'unverified')
  })

  it('refuses another path than the configured one', async () => {
    controlApi()
    const url = listener('https:', '/api/oidc/not-callback')
    expectBack(await callback(undefined, undefined, url), 'unverified')
    expect(paths()).toEqual([`${PATH}/configuration`])
  })

  it.each([
    ['is not ready', recorded('configuration not-ready')],
    ['fails', recorded('complete authority-unverifiable')],
  ])('ends the attempt when the configuration %s', async (_what, configuration) => {
    controlApi(undefined, configuration)
    expectBack(await callback(), 'unavailable', [CLEARED])
    expect(paths()).toEqual([`${PATH}/configuration`])
  })

  it.each<[string, Answer, 429 | 503]>([
    ['has no answer', () => new Response('<html>'), 503],
    ['is asked too often', recorded('complete rate-limited'), 429],
  ])('keeps the attempt when the configuration %s', async (_what, configuration, status) => {
    controlApi(undefined, configuration)
    await expectRepeatPage(
      await callback(),
      status,
      status === 429 ? /too many/i : /not be finished/
    )
    expect(paths()).toEqual([`${PATH}/configuration`])
  })
})

describe('what control-api gets to know', () => {
  // The proxy of this app passes the header on as it is. control-api takes the
  // address that its own proxy added, so both must send the same.
  it('is the address as the proxy passes it on, and nothing else of the browser', async () => {
    controlApi(recorded('complete signed-in'))
    await callback(undefined, {
      cookie: `${COOKIE}=${BINDING}; control_ui_admin_session=fixture`,
      authorization: 'fixture',
      'cf-connecting-ip': '203.0.113.7',
      'x-forwarded-for': '198.51.100.9, 203.0.113.7',
      'x-forwarded-host': 'elsewhere.example.test',
    })
    expect(calls.map(call => call.headers['x-forwarded-for'])).toEqual(
      Array(2).fill('198.51.100.9, 203.0.113.7')
    )
    expect(Object.keys(calls[1]!.headers).sort()).toEqual([
      'accept',
      'content-type',
      'x-forwarded-for',
      'x-forwarded-proto',
      'x-oidc-operation-deadline-ms',
    ])
    // The callback is https, so that the session cookie is Secure.
    expect(calls[1]!.headers['x-forwarded-proto']).toBe('https')
  })

  it('is asked once, directly, and not for longer than control-api takes', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    controlApi(recorded('complete signed-in'))
    await callback()
    expect(calls).toHaveLength(2)
    calls.forEach(({ init, headers }, index) => {
      expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' })
      expect(init.signal).toBe(timeout.mock.results[index]!.value)
      // control-api gives up first, so that its reason still arrives.
      const [limit] = timeout.mock.calls[index]!
      expect(Number(headers['x-oidc-operation-deadline-ms'])).toBe(12_000)
      expect(limit).toBe(14_000)
    })
  })

  it('is no address when there is none', async () => {
    controlApi(recorded('complete signed-in'))
    await callback()
    expect(calls).toHaveLength(2)
    for (const { headers } of calls) expect(headers).not.toHaveProperty('x-forwarded-for')
  })
})
