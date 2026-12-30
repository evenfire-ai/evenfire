/**
 * What a resource token opens and when it stops opening it, through the three
 * real apps over loopback: external-rest-api issues it, rpc-proxy admits it and
 * control-api decides, on a real Postgres and a real gateway. Sessions, grants
 * and every loss of either come from the production writers. Only the Host is a
 * stand-in, which records what reaches it: the real one is exercised with the
 * same assertion by the interop suite of mcp-host.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.rpcProxy.resourceToken.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { createPublicKey, randomUUID } from 'node:crypto'
import { type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { deriveOAuthEncryptionKey } from '../src/oauth/encryption.js'
import { upsertOAuthGrant } from '../src/oauth/store.js'
import type { AccessResource } from '../src/services/access/resourceAccess.js'
import {
  revokeAllUserSessions,
  revokeUserSession,
} from '../src/services/auth/userSessionService.js'
import { setTeamAgents, setUserAgents } from '../src/services/directory/agentAccess.js'
import { updateUserPassword } from '../src/services/directory/memberPassword.js'
import { retireDesktopUserInTransaction } from '../src/services/directory/users.js'
import { setWorkflowGrants } from '../src/services/directory/workflowGrants.js'
import { issueResourceAccessToken } from '../src/utils/auth/resourceAccessToken.js'
import { verifyUserSessionV2Token } from '../src/utils/auth/userSessionV2Token.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  ALL_UNION_HOSTS,
  type TeamUnionUser,
  UNION_HOSTS,
  UNION_RECIPES,
  grantUnionRecipes,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { hostObject } from './helpers/fakeOperationalGateway.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  queries: [] as string[],
}))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => {
      testDb.queries.push(text)
      return current().query(text, values)
    },
    connect: () => current().connect(),
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: ((work, _pool, options) =>
      actual.withTransaction(work, pool as never, options)) as typeof actual.withTransaction,
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const NS = config.sandboxNamespace
const HOST = UNION_HOSTS.direct
const TEAM_HOST = UNION_HOSTS.teamB
const APP = UNION_RECIPES.direct
const OTHER_APP = UNION_RECIPES.teamB
const OAUTH_CLIENT = 'mail'
const PROVIDER_TOKEN = 'provider-token-fixture'
const MCP_SERVER = 'mail-server'
const host = (ref: string): AccessResource => ({ kind: 'host', ref })
const recipe = (name: string): AccessResource => ({ kind: 'recipe', namespace: NS, name })

const SESSION_NOT_LIVE = { status: 401, body: { error: 'Unauthorized', code: 'session_not_live' } }
const INVALID_TOKEN = { status: 401, body: { error: 'Unauthorized', code: 'invalid_token' } }
const MISMATCH = { status: 403, body: { error: 'resource_mismatch' } }
const HOST_LOST = {
  status: 403,
  body: { error: 'Forbidden: user cannot access this host', code: 'host_access_revoked' },
}
const RECIPE_LOST = {
  status: 403,
  body: { error: 'recipe_acl_denied', code: 'recipe_acl_denied' },
}
const NOT_AVAILABLE = { status: 503, body: { error: 'authority_unavailable' } }

interface Answer {
  status: number
  body: unknown
  cookie: string
}
const refusal = ({ status, body }: Answer) => ({ status, body })

interface Route {
  method: string
  path: string
}

/** Every route that `app` serves under `/api/v1`, read from the app itself. */
function routesOf(app: unknown): Route[] {
  interface Layer {
    route?: { path: string; methods: Record<string, boolean> }
    handle: { stack?: Layer[] }
  }
  const walk = (layers: Layer[]): Route[] =>
    layers.flatMap(({ route, handle }) => {
      if (!route) return handle.stack ? walk(handle.stack) : []
      const [method] = Object.keys(route.methods)
      return [{ method: method === '_all' ? 'GET' : method!.toUpperCase(), path: route.path }]
    })
  return walk((app as { _router: { stack: Layer[] } })._router.stack).filter(({ path }) =>
    /^\/(rpc|sandbox-ui|mcp-oauth)\b/.test(path)
  )
}

