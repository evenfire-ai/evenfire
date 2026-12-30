/**
 * The access catalog, the administration of a team named in the path and the creation
 * of a team, through External REST (a child process running its build) in front of
 * the real Control API and a real Postgres, with sessions from the production issuers.
 *
 *   (cd ../external-rest-api && npm run build)
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/externalRestAccess.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { TeamRole } from '../src/profileTypes.js'
import { CATALOG_SECTIONS } from '../src/services/access/catalogSections.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import { createTeamForUser } from '../src/services/directory/teams.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  UNION_CONTEXTS,
  UNION_HOSTS,
  UNION_RECIPES,
  UNION_SESSIONS,
  grantUnionRecipes,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { catalogCluster, failsWith } from './helpers/accessCatalogCluster.js'
import {
  type ExternalRestHttpProcess,
  boundedRequest,
  startExternalRestHttpProcess,
} from './helpers/externalRestHttpProcess.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  fail: null as { text: RegExp; error: Error } | null,
}))
const minimumClient = vi.hoisted(() => ({ enforced: false }))
const invitationDelivery = vi.hoisted(() => ({ registerAndSendInvitation: vi.fn() }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) =>
      testDb.fail?.text.test(text)
        ? Promise.reject(testDb.fail.error)
        : current().query(text, values),
    connect: () => current().connect(),
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: (work: Parameters<typeof actual.withTransaction>[0]) =>
      actual.withTransaction(work, current()),
  }
})
// The registration service that sends the email is another repository.
vi.mock('../src/services/invitationFlowRegistrationService.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  ...invitationDelivery,
}))
// No configuration enforces a minimum client yet: its readiness is fixed as unavailable.
vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: async (
      ...args: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>
    ) => ({
      ...(await actual.resolveEffectiveUserAccessPolicy(...args)),
      ...(minimumClient.enforced
        ? { enforceMinimumClient: true, minimumClientVersion: '99.0.0' }
        : {}),
    }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type Member = { userId: string; email: string }

describeRealPostgres('access and teams through External REST (real Postgres)', () => {
  const database = `control_api_edge_access_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const cluster = catalogCluster(kube)
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let edge: ExternalRestHttpProcess
  let server: Server
  let app: Express
  /** Answers in place of `app` until the end of the test. */
  let instead: ((req: IncomingMessage, res: ServerResponse) => void) | null = null
  /** What External REST sent to Control API. */
  const calls: string[] = []

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    await kube.start()
    for (const name of Object.values(UNION_CONTEXTS)) await cluster.context(name, [])
    for (const [way, name] of Object.entries(UNION_HOSTS)) {
      await cluster.host(name, UNION_CONTEXTS[way as keyof typeof UNION_HOSTS])
    }
    for (const name of Object.values(UNION_RECIPES)) cluster.recipe(name)

    app = createApp(gatewayTo(kube))
    server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url?.replace('/api/v1/external', '')}`)
      ;(instead ?? app)(req, res)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    edge = await startExternalRestHttpProcess({
      controlApiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
      controlApiServiceToken: config.internalServiceTokens['external-rest-api']!,
      jwtPrivateKey: config.sessionJwtPrivateKey,
      jwtIssuer: config.jwtIssuer,
      jwtAudience: config.jwtAudience,
    })
  }, 120_000)

  afterAll(async () => {
    try {
      await edge?.stop()
      server?.closeAllConnections()
      if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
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

  beforeEach(() => {
    calls.length = 0
  })

  afterEach(() => {
    kube.resetAnswers()
    testDb.fail = null
    minimumClient.enforced = false
    instead = null
  })

  type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'
  function send(
    session: string,
    method: Method,
    path: string,
    body?: object,
    headers: Record<string, string> = {}
  ) {
    const sent = boundedRequest(edge.baseUrl)
      [method](`/api/v1${path}`)
      .set({ authorization: `Bearer ${session}`, ...headers })
    return body ? sent.send(body) : sent
  }
  const answer = ({ status, body }: { status: number; body: unknown }) => ({ status, body })

  /** Every request over the limit, by the real limiter of a Control API of its own. */
  function overTheLimit() {
    const { approvalRlExternalEdgePerMin } = config
    config.approvalRlExternalEdgePerMin = 1
    const limited = createApp(gatewayTo(kube))
    config.approvalRlExternalEdgePerMin = approvalRlExternalEdgePerMin
    instead = limited
  }
  const unreachable = (req: IncomingMessage) => void req.socket.destroy()

  async function member(): Promise<Member> {
    const userId = await seedActiveMember(db(), {})
    const { rows } = await dbPool.query('SELECT email FROM users WHERE id = $1', [userId])
    return { userId, email: (rows[0] as { email: string }).email }
  }

  describe('GET /me/access/catalog', () => {
    it('answers what Control API does, the same for every session of the user', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      await grantUnionRecipes(user, operator)
      const answers = []
      for (const issue of Object.values(UNION_SESSIONS)) {
        const session = await issue(user)
        const direct = await boundedRequest(server)
          .get('/api/v1/external/access/catalog')
          .set({
            authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
            'x-service-token': 'external-rest-api',
            'x-user-session-token': session,
          })
        // Neither a team nor a user in the query changes it.
        const query = `?teamId=${user.teamA}&userId=${randomUUID()}`
        const response = await send(session, 'get', `/me/access/catalog${query}`)
        expect(response.headers['cache-control']).toBe('no-store')
        expect(answer(response)).toEqual({ status: 200, body: direct.body })
        answers.push(response.body)
      }
      for (const other of answers) expect(other).toEqual(answers[0])
      expect(answers[0].sections.hosts.items.map((host: { name: string }) => host.name)).toEqual([
        UNION_HOSTS.bothTeams,
        UNION_HOSTS.direct,
        UNION_HOSTS.teamA,
        UNION_HOSTS.teamB,
      ])
    })

    it('asks for the sections of the request, each one that Control API knows', async () => {
      const session = await issueV2Session(await member())
      const statuses = async (sections: string) => {
        const { body } = await send(session, 'get', `/me/access/catalog?sections=${sections}`)
        return Object.fromEntries(
          CATALOG_SECTIONS.map(section => [section, body.sections?.[section].status])
        )
      }
      const only = (...asked: string[]) =>
        Object.fromEntries(
          CATALOG_SECTIONS.map(section => [
            section,
            asked.includes(section) ? 'ok' : 'not_requested',
          ])
        )
      for (const section of CATALOG_SECTIONS) expect(await statuses(section)).toEqual(only(section))
      expect(await statuses('apps,hosts')).toEqual(only('apps', 'hosts'))
      expect(await statuses(CATALOG_SECTIONS.join(','))).toEqual(only(...CATALOG_SECTIONS))
    })

    it('relays the failures of Control API with their status and code', async () => {
      const session = await issueV2Session(await member())
      const read = () => send(session, 'get', '/me/access/catalog')

      testDb.fail = { text: /user_agents/, error: new Error('connection terminated') }
      const down = await read()
      expect(answer(down)).toEqual({ status: 503, body: { error: 'authority_unavailable' } })
      expect(down.headers['retry-after']).toBe('2')

      testDb.fail = {
        text: /user_agents/,
        error: Object.assign(new Error('syntax'), { code: '42601' }),
      }
      expect((await read()).status).toBe(500)
      testDb.fail = null

      minimumClient.enforced = true
      expect(answer(await read())).toEqual({ status: 426, body: { error: 'upgrade_required' } })
      minimumClient.enforced = false

      overTheLimit()
      expect((await read()).status).toBe(200)
      const limited = await read()
      expect(answer(limited)).toEqual({
        status: 429,
        body: { error: 'rate_limited', retryAfterSeconds: expect.any(Number) },
      })
      expect(limited.headers['retry-after']).toBe(String(limited.body.retryAfterSeconds))
      expect(limited.headers['cache-control']).toBe('no-store')
    })

    it('is a 200 with the state of each section when Kubernetes fails', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      kube.answerReadOf('contexts', null, failsWith(500))
      const session = await issueV2Session(user)
      const response = await send(session, 'get', '/me/access/catalog?sections=contexts')
      expect(response.status).toBe(200)
      expect(response.body.sections.contexts).toEqual({
        status: 'error',
        errors: [{ code: 'source_unavailable' }],
      })
    })
  })

  describe('/teams/:teamId', () => {
    let caller: Member
    /** Where `caller` is an admin. */
    let teamB: string
    /** The team of the session, where `caller` is a plain member. */
    let teamA: string

    beforeAll(async () => {
      caller = await member()
      teamA = await team('member')
      teamB = await team('admin')
    })

    beforeEach(() => {
      invitationDelivery.registerAndSendInvitation.mockReset().mockResolvedValue(undefined)
    })

    /** A new team of somebody else, with `caller` in it. */
    async function team(role: TeamRole): Promise<string> {
      const { id } = await createTeamForUser((await member()).userId, `team-${randomUUID()}`)
      await addMemberToTeam(id, caller.userId, operator, role)
      return id
    }
    async function memberOf(teamId: string): Promise<Member> {
      const added = await member()
      await addMemberToTeam(teamId, added.userId, operator)
      return added
    }
    const nameOf = async (teamId: string) =>
      (await dbPool.query('SELECT name FROM teams WHERE id = $1', [teamId])).rows[0].name
    const membership = async (teamId: string, userId: string) =>
      (
        await dbPool.query(
          'SELECT role, status FROM team_members WHERE team_id = $1 AND user_id = $2',
          [teamId, userId]
        )
      ).rows[0]
    const invitationsTo = async (email: string) =>
      (
        await dbPool.query(
          `SELECT it.team_id::text AS "teamId", it.role
             FROM invitations i JOIN invitation_teams it ON it.invitation_id = i.id
            WHERE i.email = $1`,
          [email]
        )
      ).rows

    /** The four mutations on `teamId`: what each sends and what it leaves in the database. */
    async function mutations(teamId: string) {
      const name = `renamed-${randomUUID()}`
      const [promoted, removed] = [await memberOf(teamId), await memberOf(teamId)]
      const email = `invited-${randomUUID()}@example.test`
      const before = await nameOf(teamId)
      const path = `/teams/${teamId}`
      return [
        {
          call: ['put', `${path}/name`, { name }] as const,
          ok: { status: 200, body: { team: { id: teamId, name } } },
          state: () => nameOf(teamId),
          before,
          after: name,
        },
        {
          call: ['patch', `${path}/members/${promoted.userId}/role`, { role: 'inviter' }] as const,
          ok: { status: 200, body: expect.objectContaining({ role: 'inviter' }) },
          state: () => membership(teamId, promoted.userId),
          before: { role: 'member', status: 'active' },
          after: { role: 'inviter', status: 'active' },
        },
        {
          call: ['post', `${path}/members/invite`, { email, role: 'inviter' }] as const,
          ok: { status: 201, body: expect.objectContaining({ email }) },
          state: () => invitationsTo(email),
          before: [],
          after: [{ teamId, role: 'inviter' }],
        },
        {
          call: ['delete', `${path}/members/${removed.userId}`, undefined] as const,
          ok: { status: 200, body: expect.anything() },
          state: () => membership(teamId, removed.userId),
          before: { role: 'member', status: 'active' },
          after: { role: 'member', status: 'deleted' },
        },
      ]
    }

    async function expectAllowed(session: string, teamId: string) {
      for (const { call, ok, state, after } of await mutations(teamId)) {
        calls.length = 0
        const [method, path, body] = call
        expect(answer(await send(session, method, path, body)), path).toEqual(ok)
        expect(await state()).toEqual(after)
        expect(calls, path).toHaveLength(1)
      }
    }
    async function expectForbidden(session: string, teamId: string) {
      for (const { call, state, before } of await mutations(teamId)) {
        const [method, path, body] = call
        expect((await send(session, method, path, body)).status, path).toBe(403)
        expect(await state()).toEqual(before)
      }
    }

    const SESSIONS: Record<string, () => Promise<string>> = {
      'a V2 session': () => issueV2Session(caller),
      'a V1 session of another team, as a member': () => issueV1Session(caller, teamA, 'member'),
      'a V1 session without a team': () => issueV1Session(caller, null),
    }

    it.each(Object.keys(SESSIONS))('an admin administers the team with %s', async kind => {
      const session = await SESSIONS[kind]()
      await expectAllowed(session, teamB)

      const found = await memberOf(teamB)
      const search = `/teams/${teamB}/directory/search?q=${encodeURIComponent(found.email)}`
      // The team of the path, whatever team the query asks for.
      for (const query of [search, `${search}&teamId=${teamA}`]) {
        const { status, body } = await send(session, 'get', query)
        expect(status).toBe(200)
        expect(JSON.stringify(body.items)).toContain(found.email)
      }
      expect(answer(await send(session, 'get', `/teams/${teamB}`))).toEqual({
        status: 200,
        body: { team: { id: teamB, name: await nameOf(teamB), role: 'admin' } },
      })
    })

    it('refuses whoever is not an admin now, whatever the role in the token', async () => {
      const demotedFrom = await team('admin')
      const session = await issueV1Session(caller, demotedFrom, 'admin')
      await expectAllowed(session, demotedFrom)
      await addMemberToTeam(demotedFrom, caller.userId, operator, 'member')
      await expectForbidden(session, demotedFrom)
      // An admin of the session's team who is a member of the one in the path.
      await expectForbidden(await issueV1Session(caller, teamB, 'admin'), teamA)
    })

    it('lets an inviter invite and nothing else', async () => {
      const teamId = await team('inviter')
      const session = await issueV2Session(caller)
      const statuses = []
      for (const { call } of await mutations(teamId)) {
        const [method, path, body] = call
        statuses.push((await send(session, method, path, body)).status)
      }
      expect(statuses).toEqual([403, 403, 201, 403])
    })

    it('answers the same 403 for a team the caller left, never joined or does not exist', async () => {
      const left = await team('admin')
      await softDeleteMember(left, caller.userId, operator)
      const { id: never } = await createTeamForUser((await member()).userId, `n-${randomUUID()}`)
      const session = await issueV1Session(caller, left, 'admin')
      const bodies = new Set<string>()
      for (const teamId of [left, never, randomUUID()]) {
        for (const path of [`/teams/${teamId}`, `/teams/${teamId}/directory/search?q=a`]) {
          const response = await send(session, 'get', path)
          expect(response.status, path).toBe(403)
          bodies.add(response.text)
        }
      }
      await expectForbidden(session, left)
      expect(bodies.size).toBe(1)
    })

    it('answers 404 only for a member that does not exist', async () => {
      const session = await issueV2Session(caller)
      const path = `/teams/${teamB}/members/${randomUUID()}`
      expect((await send(session, 'patch', `${path}/role`, { role: 'member' })).status).toBe(404)
      expect((await send(session, 'delete', path)).status).toBe(404)
    })

    it('keeps the caller from changing or removing their own membership', async () => {
      const session = await issueV2Session(caller)
      const statuses = []
      for (const id of [caller.userId, caller.userId.toUpperCase()]) {
        const path = `/teams/${teamB}/members/${id}`
        const role = await send(session, 'patch', `${path}/role`, { role: 'member' })
        const removal = await send(session, 'delete', path)
        statuses.push([role.status, role.body.error, removal.status, removal.body.error])
      }
      expect(statuses).toEqual([
        [
          400,
          'Use dedicated self-role flow; self role change disabled here',
          400,
          'Cannot delete yourself from this endpoint',
        ],
        [400, 'invalid_target', 400, 'invalid_target'],
      ])
      expect(calls).toEqual([])
      expect(await membership(teamB, caller.userId)).toEqual({ role: 'admin', status: 'active' })
    })

    it('relays 4xx and 503 of Control API, and answers 502 for the rest', async () => {
      const session = await issueV2Session(caller)
      const rename = () => send(session, 'put', `/teams/${teamB}/name`, { name: 'not-applied' })
      const before = await nameOf(teamB)

      minimumClient.enforced = true
      expect(answer(await rename())).toEqual({ status: 426, body: { error: 'upgrade_required' } })
      minimumClient.enforced = false

      testDb.fail = { text: /UPDATE teams/, error: new Error('update failed') }
      expect(answer(await rename())).toEqual({
        status: 502,
        body: { error: 'upstream_unavailable' },
      })

      testDb.fail = { text: /SELECT tm.team_id, tm.role/, error: new Error('terminated') }
      const down = await rename()
      expect(answer(down)).toEqual({ status: 503, body: { error: 'authority_unavailable' } })
      expect(down.headers['retry-after']).toBe('2')
      testDb.fail = null

      instead = unreachable
      expect(answer(await rename())).toEqual({
        status: 502,
        body: { error: 'upstream_unavailable' },
      })
      expect(await nameOf(teamB)).toBe(before)

      overTheLimit()
      expect((await send(session, 'get', `/teams/${teamB}`)).status).toBe(200)
      const limited = await rename()
      expect(answer(limited)).toEqual({
        status: 429,
        body: { error: 'rate_limited', retryAfterSeconds: expect.any(Number) },
      })
      expect(limited.headers['retry-after']).toBe(String(limited.body.retryAfterSeconds))
      expect(await nameOf(teamB)).toBe(before)
    })
  })

  describe('POST /team', () => {
    it.each([
      ['a client', {}],
      ['a browser', { origin: 'http://127.0.0.1', 'sec-fetch-site': 'same-origin' }],
    ])('gives %s the team, and no session', async (_label, headers) => {
      const user = await member()
      for (const session of [await issueV2Session(user), await issueV1Session(user, null)]) {
        calls.length = 0
        const name = `created-${randomUUID()}`
        const response = await send(session, 'post', '/team', { name }, headers)
        expect(answer(response)).toEqual({
          status: 201,
          body: { team: { id: expect.any(String), name, role: 'admin' } },
        })
        expect(response.headers['set-cookie']).toBeUndefined()
        expect(calls).toEqual(['POST /teams'])
        const { rows } = await dbPool.query(
          'SELECT role, status FROM team_members WHERE team_id = $1 AND user_id = $2',
          [response.body.team.id, user.userId]
        )
        expect(rows).toEqual([{ role: 'admin', status: 'active' }])
      }
    })
  })
})
