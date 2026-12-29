/**
 * The Host access query against a real Postgres: the reference model's cases
 * and generated states, and the equivalence of its `allowed` with the query
 * the OAuth broker used before it.
 *
 * States are written in a transaction that is always rolled back. Memberships
 * are inserted with an explicit `created_at`, which no production writer
 * accepts; users are retired by the production writer.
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
  HOST_ACCESS_SQL,
  isHostAccessAllowed,
  resolveHostAccess,
} from '../src/services/access/hostAccess.js'
import { retireDesktopUserInTransaction } from '../src/services/directory/users.js'
import { seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  HOST_ACCESS_CASES,
  type HostAccessState,
  hostAccessQueryResult,
  hostAccessQuestions,
  hostAccessStateArb,
  referenceHostAccess,
} from './fixtures/hostAccessModel.js'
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

  async function write(db: DbClient, state: HostAccessState): Promise<void> {
    for (const user of state.users) {
      await db.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
        user.id,
        `${user.id}@example.test`,
      ])
    }
    for (const teamId of state.teams) {
      await db.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, teamId])
    }
    for (const m of state.memberships) {
      await db.query(
        `INSERT INTO team_members (team_id, user_id, role, status, created_at)
         VALUES ($1, $2, 'member', $3,
                 TIMESTAMPTZ '2026-01-01T00:00:00Z' + $4::bigint * INTERVAL '1 microsecond')`,
        [m.teamId, m.userId, m.status, m.joinedAtUs]
      )
    }
    for (const grant of state.userAgents) {
      await db.query('INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)', [
        grant.userId,
        grant.agentName,
      ])
    }
    for (const grant of state.teamAgents) {
      await db.query('INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)', [
        grant.teamId,
        grant.agentName,
      ])
    }
    for (const user of state.users.filter(u => u.lifecycle === 'retired')) {
      await retireDesktopUserInTransaction(db, {
        actor: { kind: 'control_admin', controlAdminId: operator },
        userId: user.id,
        reason: 'host access real-pg',
        idempotencyKey: `retire-${user.id}`,
        requestId: null,
        retainWithoutLinkHistory: true,
      })
    }
  }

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
      await write(db, state)
      await work(db)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  it.each(HOST_ACCESS_CASES)('$name', async c => {
    await withState(c.state, async db => {
      expect(await resolveHostAccess(db, c.userId, c.hostRef)).toEqual(c.expected)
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
