import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import {
  CONTROL_API_MIGRATIONS,
  type InitDbOptions,
  pool as corePool,
  initDb,
  rateLimitPool,
} from '../src/db.js'
import { resolveExternalGfsAuthority } from '../src/gfs/externalAuthority.js'
import { createAdminWorkflowRunsRoutes } from '../src/routes/admin/workflows/runs.routes.js'
import {
  type AuthorityState,
  type IdentityFloor,
  readAuthority,
} from '../src/services/identity/authorityMode.js'
import { currentAuthority } from '../src/services/identity/currentAuthority.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { type MigrationDatabase, MigrationDatabases } from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const RUNTIME = 'control_api_runtime'
const AUTHORITY_MIGRATION = '0175_unified_identity_authority'
const DEPLOYMENT = 'fixture-deployment'
const OTHER_DEPLOYMENT = 'fixture-other-deployment'

const NO_FLOOR: IdentityFloor = { authority: null, deploymentId: null, receiptId: null }
const floorOf = (deploymentId: string | null, receiptId: string | null = null): IdentityFloor => ({
  authority: 'canonical',
  deploymentId,
  receiptId,
})

type AuthorityRow = {
  mode: 'legacy' | 'canonical'
  setup_state: 'setup_pending' | 'initialized'
  deployment_id: string | null
  setup_receipt: object | null
  activation_receipt: object | null
}
const LEGACY: AuthorityRow = {
  mode: 'legacy',
  setup_state: 'initialized',
  deployment_id: null,
  setup_receipt: null,
  activation_receipt: null,
}
const PENDING: AuthorityRow = {
  ...LEGACY,
  mode: 'canonical',
  setup_state: 'setup_pending',
  deployment_id: DEPLOYMENT,
}
const INITIALIZED: AuthorityRow = {
  ...PENDING,
  setup_state: 'initialized',
  setup_receipt: { receiptId: 'fixture-setup' },
}
const ACTIVATED: AuthorityRow = {
  ...INITIALIZED,
  setup_receipt: null,
  activation_receipt: { receiptId: 'fixture-activation' },
}

const HISTORY_TABLE = `CREATE TABLE schema_migrations
  (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`

