import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  UNIFIED_IDENTITY_CODEX_SIGN_IN_MIGRATION,
  applyUnifiedIdentityCodexSignIn,
} from '../src/migrations/unifiedIdentityCodexSignIn.js'
import {
  type MigrationDatabase,
  MigrationDatabases,
  grantsOf,
  refusedAs,
  runInitDb,
} from './helpers/migrationDatabases.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const TABLE = 'codex_subscription_oauth_states'
const RUNTIME = 'control_api_runtime'
const PERMISSION_DENIED = '42501'

/** The statement of a release that does not know the column. */
const PREVIOUS_INSERT = `
  INSERT INTO ${TABLE} (state, flow, intent, pkce_verifier_encrypted, device_code_encrypted,
                        status, expires_at, connection_key)
  VALUES ($1, $2, 'connect', $3, $4, 'pending', now() + interval '10 minutes', 'deployment-default')`

const PREVIOUS_CONSUME = `
  UPDATE ${TABLE} SET status = 'consumed', consumed_at = now()
   WHERE state = $1 AND status = 'pending' AND expires_at > now()
  RETURNING state, pkce_verifier_encrypted, device_code_encrypted`

describeRealPostgres('who started a Codex sign-in, in the schema on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let upgraded: MigrationDatabase

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    upgraded = await databases.before(UNIFIED_IDENTITY_CODEX_SIGN_IN_MIGRATION, 'codex_states')
  }, 120_000)

  afterAll(async () => {
    try {
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
    } finally {
      await adminPool?.end()
    }
  })

  const constraints = async () =>
    (
      await upgraded.pool.query(
        `SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
           FROM pg_constraint WHERE conrelid = $1::regclass ORDER BY conname`,
        [TABLE]
      )
    ).rows

  const columns = async () =>
    (
      await upgraded.pool.query<{ name: string }>(
        `SELECT attname AS name FROM pg_attribute
          WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
        [TABLE]
      )
    ).rows.map(row => row.name)

  it('keeps the rows from before, without a starter, and does not rewrite the table', async () => {
    const { pool } = upgraded
    await pool.query(PREVIOUS_INSERT, ['before-browser', 'browser', 'sealed-verifier', null])
    await pool.query(PREVIOUS_INSERT, ['before-device', 'device', null, 'sealed-handle'])
    const known = await columns()
    expect(known).not.toContain('started_by')
    const snapshot = async () => ({
      rows: (await pool.query(`SELECT ${known.join(', ')} FROM ${TABLE} ORDER BY state`)).rows,
      file: (await pool.query('SELECT pg_relation_filenode($1::regclass) AS file', [TABLE])).rows,
      constraints: await constraints(),
      privileges: await grantsOf(pool, RUNTIME),
    })
    const before = await snapshot()
    expect(before.rows).toHaveLength(2)

    await runInitDb(pool)

    expect(await snapshot()).toEqual(before)
    expect(await columns()).toEqual([...known, 'started_by'])
    expect((await pool.query(`SELECT DISTINCT started_by FROM ${TABLE}`)).rows).toEqual([
      { started_by: null },
    ])
    const column = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = $1 AND column_name = 'started_by'`,
      [TABLE]
    )
    expect(column.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }])
  }, 120_000)

  it('the release before it still starts and completes a sign-in, as the runtime role', async () => {
    const client = await upgraded.pool.connect()
    try {
      await client.query(`SET ROLE ${RUNTIME}`)
      await client.query(PREVIOUS_INSERT, ['old-release', 'browser', 'sealed-verifier', null])
      const consumed = await client.query(PREVIOUS_CONSUME, ['old-release'])
      expect(consumed.rows).toEqual([
        {
          state: 'old-release',
          pkce_verifier_encrypted: 'sealed-verifier',
          device_code_encrypted: null,
        },
      ])
      const stored = await client.query(`SELECT started_by FROM ${TABLE} WHERE state = $1`, [
        'old-release',
      ])
      expect(stored.rows).toEqual([{ started_by: null }])
    } finally {
      await client.query('RESET ROLE')
      client.release()
    }
  })

  it('the runtime role writes the column, and still deletes no row', async () => {
    const { pool } = upgraded
    const write = `UPDATE ${TABLE} SET started_by = '{"kind": "fixture"}' WHERE state = 'before-browser'`
    expect(await refusedAs(pool, RUNTIME, write)).toBeNull()
    expect(await refusedAs(pool, RUNTIME, `DELETE FROM ${TABLE}`)).toBe(PERMISSION_DENIED)
    for (const role of ['workflow_recipes_runtime', 'trace_maintenance_runtime']) {
      expect(await refusedAs(pool, role, `SELECT started_by FROM ${TABLE}`), role).toBe(
        PERMISSION_DENIED
      )
    }
  })

  it('a second run changes nothing', async () => {
    const all = async () => ({
      rows: (await upgraded.pool.query(`SELECT * FROM ${TABLE} ORDER BY state`)).rows,
      columns: await columns(),
      constraints: await constraints(),
    })
    const before = await all()
    await applyUnifiedIdentityCodexSignIn(upgraded.pool)
    expect(await all()).toEqual(before)
  })
})
