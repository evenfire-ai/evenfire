import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express, type Request } from 'express'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, pool as corePool, withTransaction } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { type UiAuthedRequest, requireAuthForControlUI } from '../src/middleware/controlUIAuth.js'
import { rootLogger } from '../src/observability/logger.js'
import { createAdminAuthRouter } from '../src/routes/admin/auth.js'
import { requireAdminWorkflowCaller } from '../src/routes/workflows/shared/auth.js'
import { authenticateAdminSession } from '../src/services/adminSessionAuth.js'
import {
  type CanonicalAdminProof,
  assertProtectedAdmin,
  checkAdminProof,
  withProtectedAdmin,
} from '../src/services/identity/adminProof.js'
import type { LockRequest } from '../src/services/identity/principalLocks.js'
import {
  signAdminToken,
  signCanonicalAdminToken,
  verifyAdminToken,
} from '../src/utils/auth/adminAuthToken.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { signUserSessionV2Token } from '../src/utils/auth/userSessionV2Token.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const POPULATION_LOCK_CLASS = 0x50523205
const PRINCIPAL_LOCK_CLASS = 0x50523206
const NO_LOCKS: LockRequest = { population: false, userIds: [] }

// A change of administration names both, because the trigger that advances the
// generation is not part of this schema yet.
const DEMOTE = `UPDATE users SET is_administrator = false,
  admin_authority_generation = admin_authority_generation + 1 WHERE id = $1`
const PROMOTE = `UPDATE users SET is_administrator = true,
  admin_authority_generation = admin_authority_generation + 1 WHERE id = $1`

// What a test leaves behind when it fails: afterEach opens every gate, so that
// no transaction waits for a test that is over.
let gates: (() => void)[] = []

