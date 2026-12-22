import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { parseIngestBatch } from '@clerum/session-catalog-contract'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import { ingestSessionCatalogBatch } from '../src/services/sessionCatalog/ingestService.js'
import { applySessionCatalogSchema } from '../src/services/sessionCatalog/sessionCatalogSchema.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  SessionCatalogDatabase,
  TEST_TITLE_KEY,
  databaseUrl,
  dbId,
  quoteIdent,
  session,
  upsertEvent,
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

describeRealPostgres('session catalog schema (0168) on real PostgreSQL', () => {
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

  it('records 0168_session_catalog right after 0167 and creates the four tables', async () => {
    const versions = CONTROL_API_MIGRATIONS.map(m => m.version)
    expect(versions.indexOf('0168_session_catalog')).toBe(
      versions.indexOf('0167_communication_channel_thread_participation') + 1
    )
    const receipt = await db.admin.query(
      `SELECT version FROM schema_migrations WHERE version = '0168_session_catalog'`
    )
    expect(receipt.rows).toEqual([{ version: '0168_session_catalog' }])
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

  describe('pendingConnect pair on a database that already holds the table', () => {
    // Columns and CHECKs of session_catalog, as the catalog reports them.
    async function catalogSchema() {
      const columns = await db.admin.query(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'session_catalog' ORDER BY column_name`
      )
      const checks = await db.admin.query(
        `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'session_catalog'::regclass ORDER BY conname`
      )
      return { columns: columns.rows, checks: checks.rows }
    }

    async function ingestWaiting(hostRef: string) {
      const userId = await db.seedUser()
      const parsed = parseIngestBatch({
        hostEpoch: `${dbId()}.1`,
        events: [
          upsertEvent(
            1,
            session({
              userId,
              hostRef,
              chatId: 'c',
              pendingApproval: true,
              pendingConnect: { mcpServerName: 'github', requestId: 'req-1' },
            })
          ),
        ],
      })
      if (!parsed.ok) throw new Error('the batch must be valid')
      return ingestSessionCatalogBatch(hostRef, parsed.batch, {
        pool: db.runtime,
        titleCrypto: TEST_TITLE_KEY,
      })
    }

    it('names the four CHECKs of the pair on a fresh database', async () => {
      const names = (await catalogSchema()).checks.map(c => c.conname)
      expect(names).toEqual(
        expect.arrayContaining([
          'session_catalog_pending_connect_server_len',
          'session_catalog_pending_connect_request_id_len',
          'session_catalog_pending_connect_pair',
          'session_catalog_pending_connect_needs_approval',
        ])
      )
    })

    it('converges a table without the pair to the fresh schema, and runs again without failing', async () => {
      const fresh = await catalogSchema()
      // A second run over the fresh schema changes nothing.
      await applySessionCatalogSchema(db.admin)
      expect(await catalogSchema()).toEqual(fresh)

      // The table as an earlier 0168 left it: no pair, so no pair CHECKs.
      await db.admin.query(
        `ALTER TABLE session_catalog DROP COLUMN pending_connect_server,
                                     DROP COLUMN pending_connect_request_id`
      )
      await expect(ingestWaiting('schema-before')).rejects.toMatchObject({ code: '42703' })

      await applySessionCatalogSchema(db.admin)
      await applySessionCatalogSchema(db.admin)
      expect(await catalogSchema()).toEqual(fresh)
      await expect(ingestWaiting('schema-after')).resolves.toMatchObject({
        kind: 'processed',
        counts: { applied: 1 },
      })
      expect(await db.pendingConnects('schema-after')).toEqual([
        { chatId: 'c', server: 'github', requestId: 'req-1' },
      ])
    })
  })
})
