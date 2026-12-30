/**
 * The two tokens that a session gets for rpc-proxy, issued the way a client asks
 * for them: through the real external-rest-api app, over loopback, to the real
 * control-api app on a real Postgres and a real gateway. Sessions come from the
 * production issuers; grants, memberships and every way a session ends, from the
 * production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.external.rpcTokens.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { createPublicKey, randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { HOST_ACCESS_SQL } from '../src/services/access/hostAccess.js'
import {
  type AccessResource,
  checkLiveResourceAccess,
} from '../src/services/access/resourceAccess.js'
import { WORKFLOW_ACCESS_SQL } from '../src/services/access/workflowAccess.js'
import {
  USER_SESSION_MAX_ACTIVE_PER_USER,
  createUserSession,
  revokeAllUserSessions,
  revokeUserSession,
} from '../src/services/auth/userSessionService.js'
import { setUserAgents } from '../src/services/directory/agentAccess.js'
import { updateUserPassword } from '../src/services/directory/memberPassword.js'
import { softDeleteMember } from '../src/services/directory/membership.js'
import { retireDesktopUserInTransaction } from '../src/services/directory/users.js'
import {
  setTeamWorkflowGrants,
  setWorkflowGrants,
} from '../src/services/directory/workflowGrants.js'
import { WORKFLOW_RUN_ID_LABEL } from '../src/services/workflows/workflowRecipeAccessService.js'
import { verifyResourceAccessToken } from '../src/utils/auth/resourceAccessToken.js'
import { verifyRpcAccessToken } from '../src/utils/auth/rpcAuthToken.js'
import { verifyUserSessionV2Token } from '../src/utils/auth/userSessionV2Token.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  ALL_UNION_HOSTS,
  REACHED_UNION_HOSTS,
  type TeamUnionUser,
  UNION_HOSTS,
  UNION_RECIPES,
  UNION_SESSIONS,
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
  /** Gives another pool, or another statement, to the queries it chooses. */
  divert: undefined as
    | ((text: string) => { pool?: import('pg').Pool; text?: string } | undefined)
    | undefined,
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
      const other = testDb.divert?.(text)
      return other?.text !== undefined
        ? current().query(other.text)
        : (other?.pool ?? current()).query(text, values)
    },
    connect: () => (testDb.divert?.('connect')?.pool ?? current()).connect(),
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

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const NS = config.sandboxNamespace
const host = (ref: string): AccessResource => ({ kind: 'host', ref })
const recipe = (name: string, namespace = NS): AccessResource => ({
  kind: 'recipe',
  namespace,
  name,
})
/** Nobody has a grant on it, and it is in no cluster. */
const NOT_THERE = 'never-existed'
/** Exists, and is granted to somebody else only. */
const OF_ANOTHER_USER = 'of-another-user'
const HEADLESS_RECIPE = 'recipe-headless'
const RUN_OF_A_RECIPE = 'recipe-run-child'

