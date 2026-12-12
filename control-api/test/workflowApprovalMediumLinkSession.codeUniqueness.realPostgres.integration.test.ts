import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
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
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool as Pool | null
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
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
const CODE_C = '042042'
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
      communicationChannelRef: options.channelRef,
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
         (id, user_id, medium, provider_user_id, provider_workspace_id, code_hash,
          created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        row.id ?? randomUUID(),
        row.userId,
        row.medium ?? 'slack',
        row.providerUserId ?? SENTINEL,
        WORKSPACE,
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

  it('old consumed rows of a code do not shadow the live session', async () => {
    const userX = await createUser()
    const userA = await createUser()
    for (const day of ['01', '02', '03']) {
      await seed({
        userId: userX,
        codeHash: hashOf(CODE_C),
        createdAt: `2026-01-${day}T10:00:00Z`,
        expiresAt: `2026-01-${day}T10:02:00Z`,
        consumedAt: `2026-01-${day}T10:01:00Z`,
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
})
