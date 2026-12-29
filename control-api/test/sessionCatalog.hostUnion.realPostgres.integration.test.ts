/**
 * The session catalog route against a real Postgres: it lists the sessions of every Host the user
 * enters, directly or through any of their active teams, whatever session asks. Sessions are
 * issued by the production issuers and authenticated by the real middleware; rows enter the
 * catalog through the real ingest.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/sessionCatalog.hostUnion.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { buildSessionCatalogPage, parseSessionCatalogPage } from '@clerum/session-catalog-contract'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import { setTeamAgents } from '../src/services/directory/agentAccess.js'
import { softDeleteMember } from '../src/services/directory/membership.js'
import { listSessionCatalogPage } from '../src/services/sessionCatalog/readService.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  ALL_UNION_HOSTS,
  REACHED_UNION_HOSTS,
  type TeamUnionUser,
  UNION_HOSTS,
  issueV1Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  SessionCatalogDatabase,
  dbId,
  hostToken,
  postBatch,
  session,
  upsertEvent,
} from './helpers/sessionCatalogRealPostgres.js'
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

// V2 sessions are not accepted by default yet; the rest is the real resolved policy.
vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: async (
      ...args: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>
    ) => ({ ...(await actual.resolveEffectiveUserAccessPolicy(...args)), acceptV2: true }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const NEWEST_MS = 1_700_000_000_000

describeRealPostgres('session catalog of every Host the user enters (real Postgres)', () => {
  const database = `control_api_catalog_union_${randomUUID().replace(/-/g, '')}`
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

  /** The union user, with one session on every Host, in the order of `ALL_UNION_HOSTS`. */
  async function seedCatalogUser(): Promise<TeamUnionUser> {
    const user = await seedTeamUnionUser(db(), operator)
    const ingest = new SessionCatalogDatabase(dbPool, dbPool).app()
    for (const [index, hostRef] of ALL_UNION_HOSTS.entries()) {
      const input = session({
        userId: user.userId,
        hostRef,
        chatId: 'chat',
        lastActivityAtMs: NEWEST_MS - index,
      })
      const response = await postBatch(
        ingest,
        { hostEpoch: `${dbId()}.1`, events: [upsertEvent(1, input)] },
        hostToken(hostRef)
      )
      expect(response.status).toBe(200)
    }
    return user
  }

  const issueV2Session = async (user: TeamUnionUser) =>
    (
      await createUserSession({
        userId: user.userId,
        email: user.email,
        authenticationMethods: ['pwd'],
      })
    ).token

  const SESSIONS: Record<string, (user: TeamUnionUser) => Promise<string>> = {
    'a V1 session of team A': user => issueV1Session(user, user.teamA),
    'a V1 session of team B': user => issueV1Session(user, user.teamB),
    'a V1 session of the team they left': user => issueV1Session(user, user.teamC),
    'a V1 session without a team': user => issueV1Session(user, null),
    'a V2 session': issueV2Session,
  }

  function list(user: TeamUnionUser, sessionToken: string, query: Record<string, string> = {}) {
    return request(app)
      .get(`/api/v1/external/users/${user.userId}/sessions`)
      .query(query)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': sessionToken,
      })
  }

  /** What the desktop reads from a 200. */
  function pageOf(response: request.Response): { hosts: string[]; nextCursor?: string } {
    expect(response.body).not.toHaveProperty('error')
    expect(response.status).toBe(200)
    const parsed = parseSessionCatalogPage(response.body)
    if (!parsed.ok) throw new Error(parsed.reason)
    return { hosts: parsed.items.map(item => item.agent), nextCursor: parsed.nextCursor }
  }

  it.each(Object.keys(SESSIONS))(
    '%s lists the direct Host and those of every active team, without Kubernetes',
    async name => {
      const user = await seedCatalogUser()
      const sessionToken = await SESSIONS[name]!(user)
      const kubernetesReads = kube.requests.length

      expect(pageOf(await list(user, sessionToken)).hosts).toEqual(REACHED_UNION_HOSTS)
      expect(kube.requests).toHaveLength(kubernetesReads)
    }
  )

  it('the service lists the same Hosts for the user alone', async () => {
    const user = await seedCatalogUser()
    const outcome = await listSessionCatalogPage({
      userId: user.userId,
      agent: null,
      limit: 50,
      cursor: null,
    })
    if (outcome.kind !== 'page') throw new Error(outcome.kind)
    expect(outcome.page.items.map(item => item.agent)).toEqual(REACHED_UNION_HOSTS)
  })

  it('a cursor continues the list in any other session of the user', async () => {
    const user = await seedCatalogUser()
    const seen: string[] = []
    let cursor: string | undefined
    for (const name of [
      'a V1 session of team A',
      'a V1 session of team B',
      'a V2 session',
      'a V1 session without a team',
    ]) {
      const page = pageOf(
        await list(user, await SESSIONS[name]!(user), {
          limit: '1',
          ...(cursor === undefined ? {} : { cursor }),
        })
      )
      seen.push(...page.hosts)
      cursor = page.nextCursor
    }
    expect(seen).toEqual(REACHED_UNION_HOSTS)
    expect(cursor).toBeUndefined()
  })

  it('leaving a team between two pages drops its Hosts from the next one', async () => {
    const user = await seedCatalogUser()
    const sessionToken = await issueV2Session(user)
    const first = pageOf(await list(user, sessionToken, { limit: '1' }))
    expect(first.hosts).toEqual([UNION_HOSTS.direct])

    await softDeleteMember(user.teamB, user.userId, operator)
    expect(pageOf(await list(user, sessionToken, { cursor: first.nextCursor! })).hosts).toEqual([
      UNION_HOSTS.teamA,
      UNION_HOSTS.bothTeams,
    ])

    await setTeamAgents(user.teamA, [], operator)
    expect(pageOf(await list(user, sessionToken)).hosts).toEqual([UNION_HOSTS.direct])
  })

  it('a cursor bound to a team answers 400 invalid_cursor, even in a session of that team', async () => {
    const user = await seedCatalogUser()
    const row = (hostRef: string) => ({
      hostRef,
      chatId: 'chat',
      title: null,
      lastActivityAt: NEWEST_MS,
      turnCount: 1,
      messageCount: 2,
      state: null,
      activeTaskId: null,
      pendingApproval: false,
      pendingConnect: null,
    })
    const { nextCursor } = buildSessionCatalogPage(
      [row(UNION_HOSTS.direct), row(UNION_HOSTS.teamA)],
      { userId: user.userId, teamId: user.teamA, agent: null, limit: 1 }
    )
    const response = await list(user, await issueV1Session(user, user.teamA), {
      cursor: nextCursor!,
    })
    expect(response.status).toBe(400)
    expect(response.body).toEqual({ error: 'invalid_cursor' })
  })
})
