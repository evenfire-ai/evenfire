import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../../src/db.js'
import { PR2_POST_SCHEMA_CONSTRAINT_VALIDATIONS } from '../../src/migrations/pr1OnlineIndexPlan.js'
import { UNIFIED_IDENTITY_AUTHORITY_MIGRATION } from '../../src/migrations/unifiedIdentityAuthority.js'
import { waitForDatabaseConnectionsToClose } from '../realPostgresCleanup.js'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

/** A disposable database of a migration suite. */
export type MigrationDatabase = { pool: Pool; database: string; url: URL }

export const runInitDb = (pool: Pool) => initDb({ connect: () => pool.connect() })

/**
 * Migrates a database to where it stands before `version` runs. initDb runs with
 * the bodies of `version` and of the ones after it replaced by nothing, and
 * without the constraint validations that follow them, because the constraints
 * do not exist. Their receipts are then removed, so that the next initDb applies
 * the real migrations.
 */
export async function migrateUpTo(pool: Pool, version: string): Promise<void> {
  const from = CONTROL_API_MIGRATIONS.findIndex(migration => migration.version === version)
  if (from < 0) throw new Error(`${version} is not registered`)
  const heldBack = CONTROL_API_MIGRATIONS.slice(from)
  const versions = heldBack.map(migration => migration.version)
  const skippedValidations = new Set(
    PR2_POST_SCHEMA_CONSTRAINT_VALIDATIONS.filter(entry =>
      versions.includes(entry.migrationVersion)
    ).map(entry => `ALTER TABLE ${entry.table} VALIDATE CONSTRAINT ${entry.constraint}`)
  )
  const realApplies = heldBack.map(migration => migration.apply)
  const recordTable = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('public.identity_authority') IS NOT NULL AS present`
  )
  for (const migration of heldBack) migration.apply = async () => {}
  try {
    await initDb({
      connect: async () => {
        const client = await pool.connect()
        return {
          query: async (text: string, values?: unknown[]) =>
            skippedValidations.has(text) ? { rows: [], rowCount: 0 } : client.query(text, values),
          release: (destroy?: boolean | Error) => client.release(destroy),
        }
      },
    })
  } finally {
    heldBack.forEach((migration, index) => {
      migration.apply = realApplies[index]!
    })
  }
  await pool.query('DELETE FROM schema_migrations WHERE version = ANY($1::text[])', [versions])
  // initDb records the authority of an empty database before the first
  // migration. A database of an older release has no such table.
  if (
    versions.includes(UNIFIED_IDENTITY_AUTHORITY_MIGRATION) &&
    recordTable.rows[0]?.present !== true
  ) {
    await pool.query('DROP TABLE IF EXISTS identity_authority')
    await pool.query('DROP FUNCTION IF EXISTS identity_authority_setup_once()')
  }
}

/**
 * Creates disposable databases on the test server. The suite owns the
 * administrative pool: it ends it, and sends the statement that drops a
 * database, where realPostgresAdminCleanup.guard.test.ts can see both.
 */
export class MigrationDatabases {
  readonly #admin: Pool
  readonly #created: MigrationDatabase[] = []

  constructor(admin: Pool) {
    this.#admin = admin
  }

  /** An empty database, or a copy of one that nobody is connected to. */
  async create(prefix: string, template?: string): Promise<MigrationDatabase> {
    const database = `${prefix}_${randomBytes(6).toString('hex')}`
    await this.#admin.query(`CREATE DATABASE ${database}${template ? ` TEMPLATE ${template}` : ''}`)
    const url = new URL(this.#admin.options.connectionString!)
    url.pathname = `/${database}`
    const created = { pool: new Pool({ connectionString: url.toString() }), database, url }
    this.#created.push(created)
    return created
  }

  /** A database before `version` ran. */
  async before(version: string, prefix: string): Promise<MigrationDatabase> {
    const created = await this.create(prefix)
    await migrateUpTo(created.pool, version)
    return created
  }

  /** Has each database dropped once its pool is closed and nobody is connected to it. */
  async close(drop: (database: string) => Promise<unknown>): Promise<void> {
    for (const { pool, database } of this.#created) {
      await endPoolAndWaitForClients(pool)
      await waitForDatabaseConnectionsToClose(this.#admin, database)
      await drop(database)
    }
  }
}

/** One statement as a role: the SQLSTATE that refused it, or null. */
export async function refusedAs(
  pool: Pool,
  role: string,
  statement: string,
  values?: unknown[]
): Promise<string | null> {
  const client = await pool.connect()
  try {
    await client.query(`SET ROLE ${role}`)
    await client.query(statement, values)
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? String(error)
  } finally {
    await client.query('RESET ROLE')
    client.release()
  }
}

/** Every privilege on a relation, a column or a function that a role, or PUBLIC, was granted. */
export async function grantsOf(pool: Pool, role: string): Promise<string[]> {
  const result = await pool.query<{ held: string }>(
    `SELECT granted.held
       FROM (
         SELECT c.relname || ' ' || a.privilege_type AS held, a.grantee
           FROM pg_class c, aclexplode(c.relacl) a
          WHERE c.relnamespace = 'public'::regnamespace
         UNION ALL
         SELECT c.relname || '.' || t.attname || ' ' || a.privilege_type, a.grantee
           FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a
          WHERE c.relnamespace = 'public'::regnamespace
         UNION ALL
         SELECT p.proname || '() ' || a.privilege_type, a.grantee
           FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE p.pronamespace = 'public'::regnamespace
       ) granted
      WHERE granted.grantee IN (0, $1::regrole::oid)
      ORDER BY granted.held`,
    [role]
  )
  return result.rows.map(row => row.held)
}
