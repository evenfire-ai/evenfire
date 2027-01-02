import { afterEach, expect, it, vi } from 'vitest'
import { AuthClient } from '../src/authClient.js'
import { testSessionToken } from '../testSupport/sessionTokens.js'

const current = testSessionToken('current')
const SUCCESSOR = testSessionToken('successor')
const signal = new AbortController().signal
const renew = () => new AuthClient().renewSession(current, 'https://api.example.test/', signal)
const answer = (body: BodyInit | null, init: ResponseInit) => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, init))
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

afterEach(() => vi.unstubAllGlobals())

it('asks the server of the session, and follows no redirect with the token', async () => {
  const fetcher = answer(JSON.stringify({ token: SUCCESSOR, expiresInSeconds: 3600 }), {
    status: 200,
  })
  expect(await renew()).toMatchObject({ status: 200, token: SUCCESSOR })
  expect(fetcher.mock.calls).toEqual([
    [
      'https://api.example.test/api/v1/auth/session/renew',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${current}` },
        redirect: 'error',
        signal,
      },
    ],
  ])
})

it.each([401, 426, 500])(
  'answers with the status of a %i, and never with a token',
  async status => {
    answer(JSON.stringify({ error: 'x', token: SUCCESSOR }), { status })
    expect(await renew()).toMatchObject({ status, token: undefined })
  }
)

it('reads how long the server asks to wait', async () => {
  answer('{}', { status: 503, headers: { 'retry-after': '7' } })
  expect((await renew()).retryAfterMs).toBe(7_000)
})

it.each(['', 'not json', '[]', '{"token":1}'])('finds no token in the body %j', async body => {
  answer(body, { status: 200 })
  expect(await renew()).toMatchObject({ status: 200, token: undefined })
})

it('rejects when the answer breaks off, because the token may have been replaced', async () => {
  const cut = new ReadableStream({
    start: controller => controller.error(new TypeError('terminated')),
  })
  answer(cut, { status: 200 })
  await expect(renew()).rejects.toThrow('terminated')
})
