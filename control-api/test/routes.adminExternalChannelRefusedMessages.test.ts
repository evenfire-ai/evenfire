import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminResourcesRouter } from '../src/routes/admin/resources.js'
import { signAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { MockGateway } from './mockGateway.js'

const query = vi.hoisted(() => vi.fn())
vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query },
}))

const PATH = '/admin/communication-channels/support/refused-messages'
const getResource = vi.fn()

function read() {
  const app = express()
  app.use(createAdminResourcesRouter({ getResource } as unknown as K8sGateway))
  app.use(clerumErrorHandler)
  return request(app).get(PATH)
}

describe('GET /admin/communication-channels/:name/refused-messages', () => {
  beforeEach(() => {
    getResource.mockReset().mockResolvedValue({ metadata: { uid: 'uid-1' }, spec: {} })
    query
      .mockReset()
      .mockResolvedValueOnce({ rows: [{ today: '2026-12-23', days: [] }] })
      .mockResolvedValueOnce({ rows: [] })
  })

  it('answers 200 with the rows of the uid of the channel', async () => {
    const response = await read()

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      today: '2026-12-23',
      dailyLimit: 1000,
      days: [],
      messages: [],
      more: false,
    })
    expect(getResource).toHaveBeenCalledWith('communicationchannels', 'support', 'channels')
    expect(query.mock.calls.map(([, values]) => (values as unknown[])[0])).toEqual([
      'uid-1',
      'uid-1',
    ])
  })

  it('answers 404 for a channel that does not exist, without a database read', async () => {
    getResource.mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }))

    const response = await read()

    expect(response.status).toBe(404)
    expect(getResource).toHaveBeenCalledTimes(1)
    expect(query).not.toHaveBeenCalled()
  })

  it('answers 500 when Kubernetes fails', async () => {
    getResource.mockRejectedValue(new Error('apiserver unavailable'))
    expect((await read()).status).toBe(500)
    expect(getResource).toHaveBeenCalledTimes(1)
  })

  it('answers 500 when the database fails, never an empty list', async () => {
    query.mockReset().mockRejectedValue(new Error('database unavailable'))
    const response = await read()
    expect(response.status).toBe(500)
    expect(response.body).not.toHaveProperty('messages')
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('the application answers an administrator, and 401 without a session before it reads the channel', async () => {
    const gateway = new MockGateway('channels')
    const channelRead = vi
      .spyOn(gateway, 'getResource')
      .mockResolvedValue({ metadata: { uid: 'uid-1' }, spec: {} } as never)
    const app = createApp(gateway as never)

    expect((await request(app).get(`/api/v1${PATH}`)).status).toBe(401)
    expect(channelRead).not.toHaveBeenCalled()

    const adminId = '00000000-0000-4000-8000-000000000001'
    query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('control_admin_revoked_tokens')) return { rows: [], rowCount: 0 }
      if (sql.includes('control_admin_users')) {
        const admin = { id: adminId, role: 'admin', status: 'active', session_version: 0 }
        return { rows: [admin], rowCount: 1 }
      }
      return { rows: sql.includes('listed') ? [] : [{ today: '2026-12-23', days: [] }] }
    })
    const response = await request(app)
      .get(`/api/v1${PATH}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${signAdminToken(adminId)}`)
    expect(response.status).toBe(200)
    expect(response.body.messages).toEqual([])
    expect(channelRead).toHaveBeenCalledTimes(1)
  })
})
