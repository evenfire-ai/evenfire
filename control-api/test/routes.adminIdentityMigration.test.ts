import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { AdminUserRecord } from '../src/services/adminAuthService.js'
import {
  IdentityMigrationError,
  type IdentityMigrationErrorCode,
} from '../src/services/identityMigration/planStore.js'
import {
  RegistryStatusError,
  type RegistryStatusErrorCode,
} from '../src/services/identityMigration/registryConnection.js'
import { signAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { MockGateway } from './mockGateway.js'

const ADMIN_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

const store = vi.hoisted(() => ({
  listPlans: vi.fn(),
  classifyAll: vi.fn(),
  resolvePlan: vi.fn(),
  attestManifest: vi.fn(),
  showManifest: vi.fn(),
  readRegistryStatus: vi.fn(),
}))
vi.mock('../src/services/identityMigration/planStore.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/identityMigration/planStore.js')>()),
  listPlans: store.listPlans,
  classifyAll: store.classifyAll,
  resolvePlan: store.resolvePlan,
}))
vi.mock('../src/services/identityMigration/manifest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/identityMigration/manifest.js')>()),
  attestManifest: store.attestManifest,
  showManifest: store.showManifest,
}))
vi.mock('../src/services/identityMigration/registryConnection.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../src/services/identityMigration/registryConnection.js')
  >()),
  readRegistryStatus: store.readRegistryStatus,
}))

const accounts = vi.hoisted(() => ({ findAdminById: vi.fn(), isAdminTokenRevoked: vi.fn() }))
vi.mock('../src/services/adminAuthService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/adminAuthService.js')>()),
  ...accounts,
}))

// No test here reaches the database. The limiter counts in the process then.
const database = vi.hoisted(() => ({
  withTransaction: vi.fn(),
  rateLimitPool: { query: () => Promise.reject(new Error('no database here')) },
}))
vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  ...database,
}))

const BASE = '/api/v1/admin/identity-migration'
const ROUTES = [
  ['get', '/plans'],
  ['post', '/classify'],
  ['post', `/plans/${OTHER_ID}/resolve`],
  ['get', '/manifest'],
  ['post', '/attest'],
  ['get', '/registry-status'],
] as const

const RECEIPT = {
  operationId: '44444444-4444-4444-8444-444444444444',
  status: 'RECORDED',
  revisions: { [ADMIN_ID]: 1 },
  replayed: false,
}
const DECISION = {
  targetUserId: USER_ID,
  distinctUserIds: [],
  disposition: 'same_person',
  observedDigest: 'a'.repeat(64),
  observedRevision: 1,
  corroboration: { identityRecord: 'fixture record', controlOfBothAccounts: 'fixture check' },
  reason: 'fixture reason',
}

const app = () => createApp(new MockGateway('mcp-server') as never)
const cookieOf = (token: string) => `control_ui_admin_session=${token}`
const claimsOf = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as {
    jti: string
    exp: number
  }

