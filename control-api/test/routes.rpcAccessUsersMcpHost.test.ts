import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { config } from '../src/config.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createRpcAccessUsersRouter } from '../src/routes/rpc-access/users.js'
import { DirectRunBindingConflictError } from '../src/services/tracing/directRunAttributionBindingService.js'
import { signRpcAccessToken } from '../src/utils/auth/rpcAuthToken.js'
import {
  EMPTY_HOST_ACCESS_STATE,
  type HostAccessState,
  memberState,
} from './fixtures/hostAccessModel.js'
import { createFakeOperationalGateway } from './helpers/fakeOperationalGateway.js'
import { hostAccessDb } from './helpers/hostAccessDb.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

/**
 * HTTP-level tests for the authorization gate on:
 *
 *   GET /rpc/access/users/:userId/mcp-hosts/:hostRef
 *
 * This file locks down the HANDLER contract so a future refactor cannot
 * silently re-introduce a missing-authorization 403 without us noticing.
 *
 * The HANDLER implements THREE independent authorization checks after the
 * auth middleware has passed:
 *
 *   1. the user enters the Host, directly or through any of their teams
 *   2. Host CRD exists
 *   3. Host is enabled         (checked via host.spec.enabled !== false)
 *
 * Middleware-level tests (token validity, user match, host match) already
 * live in middleware.rpcAccessAuth.test.ts — we bypass the middleware here
 * via vi.mock so the tests stay focused and fast. Any breakage in the
 * middleware itself is caught by its own suite.
 */

const svc = vi.hoisted(() => ({
  getUserAgents: vi.fn(),
  getUserContexts: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => svc)

const rateLimiterMock = vi.hoisted(() => ({
  checkAndIncrement: vi.fn(),
}))

vi.mock('../src/services/rateLimiterService.js', () => rateLimiterMock)

// Bypass the middleware chain — we are testing the handler logic specifically.
// The middleware's own tests live in middleware.rpcAccessAuth.test.ts.
//
// NOTE: because requireValidHostAccessToken is stubbed to a pass-through
// here, the route's scope ALLOW-LIST is NOT exercised by this file. The
// genuine scope-gate assertions (including that a `host:model:write`-only
// token — the R2 per-session model-selector flow — is accepted, and that a
// `mcp:servers:list`-only token is still rejected) run against the REAL
// middleware + REAL signed tokens in routes.profile.test.ts.
//
// The stub is steerable per test through `authState`, always reset in
// afterEach: `claims` overrides fields the stub would otherwise derive from the
// URL (so `sub` / `hostRefs` can be made to disagree with it), `omitClaims`
// lets the request through with no `rpcAuth` at all, and `realMiddleware`
// delegates to the REAL middleware so a genuine scope denial can be observed.
const authState = vi.hoisted(() => ({
  claims: {} as Record<string, unknown>,
  omitClaims: false,
  realMiddleware: false,
}))

vi.mock('../src/middleware/rpcAccessAuth.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/middleware/rpcAccessAuth.js')>()
  type StubReq = { params: Record<string, string>; rpcAuth?: Record<string, unknown> }
  const stubAuth = (req: StubReq, next: () => void) => {
    if (!authState.omitClaims) {
      // The verified-claims shape `verifyRpcAccessToken` returns, so the route can sign
      // its Host edge assertion from them.
      const nowSeconds = Math.floor(Date.now() / 1000)
      req.rpcAuth = {
        typ: 'user',
        accessScope: 'user',
        teamId: null,
        scopes: ['host:message:invoke'],
        jti: 'stub-rpc-token',
        iat: nowSeconds,
        exp: nowSeconds + 300,
        ...req.rpcAuth,
        sub: req.params.userId,
        hostRefs: [req.params.hostRef],
        ...authState.claims,
      }
    }
    next()
  }
  return {
    refuseUserToken: actual.refuseUserToken,
    requireValidRpcAccessToken:
      (...args: Parameters<typeof actual.requireValidRpcAccessToken>) =>
      (req: StubReq, res: unknown, next: () => void) =>
        authState.realMiddleware
          ? actual.requireValidRpcAccessToken(...args)(req as never, res as never, next)
          : stubAuth(req, next),
    requireValidHostAccessToken:
      (...args: Parameters<typeof actual.requireValidHostAccessToken>) =>
      (req: StubReq, res: unknown, next: () => void) =>
        authState.realMiddleware
          ? actual.requireValidHostAccessToken(...args)(req as never, res as never, next)
          : stubAuth(req, next),
    requireRpcTokenUserMatch:
      (paramName = 'userId') =>
      (
        req: { params: Record<string, string>; rpcAuth?: Record<string, unknown> },
        res: { status: (status: number) => { json: (body: unknown) => void } },
        next: () => void
      ) => {
        if (req.rpcAuth?.sub !== req.params[paramName]) {
          res.status(403).json({ error: 'Forbidden' })
          return
        }
        next()
      },
    requireRpcTokenHostMatch:
      (paramName = 'hostRef') =>
      (
        req: { params: Record<string, string>; rpcAuth?: Record<string, unknown> },
        res: { status: (status: number) => { json: (body: unknown) => void } },
        next: () => void
      ) => {
        const hostRefs = req.rpcAuth?.hostRefs
        if (!Array.isArray(hostRefs) || !hostRefs.includes(req.params[paramName])) {
          res.status(403).json({ error: 'Forbidden' })
          return
        }
        next()
      },
  }
})

