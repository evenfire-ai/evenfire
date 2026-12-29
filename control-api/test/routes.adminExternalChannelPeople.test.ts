import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { ResourceService } from '../src/services/resourceService.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { MockGateway } from './mockGateway.js'

// The two People reads behind the whole app: the admin session middleware, the
// gateway's own Kubernetes errors and the error handler are the real ones.

const SESSION = 'people-session-fixture'

const mocks = vi.hoisted(() => ({ query: vi.fn() }))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: mocks.query },
}))

vi.mock('../src/services/adminSessionAuth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/adminSessionAuth.js')>()),
  authenticateAdminSession: async (token: string) =>
    token === SESSION
      ? { sub: 'operator', typ: 'user', role: 'admin', jti: 'people-jti', exp: 9999999999 }
      : null,
}))

const getNamespacedCustomObject = vi.fn()

/** The app whose gateway reads resources through the real resource service. */
function peopleApp() {
  const resources = new ResourceService({ getNamespacedCustomObject } as never, 'control-plane', {
    communicationchannels: config.communicationChannelsNamespace,
  })
  const gateway = new MockGateway('mcp-server')
  gateway.getResource = resources.getResource.bind(resources) as never
  return createApp(gateway as never)
}

function read(list: string, session: string | null = SESSION) {
  const call = request(peopleApp()).get(`/api/v1/admin/communication-channels/support/${list}`)
  return session ? call.set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${session}`) : call
}

describe.each(['linked-people', 'unlinked-senders'])(
  'GET /api/v1/admin/communication-channels/:name/%s',
  list => {
    beforeEach(() => {
      mocks.query.mockReset().mockResolvedValue({ rows: [], rowCount: 0 })
      getNamespacedCustomObject.mockReset().mockResolvedValue({
        metadata: { name: 'support', namespace: config.communicationChannelsNamespace },
        spec: { hostRef: 'support-host' },
      })
    })

    it('answers 200 with one read of the channel and one query for its ref', async () => {
      const res = await read(list)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ items: [], more: false })
      expect(getNamespacedCustomObject).toHaveBeenCalledOnce()
      expect(getNamespacedCustomObject.mock.calls[0]![0]).toMatchObject({
        plural: 'communicationchannels',
        namespace: config.communicationChannelsNamespace,
        name: 'support',
      })
      expect(mocks.query).toHaveBeenCalledOnce()
      expect(mocks.query.mock.calls[0]![1][0]).toBe(
        `${config.communicationChannelsNamespace}/support`
      )
    })

    it('answers 200 for a channel stored without a spec', async () => {
      getNamespacedCustomObject.mockResolvedValue({
        metadata: { name: 'support', namespace: config.communicationChannelsNamespace },
      })

      expect((await read(list)).status).toBe(200)
      expect(mocks.query).toHaveBeenCalledOnce()
    })

    it('answers 401 without an admin session and reads nothing', async () => {
      const refused = await read(list, null)
      expect(refused.status).toBe(401)
      expect(getNamespacedCustomObject).not.toHaveBeenCalled()
      expect(mocks.query).not.toHaveBeenCalled()

      expect((await read(list)).status).toBe(200)
      expect(getNamespacedCustomObject).toHaveBeenCalledOnce()
      expect(mocks.query).toHaveBeenCalledOnce()
    })

    it('answers 404 for a channel that does not exist and runs no query', async () => {
      getNamespacedCustomObject.mockRejectedValue(
        new ApiException(404, 'not found', { code: 404 }, {})
      )

      const res = await read(list)

      expect(res.status).toBe(404)
      // The text of the K8sNotFoundError that the resource service throws.
      expect(res.body.error).toBe(
        `communicationchannels/support not found in namespace ${config.communicationChannelsNamespace}`
      )
      expect(getNamespacedCustomObject).toHaveBeenCalledOnce()
      expect(mocks.query).not.toHaveBeenCalled()
    })

    it('answers 500 when the channel cannot be read, never an empty list', async () => {
      getNamespacedCustomObject.mockRejectedValue(
        new ApiException(503, 'unavailable', { code: 503 }, {})
      )

      const res = await read(list)

      expect(res.status).toBe(500)
      expect(res.body).not.toHaveProperty('items')
      expect(getNamespacedCustomObject).toHaveBeenCalledOnce()
      expect(mocks.query).not.toHaveBeenCalled()
    })

    it('answers 500 when the database read fails, never an empty list', async () => {
      mocks.query.mockRejectedValue(new Error('people query failed'))

      const res = await read(list)

      expect(res.status).toBe(500)
      expect(res.body).not.toHaveProperty('items')
      expect(mocks.query).toHaveBeenCalledOnce()
    })
  }
)
