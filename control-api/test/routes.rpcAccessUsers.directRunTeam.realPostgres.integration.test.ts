/**
 * The direct-run binding the Host access route records for a user whose RPC token names a team.
 * The team is what admits the user (the only grant is the team's), and still neither the stored
 * binding nor the signed assertion names it. A retry of the same run from a session of another
 * team is the same binding, not a conflict.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.rpcAccessUsers.directRunTeam.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import type { DbClient } from '../src/db.js'
import { initDb, withTransaction } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createRpcAccessUsersRouter } from '../src/routes/rpc-access/users.js'
import {
  getTeamAgents,
  getUserAgents,
  setTeamAgents,
} from '../src/services/directory/agentAccess.js'
import { createTeamForUser, getCurrentTeam } from '../src/services/directory/teams.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { signRpcAccessToken } from '../src/utils/auth/rpcAuthToken.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  return {
    ...actual,
    pool: {
      query: (text: string, values?: unknown[]) => current().query(text, values),
      connect: () => current().connect(),
    },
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

const HOST = 'team-host'

describeRealPostgres('direct-run binding of a team session (real Postgres)', () => {
  const database = `control_api_direct_run_team_${randomUUID().replace(/-/g, '')}`
  let adminPool: Pool
  let dbPool: Pool
  let db: DbClient
  let app: express.Express
  let userId: string
  let teamIds: string[]

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => dbPool.connect() })
    db = { query: (text, values) => dbPool.query(text, values) }
    testDb.pool = dbPool

    const operator = await seedControlAdmin(db)
    userId = await seedActiveMember(db, {})
    teamIds = []
    for (const name of ['first', 'second']) {
      const team = await createTeamForUser(userId, `${name}-${randomUUID()}`)
      await setTeamAgents(team.id, [HOST], operator)
      teamIds.push(team.id)
    }

    const gateway = {
      listResource: async () => [{ metadata: { name: HOST }, spec: { enabled: true } }],
    } as unknown as K8sGateway
    app = express()
    app.use(
      createRpcAccessUsersRouter(gateway, {
        bindingService: new DirectRunAttributionBindingService(withTransaction),
        directory: {
          getUserAgents: id => getUserAgents(id, db),
          getCurrentTeam: (id, teamId) => getCurrentTeam(id, teamId, db),
          getTeamAgents: teamId => getTeamAgents(teamId, db),
        },
        // Only a guard against a hung database: the default is a production latency budget.
        bindingBudgetMs: 20_000,
      })
    )
  })

  afterAll(async () => {
    try {
      testDb.pool = undefined
      if (dbPool) await endPoolAndWaitForClients(dbPool)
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

  function bindAs(teamId: string, runId: string) {
    return request(app)
      .post(`/rpc/access/users/${userId}/mcp-hosts/${HOST}`)
      .set(
        'x-rpc-access-token',
        signRpcAccessToken({
          sub: userId,
          typ: 'user',
          accessScope: 'team',
          teamId,
          scopes: ['host:message:invoke'],
          hostRefs: [HOST],
          jti: randomUUID(),
        })
      )
      .send({ runId, sessionId: 'session-1', origin: 'direct_chat' })
  }

  it('records the user and no team, and signs no team', async () => {
    const runId = randomUUID()
    const response = await bindAs(teamIds[0]!, runId)
    expect(response.status).toBe(200)
    expect(response.body.bindingStatus).toBe('recorded')
    expect(jwt.decode(response.body.edgeAssertion)).toMatchObject({ sub: userId, teamId: null })

    const stored = await dbPool.query(
      `SELECT user_id::text AS "userId", team_id AS "teamId", host_ref AS "hostRef"
         FROM governed_run_attribution_bindings WHERE run_id = $1`,
      [runId]
    )
    expect(stored.rows).toEqual([{ userId, teamId: null, hostRef: HOST }])
  })

  it('takes a retry from a session of another team as the same run', async () => {
    const runId = randomUUID()
    for (const teamId of teamIds) {
      const response = await bindAs(teamId, runId)
      expect(response.status).toBe(200)
      expect(response.body.bindingStatus).toBe('recorded')
    }
  })
})
