import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import request from 'supertest'
import { createApp } from '../src/app.js'

// The control-api answers are built by the contract package's own producers
// (the same code control-api answers with), not written by hand. This edge
// relays JSON without the package, so the tests load it from the workspace.
const contract = createRequire(import.meta.url)(
  '../../packages/session-catalog-contract/index.cjs'
) as typeof import('../../packages/session-catalog-contract/index.js')

const mocks = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  controlApiFetch: vi.fn(),
}))

vi.mock('../src/authToken.js', () => ({ verifyToken: mocks.verifyToken }))

const USER_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_USER_ID = '33333333-3333-4333-8333-333333333333'
const TEAM_ID = '22222222-2222-4222-8222-222222222222'

const claims = {
  userId: USER_ID,
  email: 'user@example.test',
  teamId: TEAM_ID,
  role: 'member' as const,
  exp: 2_000_000_000,
}

type RateLimitedRecord = {
  status: number
  body: {
    contentType: string
    retryAfter: string
    text: string
    rateLimitHeaders: Record<string, string>
  }
}
/** What the recorded quota headers' reset sentinel stands for in these tests. */
const RESET_EPOCH_SECONDS = '1700000060'
const RATE_LIMITED_RECORDS = JSON.parse(
  readFileSync(
    new URL(
      '../../control-api/test/fixtures/session-catalog/control-api.rate-limited.json',
      import.meta.url
    ),
    'utf8'
  )
) as Record<string, RateLimitedRecord>
// control-api's real 409 for a DELETE at the user's hidden-session cap.
const HIDDEN_LIMIT_RECORD = JSON.parse(
  readFileSync(
    new URL(
      '../../control-api/test/fixtures/session-catalog/control-api.hidden-limit.json',
      import.meta.url
    ),
    'utf8'
  )
)['DELETE /external/users/:userId/sessions/:agent/:chatId hidden-limit'] as {
  status: number
  body: { contentType: string; text: string }
}
const EDGE_LIMITED = 'GET /external/users/:userId/sessions rate-limited'
const USER_LIMITED = 'POST /external/users/:userId/sessions/hidden user-rate-limited'

/**
 * A recorded 429 with its Retry-After sentinel replaced, in the header and in
 * the body where the limiter wrote it, or the header dropped.
 */
function recordedRateLimited(retryAfter: string | null, name = EDGE_LIMITED) {
  const { status, body } = RATE_LIMITED_RECORDS[name]!
  // The quota headers' reset sentinel is relative in the `ratelimit` fields
  // (the Retry-After) and an epoch in `x-ratelimit-reset`.
  const quota = Object.fromEntries(
    Object.entries(body.rateLimitHeaders).map(([header, value]) => [
      header,
      value.replaceAll(
        'FIXTURE_RESET',
        header === 'x-ratelimit-reset' ? RESET_EPOCH_SECONDS : (retryAfter ?? '60')
      ),
    ])
  )
  return new Response(body.text.replaceAll(body.retryAfter, retryAfter ?? '60'), {
    status,
    headers: {
      'content-type': body.contentType,
      ...quota,
      ...(retryAfter === null ? {} : { 'retry-after': retryAfter }),
    },
  })
}

function controlApiAnswer(status: number, body?: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
  })
}

function call(index = 0): { url: URL; init: RequestInit } {
  const [url, init] = mocks.controlApiFetch.mock.calls[index] as [string, RequestInit]
  return { url: new URL(url), init }
}

function page() {
  return contract.buildSessionCatalogPage(
    [
      {
        hostRef: 'agent-a',
        chatId: 'chat-1',
        title: 'Plan',
        lastActivityAt: 1_700_000_000_123,
        turnCount: 2,
        messageCount: 4,
        state: 'awaiting_approval',
        activeTaskId: null,
        pendingApproval: true,
        pendingConnect: { mcpServerName: 'github', requestId: 'req-1' },
      },
      {
        hostRef: 'agent-a',
        chatId: 'chat-2',
        title: null,
        lastActivityAt: 1_700_000_000_000,
        turnCount: 1,
        messageCount: 1,
        state: null,
        activeTaskId: null,
        pendingApproval: true,
      },
    ],
    { userId: USER_ID, teamId: TEAM_ID, agent: null, limit: 1 }
  )
}

