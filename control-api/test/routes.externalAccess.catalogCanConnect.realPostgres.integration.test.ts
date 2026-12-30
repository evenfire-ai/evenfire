/**
 * What the catalog says about connecting an account (`canConnect`), against what
 * asking for the authorize URL answers: every kind of server, sound or refused
 * for its configuration, with both kinds of account, for users who enter through
 * a team or directly, with a Host that cannot be read.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.externalAccess.catalogCanConnect.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import type { GrantScope } from '../src/oauth/mcpServerOAuthSpec.js'
import type { CatalogConnector } from '../src/services/access/accessCatalog.js'
import { setTeamAgents } from '../src/services/directory/agentAccess.js'
import { addMemberToTeam } from '../src/services/directory/membership.js'
import { createTeamForUser } from '../src/services/directory/teams.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  CONSENT_SECRET,
  type ConsentServerCase,
  consentServerCases,
} from './fixtures/mcpConsentServers.js'
import { issueV2Session } from './fixtures/teamUnionUser.js'
import { catalogCluster, failsWith, neverAnswers } from './helpers/accessCatalogCluster.js'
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

vi.mock('../src/services/rateLimiterService.js', () => ({
  checkAndIncrement: vi.fn().mockResolvedValue({
    allowed: true,
    backendAvailable: true,
    remaining: 59,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
  }),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const SCOPES = ['user', 'context'] as const
const CASES = await consentServerCases()
/** Every server of the cluster: each case once per kind of account. */
const SERVERS = SCOPES.flatMap(scope =>
  CASES.map(server => ({ ...server, scope, name: `${server.name}-${scope}` }))
)

interface Situation {
  agents?: string[]
  contexts?: string[]
  teamAgents: string[]
  /** Whether `host-bad` is unreadable. */
  fault?: true
  /** In each Context shown, for a server whose configuration is sound. */
  answer: Record<string, Record<GrantScope, boolean | null>>
}

// All enter `host-ok`, of `ctx`, or the catalog would not show its servers.
const SITUATIONS: Record<string, Situation> = {
  'an agent of the user': {
    agents: ['host-ok'],
    teamAgents: [],
    answer: { ctx: { user: true, context: true } },
  },
  'an agent of a team': {
    teamAgents: ['host-ok'],
    answer: { ctx: { user: true, context: false } },
  },
  'an agent of a team, and the Context directly': {
    contexts: ['ctx'],
    teamAgents: ['host-ok'],
    answer: { ctx: { user: true, context: true } },
  },
  'an agent of a team, and an unreadable one of the user': {
    agents: ['host-bad'],
    teamAgents: ['host-ok'],
    fault: true,
    answer: { ctx: { user: true, context: null } },
  },
  'an agent of a team, and an unreadable one of the team': {
    teamAgents: ['host-ok', 'host-bad'],
    fault: true,
    answer: { ctx: { user: true, context: false } },
  },
  'an agent of the user, and an unreadable one of the user': {
    agents: ['host-ok', 'host-bad'],
    teamAgents: [],
    fault: true,
    answer: { ctx: { user: true, context: true } },
  },
  'an agent of a team, and another Context that enables the same servers directly': {
    agents: ['host-2'],
    contexts: ['ctx-2'],
    teamAgents: ['host-ok'],
    answer: { ctx: { user: true, context: false }, 'ctx-2': { user: true, context: true } },
  },
}

