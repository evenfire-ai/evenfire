import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { externalRestPublicErrorHandler } from '../src/app.js'
import { createContextSharedFilesystemsRouter } from '../src/routes/contextSharedFilesystems.js'

const authTokenMock = vi.hoisted(() => ({
  verifyToken: vi.fn(),
}))

const controlApiClientMock = vi.hoisted(() => {
  class ControlApiError extends Error {
    status: number
    body: unknown
    constructor(message: string, status: number, body: unknown) {
      super(message)
      this.status = status
      this.body = body
    }
  }
  class ControlApiPathError extends ControlApiError {
    constructor() {
      super('Control API request path is not allowed', 400, { error: 'invalid_request' })
    }
  }
  return {
    controlApiRequest: vi.fn(),
    controlApiStreamRequest: vi.fn(),
    ControlApiError,
    ControlApiPathError,
  }
})

vi.mock('../src/authToken.js', () => authTokenMock)
vi.mock('../src/controlApiClient.js', () => ({
  ...controlApiClientMock,
}))

const claims = {
  userId: 'user-1',
  email: 'user@example.com',
  teamId: 'team-1',
  role: 'member' as const,
  exp: 9_999_999_999,
}

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use(createContextSharedFilesystemsRouter())
  app.use(externalRestPublicErrorHandler)
  return app
}

beforeEach(() => {
  authTokenMock.verifyToken.mockReset()
  controlApiClientMock.controlApiRequest.mockReset()
  controlApiClientMock.controlApiStreamRequest.mockReset()
})

describe('GET /me/contexts/:contextId/shared-filesystems', () => {
  it('forwards to control-api with the user session token', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiRequest.mockResolvedValue({
      items: [
        {
          name: 'team-mission',
          mountPath: '/workspace/team-mission',
          phase: 'Mounted',
          pvcName: 'pvc-1',
          message: null,
        },
      ],
    })

    const res = await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems')
      .set('authorization', 'Bearer good-token')
    expect(res.status).toBe(200)
    expect(res.body.items).toHaveLength(1)
    expect(controlApiClientMock.controlApiRequest).toHaveBeenCalledWith(
      'GET',
      '/external/contexts/ctx-a/shared-filesystems',
      { userSessionToken: 'good-token' }
    )
  })

  it('returns 401 without a bearer token', async () => {
    authTokenMock.verifyToken.mockReturnValue(null)
    const res = await request(buildApp()).get('/me/contexts/ctx-a/shared-filesystems')
    expect(res.status).toBe(401)
    expect(controlApiClientMock.controlApiRequest).not.toHaveBeenCalled()
  })

  it('forwards an upstream error body verbatim', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiRequest.mockRejectedValueOnce(
      new controlApiClientMock.ControlApiError('private upstream detail', 403, {
        error: { code: 'forbidden' },
      })
    )

    const response = await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems')
      .set('authorization', 'Bearer good-token')
      .set('x-correlation-id', 'shared_filesystems_ID-42')
      .expect(403)

    expect(response.body).toEqual({ error: { code: 'forbidden' } })
    expect(controlApiClientMock.controlApiRequest).toHaveBeenCalledTimes(1)
  })
})

describe('Method gating', () => {
  it('responds 405 to writes on the SFS subtree', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    const app = buildApp()

    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await request(app)
        [method]('/me/contexts/ctx-a/shared-filesystems')
        .set('authorization', 'Bearer good')
      expect(res.status).toBe(405)
    }
    for (const method of ['post', 'delete'] as const) {
      const res = await request(app)
        [method]('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files')
        .set('authorization', 'Bearer good')
      expect(res.status).toBe(405)
    }
    expect(controlApiClientMock.controlApiRequest).not.toHaveBeenCalled()
  })

  it('uses the identity-aware stream client for proxy reads', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiStreamRequest.mockResolvedValue(
      new Response('file-data', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })
    )

    const res = await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files?download=1')
      .set('authorization', 'Bearer good-token')

    expect(res.status).toBe(200)
    expect(res.body).toEqual(Buffer.from('file-data'))
    expect(controlApiClientMock.controlApiStreamRequest).toHaveBeenCalledWith(
      'GET',
      '/external/contexts/ctx-a/shared-filesystems/team-mission/proxy/files',
      {
        rawQueryString: '?download=1',
        userSessionToken: 'good-token',
        throwOnHttpError: false,
      }
    )
  })

  it('re-encodes every wildcard segment and passes the original query separately', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiStreamRequest.mockResolvedValue(
      new Response('file-data', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })
    )

    await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files/a%3Fb.txt?download=1')
      .set('authorization', 'Bearer good-token')
      .expect(200)

    expect(controlApiClientMock.controlApiStreamRequest).toHaveBeenCalledWith(
      'GET',
      '/external/contexts/ctx-a/shared-filesystems/team-mission/proxy/files/a%3Fb.txt',
      {
        rawQueryString: '?download=1',
        userSessionToken: 'good-token',
        throwOnHttpError: false,
      }
    )
  })

  it('preserves upstream error status, body, and retry headers for proxy reads', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiStreamRequest.mockResolvedValue(
      new Response(JSON.stringify({ error: 'forbidden' }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '7',
        },
      })
    )

    const res = await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files')
      .set('authorization', 'Bearer good-token')

    expect(res.status).toBe(429)
    expect(res.body).toEqual({ error: 'forbidden' })
    expect(res.headers['retry-after']).toBe('7')
  })

  it('relays no-store on an upstream 503 from a proxy read', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiStreamRequest.mockResolvedValue(
      new Response(JSON.stringify({ error: 'authority_unavailable' }), {
        status: 503,
        headers: {
          'content-type': 'application/json',
          'retry-after': '2',
          'cache-control': 'no-store',
        },
      })
    )

    const res = await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files')
      .set('authorization', 'Bearer good-token')

    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'authority_unavailable' })
    expect(res.headers['retry-after']).toBe('2')
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it('does not relay cache-control on a successful proxy read', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    controlApiClientMock.controlApiStreamRequest.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    )

    const res = await request(buildApp())
      .get('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files')
      .set('authorization', 'Bearer good-token')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    expect(res.headers['cache-control']).toBeUndefined()
  })

  it('forwards HEAD without draining an upstream response body', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)
    const getReader = vi.fn(() => {
      throw new Error('HEAD body must not be read')
    })
    const cancel = vi.fn(() => Promise.reject(new Error('upstream disconnect')))
    controlApiClientMock.controlApiStreamRequest.mockResolvedValue({
      status: 200,
      headers: new Headers({
        'content-type': 'application/octet-stream',
        'content-length': '1234',
      }),
      body: { getReader, cancel },
    } as unknown as Response)

    const res = await request(buildApp())
      .head('/me/contexts/ctx-a/shared-filesystems/team-mission/proxy/files?download=1')
      .set('authorization', 'Bearer good-token')

    expect(res.status).toBe(200)
    expect(res.headers['content-length']).toBe('1234')
    expect(getReader).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(controlApiClientMock.controlApiStreamRequest).toHaveBeenCalledWith(
      'HEAD',
      '/external/contexts/ctx-a/shared-filesystems/team-mission/proxy/files',
      {
        rawQueryString: '?download=1',
        userSessionToken: 'good-token',
        throwOnHttpError: false,
      }
    )
  })
})