describe('GET/DELETE/POST /me/sessions (C9 pass-through)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.verifyToken.mockReturnValue(claims)
    vi.stubGlobal('fetch', mocks.controlApiFetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('401 without a session token, without calling control-api', async () => {
    mocks.verifyToken.mockReturnValue(null)
    await request(createApp()).get('/api/v1/me/sessions').expect(401)
    await request(createApp()).post('/api/v1/me/sessions/hidden').send({ items: [] }).expect(401)
    await request(createApp()).delete('/api/v1/me/sessions/agent-a/chat-1').expect(401)
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  it('lists with the session user and forwards only agent, limit and cursor', async () => {
    const body = page()
    expect(body.nextCursor).toBeDefined()
    mocks.controlApiFetch.mockResolvedValue(controlApiAnswer(200, body))

    const res = await request(createApp())
      .get('/api/v1/me/sessions')
      .query({ agent: 'agent-a', limit: '1', cursor: body.nextCursor!, userId: OTHER_USER_ID })
      .set('authorization', 'Bearer session-test-token')
      .expect(200)

    expect(res.body).toEqual(body)
    expect(res.body.items[0].pendingConnect).toEqual({
      mcpServerName: 'github',
      requestId: 'req-1',
    })
    expect(contract.parseSessionCatalogPage(res.body)).toMatchObject({ ok: true, dropped: 0 })
    const { url, init } = call()
    expect(init.method).toBe('GET')
    expect(url.pathname).toBe(`/api/v1/external/users/${USER_ID}/sessions`)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      agent: 'agent-a',
      limit: '1',
      cursor: body.nextCursor,
    })
    expect((init.headers as Record<string, string>)['x-user-session-token']).toBe(
      'session-test-token'
    )
  })

  it('relays the 400 invalid_cursor', async () => {
    mocks.controlApiFetch.mockResolvedValueOnce(controlApiAnswer(400, { error: 'invalid_cursor' }))
    const bad = await request(createApp())
      .get('/api/v1/me/sessions')
      .query({ cursor: 'stale' })
      .set('authorization', 'Bearer session-test-token')
    expect(bad.status).toBe(400)
    expect(bad.body).toEqual({ error: 'invalid_cursor' })
  })

  describe("control-api's catalog limiter 429, as control-api recorded it", () => {
    const routes = [
      ['GET /me/sessions', () => request(createApp()).get('/api/v1/me/sessions')],
      [
        'POST /me/sessions/hidden',
        () => request(createApp()).post('/api/v1/me/sessions/hidden').send({ items: [] }),
      ],
      [
        'DELETE /me/sessions/:agent/:chatId',
        () => request(createApp()).delete('/api/v1/me/sessions/agent-a/chat-1'),
      ],
    ] as const

    it.each(routes)(
      '%s relays it as 429 rate_limited with its Retry-After',
      async (_name, send) => {
        mocks.controlApiFetch.mockResolvedValue(recordedRateLimited('37'))
        const res = await send().set('authorization', 'Bearer session-test-token')
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBe('37')
        expect(res.body).toEqual({ error: 'rate_limited', retryAfterSeconds: 37 })
        expect(res.headers['ratelimit']).toBe('limit=120, remaining=0, reset=37')
        expect(res.headers['ratelimit-policy']).toBe('120;w=60')
      }
    )

    it.each(routes)(
      "%s relays the per-user limiter's JSON 429 the same way",
      async (_name, send) => {
        mocks.controlApiFetch.mockResolvedValue(recordedRateLimited('41', USER_LIMITED))
        const res = await send().set('authorization', 'Bearer session-test-token')
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBe('41')
        expect(res.body).toEqual({ error: 'rate_limited', retryAfterSeconds: 41 })
        // The per-user quota reaches the client as the global relay sent it,
        // with nothing left, as the edge's own 429 reports it.
        expect(res.headers['x-ratelimit-limit']).toBe('60')
        expect(res.headers['x-ratelimit-remaining']).toBe('0')
        expect(res.headers['x-ratelimit-reset']).toBe(RESET_EPOCH_SECONDS)
        expect(res.headers['ratelimit']).toBe('limit=60, remaining=0, reset=41')
        expect(res.headers['ratelimit-policy']).toBe('60;w=60')
      }
    )

    it.each(routes)(
      '%s waits one 60-second window without a usable Retry-After',
      async (_name, send) => {
        mocks.controlApiFetch.mockResolvedValue(recordedRateLimited(null))
        const res = await send().set('authorization', 'Bearer session-test-token')
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBe('60')
      }
    )
  })

  it('a repeated query parameter reaches control-api with every value, for it to reject', async () => {
    mocks.controlApiFetch.mockResolvedValue(
      controlApiAnswer(400, { error: 'invalid_query', field: 'agent' })
    )
    const res = await request(createApp())
      .get('/api/v1/me/sessions?agent=a&agent=b')
      .set('authorization', 'Bearer session-test-token')
    expect(res.status).toBe(400)
    expect(call().url.searchParams.getAll('agent')).toEqual(['a', 'b'])
  })

  it('an empty agent, cursor or limit reaches control-api as present, for its 400', async () => {
    mocks.controlApiFetch.mockResolvedValue(
      controlApiAnswer(400, { error: 'invalid_query', field: 'agent' })
    )
    const res = await request(createApp())
      .get('/api/v1/me/sessions?agent=&cursor=&limit=')
      .set('authorization', 'Bearer session-test-token')
    expect(res.status).toBe(400)
    const { url } = call()
    expect(url.searchParams.getAll('agent')).toEqual([''])
    expect(url.searchParams.getAll('cursor')).toEqual([''])
    expect(url.searchParams.getAll('limit')).toEqual([''])
  })

  it('a bracketed query parameter answers 400 without calling control-api', async () => {
    const res = await request(createApp())
      .get('/api/v1/me/sessions?agent[x]=a')
      .set('authorization', 'Bearer session-test-token')
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_query', field: 'agent' })
    expect(mocks.controlApiFetch).not.toHaveBeenCalled()
  })

  it('hides a batch with the session user and relays the per-item answer', async () => {
    const answer = contract.buildHideBatchResponse({
      hidden: 1,
      rejected: [{ index: 1, code: 'invalid_item' }],
    })
    mocks.controlApiFetch.mockResolvedValue(controlApiAnswer(200, answer))
    const items = [
      { agent: 'agent-a', chatId: 'chat-1' },
      { agent: 'Bad', chatId: 'x' },
    ]
    const res = await request(createApp())
      .post('/api/v1/me/sessions/hidden')
      .set('authorization', 'Bearer session-test-token')
      .send({ items, userId: OTHER_USER_ID })
      .expect(200)
    expect(res.body).toEqual(answer)
    const { url, init } = call()
    expect(init.method).toBe('POST')
    expect(url.pathname).toBe(`/api/v1/external/users/${USER_ID}/sessions/hidden`)
    expect(JSON.parse(String(init.body))).toEqual({ items })
  })

  it('relays the 400 of a batch control-api refuses', async () => {
    mocks.controlApiFetch.mockResolvedValue(
      controlApiAnswer(400, { error: 'invalid_hide_batch', reason: 'too_many_items' })
    )
    const res = await request(createApp())
      .post('/api/v1/me/sessions/hidden')
      .set('authorization', 'Bearer session-test-token')
      .send({ items: [] })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_hide_batch', reason: 'too_many_items' })
  })

  it('hides one session and answers 204', async () => {
    mocks.controlApiFetch.mockResolvedValue(controlApiAnswer(204))
    await request(createApp())
      .delete('/api/v1/me/sessions/agent-a/chat-1')
      .set('authorization', 'Bearer session-test-token')
      .expect(204)
    const { url, init } = call()
    expect(init.method).toBe('DELETE')
    expect(url.pathname).toBe(`/api/v1/external/users/${USER_ID}/sessions/agent-a/chat-1`)
  })

  it("relays control-api's 409 hidden_limit of a DELETE at the cap", async () => {
    const { status, body } = HIDDEN_LIMIT_RECORD
    mocks.controlApiFetch.mockResolvedValue(
      new Response(body.text, { status, headers: { 'content-type': body.contentType } })
    )
    const res = await request(createApp())
      .delete('/api/v1/me/sessions/agent-a/chat-1')
      .set('authorization', 'Bearer session-test-token')
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'hidden_limit' })
    expect(call().url.pathname).toBe(`/api/v1/external/users/${USER_ID}/sessions/agent-a/chat-1`)
  })
})
