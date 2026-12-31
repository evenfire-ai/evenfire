import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import bcrypt from 'bcryptjs'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, initDb } from '../src/db.js'
import {
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const PASSWORD = `fixture-${randomUUID()}`
const WRONG = `fixture-${randomUUID()}`
const NAME = 'Fixture Owner Zanzibar'

const NOT_VERIFIED = { status: 409, body: { error: 'setup_account_not_verified' } }
const UNAVAILABLE = { status: 409, body: { error: 'setup_unavailable' } }
const INCOMPLETE = { status: 503, body: { error: 'Initial admin setup is incomplete; retry' } }

const LAST_STEP = 'complete_first_setup'
/** What the check of a password keeps for itself. It is there whatever comes of the request. */
const isPasswordBudget = (table: string) => table.startsWith('password_')

const uniqueAddress = (local = 'fixture-zanzibar') =>
  `${local}-${randomUUID().slice(0, 8)}@example.test`
const answerOf = ({ status, body }: request.Response) => ({ status, body: body as unknown })
const cookiesOf = (response: request.Response) =>
  (response.headers['set-cookie'] as unknown as string[] | undefined) ?? []

describeRealPostgres('the first administrator of an installation with unified accounts', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let deployments: DesignationDeployments
  let app: Express
  let memberHash: string
  let floors: string
  let log: PinoOutputCapture
  /** What the log must not have after a test. */
  let secrets: string[] = []
  const linking = config.desktopGfsOperatorLinkingEnabled

  beforeAll(async () => {
    memberHash = await bcrypt.hash(PASSWORD, 12)
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    deployments = await createDesignationDeployments(databases, 'first_setup')
    app = createApp(deployments.gateway as never)
    floors = await mkdtemp(join(tmpdir(), 'first-setup-floor-'))
  }, 180_000)

  afterAll(async () => {
    try {
      config.desktopGfsOperatorLinkingEnabled = linking
      await deployments?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await deployments.use('unified')
    await reopen()
    await deployments.db.query('DELETE FROM password_verification_work')
    await deployments.db.query('TRUNCATE password_verification_pace')
    config.desktopGfsOperatorLinkingEnabled = false
    deployments.statements.length = 0
    secrets = [PASSWORD, WRONG, NAME, memberHash, 'zanzibar', '$2b$', '$2a$']
    log = capturePinoOutput()
  })

  afterEach(() => {
    const written = log.lines.join('\n').toLowerCase()
    log.restore()
    for (const secret of secrets) expect(written).not.toContain(secret.toLowerCase())
  })

  // ── What there is ───────────────────────────────────────────────────────────

  /** As before the first setup: it is pending, and nobody is an administrator. */
  async function reopen() {
    await deployments.db.query('UPDATE users SET is_administrator = false WHERE is_administrator')
    await deployments.db.query('DELETE FROM identity_authority')
    await deployments.db.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, 'canonical', 'setup_pending', $1)`,
      [DEPLOYMENT]
    )
  }

  const record = async () =>
    (
      await deployments.db.query(
        'SELECT setup_state AS state, setup_receipt AS receipt FROM identity_authority'
      )
    ).rows[0] as { state: string; receipt: Row | null }

  async function member(
    is: { email?: string; hash?: string | null; name?: string | null } = {}
  ): Promise<{ id: string; email: string }> {
    const { email = uniqueAddress(), hash = memberHash, name = 'Known Member' } = is
    const { rows } = await deployments.db.query(
      'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id::text AS id',
      [email, name, hash]
    )
    return { id: (rows[0] as { id: string }).id, email }
  }

  /** Retires a member as the product does it: with a recorded operation. */
  async function retire(id: string) {
    const { rows } = await deployments.db.query(
      `INSERT INTO desktop_user_retirement_operations
         (actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
          request_fingerprint, reason, request_id)
       VALUES ('platform_user', $1, $1, repeat('a', 64), repeat('b', 64), 'fixture', 'fixture')
       RETURNING id::text AS id`,
      [id]
    )
    await deployments.db.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
              retired_by_type = 'platform_user', retired_by_desktop_user_id = $1,
              retirement_operation_id = $2
        WHERE id = $1`,
      [id, (rows[0] as { id: string }).id]
    )
  }

  const userRow = async (id: string) => (await deployments.rowsOf('users', 'id = $1', [id]))[0]!
  const usersWith = (email: string) =>
    deployments.rowsOf('users', 'lower(btrim(email)) = lower(btrim($1))', [email])
  const agentsOf = async (userId: string) =>
    (await deployments.rowsOf('user_agents', 'user_id = $1 ORDER BY agent_name', [userId])).map(
      row => row.agent_name
    )

  // ── Requests ────────────────────────────────────────────────────────────────

  /** `paced` leaves the pace of the password checks as it is. */
  async function setup(body: object = {}, requestId: string = randomUUID()) {
    await deployments.db.query('TRUNCATE password_verification_pace')
    return request(app)
      .post('/api/v1/admin/auth/setup')
      .set('x-correlation-id', requestId)
      .send({ email: uniqueAddress(), name: NAME, password: PASSWORD, ...body })
  }

  const me = (response: request.Response) =>
    request(app).get('/api/v1/admin/auth/me').set('Cookie', cookiesOf(response)[0]!.split(';')[0]!)

  const capabilities = async () =>
    (await request(app).get('/api/v1/admin/auth/capabilities')).body as unknown

  /** A refusal writes nothing, apart from what the check of a password counts. */
  async function refusedWithoutTrace(work: () => Promise<request.Response>) {
    const { result, tables } = await deployments.changesOf(work)
    expect(tables.filter(table => !isPasswordBudget(table))).toEqual([])
    expect(cookiesOf(result)).toEqual([])
    return answerOf(result)
  }

  /** Does `work` while the answer to the COMMIT of the setup is lost: it is done, and the service does not know. */
  async function losingTheAnswerToCommit<T>(work: () => PromiseLike<T>): Promise<T> {
    const connect = vi.mocked(corePool.connect)
    const usual = connect.getMockImplementation()!
    let armed = true
    connect.mockImplementation((async () => {
      const client = await (usual as () => Promise<PoolClient>)()
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
      let previous = ''
      client.query = (async (text: string, ...rest: unknown[]) => {
        const answer = await query(text, ...rest)
        const lost = armed && text === 'COMMIT' && previous.includes(LAST_STEP)
        previous = text
        if (!lost) return answer
        armed = false
        throw new Error('Connection terminated unexpectedly')
      }) as typeof client.query
      return client
    }) as typeof corePool.connect)
    try {
      return await work()
    } finally {
      armed = false
      connect.mockImplementation(usual)
    }
  }

  const changesInTheLog = () =>
    log.records().filter(({ event }) => event === 'account_authority_changed')

  /** Until a statement of the service waits for a lock. */
  async function somebodyWaits() {
    await vi.waitFor(
      async () => {
        const { rows } = await deployments.db.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`
        )
        expect(rows).not.toEqual([])
      },
      { timeout: 10_000, interval: 20 }
    )
  }

  const reasons = () =>
    log
      .records()
      .filter(({ event }) => event === 'first_setup_refused')
      .map(({ reason }) => reason)

  const writesOf = (table: string) =>
    deployments.statements.filter(text =>
      new RegExp(`^\\s*(INSERT INTO|UPDATE|DELETE FROM)\\s+${table}\\b`).test(text)
    )

  // ── A new person ────────────────────────────────────────────────────────────

  describe('a new person', () => {
    it('is created with one INSERT, as an administrator with a password', async () => {
      const email = uniqueAddress('Fixture-Zanzibar')
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'pending' })
      const response = await setup({ email: `  ${email} ` })

      const [user, ...others] = await usersWith(email)
      expect(others).toEqual([])
      expect(user).toMatchObject({
        email: email.toLowerCase(),
        name: NAME,
        is_administrator: true,
        lifecycle_state: 'active',
        admin_authority_generation: 1,
      })
      expect(user!.password_set_at).not.toBeNull()
      expect(await bcrypt.compare(PASSWORD, user!.password_hash as string)).toBe(true)
      expect(writesOf('users')).toHaveLength(1)
      expect(writesOf('users')[0]).toMatch(/^\s*INSERT/)

      expect(answerOf(response)).toEqual({
        status: 200,
        body: {
          me: {
            id: user!.id,
            username: email.toLowerCase(),
            email: email.toLowerCase(),
            name: NAME,
            role: 'admin',
          },
        },
      })
      expect(response.headers['cache-control']).toBe('no-store')
      expect(cookiesOf(response)).toHaveLength(1)
      expect((await me(response)).status).toBe(200)
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
    })

    it('gets a profile, a team of their own and the default agents', async () => {
      const response = await setup()
      const { id } = (response.body as { me: { id: string } }).me
      expect(await deployments.rowsOf('profiles', 'user_id = $1', [id])).toMatchObject([
        { display_name: NAME },
      ])
      const [membership, ...others] = await deployments.rowsOf('team_members', 'user_id = $1', [id])
      expect(others).toEqual([])
      expect(membership).toMatchObject({ role: 'admin', status: 'active' })
      expect(await deployments.rowsOf('teams', 'id = $1', [membership!.team_id])).toMatchObject([
        { name: `${NAME} team` },
      ])
      expect(await agentsOf(id)).toEqual(config.adminDefaultAgentNames)
    })

    it('gets the agents of the channels that are open to everybody', async () => {
      const agent = `open-${randomUUID().slice(0, 8)}`
      const { gateway } = deployments
      await gateway.createResource(
        'hosts',
        { metadata: { name: agent }, spec: { contextRef: 'fixture-context' } },
        config.hostsNamespace
      )
      const channel = `channel-${agent}`
      await gateway.createResource(
        'communicationchannels',
        { metadata: { name: channel }, spec: { hostRef: agent, access: { mode: 'workspace' } } },
        config.communicationChannelsNamespace
      )
      try {
        const known = await member()
        const claimed = await setup({ email: known.email })
        expect(claimed.status).toBe(200)
        expect(await agentsOf(known.id)).not.toContain(agent)

        await reopen()
        const created = await setup()
        const { id } = (created.body as { me: { id: string } }).me
        expect(await agentsOf(id)).toContain(agent)
      } finally {
        await gateway.deleteResource(
          'communicationchannels',
          channel,
          config.communicationChannelsNamespace
        )
        await gateway.deleteResource('hosts', agent, config.hostsNamespace)
      }
    })

    it('is not created while the channels cannot be read', async () => {
      const email = uniqueAddress()
      const failure = vi
        .spyOn(deployments.gateway, 'listResource')
        .mockRejectedValueOnce(new Error('fixture: the cluster does not answer'))
      try {
        expect(await refusedWithoutTrace(() => setup({ email }))).toEqual(INCOMPLETE)
      } finally {
        failure.mockRestore()
      }
      expect((await setup({ email })).status).toBe(200)
    })
  })

  // ── What is recorded ────────────────────────────────────────────────────────

  describe('the record of the setup', () => {
    it.each([['created'], ['claimed']] as const)(
      'has who was %s and when, and no address or name',
      async outcome => {
        const email = outcome === 'claimed' ? (await member()).email : uniqueAddress()
        const requestId = randomUUID()
        const before = Date.now()
        const events = await deployments.eventsOf(() => setup({ email }, requestId))
        const [user] = await usersWith(email)

        const { state, receipt } = await record()
        expect(state).toBe('initialized')
        expect(receipt).toEqual({
          receiptId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
          userId: user!.id,
          outcome,
          completedAt: expect.any(String) as unknown,
          requestId,
        })
        expect(Math.abs(Date.parse(receipt!.completedAt as string) - before)).toBeLessThan(60_000)

        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          action: 'permission_grant',
          operator_identity_namespace: 'canonical_admin',
          operator_user_id: user!.id,
          target_user_id: user!.id,
          target_ref: `administrator:${String(user!.id)}`,
          request_id: requestId,
          payload_metadata: {
            resource_class: 'administrator_designation',
            status: 'promoted',
            detail_ref: 'first_setup',
          },
        })
        expect(changesInTheLog()).toMatchObject([
          {
            action: 'first_setup',
            userId: user!.id,
            actorKind: 'canonical_admin',
            actorId: user!.id,
            generation: String(user!.admin_authority_generation),
          },
        ])
        expect(changesInTheLog()[0]).not.toHaveProperty('outcome')
      }
    )

    it('is the receipt that a release floor can name', async () => {
      expect((await setup()).status).toBe(200)
      const { receipt } = await record()
      const floorWith = async (receiptId: string) => {
        const dir = await mkdtemp(join(floors, 'receipt-'))
        await writeFile(join(dir, 'identityAuthority'), 'canonical')
        await writeFile(join(dir, 'deploymentId'), DEPLOYMENT)
        await writeFile(join(dir, 'identityReceiptId'), receiptId)
        config.identityFloorDir = dir
      }
      await floorWith(receipt!.receiptId as string)
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
      await floorWith(randomUUID())
      expect(await capabilities()).toMatchObject({ identityMode: 'unavailable' })
    })
  })

  // ── Somebody who only prepares the installation ─────────────────────────────

  describe('a setup of somebody who only prepares the installation', () => {
    /** The first administrator with a session, and what the installation has recorded. */
    async function prepared(body: Row = {}) {
      const response = await setup(body)
      expect(response.status).toBe(200)
      return deployments.signIn((response.body as { me: { id: string } }).me.id)
    }

    /** What the list says of each administrator, to `by`. */
    async function setupOnlyFor(by: { token: string }): Promise<Record<string, unknown>> {
      const { status, body } = await deployments.send(by, 'get', '/control-admins')
      expect(status).toBe(200)
      return Object.fromEntries(
        (body.admins as Row[]).map(({ id, isSetupOnly }) => [id, isSetupOnly])
      )
    }

    it('is in the receipt, and every administrator sees who it is', async () => {
      const setUp = await prepared({ setupOnly: true })
      expect((await record()).receipt).toMatchObject({ setupOnly: true, userId: setUp.id })

      const owner = await deployments.administrator()
      const expected = { [setUp.id]: true, [owner.id]: false }
      expect(await setupOnlyFor(owner)).toEqual(expected)
      expect(await setupOnlyFor(setUp)).toEqual(expected)
    })

    it.each([
      ['does not say so', {}],
      ['says that it is not one', { setupOnly: false }],
    ])('is not a setup that %s', async (_name, body) => {
      const setUp = await prepared(body)
      expect((await record()).receipt).not.toHaveProperty('setupOnly')
      const owner = await deployments.administrator()
      expect(await setupOnlyFor(owner)).toEqual({ [setUp.id]: false, [owner.id]: false })
    })

    it('gives and takes no right', async () => {
      const setUp = await prepared({ setupOnly: true })
      const id = await deployments.member()
      expect((await deployments.promote(setUp, id)).status).toBe(200)
      expect((await deployments.demote(setUp, id)).status).toBe(200)
    })

    it('ends for the list with the demotion, and comes back with a new promotion', async () => {
      const setUp = await prepared({ setupOnly: true })
      const owner = await deployments.administrator()
      expect((await deployments.demote(owner, setUp.id)).status).toBe(200)
      expect(await setupOnlyFor(owner)).toEqual({ [owner.id]: false })
      // Nothing that is stored with an account tells a demotion from a new password.
      expect((await deployments.promote(owner, setUp.id)).status).toBe(200)
      expect(await setupOnlyFor(owner)).toEqual({ [owner.id]: false, [setUp.id]: true })
    })

    it('does not end when the administrator gets another password or address', async () => {
      const setUp = await prepared({ setupOnly: true })
      const owner = await deployments.administrator()
      for (const column of ['password_hash', 'email']) {
        const before = await deployments.generationOf(setUp.id)
        await deployments.db.query(`UPDATE users SET ${column} = $2 WHERE id = $1`, [
          setUp.id,
          column === 'email' ? uniqueAddress() : await bcrypt.hash(WRONG, 4),
        ])
        // The number that a demotion raises too.
        expect(await deployments.generationOf(setUp.id)).not.toBe(before)
        expect(await setupOnlyFor(owner)).toMatchObject({ [setUp.id]: true })
      }
    })

    it.each<[string, (userId: string) => unknown]>([
      ['no receipt, as after the switch from the old accounts', () => null],
      ['a receipt without the person', () => ({ setupOnly: true })],
      ['a receipt of somebody else', () => ({ setupOnly: true, userId: randomUUID() })],
      ['a text in place of true', userId => ({ setupOnly: 'true', userId })],
      ['a list', userId => [{ setupOnly: true, userId }]],
      ['a text', userId => userId],
    ])('is nobody with %s', async (_name, receiptOf) => {
      const by = await deployments.administrator()
      const receipt = receiptOf(by.id)
      await deployments.db.query(
        `UPDATE identity_authority SET setup_state = 'initialized', setup_receipt = $1::jsonb`,
        [receipt === null ? null : JSON.stringify(receipt)]
      )
      expect(await setupOnlyFor(by)).toEqual({ [by.id]: false })
    })
  })

  // ── A member who is there already ───────────────────────────────────────────

  describe('an address that belongs to a member', () => {
    it('is claimed with the password of the member, however it is spelled', async () => {
      const email = `Fixture.Zanzibar-${randomUUID().slice(0, 8)}@Example.test`
      const { id } = await member({ email: ` ${email}` })
      await deployments.db.query(
        `WITH team AS (INSERT INTO teams (name) VALUES ('Fixture team') RETURNING id)
         INSERT INTO team_members (team_id, user_id, role, status)
         SELECT id, $1, 'admin', 'active' FROM team`,
        [id]
      )
      await deployments.desktopSession(id, email)
      const before = await userRow(id)
      deployments.statements.length = 0

      const { result, tables } = await deployments.changesOf(() =>
        setup({ email: email.toUpperCase() })
      )

      expect(answerOf(result)).toEqual({
        status: 200,
        body: {
          me: {
            id,
            username: ` ${email}`,
            email: ` ${email}`,
            name: 'Known Member',
            role: 'admin',
          },
        },
      })
      expect((await me(result)).status).toBe(200)
      expect(await usersWith(email)).toHaveLength(1)
      expect(await userRow(id)).toEqual({
        ...before,
        is_administrator: true,
        admin_authority_generation: Number(before.admin_authority_generation) + 1,
        updated_at: expect.any(String) as unknown,
      })
      expect(writesOf('users')).toHaveLength(1)
      // Their sessions, teams and profile stay as they are.
      for (const kept of [
        'external_user_sessions',
        'external_user_session_security_epochs',
        'team_members',
        'teams',
        'profiles',
      ]) {
        expect(tables, kept).not.toContain(kept)
      }
    })

    it.each([
      ['a wrong password', 'wrong_password', async () => (await member()).email, WRONG],
      [
        'a member without a password',
        'no_usable_password',
        async () => (await member({ hash: null })).email,
        PASSWORD,
      ],
      [
        'a retired member',
        'account_not_active',
        async () => {
          const { id, email } = await member()
          await retire(id)
          return email
        },
        PASSWORD,
      ],
    ])('%s gets one answer, and the log says why', async (_name, reason, somebody, password) => {
      const email = await somebody()
      for (const spelled of [email, ` ${email.toUpperCase()} `]) {
        expect(await refusedWithoutTrace(() => setup({ email: spelled, password }))).toEqual(
          NOT_VERIFIED
        )
      }
      expect(reasons()).toEqual([reason, reason])
      expect((await record()).state).toBe('setup_pending')
      expect(await usersWith(email)).toMatchObject([{ is_administrator: false }])
    })

    it('counts for the budget of the sign-in', async () => {
      const { email } = await member()
      let last = await setup({ email, password: WRONG })
      for (let more = 0; more < 20 && last.status === 409; more += 1) {
        last = await setup({ email, password: WRONG })
      }
      expect(last.status).toBe(429)
      expect(Number(last.headers['retry-after'])).toBeGreaterThan(0)
      expect((await setup({ email })).status).toBe(429)
    })

    it.each([
      [
        'a new password',
        (id: string) =>
          deployments.db.query(
            `UPDATE users SET password_hash = '$2b$12$' || repeat('x', 53) WHERE id = $1`,
            [id]
          ),
      ],
      [
        'a new address',
        (id: string) =>
          deployments.db.query('UPDATE users SET email = $2 WHERE id = $1', [id, uniqueAddress()]),
      ],
      ['a retirement', retire],
    ])('is not claimed when %s came after the check', async (_name, change) => {
      const { id, email } = await member()
      const stop = deployments.stopBefore(text => text.includes("('lock_timeout'"))
      const answer = setup({ email })
      await stop.arrival
      await change(id)
      stop.release()
      const response = await answer
      expect(answerOf(response)).toEqual(NOT_VERIFIED)
      expect(cookiesOf(response)).toEqual([])
      expect(reasons()).toEqual(['changed_after_check'])
      expect(await userRow(id)).toMatchObject({ is_administrator: false })
      expect((await record()).state).toBe('setup_pending')
    })
  })

  // ── What closes the setup ───────────────────────────────────────────────────

  describe('a setup that is done', () => {
    it('refuses before it hashes, asks the cluster or writes', async () => {
      const first = await setup()
      expect(first.status).toBe(200)
      const known = await member()
      const hash = vi.spyOn(bcrypt, 'hash')
      const compare = vi.spyOn(bcrypt, 'compare')
      const read = vi.spyOn(deployments.gateway, 'listResource')
      try {
        const attempts = [
          {},
          { email: known.email },
          { username: 'fixture-admin' },
          { email: 'no address' },
        ]
        for (const body of attempts) {
          expect(await refusedWithoutTrace(() => setup(body))).toEqual(UNAVAILABLE)
        }
        expect(hash).not.toHaveBeenCalled()
        expect(compare).not.toHaveBeenCalled()
        expect(read).not.toHaveBeenCalled()
      } finally {
        for (const spy of [hash, compare, read]) spy.mockRestore()
      }
      expect((await me(first)).status).toBe(200)
    })

    it('stays closed when nobody is an administrator any more', async () => {
      expect((await setup()).status).toBe(200)
      await deployments.db.query('UPDATE users SET is_administrator = false')
      expect(await refusedWithoutTrace(() => setup())).toEqual(UNAVAILABLE)
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
    })
  })

  describe('what is sent', () => {
    it.each<[string, Row, string]>([
      ['a username', { username: 'fixture-admin' }, 'username_not_used'],
      ['an empty username', { username: '' }, 'username_not_used'],
      ['no address', { email: undefined }, 'email, name and password are required'],
      ['no name', { name: undefined }, 'email, name and password are required'],
      ['a blank name', { name: '  ' }, 'email, name and password are required'],
      ['no password', { password: undefined }, 'email, name and password are required'],
      [
        'a password that is no text',
        { password: 1234567890 },
        'email, name and password are required',
      ],
      ['what is no address', { email: 'fixture.example.test' }, 'email must be valid'],
      ['an address with a Kelvin sign', { email: '\u212Aim@example.test' }, 'email must be valid'],
      ['two addresses', { email: 'a@example.test b@example.test' }, 'email must be valid'],
      [
        'a long name',
        { name: 'x'.repeat(121) },
        'name must be 1 to 120 characters without control characters',
      ],
      [
        'a name with a line break',
        { name: 'Fixture\nOwner' },
        'name must be 1 to 120 characters without control characters',
      ],
      [
        'a short password',
        { password: 'x'.repeat(7) },
        'password must be between 8 and 256 characters',
      ],
      [
        'a long password',
        { password: 'x'.repeat(257) },
        'password must be between 8 and 256 characters',
      ],
      ['a text for setupOnly', { setupOnly: 'true' }, 'setupOnly must be true or false'],
      ['null for setupOnly', { setupOnly: null }, 'setupOnly must be true or false'],
    ])('refuses %s', async (_name, body, error) => {
      expect(await refusedWithoutTrace(() => setup(body))).toEqual({ status: 400, body: { error } })
      expect((await record()).state).toBe('setup_pending')
    })

    it('says the same about a missing name when the address belongs to a member', async () => {
      const { email } = await member()
      expect(await refusedWithoutTrace(() => setup({ email, name: undefined }))).toEqual({
        status: 400,
        body: { error: 'email, name and password are required' },
      })
    })

    it('takes a name of 120 characters and passwords of 8 and 256', async () => {
      const name = `  ${'n'.repeat(120)}  `
      for (const password of [' '.repeat(8), 'x'.repeat(256)]) {
        await reopen()
        const response = await setup({ name, password })
        expect(response.status).toBe(200)
        const { id } = (response.body as { me: { id: string } }).me
        const user = await userRow(id)
        expect(user.name).toBe('n'.repeat(120))
        expect(await bcrypt.compare(password, user.password_hash as string)).toBe(true)
      }
    })

    it('takes seedDesktopPassword and does nothing with it', async () => {
      const email = uniqueAddress()
      expect((await setup({ email, seedDesktopPassword: false })).status).toBe(200)
      const [user] = await usersWith(email)
      expect(await bcrypt.compare(PASSWORD, user!.password_hash as string)).toBe(true)
    })
  })

  describe('what has to be in order before', () => {
    it('is closed while it cannot be verified who administers', async () => {
      deployments.mountFloor('damaged')
      expect(await refusedWithoutTrace(() => setup())).toMatchObject({
        status: 503,
        body: { error: 'authority_unverifiable' },
      })
    })

    const KEY = 'users_email_binding_key'
    const withoutTheKey = () =>
      deployments.db.query(`ALTER INDEX ${KEY} RENAME TO fixture_moved_key`)
    const withTheKey = () => deployments.db.query(`ALTER INDEX fixture_moved_key RENAME TO ${KEY}`)

    it.each([
      ['from the start', false],
      ['since the request came', true],
    ])('is closed while a rule of unified accounts is not in force, %s', async (_name, late) => {
      const NOT_IN_FORCE = { status: 503, body: { error: 'account_rules_not_in_force' } }
      const hash = vi.spyOn(bcrypt, 'hash')
      const email = uniqueAddress()
      const stop = late
        ? deployments.stopBefore(text => text.includes("('lock_timeout'"))
        : undefined
      if (!late) await withoutTheKey()
      try {
        const answer = refusedWithoutTrace(() => setup({ email }))
        if (stop) {
          await stop.arrival
          await withoutTheKey()
          stop.release()
        }
        expect(await answer).toEqual(NOT_IN_FORCE)
        expect(hash).toHaveBeenCalledTimes(late ? 1 : 0)
      } finally {
        hash.mockRestore()
        await withTheKey()
      }
      expect(
        log.records().filter(({ event }) => event === 'account_rules_not_in_force')
      ).toMatchObject([{ missing: [KEY] }])
      expect((await setup({ email })).status).toBe(200)
    })

    it.each([
      ['a new person', 'an administrator from the start', false],
      ['a member', 'an administrator since the request came', true],
    ])('is closed for %s next to %s', async (who, _name, late) => {
      const administrators = [await member(), await member()]
      const designate = () =>
        deployments.db.query('UPDATE users SET is_administrator = true WHERE id = ANY($1)', [
          administrators.map(({ id }) => id),
        ])
      const { email } = who === 'a member' ? await member() : { email: uniqueAddress() }
      const stop = late
        ? deployments.stopBefore(text => text.includes("('lock_timeout'"))
        : undefined
      const before = await usersWith(email)
      const CONFLICT = { status: 503, body: { error: 'setup_state_conflict' } }
      if (stop) {
        const answer = setup({ email })
        await stop.arrival
        await designate()
        stop.release()
        expect(answerOf(await answer)).toEqual(CONFLICT)
        expect(cookiesOf(await answer)).toEqual([])
      } else {
        await designate()
        expect(await refusedWithoutTrace(() => setup({ email }))).toEqual(CONFLICT)
      }
      expect(await usersWith(email)).toEqual(before)
      expect((await record()).state).toBe('setup_pending')
      expect(await deployments.rowsOf('users', 'is_administrator')).toHaveLength(2)
      expect(log.records().filter(({ event }) => event === 'setup_state_conflict')).toMatchObject([
        { level: 50, administrators: 2 },
      ])

      await reopen()
      expect((await setup({ email })).status).toBe(200)
    })

    it('waits for its turn to hash, as every password of a member does', async () => {
      await deployments.db.query(
        `INSERT INTO password_verification_work
           (singleton, operation_id, owner_instance, owner_host, owner_pid)
         VALUES (true, gen_random_uuid(), gen_random_uuid(), 'fixture', 1)`
      )
      const { result, tables } = await deployments.changesOf(() => setup())
      expect(tables).toEqual([])
      expect(result.status).toBe(429)
      expect(Number(result.headers['retry-after'])).toBeGreaterThan(0)
      expect(cookiesOf(result)).toEqual([])
      expect((await record()).state).toBe('setup_pending')
    })
  })

  it.each([['a new person'], ['a member']])('has one order of its steps for %s', async who => {
    config.desktopGfsOperatorLinkingEnabled = true
    const { email } = who === 'a member' ? await member() : { email: uniqueAddress() }
    deployments.statements.length = 0
    expect((await setup({ email })).status).toBe(200)
    const sent = deployments.statements
    const transaction = sent.slice(sent.findLastIndex(text => text === 'BEGIN'))
    const steps: [string, RegExp][] = [
      ['begin', /^BEGIN$/],
      ['the places in line', /pg_advisory_xact_lock/],
      ['the row of the person', /^SELECT 1 FROM users WHERE id = \$1 FOR NO KEY UPDATE$/],
      ['the authority', /FROM identity_authority/],
      ['the rules', /users_email_binding_key/],
      ['who administers', /count\(\*\).*FROM users WHERE is_administrator/s],
      ['the person', /^\s*(INSERT INTO|UPDATE) users\b/],
      ['the team', /INSERT INTO teams\b/],
      ['the link', /INSERT INTO gfs_desktop_operator_links/],
      ['the end of the setup', /complete_first_setup/],
      ['commit', /^COMMIT$/],
    ]
    const taken = transaction.flatMap(text =>
      steps.filter(([, statement]) => statement.test(text)).map(([step]) => step)
    )
    const expected = steps
      .map(([step]) => step)
      .filter(step => who === 'a member' || step !== 'the row of the person')
    // The link locks its two people itself, who are the same person here.
    const first = taken.filter((step, index) => taken.indexOf(step) === index)
    expect(first).toEqual(
      who === 'a member'
        ? expected
        : [...expected.slice(0, 7), 'the row of the person', ...expected.slice(7)]
    )
    expect(taken.at(-2)).toBe('the end of the setup')
  })

  // ── All or nothing ──────────────────────────────────────────────────────────

  describe('a step that fails', () => {
    it('links the Desktop account in the same transaction when that is switched on', async () => {
      config.desktopGfsOperatorLinkingEnabled = true
      const response = await setup()
      const { id } = (response.body as { me: { id: string } }).me
      expect(
        await deployments.rowsOf('gfs_desktop_operator_links', 'user_id = $1', [id])
      ).toMatchObject([
        {
          canonical_admin_user_id: id,
          control_admin_id: null,
          source: 'initial_setup',
          state: 'active',
        },
      ])
      const sent = deployments.statements
      const link = sent.findIndex(text => /INSERT INTO gfs_desktop_operator_links/.test(text))
      const last = sent.findIndex(text => text.includes(LAST_STEP))
      expect(link).toBeGreaterThan(0)
      expect(last).toBeGreaterThan(link)
      expect(sent.slice(link, last)).not.toContain('COMMIT')
      expect(sent[last + 1]).toBe('COMMIT')
    })

    /** Each takes a right of the service away, so the step fails in the database. */
    it.each([
      ['the team', 'INSERT ON teams'],
      ['the agents', 'INSERT ON user_agents'],
      ['the link', 'INSERT ON gfs_desktop_operator_links'],
      ['the event', 'INSERT ON administrative_events'],
      ['the end of the setup', 'EXECUTE ON FUNCTION complete_first_setup(jsonb)'],
    ])('leaves nothing when it is %s, and can be repeated', async (_name, right) => {
      config.desktopGfsOperatorLinkingEnabled = true
      const known = await member()
      const bodies = [{ email: uniqueAddress() }, { email: known.email }]
      await deployments.db.query(`REVOKE ${right} FROM control_api_runtime`)
      try {
        for (const body of bodies) {
          expect(await refusedWithoutTrace(() => setup(body))).toEqual(INCOMPLETE)
        }
      } finally {
        await deployments.db.query(`GRANT ${right} TO control_api_runtime`)
      }
      expect((await record()).state).toBe('setup_pending')
      for (const body of bodies) {
        await reopen()
        expect((await setup(body)).status).toBe(200)
      }
    })

    it('names the person in the log when the answer to COMMIT is lost', async () => {
      const email = uniqueAddress()
      const response = await losingTheAnswerToCommit(() => setup({ email }))
      expect(answerOf(response)).toEqual(INCOMPLETE)
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'done' })
      const [user] = await usersWith(email)
      expect(user).toMatchObject({ is_administrator: true })
      expect(changesInTheLog()).toMatchObject([
        { action: 'first_setup', outcome: 'unknown', userId: user!.id, actorId: user!.id },
      ])
    })

    it('names nobody in the log when the setup is undone', async () => {
      await deployments.db.query('REVOKE INSERT ON teams FROM control_api_runtime')
      try {
        expect(answerOf(await setup())).toEqual(INCOMPLETE)
      } finally {
        await deployments.db.query('GRANT INSERT ON teams TO control_api_runtime')
      }
      expect(changesInTheLog()).toEqual([])
    })

    it('keeps the row out of the log when the database refuses it', async () => {
      await deployments.db.query(
        `ALTER TABLE users ADD CONSTRAINT fixture_refuses CHECK (name <> '${NAME}') NOT VALID`
      )
      const requestId = randomUUID()
      try {
        expect(await refusedWithoutTrace(() => setup({}, requestId))).toEqual(INCOMPLETE)
      } finally {
        await deployments.db.query('ALTER TABLE users DROP CONSTRAINT fixture_refuses')
      }
      expect(log.records().filter(({ event }) => event === 'first_setup_failed')).toMatchObject([
        { code: '23514', requestId },
      ])
    })
  })

  // ── At the same time ────────────────────────────────────────────────────────

  describe('at the same time', () => {
    type Kind = 'a new person' | 'a member'
    const bodyFor = async (kind: Kind) => ({
      email: kind === 'a member' ? (await member()).email : uniqueAddress(),
    })
    const orders: [Kind, Kind][] = [
      ['a new person', 'a new person'],
      ['a new person', 'a member'],
      ['a member', 'a new person'],
      ['a member', 'a member'],
    ]

    it.each(orders)('%s is first and %s is second', async (one, other) => {
      deployments.waitForLocks(60_000)
      const [winner, loser] = [await bodyFor(one), await bodyFor(other)]
      const stop = deployments.stopBefore(text => text.includes(LAST_STEP))
      const first = setup(winner)
      await stop.arrival
      const second = setup(loser)
      await somebodyWaits()
      stop.release()

      expect((await first).status).toBe(200)
      const refused = await second
      expect(answerOf(refused)).toEqual(UNAVAILABLE)
      expect(cookiesOf(refused)).toEqual([])
      const administrators = await deployments.rowsOf('users', 'is_administrator')
      expect(administrators.map(({ email }) => email)).toEqual([winner.email])
      const left = await usersWith(loser.email)
      expect(left).toHaveLength(other === 'a member' ? 1 : 0)
      for (const { id } of left) {
        expect(await deployments.rowsOf('team_members', 'user_id = $1', [id])).toEqual([])
      }
      expect((await record()).receipt).toMatchObject({ userId: administrators[0]!.id })
    })

    it('one address twice makes one account', async () => {
      const email = uniqueAddress()
      const answers = await Promise.all([setup({ email }), setup({ email })])
      expect(answers.filter(({ status }) => status === 200)).toHaveLength(1)
      expect(answers.flatMap(cookiesOf)).toHaveLength(1)
      expect(await usersWith(email)).toHaveLength(1)
    })

    it('the second one goes on when the first one fails', async () => {
      deployments.waitForLocks(60_000)
      const [failing, next] = [uniqueAddress(), uniqueAddress()]
      const stop = deployments.stopBefore(text => text.includes(LAST_STEP))
      const first = setup({ email: failing })
      await stop.arrival
      const second = setup({ email: next })
      await somebodyWaits()
      const { pathname } = new URL(deployments.owner().options.connectionString!)
      const ended = await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND state = 'idle in transaction'`,
        [pathname.slice(1)]
      )
      expect(ended.rowCount).toBe(1)
      stop.release()
      expect(answerOf(await first)).toEqual(INCOMPLETE)
      expect((await second).status).toBe(200)
      expect(await usersWith(failing)).toEqual([])
    })

    it.each([
      ['is committed', 'COMMIT', false],
      ['is taken back', 'ROLLBACK', true],
    ])('a sign-up with the address that %s', async (_name, end, succeeds) => {
      deployments.waitForLocks(60_000)
      const email = uniqueAddress()
      const signUp = await deployments.owner().connect()
      try {
        await signUp.query('BEGIN')
        await signUp.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', [
          email.toUpperCase(),
          memberHash,
        ])
        const answer = setup({ email })
        await somebodyWaits()
        await signUp.query(end)
        const response = await answer
        if (succeeds) {
          expect(response.status).toBe(200)
          return
        }
        expect(answerOf(response)).toEqual(NOT_VERIFIED)
        expect(cookiesOf(response)).toEqual([])
        expect(reasons()).toEqual(['account_appeared'])
        expect((await record()).state).toBe('setup_pending')
        // Now it is the address of a member, who has the password.
        expect((await setup({ email })).status).toBe(200)
        expect(await usersWith(email)).toMatchObject([{ is_administrator: true }])
      } finally {
        signUp.release()
      }
    })

    it('a sign-up that does not end stops the setup after the limit for a lock', async () => {
      deployments.waitForLocks(300)
      const email = uniqueAddress()
      const requestId = randomUUID()
      const signUp = await deployments.owner().connect()
      try {
        await signUp.query('BEGIN')
        await signUp.query('INSERT INTO users (email) VALUES ($1)', [email])
        const response = await setup({ email }, requestId)
        expect(answerOf(response)).toEqual(INCOMPLETE)
        expect(cookiesOf(response)).toEqual([])
      } finally {
        await signUp.query('ROLLBACK')
        signUp.release()
      }
      expect(log.records().filter(({ event }) => event === 'first_setup_failed')).toMatchObject([
        { reason: 'identity_busy', code: 'identity_busy', requestId },
      ])
      expect((await setup({ email })).status).toBe(200)
    })

    it('a sign-up that comes later finds the account', async () => {
      const email = uniqueAddress()
      const stop = deployments.stopBefore(text => text.includes(LAST_STEP))
      const answer = setup({ email })
      await stop.arrival
      const signUp = deployments
        .owner()
        .query('INSERT INTO users (email) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [
          email.toUpperCase(),
        ])
      const signedUp = signUp.then(({ rows }) => rows)
      await somebodyWaits()
      stop.release()
      expect((await answer).status).toBe(200)
      expect(await signedUp).toEqual([])
    })
  })

  // ── Another installation ────────────────────────────────────────────────────

  it('leaves the setup of the old accounts as it is', async () => {
    await deployments.use('old')
    const username = `fixture-${randomUUID().slice(0, 8)}`
    secrets = [PASSWORD]
    const response = await setup({ username, name: undefined })
    expect(response.status).toBe(200)
    expect((response.body as { me: Row }).me).toMatchObject({ username })
    expect(await deployments.rowsOf('users', 'is_administrator')).toEqual([])
    expect(answerOf(await setup({ username }))).toEqual({
      status: 409,
      body: { error: 'Initial admin setup is no longer available' },
    })
  })

  it.each([['old'], ['unified']] as const)(
    'fails with %s accounts as every other route does when the authority cannot be read',
    async mode => {
      await deployments.use(mode)
      const username = `fixture-${randomUUID().slice(0, 8)}`
      await deployments.db.query('REVOKE SELECT ON identity_authority FROM control_api_runtime')
      try {
        const response = await setup({ username, name: undefined })
        expect(response.status).toBe(500)
        expect(response.body).toMatchObject({ error: 'Internal Server Error' })
        expect(cookiesOf(response)).toEqual([])
      } finally {
        await deployments.db.query('GRANT SELECT ON identity_authority TO control_api_runtime')
      }
      expect(log.records().map(({ event }) => event)).toEqual(['unhandled_error'])
    }
  )

  it('works in a database as the migration of a new installation leaves it', async () => {
    const fresh = await databases.create('first_setup_fresh')
    await initDb(
      { connect: () => fresh.pool.connect() },
      {
        freshInstall: {
          deploymentId: DEPLOYMENT,
          floor: { authority: null, deploymentId: null, receiptId: null },
        },
      }
    )
    const serving = new Pool({
      connectionString: fresh.url.toString(),
      options: '-c role=control_api_runtime',
    })
    const connect = vi.mocked(corePool.connect)
    const query = vi.mocked(corePool.query)
    const before = [connect.getMockImplementation()!, query.getMockImplementation()!] as const
    connect.mockImplementation((() => serving.connect()) as typeof corePool.connect)
    query.mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)
    config.desktopGfsOperatorLinkingEnabled = true
    try {
      expect(await capabilities()).toEqual({ identityMode: 'canonical', setup: 'pending' })
      const response = await setup()
      expect(response.status).toBe(200)
      expect((await me(response)).status).toBe(200)
      expect(answerOf(await setup())).toEqual(UNAVAILABLE)
      const people = await fresh.pool.query('SELECT is_administrator FROM users')
      expect(people.rows).toEqual([{ is_administrator: true }])
    } finally {
      connect.mockImplementation(before[0])
      query.mockImplementation(before[1])
      await endPoolAndWaitForClients(serving)
    }
  }, 120_000)
})
