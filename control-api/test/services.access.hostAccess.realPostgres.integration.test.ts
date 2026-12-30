/**
 * The Host access query against a real Postgres: the reference model's cases
 * and generated states, and the equivalence of its `allowed` with the query
 * the OAuth broker used before it. And the queries that list every Host of a
 * user, alone and with their access, against both the model and the per-Host answer.
 *
 * States are written in a transaction that is always rolled back.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/services.access.hostAccess.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import {
  HOSTS_OF_USER_SQL,
  HOST_ACCESS_OF_USER_SQL,
  HOST_ACCESS_SQL,
  hostAccessOf,
  isHostAccessAllowed,
  resolveHostAccess,
} from '../src/services/access/hostAccess.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  HOSTS,
  HOST_ACCESS_CASES,
  type HostAccessState,
  hostAccessQueryResult,
  hostAccessQuestions,
  hostAccessStateArb,
  referenceHostAccess,
  referenceHostAccessOf,
  referenceHostsOf,
} from './fixtures/hostAccessModel.js'
import { writeHostAccessState } from './helpers/hostAccessRows.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

// Verbatim copy of the broker's former Host-entry read, kept as the oracle of
// the equivalence below. Not to be updated along with the current query.
const FORMER_HOST_ACCESS_SQL = `
  SELECT 1
    FROM users u
   WHERE u.id = $1::uuid
     AND u.lifecycle_state = 'active'
     AND (
       EXISTS (SELECT 1 FROM user_agents ua WHERE ua.user_id = u.id AND ua.agent_name = $2)
       OR EXISTS (
         SELECT 1
           FROM team_members tm
           JOIN team_agents ta ON ta.team_id = tm.team_id
          WHERE tm.user_id = u.id
            AND tm.status = 'active'
            AND ta.agent_name = $2
       )
     )
   LIMIT 1`

const FORMER_CANONICAL_UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

async function formerHostAccessForUser(
  db: Pick<DbClient, 'query'>,
  userId: string,
  hostName: string
): Promise<'allowed' | 'denied'> {
  if (!FORMER_CANONICAL_UUID_RE.test(userId)) return 'denied'
  const result = await db.query(FORMER_HOST_ACCESS_SQL, [userId, hostName])
  return (result.rowCount ?? 0) > 0 ? 'allowed' : 'denied'
}

describeRealPostgres('Host access query (real Postgres)', () => {
  const database = `control_api_host_access_${randomUUID().replace(/-/g, '')}`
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
    state: HostAccessState,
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
      await writeHostAccessState(db, state, operator)
      await work(db)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  it.each(HOST_ACCESS_CASES)('$name', async c => {
    await withState(c.state, async db => {
      expect(await resolveHostAccess(db, c.userId, c.hostRef)).toEqual(c.expected)
      expect((await hostAccessOf(db, c.userId)).get(c.hostRef)).toEqual(
        isHostAccessAllowed(c.expected) ? c.expected : undefined
      )
    })
  })

  it('returns the rows of the reference model over generated states', async () => {
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        await withState(state, async db => {
          for (const { userId, hostRef } of hostAccessQuestions(state)) {
            const values = [userId, hostRef]
            const { rows, rowCount } = await db.query(HOST_ACCESS_SQL, values)
            expect({ rows, rowCount }).toEqual(hostAccessQueryResult(state, values))
            expect(await resolveHostAccess(db, userId, hostRef)).toEqual(
              referenceHostAccess(state, userId, hostRef)
            )
          }
        })
      }),
      { numRuns: 200 }
    )
  }, 120_000)

  it('lists exactly the Hosts that the per-Host access allows', async () => {
    let listed = 0
    let omitted = 0
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        await withState(state, async db => {
          const userIds = new Set(hostAccessQuestions(state).map(({ userId }) => userId))
          for (const userId of [...userIds].flatMap(id => [id, id.toUpperCase()])) {
            const result = await db.query(HOSTS_OF_USER_SQL, [userId])
            const hosts = result.rows.map(row => (row as { agent_name: string }).agent_name).sort()
            expect(hosts).toEqual([...referenceHostsOf(state, userId)].sort())

            const allowed: string[] = []
            for (const hostRef of HOSTS) {
              if (isHostAccessAllowed(await resolveHostAccess(db, userId, hostRef))) {
                allowed.push(hostRef)
              }
            }
            expect(hosts).toEqual(allowed.sort())
            listed += hosts.length
            omitted += HOSTS.length - hosts.length
          }
        })
      }),
      { numRuns: 200 }
    )
    expect(listed).toBeGreaterThan(0)
    expect(omitted).toBeGreaterThan(0)
  }, 120_000)

  it('lists the access of each Host exactly as the per-Host query answers it', async () => {
    const seen = { directAndTeams: 0, severalTeams: 0, omitted: 0 }
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        await withState(state, async db => {
          const userIds = new Set(hostAccessQuestions(state).map(({ userId }) => userId))
          for (const userId of [...userIds].flatMap(id => [id, id.toUpperCase()])) {
            const { rows } = await db.query(HOST_ACCESS_OF_USER_SQL, [userId])
            const access = await hostAccessOf(db, userId)
            expect(access).toEqual(referenceHostAccessOf(state, userId))
            expect(rows).toHaveLength(access.size)

            const listed = await db.query(HOSTS_OF_USER_SQL, [userId])
            expect([...access.keys()].sort()).toEqual(
              listed.rows.map(row => (row as { agent_name: string }).agent_name).sort()
            )
            for (const hostRef of HOSTS) {
              const single = await resolveHostAccess(db, userId, hostRef)
              expect(access.get(hostRef)).toEqual(isHostAccessAllowed(single) ? single : undefined)
              if (single.direct && single.teams.length > 0) seen.directAndTeams += 1
              if (single.teams.length > 1) seen.severalTeams += 1
              if (!isHostAccessAllowed(single)) seen.omitted += 1
            }
          }
        })
      }),
      { numRuns: 200 }
    )
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0)
  }, 120_000)

  it('allows exactly whom the former broker query allowed', async () => {
    let allowed = 0
    let denied = 0
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        await withState(state, async db => {
          const questions = hostAccessQuestions(state)
          const spellings = questions.flatMap(({ userId, hostRef }) =>
            [userId, userId.toUpperCase(), `{${userId}}`, userId.replace(/-/g, '')].map(id => ({
              userId: id,
              hostRef,
            }))
          )
          for (const { userId, hostRef } of spellings) {
            const former = await formerHostAccessForUser(db, userId, hostRef)
            const access = await resolveHostAccess(db, userId, hostRef)
            expect(isHostAccessAllowed(access) ? 'allowed' : 'denied').toBe(former)
            if (former === 'allowed') allowed += 1
            else denied += 1
          }
        })
      }),
      { numRuns: 200 }
    )
    expect(allowed).toBeGreaterThan(0)
    expect(denied).toBeGreaterThan(0)
  }, 120_000)
})