describe('admin routes of the identity migration', () => {
  let session: string

  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import('../src/services/identityMigration/planStore.js')
    >('../src/services/identityMigration/planStore.js')
    store.listPlans.mockReset().mockResolvedValue({ items: [], withoutPlan: [] })
    store.classifyAll.mockReset().mockResolvedValue(RECEIPT)
    store.resolvePlan.mockReset().mockImplementation(actual.resolvePlan)
    const manifest = await vi.importActual<
      typeof import('../src/services/identityMigration/manifest.js')
    >('../src/services/identityMigration/manifest.js')
    store.attestManifest.mockReset().mockImplementation(manifest.attestManifest)
    store.showManifest.mockReset().mockResolvedValue({ status: 'BLOCKED' })
    store.readRegistryStatus.mockReset().mockResolvedValue({ status: 'approved' })
    database.withTransaction.mockReset().mockRejectedValue(new Error('no database here'))
    accounts.isAdminTokenRevoked.mockReset().mockResolvedValue(false)
    accounts.findAdminById.mockReset().mockResolvedValue({
      id: ADMIN_ID,
      status: 'active',
      sessionVersion: 7,
    } as AdminUserRecord)
    session = signAdminToken(ADMIN_ID, 'admin', 7)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const expectNoCall = () => {
    for (const call of Object.values(store)) expect(call).not.toHaveBeenCalled()
  }
  const post = (path: string, body?: object, key: string | null = 'fixture-key') => {
    const call = request(app()).post(`${BASE}${path}`).set('Cookie', cookieOf(session))
    if (key !== null) call.set('Idempotency-Key', key)
    return call.send(body)
  }

  it.each(ROUTES)('a member session gets 401 on every route: %s %s', async (method, path) => {
    const member = signExternalSessionToken({
      userId: USER_ID,
      email: 'fixture@example.test',
      teamId: OTHER_ID,
      role: 'admin',
      authGeneration: 1,
    } as Parameters<typeof signExternalSessionToken>[0])
    const call = () =>
      request(app())[method](`${BASE}${path}`).set('Idempotency-Key', 'fixture-key')
    for (const response of [
      await call(),
      await call().set('Cookie', cookieOf(member)),
      await call().set('Authorization', `Bearer ${member}`),
      await call().set('Authorization', `Bearer ${session}`),
    ]) {
      expect(response.status).toBe(401)
    }
    expectNoCall()
    // The same call with the session of an administrator arrives.
    const arrived = await call().set('Cookie', cookieOf(session))
    expect(arrived.status).toBe(method === 'post' && path !== '/classify' ? 400 : 200)
  })

  it.each([
    ['revoked', () => accounts.isAdminTokenRevoked.mockResolvedValue(true)],
    ['of a deleted administrator', () => accounts.findAdminById.mockResolvedValue(null)],
    [
      'of an older version',
      () => accounts.findAdminById.mockResolvedValue({ status: 'active', sessionVersion: 8 }),
    ],
  ])('a session that is %s gets 401', async (_name, change) => {
    change()
    for (const [method, path] of ROUTES) {
      const response = await request(app())
        [method](`${BASE}${path}`)
        .set('Cookie', cookieOf(session))
        .set('Idempotency-Key', 'fixture-key')
      expect(response.status).toBe(401)
    }
    expectNoCall()
  })

  it('passes on who asks, from the session and not from the request', async () => {
    const { jti, exp } = claimsOf(session)
    const actor = { adminId: ADMIN_ID, sessionVersion: 7, jti, exp }

    const classified = await post('/classify', { adminId: OTHER_ID })
    expect(classified.status).toBe(200)
    expect(classified.body).toEqual(RECEIPT)
    expect(store.classifyAll).toHaveBeenCalledExactlyOnceWith(actor, 'fixture-key')

    store.resolvePlan.mockReset().mockResolvedValue(RECEIPT)
    const resolved = await post(`/plans/${OTHER_ID}/resolve`, DECISION)
    expect(resolved.status).toBe(200)
    expect(resolved.body).toEqual(RECEIPT)
    expect(store.resolvePlan).toHaveBeenCalledExactlyOnceWith(actor, {
      ...DECISION,
      legacyAdminId: OTHER_ID,
      idempotencyKey: 'fixture-key',
    })
  })

  it('passes on the statement of an attestation with the key of the header', async () => {
    const { jti, exp } = claimsOf(session)
    store.attestManifest.mockReset().mockResolvedValue(RECEIPT)
    const attested = await post('/attest', { censusVersion: 'x', idempotencyKey: 'another-key' })
    expect([attested.status, attested.body]).toEqual([200, RECEIPT])
    expect(store.attestManifest).toHaveBeenCalledExactlyOnceWith(
      { adminId: ADMIN_ID, sessionVersion: 7, jti, exp },
      { censusVersion: 'x', idempotencyKey: 'fixture-key' }
    )
  })

  it('names the field of an attestation that is missing', async () => {
    for (const body of [undefined, {}, [], { observedDigest: 'a'.repeat(64) }]) {
      const response = await post('/attest', body)
      expect(response.status).toBe(400)
      expect(response.body).toEqual({
        error: 'invalid_attestation',
        field: body && 'observedDigest' in body ? 'censusVersion' : 'observedDigest',
      })
    }
    expect(database.withTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['/manifest', store.showManifest, { status: 'BLOCKED', blockers: [] }],
    ['/registry-status', store.readRegistryStatus, { source: 'self_hosted_status' }],
  ])('answers GET %s, and lets nobody keep a copy', async (path, call, answer) => {
    call.mockResolvedValue(answer)
    const response = await request(app()).get(`${BASE}${path}`).set('Cookie', cookieOf(session))
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.body).toEqual(answer)
    expect(call).toHaveBeenCalledExactlyOnceWith()
  })

  it.each<[RegistryStatusErrorCode, number]>([
    ['not_self_hosted', 409],
    ['registry_url_not_configured', 409],
    ['registry_signing_material_unavailable', 409],
    ['registry_status_unavailable', 502],
    ['identity_migration_busy', 503],
  ])('answers %s with %i', async (code, status) => {
    store.readRegistryStatus.mockRejectedValue(new RegistryStatusError(code))
    const response = await request(app())
      .get(`${BASE}/registry-status`)
      .set('Cookie', cookieOf(session))
    expect([response.status, response.body]).toEqual([status, { error: code }])
  })

  it('asks the Registry only so many times a minute for one administrator', async () => {
    // The limit counts by administrator, so this one is not in the way of the other tests.
    const cookie = cookieOf(signAdminToken(OTHER_ID, 'admin', 7))
    const server = app()
    const limit = config.adminRegistryConnectStatusPerMin
    let status = 200
    for (let count = 0; count <= limit && status === 200; count += 1) {
      status = (await request(server).get(`${BASE}/registry-status`).set('Cookie', cookie)).status
    }
    expect(status).toBe(429)
    expect(store.readRegistryStatus).toHaveBeenCalledTimes(limit)
  })

  it('works through all members only 30 times a minute for one administrator', async () => {
    // Of its own, because the limit counts by administrator.
    const reader = '55555555-5555-4555-8555-555555555555'
    const as = (id: string) => cookieOf(signAdminToken(id, 'admin', 7))
    const server = app()
    const read = (path: string, cookie = as(reader)) =>
      request(server).get(`${BASE}${path}`).set('Cookie', cookie)
    // Both reads count together.
    for (let count = 0; count < 30; count += 1) {
      expect((await read(count % 2 === 0 ? '/plans' : '/manifest')).status).toBe(200)
    }
    for (const path of ['/plans', '/manifest']) {
      const refused = await read(path)
      expect(refused.status).toBe(429)
      expect(refused.body).toMatchObject({ code: 'rate_limited' })
      expect(refused.body.retryAfterSeconds).toBeGreaterThan(0)
      expect(refused.body.retryAfterSeconds).toBeLessThanOrEqual(60)
    }
    expect(store.listPlans).toHaveBeenCalledTimes(15)
    expect(store.showManifest).toHaveBeenCalledTimes(15)

    // Neither another administrator nor another call is in the way of these.
    expect((await read('/plans', as('66666666-6666-4666-8666-666666666666'))).status).toBe(200)
    expect((await read('/registry-status')).status).toBe(200)
    store.resolvePlan.mockReset().mockResolvedValue(RECEIPT)
    for (let count = 0; count < 40; count += 1) {
      const decided = await request(server)
        .post(`${BASE}/plans/${OTHER_ID}/resolve`)
        .set('Cookie', as(reader))
        .set('Idempotency-Key', `fixture-${count}`)
        .send(DECISION)
      expect(decided.status).toBe(200)
    }
  })

  it('says why evidence does not count', async () => {
    store.attestManifest.mockRejectedValue(
      new IdentityMigrationError('registry_evidence_unverified', { cause: 'stale' })
    )
    const response = await post('/attest', {})
    expect([response.status, response.body]).toEqual([
      409,
      { error: 'registry_evidence_unverified', cause: 'stale' },
    ])
  })

  it('the body cannot name another key', async () => {
    store.resolvePlan.mockReset().mockResolvedValue(RECEIPT)
    await post(`/plans/${OTHER_ID}/resolve`, { ...DECISION, idempotencyKey: 'another-key' })
    expect(store.resolvePlan.mock.calls[0]![1]).toMatchObject({
      legacyAdminId: OTHER_ID,
      idempotencyKey: 'fixture-key',
    })
  })

  it.each([
    ['another one', ADMIN_ID],
    ['the same one in upper case', OTHER_ID.replaceAll('2', 'A')],
    ['nobody', null],
  ])(
    'a body that names another administrator than the path is refused: %s',
    async (_name, named) => {
      const path = OTHER_ID.replaceAll('2', 'a')
      store.resolvePlan.mockReset().mockResolvedValue(RECEIPT)
      const refused = await post(`/plans/${path}/resolve`, { ...DECISION, legacyAdminId: named })
      expect([refused.status, refused.body]).toEqual([
        400,
        { error: 'invalid_resolution', field: 'legacyAdminId' },
      ])
      expect(store.resolvePlan).not.toHaveBeenCalled()

      const same = await post(`/plans/${path}/resolve`, { ...DECISION, legacyAdminId: path })
      expect(same.status).toBe(200)
      expect(store.resolvePlan).toHaveBeenCalledOnce()
    }
  )

  it('lists the plans, and lets nobody keep a copy', async () => {
    const list = { items: [{ legacyAdminId: ADMIN_ID }], withoutPlan: [OTHER_ID] }
    store.listPlans.mockResolvedValue(list)
    const response = await request(app()).get(`${BASE}/plans`).set('Cookie', cookieOf(session))
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.body).toEqual(list)
  })

  it.each([
    ['resolve without corroboration is 400', { corroboration: undefined }, 'corroboration'],
    [
      'resolve with one corroboration is 400',
      { corroboration: { identityRecord: 'fixture record' } },
      'corroboration.controlOfBothAccounts',
    ],
    ['resolve without a reason is 400', { reason: ' ' }, 'reason'],
  ])('%s', async (_name, change, field) => {
    const response = await post(`/plans/${OTHER_ID}/resolve`, { ...DECISION, ...change })
    expect(response.status).toBe(400)
    expect(response.body).toEqual({ error: 'invalid_resolution', field })
    expect(store.resolvePlan).toHaveBeenCalledOnce()
    expect(database.withTransaction).not.toHaveBeenCalled()

    // The whole decision does get as far as the database.
    const complete = await post(`/plans/${OTHER_ID}/resolve`, DECISION)
    expect(complete.status).toBe(500)
    expect(database.withTransaction).toHaveBeenCalled()
  })

  it('every write needs an Idempotency-Key', async () => {
    const actual = await vi.importActual<
      typeof import('../src/services/identityMigration/planStore.js')
    >('../src/services/identityMigration/planStore.js')
    store.classifyAll.mockImplementation(actual.classifyAll)
    for (const [path, body] of [
      ['/classify', undefined],
      [`/plans/${OTHER_ID}/resolve`, DECISION],
      ['/attest', {}],
    ] as const) {
      for (const key of [null, ' ']) {
        const response = await post(path, body, key)
        expect([response.status, response.body]).toEqual([
          400,
          { error: 'idempotency_key_required' },
        ])
      }
    }
    expect(database.withTransaction).not.toHaveBeenCalled()
  })

  it.each<[IdentityMigrationErrorCode, number]>([
    ['idempotency_key_required', 400],
    ['invalid_idempotency_key', 400],
    ['invalid_resolution', 400],
    ['invalid_attestation', 400],
    ['reserved_user_id', 400],
    ['target_not_a_match', 400],
    ['member_not_shown', 400],
    ['member_still_active', 400],
    ['nothing_to_decide', 400],
    ['actor_not_current', 401],
    ['plan_not_found', 404],
    ['plan_revision_conflict', 409],
    ['observation_stale', 409],
    ['schema_not_complete', 409],
    ['registry_connected', 409],
    ['registry_not_connected', 409],
    ['registry_evidence_unverified', 409],
    ['idempotency_key_reused', 409],
    ['stored_plan_unreadable', 500],
    ['identity_migration_busy', 503],
  ])('answers %s with %i and logs it', async (code, status) => {
    const output = capturePinoOutput()
    try {
      store.classifyAll.mockRejectedValue(new IdentityMigrationError(code))
      const response = await post('/classify')
      expect([response.status, response.body]).toEqual([status, { error: code }])
      expect(output.records()).toContainEqual(
        expect.objectContaining({
          event: 'identity_migration_refused',
          action: 'classify',
          code,
          actor: ADMIN_ID,
        })
      )
    } finally {
      output.restore()
    }
  })

  it('names the administrator whose plan is in the way', async () => {
    store.listPlans.mockRejectedValue(
      new IdentityMigrationError('stored_plan_unreadable', { legacyAdminId: OTHER_ID })
    )
    const response = await request(app()).get(`${BASE}/plans`).set('Cookie', cookieOf(session))
    expect(response.status).toBe(500)
    expect(response.body).toEqual({ error: 'stored_plan_unreadable', legacyAdminId: OTHER_ID })
  })

  it('leaves an unexpected error to the general handler', async () => {
    store.classifyAll.mockRejectedValue(new Error('fixture'))
    const response = await post('/classify')
    expect(response.status).toBe(500)
    expect(response.body).toMatchObject({ error: 'Internal Server Error' })
  })
})
