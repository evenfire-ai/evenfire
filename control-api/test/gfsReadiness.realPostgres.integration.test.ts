import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import type { PoolClient } from 'pg'
import { createPermissionStoreProbe } from '../../gfs-controller/src/authz/storeProbe.js'
import { CONTROL_API_MIGRATIONS, assertDbReady, initDb } from '../src/db.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('GFS Phase 0 real PostgreSQL readiness', () => {
  // A fresh initDb records canonical receipts only; aliases come from DEV history.
  const aliasedMigration = CONTROL_API_MIGRATIONS.filter(
    migration => (migration.legacyVersions?.length ?? 0) > 0
  ).at(-1)!
  const database = `gfs_readiness_${randomBytes(6).toString('hex')}`
  const connectionString = databaseUrl(
    adminUrl ?? 'postgresql://postgres@127.0.0.1/postgres',
    database
  )
  let adminPool: Pool
  let pool: Pool

  function probeAs(client: PoolClient) {
    const probeListeners: Array<(err: Error) => void> = []
    return createPermissionStoreProbe({
      // The real pg Pool, as gfsReaderRole passes it: its PoolClient carries
      // the `error` event surface (ErrorEventSource) the ping holds a listener on.
      pool,
      connectionString,
      intervalMs: 0,
      storageRole: 'writer',
      connectTimeoutMs: 2_000,
      // The role-switched client stands in for the probe's fresh connection.
      // The test owns it, so `end()` only removes the listeners the probe added.
      clientFactory: () => ({
        connect: async () => undefined,
        query: (sql: string) => client.query(sql),
        end: async () => {
          for (const listener of probeListeners.splice(0)) client.removeListener('error', listener)
        },
        on: (_event: 'error', listener: (err: Error) => void) => {
          probeListeners.push(listener)
          return client.on('error', listener)
        },
        removeListener: (_event: 'error', listener: (err: Error) => void) =>
          client.removeListener('error', listener),
      }),
    })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString })
    await initDb({ connect: () => pool.connect() })
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database]
      )
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  it('keeps Control API readiness when a migration has only an accepted historical receipt', async () => {
    const acceptedAlias = aliasedMigration.legacyVersions![0]

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const removed = await client.query('DELETE FROM schema_migrations WHERE version = $1', [
        aliasedMigration.version,
      ])
      expect(removed.rowCount).toBe(1)
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [acceptedAlias])
      await expect(assertDbReady(client)).resolves.toBeUndefined()
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('fails Control API readiness only when a migration and every accepted alias are absent', async () => {
    const acceptedReceipts = [aliasedMigration.version, ...aliasedMigration.legacyVersions!]
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const removed = await client.query(
        `DELETE FROM schema_migrations WHERE version = ANY($1::text[])`,
        [acceptedReceipts]
      )
      expect(removed.rowCount).toBe(1)
      await expect(assertDbReady(client)).rejects.toMatchObject({
        message: `Control API database is not ready: missing migrations ${aliasedMigration.version}`,
      })
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('fails GFSC readiness while the immutable blob schema is absent', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('DROP TABLE gfs_blob_manifests')
      await client.query('SET LOCAL ROLE gfs_controller')
      await expect(probeAs(client)()).rejects.toThrow(
        /gfs_blob_manifests|0071_gfs_immutable_blob_generations/i
      )
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('fails GFSC readiness while the 0092 audit actor-correlation constraint is absent', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('ALTER TABLE gfs_audit DROP CONSTRAINT gfs_audit_actor_correlation_valid')
      await client.query('SET LOCAL ROLE gfs_controller')
      await expect(probeAs(client)()).rejects.toThrow(/audit actor-correlation|0092/i)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it.each(['actor_on_behalf_of', 'desktop_user_id', 'authority_source'] as const)(
    'fails GFSC readiness before 0092 when the required %s audit column is absent',
    async column => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`ALTER TABLE gfs_audit DROP COLUMN ${column} CASCADE`)
        await client.query('SET LOCAL ROLE gfs_controller')
        await expect(probeAs(client)()).rejects.toThrow(/audit actor-correlation|0092/i)
      } finally {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release()
      }
    }
  )

  it('passes GFSC writer readiness under the migrated runtime role', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE gfs_controller')
      await expect(probeAs(client)()).resolves.toBeUndefined()
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it.each([
    ['resource SELECT', 'REVOKE SELECT ON gfs_resources FROM gfs_controller'],
    ['audit INSERT', 'REVOKE INSERT ON gfs_audit FROM gfs_controller'],
    ['manifest SELECT', 'REVOKE SELECT ON gfs_blob_manifests FROM gfs_controller'],
    ['manifest INSERT', 'REVOKE INSERT ON gfs_blob_manifests FROM gfs_controller'],
    ['manifest UPDATE', 'REVOKE UPDATE ON gfs_blob_manifests FROM gfs_controller'],
    ['manifest DELETE', 'REVOKE DELETE ON gfs_blob_manifests FROM gfs_controller'],
    ['resource INSERT', 'REVOKE INSERT ON gfs_resources FROM gfs_controller'],
    ['resource UPDATE', 'REVOKE UPDATE ON gfs_resources FROM gfs_controller'],
  ])('fails GFSC writer readiness without only %s', async (_name, revokeSql) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(revokeSql)
      await client.query('SET LOCAL ROLE gfs_controller')
      await expect(probeAs(client)()).rejects.toThrow(
        /coherence check failed|permission denied|0071_gfs_immutable_blob_generations|0048_gfs_permission_store/i
      )
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  const canonical = `DELETE FROM identity_authority;
    INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
    VALUES (true, 'canonical', 'initialized', gen_random_uuid())`
  it.each([
    ['before the switch', '', true],
    ['on a schema without the authority record', 'DROP TABLE identity_authority CASCADE', true],
    ['after the switch', canonical, true],
    [
      'before the switch without the administrator columns',
      'ALTER TABLE users DROP COLUMN admin_authority_generation CASCADE',
      true,
    ],
    [
      'after the switch without the administrator columns',
      `ALTER TABLE users DROP COLUMN admin_authority_generation CASCADE; ${canonical}`,
      false,
    ],
    ...[
      'is_administrator) ON users',
      'admin_authority_generation) ON users',
      'canonical_admin_user_id) ON gfs_desktop_operator_links',
    ].map(
      column =>
        [
          `after the switch without SELECT (${column}`,
          `${canonical}; REVOKE SELECT (${column} FROM gfs_controller`,
          false,
        ] as const
    ),
  ] as const)('judges GFSC readiness %s', async (_name, change, ready) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(change)
      await client.query('SET LOCAL ROLE gfs_controller')
      const probe = probeAs(client)()
      if (ready) await expect(probe).resolves.toBeUndefined()
      else await expect(probe).rejects.toThrow(/member administrators/)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })
})
