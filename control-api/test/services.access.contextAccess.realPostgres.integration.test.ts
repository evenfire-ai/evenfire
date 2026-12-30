/**
 * The queries that list every Context of a user, alone and with their access,
 * against a real Postgres and the reference model. States are written in a
 * transaction that is always rolled back.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.access.contextAccess.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import {
  CONTEXTS_OF_USER_SQL,
  contextAccessOf,
  contextsOf,
} from '../src/services/access/contextAccess.js'
import {
  type ContextAccessState,
  contextAccessStateArb,
  contextAccessUsers,
  contextMemberState,
  referenceContextAccess,
  referenceContextAccessOf,
  referenceContextsOf,
} from './fixtures/contextAccessModel.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import { writeContextAccessState } from './helpers/hostAccessRows.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const USER = '5b0f0c52-6a0e-4a7e-8a54-0d2f3c9b1e01'
const TEAM = 'a1111111-1111-4111-8111-111111111111'

describeRealPostgres('Contexts of a user (real Postgres)', () => {
  const database = `control_api_context_access_${randomUUID().replace(/-/g, '')}`
  let adminPool: Pool
  let dbPool: Pool
  let operator: string

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin({ query: (text, values) => dbPool.query(text, values) })
  })

  afterAll(async () => {
    try {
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

  async function withState(
    state: ContextAccessState,
    work: (db: DbClient) => Promise<void>
  ): Promise<void> {
    const client = await dbPool.connect()
    try {
      await client.query('BEGIN')
      // The primary keys start with team_id: an index scan would return ties in
      // the expected order even if the query did not ask for it.
      await client.query(
        'SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_bitmapscan = off'
      )
      const db: DbClient = { query: (text, values) => client.query(text, values) }
      await writeContextAccessState(db, state, operator)
      await work(db)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  it('lists exactly the Contexts the reference model allows, once each', async () => {
    let listed = 0
    let omitted = 0
    await fc.assert(
      fc.asyncProperty(contextAccessStateArb, async state => {
        const granted = new Set(
          [...state.userContexts, ...state.teamContexts].map(grant => grant.contextId)
        )
        await withState(state, async db => {
          for (const userId of contextAccessUsers(state).flatMap(id => [id, id.toUpperCase()])) {
            const allowed = [...granted].filter(contextId => {
              const access = referenceContextAccess(state, userId, contextId)
              return access.direct || access.teams.length > 0
            })
            const { rows } = await db.query(CONTEXTS_OF_USER_SQL, [userId])
            expect(rows.map(row => (row as { context_id: string }).context_id).sort()).toEqual(
              allowed.sort()
            )
            expect(await contextsOf(db, userId)).toEqual(new Set(allowed))
            listed += allowed.length
            omitted += granted.size - allowed.length
          }
        })
      }),
      { numRuns: 200 }
    )
    expect(listed).toBeGreaterThan(0)
    expect(omitted).toBeGreaterThan(0)
  }, 120_000)

  it('lists the access of each Context as the reference model gives it', async () => {
    const seen = { directAndTeams: 0, severalTeams: 0, notK8sName: 0 }
    await fc.assert(
      fc.asyncProperty(contextAccessStateArb, async state => {
        await withState(state, async db => {
          for (const userId of contextAccessUsers(state).flatMap(id => [id, id.toUpperCase()])) {
            const access = await contextAccessOf(db, userId)
            expect(access).toEqual(referenceContextAccessOf(state, userId))
            expect(new Set(access.keys())).toEqual(await contextsOf(db, userId))
            for (const [contextId, { direct, teams }] of access) {
              if (direct && teams.length > 0) seen.directAndTeams += 1
              if (teams.length > 1) seen.severalTeams += 1
              if (contextId === 'Ctx_A') seen.notK8sName += 1
            }
          }
        })
      }),
      { numRuns: 200 }
    )
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0)
  }, 120_000)

  const entitled = contextMemberState(USER, {
    direct: ['ctx-direct'],
    teams: { [TEAM]: ['ctx-direct', 'ctx-team'] },
  })

  it('reaches the Contexts of a user, and none once the user is retired', async () => {
    await withState(entitled, async db => {
      expect(await contextsOf(db, USER)).toEqual(new Set(['ctx-direct', 'ctx-team']))
      expect(await contextAccessOf(db, USER)).toEqual(
        new Map([
          ['ctx-direct', { direct: true, teams: [{ teamId: TEAM }] }],
          ['ctx-team', { direct: false, teams: [{ teamId: TEAM }] }],
        ])
      )
    })
    const retired = { ...entitled, users: [{ id: USER, lifecycle: 'retired' as const }] }
    expect(referenceContextsOf(retired, USER)).toEqual(new Set())
    await withState(retired, async db => {
      expect(await contextsOf(db, USER)).toEqual(new Set())
      expect(await contextAccessOf(db, USER)).toEqual(new Map())
    })
  })

  it('does not count the grants of Hosts', async () => {
    await withState(contextMemberState(USER, { teams: { [TEAM]: [] } }), async db => {
      await db.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [USER, 'x'])
      await db.query('INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)', [TEAM, 'y'])
      expect(await contextsOf(db, USER)).toEqual(new Set())
      expect(await contextAccessOf(db, USER)).toEqual(new Map())
    })
  })

  // Postgres accepts the first two spellings as the entitled user's uuid.
  it.each([`{${USER}}`, USER.replace(/-/g, ''), 'U024BE7LH', ''])(
    'reaches none without a query for a user id that is not a canonical uuid: %j',
    async userId => {
      await withState(entitled, async db => {
        const query = vi.fn(db.query)
        expect(await contextsOf({ query }, userId)).toEqual(new Set())
        expect(await contextAccessOf({ query }, userId)).toEqual(new Map())
        expect(query).not.toHaveBeenCalled()
      })
    }
  )

  it('throws the database error', async () => {
    await withState(entitled, async db => {
      await db.query('ALTER TABLE team_contexts RENAME TO team_contexts_away')
      await expect(contextsOf(db, USER)).rejects.toMatchObject({ code: '42P01' })
    })
    await withState(entitled, async db => {
      await db.query('ALTER TABLE team_contexts RENAME TO team_contexts_away')
      await expect(contextAccessOf(db, USER)).rejects.toMatchObject({ code: '42P01' })
    })
  })
})
