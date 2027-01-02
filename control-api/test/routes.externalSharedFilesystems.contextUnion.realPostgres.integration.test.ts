/**
 * The end-user SharedFileSystems of a Context against a real Postgres and a real gateway: a user
 * reaches a Context directly or through any of their active teams, whatever session asks. Sessions
 * come from the production issuers and pass the real middleware; grants and memberships are written
 * by the production writers.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.externalSharedFilesystems.contextUnion.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { CONTEXTS_OF_USER_SQL } from '../src/services/access/contextAccess.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_CONTEXTS,
  UNION_SESSIONS,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({
  pool: undefined as import('pg').Pool | undefined,
  /** When set, `pool` answers this query from the other pool. */
  rerouted: undefined as { text: string; pool: import('pg').Pool } | undefined,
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
      const target = text === testDb.rerouted?.text ? testDb.rerouted.pool : current()
      return target.query(text, values)
    },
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

const SFS = 'shared-docs'
const REACHED: readonly string[] = [
  UNION_CONTEXTS.direct,
  UNION_CONTEXTS.teamA,
  UNION_CONTEXTS.teamB,
  UNION_CONTEXTS.bothTeams,
]
const FORBIDDEN = { status: 403, body: { error: 'Forbidden' } }
const LISTED = {
  status: 200,
  body: {
    items: [{ name: SFS, mountPath: '/docs', phase: 'Ready', pvcName: null, message: null }],
  },
}

describeRealPostgres('SharedFileSystems of every Context the user reaches (real Postgres)', () => {
  const database = `control_api_context_union_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const wfcTemplate = config.wfcServiceUrlTemplate
  const wfcRequests: string[] = []
  let adminPool: Pool
  let dbPool: Pool
  let wfc: Server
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
    for (const name of Object.values(UNION_CONTEXTS)) {
      if (name === UNION_CONTEXTS.directButDeleted) continue
      kube.put('contexts', config.contextsNamespace, {
        metadata: { name },
        spec: { contextId: name, sharedFileSystems: [{ name: SFS, mountPath: '/docs' }] },
      })
    }
    kube.put('sharedfilesystems', config.sharedFilesystemsNamespace, {
      metadata: { name: SFS },
      status: { phase: 'Ready' },
    })

    wfc = createServer((req, res) => {
      wfcRequests.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
    wfc.listen(0, '127.0.0.1')
    await once(wfc, 'listening')
    config.wfcServiceUrlTemplate = `http://127.0.0.1:${(wfc.address() as AddressInfo).port}`
    app = createApp(gatewayTo(kube))
  }, 120_000)

  afterEach(() => {
    testDb.rerouted = undefined
  })

  afterAll(async () => {
    try {
      config.wfcServiceUrlTemplate = wfcTemplate
      wfc?.closeAllConnections()
      wfc?.close()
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
  const seedUser = (): Promise<TeamUnionUser> => seedTeamUnionUser(db(), operator)

  async function get(sessionToken: string, contextId: string, path = '') {
    const response = await request(app)
      .get(`/api/v1/external/contexts/${contextId}/shared-filesystems${path}`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': sessionToken,
      })
    return { status: response.status, body: response.body as unknown }
  }

  it.each(Object.keys(UNION_SESSIONS))(
    '%s lists those of the direct Contexts and of every active team, and no other',
    async name => {
      const sessionToken = await UNION_SESSIONS[name]!(await seedUser())
      const answers: Record<string, unknown> = {}
      for (const contextId of Object.values(UNION_CONTEXTS)) {
        answers[contextId] = await get(sessionToken, contextId)
      }
      expect(answers).toEqual(
        Object.fromEntries(
          Object.values(UNION_CONTEXTS).map(contextId => [
            contextId,
            REACHED.includes(contextId) ? LISTED : FORBIDDEN,
          ])
        )
      )
    }
  )

  it('reads the Contexts of the user once and lists those of Kubernetes once per request', async () => {
    const sessionToken = await issueV2Session(await seedUser())
    testDb.queries.length = 0
    kube.requests.length = 0

    expect(await get(sessionToken, UNION_CONTEXTS.teamB)).toEqual(LISTED)

    expect(testDb.queries.filter(text => text === CONTEXTS_OF_USER_SQL)).toHaveLength(1)
    expect(
      kube.requests.filter(({ plural, name }) => plural === 'contexts' && name === null)
    ).toHaveLength(1)
  })

  describe('file proxy', () => {
    const FILES = `/${SFS}/proxy/v1/files?path=docs`

    it('forwards for a Context that only another team of the user has', async () => {
      const user = await seedUser()
      const sessionToken = await issueV1Session(user, user.teamA)
      wfcRequests.length = 0

      expect(await get(sessionToken, UNION_CONTEXTS.teamB, FILES)).toEqual({
        status: 200,
        body: { ok: true },
      })
      expect(wfcRequests).toEqual(['/v1/files?path=docs'])

      expect(await get(sessionToken, UNION_CONTEXTS.formerTeam, FILES)).toEqual(FORBIDDEN)
      expect(wfcRequests).toHaveLength(1)
    })

    it('still requires a delegation from a V2 session, for a Context it reaches', async () => {
      const sessionToken = await issueV2Session(await seedUser())
      wfcRequests.length = 0

      expect(await get(sessionToken, UNION_CONTEXTS.teamB, FILES)).toEqual({
        status: 400,
        body: { error: 'invalid_action_delegation' },
      })
      expect(wfcRequests).toEqual([])
    })
  })

  describe('failures of the Contexts read', () => {
    it.each(['', `/${SFS}/proxy/v1/files`])(
      'answers 503 authority_unavailable when the database refuses the connection (path "%s")',
      async path => {
        const user = await seedUser()
        const sessionToken = await issueV1Session(user, null)
        // A port that was free a moment ago: nothing listens on it.
        const probe = createServer().listen(0, '127.0.0.1')
        await once(probe, 'listening')
        const { port } = probe.address() as AddressInfo
        await new Promise(resolve => probe.close(resolve))
        const refused = new Pool({ host: '127.0.0.1', port })
        testDb.rerouted = { text: CONTEXTS_OF_USER_SQL, pool: refused }
        try {
          expect(await get(sessionToken, UNION_CONTEXTS.direct, path)).toEqual({
            status: 503,
            body: { error: 'authority_unavailable' },
          })
        } finally {
          await endPoolAndWaitForClients(refused)
        }
      }
    )

    it('answers 500 for a database error that is not an outage', async () => {
      const user = await seedUser()
      const sessionToken = await issueV1Session(user, null)
      await dbPool.query('ALTER TABLE team_contexts RENAME TO team_contexts_away')
      try {
        const answer = await get(sessionToken, UNION_CONTEXTS.direct)
        expect(answer.status).toBe(500)
        expect(answer.body).toMatchObject({ error: 'Internal Server Error' })
      } finally {
        await dbPool.query('ALTER TABLE team_contexts_away RENAME TO team_contexts')
      }
    })
  })
})