/** A promise that the test fulfils. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  gates.push(open)
  return { open, opened }
}

describeRealPostgres('the proof of a canonical administrator on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let sessions: PoolClient[] = []
  let running: Promise<unknown>[] = []

  type PoolLimits = { max?: number; connectionTimeoutMillis?: number }
  const runtimePool = (limits: PoolLimits = {}, settings = '') =>
    new Pool({
      connectionString: databaseUrl,
      options: `-c role=control_api_runtime ${settings}`,
      ...limits,
    })

  /**
   * Most tests hold a lock and look around, which can take a slow machine longer
   * than the limits of lockPrincipals. Through this pool they get limits that are
   * longer than a test may run. The tests about the limits use runtimePool.
   */
  function patientPool(): Pool {
    const patient = runtimePool()
    patient.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, values: unknown, ...rest: unknown[]) => {
        const setsLimits = String(text).includes('set_config(name')
        return query(text, setsLimits ? [60_000, 60_000] : values, ...rest)
      }) as typeof client.query
    })
    return patient
  }
  let databaseUrl: string

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_proof')
    owner = database.pool
    databaseUrl = database.url.toString()
    await runInitDb(owner)
    await owner.query('CREATE TABLE fixture_writes (actor UUID NOT NULL)')
    await owner.query('GRANT SELECT, INSERT ON fixture_writes TO control_api_runtime')
    await owner.query(
      'CREATE TABLE fixture_references (user_id UUID NOT NULL REFERENCES users (id))'
    )

    serving = patientPool()
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)

    floors = await mkdtemp(join(tmpdir(), 'admin-proof-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
    await mkdir(join(floors, 'damaged'))
    await writeFile(join(floors, 'damaged', 'identityAuthority'), '')

    app = express()
    app.get('/guarded', requireAuthForControlUI, (req, res) => {
      res.json((req as UiAuthedRequest).adminAuth)
    })
    app.post('/write', requireAuthForControlUI, (req, res, next) => {
      withProtectedAdmin((req as UiAuthedRequest).adminAuth!.proof!, NO_LOCKS, db =>
        write(db, (req as UiAuthedRequest).adminAuth!.sub)
      ).then(() => res.sendStatus(204), next)
    })
    app.use(createAdminAuthRouter(new MockGateway() as never))
    app.use(clerumErrorHandler)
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

  beforeEach(canonicalMode)

  afterEach(async () => {
    for (const open of gates) open()
    gates = []
    for (const session of sessions) {
      await session.query('ROLLBACK')
      session.release()
    }
    sessions = []
    await Promise.all(running)
    running = []
  })

  // ── The deployment ────────────────────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function canonicalMode() {
    config.identityFloorDir = floors
    await record('canonical')
  }

  async function legacyMode() {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
  }

  /** `at` is an SQL expression; `$1` is the issue time of the proof. */
  const endSessionsBefore = (at: string, proof: CanonicalAdminProof) =>
    owner.query(`UPDATE identity_authority SET sessions_valid_after = ${at}`, [proof.iat])

  // ── The people ────────────────────────────────────────────────────────────

  async function person(isAdministrator: boolean): Promise<string> {
    const result = await owner.query(
      'INSERT INTO users (email, is_administrator) VALUES ($1, $2) RETURNING id',
      [`fixture-${randomUUID()}@example.test`, isAdministrator]
    )
    return (result.rows[0] as { id: string }).id
  }

  const personWithId = (id: string, isAdministrator: boolean) =>
    owner.query('INSERT INTO users (id, email, is_administrator) VALUES ($1, $2, $3)', [
      id,
      `fixture-${id}@example.test`,
      isAdministrator,
    ])

  async function signIn(userId: string) {
    const result = await owner.query(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [userId]
    )
    const token = signCanonicalAdminToken(
      userId,
      (result.rows[0] as { generation: string }).generation
    )
    return { userId, token, proof: verifyAdminToken(token)!.proof! }
  }

  const administrator = async () => signIn(await person(true))

  async function legacyAdministrator(id: string) {
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', 'active', 4)`,
      [id, `fixture-${id.slice(0, 8)}`]
    )
    return signAdminToken(id, 'admin', 4)
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  /** Who the workflow routes take the bearer of the token for. */
  const workflowCaller = (token: string) => {
    const authorization = `Bearer ${token}`
    return requireAdminWorkflowCaller(
      { headers: { authorization }, header: () => authorization } as unknown as Request,
      {} as never
    )
  }

  /** Sends now: supertest waits for the first `then`. */
  const send = (method: 'get' | 'post', path: string, token: string) => {
    const response = request(app)
      [method](path)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .then(answer => answer)
    running.push(response.catch(() => undefined))
    return response
  }
  const guarded = (token: string) => send('get', '/guarded', token)
  const logout = (token: string) => send('post', '/admin/auth/logout', token)

  const write = (db: Pick<DbClient, 'query'>, actor: string) =>
    db.query('INSERT INTO fixture_writes (actor) VALUES ($1)', [actor])

  async function writesOf(actor: string): Promise<number> {
    const result = await owner.query('SELECT 1 FROM fixture_writes WHERE actor = $1', [actor])
    return result.rows.length
  }

  /** What a demotion does with the locks: `actor` acts, and `userId` is changed. */
  const demote = (actor: { proof: CanonicalAdminProof }, userId: string) => {
    const demoted = withProtectedAdmin(
      actor.proof,
      { population: true, userIds: [userId] },
      async db => {
        await db.query(DEMOTE, [userId])
      }
    )
    running.push(demoted.catch(() => undefined))
    return demoted
  }

  /** What `during` asks of the database goes through `other`, which is closed after it. */
  async function through(other: Pool, during: () => Promise<void>) {
    const usual = serving
    serving = other
    try {
      await during()
    } finally {
      serving = usual
      await endPoolAndWaitForClients(other)
    }
  }

  const protectedWrite = (proof: CanonicalAdminProof, locks = NO_LOCKS) => {
    const written = withProtectedAdmin(proof, locks, db => write(db, proof.userId))
    running.push(written.catch(() => undefined))
    return written
  }

  /** A protected write that stops, once it has its locks, until the test lets it finish. */
  function startWrite(proof: CanonicalAdminProof, locks = NO_LOCKS) {
    const entered = gate()
    const finish = gate()
    const started = { entered: entered.opened, finish: finish.open, pid: 0, runs: false }
    const written = withProtectedAdmin(proof, locks, async db => {
      const result = await db.query('SELECT pg_backend_pid() AS pid')
      started.pid = (result.rows[0] as { pid: number }).pid
      started.runs = true
      entered.open()
      await finish.opened
      await write(db, proof.userId)
    })
    running.push(written.catch(() => undefined))
    return Object.assign(started, { written })
  }

  /** A protected write that stands still after its statement, with the usual limits. */
  function hangingWrite(proof: CanonicalAdminProof) {
    const wrote = gate()
    const wakeUp = gate()
    const written = withProtectedAdmin(proof, NO_LOCKS, async db => {
      await write(db, proof.userId)
      wrote.open()
      await wakeUp.opened
    })
    running.push(written.catch(() => undefined))
    return { wrote: Promise.race([wrote.opened, written]), wakeUp: wakeUp.open, written }
  }

  async function openWrite(proof: CanonicalAdminProof, locks = NO_LOCKS) {
    const started = startWrite(proof, locks)
    await Promise.race([started.entered, started.written])
    return started
  }

  // ── Locks ─────────────────────────────────────────────────────────────────

  /** A second session inside a transaction; afterEach ends what a test leaves open. */
  async function session(statement: string, values: unknown[] = []) {
    const client = await owner.connect()
    sessions.push(client)
    await client.query('BEGIN')
    await client.query(statement, values)
    const result = await client.query('SELECT pg_backend_pid() AS pid')
    return {
      pid: (result.rows[0] as { pid: number }).pid,
      query: (text: string, params: unknown[] = []) => client.query(text, params),
      commit: () => client.query('COMMIT'),
      rollback: () => client.query('ROLLBACK'),
    }
  }
  const holdUser = (userId: string) =>
    session('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])

  async function until<T>(what: string, look: () => Promise<T | undefined>): Promise<T> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const found = await look()
      if (found !== undefined) return found
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`never happened: ${what}`)
  }

  /** The backend that waits for a lock which the backend `pid` holds. */
  const waitingFor = (pid: number) =>
    until(`a session waits for ${pid}`, async () => {
      const result = await owner.query(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))`,
        [pid]
      )
      return (result.rows[0] as { pid: number } | undefined)?.pid
    })

  const everyoneWaits = (count: number) => everyoneWaitsOr(count, () => false)
  const everyoneWaitsOr = (count: number, instead: () => boolean) =>
    until(`${count} sessions wait for a lock`, async () => {
      if (instead()) return true
      const result = await owner.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      return result.rows.length === count ? true : undefined
    })

  /** The strongest lock on a user row that another session holds. */
  async function lockOn(userId: string): Promise<'none' | 'share' | 'no key update' | 'update'> {
    const heldIf = { UPDATE: 'none', SHARE: 'share', 'KEY SHARE': 'no key update' } as const
    for (const mode of ['UPDATE', 'SHARE', 'KEY SHARE'] as const) {
      try {
        await owner.query(`SELECT 1 FROM users WHERE id = $1 FOR ${mode} NOWAIT`, [userId])
        return heldIf[mode]
      } catch (error) {
        if ((error as { code?: string }).code !== '55P03') throw error
      }
    }
    return 'update'
  }

  /** The two-key advisory locks that a backend holds, in the order of their keys. */
  async function advisoryLocksOf(pid: number, lockClass: number) {
    const result = await owner.query(
      `SELECT CASE WHEN objid::bigint >= 2147483648 THEN objid::bigint - 4294967296
                   ELSE objid::bigint END::int AS key,
              mode = 'ExclusiveLock' AS exclusive
         FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 2 AND granted AND pid = $1
          AND classid = $2::bigint::oid
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        ORDER BY 1`,
      [pid, lockClass]
    )
    return result.rows as { key: number; exclusive: boolean }[]
  }
  const populationLocksOf = (pid: number) => advisoryLocksOf(pid, POPULATION_LOCK_CLASS)
  // Exclusive, or two changes of the administrators as a whole could overlap.
  const POPULATION_HELD = [{ key: 0, exclusive: true }]
  const principalLocksOf = (pid: number) => advisoryLocksOf(pid, PRINCIPAL_LOCK_CLASS)

  /** The users with the key of each, in the order of the keys. */
  async function byKey(userIds: string[]) {
    const result = await owner.query(
      'SELECT id, hashtext(id) AS key FROM unnest($1::text[]) AS id ORDER BY key',
      [userIds]
    )
    return result.rows as { id: string; key: number }[]
  }
  const holdKey = (key: number) =>
    session('SELECT pg_advisory_xact_lock($1, $2)', [PRINCIPAL_LOCK_CLASS, key])

  const stale = (condition: string, userId: string) =>
    expect.objectContaining({
      name: 'AdminProofStaleError',
      message: 'admin_proof_stale',
      condition,
      userId,
    })

  // ── The guard ─────────────────────────────────────────────────────────────

  it('a designated member administers with a canonical token', async () => {
    const admin = await administrator()
    const response = await guarded(admin.token)
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      sub: admin.userId,
      typ: 'user',
      role: 'admin',
      jti: admin.proof.jti,
      exp: admin.proof.exp,
      proof: admin.proof,
    })
    expect((await send('post', '/write', admin.token)).status).toBe(204)
    expect(await writesOf(admin.userId)).toBe(1)

    expect(await workflowCaller(admin.token)).toEqual({
      kind: 'admin-ui',
      userId: admin.userId,
      actor: {
        namespace: 'canonical_admin',
        id: admin.userId,
        generation: admin.proof.generation,
      },
      proof: admin.proof,
    })
  })

  it('the workflow caller of a legacy administrator says no kind', async () => {
    const admin = await administrator()
    const token = await legacyAdministrator(admin.userId)
    await legacyMode()
    // Strict, because a key without a value also counts.
    expect(await workflowCaller(token)).toStrictEqual({ kind: 'admin-ui', userId: admin.userId })
  })

  it("a legacy token is rejected in canonical mode even when its id equals a designated user's id", async () => {
    const admin = await administrator()
    const token = await legacyAdministrator(admin.userId)
    expect((await guarded(admin.token)).status).toBe(200)
    expect((await guarded(token)).status).toBe(401)

    await legacyMode()
    expect((await guarded(token)).status).toBe(200)
  })

  it('a canonical token is rejected in legacy mode', async () => {
    const admin = await administrator()
    const legacyToken = await legacyAdministrator(admin.userId)
    expect((await guarded(admin.token)).status).toBe(200)

    await legacyMode()
    expect((await guarded(admin.token)).status).toBe(401)
    expect(await checkAdminProof(serving, admin.proof)).toBe(false)
    await expect(protectedWrite(admin.proof)).rejects.toEqual(
      stale('authority_not_canonical', admin.userId)
    )
    expect(await writesOf(admin.userId)).toBe(0)

    const { exp, jti } = verifyAdminToken(legacyToken)!
    expect((await guarded(legacyToken)).body).toEqual({
      sub: admin.userId,
      typ: 'user',
      role: 'admin',
      jti,
      exp,
      sessionVersion: 4,
    })
  })

  it('a member token never satisfies the admin guard', async () => {
    const admin = await administrator()
    const now = Math.floor(Date.now() / 1000)
    const tokens = [
      signExternalSessionToken({
        userId: admin.userId,
        email: 'fixture@example.test',
        teamId: randomUUID(),
        role: 'admin',
        authGeneration: 1,
      } as Parameters<typeof signExternalSessionToken>[0]),
      signUserSessionV2Token({
        sub: admin.userId,
        sid: randomUUID(),
        jti: randomUUID(),
        sv: 1,
        auth_time: now,
        amr: ['pwd'],
      }),
    ]
    for (const token of tokens) {
      expect((await guarded(token)).status).toBe(401)
      await legacyMode()
      expect((await guarded(token)).status).toBe(401)
      await canonicalMode()
    }
    expect((await guarded(admin.token)).status).toBe(200)
  })

  // ── What ends a proof ─────────────────────────────────────────────────────

  it('a proof issued before demotion stays invalid after promotion', async () => {
    const info = vi.spyOn(rootLogger, 'info').mockClear()
    const admin = await administrator()
    expect((await guarded(admin.token)).status).toBe(200)

    await owner.query(DEMOTE, [admin.userId])
    expect((await guarded(admin.token)).status).toBe(401)
    await expect(protectedWrite(admin.proof)).rejects.toEqual(
      stale('not_administrator', admin.userId)
    )

    await owner.query(PROMOTE, [admin.userId])
    expect((await guarded(admin.token)).status).toBe(401)
    await expect(protectedWrite(admin.proof)).rejects.toEqual(
      stale('generation_changed', admin.userId)
    )
    expect(await writesOf(admin.userId)).toBe(0)
    // A new condition is logged at once.
    expect(info.mock.calls.map(([fields]) => fields)).toMatchObject([
      { condition: 'not_administrator' },
      { condition: 'generation_changed' },
    ])

    const again = await signIn(admin.userId)
    expect((await guarded(again.token)).status).toBe(200)
  })

  it('an open stream that asks again notices the demotion', async () => {
    const admin = await administrator()
    expect(await authenticateAdminSession(admin.token)).toMatchObject({ sub: admin.userId })
    await owner.query(DEMOTE, [admin.userId])
    expect(await authenticateAdminSession(admin.token)).toBeNull()
  })

  it.each<[string, string, (admin: { userId: string; proof: CanonicalAdminProof }) => unknown]>([
    [
      'a member who is not designated, at the same generation',
      'not_administrator',
      ({ userId }) =>
        owner.query('UPDATE users SET is_administrator = false WHERE id = $1', [userId]),
    ],
    ['a member who is retired', 'user_not_active', ({ userId }) => retire(userId)],
    [
      'an account that is gone',
      'user_missing',
      ({ userId }) => owner.query('DELETE FROM users WHERE id = $1', [userId]),
    ],
    [
      'a token that was signed out',
      'signed_out',
      ({ proof }) =>
        owner.query(
          `INSERT INTO control_admin_revoked_tokens (jti, expires_at) VALUES ($1, now() + interval '1 day')`,
          [proof.jti]
        ),
    ],
  ])('%s has no proof', async (_name, condition, change) => {
    const info = vi.spyOn(rootLogger, 'info').mockClear()
    const admin = await administrator()
    expect((await guarded(admin.token)).status).toBe(200)
    expect(await checkAdminProof(serving, admin.proof)).toBe(true)
    expect(info).not.toHaveBeenCalled()

    await change(admin)
    const response = await guarded(admin.token)
    expect(response.status).toBe(401)
    expect(response.body).toEqual({ error: 'Unauthorized' })
    expect(await checkAdminProof(serving, admin.proof)).toBe(false)
    // One line for both refusals, without the token or its id.
    expect(info.mock.calls.map(([fields]) => fields)).toEqual([
      { event: 'admin_proof_refused', condition, userId: admin.userId, suppressed: 0 },
    ])
    await expect(protectedWrite(admin.proof)).rejects.toEqual(stale(condition, admin.userId))
    expect(await writesOf(admin.userId)).toBe(0)
  })

  async function retire(userId: string) {
    const operation = await owner.query(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_canonical_admin_user_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason)
       VALUES ('canonical_admin', $1, $1, repeat('a', 64), repeat('b', 64), 'fixture')
       RETURNING id`,
      [userId]
    )
    await owner.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              retired_by_type = 'canonical_admin', retired_by_canonical_admin_user_id = $1,
              retirement_operation_id = $2
        WHERE id = $1`,
      [userId, (operation.rows[0] as { id: string }).id]
    )
  }

  it('a proof is judged by the clock of the database', async () => {
    const admin = await administrator()
    const clock = await owner.query('SELECT extract(epoch FROM clock_timestamp())::float8 AS now')
    const { now } = clock.rows[0] as { now: number }
    expect(await checkAdminProof(serving, { ...admin.proof, exp: now + 60 })).toBe(true)
    const expired = { ...admin.proof, exp: now }
    expect(await checkAdminProof(serving, expired)).toBe(false)
    await expect(protectedWrite(expired)).rejects.toEqual(stale('expired', admin.userId))
  })

  it('a proof issued before sessions_valid_after is refused, one issued after it works', async () => {
    const admin = await administrator()
    const { proof } = admin
    await endSessionsBefore(`to_timestamp($1) + interval '1 hour'`, proof)
    expect((await guarded(admin.token)).status).toBe(401)
    await expect(protectedWrite(proof)).rejects.toEqual(stale('issued_before_cutoff', admin.userId))
    await endSessionsBefore(`to_timestamp($1) - interval '1 hour'`, proof)
    expect((await guarded(admin.token)).status).toBe(200)

    // An issue time has whole seconds. The token of the very second may be older.
    await endSessionsBefore('to_timestamp($1)', proof)
    expect(await checkAdminProof(serving, proof)).toBe(false)
    expect(await checkAdminProof(serving, { ...proof, iat: proof.iat! + 1 })).toBe(true)
    await endSessionsBefore(`to_timestamp($1) + interval '999999 microseconds'`, proof)
    expect(await checkAdminProof(serving, proof)).toBe(false)
    expect(await checkAdminProof(serving, { ...proof, iat: proof.iat! + 1 })).toBe(true)
    await endSessionsBefore(`to_timestamp($1) - interval '1 microsecond'`, proof)
    expect(await checkAdminProof(serving, proof)).toBe(true)
  })

  it('a token without an issue time is refused once sessions were ended', async () => {
    const admin = await administrator()
    const undated = { ...admin.proof, iat: null }
    expect(await checkAdminProof(serving, undated)).toBe(true)
    await endSessionsBefore(`to_timestamp($1) - interval '1 day'`, admin.proof)
    expect(await checkAdminProof(serving, undated)).toBe(false)
    expect(await checkAdminProof(serving, admin.proof)).toBe(true)
  })

  it.each(['generation', 'exp'] as const)('a proof without its %s is refused', async part => {
    const admin = await administrator()
    expect(await checkAdminProof(serving, admin.proof)).toBe(true)
    expect(await checkAdminProof(serving, { ...admin.proof, [part]: undefined })).toBe(false)
  })

  it('a deployment that cannot be verified refuses a proof with 503, not 401', async () => {
    const admin = await administrator()
    await owner.query('DELETE FROM identity_authority')
    const response = await guarded(admin.token)
    expect(response.status).toBe(503)
    expect(response.body).toMatchObject({ error: 'authority_unverifiable' })
    await expect(checkAdminProof(serving, admin.proof)).rejects.toMatchObject({
      code: 'authority_unverifiable',
    })
    await expect(protectedWrite(admin.proof)).rejects.toMatchObject({
      code: 'authority_unverifiable',
    })
    expect(await writesOf(admin.userId)).toBe(0)

    await record('canonical')
    expect((await guarded(admin.token)).status).toBe(200)
  })

  it('a record that stops being canonical between two reads of the guard ends the proof', async () => {
    const admin = await administrator()
    let reads = 0
    const between = {
      query: async (text: string, values?: unknown[]) => {
        const result = await serving.query(text, values)
        reads += 1
        if (reads === 1) await record('legacy')
        return result
      },
    }
    expect(await checkAdminProof(between, admin.proof)).toBe(false)
    expect(reads).toBe(2)
  })

  // The floor of this deployment has no identity keys, so a canonical record is
  // not to be trusted. Only the first read is compared with the floor.
  it('a record that becomes canonical between two reads of the guard makes no proof good', async () => {
    const admin = await administrator()
    await legacyMode()
    let reads = 0
    const between = {
      query: async (text: string, values?: unknown[]) => {
        const result = await serving.query(text, values)
        reads += 1
        if (reads === 1) await record('canonical')
        return result
      },
    }
    expect(await checkAdminProof(between, admin.proof)).toBe(false)
    await expect(checkAdminProof(serving, admin.proof)).rejects.toMatchObject({
      code: 'authority_unverifiable',
    })
  })

  // ── Sign-out ──────────────────────────────────────────────────────────────

  it('a sign-out ends the token and no other one', async () => {
    const admin = await administrator()
    const other = await signIn(admin.userId)
    const response = await logout(admin.token)
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true })
    expect(String(response.headers['set-cookie'])).toContain(`${CONTROL_UI_ADMIN_SESSION_COOKIE}=;`)
    const revoked = await owner.query(
      `SELECT extract(epoch FROM expires_at)::float8 AS exp
         FROM control_admin_revoked_tokens WHERE jti = $1`,
      [admin.proof.jti]
    )
    expect(revoked.rows).toEqual([{ exp: admin.proof.exp }])
    expect((await guarded(admin.token)).status).toBe(401)
    expect((await logout(admin.token)).status).toBe(401)
    expect((await guarded(other.token)).status).toBe(200)
  })

  it.each(['unified', 'old'] as const)(
    'a sign-out that cannot be verified ends the session in the browser and says so: %s accounts',
    async accounts => {
      if (accounts === 'old') await legacyMode()
      const token =
        accounts === 'old' ? await legacyAdministrator(randomUUID()) : (await administrator()).token
      const cleared = `${CONTROL_UI_ADMIN_SESSION_COOKIE}=;`
      const { identityFloorDir } = config
      config.identityFloorDir = join(floors, 'damaged')
      const response = await logout(token)
      expect(response.status).toBe(503)
      expect(response.body).toEqual({
        error: 'authority_unverifiable',
        message: expect.stringMatching(/signed out in this browser.*not ended on the server/i),
        correlationId: expect.any(String),
      })
      expect(String(response.headers['set-cookie'])).toContain(cleared)

      // What the answer says is true: the session is good again afterwards. No other
      // request loses its cookie for this.
      const refused = await guarded(token)
      expect(refused.status).toBe(503)
      expect(refused.headers['set-cookie']).toBeUndefined()
      config.identityFloorDir = identityFloorDir
      expect((await guarded(token)).status).toBe(200)
      expect((await logout(token)).status).toBe(200)
      expect((await guarded(token)).status).toBe(401)
    }
  )

  it('logout between the guard and the write writes nothing', async () => {
    const admin = await administrator()
    // The same row, not committed: the sign-out has the lock of its person and
    // stops at the insert.
    const holder = await session(
      `INSERT INTO control_admin_revoked_tokens (jti, expires_at) VALUES ($1, now() + interval '1 day')`,
      [admin.proof.jti]
    )
    const signOut = logout(admin.token)
    const signOutPid = await waitingFor(holder.pid)
    expect(await lockOn(admin.userId)).toBe('no key update')

    // The guard lets this one through, because nothing is committed yet.
    const written = send('post', '/write', admin.token)
    await waitingFor(signOutPid)
    await holder.rollback()

    expect((await signOut).status).toBe(200)
    const response = await written
    expect(response.status).toBe(401)
    expect(response.body).toEqual({
      error: 'admin_proof_stale',
      correlationId: expect.any(String),
    })
    expect(await writesOf(admin.userId)).toBe(0)
  })

  it('logout during a write waits, then the next write is refused', async () => {
    const admin = await administrator()
    const open = await openWrite(admin.proof)
    const signOut = logout(admin.token)
    await waitingFor(open.pid)
    expect((await guarded(admin.token)).status).toBe(200)

    open.finish()
    await open.written
    expect((await signOut).status).toBe(200)
    await expect(protectedWrite(admin.proof)).rejects.toEqual(stale('signed_out', admin.userId))
    expect((await send('post', '/write', admin.token)).status).toBe(401)
    expect(await writesOf(admin.userId)).toBe(1)
  })

  // A shared row lock joins the shared ones that are held, also when an
  // exclusive one waits. With the row lock alone, this administrator could put
  // off the change for as long as one of their writes overlaps the next.
  type SignedIn = Awaited<ReturnType<typeof signIn>>
  it.each<[string, string, (admin: SignedIn, other: SignedIn) => Promise<unknown>]>([
    ['demotion', 'not_administrator', (admin, other) => demote(other, admin.userId)],
    ['sign-out', 'signed_out', async admin => expect((await logout(admin.token)).status).toBe(200)],
  ])(
    'an administrator who writes without a pause cannot put off their %s',
    async (_name, condition, begin) => {
      const [admin, other] = [await administrator(), await administrator()]
      const first = await openWrite(admin.proof)
      const second = await openWrite(admin.proof)
      const change = begin(admin, other)
      const changePid = await waitingFor(first.pid)

      // Each of these begins while an earlier write is still open.
      const third = startWrite(admin.proof)
      await everyoneWaitsOr(2, () => third.runs)
      expect(third.runs).toBe(false)
      const fourth = startWrite(admin.proof)
      await everyoneWaitsOr(3, () => fourth.runs)
      expect(fourth.runs).toBe(false)

      first.finish()
      await first.written
      expect(await waitingFor(second.pid)).toBe(changePid)
      second.finish()
      await second.written

      await change
      for (const late of [third, fourth]) {
        await expect(late.written).rejects.toEqual(stale(condition, admin.userId))
      }
      expect(await writesOf(admin.userId)).toBe(2)
    }
  )

  // Each insert of a row that refers to a user locks that user `FOR KEY SHARE`.
  it('a demotion does not wait for transactions that add a reference to the user', async () => {
    const [admin, other] = [await administrator(), await administrator()]
    const refer = () =>
      session('INSERT INTO fixture_references (user_id) VALUES ($1)', [admin.userId])
    const references = [await refer(), await refer()]
    let demoted = false
    const demotion = demote(other, admin.userId).then(() => {
      demoted = true
    })
    await everyoneWaitsOr(1, () => demoted)
    expect(demoted).toBe(true)
    await demotion
    for (const reference of references) await reference.commit()
    expect((await guarded(admin.token)).status).toBe(401)
  })

  it('a sign-out is recorded also when a demotion comes first', async () => {
    const admin = await administrator()
    const demotion = await session(DEMOTE, [admin.userId])
    const signOut = logout(admin.token)
    await waitingFor(demotion.pid)
    await demotion.commit()
    expect((await signOut).status).toBe(200)
    const revoked = await owner.query('SELECT 1 FROM control_admin_revoked_tokens WHERE jti = $1', [
      admin.proof.jti,
    ])
    expect(revoked.rows).toHaveLength(1)
  })

  it('a legacy sign-out waits for no member account', async () => {
    const admin = await administrator()
    const token = await legacyAdministrator(admin.userId)
    await legacyMode()
    await holdUser(admin.userId)
    await holdKey((await byKey([admin.userId]))[0]!.key)
    await session('SELECT pg_advisory_xact_lock($1, 0)', [POPULATION_LOCK_CLASS])
    expect((await logout(token)).status).toBe(200)
    expect((await guarded(token)).status).toBe(401)
  })

  // ── Changes while a write waits ───────────────────────────────────────────

  it.each<[string, string, string]>([
    ['a demotion', 'not_administrator', DEMOTE],
    [
      'a change of the generation alone',
      'generation_changed',
      'UPDATE users SET admin_authority_generation = admin_authority_generation + 1 WHERE id = $1',
    ],
  ])('%s between the guard and the write writes nothing', async (_name, condition, change) => {
    const admin = await administrator()
    const demotion = await session(change, [admin.userId])
    const written = send('post', '/write', admin.token)
    const direct = protectedWrite(admin.proof)
    await everyoneWaits(2)
    await demotion.commit()
    expect((await written).body).toMatchObject({ error: 'admin_proof_stale' })
    await expect(direct).rejects.toEqual(stale(condition, admin.userId))
    expect(await writesOf(admin.userId)).toBe(0)
  })

  it('a demotion waits for a write in progress', async () => {
    const admin = await administrator()
    const open = await openWrite(admin.proof)
    const demotion = owner.query(DEMOTE, [admin.userId])
    running.push(demotion)
    await waitingFor(open.pid)
    open.finish()
    await open.written
    await demotion
    expect(await writesOf(admin.userId)).toBe(1)
    await expect(protectedWrite(admin.proof)).rejects.toEqual(
      stale('not_administrator', admin.userId)
    )
  })

  it('the command that ends all sessions waits for a write in progress', async () => {
    const admin = await administrator()
    const open = await openWrite(admin.proof)
    const command = session('LOCK TABLE identity_authority IN ACCESS EXCLUSIVE MODE')
    await waitingFor(open.pid)
    open.finish()
    await open.written

    const { query, commit } = await command
    await query('UPDATE identity_authority SET sessions_valid_after = to_timestamp($1)', [
      admin.proof.iat,
    ])
    await commit()
    await expect(protectedWrite(admin.proof)).rejects.toEqual(
      stale('issued_before_cutoff', admin.userId)
    )
    expect(await writesOf(admin.userId)).toBe(1)
  })

  it('a proof that expires while waiting for a lock is refused', async () => {
    const admin = await administrator()
    const proof = { ...admin.proof }
    const holder = await holdUser(admin.userId)
    const written = protectedWrite(proof)
    await waitingFor(holder.pid)
    expect(await checkAdminProof(serving, proof)).toBe(true)

    // The end of the proof is set while the write waits, so no machine is too slow
    // for it. By the clock of the database it lies after the start of the
    // transaction and before the lock is free.
    const clock = await owner.query('SELECT extract(epoch FROM clock_timestamp())::float8 AS now')
    proof.exp = (clock.rows[0] as { now: number }).now
    await holder.commit()
    await expect(written).rejects.toEqual(stale('expired', admin.userId))
    expect(await writesOf(admin.userId)).toBe(0)
  })

  it('sessions that end while a write waits end that write', async () => {
    const admin = await administrator()
    const holder = await holdUser(admin.userId)
    const written = protectedWrite(admin.proof)
    await waitingFor(holder.pid)
    await endSessionsBefore('to_timestamp($1)', admin.proof)
    await holder.commit()
    await expect(written).rejects.toEqual(stale('issued_before_cutoff', admin.userId))
    expect(await writesOf(admin.userId)).toBe(0)
  })

  it('a record that is lost while a write waits closes that write', async () => {
    const admin = await administrator()
    const holder = await holdUser(admin.userId)
    const written = protectedWrite(admin.proof)
    await waitingFor(holder.pid)
    await owner.query('DELETE FROM identity_authority')
    await holder.commit()
    await expect(written).rejects.toMatchObject({ code: 'authority_unverifiable' })
    expect(await writesOf(admin.userId)).toBe(0)
  })

  // ── The order of the locks ────────────────────────────────────────────────

  /**
   * People in the order of their ids, administrators where asked. The order of
   * their keys is the opposite one and the last key is negative, so that a wrong
   * order cannot be right by luck.
   */
  async function people(...administrators: boolean[]) {
    const found = await owner.query(
      `SELECT DISTINCT ON (id_place) id
         FROM (
           SELECT id,
                  width_bucket(('x' || left(id, 8))::bit(32)::bigint::float8,
                               0, 4294967296, $1::int) AS id_place,
                  width_bucket(hashtext(id)::float8, -2147483648, 2147483648, $1::int) AS key_place
             FROM (SELECT gen_random_uuid()::text AS id FROM generate_series(1, 1000)) AS made
         ) AS placed
        WHERE id_place + key_place = $1::int + 1
        ORDER BY id_place`,
      [administrators.length]
    )
    const ids = (found.rows as { id: string }[]).map(({ id }) => id)
    expect(ids).toHaveLength(administrators.length)
    for (const [index, id] of ids.entries()) await personWithId(id, administrators[index]!)
    const keys = await byKey(ids)
    expect(keys.map(({ id }) => id)).toEqual([...ids].reverse())
    expect(keys[0]!.key).toBeLessThan(0)
    return ids
  }

  it('locks are taken in the stated order', async () => {
    const [first, actor, last] = (await people(false, true, false)) as [string, string, string]
    const { proof } = await signIn(actor)
    const locks = () => Promise.all([first, actor, last].map(lockOn))
    const population = await session('SELECT pg_advisory_xact_lock($1, 0)', [POPULATION_LOCK_CLASS])

    const entered = gate()
    const finish = gate()
    const written = withProtectedAdmin(
      proof,
      { population: true, userIds: [last, first] },
      async db => {
        entered.open()
        await finish.opened
        await write(db, actor)
      }
    )
    running.push(written.catch(() => undefined))

    const pid = await waitingFor(population.pid)
    expect(await principalLocksOf(pid)).toEqual([])
    expect(await locks()).toEqual(['none', 'none', 'none'])

    // The keys come before any row, in their own order.
    const keys = await byKey([first, actor, last])
    const wanted = keys.map(({ id, key }) => ({ key, exclusive: id !== actor }))
    let before = population
    for (const [index, { key }] of keys.entries()) {
      const held = await holdKey(key)
      await before.commit()
      expect(await waitingFor(held.pid)).toBe(pid)
      expect(await populationLocksOf(pid)).toEqual(POPULATION_HELD)
      expect(await principalLocksOf(pid)).toEqual(wanted.slice(0, index))
      expect(await locks()).toEqual(['none', 'none', 'none'])
      before = held
    }

    let holder = await holdUser(first)
    await before.commit()
    expect(await waitingFor(holder.pid)).toBe(pid)
    expect(await principalLocksOf(pid)).toEqual(wanted)
    expect(await locks()).toEqual(['update', 'none', 'none'])

    let next = await holdUser(actor)
    await holder.commit()
    expect(await waitingFor(next.pid)).toBe(pid)
    expect(await locks()).toEqual(['no key update', 'update', 'none'])

    holder = next
    next = await holdUser(last)
    await holder.commit()
    expect(await waitingFor(next.pid)).toBe(pid)
    expect(await locks()).toEqual(['no key update', 'share', 'update'])

    await next.commit()
    await entered.opened
    expect(await locks()).toEqual(['no key update', 'share', 'no key update'])
    expect(await populationLocksOf(pid)).toEqual(POPULATION_HELD)

    finish.open()
    await written
    expect(await locks()).toEqual(['none', 'none', 'none'])
    expect(await populationLocksOf(pid)).toEqual([])
    expect(await principalLocksOf(pid)).toEqual([])
    expect(await writesOf(actor)).toBe(1)
  })

  // The key has 32 bits, so two users of a deployment can share one.
  it('two people whose ids have the same key do not deadlock', async () => {
    const found = await owner.query(
      `SELECT (array_agg(id ORDER BY id))[1:2] AS ids
         FROM (SELECT gen_random_uuid()::text AS id FROM generate_series(1, 400000)) AS made
        GROUP BY hashtext(id) HAVING count(*) > 1 LIMIT 1`
    )
    const ids = (found.rows[0] as { ids: [string, string] }).ids
    for (const id of ids) await personWithId(id, true)
    const [key, other] = await byKey(ids)
    expect(other!.key).toBe(key!.key)

    const held = await holdKey(key!.key)
    const writes: Promise<unknown>[] = []
    for (const [index, actor] of ids.entries()) {
      const { proof } = await signIn(actor)
      writes.push(protectedWrite(proof, { population: false, userIds: [ids[1 - index]!] }))
      await everyoneWaits(index + 1)
    }
    await held.commit()
    await Promise.all(writes)
    expect([await writesOf(ids[0]), await writesOf(ids[1])]).toEqual([1, 1])

    // One of the two acts and the other is changed: the key they share is taken
    // once, and exclusively.
    const { proof } = await signIn(ids[0])
    const open = await openWrite(proof, { population: false, userIds: [ids[1]] })
    expect(await principalLocksOf(open.pid)).toEqual([{ key: key!.key, exclusive: true }])
    open.finish()
    await open.written
  })

  it('a write that does not ask for the population lock neither takes nor awaits it', async () => {
    const admin = await administrator()
    await session('SELECT pg_advisory_xact_lock($1, 0)', [POPULATION_LOCK_CLASS])
    const open = await openWrite(admin.proof)
    expect(await populationLocksOf(open.pid)).toEqual([])
    expect((await principalLocksOf(open.pid)).map(({ exclusive }) => exclusive)).toEqual([false])
    expect(await lockOn(admin.userId)).toBe('share')
    open.finish()
    await open.written
  })

  // Each acts and is changed by the other, so each needs both keys. If either
  // took its own first, both could have one and wait for the other.
  it.each(['the lower key', 'the higher key'])(
    'two administrators who change each other do not deadlock when %s comes first',
    async which => {
      const [low, high] = await byKey(await people(true, true))
      const pair = which === 'the lower key' ? [low!, high!] : [high!, low!]
      const held = await holdKey(low!.key)
      const writes: Promise<unknown>[] = []
      for (const [index, actor] of pair.entries()) {
        const { proof } = await signIn(actor.id)
        const userIds = [pair[1 - index]!.id]
        writes.push(protectedWrite(proof, { population: false, userIds }))
        await everyoneWaits(index + 1)
      }
      // Both wait for the lower key, and neither of them has the higher one.
      const higher = await owner.query('SELECT pg_try_advisory_xact_lock($1, $2) AS free', [
        PRINCIPAL_LOCK_CLASS,
        high!.key,
      ])
      expect(higher.rows).toEqual([{ free: true }])
      await held.commit()
      await Promise.all(writes)
      expect([await writesOf(low!.id), await writesOf(high!.id)]).toEqual([1, 1])
    }
  )

  it('two requests that change the row of their own administrator do not deadlock', async () => {
    const admin = await administrator()
    const holder = await holdUser(admin.userId)
    const rename = async () => {
      await withProtectedAdmin(
        admin.proof,
        { population: false, userIds: [admin.userId] },
        async db => {
          expect(await lockOn(admin.userId)).toBe('no key update')
          await db.query('UPDATE users SET updated_at = now() WHERE id = $1', [admin.userId])
          await write(db, admin.userId)
        }
      )
    }
    const renames = [rename(), rename()]
    running.push(...renames.map(done => done.catch(() => undefined)))
    await everyoneWaits(2)
    await holder.commit()
    await Promise.all(renames)
    expect(await writesOf(admin.userId)).toBe(2)
  })

  // ── The transaction ───────────────────────────────────────────────────────

  async function limits(db: Pick<DbClient, 'query'>) {
    const result = await db.query(
      `SELECT setting FROM pg_settings
        WHERE name IN ('idle_in_transaction_session_timeout', 'lock_timeout') ORDER BY name`
    )
    return (result.rows as { setting: string }[]).map(({ setting }) => setting)
  }

  it('the other tests of this file have limits that no machine is too slow for', async () => {
    const admin = await administrator()
    expect(await withProtectedAdmin(admin.proof, NO_LOCKS, limits)).toEqual(['60000', '60000'])
  })

  it.each([
    ['sets both limits', '', ['4000', '5000']],
    [
      'lowers a limit that is higher',
      '-c idle_in_transaction_session_timeout=60s -c lock_timeout=60s',
      ['4000', '5000'],
    ],
    [
      'keeps a limit that is lower',
      '-c idle_in_transaction_session_timeout=2s -c lock_timeout=3s',
      ['2000', '3000'],
    ],
  ])('a protected write %s, for itself alone', async (_name, settings, expected) => {
    const admin = await administrator()
    await through(runtimePool({ max: 1 }, settings), async () => {
      const before = await limits(serving)
      expect(await withProtectedAdmin(admin.proof, NO_LOCKS, limits)).toEqual(expected)
      expect(await limits(serving)).toEqual(before)
    })
  })

  it.each<[string, (userId: string) => ReturnType<typeof session>]>([
    ['place in line', async userId => holdKey((await byKey([userId]))[0]!.key)],
    ['row', userId => holdUser(userId)],
    [
      'lock that only the write itself needs',
      () => session('LOCK TABLE fixture_writes IN ACCESS EXCLUSIVE MODE'),
    ],
  ])('a write that waits too long for a %s gets 503 and can be repeated', async (_name, hold) => {
    const admin = await administrator()
    await through(runtimePool({}, '-c lock_timeout=100ms'), async () => {
      const holder = await hold(admin.userId)
      const response = await send('post', '/write', admin.token)
      expect(response.status).toBe(503)
      expect(response.headers['retry-after']).toBe('2')
      expect(response.body).toEqual({ error: 'identity_busy', correlationId: expect.any(String) })
      await holder.commit()
      expect((await send('post', '/write', admin.token)).status).toBe(204)
    })
    expect(await writesOf(admin.userId)).toBe(1)
  })

  it.each<[string, (admin: SignedIn) => ReturnType<typeof session>]>([
    ['the row of its person', ({ userId }) => holdUser(userId)],
    [
      'the record of the same token',
      ({ proof }) =>
        session(
          `INSERT INTO control_admin_revoked_tokens (jti, expires_at) VALUES ($1, now() + interval '1 day')`,
          [proof.jti]
        ),
    ],
  ])('a sign-out that waits too long for %s can be repeated', async (_name, hold) => {
    const admin = await administrator()
    await through(runtimePool({}, '-c lock_timeout=100ms'), async () => {
      const holder = await hold(admin)
      const response = await logout(admin.token)
      expect(response.status).toBe(503)
      expect(response.body).toMatchObject({ error: 'identity_busy' })
      // Nobody is signed out yet.
      expect(response.headers['set-cookie']).toBeUndefined()
      expect((await guarded(admin.token)).status).toBe(200)
      await holder.rollback()
      expect((await logout(admin.token)).status).toBe(200)
      expect((await guarded(admin.token)).status).toBe(401)
    })
  })

  it('a statement of the write that is cancelled is no wait for a lock', async () => {
    const admin = await administrator()
    const cancelled = Object.assign(new Error('fixture'), { code: '57014' })
    await expect(
      withProtectedAdmin(admin.proof, NO_LOCKS, () => Promise.reject(cancelled))
    ).rejects.toBe(cancelled)
  })

  // What the driver says about a connection that PostgreSQL has ended.
  const CONNECTION_ENDED = 'Client has encountered a connection error and is not queryable'

  // The next two wait until the usual limit ends a write that hangs: 4 seconds.
  it('a demotion that waits for a write left idle succeeds at the first try', async () => {
    const [admin, other] = [await administrator(), await administrator()]
    const abandoned = runtimePool({ max: 1 })
    await through(runtimePool(), async () => {
      const demoting = serving
      serving = abandoned
      const hanging = hangingWrite(admin.proof)
      await hanging.wrote.finally(() => {
        serving = demoting
      })
      await demote(other, admin.userId)
      hanging.wakeUp()
      await expect(hanging.written).rejects.toThrow(CONNECTION_ENDED)
    })

    // Nothing of the write stays, and its broken connection is gone from the
    // pool, which opens a new one.
    expect(await writesOf(admin.userId)).toBe(0)
    expect(abandoned.totalCount).toBe(0)
    expect((await abandoned.query('SELECT 1 AS works')).rows).toEqual([{ works: 1 }])
    await endPoolAndWaitForClients(abandoned)
  })

  it('requests that wait for one person do not keep the connections from all others', async () => {
    const [admin, other] = [await administrator(), await administrator()]
    await through(runtimePool({ max: 10 }), async () => {
      const hanging = hangingWrite(admin.proof)
      await hanging.wrote
      let over = false
      const signOut = logout(admin.token).finally(() => {
        over = true
      })
      await everyoneWaitsOr(1, () => over)
      const writes = Array.from({ length: 10 }, () => protectedWrite(admin.proof))
      // The write that hangs, the sign-out and eight of the ten have all connections.
      await everyoneWaitsOr(9, () => over)

      expect((await guarded(other.token)).status).toBe(200)
      expect((await signOut).status).toBe(200)
      await Promise.allSettled(writes)
      hanging.wakeUp()
      await expect(hanging.written).rejects.toThrow(CONNECTION_ENDED)
    })
    expect(await writesOf(admin.userId)).toBe(0)
  })

  it('a write and a sign-out need one connection', async () => {
    const admin = await administrator()
    const usual = serving
    serving = runtimePool({ max: 1, connectionTimeoutMillis: 10_000 })
    try {
      await protectedWrite(admin.proof, { population: true, userIds: [admin.userId] })
      expect(await writesOf(admin.userId)).toBe(1)
      expect((await logout(admin.token)).status).toBe(200)
      expect((await guarded(admin.token)).status).toBe(401)
    } finally {
      await endPoolAndWaitForClients(serving)
      serving = usual
    }
  })

  it('a transaction whose reads do not see later commits is refused', async () => {
    const admin = await administrator()
    const inTransaction = (level: string) =>
      withTransaction(async db => {
        await db.query(`SET TRANSACTION ISOLATION LEVEL ${level}`)
        await assertProtectedAdmin(db, admin.proof, NO_LOCKS)
        await write(db, admin.userId)
      })
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      await expect(inTransaction(level)).rejects.toThrow('READ COMMITTED')
    }
    expect(await writesOf(admin.userId)).toBe(0)
    await inTransaction('READ COMMITTED')
    expect(await writesOf(admin.userId)).toBe(1)
  })
})