describeRealPostgres('A resource token in rpc-proxy (real Postgres, the three apps)', () => {
  const database = `control_api_resource_token_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const servers: Server[] = []
  const realFetch = globalThis.fetch
  /** Requests that reached the Host, and calls that rpc-proxy made to control-api. */
  const hostCalls: Array<{ path: string; headers: Headers; body: string }> = []
  const controlApiCalls: string[] = []
  const controlApiAnswers: number[] = []
  /** Wakes that control-api wrote on a Host. */
  const projected: string[] = []
  let onProjected: (() => void) | undefined
  let hostIsDown = false
  /** Runs right before a call of rpc-proxy to control-api leaves. */
  let beforeControlApi: (() => void) | undefined
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let edgeUrl: string
  let proxyUrl: string
  let controlApiUrl: string
  let routes: Route[]
  let proxyConfig: { controlApiServiceToken: string }

  async function listen(app: unknown): Promise<string> {
    const server = createServer(app as Parameters<typeof createServer>[1])
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const url = new URL(adminUrl)
    url.pathname = `/${database}`
    dbPool = new Pool({ connectionString: url.toString() })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())

    await kube.start()
    for (const name of ALL_UNION_HOSTS) kube.put('hosts', config.hostsNamespace, hostObject(name))
    for (const name of Object.values(UNION_RECIPES)) {
      kube.put('workflowrecipes', NS, {
        metadata: { name, namespace: NS },
        spec: {
          workloads: [{ id: 'web', type: 'deployment', image: 'web:1', port: 8080 }],
          ui: { workloadRef: 'web', port: 8080 },
          oauthClients: [
            {
              id: OAUTH_CLIENT,
              provider: 'microsoft-graph',
              clientIdRef: { name: 'mail', key: 'client_id' },
              clientSecretRef: { name: 'mail', key: 'client_secret' },
              scopes: ['User.Read'],
            },
          ],
        },
        status: { phase: 'active' },
      })
    }
    kube.put('mcpservers', config.mcpServersNamespace, {
      metadata: { name: MCP_SERVER, namespace: config.mcpServersNamespace },
      spec: {
        auth: { type: 'oauth' },
        oauth: {
          id: 'mail',
          provider: 'microsoft-graph',
          grantScope: 'user',
          clientIdRef: { name: 'mail', key: 'client_id' },
          clientSecretRef: { name: 'mail', key: 'client_secret' },
          scopes: ['User.Read'],
        },
      },
    })

    const gateway = gatewayTo(kube)
    vi.spyOn(gateway, 'getServiceReadyAddressCount').mockResolvedValue(1)
    vi.spyOn(gateway, 'patchAnnotationMonotonic').mockImplementation(async (_plural, ref) => {
      projected.push(ref)
      onProjected?.()
      return {}
    })
    controlApiUrl = await listen(createApp(gateway))
    const publicKey = (key: string) =>
      createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString()
    const env = {
      EXTERNAL_REST_API_CONTROL_API_BASE_URL: `${controlApiUrl}/api/v1`,
      EXTERNAL_REST_API_CONTROL_API_SERVICE_TOKEN:
        config.internalServiceTokens['external-rest-api']!,
      EXTERNAL_REST_API_JWT_PUBLIC_KEY: publicKey(config.sessionJwtPrivateKey),
      RPC_PROXY_CONTROL_API_BASE_URL: `${controlApiUrl}/api/v1`,
      RPC_PROXY_CONTROL_API_SERVICE_TOKEN: config.internalServiceTokens['rpc-proxy']!,
      RPC_PROXY_JWT_PUBLIC_KEY: config.rpcJwtPublicKey,
      RPC_PROXY_HOST_NAMESPACE: config.hostsNamespace,
      RPC_PROXY_SANDBOX_UI_NAMESPACE: config.sandboxUiNamespace,
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    const { createApp: createEdge } = await import('../../external-rest-api/src/app.js')
    const { createApp: createRpcProxy } = await import('../../rpc-proxy/src/app.js')
    proxyConfig = (await import('../../rpc-proxy/src/config.js')).config
    edgeUrl = await listen(createEdge())
    const rpcProxy = createRpcProxy()
    routes = routesOf(rpcProxy)
    proxyUrl = await listen(rpcProxy)

    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const target = new URL(String(input))
      if (target.hostname.endsWith(`.${config.hostsNamespace}.svc.cluster.local`)) {
        hostCalls.push({
          path: target.pathname,
          headers: new Headers(init.headers),
          body: String(init.body ?? ''),
        })
        if (hostIsDown) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
        return Response.json({ ok: true })
      }
      if (
        target.origin === controlApiUrl &&
        new Headers(init.headers).get('x-service-token') === 'rpc-proxy'
      ) {
        controlApiCalls.push(`${init.method} ${target.pathname}`)
        beforeControlApi?.()
        const answer = await realFetch(input, init)
        controlApiAnswers.push(answer.status)
        return answer
      }
      return realFetch(input, init)
    })
    for (const method of ['info', 'warn'] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined)
    }
  }, 120_000)

  afterEach(() => {
    hostIsDown = false
    beforeControlApi = undefined
    onProjected = undefined
    kube.resetAnswers()
    vi.useRealTimers()
  })

  afterAll(async () => {
    try {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      await Promise.all(
        servers.map(server => {
          server.closeAllConnections()
          return new Promise(resolve => server.close(resolve))
        })
      )
      await kube.close()
      if (dbPool) await endPoolAndWaitForClients(dbPool)
      testDb.pool = undefined
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })

  async function send(
    url: string,
    method: string,
    headers: Record<string, string>,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<Answer> {
    const response = await realFetch(url, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    })
    const text = await response.text()
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as unknown) : undefined,
      cookie: response.headers.getSetCookie()[0]?.split(';')[0] ?? '',
    }
  }
  const proxy = (method: string, path: string, token: string, body?: unknown) =>
    send(`${proxyUrl}/api/v1${path}`, method, { authorization: `Bearer ${token}` }, body)

  async function signedIn() {
    const user = await seedTeamUnionUser(db(), operator)
    await grantUnionRecipes(user, operator)
    const session = await issueV2Session(user)
    const bearer = { authorization: `Bearer ${session}` }
    return {
      user,
      session,
      tokenFor: async (resource: AccessResource) => {
        const url = `${edgeUrl}/api/v1/rpc/resource-token`
        const { status, body } = await send(url, 'POST', bearer, { resource })
        expect(status, JSON.stringify(body)).toBe(200)
        return (body as { token: string }).token
      },
    }
  }

  async function rpcToken(user: TeamUnionUser, body: unknown): Promise<string> {
    const session = await issueV1Session(user, null)
    const answer = await send(
      `${edgeUrl}/api/v1/rpc/token`,
      'POST',
      { authorization: `Bearer ${session}` },
      body
    )
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    return (answer.body as { token: string }).token
  }
  const appRpcToken = (user: TeamUnionUser) =>
    rpcToken(user, { scopes: ['sandbox:ui:view'], hostRefs: ['sandbox-ui'] })

  const useHost = (token: string, ref = HOST) => proxy('GET', `/rpc/hosts/${ref}/sessions`, token)
  const openApp = (token: string, name: string = APP) =>
    proxy('POST', `/sandbox-ui/${NS}/${name}/session`, token)
  const authorizeApp = (token: string) =>
    proxy('POST', `/sandbox-ui/${NS}/${APP}/oauth/authorize-url`, token, {
      oauthClientId: OAUTH_CLIENT,
    })
  const fromApp = (cookie: string, method: string, path: string) =>
    send(
      `${proxyUrl}/api/v1/sandbox-ui/${NS}/${APP}/oauth/${path}`,
      method,
      { cookie },
      { oauthClientId: OAUTH_CLIENT }
    )
  const providerToken = (cookie: string) => fromApp(cookie, 'POST', 'token')
  const forgetGrant = (cookie: string) => fromApp(cookie, 'DELETE', 'grant')
  const connect = (token: string) =>
    proxy('POST', `/mcp-oauth/${MCP_SERVER}/authorize-url`, token, {})
  const disconnect = (token: string) => proxy('DELETE', `/mcp-oauth/${MCP_SERVER}/grant`, token, {})

  const connectAccount = (user: TeamUnionUser) =>
    upsertOAuthGrant(db(), deriveOAuthEncryptionKey(config.oauthEncryptionKey), {
      grantKind: 'user',
      recipeNamespace: NS,
      recipeName: APP,
      userId: user.userId,
      oauthClientId: OAUTH_CLIENT,
      provider: 'microsoft-graph',
      accessToken: PROVIDER_TOKEN,
      refreshToken: null,
      accessTokenExpiresInSec: 3600,
    })

  describe('the resource of the route', () => {
    const isHostRoute = ({ path }: Route) => path.startsWith('/rpc/hosts/')
    // These take the cookie of an open app, and never this token.
    const isCookieRoute = ({ path }: Route) => /\/(oauth\/token|oauth\/grant|view\/\*)$/.test(path)
    const at = ({ path }: Route, ref: string, app: string) =>
      path
        .replace(':hostRef', ref)
        .replace(':recipeNs', NS)
        .replace(':recipeName', app)
        .replace(':mcpServerName', MCP_SERVER)
        .replace(':serverName', MCP_SERVER)
        .replace(':agent', 'agent')
        .replace(':chatId', 'chat')
        .replace(':taskId', 'task-1')
        .replace(':filename', 'file.txt')
        .replace('*', '')
    const isFor = ({ path }: Route, kind: AccessResource['kind']) =>
      kind === 'host'
        ? path.startsWith('/rpc/hosts/') || path.startsWith('/mcp-oauth/')
        : path.includes(':recipeName') && !path.endsWith('/reconnect')

    it('opens the routes of its resource and no other, which control-api never hears of', async () => {
      const { tokenFor } = await signedIn()
      const tokens = {
        host: await tokenFor(host(HOST)),
        recipe: await tokenFor(recipe(APP)),
      }
      const asked = routes.filter(route => !isCookieRoute(route))
      expect(asked.filter(isHostRoute)).toHaveLength(22)
      expect(asked.length).toBeGreaterThan(29)
      controlApiCalls.length = 0
      for (const route of asked) {
        const label = `${route.method} ${route.path}`
        for (const kind of ['host', 'recipe'] as const) {
          const other = at(route, TEAM_HOST, OTHER_APP)
          const own = at(route, HOST, APP)
          // The account of an MCP server is reached with a token for any Host.
          const wrong = isFor(route, kind) ? (other === own ? [] : [other]) : [own, other]
          for (const path of wrong) {
            const body = route.method === 'GET' ? undefined : {}
            const answer = await proxy(route.method, path, tokens[kind], body)
            expect(refusal(answer), `${kind} token, ${label}`).toEqual(MISMATCH)
          }
        }
      }
      expect(controlApiCalls).toEqual([])
      // This one does not open with the token of its own resource.
      expect(asked.filter(({ path }) => path.endsWith('/reconnect'))).toHaveLength(1)
    })

    it('is not a credential for the routes of an open app', async () => {
      const token = await (await signedIn()).tokenFor(recipe(APP))
      controlApiCalls.length = 0
      for (const route of routes.filter(isCookieRoute)) {
        const { status } = await proxy(route.method, at(route, HOST, APP), token)
        expect(status, route.path).toBe(401)
      }
      expect(controlApiCalls).toEqual([])
    })

    const chat = `/rpc/hosts/${HOST}/sessions/${HOST}/chat`
    const OWN_HOST: Array<[string, string, unknown?]> = [
      ['POST', `/rpc/hosts/${HOST}/messages`, { content: 'hi', approvalMode: 'auto' }],
      ['POST', `/rpc/hosts/${HOST}/approvals/approve`, { requestId: 'r-1' }],
      ['POST', `/rpc/hosts/${HOST}/approvals/deny`, { requestId: 'r-1' }],
      ['GET', `/rpc/hosts/${HOST}/sessions`],
      ['GET', `${chat}/messages`],
      ['GET', `${chat}/context-breakdown`],
      ['PATCH', `${chat}/name`, { title: 'New name' }],
      ['PATCH', `${chat}/approval-mode`, { mode: 'auto' }],
      ['GET', `/rpc/hosts/${HOST}/models`],
      ['POST', `/rpc/hosts/${HOST}/model`, { chatId: 'chat', model: 'model-1' }],
      ['GET', `/rpc/hosts/${HOST}/tasks/task-1/result`],
      ['POST', `/rpc/hosts/${HOST}/tasks/task-1/cancel`, {}],
      ['GET', `/rpc/hosts/${HOST}/artifacts`],
      ['GET', `/rpc/hosts/${HOST}/artifacts/file.txt/download`],
      ['GET', `/rpc/hosts/${HOST}/activity`],
      ['GET', `/rpc/hosts/${HOST}/status`],
      ['GET', `/rpc/hosts/${HOST}/health`],
      ['GET', `/rpc/hosts/${HOST}/status/stream`],
      ['GET', `/rpc/hosts/${HOST}/activity/stream`],
      ['GET', `/rpc/hosts/${HOST}/tasks/task-1/progress/stream`],
    ]

    it('reaches the Host by every route, with one query and one read of the Host', async () => {
      const { tokenFor } = await signedIn()
      const token = await tokenFor(host(HOST))
      // Every Host route but the one that wakes it and the search, which only a
      // delegation v2 opens.
      expect(OWN_HOST).toHaveLength(routes.filter(isHostRoute).length - 2)
      for (const [method, path, body] of OWN_HOST) {
        hostCalls.length = 0
        testDb.queries.length = 0
        kube.requests.length = 0
        const stop = new AbortController()
        const pending = send(
          `${proxyUrl}/api/v1${path}`,
          method,
          { authorization: `Bearer ${token}` },
          body,
          stop.signal
        ).catch(() => undefined)
        await expect
          .poll(() => hostCalls.length, { message: `${method} ${path}` })
          .toBeGreaterThan(0)
        stop.abort()
        await pending
        expect(hostCalls[0]!.headers.get('x-clerum-edge-assertion')).toBeTruthy()
        const queries = testDb.queries.filter(sql => sql.includes('external_user_sessions'))
        expect(queries, path).toHaveLength(1)
        // Any other query is the record of the run that a message starts.
        if (!path.endsWith('/messages')) expect(testDb.queries, path).toHaveLength(1)
        expect(kube.requests.map(({ plural, name }) => [plural, name])).toEqual([['hosts', HOST]])
      }
    })

    it('does not wake a Host that sleeps unless the request asks', async () => {
      const token = await (await signedIn()).tokenFor(host(HOST))
      hostIsDown = true
      hostCalls.length = 0
      controlApiCalls.length = 0
      const answer = await proxy('GET', `/rpc/hosts/${HOST}/models`, token)
      expect(refusal(answer)).toEqual({
        status: 502,
        body: { error: 'Upstream host unavailable' },
      })
      expect(hostCalls).toHaveLength(1)
      expect(controlApiCalls).toHaveLength(1)
      expect(controlApiCalls[0]).toContain(`/mcp-hosts/${HOST}`)
    })

    it('says who the user is to disconnect an account, whichever Host it is for', async () => {
      const { user, tokenFor } = await signedIn()
      const token = await tokenFor(host(HOST))
      // Neither route asks for the access to that Host.
      await setUserAgents(user.userId, [], operator)
      expect(refusal(await disconnect(token))).toEqual({ status: 204, body: undefined })
      // Past the token, the rule of the server decides.
      expect(refusal(await connect(token))).toEqual({
        status: 403,
        body: { error: 'context_membership_denied' },
      })
    })
  })

  describe('while it lives', () => {
    const ENDINGS: Record<string, (user: TeamUnionUser, session: string) => Promise<unknown>> = {
      'a logout': (user, session) =>
        revokeUserSession(user.userId, verifyUserSessionV2Token(session)!.sid, 'user_revoked'),
      'closing every session': user => revokeAllUserSessions(user.userId, 'user_revoked_all'),
      'a password change': async user => {
        const current = `fixture-${randomUUID()}`
        await dbPool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
          user.userId,
          await bcrypt.hash(current, 4),
        ])
        const next = `fixture-${randomUUID()}`
        expect(await updateUserPassword(user.userId, user.email, current, next)).toEqual({
          updated: true,
        })
      },
      'the retirement of the user': async user => {
        const client = await dbPool.connect()
        try {
          await client.query('BEGIN')
          await retireDesktopUserInTransaction(client as unknown as DbClient, {
            actor: { kind: 'control_admin', controlAdminId: operator },
            userId: user.userId,
            reason: 'resource token real-pg',
            idempotencyKey: `retire-${user.userId}`,
            requestId: null,
            retainWithoutLinkHistory: true,
          })
          await client.query('COMMIT')
        } finally {
          client.release()
        }
      },
    }

    it.each(Object.keys(ENDINGS))('stops opening anything after %s', async ending => {
      const { user, session, tokenFor } = await signedIn()
      await connectAccount(user)
      const hostToken = await tokenFor(host(HOST))
      const appToken = await tokenFor(recipe(APP))
      const opened = await openApp(appToken)
      expect([(await useHost(hostToken)).status, opened.status]).toEqual([200, 204])
      expect((await disconnect(hostToken)).status).toBe(204)
      expect(refusal(await providerToken(opened.cookie))).toEqual({
        status: 200,
        body: { accessToken: PROVIDER_TOKEN, expiresAt: expect.any(String) },
      })

      await ENDINGS[ending]!(user, session)

      hostCalls.length = 0
      for (const [name, use] of Object.entries({
        host: () => useHost(hostToken),
        // Answers 404 when the access is lost, but the session comes first.
        cancel: () => proxy('POST', `/rpc/hosts/${HOST}/tasks/task-1/cancel`, hostToken, {}),
        app: () => openApp(appToken),
        'app authorize': () => authorizeApp(appToken),
        'provider token': () => providerToken(opened.cookie),
        'forget grant': () => forgetGrant(opened.cookie),
        connect: () => connect(hostToken),
        disconnect: () => disconnect(hostToken),
      })) {
        expect(refusal(await use()), name).toEqual(SESSION_NOT_LIVE)
      }
      expect(hostCalls).toEqual([])
    })

    it('stops opening the Host when the grant goes, direct or of the team', async () => {
      const { user, tokenFor } = await signedIn()
      const lost: Array<[string, () => Promise<unknown>]> = [
        [HOST, () => setUserAgents(user.userId, [], operator)],
        [TEAM_HOST, () => setTeamAgents(user.teamB, [], operator)],
      ]
      for (const [ref, remove] of lost) {
        const token = await tokenFor(host(ref))
        expect((await useHost(token, ref)).status).toBe(200)
        await remove()
        expect(refusal(await useHost(token, ref))).toEqual(HOST_LOST)
        const cancel = await proxy('POST', `/rpc/hosts/${ref}/tasks/task-1/cancel`, token, {})
        expect(cancel.status).toBe(404)
      }
    })

    it('answers for the session first when both are lost', async () => {
      const { user, tokenFor } = await signedIn()
      const token = await tokenFor(host(HOST))
      await setUserAgents(user.userId, [], operator)
      await revokeAllUserSessions(user.userId, 'user_revoked_all')
      expect(refusal(await useHost(token))).toEqual(SESSION_NOT_LIVE)
    })

    it('opens an app by the grant of that moment, with either token', async () => {
      const { user, tokenFor } = await signedIn()
      await connectAccount(user)
      const grant = (users: string[]) => setWorkflowGrants(NS, APP, users, operator)
      for (const token of [await tokenFor(recipe(APP)), await appRpcToken(user)]) {
        const opened = await openApp(token)
        expect(opened.status).toBe(204)
        expect((await providerToken(opened.cookie)).status).toBe(200)
        await grant([])
        const audited = vi.mocked(console.info).mock.calls.length
        expect(refusal(await openApp(token))).toEqual(RECIPE_LOST)
        const lines = vi.mocked(console.info).mock.calls.slice(audited).flat().map(String)
        expect(lines.find(line => line.includes('sandbox_ui_session_mint'))).toContain(
          '"outcome":"forbidden"'
        )
        expect(refusal(await authorizeApp(token))).toEqual(RECIPE_LOST)
        expect(refusal(await providerToken(opened.cookie))).toEqual(RECIPE_LOST)
        expect(refusal(await forgetGrant(opened.cookie))).toEqual(RECIPE_LOST)
        await grant([user.userId])
        expect((await openApp(token)).status).toBe(204)
        expect((await providerToken(opened.cookie)).status).toBe(200)
      }
    })

    it('answers 401 when it expires on the way to control-api', async () => {
      const { tokenFor } = await signedIn()
      const hostToken = await tokenFor(host(HOST))
      const appToken = await tokenFor(recipe(APP))
      for (const [name, use] of Object.entries({
        host: () => useHost(hostToken),
        app: () => openApp(appToken),
        'app authorize': () => authorizeApp(appToken),
        connect: () => connect(hostToken),
        disconnect: () => disconnect(hostToken),
      })) {
        vi.useFakeTimers({ toFake: ['Date'] })
        beforeControlApi = () => vi.setSystemTime(Date.now() + 121_000)
        controlApiCalls.length = 0
        const answer = await use()
        vi.useRealTimers()
        expect(refusal(answer), name).toEqual(INVALID_TOKEN)
        // Witness: rpc-proxy had let it in.
        expect(controlApiCalls, name).toHaveLength(1)
      }
      beforeControlApi = undefined
      expect((await useHost(hostToken)).status).toBe(200)

      // The second call of the consent is not covered by the answer to the first.
      vi.useFakeTimers({ toFake: ['Date'] })
      controlApiCalls.length = 0
      beforeControlApi = () => {
        if (controlApiCalls.length === 2) vi.setSystemTime(Date.now() + 121_000)
      }
      const answer = await authorizeApp(appToken)
      vi.useRealTimers()
      expect(controlApiCalls).toHaveLength(2)
      expect(refusal(answer)).toEqual(INVALID_TOKEN)
    })

    it('leaves the session as it was, however much it is used', async () => {
      const { session, tokenFor } = await signedIn()
      const { sid } = verifyUserSessionV2Token(session)!
      const row = async () =>
        (await dbPool.query('SELECT * FROM external_user_sessions WHERE sid = $1', [sid])).rows[0]
      const hostToken = await tokenFor(host(HOST))
      const appToken = await tokenFor(recipe(APP))
      const before = await row()
      expect(before).toBeDefined()
      for (let i = 0; i < 5; i += 1) {
        expect((await useHost(hostToken)).status).toBe(200)
        const { status, cookie } = await openApp(appToken)
        expect(status).toBe(204)
        expect((await forgetGrant(cookie)).status).toBe(204)
        expect((await disconnect(hostToken)).status).toBe(204)
      }
      expect(await row()).toEqual(before)
    })
  })

  describe('a 401 that is not about the user', () => {
    async function uses() {
      const { user, tokenFor } = await signedIn()
      await connectAccount(user)
      const hostToken = await tokenFor(host(HOST))
      const appToken = await tokenFor(recipe(APP))
      const appRt = await appRpcToken(user)
      const rt = await rpcToken(user, { hostRefs: [HOST] })
      const { cookie } = await openApp(appToken)
      // One with the resource token and one with the RPC access token, where both are admitted.
      return {
        host: [() => useHost(hostToken), () => useHost(rt)],
        wake: [hostToken, rt].map(token => () => proxy('POST', `/rpc/hosts/${HOST}/wake`, token)),
        servers: [() => proxy('GET', '/rpc/servers', rt)],
        connectors: [() => proxy('GET', '/rpc/connectors', rt)],
        apps: [() => proxy('GET', '/sandbox-ui/apps', appRt)],
        app: [() => openApp(appToken), () => openApp(appRt)],
        oauth: [
          () => authorizeApp(appToken),
          () => authorizeApp(appRt),
          () => providerToken(cookie),
          () => forgetGrant(cookie),
          () => connect(hostToken),
          () => connect(rt),
          () => disconnect(hostToken),
          () => disconnect(rt),
        ],
      }
    }
    async function answersOf(all: Awaited<ReturnType<typeof uses>>) {
      const found: Record<string, number[]> = {}
      for (const [name, calls] of Object.entries(all)) {
        found[name] = []
        for (const call of calls) found[name]!.push((await call()).status)
      }
      return found
    }
    const both = (status: number) => [status, status]

    it('never reaches the client as one when rpc-proxy itself is refused', async () => {
      const all = await uses()
      expect(refusal(await all.host[0]!()).status).toBe(200)
      const own = proxyConfig.controlApiServiceToken
      proxyConfig.controlApiServiceToken = `${own}-of-another-time`
      try {
        expect(await answersOf(all)).toEqual({
          host: both(503),
          wake: both(503),
          servers: [500],
          connectors: [503],
          apps: [500],
          app: both(500),
          oauth: Array(8).fill(502),
        })
        expect(refusal(await all.host[0]!())).toEqual(NOT_AVAILABLE)
      } finally {
        proxyConfig.controlApiServiceToken = own
      }
    })

    it('never reaches the client as one when Kubernetes refuses control-api', async () => {
      const all = await uses()
      controlApiAnswers.length = 0
      kube.answerReads = (response: ServerResponse) => {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ kind: 'Status', code: 401, reason: 'Unauthorized' }))
      }
      try {
        const found = await answersOf(all)
        expect(Object.values(found).flat()).not.toContain(401)
        expect(found).toMatchObject({ host: both(503), app: both(500) })
        // Witness: control-api relays the 401 of Kubernetes to rpc-proxy.
        expect(controlApiAnswers.filter(status => status === 401).length).toBeGreaterThan(3)
      } finally {
        kube.answerReads = null
      }
    })
  })

  describe('at control-api, which does not rely on rpc-proxy for any of it', () => {
    const direct = (method: string, path: string, token: string, body?: unknown): Promise<Answer> =>
      send(
        `${controlApiUrl}/api/v1${path}`,
        method,
        {
          authorization: `Bearer ${config.internalServiceTokens['rpc-proxy']}`,
          'x-service-token': 'rpc-proxy',
          'x-rpc-access-token': token,
        },
        body
      )
    const registry = (user: string, name: string) =>
      `/internal/sandbox-ui/registry/${NS}/${name}?forUser=${user}`
    const appBody = (userId: string, recipeName: string) => ({
      recipeNs: NS,
      recipeName,
      userId,
      oauthClientId: OAUTH_CLIENT,
      redirectUri: 'https://app.example/callback',
    })

    it('refuses a token for another resource or another user without a query', async () => {
      const { user, tokenFor } = await signedIn()
      const stranger = randomUUID()
      const hostToken = await tokenFor(host(HOST))
      const appToken = await tokenFor(recipe(APP))
      const hostPath = (id: string, ref: string) => `/rpc/access/users/${id}/mcp-hosts/${ref}`
      const consent = (userId: string) => ({ mcpServerName: MCP_SERVER, userId })
      const authorizeUrl = '/internal/sandbox-ui/oauth/authorize-url'
      testDb.queries.length = 0
      const calls: Array<[string, string, string, unknown?]> = [
        ['GET', hostPath(user.userId, TEAM_HOST), hostToken],
        ['GET', hostPath(stranger, HOST), hostToken],
        ['GET', hostPath(user.userId, HOST), appToken],
        ['GET', registry(user.userId, OTHER_APP), appToken],
        ['GET', registry(stranger, APP), appToken],
        ['GET', `${registry(user.userId, APP)}&forUser=${stranger}`, appToken],
        ['GET', registry(user.userId, APP), hostToken],
        ['POST', authorizeUrl, appToken, appBody(user.userId, OTHER_APP)],
        ['POST', authorizeUrl, appToken, appBody(stranger, APP)],
        ['POST', '/internal/mcp-oauth/authorize-url', hostToken, consent(stranger)],
        ['POST', '/internal/mcp-oauth/authorize-url', appToken, consent(user.userId)],
        ['DELETE', '/internal/mcp-oauth/grant', hostToken, consent(stranger)],
      ]
      for (const call of calls) {
        expect((await direct(...call)).status, call.slice(0, 2).join(' ')).toBe(403)
      }
      expect(testDb.queries).toEqual([])
      expect((await direct('GET', hostPath(user.userId, HOST), hostToken)).status).toBe(200)
      expect((await direct('GET', registry(user.userId, APP), appToken)).status).toBe(200)
    })

    it('takes no other token there', async () => {
      const { user } = await signedIn()
      const rt = await appRpcToken(user)
      expect(refusal(await direct('GET', registry(user.userId, APP), rt))).toEqual(INVALID_TOKEN)
      expect(refusal(await direct('GET', registry(user.userId, APP), ''))).toEqual(INVALID_TOKEN)
    })

    describe('to wake a Host', () => {
      const setHost = (spec: Parameters<typeof hostObject>[1], state?: string) => {
        const object = hostObject(HOST, spec)
        kube.put('hosts', config.hostsNamespace, {
          ...object,
          spec: { ...object.spec, lifecycle: { stateless: state !== undefined } },
          status: { lifecycle: { state } },
        })
      }
      const wake = (token: string, ref = HOST) => direct('POST', `/rpc/hosts/${ref}/wake`, token)
      /** The wakes counted against the limit of the Host, and the ones recorded. */
      const written = async () => {
        const { rows } = await dbPool.query(
          `SELECT (SELECT COALESCE(SUM(count), 0)::int FROM rate_limit_buckets
                    WHERE bucket_key = $1) AS counted,
                  (SELECT COALESCE(SUM(generation), 0)::int FROM host_wake_generations
                    WHERE host_ref = $2) AS recorded`,
          [`host-wake:${HOST}`, HOST]
        )
        return rows[0] as { counted: number; recorded: number }
      }
      const both = async ({ user, tokenFor }: Awaited<ReturnType<typeof signedIn>>) => ({
        resource: await tokenFor(host(HOST)),
        rpc: await rpcToken(user, { hostRefs: [HOST], scopes: ['host:wake:write'] }),
      })

      beforeEach(() => setHost({}, 'suspended'))
      afterEach(() => setHost({}))

      it('records and counts the wake of a user who reaches it', async () => {
        for (const [name, token] of Object.entries(await both(await signedIn()))) {
          const before = await written()
          expect(await wake(token), name).toMatchObject({
            status: 202,
            body: { status: 'wake-requested' },
          })
          expect(await written(), name).toEqual({
            counted: before.counted + 1,
            recorded: before.recorded + 1,
          })
        }
      })

      const LOSSES: Record<string, (user: TeamUnionUser) => unknown> = {
        'the grant': user => setUserAgents(user.userId, [], operator),
        'the session': user => revokeAllUserSessions(user.userId, 'user_revoked_all'),
        'a Host that is enabled': () => setHost({ enabled: false }, 'suspended'),
        'the Host': () => kube.delete('hosts', config.hostsNamespace, HOST),
      }
      it.each(Object.keys(LOSSES))('writes and counts nothing without %s', async loss => {
        const signed = await signedIn()
        const tokens = await both(signed)
        projected.length = 0
        const before = await written()
        await LOSSES[loss]!(signed.user)
        for (const [name, token] of Object.entries(tokens)) {
          // An RPC access token names no session.
          if (name === 'rpc' && loss === 'the session') continue
          const answer = await wake(token)
          if (loss === 'the session') expect(refusal(answer)).toEqual(SESSION_NOT_LIVE)
          else expect(answer, name).toMatchObject({ status: 403, body: { error: 'Forbidden' } })
        }
        expect(await written()).toEqual(before)
        expect(projected).toEqual([])
      })

      it('refuses a token for another Host without a query', async () => {
        const tokens = await both(await signedIn())
        testDb.queries.length = 0
        for (const token of Object.values(tokens)) {
          expect((await wake(token, TEAM_HOST)).status).toBe(403)
        }
        expect(testDb.queries).toEqual([])
      })

      it('costs two checks and two reads of the Host, without the write of the wake', async () => {
        const { resource } = await both(await signedIn())
        testDb.queries.length = 0
        kube.requests.length = 0
        const answer = await proxy('POST', `/rpc/hosts/${HOST}/wake`, resource)
        expect(answer).toMatchObject({ status: 202, body: { status: 'wake-requested' } })
        const isCheck = (sql: string) => sql.includes('external_user_sessions')
        expect(testDb.queries.filter(isCheck)).toHaveLength(2)
        // The rest is the count of the limit and the record of the wake.
        const rest = testDb.queries.filter(sql => !isCheck(sql))
        expect(rest).toHaveLength(2)
        expect(rest[0]).toContain('rate_limit_buckets')
        expect(rest[1]).toContain('host_wake_generations')
        expect(kube.requests.map(({ plural, name }) => [plural, name])).toEqual([
          ['hosts', HOST],
          ['hosts', HOST],
        ])
      })

      it('answers through rpc-proxy what the route answers to the same loss', async () => {
        const signed = await signedIn()
        const { resource } = await both(signed)
        // Lost after the resolve that rpc-proxy does first.
        beforeControlApi = () => {
          if (controlApiCalls.length === 2) setHost({ enabled: false }, 'suspended')
        }
        controlApiCalls.length = 0
        const disabled = refusal(await proxy('POST', `/rpc/hosts/${HOST}/wake`, resource))
        expect(controlApiCalls).toHaveLength(2)
        beforeControlApi = undefined
        expect(disabled.status).toBe(403)
        expect(refusal(await useHost(resource))).toEqual(disabled)
      })

      it('lets a request with the signal wait for the Host', async () => {
        const { resource } = await both(await signedIn())
        hostIsDown = true
        projected.length = 0
        // The Host comes up because it was woken.
        onProjected = () => {
          hostIsDown = false
        }
        // Past the window in which the wakes of the tests before are one.
        await dbPool.query('UPDATE host_wake_generations SET last_projected_at = NULL')
        const path = `/rpc/hosts/${HOST}/models`
        expect((await proxy('GET', path, resource)).status).toBe(502)
        expect(projected).toEqual([])
        expect(refusal(await proxy('GET', `${path}?wake=true`, resource))).toEqual({
          status: 200,
          body: { ok: true },
        })
        expect(projected).toEqual([HOST])
      })
    })

    it('checks the session of the token before it looks at the recipe', async () => {
      const { user } = await signedIn()
      const token = issueResourceAccessToken(
        { sub: user.userId, sid: randomUUID(), sv: 1 },
        recipe('never-existed')
      ).token
      kube.requests.length = 0
      const answer = await direct('GET', registry(user.userId, 'never-existed'), token)
      expect(refusal(answer)).toEqual(SESSION_NOT_LIVE)
      expect(kube.requests).toEqual([])
    })

    it('refuses a session of an app cookie that is not one', async () => {
      const { user, session } = await signedIn()
      await connectAccount(user)
      const { sid, sv } = verifyUserSessionV2Token(session)!
      const vend = async (value: unknown) => {
        const { status } = await send(
          `${controlApiUrl}/api/v1/internal/sandbox-ui/oauth/token`,
          'POST',
          {
            authorization: `Bearer ${config.internalServiceTokens['rpc-proxy']}`,
            'x-service-token': 'rpc-proxy',
          },
          { ...appBody(user.userId, APP), session: value }
        )
        return status
      }
      expect(await vend({ sid, sv })).toBe(200)
      expect(await vend({ sid, sv: sv + 1 })).toBe(401)
      for (const value of [null, 'x', {}, { sid }, { sv }, { sid: 'x', sv }, { sid, sv: '1' }]) {
        expect(await vend(value), JSON.stringify(value)).toBe(400)
      }
    })
  })
})
