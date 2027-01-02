import { beforeEach, describe, expect, it, vi } from 'vitest'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
// ── import after mocks are set up ─────────────────────────────────────────────

import { AppService } from '../appService.js'
import { ApiError } from '../httpClient.js'

// ── mock dependencies before AppService is imported ──────────────────────────

vi.mock('../config.js', () => ({
  getActiveRuntimeConfigOptionId: () => null,
  getActiveEnvKey: () => 'test-env',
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
const mockRpcTokenManagerGetMetadata = vi.fn().mockReturnValue({
  expiresAtMs: null,
  scopes: [],
  hostRefs: [],
})

vi.mock('../rpcTokenManager.js', () => ({
  RpcTokenManager: class {
    getOrIssue = mockGetOrIssue
    clear = mockRpcTokenManagerClear
    getMetadata = mockRpcTokenManagerGetMetadata
  },
}))

const mockInvokeHostMessage = vi.fn()
const mockLoadSessionMessages = vi.fn()
const mockHealth = vi.fn().mockResolvedValue({ status: 'ok' })

vi.mock('../rpcProxyClient.js', () => ({
  RpcProxyClient: class {
    health = mockHealth
    invokeHostMessage = mockInvokeHostMessage
    loadSessionMessages = mockLoadSessionMessages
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

/**
 * The rejection the REAL RpcProxyClient.loadSessionMessages produces for one
 * canned rpc-proxy answer (the module is mocked above for AppService).
 */
async function rpcProxyRejection(status: number, body: unknown): Promise<ApiError> {
  const { RpcProxyClient: RealRpcProxyClient } =
    await vi.importActual<typeof import('../rpcProxyClient.js')>('../rpcProxyClient.js')
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
  try {
    await new RealRpcProxyClient(() => 'http://proxy').loadSessionMessages(
      'synthetic-rpc-token',
      'myhost',
      'myhost',
      'chat-1'
    )
  } catch (error) {
    if (error instanceof ApiError) return error
    throw error
  } finally {
    globalThis.fetch = originalFetch
  }
  throw new Error(`the client resolved for HTTP ${status}; expected a rejection`)
}

// rpc-proxy's own waking answer (respondHostWaking in wakeAndHold.ts).
const wakingApiError = () =>
  rpcProxyRejection(503, {
    code: 'host_waking',
    hostRef: 'myhost',
    retryAfterMs: 2000,
    message: 'Host is waking up',
    lastKnownState: 'suspended',
  })

// mcp-host's drain fence body (server.ts), as a 503.
const drainingApiError = () => rpcProxyRejection(503, { code: 'host_draining' })

// ── tests ─────────────────────────────────────────────────────────────────────

describe('AppService.invokeHostMessage host-availability plumbing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetOrIssue.mockResolvedValue({ token: 'synthetic-rpc-token' })
  })

  it('maps a structured host_waking 503 to a stable error carrying the code token', async () => {
    const svc = makeService()
    mockInvokeHostMessage.mockRejectedValue(await wakingApiError())

    await expect(svc.invokeHostMessage('myhost', { content: 'hi' })).rejects.toThrow(
      /^host_waking: agent host "myhost" is waking up/
    )
    // The waking retryable must never be treated as a token-refresh case.
    expect(mockRpcTokenManagerClear).not.toHaveBeenCalled()
    expect(mockInvokeHostMessage).toHaveBeenCalledTimes(1)
  })

  it('maps a structured host_draining 503 to a stable error carrying the code token', async () => {
    const svc = makeService()
    mockInvokeHostMessage.mockRejectedValue(await drainingApiError())

    await expect(svc.invokeHostMessage('myhost', { content: 'hi' })).rejects.toThrow(
      /^host_draining: agent host "myhost" is draining/
    )
  })

  it('maps host_waking thrown on the post-refresh retry as well', async () => {
    const svc = makeService()
    mockInvokeHostMessage
      .mockRejectedValueOnce(new ApiError('401 Unauthorized: bad token', 401, ''))
      .mockRejectedValueOnce(await wakingApiError())

    await expect(svc.invokeHostMessage('myhost', { content: 'hi' })).rejects.toThrow(
      /^host_waking:/
    )
    expect(mockRpcTokenManagerClear).toHaveBeenCalledTimes(1)
    expect(mockInvokeHostMessage).toHaveBeenCalledTimes(2)
    expect(mockGetOrIssue).toHaveBeenNthCalledWith(
      1,
      testSessionToken('synthetic-session-token', { userId: '1' }),
      ['host:message:invoke', 'host:task:read', 'host:wake:write'],
      ['myhost']
    )
    expect(mockGetOrIssue).toHaveBeenNthCalledWith(
      2,
      testSessionToken('synthetic-session-token', { userId: '1' }),
      ['host:message:invoke', 'host:task:read', 'host:wake:write'],
      ['myhost']
    )
  })

  it('leaves a plain 503 without an availability code untouched', async () => {
    const svc = makeService()
    const plain = new ApiError('503 Service Unavailable: overloaded', 503, '{"error":"busy"}')
    mockInvokeHostMessage.mockRejectedValue(plain)

    await expect(svc.invokeHostMessage('myhost', { content: 'hi' })).rejects.toBe(plain)
  })

  it('surfaces Host-message admission 429 without token remint or resend', async () => {
    const svc = makeService()
    const limited = new ApiError(
      '429 Too Many Requests',
      429,
      '{"error":"Too Many Requests","retryAfterSeconds":19}',
      '19'
    )
    mockInvokeHostMessage.mockRejectedValue(limited)
    await expect(svc.invokeHostMessage('myhost', { content: 'hi' })).rejects.toBe(limited)
    expect(mockInvokeHostMessage).toHaveBeenCalledTimes(1)
    expect(mockRpcTokenManagerClear).not.toHaveBeenCalled()
    expect(mockGetOrIssue).toHaveBeenCalledTimes(1)
  })

  it('forwards an optional piggybacked model through the field allow-list (R2 Option A)', async () => {
    const svc = makeService()
    mockInvokeHostMessage.mockResolvedValue({ taskId: 't1', status: 'pending' })

    await svc.invokeHostMessage('myhost', { content: 'hi', model: 'claude-opus-4-8' })

    // The contextualRequest is a field allow-list; `model` must be threaded
    // through explicitly so the runtime can validate+persist the session model.
    expect(mockInvokeHostMessage).toHaveBeenCalledWith(
      'synthetic-rpc-token',
      'myhost',
      expect.objectContaining({ content: 'hi', model: 'claude-opus-4-8' }),
      { idempotencyKey: expect.any(String) }
    )
  })

  it('omits model when no selection is piggybacked (additive/optional)', async () => {
    const svc = makeService()
    mockInvokeHostMessage.mockResolvedValue({ taskId: 't2', status: 'pending' })

    await svc.invokeHostMessage('myhost', { content: 'hi' })

    const forwarded = mockInvokeHostMessage.mock.calls[0]?.[2] as Record<string, unknown>
    expect('model' in forwarded).toBe(false)
  })
})

// The renderer's wake-aware reconcile keys its waking branch off this text:
// rpc-proxy answers the transcript read with the same 503 after its wake hold.
describe('AppService.loadSessionMessages host-availability plumbing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetOrIssue.mockResolvedValue({ token: 'synthetic-rpc-token' })
  })

  it('maps a structured host_waking 503 to the stable waking error', async () => {
    const svc = makeService()
    mockLoadSessionMessages.mockRejectedValue(await wakingApiError())

    await expect(svc.loadSessionMessages('myhost', 'myhost', 'chat-1')).rejects.toThrow(
      /^host_waking: agent host "myhost" is waking up/
    )
    expect(mockRpcTokenManagerClear).not.toHaveBeenCalled()
    expect(mockLoadSessionMessages).toHaveBeenCalledTimes(1)
  })

  it('maps a structured host_draining 503 to the stable draining error', async () => {
    const svc = makeService()
    mockLoadSessionMessages.mockRejectedValue(await drainingApiError())

    await expect(svc.loadSessionMessages('myhost', 'myhost', 'chat-1')).rejects.toThrow(
      /^host_draining: agent host "myhost" is draining/
    )
  })

  it('maps host_waking thrown on the post-refresh retry as well', async () => {
    const svc = makeService()
    mockLoadSessionMessages
      .mockRejectedValueOnce(new ApiError('401 Unauthorized: bad token', 401, ''))
      .mockRejectedValueOnce(await wakingApiError())

    await expect(svc.loadSessionMessages('myhost', 'myhost', 'chat-1')).rejects.toThrow(
      /^host_waking:/
    )
    expect(mockRpcTokenManagerClear).toHaveBeenCalledTimes(1)
    expect(mockLoadSessionMessages).toHaveBeenCalledTimes(2)
  })

  it('keeps any other 503 as the raw status error', async () => {
    const svc = makeService()
    const raw = new ApiError('503 Service Unavailable: upstream', 503, '{"error":"upstream"}')
    mockLoadSessionMessages.mockRejectedValue(raw)

    await expect(svc.loadSessionMessages('myhost', 'myhost', 'chat-1')).rejects.toBe(raw)
  })
})
