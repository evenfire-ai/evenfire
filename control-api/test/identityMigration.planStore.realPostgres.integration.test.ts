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
import express from 'express'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { type AddressInfo, type Socket, createServer } from 'node:net'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { createBoundedPgPoolForConnection } from '../src/boundedPgPool.js'
import { type DbClient, corePoolBudget, initDb, withTransaction } from '../src/db.js'
import type { PinnedFetchOptions } from '../src/http/pinnedFetch.js'
import { createExternalOidcProfileFlowRouter } from '../src/routes/external/oidcProfileFlow.js'
import { revokeAdminTokenJti } from '../src/services/adminAuthService.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import {
  type ActorProof,
  type EffectivePlan,
  IDENTITY_MIGRATION_LIMITS,
  IdentityMigrationError,
  type ResolveInput,
  classifyAll,
  listPlans,
  readEffectivePlans,
  resolvePlan,
} from '../src/services/identityMigration/planStore.js'
import type { AdminClassification } from '../src/services/identityMigration/types.js'
import { setupInitialAdminWithDesktopWorkspace } from '../src/services/initialAdminSetupService.js'
import { signAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { fakeChannelGateway } from './helpers/fakeChannelGateway.js'
import {
  OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP,
  createOidcMemberSignInFakeProvider,
  oidcMemberSignInFakeTransport,
} from './helpers/oidcMemberSignInFakeProvider.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

/** What a test does in the middle of the transactions that `work` opens. */
type Hooks = {
  /** Before a statement is sent, with the client that will send it. */
  beforeQuery?: (text: string, db: DbClient) => Promise<unknown>
  /** After the last statement of a transaction, before its COMMIT. */
  beforeCommit?: (sent: string[]) => Promise<unknown>
}

const testState = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  return {
    pool: null as unknown,
    hooks: new AsyncLocalStorage<unknown>(),
    /** The next ids that randomUUID returns. */
    uuids: [] as string[],
    /** Replaces the answer of the classification. */
    classify: null as null | ((result: unknown) => unknown),
  }
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const pool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.pool
        if (!target || typeof target !== 'object') throw new Error('test database is not bound')
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  ) as Pool
  const hooked: typeof actual.withTransaction = (work, _pool, options) => {
    const hooks = testState.hooks.getStore() as Hooks | undefined
    if (!hooks) return actual.withTransaction(work, pool, options)
    // A hook works in the database too, and must not be hooked itself.
    const outside = <T>(call: () => Promise<T> | undefined) =>
      testState.hooks.run(undefined, async () => call())
    return actual.withTransaction(
      async db => {
        const sent: string[] = []
        const result = await work({
          query: async (text: string, values?: unknown[]) => {
            await outside(() => hooks.beforeQuery?.(text, db))
            sent.push(text)
            return db.query(text, values)
          },
        } as typeof db)
        await outside(() => hooks.beforeCommit?.(sent))
        return result
      },
      pool,
      options
    )
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: hooked,
  }
})

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return { ...actual, randomUUID: () => testState.uuids.shift() ?? actual.randomUUID() }
})

vi.mock('../src/services/identityMigration/classification.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/identityMigration/classification.js')>()
  return {
    ...actual,
    classifyAdmin: (...args: Parameters<typeof actual.classifyAdmin>) => {
      const result = actual.classifyAdmin(...args)
      return testState.classify ? (testState.classify(result) as typeof result) : result
    },
  }
})

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: OIDC_MEMBER_SIGN_IN_FAKE_PUBLIC_IP, family: 4 }],
}))

vi.mock('../src/http/pinnedFetch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/http/pinnedFetch.js')>()
  return {
    ...actual,
    pinnedFetch: (url: string, field: string, options: PinnedFetchOptions = {}) =>
      actual.pinnedFetch(url, field, { ...options, transport: oidcMemberSignInFakeTransport }),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const PLANS = 'identity_migration_plans'
const JOURNAL = 'identity_migration_journal'
const HASH_PREFIX = '$' + '2'

/** A bcrypt-shaped value, put together at runtime. */
function fixtureHash(label: string): string {
  const body = createHash('sha256').update(`fixture-${label}`).digest('hex').slice(0, 53)
  return ['', '2b', '12', body].join('$')
}

type Limits = typeof IDENTITY_MIGRATION_LIMITS

const newAddress = () => `fixture-${randomUUID()}@example.test`
const during = <T>(hooks: Hooks, work: () => Promise<T>): Promise<T> =>
  testState.hooks.run(hooks, work)
const isActorLock = (text: string) => /control_admin_users[\s\S]*FOR SHARE/.test(text)
const isWrite = (sent: string[]) => sent.some(isActorLock)

/** Runs `change` when the observation is over and the write has locked nothing yet. */
function beforeWrite(change: (attempt: number) => Promise<unknown>): Hooks {
  let attempt = 0
  return {
    beforeQuery: async text => {
      if (isActorLock(text)) await change((attempt += 1))
    },
  }
}

/** Something that one side reaches and another one lets go on. */
function gate() {
  let reach!: () => void
  let open!: () => void
  const reached = new Promise<void>(resolve => (reach = resolve))
  const opened = new Promise<void>(resolve => (open = resolve))
  return {
    /** Resolves when the paused side has arrived. */
    reached,
    open,
    pause: () => {
      reach()
      return opened
    },
  }
}

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => 'nothing was refused',
    (error: unknown) => (error instanceof IdentityMigrationError ? error.code : error)
  )

