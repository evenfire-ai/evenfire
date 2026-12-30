import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { externalRestPublicErrorHandler } from '../src/app.js'
import { ControlApiError } from '../src/controlApiClient.js'
import { createAccessRouter } from '../src/routes/access.js'

const mocks = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  controlApiRequest: vi.fn(),
}))

vi.mock('../src/authToken.js', () => ({ verifyToken: mocks.verifyToken }))
vi.mock('../src/controlApiClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/controlApiClient.js')>()
  return { ...actual, controlApiRequest: mocks.controlApiRequest }
})

function app() {
  const value = express()
  value.use(express.json())
  value.use(createAccessRouter())
  value.use(externalRestPublicErrorHandler)
  return value
}

const CATALOG = '/me/access/catalog'

describe('the access catalog', () => {
  const read = (path: string) => request(app()).get(path).set('authorization', 'Bearer session')

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.verifyToken.mockReturnValue({ userId: 'user-1', teamId: 'team-1', role: 'admin' })
    mocks.controlApiRequest.mockResolvedValue({ teams: [], sections: {} })
  })

  it.each([
    ['every section', '', undefined],
    ['one', '?sections=apps', 'apps'],
    ['several, and nothing else of the query', '?sections=apps,hosts&teamId=team-2', 'apps,hosts'],
  ])('asks Control API for %s', async (_label, query, sections) => {
    const response = await read(`${CATALOG}${query}`)
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(mocks.controlApiRequest.mock.calls).toEqual([
      ['GET', '/external/access/catalog', { query: { sections }, userSessionToken: 'session' }],
    ])
  })

  it.each([
    ['empty', 'sections='],
    ['without a value', 'sections'],
    ['repeated', 'sections=apps&sections=hosts'],
    ['a list', 'sections[]=apps'],
    ['an object', 'sections[apps]=apps'],
    ['with an empty name', 'sections=apps,'],
    ['with a repeated name', 'sections=apps,apps'],
    ['with an unknown name', 'sections=apps,agents'],
    ['with a name in another case', 'sections=Apps'],
    ['with a padded name', 'sections=apps,%20hosts'],
  ])('refuses sections %s without calling Control API', async (_label, query) => {
    const response = await read(`${CATALOG}?${query}`)
    expect({ status: response.status, body: response.body }).toEqual({
      status: 400,
      body: { error: 'invalid_sections' },
    })
    expect(response.headers['cache-control']).toBe('no-store')
    expect(mocks.controlApiRequest).not.toHaveBeenCalled()
  })

  it('answers the text 429 of the limiter of Control API as a 429', async () => {
    const client = await vi.importActual<typeof import('../src/controlApiClient.js')>(
      '../src/controlApiClient.js'
    )
    mocks.controlApiRequest.mockImplementation(client.controlApiRequest)
    vi.stubGlobal('fetch', async () => {
      return new Response('Too many requests', { status: 429, headers: { 'retry-after': '7' } })
    })
    try {
      const response = await read(CATALOG)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 429,
        body: { error: 'rate_limited', retryAfterSeconds: 7 },
      })
      expect(response.headers['retry-after']).toBe('7')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('refuses a request without a valid session before reading its sections', async () => {
    mocks.verifyToken.mockReturnValue(null)
    expect((await read(`${CATALOG}?sections=`)).status).toBe(401)
    expect(mocks.controlApiRequest).not.toHaveBeenCalled()
  })
})

describe('public access-contract forwarding', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.verifyToken.mockReturnValue({
      userId: 'user-1',
      email: 'user@example.test',
      teamId: null,
      role: 'member',
      exp: 2_000_000_000,
    })
  })

  it('forwards capabilities with the same user session', async () => {
    mocks.controlApiRequest.mockResolvedValueOnce({ actionContextV2: false })
    await request(app())
      .get('/me/access/capabilities')
      .set('authorization', 'Bearer session-token')
      .expect(200, { actionContextV2: false })
    expect(mocks.controlApiRequest).toHaveBeenCalledTimes(1)
    expect(mocks.controlApiRequest).toHaveBeenLastCalledWith(
      'GET',
      '/external/access/capabilities',
      { userSessionToken: 'session-token' }
    )
  })

  it('serves capabilities without an edge rate limit', async () => {
    const server = app()
    mocks.controlApiRequest.mockResolvedValue({ actionContextV2: false })
    for (let index = 0; index < 11; index += 1) {
      await request(server)
        .get('/me/access/capabilities')
        .set('authorization', 'Bearer session-token')
        .expect(200)
    }
    expect(mocks.controlApiRequest).toHaveBeenCalledTimes(11)
  })

  it('rejects a request without a valid session before forwarding', async () => {
    mocks.verifyToken.mockReturnValue(null)
    const response = await request(app())
      .get('/me/access/capabilities')
      .set('authorization', 'Bearer invalid-session')
    expect(mocks.verifyToken).toHaveBeenCalled()
    expect(response.status).toBe(401)
    expect(mocks.controlApiRequest).not.toHaveBeenCalled()
  })

  // M-10: Control API errors reach the edge's public error handler through
  // next(error), which relays Control API's own status and body.
  it('forwards a Control API error status and body unchanged', async () => {
    const body = {
      error: {
        code: 'authority_unavailable',
        message: 'Access capability state is temporarily unavailable.',
        correlationId: 'safe-id',
        retryable: true,
      },
    }
    mocks.controlApiRequest.mockRejectedValue(new ControlApiError('upstream', 503, body))

    const response = await request(app())
      .get('/me/access/capabilities')
      .set('authorization', 'Bearer session-token')

    expect(mocks.controlApiRequest).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(503)
    expect(response.body).toEqual(body)
  })
})
