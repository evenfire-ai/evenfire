import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import {
  WORKFLOW_APPROVAL_LINK_CODE_UNIQUE_MIGRATION,
  applyWorkflowApprovalLinkCodeUnique,
} from '../src/migrations/workflowApprovalLinkCodeUnique.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import {
  LINK_SESSION_CODE_UNAVAILABLE,
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The six-digit code is the only key a reader confirm has, so it must decide
// one link session. These scenarios run the real service on real PostgreSQL and
// force the drawn codes at `randomInt`; a draw with no queued code is random.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  queuedCodes: [] as number[],
  afterTransactionQuery: null as null | ((text: string) => Promise<void> | undefined),
}))

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomInt: vi.fn((min: number, max: number) =>
      testState.queuedCodes.length > 0 ? testState.queuedCodes.shift()! : actual.randomInt(min, max)
    ),
  }
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  // A test can hold a transaction after one of its statements has answered.
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
        const value = Reflect.get(target, property, target)
        if (property === 'query') {
          return async (...args: unknown[]) => {
            const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(
              target,
              args
            )
            const first = args[0] as string | { text?: string }
            const text = typeof first === 'string' ? first : (first?.text ?? '')
            await testState.afterTransactionQuery?.(text)
            return result
          }
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool as Pool | null
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
        if (property === 'connect') return async () => wrapClient(await target.connect())
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Medium = 'slack' | 'teams'

const SENTINEL = '__reader_link__'
const WORKSPACE = 'T0LINKCODE1'
const CHANNEL_REF = 'channels/link-code'
const INDEX_NAME = 'idx_wamc_unconsumed_link_code'
const CODE_C = '042042'
const CODE_D = '424242'
// Sorts after every id that gen_random_uuid() can return.
const HIGHEST_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff'

type SessionRow = {
  id: string
  user_id: string
  medium: string
  provider_user_id: string
  created_at: Date
  expires_at: Date
  consumed_at: Date | null
}

type SeedRow = {
  id?: string
  userId: string
  medium?: Medium
  providerUserId?: string
  codeHash: string
  createdAt?: string
  expiresAt: string
  consumedAt?: string | null
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

async function waitFor(condition: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// Holds the one confirm that runs inside it between its unlocked session read
// and its next statement.
type PeekHold = { reached: boolean; released: Promise<void>; release: () => void }
const peekHolds = new AsyncLocalStorage<PeekHold>()

function peekHold(): PeekHold {
  let release!: () => void
  const released = new Promise<void>(resolve => {
    release = resolve
  })
  return { reached: false, released, release }
}

function holdAfterPeek(text: string): Promise<void> | undefined {
  const hold = peekHolds.getStore()
  if (!hold || hold.reached) return undefined
  if (!/^\s*SELECT[\s\S]*FROM workflow_approval_medium_challenges/.test(text)) return undefined
  if (text.includes('FOR UPDATE')) return undefined
  hold.reached = true
  return hold.released
}

function hashOf(code: string): string {
  return `reader-link-sha256:${createHash('sha256').update(code).digest('hex')}`
}

describeRealPostgres('Link session codes (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let retireActorId: string
  let senders = 0
  const databases: string[] = []
  const pools: Pool[] = []
  const draws = vi.mocked(randomInt as (min: number, max: number) => number)

  async function createDatabase(): Promise<Pool> {
    const database = `linkcode_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    const created = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pools.push(created)
    await initDb({ connect: () => created.connect() })
    return created
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    pool = await createDatabase()
    testState.databasePool = pool
    retireActorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'link-code-retire-fixture', 'admin', 'active')`,
      [retireActorId, `link-code-retire-${retireActorId}`]
    )
  }, 120_000)

  afterAll(async () => {
    try {
      for (const created of pools) await endPoolAndWaitForClients(created)
      for (const database of databases) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
      }
    } finally {
      await adminPool?.end()
    }
  }, 60_000)

  beforeEach(async () => {
    // TRUNCATE, so rows are stored in the order each test inserts them.
    await pool.query('TRUNCATE workflow_approval_medium_challenges')
    testState.queuedCodes = []
    testState.afterTransactionQuery = null
    draws.mockClear()
  })

  async function createUser(): Promise<string> {
    const id = randomUUID()
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@fixture.test`])
    return id
  }

  async function retireUser(userId: string): Promise<void> {
    await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: retireActorId },
      userId,
      'link code fixture',
      `link-code-retire-${randomUUID()}`,
      `link-code-retire-request-${randomUUID()}`,
      { retainWithoutLinkHistory: true }
    )
  }

  function create(
    userId: string,
    codes: string[],
    options: { medium?: Medium; channelRef?: string } = {}
  ) {
    testState.queuedCodes = codes.map(Number)
    return createMediumLinkSession({
      userId,
      medium: options.medium ?? 'slack',
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: options.channelRef ?? CHANNEL_REF,
    })
  }

  // Every confirm comes from a new sender.
  function confirm(
    code: string,
    options: { medium?: Medium; workspace?: string; channelRef?: string } = {}
  ) {
    senders += 1
    return confirmMediumLinkSessionFromReader({
      nonce: code,
      identity: {
        medium: options.medium ?? 'slack',
        providerUserId: `U0SENDER${senders}`,
        providerWorkspaceId: options.workspace ?? WORKSPACE,
        providerChannelId: `D0SENDER${senders}`,
        communicationChannelRef: options.channelRef ?? CHANNEL_REF,
      },
      adapter: externalChannelMediumAdapterFor(options.medium ?? 'slack'),
    })
  }

  async function rowsOf(code: string): Promise<SessionRow[]> {
    const { rows } = await pool.query<SessionRow>(
      `SELECT id, user_id, medium, provider_user_id, created_at, expires_at, consumed_at
         FROM workflow_approval_medium_challenges
        WHERE code_hash = $1
        ORDER BY created_at, id`,
      [hashOf(code)]
    )
    return rows
  }

  async function rowById(id: string, target: Pool = pool): Promise<SessionRow> {
    const { rows } = await target.query<SessionRow>(
      `SELECT id, user_id, medium, provider_user_id, created_at, expires_at, consumed_at
         FROM workflow_approval_medium_challenges
        WHERE id = $1`,
      [id]
    )
    if (!rows[0]) throw new Error(`no session row ${id}`)
    return rows[0]
  }

  async function seed(row: SeedRow, target: Pool = pool): Promise<string> {
    const { rows } = await target.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_challenges
         (id, user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          code_hash, created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        row.id ?? randomUUID(),
        row.userId,
        row.medium ?? 'slack',
        row.providerUserId ?? SENTINEL,
        WORKSPACE,
        CHANNEL_REF,
        row.codeHash,
        row.createdAt ?? new Date().toISOString(),
        row.expiresAt,
        row.consumedAt ?? null,
      ]
    )
    return rows[0]!.id
  }

  async function age(sessionId: string): Promise<void> {
    const { rowCount } = await pool.query(
      `UPDATE workflow_approval_medium_challenges
          SET expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [sessionId]
    )
    expect(rowCount).toBe(1)
  }

  async function indexDefinition(target: Pool): Promise<string | undefined> {
    const { rows } = await target.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'workflow_approval_medium_challenges' AND indexname = $1`,
      [INDEX_NAME]
    )
    return rows[0]?.indexdef
  }

  function expectIndexOnUnconsumedSessions(definition: string | undefined): void {
    expect(definition).toContain(`CREATE UNIQUE INDEX ${INDEX_NAME}`)
    expect(definition).toContain('(medium, code_hash)')
    expect(definition).toContain(`provider_user_id = '${SENTINEL}'`)
    expect(definition).toContain('consumed_at IS NULL')
  }

  it('a fresh database has 0166 and a create then a confirm succeed', async () => {
    const receipts = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      WORKFLOW_APPROVAL_LINK_CODE_UNIQUE_MIGRATION,
    ])
    expect(receipts.rowCount).toBe(1)
    expectIndexOnUnconsumedSessions(await indexDefinition(pool))

    const user = await createUser()
    const session = await create(user, [CODE_C])
    expect(session.nonce).toBe(CODE_C)
    expect((await rowById(session.id)).user_id).toBe(user)
    expect(await confirm(CODE_C)).toMatchObject({ ok: true, account: { userId: user } })
  })

  it('the index admits one unconsumed session per medium and code', async () => {
    const user = await createUser()
    const codeHash = hashOf(CODE_C)
    const expiresAt = new Date(Date.now() + 120_000).toISOString()
    const first = await seed({ userId: user, codeHash, expiresAt })

    await expect(seed({ userId: user, codeHash, expiresAt })).rejects.toMatchObject({
      code: '23505',
      constraint: INDEX_NAME,
    })

    const otherMedium = await seed({ userId: user, medium: 'teams', codeHash, expiresAt })
    const otherWriters = [
      await seed({ userId: user, providerUserId: 'U0OTHER1', codeHash, expiresAt }),
      await seed({ userId: user, providerUserId: 'U0OTHER1', codeHash, expiresAt }),
    ]
    await pool.query(
      'UPDATE workflow_approval_medium_challenges SET consumed_at = now() WHERE id = $1',
      [first]
    )
    const afterConsume = await seed({ userId: user, codeHash, expiresAt })

    expect((await rowsOf(CODE_C)).map(row => row.id).sort()).toEqual(
      [first, otherMedium, ...otherWriters, afterConsume].sort()
    )
  })

  it('a create that draws a held code draws another', async () => {
    const userA = await createUser()
    const userB = await createUser()

    const sessionA = await create(userA, [CODE_C])
    const sessionB = await create(userB, [CODE_C, CODE_D])
    expect(draws).toHaveBeenCalledTimes(3)
    expect(sessionA.nonce).toBe(CODE_C)
    expect(sessionB.nonce).toBe(CODE_D)
    expect((await rowsOf(CODE_C)).map(row => [row.id, row.consumed_at])).toEqual([
      [sessionA.id, null],
    ])

    expect(await confirm(CODE_C)).toMatchObject({ ok: true, account: { userId: userA } })
    expect(await confirm(CODE_D)).toMatchObject({ ok: true, account: { userId: userB } })
  })

  it('five conflicts end the create loudly', async () => {
    const userA = await createUser()
    const userB = await createUser()
    const sessionA = await create(userA, [CODE_C])
    draws.mockClear()

    // More held codes than attempts, so a sixth draw would also be forced.
    await expect(create(userB, Array(8).fill(CODE_C))).rejects.toThrow(
      LINK_SESSION_CODE_UNAVAILABLE
    )

    expect(draws).toHaveBeenCalledTimes(5)
    const { rows } = await pool.query(
      'SELECT id, user_id, consumed_at FROM workflow_approval_medium_challenges'
    )
    expect(rows).toEqual([{ id: sessionA.id, user_id: userA, consumed_at: null }])
  })

  it('an expired holder is retired and its code issued again', async () => {
    const userA = await createUser()
    const userB = await createUser()
    const sessionA = await create(userA, [CODE_C])
    await age(sessionA.id)
    const past = new Date(Date.now() - 60_000).toISOString()
    const codeHash = hashOf(CODE_C)
    const otherMedium = await seed({ userId: userA, medium: 'teams', codeHash, expiresAt: past })
    const otherWriter = await seed({
      userId: userA,
      providerUserId: 'U0OTHER1',
      codeHash,
      expiresAt: past,
    })
    draws.mockClear()

    const sessionB = await create(userB, [CODE_C, CODE_D])
    expect(sessionB.nonce).toBe(CODE_C)
    expect(draws).toHaveBeenCalledTimes(1)

    expect((await rowById(sessionA.id)).consumed_at).not.toBeNull()
    const expired = await pool.query(
      `SELECT id FROM workflow_approval_medium_challenges
        WHERE code_hash = $1 AND expires_at <= now()`,
      [codeHash]
    )
    expect(expired.rows.map(row => row.id).sort()).toEqual(
      [sessionA.id, otherMedium, otherWriter].sort()
    )
    expect((await rowById(otherMedium)).consumed_at).toBeNull()
    expect((await rowById(otherWriter)).consumed_at).toBeNull()
    expect(
      (await rowsOf(CODE_C))
        .filter(row => row.medium === 'slack' && row.provider_user_id === SENTINEL)
        .filter(row => row.consumed_at === null)
        .map(row => row.id)
    ).toEqual([sessionB.id])

    expect(await confirm(CODE_C)).toMatchObject({ ok: true, account: { userId: userB } })
  })

  it('a confirm whose peeked session a create retires answers consumed', async () => {
    const userA = await createUser()
    const userB = await createUser()
    const sessionA = await create(userA, [CODE_C])
    await age(sessionA.id)

    testState.afterTransactionQuery = holdAfterPeek
    const hold = peekHold()
    const held = peekHolds.run(hold, () => confirm(CODE_C))
    try {
      await waitFor(async () => hold.reached, 'the confirm to finish its peek')
      const sessionB = await create(userB, [CODE_C, CODE_D])
      expect(sessionB.nonce).toBe(CODE_C)
    } finally {
      hold.release()
    }

    expect(await held).toEqual({ ok: false, error: 'link_session_consumed' })
    expect(await confirm(CODE_C)).toMatchObject({ ok: true, account: { userId: userB } })
  })

  it('old consumed rows of a code do not shadow the live session', async () => {
    const userX = await createUser()
    const userA = await createUser()
    // Inside the retention window, so a create keeps them.
    for (const hoursAgo of [12, 8, 4]) {
      const createdMs = Date.now() - hoursAgo * 3_600_000
      await seed({
        userId: userX,
        codeHash: hashOf(CODE_C),
        createdAt: new Date(createdMs).toISOString(),
        expiresAt: new Date(createdMs + 120_000).toISOString(),
        consumedAt: new Date(createdMs + 60_000).toISOString(),
      })
    }
    const before = await rowsOf(CODE_C)
    expect(before).toHaveLength(3)

    const sessionA = await create(userA, [CODE_C])
    expect(sessionA.nonce).toBe(CODE_C)
    expect(await rowsOf(CODE_C)).toHaveLength(4)

    expect(await confirm(CODE_C)).toMatchObject({ ok: true, account: { userId: userA } })
    expect((await rowById(sessionA.id)).consumed_at).not.toBeNull()
    expect((await rowsOf(CODE_C)).filter(row => row.user_id === userX)).toEqual(before)
  })

  it('verdicts on codes without a collision are kept', async () => {
    const user = await createUser()

    expect((await create(user, ['000001'])).nonce).toBe('000001')
    expect(await confirm('999999')).toEqual({ ok: false, error: 'link_session_not_found' })

    expect(await confirm('000001')).toMatchObject({ ok: true, account: { userId: user } })
    expect(await confirm('000001')).toEqual({ ok: false, error: 'link_session_consumed' })

    const aged = await create(user, ['000002'])
    await age(aged.id)
    expect(await confirm('000002')).toEqual({ ok: false, error: 'link_session_expired' })
    expect((await rowById(aged.id)).consumed_at).toBeNull()

    const retired = await createUser()
    await create(retired, ['000003'])
    await retireUser(retired)
    expect(await rowsOf('000003')).toHaveLength(1)
    expect(await confirm('000003')).toEqual({ ok: false, error: 'link_session_not_found' })

    const scoped = await create(user, ['000004'], { channelRef: CHANNEL_REF })
    expect(await confirm('000004', { workspace: 'T0OTHERWS1' })).toEqual({
      ok: false,
      error: 'link_session_workspace_mismatch',
    })
    expect(await confirm('000004', { channelRef: 'channels/other' })).toEqual({
      ok: false,
      error: 'link_session_channel_mismatch',
    })
    expect((await rowById(scoped.id)).consumed_at).toBeNull()
    expect(await confirm('000004')).toMatchObject({ ok: true, account: { userId: user } })

    // An expired session that still holds its code decides before a consumed
    // one created after it.
    const holder = await create(user, ['000005'])
    await age(holder.id)
    const later = new Date(Date.now() + 60_000).toISOString()
    const newerConsumed = await seed({
      userId: user,
      codeHash: hashOf('000005'),
      createdAt: later,
      expiresAt: later,
      consumedAt: later,
    })
    expect((await rowsOf('000005')).map(row => [row.id, row.consumed_at === null])).toEqual([
      [holder.id, true],
      [newerConsumed, false],
    ])
    expect(await confirm('000005')).toEqual({ ok: false, error: 'link_session_expired' })

    // With no unconsumed session the newest one decides. The older row has the
    // higher id, so neither the id nor the storage order can stand in for age.
    const newestActive = await create(user, ['000006'])
    expect(await confirm('000006')).toMatchObject({ ok: true })
    const olderRetired = await seed({
      id: HIGHEST_ID,
      userId: retired,
      codeHash: hashOf('000006'),
      createdAt: '2026-01-01T10:00:00Z',
      expiresAt: '2026-01-01T10:02:00Z',
      consumedAt: '2026-01-01T10:01:00Z',
    })
    expect(
      (await rowsOf('000006')).map(row => [row.id, row.user_id, row.consumed_at === null])
    ).toEqual([
      [olderRetired, retired, false],
      [newestActive.id, user, false],
    ])
    expect(await confirm('000006')).toEqual({ ok: false, error: 'link_session_consumed' })

    await pool.query('DELETE FROM workflow_approval_medium_challenges WHERE id = $1', [HIGHEST_ID])
    const lateRetired = await createUser()
    const newestRetired = await create(lateRetired, ['000007'])
    await retireUser(lateRetired)
    const olderActive = await seed({
      id: HIGHEST_ID,
      userId: user,
      codeHash: hashOf('000007'),
      createdAt: '2026-01-01T10:00:00Z',
      expiresAt: '2026-01-01T10:02:00Z',
      consumedAt: '2026-01-01T10:01:00Z',
    })
    expect(
      (await rowsOf('000007')).map(row => [row.id, row.user_id, row.consumed_at === null])
    ).toEqual([
      [olderActive, user, false],
      [newestRetired.id, lateRetired, false],
    ])
    expect(await confirm('000007')).toEqual({ ok: false, error: 'link_session_not_found' })
  })

  it('0166 retires every member of a duplicate group and builds the index', async () => {
    const target = await createDatabase()
    await target.query(`DROP INDEX ${INDEX_NAME}`)
    const userId = randomUUID()
    const live = new Date(Date.now() + 120_000).toISOString()
    const expired = '2026-01-01T10:02:00.000Z'
    const consumedAt = '2026-01-01T10:01:00.000Z'
    const [h1, h2, h3, h4, h6] = ['1', '2', '3', '4', '6'].map(digit => hashOf(digit.repeat(6)))
    const insert = (row: Omit<SeedRow, 'userId'>) => seed({ userId, ...row }, target)

    const duplicates = [
      await insert({ codeHash: h1!, expiresAt: expired }),
      await insert({ codeHash: h1!, expiresAt: live }),
      await insert({ codeHash: h2!, expiresAt: live }),
      await insert({ codeHash: h2!, expiresAt: live }),
    ]
    const consumed = [
      await insert({ codeHash: h2!, expiresAt: expired, consumedAt }),
      await insert({ codeHash: h4!, expiresAt: expired, consumedAt }),
    ]
    const unconsumed = [
      await insert({ codeHash: h3!, expiresAt: live }),
      await insert({ codeHash: h4!, expiresAt: live }),
      await insert({ medium: 'teams', codeHash: h1!, expiresAt: live }),
      await insert({ providerUserId: 'U0OTHER1', codeHash: h6!, expiresAt: live }),
      await insert({ providerUserId: 'U0OTHER1', codeHash: h6!, expiresAt: live }),
    ]

    await applyWorkflowApprovalLinkCodeUnique(target)

    const { rows } = await target.query<SessionRow>(
      'SELECT id, consumed_at FROM workflow_approval_medium_challenges'
    )
    expect(rows).toHaveLength(duplicates.length + consumed.length + unconsumed.length)
    const changed = rows.filter(
      row => row.consumed_at !== null && row.consumed_at.toISOString() > consumedAt
    )
    expect(changed.map(row => row.id).sort()).toEqual([...duplicates].sort())
    for (const id of consumed) {
      expect((await rowById(id, target)).consumed_at?.toISOString()).toBe(consumedAt)
    }
    for (const id of unconsumed) expect((await rowById(id, target)).consumed_at).toBeNull()
    expectIndexOnUnconsumedSessions(await indexDefinition(target))
  }, 120_000)

  it('0166 keeps the timestamp of a row consumed while it waits', async () => {
    const target = await createDatabase()
    await target.query(`DROP INDEX ${INDEX_NAME}`)
    const userId = randomUUID()
    const codeHash = hashOf('555555')
    const expiresAt = new Date(Date.now() + 120_000).toISOString()
    const consumedMeanwhile = await seed({ userId, codeHash, expiresAt }, target)
    const other = await seed({ userId, codeHash, expiresAt }, target)
    const consumedAt = '2026-01-01T10:01:00.000Z'

    const writer = await target.connect()
    const migrator = await target.connect()
    try {
      await writer.query('BEGIN')
      await writer.query(
        'UPDATE workflow_approval_medium_challenges SET consumed_at = $2 WHERE id = $1',
        [consumedMeanwhile, consumedAt]
      )
      const { rows } = await migrator.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await migrator.query('BEGIN')
      const applied = applyWorkflowApprovalLinkCodeUnique(migrator).then(
        () => migrator.query('COMMIT'),
        async error => {
          await migrator.query('ROLLBACK')
          throw error
        }
      )
      try {
        await waitFor(async () => {
          const waiting = await target.query(
            `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`,
            [rows[0]!.pid]
          )
          return waiting.rowCount === 1
        }, 'the migration to wait for the consumed row')
      } finally {
        await writer.query('COMMIT')
      }
      await applied
    } finally {
      writer.release()
      migrator.release()
    }

    expect((await rowById(consumedMeanwhile, target)).consumed_at?.toISOString()).toBe(consumedAt)
    const otherConsumedAt = (await rowById(other, target)).consumed_at
    expect(otherConsumedAt?.getTime()).toBeGreaterThan(new Date(consumedAt).getTime())
    expectIndexOnUnconsumedSessions(await indexDefinition(target))
  }, 120_000)
})