const USER_ID = '00000000-0000-4000-8000-000000000001'

let access: HostAccessState = EMPTY_HOST_ACCESS_STATE

/** What the database holds about `USER_ID` for the apps built afterwards. */
function grant(grants: Parameters<typeof memberState>[1]) {
  access = memberState(USER_ID, grants)
}

afterEach(() => {
  access = EMPTY_HOST_ACCESS_STATE
  authState.claims = {}
  authState.omitClaims = false
  authState.realMiddleware = false
})

type HostCRD = { metadata: { name: string }; spec?: { enabled?: boolean } }

function buildApp(hosts: HostCRD[], rpcAuth?: { teamId: string | null }, bindingBudgetMs?: number) {
  const { gateway, calls: gatewayCalls } = createFakeOperationalGateway({ objects: { hosts } })
  const db = { query: vi.fn(hostAccessDb(access).query) }
  const bindingService = { bind: vi.fn() }
  const app = express()
  if (rpcAuth) {
    // Simulate what the auth middleware does: attach rpcAuth to req
    app.use((req: express.Request & { rpcAuth?: unknown }, _res, next) => {
      req.rpcAuth = rpcAuth
      next()
    })
  }
  app.use(
    createRpcAccessUsersRouter(gateway as unknown as K8sGateway, {
      bindingService,
      bindingBudgetMs,
      db,
    })
  )
  return { app, db, gatewayCalls, bindingService }
}

// Pinned literally on purpose: rpc-proxy reads this exact header name, so the
// test must fail if the exported constant is ever renamed.
const DENIAL_HEADER = 'x-host-access-denial-reason'

const DIRECT_BINDING_BODY = {
  runId: '00000000-0000-4000-8000-000000000123',
  sessionId: 'session-a',
  origin: 'direct_chat',
}

