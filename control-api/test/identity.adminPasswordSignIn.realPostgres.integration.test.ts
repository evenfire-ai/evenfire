import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import bcrypt from 'bcryptjs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createExternalAuthRouter } from '../src/routes/external/auth.js'
import { PASSWORD_ADMISSION_POLICY } from '../src/services/auth/passwordAdmissionState.js'
import {
  type PasswordWorkLease,
  acquirePasswordWork,
  releasePasswordWork,
} from '../src/services/auth/passwordWorkOwnership.js'
import {
  AmbiguousAddressError,
  findUserByBinding,
} from '../src/services/identity/accountBinding.js'
import { publishCanonicalConstraints } from '../src/services/identity/canonicalConstraints.js'
import { currentAuthority } from '../src/services/identity/currentAuthority.js'
import { signCanonicalAdminToken, verifyAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const PASSWORD = `fixture-${randomUUID()}`
const NEW_PASSWORD = `fixture-${randomUUID()}`
const WRONG = `fixture-${randomUUID()}`

const UNAUTHORIZED = { status: 401, body: { error: 'Unauthorized' } }
const INVALID_CREDENTIALS = { status: 401, body: { error: 'invalid_credentials' } }
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'

/** The statement with which the session of the administrator begins. */
const LOCK_OF_THE_SESSION = 'AND password_auth_generation = $4'
const AUTHORITY = 'FROM identity_authority'

type Person = { id: string; email: string }
type Answer = Pick<request.Response, 'status' | 'body'>

const answerOf = ({ status, body }: Answer) => ({ status, body: body as unknown })
const keyOf = (address: string) =>
  createHash('sha256').update(address.trim().toLowerCase()).digest('hex')
const uniqueAddress = (local = 'fixture') => `${local}-${randomUUID().slice(0, 8)}@example.test`
const cookieOf = (response: request.Response) =>
  String((response.headers['set-cookie'] as unknown as string[] | undefined)?.[0] ?? '').split(
    ';'
  )[0]!

describeRealPostgres('administrators sign in to Control UI with their member password', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  /** With the rules of unified accounts, and one with the old accounts. */
  let unified: { owner: Pool; serving: Pool }
  let old: { owner: Pool; serving: Pool }
  let now: { owner: Pool; serving: Pool }
  let floors: string
  let app: Express
  let members: Express
  let passwordHash: string
  let clients: PoolClient[] = []
  /** What the service has asked the database. */
  let asked: string[] = []
  /** Runs once, before or after the next statement with this text in a transaction. */
  let hook: { text: string; before?: () => unknown; after?: () => unknown } | undefined
  const configuredFloor = config.identityFloorDir

  beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 12)
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    unified = await database('admin_password_unified')
    old = await database('admin_password_old')
    await publishRules()

    for (const pool of [corePool, rateLimitPool]) {
      vi.spyOn(pool, 'connect').mockImplementation((() =>
        now.serving.connect()) as typeof corePool.connect)
      vi.spyOn(pool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
        now.serving.query(...args)) as typeof corePool.query)
    }

    floors = await mkdtemp(join(tmpdir(), 'admin-password-floor-'))
    await mkdir(join(floors, 'unified'))
    await writeFile(join(floors, 'unified', 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'unified', 'deploymentId'), DEPLOYMENT)
    await writeFile(join(floors, 'file'), 'a file, not a directory')

    app = createApp(new MockGateway() as never)
    members = express()
    members.use(express.json())
    members.use((req, _res, next) => {
      req.internalService = { name: 'external-rest-api' } as typeof req.internalService
      next()
    })
    members.use(createExternalAuthRouter(fakeChannelGateway({ channels: [] })))
    members.use(clerumErrorHandler)
  }, 180_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      config.identityFloorDir = configuredFloor
      for (const each of [unified, old]) if (each) await endPoolAndWaitForClients(each.serving)
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    now = unified
    await deployment('canonical')
    await budgetsStartOver()
    await workStartsOver()
    asked = []
    hook = undefined
  })

  afterEach(async () => {
    for (const client of clients) {
      await client.query('ROLLBACK')
      client.release()
    }
    clients = []
    // A check that ends without giving the work back is a defect. It is reported here,
    // because the next test starts without it.
    expect(await workOwned()).toBe(0)
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function database(prefix: string) {
    const { pool: owner, url } = await databases.create(prefix)
    await runInitDb(owner)
    const serving = new Pool({
      connectionString: url.toString(),
      options: '-c role=control_api_runtime',
    })
    serving.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
      client.query = (async (text: unknown, ...rest: unknown[]) => {
        asked.push(String(text))
        // Outside of a transaction the pool asks, and passes a callback.
        const inTransaction = typeof rest.at(-1) !== 'function'
        const due = inTransaction && hook && String(text).includes(hook.text) ? hook : undefined
        if (due) hook = undefined
        await due?.before?.()
        const result = await query(text, ...rest)
        await due?.after?.()
        return result
      }) as unknown as typeof client.query
    })
    return { owner, serving }
  }

  /** Puts the rules in force that a deployment with unified accounts has. */
  async function publishRules() {
    const client = await unified.owner.connect()
    try {
      await client.query('BEGIN')
      await client.query(`UPDATE control_admin_users SET status = 'disabled'`)
      await publishCanonicalConstraints(client)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  type Mode = 'legacy' | 'canonical' | 'setup_pending' | 'no record' | 'unreadable floor'
  async function deployment(mode: Mode) {
    config.identityFloorDir = {
      legacy: join(floors, 'absent'),
      canonical: join(floors, 'unified'),
      setup_pending: join(floors, 'unified'),
      'no record': join(floors, 'unified'),
      'unreadable floor': join(floors, 'file'),
    }[mode]
    await now.owner.query('DELETE FROM identity_authority')
    if (mode === 'no record') return
    await now.owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, $2, $3)`,
      mode === 'legacy'
        ? ['legacy', 'initialized', null]
        : ['canonical', mode === 'setup_pending' ? mode : 'initialized', DEPLOYMENT]
    )
  }

  /** So that no test waits for the pace of the checks, or for the limit of its address. */
  async function budgetsStartOver() {
    await now.owner.query('TRUNCATE password_verification_pace')
    await now.owner.query('DELETE FROM rate_limit_buckets')
  }

  /** While somebody owns the work of a password, every sign-in here is refused as busy. */
  const workStartsOver = () => now.owner.query('DELETE FROM password_verification_work')
  const workOwned = async () =>
    (await now.owner.query('SELECT 1 FROM password_verification_work')).rowCount

  async function person(
    is: {
      administrator?: boolean
      email?: string
      name?: string | null
      hash?: string | null
    } = {}
  ): Promise<Person> {
    const { administrator = true, email = uniqueAddress(), name = null, hash = passwordHash } = is
    const inserted = await now.owner.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, is_administrator)
       VALUES ($1, $2, $3, $4) RETURNING id::text AS id`,
      [email, name, hash, administrator]
    )
    return { id: inserted.rows[0]!.id, email }
  }

  /** Retires a user as the product does it: by somebody, with a recorded operation. */
  async function retire(id: string, db: Pick<PoolClient, 'query'> = now.owner) {
    const actor = (await person({ administrator: false })).id
    const operation = await now.owner.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason, request_id)
       VALUES ('platform_user', $1, $2, $3, repeat('b', 64), 'fixture', 'fixture')
       RETURNING id::text AS id`,
      [actor, id, keyOf(id)]
    )
    await db.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              retired_by_type = 'platform_user', retired_by_desktop_user_id = $2,
              retirement_operation_id = $3
        WHERE id = $1`,
      [id, actor, operation.rows[0]!.id]
    )
  }

  const stateOf = async (id: string) =>
    (
      await now.owner.query<{ hash: string | null; generation: string; version: string }>(
        `SELECT password_hash AS hash, admin_authority_generation::text AS generation,
                lifecycle_version::text AS version
           FROM users WHERE id = $1`,
        [id]
      )
    ).rows[0]!

  // ── What people send ──────────────────────────────────────────────────────

  /** Without a session. `paced` leaves the pace of the checks as it is. */
  async function signIn(body: object, { address = '192.0.2.10', paced = false } = {}) {
    if (!paced) await now.owner.query('TRUNCATE password_verification_pace')
    return request(app)
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', address)
      .set('X-Forwarded-Proto', 'https')
      .send(body)
  }

  /** The sign-in of Profile UI and Desktop. */
  async function memberSignIn(email: string, password = PASSWORD) {
    await now.owner.query('TRUNCATE password_verification_pace')
    return request(members)
      .post('/external/auth/password-login')
      .set('x-external-client-ip', '192.0.2.20')
      .send({ email, password })
  }

  const memberSession = async (token: string) =>
    (await request(members).post('/external/auth/verify').send({ token })).status

  type Method = 'get' | 'post' | 'patch'
  const as = (cookie: string, method: Method, path: string, body?: object) =>
    request(app)[method](`/api/v1${path}`).set('Cookie', cookie).send(body)

  async function signedIn(is: Parameters<typeof person>[0] = {}) {
    const who = await person(is)
    const response = await signIn({ email: who.email.trim(), password: PASSWORD })
    expect(answerOf(response)).toMatchObject({ status: 200 })
    return { ...who, cookie: cookieOf(response) }
  }

  /** As after the last sign-in that the limit for 15 minutes admits. */
  async function useUpSignIns({ email }: Person) {
    expect((await signIn({ email, password: PASSWORD })).status).toBe(200)
    const used = await now.owner.query(
      `UPDATE password_identifier_state SET successes = array_fill(successes[1], ARRAY[$2::int])
        WHERE identifier_key = $1`,
      [keyOf(email), PASSWORD_ADMISSION_POLICY.successesPerIdentifier]
    )
    expect(used.rowCount).toBe(1)
  }

  const isSignedIn = async (cookie: string) => (await as(cookie, 'get', '/admin/auth/me')).status

  /** Runs `work` and returns what the service has logged meanwhile. */
  async function logged<T>(work: () => Promise<T>) {
    const log = capturePinoOutput()
    try {
      const result = await work()
      return { result, records: log.records(), text: log.lines.join('\n') }
    } finally {
      log.restore()
    }
  }

  const refusalsIn = (records: Array<Record<string, unknown>>) =>
    records
      .filter(({ event }) => event === 'admin_password_sign_in_refused')
      .map(({ reason, userId }) => ({ reason, userId }))

  /** A session of the database that is rolled back after the test, if it still runs. */
  async function transaction() {
    const client = await now.owner.connect()
    clients.push(client)
    await client.query('BEGIN')
    return client
  }

  /** Resolves as soon as somebody waits for a lock in this database. */
  const lockAwaited = () =>
    vi.waitFor(async () => {
      const waiting = await now.owner.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      expect(waiting.rowCount).toBe(1)
    }, 10_000)

  // ── Signing in ────────────────────────────────────────────────────────────

  describe('the sign-in', () => {
    it('an administrator signs in to Control UI with email and their member password', async () => {
      const { id, email } = await person({ name: 'Fixture Name' })

      const { result, records, text } = await logged(() => signIn({ email, password: PASSWORD }))

      expect(answerOf(result)).toEqual({
        status: 200,
        body: { me: { id, username: email, email, name: 'Fixture Name', role: 'admin' } },
      })
      expect(result.headers['cache-control']).toBe('no-store')
      const [cookie] = result.headers['set-cookie'] as unknown as string[]
      expect(cookie).toMatch(
        new RegExp(
          `^${CONTROL_UI_ADMIN_SESSION_COOKIE}=[^;]+; Max-Age=${config.adminJwtTtlSeconds}; ` +
            'Path=/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$'
        )
      )
      const claims = verifyAdminToken(cookieOf(result).split('=')[1]!)
      expect(claims?.proof).toMatchObject({ userId: id, generation: '1' })
      expect(records.filter(({ event }) => event === 'admin_password_signed_in')).toMatchObject([
        { userId: id },
      ])
      expect(refusalsIn(records)).toEqual([])
      expect(text).not.toContain(email)
    })

    it('goes the whole way: who I am, a protected write, sign-out', async () => {
      const { id, email, cookie } = await signedIn({ name: 'Fixture Name' })
      const me = { id, username: email, email, name: 'Fixture Name', role: 'admin' }

      expect(answerOf(await as(cookie, 'get', '/admin/auth/me'))).toEqual({
        status: 200,
        body: {
          me,
          namespaces: { sandbox: config.sandboxNamespace, mcpServer: config.mcpServersNamespace },
        },
      })
      expect(answerOf(await as(cookie, 'get', '/admin/settings/me'))).toEqual({
        status: 200,
        body: { me: { ...me, pendingEmailChange: null } },
      })
      const team = await as(cookie, 'post', '/admin/teams', { name: `Team ${randomUUID()}` })
      expect(team.status).toBe(200)

      expect((await as(cookie, 'post', '/admin/auth/logout')).status).toBe(200)
      expect(answerOf(await as(cookie, 'get', '/admin/auth/me'))).toMatchObject(UNAUTHORIZED)
      expect((await as(cookie, 'get', '/admin/settings/me')).status).toBe(401)
    })

    it('takes the address from `username`, where the page of today sends it', async () => {
      const { id, email } = await person()
      const typed = `  ${email.toUpperCase()} `
      expect((await signIn({ username: typed, password: PASSWORD })).body).toMatchObject({
        me: { id },
      })
      const other = await person()
      expect(
        (await signIn({ email, username: other.email, password: PASSWORD })).body
      ).toMatchObject({ me: { id } })
    })

    it('changes nothing about teams and invitations', async () => {
      const { email } = await person()
      asked = []
      expect((await signIn({ email, password: PASSWORD })).status).toBe(200)
      expect(asked.length).toBeGreaterThan(10)
      expect(asked.filter(text => /team_members|invitations/.test(text))).toEqual([])
    })

    it.each([
      ['nothing', {}],
      ['no password', { email: 'fixture@example.test' }],
      ['no address', { password: PASSWORD }],
      ['an address that is no text', { email: { a: 1 }, password: PASSWORD }],
      ['a password that is too long', { email: 'fixture@example.test', password: 'x'.repeat(257) }],
    ])('answers 400 for %s, as the sign-in of the members does', async (_what, body) => {
      const expected = { status: 400, body: { error: 'invalid_request' } }
      expect(answerOf(await signIn(body))).toEqual(expected)
      expect(
        answerOf(await request(members).post('/external/auth/password-login').send(body))
      ).toEqual(expected)
    })
  })

  describe('whoever is refused', () => {
    /** One sign-in, with the work that it caused. */
    async function attempt(body: object) {
      await budgetsStartOver()
      asked = []
      const compare = vi.spyOn(bcrypt, 'compare')
      try {
        const { result, records, text } = await logged(() => signIn(body))
        return {
          answer: answerOf(result),
          headers: Object.keys(result.headers as object).sort(),
          cookie: cookieOf(result),
          compared: compare.mock.calls.map(([, hash]) => bcrypt.getRounds(hash)),
          statements: asked.filter(text => !/FROM pg_|TRUNCATE/.test(text)),
          refusals: refusalsIn(records),
          text,
        }
      } finally {
        compare.mockRestore()
      }
    }

    it('a username gets the same generic error and timing path as a wrong password', async () => {
      const { email } = await person()
      const wrong = await attempt({ email, password: WRONG })
      const unknown = await attempt({ email: uniqueAddress(), password: WRONG })
      expect(wrong.answer).toEqual(UNAUTHORIZED)
      expect(wrong.compared).toEqual([12])
      expect(wrong.statements.length).toBeGreaterThan(30)
      expect(unknown).toMatchObject({ answer: wrong.answer, headers: wrong.headers })
      expect(unknown.statements).toHaveLength(wrong.statements.length)

      const name = email.split('@')[0]!
      for (const typed of [
        name,
        'administrator',
        `${name}@localhost`,
        `two ${email}`,
        `${email}, ${email}`,
        `zero\0${email}`,
        `accent-\u00e9-${email}`,
      ]) {
        for (const field of ['email', 'username']) {
          const refused = await attempt({ [field]: typed, password: PASSWORD })
          expect(refused, typed).toEqual({
            ...unknown,
            refusals: [{ reason: 'unknown_account', userId: undefined }],
            text: expect.any(String),
          })
        }
      }
    })

    it.each<[string, string, (who: Person) => Promise<unknown>, string?]>([
      ['a wrong password', 'wrong_password', async () => {}, WRONG],
      [
        'no password yet',
        'no_usable_password',
        who => now.owner.query('UPDATE users SET password_hash = NULL WHERE id = $1', [who.id]),
      ],
      ['an account that is not active', 'account_not_active', who => retire(who.id)],
      [
        'no account',
        'unknown_account',
        who => now.owner.query('DELETE FROM users WHERE id = $1', [who.id]),
      ],
      ['too many sign-ins in 15 minutes', 'success_quota_used', useUpSignIns],
      [
        'a change while the password is compared',
        'changed_during_check',
        async who => {
          // The work is given back between the comparison and its result.
          hook = {
            text: 'DELETE FROM password_verification_work',
            after: () =>
              now.owner.query(
                'UPDATE users SET lifecycle_version = lifecycle_version + 1 WHERE id = $1',
                [who.id]
              ),
          }
        },
      ],
      [
        'a member without the flag gets the generic refusal',
        'not_an_administrator',
        who => now.owner.query(DEMOTE, [who.id]),
      ],
    ])('%s: only the log says so', async (_what, reason, prepare, password = PASSWORD) => {
      const who = await person()
      await prepare(who)
      const refused = await attempt({ email: who.email, password })
      expect(refused).toMatchObject({ answer: UNAUTHORIZED, cookie: '', compared: [12] })
      // Only somebody who knows the password is named.
      const userId = reason === 'not_an_administrator' ? who.id : undefined
      expect(refused.refusals).toEqual([{ reason, userId }])
      expect(refused.text).not.toContain(who.email)
      expect(refused.text).not.toContain(password)
    })

    it('a member without the flag still signs in to Profile UI', async () => {
      const { email } = await person({ administrator: false })
      expect(answerOf(await signIn({ email, password: PASSWORD }))).toEqual(UNAUTHORIZED)
      expect((await memberSignIn(email)).status).toBe(200)
    })

    it('a wrong password is counted once for both places', async () => {
      const atControlUi = (email: string, password: string) => signIn({ email, password })
      const places = { 'Control UI': atControlUi, 'Profile UI': memberSignIn }
      for (const [first, second] of [
        ['Control UI', 'Profile UI'],
        ['Profile UI', 'Control UI'],
      ] as const) {
        const { email } = await person({ email: uniqueAddress('Fixture') })
        await budgetsStartOver()
        for (let n = 0; n < 5; n += 1) {
          expect((await places[first](email, WRONG)).status, `${first} ${n}`).toBe(401)
        }
        await budgetsStartOver()
        for (const place of [second, first]) {
          const locked = await places[place](email, PASSWORD)
          expect(answerOf(locked), `${first}, then ${place}`).toEqual({
            status: 429,
            body: { error: 'rate_limited', retryAfterSeconds: expect.any(Number) },
          })
          expect(Number(locked.headers['retry-after'])).toBeGreaterThan(600)
          expect(cookieOf(locked)).toBe('')
        }
      }
    }, 60_000)

    it('the pace of all checks refuses with Retry-After, and no password is compared', async () => {
      const { email } = await person()
      expect((await signIn({ email, password: PASSWORD })).status).toBe(200)
      // The pace is that of this sign-in. It lasts longer here, for a slow machine.
      const longer = await now.owner.query(
        `UPDATE password_verification_pace SET next_permit = next_permit + interval '10 minutes'`
      )
      expect(longer.rowCount).toBe(1)
      const compare = vi.spyOn(bcrypt, 'compare')
      try {
        const refused = await signIn({ email, password: PASSWORD }, { paced: true })
        expect(answerOf(refused)).toEqual({
          status: 429,
          body: { error: 'rate_limited', retryAfterSeconds: expect.any(Number) },
        })
        expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0)
        expect(compare).not.toHaveBeenCalled()
      } finally {
        compare.mockRestore()
      }
    })

    it('the sixth attempt from one address is refused before any check', async () => {
      const { email } = await person()
      // The limit counts by the minute of the clock, which must not turn in between.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      try {
        for (let n = 0; n < 5; n += 1) {
          expect((await signIn({ email: uniqueAddress(), password: WRONG })).status).toBe(401)
        }
        asked = []
        const refused = await signIn({ email, password: PASSWORD })
        expect(refused.status).toBe(429)
        expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0)
        expect(asked.some(text => text.includes('rate_limit_buckets'))).toBe(true)
        expect(asked.some(text => text.includes('password_identifier_state'))).toBe(false)
        const elsewhere = await signIn({ email, password: PASSWORD }, { address: '192.0.2.11' })
        expect(elsewhere.status).toBe(200)
      } finally {
        clock.mockRestore()
      }
    }, 30_000)
  })

  // ── The deployment ────────────────────────────────────────────────────────

  describe('by who administers the deployment', () => {
    it('is closed before the first setup, and writes nothing', async () => {
      const { email } = await person()
      await deployment('setup_pending')
      asked = []
      const refused = await signIn({ email, password: PASSWORD })
      expect(answerOf(refused)).toEqual({ status: 409, body: { error: 'setup_pending' } })
      expect(cookieOf(refused)).toBe('')
      expect(asked).toHaveLength(1)
      expect(asked[0]).toContain(AUTHORITY)
    })

    it.each(['no record', 'unreadable floor'] as const)(
      'with %s only the members still sign in, as they always did',
      async mode => {
        const { email } = await person()
        const accented = await person({ email: uniqueAddress('jos\u00e9') })
        const capital = await person({ email: uniqueAddress('Capital') })
        await deployment(mode)
        expect(await currentAuthority()).toMatchObject({ mode: 'unverifiable' })

        const refused = await signIn({ email, password: PASSWORD })
        expect(answerOf(refused)).toMatchObject({
          status: 503,
          body: { error: 'authority_unverifiable' },
        })
        expect(cookieOf(refused)).toBe('')

        expect((await memberSignIn(email)).status).toBe(200)
        expect((await memberSignIn(accented.email)).status).toBe(200)
        // They have to wait until it can be verified again.
        expect(answerOf(await memberSignIn(capital.email))).toEqual(INVALID_CREDENTIALS)
        await deployment('canonical')
        expect((await memberSignIn(capital.email)).status).toBe(200)
      }
    )

    describe('with the old accounts', () => {
      const username = 'fixture-admin'

      beforeAll(async () => {
        await old.owner.query(
          `INSERT INTO control_admin_users (id, username, email, password_hash, role, status)
           VALUES ($1, $2, 'fixture-admin@example.test', $3, 'admin', 'active')`,
          [randomUUID(), username, passwordHash]
        )
      })

      beforeEach(async () => {
        now = old
        await deployment('legacy')
        await budgetsStartOver()
        await workStartsOver()
        asked = []
      })

      it('username sign-in still works in legacy mode', async () => {
        const response = await signIn({ username, password: PASSWORD })
        expect(answerOf(response)).toEqual({
          status: 200,
          body: {
            me: {
              id: expect.any(String),
              username,
              email: 'fixture-admin@example.test',
              role: 'admin',
            },
          },
        })
        // The authority, the account, and the record of the sign-in: nothing is added.
        expect(asked).toHaveLength(3)
        expect(asked.filter(text => text.includes(AUTHORITY))).toHaveLength(1)
        const cookie = cookieOf(response)
        expect((await as(cookie, 'get', '/admin/auth/me')).body).toMatchObject({
          me: { username },
        })
        const claims = verifyAdminToken(cookie.split('=')[1]!)
        expect(claims?.proof).toBeUndefined()
      })

      it('a member account is no account of Control UI', async () => {
        const { email } = await person()
        const accented = await person({ email: uniqueAddress('jos\u00e9') })
        for (const username of [email, accented.email]) {
          expect(answerOf(await signIn({ username, password: PASSWORD }))).toEqual(UNAUTHORIZED)
        }
        expect(answerOf(await signIn({ email, password: PASSWORD }))).toEqual({
          status: 400,
          body: { error: 'username and password are required' },
        })
        expect((await memberSignIn(email)).status).toBe(200)
        expect((await memberSignIn(accented.email)).status).toBe(200)
      })

      it('the check of a member asks for the exact address, and nothing about the mode', async () => {
        const { email } = await person({ email: uniqueAddress('Capital') })
        expect(answerOf(await memberSignIn(email))).toEqual(INVALID_CREDENTIALS)
        const { email: exact } = await person()
        asked = []
        expect((await memberSignIn(exact)).status).toBe(200)
        expect(asked.length).toBeGreaterThan(30)
        expect(asked.filter(text => /identity_authority|btrim/.test(text))).toEqual([])
      })
    })
  })

  // ── The address ───────────────────────────────────────────────────────────

  describe('the address', () => {
    const both = async (typed: string) => ({
      controlUi: (await signIn({ email: typed, password: PASSWORD })).status,
      profileUi: (await memberSignIn(typed)).status,
    })
    const IN = { controlUi: 200, profileUi: 200 }
    const OUT = { controlUi: 401, profileUi: 401 }

    it.each([
      ['capitals', (address: string) => address.replace('fixture', 'FixTure')],
      ['outer spaces', (address: string) => `  ${address} `],
    ])(
      'that is stored with %s gets in at both places',
      async (_what, stored) => {
        const plain = uniqueAddress()
        const { id, email } = await person({ email: stored(plain) })
        expect(email).not.toBe(plain)
        for (const typed of [plain, email, plain.toUpperCase()]) {
          await budgetsStartOver()
          expect(await both(typed), typed).toEqual(IN)
        }
        const session = await memberSignIn(plain)
        expect(await memberSession((session.body as { token: string }).token)).toBe(200)
        // What was typed is another spelling, and the person has one budget all the same.
        const states = await now.owner.query(
          'SELECT identifier_key FROM password_identifier_state WHERE user_id = $1',
          [id]
        )
        expect(states.rows).toEqual([{ identifier_key: keyOf(plain) }])
      },
      60_000
    )

    it('with a letter outside ASCII gets in at both places, as it did before', async () => {
      const { id, email } = await person({ email: uniqueAddress('jos\u00e9') })
      expect(await both(email)).toEqual(IN)
      expect(await both(` ${email.toUpperCase()} `)).toEqual(IN)
      const states = await now.owner.query(
        'SELECT identifier_key FROM password_identifier_state WHERE user_id = $1',
        [id]
      )
      expect(states.rows).toEqual([{ identifier_key: keyOf(email) }])
      // Stored with a capital as well, it was not found before either.
      const capital = await person({ email: uniqueAddress('Jos\u00e9') })
      expect(await both(capital.email)).toEqual(OUT)
    }, 30_000)

    it('that only looks the same finds nobody', async () => {
      const { email } = await person({ email: uniqueAddress('jos\u00e9') })
      const composedOtherwise = email.normalize('NFD')
      expect(composedOtherwise).not.toBe(email)
      expect(await both(composedOtherwise)).toEqual(OUT)
      // The other person of the two gets their own account, not that of the first.
      const other = await person({ email: composedOtherwise })
      const response = await signIn({ email: composedOtherwise, password: PASSWORD })
      expect(response.body).toMatchObject({ me: { id: other.id } })
    }, 30_000)

    it('of two accounts is used by neither, and the log says so', async () => {
      const plain = uniqueAddress()
      await now.owner.query('DROP INDEX users_email_binding_key')
      try {
        const ids = [
          (await person({ email: plain })).id,
          (await person({ email: plain.toUpperCase() })).id,
        ]
        const { result, records, text } = await logged(() => both(plain))
        expect(result).toEqual(OUT)
        const ambiguous = records.filter(({ event }) => event === 'account_address_ambiguous')
        expect(ambiguous).toHaveLength(2)
        for (const { userIds } of ambiguous) {
          expect([...(userIds as string[])].sort()).toEqual([...ids].sort())
        }
        expect(text).not.toContain(plain)
        await expect(findUserByBinding(now.owner, plain)).rejects.toThrow(AmbiguousAddressError)
      } finally {
        await now.owner.query('DELETE FROM users WHERE lower(email) = $1', [plain])
        await publishRules()
      }
    })

    it('is the binding key of one account, compared in PostgreSQL', async () => {
      const plain = uniqueAddress('k')
      const { id, email } = await person({ email: ` ${plain.toUpperCase()}`, administrator: true })
      await now.owner.query(DEMOTE, [id])
      expect(await findUserByBinding(now.owner, `${plain} `)).toEqual({
        userId: id,
        email,
        lifecycleState: 'active',
        isAdministrator: false,
        adminGeneration: '2',
        passwordGeneration: '1',
      })
      await retire(id)
      expect(await findUserByBinding(now.owner, plain)).toMatchObject({
        lifecycleState: 'retired',
        adminGeneration: '3',
        passwordGeneration: '2',
      })
      // lower() makes one address of these two. They are two mailboxes. A sign-in has
      // made a k of the Kelvin sign before it asks, see findUserByBinding.
      const lookalike = `\u212a${plain.slice(1)}`
      expect(await findUserByBinding(now.owner, lookalike)).toBeNull()
      const kelvin = await person({ email: `\u212a${uniqueAddress('x')}` })
      expect(await findUserByBinding(now.owner, `k${kelvin.email.slice(1)}`)).toBeNull()
      for (const typed of ['', 'fixture', `zero\0${plain}`, `${plain}\n${plain}`]) {
        expect(await findUserByBinding(now.owner, typed), typed).toBeNull()
      }
    })
  })

  // ── Between the check and the session ─────────────────────────────────────

  describe('a change around the sign-in', () => {
    type Change = (db: Pick<PoolClient, 'query'>, who: Person) => Promise<unknown>
    const changes: Array<[string, Change, { reason: string }]> = [
      [
        'a password changed between verification and issue yields no session',
        (db, { id }) =>
          db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
            id,
            passwordHash.replace(/.$/, 'x'),
          ]),
        { reason: 'changed_after_check' },
      ],
      ['a demotion', (db, { id }) => db.query(DEMOTE, [id]), { reason: 'not_an_administrator' }],
      ['a retirement', (db, { id }) => retire(id, db), { reason: 'changed_after_check' }],
      [
        'another address',
        (db, { id }) =>
          db.query('UPDATE users SET email = $2 WHERE id = $1', [id, uniqueAddress()]),
        { reason: 'changed_after_check' },
      ],
      [
        'signing out everywhere',
        (db, { id }) =>
          db.query('UPDATE users SET lifecycle_version = lifecycle_version + 1 WHERE id = $1', [
            id,
          ]),
        { reason: 'changed_after_check' },
      ],
    ]

    it.each(changes)('%s: first the change', async (_what, change, { reason }) => {
      const who = await person()
      let changed = false
      hook = {
        text: LOCK_OF_THE_SESSION,
        before: async () => {
          await change(now.owner, who)
          changed = true
        },
      }
      const { result, records } = await logged(() =>
        signIn({ email: who.email, password: PASSWORD })
      )
      expect(changed).toBe(true)
      expect(answerOf(result)).toEqual(UNAUTHORIZED)
      expect(cookieOf(result)).toBe('')
      expect(refusalsIn(records)).toEqual([{ reason, userId: who.id }])
    })

    // The database raises the password generation with most of these changes. So each is
    // made here without the triggers, and alone.
    const set =
      (assignment: string): Change =>
      (db, { id }) =>
        db.query(`UPDATE users SET ${assignment} WHERE id = $1`, [id])
    it.each<[string, Change]>([
      ['password', set(`password_hash = password_hash || 'x'`)],
      ['address', set(`email = 'other-' || email`)],
      ['password generation', set('password_auth_generation = password_auth_generation + 1')],
      ['state', (db, { id }) => retire(id, db)],
    ])('another %s is enough, whatever else is the same', async (_what, change) => {
      const who = await person()
      let changed = false
      hook = {
        text: LOCK_OF_THE_SESSION,
        before: async () => {
          const db = await transaction()
          await db.query(`SET LOCAL session_replication_role = 'replica'`)
          await change(db, who)
          await db.query('COMMIT')
          changed = true
        },
      }
      const { result, records } = await logged(() =>
        signIn({ email: who.email, password: PASSWORD })
      )
      expect(changed).toBe(true)
      expect(answerOf(result)).toEqual(UNAUTHORIZED)
      expect(refusalsIn(records)).toEqual([{ reason: 'changed_after_check', userId: who.id }])
    })

    it.each(changes)('%s: open while the sign-in asks', async (_what, change, { reason }) => {
      const who = await person()
      const db = await transaction()
      hook = { text: LOCK_OF_THE_SESSION, before: () => change(db, who) }
      const signingIn = logged(() => signIn({ email: who.email, password: PASSWORD }))
      await lockAwaited()
      await db.query('COMMIT')
      const { result, records } = await signingIn
      expect(answerOf(result)).toEqual(UNAUTHORIZED)
      expect(refusalsIn(records)).toEqual([{ reason, userId: who.id }])
    })

    // Signing out everywhere is the member's, and leaves the administrator signed in.
    it.each(changes.slice(0, 4))('%s: first the session', async (_what, change) => {
      const who = await person()
      const db = await transaction()
      let changing: Promise<unknown> | undefined
      hook = {
        text: LOCK_OF_THE_SESSION,
        after: async () => {
          changing = change(db, who)
          await lockAwaited()
        },
      }
      const response = await signIn({ email: who.email, password: PASSWORD })
      expect(response.status).toBe(200)
      const cookie = cookieOf(response)
      await changing
      expect(await isSignedIn(cookie)).toBe(200)
      await db.query('COMMIT')
      expect(await isSignedIn(cookie)).toBe(401)
    })

    const REVOKE_AUTHORITY = `UPDATE identity_authority SET mode = 'legacy', deployment_id = NULL`

    it('another authority of the deployment: first the change', async () => {
      const { email } = await person()
      // The route and the check of the password ask outside of a transaction.
      hook = { text: AUTHORITY, before: () => now.owner.query(REVOKE_AUTHORITY) }
      const refused = await signIn({ email, password: PASSWORD })
      expect(hook).toBeUndefined()
      expect(answerOf(refused)).toMatchObject({
        status: 503,
        body: { error: 'authority_unverifiable' },
      })
      expect(cookieOf(refused)).toBe('')

      await budgetsStartOver()
      await deployment('canonical')
      hook = { text: AUTHORITY, before: () => deployment('setup_pending') }
      const pending = await signIn({ email, password: PASSWORD })
      expect(answerOf(pending)).toEqual({ status: 409, body: { error: 'setup_pending' } })
      expect(cookieOf(pending)).toBe('')
    })

    it('another authority of the deployment: first the session', async () => {
      const { email } = await person()
      const db = await transaction()
      let locking: Promise<unknown> | undefined
      hook = {
        text: LOCK_OF_THE_SESSION,
        after: async () => {
          // The first statement of a command that changes the authority.
          locking = db.query('LOCK TABLE identity_authority IN ACCESS EXCLUSIVE MODE')
          await lockAwaited()
        },
      }
      const response = await signIn({ email, password: PASSWORD })
      expect(response.status).toBe(200)
      await locking
      await db.query(REVOKE_AUTHORITY)
      await db.query('COMMIT')
      expect(await isSignedIn(cookieOf(response))).toBe(503)
    })
  })

  // ── The session, and the settings ─────────────────────────────────────────

  describe('the session', () => {
    it('"sign out everywhere" ends member sessions and keeps the admin session', async () => {
      const { email, cookie } = await signedIn()
      const { token } = (await memberSignIn(email)).body as { token: string }
      expect(await memberSession(token)).toBe(200)

      const revoked = await request(members)
        .post('/external/auth/sessions/revoke-all')
        .set('x-user-session-token', token)
        .send({})
      expect(revoked.status).toBe(200)

      expect(await memberSession(token)).toBe(401)
      expect(await isSignedIn(cookie)).toBe(200)
    })

    it.each<[Method, string, object | undefined]>([
      ['get', '/admin/settings/bridge-status', undefined],
      ['patch', '/admin/settings/username', { username: 'fixture-name' }],
    ])('%s %s belongs to the old accounts', async (method, path, body) => {
      const { id, cookie } = await signedIn()
      // An old account with the same id is somebody else.
      await now.owner.query(
        `INSERT INTO control_admin_users (id, username, password_hash, status)
         VALUES ($1, $2, 'fixture', 'disabled')`,
        [id, `fixture-${id}`]
      )
      expect(answerOf(await as(cookie, method, path, body))).toMatchObject({
        status: 503,
        body: { error: 'legacy_accounts_closed' },
      })
      const account = await now.owner.query(
        `SELECT username,
                (SELECT count(*)::int FROM control_admin_email_change_requests) AS changes
           FROM control_admin_users WHERE id = $1`,
        [id]
      )
      expect(account.rows).toEqual([{ username: `fixture-${id}`, changes: 0 }])
    })

    it('who I am is asked of the member account, also when an old one has the id', async () => {
      const { id, email, cookie } = await signedIn()
      await now.owner.query(
        `INSERT INTO control_admin_users (id, username, password_hash, status)
         VALUES ($1, $2, 'fixture', 'disabled')`,
        [id, `fixture-${id}`]
      )
      for (const path of ['/admin/auth/me', '/admin/settings/me']) {
        expect((await as(cookie, 'get', path)).body, path).toMatchObject({
          me: { id, username: email, email, name: null, role: 'admin' },
        })
      }
    })
  })

  // ── The own password ──────────────────────────────────────────────────────

  describe('the own password', () => {
    async function change(cookie: string, currentPassword: string, newPassword = NEW_PASSWORD) {
      await now.owner.query('TRUNCATE password_verification_pace')
      return as(cookie, 'post', '/admin/settings/password', { currentPassword, newPassword })
    }
    const INVALID = { status: 401, body: { error: 'current_password_invalid' } }

    it('is changed, and ends every session of the person', async () => {
      const { id, email, cookie } = await signedIn()
      const another = cookieOf(await signIn({ email, password: PASSWORD }))
      const { token } = (await memberSignIn(email)).body as { token: string }
      expect([await isSignedIn(another), await memberSession(token)]).toEqual([200, 200])
      const before = await stateOf(id)

      const { result, records, text } = await logged(() => change(cookie, PASSWORD))

      expect(answerOf(result)).toEqual({ status: 200, body: { updated: true } })
      expect(result.headers['set-cookie']).toBeUndefined()
      expect([
        await isSignedIn(cookie),
        await isSignedIn(another),
        await memberSession(token),
      ]).toEqual([401, 401, 401])

      const after = await stateOf(id)
      expect(after.generation).toBe(String(Number(before.generation) + 1))
      expect(after.version).toBe(String(Number(before.version) + 1))
      expect(await bcrypt.compare(NEW_PASSWORD, after.hash!)).toBe(true)
      expect(bcrypt.getRounds(after.hash!)).toBe(12)
      const epoch = await now.owner.query(
        'SELECT reason FROM external_user_session_security_epochs WHERE user_id = $1',
        [id]
      )
      expect(epoch.rows).toEqual([{ reason: 'password_changed' }])
      expect(records.filter(({ event }) => event === 'account_authority_changed')).toMatchObject([
        {
          action: 'password_change',
          userId: id,
          actorKind: 'canonical_admin',
          actorId: id,
          generation: after.generation,
        },
      ])
      for (const secret of [email, PASSWORD, NEW_PASSWORD, after.hash!]) {
        expect(text).not.toContain(secret)
      }

      await budgetsStartOver()
      expect((await signIn({ email, password: PASSWORD })).status).toBe(401)
      const again = await signIn({ email, password: NEW_PASSWORD })
      expect(await isSignedIn(cookieOf(again))).toBe(200)
      expect((await memberSignIn(email, NEW_PASSWORD)).status).toBe(200)
    }, 30_000)

    it('is hashed while no other password of a member is', async () => {
      const { id, cookie } = await signedIn()
      const before = await stateOf(id)
      const hash = bcrypt.hash as (password: string, rounds: number) => Promise<string>
      const during: unknown[] = []
      const hashing = vi.spyOn(bcrypt, 'hash').mockImplementation((async (
        password: string,
        rounds: number
      ) => {
        during.push(await workOwned())
        return hash(password, rounds)
      }) as unknown as typeof bcrypt.hash)
      let another: PasswordWorkLease | null = null
      const giveBack = async () => {
        const lease = another
        another = null
        if (lease) await releasePasswordWork(lease)
      }
      try {
        // The check of the current password owns the work first, then somebody else.
        const text = 'INSERT INTO password_verification_work'
        const takeOver = async () => {
          another = await acquirePasswordWork()
        }
        hook = { text, after: () => (hook = { text, before: takeOver }) }
        const busy = await change(cookie, PASSWORD)
        expect(answerOf(busy)).toMatchObject({ status: 429, body: { error: 'rate_limited' } })
        expect(Number(busy.headers['retry-after'])).toBeGreaterThan(0)
        expect([during, await stateOf(id)]).toEqual([[], before])
        expect(another).not.toBeNull()
        await giveBack()

        expect((await change(cookie, PASSWORD)).status).toBe(200)
        expect([during, await workOwned()]).toEqual([[1], 0])
      } finally {
        hashing.mockRestore()
        await giveBack()
      }
    })

    it('ends no session of anybody else', async () => {
      const bystander = await signedIn()
      const { token } = (await memberSignIn(bystander.email)).body as { token: string }
      const { cookie } = await signedIn()
      expect((await change(cookie, PASSWORD)).status).toBe(200)
      expect([await isSignedIn(bystander.cookie), await memberSession(token)]).toEqual([200, 200])
    })

    it('stays when the current one is wrong, and that counts for every sign-in', async () => {
      const { id, email, cookie } = await signedIn()
      const before = await stateOf(id)
      for (let n = 0; n < 5; n += 1) {
        const { result, records } = await logged(() => change(cookie, WRONG))
        expect(answerOf(result)).toEqual(INVALID)
        expect(records.filter(({ event }) => event === 'account_authority_changed')).toEqual([])
      }
      const locked = await change(cookie, PASSWORD)
      expect(answerOf(locked)).toMatchObject({ status: 429, body: { error: 'rate_limited' } })
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(600)
      expect(await stateOf(id)).toEqual(before)
      expect(await isSignedIn(cookie)).toBe(200)

      await budgetsStartOver()
      expect((await signIn({ email, password: PASSWORD })).status).toBe(429)
      expect((await memberSignIn(email)).status).toBe(429)
    }, 30_000)

    it('is no sign-in: it works when those are used up, and is not counted as one', async () => {
      const { id, email, cookie } = await signedIn()
      await useUpSignIns({ id, email })
      expect(answerOf(await signIn({ email, password: PASSWORD }))).toEqual(UNAUTHORIZED)

      expect((await change(cookie, PASSWORD)).status).toBe(200)
      const counted = await now.owner.query(
        'SELECT cardinality(successes) AS sign_ins FROM password_identifier_state WHERE user_id = $1',
        [id]
      )
      expect(counted.rows).toEqual([{ sign_ins: PASSWORD_ADMISSION_POLICY.successesPerIdentifier }])
    })

    it('is not set for the first time here', async () => {
      const { id, cookie } = await signedIn()
      // The provider signs this person in. A session keeps its generation, so without
      // the password there is a new one.
      await now.owner.query('UPDATE users SET password_hash = NULL WHERE id = $1', [id])
      const { generation } = await stateOf(id)
      const own = `${cookie.split('=')[0]}=${signCanonicalAdminToken(id, generation)}`
      expect(await isSignedIn(own)).toBe(200)

      expect(answerOf(await change(own, PASSWORD))).toEqual(INVALID)
      expect(await stateOf(id)).toMatchObject({ hash: null, generation })
    })

    it.each([
      [{}, 'currentPassword and newPassword are required'],
      [
        { currentPassword: PASSWORD, newPassword: 'short' },
        'newPassword must be between 8 and 256 characters',
      ],
      [
        { currentPassword: PASSWORD, newPassword: 'x'.repeat(257) },
        'newPassword must be between 8 and 256 characters',
      ],
    ])('answers 400 as for an old account, %#', async (body, error) => {
      const { cookie } = await signedIn()
      const response = await as(cookie, 'post', '/admin/settings/password', body)
      expect(answerOf(response)).toEqual({ status: 400, body: { error } })
    })

    it.each<[string, (id: string) => Promise<unknown>]>([
      [
        'a reset',
        id =>
          now.owner.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
            id,
            passwordHash.replace(/.$/, 'x'),
          ]),
      ],
      ['a demotion', id => now.owner.query(DEMOTE, [id])],
    ])('is not written after %s that came during the check', async (_what, between) => {
      const { id, cookie } = await signedIn()
      let reached: Awaited<ReturnType<typeof stateOf>> | undefined
      hook = {
        // The first statement of the write.
        text: 'idle_in_transaction_session_timeout',
        before: async () => {
          await between(id)
          reached = await stateOf(id)
        },
      }
      const { result, records } = await logged(() => change(cookie, PASSWORD))
      expect(answerOf(result)).toMatchObject({ status: 401 })
      expect(await stateOf(id)).toEqual(reached)
      expect(records.filter(({ event }) => event === 'account_authority_changed')).toEqual([])
    })

    it('of two changes at once only one is written, and the other is refused', async () => {
      const { id, cookie } = await signedIn()
      const before = await stateOf(id)
      let first: Promise<request.Response> | undefined
      // The second has passed the check and waits to write until the first has its locks.
      hook = {
        text: 'idle_in_transaction_session_timeout',
        before: () =>
          new Promise<void>(proceed => {
            hook = {
              text: 'pg_advisory_xact_lock',
              after: async () => {
                proceed()
                await lockAwaited()
              },
            }
            first = change(cookie, PASSWORD, NEW_PASSWORD)
          }),
      }
      const second = await change(cookie, PASSWORD, `${NEW_PASSWORD}-second`)
      expect((await first!).status).toBe(200)
      expect(answerOf(second)).toMatchObject({ status: 401, body: { error: 'admin_proof_stale' } })
      const after = await stateOf(id)
      expect(after.generation).toBe(String(Number(before.generation) + 1))
      expect(await bcrypt.compare(NEW_PASSWORD, after.hash!)).toBe(true)
    })

    it('belongs to the member account, also when an old one has the id', async () => {
      const { id, cookie } = await signedIn()
      await now.owner.query(
        `INSERT INTO control_admin_users (id, username, password_hash, status, session_version)
         VALUES ($1, $2, $3, 'disabled', 4)`,
        [id, `fixture-${id}`, await bcrypt.hash(WRONG, 4)]
      )
      expect(answerOf(await change(cookie, WRONG))).toEqual(INVALID)
      expect((await change(cookie, PASSWORD)).status).toBe(200)
      const account = await now.owner.query(
        'SELECT session_version FROM control_admin_users WHERE id = $1',
        [id]
      )
      expect(account.rows).toEqual([{ session_version: 4 }])
    })
  })
})
