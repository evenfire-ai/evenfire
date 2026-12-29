/**
 * The Host access route against a real Postgres and a real gateway: a user enters a Host directly
 * or through any of their active teams, whatever team the RPC token names. Grants and memberships
 * are written by the production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.rpcAccessUsers.hostUnion.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { resolveEffectiveUserAccessPolicy } from '../src/services/access/userAccessRuntimePolicy.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import { setTeamAgents } from '../src/services/directory/agentAccess.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import { createTeamForUser } from '../src/services/directory/teams.js'
import { signRpcAccessToken, verifyRpcAccessToken } from '../src/utils/auth/rpcAuthToken.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import { hostObject } from './helpers/fakeOperationalGateway.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => current().query(text, values),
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

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const HOSTS = {
  direct: 'host-direct',
  teamA: 'host-team-a',
  teamB: 'host-team-b',
  bothTeams: 'host-both-teams',
  formerTeam: 'host-former-team',
  none: 'host-none',
} as const
const ALL_HOSTS = Object.values(HOSTS)
const REACHED = new Set<string>([HOSTS.direct, HOSTS.teamA, HOSTS.teamB, HOSTS.bothTeams])

describeRealPostgres('Host access through any team (real Postgres)', () => {
  const database = `control_api_host_union_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let app: Express

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    await kube.start()
    for (const name of ALL_HOSTS) kube.put('hosts', config.hostsNamespace, hostObject(name))
    app = createApp(gatewayTo(kube))
  }, 120_000)

  afterAll(async () => {
    try {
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

  /** A user active in teams A and B and removed from team C, with one direct grant. */
  async function seedUser() {
    const userId = await seedActiveMember(db(), { agents: [HOSTS.direct] })
    const owner = await seedActiveMember(db(), {})
    const team = async (hosts: string[]) => {
      const { id } = await createTeamForUser(owner, `team-${randomUUID()}`)
      await addMemberToTeam(id, userId, operator)
      await setTeamAgents(id, hosts, operator)
      return id
    }
    const teamA = await team([HOSTS.teamA, HOSTS.bothTeams])
    const teamB = await team([HOSTS.teamB, HOSTS.bothTeams])
    const teamC = await team([HOSTS.formerTeam])
    await softDeleteMember(teamC, userId, operator)
    const { rows } = await dbPool.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1',
      [userId]
    )
    return { userId, email: rows[0]!.email, teamA, teamB, teamC }
  }

  /** The RPC token `POST /external/rpc/token` issues to a V1 session of `teamId`. */
  async function mintAs(
    user: { userId: string; email: string },
    teamId: string | null,
    hostRef: string
  ): Promise<string> {
    const { token: session } = await issueExternalUserSession(
      {
        contract: 'v1',
        userId: user.userId,
        email: user.email,
        teamId,
        role: 'member',
        authenticationMethods: ['pwd'],
      },
      { policy: await resolveEffectiveUserAccessPolicy() }
    )
    const response = await request(app)
      .post('/api/v1/external/rpc/token')
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
      })
      .send({ hostRefs: [hostRef], scopes: ['host:message:invoke'], sessionToken: session })
    expect(response.status).toBe(200)
    expect(verifyRpcAccessToken(response.body.token)?.teamId ?? null).toBe(teamId)
    return response.body.token
  }

  async function resolve(
    method: 'GET' | 'POST',
    userId: string,
    hostRef: string,
    rpcToken: string
  ): Promise<{ status: number; reason: string | undefined }> {
    const path = `/api/v1/rpc/access/users/${userId}/mcp-hosts/${hostRef}`
    const call = method === 'GET' ? request(app).get(path) : request(app).post(path)
    call.set({
      authorization: `Bearer ${config.internalServiceTokens['rpc-proxy']}`,
      'x-service-token': 'rpc-proxy',
      'x-rpc-access-token': rpcToken,
    })
    const response = await (method === 'GET'
      ? call
      : call.send({ runId: randomUUID(), sessionId: 'session-1', origin: 'direct_chat' }))
    return { status: response.status, reason: response.headers['x-host-access-denial-reason'] }
  }

  it.each(['GET', 'POST'] as const)(
    '%s keeps a Host of two teams when the user leaves the team of their session, and denies it when they leave both',
    async method => {
      const user = await seedUser()
      const rpcToken = await mintAs(user, user.teamA, HOSTS.bothTeams)
      const answer = () => resolve(method, user.userId, HOSTS.bothTeams, rpcToken)

      expect(await answer()).toEqual({ status: 200, reason: undefined })
      await softDeleteMember(user.teamA, user.userId, operator)
      expect(await answer()).toEqual({ status: 200, reason: undefined })
      await softDeleteMember(user.teamB, user.userId, operator)
      expect(await answer()).toEqual({ status: 403, reason: 'directory_grant_missing' })
    }
  )

  it('authorizes every Host a V1 session can get a token for', async () => {
    const user = await seedUser()
    for (const [teamId, hostRef] of [
      [user.teamA, HOSTS.teamA],
      [user.teamA, HOSTS.direct],
      [user.teamB, HOSTS.teamB],
      [null, HOSTS.direct],
    ] as const) {
      const rpcToken = await mintAs(user, teamId, hostRef)
      expect(await resolve('GET', user.userId, hostRef, rpcToken)).toEqual({
        status: 200,
        reason: undefined,
      })
    }
  })

  // Signed here because token issuance does not put another team's Host in a token.
  it.each(['teamA', 'teamB', 'teamC', null] as const)(
    'with a token of %s, authorizes the direct Host and those of the active teams, and no other',
    async tokenTeam => {
      const user = await seedUser()
      const rpcToken = signRpcAccessToken({
        sub: user.userId,
        typ: 'user',
        accessScope: tokenTeam ? 'team' : 'user',
        teamId: tokenTeam ? user[tokenTeam] : null,
        scopes: ['host:message:invoke'],
        hostRefs: ALL_HOSTS,
        jti: randomUUID(),
      })
      const answers: Record<string, unknown> = {}
      for (const hostRef of ALL_HOSTS) {
        answers[hostRef] = await resolve('GET', user.userId, hostRef, rpcToken)
      }
      expect(answers).toEqual(
        Object.fromEntries(
          ALL_HOSTS.map(hostRef => [
            hostRef,
            REACHED.has(hostRef)
              ? { status: 200, reason: undefined }
              : { status: 403, reason: 'directory_grant_missing' },
          ])
        )
      )
    }
  )
})
