import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { MockGateway } from './mockGateway.js'

// The session-token authority is the boundary: past it, the request runs the
// real app, so the answer shows which router the path reached.
vi.mock('../src/services/auth/userSessionService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/auth/userSessionService.js')>()),
  validateLegacyUserSession: vi.fn(async (_token: string, claims: { userId: string }) => ({
    status: 'valid',
    identity: { jti: 'session-catalog-mount', userId: claims.userId },
  })),
}))

vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
    backendAvailable: true,
  })),
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  return {
    ...actual,
    pool: { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }), connect: vi.fn() },
    withTransaction: vi.fn(),
  }
})

// The static token of the external-rest-api plane in the test configuration.
const EXTERNAL_REST_TOKEN = 'dev-external-rest-api-token'

describe('createApp mounts the external session catalog router', () => {
  it('a session GET /api/v1/external/users/:userId/sessions reaches the catalog query validation', async () => {
    const { createApp } = await import('../src/app.js')
    const app = createApp(new MockGateway() as never)
    const userId = randomUUID()
    const sessionToken = signExternalSessionToken({
      userId,
      email: `${userId}@fixture.test`,
      teamId: null,
      role: 'member',
      authGeneration: 1,
    })

    // An invalid limit is answered by the catalog route before any read; any
    // other router would not know the parameter.
    const res = await request(app)
      .get(`/api/v1/external/users/${userId}/sessions?limit=0`)
      .set('authorization', `Bearer ${EXTERNAL_REST_TOKEN}`)
      .set('x-service-token', 'external-rest-api')
      .set('x-user-session-token', sessionToken)

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_query', field: 'limit' })
  })
})