describeRealPostgres('identity migration records on real PostgreSQL', () => {
  let serverPool: Pool
  /** The owner of the schema, for fixtures and for looking at the tables. */
  let pool: Pool
  /** What the service uses, with the rights and the limits that it has when it serves. */
  let servicePool: Pool
  const database = `identity_plan_store_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    serverPool = new Pool({ connectionString: adminUrl })
    await serverPool.query(`CREATE DATABASE ${database}`)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    pool = new Pool({ connectionString: url.toString() })
    await initDb({ connect: () => pool.connect() })
    servicePool = createBoundedPgPoolForConnection(
      url.toString(),
      {
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 30_000,
        statementTimeoutMillis: 15_000,
      },
      Pool,
      '-c role=control_api_runtime'
    )
    testState.pool = servicePool
  }, 120_000)

  afterAll(async () => {
    try {
      if (servicePool) await endPoolAndWaitForClients(servicePool)
      if (pool) await endPoolAndWaitForClients(pool)
      await waitForDatabaseConnectionsToClose(serverPool, database)
      await serverPool.query(`DROP DATABASE IF EXISTS ${database}`)
    } finally {
      await serverPool?.end()
    }
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE ${PLANS}, ${JOURNAL}, control_admin_users, users,
                desktop_user_retirement_operations CASCADE`
    )
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    testState.uuids = []
    testState.classify = null
    testState.pool = servicePool
  })

  // ── Fixtures ──────────────────────────────────────────────────────────────

  async function addAdmin(email: string | null = newAddress(), hash = fixtureHash(randomUUID())) {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO control_admin_users(username, email, password_hash, last_login_at)
       VALUES ($1, $2, $3, now()) RETURNING id::text AS id`,
      [`fixture-${randomBytes(6).toString('hex')}`, email, hash]
    )
    return result.rows[0]!.id
  }

  async function addUser(
    email: string = newAddress(),
    { hash = fixtureHash(randomUUID()), id = randomUUID() as string } = {}
  ) {
    await pool.query('INSERT INTO users(id, email, password_hash) VALUES ($1, $2, $3)', [
      id,
      email,
      hash,
    ])
    return id
  }

  const move = (table: 'users' | 'control_admin_users', id: string, email: string) =>
    pool.query(`UPDATE ${table} SET email = $2 WHERE id = $1`, [id, email])

  const linkOperator = (controlAdminId: string, desktopUserId: string) =>
    withTransaction(db =>
      gfsDesktopOperatorLinkService.linkInTransaction(db, {
        desktopUserId,
        controlAdminId,
        operatorSub: controlAdminId,
        source: 'initial_setup',
      })
    )

  const retire = (controlAdminId: string, userId: string) =>
    retireDesktopUser(
      { kind: 'control_admin', controlAdminId },
      userId,
      'fixture',
      randomUUID(),
      null
    )

  async function proofOf(adminId: string, claims: Partial<ActorProof> = {}): Promise<ActorProof> {
    const result = await pool.query<{ session_version: number }>(
      'SELECT session_version FROM control_admin_users WHERE id = $1',
      [adminId]
    )
    return {
      adminId,
      sessionVersion: result.rows[0]!.session_version,
      jti: randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...claims,
    }
  }

  const classify = async (adminId: string, key: string = randomUUID()) =>
    classifyAll(await proofOf(adminId), key)

  async function inSnapshot<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const client = await servicePool.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      return await work(client)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  async function planOf(adminId: string): Promise<EffectivePlan> {
    const plan = (await inSnapshot(readEffectivePlans)).find(
      candidate => candidate.legacyAdminId === adminId
    )
    if (!plan) throw new Error('the administrator has no plan')
    return plan
  }

  /** The decision that somebody would send who has just read the plan. */
  async function decisionOn(
    adminId: string,
    decision: Partial<ResolveInput> & Pick<ResolveInput, 'disposition' | 'targetUserId'>
  ): Promise<ResolveInput> {
    const plan = await planOf(adminId)
    return {
      legacyAdminId: adminId,
      observedDigest: plan.fresh.digest,
      observedRevision: plan.revision,
      corroboration: { identityRecord: 'fixture record', controlOfBothAccounts: 'fixture check' },
      reason: 'fixture reason',
      idempotencyKey: randomUUID(),
      ...decision,
    }
  }

  const decide = async (
    actorId: string,
    adminId: string,
    decision: Parameters<typeof decisionOn>[1]
  ) => resolvePlan(await proofOf(actorId), await decisionOn(adminId, decision))

  type PlanRow = {
    legacy_admin_id: string
    proposed_user_id: string
    observed_target_user_id: string | null
    revision: string
    classification: string
    blockers: string[]
    contenders: unknown
    observation_digest: string
    credential_evidence: unknown
    resolution: { observedDigest: string | null; [field: string]: unknown } | null
    [column: string]: unknown
  }
  type JournalRow = {
    operation_id: string
    action: string
    outcome: string
    legacy_admin_id: string
    target_user_id: string | null
    prior_revision: string | null
    new_revision: string | null
    detail: Record<string, unknown>
    [column: string]: unknown
  }
  const planRows = async () =>
    (await pool.query<PlanRow>(`SELECT * FROM ${PLANS} ORDER BY legacy_admin_id`)).rows
  const planRow = async (adminId: string) =>
    (await planRows()).find(row => row.legacy_admin_id === adminId)!
  const journalRows = async () =>
    (
      await pool.query<JournalRow>(
        `SELECT * FROM ${JOURNAL} ORDER BY recorded_at, operation_id, legacy_admin_id`
      )
    ).rows
  const records = async () => ({ plans: await planRows(), journal: await journalRows() })

  /** Runs `work` and checks that it left both tables as they were. */
  async function recordsNothing<T>(work: () => Promise<T>): Promise<T> {
    const before = await records()
    const result = await work()
    expect(await records()).toEqual(before)
    return result
  }

  // ── Classifying ───────────────────────────────────────────────────────────

  it('repeating classify keeps each proposed user id', async () => {
    const email = newAddress()
    const [actor, matched] = [await addAdmin(), await addAdmin(email)]
    await addUser(email)
    const first = await classify(actor)
    const planned = await planRows()
    expect(first).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      status: 'RECORDED',
      revisions: { [actor]: 1, [matched]: 1 },
      replayed: false,
    })
    expect(planned.map(plan => plan.classification).sort()).toEqual(['absent_user', 'blocked'])

    // Something has to change, or the second time writes no plan.
    await move('control_admin_users', actor, newAddress())
    await move('control_admin_users', matched, newAddress())
    const second = await classify(actor)

    expect(second.revisions).toEqual({ [actor]: 2, [matched]: 2 })
    expect(second.operationId).not.toBe(first.operationId)
    expect((await planRows()).map(plan => plan.proposed_user_id)).toEqual(
      planned.map(plan => plan.proposed_user_id)
    )
    expect(new Set(planned.map(plan => plan.proposed_user_id)).size).toBe(2)
  })

  it('writes the plans in the order of the ids, whatever the order of the accounts', async () => {
    // Two first classifications would otherwise be able to wait for each other.
    const ids = ['f', '7', 'b', '0'].map(digit => `${digit.repeat(8)}-1111-4111-8111-111111111111`)
    for (const id of ids) {
      await pool.query('UPDATE control_admin_users SET id = $2 WHERE id = $1', [
        await addAdmin(),
        id,
      ])
    }
    await classify(ids[0]!)
    for (const table of [PLANS, JOURNAL]) {
      const written = await pool.query<{ id: string }>(
        `SELECT legacy_admin_id::text AS id FROM ${table} ORDER BY ctid`
      )
      expect(written.rows.map(row => row.id)).toEqual([...ids].sort())
    }
  })

  it('a classification that changes nothing writes no plan, and still leaves a receipt', async () => {
    const email = newAddress()
    const [actor, matched, disabled, removed] = [
      await addAdmin(),
      await addAdmin(email),
      await addAdmin(),
      await addAdmin(),
    ]
    const userId = await addUser(email)
    await linkOperator(disabled, await addUser())
    const goneId = await addUser((await adminRow(removed)).email!)
    await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [disabled])
    await classify(actor)
    await decide(actor, matched, { disposition: 'same_person', targetUserId: userId })
    await retire(actor, goneId)
    await classify(actor)
    const plans = await planRows()
    expect(new Set(plans.map(plan => plan.classification))).toEqual(
      new Set(['absent_user', 'existing_user', 'disabled_source', 'blocked'])
    )

    const journal = await journalRows()
    const key = randomUUID()
    const receipt = await classify(actor, key)

    expect(await planRows()).toEqual(plans)
    expect(receipt.revisions).toEqual(
      Object.fromEntries(plans.map(plan => [plan.legacy_admin_id, Number(plan.revision)]))
    )
    const added = (await journalRows()).filter(row => row.operation_id === receipt.operationId)
    expect(added).toHaveLength(4)
    expect(await journalRows()).toHaveLength(journal.length + 4)
    for (const row of added) {
      expect(row.outcome).toBe('UNCHANGED')
      expect(row.prior_revision).toBe(row.new_revision)
    }
    expect(await classify(actor, key)).toEqual({ ...receipt, replayed: true })
  })

  const adminRow = async (id: string) =>
    (
      await pool.query<{ email: string | null; username: string; password_hash: string }>(
        'SELECT email, username, password_hash FROM control_admin_users WHERE id = $1',
        [id]
      )
    ).rows[0]!

  it('a plan holds what was observed, and its journal row says who recorded what', async () => {
    const email = newAddress()
    const [adminHash, userHash] = [fixtureHash('admin'), fixtureHash('member')]
    const fingerprint = (hash: string) =>
      createHash('sha256').update(`identity-migration-v1:${hash}`).digest('hex')
    const actor = await addAdmin(email, adminHash)
    const userId = await addUser(email, { hash: userHash })
    // Three counters that differ, so that none can stand in for another.
    for (const address of [newAddress(), email]) await move('users', userId, address)
    await pool.query(
      'UPDATE users SET lifecycle_version = 7, admin_authority_generation = 8 WHERE id = $1',
      [userId]
    )
    const counters = await pool.query<{ admin: string; password: string; lifecycle: string }>(
      `SELECT admin_authority_generation::text AS admin, password_auth_generation::text AS password,
              lifecycle_version::text AS lifecycle FROM users WHERE id = $1`,
      [userId]
    )
    const { admin, password, lifecycle } = counters.rows[0]!
    expect(new Set([admin, password, lifecycle]).size).toBe(3)
    const key = `fixture-${randomUUID()}`
    const receipt = await classify(actor, key)

    const plan = await planRow(actor)
    const fresh = (await planOf(actor)).fresh
    const evidence = {
      source: { algorithm: 'bcrypt', cost: 12, fingerprint: fingerprint(adminHash) },
      target: { algorithm: 'bcrypt', cost: 12, fingerprint: fingerprint(userHash) },
    }
    expect(plan).toMatchObject({
      observed_target_user_id: userId,
      revision: '1',
      classification: 'blocked',
      blockers: ['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'],
      contenders: fresh.contenders,
      observed_session_version: String((await proofOf(actor)).sessionVersion),
      observed_target_admin_generation: admin,
      observed_target_password_generation: password,
      observed_target_lifecycle_version: lifecycle,
      source_credential_class: 'supported',
      target_credential_class: 'supported',
      credential_evidence: evidence,
      observation_digest: fresh.digest,
      resolution: null,
    })
    const [row, ...others] = await journalRows()
    expect(others).toEqual([])
    expect(row).toMatchObject({
      operation_id: receipt.operationId,
      action: 'classify',
      outcome: 'RECORDED',
      legacy_admin_id: actor,
      target_user_id: userId,
      prior_revision: null,
      new_revision: '1',
      observation_digest: fresh.digest,
      actor_control_admin_id: actor,
      actor_session_version: String((await proofOf(actor)).sessionVersion),
      idempotency_key_hash: createHash('sha256').update(key).digest('hex'),
      detail: {
        proposedUserId: plan.proposed_user_id,
        classification: 'blocked',
        blockers: plan.blockers,
        contenders: plan.contenders,
        credentialEvidence: evidence,
        resolution: null,
      },
    })
    expect(JSON.stringify(row)).not.toContain(key)
    expect(JSON.stringify([plan, row])).not.toContain(HASH_PREFIX)
  })

  it('never reserves the id of a member, nor of one who was removed', async () => {
    const actor = await addAdmin()
    const [present, removed] = [await addUser(), await addUser()]
    expect((await retire(actor, removed)).outcome).toBe('deleted')
    // The proof is made first, because it takes an id as well.
    const proof = await proofOf(actor)
    testState.uuids = [present, removed, present, removed]

    await classifyAll(proof, 'fixture-key')

    expect(testState.uuids).toEqual([])
    expect([present, removed]).not.toContain((await planRow(actor)).proposed_user_id)
  })

  it('refuses to store an existing account without naming it', async () => {
    const actor = await addAdmin()
    testState.classify = result => ({
      ...(result as AdminClassification),
      classification: 'existing_user',
      targetUserId: null,
    })
    await recordsNothing(() => expect(classify(actor)).rejects.toThrow(/without naming/))
    testState.classify = null
    await classify(actor)
    expect((await planRow(actor)).classification).toBe('absent_user')
  })

  it('leaves the plan of a deleted administrator alone, and does not list it', async () => {
    const [actor, gone] = [await addAdmin(), await addAdmin()]
    await classify(actor)
    const plan = await planRow(gone)
    await pool.query('DELETE FROM control_admin_users WHERE id = $1', [gone])

    expect((await classify(actor)).revisions).toEqual({ [actor]: 1 })
    expect(await planRow(gone)).toEqual(plan)
    expect(
      (await inSnapshot(readEffectivePlans)).map(({ legacyAdminId }) => legacyAdminId)
    ).toEqual([actor])
  })

  // ── Receipts ──────────────────────────────────────────────────────────────

  it('a double submit returns one receipt and one set of journal rows', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(email), await addAdmin()]
    const userId = await addUser(email)
    const proof = await proofOf(actor)

    // Once with plans to write, and once with nothing but the receipt.
    for (const key of ['fixture-first', 'fixture-second']) {
      const receipts = await Promise.all([1, 2, 3].map(() => classifyAll(proof, key)))
      expect(new Set(receipts.map(receipt => receipt.operationId)).size).toBe(1)
      expect(receipts.map(receipt => receipt.replayed).sort()).toEqual([false, true, true])
      expect(receipts.map(receipt => receipt.revisions)).toEqual(
        Array(3).fill({ [actor]: 1, [other]: 1 })
      )
    }
    expect(await journalRows()).toHaveLength(4)

    const input = await decisionOn(actor, { disposition: 'same_person', targetUserId: userId })
    const decisions = await Promise.all([1, 2, 3].map(() => resolvePlan(proof, input)))
    expect(new Set(decisions.map(receipt => receipt.operationId)).size).toBe(1)
    expect(decisions.map(receipt => receipt.replayed).sort()).toEqual([false, true, true])
    expect(decisions[0]!.revisions).toEqual({ [actor]: 2 })
    expect(await journalRows()).toHaveLength(5)
    expect((await planRow(actor)).revision).toBe('2')

    // Much later, after others have written, it is still the first answer.
    await move('users', userId, newAddress())
    await classify(actor)
    expect(await resolvePlan(proof, input)).toEqual({ ...decisions[0], replayed: true })
  })

  it('two requests that both missed the receipt still leave one', async () => {
    const actor = await addAdmin()
    await classify(actor)
    const proof = await proofOf(actor)
    // The second one runs while the first has written its journal and not committed.
    const first = gate()
    const slow = during({ beforeCommit: async sent => isWrite(sent) && first.pause() }, () =>
      classifyAll(proof, 'fixture-key')
    )
    await first.reached
    const second = classifyAll(proof, 'fixture-key')
    await waitUntilBlocked()
    first.open()

    const [one, two] = await Promise.all([slow, second])
    expect([one.replayed, two.replayed]).toEqual([false, true])
    expect(two.operationId).toBe(one.operationId)
    expect(await journalRows()).toHaveLength(2)
  })

  it('a write looks for the receipt again, before it checks anything else', async () => {
    const actor = await addAdmin()
    const proof = await proofOf(actor)
    let lookups = 0
    const receipt = await during(
      {
        beforeQuery: async text => {
          if (!text.includes('FROM identity_migration_journal') || (lookups += 1) !== 2) return
          await during({}, () => classifyAll(proof, 'fixture-key'))
          await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [
            actor,
          ])
        },
      },
      () => classifyAll(proof, 'fixture-key')
    )
    expect(receipt).toMatchObject({ revisions: { [actor]: 1 }, replayed: true })
    expect(await journalRows()).toHaveLength(1)
    expect(await codeOf(classifyAll(proof, 'fixture-other'))).toBe('actor_not_current')
  })

  it('the same key with another body is refused', async () => {
    const emails = [newAddress(), newAddress()]
    const [actor, other] = [await addAdmin(emails[0]), await addAdmin(emails[1])]
    const userIds = [await addUser(emails[0]), await addUser(emails[1])]
    const key = 'fixture-key'
    await classify(actor, key)
    const input = await decisionOn(actor, {
      disposition: 'same_person',
      targetUserId: userIds[0]!,
      idempotencyKey: 'fixture-decision',
    })
    await resolvePlan(await proofOf(actor), input)

    const reused = async (work: () => Promise<unknown>) =>
      expect(await recordsNothing(() => codeOf(work()))).toBe('idempotency_key_reused')
    const proof = await proofOf(actor)
    // Every part of the decision counts.
    const changes: Partial<ResolveInput>[] = [
      { legacyAdminId: other },
      { targetUserId: userIds[1]! },
      { disposition: 'distinct_person' },
      { distinctUserIds: [userIds[1]!] },
      { observedDigest: '0'.repeat(64) },
      { observedRevision: 7 },
      { corroboration: { ...input.corroboration, identityRecord: 'another record' } },
      { corroboration: { ...input.corroboration, controlOfBothAccounts: 'another check' } },
      { reason: 'another reason' },
    ]
    for (const change of changes) await reused(() => resolvePlan(proof, { ...input, ...change }))
    // So do the actor and the action.
    const otherProof = await proofOf(other)
    await reused(() => classifyAll(otherProof, key))
    await reused(() => resolvePlan(otherProof, input))
    await reused(() => classifyAll(proof, input.idempotencyKey))
    await reused(() => resolvePlan(proof, { ...input, idempotencyKey: key }))
  })

  it.each([
    ['none', ''],
    ['only spaces', '   '],
  ])('needs a key: %s', async (_name, key) => {
    const actor = await addAdmin()
    expect(await recordsNothing(() => codeOf(classify(actor, key)))).toBe(
      'idempotency_key_required'
    )
  })

  it('refuses a key that is too long', async () => {
    const actor = await addAdmin()
    expect(await recordsNothing(() => codeOf(classify(actor, 'k'.repeat(257))))).toBe(
      'invalid_idempotency_key'
    )
    await classify(actor, 'k'.repeat(256))
  })

  // ── The actor ─────────────────────────────────────────────────────────────

  const soon = () => Math.floor(Date.now() / 1000) + 5
  const lostActors: [string, (proof: ActorProof) => Promise<unknown>][] = [
    [
      'disabled',
      ({ adminId }) =>
        pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [adminId]),
    ],
    [
      'given a new session version',
      ({ adminId }) =>
        pool.query(
          'UPDATE control_admin_users SET session_version = session_version + 1 WHERE id = $1',
          [adminId]
        ),
    ],
    [
      'deleted',
      ({ adminId }) => pool.query('DELETE FROM control_admin_users WHERE id = $1', [adminId]),
    ],
    ['logged out', ({ jti, exp }) => revokeAdminTokenJti(jti, exp)],
    [
      'expired',
      ({ exp }) => new Promise(resolve => setTimeout(resolve, exp * 1000 - Date.now() + 500)),
    ],
  ]

  it.each(lostActors)('an actor %s before commit records nothing', async (how, lose) => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    await classify(actor)
    const input = await decisionOn(other, { disposition: 'same_person', targetUserId: userId })
    const proof = await proofOf(actor, how === 'expired' ? { exp: soon() } : {})
    let lost = false
    const once = beforeWrite(async () => {
      if (!lost) await lose(proof)
      lost = true
    })
    const sent: string[] = []
    const hooks: Hooks = {
      beforeQuery: async (text, db) => {
        sent.push(text)
        await once.beforeQuery!(text, db)
      },
    }
    await recordsNothing(async () => {
      expect(await codeOf(during(hooks, () => resolvePlan(proof, input)))).toBe('actor_not_current')
      expect(lost).toBe(true)
      // It is refused at once, and does not first wait for a plan.
      expect(sent.filter(text => text.includes('FOR UPDATE'))).toEqual([])
      expect(await codeOf(classifyAll(proof, randomUUID()))).toBe('actor_not_current')
    })
  })

  it.each(lostActors.slice(3))(
    'an actor %s while the write waits for a plan records nothing',
    async (how, lose) => {
      const [actor, other] = [await addAdmin(), await addAdmin()]
      await classify(actor)
      await move('control_admin_users', other, newAddress())
      const proof = await proofOf(actor, how === 'expired' ? { exp: soon() } : {})
      await recordsNothing(async () => {
        const letGo = await holdRowsOf(PLANS)
        const result = codeOf(classifyAll(proof, randomUUID()))
        await waitUntilBlocked()
        await lose(proof)
        await letGo()
        expect(await result).toBe('actor_not_current')
      })
    }
  )

  // ── Revisions and drift ───────────────────────────────────────────────────

  it('a stale classifier cannot overwrite a newer blocked plan', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    await classify(actor)
    // Without this the first classifier would have nothing to write.
    await pool.query('UPDATE control_admin_users SET username = $2 WHERE id = $1', [
      other,
      'fixture-renamed',
    ])

    let newer: PlanRow | undefined
    let attempts = 0
    const receipt = await during(
      beforeWrite(async attempt => {
        attempts = attempt
        if (attempt > 1) return
        await addUser(email)
        await classify(actor)
        newer = await planRow(other)
      }),
      () => classify(actor)
    )

    expect(newer).toMatchObject({ classification: 'blocked', revision: '2' })
    expect(attempts).toBe(2)
    expect(await planRow(other)).toEqual(newer)
    expect(receipt.revisions[other]).toBe(2)
  })

  it('a classifier that overlaps with a decision does not overwrite it', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const targetUserId = await addUser(email)
    await classify(actor)
    const held = gate()
    const decided = during({ beforeCommit: async sent => isWrite(sent) && held.pause() }, () =>
      decide(actor, other, { disposition: 'same_person', targetUserId })
    )
    await held.reached
    // The classifier has something to write and cannot see the decision yet.
    await pool.query('UPDATE control_admin_users SET username = $2 WHERE id = $1', [
      other,
      `fixture-${randomUUID()}`,
    ])
    const classified = classify(actor)
    await waitUntilBlocked()
    held.open()

    expect((await decided).revisions).toEqual({ [other]: 2 })
    expect((await classified).revisions).toEqual({ [actor]: 1, [other]: 3 })
    const plan = await planRow(other)
    expect(plan.resolution).toMatchObject({ targetUserId, observedDigest: null })
    const history = (await journalRows()).filter(row => row.legacy_admin_id === other)
    expect(history.map(row => [row.prior_revision, row.new_revision])).toEqual([
      [null, '1'],
      ['1', '2'],
      ['2', '3'],
    ])
  })

  it('a plan that appears after the observation is not overwritten either', async () => {
    const actor = await addAdmin()
    let first: PlanRow | undefined
    await during(
      beforeWrite(async attempt => {
        if (attempt > 1) return
        await classify(actor)
        first = await planRow(actor)
      }),
      () => classify(actor)
    )
    expect(first).toBeDefined()
    expect(await planRow(actor)).toEqual(first)
  })

  it('a resolve that meets a newer revision is refused', async () => {
    const email = newAddress()
    const actor = await addAdmin(email)
    const userId = await addUser(email)
    await classify(actor)
    const input = await decisionOn(actor, { disposition: 'same_person', targetUserId: userId })
    const proof = await proofOf(actor)
    // The other decision comes between the observation and the write.
    const code = await codeOf(
      during(
        beforeWrite(() => resolvePlan(proof, { ...input, idempotencyKey: randomUUID() })),
        () => resolvePlan(proof, input)
      )
    )
    expect(code).toBe('plan_revision_conflict')
    expect((await planRow(actor)).revision).toBe('2')
    expect((await journalRows()).filter(row => row.action === 'resolve')).toHaveLength(1)
    expect(
      await recordsNothing(() =>
        codeOf(resolvePlan(proof, { ...input, observedRevision: 3, idempotencyKey: randomUUID() }))
      )
    ).toBe('plan_revision_conflict')
  })

  it('a resolve whose own snapshot shows drift writes no journal row', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    await classify(actor)
    const proof = await proofOf(actor)
    const input = await decisionOn(other, { disposition: 'same_person', targetUserId: userId })
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      userId,
      fixtureHash('changed'),
    ])
    await recordsNothing(async () =>
      expect(await codeOf(resolvePlan(proof, input))).toBe('observation_stale')
    )
  })

  it('a resolve on a plan whose remembered member has changed is refused', async () => {
    // The digest does not cover a member who matches no more.
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    await linkOperator(other, await addUser())
    await classify(actor)
    await move('users', userId, newAddress())
    await classify(actor)
    const input = await decisionOn(other, { disposition: 'distinct_person', targetUserId: userId })
    // Nobody has chosen this member, so their password is not judged.
    expect(await planRow(other)).toMatchObject({
      observed_target_user_id: userId,
      target_credential_class: null,
      credential_evidence: { target: null },
    })
    await retire(actor, userId)
    expect((await planOf(other)).fresh.digest).toBe(input.observedDigest)

    const proof = await proofOf(actor)
    await recordsNothing(async () =>
      expect(await codeOf(resolvePlan(proof, input))).toBe('observation_stale')
    )
    await classify(actor)
    await decide(actor, other, { disposition: 'distinct_person', targetUserId: userId })
  })

  it('a resolve on a plan that names another member than is found now is refused', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const targetUserId = await addUser(email)
    await classify(actor)
    await decide(actor, other, { disposition: 'distinct_person', targetUserId })
    // The decision ends with this change, and the member is in question again.
    await pool.query('UPDATE control_admin_users SET username = $2 WHERE id = $1', [
      other,
      `fixture-${randomUUID()}`,
    ])
    expect((await planOf(other)).fresh.targetUserId).toBe(targetUserId)
    expect((await planRow(other)).observed_target_user_id).toBeNull()
    const again = () => decide(actor, other, { disposition: 'same_person', targetUserId })
    expect(await recordsNothing(() => codeOf(again()))).toBe('observation_stale')
    await classify(actor)
    expect((await again()).revisions).toEqual({ [other]: 4 })
  })

  it('a source change after the snapshot leaves a receipt that reads effective: false', async () => {
    const email = newAddress()
    const actor = await addAdmin(email)
    const userId = await addUser(email)
    await classify(actor)
    const input = await decisionOn(actor, { disposition: 'same_person', targetUserId: userId })
    const proof = await proofOf(actor)
    const receipt = await during(
      beforeWrite(() =>
        pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
          userId,
          fixtureHash('changed'),
        ])
      ),
      () => resolvePlan(proof, input)
    )

    expect(receipt).toMatchObject({ status: 'RECORDED', revisions: { [actor]: 2 } })
    expect(await planRow(actor)).toMatchObject({
      classification: 'existing_user',
      observation_digest: input.observedDigest,
    })
    expect(await planOf(actor)).toMatchObject({
      revision: 2,
      effective: false,
      fresh: { classification: 'blocked' },
    })
  })

  it('a plan is effective only while a fresh classification says what is stored', async () => {
    const emails = [newAddress(), newAddress()]
    const [actor, other] = [await addAdmin(emails[0]), await addAdmin(emails[1])]
    const userId = await addUser(emails[0])
    await classify(actor)
    expect(await planOf(actor)).toMatchObject({ effective: false })
    expect(await planOf(other)).toMatchObject({ effective: true })
    await decide(actor, actor, { disposition: 'same_person', targetUserId: userId })
    expect(await planOf(actor)).toMatchObject({ effective: true })

    await linkOperator(other, userId)
    expect(await planOf(actor)).toMatchObject({ effective: false })

    // A new name changes no answer, but it is not what was recorded.
    const renamed = await addAdmin()
    await classify(actor)
    expect(await planOf(renamed)).toMatchObject({ effective: true })
    await pool.query('UPDATE control_admin_users SET username = $2 WHERE id = $1', [
      renamed,
      'fixture-renamed',
    ])
    expect(await planOf(renamed)).toMatchObject({
      effective: false,
      fresh: { classification: 'absent_user' },
    })
    await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [renamed])
    await classify(actor)
    expect(await planOf(renamed)).toMatchObject({
      effective: false,
      fresh: { classification: 'disabled_source' },
    })
  })

  it('a plan that is stored as blocked is not effective because the reason went away', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(email), await addAdmin()]
    const userId = await addUser(email)
    await linkOperator(other, userId)
    await classify(actor)
    await decide(actor, actor, { disposition: 'same_person', targetUserId: userId })
    const blocked = await planRow(actor)
    expect(blocked.blockers).toEqual(['RELATIONSHIP_CONFLICT'])

    // The answer lies with the other administrator, so the digest stays the same.
    await decide(actor, other, { disposition: 'distinct_person', targetUserId: userId })
    const later = await planOf(actor)
    expect(later.fresh).toMatchObject({
      classification: 'existing_user',
      digest: blocked.observation_digest,
    })
    expect(later.effective).toBe(false)
    await classify(actor)
    expect((await planOf(actor)).effective).toBe(true)
  })

  // ── Decisions ─────────────────────────────────────────────────────────────

  it('a decision is stored with the next revision and what it was taken on', async () => {
    const email = newAddress()
    const actor = await addAdmin(email)
    const [userId, linkedId] = [await addUser(email), await addUser()]
    await linkOperator(actor, linkedId)
    // Raises the generation of the password, which every address change does.
    for (const address of [newAddress(), email]) await move('users', userId, address)
    const raised = await pool.query<{ generation: string }>(
      'SELECT password_auth_generation::text AS generation FROM users WHERE id = $1',
      [userId]
    )
    expect(Number(raised.rows[0]!.generation)).toBeGreaterThan(1)
    await classify(actor)
    const input = await decisionOn(actor, {
      disposition: 'same_person',
      targetUserId: userId,
      distinctUserIds: [linkedId],
    })
    const receipt = await resolvePlan(await proofOf(actor), input)

    expect(receipt).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      status: 'RECORDED',
      revisions: { [actor]: 2 },
      replayed: false,
    })
    const plan = await planRow(actor)
    const resolution = {
      disposition: 'same_person',
      targetUserId: userId,
      distinctUserIds: [linkedId],
      observedDigest: input.observedDigest,
      observedRevision: 1,
      observedTargetUserId: null,
      targetGenerations: {
        lifecycleVersion: '1',
        passwordAuthGeneration: raised.rows[0]!.generation,
        adminAuthorityGeneration: '1',
      },
      corroboration: input.corroboration,
      reason: input.reason,
    }
    expect(plan).toMatchObject({
      revision: '2',
      classification: 'existing_user',
      blockers: [],
      observed_target_user_id: userId,
      contenders: [{ userId, lifecycleState: 'active' }],
      resolution,
    })
    expect(await planOf(actor)).toMatchObject({ effective: true })
    const row = (await journalRows()).at(-1)!
    expect(row).toMatchObject({
      action: 'resolve',
      outcome: 'RECORDED',
      legacy_admin_id: actor,
      target_user_id: userId,
      prior_revision: '1',
      new_revision: '2',
      detail: { classification: 'existing_user', resolution },
    })

    // Another classification finds nothing new and leaves the decision alone.
    await classify(actor)
    expect(await planRow(actor)).toEqual(plan)
  })

  it('journal and log name the administrator who decided, not the one it is about', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    const setVersion = (id: string, version: number) =>
      pool.query('UPDATE control_admin_users SET session_version = $2 WHERE id = $1', [id, version])
    await setVersion(actor, 7)
    await setVersion(other, 4)
    const output = capturePinoOutput()
    onTestFinished(() => output.restore())
    const [classified, decided] = [
      await classify(actor),
      await decide(actor, other, { disposition: 'same_person', targetUserId: userId }),
    ]

    const rows = await journalRows()
    expect(rows.map(row => [row.action, row.legacy_admin_id]).sort()).toEqual(
      [
        ['classify', actor],
        ['classify', other],
        ['resolve', other],
      ].sort()
    )
    for (const row of rows) {
      expect([row.actor_control_admin_id, row.actor_session_version]).toEqual([actor, '7'])
    }
    expect((await planRow(other)).observed_session_version).toBe('4')
    expect(
      output
        .records()
        .filter(({ event }) => event === 'identity_migration_recorded')
        .map(record => [record.action, record.operationId, record.actor])
    ).toEqual([
      ['classify', classified.operationId, actor],
      ['resolve', decided.operationId, actor],
    ])
  })

  it('a deleted target blocks with TARGET_USER_REMOVED and is never replaced by the proposal', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    await classify(actor)
    const { proposed_user_id } = await planRow(other)
    await decide(actor, other, { disposition: 'same_person', targetUserId: userId })
    expect(await planOf(other)).toMatchObject({ effective: true })
    expect((await retire(actor, userId)).outcome).toBe('deleted')
    expect(await planOf(other)).toMatchObject({ effective: false })

    for (const _time of [1, 2]) {
      await classify(actor)
      expect(await planRow(other)).toMatchObject({
        classification: 'blocked',
        blockers: ['TARGET_USER_REMOVED'],
        observed_target_user_id: userId,
        proposed_user_id,
        contenders: [{ userId, matchedBy: [], lifecycleState: 'deleted' }],
        observed_target_lifecycle_version: null,
      })
    }

    // Only a decision taken after it allows a new account.
    await decide(actor, other, { disposition: 'distinct_person', targetUserId: null })
    expect(await planRow(other)).toMatchObject({
      classification: 'absent_user',
      observed_target_user_id: null,
      proposed_user_id,
      contenders: [],
      resolution: { observedTargetUserId: userId, targetGenerations: null },
    })
    expect(await planOf(other)).toMatchObject({ effective: true })
  })

  it('an email swap between two administrators clears after a fresh classify', async () => {
    const [one, two] = [newAddress(), newAddress()]
    const [actor, other] = [await addAdmin(one), await addAdmin(two)]
    const userId = await addUser(one)
    await classify(actor)
    await decide(actor, actor, { disposition: 'same_person', targetUserId: userId })
    const plans = await planRows()
    await move('control_admin_users', actor, newAddress())
    await move('control_admin_users', other, one)
    await move('control_admin_users', actor, two)
    await move('users', userId, two)
    for (const id of [actor, other]) expect(await planOf(id)).toMatchObject({ effective: false })

    await classify(actor)
    expect(await planOf(other)).toMatchObject({
      effective: true,
      fresh: { classification: 'absent_user' },
    })
    expect((await planRow(actor)).blockers).toEqual(
      expect.arrayContaining(['SAME_PERSON_UNVERIFIED'])
    )
    await decide(actor, actor, { disposition: 'same_person', targetUserId: userId })
    expect(await planOf(actor)).toMatchObject({
      effective: true,
      fresh: { classification: 'existing_user', targetUserId: userId },
    })
    expect((await planRows()).map(plan => plan.proposed_user_id)).toEqual(
      plans.map(plan => plan.proposed_user_id)
    )
  })

  it('a distinct_person decision never merges the accounts', async () => {
    const email = newAddress()
    const [actor, atAddress, linked] = [await addAdmin(), await addAdmin(email), await addAdmin()]
    const [userId, linkedId] = [await addUser(email), await addUser()]
    await linkOperator(linked, linkedId)
    await classify(actor)
    await decide(actor, atAddress, { disposition: 'distinct_person', targetUserId: userId })
    await decide(actor, linked, { disposition: 'distinct_person', targetUserId: linkedId })
    for (const _time of [1, 2]) {
      expect(await planRow(atAddress)).toMatchObject({
        classification: 'blocked',
        blockers: ['ADDRESS_BINDING_CONFLICT'],
        observed_target_user_id: null,
      })
      expect(await planRow(linked)).toMatchObject({
        classification: 'absent_user',
        observed_target_user_id: null,
        contenders: [],
      })
      await classify(actor)
    }
    expect(await planOf(atAddress)).toMatchObject({ effective: false })
    expect(await planOf(linked)).toMatchObject({ effective: true })
  })

  it('a decision can be corrected, also when it hides the member', async () => {
    const actor = await addAdmin()
    const linkedId = await addUser()
    await linkOperator(actor, linkedId)
    await classify(actor)
    await decide(actor, actor, { disposition: 'distinct_person', targetUserId: linkedId })
    expect((await planOf(actor)).fresh).toMatchObject({
      classification: 'absent_user',
      contenders: [],
    })
    await decide(actor, actor, { disposition: 'same_person', targetUserId: linkedId })
    expect((await planOf(actor)).fresh).toMatchObject({
      classification: 'blocked',
      targetUserId: linkedId,
      blockers: ['LINKED_EMAIL_DIVERGENCE'],
    })
  })

  it('a disabled administrator can be decided on, and stays disabled_source', async () => {
    const email = newAddress()
    const [actor, disabled] = [await addAdmin(email), await addAdmin()]
    const userId = await addUser(email)
    await linkOperator(disabled, userId)
    await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [disabled])
    await classify(actor)
    await decide(actor, actor, { disposition: 'same_person', targetUserId: userId })
    expect((await planOf(actor)).fresh.blockers).toEqual(['RELATIONSHIP_CONFLICT'])

    await decide(actor, disabled, { disposition: 'distinct_person', targetUserId: userId })
    expect(await planRow(disabled)).toMatchObject({
      classification: 'disabled_source',
      revision: '2',
      resolution: { targetUserId: userId },
    })
    await classify(actor)
    expect(await planOf(actor)).toMatchObject({
      effective: true,
      fresh: { classification: 'existing_user' },
    })
  })

  it('an old decision does not count again when an address goes back', async () => {
    const [first, second] = [newAddress(), newAddress()]
    const [actor, other] = [await addAdmin(), await addAdmin(first)]
    const linkedId = await addUser(second)
    await linkOperator(other, linkedId)
    await classify(actor)
    await decide(actor, other, { disposition: 'distinct_person', targetUserId: linkedId })
    const decided = await planRow(other)
    expect(decided.classification).toBe('absent_user')

    await move('control_admin_users', other, second)
    await classify(actor)
    const handedOver = await planRow(other)
    expect(handedOver).toMatchObject({ classification: 'blocked', revision: '3' })
    expect(handedOver.resolution).toEqual({ ...decided.resolution, observedDigest: null })
    await move('control_admin_users', other, first)

    await classify(actor)
    const back = await planRow(other)
    expect(back.observation_digest).toBe(decided.observation_digest)
    expect(back).toMatchObject({ classification: 'blocked', contenders: [{ userId: linkedId }] })
    // The journal still knows what was decided.
    expect((await journalRows()).find(row => row.action === 'resolve')?.detail.resolution).toEqual(
      decided.resolution
    )
  })

  it('a same_person decision does not count again when an address goes back', async () => {
    const address = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(address)]
    const targetUserId = await addUser(address)
    await classify(actor)
    await decide(actor, other, { disposition: 'same_person', targetUserId })
    const decided = await planRow(other)
    expect(decided.classification).toBe('existing_user')

    for (const [email, revision] of [
      [address.toUpperCase(), '3'],
      [address, '4'],
    ] as const) {
      await move('control_admin_users', other, email)
      await classify(actor)
      const plan = await planRow(other)
      expect(plan).toMatchObject({ classification: 'blocked', revision })
      expect(plan.blockers).toContain('SAME_PERSON_UNVERIFIED')
      expect(plan.resolution).toEqual({ ...decided.resolution, observedDigest: null })
    }
    expect((await planRow(other)).observation_digest).toBe(decided.observation_digest)
  })

  it('a plan is written when only the digest differs, so its decision does not come back', async () => {
    const [first, second, address] = [newAddress(), newAddress(), newAddress()]
    // Nothing blocks a disabled administrator, whether a decision counts or not.
    const [actor, disabled] = [await addAdmin(address), await addAdmin(first)]
    const targetUserId = await addUser(address)
    await linkOperator(disabled, targetUserId)
    await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [disabled])
    // The actor has the member's address, which a decision binds only while it counts.
    const isCounted = async () =>
      (await planOf(actor)).fresh.blockers.includes('ADDRESS_BINDING_CONFLICT')

    await classify(actor)
    expect(await isCounted()).toBe(false)
    await decide(actor, disabled, { disposition: 'same_person', targetUserId })
    const decided = await planRow(disabled)
    expect(await isCounted()).toBe(true)

    await move('control_admin_users', disabled, second)
    await classify(actor)
    const moved = await planRow(disabled)
    const found = ({ classification, observed_target_user_id, contenders, blockers }: PlanRow) => ({
      classification,
      observed_target_user_id,
      contenders,
      blockers,
    })
    expect(found(moved)).toEqual(found(decided))
    expect(moved.observation_digest).not.toBe(decided.observation_digest)
    expect(moved.revision).toBe('3')

    await move('control_admin_users', disabled, first)
    await classify(actor)
    const back = await planRow(disabled)
    expect(back.observation_digest).toBe(decided.observation_digest)
    expect(back.resolution).toEqual({ ...decided.resolution, observedDigest: null })
    expect(await isCounted()).toBe(false)
  })

  it('a plan without a decision is also written when only the digest differs', async () => {
    const actor = await addAdmin()
    await classify(actor)
    const before = await planRow(actor)
    await move('control_admin_users', actor, newAddress())
    await classify(actor)
    const { observation_digest, updated_at, ...after } = await planRow(actor)
    expect(before).toMatchObject({ ...after, revision: '1' })
    expect(after.revision).toBe('2')
    expect(observation_digest).not.toBe(before.observation_digest)
    expect(updated_at).not.toEqual(before.updated_at)
  })

  describe('what a decision may say', () => {
    const LONG = 'x'.repeat(513)
    type Case = [
      string,
      (ids: { userId: string; otherId: string; reservedId: string }) => Record<string, unknown>,
      string,
      string?,
    ]
    const cases: Case[] = [
      [
        'same_person without a member',
        () => ({ targetUserId: null }),
        'invalid_resolution',
        'targetUserId',
      ],
      [
        'no member field',
        () => ({ targetUserId: undefined }),
        'invalid_resolution',
        'targetUserId',
      ],
      [
        'a member that is no UUID',
        () => ({ targetUserId: 'member' }),
        'invalid_resolution',
        'targetUserId',
      ],
      [
        'a member in upper case',
        ({ userId }) => ({ targetUserId: userId.toUpperCase() }),
        'invalid_resolution',
        'targetUserId',
      ],
      ['the reserved id', ({ reservedId }) => ({ targetUserId: reservedId }), 'reserved_user_id'],
      [
        'the reserved id as somebody else',
        ({ reservedId }) => ({ distinctUserIds: [reservedId] }),
        'reserved_user_id',
      ],
      [
        'same_person for somebody who is no match',
        ({ otherId }) => ({ targetUserId: otherId }),
        'target_not_a_match',
      ],
      [
        'distinct_person for somebody who is not shown',
        ({ otherId }) => ({ disposition: 'distinct_person', targetUserId: otherId }),
        'member_not_shown',
      ],
      [
        'somebody else who is not shown',
        ({ otherId }) => ({ distinctUserIds: [otherId] }),
        'member_not_shown',
      ],
      [
        'one member as both',
        ({ userId }) => ({ distinctUserIds: [userId] }),
        'invalid_resolution',
        'distinctUserIds',
      ],
      [
        'somebody else who is no UUID',
        () => ({ distinctUserIds: ['member'] }),
        'invalid_resolution',
        'distinctUserIds.0',
      ],
      [
        'nobody while the member shown is active',
        () => ({ disposition: 'distinct_person', targetUserId: null }),
        'member_still_active',
      ],
      [
        'another disposition',
        () => ({ disposition: 'merge' }),
        'invalid_resolution',
        'disposition',
      ],
      [
        'no corroboration',
        () => ({ corroboration: undefined }),
        'invalid_resolution',
        'corroboration',
      ],
      [
        'a blank record',
        () => ({ corroboration: { identityRecord: ' \n', controlOfBothAccounts: 'fixture' } }),
        'invalid_resolution',
        'corroboration.identityRecord',
      ],
      [
        'a check of invisible characters',
        () => ({
          corroboration: { identityRecord: 'fixture', controlOfBothAccounts: '\u200b\u2060' },
        }),
        'invalid_resolution',
        'corroboration.controlOfBothAccounts',
      ],
      [
        'a long record',
        () => ({ corroboration: { identityRecord: LONG, controlOfBothAccounts: 'fixture' } }),
        'invalid_resolution',
        'corroboration.identityRecord',
      ],
      ['a blank reason', () => ({ reason: '' }), 'invalid_resolution', 'reason'],
      ['a long reason', () => ({ reason: LONG }), 'invalid_resolution', 'reason'],
      [
        'a reason that nobody filled in',
        () => ({ reason: '<why you decide this>' }),
        'invalid_resolution',
        'reason',
      ],
      [
        'a reason that JSONB refuses',
        () => ({ reason: 'fixture\u0000' }),
        'invalid_resolution',
        'reason',
      ],
      [
        'a reason with half a character',
        () => ({ reason: 'fixture \ud800' }),
        'invalid_resolution',
        'reason',
      ],
      [
        'an unknown field',
        () => ({ distinctUserIDs: [] }),
        'invalid_resolution',
        'distinctUserIDs',
      ],
      [
        'a digest that is none',
        () => ({ observedDigest: 'x' }),
        'invalid_resolution',
        'observedDigest',
      ],
      [
        'a revision that is none',
        () => ({ observedRevision: 1.5 }),
        'invalid_resolution',
        'observedRevision',
      ],
      [
        'an administrator that is no UUID',
        () => ({ legacyAdminId: 'x' }),
        'invalid_resolution',
        'legacyAdminId',
      ],
    ]

    it.each(cases)('refuses %s', async (_name, change, code, field) => {
      const email = newAddress()
      const actor = await addAdmin(email)
      const [userId, otherId] = [await addUser(email), await addUser()]
      await classify(actor)
      const reservedId = (await planRow(actor)).proposed_user_id
      const good = await decisionOn(actor, { disposition: 'same_person', targetUserId: userId })
      const bad = { ...good, ...change({ userId, otherId, reservedId }) } as ResolveInput
      const proof = await proofOf(actor)

      const error = await recordsNothing(() =>
        resolvePlan(proof, bad).then(
          () => null,
          (thrown: unknown) => thrown
        )
      )
      expect(error).toBeInstanceOf(IdentityMigrationError)
      expect(error).toMatchObject({ code, detail: field === undefined ? {} : { field } })

      // The same without the mistake is recorded.
      expect(await resolvePlan(proof, good)).toMatchObject({ replayed: false })
    })

    it('refuses a decision about nobody', async () => {
      const actor = await addAdmin()
      await classify(actor)
      const code = await recordsNothing(() =>
        codeOf(decide(actor, actor, { disposition: 'distinct_person', targetUserId: null }))
      )
      expect(code).toBe('nothing_to_decide')
    })

    it('refuses same_person for a member who only used to match', async () => {
      const email = newAddress()
      const actor = await addAdmin(email)
      const userId = await addUser(email)
      await classify(actor)
      await move('users', userId, newAddress())
      await classify(actor)
      expect((await planOf(actor)).fresh.contenders).toMatchObject([{ userId, matchedBy: [] }])
      const code = await recordsNothing(() =>
        codeOf(decide(actor, actor, { disposition: 'same_person', targetUserId: userId }))
      )
      expect(code).toBe('target_not_a_match')
      // That this is somebody else can be said.
      await decide(actor, actor, { disposition: 'distinct_person', targetUserId: userId })
      expect(await planOf(actor)).toMatchObject({ effective: true })
    })

    it('several linked members can all be somebody else', async () => {
      const actor = await addAdmin()
      const linked = [await addUser(), await addUser()].sort()
      await linkOperator(actor, linked[0]!)
      await gfsDesktopOperatorLinkService.unlink({
        desktopUserId: linked[0]!,
        controlAdminId: actor,
        operatorSub: actor,
      })
      await pool.query(
        `INSERT INTO gfs_desktop_operator_links
           (id, lineage_id, generation, user_id, control_admin_id, state, source, created_by, row_version)
         VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1, $2, 'active', 'initial_setup', $2, 1)`,
        [linked[1], actor]
      )
      await classify(actor)
      expect((await planOf(actor)).fresh.targetUserId).toBeNull()
      await decide(actor, actor, {
        disposition: 'distinct_person',
        targetUserId: null,
        distinctUserIds: [linked[1]!, linked[0]!, linked[1]!],
      })
      expect(await planRow(actor)).toMatchObject({
        classification: 'absent_user',
        resolution: { distinctUserIds: linked },
      })
    })

    it('needs a plan', async () => {
      const [actor, other] = [await addAdmin(), await addAdmin()]
      await classify(actor)
      const input = await decisionOn(other, { disposition: 'distinct_person', targetUserId: null })
      const late = await addAdmin()
      await pool.query('DELETE FROM control_admin_users WHERE id = $1', [other])
      const proof = await proofOf(actor)
      for (const legacyAdminId of [late, other, randomUUID() as string]) {
        const code = await recordsNothing(() =>
          codeOf(resolvePlan(proof, { ...input, legacyAdminId, idempotencyKey: randomUUID() }))
        )
        expect(code).toBe('plan_not_found')
      }
    })
  })

  // ── Limits ────────────────────────────────────────────────────────────────

  /** Waits until some connection to this database waits for a lock. */
  async function waitUntilBlocked() {
    await vi.waitFor(
      async () => {
        const result = await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`
        )
        expect(result.rowCount).toBeGreaterThan(0)
      },
      { timeout: 5_000, interval: 20 }
    )
  }

  /** Locks every row of a table until the function that it returns is called. */
  async function holdRowsOf(table: string): Promise<() => Promise<void>> {
    const holder = await pool.connect()
    let isHeld = true
    const letGo = async () => {
      if (!isHeld) return
      isHeld = false
      await holder.query('ROLLBACK')
      holder.release()
    }
    onTestFinished(letGo)
    await holder.query('BEGIN')
    // The migration leaves a limit on the connections that it used.
    await holder.query('SET LOCAL idle_in_transaction_session_timeout = 0')
    await holder.query(`SELECT 1 FROM ${table} FOR UPDATE`)
    return letGo
  }

  it('stays inside the limits that were agreed', () => {
    expect(IDENTITY_MIGRATION_LIMITS.attempts).toBeLessThanOrEqual(3)
    expect(IDENTITY_MIGRATION_LIMITS.overallMs).toBeLessThanOrEqual(60_000)
  })

  it('observes in a read-only snapshot, and bounds every transaction in the database', async () => {
    const actor = await addAdmin()
    const seen: Record<string, string>[] = []
    const settings = async (text: string, db: DbClient) => {
      if (!/FROM users|FOR SHARE/.test(text)) return
      const names = [
        'transaction_isolation',
        'transaction_read_only',
        'lock_timeout',
        'statement_timeout',
      ]
      const values = await db.query(
        `SELECT ${names.map(name => `current_setting('${name}') AS ${name}`).join(', ')}`
      )
      seen.push(values.rows[0] as Record<string, string>)
    }
    await during({ beforeQuery: settings }, () => classify(actor))
    const [observation, write] = [seen[0], seen.at(-1)]
    const limits = { lock_timeout: '10s', statement_timeout: '15s' }
    expect(observation).toEqual({
      transaction_isolation: 'repeatable read',
      transaction_read_only: 'on',
      ...limits,
    })
    expect(write).toEqual({
      transaction_isolation: 'read committed',
      transaction_read_only: 'off',
      ...limits,
    })
  })

  it.each([
    ['the actor', 'control_admin_users'],
    ['the plans', PLANS],
  ])(
    'a held lock ends in 503 within 60 s and records nothing: %s',
    async (_name, table) => {
      const actor = await addAdmin()
      await classify(actor)
      await pool.query('UPDATE control_admin_users SET username = $2 WHERE id = $1', [
        actor,
        'fixture-renamed',
      ])
      const letGo = await holdRowsOf(table)
      const started = Date.now()
      await recordsNothing(async () => {
        const response = await post(await sessionOf(actor), '/classify')
        expect(response.status).toBe(503)
        expect(response.body).toEqual({ error: 'identity_migration_busy' })
      })
      expect(Date.now() - started).toBeLessThan(60_000)
      await letGo()
      expect((await classify(actor)).revisions).toEqual({ [actor]: 2 })
    },
    90_000
  )

  it.each([
    ['a statement timeout', '57014'],
    ['a deadlock', '40P01'],
  ])('%s leads to another attempt', async (_name, code) => {
    const actor = await addAdmin()
    let attempts = 0
    const output = capturePinoOutput()
    onTestFinished(() => output.restore())
    const receipt = await during(
      {
        beforeQuery: async (text, db) => {
          if (!isActorLock(text) || (attempts += 1) > 1) return
          await db.query(`DO $$ BEGIN RAISE 'fixture' USING ERRCODE = '${code}'; END $$`)
        },
      },
      () => classify(actor)
    )
    expect(attempts).toBe(2)
    expect(receipt).toMatchObject({ revisions: { [actor]: 1 }, replayed: false })
    expect(await journalRows()).toHaveLength(1)
    expect(
      output.records().filter(({ event }) => event === 'identity_migration_attempt_lost')
    ).toMatchObject([{ attempt: 1, cause: code }])
  })

  it('three snapshots that each find new drift end in 503 and record nothing', async () => {
    const [actor, other] = [await addAdmin(), await addAdmin()]
    await classify(actor)
    const before = await records()
    let attempts = 0
    const code = await codeOf(
      during(
        beforeWrite(async attempt => {
          attempts = attempt
          await pool.query(
            `UPDATE ${PLANS} SET revision = revision + 1 WHERE legacy_admin_id = $1`,
            [other]
          )
        }),
        () => classify(actor)
      )
    )
    expect(code).toBe('identity_migration_busy')
    expect(attempts).toBe(3)
    const after = await records()
    expect(after.journal).toEqual(before.journal)
    expect(after.plans).toEqual(
      before.plans.map(plan => (plan.legacy_admin_id === other ? { ...plan, revision: '4' } : plan))
    )
  })

  it('the 60 s limit also covers slow observations', async () => {
    const actor = await addAdmin()
    const proof = await proofOf(actor)
    const limits = { ...IDENTITY_MIGRATION_LIMITS, overallMs: 1_000 }
    // No statement is slow enough for its own limit, but all together are.
    let slowed = 0
    const slow = async (text: string, db: DbClient) => {
      if (text.startsWith('SET TRANSACTION')) return
      slowed += 1
      await db.query('SELECT pg_sleep(0.3)')
    }
    const started = Date.now()
    await recordsNothing(async () => {
      const code = await codeOf(
        during({ beforeQuery: slow }, () => classifyAll(proof, randomUUID(), limits))
      )
      expect(code).toBe('identity_migration_busy')
    })
    expect(Date.now() - started).toBeLessThan(2_500)
    // Nothing goes on in the background either.
    const atTheLimit = slowed
    await new Promise(resolve => setTimeout(resolve, 1_000))
    expect(slowed).toBe(atTheLimit)
  })

  it('a write that is still open at the limit records nothing afterwards', async () => {
    const actor = await addAdmin()
    const proof = await proofOf(actor)
    const limits = { ...IDENTITY_MIGRATION_LIMITS, overallMs: 1_500 }
    const held = gate()
    await recordsNothing(async () => {
      const code = codeOf(
        during({ beforeCommit: async sent => isWrite(sent) && held.pause() }, () =>
          classifyAll(proof, randomUUID(), limits)
        )
      )
      await held.reached
      expect(await code).toBe('identity_migration_busy')
      held.open()
      await new Promise(resolve => setTimeout(resolve, 500))
    })
  })

  describe('without a connection', () => {
    /** One connection, and as long a wait for it as in the service. */
    function smallPool(port?: number): Pool {
      const url = new URL(adminUrl!)
      url.pathname = `/${database}`
      if (port !== undefined) url.port = String(port)
      const { idleTimeoutMillis, connectionTimeoutMillis, statementTimeoutMillis } =
        corePoolBudget()
      expect(connectionTimeoutMillis).toBe(2_000)
      const small = createBoundedPgPoolForConnection(url.toString(), {
        max: 1,
        idleTimeoutMillis,
        connectionTimeoutMillis,
        statementTimeoutMillis,
      })
      onTestFinished(() => endPoolAndWaitForClients(small))
      return small
    }

    async function busyPool(): Promise<Pool> {
      const small = smallPool()
      const busy = await small.connect()
      onTestFinished(() => busy.release())
      return small
    }

    /** A server that accepts a connection and says nothing. */
    async function silentServer(): Promise<Pool> {
      const sockets: Socket[] = []
      const server = createServer(socket => sockets.push(socket))
      await new Promise<void>(resolve => server.listen(0, new URL(adminUrl!).hostname, resolve))
      onTestFinished(async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise(resolve => server.close(resolve))
      })
      return smallPool((server.address() as AddressInfo).port)
    }

    it.each([
      ['all connections are taken', busyPool],
      ['the database does not answer', silentServer],
    ])('a write and the list end in 503 when %s', async (_name, unusable) => {
      const actor = await addAdmin()
      await classify(actor)
      const proof = await proofOf(actor)
      const output = capturePinoOutput()
      onTestFinished(() => output.restore())
      await recordsNothing(async () => {
        testState.pool = await unusable()
        expect(await codeOf(classifyAll(proof, randomUUID()))).toBe('identity_migration_busy')
        expect(await codeOf(listPlans())).toBe('identity_migration_busy')
      })
      const lost = output
        .records()
        .filter(record => record.event === 'identity_migration_attempt_lost')
      expect(lost.map(record => [record.attempt, record.cause])).toEqual(
        [1, 2, 3, 1, 2, 3].map(attempt => [attempt, 'no_connection'])
      )
    })

    it('the overall limit also covers the wait', async () => {
      const proof = await proofOf(await addAdmin())
      testState.pool = await busyPool()
      const started = Date.now()
      const limits = { ...IDENTITY_MIGRATION_LIMITS, overallMs: 500 }
      expect(await codeOf(classifyAll(proof, randomUUID(), limits))).toBe('identity_migration_busy')
      expect(Date.now() - started).toBeLessThan(1_800)
    })
  })

  describe('a COMMIT without an answer', () => {
    /** The next write, or the next snapshot, loses its connection at the COMMIT. */
    function loseCommit(isCommitted: boolean, ofSnapshot = false): void {
      let isLost = false
      testState.pool = {
        connect: async () => {
          const client = await servicePool.connect()
          const { query, release } = client
          let isWriting = false
          const send = query.bind(client) as (text: string, values?: unknown[]) => Promise<unknown>
          client.query = (async (text: string, values?: unknown[]) => {
            isWriting ||= isActorLock(text)
            if (text !== 'COMMIT' || isWriting === ofSnapshot || isLost) return send(text, values)
            isLost = true
            if (isCommitted) await send(text)
            throw new Error('Connection terminated unexpectedly')
          }) as typeof client.query
          client.release = error => {
            client.query = query
            release.call(client, error)
          }
          return client
        },
      }
    }

    it.each([
      ['was recorded', true],
      ['was not recorded', false],
    ])('is 503 at once, and the same key tells that it %s', async (_name, isCommitted) => {
      const actor = await addAdmin()
      const proof = await proofOf(actor)
      const output = capturePinoOutput()
      onTestFinished(() => output.restore())
      loseCommit(isCommitted)
      expect(await codeOf(classifyAll(proof, 'fixture-key'))).toBe('identity_migration_busy')
      expect(await journalRows()).toHaveLength(isCommitted ? 1 : 0)
      const lost = output
        .records()
        .filter(record => record.event === 'identity_migration_attempt_lost')
      expect(lost).toMatchObject([{ attempt: 1, cause: 'commit_without_answer' }])

      const receipt = await classifyAll(proof, 'fixture-key')
      expect(receipt).toMatchObject({ revisions: { [actor]: 1 }, replayed: isCommitted })
      expect(await journalRows()).toMatchObject([{ operation_id: receipt.operationId }])
    })

    it('of a snapshot leads to another attempt, because it wrote nothing', async () => {
      const actor = await addAdmin()
      const proof = await proofOf(actor)
      const output = capturePinoOutput()
      onTestFinished(() => output.restore())
      for (const work of [() => classifyAll(proof, 'fixture-key'), () => listPlans()]) {
        loseCommit(false, true)
        await work()
      }
      expect(await journalRows()).toHaveLength(1)
      const lost = output
        .records()
        .filter(record => record.event === 'identity_migration_attempt_lost')
      expect(lost).toMatchObject([1, 2].map(() => ({ attempt: 1, cause: 'connection_lost' })))
    })
  })

  it('gives way to everybody else after each administrator', async () => {
    const email = newAddress()
    const actor = await addAdmin(email)
    const targetUserId = await addUser(email)
    for (let count = 0; count < 4; count += 1) await addAdmin()

    // Counts the rounds of the event loop. Timers and requests get their turn in each.
    let round = 0
    let isOver = false
    onTestFinished(() => {
      isOver = true
    })
    const next = () => {
      round += 1
      if (!isOver) setImmediate(next)
    }
    next()
    const rounds: number[] = []
    testState.classify = result => {
      rounds.push(round)
      return result
    }
    const roundsOf = async (work: () => Promise<unknown>) => {
      rounds.length = 0
      await work()
      return { classifications: rounds.length, rounds: new Set(rounds).size }
    }
    const proof = await proofOf(actor)
    const each = (classifications: number) => ({ classifications, rounds: classifications })
    expect(await roundsOf(() => classifyAll(proof, randomUUID()))).toEqual(each(5))
    expect(await roundsOf(() => inSnapshot(readEffectivePlans))).toEqual(each(5))
    expect(await roundsOf(() => listPlans())).toEqual(each(5))
    const input = await decisionOn(actor, { disposition: 'same_person', targetUserId })
    expect(await roundsOf(() => resolvePlan(proof, input))).toEqual(each(3))
    // The one with a decision is classified without it as well.
    expect(await roundsOf(() => listPlans())).toEqual(each(6))
  })

  it.each([
    [
      'classifies',
      (proof: ActorProof, limits: Limits) => classifyAll(proof, 'fixture-key', limits),
    ],
    ['lists the plans', (_proof: ActorProof, limits: Limits) => listPlans(limits)],
  ])('the limit ends a request in the middle that %s', async (_name, work) => {
    const actor = await addAdmin()
    for (let count = 1; count < 40; count += 1) await addAdmin()
    await classify(actor)
    const proof = await proofOf(actor)
    // Keeps the processor busy, for two seconds or more altogether.
    let classified = 0
    testState.classify = result => {
      classified += 1
      const until = Date.now() + 50
      while (Date.now() < until);
      return result
    }
    await recordsNothing(async () => {
      const limits = { ...IDENTITY_MIGRATION_LIMITS, overallMs: 1_000 }
      expect(await codeOf(work(proof, limits))).toBe('identity_migration_busy')
      const atTheLimit = classified
      expect(atTheLimit).toBeGreaterThan(0)
      expect(atTheLimit).toBeLessThan(40)
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(classified).toBe(atTheLimit)
    })
  })

  // ── Over HTTP ─────────────────────────────────────────────────────────────

  const BASE = '/api/v1/admin/identity-migration'
  const app = () => createApp(new MockGateway('mcp-server') as never)
  const sessionOf = async (adminId: string) =>
    `control_ui_admin_session=${signAdminToken(adminId, 'admin', (await proofOf(adminId)).sessionVersion)}`
  const get = (cookie: string) => request(app()).get(`${BASE}/plans`).set('Cookie', cookie)
  const post = (cookie: string, path: string, body: object = {}, key: string = randomUUID()) =>
    request(app())
      .post(`${BASE}${path}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send(body)

  it('an administrator classifies, reads and decides over HTTP', async () => {
    const email = newAddress()
    const actor = await addAdmin(email)
    const [userId, linkedId] = [await addUser(email), await addUser()]
    await linkOperator(actor, linkedId)
    const cookie = await sessionOf(actor)

    const classified = await post(cookie, '/classify')
    expect(classified.status).toBe(200)
    expect(classified.body).toEqual({
      operationId: expect.any(String),
      status: 'RECORDED',
      revisions: { [actor]: 1 },
      replayed: false,
    })

    const read = async () => {
      const response = await get(cookie)
      expect(response.status).toBe(200)
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(response.body.items).toHaveLength(1)
      return response.body.items[0]
    }
    const plan = await read()
    const { username } = await adminRow(actor)
    expect(plan).toEqual({
      ...JSON.parse(JSON.stringify(await planOf(actor))),
      administrator: { username, email, status: 'active' },
      members: expect.arrayContaining([
        expect.objectContaining({ userId, email, lifecycleState: 'active' }),
        expect.objectContaining({ userId: linkedId, matchedBy: ['operator_link'] }),
      ]),
    })
    expect(plan.effective).toBe(false)

    const decision = {
      disposition: 'same_person',
      targetUserId: userId,
      distinctUserIds: [linkedId],
      observedDigest: plan.fresh.digest,
      observedRevision: plan.revision,
      corroboration: { identityRecord: 'fixture', controlOfBothAccounts: 'fixture' },
      reason: 'fixture',
    }
    const key = randomUUID()
    const decided = await post(cookie, `/plans/${actor}/resolve`, decision, key)
    expect(decided.status).toBe(200)
    expect(decided.body).toMatchObject({ revisions: { [actor]: 2 }, replayed: false })
    const again = await post(cookie, `/plans/${actor}/resolve`, decision, key)
    expect(again.status).toBe(200)
    expect(again.body).toEqual({ ...decided.body, replayed: true })

    // The linked member is not shown any more, but can still be named.
    const after = await read()
    expect(after.effective).toBe(true)
    expect(after.fresh.contenders).toMatchObject([{ userId }])
    expect(after.members.map((member: { userId: string }) => member.userId).sort()).toEqual(
      [userId, linkedId].sort()
    )
    const late = await post(cookie, `/plans/${actor}/resolve`, decision)
    expect([late.status, late.body]).toEqual([409, { error: 'plan_revision_conflict' }])
  })

  it('names the administrators without a plan next to the plans', async () => {
    const actor = await addAdmin()
    const listed = async () => {
      const response = await get(await sessionOf(actor))
      const items = response.body.items as { legacyAdminId: string }[]
      return {
        items: items.map(item => item.legacyAdminId),
        withoutPlan: response.body.withoutPlan,
      }
    }
    expect(await listed()).toEqual({ items: [], withoutPlan: [actor] })
    await classify(actor)
    expect(await listed()).toEqual({ items: [actor], withoutPlan: [] })

    const late = [await addAdmin(), await addAdmin()]
    await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [late[0]])
    expect(await listed()).toEqual({ items: [actor], withoutPlan: [...late].sort() })
  })

  it('a member who was removed is listed without an address', async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    await classify(actor)
    await retire(actor, userId)
    const response = await get(await sessionOf(actor))
    const plan = response.body.items.find(
      (item: { legacyAdminId: string }) => item.legacyAdminId === other
    )
    expect(plan.members).toEqual([
      { userId, matchedBy: [], lifecycleState: 'deleted', email: null },
    ])
  })

  it.each([
    ['decision', 'resolution', { disposition: 'fixture-value' }],
    ['contender list', 'contenders', [{ member: 'fixture-value' }]],
  ])(
    'one plan that cannot be read is named, without what was found: %s',
    async (_name, column, value) => {
      const [actor, broken] = [await addAdmin(), await addAdmin()]
      await classify(actor)
      const input = await decisionOn(actor, { disposition: 'distinct_person', targetUserId: null })
      await pool.query(`UPDATE ${PLANS} SET ${column} = $2 WHERE legacy_admin_id = $1`, [
        broken,
        JSON.stringify(value),
      ])
      const { legacyAdminId, idempotencyKey: _key, ...body } = input
      const cookie = await sessionOf(actor)
      const output = capturePinoOutput()
      onTestFinished(() => output.restore())
      const responses = await recordsNothing(async () => [
        await get(cookie),
        await post(cookie, '/classify'),
        await post(cookie, `/plans/${legacyAdminId}/resolve`, body),
      ])
      for (const response of responses) {
        expect(response.status).toBe(500)
        expect(response.body).toEqual({ error: 'stored_plan_unreadable', legacyAdminId: broken })
      }
      expect(output.lines.join('')).toContain(broken)
      expect(output.lines.join('')).not.toContain('fixture-value')
    }
  )

  it(`no response or log line contains "${HASH_PREFIX}"`, async () => {
    const email = newAddress()
    const [actor, other] = [await addAdmin(), await addAdmin(email)]
    const userId = await addUser(email)
    const cookie = await sessionOf(actor)
    const keys: string[] = [randomUUID(), randomUUID(), randomUUID()]
    const output = capturePinoOutput()
    onTestFinished(() => output.restore())

    const read: string[] = []
    const written: string[] = []
    const keep = (list: string[], response: { status: number; text: string }) => {
      list.push(response.text)
      return response
    }
    expect(keep(written, await post(cookie, '/classify', {}, keys[0])).status).toBe(200)
    expect(keep(read, await get(cookie)).status).toBe(200)
    const {
      legacyAdminId,
      idempotencyKey: _key,
      ...body
    } = await decisionOn(other, {
      disposition: 'same_person',
      targetUserId: userId,
    })
    const path = `/plans/${legacyAdminId}/resolve`
    expect(keep(written, await post(cookie, path, body, keys[1])).status).toBe(200)
    expect(keep(written, await post(cookie, path, body, keys[2])).status).toBe(409)
    expect(keep(written, await post(cookie, path, {}, keys[2])).status).toBe(400)
    expect(keep(read, await get(cookie)).status).toBe(200)
    await pool.query(
      `UPDATE ${PLANS} SET resolution = jsonb_build_object('reason', $2::text) WHERE legacy_admin_id = $1`,
      [other, (await adminRow(other)).password_hash]
    )
    expect(keep(written, await get(cookie)).status).toBe(500)

    const hashes = [(await adminRow(actor)).password_hash, (await adminRow(other)).password_hash]
    const fingerprints = hashes.map(hash =>
      createHash('sha256').update(`identity-migration-v1:${hash}`).digest('hex')
    )
    // Both exist: one in the accounts, the other one in the plans.
    expect(hashes.every(hash => hash.startsWith(HASH_PREFIX))).toBe(true)
    expect(JSON.stringify(await planRows())).toContain(fingerprints[0])
    const everything = [...read, ...written, ...output.lines].join('\n')
    expect(output.lines.length).toBeGreaterThan(0)
    for (const secret of [
      HASH_PREFIX,
      ...fingerprints,
      ...keys,
      ...keys.map(key => createHash('sha256').update(key).digest('hex')),
      cookie.split('=')[1]!,
    ]) {
      expect(everything).not.toContain(secret)
    }
    // Only the list of plans has addresses, for the person who decides.
    expect(read.join('')).toContain(email)
    expect([...written, ...output.lines].join('\n')).not.toContain('@example.test')
  })

  // ── Next to the writers of accounts ───────────────────────────────────────

  const ENTRA_TENANT = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
  const oidcFake = createOidcMemberSignInFakeProvider({
    issuer: `https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`,
    memberSignInEnv: {
      CONTROL_API_OIDC_REGISTRATION_ID: 'fixture-idp',
      CONTROL_API_OIDC_TENANT_ID: ENTRA_TENANT,
    },
  })

  /** The whole sign-in, from the authorization request to the new account and its session. */
  async function signInWithOidc(email: string): Promise<void> {
    const profileFlow = express()
    profileFlow.use(express.json())
    profileFlow.use(createExternalOidcProfileFlowRouter(fakeChannelGateway({ channels: [] })))
    const browserBinding = randomBytes(32).toString('base64url')
    const begun = await request(profileFlow)
      .post('/external/oidc/profile-flow/attempts')
      .send({ browserBinding })
    expect(begun.status).toBe(200)
    const callback = oidcFake.authorize(begun.body.authorizationUrl, {
      sub: `fixture-${randomUUID()}`,
      tid: ENTRA_TENANT,
      email,
      email_verified: true,
    })
    const completed = await request(profileFlow)
      .post('/external/oidc/profile-flow/complete')
      .send({ ...callback, browserBinding })
    expect(completed.body).toMatchObject({ outcome: 'member_signed_in' })
  }

  function enableOidc() {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('CONTROL_API_OIDC_')) vi.stubEnv(name, undefined)
    }
    for (const [name, value] of Object.entries(oidcFake.env)) vi.stubEnv(name, value)
  }

  const setUp = (bootstrapUsername: string, email: string) =>
    setupInitialAdminWithDesktopWorkspace({
      bootstrapUsername,
      email,
      username: `fixture-${randomBytes(4).toString('hex')}`,
      displayName: 'Fixture',
      passwordHash: fixtureHash('setup'),
      agentNames: [],
      contextIds: [],
      linkDesktopOperator: true,
      requestId: null,
    })

  describe('classify does not deadlock with setup, link creation, retirement or OIDC sign-in, and none of them waits on it', () => {
    /** Each writer changes an account that the classification reads. */
    const writers: [
      string,
      (ids: { actor: string; other: string; userId: string; email: string }) => Promise<unknown>,
      RegExp,
    ][] = [
      [
        'link creation',
        ({ other, userId }) => linkOperator(other, userId),
        /INSERT INTO gfs_desktop_operator_links/,
      ],
      [
        'retirement',
        ({ actor, userId }) => retire(actor, userId),
        /desktop_user_retirement_operations/,
      ],
      ['OIDC sign-in', ({ email }) => signInWithOidc(email), /INSERT INTO user_oidc_links/],
    ]

    async function people() {
      enableOidc()
      const email = newAddress()
      const [actor, other] = [await addAdmin(), await addAdmin()]
      const userId = await addUser(email)
      await classify(actor)
      // Every plan has something to write.
      await move('control_admin_users', actor, newAddress())
      await move('control_admin_users', other, newAddress())
      return { actor, other, userId, email }
    }

    it.each(writers)(
      '%s finishes while a classification holds all its locks',
      async (_name, write) => {
        const ids = await people()
        const held = gate()
        const classified = during(
          { beforeCommit: async sent => isWrite(sent) && held.pause() },
          () => classify(ids.actor)
        )
        await held.reached
        await write(ids)
        held.open()
        expect((await classified).revisions).toEqual({ [ids.actor]: 2, [ids.other]: 2 })
      }
    )

    it.each(writers)(
      'a classification finishes while %s holds all its locks',
      async (_name, write, last) => {
        const ids = await people()
        const held = gate()
        const written = during(
          { beforeCommit: async sent => sent.some(text => last.test(text)) && held.pause() },
          () => write(ids)
        )
        await held.reached
        expect((await classify(ids.actor)).revisions).toEqual({ [ids.actor]: 2, [ids.other]: 2 })
        held.open()
        await written
      }
    )

    it('first setup finishes while a classification observes', async () => {
      const actor = await addAdmin(null)
      await pool.query('UPDATE control_admin_users SET last_login_at = NULL')
      const { username } = await adminRow(actor)
      const held = gate()
      const classified = during(
        { beforeCommit: async sent => !isWrite(sent) && held.pause() },
        () => classify(actor)
      )
      await held.reached
      const email = newAddress()
      expect(await setUp(username, email)).toMatchObject({ id: actor, email })
      held.open()
      expect((await classified).revisions).toEqual({ [actor]: 1 })
      expect(await planOf(actor)).toMatchObject({ effective: false })
    })

    // First setup changes the only active administrator, who then is the actor.
    // This is the one row that a write locks, so here the two take turns.
    it('first setup and a write by the same administrator take turns', async () => {
      for (const setupIsFirst of [true, false]) {
        await pool.query(`TRUNCATE ${PLANS}, control_admin_users, users CASCADE`)
        const actor = await addAdmin(null)
        await pool.query('UPDATE control_admin_users SET last_login_at = NULL')
        const { username } = await adminRow(actor)
        const proof = await proofOf(actor)
        const held = gate()
        const hold: Hooks = {
          beforeCommit: async sent => (setupIsFirst || isWrite(sent)) && held.pause(),
        }
        const run = [
          () => setUp(username, newAddress()),
          () => classifyAll(proof, randomUUID()),
        ] as (() => Promise<unknown>)[]
        if (!setupIsFirst) run.reverse()
        const first = during(hold, run[0]!)
        await held.reached
        const second = run[1]!()
        await waitUntilBlocked()
        held.open()
        const results = await Promise.all([first, second])
        expect(results.every(result => result !== null)).toBe(true)
        expect(await planRow(actor)).toMatchObject({ revision: '1' })
      }
    })

    it('all of them at once', async () => {
      enableOidc()
      const output = capturePinoOutput()
      onTestFinished(() => output.restore())
      const actors = [await addAdmin(), await addAdmin()]
      await classify(actors[0]!)
      const refusals: unknown[] = []
      const migrate = async (work: () => Promise<unknown>) => {
        const code = await codeOf(work())
        if (code !== 'nothing was refused') refusals.push(code)
      }
      for (let round = 0; round < 6; round += 1) {
        const emails = [newAddress(), newAddress()]
        const admins = [await addAdmin(emails[0]), await addAdmin()]
        const users = [await addUser(emails[0]), await addUser(emails[1]), await addUser()]
        await classify(actors[0]!)
        const input = await decisionOn(admins[0]!, {
          disposition: 'same_person',
          targetUserId: users[0]!,
        })
        await Promise.all([
          // The actors are written to as well: one is linked, both retire members.
          linkOperator(round === 0 ? actors[1]! : admins[1]!, users[0]!),
          retire(actors[0]!, users[2]!),
          signInWithOidc(emails[1]!),
          signInWithOidc(newAddress()),
          migrate(() => classify(actors[0]!)),
          migrate(() => classify(actors[1]!)),
          migrate(async () => resolvePlan(await proofOf(actors[1]!), input)),
        ])
      }
      const expected = ['identity_migration_busy', 'observation_stale', 'plan_revision_conflict']
      expect(refusals.filter(code => !expected.includes(code as string))).toEqual([])
      const causes = output
        .records()
        .filter(record => record.event === 'identity_migration_attempt_lost')
        .map(record => record.cause)
      expect(causes).not.toContain('40P01')
      await classify(actors[0]!)
      const plans = await inSnapshot(readEffectivePlans)
      expect(plans).toHaveLength(14)
    }, 60_000)
  })
})
