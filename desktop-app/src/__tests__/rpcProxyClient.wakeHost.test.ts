import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../httpClient.js'
import { RpcProxyClient } from '../rpcProxyClient.js'

vi.mock('../config.js', () => ({
  config: {
    rpcProxyBaseUrl: 'http://proxy',
    externalRestApiBaseUrl: 'http://rest',
    enableDevLoginUi: false,
    requestTimeoutMs: 60000,
    appName: 'test',
  },
}))

// Literals written by rpc-proxy's POST /rpc/hosts/:hostRef/wake handler
// (rpc-proxy/src/routes/rpc.ts) and the action-authority admission 429.
function stub(status: number, body: unknown, headers: Record<string, string> = {}) {
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('RpcProxyClient.wakeHost', () => {
  it('POSTs the wake route with bearer auth and the caller signal', async () => {
    const fetchMock = stub(202, { status: 'wake-requested', wakeGeneration: 4 })
    const controller = new AbortController()

    await expect(
      new RpcProxyClient().wakeHost('rpc-token', 'chat llm', { signal: controller.signal })
    ).resolves.toEqual({ status: 'wake-requested' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://proxy/api/v1/rpc/hosts/chat%20llm/wake')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toEqual({ authorization: 'Bearer rpc-token' })
    expect(init?.signal).toBe(controller.signal)
  })

  it.each([
    [200, { status: 'active' }, 'active'],
    [409, { status: 'not-stateless' }, 'not-stateless'],
  ])('%i is a terminal status', async (status, body, expected) => {
    stub(status, body)
    await expect(new RpcProxyClient().wakeHost('t', 'h')).resolves.toEqual({ status: expected })
  })

  it('a terminal status with a body outside the contract is an ApiError', async () => {
    stub(409, {})
    const error = await new RpcProxyClient().wakeHost('t', 'h').catch(caught => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(409)
  })

  it('the wake handler 429 is rate-limited with Retry-After in ms', async () => {
    stub(429, { error: 'Host wake rate limited', retryAfterSeconds: 0.4 }, { 'Retry-After': '1' })
    await expect(new RpcProxyClient().wakeHost('t', 'h')).resolves.toEqual({
      status: 'rate-limited',
      retryAfterMs: 1_000,
    })
  })

  it('without a usable Retry-After the body hint is used', async () => {
    stub(429, { error: 'Host wake rate limited', retryAfterSeconds: 2.5 })
    await expect(new RpcProxyClient().wakeHost('t', 'h')).resolves.toEqual({
      status: 'rate-limited',
      retryAfterMs: 2_500,
    })
  })

  it('any other 429 body is thrown: it does not come from the wake handler', async () => {
    stub(429, { error: 'Too Many Requests', retryAfterSeconds: 3 }, { 'Retry-After': '3' })
    const error = await new RpcProxyClient().wakeHost('t', 'h').catch(caught => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(429)
    expect((error as ApiError).retryAfter).toBe('3')
  })

  it('a host-access 403 carries the shared host-access message', async () => {
    stub(403, { error: 'Forbidden: user cannot access this host', code: 'host_access_revoked' })
    await expect(new RpcProxyClient().wakeHost('t', 'h')).rejects.toThrow(
      /^403 Forbidden: host_access_revoked$/
    )
  })

  it('any other failure is an ApiError with a bounded excerpt', async () => {
    stub(502, { error: 'Control API host wake unavailable' })
    await expect(new RpcProxyClient().wakeHost('t', 'h')).rejects.toThrow(
      'Wake failed (502): {"error":"Control API host wake unavailable"}'
    )
  })
})
