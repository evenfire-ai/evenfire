import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { AllowlistPublishRetry } from '../src/services/llmAllowlistPublishRetry.js'
import { makeFakeDb } from './helpers/llmCatalogSyncFakeDb.js'
import { loadStub, trimSnapshot } from './helpers/modelsDevFixtures.js'
import { MockGateway } from './mockGateway.js'

const mockPoolQuery = vi.fn()
const mockVerifyAdminToken = vi.fn()
const mockIsAdminTokenRevoked = vi.fn()
const mockFindAdminById = vi.fn()

vi.mock('../src/db.js', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
  },
  // R1-H3 fase 1: the reductor gate now runs inside a carrier transaction. Route
  // the transaction client's queries through the SAME `mockPoolQuery` so the
  // sequenced expectations are unchanged; the advisory lock / idle-timeout guards
  // are no-ops here (serialization is covered by the real-Postgres race test).
  withTransaction: (work: (db: { query: (...a: unknown[]) => unknown }) => Promise<unknown>) =>
    work({ query: (...args: unknown[]) => mockPoolQuery(...args) }),
  advisoryLockModelName: async () => {},
  advisoryLockModelNames: async () => {},
  boundCarrierTransactionIdleTimeout: async () => {},
  assertCarrierTransactionAlive: async (db: { query: (...a: unknown[]) => unknown }) => {
    await db.query('SELECT 1')
  },
}))

vi.mock('../src/utils/auth/adminAuthToken.js', () => ({
  verifyAdminToken: (...args: unknown[]) => mockVerifyAdminToken(...args),
}))

vi.mock('../src/services/adminAuthService.js', () => ({
  findAdminById: (...args: unknown[]) => mockFindAdminById(...args),
  isAdminTokenRevoked: (...args: unknown[]) => mockIsAdminTokenRevoked(...args),
}))

type SyncOptions = Parameters<
  typeof import('../src/services/llmCatalogSync.js').syncDiscoveredModels
>[0]
const mockSyncDiscoveredModels = vi.fn()
const mockGetLastCatalogSyncRun = vi.fn()

vi.mock('../src/services/llmCatalogSync.js', async importOriginal => ({
  CatalogPublishAfterCommitError: (
    await importOriginal<typeof import('../src/services/llmCatalogSync.js')>()
  ).CatalogPublishAfterCommitError,
  syncDiscoveredModels: async (opts: SyncOptions, ...rest: unknown[]) => {
    // Like the service: it writes in the transaction that it is handed.
    await opts.admin?.write(async () => {})
    return mockSyncDiscoveredModels(opts, ...rest)
  },
  getLastCatalogSyncRun: (...args: unknown[]) => mockGetLastCatalogSyncRun(...args),
}))

const ADMIN_CLAIMS = {
  sub: '00000000-0000-4000-8000-000000000001',
  typ: 'user' as const,
  role: 'admin' as const,
  jti: 'admin-jti',
  exp: Math.floor(Date.now() / 1000) + 3600,
}

const ACTIVE_ADMIN = {
  id: ADMIN_CLAIMS.sub,
  username: 'admin',
  email: 'admin@example.com',
  passwordHash: 'hash',
  sessionVersion: 0,
  role: 'admin' as const,
  status: 'active' as const,
  failedAttempts: 0,
  lockedUntil: null,
}

const MODEL_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  provider: 'claude',
  model: 'claude-haiku-4-5',
  vendor: 'Anthropic',
  display_name: null,
  context_window_tokens: 200000,
  enabled: true,
  source: 'manual',
  discovered_at: null,
  last_seen_at: null,
  stale: false,
  created_at: new Date('2026-07-01T00:00:00Z'),
  updated_at: new Date('2026-07-01T00:00:00Z'),
}

function app(gateway: MockGateway = new MockGateway('mcp-server')) {
  return createApp(gateway as never)
}

