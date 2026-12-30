import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createPublicKey, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { type IncomingHttpHeaders, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
// control-api's config needs its signing keys before its modules are loaded below.
import '../../control-api/test/jwtKeys.setup.ts'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'

// The whole edge in front of a server that only records what reaches it. What the real control-api
// answers to these routes is covered by its own suites, which run through this edge.

const HEADER = 'x-evenfire-action-delegation'
const DELEGATION = 'header.payload.signature'
const RECIPE = '/workflows/sandbox/recipe'
const RUN = `${RECIPE}/runs/run-1`
const FILES = '/me/contexts/ctx/shared-filesystems'

type Method = 'get' | 'head' | 'post' | 'put'
type Route = readonly [method: Method, path: string, upstream: string, body?: object]

/** The routes that refuse a delegation. */
const REFUSING: Route[] = [
  ['get', RECIPE, `/external${RECIPE}`],
  ['get', `${RECIPE}/health`, `/external${RECIPE}/health`],
  ['get', `${RECIPE}/runs`, `/external${RECIPE}/runs?limit=20`],
  ['get', `${RUN}/artifacts`, `/external${RUN}/artifacts`],
  ['get', `${RUN}/artifacts/out.txt/download`, `/external${RUN}/artifacts/out.txt/download`],
  ['post', `${RECIPE}/trigger`, `/external${RECIPE}/trigger`, { inputs: {} }],
  [
    'post',
    '/workflow-approvals/approval-1/decide',
    '/external/workflow-approvals/approval-1/decide',
    { decision: 'deny' },
  ],
  [
    'get',
    `${FILES}/docs/proxy/v1/files`,
    '/external/contexts/ctx/shared-filesystems/docs/proxy/v1/files',
  ],
  [
    'head',
    `${FILES}/docs/proxy/v1/files`,
    '/external/contexts/ctx/shared-filesystems/docs/proxy/v1/files',
  ],
  ['post', '/me/gfs/token', '/external/gfs/token', { scopes: ['gfs.read'] }],
]

/** Some of the routes that never read it. */
const IGNORING: Route[] = [
  ['get', '/workflows', '/external/workflows'],
  ['get', '/workflow-approvals', '/external/workflow-approvals/pending?limit=20'],
  ['get', FILES, '/external/contexts/ctx/shared-filesystems'],
  ['get', '/me/gfs/resources', '/external/gfs/resources'],
  ['get', '/me/gfs/capabilities', '/external/gfs/capabilities'],
  ['put', '/me/gfs/grants', '/external/gfs/grants', {}],
]

const named = (routes: Route[]) =>
  routes.map(([method, path, ...rest]) => [`${method} ${path}`, [method, path, ...rest]] as const)

describe('an action delegation at the edge', () => {
  const previous = { ...config }
  const received: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = []
  const sessions = { v1: '', v2: '' }
  let controlApi: Server

  beforeAll(async () => {
    controlApi = createServer((req, res) => {
      received.push({ method: req.method!, url: req.url!, headers: req.headers })
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    }).listen(0, '127.0.0.1')
    await once(controlApi, 'listening')

    const { config: signer } = await import('../../control-api/src/config.js')
    const { signExternalSessionToken } =
      await import('../../control-api/src/utils/auth/externalSessionAuthToken.js')
    const { signUserSessionV2Token } =
      await import('../../control-api/src/utils/auth/userSessionV2Token.js')
    Object.assign(config, {
      controlApiBaseUrl: `http://127.0.0.1:${(controlApi.address() as AddressInfo).port}`,
      jwtPublicKey: createPublicKey(signer.sessionJwtPrivateKey)
        .export({ type: 'spki', format: 'pem' })
        .toString(),
      jwtIssuer: signer.jwtIssuer,
      jwtAudience: signer.jwtAudience,
    })
    const email = 'member@example.test'
    sessions.v1 = signExternalSessionToken({
      userId: randomUUID(),
      email,
      teamId: randomUUID(),
      role: 'member',
      authGeneration: 1,
    })
    sessions.v2 = signUserSessionV2Token({
      sub: randomUUID(),
      sid: randomUUID(),
      jti: randomUUID(),
      sv: 1,
      email,
      auth_time: Math.floor(Date.now() / 1000),
      amr: ['pwd'],
    })
  })
  afterAll(async () => {
    Object.assign(config, previous)
    controlApi.closeAllConnections()
    await new Promise(resolve => controlApi.close(resolve))
  })
  beforeEach(() => {
    received.length = 0
  })

  function send(
    [method, path, , body]: Route,
    session: string,
    delegation?: string | string[],
    headers: Record<string, string> = { 'idempotency-key': 'key-1' }
  ) {
    const pending = request(createApp())
      [method](`/api/v1${path}`)
      .set({ authorization: `Bearer ${session}`, ...headers })
    if (delegation !== undefined) pending.set(HEADER, delegation as string)
    return body ? pending.send(body) : pending
  }

  describe.each(['v1', 'v2'] as const)('with a %s session', contract => {
    it.each(named(REFUSING))('is refused by %s before it reaches control-api', async (_, route) => {
      for (const delegation of [
        DELEGATION,
        '',
        [DELEGATION, DELEGATION],
        `${DELEGATION},${DELEGATION}`,
        'x'.repeat(4097),
      ]) {
        const answer = await send(route, sessions[contract], delegation)
        expect(answer.status).toBe(400)
        if (route[0] !== 'head') expect(answer.body).toEqual({ error: 'invalid_action_delegation' })
      }
      expect(received).toEqual([])
    })

    it.each(named(REFUSING))('is not needed by %s', async (_, route) => {
      expect((await send(route, sessions[contract])).status).toBe(200)
      expect(received.map(({ method, url }) => [method.toLowerCase(), url])).toEqual([
        [route[0], route[2]],
      ])
      expect(received[0]!.headers['x-user-session-token']).toBe(sessions[contract])
      expect(received[0]!.headers).not.toHaveProperty(HEADER)
    })

    it.each(named(IGNORING))('is ignored by %s, which does not relay it', async (_, route) => {
      expect((await send(route, sessions[contract], DELEGATION)).status).toBe(200)
      expect(received.map(({ method, url }) => [method.toLowerCase(), url])).toEqual([
        [route[0], route[2]],
      ])
      expect(received[0]!.headers).not.toHaveProperty(HEADER)
    })
  })

  it('is refused after what the edge already checked of the request', async () => {
    const of = (path: string, body?: object): Route => ['post', path, '', body]
    const answers = [
      await send(of(`${RECIPE}/trigger`, {}), 'no session', DELEGATION),
      await send(of(`${RECIPE}/trigger`, {}), sessions.v2, DELEGATION, {}),
      await send(
        of('/workflow-approvals/a/decide', { decision: 'maybe' }),
        sessions.v2,
        DELEGATION
      ),
      await send(of(`${FILES}/docs/proxy/v1/files`), sessions.v2, DELEGATION),
    ]
    expect(answers.map(({ status, body }) => [status, body.error])).toEqual([
      [401, 'Unauthorized'],
      [400, 'Idempotency-Key header is required'],
      [400, "decision must be 'approve' or 'deny'"],
      [405, 'Method Not Allowed'],
    ])
    expect(received).toEqual([])
  })

  it('has no route to resume a run, which still takes one in control-api', async () => {
    const resume: Route = ['post', `${RUN}/resume`, '', {}]
    for (const delegation of [undefined, DELEGATION]) {
      expect((await send(resume, sessions.v2, delegation)).status).toBe(404)
    }
    expect(received).toEqual([])
  })
})
