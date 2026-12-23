import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import { WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION } from '../src/migrations/workflowApprovalChallengeDropReplyInThreads.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The migration that drops workflow_approval_medium_challenges.reply_in_threads,
// on real PostgreSQL, through initDb's own runner.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

// The two versions that add the column: the CREATE TABLE and the ALTER TABLE.
const VERSIONS_THAT_ADD_THE_COLUMN = [
  '0008_workflow_approval_medium_schema',
  '0053_workflow_approval_medium_reply_in_threads',
]

const dropMigration = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION
  )
  if (!migration) throw new Error('the migration that drops reply_in_threads is not registered')
  return migration
}

describeRealPostgres('drop of the challenge reply_in_threads column (real PostgreSQL)', () => {
  let adminPool: Pool
  const pools: Pool[] = []
  const databases: string[] = []

  beforeAll(() => {
    adminPool = new Pool({ connectionString: adminUrl })
  })

  afterAll(async () => {
    try {
      for (const pool of pools) await endPoolAndWaitForClients(pool)
      for (const database of databases) {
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

  async function createDatabase(prefix: string): Promise<Pool> {
    const database = `${prefix}_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    const pool = new Pool({ connectionString: url.toString() })
    pools.push(pool)
    return pool
  }

  async function challengeColumns(pool: Pool): Promise<string[]> {
    const result = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'workflow_approval_medium_challenges'
        ORDER BY ordinal_position`
    )
    return result.rows.map(row => row.column_name)
  }

  async function receipts(pool: Pool): Promise<Array<{ version: string }>> {
    const result = await pool.query<{ version: string }>(
      'SELECT row_to_json(m)::text AS version FROM schema_migrations m ORDER BY m.version'
    )
    return result.rows
  }

  async function recorded(pool: Pool, versions: string[]): Promise<string[]> {
    const result = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = ANY($1::text[]) ORDER BY version',
      [versions]
    )
    return result.rows.map(row => row.version)
  }

  async function challengeRows(pool: Pool): Promise<unknown[]> {
    const result = await pool.query<{ challenge: unknown }>(
      `SELECT to_jsonb(c) - 'reply_in_threads' AS challenge
         FROM workflow_approval_medium_challenges c ORDER BY c.id`
    )
    return result.rows.map(row => row.challenge)
  }

  // A database as the previous release leaves it: initDb runs every migration
  // with the body of this one replaced by nothing, then its receipt is removed
  // so the next initDb applies the real body.
  async function databaseBeforeTheDrop(prefix: string): Promise<Pool> {
    const pool = await createDatabase(prefix)
    const migration = dropMigration()
    const realApply = migration.apply
    migration.apply = async () => {}
    try {
      await initDb({ connect: () => pool.connect() })
    } finally {
      migration.apply = realApply
    }
    const deleted = await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
      WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION,
    ])
    expect(deleted.rowCount).toBe(1)
    return pool
  }

  /** Runs initDb and returns every statement it sent. */
  async function initDbStatements(pool: Pool): Promise<string[]> {
    const statements: string[] = []
    await initDb({
      connect: async () => {
        const client = await pool.connect()
        return {
          query: (text: string, values?: unknown[]) => {
            statements.push(text)
            return client.query(text, values)
          },
          release: (destroy?: boolean) => client.release(destroy),
        }
      },
    } as unknown as Parameters<typeof initDb>[0])
    return statements
  }

  it('a new database ends without the column and records the migration', async () => {
    const pool = await createDatabase('drop_reply_fresh')
    const statements = await initDbStatements(pool)

    // Witness: this start created the column before it dropped it.
    expect(statements.some(sql => /ADD COLUMN IF NOT EXISTS reply_in_threads/.test(sql))).toBe(true)
    const columns = await challengeColumns(pool)
    expect(columns).toEqual(expect.arrayContaining(['id', 'code_hash', 'issuing_host_ref']))
    expect(columns).not.toContain('reply_in_threads')
    expect(
      await recorded(pool, [WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION])
    ).toEqual([WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION])
  }, 180_000)

  it('an existing database loses the column, keeps its rows, and a later start changes nothing', async () => {
    const pool = await databaseBeforeTheDrop('drop_reply_upgrade')
    const columnsBefore = await challengeColumns(pool)
    expect(columnsBefore).toContain('reply_in_threads')
    for (const replyInThreads of [true, false, null]) {
      await pool.query(
        `INSERT INTO workflow_approval_medium_challenges
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            code_hash, expires_at, reply_in_threads)
         VALUES ($1, 'slack', 'U0FIXTURE', 'T0FIXTURE1', 'D0FIXTURE', $2,
                 now() + interval '10 minutes', $3)`,
        [randomUUID(), randomBytes(32).toString('hex'), replyInThreads]
      )
    }
    const rowsBefore = await challengeRows(pool)
    expect(rowsBefore).toHaveLength(3)

    await initDb({ connect: () => pool.connect() })

    expect(await challengeColumns(pool)).toEqual(
      columnsBefore.filter(column => column !== 'reply_in_threads')
    )
    expect(await challengeRows(pool)).toEqual(rowsBefore)
    expect(
      await recorded(pool, [WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION])
    ).toEqual([WORKFLOW_APPROVAL_CHALLENGE_DROP_REPLY_IN_THREADS_MIGRATION])

    // A later start, of this image or of the previous one, skips a recorded
    // version, so neither version that adds the column runs again.
    expect(await recorded(pool, VERSIONS_THAT_ADD_THE_COLUMN)).toEqual(VERSIONS_THAT_ADD_THE_COLUMN)
    const receiptsBefore = await receipts(pool)
    const statements = await initDbStatements(pool)
    // Witness: the later start read the recorded versions.
    expect(statements.some(sql => sql.includes('SELECT version FROM schema_migrations'))).toBe(true)
    expect(statements.filter(sql => sql.includes('reply_in_threads'))).toEqual([])
    expect(await receipts(pool)).toEqual(receiptsBefore)
    expect(await challengeColumns(pool)).not.toContain('reply_in_threads')
    expect(await challengeRows(pool)).toEqual(rowsBefore)
  }, 180_000)
})
