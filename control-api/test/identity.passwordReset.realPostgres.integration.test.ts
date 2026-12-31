import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import bcrypt from 'bcryptjs'
import { createHash, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createExternalAuthRouter } from '../src/routes/external/auth.js'
import { createExternalInvitationsRouter } from '../src/routes/external/invitations.js'
import { createExternalUsersRouter } from '../src/routes/external/users.js'
import {
  setInvitationPasswordForEmail,
  updateActivePasswordHash,
} from '../src/services/directory/memberPassword.js'
import { recoverAdministrator } from '../src/services/identity/administratorRecovery.js'
import {
  type Administrator,
  type DesignationDeployments,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

type Sent = { email: string; token: string; purpose?: string }
const mail = vi.hoisted(() => ({
  sent: [] as Sent[],
  sentToOldAdministrators: [] as string[],
  /** Runs once, while the next mail is on its way. */
  meanwhile: undefined as undefined | ((sent: Sent) => unknown),
}))
vi.mock('../src/services/invitationFlowRegistrationService.js', () => ({
  registerAndSendInvitation: async (
    email: string,
    token: string,
    _team: unknown,
    _created: unknown,
    _expires: unknown,
    options?: { purpose?: string; check?: () => Promise<void> }
  ) => {
    await options?.check?.()
    const sent = { email, token, purpose: options?.purpose }
    const meanwhile = mail.meanwhile
    mail.meanwhile = undefined
    await meanwhile?.(sent)
    mail.sent.push(sent)
  },
  storeDesktopAuthorizationToken: vi.fn(),
  // The link carries the address that it was sent to.
  validateInvitationFlowToken: async (token: string, email?: string) => {
    const link = mail.sent.find(sent => sent.token === token)
    if (!link || (email && link.email !== email)) throw new Error('not a link of this address')
    return { email: link.email, invitationUuid: link.token }
  },
}))
vi.mock('../src/services/controlAdminInvitationRegistrationService.js', () => ({
  registerAndSendControlAdminInvitation: vi.fn(),
  registerAndSendControlAdminEmailConfirmation: vi.fn(),
  registerAndSendControlAdminPasswordReset: async (email: string) => {
    mail.sentToOldAdministrators.push(email)
  },
  validateControlAdminInvitationToken: vi.fn(),
  validateControlAdminEmailConfirmationToken: vi.fn(),
  validateControlAdminPasswordResetToken: vi.fn(),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const PASSWORD = `fixture-${randomUUID()}`
const NEW_PASSWORD = `fixture-${randomUUID()}`
const WRONG = `fixture-${randomUUID()}`

const REQUESTED = { status: 200, body: { requested: true } }
const NO_LONGER_VALID = { status: 409, body: { error: 'invitation_not_pending' } }
const TRY_AGAIN_LATER = {
  status: 503,
  body: { error: 'authority_unavailable', retryAfterSeconds: 2 },
}

const LOCK_OF_THE_PERSON = 'pg_advisory_xact_lock'
const AUTHORITY = 'FROM identity_authority'
const NEW_HASH = /UPDATE users\s+SET password_hash/
const REVOKED_RESETS = /UPDATE invitations\s+SET status = 'revoked'/

type Person = { id: string; email: string }
type Reset = {
  id: string
  token: string
  email: string
  status: string
  subject: string | null
  password: string | null
  admin: string | null
}

const uniqueAddress = (local = 'fixture') => `${local}-${randomUUID().slice(0, 8)}@example.test`
const answerOf = ({ status, body }: Pick<request.Response, 'status' | 'body'>) => ({
  status,
  body: body as unknown,
})
const raised = (generation: string) => String(BigInt(generation) + 1n)

describeRealPostgres('a password reset is for one person and one state of their account', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let app: Express
  let members: Express
  let passwordHash: string
  let clients: PoolClient[] = []
  let releases: (() => void)[] = []

  beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 12)
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'password_reset')
    app = createApp(new MockGateway() as never)
    members = express()
    members.use(express.json())
    members.use((req, _res, next) => {
      req.internalService = { name: 'external-rest-api' } as typeof req.internalService
      next()
    })
    const gateway = fakeChannelGateway({ channels: [] })
    members.use(createExternalAuthRouter(gateway))
    members.use(createExternalInvitationsRouter(gateway))
    members.use(createExternalUsersRouter(gateway))
    members.use(clerumErrorHandler)
  }, 180_000)

  afterAll(async () => {
    try {
      await d?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await d.use('unified')
    await budgetsStartOver()
    mail.sent.length = 0
    mail.sentToOldAdministrators.length = 0
    mail.meanwhile = undefined
  })

  afterEach(async () => {
    // A test that has failed can leave somebody waiting, who would hold up the next one.
    for (const release of releases) release()
    releases = []
    for (const client of clients) {
      await client.query('ROLLBACK')
      client.release()
    }
    clients = []
    // Whoever hashes a password gives the work back, whatever comes of the request.
    await vi.waitFor(async () => {
      const owned = await d.db.query('SELECT 1 FROM password_verification_work')
      expect(owned.rows).toEqual([])
    }, 5_000)
  })

  // ── People and their accounts ─────────────────────────────────────────────

  /** So that no test waits for the pace of the checks, or for the limit of an address. */
  async function budgetsStartOver() {
    await d.db.query('TRUNCATE password_verification_pace')
    await d.db.query('DELETE FROM rate_limit_buckets')
  }

  async function person(
    is: { administrator?: boolean; email?: string; hash?: string | null } = {}
  ): Promise<Person> {
    const { administrator = false, email = uniqueAddress(), hash = passwordHash } = is
    const { rows } = await d.db.query(
      `INSERT INTO users (email, name, password_hash, is_administrator)
       VALUES ($1, 'Fixture Name', $2, $3) RETURNING id::text AS id`,
      [email, hash, administrator]
    )
    return { id: (rows[0] as { id: string }).id, email }
  }

  type Account = {
    email: string
    hash: string | null
    version: string
    password: string
    admin: string
  }
  async function accountOf(id: string): Promise<Account> {
    const { rows } = await d.db.query(
      `SELECT email, password_hash AS hash, lifecycle_version::text AS version,
              password_auth_generation::text AS password,
              admin_authority_generation::text AS admin
         FROM users WHERE id = $1`,
      [id]
    )
    return rows[0] as Account
  }

  const setAddress = (id: string, email: string, db: Pick<PoolClient, 'query'> = d.owner()) =>
    db.query('UPDATE users SET email = $2 WHERE id = $1', [id, email])

  const setPassword = (id: string) =>
    d.db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, passwordHash])

  const signedIn = ({ id, email }: Person) => d.desktopSession(id, email)

  async function memberSignIn(email: string, password: string) {
    await budgetsStartOver()
    return request(members)
      .post('/external/auth/password-login')
      .set('x-external-client-ip', '192.0.2.20')
      .send({ email, password })
  }

  const memberSession = async (token: string) =>
    (await request(members).post('/external/auth/verify').send({ token })).status
  const adminSession = async (by: Administrator) => (await d.send(by, 'get', '/auth/me')).status

  // ── Resets ────────────────────────────────────────────────────────────────

  const ask = (email: string) =>
    request(members).post('/external/auth/password-reset/request').send({ email })

  const askInControlUi = (username: string, address = '192.0.2.30') =>
    request(app)
      .post('/api/v1/admin/auth/password-reset/request')
      .set('X-Forwarded-For', address)
      .send({ username })

  const RESET = `id::text AS id, token, email, status, subject_user_id::text AS subject,
                 subject_password_generation::text AS password,
                 subject_admin_generation::text AS admin`
  async function resetsTo(address: string): Promise<Reset[]> {
    const { rows } = await d.db.query(
      `SELECT ${RESET} FROM invitations
        WHERE purpose = 'password_reset' AND lower(btrim(email)) = lower(btrim($1))
        ORDER BY created_at, id`,
      [address]
    )
    return rows as Reset[]
  }
  async function resetNow({ id }: Reset): Promise<Reset> {
    const { rows } = await d.db.query(`SELECT ${RESET} FROM invitations WHERE id = $1`, [id])
    return rows[0] as Reset
  }

  /** The reset that somebody gets who asks for one now. */
  async function resetOf({ email }: Person): Promise<Reset> {
    await budgetsStartOver()
    expect(answerOf(await ask(email))).toEqual(REQUESTED)
    const reset = (await resetsTo(email)).at(-1)!
    expect(reset.status).toBe('pending')
    return reset
  }

  /** A reset as it was stored before accounts were unified. */
  async function oldResetOf({ email }: Person): Promise<Reset> {
    const { rows } = await d.db.query(
      `INSERT INTO invitations (invitee_name, email, role, token, status, purpose, expires_at)
       VALUES ('Fixture Name', lower(btrim($1)), 'member', gen_random_uuid()::text, 'pending',
               'password_reset', now() + interval '1 day')
       RETURNING ${RESET}`,
      [email]
    )
    const reset = rows[0] as Reset
    mail.sent.push({ email: reset.email, token: reset.token })
    return reset
  }

  async function redeem(reset: Reset, password = NEW_PASSWORD) {
    await budgetsStartOver()
    return request(members)
      .post('/external/invitations/password-token')
      .send({ email: reset.email, token: reset.token, invitationId: reset.id, password })
  }

  /** The person and the reset are as they were before a refusal. */
  async function expectRefused(reset: Reset, id: string, refusal: object = NO_LONGER_VALID) {
    const before = await accountOf(id)
    const { status } = await resetNow(reset)
    const log = capturePinoOutput()
    try {
      expect(answerOf(await redeem(reset))).toEqual(refusal)
      expect(log.records().filter(({ event }) => event === 'account_authority_changed')).toEqual([])
    } finally {
      log.restore()
    }
    expect(await accountOf(id)).toEqual(before)
    expect((await resetNow(reset)).status).toBe(status)
  }

  // ── Two at the same time ──────────────────────────────────────────────────

  /** A session of the database that is rolled back after the test, if it still runs. */
  async function transaction() {
    const client = await d.owner().connect()
    clients.push(client)
    await client.query('BEGIN')
    return client
  }

  /** Resolves as soon as somebody waits for a lock in this database. */
  const lockAwaited = () =>
    vi.waitFor(async () => {
      const waiting = await d.db.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      expect(waiting.rows).toHaveLength(1)
    }, 10_000)

  const stopBefore: DesignationDeployments['stopBefore'] = matches => {
    const stop = d.stopBefore(matches)
    releases.push(stop.release)
    return stop
  }

  /** Lets `work` go on until its transaction, which contains `statement`, would commit. */
  async function untilCommit<T>(statement: RegExp, work: () => PromiseLike<T>) {
    const write = stopBefore(text => statement.test(text))
    const result = Promise.resolve(work())
    await Promise.race([write.arrival, result])
    const commit = stopBefore(text => text === 'COMMIT')
    write.release()
    await Promise.race([commit.arrival, result])
    return { result, commit: commit.release }
  }

  const own = (id: string, session: string, currentPassword: string, newPassword: string) =>
    request(members)
      .put(`/external/users/${id}/password`)
      .set('x-user-session-token', session)
      .send({ currentPassword, newPassword })

  const signOutEverywhere = async (who: Person) =>
    request(members)
      .post('/external/auth/sessions/revoke-all')
      .set('x-user-session-token', await signedIn(who))
      .send({})

  /**
   * What changes the state of an account, each as the product does it. `tooLate` is the
   * answer for whoever has begun it before the password was reset.
   */
  type Change = {
    name: string
    administrator?: boolean
    tooLate: number
    statement: RegExp
    run: (who: Person, by: Administrator) => Promise<{ status: number }>
  }
  const changes: Change[] = [
    {
      name: 'a new password',
      tooLate: 401,
      statement: NEW_HASH,
      run: async who => own(who.id, await signedIn(who), PASSWORD, `${NEW_PASSWORD}-own`),
    },
    {
      name: 'a promotion',
      tooLate: 409,
      statement: /UPDATE users\s+SET is_administrator/,
      run: (who, by) => d.promote(by, who.id),
    },
    {
      name: 'a demotion',
      tooLate: 409,
      administrator: true,
      statement: /UPDATE users\s+SET is_administrator/,
      run: (who, by) => d.demote(by, who.id),
    },
    {
      name: 'a retirement',
      tooLate: 409,
      statement: /UPDATE users[\s\S]+lifecycle_state = 'retired'/,
      run: (who, by) => d.retire(by, who.id),
    },
  ]

  /** A removal revokes the reset as well. This leaves only the comparison to refuse it. */
  const openAgain = (reset: Reset) =>
    d.db.query(`UPDATE invitations SET status = 'pending' WHERE id = $1`, [reset.id])

  // ── The reset itself ──────────────────────────────────────────────────────

  describe('who it is for', () => {
    it('stores the person and the state of their account, before the mail goes out', async () => {
      const who = await person()
      await setPassword(who.id)
      await d.db.query('UPDATE users SET is_administrator = true WHERE id = $1', [who.id])
      const { password, admin } = await accountOf(who.id)
      let onItsWay: Reset[] = []
      mail.meanwhile = async () => {
        onItsWay = await resetsTo(who.email)
      }

      const reset = await resetOf(who)

      expect(reset).toMatchObject({ subject: who.id, password, admin })
      expect(onItsWay).toEqual([{ ...reset, status: 'draft' }])
      expect(mail.sent).toEqual([
        { email: who.email, token: reset.token, purpose: 'password_reset' },
      ])
    })

    it('finds the person whose address is stored with capitals and outer spaces', async () => {
      const typed = uniqueAddress('capitals')
      const who = await person({ email: `  ${typed.toUpperCase()} ` })

      expect(answerOf(await ask(typed))).toEqual(REQUESTED)
      const [reset] = await resetsTo(typed)

      expect(reset).toMatchObject({ subject: who.id, email: typed, status: 'pending' })
      expect((await redeem(reset!)).status).toBe(200)
      expect((await accountOf(who.id)).email).toBe(who.email)
      expect((await memberSignIn(typed, NEW_PASSWORD)).status).toBe(200)
    })

    it('is not redeemed after an address change, also not when it is changed back', async () => {
      const who = await person()
      const reset = await resetOf(who)

      await setAddress(who.id, uniqueAddress())
      await expectRefused(reset, who.id)
      await setAddress(who.id, who.email)
      await expectRefused(reset, who.id)

      expect((await redeem(await resetOf(who))).status).toBe(200)
    })

    it('is not redeemed after an address change that leaves the mailbox as it is', async () => {
      const who = await person()
      const reset = await resetOf(who)
      await setAddress(who.id, who.email.toUpperCase())
      await expectRefused(reset, who.id)
    })

    it('is not redeemed by a later holder of the address', async () => {
      const former = await person()
      const reset = await resetOf(former)
      await setAddress(former.id, uniqueAddress())
      const later = await person({ email: former.email })

      await expectRefused(reset, later.id)
      await expectRefused(reset, former.id)
    })

    it.each(changes)('is not redeemed after $name', async ({ administrator, run }) => {
      const by = await d.administrator()
      const who = await person({ administrator })
      const reset = await resetOf(who)
      expect((await run(who, by)).status).toBe(200)
      await openAgain(reset)
      await expectRefused(reset, who.id)
    })

    it('is not redeemed after the person has signed out everywhere', async () => {
      const who = await person()
      const reset = await resetOf(who)
      expect((await signOutEverywhere(who)).status).toBe(200)
      await expectRefused(reset, who.id)
    })

    it('is still good after a sign-in, a new name and another reset', async () => {
      const who = await person()
      const reset = await resetOf(who)
      expect((await memberSignIn(who.email, PASSWORD)).status).toBe(200)
      await d.db.query(`UPDATE users SET name = 'Another Name' WHERE id = $1`, [who.id])
      await resetOf(who)
      expect((await redeem(reset)).status).toBe(200)
    })

    it('is only good for the address that it was sent to', async () => {
      const who = await person()
      const reset = await resetOf(who)
      expect(await setInvitationPasswordForEmail(uniqueAddress(), reset.id, NEW_PASSWORD)).toEqual({
        error: 'forbidden',
      })
      expect((await redeem(reset)).status).toBe(200)
    })

    it('compares each of the three values on its own', async () => {
      const who = await person()
      const somebody = await person()
      for (const change of [
        'subject_password_generation = subject_password_generation + 1',
        'subject_admin_generation = subject_admin_generation + 1',
        `subject_user_id = '${somebody.id}'`,
      ]) {
        const reset = await resetOf(who)
        // Both people have the same two numbers, except for what is changed here.
        await d.db.query(`UPDATE invitations SET ${change} WHERE id = $1`, [reset.id])
        if (change.startsWith('subject_user_id')) {
          // It is a reset for that person now, and never one for the holder of the address.
          expect((await redeem(reset)).status).toBe(200)
          expect((await accountOf(who.id)).hash).toBe(passwordHash)
          expect((await accountOf(somebody.id)).hash).not.toBe(passwordHash)
        } else {
          await expectRefused(reset, who.id)
        }
      }
    })
  })

  // ── What redeeming does ───────────────────────────────────────────────────

  describe('redeeming', () => {
    it('raises each generation once, with one UPDATE, and ends every session', async () => {
      const who = await person({ administrator: true })
      const administrator = await d.signIn(who.id)
      const session = await signedIn(who)
      expect([await adminSession(administrator), await memberSession(session)]).toEqual([200, 200])
      const reset = await resetOf(who)
      const before = await accountOf(who.id)
      d.statements.length = 0
      const log = capturePinoOutput()

      const answer = await redeem(reset)

      const text = log.lines.join('\n')
      const changed = log.records().filter(({ event }) => event === 'account_authority_changed')
      log.restore()
      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({
        passwordUpdated: true,
        reauthenticationRequired: true,
        userId: who.id,
        email: who.email,
        status: 'accepted',
      })
      expect(JSON.stringify(answer.body)).not.toMatch(/subject/)
      const after = await accountOf(who.id)
      expect(after).toMatchObject({
        password: raised(before.password),
        admin: raised(before.admin),
        version: raised(before.version),
      })
      expect(d.statements.filter(statement => /UPDATE users\b/.test(statement))).toHaveLength(1)
      expect([await adminSession(administrator), await memberSession(session)]).toEqual([401, 401])
      expect(changed).toMatchObject([
        {
          action: 'password_change',
          userId: who.id,
          actorKind: 'platform_user',
          actorId: who.id,
          generation: after.admin,
        },
      ])
      expect(text).not.toContain(who.email)
      expect((await memberSignIn(who.email, NEW_PASSWORD)).status).toBe(200)
      expect((await memberSignIn(who.email, PASSWORD)).status).toBe(401)
    })

    it('works once', async () => {
      const who = await person()
      const reset = await resetOf(who)
      expect((await redeem(reset)).status).toBe(200)
      await expectRefused(reset, who.id)
    })

    it('is refused when it has expired, or was revoked since the first look', async () => {
      const who = await person()
      const expired = await resetOf(who)
      await d.db.query(`UPDATE invitations SET expires_at = now() WHERE id = $1`, [expired.id])
      const { id, email } = expired
      expect(await setInvitationPasswordForEmail(email, id, NEW_PASSWORD)).toEqual({
        error: 'expired',
      })

      const revoked = await resetOf(who)
      const lock = stopBefore(text => text.includes(LOCK_OF_THE_PERSON))
      const redeeming = redeem(revoked)
      await Promise.race([lock.arrival, redeeming])
      await d.db.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [revoked.id])
      lock.release()
      expect(answerOf(await redeeming)).toEqual(NO_LONGER_VALID)
      expect((await accountOf(who.id)).hash).toBe(passwordHash)
    })

    it('compares the person as well, once it has the lock', async () => {
      const who = await person()
      const somebody = await person()
      const reset = await resetOf(who)
      const lock = stopBefore(text => text.includes(LOCK_OF_THE_PERSON))
      const redeeming = redeem(reset)
      await Promise.race([lock.arrival, redeeming])
      // Both people have the same two numbers.
      await d.db.query(`UPDATE invitations SET subject_user_id = $2 WHERE id = $1`, [
        reset.id,
        somebody.id,
      ])
      lock.release()
      expect(answerOf(await redeeming)).toEqual(NO_LONGER_VALID)
      expect((await accountOf(who.id)).hash).toBe(passwordHash)
      expect((await accountOf(somebody.id)).hash).toBe(passwordHash)
    })

    it('ends every other open reset of the person, and nobody else’s', async () => {
      const who = await person()
      const other = await person()
      const [byPerson, byAddress, foreign, reset] = [
        await resetOf(who),
        await oldResetOf(who),
        await resetOf(other),
        await resetOf(who),
      ]
      // As one that went to an address of before.
      await d.db.query('UPDATE invitations SET email = $2 WHERE id = $1', [
        byPerson.id,
        uniqueAddress(),
      ])

      expect((await redeem(reset)).status).toBe(200)

      const statuses = []
      for (const each of [byPerson, byAddress, foreign, reset])
        statuses.push((await resetNow(each)).status)
      expect(statuses).toEqual(['revoked', 'revoked', 'pending', 'accepted'])
    })

    it('hashes the password before the transaction that locks the person', async () => {
      const who = await person()
      const reset = await resetOf(who)
      d.statements.length = 0
      const count = (text: string) => d.statements.filter(each => each === text).length
      const inTransaction: boolean[] = []
      const hash = bcrypt.hash.bind(bcrypt) as (password: string, cost: number) => Promise<string>
      const spy = vi.spyOn(bcrypt, 'hash').mockImplementation((async (
        password: string,
        cost: number
      ) => {
        inTransaction.push(count('BEGIN') !== count('COMMIT') + count('ROLLBACK'))
        return hash(password, cost)
      }) as typeof bcrypt.hash)
      try {
        expect((await redeem(reset)).status).toBe(200)
      } finally {
        spy.mockRestore()
      }
      expect(inTransaction).toEqual([false])
      const lock = d.statements.findIndex(text => text.includes(LOCK_OF_THE_PERSON))
      const row = d.statements.findIndex(text => text.includes('FOR UPDATE OF i'))
      expect(lock).toBeGreaterThan(-1)
      expect(row).toBeGreaterThan(lock)
    })

    it('is refused for now while somebody else holds the person, and can be repeated', async () => {
      const who = await person()
      const reset = await resetOf(who)
      const holder = await transaction()
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [who.id])
      d.waitForLocks(50)

      const answer = await redeem(reset)

      expect(answerOf(answer)).toEqual(TRY_AGAIN_LATER)
      expect(answer.headers['retry-after']).toBe('2')
      expect((await resetNow(reset)).status).toBe('pending')
      await holder.query('ROLLBACK')
      expect((await redeem(reset)).status).toBe(200)
    })

    it('says so when nobody knows whether it was written, and can be repeated', async () => {
      const who = await person()
      const reset = await resetOf(who)
      const redeeming = await untilCommit(NEW_HASH, () => redeem(reset))
      const { pathname } = new URL(d.owner().options.connectionString!)
      const ended = await adminPool.query(
        `SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity
          WHERE datname = $1 AND state = 'idle in transaction'`,
        [pathname.slice(1)]
      )
      expect(ended.rows).toEqual([{ ended: true }])
      redeeming.commit()

      expect(answerOf(await redeeming.result)).toEqual({
        status: 503,
        body: { error: 'recovery_outcome_unknown', retryAfterSeconds: 2 },
      })
      expect((await accountOf(who.id)).hash).toBe(passwordHash)
      expect((await redeem(reset)).status).toBe(200)
    })

    it('works with a session of the same person, and not with one of somebody else', async () => {
      const who = await person()
      const other = await person()
      const reset = await resetOf(who)
      const withSession = async (by: Person) => {
        await budgetsStartOver()
        return request(members)
          .post('/external/invitations/password')
          .set('x-user-session-token', await signedIn(by))
          .send({
            userId: by.id,
            email: who.email,
            invitationId: reset.id,
            password: NEW_PASSWORD,
          })
      }
      const before = await accountOf(other.id)
      expect(answerOf(await withSession(other))).toEqual({
        status: 403,
        body: { error: 'forbidden' },
      })
      expect(await accountOf(other.id)).toEqual(before)
      expect((await resetNow(reset)).status).toBe('pending')
      expect((await withSession(who)).status).toBe(200)
    })
  })

  // ── Resets from before ────────────────────────────────────────────────────

  describe('a reset that names nobody', () => {
    it('is no longer valid with unified accounts', async () => {
      const who = await person()
      await expectRefused(await oldResetOf(who), who.id)
    })

    it('waits while it cannot be verified who administers', async () => {
      const who = await person()
      const reset = await oldResetOf(who)
      for (const floor of ['damaged', 'canonical'] as const) {
        d.mountFloor(floor)
        await d.record('legacy')
        await expectRefused(reset, who.id, TRY_AGAIN_LATER)
      }
      expect((await redeem(reset)).headers['retry-after']).toBe('2')
    })
  })

  /** The record says unified accounts. Members go on, as in a deployment with old ones. */
  describe('while the release floor is missing', () => {
    beforeEach(() => d.mountFloor('absent'))

    const changePassword = async (who: Person) =>
      own(who.id, await signedIn(who), PASSWORD, `${NEW_PASSWORD}-own`)

    it('a former holder of an address does not get the account that has it now', async () => {
      const former = await person()
      const reset = await oldResetOf(former)
      await setAddress(former.id, uniqueAddress())
      const administrator = await person({ administrator: true, email: former.email })

      await expectRefused(reset, administrator.id, TRY_AGAIN_LATER)
      expect((await redeem(reset)).headers['retry-after']).toBe('2')

      d.mountFloor('canonical')
      await expectRefused(reset, administrator.id)
      const signIn = await request(app)
        .post('/api/v1/admin/auth/login')
        .set('X-Forwarded-For', '192.0.2.32')
        .send({ username: administrator.email, password: NEW_PASSWORD })
      expect(signIn.status).toBe(401)
    })

    it('a reset names nobody, and is not redeemed before or after a new password', async () => {
      const who = await person()
      const reset = await resetOf(who)
      expect(reset.subject).toBeNull()
      await expectRefused(reset, who.id, TRY_AGAIN_LATER)
      expect((await changePassword(who)).status).toBe(200)
      await expectRefused(reset, who.id, TRY_AGAIN_LATER)
      d.mountFloor('canonical')
      await expectRefused(reset, who.id)
    })

    it('a reset that names somebody is compared', async () => {
      const who = await person()
      d.mountFloor('canonical')
      const [dead, good] = [await resetOf(who), await resetOf(await person())]
      expect((await changePassword(who)).status).toBe(200)
      d.mountFloor('absent')
      await expectRefused(dead, who.id)
      expect((await redeem(good)).status).toBe(200)
    })

    it('a reset that has been used or has expired says so', async () => {
      const who = await person()
      const [used, expired] = [await oldResetOf(who), await oldResetOf(who)]
      await d.db.query(`UPDATE invitations SET status = 'accepted' WHERE id = $1`, [used.id])
      await d.db.query('UPDATE invitations SET expires_at = now() WHERE id = $1', [expired.id])
      for (const [{ id, email }, error] of [
        [used, 'not_pending'],
        [expired, 'expired'],
      ] as const) {
        expect(await setInvitationPasswordForEmail(email, id, NEW_PASSWORD)).toEqual({ error })
      }
    })

    it('a record that is lost refuses as well', async () => {
      const who = await person()
      const reset = await oldResetOf(who)
      await d.db.query('DELETE FROM identity_authority')
      await expectRefused(reset, who.id, TRY_AGAIN_LATER)
    })
  })

  describe('while it cannot be verified who administers', () => {
    beforeEach(() => d.record('legacy'))

    it('a reset still names the person, and is redeemed, which ends the others', async () => {
      const who = await person()
      const other = await resetOf(who)
      const reset = await resetOf(who)
      expect(reset.subject).toBe(who.id)
      expect((await redeem(reset)).status).toBe(200)
      expect((await resetNow(other)).status).toBe('revoked')
      expect((await accountOf(who.id)).hash).not.toBe(passwordHash)
    })

    it('it is still compared', async () => {
      const who = await person()
      const reset = await resetOf(who)
      await setPassword(who.id)
      await d.db.query('UPDATE users SET name = NULL, email = $2 WHERE id = $1', [
        who.id,
        uniqueAddress(),
      ])
      await setAddress(who.id, who.email)
      await expectRefused(reset, who.id)
    })
  })

  // ── Between the draft and the link ────────────────────────────────────────

  describe('while the mail is on its way', () => {
    const anotherAddressAndBack = async (who: Person) => {
      await setAddress(who.id, uniqueAddress())
      await setAddress(who.id, who.email)
      return { status: 200 }
    }

    it.each([
      ...changes,
      { name: 'another address and back', administrator: false, run: anotherAddressAndBack },
      // This raises the generation of the password alone, and a promotion the other one.
      { name: 'a sign-out everywhere', administrator: false, run: signOutEverywhere },
    ])('$name ends the reset, and the answer is the same', async ({ administrator, run }) => {
      const by = await d.administrator()
      const who = await person({ administrator })
      let changed = 0
      mail.meanwhile = async () => {
        changed = (await run(who, by)).status
      }

      expect(answerOf(await ask(who.email))).toEqual(REQUESTED)

      expect(changed).toBe(200)
      const [reset] = await resetsTo(who.email)
      expect(reset).toMatchObject({ subject: who.id, status: 'revoked' })
      await expectRefused(reset!, who.id, { status: 403, body: { error: 'forbidden' } })
    })

    it('a person who is deleted takes the reset along, and the answer is the same', async () => {
      const who = await person()
      mail.meanwhile = () => d.db.query('DELETE FROM users WHERE id = $1', [who.id])
      expect(answerOf(await ask(who.email))).toEqual(REQUESTED)
      expect(mail.sent).toHaveLength(1)
      expect(await resetsTo(who.email)).toEqual([])
    })

    it('a mail that fails leaves no reset that anybody could redeem', async () => {
      const who = await person()
      mail.meanwhile = () => {
        throw new Error('the mail is down')
      }
      expect((await ask(who.email)).status).toBe(500)
      expect(await resetsTo(who.email)).toMatchObject([{ status: 'draft' }])
    })
  })

  // ── What an answer says ───────────────────────────────────────────────────

  describe('the answers', () => {
    it('do not say whether an address has an account, and which', async () => {
      const by = await d.administrator()
      const retired = await person()
      expect((await d.retire(by, retired.id)).status).toBe(200)
      const addresses = [
        (await person()).email,
        (await person({ administrator: true })).email,
        (await person({ hash: null })).email,
        retired.email,
        uniqueAddress('nobody'),
        'a\0@example.test',
        '\u212a@example.test',
      ]
      const answers = []
      for (const address of addresses) {
        await budgetsStartOver()
        const profile = await ask(address)
        await budgetsStartOver()
        const controlUi = await askInControlUi(address)
        answers.push(
          [profile, controlUi].map(answer => ({
            ...answerOf(answer),
            headers: Object.keys(answer.headers).sort(),
          }))
        )
      }
      expect(answers[0]).toMatchObject([REQUESTED, { ...REQUESTED, status: 202 }])
      for (const answer of answers) expect(answer).toEqual(answers[0])
      expect(await resetsTo(retired.email)).toEqual([])
    })

    it('to a dead link are the same for every state that it is not for', async () => {
      const by = await d.administrator()
      const refusals = []
      for (const { administrator, run } of changes) {
        const who = await person({ administrator })
        const reset = await resetOf(who)
        await run(who, by)
        await openAgain(reset)
        const { status, body, headers } = await redeem(reset)
        refusals.push({ status, body: body as unknown, headers: Object.keys(headers).sort() })
      }
      for (const refusal of refusals) expect(refusal).toEqual(refusals[0])
      expect(refusals[0]).toMatchObject(NO_LONGER_VALID)
    })

    it('to a link of somebody who was removed are those to every revoked link', async () => {
      const by = await d.administrator()
      const [removed, who] = [await person(), await person()]
      const reset = await resetOf(removed)
      expect((await d.retire(by, removed.id)).status).toBe(200)
      expect((await resetNow(reset)).status).toBe('revoked')
      // The other one is revoked because the person has redeemed another reset.
      const other = await resetOf(who)
      expect((await redeem(await resetOf(who))).status).toBe(200)
      expect((await resetNow(other)).status).toBe('revoked')
      for (const link of [reset, other]) {
        expect(answerOf(await redeem(link))).toEqual({ status: 403, body: { error: 'forbidden' } })
      }
    })

    it('to a dead link need no hash and nobody else’s turn', async () => {
      const who = await person()
      const [dead, used] = [await resetOf(who), await resetOf(who)]
      expect((await redeem(used)).status).toBe(200)
      await openAgain(dead)
      const hash = vi.spyOn(bcrypt, 'hash')
      try {
        for (const link of [dead, used]) {
          d.statements.length = 0
          await expectRefused(link, who.id)
          expect(d.statements.filter(text => text.includes('password_verification_work'))).toEqual(
            []
          )
        }
        expect(hash).not.toHaveBeenCalled()
      } finally {
        hash.mockRestore()
      }
    })
  })

  // ── Races ─────────────────────────────────────────────────────────────────

  describe('at the same time as', () => {
    it.each(changes)('$name, which is first', async ({ administrator, statement, run }) => {
      const by = await d.administrator()
      const who = await person({ administrator })
      const reset = await resetOf(who)
      const change = await untilCommit(statement, () => run(who, by))

      const redeeming = redeem(reset)
      await lockAwaited()
      change.commit()

      expect((await change.result).status).toBe(200)
      const { hash } = await accountOf(who.id)
      expect(answerOf(await redeeming)).toEqual(NO_LONGER_VALID)
      expect((await accountOf(who.id)).hash).toBe(hash)
    })

    it.each(changes)('$name, which is second', async ({ administrator, tooLate, run }) => {
      const by = await d.administrator()
      const who = await person({ administrator })
      const reset = await resetOf(who)
      const redeeming = await untilCommit(NEW_HASH, () => redeem(reset))

      const change = run(who, by)
      await lockAwaited()
      redeeming.commit()

      expect((await redeeming.result).status).toBe(200)
      // It was meant for the account as it was before.
      expect((await change).status).toBe(tooLate)
      expect((await memberSignIn(who.email, NEW_PASSWORD)).status).toBe(200)
    })

    it('a new address, which is first, also when it is changed back', async () => {
      for (const changedBack of [false, true]) {
        const who = await person()
        const reset = await resetOf(who)
        const change = await transaction()
        await setAddress(who.id, uniqueAddress(), change)
        if (changedBack) await setAddress(who.id, who.email, change)
        const redeeming = redeem(reset)
        await lockAwaited()
        await change.query('COMMIT')
        expect(answerOf(await redeeming)).toEqual(NO_LONGER_VALID)
        expect((await accountOf(who.id)).hash).toBe(passwordHash)
      }
    })

    it('a new address, which is second', async () => {
      const who = await person()
      const reset = await resetOf(who)
      const redeeming = await untilCommit(NEW_HASH, () => redeem(reset))
      const change = setAddress(who.id, uniqueAddress())
      await lockAwaited()
      redeeming.commit()
      expect((await redeeming.result).status).toBe(200)
      await change
      expect((await accountOf(who.id)).hash).not.toBe(passwordHash)
    })

    it('a new address, while the reset is asked for', async () => {
      const who = await person()
      const change = await transaction()
      await setAddress(who.id, uniqueAddress(), change)
      const asking = Promise.resolve(ask(who.email))
      await lockAwaited()
      await change.query('COMMIT')
      expect(answerOf(await asking)).toEqual(REQUESTED)
      expect(await resetsTo(who.email)).toEqual([])
      expect(mail.sent).toEqual([])
    })

    it('an address that goes to somebody else, while the reset is asked for', async () => {
      const who = await person()
      const later = await person()
      // Between the look for the person and the lock on their row.
      const insert = stopBefore(text => text === 'BEGIN')
      const asking = Promise.resolve(ask(who.email))
      await insert.arrival
      await setAddress(who.id, uniqueAddress())
      await setAddress(later.id, who.email)
      insert.release()
      expect(answerOf(await asking)).toEqual(REQUESTED)
      expect(await resetsTo(who.email)).toEqual([])
      expect(mail.sent).toEqual([])
    })

    it('a new password that is not committed when the link becomes valid', async () => {
      const who = await person()
      const change = await transaction()
      mail.meanwhile = async () => {
        await updateActivePasswordHash(change as never, who.id, passwordHash)
      }
      // The mail has gone out, so this waits for nobody.
      expect(answerOf(await ask(who.email))).toEqual(REQUESTED)
      const [reset] = await resetsTo(who.email)
      expect(reset!.status).toBe('pending')
      await change.query('COMMIT')
      await expectRefused(reset!, who.id)
    })

    it('somebody who holds the person when the link becomes valid', async () => {
      const who = await person()
      const holder = await transaction()
      mail.meanwhile = () => holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [who.id])
      expect(answerOf(await ask(who.email))).toEqual(REQUESTED)
      const [reset] = await resetsTo(who.email)
      expect(reset!.status).toBe('pending')
      await holder.query('ROLLBACK')
      expect((await redeem(reset!)).status).toBe(200)
    })

    it('a removal that has ended the open resets when the link becomes valid', async () => {
      const by = await d.administrator()
      const who = await person()
      let removal!: Awaited<ReturnType<typeof untilCommit<{ status: number }>>>
      mail.meanwhile = async () => {
        removal = await untilCommit(REVOKED_RESETS, () => d.retire(by, who.id))
      }
      const asking = Promise.resolve(ask(who.email))
      await lockAwaited()
      removal.commit()
      expect((await removal.result).status).toBe(200)
      expect(answerOf(await asking)).toEqual(REQUESTED)
      expect(await resetsTo(who.email)).toMatchObject([{ status: 'revoked' }])
    })

    it('a removal that ends the open resets after the link has become valid', async () => {
      const by = await d.administrator()
      const who = await person()
      let revoking!: ReturnType<typeof stopBefore>
      let removal!: Promise<{ status: number }>
      mail.meanwhile = async () => {
        // It has changed the person, and not come to their resets yet.
        revoking = stopBefore(text => REVOKED_RESETS.test(text))
        removal = d.retire(by, who.id)
        await Promise.race([revoking.arrival, removal])
      }
      expect(answerOf(await ask(who.email))).toEqual(REQUESTED)
      expect(await resetsTo(who.email)).toMatchObject([{ status: 'pending' }])
      revoking.release()
      expect((await removal).status).toBe(200)
      expect(await resetsTo(who.email)).toMatchObject([{ status: 'revoked' }])
    })
  })

  // ── Control UI ────────────────────────────────────────────────────────────

  describe('asked for in Control UI', () => {
    it('is the reset of the member account, with its mail', async () => {
      const who = await person({ administrator: true })

      expect(answerOf(await askInControlUi(`  ${who.email.toUpperCase()} `))).toEqual({
        status: 202,
        body: { requested: true },
      })

      const [reset] = await resetsTo(who.email)
      expect(reset).toMatchObject({ subject: who.id, status: 'pending' })
      expect(mail.sent).toEqual([
        { email: who.email, token: reset!.token, purpose: 'password_reset' },
      ])
      expect(mail.sentToOldAdministrators).toEqual([])
      expect((await redeem(reset!)).status).toBe(200)
      const signIn = await request(app)
        .post('/api/v1/admin/auth/login')
        .set('X-Forwarded-For', '192.0.2.31')
        .send({ username: who.email, password: NEW_PASSWORD })
      expect(signIn.status).toBe(200)
    })

    it('sends nothing without an address', async () => {
      for (const username of ['', '   ', 'an-old-name']) {
        expect(answerOf(await askInControlUi(username))).toEqual({
          status: 202,
          body: { requested: true },
        })
      }
      expect(mail.sent).toEqual([])
    })

    it('counts for the limit that the address has in Profile UI', async () => {
      const known = (await person()).email
      for (const address of [known, uniqueAddress('nobody')]) {
        await budgetsStartOver()
        for (let time = 0; time < 5; time += 1) {
          // From another network each time, so that no other limit is reached.
          expect((await askInControlUi(address, `192.0.2.${40 + time}`)).status).toBe(202)
        }
        expect((await ask(address)).status).toBe(429)
        expect((await askInControlUi(address, '192.0.2.50')).status).toBe(429)
        expect((await askInControlUi(uniqueAddress(), '192.0.2.50')).status).toBe(202)
      }
      const buckets = await d.db.query('SELECT bucket_key FROM rate_limit_buckets')
      expect(JSON.stringify(buckets.rows)).not.toContain('@')
    })

    it('has the limits of the route in front', async () => {
      const { email } = await person()
      expect((await askInControlUi(email)).status).toBe(202)
      const { rows } = await d.db.query(
        `SELECT split_part(bucket_key, ':', 1) AS bucket FROM rate_limit_buckets ORDER BY 1`
      )
      expect(rows).toEqual([
        { bucket: 'control-admin-public' },
        { bucket: 'control-admin-public-ip' },
        { bucket: 'profile_password_reset' },
      ])
      await d.db.query(
        `UPDATE rate_limit_buckets SET count = 1000000 WHERE bucket_key LIKE 'control-admin-public:%'`
      )
      expect((await askInControlUi(email)).status).toBe(429)
      const { rows: counted } = await d.db.query(
        `SELECT count::int AS count FROM rate_limit_buckets
          WHERE bucket_key LIKE 'profile_password_reset:%'`
      )
      expect(counted).toEqual([{ count: 1 }])
    })

    it('closes the two steps of an old administrator account', async () => {
      for (const step of ['validate', 'complete']) {
        const answer = await request(app)
          .post(`/api/v1/admin/auth/password-reset/${step}`)
          .send({ token: 'fixture', email: uniqueAddress(), password: NEW_PASSWORD })
        expect(answerOf(answer)).toMatchObject({
          status: 503,
          body: { error: 'legacy_accounts_closed' },
        })
      }
    })

    it('is closed while it cannot be verified who administers, and counts nothing', async () => {
      const { email } = await person()
      await d.record('legacy')
      expect(answerOf(await askInControlUi(email))).toMatchObject({
        status: 503,
        body: { error: 'authority_unverifiable' },
      })
      expect(await d.rowsOf('rate_limit_buckets', 'true')).toEqual([])
      expect(await resetsTo(email)).toEqual([])
    })
  })

  // ── The own password in Profile UI ────────────────────────────────────────

  describe('the own password in Profile UI', () => {
    it('is changed with one UPDATE, which ends every session and every open reset', async () => {
      const who = await person({ administrator: true })
      const administrator = await d.signIn(who.id)
      const session = await signedIn(who)
      const reset = await resetOf(who)
      const before = await accountOf(who.id)
      d.statements.length = 0

      const lines = await d.loggedBy(async () => {
        expect(answerOf(await own(who.id, session, PASSWORD, NEW_PASSWORD))).toEqual({
          status: 200,
          body: { updated: true },
        })
      })

      const after = await accountOf(who.id)
      expect(after).toMatchObject({
        password: raised(before.password),
        admin: raised(before.admin),
        version: raised(before.version),
      })
      expect(d.statements.filter(text => /UPDATE users\b/.test(text))).toHaveLength(1)
      expect([await adminSession(administrator), await memberSession(session)]).toEqual([401, 401])
      expect(lines).toEqual([
        {
          action: 'password_change',
          userId: who.id,
          actorKind: 'platform_user',
          actorId: who.id,
          generation: after.admin,
        },
      ])
      await expectRefused(reset, who.id)
      expect((await memberSignIn(who.email, NEW_PASSWORD)).status).toBe(200)
    })

    it('is changed for somebody whose address has capitals and outer spaces', async () => {
      const who = await person({ email: ` ${uniqueAddress('Capitals').toUpperCase()}  ` })
      const session = await signedIn(who)
      expect((await own(who.id, session, PASSWORD, NEW_PASSWORD)).status).toBe(200)
      expect((await memberSignIn(who.email.trim(), NEW_PASSWORD)).status).toBe(200)
    })

    it('is not changed when the address has changed since the session was read', async () => {
      const who = await person()
      const session = await signedIn(who)
      const look = stopBefore(text => text.includes('AS "hasPassword"'))
      const changing = Promise.resolve(own(who.id, session, PASSWORD, NEW_PASSWORD))
      await Promise.race([look.arrival, changing])
      await setAddress(who.id, uniqueAddress())
      look.release()
      expect(answerOf(await changing)).toEqual({ status: 404, body: { error: 'not_found' } })
      expect((await accountOf(who.id)).hash).toBe(passwordHash)
    })

    it('is refused with a wrong password, which counts like a sign-in', async () => {
      const who = await person()
      const session = await signedIn(who)
      const key = createHash('sha256').update(who.email).digest('hex')
      const failures = async () => {
        const { rows } = await d.db.query(
          `SELECT cardinality(failures)::int AS count FROM password_identifier_state
            WHERE identifier_key = $1`,
          [key]
        )
        return (rows[0] as { count: number } | undefined)?.count ?? 0
      }
      expect(answerOf(await own(who.id, session, WRONG, NEW_PASSWORD))).toEqual({
        status: 401,
        body: { error: 'invalid_current_password' },
      })
      expect(await failures()).toBe(1)
      await memberSignIn(who.email, WRONG)
      expect(await failures()).toBe(2)
      expect((await accountOf(who.id)).hash).toBe(passwordHash)
      expect(await memberSession(session)).toBe(200)
    })

    it('is not changed when the account has changed since the check', async () => {
      const who = await person()
      const session = await signedIn(who)
      const lock = stopBefore(text => text.includes(LOCK_OF_THE_PERSON))
      const changing = Promise.resolve(own(who.id, session, PASSWORD, NEW_PASSWORD))
      await Promise.race([lock.arrival, changing])
      await setPassword(who.id)
      await setAddress(who.id, uniqueAddress())
      await setAddress(who.id, who.email)
      const lines = await d.loggedBy(async () => {
        lock.release()
        expect((await changing).status).toBe(409)
      })
      expect(lines).toEqual([])
      expect((await accountOf(who.id)).hash).toBe(passwordHash)
    })

    it('is refused for now while somebody else holds the person', async () => {
      const who = await person()
      const session = await signedIn(who)
      const lock = stopBefore(text => text.includes(LOCK_OF_THE_PERSON))
      const changing = Promise.resolve(own(who.id, session, PASSWORD, NEW_PASSWORD))
      await Promise.race([lock.arrival, changing])
      const holder = await transaction()
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [who.id])
      d.waitForLocks(50)
      lock.release()
      expect(answerOf(await changing)).toEqual(TRY_AGAIN_LATER)
    })

    it('tells somebody without a password that they have none', async () => {
      const who = await person({ hash: null })
      expect((await own(who.id, await signedIn(who), PASSWORD, NEW_PASSWORD)).status).toBe(409)
      expect(await d.rowsOf('password_identifier_state', 'cardinality(failures) > 5')).toEqual([])
    })

    it('goes on as before while it cannot be verified who administers', async () => {
      const who = await person()
      const session = await signedIn(who)
      await d.record('legacy')
      const lines = await d.loggedBy(async () => {
        expect((await own(who.id, session, PASSWORD, NEW_PASSWORD)).status).toBe(200)
      })
      expect(lines).toMatchObject([{ action: 'password_change', userId: who.id, generation: null }])
    })
  })

  // ── The password of an invitation ─────────────────────────────────────────

  describe('the recovery of an administrator from the command line', () => {
    const recover = ({ email }: Person, newHash: string | null) =>
      recoverAdministrator({
        deploymentId: 'fixture-deployment',
        email,
        reason: 'nobody can sign in',
        passwordHash: newHash,
      })

    it.each([
      ['somebody who is an administrator', true],
      ['somebody who is none any more', false],
    ])('ends the open resets of %s with a new password', async (_name, administrator) => {
      const who = await person({ administrator })
      const other = await person()
      const open = [await oldResetOf(who), await resetOf(who)]
      const ofSomebodyElse = await resetOf(other)

      expect(await recover(who, passwordHash)).toMatchObject({ outcome: 'changed', userId: who.id })

      for (const reset of open) {
        expect((await resetNow(reset)).status).toBe('revoked')
        await expectRefused(reset, who.id, { status: 403, body: { error: 'forbidden' } })
        // The new password alone refuses it, too.
        await openAgain(reset)
        await expectRefused(reset, who.id)
      }
      expect((await redeem(ofSomebodyElse)).status).toBe(200)
    })

    it('leaves the open resets without a new password', async () => {
      const administrator = await person({ administrator: true })
      const stillGood = await resetOf(administrator)
      expect(await recover(administrator, null)).toMatchObject({ outcome: 'already' })
      expect((await redeem(stillGood)).status).toBe(200)

      // Their rights have changed, so the one from before is not for this account any more.
      const member = await person()
      const fromBefore = await resetOf(member)
      expect(await recover(member, null)).toMatchObject({ outcome: 'changed' })
      expect(await resetNow(fromBefore)).toEqual(fromBefore)
      await expectRefused(fromBefore, member.id)
      expect((await redeem(await resetOf(member))).status).toBe(200)
    })
  })

  describe('the password of an accepted invitation', () => {
    async function invited(is: { stored?: string; invitedAs?: string } = {}) {
      const who = await person({ hash: null, email: is.stored })
      const { rows } = await d.db.query(
        `INSERT INTO invitations (email, invitee_name, role, status, purpose, accepted_at,
                                  accepted_user_id, expires_at)
         VALUES ($1, 'Fixture', 'member', 'accepted', 'member_invitation', now(), $2,
                 now() + interval '1 day')
         RETURNING id::text AS id`,
        [is.invitedAs ?? who.email, who.id]
      )
      const invitationId = (rows[0] as { id: string }).id
      const session = await signedIn(who)
      const set = () =>
        request(members)
          .post('/external/invitations/password')
          .set('x-user-session-token', session)
          .send({ userId: who.id, email: who.email, invitationId, password: NEW_PASSWORD })
      return { ...who, invitationId, set }
    }

    it('is hashed first, set with one UPDATE under the lock of the person, and logged', async () => {
      const who = await invited()
      const before = await accountOf(who.id)
      d.statements.length = 0
      const lines = await d.loggedBy(async () => {
        expect((await who.set()).status).toBe(200)
      })
      const after = await accountOf(who.id)
      expect(after).toMatchObject({
        password: raised(before.password),
        admin: raised(before.admin),
      })
      expect(d.statements.filter(text => /UPDATE users\b/.test(text))).toHaveLength(1)
      const lock = d.statements.findIndex(text => text.includes(LOCK_OF_THE_PERSON))
      const row = d.statements.findIndex(text => text.includes('password_hash, lifecycle_state'))
      expect(lock).toBeGreaterThan(-1)
      expect(row).toBeGreaterThan(lock)
      expect(lines).toEqual([
        {
          action: 'password_change',
          userId: who.id,
          actorKind: 'platform_user',
          actorId: who.id,
          generation: after.admin,
        },
      ])
      expect((await memberSignIn(who.email, NEW_PASSWORD)).status).toBe(200)
    })

    it.each([
      [
        'the account',
        (typed: string) => ({ stored: ` ${typed.toUpperCase()} `, invitedAs: typed }),
      ],
      ['the invitation', (typed: string) => ({ stored: typed, invitedAs: ` ${typed} ` })],
    ])('is set when %s has the address in another spelling', async (_name, spelled) => {
      const typed = uniqueAddress('spelled')
      const who = await invited(spelled(typed))
      expect((await who.set()).status).toBe(200)
      expect((await memberSignIn(typed, NEW_PASSWORD)).status).toBe(200)
    })

    it('is not set with the invitation of another address', async () => {
      const who = await invited({ invitedAs: uniqueAddress() })
      expect(answerOf(await who.set())).toEqual({ status: 403, body: { error: 'forbidden' } })
      expect((await accountOf(who.id)).hash).toBeNull()
    })

    it('is refused under the lock when there is one meanwhile, or no invitation', async () => {
      const refusals: Array<[string, (id: string, invitationId: string) => unknown, string]> = [
        ['another password', id => setPassword(id), 'password_already_set'],
        [
          'a revoked invitation',
          (_id, invitationId) =>
            d.db.query(`UPDATE invitations SET status = 'revoked' WHERE id = $1`, [invitationId]),
          'invitation_not_accepted',
        ],
      ]
      for (const [, change, error] of refusals) {
        const who = await invited()
        const lock = stopBefore(text => text.includes(LOCK_OF_THE_PERSON))
        const setting = Promise.resolve(who.set())
        await Promise.race([lock.arrival, setting])
        await change(who.id, who.invitationId)
        const before = await accountOf(who.id)
        const lines = await d.loggedBy(async () => {
          lock.release()
          expect(answerOf(await setting)).toEqual({ status: 409, body: { error } })
        })
        expect(lines).toEqual([])
        expect(await accountOf(who.id)).toEqual(before)
      }
    })

    it('goes on as before while it cannot be verified who administers', async () => {
      const who = await invited()
      await d.record('legacy')
      d.statements.length = 0
      const lines = await d.loggedBy(async () => {
        expect((await who.set()).status).toBe(200)
      })
      expect(lines).toMatchObject([{ action: 'password_change', userId: who.id, generation: null }])
      expect(d.statements.filter(text => text.includes(LOCK_OF_THE_PERSON))).toEqual([])
    })
  })

  // ── The spelling of an address ────────────────────────────────────────────

  describe('somebody whose address is stored with capitals and outer spaces', () => {
    type SignedIn = { token: string; me: { id: string; teamId: string | null } }

    async function spelled() {
      const typed = uniqueAddress('spelled')
      const { id } = await person({ email: ` ${typed.toUpperCase()} ` })
      return { id, typed }
    }

    async function teamOf(...members: string[]): Promise<string> {
      const id = randomUUID()
      await d.db.query(`INSERT INTO teams (id, name) VALUES ($1::uuid, 'Fixture ' || $1::text)`, [
        id,
      ])
      for (const member of members) {
        await d.db.query(
          `INSERT INTO team_members (team_id, user_id, role, status)
           VALUES ($1, $2, 'member', 'active')`,
          [id, member]
        )
      }
      return id
    }

    /** `accountId` is null for one that names nobody: a deleted account, or a very old row. */
    async function acceptedInvitation(
      email: string,
      teamId: string,
      accountId: string | null
    ): Promise<string> {
      const { rows } = await d.db.query(
        `INSERT INTO invitations (team_id, email, invitee_name, role, status, purpose, accepted_at,
                                  expires_at, accepted_user_id)
         VALUES ($1, $2, 'Fixture', 'member', 'accepted', 'member_invitation', now(),
                 now() + interval '1 day', $3)
         RETURNING id::text AS id`,
        [teamId, email, accountId]
      )
      return (rows[0] as { id: string }).id
    }

    async function signIn(email: string): Promise<SignedIn> {
      const answer = await memberSignIn(email, PASSWORD)
      expect(answer.status).toBe(200)
      return answer.body as SignedIn
    }

    it('gets the team of the invitation that they accepted when they sign in', async () => {
      const { id, typed } = await spelled()
      const teamId = await teamOf()
      await acceptedInvitation(typed, teamId, id)
      const ofNobody = await acceptedInvitation(typed, await teamOf(), null)

      expect((await signIn(typed)).me).toMatchObject({ id, teamId })

      const teams = await d.rowsOf('team_members', 'user_id = $1', [id])
      expect(teams).toMatchObject([{ team_id: teamId, role: 'member', status: 'active' }])
      const [invitation] = await d.rowsOf('invitations', 'id = $1', [ofNobody])
      expect(invitation).toMatchObject({ status: 'accepted', accepted_user_id: null })
    })

    it('starts in the team of the invitation that they accepted', async () => {
      const { id, typed } = await spelled()
      await teamOf(id)
      const invitedTo = await teamOf(id)
      await acceptedInvitation(typed, invitedTo, id)
      expect((await signIn(typed)).me.teamId).toBe(invitedTo)
    })

    it('does not start in the team of an invitation to their address that names nobody', async () => {
      const typed = uniqueAddress('exact')
      const { id } = await person({ email: typed })
      const first = await teamOf(id)
      const second = await teamOf(id)
      await acceptedInvitation(typed, second, null)
      expect((await signIn(typed)).me.teamId).toBe(first)
      await acceptedInvitation(typed, second, id)
      expect((await signIn(typed)).me.teamId).toBe(second)
    })

    it('with old accounts starts in that team all the same', async () => {
      await d.use('old')
      await budgetsStartOver()
      const typed = uniqueAddress('exact')
      const { id } = await person({ email: typed })
      await teamOf(id)
      const second = await teamOf(id)
      await acceptedInvitation(typed, second, null)
      expect((await signIn(typed)).me.teamId).toBe(second)
    })

    it('gets nothing from an invitation to a mailbox that only looks like theirs', async () => {
      const typed = uniqueAddress('kiwi')
      const { id } = await person({ email: typed })
      // lower() makes a k of the Kelvin sign.
      const lookalike = typed.replace('k', '\u212A')
      const folded = await d.db.query('SELECT lower($1) = $2 AS same', [lookalike, typed])
      expect(folded.rows).toEqual([{ same: true }])
      await acceptedInvitation(lookalike, await teamOf(), id)

      expect((await signIn(typed)).me.teamId).toBeNull()
      expect(await d.rowsOf('team_members', 'user_id = $1', [id])).toEqual([])

      const teamId = await teamOf()
      await acceptedInvitation(` ${typed.toUpperCase()} `, teamId, id)
      expect((await signIn(typed)).me.teamId).toBe(teamId)
      expect(await d.rowsOf('team_members', 'user_id = $1', [id])).toHaveLength(1)
    })

    it('with letters outside ASCII still gets the team of an accepted invitation', async () => {
      const typed = uniqueAddress('\u00fcber')
      const { id } = await person({ email: typed })
      const teamId = await teamOf()
      await acceptedInvitation(typed.replace('\u00fc', '\u00dc'), teamId, id)
      expect((await signIn(typed)).me).toMatchObject({ id, teamId })
    })

    describe.each(['v1', 'v2'])('with a session of the contract %s', contract => {
      async function exchange(email?: string) {
        const { id, typed } = await spelled()
        const teamId = await teamOf(id)
        const token = contract === 'v1' ? (await signIn(typed)).token : await d.desktopSession(id)
        return request(members)
          .post('/external/auth/session-token')
          .set('x-user-session-token', token)
          .send({ userId: id, email: email ?? typed, teamId, role: 'member' })
      }

      it('gets a token for their team', async () => {
        const answer = await exchange()
        expect(answer.status).toBe(200)
        const { token } = answer.body as { token: string }
        expect(await memberSession(token)).toBe(200)
      })

      it('gets none with the address of somebody else', async () => {
        expect((await exchange(uniqueAddress())).status).toBe(401)
      })
    })
  })

  // ── Old accounts ──────────────────────────────────────────────────────────

  describe('with old accounts', () => {
    beforeEach(async () => {
      await d.use('old')
      await budgetsStartOver()
    })

    it('a reset names nobody and works as before, with no statement more', async () => {
      const who = await person()
      const reset = await resetOf(who)
      expect(reset).toMatchObject({ subject: null, password: null, admin: null })
      await setPassword(who.id)
      const lines = await d.loggedBy(async () => {
        expect((await redeem(reset)).status).toBe(200)
        const { password } = await accountOf(who.id)
        expect(password).not.toBe('1')
        const session = await signedIn(who)
        expect((await own(who.id, session, NEW_PASSWORD, PASSWORD)).status).toBe(200)
      })
      expect(lines).toEqual([])
      const asked = d.statements.filter(text => text.includes(AUTHORITY))
      // Only the look for the reset, which was there before, reads it along.
      expect(asked).toHaveLength(1)
      expect(asked[0]).toContain('FROM invitations i')
      expect(d.statements.filter(text => text.includes(LOCK_OF_THE_PERSON))).toEqual([])
    })

    it('a reset that names somebody is compared all the same', async () => {
      const named = async (who: Person) => {
        const reset = await oldResetOf(who)
        await d.db.query(
          `UPDATE invitations
              SET subject_user_id = person.id,
                  subject_password_generation = person.password_auth_generation,
                  subject_admin_generation = person.admin_authority_generation
             FROM users person
            WHERE invitations.id = $1 AND person.id = $2`,
          [reset.id, who.id]
        )
        return resetNow(reset)
      }
      const who = await person()
      const reset = await named(who)
      await setAddress(who.id, uniqueAddress())
      await setAddress(who.id, who.email)
      await expectRefused(reset, who.id)
      expect((await redeem(await named(who))).status).toBe(200)
      expect((await memberSignIn(who.email, NEW_PASSWORD)).status).toBe(200)
    })

    it('Control UI sends the reset of the old administrator account', async () => {
      const { id } = await d.oldAdministrator()
      const member = await person()
      expect((await askInControlUi(`fixture-${id}`)).status).toBe(202)
      expect((await askInControlUi(member.email)).status).toBe(202)
      expect(mail.sentToOldAdministrators).toEqual([`fixture-${id}@example.test`])
      expect(mail.sent).toEqual([])
      expect(await d.rowsOf('rate_limit_buckets', `bucket_key LIKE 'profile%'`)).toEqual([])
    })
  })
})