describeRealPostgres('Tokens for rpc-proxy (real Postgres, through the edge)', () => {
  const database = `control_api_rpc_tokens_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const servers: Server[] = []
  let adminPool: Pool
  let dbPool: Pool
  /** A pool whose server refuses every connection. */
  let deadPool: Pool
  let operator: string
  let edgeUrl: string
  let controlApiUrl: string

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
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    const closed = new URL(adminUrl)
    closed.port = '1'
    deadPool = new Pool({ connectionString: closed.toString() })

    const other = await seedActiveMember(db(), { agents: [OF_ANOTHER_USER] })
    await setWorkflowGrants(NS, OF_ANOTHER_USER, [other], operator)

    await kube.start()
    for (const name of [...ALL_UNION_HOSTS, OF_ANOTHER_USER]) {
      kube.put('hosts', config.hostsNamespace, hostObject(name))
    }
    const putRecipe = (name: string, spec: object, labels = {}) =>
      kube.put('workflowrecipes', NS, { metadata: { name, namespace: NS, labels }, spec })
    const withUi = {
      workloads: [{ id: 'web', type: 'deployment', image: 'web:1', port: 8080 }],
      ui: { workloadRef: 'web', port: 8080 },
    }
    for (const name of [...Object.values(UNION_RECIPES), OF_ANOTHER_USER]) putRecipe(name, withUi)
    putRecipe(HEADLESS_RECIPE, { workloads: withUi.workloads })
    putRecipe(RUN_OF_A_RECIPE, withUi, { [WORKFLOW_RUN_ID_LABEL]: 'run-1' })

    controlApiUrl = await listen(createApp(gatewayTo(kube)))
    vi.stubEnv('EXTERNAL_REST_API_CONTROL_API_BASE_URL', `${controlApiUrl}/api/v1`)
    vi.stubEnv(
      'EXTERNAL_REST_API_CONTROL_API_SERVICE_TOKEN',
      config.internalServiceTokens['external-rest-api']
    )
    vi.stubEnv(
      'EXTERNAL_REST_API_JWT_PUBLIC_KEY',
      createPublicKey(config.sessionJwtPrivateKey)
        .export({ type: 'spki', format: 'pem' })
        .toString()
    )
    const { createApp: createEdge } = await import('../../external-rest-api/src/app.js')
    edgeUrl = await listen(createEdge())
  }, 120_000)

  afterEach(() => {
    testDb.divert = undefined
  })

  afterAll(async () => {
    try {
      vi.unstubAllEnvs()
      await Promise.all(
        servers.map(server => {
          server.closeAllConnections()
          return new Promise(resolve => server.close(resolve))
        })
      )
      await kube.close()
      if (deadPool) await endPoolAndWaitForClients(deadPool)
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

  async function seedUser(): Promise<TeamUnionUser> {
    const user = await seedTeamUnionUser(db(), operator)
    await grantUnionRecipes(user, operator)
    return user
  }

  interface Answer {
    status: number
    body: Record<string, unknown>
    headers: Headers
  }

  async function post(path: string, session: string, body: unknown): Promise<Answer> {
    const response = await fetch(`${edgeUrl}/api/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
      body: JSON.stringify(body),
    })
    return {
      status: response.status,
      body: JSON.parse((await response.text()) || '{}') as Record<string, unknown>,
      headers: response.headers,
    }
  }
  const askFor = (session: string, resource: unknown) =>
    post('/rpc/resource-token', session, { resource })
  const refusal = ({ status, body }: Answer) => ({ status, body })
  const denied = { status: 403, body: { error: 'resource_access_denied' } }

  describe('POST /rpc/resource-token', () => {
    it('gives a V2 session a token for each Host and recipe the user reaches, and for no other', async () => {
      const user = await seedUser()
      const session = await issueV2Session(user)
      const { sid, sv } = verifyUserSessionV2Token(session)!
      const reached = [
        ...REACHED_UNION_HOSTS.map(host),
        recipe(UNION_RECIPES.direct),
        recipe(UNION_RECIPES.teamA),
        recipe(UNION_RECIPES.teamB),
        recipe(UNION_RECIPES.bothTeams),
        // Granted, and gone from Kubernetes: that is checked when it is used.
        recipe(UNION_RECIPES.directButDeleted),
      ]
      for (const resource of reached) {
        const answer = await askFor(session, resource)
        expect(answer.status, JSON.stringify(resource)).toBe(200)
        expect(answer.headers.get('cache-control')).toBe('no-store')
        const token = String(answer.body.token)
        expect(answer.body).toEqual({ token, resource, expiresInSeconds: 120 })
        expect(verifyResourceAccessToken(token)).toMatchObject({
          sub: user.userId,
          sid,
          sv,
          res: resource,
        })
      }

      for (const resource of [
        host(UNION_HOSTS.formerTeam),
        host(UNION_HOSTS.none),
        host(OF_ANOTHER_USER),
        recipe(UNION_RECIPES.formerTeam),
        recipe(UNION_RECIPES.none),
        recipe(OF_ANOTHER_USER),
        // The name of one that is reached, as the other kind or elsewhere.
        host(UNION_RECIPES.direct),
        recipe(UNION_HOSTS.direct),
        recipe(UNION_RECIPES.direct, `${NS}-other`),
      ]) {
        expect(refusal(await askFor(session, resource)), JSON.stringify(resource)).toEqual(denied)
      }
    })

    it.each([
      ['Host', host],
      ['recipe', recipe],
    ])(
      'answers the same for a %s that does not exist as for one without a grant',
      async (_, of) => {
        const session = await issueV2Session(await seedUser())
        const [missing, notGranted] = [
          await askFor(session, of(NOT_THERE)),
          await askFor(session, of(OF_ANOTHER_USER)),
        ]
        expect(refusal(missing)).toEqual(denied)
        expect(refusal(missing)).toEqual(refusal(notGranted))
        const names = ({ headers }: Answer) => [...headers.keys()].sort()
        expect(names(missing)).toEqual(names(notGranted))
      }
    )

    const direct = host(UNION_HOSTS.direct)
    it('forbids caching the token on the way to the edge too', async () => {
      const response = await fetch(`${controlApiUrl}/api/v1/external/rpc/resource-token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
          'x-service-token': 'external-rest-api',
          'x-user-session-token': await issueV2Session(await seedUser()),
        },
        body: JSON.stringify({ resource: direct }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
    })

    const INVALID_BODIES: Array<[string, unknown]> = [
      ['no resource', {}],
      ['a null resource', { resource: null }],
      ['a name alone', { resource: UNION_HOSTS.direct }],
      ['a list of one', { resource: [direct] }],
      ['a list of two', { resource: [direct, host(UNION_HOSTS.teamA)] }],
      ['a second resource beside', { resource: direct, resources: [host(UNION_HOSTS.teamA)] }],
      ['a list as the body', [{ resource: direct }]],
      ['an unknown kind', { resource: { kind: 'context', ref: UNION_HOSTS.direct } }],
      ['no kind', { resource: { ref: UNION_HOSTS.direct } }],
      ['a Host without a name', { resource: { kind: 'host' } }],
      ['a list of Hosts in one', { resource: { kind: 'host', ref: [UNION_HOSTS.direct] } }],
      [
        'a Host and a recipe in one',
        { resource: { ...direct, namespace: NS, name: UNION_RECIPES.direct } },
      ],
      ['an empty name', { resource: host('') }],
      ['the wildcard', { resource: host('*') }],
      ['a name with a space', { resource: host(` ${UNION_HOSTS.direct}`) }],
      ['an upper-case name', { resource: host(UNION_HOSTS.direct.toUpperCase()) }],
      [
        'a recipe without a namespace',
        { resource: { kind: 'recipe', name: UNION_RECIPES.direct } },
      ],
      ['a recipe without a name', { resource: { kind: 'recipe', namespace: NS } }],
      ['a recipe by its key', { resource: recipe(`${NS}/${UNION_RECIPES.direct}`) }],
    ]
    it('refuses a body that does not name exactly one resource', async () => {
      const session = await issueV2Session(await seedUser())
      expect((await askFor(session, direct)).status).toBe(200)
      for (const [name, body] of INVALID_BODIES) {
        expect(refusal(await post('/rpc/resource-token', session, body)), name).toEqual({
          status: 400,
          body: { error: 'invalid_resource' },
        })
      }
    })

    it('gives nothing to a V1 session, with or without a team', async () => {
      const user = await seedUser()
      for (const teamId of [user.teamA, null]) {
        const session = await issueV1Session(user, teamId)
        for (const resource of [direct, recipe(UNION_RECIPES.direct), host(NOT_THERE)]) {
          expect(refusal(await askFor(session, resource))).toEqual({
            status: 403,
            body: { error: 'session_v2_required' },
          })
        }
        expect(refusal(await askFor(session, null))).toEqual({
          status: 400,
          body: { error: 'invalid_resource' },
        })
      }
    })

    it('answers 401 once the session is not valid, whatever is asked', async () => {
      const user = await seedUser()
      const session = await issueV2Session(user)
      expect((await askFor(session, direct)).status).toBe(200)
      await revokeUserSession(user.userId, verifyUserSessionV2Token(session)!.sid, 'user_revoked')
      for (const resource of [direct, host(NOT_THERE), null]) {
        const answer = await askFor(session, resource)
        expect(answer.status).toBe(401)
        expect(answer.body).toMatchObject({ error: { code: 'invalid_session' } })
      }
      expect((await askFor('not-a-token', direct)).status).toBe(401)
    })

    const readsAccess = (text: string) => text === HOST_ACCESS_SQL || text === WORKFLOW_ACCESS_SQL
    const OUTAGE = {
      status: 503,
      body: { error: 'session_backend_unavailable', retryAfterSeconds: 2 },
    }
    it.each<[string, (text: string) => boolean]>([
      ['the whole database', () => true],
      ['the database from the access query on', readsAccess],
    ])('answers 503 when it cannot reach %s', async (_, isDown) => {
      const session = await issueV2Session(await seedUser())
      for (const resource of [direct, recipe(UNION_RECIPES.direct)]) {
        testDb.divert = text => (isDown(text) ? { pool: deadPool } : undefined)
        const answer = await askFor(session, resource)
        testDb.divert = undefined
        expect(refusal(answer)).toEqual(OUTAGE)
        expect(answer.headers.get('retry-after')).toBe('2')
        expect(answer.headers.get('cache-control')).toBe('no-store')
        expect((await askFor(session, resource)).status).toBe(200)
      }
    })

    it('does not take a broken access query for an outage', async () => {
      const session = await issueV2Session(await seedUser())
      testDb.divert = text =>
        readsAccess(text) ? { text: 'SELECT 1 FROM no_such_table' } : undefined
      expect((await askFor(session, direct)).status).toBe(500)
    })

    it('holds one connection at a time, and asks for the access once', async () => {
      const session = await issueV2Session(await seedUser())
      let held = 0
      let most = 0
      let taken = 0
      const acquired = () => {
        held += 1
        taken += 1
        most = Math.max(most, held)
      }
      const released = () => {
        held -= 1
      }
      dbPool.on('acquire', acquired)
      dbPool.on('release', released)
      try {
        for (const resource of [direct, recipe(UNION_RECIPES.direct)]) {
          testDb.queries.length = 0
          taken = 0
          expect((await askFor(session, resource)).status).toBe(200)
          expect(testDb.queries.filter(readsAccess)).toHaveLength(1)
          // One for the session, and at least another for the access.
          expect(taken).toBeGreaterThanOrEqual(2)
        }
      } finally {
        dbPool.off('acquire', acquired)
        dbPool.off('release', released)
      }
      expect(most).toBe(1)
    })
  })

  describe('an issued token, checked live', () => {
    const row = async (sid: string) =>
      (await dbPool.query('SELECT * FROM external_user_sessions WHERE sid = $1', [sid])).rows[0]

    async function issued(resource = host(UNION_HOSTS.teamA)) {
      const user = await seedUser()
      const session = await issueV2Session(user)
      const claims = verifyResourceAccessToken(
        String((await askFor(session, resource)).body.token)
      )!
      const check = () => checkLiveResourceAccess(db(), claims, claims.res)
      return { user, session, claims, check }
    }

    it('never changes the session it comes from', async () => {
      const { session, claims, check } = await issued()
      const before = await row(claims.sid)
      expect(claims.jti).not.toBe(before.current_jti)
      for (let use = 0; use < 100; use += 1) expect((await check()).sessionLive).toBe(true)
      expect(await row(claims.sid)).toEqual(before)
      expect((await askFor(session, claims.res)).status).toBe(200)
    })

    const ENDINGS: Record<string, (user: TeamUnionUser, session: string) => Promise<unknown>> = {
      logout: async (_, session) => {
        const answer = await post('/auth/logout', session, {})
        expect(answer.status).toBeLessThan(300)
      },
      'closing every session': user => revokeAllUserSessions(user.userId, 'user_revoked_all'),
      'closing that session': (user, session) =>
        revokeUserSession(user.userId, verifyUserSessionV2Token(session)!.sid, 'user_revoked'),
      'a password change': async user => {
        const current = `fixture-${randomUUID()}`
        await dbPool.query(
          'UPDATE users SET password_hash = $2, password_set_at = NOW() WHERE id = $1',
          [user.userId, await bcrypt.hash(current, 4)]
        )
        expect(
          await updateUserPassword(user.userId, user.email, current, `fixture-${randomUUID()}`)
        ).toEqual({ updated: true })
      },
      'too many later sessions': async (user, session) => {
        // The least used one goes. Uses are kept to the second, so without this the
        // sessions of the same second would tie.
        await dbPool.query(
          `UPDATE external_user_sessions SET last_used_at = NOW() - INTERVAL '1 hour' WHERE sid = $1`,
          [verifyUserSessionV2Token(session)!.sid]
        )
        for (let n = 0; n < USER_SESSION_MAX_ACTIVE_PER_USER; n += 1) await issueV2Session(user)
      },
      'the retirement of the user': async user => {
        const client = await dbPool.connect()
        try {
          await client.query('BEGIN')
          await retireDesktopUserInTransaction(client as unknown as DbClient, {
            actor: { kind: 'control_admin', controlAdminId: operator },
            userId: user.userId,
            reason: 'rpc tokens real-pg',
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
    it.each(Object.entries(ENDINGS))('is no longer live after %s', async (_, end) => {
      const { user, session, check } = await issued()
      expect((await check()).sessionLive).toBe(true)
      await end(user, session)
      expect((await check()).sessionLive).toBe(false)
    })

    it('stays live when another session of the user is closed', async () => {
      const { user, check } = await issued()
      const other = await createUserSession({
        userId: user.userId,
        email: user.email,
        authenticationMethods: ['pwd'],
      })
      await revokeUserSession(user.userId, other.identity.sid, 'user_revoked')
      expect((await check()).sessionLive).toBe(true)
    })

    it('loses the access, not the session, when the user leaves the team that gave it', async () => {
      const { user, check } = await issued()
      expect(await check()).toEqual({
        sessionLive: true,
        access: { direct: false, teams: [{ teamId: user.teamA }] },
      })
      await softDeleteMember(user.teamA, user.userId, operator)
      expect(await check()).toEqual({
        sessionLive: true,
        access: { direct: false, teams: [] },
      })
    })
  })

  describe('POST /rpc/token', () => {
    const rpcToken = (session: string, hostRefs: string[], scopes = ['host:message:invoke']) =>
      post('/rpc/token', session, { hostRefs, scopes })

    it('admits the same Hosts whatever team the session names', async () => {
      const user = await seedUser()
      const expected = Object.fromEntries(
        ALL_UNION_HOSTS.map(ref => [
          ref,
          REACHED_UNION_HOSTS.includes(ref) ? [200, [ref]] : [403, { error: 'host_access_denied' }],
        ])
      )
      for (const [name, issue] of Object.entries(UNION_SESSIONS)) {
        const session = await issue(user)
        const answers: Record<string, unknown> = {}
        for (const ref of ALL_UNION_HOSTS) {
          const { status, body } = await rpcToken(session, [ref])
          answers[ref] = [
            status,
            status === 200 ? verifyRpcAccessToken(String(body.token))?.hostRefs : body,
          ]
        }
        expect(answers, name).toEqual(expected)
      }
    })

    it('admits a list only when the user reaches all of it', async () => {
      const user = await seedUser()
      for (const session of [await issueV2Session(user), await issueV1Session(user, user.teamA)]) {
        const all = await rpcToken(session, [...REACHED_UNION_HOSTS])
        expect(all.status).toBe(200)
        expect(verifyRpcAccessToken(String(all.body.token))?.hostRefs).toEqual(REACHED_UNION_HOSTS)
        expect(
          refusal(await rpcToken(session, [...REACHED_UNION_HOSTS, UNION_HOSTS.formerTeam]))
        ).toEqual({ status: 403, body: { error: 'host_access_denied' } })
      }
    })

    it('still names in the token the team of the session, while it is live', async () => {
      const user = await seedUser()
      const teamOf = async (session: string) => {
        const { body } = await rpcToken(session, [UNION_HOSTS.direct])
        const { teamId, accessScope } = jwt.decode(String(body.token)) as jwt.JwtPayload
        return { teamId, accessScope }
      }
      expect(await teamOf(await issueV1Session(user, user.teamA))).toEqual({
        teamId: user.teamA,
        accessScope: 'team',
      })
      const none = { teamId: null, accessScope: 'user' }
      expect(await teamOf(await issueV1Session(user, user.teamC))).toEqual(none)
      expect(await teamOf(await issueV2Session(user))).toEqual(none)
    })

    const appToken = (session: string) => rpcToken(session, ['sandbox-ui'], ['sandbox:ui:view'])
    const NO_SCOPE = { status: 403, body: { error: 'no_permitted_scopes' } }

    /** A user whose only recipe is `name`, granted to them or to their team B. */
    async function userOf(name: string, through: 'direct' | 'teamB' | 'teamC') {
      const user = await seedTeamUnionUser(db(), operator)
      const set = through === 'direct' ? setWorkflowGrants : setTeamWorkflowGrants
      // The writers fail when one call both adds and removes grantees.
      await set(NS, name, [], operator)
      await set(NS, name, [through === 'direct' ? user.userId : user[through]], operator)
      return user
    }

    it.each(['direct', 'teamB'] as const)(
      'gives the scope of the apps for one app reached (%s), whatever the session',
      async through => {
        const user = await userOf(UNION_RECIPES.none, through)
        for (const [name, issue] of Object.entries(UNION_SESSIONS)) {
          const { status, body } = await appToken(await issue(user))
          expect(status, name).toBe(200)
          expect(verifyRpcAccessToken(String(body.token))).toMatchObject({
            scopes: ['sandbox:ui:view'],
            hostRefs: ['sandbox-ui'],
          })
        }
      }
    )

    it.each([
      ['no recipe', undefined, 'direct'],
      ['only an app of a team they left', UNION_RECIPES.none, 'teamC'],
      ['only a recipe without a UI', HEADLESS_RECIPE, 'direct'],
      ['only the child recipe of a run', RUN_OF_A_RECIPE, 'direct'],
      ['only an app that no longer exists', NOT_THERE, 'direct'],
    ] as const)('refuses that scope to a user who reaches %s', async (_, name, through) => {
      const user = name ? await userOf(name, through) : await seedTeamUnionUser(db(), operator)
      for (const [session, issue] of Object.entries(UNION_SESSIONS)) {
        expect(refusal(await appToken(await issue(user))), session).toEqual(NO_SCOPE)
      }
    })

    it('forgets a Host as soon as its direct grant is removed', async () => {
      const user = await seedUser()
      const session = await issueV2Session(user)
      expect((await rpcToken(session, [UNION_HOSTS.direct])).status).toBe(200)
      await setUserAgents(user.userId, [], operator)
      expect((await rpcToken(session, [UNION_HOSTS.direct])).status).toBe(403)
      expect(refusal(await askFor(session, host(UNION_HOSTS.direct)))).toEqual(denied)
    })
  })
})