describeRealPostgres('canConnect of the access catalog (real Postgres)', () => {
  const database = `control_api_catalog_connect_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const originalCallbackBaseUrl = config.oauthCallbackBaseUrl
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let app: Express

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    config.oauthCallbackBaseUrl = 'https://control.example.com'

    await kube.start()
    const cluster = catalogCluster(kube)
    for (const { name, spec, scope } of SERVERS) cluster.server(name, spec(scope))
    const names = SERVERS.map(({ name }) => name)
    for (const context of ['ctx', 'ctx-2']) await cluster.context(context, names)
    for (const host of ['host-ok', 'host-bad']) await cluster.host(host, 'ctx')
    await cluster.host('host-2', 'ctx-2')
    const gateway = gatewayTo(kube)
    // The temporary API serves no core resources.
    vi.spyOn(gateway, 'getSecret').mockResolvedValue({
      metadata: { name: CONSENT_SECRET.name },
      data: CONSENT_SECRET.data,
    } as never)
    app = createApp(gateway)
  }, 120_000)

  afterAll(async () => {
    try {
      config.oauthCallbackBaseUrl = originalCallbackBaseUrl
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

  afterEach(() => kube.resetAnswers())

  async function seedUser({ agents, contexts, teamAgents }: Situation) {
    const userId = await seedActiveMember(db(), { agents, contexts })
    const owner = await seedActiveMember(db(), {})
    const { id: teamId } = await createTeamForUser(owner, `team-${randomUUID()}`)
    await addMemberToTeam(teamId, userId, operator)
    await setTeamAgents(teamId, teamAgents, operator)
    const { rows } = await dbPool.query('SELECT email FROM users WHERE id = $1', [userId])
    const session = await issueV2Session({ userId, email: (rows[0] as { email: string }).email })
    return { userId, session }
  }

  const as = (service: 'external-rest-api' | 'rpc-proxy') => ({
    authorization: `Bearer ${config.internalServiceTokens[service]}`,
    'x-service-token': service,
  })

  async function connectorsOf(session: string): Promise<Map<string, CatalogConnector>> {
    const response = await request(app)
      .get('/api/v1/external/access/catalog?sections=connectors')
      .set({ ...as('external-rest-api'), 'x-user-session-token': session })
    expect(response.status, response.text).toBe(200)
    const items = response.body.sections.connectors.items as CatalogConnector[]
    return new Map(items.map(item => [`${item.contextRef}/${item.name}`, item]))
  }

  const askToConnect = async (userId: string, contextId: string, mcpServerName: string) =>
    (
      await request(app)
        .post('/api/v1/internal/mcp-oauth/authorize-url')
        .set(as('rpc-proxy'))
        .send({ mcpServerName, userId, contextId })
    ).status

  /** What the connection may answer for each value, with every read working or not. */
  const answersFor = (value: boolean | null, server: ConsentServerCase, fault?: true) => {
    if (value === true) return [200]
    if (value === null) return [500]
    // A refused configuration is only reached past the access, which may be unreadable.
    return fault && server.refusal && !server.beforeAccess
      ? [403, server.refusal.status, 500]
      : [403, ...(server.refusal ? [server.refusal.status] : [])]
  }

  it.each(Object.entries(SITUATIONS))('through %s', async (_name, situation) => {
    const { userId, session } = await seedUser(situation)
    if (situation.fault) kube.answerReadOf('hosts', 'host-bad', failsWith(500))
    const connectors = await connectorsOf(session)
    const contexts = Object.entries(situation.answer)
    expect(connectors.size).toBe(SERVERS.length * contexts.length)

    for (const [contextRef, answer] of contexts) {
      for (const server of SERVERS) {
        const pair = `${contextRef}/${server.name}`
        const { canConnect } = connectors.get(pair)!
        expect(canConnect, pair).toBe(server.refusal ? false : answer[server.scope])
        expect(answersFor(canConnect, server, situation.fault), pair).toContain(
          await askToConnect(userId, contextRef, server.name)
        )
      }
    }
  })

  it('does not know, at the production deadline, while the only Host that counts is silent', async () => {
    const situation = SITUATIONS['an agent of a team, and an unreadable one of the user']!
    const { userId, session } = await seedUser(situation)
    kube.answerReadOf('hosts', 'host-bad', neverAnswers)
    const startedAt = performance.now()
    const connectors = await connectorsOf(session)
    const elapsedMs = performance.now() - startedAt
    expect(elapsedMs).toBeGreaterThan(4_900)
    expect(elapsedMs).toBeLessThan(9_500)
    expect(connectors.get('ctx/baked-user')!.canConnect).toBe(true)
    expect(connectors.get('ctx/baked-context')!.canConnect).toBeNull()
    expect(await askToConnect(userId, 'ctx', 'baked-context')).toBe(500)
  }, 30_000)

  it('does not depend on whether the accounts can be read, nor they on the Hosts', async () => {
    const situation = SITUATIONS['an agent of a team, and an unreadable one of the user']!
    const { session } = await seedUser(situation)
    kube.answerReadOf('hosts', 'host-bad', failsWith(500))
    const withoutHost = await connectorsOf(session)
    expect(withoutHost.get('ctx/baked-context')).toMatchObject({
      canConnect: null,
      status: 'requires_setup',
    })

    const blocker = await dbPool.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE oauth_grants IN ACCESS EXCLUSIVE MODE')
      const withoutBoth = await connectorsOf(session)
      expect(withoutBoth.get('ctx/baked-context')).toMatchObject({
        canConnect: null,
        status: 'unknown',
      })
      expect(withoutBoth.get('ctx/baked-user')).toMatchObject({
        canConnect: true,
        status: 'unknown',
      })
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
    }
  }, 30_000)
})
