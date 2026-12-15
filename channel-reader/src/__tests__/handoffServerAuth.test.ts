import { beforeEach, describe, expect, it, vi } from 'vitest'
import { timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { type SlackHandoffHandler, createChannelReaderHandoffServer } from '../handoffServer'

// Call-through spy: the real comparison runs, and the test can see whether the
// handoff route reached it and with which buffers.
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

const SERVER_TOKEN = 'handoff-fixture-token-0001'
// 21 characters, 22 UTF-8 bytes: one two-byte character.
const MULTIBYTE_SERVER_TOKEN = 'handoff-fixture-tok\u{e9}n'
// ASCII, same string length as MULTIBYTE_SERVER_TOKEN.
const ASCII_SAME_LENGTH = 'handoff-fixture-token'

type Route = { name: string; path: string; handlerKey: 'handleSlackHandoff' | 'handleTeamsHandoff' }

const ROUTES: Route[] = [
  { name: 'slack', path: '/internal/slack/handoff', handlerKey: 'handleSlackHandoff' },
  { name: 'teams', path: '/internal/teams/handoff', handlerKey: 'handleTeamsHandoff' },
]

type Handler = {
  handleSlackHandoff: ReturnType<typeof vi.fn>
  handleTeamsHandoff: ReturnType<typeof vi.fn>
}

function makeHandler(): Handler {
  return {
    handleSlackHandoff: vi.fn(async () => ({ ok: true as const })),
    handleTeamsHandoff: vi.fn(async () => ({ ok: true as const })),
  }
}

async function postWithToken(
  serverToken: string,
  route: Route,
  authorization: string | null
): Promise<{ status: number; body: unknown; handler: Handler }> {
  const handler = makeHandler()
  const server = createChannelReaderHandoffServer(
    handler as unknown as SlackHandoffHandler,
    serverToken
  )
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  try {
    const address = server.address() as AddressInfo
    const baseUrl = `http://${address.address}:${address.port}`
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (authorization !== null) headers.authorization = authorization
    const res = await fetch(`${baseUrl}${route.path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'slack.message' }),
    })
    return { status: res.status, body: await res.json(), handler }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

describe.each(ROUTES)('handoff bearer token check on the $name route (P-03)', route => {
  const spy = vi.mocked(timingSafeEqual)

  // Block body: a function returned from beforeEach would run as its cleanup hook.
  beforeEach(() => {
    vi.mocked(timingSafeEqual).mockClear()
  })

  it('P03-1 · the correct token reaches the handler through one constant-time compare', async () => {
    const { status, body, handler } = await postWithToken(
      SERVER_TOKEN,
      route,
      `Bearer ${SERVER_TOKEN}`
    )

    expect(status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(handler[route.handlerKey]).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledTimes(1)
    const [presented, expected] = spy.mock.calls[0] as [Uint8Array, Uint8Array]
    expect(presented.byteLength).toBe(Buffer.byteLength(SERVER_TOKEN))
    expect(expected.byteLength).toBe(presented.byteLength)
  })

  it('P03-2 · a wrong token of the same length is refused after a constant-time compare', async () => {
    const lastChanged = `${SERVER_TOKEN.slice(0, -1)}${SERVER_TOKEN.endsWith('x') ? 'y' : 'x'}`
    expect(lastChanged).toHaveLength(SERVER_TOKEN.length)

    const { status, body, handler } = await postWithToken(
      SERVER_TOKEN,
      route,
      `Bearer ${lastChanged}`
    )

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('P03-3 · a token one character short is refused without a timing compare', async () => {
    const { status, body, handler } = await postWithToken(
      SERVER_TOKEN,
      route,
      `Bearer ${SERVER_TOKEN.slice(0, -1)}`
    )

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  it('P03-4 · a token one character long is refused without a timing compare', async () => {
    const { status, body, handler } = await postWithToken(
      SERVER_TOKEN,
      route,
      `Bearer ${SERVER_TOKEN}x`
    )

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  it('P03-5 · the same string length with a different byte length is refused, not a 500', async () => {
    expect(ASCII_SAME_LENGTH).toHaveLength(MULTIBYTE_SERVER_TOKEN.length)
    expect(Buffer.byteLength(ASCII_SAME_LENGTH)).not.toBe(Buffer.byteLength(MULTIBYTE_SERVER_TOKEN))

    const { status, body, handler } = await postWithToken(
      MULTIBYTE_SERVER_TOKEN,
      route,
      `Bearer ${ASCII_SAME_LENGTH}`
    )

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  it('P03-6 · a request with no Authorization header is refused', async () => {
    const { status, body, handler } = await postWithToken(SERVER_TOKEN, route, null)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  it('P03-7 · a scheme other than Bearer is refused', async () => {
    const { status, body, handler } = await postWithToken(
      SERVER_TOKEN,
      route,
      `Basic ${SERVER_TOKEN}`
    )

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  it('P03-8 · a server with an empty token refuses a request with no header', async () => {
    const { status, body, handler } = await postWithToken('', route, null)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'unauthorized' })
    expect(handler[route.handlerKey]).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  it('P03-9 · a lowercase scheme with extra spaces is still parsed and accepted', async () => {
    const { status, body, handler } = await postWithToken(
      SERVER_TOKEN,
      route,
      `bearer   ${SERVER_TOKEN}`
    )

    expect(status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(handler[route.handlerKey]).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
