import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { type DbClient, initDb, withTransaction } from '../src/db.js'
import {
  registerAdminFailedLogin,
  registerAdminSuccessfulLogin,
} from '../src/services/adminAuthService.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import {
  classifyAdmin,
  resolutionToStore,
} from '../src/services/identityMigration/classification.js'
import {
  UnreadablePlanError,
  observeSources,
} from '../src/services/identityMigration/observation.js'
import type {
  PlanFact,
  SourceObservation,
  StoredResolution,
} from '../src/services/identityMigration/types.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))

// The services that write the rows take their connection from db.js.
vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool
        if (!target || typeof target !== 'object') throw new Error('test database is not bound')
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const HASH_PREFIX = '$' + '2'

/** A bcrypt-shaped value, put together at runtime. */
function fixtureHash(label: string, cost = '12'): string {
  const body = createHash('sha256').update(`fixture-${label}`).digest('hex').slice(0, 53)
  return ['', '2b', cost, body].join('$')
}

const newAddress = () => `fixture-${randomUUID()}@example.test`

describeRealPostgres('observation of administrators and members on real PostgreSQL', () => {
  let serverPool: Pool
  let pool: Pool
  const database = `identity_observation_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    serverPool = new Pool({ connectionString: adminUrl })
    await serverPool.query(`CREATE DATABASE ${database}`)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    pool = new Pool({ connectionString: url.toString() })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  }, 120_000)

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await waitForDatabaseConnectionsToClose(serverPool, database)
      await serverPool.query(`DROP DATABASE IF EXISTS ${database}`)
    } finally {
      await serverPool?.end()
    }
  })

  async function addAdmin(email: string | null, hash = fixtureHash(randomUUID())) {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO control_admin_users(username, email, password_hash)
       VALUES ($1, $2, $3) RETURNING id::text AS id`,
      [`fixture-${randomBytes(6).toString('hex')}`, email, hash]
    )
    return result.rows[0]!.id
  }

  async function addUser(email: string, hash: string | null = fixtureHash(randomUUID())) {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users(email, password_hash) VALUES ($1, $2) RETURNING id::text AS id`,
      [email, hash]
    )
    return result.rows[0]!.id
  }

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

  /** Runs `work` in the kind of transaction that the caller of observeSources owns. */
  async function inSnapshot<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query('SET LOCAL ROLE control_api_runtime')
      return await work(client)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }
  const observe = () => inSnapshot(client => observeSources(client))

  const adminFact = (o: SourceObservation, id: string) => o.admins.find(fact => fact.id === id)
  const planOf = (o: SourceObservation, id: string) =>
    o.plans.find(plan => plan.legacyAdminId === id)
  const userFact = (o: SourceObservation, id: string) => o.users.find(fact => fact.id === id)

  it('reads the facts as the runtime role, with the case mapping of the database', async () => {
    const email = ` \u0130da.${randomUUID()}@Example.test`
    const [adminHash, userHash] = [fixtureHash('admin'), fixtureHash('member', '10')]
    const adminId = await addAdmin(email, adminHash)
    const userId = await addUser(`${email} `, userHash)
    const lowered = await pool.query<{ lower: string; trimmed: string }>(
      'SELECT lower($1::text) AS lower, lower(btrim($1::text)) AS trimmed',
      [email]
    )

    const o = await observe()

    expect(adminFact(o, adminId)).toEqual({
      id: adminId,
      email,
      emailLower: lowered.rows[0]!.lower,
      emailLowerBtrim: lowered.rows[0]!.trimmed,
      username: expect.stringMatching(/^fixture-/),
      role: 'admin',
      status: 'active',
      sessionVersion: 1,
      credential: {
        class: 'supported',
        algorithm: 'bcrypt',
        cost: 12,
        fingerprint: createHash('sha256')
          .update(`identity-migration-v1:${adminHash}`)
          .digest('hex'),
      },
    })
    expect(userFact(o, userId)).toEqual({
      id: userId,
      email: `${email} `,
      emailLower: `${lowered.rows[0]!.lower} `,
      emailLowerBtrim: lowered.rows[0]!.trimmed,
      lifecycleState: 'active',
      lifecycleVersion: '1',
      passwordAuthGeneration: '1',
      adminAuthorityGeneration: '1',
      credential: expect.objectContaining({ class: 'unsupported', cost: 10 }),
    })
    // The hashes were read, and only their fingerprints left.
    expect([adminHash, userHash].every(hash => hash.startsWith(HASH_PREFIX))).toBe(true)
    expect(JSON.stringify(o)).not.toContain(HASH_PREFIX)
  })

  it('sends only SELECT statements with named columns, and none that locks a row', async () => {
    const sent: string[] = []
    await inSnapshot(client =>
      observeSources({
        query: (text, values) => {
          sent.push(text)
          return client.query(text, values)
        },
      })
    )
    expect(sent).toHaveLength(6)
    for (const text of sent) {
      expect(text.trim()).toMatch(/^SELECT\s/)
      expect(text).not.toMatch(/\*|\bFOR\s+(NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b/i)
    }
  })

  it('a linked member is the only contender, and a decision makes them existing_user', async () => {
    const email = newAddress()
    const adminId = await addAdmin(email)
    const userId = await addUser(email)
    const { link } = await linkOperator(adminId, userId)

    const o = await observe()
    expect(o.links.filter(fact => fact.adminId === adminId)).toEqual([
      {
        id: link.id,
        lineageId: link.lineageId,
        generation: 1,
        userId,
        adminId,
        source: 'initial_setup',
        state: 'active',
        rowVersion: '1',
      },
    ])
    expect(classifyAdmin(adminId, o)).toMatchObject({
      classification: 'blocked',
      targetUserId: userId,
      blockers: ['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'],
      contenders: [{ userId, matchedBy: expect.arrayContaining(['exact', 'operator_link']) }],
    })
  })

  it('a revoked link still names the member, also with another address', async () => {
    const adminId = await addAdmin(newAddress())
    const userId = await addUser(newAddress())
    await linkOperator(adminId, userId)
    const linked = classifyAdmin(adminId, await observe())
    const { unlinked } = await gfsDesktopOperatorLinkService.unlink({
      desktopUserId: userId,
      controlAdminId: adminId,
      operatorSub: adminId,
    })
    expect(unlinked).toBe(true)

    const o = await observe()
    expect(o.links.find(fact => fact.adminId === adminId)).toMatchObject({
      state: 'revoked',
      rowVersion: '2',
    })
    const revoked = classifyAdmin(adminId, o)
    expect(revoked).toMatchObject({
      targetUserId: userId,
      blockers: expect.arrayContaining(['SAME_PERSON_UNVERIFIED', 'LINKED_EMAIL_DIVERGENCE']),
    })
    expect(revoked.digest).not.toBe(linked.digest)
  })

  it('a retired member keeps the address reserved', async () => {
    const email = newAddress()
    const adminId = await addAdmin(email)
    const userId = await addUser(email)
    await linkOperator(adminId, userId)
    expect((await retire(adminId, userId)).outcome).toBe('retired')

    const o = await observe()
    expect(userFact(o, userId)).toMatchObject({ lifecycleState: 'retired', lifecycleVersion: '2' })
    expect(o.removedUserIds).not.toContain(userId)
    expect(classifyAdmin(adminId, o)).toMatchObject({
      classification: 'blocked',
      targetUserId: userId,
      blockers: expect.arrayContaining(['RETIRED_TARGET']),
    })
  })

  /**
   * Writes the plan that a classification leaves, through the constraints of the
   * table. A decision is applied to what the classification shows without it.
   */
  async function storePlan(
    adminId: string,
    o: SourceObservation,
    resolution: StoredResolution | null = null
  ): Promise<void> {
    const shown = classifyAdmin(adminId, o)
    const plan: PlanFact = {
      legacyAdminId: adminId,
      proposedUserId: randomUUID(),
      observedTargetUserId: shown.targetUserId,
      contenderIds: shown.contenders.map(contender => contender.userId),
      revision: planOf(o, adminId)?.revision ?? 0,
      observationDigest: shown.digest,
      resolution,
    }
    const others = o.plans.filter(other => other.legacyAdminId !== adminId)
    const result = classifyAdmin(adminId, { ...o, plans: [...others, plan] })
    await pool.query(
      `INSERT INTO identity_migration_plans
         (legacy_admin_id, proposed_user_id, observed_target_user_id, revision, classification,
          blockers, contenders, observed_session_version, source_credential_class,
          target_credential_class, credential_evidence, observation_digest, resolution)
       VALUES ($1, $2, $3, 1, $4, $5, $6, 1, $7, $8, '{}', $9, $10)
       ON CONFLICT (legacy_admin_id) DO UPDATE SET
         observed_target_user_id = EXCLUDED.observed_target_user_id,
         revision = identity_migration_plans.revision + 1,
         classification = EXCLUDED.classification,
         blockers = EXCLUDED.blockers,
         contenders = EXCLUDED.contenders,
         target_credential_class = EXCLUDED.target_credential_class,
         observation_digest = EXCLUDED.observation_digest,
         resolution = EXCLUDED.resolution`,
      [
        adminId,
        plan.proposedUserId,
        result.targetUserId,
        result.classification,
        result.blockers,
        JSON.stringify(result.contenders),
        result.source,
        result.target,
        result.digest,
        resolution === null ? null : JSON.stringify(resolutionToStore(resolution, result.digest)),
      ]
    )
  }

  function resolutionFor(
    o: SourceObservation,
    adminId: string,
    targetUserId: string | null
  ): StoredResolution {
    const result = classifyAdmin(adminId, o)
    const target = o.users.find(fact => fact.id === targetUserId)
    return {
      disposition: targetUserId === null ? 'distinct_person' : 'same_person',
      targetUserId,
      distinctUserIds: [],
      observedDigest: result.digest,
      observedRevision: planOf(o, adminId)?.revision ?? 0,
      observedTargetUserId: result.targetUserId,
      targetGenerations: target
        ? {
            lifecycleVersion: target.lifecycleVersion,
            passwordAuthGeneration: target.passwordAuthGeneration,
            adminAuthorityGeneration: target.adminAuthorityGeneration,
          }
        : null,
      corroboration: { identityRecord: 'fixture', controlOfBothAccounts: 'fixture' },
      reason: 'fixture',
    }
  }

  it('a hard-deleted member stays the target of the plan until a new decision', async () => {
    const email = newAddress()
    const adminId = await addAdmin(email)
    const userId = await addUser(email)
    const before = await observe()
    const samePerson = resolutionFor(before, adminId, userId)
    await storePlan(adminId, before, samePerson)
    const decidedPlan = await observe()
    expect(classifyAdmin(adminId, decidedPlan)).toMatchObject({
      classification: 'existing_user',
      targetUserId: userId,
    })

    expect((await retire(adminId, userId)).outcome).toBe('deleted')

    const after = await observe()
    expect(userFact(after, userId)).toBeUndefined()
    expect(after.removedUserIds).toContain(userId)
    expect(classifyAdmin(adminId, after)).toMatchObject({
      classification: 'blocked',
      targetUserId: userId,
      blockers: ['TARGET_USER_REMOVED'],
      contenders: [{ userId, matchedBy: [], lifecycleState: 'deleted' }],
    })
    await storePlan(adminId, after, samePerson)
    const shown = await observe()
    await storePlan(adminId, shown, resolutionFor(shown, adminId, null))
    expect(classifyAdmin(adminId, await observe())).toMatchObject({
      classification: 'absent_user',
      targetUserId: null,
    })
  })

  it('members at the address stay known after both accounts changed or were deleted', async () => {
    const email = newAddress()
    const adminId = await addAdmin(email)
    const userIds = [await addUser(email), await addUser(` ${email}`)].sort()
    await storePlan(adminId, await observe())
    await pool.query('UPDATE users SET email = $2 WHERE id = $1', [userIds[0], newAddress()])
    expect((await retire(adminId, userIds[1]!)).outcome).toBe('deleted')

    const o = await observe()
    expect(o.plans.find(plan => plan.legacyAdminId === adminId)).toMatchObject({
      observedTargetUserId: null,
      contenderIds: userIds,
    })
    expect(classifyAdmin(adminId, o)).toMatchObject({
      targetUserId: userIds[1],
      blockers: ['TARGET_USER_REMOVED', 'TARGET_CHANGED'],
      contenders: [
        { userId: userIds[0], matchedBy: [], lifecycleState: 'active' },
        { userId: userIds[1], matchedBy: [], lifecycleState: 'deleted' },
      ],
    })
  })

  it('an earlier decision does not settle a member whom a later classification found', async () => {
    const [first, second] = [newAddress(), newAddress()]
    const adminId = await addAdmin(first)
    const userId = await addUser(first)
    const move = (table: 'users' | 'control_admin_users', id: string, email: string) =>
      pool.query(`UPDATE ${table} SET email = $2 WHERE id = $1`, [id, email])

    const before = await observe()
    const somebodyElse: StoredResolution = {
      ...resolutionFor(before, adminId, userId),
      disposition: 'distinct_person',
    }
    await storePlan(adminId, before, somebodyElse)
    await move('control_admin_users', adminId, second)
    const moved = await observe()
    expect(classifyAdmin(adminId, moved).classification).toBe('absent_user')
    await storePlan(adminId, moved, somebodyElse)

    await move('users', userId, second)
    await storePlan(adminId, await observe(), somebodyElse)
    await move('users', userId, newAddress())
    expect(classifyAdmin(adminId, await observe())).toMatchObject({
      targetUserId: userId,
      blockers: ['TARGET_CHANGED'],
      contenders: [{ userId, matchedBy: [], lifecycleState: 'active' }],
    })
  })

  it('reads a plan with its decision, and every classification fits the table', async () => {
    const email = newAddress()
    const [absent, disabled, matched, bare] = [
      await addAdmin(newAddress()),
      await addAdmin(newAddress()),
      await addAdmin(email),
      await addAdmin(null),
    ]
    const userId = await addUser(email, null)
    await pool.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [disabled])
    const o = await observe()
    expect(
      [absent, disabled, matched, bare].map(id => classifyAdmin(id, o).classification)
    ).toEqual(['absent_user', 'disabled_source', 'blocked', 'blocked'])
    const resolution = { ...resolutionFor(o, matched, userId), distinctUserIds: [randomUUID()] }
    for (const id of [absent, disabled, bare]) await storePlan(id, o)
    await storePlan(matched, o, resolution)

    const plans = (await observe()).plans
    expect(plans.find(plan => plan.legacyAdminId === matched)).toEqual({
      legacyAdminId: matched,
      proposedUserId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      observedTargetUserId: userId,
      contenderIds: [userId],
      revision: 1,
      observationDigest: classifyAdmin(matched, o).digest,
      resolution,
    })
    expect(plans.find(plan => plan.legacyAdminId === absent)).toMatchObject({
      observedTargetUserId: null,
      resolution: null,
    })
  })

  it.each<[string, (resolution: StoredResolution) => unknown, string]>([
    [
      'a missing field',
      ({ observedDigest: _missing, ...rest }) => rest,
      'observedDigest (invalid_type)',
    ],
    [
      'a wrong value in a nested field',
      good => ({ ...good, corroboration: { ...good.corroboration, identityRecord: 7 } }),
      'corroboration.identityRecord (invalid_type)',
    ],
    ['an unknown field', good => ({ ...good, extra: 'fixture-value' }), 'extra (unknown field)'],
    [
      'an unknown nested field',
      good => ({ ...good, corroboration: { ...good.corroboration, extra: 'fixture-value' } }),
      'corroboration.extra (unknown field)',
    ],
    ['a text', () => 'fixture-value', 'the whole value (invalid_type)'],
  ])(
    'refuses a stored decision that it cannot read, and says what is wrong: %s',
    async (_name, breakIt, problem) => {
      const adminId = await addAdmin(newAddress())
      const o = await observe()
      await storePlan(adminId, o)
      try {
        await pool.query(
          'UPDATE identity_migration_plans SET resolution = $2 WHERE legacy_admin_id = $1',
          [adminId, JSON.stringify(breakIt(resolutionFor(o, adminId, null)))]
        )
        const error = await observe().then(
          () => null,
          (thrown: Error) => thrown
        )
        expect(error).toBeInstanceOf(UnreadablePlanError)
        expect(error).toMatchObject({
          legacyAdminId: adminId,
          message: `the stored decision for administrator ${adminId} is malformed: ${problem}`,
        })
      } finally {
        await pool.query('DELETE FROM identity_migration_plans WHERE legacy_admin_id = $1', [
          adminId,
        ])
      }
    }
  )

  it.each([
    ['an entry without a member', [{ matchedBy: [] }], '0.userId (invalid_type)'],
    ['an entry with an empty id', [{ userId: '' }], '0.userId (too_small)'],
    ['no list', { userId: 'fixture-value' }, 'the whole value (invalid_type)'],
  ])('refuses stored contenders that it cannot read: %s', async (_name, contenders, problem) => {
    const adminId = await addAdmin(newAddress())
    await storePlan(adminId, await observe())
    try {
      await pool.query(
        'UPDATE identity_migration_plans SET contenders = $2 WHERE legacy_admin_id = $1',
        [adminId, JSON.stringify(contenders)]
      )
      await expect(observe()).rejects.toMatchObject({
        constructor: UnreadablePlanError,
        legacyAdminId: adminId,
        message: `the stored contender list for administrator ${adminId} is malformed: ${problem}`,
      })
    } finally {
      await pool.query('DELETE FROM identity_migration_plans WHERE legacy_admin_id = $1', [adminId])
    }
  })

  it('reads provider identities', async () => {
    const userId = await addUser(newAddress())
    await pool.query(
      `INSERT INTO oidc_connections(id, issuer, client_id)
       VALUES ('fixture-idp', 'https://idp.example.com', 'fixture-client')`
    )
    await pool.query(
      `INSERT INTO user_oidc_links(connection_id, issuer, subject, user_id)
       VALUES ('fixture-idp', 'https://idp.example.com', 'fixture-subject', $1)`,
      [userId]
    )
    expect((await observe()).oidcLinks).toEqual([
      {
        connectionId: 'fixture-idp',
        issuer: 'https://idp.example.com',
        subject: 'fixture-subject',
        userId,
      },
    ])
  })

  it('a login changes no digest', async () => {
    const email = newAddress()
    const adminId = await addAdmin(email)
    const userId = await addUser(email)
    const before = classifyAdmin(adminId, await observe())
    const row = async () =>
      (
        await pool.query(
          `SELECT failed_attempts, locked_until, last_login_at, updated_at
             FROM control_admin_users WHERE id = $1`,
          [adminId]
        )
      ).rows[0] as {
        failed_attempts: number
        locked_until: Date | null
        last_login_at: Date | null
      }

    await registerAdminFailedLogin(adminId, 15, 1)
    expect(await row()).toMatchObject({ failed_attempts: 1, locked_until: expect.any(Date) })
    expect(classifyAdmin(adminId, await observe()).digest).toBe(before.digest)

    await registerAdminSuccessfulLogin(adminId)
    expect(await row()).toMatchObject({ failed_attempts: 0, last_login_at: expect.any(Date) })
    await pool.query('UPDATE users SET updated_at = now() WHERE id = $1', [userId])
    expect(classifyAdmin(adminId, await observe()).digest).toBe(before.digest)

    // A new password does change it.
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      userId,
      fixtureHash('new'),
    ])
    expect(classifyAdmin(adminId, await observe()).digest).not.toBe(before.digest)
  })

  it('observation takes no row lock', async () => {
    const email = newAddress()
    const moved = newAddress()
    const adminId = await addAdmin(email)
    const userId = await addUser(email)
    await linkOperator(adminId, userId)
    const writer = await pool.connect()
    try {
      await writer.query(`SET lock_timeout = '1s'`)
      await inSnapshot(async client => {
        const before = classifyAdmin(adminId, await observeSources(client))
        // Each of these waits for a row lock if the open snapshot holds one.
        const writes = [
          await writer.query('UPDATE users SET email = $2 WHERE id = $1', [userId, moved]),
          await writer.query('UPDATE control_admin_users SET username = $2 WHERE id = $1', [
            adminId,
            `moved-${randomBytes(4).toString('hex')}`,
          ]),
          await writer.query(
            'UPDATE gfs_desktop_operator_links SET row_version = 2 WHERE user_id = $1',
            [userId]
          ),
        ]
        expect(writes.map(result => result.rowCount)).toEqual([1, 1, 1])
        // The snapshot is still open and still shows what it showed.
        const again = await observeSources(client)
        expect(classifyAdmin(adminId, again)).toEqual(before)
        expect(userFact(again, userId)!.email).toBe(email)
      })
    } finally {
      await writer.query('RESET lock_timeout')
      writer.release()
    }
    expect(userFact(await observe(), userId)!.email).toBe(moved)
  })
})
