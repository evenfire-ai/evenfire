import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { externalRestPublicErrorHandler } from '../src/app.js'
import { ControlApiError } from '../src/controlApiClient.js'
import { createRpcRouter } from '../src/routes/rpc.js'

const rpcServiceMock = vi.hoisted(() => ({
  issueRpcAccessToken: vi.fn(),
  issueResourceToken: vi.fn(),
}))
vi.mock('../src/services/rpcService.js', () => rpcServiceMock)

const authTokenMock = vi.hoisted(() => ({ verifyToken: vi.fn() }))
vi.mock('../src/authToken.js', () => authTokenMock)

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use(createRpcRouter())
  app.use(externalRestPublicErrorHandler)
  return app
}

const rpcDenialReasons = [
  'invalid_host_refs',
  'sandbox_ui_host_ref_required',
  'sandbox_ui_scope_required',
  'sandbox_ui_host_ref_exclusive',
  'host_access_denied',
  'no_permitted_scopes',
] as const

describe('routes/rpc /rpc/token', () => {
  beforeEach(() => {
    rpcServiceMock.issueRpcAccessToken.mockReset()
    authTokenMock.verifyToken.mockReset()
    authTokenMock.verifyToken.mockReturnValue({
      userId: 'u1',
      email: 'u@example.com',
      teamId: null,
      role: 'member',
      exp: 9_999_999_999,
    })
  })

  it.each(rpcDenialReasons)(
    'relays the control-api denial reason %s instead of a generic 403',
    async reason => {
      rpcServiceMock.issueRpcAccessToken.mockResolvedValue({ error: reason })

      const res = await request(buildApp())
        .post('/rpc/token')
        .set('authorization', 'Bearer session-xyz')
        .send({ scopes: ['host:status:read'], hostRefs: ['pro-agent'] })

      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: reason })
    }
  )

  it('returns the issued token on success', async () => {
    rpcServiceMock.issueRpcAccessToken.mockResolvedValue({
      token: 't',
      accessScope: 'user',
      teamId: null,
      scopes: ['host:message:invoke'],
      hostRefs: ['pro-agent'],
      expiresInSeconds: 300,
    })

    const res = await request(buildApp())
      .post('/rpc/token')
      .set('authorization', 'Bearer session-xyz')
      .send({ scopes: ['host:message:invoke'], hostRefs: ['pro-agent'] })

    expect(res.status).toBe(200)
    expect(res.body.token).toBe('t')
    expect(rpcServiceMock.issueRpcAccessToken).toHaveBeenCalledWith(
      'session-xyz',
      ['host:message:invoke'],
      ['pro-agent']
    )
  })
})

describe('routes/rpc /rpc/resource-token', () => {
  const resource = { kind: 'host', ref: 'pro-agent' }
  const ask = (body: object = { resource }) =>
    request(buildApp())
      .post('/rpc/resource-token')
      .set('authorization', 'Bearer session-xyz')
      .set('x-evenfire-client-version', '2.1.0')
      .send(body)

  beforeEach(() => {
    rpcServiceMock.issueResourceToken.mockReset()
    authTokenMock.verifyToken.mockReset()
    authTokenMock.verifyToken.mockReturnValue({ userId: 'u1' })
  })

  it('forwards the whole body and returns the token, not to be cached', async () => {
    const issued = { token: 't', resource, expiresInSeconds: 120 }
    rpcServiceMock.issueResourceToken.mockResolvedValue(issued)
    const requestBody = { resource, resources: [resource] }

    const res = await ask(requestBody)

    expect(res.status).toBe(200)
    expect(res.body).toEqual(issued)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(rpcServiceMock.issueResourceToken).toHaveBeenCalledWith({
      sessionToken: 'session-xyz',
      requestBody,
      clientVersion: '2.1.0',
    })
  })

  it.each([
    [400, { error: 'invalid_resource' }],
    [401, { error: { code: 'invalid_session' } }],
    [403, { error: 'session_v2_required' }],
    [403, { error: 'resource_access_denied' }],
    [503, { error: 'session_backend_unavailable', retryAfterSeconds: 2 }],
  ])('relays a control-api %i with its code: %j', async (status, body) => {
    rpcServiceMock.issueResourceToken.mockRejectedValue(
      new ControlApiError('POST /external/rpc/resource-token failed', status, body)
    )
    const res = await ask()
    expect(res.status).toBe(status)
    expect(res.body).toEqual(body)
  })

  it('answers 401 to a session token that does not verify, without asking control-api', async () => {
    authTokenMock.verifyToken.mockReturnValue(null)
    const res = await ask()
    expect(res.status).toBe(401)
    expect(rpcServiceMock.issueResourceToken).not.toHaveBeenCalled()
  })
})
