import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { workflowAccessQueryResult, workflowMemberState } from './fixtures/workflowAccessModel.js'
import { MockGateway } from './mockGateway.js'

const mockPoolQuery = vi.fn()
const rateLimiter = vi.hoisted(() => ({ checkAndIncrement: vi.fn() }))
vi.mock('../src/db.js', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
  },
}))
vi.mock('../src/services/rateLimiterService.js', () => rateLimiter)

const USER_ID = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
const RPC_PROXY_TOKEN = 'dev-rpc-proxy-token'
const URL = '/api/v1/internal/sandbox-ui/oauth/grant'

function authed() {
  const gateway = new MockGateway()
  void gateway.createResource(
    'workflowrecipes',
    {
      metadata: { name: 'crm' },
      spec: {
        oauthClients: [
          {
            id: 'salesforce-prod',
            provider: 'salesforce',
            clientIdRef: { name: 'salesforce-prod', key: 'client-id' },
            clientSecretRef: { name: 'salesforce-prod', key: 'client-secret' },
          },
          {
            id: 'never-connected',
            provider: 'salesforce',
            clientIdRef: { name: 'never-connected', key: 'client-id' },
            clientSecretRef: { name: 'never-connected', key: 'client-secret' },
          },
        ],
      },
    },
    config.sandboxNamespace
  )
  const app = createApp(gateway as never)
  return request(app)
    .delete(URL)
    .set('Authorization', `Bearer ${RPC_PROXY_TOKEN}`)
    .set('x-service-token', 'rpc-proxy')
}

describe('DELETE /api/v1/internal/sandbox-ui/oauth/grant (spec §9.9 disconnect)', () => {
  beforeEach(() => {
    mockPoolQuery.mockReset()
    const state = workflowMemberState(USER_ID, {
      direct: [{ namespace: config.sandboxNamespace, name: 'crm' }],
    })
    mockPoolQuery.mockImplementation(async (sql: string, values: unknown) =>
      sql.startsWith('DELETE FROM oauth_grants')
        ? { rows: [], rowCount: 0 }
        : workflowAccessQueryResult(state, values)
    )
    rateLimiter.checkAndIncrement.mockReset()
    rateLimiter.checkAndIncrement.mockResolvedValue({
      allowed: true,
      backendAvailable: true,
      count: 1,
      remaining: 9,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
    })
  })

  it('returns 401 when service-token auth is missing', async () => {
    const app = createApp(new MockGateway() as never)
    await request(app).delete(URL).expect(401)
  })

  it('returns 401 when called by an unauthorized internal service', async () => {
    const app = createApp(new MockGateway() as never)
    await request(app)
      .delete(URL)
      .set('Authorization', `Bearer dev-external-rest-api-token`)
      .set('x-service-token', 'external-rest-api')
      .send({
        recipeNs: config.sandboxNamespace,
        recipeName: 'r1',
        oauthClientId: 'sf',
        userId: 'u-1',
      })
      .expect(401)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it.each([
    [{ recipeName: 'r1', oauthClientId: 'sf', userId: 'u' }, 'recipeNs missing'],
    [{ recipeNs: 'sandbox-recipes', oauthClientId: 'sf', userId: 'u' }, 'recipeName missing'],
    [{ recipeNs: 'sandbox-recipes', recipeName: 'r1', userId: 'u' }, 'oauthClientId missing'],
    [{ recipeNs: 'sandbox-recipes', recipeName: 'r1', oauthClientId: 'sf' }, 'userId missing'],
  ])('returns 400 when %o (%s)', async body => {
    await authed().send(body).expect(400)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('returns 400 when recipeNs is not the configured sandbox namespace', async () => {
    const res = await authed()
      .send({
        recipeNs: 'attacker-ns',
        recipeName: 'r1',
        oauthClientId: 'sf',
        userId: 'u-1',
      })
      .expect(400)
    expect(res.body.error).toBe('invalid_recipe_namespace')
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('returns 204 and deletes the grant on the happy path', async () => {
    await authed()
      .send({
        recipeNs: config.sandboxNamespace,
        recipeName: 'crm',
        oauthClientId: 'salesforce-prod',
        userId: USER_ID,
      })
      .expect(204)

    // The access of the user, then the grant.
    expect(mockPoolQuery).toHaveBeenCalledTimes(2)
    const [sql, params] = mockPoolQuery.mock.calls[1] as [string, unknown[]]
    expect(sql).toContain('DELETE FROM oauth_grants')
    // owner_kind leads the param list (recipe domain).
    expect(params[0]).toBe('recipe')
    expect(params[1]).toBe(config.sandboxNamespace)
    expect(params[2]).toBe('crm')
    expect(params[3]).toBe(USER_ID)
    expect(params[4]).toBe('salesforce-prod')
  })

  it('is idempotent — 204 even when no grant exists', async () => {
    // pg returns rowCount=0 when nothing matched. The route does not surface
    // that — it returns 204 unconditionally so a malicious caller cannot
    // probe whether a (recipe, client) pair was ever connected.
    await authed()
      .send({
        recipeNs: config.sandboxNamespace,
        recipeName: 'crm',
        oauthClientId: 'never-connected',
        userId: USER_ID,
      })
      .expect(204)
  })
})
