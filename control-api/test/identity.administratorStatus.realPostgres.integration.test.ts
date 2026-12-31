import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { Client, Pool } from 'pg'
import type { StatusQuestion } from '../src/administratorStatusInput.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { UNIFIED_IDENTITY_AUTHORITY_MIGRATION } from '../src/migrations/unifiedIdentityAuthority.js'
import { acceptAdministratorInvitation } from '../src/services/identity/administratorInvitationAcceptance.js'
import {
  inviteAdministrator,
  revokeAdministratorInvitation,
} from '../src/services/identity/administratorInvitations.js'
import { readAdministratorStatus } from '../src/services/identity/administratorStatus.js'
import { publishCanonicalConstraints } from '../src/services/identity/canonicalConstraints.js'
import { demoteUser, promoteUser } from '../src/services/identity/designation.js'
import { completeFirstSetup } from '../src/services/identity/firstSetup.js'
import {
  type Administrator,
  type DesignationDeployments,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
/** Part of every address here, so one search finds an address in any output. */
const MARK = 'zanzibar'

// As in identity.recovery: the real entry point runs through the declared ts-node.
const ENTRY_POINT = `require('ts-node').register({project:'./tsconfig.json',experimentalResolver:true,transpileOnly:true,compilerOptions:{module:'CommonJS',moduleResolution:'Node'}});require('./src/administratorStatus.ts')`

const address = (local = `fixture-${MARK}`) => `${local}-${randomUUID().slice(0, 8)}@example.test`

describeRealPostgres('the status of administrators for whoever runs the installation', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let deployments: DesignationDeployments
  let log: PinoOutputCapture
  const configured = config.pgConnectionString

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    deployments = await createDesignationDeployments(databases, 'admin_status')
    createApp(deployments.gateway as never)
  }, 180_000)

  afterAll(async () => {
    try {
      await deployments?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
      config.pgConnectionString = configured
    }
  })

  beforeEach(async () => {
    await deployments.use('unified')
    config.pgConnectionString = runtimeUrl()
    log = capturePinoOutput()
  })

  afterEach(() => {
    const written = log.lines.join('\n').toLowerCase()
    log.restore()
    expect(written).not.toContain(MARK)
  })

  // ── What there is ───────────────────────────────────────────────────────────

  /** The login of a serving pod: the restricted runtime role. */
  function runtimeUrl(): string {
    const url = new URL(String(deployments.owner().options.connectionString))
    url.searchParams.set('options', '-c role=control_api_runtime')
    return url.toString()
  }

  async function account({ email = address(), administrator = false } = {}) {
    const { rows } = await deployments.db.query(
      `INSERT INTO users (email, name, is_administrator)
       VALUES ($1, 'Fixture Person', $2) RETURNING id::text AS id`,
      [email, administrator]
    )
    return { id: (rows[0] as { id: string }).id, email }
  }

  async function invitation({
    status = 'pending',
    expired = false,
    acceptedBy = null as string | null,
    regime = 'canonical',
  } = {}) {
    const inviter = await account()
    const { rows } = await deployments.db.query(
      `INSERT INTO control_admin_invitations
         (email, status, regime, invited_by_canonical_admin_user_id,
          accepted_canonical_admin_user_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + $6::interval) RETURNING id::text AS id`,
      [
        address(),
        status,
        regime,
        regime === 'legacy' ? null : inviter.id,
        acceptedBy,
        expired ? '-1 minute' : '1 day',
      ]
    )
    return (rows[0] as { id: string }).id
  }

  /** A record cannot go back to pending, so this is a new one. */
  async function awaitFirstSetup() {
    await deployments.db.query('DELETE FROM identity_authority')
    await deployments.db.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, 'canonical', 'setup_pending', $1)`,
      [DEPLOYMENT]
    )
  }

  const ask = (question: Partial<StatusQuestion>) =>
    readAdministratorStatus({ users: [], emails: [], invitations: [], requests: [], ...question })

  const answered = (lists: {
    users?: object[]
    emails?: object[]
    invitations?: object[]
    requests?: object[]
  }) => ({
    outcome: 'answered',
    deploymentId: DEPLOYMENT,
    setup: 'done',
    receiptId: null,
    users: [],
    emails: [],
    invitations: [],
    requests: [],
    ...lists,
  })

  const administratorOf = (userId: string) => ({
    userId,
    exists: true,
    active: true,
    isAdministrator: true,
  })
  const memberOf = (userId: string) => ({ ...administratorOf(userId), isAdministrator: false })
  const removedOf = (userId: string) => ({ ...memberOf(userId), active: false })
  const NOBODY = { userId: null, exists: false, active: false, isAdministrator: false }

  // ── People ──────────────────────────────────────────────────────────────────

  it('says who administers, by id and by address, in the order of the question', async () => {
    const administrator = await account({ administrator: true })
    const member = await account()
    const unknown = randomUUID()
    expect(
      await ask({
        users: [member.id, unknown, administrator.id.toUpperCase()],
        emails: [administrator.email, address(), member.email],
      })
    ).toEqual(
      answered({
        users: [memberOf(member.id), NOBODY, administratorOf(administrator.id)],
        emails: [administratorOf(administrator.id), NOBODY, memberOf(member.id)],
      })
    )
  })

  it('says no for somebody who was demoted', async () => {
    const by = await deployments.administrator()
    const person = await account({ administrator: true })
    expect((await deployments.demote(by, person.id)).status).toBe(200)
    expect(await ask({ users: [person.id], emails: [person.email] })).toEqual(
      answered({ users: [memberOf(person.id)], emails: [memberOf(person.id)] })
    )
  })

  it('says no for somebody who was removed, also with the designation on the row', async () => {
    const by = await deployments.administrator()
    const person = await account({ administrator: true })
    expect((await deployments.retire(by, person.id)).status).toBe(200)
    expect(await ask({ users: [person.id] })).toEqual(answered({ users: [removedOf(person.id)] }))
    // Removing ends the designation, but the database does not demand that.
    await deployments.db.query('UPDATE users SET is_administrator = true WHERE id = $1', [
      person.id,
    ])
    expect(await ask({ users: [person.id], emails: [person.email] })).toEqual(
      answered({ users: [removedOf(person.id)], emails: [removedOf(person.id)] })
    )
  })

  it('finds an address by the binding key, with other capitals and outer spaces', async () => {
    const stored = await account({
      email: ` ${address(`Fixture-${MARK.toUpperCase()}`)} `,
      administrator: true,
    })
    expect(await ask({ emails: [`  ${stored.email.trim().toLowerCase()}  `] })).toEqual(
      answered({ emails: [administratorOf(stored.id)] })
    )
  })

  it('finds an address outside ASCII exactly, as the invitation does', async () => {
    const stored = await account({ email: address(`fixture-${MARK}-jürgen`), administrator: true })
    expect(
      await ask({
        emails: [
          ` ${stored.email} `,
          stored.email.replace('ü', 'u'),
          stored.email.replace('ü', 'ö'),
          MARK,
        ],
      })
    ).toEqual(answered({ emails: [administratorOf(stored.id), NOBODY, NOBODY, NOBODY] }))
  })

  const UNKNOWN_ACCOUNT = {
    ambiguous: true,
    userId: null,
    exists: true,
    active: null,
    isAdministrator: null,
  }

  it('does not say no for an address that is stored in another spelling', async () => {
    const stored = await account({ email: address(`özil-${MARK}`), administrator: true })
    // The sign-in finds the account with this spelling, the exact lookup does not.
    expect(await ask({ emails: [stored.email.replace('ö', 'Ö')] })).toEqual(
      answered({ emails: [UNKNOWN_ACCOUNT] })
    )
  })

  it('does not say no in a database that folds only the letters of ASCII', async () => {
    const narrow = await databases.create(
      'admin_status_narrow',
      "template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'"
    )
    await runInitDb(narrow.pool)
    const publishing = await narrow.pool.connect()
    try {
      await publishing.query('BEGIN')
      // A new database has the account of the first set-up.
      await publishing.query(`UPDATE control_admin_users SET status = 'disabled'`)
      await publishCanonicalConstraints(publishing)
      await publishing.query('COMMIT')
    } finally {
      publishing.release()
    }
    await narrow.pool.query('DELETE FROM identity_authority')
    await narrow.pool.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, 'canonical', 'initialized', $1)`,
      [DEPLOYMENT]
    )
    const email = address(`özil-${MARK}`)
    await narrow.pool.query('INSERT INTO users (email, is_administrator) VALUES ($1, true)', [
      email,
    ])
    const url = new URL(narrow.url)
    url.searchParams.set('options', '-c role=control_api_runtime')
    config.pgConnectionString = url.toString()
    expect(await ask({ emails: [email.replace('ö', 'Ö')] })).toEqual(
      answered({ emails: [UNKNOWN_ACCOUNT] })
    )
  }, 180_000)

  it('says that two accounts have an address, and nothing about which one administers', async () => {
    // The database without the rules of unified accounts can have two.
    await deployments.use('old')
    config.pgConnectionString = runtimeUrl()
    await deployments.record('canonical')
    deployments.mountFloor('canonical')
    const one = await account({ administrator: true })
    const two = await account({ email: one.email.toUpperCase() })
    expect(await ask({ emails: [one.email] })).toEqual(
      answered({
        emails: [UNKNOWN_ACCOUNT],
      })
    )
    const logged = log.records().filter(({ event }) => event === 'account_address_ambiguous')
    expect(logged).toHaveLength(1)
    expect([...(logged[0]!.userIds as string[])].sort()).toEqual([one.id, two.id].sort())
  })

  // ── Invitations ─────────────────────────────────────────────────────────────

  const open = (state: string) => ({ ...NOBODY, state })

  it('says the state of each invitation', async () => {
    const acceptor = await account({ administrator: true })
    const invitations = [
      await invitation(),
      await invitation({ status: 'opened' }),
      await invitation({ expired: true }),
      await invitation({ status: 'opened', expired: true }),
      await invitation({ status: 'accepted', expired: true, acceptedBy: acceptor.id }),
      await invitation({ status: 'revoked', expired: true }),
      await invitation({ status: 'revoked' }),
      randomUUID(),
      // Of the old accounts: who accepted it is not a person here.
      await invitation({ status: 'accepted', regime: 'legacy' }),
    ]
    expect(await ask({ invitations })).toEqual(
      answered({
        invitations: [
          open('pending'),
          open('pending'),
          open('expired'),
          open('expired'),
          { ...administratorOf(acceptor.id), state: 'accepted' },
          open('revoked'),
          open('revoked'),
          open('unknown'),
          open('unknown'),
        ],
      })
    )
  })

  it('says of an accepted invitation what its acceptor is now', async () => {
    const by = await deployments.administrator()
    const acceptor = await account({ administrator: true })
    const id = await invitation({ status: 'accepted', acceptedBy: acceptor.id })
    expect((await deployments.demote(by, acceptor.id)).status).toBe(200)
    expect(await ask({ invitations: [id] })).toEqual(
      answered({ invitations: [{ ...memberOf(acceptor.id), state: 'accepted' }] })
    )
  })

  // ── Running the command ─────────────────────────────────────────────────────

  type Run = {
    code: number | null
    stdout: string
    stderr: string
    /** From the first output of the answer to the end of the process. */
    afterAnswerMs: number
  }

  /**
   * Stands between the command and the database, and counts the connections. When
   * `silentAfterCommit`, it passes on the answer to COMMIT and then nothing, and
   * does not close either, as a network that has died.
   */
  async function proxy({ silentAfterCommit = false } = {}) {
    const target = new URL(runtimeUrl())
    const sockets: net.Socket[] = []
    let connections = 0
    const server = net.createServer({ allowHalfOpen: true }, fromCommand => {
      connections += 1
      const toDatabase = net.connect(Number(target.port), target.hostname)
      sockets.push(fromCommand, toDatabase)
      let committing = false
      let silent = false
      fromCommand.on('data', data => {
        if (silent) return
        committing ||= silentAfterCommit && data.includes('COMMIT\0')
        toDatabase.write(data)
      })
      toDatabase.on('data', data => {
        if (silent) return
        fromCommand.write(data)
        silent = committing
      })
      fromCommand.on('end', () => {
        if (!silent) toDatabase.end()
      })
      toDatabase.on('end', () => {
        if (!silent) fromCommand.end()
      })
      fromCommand.on('error', () => toDatabase.destroy())
      toDatabase.on('error', () => fromCommand.destroy())
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = new URL(target)
    url.port = String((server.address() as net.AddressInfo).port)
    onTestFinished(async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    })
    return {
      env: { CONTROL_API_PG_CONNECTION_STRING: url.toString() },
      connections: () => connections,
    }
  }

  /**
   * Starts the entry point as an exec into a serving pod does: with its settings, and
   * with a standard input that is not closed.
   */
  async function command(
    input: string,
    { args = [] as string[], env = {} as NodeJS.ProcessEnv, close = false } = {}
  ): Promise<Run> {
    const child = spawn(process.execPath, ['-e', ENTRY_POINT, 'script', ...args], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LOG_LEVEL: 'trace',
        TRACING_ENVIRONMENT: 'test',
        CONTROL_API_PG_CONNECTION_STRING: runtimeUrl(),
        CONTROL_API_RELEASE_FLOOR_DIR: config.identityFloorDir,
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    const run: Run = { code: null, stdout: '', stderr: '', afterAnswerMs: 0 }
    let answeredAt = 0
    child.stdout.on('data', chunk => {
      answeredAt ||= performance.now()
      run.stdout += String(chunk)
    })
    child.stderr.on('data', chunk => (run.stderr += String(chunk)))
    child.stdin.on('error', () => {})
    if (close) child.stdin.end(input)
    else child.stdin.write(input)
    return new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => {
        child.stdin.destroy()
        if (answeredAt) run.afterAnswerMs = performance.now() - answeredAt
        expect((run.stdout + run.stderr).toLowerCase()).not.toContain(MARK)
        resolve({ ...run, code })
      })
    })
  }

  const line = (question: object) => `${JSON.stringify(question)}\n`
  const resultOf = ({ stdout }: Run) => {
    expect(stdout).toMatch(/^\{[^\n]*\}\n$/)
    return JSON.parse(stdout) as object
  }

  // ── Requests of administrators ──────────────────────────────────────────────

  describe('a request of an administrator, by its idempotency key', () => {
    let by: Administrator

    beforeEach(async () => {
      by = await deployments.administrator()
    })

    const newKey = () => `fixture-${MARK}-${randomUUID()}`
    const requests = (...keys: string[]) => ask({ requests: keys.map(key => ({ by: by.id, key })) })
    const NONE = { outcome: 'none' }

    /** As the route of the invitations does it. */
    async function invite(key: string, email = address()) {
      const invited = await inviteAdministrator(by.proof, {
        email,
        expected: 'new_account',
        idempotencyKey: key,
        requestId: null,
      })
      return { invitationId: (invited as { invitation: { id: string } }).invitation.id, email }
    }

    const observedNow = async (userId: string) => ({
      userId,
      generation: await deployments.generationOf(userId),
    })
    const promote = async (key: string, userId: string) =>
      promoteUser(by.proof, await observedNow(userId), key)
    const demote = async (key: string, userId: string) =>
      demoteUser(by.proof, await observedNow(userId), { action: 'demote', userId }, key)

    it('says invited with the invitation as it is, and none for any other key', async () => {
      const key = newKey()
      const { invitationId } = await invite(key)
      const pending = { outcome: 'invited', invitationId, ...NOBODY, state: 'pending' }
      expect(await requests(newKey(), key)).toEqual(answered({ requests: [NONE, pending] }))
      // The key belongs to the administrator who sent the request.
      const other = await deployments.administrator()
      expect(await ask({ requests: [{ by: other.id, key }] })).toEqual(
        answered({ requests: [NONE] })
      )
      await revokeAdministratorInvitation(invitationId)
      expect(await requests(key)).toEqual(
        answered({ requests: [{ ...pending, state: 'revoked' }] })
      )
    })

    it('says of an accepted invitation who accepted it, whatever their address is now', async () => {
      const key = newKey()
      const { invitationId, email } = await invite(key)
      const accepted = await acceptAdministratorInvitation(
        {
          invitationId,
          email,
          name: 'Fixture Person',
          password: `fixture-${randomUUID()}`,
          requestId: null,
        },
        deployments.gateway as never
      )
      expect(accepted).toEqual({ email })
      const { rows } = await deployments.db.query(
        'UPDATE users SET email = $2 WHERE email = $1 RETURNING id::text AS id',
        [email, address()]
      )
      const { id } = rows[0] as { id: string }
      expect(await requests(key)).toEqual(
        answered({
          requests: [
            { outcome: 'invited', invitationId, ...administratorOf(id), state: 'accepted' },
          ],
        })
      )
    })

    it('tells a promotion from a demotion, and says what the person is now', async () => {
      const person = await account()
      const keys = [newKey(), newKey(), newKey(), newKey()]
      const [promotion, again, demotion, over] = keys as [string, string, string, string]
      expect(await promote(promotion, person.id)).toMatchObject({ outcome: 'changed' })
      expect(await promote(again, person.id)).toMatchObject({ outcome: 'already' })
      expect(await requests(promotion, again)).toEqual(
        answered({
          requests: [
            { outcome: 'promoted', ...administratorOf(person.id) },
            { outcome: 'promoted', ...administratorOf(person.id) },
          ],
        })
      )
      expect(await demote(demotion, person.id)).toMatchObject({ outcome: 'changed' })
      expect(await demote(over, person.id)).toMatchObject({ outcome: 'already' })
      const promoted = { outcome: 'promoted', ...memberOf(person.id) }
      const demoted = { outcome: 'demoted', ...memberOf(person.id) }
      expect(await requests(...keys)).toEqual(
        answered({ requests: [promoted, promoted, demoted, demoted] })
      )
    })

    it('says ambiguous for a key that an invitation and a designation have', async () => {
      const key = newKey()
      await invite(key)
      await promote(key, (await account()).id)
      expect(await requests(key)).toEqual(answered({ requests: [{ outcome: 'ambiguous' }] }))
    })

    it('does not guess what a designation was that it cannot prove', async () => {
      const key = newKey()
      await promote(key, (await account()).id)
      await deployments.db.query(
        `UPDATE admin_operation_receipts SET intent_fingerprint = repeat('0', 64)
          WHERE actor_user_id = $1`,
        [by.id]
      )
      await expect(requests(key)).rejects.toThrow('neither a promotion nor a demotion')
    })

    it('reads on one connection, whatever it is asked about', async () => {
      const stored = await account({ email: address(`özil-${MARK}`), administrator: true })
      const person = await account()
      const [invited, promotion, demotion, both] = [newKey(), newKey(), newKey(), newKey()]
      const { invitationId, email } = await invite(invited)
      await acceptAdministratorInvitation(
        {
          invitationId,
          email,
          name: 'Fixture Person',
          password: `fixture-${randomUUID()}`,
          requestId: null,
        },
        deployments.gateway as never
      )
      const { rows } = await deployments.db.query(
        'SELECT id::text AS id FROM users WHERE email = $1',
        [email]
      )
      const { id: acceptor } = rows[0] as { id: string }
      await promote(promotion, person.id)
      await demote(demotion, person.id)
      await invite(both)
      await promote(both, person.id)

      const counting = await proxy()
      const run = await command(
        line({
          users: [person.id],
          // A capital outside ASCII makes the check of a new address ask the database.
          emails: [stored.email.replace('ö', 'Ö')],
          invitations: [invitationId],
          requests: [newKey(), invited, promotion, demotion, both].map(key => ({ by: by.id, key })),
        }),
        { env: counting.env }
      )
      expect(run.code).toBe(0)
      const accepted = { ...administratorOf(acceptor), state: 'accepted' }
      expect(resultOf(run)).toEqual(
        answered({
          users: [administratorOf(person.id)],
          emails: [UNKNOWN_ACCOUNT],
          invitations: [accepted],
          requests: [
            NONE,
            { outcome: 'invited', invitationId, ...accepted },
            { outcome: 'promoted', ...administratorOf(person.id) },
            { outcome: 'demoted', ...administratorOf(person.id) },
            { outcome: 'ambiguous' },
          ],
        })
      )
      expect(counting.connections()).toBe(1)
    })

    it('is answered by the command, which keeps the key out of every output', async () => {
      const key = newKey()
      const { invitationId } = await invite(key)
      const run = await command(line({ requests: [{ by: by.id, key }] }))
      expect(run.code).toBe(0)
      expect(resultOf(run)).toEqual(
        answered({
          requests: [{ outcome: 'invited', invitationId, ...NOBODY, state: 'pending' }],
        })
      )
    })
  })

  // ── The installation ────────────────────────────────────────────────────────

  it('says how far the setup is, and the id of the receipt, also to an empty question', async () => {
    await awaitFirstSetup()
    expect(await ask({})).toEqual({ ...answered({}), setup: 'pending' })
    // The receipt of the switch, and not the one of the setup, if there are both.
    await deployments.db.query('DELETE FROM identity_authority')
    await deployments.db.query(
      `INSERT INTO identity_authority
         (singleton, mode, setup_state, deployment_id, setup_receipt, activation_receipt)
       VALUES (true, 'canonical', 'initialized', $1,
               '{"receiptId":"fixture-setup"}', '{"receiptId":"fixture-activation"}')`,
      [DEPLOYMENT]
    )
    expect(await ask({})).toEqual({ ...answered({}), receiptId: 'fixture-activation' })
  })

  it('says pending before the first setup, and done with its receipt after it', async () => {
    // An installation that waits for its setup: nobody administers it.
    await deployments.db.query('UPDATE users SET is_administrator = false WHERE is_administrator')
    await awaitFirstSetup()
    const email = address()
    expect(await ask({ emails: [email] })).toEqual({
      ...answered({ emails: [NOBODY] }),
      setup: 'pending',
    })

    const setUp = await completeFirstSetup(
      {
        email,
        name: 'Fixture Owner',
        password: `fixture-${randomUUID()}`,
        setupOnly: false,
        requestId: null,
      },
      deployments.gateway as never
    )
    expect(setUp.status).toBe('done')

    const { rows } = await deployments.db.query(
      `SELECT setup_receipt->>'receiptId' AS "receiptId" FROM identity_authority`
    )
    const { receiptId } = rows[0] as { receiptId: string }
    expect(receiptId).toMatch(/^[0-9a-f-]{36}$/)
    const person = (setUp as { me: { id: string } }).me.id
    expect(await ask({ emails: [email] })).toEqual({
      ...answered({ emails: [administratorOf(person)] }),
      receiptId,
    })
  })

  // ── When it does not answer ─────────────────────────────────────────────────

  const refused = (code: string) => ({ outcome: 'refused', code })

  it('refuses with old accounts', async () => {
    await deployments.use('old')
    config.pgConnectionString = runtimeUrl()
    const person = await account({ administrator: true })
    expect(await ask({ users: [person.id] })).toEqual(refused('unified_accounts_required'))
  })

  it.each<[string, () => Promise<unknown> | unknown]>([
    ['no floor beside a unified record', () => deployments.mountFloor('absent')],
    ['a floor that says unified beside an old record', () => deployments.record('legacy')],
    ['a damaged floor', () => deployments.mountFloor('damaged')],
    [
      'the floor of another installation',
      () => deployments.db.query(`UPDATE identity_authority SET deployment_id = 'other'`),
    ],
    ['a record that is gone', () => deployments.db.query('DELETE FROM identity_authority')],
  ])('refuses when it cannot verify who administers: %s', async (_name, contradict) => {
    const person = await account({ administrator: true })
    await contradict()
    expect(await ask({ users: [person.id] })).toEqual(refused('authority_unverifiable'))
  })

  it.each([
    ['after its migration has run', false],
    ['and no migration that made it', true],
  ])('refuses without the table of the record, %s', async (_name, forgetMigration) => {
    const person = await account({ administrator: true })
    const ran = `FROM schema_migrations WHERE version = '${UNIFIED_IDENTITY_AUTHORITY_MIGRATION}'`
    const { rows } = await deployments.db.query(
      `SELECT to_jsonb(t) AS stored FROM schema_migrations t WHERE t.version = $1`,
      [UNIFIED_IDENTITY_AUTHORITY_MIGRATION]
    )
    expect(rows).toHaveLength(1)
    await deployments.db.query('ALTER TABLE identity_authority RENAME TO fixture_moved_record')
    try {
      if (forgetMigration) await deployments.db.query(`DELETE ${ran}`)
      expect(await ask({ users: [person.id] })).toEqual(refused('authority_unverifiable'))
    } finally {
      await deployments.db.query('ALTER TABLE fixture_moved_record RENAME TO identity_authority')
      if (forgetMigration) {
        await deployments.db.query(
          `INSERT INTO schema_migrations
           SELECT * FROM jsonb_populate_record(NULL::schema_migrations, $1::jsonb)`,
          [JSON.stringify((rows[0] as { stored: object }).stored)]
        )
      }
    }
  })

  // ── How it reads ────────────────────────────────────────────────────────────

  it('reads in one read-only transaction that sees one state', async () => {
    const person = await account({ administrator: true })
    const statements: string[] = []
    const real = Client.prototype.query as (...args: unknown[]) => Promise<unknown>
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(async function (
      this: Client,
      ...args: unknown[]
    ) {
      const text = String(args[0])
      // Between the answer by id and the answer by address.
      if (text.includes('lower(btrim(')) {
        await deployments.db.query('UPDATE users SET is_administrator = false WHERE id = $1', [
          person.id,
        ])
      }
      statements.push(text)
      return real.apply(this, args)
    } as never)
    onTestFinished(() => spy.mockRestore())
    expect(await ask({ users: [person.id], emails: [person.email] })).toEqual(
      answered({ users: [administratorOf(person.id)], emails: [administratorOf(person.id)] })
    )
    // The change of the test goes through a pool, so it is in this list too.
    const own = statements.filter(text => !text.startsWith('UPDATE users'))
    expect(own[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    expect(own.at(-1)).toBe('COMMIT')
    expect(own.filter(text => /^(BEGIN|COMMIT|ROLLBACK)/.test(text))).toHaveLength(2)
    expect((await deployments.person(person.id))!.isAdministrator).toBe(false)
  })

  it('takes no lock that a serving pod waits for', async () => {
    const person = await account({ administrator: true })
    const holder = await deployments.owner().connect()
    try {
      await holder.query('BEGIN')
      // What a change of a person holds.
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [person.id])
      await holder.query('LOCK TABLE users, control_admin_invitations IN EXCLUSIVE MODE')
      expect(await ask({ users: [person.id] })).toEqual(
        answered({ users: [administratorOf(person.id)] })
      )
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
  })

  // ── The command ─────────────────────────────────────────────────────────────

  describe('as a command', () => {
    it('answers on one line while the input stays open, and logs to stderr', async () => {
      const person = await account({ administrator: true })
      const run = await command(line({ users: [person.id], emails: [person.email] }))
      expect(run.code).toBe(0)
      expect(resultOf(run)).toEqual(
        answered({ users: [administratorOf(person.id)], emails: [administratorOf(person.id)] })
      )
    })

    it('prints the answer and ends, also when the database goes silent after COMMIT', async () => {
      const person = await account({ administrator: true })
      const silent = await proxy({ silentAfterCommit: true })
      const run = await command(line({ users: [person.id] }), { env: silent.env })
      expect(resultOf(run)).toEqual(answered({ users: [administratorOf(person.id)] }))
      expect(run.code).toBe(0)
      // It did not wait for the end of the connection, which takes 2 seconds here.
      expect(run.afterAnswerMs).toBeGreaterThan(1_500)
    }, 90_000)

    it('ends with 3 and the code when it refuses', async () => {
      const person = await account()
      deployments.mountFloor('absent')
      const run = await command(line({ emails: [person.email] }))
      expect(run.code).toBe(3)
      expect(resultOf(run)).toEqual(refused('authority_unverifiable'))
      expect(run.stderr).toContain('"event":"identity_authority_unverifiable"')
    })

    it('ends with 2 when it is called in a wrong way, before it connects', async () => {
      const nowhere = { CONTROL_API_PG_CONNECTION_STRING: 'postgresql://127.0.0.1:1/none' }
      const email = address()
      const calls: [string, string[]?][] = [
        [line({ emails: [email] }), ['--email', email]],
        [`{"emails":["${email}"\n`],
        [line({ emails: [email], name: email })],
      ]
      for (const [input, args] of calls) {
        const run = await command(input, { args, env: nowhere })
        expect(run.code).toBe(2)
        expect(run.stdout).toBe('')
        expect(run.stderr).toContain('usage: administratorStatus.js')
      }
    })

    it('ends with 1 and the cause in the log when the database does not answer', async () => {
      const run = await command(line({ emails: [address()] }), {
        env: { CONTROL_API_PG_CONNECTION_STRING: 'postgresql://127.0.0.1:1/none' },
      })
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('"event":"administrator_status_failed"')
      expect(run.stderr).toContain('ECONNREFUSED')
    })

    it('reads with the login of the pod and not with that of the migration', async () => {
      const person = await account({ administrator: true })
      await deployments.db.query('REVOKE SELECT ON users FROM control_api_runtime')
      try {
        const run = await command(line({ users: [person.id] }), {
          env: { POSTGRES_USER: 'fixture-owner', CONTROL_API_MIGRATION_PG_HOST: '127.0.0.1' },
        })
        expect(run.code).toBe(1)
        expect(run.stdout).toBe('')
        expect(run.stderr).toContain('"code":"42501"')
      } finally {
        await deployments.db.query('GRANT SELECT ON users TO control_api_runtime')
      }
    })

    it('gives up a statement after 5 seconds', async () => {
      const person = await account()
      const holder = await deployments.owner().connect()
      try {
        await holder.query('BEGIN')
        await holder.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE')
        const run = await command(line({ users: [person.id] }))
        expect(run.code).toBe(1)
        expect(run.stderr).toContain('"code":"57014"')
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
    }, 60_000)
  })
})
