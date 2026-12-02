import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  SessionCatalogDatabase,
  databaseUrl,
  quoteIdent,
} from './helpers/sessionCatalogRealPostgres.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const TABLES = [
  'session_catalog',
  'session_catalog_hosts',
  'session_catalog_hidden',
  'session_catalog_rebuilds',
] as const
const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']

describeRealPostgres('session catalog schema (0161) on real PostgreSQL', () => {
  const database = `session_catalog_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase
  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => pool!.connect() })
    // The role is a startup parameter, so it is set before the first query on
    // each connection.
    runtimePool = new Pool({
      connectionString: databaseUrl(adminUrl, database),
      options: '-c role=control_api_runtime',
    })
    db = new SessionCatalogDatabase(pool, runtimePool)
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(runtimePool)
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  it('records 0161_session_catalog after 0160 and creates the four tables', async () => {
    const versions = CONTROL_API_MIGRATIONS.map(m => m.version)
    expect(versions.indexOf('0161_session_catalog')).toBe(
      versions.indexOf('0160_oidc_desktop_sign_in') + 1
    )
    const receipt = await db.admin.query(
      `SELECT version FROM schema_migrations WHERE version = '0161_session_catalog'`
    )
    expect(receipt.rows).toEqual([{ version: '0161_session_catalog' }])
    const tables = await db.admin.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name`,
      [[...TABLES]]
    )
    expect(tables.rows.map(r => r.table_name)).toEqual([...TABLES].sort())
  })

  it('grants each runtime role exactly its access profile', async () => {
    const expected: Record<string, Record<(typeof TABLES)[number], string[]>> = {
      control_api_runtime: {
        session_catalog: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        session_catalog_hosts: ['SELECT', 'INSERT', 'UPDATE'],
        session_catalog_hidden: ['SELECT', 'INSERT', 'UPDATE'],
        session_catalog_rebuilds: ['SELECT', 'INSERT', 'UPDATE'],
      },
      workflow_recipes_runtime: {
        session_catalog: [],
        session_catalog_hosts: [],
        session_catalog_hidden: [],
        session_catalog_rebuilds: [],
      },
      trace_maintenance_runtime: {
        session_catalog: [],
        session_catalog_hosts: [],
        session_catalog_hidden: [],
        session_catalog_rebuilds: [],
      },
    }
    for (const [role, tables] of Object.entries(expected)) {
      for (const table of TABLES) {
        const granted: string[] = []
        for (const privilege of PRIVILEGES) {
          const result = await db.admin.query(`SELECT has_table_privilege($1, $2, $3) AS granted`, [
            role,
            `public.${table}`,
            privilege,
          ])
          if (result.rows[0].granted) granted.push(privilege)
        }
        expect({ role, table, granted }).toEqual({ role, table, granted: tables[table] })
      }
    }
  })

  it('denies the runtime role what its profile does not give', async () => {
    const role = await db.runtime.query<{ current_user: string }>('SELECT current_user')
    expect(role.rows).toEqual([{ current_user: 'control_api_runtime' }])
    await db.runtime.query(`INSERT INTO session_catalog_hosts (host_ref) VALUES ('grant-probe')`)
    await expect(
      db.runtime.query(`DELETE FROM session_catalog_hosts WHERE host_ref = 'grant-probe'`)
    ).rejects.toMatchObject({ code: '42501' })
    await expect(db.runtime.query(`TRUNCATE session_catalog`)).rejects.toMatchObject({
      code: '42501',
    })
    await expect(db.runtime.query(`DELETE FROM session_catalog_rebuilds`)).rejects.toMatchObject({
      code: '42501',
    })
    await expect(db.runtime.query(`DELETE FROM session_catalog_hidden`)).rejects.toMatchObject({
      code: '42501',
    })
    // The legacy_dml profile lets the rebuild swap and the purge delete rows.
    await expect(db.runtime.query(`DELETE FROM session_catalog`)).resolves.toBeDefined()
  })

  it('allows at most one pending or running rebuild per Host', async () => {
    await db.admin.query(
      `INSERT INTO session_catalog_rebuilds (host_ref, nonce, status)
       VALUES ('h1', 'nonce-one', 'pending'), ('h1', 'nonce-two', 'completed')`
    )
    await expect(
      db.admin.query(
        `INSERT INTO session_catalog_rebuilds (host_ref, nonce, status)
         VALUES ('h1', 'nonce-three', 'running')`
      )
    ).rejects.toMatchObject({ code: '23505' })
  })
})
