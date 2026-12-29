import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { createPublicKey, randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { PROFILE_SESSION_COOKIE } from '../src/sessionCookie.js'
import {
  type ControlApiServiceGate,
  SERVICE_AUTH_REFUSAL_HEADER,
  startControlApiServiceGate,
} from './helpers/controlApiServiceGate.js'

// The whole edge, whose service credential control-api's own gate refuses. The members' sessions
// and passwords are fine, so no route may answer as if they were not.

const USER_ID = randomUUID()
const ID = randomUUID()
const RESOURCE_ID = 'a'.repeat(32)
const BASE64URL_43 = 'b'.repeat(43)
const ORIGIN = 'https://profile.example.test'

let gate: ControlApiServiceGate
let session: string
const previous = { ...config }

beforeAll(async () => {
  gate = await startControlApiServiceGate()
  const controlApi = await import('../../control-api/src/config.js')
  const { signExternalSessionToken } =
    await import('../../control-api/src/utils/auth/externalSessionAuthToken.js')
  Object.assign(config, {
    controlApiBaseUrl: gate.baseUrl,
    corsOrigin: [ORIGIN],
    jwtPublicKey: createPublicKey(controlApi.config.sessionJwtPrivateKey)
      .export({ type: 'spki', format: 'pem' })
      .toString(),
    jwtIssuer: controlApi.config.jwtIssuer,
    jwtAudience: controlApi.config.jwtAudience,
  })
  session = signExternalSessionToken({
    userId: USER_ID,
    email: 'member@example.test',
    teamId: ID,
    role: 'admin',
    authGeneration: 1,
  })
})
afterAll(async () => {
  Object.assign(config, previous)
  vi.restoreAllMocks()
  await gate.close()
})
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head'

function call(app: Express, method: Method, path: string, body: object, signedIn = true) {
  // The health route is the only one mounted outside the API prefix.
  const prefix = path.startsWith('/health') ? '' : '/api/v1'
  const req = request(app)[method](`${prefix}${path}`)
  if (signedIn) req.set('authorization', `Bearer ${session}`)
  return method === 'get' || method === 'head' ? req : req.send(body)
}

const LINK = { token: 'fixture-flow-token', email: 'member@example.test' }

describe('a refused service credential is an outage of the edge', () => {
  it.each<[string, Method, string, object, boolean]>([
    // These give a meaning of their own to a failed call.
    [
      'password login',
      'post',
      '/auth/password-login',
      { email: 'member@example.test', password: 'fixture-password' },
      false,
    ],
    [
      'password change',
      'put',
      '/me/password',
      { currentPassword: 'fixture-password', newPassword: 'fixture-password-2' },
      true,
    ],
    ['the profile', 'get', '/me', {}, true],
    ['the renewal', 'post', '/auth/session/renew', {}, true],
    ['accepting an invitation', 'post', '/invitations/accept', LINK, false],
    ['reading an invitation link', 'get', '/invitations/token/fixture-flow-token', {}, false],
    [
      'setting a password with an invitation link',
      'post',
      '/invitations/password',
      { ...LINK, invitationId: ID, password: 'fixture-password' },
      false,
    ],
    ['authorizing the Desktop', 'post', '/invitations/desktop-authorization', {}, true],
    // These relay it: through the global handler, through GFS's own relay, and the shared
    // filesystem proxy, which returns failed responses instead of throwing them.
    ['the logout', 'post', '/auth/logout', {}, true],
    ['a workflow list', 'get', '/workflows', {}, true],
    ['a GFS read', 'get', '/me/gfs/grants', {}, true],
    [
      'the shared filesystem proxy',
      'get',
      '/me/contexts/ctx/shared-filesystems/share/proxy/file.txt',
      {},
      true,
    ],
  ])('%s', async (_name, method, path, body, signedIn) => {
    gate.reached.length = 0

    const response = await call(createApp(), method, path, body, signedIn)

    expect(gate.reached).toHaveLength(1)
    expect(response.status).toBe(503)
    expect(response.body).toMatchObject({ error: 'authority_unavailable' })
    expect(response.headers).toMatchObject({ 'retry-after': '2', 'cache-control': 'no-store' })
    expect(response.headers).not.toHaveProperty(SERVICE_AUTH_REFUSAL_HEADER)
  })

  it.each<[string, Method, string, object, string]>([
    ['opening the GFS watch', 'get', '/me/gfs/watch?k=', {}, 'watch_reopen'],
    [
      'changing the keys of the GFS watch',
      'put',
      '/me/gfs/watch',
      { connId: 'f'.repeat(32), seq: 1, keys: [] },
      'watch_reopen',
    ],
    ['the sign-in methods', 'get', '/auth/methods', {}, 'methods_unavailable'],
    [
      "Profile UI's sign-in with a provider",
      'post',
      '/oidc/profile-flow/complete',
      { state: BASE64URL_43, code: 'code', browserBinding: BASE64URL_43 },
      'oidc_unavailable',
    ],
    [
      "the Desktop's redeem",
      'post',
      '/oidc/desktop-sign-in/redeem',
      { code: BASE64URL_43, codeVerifier: BASE64URL_43 },
      'session_issuance_temporarily_unavailable',
    ],
  ])('%s keeps its own 503', async (_name, method, path, body, error) => {
    gate.reached.length = 0

    const response = await call(createApp(), method, path, body)

    expect(gate.reached).toHaveLength(1)
    expect(response.status).toBe(503)
    expect(response.body).toEqual({ error })
  })

  it("leaves the caller's cookie in place on a renewal", async () => {
    const response = await request(createApp())
      .post('/api/v1/auth/session/renew')
      .set('cookie', `${PROFILE_SESSION_COOKIE}=${session}`)
      .set('origin', ORIGIN)

    expect(response.status).toBe(503)
    expect(response.headers['set-cookie']).toBeUndefined()
  })

  type Layer = {
    route?: { path: string | string[]; methods: Record<string, boolean> }
    handle?: { stack?: Layer[] }
  }
  function routesOf(stack: Layer[]): Array<[Method, string]> {
    return stack.flatMap(({ route, handle }) =>
      route
        ? [route.path].flat().flatMap(path =>
            Object.keys(route.methods)
              .filter(method => method !== '_all')
              .map(method => [method as Method, path] as [Method, string])
          )
        : routesOf(handle?.stack ?? [])
    )
  }

  /** control-api serves these without a service credential, so its refusal does not reach them. */
  const PUBLIC = [
    'get /oauth-callback/remote/:serverName/:installNonce?',
    'get /oauth-callback/:oauthClientId',
    'get /.well-known/evenfire-mcp-client',
  ]
  /** Why each route that never calls control-api does not. */
  const LOCAL: Record<string, string> = {
    'get /health': "the edge's own liveness",
    'get /desktop/environment': "built from the edge's configuration",
    'get /desktop/release': 'built from the release manifest',
    'head /me/gfs/watch': 'refused with 405: a HEAD would open a stream',
  }
  /** Bodies of the routes whose validation refuses the common one. */
  const OWN_BODY: Record<string, object> = {
    'post /workflow-approval-mediums/challenges/:challengeId/confirm': { code: '123456' },
  }

  it('answers 503 on every route but the public and the local ones', async () => {
    const app = createApp()
    // One body that the other routes' own validation accepts.
    const body = {
      ...LINK,
      password: 'fixture-password',
      currentPassword: 'fixture-password',
      newPassword: 'fixture-password-2',
      name: 'name',
      displayName: 'name',
      role: 'member',
      invitationId: ID,
      teamId: ID,
      teams: [{ teamId: ID, role: 'member' }],
      reason: 'reason',
      decision: 'approve',
      hostRefs: ['none'],
      state: BASE64URL_43,
      code: BASE64URL_43,
      codeVerifier: BASE64URL_43,
      browserBinding: BASE64URL_43,
      connId: 'f'.repeat(32),
      seq: 1,
      keys: [],
      inputs: {},
      medium: 'telegram',
      targetId: ID,
    }
    const routes = routesOf((app as unknown as { _router: { stack: Layer[] } })._router.stack)
    const names = routes.map(([method, path]) => `${method} ${path}`)
    expect(names).toEqual(expect.arrayContaining(PUBLIC))

    const local = new Set<string>()
    const wrong: string[] = []
    for (const [method, path] of routes) {
      const name = `${method} ${path}`
      if (PUBLIC.includes(name)) continue
      const url = path
        .replace(/:(resourceId|rid)\b/g, RESOURCE_ID)
        .replace(/:\w+(\([^)]*\))?\??/g, ID)
        .replace(/\*/g, 'x')
      gate.reached.length = 0
      const response = await call(app, method, `${url}?q=x`, OWN_BODY[name] ?? body).set(
        'idempotency-key',
        ID
      )
      if (gate.reached.length === 0) local.add(name)
      else if (response.status !== 503) wrong.push(`${name} -> ${response.status}`)
    }

    expect(wrong).toEqual([])
    // Exact, so a route that stops at its own validation cannot pass unexercised.
    expect([...local].sort()).toEqual(Object.keys(LOCAL).sort())
  }, 60_000)
})