describe('POST /rpc/access/users/:userId/mcp-hosts/:hostRef — atomic access and binding', () => {
  it('authorizes once, derives identity from verified claims, and records the binding without a team', async () => {
    const userId = USER_ID
    const teamId = '00000000-0000-4000-8000-000000000002'
    grant({ direct: ['host-a'] })
    const { app, bindingService } = buildApp(
      [{ metadata: { name: 'host-a' }, spec: { enabled: true } }],
      { teamId }
    )
    bindingService.bind.mockResolvedValue({
      runId: DIRECT_BINDING_BODY.runId,
      status: 'created',
      createdAt: '2026-07-16T10:00:00.000Z',
    })

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send(DIRECT_BINDING_BODY)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({
          userId,
          hostRef: 'host-a',
          url: 'http://host-a.mcp-host.svc.cluster.local:8080',
          bindingStatus: 'recorded',
          edgeAssertion: expect.any(String),
        })
      })

    expect(bindingService.bind).toHaveBeenCalledWith({
      ...DIRECT_BINDING_BODY,
      hostRef: 'host-a',
      identityIssuer: expect.any(String),
      actorHumanSub: userId,
      userId,
      teamId: null,
    })
  })

  it('rejects body-supplied identity and never records a binding', async () => {
    const userId = USER_ID
    grant({ direct: ['host-a'] })
    const { app, bindingService } = buildApp([
      { metadata: { name: 'host-a' }, spec: { enabled: true } },
    ])

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send({ ...DIRECT_BINDING_BODY, userId })
      .expect(400)

    expect(bindingService.bind).not.toHaveBeenCalled()
  })

  it('fails closed before binding when the directory grant is absent', async () => {
    const userId = USER_ID
    grant({})
    const { app, bindingService, gatewayCalls } = buildApp([
      { metadata: { name: 'host-a' }, spec: { enabled: true } },
    ])

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send(DIRECT_BINDING_BODY)
      .expect(403)
      .expect(DENIAL_HEADER, 'directory_grant_missing')

    expect(gatewayCalls).toEqual([])
    expect(bindingService.bind).not.toHaveBeenCalled()
  })

  it('uses the route-local 2 KiB body ceiling', async () => {
    const userId = USER_ID
    grant({ direct: ['host-a'] })
    const { app, bindingService } = buildApp([
      { metadata: { name: 'host-a' }, spec: { enabled: true } },
    ])

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send({ ...DIRECT_BINDING_BODY, sessionId: 'x'.repeat(3_000) })
      .expect(413)

    expect(bindingService.bind).not.toHaveBeenCalled()
  })

  it('returns an available Host connection when binding storage is transiently unavailable', async () => {
    const userId = USER_ID
    grant({ direct: ['host-a'] })
    const { app, bindingService } = buildApp([
      { metadata: { name: 'host-a' }, spec: { enabled: true } },
    ])
    bindingService.bind.mockRejectedValue(new Error('storage unavailable'))

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send(DIRECT_BINDING_BODY)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          userId,
          hostRef: 'host-a',
          bindingStatus: 'unavailable',
        })
      })
  })

  it('returns 409 when immutable attribution already exists for the run ID', async () => {
    const userId = USER_ID
    grant({ direct: ['host-a'] })
    const { app, bindingService } = buildApp([
      { metadata: { name: 'host-a' }, spec: { enabled: true } },
    ])
    bindingService.bind.mockRejectedValue(new DirectRunBindingConflictError())

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send(DIRECT_BINDING_BODY)
      .expect(409)
      .expect({ error: 'direct_run_binding_conflict' })
  })

  it('does not wait for the tracing statement timeout when a binding stalls', async () => {
    const userId = USER_ID
    grant({ direct: ['host-a'] })
    const { app, bindingService } = buildApp(
      [{ metadata: { name: 'host-a' }, spec: { enabled: true } }],
      undefined,
      5
    )
    bindingService.bind.mockImplementation(() => new Promise(() => undefined))

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/host-a`)
      .send(DIRECT_BINDING_BODY)
      .expect(200)
      .expect(({ body }) => {
        expect(body.bindingStatus).toBe('unavailable')
      })
  })
})

describe('GET /rpc/access/users/:userId/mcp-hosts/:hostRef — happy path', () => {
  beforeEach(() => {
    rateLimiterMock.checkAndIncrement.mockReset()
    rateLimiterMock.checkAndIncrement.mockResolvedValue({
      allowed: true,
      remaining: 29,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
      count: 1,
      backendAvailable: true,
    })
  })

  it('returns 200 with connection URL when user has row AND host exists AND host is not disabled', async () => {
    const userId = USER_ID
    const hostRef = 'product'

    grant({ direct: ['product', 'chatllm'] })

    const { app, db, gatewayCalls } = buildApp([
      { metadata: { name: 'product' }, spec: {} },
      { metadata: { name: 'chatllm' }, spec: {} },
    ])

    const res = await request(app)
      .get(`/rpc/access/users/${userId}/mcp-hosts/${hostRef}`)
      .expect(200)

    expect(res.body).toMatchObject({
      userId,
      hostRef,
      url: expect.stringContaining(hostRef),
    })
    expect(db.query).toHaveBeenCalledExactlyOnceWith(expect.any(String), [userId, hostRef])
    expect(gatewayCalls).toEqual([
      expect.objectContaining({
        method: 'getResourceExact',
        plural: 'hosts',
        namespace: config.hostsNamespace,
        name: hostRef,
      }),
    ])
  })

  it('returns 200 when host has spec.enabled=true explicitly', async () => {
    grant({ direct: ['chatllm'] })
    const { app } = buildApp([{ metadata: { name: 'chatllm' }, spec: { enabled: true } }])
    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/chatllm`).expect(200)
  })

  it('returns 200 when user has MULTIPLE agents and the target is one of them', async () => {
    grant({ direct: ['allinone', 'chatllm', 'product', 'researcher'] })
    const { app } = buildApp([
      { metadata: { name: 'allinone' }, spec: {} },
      { metadata: { name: 'chatllm' }, spec: {} },
      { metadata: { name: 'product' }, spec: {} },
    ])
    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/allinone`).expect(200)
  })

  it('returns 200 for hostRef with hyphens (kebab-case agent names)', async () => {
    grant({ direct: ['multi-word-agent'] })
    const { app } = buildApp([{ metadata: { name: 'multi-word-agent' }, spec: {} }])
    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/multi-word-agent`).expect(200)
  })
})

