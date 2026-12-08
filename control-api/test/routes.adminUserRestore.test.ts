import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { K8sGateway } from '../src/k8s.js'
import { rootLogger } from '../src/observability/logger.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'

const svc = vi.hoisted(() => ({
  listRemovedMembers: vi.fn(),
  restoreRemovedMemberFromControlUi: vi.fn(),
  listUsers: vi.fn(),
  getAdminUserContext: vi.fn(),
}))

const serviceErrors = vi.hoisted(() => ({
  DesktopUserRetirementError: class DesktopUserRetirementError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  },
  UserRestorationError: class UserRestorationError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  },
}))

vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...svc,
  DesktopUserRetirementError: serviceErrors.DesktopUserRetirementError,
  UserRestorationError: serviceErrors.UserRestorationError,
}))

const ADMIN_SUB = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const TEAM_ID = '33333333-3333-4333-8333-333333333333'

function buildApp(opts: { withAuth?: boolean } = {}) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const r = req as unknown as { adminAuth?: { sub: string }; correlationId?: string }
    if (opts.withAuth !== false) r.adminAuth = { sub: ADMIN_SUB }
    r.correlationId = 'corr-1'
    next()
  })
  app.use(createAdminUsersRouter({} as K8sGateway))
  return app
}

const validBody = () => ({
  reason: '  rejoin after leave  ',
  lifecycleVersion: 3,
  teams: [{ teamId: TEAM_ID, role: 'leader' }],
})

function post(app: express.Express, body: unknown, key: string | null = 'key-1') {
  const r = request(app).post(`/admin/users/${USER_ID}/restore`)
  if (key !== null) r.set('Idempotency-Key', key)
  return r.send(body as object)
}

describe('routes/admin/users removed members and restore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    svc.restoreRemovedMemberFromControlUi.mockResolvedValue({
      userId: USER_ID,
      operationId: 'op-1',
      lifecycleVersion: 4,
      replayed: false,
    })
  })

  it('lists removed members through GET /admin/users/removed, not the :userId routes', async () => {
    svc.listRemovedMembers.mockResolvedValue([{ id: USER_ID }])
    const res = await request(buildApp()).get('/admin/users/removed?q=ann')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ items: [{ id: USER_ID }] })
    expect(svc.listRemovedMembers).toHaveBeenCalledWith('ann')
  })

  it('restores and returns 200 with the new lifecycle version', async () => {
    const res = await post(buildApp(), validBody())
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ restored: true, id: USER_ID, lifecycleVersion: 4 })
  })

  it('logs member_restored with the user, route and operation id, never the reason', async () => {
    const info = vi.spyOn(rootLogger, 'info').mockImplementation(() => undefined as never)
    try {
      const res = await post(buildApp(), validBody())
      expect(res.status).toBe(200)
      const restoreLogs = info.mock.calls.filter(
        ([payload]) => (payload as { event?: unknown }).event === 'member_restored'
      )
      expect(restoreLogs).toEqual([
        [
          { event: 'member_restored', userId: USER_ID, via: 'control_ui', operationId: 'op-1' },
          expect.any(String),
        ],
      ])
      expect(JSON.stringify(restoreLogs)).not.toContain('rejoin after leave')
    } finally {
      info.mockRestore()
    }
  })

  it('does not log a replayed restore', async () => {
    svc.restoreRemovedMemberFromControlUi.mockResolvedValue({
      userId: USER_ID,
      operationId: 'op-1',
      lifecycleVersion: 4,
      replayed: true,
    })
    const info = vi.spyOn(rootLogger, 'info').mockImplementation(() => undefined as never)
    try {
      const res = await post(buildApp(), validBody())
      // The replay reached the route's success path.
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ restored: true, id: USER_ID, lifecycleVersion: 4 })
      expect(svc.restoreRemovedMemberFromControlUi).toHaveBeenCalledTimes(1)
      expect(
        info.mock.calls.filter(
          ([payload]) => (payload as { event?: unknown }).event === 'member_restored'
        )
      ).toEqual([])
    } finally {
      info.mockRestore()
    }
  })

  it('passes the admin id, reason, version, teams, key and correlation id to the service', async () => {
    await post(buildApp(), validBody())
    expect(svc.restoreRemovedMemberFromControlUi).toHaveBeenCalledWith({
      via: 'control_ui',
      controlAdminId: ADMIN_SUB,
      userId: USER_ID,
      reason: 'rejoin after leave',
      lifecycleVersion: 3,
      teams: [{ teamId: TEAM_ID, role: 'admin' }],
      idempotencyKey: 'key-1',
      requestId: 'corr-1',
    })
  })

  it('returns 401 without an authenticated admin', async () => {
    const res = await post(buildApp({ withAuth: false }), validBody())
    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'Unauthorized' })
    expect(svc.restoreRemovedMemberFromControlUi).not.toHaveBeenCalled()
  })

  it('returns 400 reason_required for a blank reason', async () => {
    const res = await post(buildApp(), { ...validBody(), reason: '   ' })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'reason_required' })
  })

  it('returns 400 idempotency_key_required without the header', async () => {
    const res = await post(buildApp(), validBody(), null)
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'idempotency_key_required' })
  })

  it.each([
    ['non-integer version', { lifecycleVersion: 1.5 }],
    ['zero version', { lifecycleVersion: 0 }],
    ['string version', { lifecycleVersion: '3' }],
    ['unsafe version', { lifecycleVersion: Number.MAX_SAFE_INTEGER + 1 }],
    ['teams not an array', { teams: 'x' }],
    ['missing teams', { teams: undefined }],
    ['non-uuid teamId', { teams: [{ teamId: 'nope', role: 'member' }] }],
    ['invalid role', { teams: [{ teamId: TEAM_ID, role: 'owner' }] }],
    ['over-long reason', { reason: 'x'.repeat(513) }],
  ])('returns 400 invalid_restore_input for %s', async (_name, patch) => {
    const res = await post(buildApp(), { ...validBody(), ...patch })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_restore_input' })
    expect(svc.restoreRemovedMemberFromControlUi).not.toHaveBeenCalled()
  })

  it('accepts an empty teams array', async () => {
    const res = await post(buildApp(), { ...validBody(), teams: [] })
    expect(res.status).toBe(200)
    expect(svc.restoreRemovedMemberFromControlUi).toHaveBeenCalledWith(
      expect.objectContaining({ teams: [] })
    )
  })

  it('maps service invalid_input to 400 invalid_restore_input', async () => {
    svc.restoreRemovedMemberFromControlUi.mockRejectedValue(
      new serviceErrors.UserRestorationError('invalid_input')
    )
    const res = await post(buildApp(), validBody())
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_restore_input' })
  })

  it('maps not_found to 404', async () => {
    svc.restoreRemovedMemberFromControlUi.mockRejectedValue(
      new serviceErrors.UserRestorationError('not_found')
    )
    const res = await post(buildApp(), validBody())
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'not_found' })
  })

  it.each(['not_removed', 'restore_conflict', 'idempotency_conflict'])(
    'maps %s to 409',
    async code => {
      svc.restoreRemovedMemberFromControlUi.mockRejectedValue(
        new serviceErrors.UserRestorationError(code)
      )
      const res = await post(buildApp(), validBody())
      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: code })
    }
  )

  it('forwards unexpected errors to the error handler (500)', async () => {
    svc.restoreRemovedMemberFromControlUi.mockRejectedValue(new Error('boom'))
    const res = await post(buildApp(), validBody())
    expect(res.status).toBe(500)
  })
})