function authed(method: 'get' | 'post' | 'put' | 'delete', path: string, gateway?: MockGateway) {
  return request(app(gateway))[method](path).set('Cookie', 'control_ui_admin_session=admin-token')
}

describe('admin llm-models routes', () => {
  beforeEach(() => {
    mockPoolQuery.mockReset()
    mockPoolQuery.mockResolvedValue({ rows: [], rowCount: 0 })
    mockVerifyAdminToken.mockReset()
    mockVerifyAdminToken.mockReturnValue(ADMIN_CLAIMS)
    mockIsAdminTokenRevoked.mockReset()
    mockIsAdminTokenRevoked.mockResolvedValue(false)
    mockFindAdminById.mockReset()
    mockFindAdminById.mockResolvedValue(ACTIVE_ADMIN)
    mockSyncDiscoveredModels.mockReset()
    mockGetLastCatalogSyncRun.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('rejects unauthenticated requests with 401', async () => {
    await request(app()).get('/api/v1/admin/llm-models').expect(401)
  })

  it('POST /admin/llm-models/discovery/sync passes the gateway materializer to the sync', async () => {
    const summary = {
      source: 'vendored' as const,
      fetchedAt: '2026-07-13T00:00:00.000Z',
      ranAt: '2026-07-13T00:00:05.000Z',
      added: 3,
      updated: 5,
      staled: 1,
      enabledImageInputChanged: 0,
      materialized: false,
    }
    mockSyncDiscoveredModels.mockResolvedValueOnce(summary)
    const gateway = new MockGateway('mcp-server')
    const materialize = vi.fn(async () => {})
    gateway.setLlmAllowedModelsConfigMapMaterialize(materialize)

    const res = await authed('post', '/api/v1/admin/llm-models/discovery/sync', gateway).expect(200)
    expect(res.body).toEqual(summary)
    expect(mockSyncDiscoveredModels).toHaveBeenCalledTimes(1)

    // The route no longer decides whether to publish: it hands the sync the
    // cluster-backed materializer and the SERVICE decides (it alone knows
    // whether an enabled row's evidence changed). Assert the handed object is
    // the gateway's, by exercising it — `llmAllowedModelsConfigMap()` returns a
    // fresh wrapper each call, so identity would prove nothing.
    const passed = mockSyncDiscoveredModels.mock.calls[0]?.[0] as {
      materializer?: { materialize: () => Promise<void> }
    }
    expect(passed.materializer).toBeDefined()
    expect(materialize).not.toHaveBeenCalled()
    await passed.materializer!.materialize()
    expect(materialize).toHaveBeenCalledTimes(1)
  })

  it.each([
    [409, 409],
    [503, 500],
  ])(
    'POST /admin/llm-models/discovery/sync answers a committed run whose publish failed with %i like the publish error itself (%i)',
    async (causeStatus, expected) => {
      const { CatalogPublishAfterCommitError } = await import('../src/services/llmCatalogSync.js')
      const cause = Object.assign(new Error('publish failed'), { statusCode: causeStatus })
      mockSyncDiscoveredModels.mockRejectedValueOnce(
        new CatalogPublishAfterCommitError(cause, true)
      )
      const res = await authed(
        'post',
        '/api/v1/admin/llm-models/discovery/sync',
        new MockGateway('mcp-server')
      )
      expect(res.status).toBe(expected)
    }
  )

  it('POST /admin/llm-models/discovery/sync forwards a K8s 4xx from the post-commit publish as the apiserver status', async () => {
    // What the real sync throws when the real writer's replace is refused by
    // the apiserver: the error the route receives, not a hand-built one.
    const statusMessage = 'configmaps "clerum-llm-allowed-models" is forbidden'
    const headerSecret = 'audit-id-5e1f-secret'
    const actual = await vi.importActual<typeof import('../src/services/llmCatalogSync.js')>(
      '../src/services/llmCatalogSync.js'
    )
    const db = makeFakeDb()
    db.cluster.failNextWrites(
      3,
      new ApiException(
        403,
        'Forbidden',
        JSON.stringify({ kind: 'Status', status: 'Failure', message: statusMessage, code: 403 }),
        { 'audit-id': headerSecret }
      )
    )
    const retry = new AllowlistPublishRetry()
    const thrown = await actual
      .syncDiscoveredModels(
        {
          materializer: db.materializer,
          publishRetry: retry,
          loadCatalog: loadStub(trimSnapshot({ anthropic: 1 }), 'live'),
          minPlausibleLiveTotal: 1,
        },
        db.connector
      )
      .catch(err => err)
    retry.stop()
    expect(thrown).toBeInstanceOf(actual.CatalogPublishAfterCommitError)
    mockSyncDiscoveredModels.mockRejectedValueOnce(thrown)

    const res = await authed(
      'post',
      '/api/v1/admin/llm-models/discovery/sync',
      new MockGateway('mcp-server')
    )
    expect(res.status).toBe(403)
    expect(res.body.error).toBe(statusMessage)
    expect(JSON.stringify(res.body)).not.toContain(headerSecret)
  })

  it('POST /admin/llm-models/discovery/sync requires admin auth (401 unauthenticated)', async () => {
    await request(app()).post('/api/v1/admin/llm-models/discovery/sync').expect(401)
    expect(mockSyncDiscoveredModels).not.toHaveBeenCalled()
  })

  it('GET /admin/llm-models/discovery/status returns the last run summary', async () => {
    const lastRun = {
      id: 'run-1',
      ranAt: '2026-07-13T00:00:00.000Z',
      source: 'live' as const,
      added: 2,
      updated: 0,
      staled: 0,
    }
    mockGetLastCatalogSyncRun.mockResolvedValueOnce(lastRun)
    const res = await authed('get', '/api/v1/admin/llm-models/discovery/status').expect(200)
    expect(res.body.lastRun).toEqual(lastRun)
  })

  it('GET /admin/llm-models/discovery/status returns null lastRun when none has run', async () => {
    mockGetLastCatalogSyncRun.mockResolvedValueOnce(null)
    const res = await authed('get', '/api/v1/admin/llm-models/discovery/status').expect(200)
    expect(res.body.lastRun).toBeNull()
  })

  it('GET /admin/llm-models returns rows (including disabled for pickers)', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        MODEL_ROW,
        {
          ...MODEL_ROW,
          id: '2',
          enabled: false,
          source: 'discovery',
          discovered_at: new Date('2026-07-10T00:00:00Z'),
          last_seen_at: new Date('2026-07-11T00:00:00Z'),
          stale: true,
        },
      ],
      rowCount: 2,
    })
    const res = await authed('get', '/api/v1/admin/llm-models').expect(200)
    expect(res.body.rows).toHaveLength(2)
    expect(res.body.rows[0]).toMatchObject({
      provider: 'claude',
      model: 'claude-haiku-4-5',
      vendor: 'Anthropic',
      context_window_tokens: 200000,
      enabled: true,
      // F1 catalog lifecycle fields surface read-only on the admin table.
      source: 'manual',
      discovered_at: null,
      last_seen_at: null,
      stale: false,
    })
    expect(res.body.rows[1]).toMatchObject({
      enabled: false,
      source: 'discovery',
      discovered_at: '2026-07-10T00:00:00.000Z',
      last_seen_at: '2026-07-11T00:00:00.000Z',
      stale: true,
    })
  })

  it('GET /admin/llm-models/:id returns 404 for a non-UUID id without hitting the DB', async () => {
    await authed('get', '/api/v1/admin/llm-models/not-a-uuid').expect(404)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('POST /admin/llm-models creates a model and materializes the ConfigMap', async () => {
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [MODEL_ROW], rowCount: 1 }) // INSERT ... RETURNING
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // audit
    const res = await authed('post', '/api/v1/admin/llm-models')
      .send({ provider: 'claude', model: 'claude-haiku-4-5', vendor: 'Anthropic' })
      .expect(201)
    expect(res.body.provider).toBe('claude')
    // insert + audit
    expect(mockPoolQuery.mock.calls.length).toBeGreaterThanOrEqual(2)
    const auditCall = mockPoolQuery.mock.calls.find(c =>
      /llm_allowed_models_audit/.test(String(c[0]))
    )
    expect(auditCall).toBeDefined()
    expect((auditCall![1] as unknown[])[1]).toBe('create')
  })

  it('POST /admin/llm-models rejects an empty provider with 400', async () => {
    await authed('post', '/api/v1/admin/llm-models').send({ model: 'x' }).expect(400)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('POST /admin/llm-models accepts curated evidence and stores it (#654)', async () => {
    const capability = {
      state: 'supported',
      evidence: {
        source: 'curated',
        reference: 'https://docs.z.ai/guides/vlm/glm-5.3-flash',
        checkedAt: '2026-09-16T00:00:00.000Z',
      },
    }
    mockPoolQuery
      .mockResolvedValueOnce({
        rows: [{ ...MODEL_ROW, provider: 'zai', model: 'glm-5.3-flash', image_input: capability }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // audit
    const res = await authed('post', '/api/v1/admin/llm-models')
      .send({ provider: 'zai', model: 'glm-5.3-flash', image_input: capability })
      .expect(201)
    expect(res.body.image_input).toEqual(capability)
    const insert = mockPoolQuery.mock.calls[0]
    expect(String(insert[0])).toMatch(/image_input/)
    expect((insert[1] as unknown[])[5]).toBe(JSON.stringify(capability))
  })

  it('POST /admin/llm-models rejects a known claim without evidence with 400 (#654)', async () => {
    const res = await authed('post', '/api/v1/admin/llm-models')
      .send({ provider: 'zai', model: 'glm-5.3', image_input: { state: 'supported' } })
      .expect(400)
    expect(res.body.error).toBe('invalid_request')
    expect(res.body.details[0].field).toBe('image_input')
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('POST /admin/llm-models rejects a state-less payload without touching the database (#654)', async () => {
    // `{}` and `{"state": null}` are exactly the payloads a total CHECK has to
    // catch, so the writer must refuse them before the INSERT is attempted.
    for (const image_input of [{}, { state: null }]) {
      const res = await authed('post', '/api/v1/admin/llm-models')
        .send({ provider: 'zai', model: 'glm-5.3', image_input })
        .expect(400)
      expect(res.body.error).toBe('invalid_request')
      expect(res.body.details[0].field).toBe('image_input')
    }
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('PUT /admin/llm-models/:id rejects discovery-sourced known support without validUntil', async () => {
    const res = await authed('put', `/api/v1/admin/llm-models/${MODEL_ROW.id}`)
      .send({
        image_input: {
          state: 'supported',
          evidence: {
            source: 'discovery',
            reference: 'https://models.dev/api.json',
            checkedAt: '2026-09-16T00:00:00.000Z',
          },
        },
      })
      .expect(400)
    expect(res.body.details[0].field).toBe('image_input')
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('PUT /admin/llm-models/:id clears evidence on an explicit null (#654)', async () => {
    // A metadata edit that keeps the pair enabled takes no gate/lock: route read,
    // service locked read, UPDATE, audit.
    mockPoolQuery
      .mockResolvedValueOnce({
        rows: [{ ...MODEL_ROW, image_input: { state: 'unknown' } }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{ ...MODEL_ROW, image_input: { state: 'unknown' } }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [{ ...MODEL_ROW, image_input: null }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
    const res = await authed('put', `/api/v1/admin/llm-models/${MODEL_ROW.id}`)
      .send({ image_input: null })
      .expect(200)
    expect(res.body.image_input).toEqual({ state: 'unknown' })
    const update = mockPoolQuery.mock.calls.find(c =>
      /^UPDATE llm_allowed_models/.test(String(c[0]))
    )
    expect(update).toBeDefined()
    expect((update![1] as unknown[])[0]).toBeNull()
  })

  it('POST /admin/llm-models maps a unique violation to 409', async () => {
    mockPoolQuery.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }))
    const res = await authed('post', '/api/v1/admin/llm-models')
      .send({ provider: 'claude', model: 'claude-haiku-4-5' })
      .expect(409)
    expect(res.body.error).toBe('conflict')
  })

  it('POST /admin/llm-models returns 503 when the ConfigMap write fails (row still saved)', async () => {
    const gateway = new MockGateway('mcp-server')
    gateway.setLlmAllowedModelsConfigMapMaterialize(async () => {
      throw new Error('apiserver down')
    })
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [MODEL_ROW], rowCount: 1 }) // INSERT
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // audit
    const res = await authed('post', '/api/v1/admin/llm-models', gateway)
      .send({ provider: 'claude', model: 'claude-haiku-4-5' })
      .expect(503)
    expect(res.body.error).toBe('configmap_write_failed')
  })

  it('PUT /admin/llm-models/:id updates and returns 200', async () => {
    // A disable (enabled true→false) now runs the availability-reduction gate
    // first: gate read + grant-impact query + the update's own read/UPDATE/audit.
    // Hosts come from the (empty) MockGateway store, so there is no impact and
    // the write proceeds.
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [MODEL_ROW], rowCount: 1 }) // gate getAllowedModel
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // grant-impact query → none
      .mockResolvedValueOnce({ rows: [MODEL_ROW], rowCount: 1 }) // updateAllowedModel locked read
      .mockResolvedValueOnce({ rows: [{ ...MODEL_ROW, enabled: false }], rowCount: 1 }) // UPDATE
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // audit
    const res = await authed('put', `/api/v1/admin/llm-models/${MODEL_ROW.id}`)
      .send({ enabled: false })
      .expect(200)
    expect(res.body.enabled).toBe(false)
    const auditCall = mockPoolQuery.mock.calls.find(c =>
      /llm_allowed_models_audit/.test(String(c[0]))
    )
    expect((auditCall![1] as unknown[])[1]).toBe('disable')
  })

  it('PUT /admin/llm-models/:id rejects an empty body with 400', async () => {
    await authed('put', `/api/v1/admin/llm-models/${MODEL_ROW.id}`).send({}).expect(400)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('PUT /admin/llm-models/:id returns 404 when the row is missing', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }) // getAllowedModel → none
    await authed('put', `/api/v1/admin/llm-models/${MODEL_ROW.id}`)
      .send({ enabled: false })
      .expect(404)
  })

  it('DELETE /admin/llm-models/:id returns 204 on success', async () => {
    // A DELETE always runs the impact gate first: gate read + grant-impact query,
    // then DELETE … RETURNING, the catalog tombstone and the audit. Empty
    // MockGateway → no impact.
    const removed = { provider: MODEL_ROW.provider, model: MODEL_ROW.model }
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [MODEL_ROW], rowCount: 1 }) // gate getAllowedModel
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // grant-impact query → none
      .mockResolvedValueOnce({ rows: [removed], rowCount: 1 }) // DELETE … RETURNING
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // tombstone
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // audit
    await authed('delete', `/api/v1/admin/llm-models/${MODEL_ROW.id}`).expect(204)
    const tombstone = mockPoolQuery.mock.calls.find(c =>
      /INSERT INTO llm_catalog_dismissed/.test(String(c[0]))
    )
    expect(tombstone![1]).toEqual([removed.provider, removed.model])
  })

  it('DELETE /admin/llm-models/:id returns 404 when the row is missing', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }) // getAllowedModel → none
    await authed('delete', `/api/v1/admin/llm-models/${MODEL_ROW.id}`).expect(404)
  })
})
