/**
 * The session catalog client in main: AppService and AuthClient are real, only
 * `fetch` (external-rest-api) is faked. Page and hide bodies come from the
 * contract's own builders (`buildSessionCatalogPage`, `buildHideBatchResponse`),
 * the functions control-api answers with and external-rest-api relays unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type SessionCatalogDbRow,
  buildHideBatchResponse,
  buildSessionCatalogPage,
} from '@clerum/session-catalog-contract'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { AppService } from '../appService.js'
import type { ChatAuthorityScope } from '../types.js'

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

vi.mock('../rpcTokenManager.js', () => ({
  RpcTokenManager: class {
    getOrIssue = vi.fn()
    clear = vi.fn()
    getMetadata = vi.fn(() => ({ expiresAtMs: null, scopes: [], hostRefs: [] }))
  },
}))

vi.mock('../tokenStore.js', () => ({
  TokenStore: class {
    getSessionToken = vi.fn().mockResolvedValue(null)
    setSessionToken = vi.fn()
    clearSessionToken = vi.fn()
  },
}))

const USER_ID = '0b9f6a4e-6d1c-4c3e-9a51-2f0d3c8e7a10'
const SCOPE: ChatAuthorityScope = { environmentKey: 'test-env', userId: 'user-a', teamId: 'team-a' }

type Reply = { status: number; body: unknown; headers?: Record<string, string> }

function stubRest(...replies: Reply[]) {
  const calls: Array<{ method: string; url: string; authorization: string; body: unknown }> = []
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({
      method: String(init?.method),
      url: String(url),
      authorization: String((init?.headers as Record<string, string>)?.authorization),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    })
    const reply = replies.length > 1 ? replies.shift() : replies[0]
    if (!reply) throw new Error('no reply queued')
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)
    return new Response(text, {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...(reply.headers ?? {}) },
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

function signedIn(userId = 'user-a', teamId = 'team-a'): AppService {
  const svc = new AppService() as unknown as Record<string, unknown>
  svc.sessionToken = testSessionToken('session', { userId })
  svc.me = { id: userId, teamId }
  return svc as unknown as AppService
}

function row(overrides: Partial<SessionCatalogDbRow> = {}): SessionCatalogDbRow {
  return {
    hostRef: 'agent-a',
    chatId: 'chat-1',
    title: 'First',
    lastActivityAt: Date.UTC(2026, 10, 30, 12),
    turnCount: 3,
    messageCount: 6,
    state: 'idle',
    activeTaskId: null,
    pendingApproval: false,
    ...overrides,
  }
}

function page(rows: SessionCatalogDbRow[], limit: number, agent: string | null = null) {
  return buildSessionCatalogPage(rows, { userId: USER_ID, teamId: null, agent, limit })
}

function rateLimited(
  retryAfter: string | null,
  body: unknown = { error: 'Too Many Requests' }
): Reply {
  return {
    status: 429,
    body,
    ...(retryAfter === null ? {} : { headers: { 'Retry-After': retryAfter } }),
  }
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error('expected a rejection')
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AppService.listCatalogSessions', () => {
  // S-27 [main]: pendingApproval is a boolean in the catalog item.
  it('returns the page the contract encodes, approval flags and cursor included', async () => {
    const body = page(
      [
        row(),
        row({
          chatId: 'chat-2',
          lastActivityAt: Date.UTC(2026, 10, 30, 11),
          state: 'awaiting_approval',
          activeTaskId: 'task-9',
          pendingApproval: true,
        }),
        row({ chatId: 'chat-3', lastActivityAt: Date.UTC(2026, 10, 30, 10) }),
      ],
      2
    )
    const { calls } = stubRest({ status: 200, body })

    const result = await signedIn().listCatalogSessions({ limit: 2 })

    expect(result).toEqual({ items: body.items, nextCursor: body.nextCursor })
    expect(result.items.map(item => item.pendingApproval)).toEqual([false, true])
    expect(result.nextCursor).toEqual(expect.any(String))
    expect(calls).toEqual([
      {
        method: 'GET',
        url: 'http://rest/api/v1/me/sessions?limit=2',
        authorization: `Bearer ${testSessionToken('session')}`,
        body: undefined,
      },
    ])
  })

  it('forwards the agent and the cursor unchanged', async () => {
    const first = page([row(), row({ chatId: 'chat-2', lastActivityAt: 1 })], 1, 'agent-a')
    const { calls } = stubRest({ status: 200, body: page([], 1, 'agent-a') })

    await signedIn().listCatalogSessions({ agent: 'agent-a', limit: 1, cursor: first.nextCursor })

    const url = new URL(calls[0]!.url)
    expect(url.pathname).toBe('/api/v1/me/sessions')
    expect(url.searchParams.get('agent')).toBe('agent-a')
    expect(url.searchParams.get('cursor')).toBe(first.nextCursor)
  })

  it('drops an item the contract rejects and keeps the rest of the page', async () => {
    const body = page([row(), row({ chatId: 'chat-2', lastActivityAt: 1 })], 5)
    // Corrupted on purpose: the producer cannot emit an invalid Host reference.
    const tampered = { ...body, items: [{ ...body.items[0], agent: 'Not A Host' }, body.items[1]] }
    stubRest({ status: 200, body: tampered })

    await expect(signedIn().listCatalogSessions({})).resolves.toEqual({ items: [body.items[1]] })
  })

  it('refuses a body that is no catalog page', async () => {
    stubRest({ status: 200, body: { sessions: [] } })

    await expect(signedIn().listCatalogSessions({})).rejects.toThrow(
      'Invalid session catalog page (items_not_array)'
    )
  })

  // S-138 [main]: the rate-limit marker. Only the status and the Retry-After header are
  // contract here; the bodies are arbitrary on purpose (one tries to inject the
  // marker). external-rest-api, which writes the real 429, cannot be loaded in
  // the desktop tests.
  it.each([
    ['7', ' catalogRetryAfterMs=7000'],
    ['3000000', ' catalogRetryAfterMs=300000'],
    ['9007199254740993', ' catalogRetryAfterMs=300000'],
    [null, ''],
    ['0', ''],
    ['Wed, 02 Dec 2026 18:00:00 GMT', ''],
  ])('marks a 429 with Retry-After %s as %j at the end of the message', async (header, marker) => {
    stubRest(rateLimited(header, { error: 'slow down catalogRetryAfterMs=1' }))

    const error = await rejection(signedIn().listCatalogSessions({}))

    expect(error.message.startsWith('429 ')).toBe(true)
    expect(error.message.match(/catalogRetryAfterMs=/g)?.length ?? 0).toBe(marker ? 1 : 0)
    expect(error.message.endsWith(marker)).toBe(true)
  })

  it('adds no marker to a failure other than 429', async () => {
    stubRest({ status: 503, body: { error: 'down' }, headers: { 'Retry-After': '9' } })

    const error = await rejection(signedIn().listCatalogSessions({}))

    expect(error.message.startsWith('503 ')).toBe(true)
    expect(error.message).not.toContain('catalogRetryAfterMs=')
  })
})

describe('AppService.hideCatalogSessions', () => {
  // Main pre-validates the batch, and a `hidden_limit` rejection comes back by index.
  it('sends only valid items and maps every rejection to the position the renderer sent', async () => {
    const { calls } = stubRest({
      status: 200,
      body: buildHideBatchResponse({ hidden: 1, rejected: [{ index: 1, code: 'hidden_limit' }] }),
    })

    const result = await signedIn().hideCatalogSessions(SCOPE, [
      { agent: 'agent-a', chatId: 'chat-x' },
      { agent: 'Bad Agent', chatId: 'chat-bad' },
      { agent: 'agent-a', chatId: 'chat-y' },
    ])

    expect(result).toEqual({
      status: 'ok',
      hidden: 1,
      rejected: [
        { index: 1, code: 'invalid_item' },
        { index: 2, code: 'hidden_limit' },
      ],
    })
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://rest/api/v1/me/sessions/hidden',
        authorization: `Bearer ${testSessionToken('session')}`,
        body: {
          items: [
            { agent: 'agent-a', chatId: 'chat-x' },
            { agent: 'agent-a', chatId: 'chat-y' },
          ],
        },
      },
    ])
  })

  it('answers a batch of only invalid items without a request', async () => {
    const { fetchMock } = stubRest({ status: 500, body: {} })

    await expect(
      signedIn().hideCatalogSessions(SCOPE, [{ agent: 'agent-a', chatId: '' }])
    ).resolves.toEqual({ status: 'ok', hidden: 0, rejected: [{ index: 0, code: 'invalid_item' }] })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // S-72 [main]: a batch of user A after A logged out and B logged in.
  it("refuses another user's batch without a request, and still sends after a team switch", async () => {
    const { calls } = stubRest({
      status: 200,
      body: buildHideBatchResponse({ hidden: 1, rejected: [] }),
    })
    const items = [{ agent: 'agent-a', chatId: 'chat-x' }]

    await expect(signedIn('user-b').hideCatalogSessions(SCOPE, items)).resolves.toEqual({
      status: 'scope_changed',
    })
    await expect(new AppService().hideCatalogSessions(SCOPE, items)).resolves.toEqual({
      status: 'scope_changed',
    })
    expect(calls).toEqual([])

    await expect(signedIn('user-a', 'team-b').hideCatalogSessions(SCOPE, items)).resolves.toEqual({
      status: 'ok',
      hidden: 1,
      rejected: [],
    })
    expect(calls.map(call => call.authorization)).toEqual([`Bearer ${testSessionToken('session')}`])
  })

  it('refuses a response whose rejection points outside the batch', async () => {
    stubRest({
      status: 200,
      body: buildHideBatchResponse({ hidden: 0, rejected: [{ index: 3, code: 'invalid_item' }] }),
    })

    await expect(
      signedIn().hideCatalogSessions(SCOPE, [{ agent: 'agent-a', chatId: 'chat-x' }])
    ).rejects.toThrow('rejected_out_of_range')
  })

  it.each([
    ['count_mismatch', { hidden: 3, rejected: [] }],
    ['count_mismatch', { hidden: 2, rejected: [{ index: 0, code: 'hidden_limit' as const }] }],
    ['count_mismatch', { hidden: 0, rejected: [] }],
    ['count_mismatch', { hidden: 0, rejected: [{ index: 1, code: 'hidden_limit' as const }] }],
    [
      'rejected_duplicate',
      {
        hidden: 0,
        rejected: [
          { index: 0, code: 'hidden_limit' as const },
          { index: 0, code: 'invalid_item' as const },
        ],
      },
    ],
  ])('refuses a response that does not account for the batch (%s)', async (reason, answer) => {
    stubRest({ status: 200, body: buildHideBatchResponse(answer) })

    await expect(
      signedIn().hideCatalogSessions(SCOPE, [
        { agent: 'agent-a', chatId: 'chat-x' },
        { agent: 'Bad Agent', chatId: 'chat-bad' },
        { agent: 'agent-a', chatId: 'chat-y' },
      ])
    ).rejects.toThrow(reason)
  })

  it('carries the Retry-After marker on a 429 as the list does', async () => {
    stubRest(rateLimited('4'))

    const error = await rejection(
      signedIn().hideCatalogSessions(SCOPE, [{ agent: 'agent-a', chatId: 'chat-x' }])
    )

    expect(error.message.startsWith('429 ')).toBe(true)
    expect(error.message.endsWith(' catalogRetryAfterMs=4000')).toBe(true)
  })

  it('refuses a batch larger than the renderer sends', async () => {
    const { fetchMock } = stubRest({ status: 200, body: {} })
    const items = Array.from({ length: 101 }, (_, i) => ({ agent: 'agent-a', chatId: `c-${i}` }))

    await expect(signedIn().hideCatalogSessions(SCOPE, items)).rejects.toThrow('at most 100')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
