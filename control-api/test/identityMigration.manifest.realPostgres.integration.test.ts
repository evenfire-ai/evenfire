import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { createBoundedPgPoolForConnection } from '../src/boundedPgPool.js'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import type { Attestation } from '../src/services/identityMigration/attestation.js'
import {
  type AttestInput,
  type Manifest,
  type ManifestBlocker,
  attestManifest,
  readLocalReadiness,
  readManifest,
  showManifest,
} from '../src/services/identityMigration/manifest.js'
import {
  type ActorProof,
  classifyAll,
  listPlans,
  readEffectivePlans,
  resolvePlan,
} from '../src/services/identityMigration/planStore.js'
import {
  type BindingCorroboration,
  REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
  type RegistryObservation,
  type RegistryTranscript,
} from '../src/services/identityMigration/registryEvidence.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const testState = vi.hoisted(() => ({ pool: null as unknown }))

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
  const withTransaction: typeof actual.withTransaction = (work, _pool, options) =>
    actual.withTransaction(work, pool, options)
  return { ...actual, pool, corePool: pool, rateLimitPool: pool, withTransaction }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const PLANS = 'identity_migration_plans'
const JOURNAL = 'identity_migration_journal'
const MINUTE = 60_000
const NOW = new Date('2026-12-29T12:00:00.000Z')
const at = (milliseconds: number) => new Date(NOW.getTime() + milliseconds)

const DEPLOYMENT = 'd0000000-0000-4000-8000-000000000001'
const OTHER_DEPLOYMENT = 'd0000000-0000-4000-8000-000000000002'
const KEY = 'e0000000-0000-4000-8000-000000000001'
const OTHER_KEY = 'e0000000-0000-4000-8000-000000000002'
const ORG = '0a000000-0000-4000-8000-000000000001'

