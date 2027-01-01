import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { AppService, WAKE_FRESH_MIN_INTERVAL_MS, WAKE_REQUEST_TIMEOUT_MS } from '../appService.js'
import { ApiError } from '../httpClient.js'

// AppService runs with the REAL RpcProxyClient; only `fetch` (rpc-proxy) and the
// RPC token manager are faked, so the counts below are wake HTTP requests.

vi.mock('../config.js', () => ({
  getActiveRuntimeConfigOptionId: () => 'test-profile',
  getActiveEnvKey: () => 'test-env',
  getActiveLegacyEnvKeys: () => [],
  describeDesktopEnvironment: () => 'test environment',
  getDesktopRuntimeConfigState: () => ({ activeOptionId: 'test-profile' }),
  config: {
    rpcProxyBaseUrl: 'http://proxy',
    externalRestApiBaseUrl: 'http://rest',
    enableDevLoginUi: false,
    requestTimeoutMs: 60000,
    appName: 'test',
  },
}))

const mockGetOrIssue = vi.fn()
const mockRpcTokenManagerClear = vi.fn()

vi.mock('../rpcTokenManager.js', () => ({
  RpcTokenManager: class {
    getOrIssue = mockGetOrIssue
    clear = mockRpcTokenManagerClear
    getMetadata = vi.fn(() => ({ expiresAtMs: null, scopes: [], hostRefs: [] }))
  },
}))

vi.mock('../authClient.js', () => ({
  AuthClient: class {
    health = vi.fn().mockResolvedValue({ status: 'ok' })
    getMe = vi.fn()
  },
}))

vi.mock('../tokenStore.js', () => ({
  TokenStore: class {
    getSessionToken = vi.fn().mockResolvedValue(null)
    setSessionToken = vi.fn()
    clearSessionToken = vi.fn()
  },
}))

// These bodies are copied, not produced: rpc-proxy's routers live in another
// package whose dependencies the desktop tests do not load, so they cannot be
// stood up here. Each literal was checked against the rpc-proxy source it
// names; a change there must be copied here by hand.
// Bodies are the literals rpc-proxy writes: the wake route
// (rpc-proxy/src/routes/rpc.ts, POST /rpc/hosts/:hostRef/wake), the host-access
// refusal (services/hostAccessDenial.ts, respondHostAccessDenied), the scope
// gate ('Forbidden: missing scope') and the action-authority admission 429
// (actionAuthorityV2.ts).
type Reply = { status: number; body: unknown; headers?: Record<string, string> }
const ACTIVE: Reply = { status: 200, body: { status: 'active' } }
const WAKE_REQUESTED: Reply = { status: 202, body: { status: 'wake-requested' } }
const NOT_STATELESS: Reply = { status: 409, body: { status: 'not-stateless' } }
const UNKNOWN: Reply = { status: 404, body: { status: 'unknown' } }
const WAKE_UNAVAILABLE: Reply = {
  status: 502,
  body: { error: 'Control API host wake unavailable' },
}
const HOST_ACCESS_REVOKED: Reply = {
  status: 403,
  body: { error: 'Forbidden: user cannot access this host', code: 'host_access_revoked' },
}
const MISSING_SCOPE: Reply = { status: 403, body: { error: 'Forbidden: missing scope' } }
const wakeRateLimited = (retryAfterSeconds: number): Reply => ({
  status: 429,
  body: { error: 'Host wake rate limited', retryAfterSeconds },
  headers: { 'Retry-After': String(retryAfterSeconds) },
})
const ADMISSION_RATE_LIMITED: Reply = {
  status: 429,
  body: { error: 'Too Many Requests', retryAfterSeconds: 3 },
  headers: { 'Retry-After': '3' },
}

type Route = Reply | 'hang' | Promise<Reply>

function stubWakeRoute(...routes: Route[]) {
  const queue = [...routes]
  const calls: Array<{ url: string; authorization: string }> = []
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      authorization: String((init?.headers as Record<string, string>)?.authorization),
    })
    const next = queue.length > 1 ? queue.shift() : queue[0]
    if (!next) throw new Error('no reply queued')
    const reply =
      next === 'hang'
        ? await new Promise<Reply>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
            )
          })
        : await next
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...(reply.headers ?? {}) },
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