// Runs the function of run-control-api-db-migration.sh as written, with a
// `db_query` that calls psql without kubectl.
function scriptDatabase({ database, url }: MigrationDatabase): string {
  const script = readFileSync(
    new URL('../../deploy/scripts/run-control-api-db-migration.sh', import.meta.url),
    'utf8'
  )
  const from = script.indexOf('\nfresh_install_database() {')
  const to = script.indexOf('\n}\n', from)
  if (from < 0 || to < 0) throw new Error('fresh_install_database is missing')
  const result = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail
db_query() { psql -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DATABASE" -At <<<"$1"; }
${script.slice(from, to + 3)}
fresh_install_database`,
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PG_USER: decodeURIComponent(url.username),
        PG_DATABASE: database,
        PGHOST: url.hostname,
        PGPORT: url.port,
        PGPASSWORD: decodeURIComponent(url.password),
      },
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout
}

type Layer = {
  route?: { path: unknown; methods: { [method: string]: boolean } }
  handle?: { stack?: Layer[] }
}

/** Every route of the application that an administrator session opens. */
function administratorRoutes(app: Express): Array<{ method: string; path: string }> {
  const routes: Array<{ method: string; path: string }> = []
  const visit = (stack: Layer[]) => {
    for (const layer of stack) {
      if (layer.handle?.stack) visit(layer.handle.stack)
      if (!layer.route) continue
      for (const path of [layer.route.path].flat() as unknown[]) {
        if (typeof path !== 'string') throw new Error(`cannot build a request for ${String(path)}`)
        if (!/^\/(admin|gfs|registry)\//.test(path)) continue
        const concrete = path.replace(/:\w+(\(([^)]*)\))?/g, (_match, _group, pattern?: string) =>
          pattern && /^[\w|-]+$/.test(pattern) ? pattern.split('|')[0]! : 'fixture'
        )
        for (const method of Object.keys(layer.route.methods)) {
          routes.push({ method, path: `/api/v1${concrete}` })
        }
      }
    }
  }
  visit((app as unknown as { _router: { stack: Layer[] } })._router.stack)
  return routes
}

describeRealPostgres('the authority of a deployment on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  // Set in 'serving'. Its set-up can fail half way, and then only an afterAll
  // still runs, so the one below closes and restores for it.
  let runtime: Pool
  const linking = config.desktopGfsOperatorLinkingEnabled

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    floors = await mkdtemp(join(tmpdir(), 'identity-floor-'))
  })

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      config.desktopGfsOperatorLinkingEnabled = linking
      if (runtime) await endPoolAndWaitForClients(runtime)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  const migrate = (pool: Pool, options?: InitDbOptions) =>
    initDb({ connect: () => pool.connect() }, options)

  const freshInstall = (deploymentId = DEPLOYMENT, floor: IdentityFloor = NO_FLOOR) => ({
    freshInstall: { deploymentId, floor },
  })

  async function recordOf(pool: Pool): Promise<AuthorityRow | undefined> {
    const result = await pool.query(
      `SELECT mode, setup_state, deployment_id, setup_receipt, activation_receipt
         FROM identity_authority`
    )
    return result.rows[0] as AuthorityRow | undefined
  }

  /** Replaces the record. As the owner, because no role that serves can. */
  async function record(pool: Pool, row: AuthorityRow | null) {
    await pool.query('DELETE FROM identity_authority')
    if (!row) return
    await pool.query(
      `INSERT INTO identity_authority
         (singleton, mode, setup_state, deployment_id, setup_receipt, activation_receipt)
       VALUES (true, $1, $2, $3, $4, $5)`,
      [row.mode, row.setup_state, row.deployment_id, row.setup_receipt, row.activation_receipt]
    )
  }

  /** A mounted ConfigMap as the kubelet lays it out. */
  async function mountFloor(data: { [key: string]: string }) {
    const dir = await mkdtemp(join(floors, 'mount-'))
    await mkdir(join(dir, '..first'))
    for (const [key, value] of Object.entries(data)) {
      await writeFile(join(dir, '..first', key), value)
      await symlink(join('..data', key), join(dir, key))
    }
    await symlink('..first', join(dir, '..data'))
    config.identityFloorDir = dir
    return dir
  }

  const admins = async (pool: Pool) =>
    (await pool.query('SELECT username, status FROM control_admin_users ORDER BY username')).rows

  /** What a refused start must not have changed. */
  async function contents(pool: Pool) {
    const relations = await pool.query(
      `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace ORDER BY relname`
    )
    const names = relations.rows.map(row => (row as { relname: string }).relname)
    const migrations = names.includes('schema_migrations')
      ? (await pool.query('SELECT version, applied_at FROM schema_migrations ORDER BY version'))
          .rows
      : []
    const authority = names.includes('identity_authority')
      ? (await pool.query('SELECT * FROM identity_authority')).rows
      : []
    const accounts = names.includes('control_admin_users') ? await admins(pool) : []
    return { names, migrations, authority, accounts }
  }

  describe('what a record and a floor say together', () => {
    let pool: Pool

    beforeAll(async () => {
      pool = (await databases.create('authority_table')).pool
      await migrate(pool)
    }, 120_000)

    const canonical = (setup: 'setup_pending' | 'initialized'): AuthorityState => ({
      mode: 'canonical',
      setup,
      deploymentId: DEPLOYMENT,
    })
    const unverifiable = (
      reason: Extract<AuthorityState, { mode: 'unverifiable' }>['reason']
    ): AuthorityState => ({ mode: 'unverifiable', reason })

    it.each<[string, AuthorityRow | null, IdentityFloor, AuthorityState]>([
      ['a legacy record without a floor', LEGACY, NO_FLOOR, { mode: 'legacy' }],
      [
        'a legacy record and a floor without an authority',
        LEGACY,
        { authority: null, deploymentId: DEPLOYMENT, receiptId: 'fixture-setup' },
        { mode: 'legacy' },
      ],
      ['a restored old backup', LEGACY, floorOf(DEPLOYMENT), unverifiable('floor_says_canonical')],
      ['an interrupted activation', ACTIVATED, NO_FLOOR, unverifiable('floor_record_missing')],
      [
        'the record of another deployment',
        INITIALIZED,
        floorOf(OTHER_DEPLOYMENT, 'fixture-setup'),
        unverifiable('deployment_mismatch'),
      ],
      [
        'a floor that names no deployment',
        INITIALIZED,
        floorOf(null, 'fixture-setup'),
        unverifiable('deployment_mismatch'),
      ],
      [
        'another receipt',
        INITIALIZED,
        floorOf(DEPLOYMENT, 'fixture-other'),
        unverifiable('receipt_mismatch'),
      ],
      [
        'a floor with a receipt before setup',
        PENDING,
        floorOf(DEPLOYMENT, 'fixture-setup'),
        unverifiable('receipt_mismatch'),
      ],
      [
        'a setup receipt without an id',
        { ...INITIALIZED, setup_receipt: {} },
        floorOf(DEPLOYMENT, 'fixture-setup'),
        unverifiable('receipt_mismatch'),
      ],
      [
        'a setup receipt whose id is no text',
        { ...INITIALIZED, setup_receipt: { receiptId: 7 } },
        floorOf(DEPLOYMENT, '7'),
        unverifiable('receipt_mismatch'),
      ],
      [
        'the setup receipt of a deployment that was activated',
        { ...ACTIVATED, setup_receipt: { receiptId: 'fixture-setup' } },
        floorOf(DEPLOYMENT, 'fixture-setup'),
        unverifiable('receipt_mismatch'),
      ],
      [
        'the setup receipt',
        INITIALIZED,
        floorOf(DEPLOYMENT, 'fixture-setup'),
        canonical('initialized'),
      ],
      [
        'the activation receipt',
        ACTIVATED,
        floorOf(DEPLOYMENT, 'fixture-activation'),
        canonical('initialized'),
      ],
      ['no receipt in the floor yet', INITIALIZED, floorOf(DEPLOYMENT), canonical('initialized')],
      ['a pending setup', PENDING, floorOf(DEPLOYMENT), canonical('setup_pending')],
      ['no record and no floor', null, NO_FLOOR, unverifiable('record_missing')],
      ['no record and a floor', null, floorOf(DEPLOYMENT), unverifiable('record_missing')],
    ])('%s', async (_name, row, floor, expected) => {
      await record(pool, row)
      expect(await readAuthority(pool, floor)).toEqual(expected)
    })
  })

  // The start-up check keeps a pod from serving on an older schema. A database
  // that is restored under a running pod is the one way to get there.
  describe('a schema from before the record', () => {
    let pool: Pool

    beforeAll(async () => {
      pool = (await databases.create('authority_old')).pool
      await migrate(pool)
      await pool.query('DROP TABLE identity_authority')
    }, 120_000)

    it('a lost table is unverifiable', async () => {
      expect(await readAuthority(pool, NO_FLOOR)).toEqual({
        mode: 'unverifiable',
        reason: 'record_missing',
      })
    })

    it('a table that no migration has created yet locks nobody out', async () => {
      await pool.query('DELETE FROM schema_migrations WHERE version = $1', [AUTHORITY_MIGRATION])
      expect(await readAuthority(pool, NO_FLOOR)).toEqual({ mode: 'legacy' })
      expect(await readAuthority(pool, floorOf(DEPLOYMENT))).toEqual({
        mode: 'unverifiable',
        reason: 'floor_says_canonical',
      })
    })

    it('a database without any migration has old accounts at most', async () => {
      await pool.query('DROP TABLE schema_migrations')
      expect(await readAuthority(pool, NO_FLOOR)).toEqual({ mode: 'legacy' })
    })

    it('any other failure is an error and not an answer', async () => {
      const failure = Object.assign(new Error('fixture'), { code: '57P01' })
      await expect(readAuthority({ query: () => Promise.reject(failure) }, NO_FLOOR)).rejects.toBe(
        failure
      )
      // Also when the history can be read: a refused read is no old schema.
      const query = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({ rows: [] })
      await expect(readAuthority({ query }, NO_FLOOR)).rejects.toBe(failure)
    })
  })

  describe('the first migration', () => {
    it('an empty database without the option behaves as before', async () => {
      const { pool } = await databases.create('authority_plain')
      await migrate(pool)
      expect(await admins(pool)).toEqual([
        { username: config.adminBootstrapUsername, status: 'active' },
      ])
      expect(await recordOf(pool)).toEqual(LEGACY)
      const before = await contents(pool)
      await migrate(pool)
      expect(await contents(pool)).toEqual(before)
    }, 120_000)

    it('an existing database without a record gets a legacy one, as before', async () => {
      const { pool } = await databases.before(AUTHORITY_MIGRATION, 'authority_upgrade')
      expect(await admins(pool)).toHaveLength(1)
      expect((await contents(pool)).names).not.toContain('identity_authority')
      await migrate(pool)
      expect(await recordOf(pool)).toEqual(LEGACY)
      expect(await admins(pool)).toHaveLength(1)
    }, 120_000)

    it('a fresh install seeds no legacy admin', async () => {
      const { pool } = await databases.create('authority_fresh')
      await migrate(pool, freshInstall())
      expect(await admins(pool)).toEqual([])
      expect(await recordOf(pool)).toEqual(PENDING)
      expect(await readAuthority(pool, floorOf(DEPLOYMENT))).toEqual({
        mode: 'canonical',
        setup: 'setup_pending',
        deploymentId: DEPLOYMENT,
      })
    }, 120_000)

    it('a start with the option continues for the same deployment in any setup state', async () => {
      const { pool } = await databases.create('authority_again')
      await migrate(pool, freshInstall())
      const pending = await contents(pool)
      await migrate(pool, freshInstall(DEPLOYMENT, floorOf(DEPLOYMENT)))
      expect(await contents(pool)).toEqual(pending)

      await pool.query('SELECT complete_first_setup($1)', [{ receiptId: 'fixture-setup' }])
      const done = await contents(pool)
      await migrate(pool, freshInstall(DEPLOYMENT, floorOf(DEPLOYMENT, 'fixture-setup')))
      expect(await contents(pool)).toEqual(done)
      expect(await recordOf(pool)).toEqual(INITIALIZED)

      // A later deploy that leaves the option out keeps the record too.
      await migrate(pool)
      expect(await contents(pool)).toEqual(done)
    }, 120_000)

    it.each<[string, IdentityFloor | 'unreadable', string]>([
      ['a receipt', floorOf(DEPLOYMENT, 'fixture-setup'), 'authority_unverifiable'],
      ['nothing readable', 'unreadable', 'authority_unverifiable'],
      ['another deployment', floorOf(OTHER_DEPLOYMENT), 'fresh_install_not_empty'],
    ])('an empty database is refused when the floor has %s', async (_name, floor, code) => {
      const { pool } = await databases.create('authority_refused')
      await expect(
        migrate(pool, { freshInstall: { deploymentId: DEPLOYMENT, floor } })
      ).rejects.toMatchObject({ code })
      expect(await contents(pool)).toEqual({
        names: [],
        migrations: [],
        authority: [],
        accounts: [],
      })
    })

    it.each<[string, IdentityFloor | 'unreadable', string]>([
      ['unified accounts', floorOf(DEPLOYMENT), 'has unified accounts'],
      ['a completed setup', floorOf(DEPLOYMENT, 'fixture-setup'), 'has unified accounts'],
      ['nothing readable', 'unreadable', 'cannot be read'],
    ])(
      'an empty database is refused without the option when the floor has %s',
      async (_name, floor, reason) => {
        const { pool } = await databases.create('authority_lost')
        await expect(migrate(pool, { floor })).rejects.toMatchObject({
          code: 'authority_unverifiable',
          message: expect.stringContaining(reason),
        })
        expect((await contents(pool)).names).toEqual([])
      }
    )

    it('a floor never stops the migration of a database that is not empty', async () => {
      const { pool } = await databases.create('authority_upgrades')
      await migrate(pool, { floor: NO_FLOOR })
      const before = await contents(pool)
      expect(before.authority).toMatchObject([LEGACY])
      for (const floor of [floorOf(DEPLOYMENT), 'unreadable'] as const) {
        await migrate(pool, { floor })
        expect(await contents(pool)).toEqual(before)
      }
    }, 120_000)

    it('a database that is not empty is refused and not changed', async () => {
      const { pool } = await databases.create('authority_history')
      const refused = async (deploymentId = DEPLOYMENT) => {
        const before = await contents(pool)
        await expect(migrate(pool, freshInstall(deploymentId))).rejects.toMatchObject({
          code: 'fresh_install_not_empty',
        })
        expect(await contents(pool)).toEqual(before)
      }
      await migrate(pool)
      await refused() // a legacy record
      await record(pool, PENDING)
      await refused(OTHER_DEPLOYMENT)
      await record(pool, null)
      await refused() // a lost row
      await pool.query('DROP TABLE identity_authority')
      await refused() // a lost table
      await pool.query('DELETE FROM schema_migrations')
      await refused() // tables without a history
    }, 120_000)

    it('a table of somebody else is not an empty database', async () => {
      const { pool } = await databases.create('authority_foreign')
      await pool.query('CREATE TABLE fixture_foreign (id INT)')
      await expect(migrate(pool, freshInstall())).rejects.toMatchObject({
        code: 'fresh_install_not_empty',
      })
      expect((await contents(pool)).names).toEqual(['fixture_foreign'])
    })

    it('a history without tables is not an empty database', async () => {
      const { pool } = await databases.create('authority_only_history')
      await pool.query(HISTORY_TABLE)
      await pool.query(`INSERT INTO schema_migrations (version) VALUES ('fixture')`)
      const before = await contents(pool)
      await expect(migrate(pool, freshInstall())).rejects.toMatchObject({
        code: 'fresh_install_not_empty',
      })
      expect(await contents(pool)).toEqual(before)
    })

    it('an install that stopped before its record starts again', async () => {
      const { pool } = await databases.create('authority_history_table')
      await pool.query(HISTORY_TABLE)
      await migrate(pool, freshInstall())
      expect(await recordOf(pool)).toEqual(PENDING)
      expect(await admins(pool)).toEqual([])
    }, 120_000)

    // The migration script writes the floor before the Job. If it called a
    // database empty that the Job refuses, the floor would close it.
    it('the migration script judges a database as the migration does', async () => {
      const seen: { [state: string]: string } = {}
      const database = await databases.create('authority_script')
      const { pool } = database
      const look = (state: string) => {
        seen[state] = scriptDatabase(database)
      }
      look('nothing')
      await pool.query(HISTORY_TABLE)
      look('an empty history')
      await pool.query(`INSERT INTO schema_migrations (version) VALUES ('fixture')`)
      look('a history')
      await pool.query('DELETE FROM schema_migrations')
      await pool.query('CREATE TABLE fixture_foreign (id INT)')
      look('a table of somebody else')
      await pool.query('DROP TABLE fixture_foreign')
      await migrate(pool, freshInstall())
      look('a pending record')
      await record(pool, INITIALIZED)
      look('a completed setup')
      await record(pool, LEGACY)
      look('a legacy record')
      await record(pool, null)
      look('a lost row')
      await pool.query('DROP TABLE identity_authority')
      look('a lost table')
      expect(seen).toEqual({
        nothing: 'empty',
        'an empty history': 'empty',
        'a history': 'history',
        'a table of somebody else': 'history',
        'a pending record': `canonical|setup_pending|${DEPLOYMENT}`,
        'a completed setup': `canonical|initialized|${DEPLOYMENT}`,
        'a legacy record': 'legacy|initialized|',
        'a lost row': 'history',
        'a lost table': 'history',
      })
    }, 120_000)

    /** Commit 1 has the record, commit 2 the baseline, every later one is one migration. */
    function interruptedAfter(pool: Pool, phase: number) {
      let commits = 0
      return {
        connect: async () => {
          const client = await pool.connect()
          return {
            query: async (text: string, values?: unknown[]) => {
              if (commits === phase && !/unlock/.test(text)) throw new Error('interrupted')
              const result = await client.query(text, values)
              if (text === 'COMMIT') commits += 1
              return result
            },
            release: (destroy?: boolean | Error) => client.release(destroy),
          }
        },
      }
    }

    it('an ordinary install that is interrupted stays an ordinary one', async () => {
      const { pool } = await databases.create('authority_resume_legacy')
      await expect(initDb(interruptedAfter(pool, 1))).rejects.toThrow('interrupted')
      expect(await recordOf(pool)).toEqual(LEGACY)
      await expect(migrate(pool, freshInstall())).rejects.toMatchObject({
        code: 'fresh_install_not_empty',
      })
      await migrate(pool)
      expect(await recordOf(pool)).toEqual(LEGACY)
      expect(await admins(pool)).toHaveLength(1)
    }, 120_000)

    it('a record that is lost before the baseline seeds no legacy admin', async () => {
      const { pool } = await databases.create('authority_lost_early')
      await expect(initDb(interruptedAfter(pool, 1))).rejects.toThrow('interrupted')
      await record(pool, null)
      await migrate(pool)
      expect(await admins(pool)).toEqual([])
      expect(await readAuthority(pool, NO_FLOOR)).toEqual({
        mode: 'unverifiable',
        reason: 'record_missing',
      })
    }, 120_000)

    it.each([1, 2, 3, 40])(
      'an install interrupted after committed phase %i resumes',
      async phase => {
        const { pool } = await databases.create('authority_resume')
        await expect(initDb(interruptedAfter(pool, phase), freshInstall())).rejects.toThrow(
          'interrupted'
        )
        expect(await recordOf(pool)).toEqual(PENDING)

        await migrate(pool, freshInstall(DEPLOYMENT, floorOf(DEPLOYMENT)))
        expect(await recordOf(pool)).toEqual(PENDING)
        expect(await admins(pool)).toEqual([])
        expect((await contents(pool)).migrations).toHaveLength(CONTROL_API_MIGRATIONS.length)
      },
      120_000
    )
  })

  describe('serving', () => {
    let owner: Pool
    let app: Express
    let clock: number
    const account = {
      username: 'fixture-admin',
      email: 'fixture-admin@example.test',
      password: `fixture-${randomUUID()}`,
    }
    let cookie: string
    let desktopUserId: string

    const post = (path: string, body: object = {}) =>
      request(app).post(`/api/v1${path}`).set('Cookie', cookie).send(body)
    const get = (path: string) => request(app).get(`/api/v1${path}`).set('Cookie', cookie)
    const signIn = () =>
      request(app)
        .post('/api/v1/admin/auth/login')
        .send({ username: account.username, password: account.password })
    const capabilities = async () => {
      const response = await request(app).get('/api/v1/admin/auth/capabilities')
      expect(response.status).toBe(200)
      expect(response.headers['cache-control']).toBe('no-store')
      return response.body as unknown
    }

    function serveFrom(database: MigrationDatabase) {
      const serving = new Pool({
        connectionString: database.url.toString(),
        options: `-c role=${RUNTIME}`,
      })
      for (const pool of [corePool, rateLimitPool]) {
        vi.spyOn(pool, 'connect').mockImplementation((() =>
          serving.connect()) as typeof corePool.connect)
        vi.spyOn(pool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
          serving.query(...args)) as typeof corePool.query)
      }
      return serving
    }

    beforeAll(async () => {
      config.desktopGfsOperatorLinkingEnabled = true
      const database = await databases.create('authority_serving')
      owner = database.pool
      await migrate(owner)
      runtime = serveFrom(database)
      app = createApp(new MockGateway() as never)

      config.identityFloorDir = join(floors, 'absent')
      expect(await capabilities()).toEqual({ identityMode: 'legacy', setup: 'pending' })
      const setup = await request(app).post('/api/v1/admin/auth/setup').send(account)
      expect(setup.status).toBe(200)
      cookie = String(setup.headers['set-cookie']).split(';')[0]!
      expect(cookie).toContain(CONTROL_UI_ADMIN_SESSION_COOKIE)
      const link = await owner.query(
        `SELECT user_id FROM gfs_desktop_operator_links WHERE state = 'active'`
      )
      desktopUserId = (link.rows[0] as { user_id: string }).user_id
    }, 120_000)

    beforeEach(async () => {
      clock = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => clock)
      config.identityFloorDir = join(floors, 'absent')
      await record(owner, LEGACY)
    })

    afterEach(() => {
      vi.mocked(performance.now).mockRestore()
    })

    // The controllers call this one with a credential of their own.
    const SERVICE_ROUTES = ['/gfs/seed']

    /** Every other route, each with the session of the administrator. */
    async function* signedIn() {
      const open = [
        ...PUBLIC_ROUTES,
        ...SERVICE_ROUTES,
        '/admin/auth/capabilities',
        // Asked without a session; oidc.adminSignIn.realPostgres shows their answers.
        '/admin/auth/oidc/configuration',
        '/admin/auth/oidc/attempts',
        '/admin/auth/oidc/complete',
        '/admin/auth/oidc/cancel',
      ].map(path => `/api/v1${path}`)
      const routes = administratorRoutes(app).filter(({ path }) => !open.includes(path))
      expect(routes.length).toBeGreaterThan(200)
      for (const { method, path } of routes) {
        const response = await request(app)[method as 'get'](path).set('Cookie', cookie)
        yield {
          name: `${method} ${path}`,
          status: response.status,
          body: response.body as unknown,
          cookies: response.headers['set-cookie'] as unknown,
        }
      }
    }
    const PUBLIC_ROUTES = [
      '/admin/auth/login',
      '/admin/auth/setup',
      '/admin/auth/password-reset/request',
      '/admin/auth/password-reset/validate',
      '/admin/auth/password-reset/complete',
      '/admin/auth/control-admin-invitations/validate',
      '/admin/auth/control-admin-invitations/complete',
      '/admin/auth/control-admin-email-confirmations/validate',
      '/admin/auth/control-admin-email-confirmations/complete',
    ]

    it('a legacy deployment works without a ConfigMap', async () => {
      expect(await capabilities()).toEqual({ identityMode: 'legacy', setup: 'done' })
      expect((await signIn()).status).toBe(200)
      expect((await get('/admin/auth/me')).status).toBe(200)
      expect((await get('/admin/control-admins')).status).toBe(200)
      expect((await get('/admin/workflows/leader')).status).toBe(200)
      expect((await post('/gfs/token')).status).toBe(200)
      for (const path of PUBLIC_ROUTES) {
        const response = await request(app).post(`/api/v1${path}`).send({})
        expect([400, 202], path).toContain(response.status)
      }
      expect(await resolveExternalGfsAuthority(desktopUserId)).toMatchObject({
        kind: 'linked-admin',
        desktopUserId,
      })
    })

    it('a legacy deployment works with the floor of today', async () => {
      await mountFloor({ requiredCapabilities: 'control-api:identity-foundation' })
      expect(await currentAuthority()).toEqual({ mode: 'legacy' })
      expect((await signIn()).status).toBe(200)
    })

    const canonicalFloor = { identityAuthority: 'canonical', deploymentId: DEPLOYMENT }
    describe.each<[string, string, AuthorityRow | null, () => Promise<unknown>]>([
      ['a deleted record is unverifiable, not legacy', 'record_missing', null, async () => {}],
      ['a restored old backup', 'floor_says_canonical', LEGACY, () => mountFloor(canonicalFloor)],
      ['an interrupted activation', 'floor_record_missing', ACTIVATED, async () => {}],
      [
        'a floor that is there and cannot be read',
        'floor_unreadable',
        LEGACY,
        async () => {
          await writeFile(join(floors, 'file'), 'a file, not a directory')
          config.identityFloorDir = join(floors, 'file')
        },
      ],
    ])('%s', (_name, reason, row, floor) => {
      beforeEach(async () => {
        await record(owner, row)
        await floor()
        expect(await currentAuthority()).toEqual({ mode: 'unverifiable', reason })
      })

      it('an unverifiable record closes sign-in, setup, every admin route, and the issue of direct and brokered administrator file tokens', async () => {
        expect(await capabilities()).toEqual({ identityMode: 'unavailable', setup: 'done' })
        const refusal = { error: 'authority_unverifiable', correlationId: expect.any(String) }
        for (const path of PUBLIC_ROUTES) {
          const response = await request(app).post(`/api/v1${path}`).send(account)
          expect(response.status, path).toBe(503)
          expect(response.body, path).toEqual(refusal)
          expect(response.headers['set-cookie'], path).toBeUndefined()
        }
        // The sign-out alone removes the cookie, and says what it could not do.
        const signOut = {
          name: 'post /api/v1/admin/auth/logout',
          status: 503,
          body: {
            ...refusal,
            message: expect.stringMatching(/signed out in this browser.*not ended on the server/),
          },
          cookies: [expect.stringContaining(`${CONTROL_UI_ADMIN_SESSION_COOKIE}=;`)],
        }
        const names: string[] = []
        for await (const response of signedIn()) {
          const { name } = response
          names.push(name)
          expect(response).toEqual(
            name === signOut.name
              ? signOut
              : { name, status: 503, body: refusal, cookies: undefined }
          )
        }
        expect(names).toContain(signOut.name)
        // Mounted with router.use, so it is not in that list.
        const proxied = await get('/gfs/proxy/v1/resources/root/children')
        expect(proxied.status).toBe(503)
        expect(proxied.body).toEqual(refusal)
        expect(proxied.headers['set-cookie']).toBeUndefined()
        expect((await resolveExternalGfsAuthority(desktopUserId)).kind).not.toBe('linked-admin')
        // Without a session the answer is the usual one.
        expect((await request(app).get('/api/v1/admin/auth/me')).status).toBe(401)
      })

      it('a linked Desktop user then has only ordinary file access', async () => {
        expect(await resolveExternalGfsAuthority(desktopUserId)).toEqual({
          kind: 'user-session',
          desktopUserId,
          tokenSubject: desktopUserId,
        })
      })

      it('readyz stays healthy so an operator can inspect the pod', async () => {
        expect((await request(app).get('/health')).status).toBe(200)
      })
    })

    it('an open stream of workflow runs ends with the authority of its session', async () => {
      const streams = express().use(
        createAdminWorkflowRunsRoutes(new MockGateway() as never, {
          runsStreamKeepAliveMs: 50,
          runsStreamAutoCloseMs: 5_000,
        })
      )
      const stream = request(streams)
        .get('/admin/workflows/runs/stream')
        .set('Cookie', cookie)
        .then(response => response)
      await vi.waitFor(async () => {
        const listeners = await owner.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND query = 'LISTEN workflow_run_update'`
        )
        expect(listeners.rows).toHaveLength(1)
      })
      await record(owner, null)
      const { status, text } = await stream
      expect(status).toBe(200)
      expect(text).toContain('"reason":"reauthorize"')
      expect(text).not.toContain('auto-close')
    })

    it('a session works again once the record can be verified', async () => {
      await record(owner, null)
      expect((await get('/admin/auth/me')).status).toBe(503)
      await record(owner, LEGACY)
      expect((await get('/admin/auth/me')).status).toBe(200)
    })

    it('unified accounts close what belongs to the old ones', async () => {
      await record(owner, ACTIVATED)
      await mountFloor(canonicalFloor)
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
      // With unified accounts, too, a link confirms the new address of an administrator,
      // and another one accepts an invitation.
      const open =
        /\/admin\/auth\/(login|setup|password-reset\/request|control-admin-(email-confirmations|invitations)\/\w+)$/
      for (const path of PUBLIC_ROUTES.filter(path => !open.test(path))) {
        const response = await request(app).post(`/api/v1${path}`).send(account)
        expect(response.status, path).toBe(503)
        expect(response.body.error, path).toBe('legacy_accounts_closed')
      }
      // The first administrator is set up there once, and that is done.
      const setup = await request(app).post('/api/v1/admin/auth/setup').send(account)
      expect(setup.status).toBe(409)
      expect(setup.body).toEqual({ error: 'setup_unavailable' })
      expect(setup.headers['set-cookie']).toBeUndefined()
      // This asks for the reset of a member account now, and does not say whether there is one.
      const reset = await request(app)
        .post('/api/v1/admin/auth/password-reset/request')
        .send(account)
      expect(reset.status).toBe(202)
      expect(reset.body).toEqual({ requested: true })
      // Whoever accepts an invitation gets a member account, which has no username.
      const accepting = await request(app)
        .post('/api/v1/admin/auth/control-admin-invitations/complete')
        .send(account)
      expect(accepting.status).toBe(400)
      expect(accepting.body).toEqual({ error: 'username_not_used' })
      const opening = await request(app)
        .post('/api/v1/admin/auth/control-admin-invitations/validate')
        .send(account)
      expect(opening.status).toBe(400)
      expect(opening.body).toEqual({ error: 'token is required' })
      // Member accounts sign in there now, and an old one is none.
      const refused = await signIn()
      expect(refused.status).toBe(401)
      expect(refused.body).toEqual({ error: 'Unauthorized' })
      expect(refused.headers['set-cookie']).toBeUndefined()
      for await (const response of signedIn()) {
        expect(response).toMatchObject({ name: response.name, status: 401 })
      }
      expect(await resolveExternalGfsAuthority(desktopUserId)).toMatchObject({
        kind: 'user-session',
      })
    })

    // The pod of a new installation is started before the migration script
    // writes the floor, and its volume is filled some time later.
    it('fresh install, setup, pod restart: still open', async () => {
      await record(owner, PENDING)
      const dir = await mkdtemp(join(floors, 'late-'))
      config.identityFloorDir = dir
      expect(await capabilities()).toEqual({ identityMode: 'unavailable', setup: 'done' })

      await writeFile(join(dir, 'identityAuthority'), 'canonical')
      await writeFile(join(dir, 'deploymentId'), DEPLOYMENT)
      clock += 4_999
      expect(await capabilities()).toEqual({ identityMode: 'unavailable', setup: 'done' })
      clock += 1
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'pending' })

      await owner.query('SELECT complete_first_setup($1)', [{ receiptId: 'fixture-setup' }])
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
      await writeFile(join(dir, 'identityReceiptId'), 'fixture-setup')
      clock += 5_000
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
      expect(await currentAuthority()).toMatchObject({ mode: 'canonical', setup: 'initialized' })
    })
  })
})