/** What the service asks to know the time. */
const DATABASE_TIME = 'SELECT clock_timestamp() AS now'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** JSON without spaces and with sorted keys, written here a second time on purpose. */
function sorted(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sorted).join(',')}]`
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const entries = Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${sorted(item)}`).join(',')}}`
}

/** A bcrypt-shaped value, put together at runtime. */
function fixtureHash(label: string): string {
  return ['', '2b', '12', sha256(`fixture-${label}`).slice(0, 53)].join('$')
}

const newAddress = () => `fixture-${randomUUID()}@example.test`

const PASSED = { result: 'passed', reference: 'fixture ticket 42' } as const
const NEVER_CONNECTED = { neverConnected: "This installation wasn't registered anywhere" }

/** Everything that has to be stated, with every check passed. */
function facts(change: Partial<Attestation> = {}): Attestation {
  return {
    observedDigest: '0'.repeat(64),
    censusVersion: 'fixture-census-1',
    releasePins: {
      controlApi: `registry.example.test/control-api@sha256:${'a'.repeat(64)}`,
      gfsController: 'registry.example.test/gfs-controller:1.2.3',
      workflowRecipes: 'workflow-recipes:1.2.3',
    },
    floorState: { requiredCapabilities: 'control-api:identity-foundation' },
    gfsIdentitySchema: {
      writer: { podCount: 1, pods: [{ name: 'gfsc-writer-1', prepared: 1 }] },
      reader: {
        podCount: 2,
        pods: [
          { name: 'gfsc-reader-1', prepared: 1 },
          { name: 'gfsc-reader-2', prepared: 1 },
        ],
      },
    },
    oldReaderSmoke: { ...PASSED, release: '1.2.2' },
    watchAndFeed: PASSED,
    backupReference: 'fixture backup 2026-12-29',
    restoreCheck: PASSED,
    recoveryOwner: "Fixture O'Owner",
    oidcCallback: { notApplicable: 'There is no provider connection' },
    managedServiceVersion: { notApplicable: 'Self-hosted' },
    memberRegistrationVersion: { version: '4.5.6' },
    registry: NEVER_CONNECTED,
    ...change,
  }
}

describeRealPostgres('identity migration readiness on real PostgreSQL', () => {
  /** Creates and drops the database of this suite, and ends connections to it. */
  let serverPool: Pool
  /** The owner of the schema, for fixtures and for looking at the tables. */
  let pool: Pool
  /** What the service uses, with the rights that it has when it serves. */
  let servicePool: Pool
  const database = `identity_manifest_${randomBytes(6).toString('hex')}`
  const saved = {
    registryVoucherPrivateKey: config.registryVoucherPrivateKey,
    registryVoucherKid: config.registryVoucherKid,
    registryConnectionMode: config.registryConnectionMode,
  }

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
        max: 5,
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
    Object.assign(config, {
      registryVoucherPrivateKey: '',
      registryVoucherKid: '',
      registryConnectionMode: 'self-hosted',
    })
    await pool.query(
      `TRUNCATE ${PLANS}, ${JOURNAL}, control_admin_users, control_admin_invitations, users,
                invitations, registry_connection, desktop_user_retirement_operations,
                gfs_resources CASCADE`
    )
  })

  afterEach(() => {
    Object.assign(config, saved)
  })

  const reason = { notApplicable: 'This installation has no global file system' }

  // ── Fixtures ──────────────────────────────────────────────────────────────

  async function addAdmin(email: string = newAddress()) {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO control_admin_users(username, email, password_hash)
       VALUES ($1, $2, $3) RETURNING id::text AS id`,
      [`fixture-${randomBytes(6).toString('hex')}`, email, fixtureHash(randomUUID())]
    )
    return result.rows[0]!.id
  }

  async function addUser(email: string = newAddress()) {
    const id = randomUUID() as string
    await pool.query('INSERT INTO users(id, email, password_hash) VALUES ($1, $2, $3)', [
      id,
      email,
      fixtureHash(id),
    ])
    return id
  }

  const setStatus = (id: string, status: string) =>
    pool.query('UPDATE control_admin_users SET status = $2 WHERE id = $1', [id, status])

  async function proofOf(adminId: string): Promise<ActorProof> {
    const result = await pool.query<{ session_version: number }>(
      'SELECT session_version FROM control_admin_users WHERE id = $1',
      [adminId]
    )
    return {
      adminId,
      sessionVersion: result.rows[0]!.session_version,
      jti: randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 3600,
    }
  }

  const classify = async (adminId: string) => classifyAll(await proofOf(adminId), randomUUID())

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

  const local = () => inSnapshot(readLocalReadiness)
  /** At `now`, or at the time of the database, which also wrote the attestations. */
  const manifest = (now?: Date) =>
    inSnapshot(async db => {
      const clock = await db.query<{ now: Date }>(DATABASE_TIME)
      return readManifest(db, now ?? clock.rows[0]!.now)
    })

  async function confirm(actorId: string, adminId: string, userId: string) {
    const plan = (await inSnapshot(readEffectivePlans)).find(
      ({ legacyAdminId }) => legacyAdminId === adminId
    )!
    await resolvePlan(await proofOf(actorId), {
      legacyAdminId: adminId,
      targetUserId: userId,
      observedDigest: plan.fresh.digest,
      observedRevision: plan.revision,
      disposition: 'same_person',
      corroboration: { identityRecord: 'fixture record', controlOfBothAccounts: 'fixture check' },
      reason: 'fixture reason',
      idempotencyKey: randomUUID(),
    })
  }

  /** Puts an attestation into the journal as it stands, also one that nobody could send. */
  async function store(
    attestation: unknown,
    digest: string,
    { outcome = 'RECORDED', at = null as Date | null } = {}
  ) {
    const id = randomUUID() as string
    await pool.query(
      `INSERT INTO ${JOURNAL}
         (operation_id, action, outcome, observation_digest, detail, actor_control_admin_id,
          actor_session_version, idempotency_key_hash, intent_fingerprint, recorded_at)
       VALUES ($1, 'attest', $2, $3, $4, $5, 0, $6, $6, COALESCE($7, clock_timestamp()))`,
      [id, outcome, digest, JSON.stringify({ attestation }), randomUUID(), sha256(id), at]
    )
    return id
  }

  /** An attestation for what is found now that the service would refuse or could not take. */
  async function plant(change: Partial<Attestation> = {}, now?: Date) {
    const { digest } = await local()
    return store(facts({ observedDigest: digest, ...change }), digest, { at: now ?? null })
  }

  /** The session of any administrator who may attest. */
  async function anyActor() {
    const found = await pool.query<{ id: string }>(
      `SELECT id::text AS id FROM control_admin_users WHERE status = 'active' ORDER BY id LIMIT 1`
    )
    return proofOf(found.rows[0]!.id)
  }

  async function input(change: Partial<AttestInput> = {}): Promise<AttestInput> {
    const { digest } = await local()
    return { ...facts({ observedDigest: digest }), idempotencyKey: randomUUID(), ...change }
  }

  /** Attests as an administrator does. With `now` the database says that it is that time. */
  async function attest(change: Partial<Attestation> = {}, now?: Date) {
    const [actor, statement] = [await anyActor(), await input(change)]
    if (!now) return (await attestManifest(actor, statement)).operationId
    interceptStatements(DATABASE_TIME, async () => {}, { rows: [{ now }] })
    try {
      const { operationId } = await attestManifest(actor, statement)
      await pool.query(`UPDATE ${JOURNAL} SET recorded_at = $2 WHERE operation_id = $1`, [
        operationId,
        now,
      ])
      return operationId
    } finally {
      testState.pool = servicePool
    }
  }

  /** Two active administrators, one with a member account and one without. */
  async function prepared() {
    const email = newAddress()
    const [matched, single] = [await addAdmin(email), await addAdmin()]
    const userId = await addUser(email)
    await classify(single)
    await confirm(single, matched, userId)
    return { matched, single, userId }
  }

  /**
   * Runs `before` ahead of every statement of the service that has this text. With
   * `answer` the service gets that, and the database does not see the statement.
   */
  function interceptStatements(
    text: string,
    before: (client: PoolClient, sql: string) => Promise<unknown>,
    answer?: { rows: object[] }
  ) {
    const real = servicePool
    testState.pool = {
      connect: async () => {
        const client = await real.connect()
        const query = client.query.bind(client) as (sql: string, values?: unknown[]) => unknown
        const release = client.release.bind(client)
        const own = Object.assign(client, {
          query: async (sql: string, values?: unknown[]) => {
            if (typeof sql === 'string' && sql.includes(text)) {
              await before(client, sql)
              if (answer) return answer
            }
            return query(sql, values)
          },
          release: (error?: Error | boolean) => {
            // Back to the methods of the class.
            Reflect.deleteProperty(client, 'query')
            Reflect.deleteProperty(client, 'release')
            release(error)
          },
        })
        return own
      },
    }
  }
  afterEach(() => {
    testState.pool = servicePool
  })

  const codes = ({ blockers }: { blockers: ManifestBlocker[] }) => blockers.map(({ code }) => code)

  async function expectReady(now?: Date): Promise<Manifest> {
    const found = await manifest(now)
    expect(found.blockers).toEqual([])
    expect(found.status).toBe('READY_FOR_REVALIDATION')
    return found
  }

  async function expectBlocked(blockers: ManifestBlocker[], now?: Date): Promise<Manifest> {
    const found = await manifest(now)
    expect(found.blockers).toEqual(blockers)
    expect(found.status).toBe('BLOCKED')
    return found
  }

  const everybody = (code: ManifestBlocker['code']) => ({ legacyAdminId: null, code })

  const tables = async () =>
    (
      await Promise.all(
        [PLANS, JOURNAL, 'control_admin_users', 'users'].map(table =>
          pool.query(`SELECT * FROM ${table} ORDER BY 1`)
        )
      )
    ).map(result => result.rows)

  // ── Ready ─────────────────────────────────────────────────────────────────

  it('ready only when every active administrator has an effective plan and a current attestation', async () => {
    await expectBlocked([everybody('NO_ADMINISTRATOR'), everybody('NO_CURRENT_ATTESTATION')])

    const email = newAddress()
    const [matched, single] = [await addAdmin(email), await addAdmin()]
    const userId = await addUser(email)
    await expectBlocked([
      ...[matched, single]
        .sort()
        .map(legacyAdminId => ({ legacyAdminId, code: 'NO_CURRENT_PLAN' as const })),
      everybody('NO_CURRENT_ATTESTATION'),
    ])

    await classify(single)
    await attest()
    await expectBlocked([
      { legacyAdminId: matched, code: 'SAME_PERSON_UNVERIFIED' },
      { legacyAdminId: matched, code: 'CREDENTIAL_CONFLICT' },
    ])

    await confirm(single, matched, userId)
    await expectBlocked([everybody('NO_CURRENT_ATTESTATION')])

    const id = await attest()
    const found = await expectReady()
    const reserved = await pool.query<{ id: string }>(
      `SELECT proposed_user_id::text AS id FROM ${PLANS} WHERE legacy_admin_id = $1`,
      [single]
    )
    expect(found).toEqual({
      status: 'READY_FOR_REVALIDATION',
      registryContainment: 'OPEN',
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      approved: [
        { legacyAdminId: matched, userId, branch: 'existing_user' },
        { legacyAdminId: single, userId: reserved.rows[0]!.id, branch: 'absent_user' },
      ].sort((one, other) => (one.legacyAdminId < other.legacyAdminId ? -1 : 1)),
      planRevisions: { [matched]: 2, [single]: 1 },
      schemaShape: 'COMPLETE',
      blockers: [],
      registry: { trust: 'NOT_APPLICABLE' },
      pending: {
        administratorInvitations: 0,
        memberResets: 0,
        administratorResets: 0,
        emailChanges: 0,
        operatorLinks: 0,
      },
      attestation: {
        id,
        recordedAt: expect.stringMatching(/^\d{4}-.+Z$/),
        current: true,
        openFields: [],
        notApplicable: {
          managedServiceVersion: 'Self-hosted',
          oidcCallback: 'There is no provider connection',
          registry: NEVER_CONNECTED.neverConnected,
        },
      },
    })
  })

  it('reading changes nothing, and neither the manifest nor its digest says when it was read', async () => {
    await prepared()
    const { digest } = await local()
    await store(facts(), digest, { at: NOW })
    const before = await tables()
    const [first, second] = [await manifest(at(1)), await manifest(at(10 * MINUTE))]
    expect(second).toEqual(first)
    expect(first.status).toBe('READY_FOR_REVALIDATION')
    expect((await manifest(at(24 * 60 * MINUTE))).digest).toBe(digest)
    expect(await tables()).toEqual(before)
  })

  it('an attestation counts for 15 minutes, also without a connection to the Registry', async () => {
    await prepared()
    const { digest } = await local()
    const id = await store(facts(), digest, { at: NOW })
    for (const now of [NOW, at(15 * MINUTE)]) {
      expect((await expectReady(now)).attestation).toMatchObject({ id, current: true })
    }
    // One from the future says nothing about now.
    for (const now of [at(15 * MINUTE + 1), at(-1)]) {
      const found = await expectBlocked([everybody('NO_CURRENT_ATTESTATION')], now)
      expect(found.attestation).toMatchObject({ id, current: false, openFields: [] })
      expect(found.digest).toBe(digest)
    }
  })

  it('a request measures the age by the clock that wrote the attestation', async () => {
    await prepared()
    await attest()
    vi.useFakeTimers({ now: Date.now() + 24 * 60 * MINUTE, toFake: ['Date'] })
    try {
      expect((await showManifest()).status).toBe('READY_FOR_REVALIDATION')
    } finally {
      vi.useRealTimers()
    }
  })

  it('the digest is the same on two reads of unchanged data', async () => {
    const { matched } = await prepared()
    const first = await local()
    // A login writes to the row, and is no change.
    await pool.query(
      `UPDATE control_admin_users SET last_login_at = now(), failed_attempts = 2 WHERE id = $1`,
      [matched]
    )
    expect(await local()).toEqual(first)
    expect((await manifest()).digest).toBe(first.digest)
  })

  it('the digest is made of the plans, what is found now, the approved list and the schema', async () => {
    const { single } = await prepared()
    const gone = await addAdmin()
    await classify(single)
    await pool.query('DELETE FROM control_admin_users WHERE id = $1', [gone])
    const unknown = await addAdmin()
    const found = await local()
    const fresh = new Map(
      (await inSnapshot(readEffectivePlans)).map(plan => [plan.legacyAdminId, plan.fresh.digest])
    )
    const stored = await pool.query<{ id: string; revision: string; digest: string }>(
      `SELECT legacy_admin_id::text AS id, revision::text, observation_digest AS digest FROM ${PLANS}`
    )
    const plans = [
      ...stored.rows.map(({ id, revision, digest }) => ({
        legacyAdminId: id,
        revision: Number(revision) as number | null,
        recordedDigest: digest as string | null,
        foundDigest: fresh.get(id) ?? null,
      })),
      { legacyAdminId: unknown, revision: null, recordedDigest: null, foundDigest: null },
    ].sort((one, other) => (one.legacyAdminId < other.legacyAdminId ? -1 : 1))
    expect(plans.filter(plan => plan.foundDigest === null).map(plan => plan.legacyAdminId)).toEqual(
      [gone, unknown].sort()
    )
    expect(found.approved).toHaveLength(2)
    expect(found.digest).toBe(
      sha256(
        `identity-migration-readiness-v1:${sorted({
          approved: found.approved,
          plans,
          schemaShape: 'COMPLETE',
        })}`
      )
    )
  })

  it('registryContainment is OPEN even when ready', async () => {
    expect((await manifest()).registryContainment).toBe('OPEN')
    await prepared()
    await attest()
    expect((await expectReady()).registryContainment).toBe('OPEN')
  })

  // ── Changes ───────────────────────────────────────────────────────────────

  describe('any later source change turns it BLOCKED without a write', () => {
    type People = Awaited<ReturnType<typeof prepared>>
    const set = (table: string, column: string, id: string, value: string) =>
      pool.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [id, value])
    const changes: [string, (people: People) => Promise<unknown>][] = [
      [
        'the address of an administrator',
        p => set('control_admin_users', 'email', p.single, newAddress()),
      ],
      [
        'the password of an administrator',
        p => set('control_admin_users', 'password_hash', p.single, fixtureHash('next')),
      ],
      [
        'the name of an administrator',
        p => set('control_admin_users', 'username', p.single, 'fixture-renamed'),
      ],
      ['a disabled administrator', p => setStatus(p.single, 'disabled')],
      ['the address of the member', p => set('users', 'email', p.userId, newAddress())],
      [
        'the password of the member',
        p => set('users', 'password_hash', p.userId, fixtureHash('next')),
      ],
      ['a new administrator', () => addAdmin()],
      [
        'a new member at the address of an administrator',
        async p => {
          const row = await pool.query<{ email: string }>(
            'SELECT email FROM control_admin_users WHERE id = $1',
            [p.single]
          )
          await addUser(row.rows[0]!.email.toUpperCase())
        },
      ],
      [
        'a deleted administrator',
        p => pool.query('DELETE FROM control_admin_users WHERE id = $1', [p.single]),
      ],
    ]
    it.each(changes)('%s', async (_title, change) => {
      const people = await prepared()
      await attest()
      const { digest } = await expectReady()
      await change(people)
      const before = await tables()

      const found = await manifest()

      expect(found.status).toBe('BLOCKED')
      expect(codes(found)).toContain('NO_CURRENT_ATTESTATION')
      expect(found.attestation?.current).toBe(false)
      expect(found.digest).not.toBe(digest)
      expect(await tables()).toEqual(before)
    })

    it('a plan that is no longer what a classification finds', async () => {
      const { single } = await prepared()
      await attest()
      await set('control_admin_users', 'email', single, newAddress())
      await expectBlocked([
        { legacyAdminId: single, code: 'NO_CURRENT_PLAN' },
        everybody('NO_CURRENT_ATTESTATION'),
      ])
    })

    it('a disabled administrator who is active again', async () => {
      const { single } = await prepared()
      const third = await addAdmin()
      await setStatus(third, 'disabled')
      await classify(single)
      await attest()
      const { approved } = await expectReady()
      expect(approved.map(({ legacyAdminId }) => legacyAdminId)).not.toContain(third)

      await setStatus(third, 'active')
      await expectBlocked([
        { legacyAdminId: third, code: 'NO_CURRENT_PLAN' },
        everybody('NO_CURRENT_ATTESTATION'),
      ])
    })

    it('a member who was removed', async () => {
      const { matched, single, userId } = await prepared()
      await attest()
      await expectReady()
      await retireDesktopUser(
        { kind: 'control_admin', controlAdminId: single },
        userId,
        'fixture',
        randomUUID(),
        null
      )
      const found = await manifest()
      expect(found.blockers).toContainEqual({ legacyAdminId: matched, code: 'TARGET_USER_REMOVED' })
      expect(found.approved.map(({ legacyAdminId }) => legacyAdminId)).toEqual([single])
    })
  })

  it('an attestation for older revisions never unblocks newer ones', async () => {
    const { single } = await prepared()
    const older = await attest()
    await expectReady()
    await pool.query('UPDATE control_admin_users SET email = $2 WHERE id = $1', [
      single,
      newAddress(),
    ])
    await classify(single)
    const found = await expectBlocked([everybody('NO_CURRENT_ATTESTATION')])
    expect(found.attestation).toMatchObject({ id: older, current: false })

    const newer = await attest()
    expect((await expectReady()).attestation?.id).toBe(newer)
  })

  it('only the newest attestation counts, so a later one can take an earlier one back', async () => {
    await prepared()
    await attest()
    await expectReady()
    await attest({ restoreCheck: { ...PASSED, result: 'failed' } })
    await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
    await attest()
    await expectReady()
    // One for other facts, although the one before it still fits.
    await store(facts(), 'f'.repeat(64))
    await expectBlocked([everybody('NO_CURRENT_ATTESTATION')])
  })

  it('an attestation with another outcome than RECORDED does not count', async () => {
    await prepared()
    const { digest } = await local()
    await store(facts(), digest, { outcome: 'FAILED' })
    await expectBlocked([everybody('NO_CURRENT_ATTESTATION')])
    await store(facts(), digest)
    await expectReady()
  })

  // ── What an attestation has to state ──────────────────────────────────────

  describe('a missing old-reader result, floor state or restore check is BLOCKED', () => {
    it.each(Object.keys(facts()))('an attestation without %s', async field => {
      await prepared()
      const { digest } = await local()
      const { [field as keyof Attestation]: _left, ...rest } = facts()
      await store(rest, digest)
      const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
      expect(found.attestation?.openFields).toEqual([field])
      await store(facts(), digest)
      await expectReady()
    })

    const failed = { ...PASSED, result: 'failed' } as const
    const pods = facts().gfsIdentitySchema
    const pod = (name: string, prepared: 0 | 1 | null) => ({ name, prepared })
    it.each<[string, Partial<Attestation>]>([
      ['a failed old-reader check', { oldReaderSmoke: { ...failed, release: '1.2.2' } }],
      ['a failed watch and feed check', { watchAndFeed: failed }],
      ['a failed restore check', { restoreCheck: failed }],
      ['a failed sign-in through the provider', { oidcCallback: failed }],
      ['no floor', { floorState: { requiredCapabilities: '' } }],
      [
        'a floor without the schema',
        { floorState: { requiredCapabilities: 'gfs-controller:identity-foundation' } },
      ],
      [
        'a floor with a longer name',
        { floorState: { requiredCapabilities: 'control-api:identity-foundation-2' } },
      ],
      [
        'a moving image tag',
        { releasePins: { ...facts().releasePins, gfsController: 'gfs-controller:latest' } },
      ],
      [
        'an image without a tag',
        { releasePins: { ...facts().releasePins, gfsController: 'gfs-controller' } },
      ],
      [
        'an image without a tag from a registry with a port',
        {
          releasePins: {
            ...facts().releasePins,
            gfsController: 'registry.example.test:5000/gfs-controller',
          },
        },
      ],
      [
        'a pod that is not prepared',
        { gfsIdentitySchema: { ...pods, writer: { podCount: 1, pods: [pod('w', 0)] } } },
      ],
      [
        'a pod on an image without the series',
        { gfsIdentitySchema: { ...pods, writer: { podCount: 1, pods: [pod('w', null)] } } },
      ],
      [
        'fewer pods than there are',
        { gfsIdentitySchema: { ...pods, reader: { podCount: 2, pods: [pod('r', 1)] } } },
      ],
      [
        'one pod twice',
        {
          gfsIdentitySchema: { ...pods, reader: { podCount: 2, pods: [pod('r', 1), pod('r', 1)] } },
        },
      ],
      [
        'one pod as writer and reader',
        {
          gfsIdentitySchema: {
            writer: { podCount: 1, pods: [pod('r', 1)] },
            reader: { podCount: 1, pods: [pod('r', 1)] },
          },
        },
      ],
      ['no writer', { gfsIdentitySchema: { ...pods, writer: { podCount: 0, pods: [] } } }],
      ['no reader', { gfsIdentitySchema: { ...pods, reader: { podCount: 0, pods: [] } } }],
    ])('an attestation that states %s', async (_title, change) => {
      await prepared()
      await attest(change)
      const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
      expect(found.attestation?.openFields).toEqual(Object.keys(change))
    })

    it('an attestation that is no object, or has a field that this release does not know', async () => {
      await prepared()
      const { digest } = await local()
      for (const attestation of [null, 'fixture', [], { ...facts(), extra: 1 }]) {
        await store(attestation, digest)
        await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
      }
    })
  })

  const pins = facts().releasePins
  const withoutFileSystem = {
    releasePins: { ...pins, gfsController: reason },
    gfsIdentitySchema: reason,
    watchAndFeed: reason,
  }

  it('an installation without the file system can be ready, and the manifest shows what it left out', async () => {
    await prepared()
    await attest(withoutFileSystem)
    const { attestation } = await expectReady()
    expect(attestation?.notApplicable).toMatchObject({
      gfsIdentitySchema: reason.notApplicable,
      'releasePins.gfsController': reason.notApplicable,
      watchAndFeed: reason.notApplicable,
    })
    expect(Object.keys(attestation!.notApplicable)).toEqual([
      'gfsIdentitySchema',
      'managedServiceVersion',
      'oidcCallback',
      'registry',
      'releasePins.gfsController',
      'watchAndFeed',
    ])
    // The other images still have to be pinned.
    await attest({
      ...withoutFileSystem,
      releasePins: { ...withoutFileSystem.releasePins, controlApi: 'control-api:latest' },
    })
    const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
    expect(found.attestation?.openFields).toEqual(['releasePins'])
  })

  it('the manifest shows a reason as text, whatever somebody wrote', async () => {
    await prepared()
    const written =
      'No provider\u001b[2K\u009b2K\r\n\u202eREADY\u2028\u2029\u3164 <b>"here"</b> \u200bñ 日本'
    await attest({
      oidcCallback: { notApplicable: written },
      registry: { neverConnected: written },
    })
    const { attestation } = await expectReady()
    const shown =
      'No provider\ufffd[2K\ufffd2K\ufffd\ufffd\ufffdREADY\ufffd\ufffd\ufffd <b>"here"</b> \ufffdñ 日本'
    expect(attestation?.notApplicable).toMatchObject({ oidcCallback: shown, registry: shown })

    const longest = 'x'.repeat(512)
    await attest({ oidcCallback: { notApplicable: longest } })
    expect((await expectReady()).attestation?.notApplicable.oidcCallback).toBe(longest)
    const tooLong = { oidcCallback: { notApplicable: `${longest}x` } }
    await expect(attest(tooLong)).rejects.toMatchObject({
      code: 'invalid_attestation',
      detail: { field: 'oidcCallback.notApplicable' },
    })
    await plant(tooLong)
    const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
    expect(found.attestation?.notApplicable).toEqual({})
  })

  it.each([
    ['a file', true],
    ['a file from before files had a blob key', false],
  ])('nobody can leave out the file system while it has %s', async (_title, hasBlobKey) => {
    await prepared()
    const add = async (kind: 'directory' | 'file', blobKey: string | null, id: string) =>
      pool.query(
        `INSERT INTO gfs_resources (resource_id, drive, name, kind, blob_key, content_sha256)
         VALUES ($1, $1::uuid::text, 'fixture', $2, $3, $4)`,
        [id, kind, blobKey, blobKey && sha256(id)]
      )
    // A folder says nothing, because Control API makes those itself.
    await add('directory', null, randomUUID())
    const earlier = await attest(withoutFileSystem)
    expect((await expectReady()).attestation?.id).toBe(earlier)

    const file = randomUUID() as string
    await add('file', hasBlobKey ? `${file.replaceAll('-', '')}/${randomUUID()}` : null, file)
    const expectOpen = async (id: string) => {
      const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
      expect(found.attestation).toMatchObject({
        id,
        current: true,
        openFields: ['releasePins', 'gfsIdentitySchema', 'watchAndFeed'],
      })
    }
    await expectOpen(earlier)
    // It is recorded all the same, like every other fact that does not hold.
    await expectOpen(await attest(withoutFileSystem))
    // A deleted file was stored by a controller too.
    await pool.query('UPDATE gfs_resources SET deleted_at = now() WHERE resource_id = $1', [file])
    await expectOpen(await attest(withoutFileSystem))
    await attest()
    await expectReady()
  })

  it.each<[string, Partial<Attestation>, string]>([
    ['an image', { ...withoutFileSystem, releasePins: pins }, 'releasePins.gfsController'],
    [
      'pods',
      { ...withoutFileSystem, gfsIdentitySchema: facts().gfsIdentitySchema },
      'releasePins.gfsController',
    ],
    ['a check', { ...withoutFileSystem, watchAndFeed: PASSED }, 'watchAndFeed'],
    [
      'only a reason for the image',
      { releasePins: withoutFileSystem.releasePins },
      'releasePins.gfsController',
    ],
    ['only a reason for the check', { watchAndFeed: reason }, 'watchAndFeed'],
  ])('refuses to leave out a part of the file system: %s', async (_title, change, field) => {
    await prepared()
    await expect(attest(change)).rejects.toMatchObject({
      code: 'invalid_attestation',
      detail: { field },
    })
    // One that got into the journal in some other way does not count either.
    await plant(change)
    const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
    expect(found.attestation?.openFields).toContain(field.split('.')[0])
  })

  describe('the sign-in through an OIDC provider', () => {
    const provider = {
      CONTROL_API_OIDC_REGISTRATION_ID: 'fixture-idp',
      CONTROL_API_OIDC_DISPLAY_LABEL: 'Fixture provider',
      CONTROL_API_OIDC_ISSUER: 'https://issuer.example.test/tenant/v2.0',
      CONTROL_API_OIDC_CLIENT_ID: 'fixture-client',
      CONTROL_API_OIDC_CLIENT_SECRET: `fixture-${randomUUID()}`,
      CONTROL_API_OIDC_CLIENT_AUTH_METHOD: 'client_secret_basic',
      CONTROL_API_OIDC_REDIRECT_URI: 'https://api.example.test/api/v1/oidc/callback',
      CONTROL_API_OIDC_RESPONSE_MODE: 'query',
      CONTROL_API_OIDC_TRUST_GENERATION: 'fixture-1',
      CONTROL_API_OIDC_MEMBER_SIGN_IN: 'enabled',
      CONTROL_API_OIDC_UNRELEASED: 'acknowledged',
    }
    const withoutMembers = {
      CONTROL_API_OIDC_MEMBER_SIGN_IN: undefined,
      CONTROL_API_OIDC_UNRELEASED: undefined,
    }
    const unreadable = { CONTROL_API_OIDC_ISSUER: undefined }
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it.each<[string, Record<string, string | undefined>, boolean]>([
      ['members sign in through it', {}, false],
      ['nobody knows, because its settings cannot be read', unreadable, false],
      ['members cannot sign in through it', withoutMembers, true],
      ['members cannot, and its settings are damaged', { ...unreadable, ...withoutMembers }, true],
    ])('can be left out or not when %s', async (_title, change, canBeLeftOut) => {
      await prepared()
      await attest()
      await expectReady()
      for (const [name, value] of Object.entries({ ...provider, ...change })) {
        vi.stubEnv(name, value)
      }
      if (canBeLeftOut) {
        await expectReady()
        return
      }
      const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')])
      expect(found.attestation?.openFields).toEqual(['oidcCallback'])
      await attest({ oidcCallback: PASSED })
      await expectReady()
    })
  })

  it('takes a text that only has a part in angle brackets', async () => {
    await prepared()
    await attest({ recoveryOwner: '<On call> or <deputy>' })
    await expectReady()
  })

  it('a floor with more than one entry counts', async () => {
    await prepared()
    await attest({
      floorState: { requiredCapabilities: 'gfs-controller:other, control-api:identity-foundation' },
    })
    await expectReady()
  })

  // ── Administrators ────────────────────────────────────────────────────────

  it('zero resolvable administrators is BLOCKED', async () => {
    const only = await addAdmin()
    await classify(only)
    await setStatus(only, 'disabled')
    await plant()
    const found = await expectBlocked([everybody('NO_ADMINISTRATOR')])
    expect(found.approved).toEqual([])
    expect(found.planRevisions).toEqual({ [only]: 1 })
  })

  it('a disabled administrator without a plan is BLOCKED, because nobody has looked at them', async () => {
    const { single } = await prepared()
    const third = await addAdmin()
    await setStatus(third, 'disabled')
    await attest()
    await expectBlocked([{ legacyAdminId: third, code: 'NO_CURRENT_PLAN' }])
    await classify(single)
    await attest()
    await expectReady()
  })

  it('the plan of a deleted administrator approves nobody and is still in the revisions', async () => {
    const { single } = await prepared()
    const gone = await addAdmin()
    await classify(single)
    await pool.query('DELETE FROM control_admin_users WHERE id = $1', [gone])
    await attest()
    const found = await expectReady()
    expect(found.approved.map(({ legacyAdminId }) => legacyAdminId)).not.toContain(gone)
    expect(found.planRevisions[gone]).toBe(1)
  })

  it('an account that has or had the id reserved for a new one is BLOCKED', async () => {
    const { matched, single } = await prepared()
    const row = await pool.query<{ id: string }>(
      `SELECT proposed_user_id::text AS id FROM ${PLANS} WHERE legacy_admin_id = $1`,
      [single]
    )
    const { id } = row.rows[0]!
    await pool.query('INSERT INTO users(id, email) VALUES ($1, $2)', [id, newAddress()])
    await attest()
    await expectBlocked([{ legacyAdminId: single, code: 'NO_CURRENT_PLAN' }])

    // Deleting that account does not free its id.
    const removal = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: matched },
      id,
      'fixture',
      randomUUID(),
      null
    )
    expect(removal.outcome).toBe('deleted')
    expect((await pool.query('SELECT 1 FROM users WHERE id = $1', [id])).rows).toEqual([])
    await attest()
    const found = await expectBlocked([{ legacyAdminId: single, code: 'NO_CURRENT_PLAN' }])
    expect(found.approved.map(({ legacyAdminId }) => legacyAdminId)).toEqual([matched])
  })

  it('a plan that cannot be read is BLOCKED and approves nobody', async () => {
    const { matched } = await prepared()
    await attest()
    await pool.query(
      `UPDATE ${PLANS} SET resolution = '{"disposition": "fixture"}' WHERE legacy_admin_id = $1`,
      [matched]
    )
    const found = await expectBlocked([
      { legacyAdminId: matched, code: 'NO_CURRENT_PLAN' },
      everybody('NO_CURRENT_ATTESTATION'),
    ])
    expect(found.approved).toEqual([])
    expect(found.planRevisions[matched]).toBe(2)
    // An attestation for what is found now does not help.
    await attest()
    await expectBlocked([{ legacyAdminId: matched, code: 'NO_CURRENT_PLAN' }])
  })

  // ── Schema ────────────────────────────────────────────────────────────────

  describe('the shape of the schema', () => {
    const VERSION = '0174_identity_migration_foundation'
    const FORGET = `DELETE FROM schema_migrations WHERE version = '${VERSION}'`
    // CASCADE: triggers of later migrations use the two columns.
    const DROP_USERS_PART = `
      DROP TRIGGER users_admin_generation_monotonic ON users;
      ALTER TABLE users DROP COLUMN is_administrator CASCADE,
        DROP COLUMN admin_authority_generation CASCADE`
    const DROP_ALL = `DROP TABLE ${PLANS}, ${JOURNAL}; ${DROP_USERS_PART}`

    /** Reads after a change of the schema that is undone at once. */
    async function after(change: string): Promise<Manifest> {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(change)
        return await readManifest(client as unknown as DbClient, new Date())
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }

    it('a recorded migration with a missing column is RECORD_DRIFT', async () => {
      await prepared()
      await attest()
      const found = await after('ALTER TABLE users DROP COLUMN admin_authority_generation CASCADE')
      expect(found).toMatchObject({
        status: 'BLOCKED',
        schemaShape: 'RECORD_DRIFT',
        approved: [],
        planRevisions: {},
        attestation: null,
      })
      expect(found.blockers[0]).toEqual(everybody('SCHEMA_NOT_COMPLETE'))
      await expectReady()
    })

    it.each([
      ['COMPLETE', 'SELECT 1'],
      ['ABSENT', `${FORGET}; ${DROP_ALL}`],
      ['PARTIAL', `${FORGET}; ${DROP_USERS_PART}`],
      ['PARTIAL', `${FORGET}; DROP TABLE ${PLANS}, ${JOURNAL}`],
      ['RECORD_DRIFT', FORGET],
      ['RECORD_DRIFT', DROP_ALL],
      ['RECORD_DRIFT', `DROP TABLE ${PLANS}`],
      ['RECORD_DRIFT', `DROP TABLE ${JOURNAL}`],
      ['RECORD_DRIFT', `ALTER TABLE ${PLANS} DROP COLUMN credential_evidence`],
      ['RECORD_DRIFT', `ALTER TABLE ${PLANS} ALTER COLUMN revision TYPE INTEGER`],
      ['RECORD_DRIFT', `ALTER TABLE ${JOURNAL} DROP COLUMN new_revision`],
      ['RECORD_DRIFT', `ALTER TABLE ${JOURNAL} ALTER COLUMN detail DROP NOT NULL`],
      ['RECORD_DRIFT', 'ALTER TABLE users DROP COLUMN is_administrator CASCADE'],
      ['RECORD_DRIFT', 'ALTER TABLE users ALTER COLUMN is_administrator DROP DEFAULT'],
      ['RECORD_DRIFT', 'ALTER TABLE users ALTER COLUMN is_administrator SET DEFAULT true'],
      [
        'RECORD_DRIFT',
        'ALTER TABLE users DROP CONSTRAINT users_admin_authority_generation_positive',
      ],
      ['RECORD_DRIFT', 'DROP TRIGGER users_admin_generation_monotonic ON users'],
      ['RECORD_DRIFT', 'ALTER TABLE users DISABLE TRIGGER users_admin_generation_monotonic'],
      ['RECORD_DRIFT', 'DROP INDEX idx_imj_single_row_idempotency_key'],
    ])('%s after: %s', async (shape, change) => {
      await prepared()
      const found = await after(change)
      expect(found.schemaShape).toBe(shape)
      expect(codes(found).includes('SCHEMA_NOT_COMPLETE')).toBe(shape !== 'COMPLETE')
      expect(found.status).toBe('BLOCKED')
    })

    it('every shape has its own digest', async () => {
      const digests = await Promise.all(
        [`${FORGET}; ${DROP_ALL}`, `${FORGET}; ${DROP_USERS_PART}`, FORGET].map(
          async change => (await after(change)).digest
        )
      )
      expect(new Set(digests).size).toBe(3)
    })
  })

  // ── Pending items ─────────────────────────────────────────────────────────

  it('the manifest counts pending items without listing tokens', async () => {
    const { matched, single, userId } = await prepared()
    await attest()
    const [address, token] = [newAddress(), `fixture-${randomUUID()}`]
    const invitation = (status: string, expiry = '1 hour') =>
      pool.query(
        `INSERT INTO control_admin_invitations(email, status, expires_at)
         VALUES ($1, $2, now() + $3::interval)`,
        [newAddress(), status, expiry]
      )
    const paired = (purpose: string, status: string, expiry = '1 hour') =>
      pool.query(
        `INSERT INTO invitations(email, role, token, purpose, status, expires_at)
         VALUES ($1, 'member', $2, $3, $4, now() + $5::interval)`,
        [address, `${token}-${randomUUID()}`, purpose, status, expiry]
      )
    for (const status of ['pending', 'opened', 'accepted', 'revoked']) await invitation(status)
    await invitation('pending', '-1 hour')
    for (const status of ['draft', 'pending', 'accepted', 'revoked']) {
      await paired('admin_desktop_access', status)
      await paired('password_reset', status)
      // The ordinary invitation of a member stays, so it is not counted.
      await paired('member_invitation', status)
    }
    await paired('password_reset', 'pending')
    for (const purpose of ['admin_desktop_access', 'password_reset']) {
      await paired(purpose, 'pending', '-1 hour')
    }
    const request = (table: string, adminId: string, status: string, expiry = '1 hour') =>
      pool.query(
        `INSERT INTO ${table}(admin_id, email, status, expires_at)
         VALUES ($1, $2, $3, now() + $4::interval)`,
        [adminId, newAddress(), status, expiry]
      )
    const RESETS = 'control_admin_password_reset_requests'
    for (const adminId of [matched, single]) await request(RESETS, adminId, 'pending')
    for (const status of ['used', 'revoked']) await request(RESETS, single, status)
    const CHANGES = 'control_admin_email_change_requests'
    await request(CHANGES, matched, 'pending')
    await request(CHANGES, single, 'pending', '-1 hour')
    for (const status of ['confirmed', 'revoked']) await request(CHANGES, single, status)

    const found = await expectReady()

    expect(found.pending).toEqual({
      administratorInvitations: 4,
      memberResets: 3,
      administratorResets: 2,
      emailChanges: 1,
      operatorLinks: 0,
    })
    const text = JSON.stringify(found)
    for (const secret of [address, token, '@', '$2']) expect(text).not.toContain(secret)
    expect(text).toContain(userId)
  })

  it('counts the active operator links', async () => {
    const { matched, single, userId } = await prepared()
    const link = async (adminId: string, memberId: string, state: 'active' | 'revoked') =>
      pool.query(
        `INSERT INTO gfs_desktop_operator_links
           (id, lineage_id, generation, user_id, control_admin_id, source, state, created_by,
            row_version, revoked_at, revoked_by_type, revoked_by_id, revocation_reason)
         VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1, $2, 'initial_setup', $3, $2, 1,
                 ${state === 'active' ? 'NULL, NULL, NULL, NULL' : "now(), 'control_admin', $2, 'fixture'"})`,
        [memberId, adminId, state]
      )
    await link(matched, userId, 'active')
    await link(single, await addUser(), 'revoked')
    expect((await manifest()).pending.operatorLinks).toBe(1)
  })

  // ── Registry ──────────────────────────────────────────────────────────────

  describe('the Registry', () => {
    async function connect(
      row: { deploymentId?: string; keyId?: string; status?: string; createdAt?: string } = {}
    ) {
      await pool.query(
        `INSERT INTO registry_connection
           (deployment_id, key_id, public_key_pem, private_key_encrypted, requested_org_name,
            contact_email, status, created_at)
         VALUES ($1, $2, 'fixture public part', 'fixture private part', 'fixture', $3, $4, $5)`,
        [
          row.deploymentId ?? DEPLOYMENT,
          row.keyId ?? KEY,
          newAddress(),
          row.status ?? 'connected',
          row.createdAt ?? '2026-12-01T00:00:00Z',
        ]
      )
    }

    type Evidence = Awaited<ReturnType<typeof evidence>>
    /** What an operator hands over for the plans as they are now. */
    async function evidence(
      source: BindingCorroboration['source'],
      change: Partial<RegistryObservation> = {}
    ) {
      const { planRevisions } = await local()
      const content: RegistryObservation = {
        deploymentId: DEPLOYMENT,
        orgId: ORG,
        status: 'approved',
        designatedSub: null,
        signingKeyIds: [KEY],
        capturedAt: NOW.toISOString(),
        subjects: Object.keys(planRevisions)
          .sort()
          .map(sub => ({ sub, accounts: [], accountsInOtherDeployments: 0 })),
        ...change,
      }
      const transcript: RegistryTranscript = {
        ...content,
        templateDigest: REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
        contentDigest: sha256(sorted(content)),
        accessReference: {
          cluster: 'fixture-cluster',
          database: 'registry',
          release: '1.2.3',
          auditReference: 'fixture reader, access log entry 42',
        },
        planRevisions,
      }
      const corroboration: BindingCorroboration = {
        source,
        deploymentId: DEPLOYMENT,
        status: 'approved',
        designatedSub: null,
        observedAt: NOW.toISOString(),
      }
      return { transcript, corroboration, accessLogEntrySeen: true }
    }

    it('ready turns BLOCKED when Registry evidence passes 15 minutes, and the digest does not change', async () => {
      await prepared()
      await connect()
      await attest({ registry: await evidence('self_hosted_status') }, at(MINUTE))
      const ready = await expectReady(at(15 * MINUTE))
      expect(ready.registry).toMatchObject({
        trust: 'CORROBORATED',
        facts: { deploymentId: DEPLOYMENT, corroboratedBy: 'self_hosted_status' },
      })

      const old = await expectBlocked(
        [everybody('REGISTRY_EVIDENCE_UNVERIFIED')],
        at(15 * MINUTE + 1)
      )
      expect(old.registry).toEqual({ trust: 'REGISTRY_EVIDENCE_UNVERIFIED', cause: 'stale' })
      expect(old.digest).toBe(ready.digest)
      expect(old.attestation).toEqual(ready.attestation)
      // The time of the query counts, not the time of the attestation.
      expect((await manifest(at(-1))).registry).toMatchObject({ cause: 'stale' })
      // Nothing was stored in between.
      await expectReady(at(MINUTE))
    })

    it('covers every administrator with a plan, also disabled and deleted ones', async () => {
      const { single } = await prepared()
      const [disabled, gone] = [await addAdmin(), await addAdmin()]
      await setStatus(disabled, 'disabled')
      await classify(single)
      await pool.query('DELETE FROM control_admin_users WHERE id = $1', [gone])
      await connect()
      const complete = await evidence('self_hosted_status')
      expect(complete.transcript.subjects.map(({ sub }) => sub)).toEqual(
        expect.arrayContaining([disabled, gone])
      )
      await attest({ registry: complete }, NOW)
      await expectReady(NOW)

      for (const [index, left] of [disabled, gone].entries()) {
        const later = at(index + 1)
        const partial = await evidence('self_hosted_status', {
          subjects: complete.transcript.subjects.filter(({ sub }) => sub !== left),
        })
        await plant({ registry: partial }, later)
        const found = await expectBlocked([everybody('REGISTRY_EVIDENCE_UNVERIFIED')], later)
        expect(found.registry).toMatchObject({ cause: 'incomplete_subjects' })
      }
    })

    it('needs the statement that the installation was never connected, and only without a connection', async () => {
      await prepared()
      await attest({}, at(1))
      await expectReady(at(1))

      // The connection is read now, whatever was stated.
      await connect({ status: 'pending' })
      const found = await expectBlocked(
        [everybody('ATTESTATION_INCOMPLETE'), everybody('REGISTRY_EVIDENCE_UNVERIFIED')],
        at(1)
      )
      expect(found.registry).toEqual({
        trust: 'REGISTRY_EVIDENCE_UNVERIFIED',
        cause: 'template_mismatch',
      })
    })

    it('an installation that once had evidence cannot say that it was never connected', async () => {
      await prepared()
      await connect()
      await attest({ registry: await evidence('self_hosted_status') }, NOW)
      await expectReady(NOW)

      // What removing the connection in Control UI does.
      await pool.query('DELETE FROM registry_connection')
      const expectOpen = async (now: Date) => {
        const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')], now)
        expect(found.registry).toEqual({ trust: 'NOT_APPLICABLE' })
        expect(found.attestation?.openFields).toEqual(['registry'])
      }
      await expectOpen(NOW)
      await attest({}, at(1))
      await expectOpen(at(1))
      // Also when the attestation with the evidence is not the one before.
      await attest({}, at(2))
      await expectOpen(at(2))

      await connect()
      await attest({ registry: await evidence('self_hosted_status') }, at(3))
      await expectReady(at(3))
    })

    it('an installation that was disconnected states that, also after it had evidence', async () => {
      await prepared()
      await connect()
      const registry = { disconnected: 'Disconnected for the switch' }
      await expect(attest({ registry }, NOW)).rejects.toMatchObject({ code: 'registry_connected' })
      await attest({ registry: await evidence('self_hosted_status') }, NOW)
      await pool.query('DELETE FROM registry_connection')

      await attest({ registry }, at(1))
      const found = await expectReady(at(1))
      // Nothing from the evidence of before, and no word about access that has ended.
      expect(found.registry).toEqual({ trust: 'NOT_APPLICABLE' })
      expect(found.registryContainment).toBe('OPEN')
      expect(found.attestation?.notApplicable).toMatchObject({
        'registry.disconnected': registry.disconnected,
      })
      // The other statement would not be true.
      expect(Object.keys(found.attestation!.notApplicable)).not.toContain('registry')

      // The connection is read now, whatever was stated.
      await connect()
      const later = await expectBlocked(
        [everybody('ATTESTATION_INCOMPLETE'), everybody('REGISTRY_EVIDENCE_UNVERIFIED')],
        at(1)
      )
      expect(later.attestation?.openFields).toEqual(['registry'])
    })

    it('needs somebody who has seen the entry in the access log', async () => {
      await prepared()
      await connect()
      const seen = await evidence('self_hosted_status')
      await attest({ registry: { ...seen, accessLogEntrySeen: false } }, NOW)
      const found = await expectBlocked([everybody('ATTESTATION_INCOMPLETE')], NOW)
      expect(found.attestation?.openFields).toEqual(['registry'])
      await attest({ registry: seen }, at(1))
      await expectReady(at(1))
    })

    const managed = { registryConnectionMode: 'managed' } as const
    const [withKey, withKeyId] = [
      { registryVoucherPrivateKey: 'fixture' },
      { registryVoucherKid: KEY },
    ]
    it.each<
      [
        string,
        Partial<typeof saved>,
        Parameters<typeof connect>[0] | null,
        BindingCorroboration['source'],
        string,
      ]
    >([
      ['a row', {}, {}, 'self_hosted_status', 'CORROBORATED'],
      ['a row, in managed mode without a key', managed, {}, 'self_hosted_status', 'CORROBORATED'],
      [
        'a row that is not connected',
        {},
        { status: 'approved' },
        'self_hosted_status',
        'binding_mismatch',
      ],
      [
        'the row of another deployment',
        {},
        { deploymentId: OTHER_DEPLOYMENT },
        'self_hosted_status',
        'binding_mismatch',
      ],
      [
        'a row with another key',
        {},
        { keyId: OTHER_KEY },
        'self_hosted_status',
        'binding_mismatch',
      ],
      [
        'a row and the second source of a managed one',
        {},
        {},
        'managed_deployment_get',
        'uncorroborated_binding',
      ],
      [
        'a configured key',
        { ...managed, ...withKey, ...withKeyId },
        null,
        'managed_deployment_get',
        'CORROBORATED',
      ],
      [
        'a configured key in self-hosted mode',
        { ...withKey, ...withKeyId },
        null,
        'managed_deployment_get',
        'CORROBORATED',
      ],
      [
        'another configured key',
        { ...managed, registryVoucherKid: OTHER_KEY },
        null,
        'managed_deployment_get',
        'binding_mismatch',
      ],
      [
        'a configured key without its id',
        { ...managed, ...withKey },
        null,
        'managed_deployment_get',
        'binding_mismatch',
      ],
      [
        'a key id without its key',
        { ...managed, ...withKeyId },
        null,
        'managed_deployment_get',
        'CORROBORATED',
      ],
      [
        'both, in managed mode',
        { ...managed, ...withKeyId },
        { keyId: OTHER_KEY },
        'managed_deployment_get',
        'CORROBORATED',
      ],
      [
        'both, in self-hosted mode',
        { registryVoucherKid: OTHER_KEY },
        {},
        'self_hosted_status',
        'CORROBORATED',
      ],
    ])('%s', async (_title, settings, row, source, result) => {
      await prepared()
      Object.assign(config, settings)
      if (row) await connect(row)
      const isTaken = result === 'CORROBORATED'
      await (isTaken ? attest : plant)({ registry: await evidence(source) }, NOW)
      const { registry, status } = await manifest(NOW)
      expect('cause' in registry ? registry.cause : registry.trust).toBe(result)
      expect(status).toBe(result === 'CORROBORATED' ? 'READY_FOR_REVALIDATION' : 'BLOCKED')
    })

    it('is checked without an attestation too', async () => {
      await prepared()
      await connect()
      await expectBlocked(
        [everybody('NO_CURRENT_ATTESTATION'), everybody('REGISTRY_EVIDENCE_UNVERIFIED')],
        NOW
      )
    })

    it('shows neither what the row nor what the attestation holds beyond the facts', async () => {
      await prepared()
      await connect()
      await attest({ registry: await evidence('self_hosted_status') }, NOW)
      const found = await expectReady(NOW)
      expect(Object.keys(found.attestation!.notApplicable)).not.toContain('registry')
      const text = JSON.stringify(found)
      for (const hidden of ['fixture public', 'fixture private', 'access log', '@', '$2']) {
        expect(text).not.toContain(hidden)
      }
    })

    it.each<[string, () => Promise<unknown>, (e: Evidence) => unknown, object]>([
      [
        'a statement that contradicts the connection',
        () => connect(),
        () => NEVER_CONNECTED,
        { code: 'registry_connected' },
      ],
      [
        'a statement that it was disconnected while the connection is still there',
        () => connect({ status: 'pending' }),
        () => ({ disconnected: 'Disconnected for the switch' }),
        { code: 'registry_connected' },
      ],
      ['evidence without a connection', async () => {}, e => e, { code: 'registry_not_connected' }],
      [
        'evidence that does not count',
        () => connect({ deploymentId: OTHER_DEPLOYMENT }),
        e => e,
        { code: 'registry_evidence_unverified', detail: { cause: 'binding_mismatch' } },
      ],
    ])('refuses %s', async (_title, change, registry, refusal) => {
      await prepared()
      await change()
      const taken = registry(await evidence('self_hosted_status')) as Attestation['registry']
      await expect(attest({ registry: taken }, NOW)).rejects.toMatchObject(refusal)
      expect(await attestations()).toEqual([])
    })

    it('refuses evidence that is too old at the time of the attestation', async () => {
      await prepared()
      await connect()
      const registry = await evidence('self_hosted_status')
      await expect(attest({ registry }, at(15 * MINUTE + 1))).rejects.toMatchObject({
        code: 'registry_evidence_unverified',
        detail: { cause: 'stale' },
      })
      expect(await attestations()).toEqual([])
      await attest({ registry }, at(15 * MINUTE))
      expect(await attestations()).toHaveLength(1)
    })

    it.each([
      ['an hour behind', -60 * MINUTE],
      ['an hour ahead', 60 * MINUTE],
    ])('goes by the time of the database when the process is %s', async (_title, error) => {
      await prepared()
      await connect()
      const clock = await pool.query<{ now: Date }>(DATABASE_TIME)
      const { now } = clock.rows[0]!
      const from = async (time: Date) => {
        const taken = time.toISOString()
        const found = await evidence('self_hosted_status', { capturedAt: taken })
        found.corroboration.observedAt = taken
        return found
      }
      const attestWithWrongClock = async (registry: Evidence) => {
        const [actor, statement] = [await anyActor(), await input({ registry })]
        vi.useFakeTimers({ now: new Date(now.getTime() + error), toFake: ['Date'] })
        try {
          return await attestManifest(actor, statement)
        } finally {
          vi.useRealTimers()
        }
      }
      // A process that is behind takes the first for new, and one that is ahead the second.
      const old = await from(new Date(now.getTime() - 60 * MINUTE))
      await expect(attestWithWrongClock(old)).rejects.toMatchObject({ detail: { cause: 'stale' } })
      const future = await from(new Date(now.getTime() + 60 * MINUTE))
      await expect(attestWithWrongClock(future)).rejects.toMatchObject({
        detail: { cause: 'stale' },
      })
      expect(await attestations()).toEqual([])

      await attestWithWrongClock(await from(now))
      await expectReady()
    })
  })

  // ── Attesting ─────────────────────────────────────────────────────────────

  const attestations = async () =>
    (await pool.query(`SELECT * FROM ${JOURNAL} WHERE action = 'attest' ORDER BY recorded_at`)).rows

  describe('attesting', () => {
    it('the attest response says RECORDED, never ready', async () => {
      const { matched, single } = await prepared()
      const failed = { result: 'failed', reference: 'fixture ticket' } as const
      for (const change of [{}, { restoreCheck: failed }]) {
        const receipt = await attestManifest(await proofOf(single), await input(change))
        expect(receipt).toEqual({
          operationId: expect.any(String),
          status: 'RECORDED',
          revisions: { [matched]: 2, [single]: 1 },
          replayed: false,
        })
        expect(JSON.stringify(receipt)).not.toMatch(/ready/i)
      }
    })

    it('is one row that has the statement and what it was given for, and changes nothing else', async () => {
      const { matched, single } = await prepared()
      const actor = await proofOf(single)
      const { idempotencyKey, ...statement } = await input({ recoveryOwner: '  Fixture Owner ' })
      const { approved, digest } = await local()
      const [plans, , ...accounts] = await tables()
      const receipt = await attestManifest(actor, { idempotencyKey, ...statement })

      const rows = await attestations()
      expect(rows).toEqual([
        {
          id: expect.any(String),
          operation_id: receipt.operationId,
          action: 'attest',
          outcome: 'RECORDED',
          legacy_admin_id: null,
          target_user_id: null,
          prior_revision: null,
          new_revision: null,
          observation_digest: digest,
          detail: {
            attestation: { ...statement, recoveryOwner: 'Fixture Owner' },
            planRevisions: { [matched]: 2, [single]: 1 },
            approved,
            blockers: [],
          },
          actor_control_admin_id: single,
          actor_session_version: String(actor.sessionVersion),
          idempotency_key_hash: sha256(idempotencyKey),
          intent_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
          recorded_at: expect.any(Date),
        },
      ])
      expect(JSON.stringify(rows)).not.toContain(actor.jti)
      expect(JSON.stringify(rows)).not.toContain(idempotencyKey)
      const [plansAfter, , ...accountsAfter] = await tables()
      expect([plansAfter, accountsAfter]).toEqual([plans, accounts])
    })

    it('a repeated request gets its receipt, also when everything has changed since', async () => {
      const { matched, single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      const receipt = await attestManifest(actor, statement)
      await pool.query('UPDATE control_admin_users SET email = $2 WHERE id = $1', [
        matched,
        newAddress(),
      ])
      await classify(single)
      expect(await attestManifest(actor, statement)).toEqual({ ...receipt, replayed: true })
      for (const [who, what] of [
        [actor, { ...statement, recoveryOwner: 'Somebody Else' }],
        [await proofOf(matched), statement],
      ] as const) {
        await expect(attestManifest(who, what)).rejects.toMatchObject({
          code: 'idempotency_key_reused',
        })
      }
      await expect(
        attestManifest(actor, { ...statement, idempotencyKey: ' ' })
      ).rejects.toMatchObject({ code: 'idempotency_key_required' })
      expect(await attestations()).toHaveLength(1)
    })

    it('refuses a statement about anything but the manifest of now', async () => {
      const { matched, single } = await prepared()
      const actor = await proofOf(single)
      const statement = await input()
      await pool.query('UPDATE control_admin_users SET email = $2 WHERE id = $1', [
        matched,
        newAddress(),
      ])
      await expect(attestManifest(actor, statement)).rejects.toMatchObject({
        code: 'observation_stale',
      })
      expect(await attestations()).toEqual([])
      await attestManifest(actor, await input())
      expect(await attestations()).toHaveLength(1)
    })

    it.each<[string, (id: string, actor: ActorProof) => Promise<unknown>]>([
      ['who is disabled', id => setStatus(id, 'disabled')],
      [
        'whose sessions were ended',
        id =>
          pool.query(
            'UPDATE control_admin_users SET session_version = session_version + 1 WHERE id = $1',
            [id]
          ),
      ],
      [
        'who has logged out',
        (_id, actor) =>
          pool.query(
            `INSERT INTO control_admin_revoked_tokens(jti, expires_at)
             VALUES ($1, now() + interval '1 hour')`,
            [actor.jti]
          ),
      ],
    ])('refuses an administrator %s', async (_title, change) => {
      const { matched, single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      await change(single, actor)
      // Disabling changes the manifest as well. The statement is one for the new one.
      const { digest: observedDigest } = await local()
      const refused = attestManifest(actor, { ...statement, observedDigest })
      await expect(refused).rejects.toMatchObject({ code: 'actor_not_current' })
      expect(await attestations()).toEqual([])
      await attestManifest(await proofOf(matched), { ...statement, observedDigest })
      expect(await attestations()).toHaveLength(1)
    })

    const nested = (field: string, value: unknown) => {
      const statement = JSON.parse(JSON.stringify(facts())) as Record<string, unknown>
      const path = field.split('.')
      const last = path.pop()!
      let at = statement
      for (const key of path) at = at[key] as Record<string, unknown>
      if (value === undefined) delete at[last]
      else at[last] = value
      return statement as unknown as Attestation
    }

    it.each<[string, unknown, string?]>([
      ...Object.keys(facts()).map((field): [string, unknown] => [field, undefined]),
      ['releasePins.gfsController', undefined],
      ['releasePins.gfsController', 'https://user:fixture@registry.example.test/a:1'],
      ['releasePins.gfsController', 'registry.example.test/a@sha256:abc'],
      ['gfsIdentitySchema.reader', undefined],
      ['gfsIdentitySchema.reader.pods.0.prepared', undefined],
      ['gfsIdentitySchema.reader.pods.0.prepared', 2],
      ['gfsIdentitySchema.writer.podCount', '1'],
      ['oldReaderSmoke.reference', undefined],
      ['oldReaderSmoke.result', 'skipped'],
      ['watchAndFeed', { notApplicable: ' ' }, 'watchAndFeed.notApplicable'],
      ['gfsIdentitySchema', { ...facts().gfsIdentitySchema, notApplicable: 'fixture' }],
      [
        'releasePins.gfsController',
        { notApplicable: '' },
        'releasePins.gfsController.notApplicable',
      ],
      ['restoreCheck', { notApplicable: 'fixture reason' }, 'restoreCheck.result'],
      ['oidcCallback', { notApplicable: ' ' }, 'oidcCallback.notApplicable'],
      ['oidcCallback', { notApplicable: '...' }, 'oidcCallback.notApplicable'],
      ['managedServiceVersion', { notApplicable: 'fixture', version: '1' }],
      ['managedServiceVersion', null],
      ['backupReference', ''],
      ['backupReference', 'postgres://user@example.test/db?x=1'],
      ['restoreCheck.reference', 'the password is fixture'],
      ['recoveryOwner', '\0a'],
      ['recoveryOwner', '<person>'],
      ['recoveryOwner', ' <the person who\nrepairs it> '],
      ['recoveryOwner', '\u3164'],
      ['oidcCallback', { notApplicable: '<reason>' }, 'oidcCallback.notApplicable'],
      ['registry.neverConnected', '<why it was never connected>'],
      ['backupReference', '-'],
      ['restoreCheck.reference', '( / )'],
      ['registry.neverConnected', ' '],
      ['registry', { neverConnected: 'fixture', transcript: {} }],
      ['registry', { disconnected: '<why it was disconnected>' }, 'registry.disconnected'],
      ['registry', { disconnected: ' ' }, 'registry.disconnected'],
      ['registry', { neverConnected: 'fixture', disconnected: 'fixture' }],
      [
        'registry',
        { transcript: {}, accessLogEntrySeen: true, corroboration: {} },
        'registry.transcript.deploymentId',
      ],
      ['somethingElse', true],
      ['floorState.somethingElse', true],
      ['floorState.requiredCapabilities', 'a\nb'],
    ])('refuses %s = %j', async (field, value, named = field) => {
      const { single } = await prepared()
      const actor = await proofOf(single)
      const { digest } = await local()
      const statement = { observedDigest: digest, ...nested(field, value) }
      if (field !== 'observedDigest') statement.observedDigest = digest
      else delete (statement as Partial<Attestation>).observedDigest
      const error: unknown = await attestManifest(actor, {
        ...statement,
        idempotencyKey: randomUUID(),
      }).catch((reason: unknown) => reason)
      expect(error).toMatchObject({ code: 'invalid_attestation', detail: { field: named } })
      expect(Object.keys((error as { detail: object }).detail)).toEqual(['field'])
      expect(await attestations()).toEqual([])
    })

    /** Waits until this many wait for a lock in this database. */
    async function untilBlocked(count = 1) {
      await vi.waitFor(
        async () => {
          const found = await pool.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`
          )
          expect(found.rows).toHaveLength(count)
        },
        { timeout: 5000, interval: 20 }
      )
    }

    /** Holds every plan while `work` runs, and lets go before it returns. */
    async function whilePlansAreHeld<T>(work: () => Promise<T>): Promise<T> {
      const holder = await pool.connect()
      try {
        await holder.query('BEGIN')
        await holder.query(`SELECT 1 FROM ${PLANS} FOR UPDATE`)
        return await work()
      } finally {
        await holder.query('COMMIT')
        holder.release()
      }
    }

    it('two requests with one key leave one attestation and get one receipt', async () => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      // Both have looked for a receipt when the plans are let go.
      const sent = await whilePlansAreHeld(async () => {
        const both = [1, 2].map(() => attestManifest(actor, statement))
        await untilBlocked(2)
        return both
      })
      const receipts = await Promise.all(sent)
      expect(receipts.map(({ replayed }) => replayed).sort()).toEqual([false, true])
      const [one, other] = receipts.map(({ replayed: _replayed, ...receipt }) => receipt)
      expect(one).toEqual(other)
      expect(await attestations()).toMatchObject([{ operation_id: one!.operationId }])
    })

    it('refuses an administrator who logs out while it waits for a plan', async () => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      const [refusal] = await whilePlansAreHeld(async () => {
        const attested = attestManifest(actor, statement)
        const refused = expect(attested).rejects.toMatchObject({ code: 'actor_not_current' })
        await untilBlocked()
        await pool.query(
          `INSERT INTO control_admin_revoked_tokens(jti, expires_at)
           VALUES ($1, now() + interval '1 hour')`,
          [actor.jti]
        )
        return [refused]
      })
      await refusal
      expect(await attestations()).toEqual([])
    })

    it.each([
      ['was recorded', true],
      ['was not recorded', false],
    ])(
      'a COMMIT without an answer is no refusal, and the same key tells that it %s',
      async (_title, isCommitted) => {
        const { single } = await prepared()
        const [actor, statement] = [await proofOf(single), await input()]
        let isWriting = false
        let isLost = false
        interceptStatements('', async (client, sql) => {
          isWriting ||= sql.includes('FOR SHARE')
          if (sql !== 'COMMIT' || !isWriting || isLost) return
          isLost = true
          if (isCommitted) await client.query('COMMIT')
          throw new Error('Connection terminated unexpectedly')
        })
        await expect(attestManifest(actor, statement)).rejects.toMatchObject({
          code: 'identity_migration_busy',
        })
        expect(isLost).toBe(true)
        expect(await attestations()).toHaveLength(isCommitted ? 1 : 0)

        const receipt = await attestManifest(actor, statement)
        expect(receipt.replayed).toBe(isCommitted)
        expect(await attestations()).toMatchObject([{ operation_id: receipt.operationId }])
      }
    )

    it('refuses a key that was used to classify, and the other way round', async () => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      const reused = { code: 'idempotency_key_reused' }
      const [classified, attested] = [randomUUID(), randomUUID()]
      await classifyAll(actor, classified)
      await expect(
        attestManifest(actor, { ...statement, idempotencyKey: classified })
      ).rejects.toMatchObject(reused)
      expect(await attestations()).toEqual([])
      await attestManifest(actor, { ...statement, idempotencyKey: attested })
      await expect(classifyAll(actor, attested)).rejects.toMatchObject(reused)
      expect(await attestations()).toHaveLength(1)
    })

    it('looks again when a plan changes while it waits for it', async () => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      const holder = await pool.connect()
      try {
        await holder.query('BEGIN')
        await holder.query(`UPDATE ${PLANS} SET revision = revision + 1`)
        const attested = attestManifest(actor, statement)
        const refused = expect(attested).rejects.toMatchObject({ code: 'observation_stale' })
        await untilBlocked()
        await holder.query('COMMIT')
        await refused
      } finally {
        holder.release()
      }
      expect(await attestations()).toEqual([])
    })

    it.each([
      {
        name: 'added',
        // The plan of somebody who was deleted, so that nothing else changes.
        change: `INSERT INTO ${PLANS}
                 SELECT (jsonb_populate_record(p, jsonb_build_object(
                          'legacy_admin_id', gen_random_uuid(),
                          'proposed_user_id', gen_random_uuid()))).*
                   FROM ${PLANS} p LIMIT 1`,
      },
      {
        name: 'removed',
        change: `DELETE FROM ${PLANS}
                  WHERE legacy_admin_id = (SELECT max(legacy_admin_id::text)::uuid FROM ${PLANS})`,
      },
    ])('looks again when a plan is $name after it has looked', async ({ change }) => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      let count = 0
      interceptStatements('FOR SHARE', async () => {
        count += 1
        await pool.query(change)
      })
      await expect(attestManifest(actor, statement)).rejects.toMatchObject({
        code: 'observation_stale',
      })
      expect(count).toBe(1)
      expect(await attestations()).toEqual([])
    })

    it('the last one to be written is the newest, not the last one to be sent', async () => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      const holder = await pool.connect()
      try {
        await holder.query('BEGIN')
        await holder.query(`SELECT 1 FROM ${PLANS} FOR UPDATE`)
        const attested = attestManifest(actor, statement)
        await untilBlocked()
        await store({ ...facts(), restoreCheck: null }, statement.observedDigest)
        await holder.query('COMMIT')
        const { operationId } = await attested
        expect((await expectReady()).attestation?.id).toBe(operationId)
      } finally {
        holder.release()
      }
    })

    it('refuses to attest to a schema that is not complete', async () => {
      const { single } = await prepared()
      const name = 'idx_imj_single_row_idempotency_key'
      const index = await pool.query<{ indexdef: string }>(
        'SELECT indexdef FROM pg_indexes WHERE indexname = $1',
        [name]
      )
      await pool.query(`DROP INDEX ${name}`)
      try {
        const statement = await input()
        await expect(attestManifest(await proofOf(single), statement)).rejects.toMatchObject({
          code: 'schema_not_complete',
        })
      } finally {
        await pool.query(index.rows[0]!.indexdef)
      }
      await attest()
      await expectReady()
    })

    it.each([
      ['the journal', `ALTER TABLE ${JOURNAL} RENAME TO`, JOURNAL],
      ['a column of the journal', `ALTER TABLE ${JOURNAL} RENAME COLUMN detail TO`, 'detail'],
      ['the plans', `ALTER TABLE ${PLANS} RENAME TO`, PLANS],
    ])('says so without %s, whatever is asked for', async (_name, rename, name) => {
      const { single } = await prepared()
      const [actor, statement] = [await proofOf(single), await input()]
      const back = rename.replace(name === 'detail' ? 'COLUMN detail' : name, before =>
        before.replace(name, 'fixture_moved')
      )
      const refusal = { code: 'schema_not_complete' }
      await pool.query(`${rename} fixture_moved`)
      try {
        await expect(attestManifest(actor, statement)).rejects.toMatchObject(refusal)
        await expect(classifyAll(actor, randomUUID())).rejects.toMatchObject(refusal)
        if (name === PLANS) await expect(listPlans()).rejects.toMatchObject(refusal)
        expect(codes(await showManifest())).toContain('SCHEMA_NOT_COMPLETE')
      } finally {
        await pool.query(`${back} ${name}`)
      }
      await attest()
      await expectReady()
    })
  })

  // ── Requests and their connection ─────────────────────────────────────────

  it('a request gets the manifest of one snapshot', async () => {
    await prepared()
    await attest()
    const before = await expectReady()
    // Somebody takes the attestation back after the accounts were read and before it is.
    let count = 0
    interceptStatements('FROM identity_migration_journal', async () => {
      count += 1
      const failed = facts({ restoreCheck: { ...PASSED, result: 'failed' } })
      await store(failed, before.digest)
    })
    expect(await showManifest()).toEqual(before)
    expect(count).toBe(1)
    testState.pool = servicePool
    expect(codes(await showManifest())).toEqual(['ATTESTATION_INCOMPLETE'])
  })

  it('a connection that is lost during the read is tried again, and then answered as busy', async () => {
    await prepared()
    await attest()
    let count = 0
    const lose = (times: number) => {
      count = 0
      interceptStatements('FROM registry_connection', async client => {
        count += 1
        if (count > times) return
        const ended = new Promise(resolve => client.once('end', resolve))
        const { processID } = client as unknown as { processID: number }
        await serverPool.query('SELECT pg_terminate_backend($1)', [processID])
        await ended
      })
    }
    lose(2)
    expect((await showManifest()).status).toBe('READY_FOR_REVALIDATION')
    expect(count).toBe(3)
    lose(3)
    await expect(showManifest()).rejects.toMatchObject({ code: 'identity_migration_busy' })
    expect(count).toBe(3)
  })

  it('sends a statement now and then while it classifies, so that the connection stays', async () => {
    await prepared()
    await inSnapshot(async client => {
      const statements: string[] = []
      const watched = {
        query: (sql: string, values?: unknown[]) => {
          statements.push(sql)
          return client.query(sql, values)
        },
      } as unknown as DbClient
      const clock = vi.spyOn(Date, 'now')
      try {
        await readEffectivePlans(watched)
        expect(statements).not.toContain('SELECT 1')
        let time = 0
        clock.mockImplementation(() => (time += 600))
        await readEffectivePlans(watched)
        expect(statements.filter(sql => sql === 'SELECT 1')).toHaveLength(1)
      } finally {
        clock.mockRestore()
      }
    })
  })
})