function makeService(): AppService {
  const svc = new AppService()
  ;(svc as unknown as { sessionToken: string }).sessionToken = testSessionToken(
    'synthetic-session-token',
    { userId: '1' }
  )
  ;(svc as unknown as { me: unknown }).me = { id: 1, teamId: 'team-1' }
  return svc
}

function resetWakeCache(svc: AppService): void {
  ;(svc as unknown as { resetWakeCache: () => void }).resetWakeCache()
}

describe('AppService.wakeHost', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockGetOrIssue.mockResolvedValue({ token: 'synthetic-rpc-token' })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('POSTs the wake route with the wake-scoped RPC token and returns the status and its age', async () => {
    const { calls } = stubWakeRoute(WAKE_REQUESTED)
    const svc = makeService()

    await expect(svc.wakeHost('chatllm', { hostRefs: ['chatllm'] })).resolves.toEqual({
      status: 'wake-requested',
      ageMs: 0,
    })
    expect(calls).toEqual([
      {
        url: 'http://proxy/api/v1/rpc/hosts/chatllm/wake',
        authorization: 'Bearer synthetic-rpc-token',
      },
    ])
    expect(mockGetOrIssue).toHaveBeenCalledWith(
      testSessionToken('synthetic-session-token', { userId: '1' }),
      ['host:message:invoke', 'host:task:read', 'host:wake:write'],
      ['chatllm']
    )
  })

  it.each([
    ['200 active', ACTIVE, 'active'],
    ['409 not-stateless', NOT_STATELESS, 'not-stateless'],
  ])('%s is a result, not an error', async (_label, reply, status) => {
    stubWakeRoute(reply)
    await expect(makeService().wakeHost('chatllm')).resolves.toEqual({ status, ageMs: 0 })
  })

  it('S-K2: concurrent wakes of one host share one request', async () => {
    const reply = deferred<Reply>()
    const { fetchMock } = stubWakeRoute(reply.promise)
    const svc = makeService()

    const wakes = [svc.wakeHost('chatllm'), svc.wakeHost('chatllm'), svc.wakeHost('chatllm')]
    await vi.advanceTimersByTimeAsync(400)
    reply.resolve(WAKE_REQUESTED)
    const results = await Promise.all(wakes)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    for (const result of results) expect(result).toEqual({ status: 'wake-requested', ageMs: 400 })
  })

  it('S-K2: an answer is served from the cache for 60s with its age, then asked again', async () => {
    const { fetchMock } = stubWakeRoute(WAKE_REQUESTED, ACTIVE)
    const svc = makeService()

    await svc.wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(svc.wakeHost('chatllm')).resolves.toEqual({
      status: 'wake-requested',
      ageMs: 30_000,
    })
    await expect(svc.wakeHost('other-host')).resolves.toMatchObject({ status: 'active' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(30_001)
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('fresh skips a cached answer', async () => {
    const { fetchMock } = stubWakeRoute(WAKE_REQUESTED, ACTIVE)
    const svc = makeService()

    await svc.wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(WAKE_FRESH_MIN_INTERVAL_MS)
    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toMatchObject({
      status: 'active',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // The fresh answer replaced the cached one.
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fresh skips a cached failure at once, inside the minimum interval too', async () => {
    const { fetchMock } = stubWakeRoute(WAKE_UNAVAILABLE, WAKE_REQUESTED)
    const svc = makeService()

    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toMatchObject({
      status: 'unavailable',
    })
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toMatchObject({
      status: 'wake-requested',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fresh skips a cached 403 at once, inside the minimum interval too', async () => {
    const { fetchMock } = stubWakeRoute(HOST_ACCESS_REVOKED, ACTIVE)
    const svc = makeService()

    await expect(svc.wakeHost('chatllm', { fresh: true })).rejects.toThrow(
      '403 Forbidden: host_access_revoked'
    )
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toMatchObject({
      status: 'active',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a fresh wake inside the minimum interval returns a host answer in hand with its age', async () => {
    const { fetchMock } = stubWakeRoute(WAKE_REQUESTED, ACTIVE)
    const svc = makeService()

    await svc.wakeHost('chatllm', { fresh: true })
    await vi.advanceTimersByTimeAsync(WAKE_FRESH_MIN_INTERVAL_MS - 1)
    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toEqual({
      status: 'wake-requested',
      ageMs: WAKE_FRESH_MIN_INTERVAL_MS - 1,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toMatchObject({
      status: 'active',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('the cache window counts from the emission, not from when the answer arrived', async () => {
    const slow = deferred<Reply>()
    const { fetchMock } = stubWakeRoute(slow.promise, ACTIVE)
    const svc = makeService()

    const first = svc.wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(5_000)
    slow.resolve(WAKE_REQUESTED)
    await first
    await vi.advanceTimersByTimeAsync(54_999)
    await expect(svc.wakeHost('chatllm')).resolves.toEqual({
      status: 'wake-requested',
      ageMs: 59_999,
    })
    await vi.advanceTimersByTimeAsync(1)
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('the cache keeps at most 256 hosts, evicting the oldest', async () => {
    const { fetchMock } = stubWakeRoute(ACTIVE)
    const svc = makeService()

    for (let i = 0; i <= 256; i++) await svc.wakeHost(`host-${i}`)
    expect(fetchMock).toHaveBeenCalledTimes(257)
    await svc.wakeHost('host-256')
    expect(fetchMock).toHaveBeenCalledTimes(257)
    await svc.wakeHost('host-0')
    expect(fetchMock).toHaveBeenCalledTimes(258)
  })

  it('the invalidation marks keep at most 256 hosts', () => {
    const svc = makeService()
    for (let i = 0; i <= 300; i++) svc.invalidateWake(`host-${i}`)
    const marks = (svc as unknown as { wakeInvalidatedAtByHostRef: Map<string, number> })
      .wakeInvalidatedAtByHostRef
    expect(marks.size).toBe(256)
    expect(marks.has('host-300')).toBe(true)
    expect(marks.has('host-0')).toBe(false)
  })

  it('no failure log carries the RPC token', async () => {
    const TOKEN = 'synthetic-rpc-token-fixture'
    mockGetOrIssue.mockResolvedValue({ token: TOKEN })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    stubWakeRoute(WAKE_UNAVAILABLE)
    await makeService().wakeHost('host-a')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError(`fetch failed`)
      })
    )
    await makeService().wakeHost('host-b')
    mockGetOrIssue.mockRejectedValueOnce(new Error('token endpoint unavailable'))
    await makeService().wakeHost('host-c')
    stubWakeRoute('hang')
    const hung = makeService().wakeHost('host-d')
    await vi.advanceTimersByTimeAsync(WAKE_REQUEST_TIMEOUT_MS)
    await hung

    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(4)
    for (const call of warn.mock.calls) expect(call.join(' ')).not.toContain(TOKEN)
  })

  it('the aborted request of a timed-out wake logs only the timeout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    stubWakeRoute('hang')
    const wake = makeService().wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(WAKE_REQUEST_TIMEOUT_MS)
    await wake
    await vi.advanceTimersByTimeAsync(0)

    expect(warn.mock.calls.map(call => call.join(' '))).toEqual([
      `[AppService] wakeHost timeout host=chatllm after ${WAKE_REQUEST_TIMEOUT_MS}ms`,
    ])
  })

  it('S-K2b: a failing host is asked once per window', async () => {
    const { fetchMock } = stubWakeRoute(WAKE_UNAVAILABLE)
    const svc = makeService()

    for (let i = 0; i < 3; i++) {
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({
        status: 'unavailable',
        reason: 'http-error',
      })
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('S-K2b: a 403 host_access_revoked is thrown with the host-access message, once per window', async () => {
    const { fetchMock } = stubWakeRoute(HOST_ACCESS_REVOKED)
    const svc = makeService()

    for (let i = 0; i < 3; i++) {
      const error = await svc.wakeHost('chatllm').catch(caught => caught)
      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).message).toBe('403 Forbidden: host_access_revoked')
      expect((error as ApiError).status).toBe(403)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('404 unknown and a network failure are unavailable results', async () => {
    stubWakeRoute(UNKNOWN)
    await expect(makeService().wakeHost('ghost')).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'http-error',
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      })
    )
    await expect(makeService().wakeHost('chatllm')).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'network-error',
    })
  })

  it('the wake handler 429 is rate-limited, cached max(Retry-After, 60s)', async () => {
    const { fetchMock } = stubWakeRoute(wakeRateLimited(1), ACTIVE)
    const svc = makeService()

    await expect(svc.wakeHost('chatllm')).resolves.toEqual({
      status: 'rate-limited',
      retryAfterMs: 1_000,
      ageMs: 0,
    })
    await vi.advanceTimersByTimeAsync(59_000)
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'rate-limited' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a wake handler 429 with a Retry-After above 60s stays cached until it passes', async () => {
    const { fetchMock } = stubWakeRoute(wakeRateLimited(120), ACTIVE)
    const svc = makeService()

    await svc.wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(90_000)
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'rate-limited' })
    await vi.advanceTimersByTimeAsync(30_001)
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('S-20d: an admission 429 on the wake URL is unavailable, not rate-limited', async () => {
    stubWakeRoute(ADMISSION_RATE_LIMITED)
    await expect(makeService().wakeHost('chatllm')).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'rate-limited-admission',
    })
  })

  it('a 429 issuing the RPC token is token-rate-limited, with no wake request', async () => {
    const { fetchMock } = stubWakeRoute(ACTIVE)
    mockGetOrIssue.mockRejectedValueOnce(
      new ApiError('429 Too Many Requests: slow down', 429, '{}')
    )
    await expect(makeService().wakeHost('chatllm')).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'token-rate-limited',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('S-19c: a 403 missing scope refreshes the token and retries once', async () => {
    const { calls } = stubWakeRoute(MISSING_SCOPE, WAKE_REQUESTED)
    mockGetOrIssue
      .mockResolvedValueOnce({ token: 'synthetic-stale-token' })
      .mockResolvedValueOnce({ token: 'synthetic-fresh-token' })
    const svc = makeService()

    await expect(svc.wakeHost('chatllm', { fresh: true })).resolves.toMatchObject({
      status: 'wake-requested',
    })
    expect(mockRpcTokenManagerClear).toHaveBeenCalledTimes(1)
    expect(calls.map(call => call.authorization)).toEqual([
      'Bearer synthetic-stale-token',
      'Bearer synthetic-fresh-token',
    ])
  })

  it('S-93: a wake request that never answers is unavailable timeout at 10s, cached', async () => {
    const { fetchMock } = stubWakeRoute('hang')
    const svc = makeService()

    const wake = svc.wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(WAKE_REQUEST_TIMEOUT_MS)
    await expect(wake).resolves.toEqual({
      status: 'unavailable',
      reason: 'timeout',
      ageMs: WAKE_REQUEST_TIMEOUT_MS,
    })
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)

    await vi.advanceTimersByTimeAsync(40_000)
    await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ reason: 'timeout' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('S-93: a token issuance that never finishes is also bounded by the 10s deadline', async () => {
    const { fetchMock } = stubWakeRoute(ACTIVE)
    mockGetOrIssue.mockReturnValueOnce(new Promise(() => {}))

    const wake = makeService().wakeHost('chatllm')
    await vi.advanceTimersByTimeAsync(WAKE_REQUEST_TIMEOUT_MS)
    await expect(wake).resolves.toMatchObject({ status: 'unavailable', reason: 'timeout' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  describe('invalidateWake', () => {
    it('S-20b: a cached 200 from before the hold is not reused; the fresh wake asks again', async () => {
      const { fetchMock } = stubWakeRoute(ACTIVE, HOST_ACCESS_REVOKED)
      const svc = makeService()

      await svc.wakeHost('chatllm')
      svc.invalidateWake('chatllm')
      await vi.advanceTimersByTimeAsync(20_000)
      await expect(svc.wakeHost('chatllm', { fresh: true })).rejects.toThrow(
        '403 Forbidden: host_access_revoked'
      )
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('invalidation also drops the cache for a non-fresh caller', async () => {
      const { fetchMock } = stubWakeRoute(ACTIVE, WAKE_REQUESTED)
      const svc = makeService()

      await svc.wakeHost('chatllm')
      svc.invalidateWake('chatllm')
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'wake-requested' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('S-20c: a fresh wake does not join a request issued before the hold', async () => {
      const early = deferred<Reply>()
      const { fetchMock } = stubWakeRoute(early.promise, HOST_ACCESS_REVOKED)
      const svc = makeService()

      const beforeHold = svc.wakeHost('chatllm')
      await vi.advanceTimersByTimeAsync(5)
      svc.invalidateWake('chatllm')
      await vi.advanceTimersByTimeAsync(5)
      const verify = svc.wakeHost('chatllm', { fresh: true }).catch(error => error)
      await vi.advanceTimersByTimeAsync(0)
      early.resolve(ACTIVE)

      await expect(beforeHold).resolves.toMatchObject({ status: 'active' })
      expect(await verify).toBeInstanceOf(ApiError)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('a fresh wake joins a request issued after the hold', async () => {
      const reply = deferred<Reply>()
      const { fetchMock } = stubWakeRoute(reply.promise)
      const svc = makeService()

      svc.invalidateWake('chatllm')
      await vi.advanceTimersByTimeAsync(5)
      const first = svc.wakeHost('chatllm', { fresh: true })
      const second = svc.wakeHost('chatllm', { fresh: true })
      reply.resolve(WAKE_REQUESTED)
      await Promise.all([first, second])
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('an answer to a request issued before the hold is not cached after it', async () => {
      const early = deferred<Reply>()
      const { fetchMock } = stubWakeRoute(early.promise, WAKE_REQUESTED)
      const svc = makeService()

      const beforeHold = svc.wakeHost('chatllm')
      await vi.advanceTimersByTimeAsync(5)
      svc.invalidateWake('chatllm')
      early.resolve(ACTIVE)
      await beforeHold

      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'wake-requested' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('auth epoch', () => {
    it('S-13: an answer that lands after an auth transition is returned but not cached', async () => {
      const reply = deferred<Reply>()
      const { fetchMock } = stubWakeRoute(reply.promise, ACTIVE)
      const svc = makeService()

      const before = svc.wakeHost('chatllm')
      await vi.advanceTimersByTimeAsync(0)
      resetWakeCache(svc)
      reply.resolve(WAKE_REQUESTED)
      await expect(before).resolves.toMatchObject({ status: 'wake-requested' })

      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('an answer of the previous epoch does not replace the next session cached answer', async () => {
      const old = deferred<Reply>()
      const { fetchMock } = stubWakeRoute(old.promise, ACTIVE)
      const svc = makeService()

      const before = svc.wakeHost('chatllm')
      await vi.advanceTimersByTimeAsync(0)
      resetWakeCache(svc)
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      old.resolve(WAKE_REQUESTED)
      await before

      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('a request whose token lands after logout never reaches the wake route', async () => {
      const { fetchMock } = stubWakeRoute(ACTIVE)
      const grant = deferred<{ token: string }>()
      mockGetOrIssue.mockReturnValueOnce(grant.promise)
      const svc = makeService()
      vi.spyOn(
        svc as unknown as { suspendDesktopGfsUploadsForAuthBoundary: () => Promise<void> },
        'suspendDesktopGfsUploadsForAuthBoundary'
      ).mockResolvedValue()

      const old = svc.wakeHost('chatllm')
      await vi.advanceTimersByTimeAsync(0)
      await svc.logout()
      ;(svc as unknown as { sessionToken: string }).sessionToken = testSessionToken(
        'synthetic-next-session',
        { userId: '2' }
      )
      ;(svc as unknown as { me: unknown }).me = { id: 2, teamId: 'team-2' }

      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      grant.resolve({ token: 'synthetic-old-token' })
      await expect(old).resolves.toMatchObject({
        status: 'unavailable',
        reason: 'auth-transition',
      })
      // The next session's answer stays cached.
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('an auth transition while the refreshed token is issued stops before a second POST', async () => {
      const { fetchMock } = stubWakeRoute(MISSING_SCOPE, ACTIVE)
      const refreshed = deferred<{ token: string }>()
      mockGetOrIssue
        .mockResolvedValueOnce({ token: 'synthetic-stale-token' })
        .mockReturnValueOnce(refreshed.promise)
      let rejectSwitch!: (error: Error) => void
      const svc = makeService()
      vi.spyOn(
        svc as unknown as { switchSessionToTeam: () => Promise<string> },
        'switchSessionToTeam'
      ).mockReturnValue(
        new Promise<string>((_resolve, reject) => {
          rejectSwitch = reject
        })
      )

      const wake = svc.wakeHost('chatllm')
      await vi.waitFor(() => expect(mockGetOrIssue).toHaveBeenCalledTimes(2))
      const switching = svc.switchTeam('team-2')
      refreshed.resolve({ token: 'synthetic-fresh-token' })

      await expect(wake).resolves.toMatchObject({
        status: 'unavailable',
        reason: 'auth-transition',
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      rejectSwitch(new Error('switch canceled'))
      await expect(switching).rejects.toThrow('switch canceled')
    })

    it('nested explicit transitions keep the wake fenced until both switches settle', async () => {
      const rejectSwitches: Array<(error: Error) => void> = []
      const { fetchMock } = stubWakeRoute(ACTIVE)
      const svc = makeService()
      vi.spyOn(
        svc as unknown as { switchSessionToTeam: () => Promise<string> },
        'switchSessionToTeam'
      ).mockImplementation(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectSwitches.push(reject)
          })
      )

      const firstSwitch = svc.switchTeam('team-2')
      const secondSwitch = svc.switchTeam('team-3')
      await vi.waitFor(() => expect(rejectSwitches).toHaveLength(1))
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ reason: 'auth-transition' })

      rejectSwitches[0](new Error('first switch rejected'))
      await expect(firstSwitch).rejects.toThrow('first switch rejected')
      await vi.waitFor(() => expect(rejectSwitches).toHaveLength(2))
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ reason: 'auth-transition' })
      expect(fetchMock).not.toHaveBeenCalled()

      rejectSwitches[1](new Error('second switch rejected'))
      await expect(secondSwitch).rejects.toThrow('second switch rejected')
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('a pending explicit team switch fences the wake; a failed switch releases it', async () => {
      let rejectSwitch!: (error: Error) => void
      const pendingSwitch = new Promise<string>((_resolve, reject) => {
        rejectSwitch = reject
      })
      const { fetchMock } = stubWakeRoute(ACTIVE)
      const svc = makeService()
      vi.spyOn(
        svc as unknown as { switchSessionToTeam: () => Promise<string> },
        'switchSessionToTeam'
      ).mockReturnValue(pendingSwitch)

      const switching = svc.switchTeam('team-2')
      await expect(svc.wakeHost('chatllm')).resolves.toEqual({
        status: 'unavailable',
        reason: 'auth-transition',
        ageMs: 0,
      })
      // Not even a token: it would be issued for the team being left.
      expect(mockGetOrIssue).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()

      rejectSwitch(new Error('switch canceled'))
      await expect(switching).rejects.toThrow('switch canceled')
      await expect(svc.wakeHost('chatllm')).resolves.toMatchObject({ status: 'active' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  it('rejects an empty hostRef', async () => {
    await expect(makeService().wakeHost('  ')).rejects.toThrow('hostRef is required')
  })
})

describe('AppService.getHostStatus with timeoutMs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockGetOrIssue.mockResolvedValue({ token: 'synthetic-rpc-token' })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('a renderer deadline above the app request timeout is capped at it', async () => {
    mockGetOrIssue.mockReturnValueOnce(new Promise(() => {}))
    vi.stubGlobal('fetch', vi.fn())

    let settled = false
    const probe = makeService()
      .getHostStatus('chatllm', undefined, { timeoutMs: 10 * 60_000 })
      .catch(error => error)
      .finally(() => {
        settled = true
      })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(settled).toBe(true)
    expect(String(await probe)).toContain('timeout after 60000ms')
  })

  it('S-93: a token issuance that never finishes rejects at timeoutMs', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    mockGetOrIssue.mockReturnValueOnce(new Promise(() => {}))

    const probe = makeService()
      .getHostStatus('chatllm', undefined, { timeoutMs: 10_000 })
      .catch(error => error)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(String(await probe)).toContain('timeout')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
