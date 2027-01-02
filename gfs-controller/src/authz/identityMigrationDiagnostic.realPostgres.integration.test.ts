import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import net from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Pool } from 'pg'
import { createGfsPool } from '../db/pool'
import { GfsMetrics } from '../metrics'
import {
  createIdentityMigrationPool,
  readIdentityMigrationShape,
  startIdentityMigrationDiagnostic,
} from './identityMigrationDiagnostic'
import { resolveAuthzContext } from './subjectResolver'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const FLAG = 'users.is_administrator'
const GENERATION = 'users.admin_authority_generation'
const CHECK = 'users_admin_authority_generation_positive'
const GFS_ROLES = ['gfs_controller', 'gfs_controller_reader']

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('identity schema diagnostic on real PostgreSQL', () => {
  const database = `gfsc_identity_shape_${randomBytes(6).toString('hex')}`
  const userId = randomUUID()
  const adminId = randomUUID()
  const lineageId = randomUUID()
  let adminPool: Pool
  let owner: Pool
  const serving = new Map<string, Pool>()
  /** What the pools reported about connections that they lost while idle. */
  const lost: string[] = []
  let applyMigration: (db: Pool) => Promise<void>

  /** A pool whose current_user is a GFS role, which owns none of the tables. */
  const as = (role: string) => serving.get(role)!

  /** A connection string whose sessions run as a GFS role. */
  function roleUrl(role: string): string {
    const url = new URL(databaseUrl(adminUrl as string, database))
    url.searchParams.set('options', `-c role=${role}`)
    return url.href
  }

  /** The outcome of a query, bounded so that a hung one fails the test. */
  function outcomeOf(query: Promise<unknown>): Promise<string> {
    return Promise.race([
      query.then(
        () => 'answered',
        (error: { code?: string; message: string }) => error.code ?? error.message
      ),
      new Promise<string>(done => setTimeout(() => done('still waiting'), 3_000)),
    ])
  }

  async function resetUsers(): Promise<void> {
    await owner.query(`
      DROP TABLE IF EXISTS users;
      CREATE TABLE users (
        id UUID PRIMARY KEY,
        email TEXT,
        lifecycle_state TEXT NOT NULL,
        lifecycle_version BIGINT NOT NULL
      );
      GRANT SELECT (id, lifecycle_state, lifecycle_version) ON users TO ${GFS_ROLES.join(', ')};
      INSERT INTO users (id, lifecycle_state, lifecycle_version)
      VALUES ('${userId}', 'active', 1), ('${adminId}', 'active', 1);
    `)
  }

  beforeAll(async () => {
    // The DDL under test is control-api's own migration, so a change to it that
    // this diagnostic does not follow fails here.
    const migration = (await import(
      pathToFileURL(
        resolve(__dirname, '../../../control-api/src/migrations/identityMigrationFoundation.ts')
      ).href
    )) as { applyIdentityMigrationFoundation: (db: Pool) => Promise<void> }
    applyMigration = migration.applyIdentityMigrationFoundation

    adminPool = new Pool({ connectionString: adminUrl })
    for (const role of [
      'control_api_runtime',
      'trace_maintenance_runtime',
      'workflow_recipes_runtime',
      ...GFS_ROLES,
    ]) {
      await adminPool.query(`
        DO $$ BEGIN CREATE ROLE ${role} NOLOGIN NOINHERIT;
        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$
      `)
    }
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const connectionString = databaseUrl(adminUrl as string, database)
    const report = (line: string) => lost.push(line)
    owner = createGfsPool(connectionString, report)
    for (const role of GFS_ROLES) {
      serving.set(
        role,
        createGfsPool(connectionString, report, Pool, { options: `-c role=${role}` })
      )
    }
    await owner.query(`
      CREATE TABLE control_admin_users (
        id UUID PRIMARY KEY, status TEXT NOT NULL, session_version INTEGER NOT NULL
      );
      CREATE TABLE gfs_desktop_operator_links (
        id UUID PRIMARY KEY, lineage_id UUID NOT NULL, generation INTEGER NOT NULL,
        user_id UUID NOT NULL, control_admin_id UUID NOT NULL, state TEXT NOT NULL,
        source TEXT NOT NULL
      );
      INSERT INTO control_admin_users VALUES ('${adminId}', 'active', 1);
      INSERT INTO gfs_desktop_operator_links
      VALUES ('${randomUUID()}', '${lineageId}', 1, '${userId}', '${adminId}', 'active', 'initial_setup');
    `)
  }, 60_000)

  afterAll(async () => {
    for (const pool of serving.values()) await pool.end()
    await owner?.end()
    if (!adminPool) return
    // end() resolves before the connections have closed, so this can still reach
    // one of them. Its pool then reports 57P01; without a listener the run fails.
    await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [database]
    )
    await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    await adminPool.end()
    expect(lost.filter(line => !line.includes(' 57P01 '))).toEqual([])
  })

  beforeEach(resetUsers)

  describe.each(GFS_ROLES)('read as %s', role => {
    const read = () => readIdentityMigrationShape(as(role))

    it('reads as that role, without rights on the whole table', async () => {
      const { rows } = await as(role).query(
        `SELECT current_user AS role, has_table_privilege('users', 'SELECT') AS whole_table`
      )
      expect(rows).toEqual([{ role, whole_table: false }])
    })

    it('is ABSENT before the migration and COMPLETE after it', async () => {
      await expect(read()).resolves.toEqual({ shape: 'ABSENT', missing: [FLAG, GENERATION] })
      await applyMigration(owner)
      await expect(read()).resolves.toEqual({ shape: 'COMPLETE', missing: [] })
    })

    it.each([
      ['a column is missing', `ALTER TABLE users DROP COLUMN is_administrator`, [FLAG]],
      [
        'the generation is missing',
        `DROP TRIGGER users_admin_generation_monotonic ON users;
         ALTER TABLE users DROP COLUMN admin_authority_generation`,
        [GENERATION],
      ],
      [
        'the flag has another type',
        `ALTER TABLE users ALTER is_administrator DROP DEFAULT;
         ALTER TABLE users ALTER is_administrator TYPE TEXT;
         ALTER TABLE users ALTER is_administrator SET DEFAULT false`,
        [`${FLAG}:type`],
      ],
      [
        'the generation has another type',
        `DROP TRIGGER users_admin_generation_monotonic ON users;
         ALTER TABLE users ALTER admin_authority_generation TYPE INTEGER`,
        [`${GENERATION}:type`],
      ],
      [
        'the flag is nullable',
        `ALTER TABLE users ALTER is_administrator DROP NOT NULL`,
        [`${FLAG}:not_null`],
      ],
      [
        'the generation is nullable',
        `ALTER TABLE users ALTER admin_authority_generation DROP NOT NULL`,
        [`${GENERATION}:not_null`],
      ],
      [
        'the flag defaults to true',
        `ALTER TABLE users ALTER is_administrator SET DEFAULT true`,
        [`${FLAG}:default`],
      ],
      [
        'the generation has no default',
        `ALTER TABLE users ALTER admin_authority_generation DROP DEFAULT`,
        [`${GENERATION}:default`],
      ],
      [
        'the generation defaults to 2',
        `ALTER TABLE users ALTER admin_authority_generation SET DEFAULT 2`,
        [`${GENERATION}:default`],
      ],
      ['the CHECK is missing', `ALTER TABLE users DROP CONSTRAINT ${CHECK}`, [CHECK]],
      [
        'the CHECK allows zero',
        `ALTER TABLE users DROP CONSTRAINT ${CHECK};
         ALTER TABLE users ADD CONSTRAINT ${CHECK} CHECK (admin_authority_generation >= 0)`,
        [CHECK],
      ],
      [
        'the CHECK is not validated',
        `ALTER TABLE users DROP CONSTRAINT ${CHECK};
         ALTER TABLE users ADD CONSTRAINT ${CHECK}
           CHECK (admin_authority_generation > 0) NOT VALID`,
        [CHECK],
      ],
    ])('is PARTIAL when %s', async (_name, change, missing) => {
      await applyMigration(owner)
      await owner.query(change)
      await expect(read()).resolves.toEqual({ shape: 'PARTIAL', missing })
    })

    it('accepts the default written as a bigint literal', async () => {
      await applyMigration(owner)
      await owner.query(
        `ALTER TABLE users ALTER admin_authority_generation SET DEFAULT '1'::bigint`
      )
      await expect(read()).resolves.toEqual({ shape: 'COMPLETE', missing: [] })
    })

    it.each([
      ['is_administrator', FLAG],
      ['admin_authority_generation', GENERATION],
    ])(
      'reports a lost privilege on %s as a privilege, not as a lost column',
      async (column, name) => {
        await applyMigration(owner)
        await owner.query(`REVOKE SELECT (${column}) ON users FROM ${role}`)
        // information_schema no longer shows this role the column at all.
        const visible = await as(role).query(
          `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'users' AND column_name = $1`,
          [column]
        )
        expect(visible.rows).toEqual([])
        await expect(read()).resolves.toEqual({ shape: 'PARTIAL', missing: [`${name}:select`] })
      }
    )

    it('ends a read that a lock on users holds up, on the server as well', async () => {
      await applyMigration(owner)
      const pool = createIdentityMigrationPool(roleUrl(role), () => undefined, 500)
      const waiting = async () =>
        (
          await adminPool.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = $1 AND wait_event_type = 'Lock'`,
            [database]
          )
        ).rows[0].n
      const holder = await owner.connect()
      const outcomes: string[] = []
      try {
        await holder.query('BEGIN')
        await holder.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE')
        for (let attempt = 0; attempt < 3; attempt += 1) {
          outcomes.push(await outcomeOf(readIdentityMigrationShape(pool)))
        }
        // While the lock is still held: no backend of an abandoned read is left.
        await expect.poll(waiting, { timeout: 1_000 }).toBe(0)
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
      // lock_timeout, reported by the server.
      expect(outcomes).toEqual(['55P03', '55P03', '55P03'])
      await expect(readIdentityMigrationShape(pool)).resolves.toEqual({
        shape: 'COMPLETE',
        missing: [],
      })
      await pool.end()
    })
  })

  describe('the pool of the diagnostic', () => {
    const [role] = GFS_ROLES

    it('gives its one session both server limits', async () => {
      const pool = createIdentityMigrationPool(roleUrl(role), () => undefined)
      const session = () =>
        pool.query(
          `SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lock,
                  current_setting('statement_timeout') AS statement, pg_sleep(0.05)`
        )
      const [first, second] = await Promise.all([session(), session()])
      expect(first.rows[0]).toMatchObject({ lock: '4s', statement: '5s' })
      expect(second.rows[0].pid).toBe(first.rows[0].pid)
      await pool.end()
    })

    it('has the server cancel a statement that runs too long', async () => {
      const pool = createIdentityMigrationPool(roleUrl(role), () => undefined, 300)
      await expect(outcomeOf(pool.query('SELECT pg_sleep(10)'))).resolves.toBe('57014')
      await pool.end()
    })

    it('recovers from a connect and from a query that are never answered', async () => {
      await applyMigration(owner)
      const target = new URL(adminUrl as string)
      // 'silent' accepts and never answers; 'muted' stops passing what is sent.
      let mode: 'silent' | 'forward' | 'muted' = 'silent'
      const sockets: net.Socket[] = []
      const proxy = net.createServer(client => {
        client.on('error', () => undefined)
        sockets.push(client)
        if (mode === 'silent') return
        const server = net.connect(Number(target.port || 5432), target.hostname)
        server.on('error', () => client.destroy())
        client.on('close', () => server.destroy())
        client.on('data', chunk => {
          if (mode !== 'muted') server.write(chunk)
        })
        server.pipe(client)
        sockets.push(server)
      })
      await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done))
      const url = new URL(roleUrl(role))
      url.hostname = '127.0.0.1'
      url.port = String((proxy.address() as net.AddressInfo).port)
      const pool = createIdentityMigrationPool(url.href, () => undefined, 500)
      const metrics = new GfsMetrics()
      const warn = vi.fn()
      const stop = startIdentityMigrationDiagnostic({
        db: pool,
        metrics,
        log: { info: vi.fn(), warn },
        intervalMs: 100,
        timeoutMs: 500,
      })
      try {
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1), { timeout: 3_000 })
        expect(metrics.snapshot().identitySchemaPrepared).toBe(0)
        mode = 'forward'
        await vi.waitFor(() => expect(metrics.snapshot().identitySchemaPrepared).toBe(1), {
          timeout: 3_000,
        })
        stop()
        await pool.query('SELECT 1')
        mode = 'muted'
        await expect(outcomeOf(pool.query('SELECT 1'))).resolves.toBe('Query read timeout')
      } finally {
        stop()
        sockets.forEach(socket => socket.destroy())
        proxy.close()
        await pool.end()
      }
    }, 20_000)
  })

  describe('subject resolution', () => {
    const plain = () => ({
      sub: adminId,
      drive: 'main',
      principalType: 'control-admin' as const,
      authGeneration: 1,
    })
    const linked = () => ({
      ...plain(),
      brokeredAuthority: {
        desktopUserId: userId,
        controlAdminId: adminId,
        authoritySource: 'linked-admin' as const,
        linkLineageId: lineageId,
        linkGeneration: 1,
        desktopUserGeneration: 1,
      },
    })

    it('an administrator token resolves the same with is_administrator true or false', async () => {
      await applyMigration(owner)
      const resolveBoth = async () => [
        await resolveAuthzContext(owner, plain()),
        await resolveAuthzContext(owner, linked()),
      ]
      const whenFalse = await resolveBoth()
      await owner.query(`UPDATE users SET is_administrator = true`)
      const flagged = await owner.query(`SELECT bool_and(is_administrator) AS all FROM users`)
      expect(flagged.rows).toEqual([{ all: true }])
      expect(await resolveBoth()).toEqual(whenFalse)
      expect(whenFalse).toEqual([
        expect.objectContaining({ subjects: ['operator:'], isOperator: true }),
        expect.objectContaining({ isOperator: true, authoritySource: 'linked-admin' }),
      ])
    })
  })
})
