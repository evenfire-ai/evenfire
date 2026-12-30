import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
// ── import after mocks are set up ─────────────────────────────────────────────

import { AppService } from '../appService.js'

// ── mock dependencies before AppService is imported ──────────────────────────

vi.mock('../config.js', () => ({
  getActiveRuntimeConfigOptionId: () => 'test-profile',
  getActiveEnvKey: () => 'test-env',
  getActiveLegacyEnvKeys: () => [],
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
const mockRpcTokenManagerGetMetadata = vi.fn()

vi.mock('../rpcTokenManager.js', () => ({
  RpcTokenManager: class {
    getOrIssue = mockGetOrIssue
    clear = mockRpcTokenManagerClear
    getMetadata = mockRpcTokenManagerGetMetadata
  },
}))

const mockWakeHost = vi.fn()
const mockOpenHostStatusStream = vi.fn()
const mockHealth = vi.fn().mockResolvedValue({ status: 'ok' })

vi.mock('../rpcProxyClient.js', () => ({
  RpcProxyClient: class {
    health = mockHealth
    wakeHost = mockWakeHost
    openHostStatusStream = mockOpenHostStatusStream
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

// ── helpers ───────────────────────────────────────────────────────────────────

function makeService(): AppService {
  const svc = new AppService()
  ;(svc as unknown as { sessionToken: string }).sessionToken = testSessionToken(
    'synthetic-session-token',
    { userId: '1' }
  )
  ;(svc as unknown as { me: unknown }).me = { id: 1, teamId: 'team-1' }
  return svc
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe('AppService host status stream — ANTI-FLAP invariant', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetOrIssue.mockResolvedValue({ token: 'synthetic-rpc-token' })
    mockRpcTokenManagerGetMetadata.mockReturnValue({
      expiresAtMs: null,
      scopes: [],
      hostRefs: [],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('an auth-expired stream drop and its automatic reconnects NEVER call the wake route', async () => {
    vi.useFakeTimers()
    // Simulate rpc-proxy closing the stream with auth-expired (the ~300s RPC
    // token TTL) — the stream then resolves, which appService treats as a
    // disconnect and schedules an automatic reconnect.
    mockOpenHostStatusStream.mockImplementation(
      async (
        _token: string,
        _hostRef: string,
        onSse: (frame: { event: string; data: unknown }) => void
      ) => {
        onSse({ event: 'auth-expired', data: { message: 'RPC token expired' } })
      }
    )
    const svc = makeService()
    const events: unknown[] = []

    svc.startHostStatusStream('stream-1', 7, 'chatllm', ['chatllm'], event => {
      events.push(event)
    })

    // Flush the initial connect, then cross several backoff windows so the
    // stream reconnects automatically at least twice.
    await vi.advanceTimersByTimeAsync(0)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mockOpenHostStatusStream.mock.calls.length).toBeGreaterThanOrEqual(2)

    // THE INVARIANT: the stream lifecycle (including token-expiry reconnects)
    // never wakes a suspended host. If someone wires the wake into the stream
    // connect path, this fails.
    expect(mockWakeHost).not.toHaveBeenCalled()

    // And every token issued by the stream path carries ONLY the status
    // scope — never the message scopes the wake route uses.
    expect(mockGetOrIssue.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of mockGetOrIssue.mock.calls) {
      expect(call[1]).toEqual(['host:status:read'])
    }

    svc.stopHostStatusStream('stream-1')
  })

  it('a cycle that opens and ends in auth-expired without a status backs off', async () => {
    vi.useFakeTimers()
    // rpc-proxy writes `open` before its first Host poll; under a persistent
    // Host refusal the stream ends in auth-expired without any status.
    mockOpenHostStatusStream.mockImplementation(
      async (
        _token: string,
        _hostRef: string,
        onSse: (frame: { event: string; data: unknown }) => void
      ) => {
        onSse({ event: 'open', data: { hostRef: 'chatllm' } })
        onSse({ event: 'auth-expired', data: { message: 'RPC token expired' } })
      }
    )
    const svc = makeService()

    svc.startHostStatusStream('stream-1', 7, 'chatllm', ['chatllm'], () => {})

    // Counts are calls to mockOpenHostStatusStream (connects), not `open` events.
    await vi.advanceTimersByTimeAsync(0)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(2)
    // The second wait is 2000 ms because `open` no longer resets the backoff.
    await vi.advanceTimersByTimeAsync(1999)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(3)

    svc.stopHostStatusStream('stream-1')
  })

  // Preservation pin, not a fix proof: it passes with and without the z2-F3
  // change, and turns red if the reset in the `status` branch is removed too.
  it('a cycle that delivered a status reconnects after 1 s', async () => {
    vi.useFakeTimers()
    mockOpenHostStatusStream.mockImplementation(
      async (
        _token: string,
        _hostRef: string,
        onSse: (frame: { event: string; data: unknown }) => void
      ) => {
        onSse({ event: 'open', data: { hostRef: 'chatllm' } })
        onSse({ event: 'status', data: { hostRef: 'chatllm', state: 'active' } })
        onSse({ event: 'auth-expired', data: { message: 'RPC token expired' } })
      }
    )
    const svc = makeService()
    const events: Array<{ type: string }> = []

    svc.startHostStatusStream('stream-1', 7, 'chatllm', ['chatllm'], event => {
      events.push(event)
    })

    // Counts are calls to mockOpenHostStatusStream (connects).
    await vi.advanceTimersByTimeAsync(0)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(1)
    expect(events.some(event => event.type === 'status')).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(4)

    svc.stopHostStatusStream('stream-1')
  })

  it('auth-expired drops the cached RPC token before the reconnect asks for one; a plain disconnect keeps it', async () => {
    vi.useFakeTimers()
    // Later connects deliver a status and then end without auth-expired: a
    // plain disconnect.
    mockOpenHostStatusStream.mockImplementation(
      async (
        _token: string,
        _hostRef: string,
        onSse: (frame: { event: string; data: unknown }) => void
      ) => {
        onSse({ event: 'open', data: { hostRef: 'chatllm' } })
        onSse({ event: 'status', data: { hostRef: 'chatllm', state: 'active' } })
      }
    )
    // The first connect ends in auth-expired.
    mockOpenHostStatusStream.mockImplementationOnce(
      async (
        _token: string,
        _hostRef: string,
        onSse: (frame: { event: string; data: unknown }) => void
      ) => {
        onSse({ event: 'open', data: { hostRef: 'chatllm' } })
        onSse({ event: 'status', data: { hostRef: 'chatllm', state: 'active' } })
        onSse({ event: 'auth-expired', data: { message: 'RPC token expired' } })
      }
    )
    const svc = makeService()
    const events: Array<{ type: string; message?: string }> = []

    svc.startHostStatusStream('stream-1', 7, 'chatllm', ['chatllm'], event => {
      events.push(event)
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(1)
    expect(mockRpcTokenManagerClear).toHaveBeenCalledTimes(1)
    expect(events).toContainEqual({ type: 'error', message: 'RPC token expired' })

    // The reconnect requests its token after the clear, so it cannot reuse
    // the token rpc-proxy refused.
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(2)
    expect(mockGetOrIssue).toHaveBeenCalledTimes(2)
    expect(mockRpcTokenManagerClear.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetOrIssue.mock.invocationCallOrder[1]
    )

    // Witness: the second cycle ended and a third connect ran, yet the plain
    // disconnect left the cached token alone.
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockOpenHostStatusStream).toHaveBeenCalledTimes(3)
    expect(events).toContainEqual({ type: 'error', message: 'Status stream disconnected' })
    expect(mockRpcTokenManagerClear).toHaveBeenCalledTimes(1)

    svc.stopHostStatusStream('stream-1')
  })
})