describe('removed Host sub-paths are not served', () => {
  it('answers 404 for message-resolution and artifact-read, and 200 for the parent path', async () => {
    const userId = USER_ID
    const hostRef = 'host-a'
    grant({ direct: [hostRef] })
    const { app, db } = buildApp([{ metadata: { name: hostRef }, spec: { enabled: true } }])

    await request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/${hostRef}/message-resolution`)
      .send({ content: 'hi' })
      .expect(404)
    await request(app)
      .get(`/rpc/access/users/${userId}/mcp-hosts/${hostRef}/artifact-read`)
      .expect(404)
    expect(db.query).not.toHaveBeenCalled()

    const parent = await request(app)
      .get(`/rpc/access/users/${userId}/mcp-hosts/${hostRef}`)
      .expect(200)
    expect(parent.body).toEqual({
      userId,
      hostRef,
      url: `http://${hostRef}.${config.hostsNamespace}.svc.cluster.local:8080`,
      edgeAssertion: expect.any(String),
    })
    expect(db.query).toHaveBeenCalledOnce()
  })
})

describe('GET /rpc/access/users/:userId/mcp-hosts/:hostRef — CHECK #1 (the user enters the Host, directly or through a team)', () => {
  it("returns 403 'Forbidden' when the user has no grant of any kind", async () => {
    const userId = USER_ID
    const hostRef = 'product'

    grant({})

    // Even though the host exists, the access check fires first and blocks
    const { app } = buildApp([{ metadata: { name: 'product' }, spec: {} }])

    const res = await request(app)
      .get(`/rpc/access/users/${userId}/mcp-hosts/${hostRef}`)
      .expect(403)

    // The reason travels out of band so the body below can stay byte-identical.
    expect(res.headers[DENIAL_HEADER]).toBe('directory_grant_missing')

    // CRITICAL contract: the response body MUST be exactly {"error":"Forbidden"}.
    // The Desktop App error "No permitted scopes/hostRefs for requested RPC token"
    // is a CLIENT-SIDE translation of this 21-byte backend response. If you
    // change this shape, update the client translation too, or users will see
    // misleading errors like in this incident.
    expect(res.body).toEqual({ error: 'Forbidden' })
    // 21 bytes is the nginx gateway log signature of this specific error path.
    // The body is {"error":"Forbidden"} = 21 bytes exactly. This is the literal
    // "21" column we saw in the production nginx logs during incident triage.
    expect(Buffer.byteLength(JSON.stringify(res.body), 'utf-8')).toBe(21)
  })

  it('returns 403 when user has OTHER agents but not the requested one', async () => {
    grant({ direct: ['chatllm'] })
    const { app } = buildApp([{ metadata: { name: 'product' }, spec: {} }])
    const res = await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/product`).expect(403)
    expect(res.body).toEqual({ error: 'Forbidden' })
    expect(res.headers[DENIAL_HEADER]).toBe('directory_grant_missing')
  })

  it("is an exact-string match (no substring bypass) — user with 'allinone' cannot access 'allinone2'", async () => {
    grant({ direct: ['allinone'] })
    const { app } = buildApp([{ metadata: { name: 'allinone2' }, spec: {} }])
    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/allinone2`).expect(403)
  })

  it('fires the access check BEFORE the host CRD check (short-circuit order)', async () => {
    // No grant + existing host → should fail at check #1, not #2
    grant({})
    const { app, gatewayCalls } = buildApp([{ metadata: { name: 'product' }, spec: {} }])

    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/product`).expect(403)

    // This is a performance guarantee (skip the K8s roundtrip when DB already rejected).
    expect(gatewayCalls).toEqual([])
  })
})

describe('GET /rpc/access/users/:userId/mcp-hosts/:hostRef — CHECK #2 (Host CRD must exist)', () => {
  it('returns 403 when the Host CRD does not exist, even if user_agents has the row (orphan protection)', async () => {
    // This is exactly the orphan 'researcher' case we found in prod — the DB
    // has a user_agents row but no corresponding Host CRD exists.
    grant({ direct: ['researcher'] })
    const { app } = buildApp([
      { metadata: { name: 'chatllm' }, spec: {} },
      { metadata: { name: 'product' }, spec: {} },
    ])

    const res = await request(app)
      .get(`/rpc/access/users/${USER_ID}/mcp-hosts/researcher`)
      .expect(403)
    expect(res.body).toEqual({ error: 'Forbidden' })
    expect(res.headers[DENIAL_HEADER]).toBe('host_missing')
  })
})

describe('GET /rpc/access/users/:userId/mcp-hosts/:hostRef — CHECK #3 (host must not be disabled)', () => {
  it('returns 403 when host.spec.enabled === false (kill switch)', async () => {
    grant({ direct: ['product'] })
    const { app } = buildApp([
      { metadata: { name: 'product' }, spec: { enabled: false } }, // DISABLED
    ])
    const res = await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/product`).expect(403)
    expect(res.body).toEqual({ error: 'Forbidden' })
    expect(res.headers[DENIAL_HEADER]).toBe('host_disabled')
  })

  it('returns 200 when spec.enabled is undefined (default permissive, the common case)', async () => {
    // This is exactly how 'product' and 'allinone' are configured in prod —
    // no explicit enabled field, which must behave as enabled=true.
    grant({ direct: ['product'] })
    const { app } = buildApp([{ metadata: { name: 'product' }, spec: {} }])
    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/product`).expect(200)
  })

  it('returns 200 when spec itself is undefined', async () => {
    grant({ direct: ['product'] })
    const { app } = buildApp([
      { metadata: { name: 'product' } }, // no spec at all
    ])
    await request(app).get(`/rpc/access/users/${USER_ID}/mcp-hosts/product`).expect(200)
  })
})

describe('/rpc/access/users/:userId/mcp-hosts/:hostRef — error propagation', () => {
  const kube = new TemporaryKubernetesApi()
  const path = `/rpc/access/users/${USER_ID}/mcp-hosts/product`

  beforeAll(async () => {
    await kube.start()
    kube.put('hosts', config.hostsNamespace, { metadata: { name: 'product' }, spec: {} })
  })

  afterAll(() => kube.close())

  afterEach(() => {
    kube.answerReads = null
    vi.restoreAllMocks()
  })

  /** The route over the production gateway and error handler. */
  function buildAppOnKubernetes(db = hostAccessDb(memberState(USER_ID, { direct: ['product'] }))) {
    const app = express()
    app.use(
      createRpcAccessUsersRouter(gatewayTo(kube), {
        bindingService: { bind: vi.fn(async () => ({}) as never) },
        db,
      })
    )
    app.use(clerumErrorHandler)
    return app
  }

  const send = (app: express.Express, method: 'GET' | 'POST') =>
    method === 'GET' ? request(app).get(path) : request(app).post(path).send(DIRECT_BINDING_BODY)

  it('returns 500 when the access query throws (e.g. DB connection lost)', async () => {
    const app = buildAppOnKubernetes({
      query: async () => {
        throw new Error('postgres down')
      },
    })
    await request(app).get(path).expect(500)
  })

  it.each([
    { method: 'GET', kubernetes: 403, status: 403 },
    { method: 'POST', kubernetes: 403, status: 403 },
    { method: 'GET', kubernetes: 429, status: 429 },
    { method: 'GET', kubernetes: 500, status: 500 },
    { method: 'POST', kubernetes: 500, status: 500 },
  ] as const)(
    '$method answers $status without a denial reason when Kubernetes answers $kubernetes',
    async ({ method, kubernetes, status }) => {
      const app = buildAppOnKubernetes()
      kube.answerReads = response => {
        response.writeHead(kubernetes, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ kind: 'Status', code: kubernetes }))
      }
      const failed = await send(app, method)
      expect(failed.status).toBe(status)
      expect(failed.headers[DENIAL_HEADER]).toBeUndefined()

      // Positive control: the same app resolves the Host once Kubernetes answers.
      kube.answerReads = null
      await send(app, method).expect(200)
    }
  )

  it.each(['GET', 'POST'] as const)(
    '%s answers 500 when Kubernetes does not answer within 5 seconds',
    async method => {
      const app = buildAppOnKubernetes()
      kube.answerReads = () => {}
      // The production deadline, shortened: the rest of the wait is the real one.
      const timeout = AbortSignal.timeout.bind(AbortSignal)
      const deadlines = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50))

      const outcome = await Promise.race([
        send(app, method).then(response => response.status),
        new Promise(resolve => setTimeout(resolve, 10_000, 'no answer')),
      ])

      expect(outcome).toBe(500)
      expect(deadlines.mock.calls).toEqual([[5_000]])
    }
  )
})

describe('/rpc/access/users/:userId/mcp-hosts/:hostRef — access through teams', () => {
  const TEAM_A = 'a1111111-1111-4111-8111-111111111111'
  const TEAM_B = 'b2222222-2222-4222-8222-222222222222'
  const HOST_CRS = [{ metadata: { name: 'development' }, spec: {} }]
  const path = `/rpc/access/users/${USER_ID}/mcp-hosts/development`

  // The token names team A, team B, a team the user does not belong to, or none.
  const TOKEN_TEAMS = [TEAM_A, TEAM_B, 'c3333333-3333-4333-8333-333333333333', null]

  it.each(TOKEN_TEAMS)(
    'authorizes the Host of team B with a token of team %s and no direct grant',
    async teamId => {
      grant({ teams: { [TEAM_A]: ['other-agent'], [TEAM_B]: ['development'] } })
      const { app } = buildApp(HOST_CRS, { teamId })

      const res = await request(app).get(path).expect(200)
      expect(res.body).toMatchObject({ userId: USER_ID, hostRef: 'development' })
    }
  )

  it.each(TOKEN_TEAMS)(
    'denies a Host that none of the teams has with a token of team %s',
    async teamId => {
      grant({ teams: { [TEAM_A]: ['other-agent'], [TEAM_B]: ['other-agent'] } })
      const { app } = buildApp(HOST_CRS, { teamId })

      const res = await request(app).get(path).expect(403)
      expect(res.body).toEqual({ error: 'Forbidden' })
      expect(res.headers[DENIAL_HEADER]).toBe('directory_grant_missing')
    }
  )
})

describe('Sibling endpoint sanity: GET /rpc/access/users/:userId/agents', () => {
  it('returns the full user_agents list for the user', async () => {
    svc.getUserAgents.mockResolvedValue({
      userId: USER_ID,
      agentNames: ['chatllm', 'product'],
    })
    const { app } = buildApp([])
    const res = await request(app).get(`/rpc/access/users/${USER_ID}/agents`).expect(200)
    expect(res.body).toEqual({ userId: USER_ID, agentNames: ['chatllm', 'product'] })
  })
})

describe('host access denial reason header (rpc-proxy contract)', () => {
  const HOST_URL = (userId: string, hostRef: string) =>
    `/rpc/access/users/${userId}/mcp-hosts/${hostRef}`
  const KNOWN_HOSTS: HostCRD[] = [{ metadata: { name: 'host-a' }, spec: { enabled: true } }]

  type DenialCase = {
    reason: string
    arrange: () => { hosts: HostCRD[] }
  }

  // One case per control-api denial reason that reaches the handler. `arrange`
  // wires the directory / claims / Host CRs so exactly that reason fires.
  const DENIAL_CASES: DenialCase[] = [
    {
      reason: 'directory_grant_missing',
      arrange: () => {
        grant({})
        return { hosts: KNOWN_HOSTS }
      },
    },
    {
      reason: 'subject_mismatch',
      arrange: () => {
        grant({ direct: ['host-a'] })
        authState.claims = { sub: 'someone-else' }
        return { hosts: KNOWN_HOSTS }
      },
    },
    {
      reason: 'host_claim_missing',
      arrange: () => {
        grant({ direct: ['host-a'] })
        authState.claims = { hostRefs: ['other-host'] }
        return { hosts: KNOWN_HOSTS }
      },
    },
    {
      reason: 'host_missing',
      arrange: () => {
        grant({ direct: ['host-a'] })
        return { hosts: [] }
      },
    },
    {
      reason: 'host_disabled',
      arrange: () => {
        grant({ direct: ['host-a'] })
        return { hosts: [{ metadata: { name: 'host-a' }, spec: { enabled: false } }] }
      },
    },
  ]

  it.each(DENIAL_CASES)(
    'GET 403 carries the reason $reason in the header and keeps the 21-byte body',
    async ({ reason, arrange }) => {
      const userId = USER_ID
      const { hosts } = arrange()
      const { app } = buildApp(hosts)

      const res = await request(app).get(HOST_URL(userId, 'host-a')).expect(403)

      expect(res.headers[DENIAL_HEADER]).toBe(reason)
      expect(res.body).toEqual({ error: 'Forbidden' })
      expect(Buffer.byteLength(res.text, 'utf-8')).toBe(21)
    }
  )

  it.each(DENIAL_CASES)(
    'POST 403 carries the reason $reason in the header, keeps the 21-byte body and records no binding',
    async ({ reason, arrange }) => {
      const userId = USER_ID
      const { hosts } = arrange()
      const { app, bindingService } = buildApp(hosts)

      const res = await request(app)
        .post(HOST_URL(userId, 'host-a'))
        .send(DIRECT_BINDING_BODY)
        .expect(403)

      expect(res.headers[DENIAL_HEADER]).toBe(reason)
      expect(res.body).toEqual({ error: 'Forbidden' })
      expect(Buffer.byteLength(res.text, 'utf-8')).toBe(21)
      // Witness for the negative: the route was entered and denied by the
      // handler (header present above), and it never reached the binding step.
      expect(bindingService.bind).not.toHaveBeenCalled()
    }
  )

  it('GET without verified claims is denied with claims_missing', async () => {
    authState.omitClaims = true
    const { app, db } = buildApp(KNOWN_HOSTS)

    const res = await request(app).get(HOST_URL(USER_ID, 'host-a')).expect(403)

    expect(res.headers[DENIAL_HEADER]).toBe('claims_missing')
    expect(Buffer.byteLength(res.text, 'utf-8')).toBe(21)
    expect(db.query).not.toHaveBeenCalled()
  })

  it('POST without verified claims is denied with claims_missing', async () => {
    authState.omitClaims = true
    const { app, bindingService } = buildApp(KNOWN_HOSTS)

    const res = await request(app)
      .post(HOST_URL(USER_ID, 'host-a'))
      .send(DIRECT_BINDING_BODY)
      .expect(403)

    expect(res.headers[DENIAL_HEADER]).toBe('claims_missing')
    expect(Buffer.byteLength(res.text, 'utf-8')).toBe(21)
    expect(bindingService.bind).not.toHaveBeenCalled()
  })

  it('a successful authorization carries no denial header', async () => {
    grant({ direct: ['host-a'] })
    const { app } = buildApp(KNOWN_HOSTS)

    const res = await request(app).get(HOST_URL(USER_ID, 'host-a')).expect(200)

    expect(res.body.hostRef).toBe('host-a')
    expect(res.headers[DENIAL_HEADER]).toBeUndefined()
  })

  it('a middleware scope denial carries no denial header (only handler denials do)', async () => {
    authState.realMiddleware = true
    grant({})
    const { app, db } = buildApp(KNOWN_HOSTS)
    const tokenWith = (scopes: Array<'mcp:servers:list' | 'host:status:read'>, jti: string) =>
      signRpcAccessToken({
        sub: USER_ID,
        typ: 'user',
        teamId: 'team-1',
        role: 'member',
        scopes,
        hostRefs: ['host-a'],
        jti,
      })

    // Scope not in the route's allow-list: the REAL middleware answers 403.
    const scopeDenied = await request(app)
      .get(HOST_URL(USER_ID, 'host-a'))
      .set('x-rpc-access-token', tokenWith(['mcp:servers:list'], 'rpc-jti-scope-denied'))
      .expect(403)
    expect(scopeDenied.body).toEqual({ error: 'Forbidden' })
    expect(scopeDenied.headers[DENIAL_HEADER]).toBeUndefined()
    // Witness: the handler never ran for the scope denial.
    expect(db.query).not.toHaveBeenCalled()

    // Same real middleware, allowed scope: the handler runs and its denial DOES
    // carry the header, proving the absence above is the middleware's doing.
    const handlerDenied = await request(app)
      .get(HOST_URL(USER_ID, 'host-a'))
      .set('x-rpc-access-token', tokenWith(['host:status:read'], 'rpc-jti-handler-denied'))
      .expect(403)
    expect(handlerDenied.headers[DENIAL_HEADER]).toBe('directory_grant_missing')
    expect(db.query).toHaveBeenCalledTimes(1)
  })
})
