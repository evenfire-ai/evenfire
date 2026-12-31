import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient, type PoolConfig } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import {
  type DbClient,
  type DbTransactionClient,
  pool as corePool,
  withTransaction,
} from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { type UiAuthedRequest, requireAuthForControlUI } from '../src/middleware/controlUIAuth.js'
import { registry } from '../src/observability/metrics.js'
import { createAdminBudgetsRouter } from '../src/routes/admin/budgets.js'
import { createAdminHostEnvRouter } from '../src/routes/admin/hostEnv.js'
import { requireAdminWorkflowCaller } from '../src/routes/workflows/shared/auth.js'
import { HostEnvService } from '../src/services/hostEnvService.js'
import {
  type AdminEffect,
  type EffectCheck,
  type EffectStarter,
  adminRoute,
  beforeAdminEffect,
  beforeEffectWithProof,
  withEffectCheck,
  withEffectCheckOf,
  writeAsAdmin,
  writeWithProof,
} from '../src/services/identity/adminEffect.js'
import {
  type CanonicalAdminProof,
  withProtectedAdmin,
} from '../src/services/identity/adminProof.js'
import { lockPrincipals } from '../src/services/identity/principalLocks.js'
import { signAdminToken, signCanonicalAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { errorsOfTheRun } from './helpers/errorsOfTheRun.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'
const BUDGET = { name: 'fixture', unit: 'tokens', limit_amount: 5, period: 'daily' }
const ACTOR_OF_THE_STATE = randomUUID()
const VARIABLES = [{ key: 'FEATURE_FLAG', value: 'on', secret: false }]

/** A promise that the test fulfils. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  return { open, opened }
}

/** The ConfigMaps and Secrets of a cluster. `during` runs inside of each call. */
function fakeCluster() {
  const writes: string[] = []
  const stored = new Map<string, { metadata: { name: string; resourceVersion: string } }>()
  const cluster = { writes, stored, during: async (_call: string) => {} }
  const refuse = (code: number) => Object.assign(new Error(`fixture ${code}`), { code })
  const read = (kind: string) => async (call: { name: string }) => {
    await cluster.during(`read ${kind}`)
    const found = stored.get(`${kind} ${call.name}`)
    if (!found) throw refuse(404)
    return found
  }
  const write =
    (verb: 'create' | 'replace', kind: string) =>
    async (call: { body: { metadata: { name: string } } }) => {
      writes.push(`${verb} ${kind}`)
      await cluster.during(`${verb} ${kind}`)
      const { name } = call.body.metadata
      if (verb === 'create' && stored.has(`${kind} ${name}`)) throw refuse(409)
      stored.set(`${kind} ${name}`, { ...call.body, metadata: { name, resourceVersion: '1' } })
    }
  const service = new HostEnvService(
    {
      readNamespacedConfigMap: read('ConfigMap'),
      createNamespacedConfigMap: write('create', 'ConfigMap'),
      replaceNamespacedConfigMap: write('replace', 'ConfigMap'),
      readNamespacedSecret: read('Secret'),
      createNamespacedSecret: write('create', 'Secret'),
      replaceNamespacedSecret: write('replace', 'Secret'),
    } as never,
    'fixture'
  )
  return Object.assign(cluster, { service })
}

describeRealPostgres('the check before each effect of an administrator', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let databaseUrl: string
  let floors: string
  let owner: Pool
  let serving: Pool
  let sessions: PoolClient[] = []
  /** What the service has asked the database, as verb and table. */
  let asked: string[] = []

  let app: Express
  let real: Express
  let cluster: ReturnType<typeof fakeCluster>
  /** The calls to something outside that a route of the test's own has made. */
  let outside: string[] = []
  /** What a route of the test's own does first: the guard has already passed. */
  let afterTheGuard: () => Promise<void>
  /** What it does between its write to the database and its call outside. */
  let betweenTheEffects: () => Promise<void>
  /** Who started, as the callback reads it from its state. */
  let startedBy: EffectStarter
  let seenByTheCallback: unknown
  /** A service that takes the check as its last argument, and calls something outside. */
  let service: (...args: [name: string, check?: EffectCheck]) => Promise<string>
  let argumentsOfTheService: unknown[][] = []

  function servingPool(limits: PoolConfig = {}) {
    const pool = new Pool({
      connectionString: databaseUrl,
      options: '-c role=control_api_runtime',
      ...limits,
    })
    pool.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, ...rest: unknown[]) => {
        const [, verb, table] =
          /^\s*(\w+)(?:[\s\S]*?\b(?:FROM|INTO|UPDATE)\s+(\w+))?/i.exec(String(text)) ?? []
        asked.push([verb?.toUpperCase(), table].filter(Boolean).join(' '))
        return query(text, ...rest)
      }) as typeof client.query
    })
    return pool
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_effect')
    owner = database.pool
    databaseUrl = database.url.toString()
    await runInitDb(owner)
    await owner.query('CREATE TABLE fixture_writes (actor UUID NOT NULL)')
    await owner.query('GRANT SELECT, INSERT ON fixture_writes TO control_api_runtime')

    serving = servingPool()
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)

    floors = await mkdtemp(join(tmpdir(), 'admin-effect-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    app = fixtureApp()
    real = createApp(Object.assign(new MockGateway(), { hostEnv: () => cluster.service }) as never)
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    config.identityFloorDir = floors
    await record('canonical')
    cluster = fakeCluster()
    outside = []
    asked = []
    afterTheGuard = async () => {}
    betweenTheEffects = async () => {}
    startedBy = 'member'
    seenByTheCallback = 'not called'
    argumentsOfTheService = []
    service = async (...args) => {
      argumentsOfTheService.push(args)
      await betweenTheEffects()
      await args[1]?.()
      outside.push('call')
      return 'done'
    }
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const session of sessions) {
      await session.query('ROLLBACK')
      session.release()
    }
    sessions = []
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function administrator() {
    const result = await owner.query(
      `INSERT INTO users (email, is_administrator) VALUES ($1, true)
       RETURNING id, admin_authority_generation::text AS generation`,
      [`fixture-${randomUUID()}@example.test`]
    )
    const { id, generation } = result.rows[0] as { id: string; generation: string }
    return { id, token: signCanonicalAdminToken(id, generation) }
  }

  /** Changes the deployment to the old accounts and signs one of them in. */
  async function legacyAdministrator() {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
    const id = randomUUID()
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', 'active', 4)`,
      [id, `fixture-${id.slice(0, 8)}`]
    )
    return { id, token: signAdminToken(id, 'admin', 4) }
  }

  const demote = async ({ id }: { id: string }) => {
    await owner.query(DEMOTE, [id])
  }

  // ── Routes of the test's own ──────────────────────────────────────────────

  const write = (db: Pick<DbClient, 'query'>, actor: string) =>
    db.query('INSERT INTO fixture_writes (actor) VALUES ($1)', [actor])
  const rowsOf = async ({ id }: { id: string }) =>
    (await owner.query('SELECT 1 FROM fixture_writes WHERE actor = $1', [id])).rows.length

  function fixtureApp() {
    const fixture = express()
    fixture.use(express.json())
    fixture.use('/admin', requireAuthForControlUI)
    const subjectOf = (req: UiAuthedRequest) => req.adminAuth!.sub
    const toDatabase = (req: UiAuthedRequest) =>
      writeAsAdmin(req, db => write(db ?? corePool, subjectOf(req)))
    const toOutside = async (req: UiAuthedRequest) => {
      await beforeAdminEffect(req)
      outside.push('call')
    }

    fixture.post(
      '/admin/database',
      adminRoute('database', async (req, res) => {
        await afterTheGuard()
        await toDatabase(req)
        res.sendStatus(204)
      })
    )
    fixture.post(
      '/admin/outside',
      adminRoute('outside', async (req, res) => {
        await afterTheGuard()
        await toOutside(req)
        res.sendStatus(204)
      })
    )
    fixture.post(
      '/admin/both',
      adminRoute('both', async (req, res) => {
        await afterTheGuard()
        await toDatabase(req)
        await betweenTheEffects()
        await toOutside(req)
        res.sendStatus(204)
      })
    )
    // Asks inside of its write, as if it wanted to call something there.
    fixture.post(
      '/admin/nested',
      adminRoute('both', async (req, res) => {
        await writeAsAdmin(req, async db => {
          await write(db ?? corePool, subjectOf(req))
          await beforeAdminEffect(req)
        })
        res.sendStatus(204)
      })
    )
    // Changes something in the way that its request names, while its write is open.
    fixture.post(
      '/admin/beside/:way',
      adminRoute('database', async (req, res) => {
        const { statement } = req.body as { statement: string }
        const change = (db: Pick<DbClient, 'query'>) => db.query(statement, [subjectOf(req)])
        const ways: Record<string, (db?: DbTransactionClient) => Promise<unknown>> = {
          inside: db => change(db!),
          slow: async db => {
            await betweenTheEffects()
            await change(db!)
          },
          pool: () => change(corePool),
          transaction: () => withTransaction(change),
          savepoint: async db => {
            await db!.query('SAVEPOINT fixture')
            await db!.query('ROLLBACK TO SAVEPOINT fixture')
            await change(corePool)
          },
          undone: () => Promise.reject(new Error('fixture')),
        }
        const { way } = req.params
        await writeAsAdmin(req, ways[way]!).catch(error => {
          if (way !== 'undone') throw error
        })
        await afterTheGuard()
        res.sendStatus(204)
      })
    )
    // Locks its administrator without comparing a proof, like a change of an old account.
    fixture.post('/admin/locks', async (req, res) => {
      await withTransaction(async db => {
        await lockPrincipals(db, { population: false, userIds: [] }, subjectOf(req))
        await write(corePool, subjectOf(req))
      })
      res.sendStatus(204)
    })
    fixture.post(
      '/admin/service',
      adminRoute('outside', async (req, res) => {
        res.json({ is: await withEffectCheck(req, (...check) => service('fixture', ...check)) })
      })
    )
    // Keeps its transaction open across the call.
    fixture.post(
      '/admin/carrier',
      adminRoute('outside', async (req, res) => {
        await withTransaction(async db => {
          await write(db, subjectOf(req))
          await afterTheGuard()
          await beforeAdminEffect(req, db)
          outside.push('call')
          await betweenTheEffects()
        })
        res.sendStatus(204)
      })
    )
    // Declares `effect`, and does what the body says instead.
    for (const effect of ['database', 'outside', 'both', 'read'] as const) {
      fixture.post(
        `/admin/careless/${effect}/:name`,
        adminRoute(effect, async (req, res) => {
          const { checks, status } = req.body as { checks: string[]; status: number }
          await afterTheGuard()
          if (checks.includes('database')) await toDatabase(req)
          if (checks.includes('outside')) await toOutside(req)
          res.status(status).json({ answered: true })
        })
      )
    }
    // Goes on after its administrator was refused.
    fixture.post(
      '/admin/stubborn',
      adminRoute('both', async (req, res) => {
        await afterTheGuard()
        await toDatabase(req).catch(() => {})
        await toOutside(req).catch(() => {})
        res.sendStatus(204)
      })
    )
    // Like the workflow routes, it looks for the session itself.
    fixture.post(
      '/workflow',
      adminRoute('outside', async (req, res) => {
        if (!(await requireAdminWorkflowCaller(req, res))) return
        await afterTheGuard()
        if (!(req.body as { careless?: boolean }).careless) await toOutside(req)
        res.sendStatus(204)
      })
    )
    // A provider sends the browser here. The proof comes from its signed state.
    fixture.get(
      '/callback',
      adminRoute('both', async (req, res) => {
        await writeWithProof(startedBy, db => write(db ?? corePool, ACTOR_OF_THE_STATE))
        await betweenTheEffects()
        await beforeEffectWithProof(startedBy)
        outside.push('call')
        seenByTheCallback = (req as UiAuthedRequest).adminAuth
        res.sendStatus(204)
      })
    )
    fixture.get(
      '/callback/service',
      adminRoute('outside', async (_req, res) => {
        const is = await withEffectCheckOf(startedBy, (...check) => service('fixture', ...check))
        res.json({ is })
      })
    )
    fixture.get(
      '/callback/careless',
      adminRoute('outside', async (_req, res) => {
        res.sendStatus(204)
      })
    )
    fixture.use(clerumErrorHandler)
    return fixture
  }

  /** Sends now: supertest waits for the first `then`. */
  const send = (
    target: Express,
    method: 'post' | 'put',
    path: string,
    { token }: { token: string },
    body: object = {}
  ) =>
    request(target)
      [method](path)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .send(body)
      .then(answer => answer)
  const post = (path: string, who: { token: string }, body?: object) =>
    send(app, 'post', path, who, body)
  const careless = (effect: AdminEffect, who: { token: string }, checks: string[], status = 200) =>
    post(`/admin/careless/${effect}/somebody`, who, { checks, status })

  const createBudget = (who: { token: string }) =>
    send(real, 'post', '/api/v1/admin/budgets', who, BUDGET)
  const setVariables = (who: { token: string }) =>
    send(real, 'put', '/api/v1/admin/hosts/trader/env', who, VARIABLES)
  const budgets = async () => (await owner.query('SELECT 1 FROM token_budgets')).rows.length

  const refused = (status: number, error: string) =>
    expect.objectContaining({ status, body: expect.objectContaining({ error }) })
  const STALE = refused(401, 'admin_proof_stale')

  /** A second session inside a transaction; afterEach ends what a test leaves open. */
  async function session(statement: string, values: unknown[]) {
    const client = await owner.connect()
    sessions.push(client)
    await client.query('BEGIN')
    await client.query(statement, values)
    const result = await client.query('SELECT pg_backend_pid() AS pid')
    const { pid } = result.rows[0] as { pid: number }
    return {
      commit: () => client.query('COMMIT'),
      /** Until another session waits for a lock of this one. */
      async blocks() {
        for (let attempt = 0; attempt < 300; attempt += 1) {
          const waiting = await owner.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))`,
            [pid]
          )
          if (waiting.rows.length > 0) return
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        throw new Error('nobody waits for this session')
      },
    }
  }

  // ── A demotion after the guard ────────────────────────────────────────────

  it.each([
    ['database', { rows: 1, calls: 0 }],
    ['outside', { rows: 0, calls: 1 }],
    ['both', { rows: 1, calls: 1 }],
  ])('a demotion after the guard stops a write that declares %s', async (effect, usual) => {
    const admin = await administrator()
    expect((await post(`/admin/${effect}`, admin)).status).toBe(204)
    expect({ rows: await rowsOf(admin), calls: outside.length }).toEqual(usual)

    let reached = false
    afterTheGuard = async () => {
      reached = true
      await demote(admin)
    }
    expect(await post(`/admin/${effect}`, admin)).toEqual(STALE)
    expect(reached).toBe(true)
    expect({ rows: await rowsOf(admin), calls: outside.length }).toEqual(usual)
  })

  it('a demotion between the write to the database and the call outside stops the call', async () => {
    const admin = await administrator()
    betweenTheEffects = () => demote(admin)
    expect(await post('/admin/both', admin)).toEqual(STALE)
    expect(await rowsOf(admin)).toBe(1)
    expect(outside).toEqual([])
  })

  it('a check inside of an open transaction needs no second connection', async () => {
    const admin = await administrator()
    const usual = serving
    serving = servingPool({ max: 1, connectionTimeoutMillis: 1_000 })
    try {
      expect((await post('/admin/carrier', admin)).status).toBe(204)
      afterTheGuard = () => demote(admin)
      expect(await post('/admin/carrier', admin)).toEqual(STALE)
    } finally {
      await endPoolAndWaitForClients(serving)
      serving = usual
    }
    // The refusal has taken the row of the second request back.
    expect(await rowsOf(admin)).toBe(1)
    expect(outside).toEqual(['call'])
  })

  it('an authority that can no longer be verified stops both kinds of effect', async () => {
    const admin = await administrator()
    afterTheGuard = async () => {
      await owner.query('DELETE FROM identity_authority')
    }
    expect(await post('/admin/outside', admin)).toEqual(refused(503, 'authority_unverifiable'))
    await record('canonical')
    expect(await post('/admin/database', admin)).toEqual(refused(503, 'authority_unverifiable'))
    expect(outside).toEqual([])
    expect(await rowsOf(admin)).toBe(0)
  })

  it('a route that finds its session itself is checked as well', async () => {
    const admin = await administrator()
    expect((await post('/workflow', admin)).status).toBe(204)
    expect(outside).toEqual(['call'])

    const errors = await errorsOfTheRun(async () => {
      expect((await post('/workflow', admin, { careless: true })).status).toBe(204)
    })
    expect(errors).toEqual([
      'POST /workflow declares outside and answered 204 without its check: outside',
    ])

    afterTheGuard = () => demote(admin)
    expect(await post('/workflow', admin)).toEqual(STALE)
    expect(outside).toEqual(['call'])
  })

  // ── The mark ──────────────────────────────────────────────────────────────

  it.each<[AdminEffect, string[], string | null]>([
    ['database', ['database'], null],
    ['database', [], 'database'],
    ['database', ['outside'], 'database'],
    ['outside', ['outside'], null],
    ['outside', [], 'outside'],
    ['outside', ['database'], 'outside'],
    ['both', ['database', 'outside'], null],
    ['both', ['database'], 'outside'],
    ['both', ['outside'], 'database'],
    ['both', [], 'database, outside'],
    ['read', [], null],
  ])('a route that declares %s and checks %j lacks: %s', async (effect, checks, missing) => {
    const admin = await administrator()
    const errors = await errorsOfTheRun(async () => {
      expect((await careless(effect, admin, checks)).status).toBe(200)
    })
    expect(errors).toEqual(
      missing === null
        ? []
        : [
            `POST /admin/careless/${effect}/:name declares ${effect} and answered 200 without its check: ${missing}`,
          ]
    )
  })

  it.each([
    [201, 1],
    [299, 1],
    [302, 0],
    [404, 0],
    [500, 0],
  ])('an answer of %i without the check is reported %i times', async (status, reports) => {
    const admin = await administrator()
    const errors = await errorsOfTheRun(async () => {
      expect((await careless('database', admin, [], status)).status).toBe(status)
    })
    expect(errors).toHaveLength(reports)
  })

  it('a check inside of an open write stops a test run, and nothing else', async () => {
    const admin = await administrator()
    expect(
      await errorsOfTheRun(async () => {
        expect((await post('/admin/nested', admin)).status).toBe(204)
      })
    ).toEqual([
      'beforeAdminEffect inside of writeAsAdmin: a call to something outside would hold its locks',
    ])

    vi.stubEnv('NODE_ENV', 'production')
    const log = capturePinoOutput()
    try {
      expect(
        await errorsOfTheRun(async () => {
          expect((await post('/admin/nested', admin)).status).toBe(204)
        })
      ).toEqual([])
    } finally {
      log.restore()
    }
    expect(log.records()).toEqual([])
  })

  it('a check that refuses leaves no mark', async () => {
    const admin = await administrator()
    afterTheGuard = () => demote(admin)
    const errors = await errorsOfTheRun(async () => {
      expect((await post('/admin/stubborn', admin)).status).toBe(204)
    })
    expect(errors).toEqual([
      'POST /admin/stubborn declares both and answered 204 without its check: database, outside',
    ])
    expect(await rowsOf(admin)).toBe(0)
    expect(outside).toEqual([])
  })

  /** What an operator sees of clerum_admin_write_unchecked_total. */
  async function countedAsUnchecked(effect: AdminEffect): Promise<number> {
    const metric = registry.getSingleMetric('clerum_admin_write_unchecked_total')
    const values = (await metric?.get())?.values ?? []
    return values.find(({ labels }) => labels.effect === effect)?.value ?? 0
  }

  it('in production a missing check is one line in the log, one count and no other answer', async () => {
    const admin = await administrator()
    const counted = await countedAsUnchecked('both')
    vi.stubEnv('NODE_ENV', 'production')
    const log = capturePinoOutput()
    let errors: string[]
    try {
      errors = await errorsOfTheRun(async () => {
        const answer = await careless('both', admin, ['database'], 201)
        expect(answer.status).toBe(201)
        expect(answer.body).toEqual({ answered: true })
      })
    } finally {
      log.restore()
    }
    expect(errors).toEqual([])
    expect(log.records()).toEqual([
      expect.objectContaining({
        level: 50,
        event: 'admin_write_unchecked',
        route: 'POST /admin/careless/both/:name',
        effect: 'both',
        missing: ['outside'],
      }),
    ])
    expect(await countedAsUnchecked('both')).toBe(counted + 1)
  })

  // ── A write beside the transaction ────────────────────────────────────────

  const ROW = 'INSERT INTO fixture_writes (actor) VALUES ($1)'
  const beside = (who: { token: string }, way: string, statement = ROW) =>
    errorsOfTheRun(async () => {
      expect((await post(`/admin/beside/${way}`, who, { statement })).status).toBe(204)
    })

  it.each(['pool', 'transaction', 'savepoint'])(
    'a write beside the open transaction fails the run: %s',
    async way => {
      expect(await beside(await administrator(), way)).toEqual([
        `POST /admin/beside/:way writes outside of the transaction of its administrator: ${ROW}`,
      ])
    }
  )

  it('a write inside of the transaction passes, and so does a read beside it', async () => {
    const admin = await administrator()
    expect(await beside(admin, 'inside')).toEqual([])
    expect(await beside(admin, 'pool', 'SELECT 1 FROM fixture_writes WHERE actor = $1')).toEqual([])
    expect(await rowsOf(admin)).toBe(1)
  })

  it.each([
    ['inside', 2],
    ['undone', 1],
  ])('a write after the transaction passes: %s', async (way, rows) => {
    const admin = await administrator()
    // The pool gives out the same connection again, so that one is kept busy.
    afterTheGuard = () =>
      withTransaction(async () => {
        await write(corePool, admin.id)
      })
    expect(await beside(admin, way)).toEqual([])
    expect(await rowsOf(admin)).toBe(rows)
  })

  // They keep nobody an administrator, so nothing is lost beside them.
  it.each([
    ['only asks', '/admin/carrier', 2],
    ['only locks', '/admin/locks', 1],
  ])('a write beside a transaction that %s passes', async (_what, path, rows) => {
    const admin = await administrator()
    betweenTheEffects = async () => {
      await write(corePool, admin.id)
    }
    const errors = await errorsOfTheRun(async () => {
      expect((await post(path, admin)).status).toBe(204)
    })
    expect(errors).toEqual([])
    expect(await rowsOf(admin)).toBe(rows)
  })

  it('a write of another request at the same time passes', async () => {
    const [slow, other] = [await administrator(), await administrator()]
    const slowIsWriting = gate()
    const otherIsDone = gate()
    betweenTheEffects = async () => {
      slowIsWriting.open()
      await otherIsDone.opened
    }
    const errors = await errorsOfTheRun(async () => {
      const waiting = post('/admin/beside/slow', slow, { statement: ROW })
      await slowIsWriting.opened
      expect((await post('/admin/locks', other)).status).toBe(204)
      otherIsDone.open()
      expect((await waiting).status).toBe(204)
    })
    expect(errors).toEqual([])
    expect(await rowsOf(slow)).toBe(1)
  })

  it('an old account has no such transaction and writes as before', async () => {
    const admin = await legacyAdministrator()
    expect(await beside(admin, 'pool')).toEqual([])
    expect(await rowsOf(admin)).toBe(1)
  })

  it('in production a callback that forgets its check is logged and counted as well', async () => {
    const counted = await countedAsUnchecked('outside')
    vi.stubEnv('NODE_ENV', 'production')
    const log = capturePinoOutput()
    try {
      expect((await request(app).get('/callback/careless')).status).toBe(204)
    } finally {
      log.restore()
    }
    expect(log.records()).toEqual([
      expect.objectContaining({ event: 'admin_write_unchecked', route: 'GET /callback/careless' }),
    ])
    expect(await countedAsUnchecked('outside')).toBe(counted + 1)
  })

  it('two requests at the same time do not see the mark of each other', async () => {
    const [checked, unchecked] = [await administrator(), await administrator()]
    const uncheckedIsIn = gate()
    const checkedIsDone = gate()
    const waits = [
      async () => {
        uncheckedIsIn.open()
        await checkedIsDone.opened
      },
      async () => {},
    ]
    afterTheGuard = () => waits.shift()!()

    const errors = await errorsOfTheRun(async () => {
      const second = careless('both', unchecked, ['outside'])
      await uncheckedIsIn.opened
      expect((await careless('both', checked, ['database', 'outside'])).status).toBe(200)
      checkedIsDone.open()
      expect((await second).status).toBe(200)
    })
    expect(errors).toEqual([
      'POST /admin/careless/both/:name declares both and answered 200 without its check: database',
    ])
  })

  async function proofOf({ id }: { id: string }): Promise<CanonicalAdminProof> {
    const result = await owner.query(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [id]
    )
    const { generation } = result.rows[0] as { generation: string }
    const exp = Math.floor(Date.now() / 1000) + 60
    return { kind: 'canonical_admin', userId: id, generation, jti: randomUUID(), exp, iat: null }
  }

  it('a check outside of a request, as in a cron, passes without a route', async () => {
    const admin = await administrator()
    const proof = await proofOf(admin)
    await withProtectedAdmin(proof, { population: false, userIds: [] }, db => write(db, admin.id))
    expect(await rowsOf(admin)).toBe(1)
  })

  // ── Without the session of an administrator ───────────────────────────────

  it('a converted route without a guard answers 500, names itself and writes nothing', async () => {
    const unguarded = express()
    unguarded.use(express.json())
    unguarded.use(createAdminBudgetsRouter())
    unguarded.use(createAdminHostEnvRouter({ hostEnv: () => cluster.service } as never))
    unguarded.use(clerumErrorHandler)
    const before = await budgets()

    const log = capturePinoOutput()
    try {
      expect((await request(unguarded).post('/admin/budgets').send(BUDGET)).status).toBe(500)
      const answer = await request(unguarded).put('/admin/hosts/trader/env').send(VARIABLES)
      expect(answer.status).toBe(500)
    } finally {
      log.restore()
    }
    expect(await budgets()).toBe(before)
    expect(cluster.writes).toEqual([])
    expect(log.records()).toEqual([
      expect.objectContaining({
        level: 50,
        err: 'POST /admin/budgets found no session of an administrator to check',
      }),
      expect.objectContaining({
        level: 50,
        err: 'PUT /admin/hosts/:hostRef/env found no session of an administrator to check',
      }),
    ])
  })

  it('a callback checks the proof of its state, and nobody is signed in by it', async () => {
    const admin = await administrator()
    const rows = () => rowsOf({ id: ACTOR_OF_THE_STATE })
    const before = await rows()
    const callback = () => request(app).get('/callback')
    startedBy = await proofOf(admin)
    const errors = await errorsOfTheRun(async () => {
      expect((await callback()).status).toBe(204)
    })
    expect(errors).toEqual([])
    expect({ rows: await rows(), outside }).toEqual({ rows: before + 1, outside: ['call'] })
    expect(seenByTheCallback).toBeUndefined()

    betweenTheEffects = () => demote(admin)
    expect(await callback()).toEqual(STALE)
    expect({ rows: await rows(), outside }).toEqual({ rows: before + 2, outside: ['call'] })
    expect(await callback()).toEqual(STALE)
    expect({ rows: await rows(), outside }).toEqual({ rows: before + 2, outside: ['call'] })
  })

  it('a callback of a member is not checked, also where administrators are members', async () => {
    const before = await rowsOf({ id: ACTOR_OF_THE_STATE })
    const errors = await errorsOfTheRun(async () => {
      expect((await request(app).get('/callback')).status).toBe(204)
    })
    expect(errors).toEqual([])
    expect(asked).toEqual(['INSERT fixture_writes'])
    expect(await rowsOf({ id: ACTOR_OF_THE_STATE })).toBe(before + 1)
  })

  // The state can be older than the change to member accounts.
  it('a callback of an old account passes only while there are old accounts', async () => {
    const rows = () => rowsOf({ id: ACTOR_OF_THE_STATE })
    const before = await rows()
    const callback = () => request(app).get('/callback')
    startedBy = 'old_account'
    config.identityFloorDir = join(floors, 'absent')
    const errors = await errorsOfTheRun(async () => {
      expect((await callback()).status).toBe(204)
    })
    expect(errors).toEqual([])
    expect(asked).toEqual(['INSERT fixture_writes'])
    expect({ rows: await rows(), outside }).toEqual({ rows: before + 1, outside: ['call'] })

    betweenTheEffects = async () => {
      config.identityFloorDir = floors
    }
    expect(await callback()).toEqual(refused(503, 'legacy_accounts_closed'))
    expect({ rows: await rows(), outside }).toEqual({ rows: before + 2, outside: ['call'] })
    expect(await callback()).toEqual(refused(503, 'legacy_accounts_closed'))
    expect({ rows: await rows(), outside }).toEqual({ rows: before + 2, outside: ['call'] })
  })

  it('a callback of an old account is refused while the authority cannot be verified', async () => {
    const damaged = await mkdtemp(join(tmpdir(), 'admin-effect-damaged-'))
    try {
      await writeFile(join(damaged, 'identityAuthority'), '')
      config.identityFloorDir = damaged
      startedBy = 'old_account'
      const before = await rowsOf({ id: ACTOR_OF_THE_STATE })
      expect(await request(app).get('/callback')).toEqual(refused(503, 'authority_unverifiable'))
      expect(await rowsOf({ id: ACTOR_OF_THE_STATE })).toBe(before)
      expect(outside).toEqual([])
    } finally {
      await rm(damaged, { recursive: true, force: true })
    }
  })

  it('a callback that does not know who started writes nothing', async () => {
    const before = await rowsOf({ id: ACTOR_OF_THE_STATE })
    startedBy = undefined as never
    const log = capturePinoOutput()
    try {
      expect((await request(app).get('/callback')).status).toBe(500)
    } finally {
      log.restore()
    }
    expect(await rowsOf({ id: ACTOR_OF_THE_STATE })).toBe(before)
    expect(outside).toEqual([])
  })

  // ── A service that takes the check ────────────────────────────────────────

  const CHECKED = ['fixture', expect.any(Function)]
  const forgotten = async (name: string) => {
    argumentsOfTheService.push([name])
    return 'done'
  }
  /** The two ways to such a service: with a session, and with the proof of a state. */
  const WAYS = [
    ['a route', 'POST /admin/service', (who: { token: string }) => post('/admin/service', who)],
    ['a callback', 'GET /callback/service', () => request(app).get('/callback/service')],
  ] as const

  it.each(WAYS)('%s hands the check to its service', async (_what, _route, call) => {
    const admin = await administrator()
    startedBy = await proofOf(admin)
    const errors = await errorsOfTheRun(async () => {
      expect(await call(admin)).toMatchObject({ status: 200, body: { is: 'done' } })
    })
    expect(errors).toEqual([])
    expect({ argumentsOfTheService, outside }).toEqual({
      argumentsOfTheService: [CHECKED],
      outside: ['call'],
    })

    betweenTheEffects = () => demote(admin)
    expect(await call(admin)).toEqual(STALE)
    expect({ argumentsOfTheService, outside }).toEqual({
      argumentsOfTheService: [CHECKED, CHECKED],
      outside: ['call'],
    })
  })

  it.each(WAYS)('%s is reported when its service forgets the check', async (_what, route, call) => {
    const admin = await administrator()
    startedBy = await proofOf(admin)
    service = forgotten
    const errors = await errorsOfTheRun(async () => {
      expect((await call(admin)).status).toBe(200)
    })
    expect(errors).toEqual([
      `${route} declares outside and answered 200 without its check: outside`,
    ])
  })

  it('a service for a member of a callback gets no check', async () => {
    const errors = await errorsOfTheRun(async () => {
      expect((await request(app).get('/callback/service')).status).toBe(200)
    })
    expect(errors).toEqual([])
    expect(argumentsOfTheService).toEqual([['fixture']])
    expect(asked).toEqual([])
  })

  it.each(WAYS)('%s of an old account is checked before its service', async (_what, _r, call) => {
    const admin = await legacyAdministrator()
    startedBy = 'old_account'
    expect(await call(admin)).toMatchObject({ status: 200, body: { is: 'done' } })
    expect(argumentsOfTheService).toEqual([['fixture']])
  })

  it('a service is not called for an old account when there are none any more', async () => {
    startedBy = 'old_account'
    expect(await request(app).get('/callback/service')).toEqual(
      refused(503, 'legacy_accounts_closed')
    )
    expect(argumentsOfTheService).toEqual([])
  })

  // ── Legacy mode ───────────────────────────────────────────────────────────

  // What the guard asks for an old account.
  const LEGACY_GUARD = [
    'SELECT identity_authority',
    'SELECT control_admin_revoked_tokens',
    'SELECT control_admin_users',
  ]

  it('in legacy mode no check asks the database, but a forgotten one is noticed', async () => {
    const admin = await legacyAdministrator()
    const errors = await errorsOfTheRun(async () => {
      expect((await post('/admin/both', admin)).status).toBe(204)
      expect(asked).toEqual([...LEGACY_GUARD, 'INSERT fixture_writes'])
      expect(outside).toEqual(['call'])
    })
    expect(errors).toEqual([])
    expect(
      await errorsOfTheRun(async () => {
        expect((await careless('both', admin, ['database'])).status).toBe(200)
      })
    ).toEqual([
      'POST /admin/careless/both/:name declares both and answered 200 without its check: outside',
    ])
  })

  it('an old account is refused when the accounts are changed after the guard', async () => {
    const admin = await legacyAdministrator()
    let reached = 0
    afterTheGuard = async () => {
      reached += 1
      config.identityFloorDir = floors
    }
    for (const effect of ['database', 'outside']) {
      config.identityFloorDir = join(floors, 'absent')
      expect(await post(`/admin/${effect}`, admin)).toEqual(refused(503, 'legacy_accounts_closed'))
    }
    expect(reached).toBe(2)
    expect(await rowsOf(admin)).toBe(0)
    expect(outside).toEqual([])
  })

  it('in production a forgotten check of an old account is neither logged nor counted', async () => {
    const admin = await legacyAdministrator()
    const counted = await countedAsUnchecked('both')
    vi.stubEnv('NODE_ENV', 'production')
    const log = capturePinoOutput()
    try {
      expect((await careless('both', admin, [])).status).toBe(200)
    } finally {
      log.restore()
    }
    expect(log.records()).toEqual([])
    expect(await countedAsUnchecked('both')).toBe(counted)
  })

  // Recorded before the two routes were converted.
  it('in legacy mode the converted routes ask what they asked before', async () => {
    const admin = await legacyAdministrator()
    expect((await createBudget(admin)).status).toBe(201)
    expect(asked).toEqual([...LEGACY_GUARD, 'INSERT token_budgets'])

    asked = []
    expect((await setVariables(admin)).status).toBe(200)
    expect(asked).toEqual(LEGACY_GUARD)
    expect(cluster.writes).toEqual(['create ConfigMap', 'create Secret'])
  })

  // ── The two converted routes ──────────────────────────────────────────────

  it('a budget is not created when its administrator is demoted during the request', async () => {
    const admin = await administrator()
    const before = await budgets()
    expect((await createBudget(admin)).status).toBe(201)
    expect(await budgets()).toBe(before + 1)

    const demotion = await session(DEMOTE, [admin.id])
    const creation = createBudget(admin)
    await demotion.blocks()
    await demotion.commit()
    expect(await creation).toEqual(STALE)
    expect(await budgets()).toBe(before + 1)
  })

  it('a budget is refused as busy when a change of its administrator takes too long', async () => {
    const admin = await administrator()
    const before = await budgets()
    await session(DEMOTE, [admin.id])
    const answer = await createBudget(admin)
    expect(answer).toEqual(refused(503, 'identity_busy'))
    expect(answer.headers['retry-after']).toBe('2')
    expect(await budgets()).toBe(before)
  })

  it('variables of a Host are written by an administrator', async () => {
    const admin = await administrator()
    expect((await setVariables(admin)).status).toBe(200)
    expect((await setVariables(admin)).status).toBe(200)
    expect(cluster.writes).toEqual([
      'create ConfigMap',
      'create Secret',
      'create ConfigMap',
      'replace ConfigMap',
      'create Secret',
      'replace Secret',
    ])
  })

  it.each([
    ['before the first write', 'read ConfigMap', []],
    ['between two attempts', 'create ConfigMap', ['create ConfigMap']],
    ['between two objects', 'replace ConfigMap', ['create ConfigMap', 'replace ConfigMap']],
    [
      'between two attempts of the second object',
      'create Secret',
      ['create ConfigMap', 'replace ConfigMap', 'create Secret'],
    ],
  ])('a demotion %s stops the variables of a Host there', async (_when, during, writes) => {
    const admin = await administrator()
    expect((await setVariables(admin)).status).toBe(200)
    cluster.writes.length = 0

    cluster.during = async call => {
      if (call === during) await demote(admin)
    }
    expect(await setVariables(admin)).toEqual(STALE)
    expect(cluster.writes).toEqual(writes)
  })

  it('variables are still written without a check by work that has no administrator', async () => {
    const check: EffectCheck | undefined = undefined
    await cluster.service.putMany('trader', VARIABLES, check)
    expect(cluster.writes).toEqual(['create ConfigMap', 'create Secret'])
    expect(asked).toEqual([])
  })
})
