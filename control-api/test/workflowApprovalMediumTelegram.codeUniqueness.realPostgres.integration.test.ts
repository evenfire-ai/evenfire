import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomInt } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import {
  WORKFLOW_APPROVAL_LINK_CODE_LIMITS_MIGRATION,
  applyWorkflowApprovalLinkCodeLimits,
} from '../src/migrations/workflowApprovalLinkCodeLimits.js'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { createChallengeCodeHash } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
  telegramApprovalTargetIdOrNull,
  telegramProviderEventCodeHash,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import {
  HCC_STANDALONE_RECIPE_NAME,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// The Telegram provider-event code is stored under its exact hash; issuance
// draws again while an unfinished verification holds the code, and the lookup
// reads one row by that hash among the named channels. These scenarios run the
// real service and confirm route on real PostgreSQL and force the drawn codes
// at `randomInt`; a draw with no queued code is random.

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

const HOST_A = 'host-tg-a'
const HOST_B = 'host-tg-b'
const NS = 'channels'
const SCOPE = 'workflow:approval:resolve'
const USER_A = '6b2e8d2b-4c3f-4b7a-8d92-6f3b8c4d5e02'
const USER_B = '6b2e8d2b-4c3f-4b7a-8d92-6f3b8c4d5e03'
const EMAIL_A = 'telegram-code-a@example.test'
const EMAIL_B = 'telegram-code-b@example.test'
const SENDER = '700000101'
const CONFIRM_PATH = '/workflow-approval-mediums/telegram/challenges/confirm-provider-event'
const INDEX_NAME = 'idx_wamc_unconsumed_provider_event_code'
const LINK_SESSION_PROVIDER_USER_ID = '__reader_link__'
const TARGET_A = telegramApprovalTargetIdOrNull(NS, 'tg-a')!
const TARGET_B = telegramApprovalTargetIdOrNull(NS, 'tg-b')!

const BASE_INSERT_SQL = `INSERT INTO workflow_approval_medium_challenges
  (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, code_hash, expires_at)
VALUES ($1, 'telegram', $2, NULL, $3, $4, NOW() + interval '1 second' * $5)
RETURNING id, expires_at AS "expiresAt"`

type Caller = 'hostA' | 'hostB'
type BodyTarget = {
  hostRef: string
  communicationChannelNamespace: string
  communicationChannelName: string
}
type ChallengeRow = {
  id: string
  user_id: string
  medium: string
  provider_user_id: string
  provider_channel_id: string | null
  code_hash: string
  created_at: Date
  expires_at: Date
  consumed_at: Date | null
}
type SeedRow = {
  userId: string
  medium?: string
  providerUserId?: string
  targetId?: string | null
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

function saltedHash(userId: string, code: string): string {
  return createChallengeCodeHash({
    userId,
    medium: 'telegram',
    providerUserId: TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
    code,
  })
}

function tokenFor(caller: Caller): string {
  const host = caller === 'hostA' ? HOST_A : HOST_B
  return issueMcpHostControlJwt(config.hostsNamespace, HCC_STANDALONE_RECIPE_NAME, [host], {
    scopes: [SCOPE],
    hccCredential: { hostUid: `uid-${host}` },
  }).token
}

function target(name: string, hostRef: string): BodyTarget {
  return { hostRef, communicationChannelNamespace: NS, communicationChannelName: name }
}

describeRealPostgres('Telegram provider-event code uniqueness (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let gateway: MockGateway
  let app: express.Express
  const databases: string[] = []
  const pools: Pool[] = []
  const draws = vi.mocked(randomInt as (min: number, max: number) => number)

  async function createDatabase(): Promise<Pool> {
    const database = `tgpcode_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    const created = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pools.push(created)
    await initDb({ connect: () => created.connect() })
    return created
  }

  function routeApp(): express.Express {
    const application = express()
    application.use(express.json())
    application.use(
      createUserApprovalRequestsRoutes(
        gateway as unknown as K8sGateway,
        new DirectRunAttributionBindingService(async work => {
          const client = await pool.connect()
          try {
            return await work(client)
          } finally {
            client.release()
          }
        })
      )
    )
    application.use(createExternalWorkflowApprovalMediumsRouter(gateway as unknown as K8sGateway))
    application.use(clerumErrorHandler)
    return application
  }

  async function seedChannel(name: string, hostRef: string): Promise<void> {
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name },
        spec: {
          hostRef,
          credentialsSecretRef: { name: `${name}-credentials` },
          telegramSettings: { botHandle: '@clerum_fixture_bot' },
          access: { users: [USER_A, USER_B], teams: [] },
        },
      },
      NS
    )
  }

  async function confirm(
    caller: Caller,
    code: string,
    channelName: string
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const hostRef = caller === 'hostA' ? HOST_A : HOST_B
    const res = await request(app)
      .post(CONFIRM_PATH)
      .set('Authorization', `Bearer ${tokenFor(caller)}`)
      .send({
        code,
        providerUserId: SENDER,
        providerChannelId: SENDER,
        providerChannelType: 'private',
        providerTarget: target(channelName, hostRef),
      })
    return { status: res.status, body: res.body as Record<string, unknown> }
  }

  async function createChallengeFor(
    userId: string,
    channelName: string,
    codes?: string[]
  ): Promise<{ challengeId: string; expiresAt: string; code: string; targetId: string }> {
    if (codes) testState.queuedCodes = codes.map(Number)
    const { items } = await listTelegramApprovalTargets({
      gateway: gateway as unknown as K8sGateway,
      userId,
    })
    const selected = items.find(item => item.channelName === channelName)
    if (!selected) throw new Error(`no Telegram target ${channelName}`)
    const challenge = await createTelegramProviderEventChallenge({
      gateway: gateway as unknown as K8sGateway,
      userId,
      targetId: selected.id,
    })
    return {
      challengeId: challenge.challengeId,
      expiresAt: challenge.expiresAt,
      code: challenge.code,
      targetId: selected.id,
    }
  }

  async function rowById(id: string, targetPool: Pool = pool): Promise<ChallengeRow> {
    const { rows } = await targetPool.query<ChallengeRow>(
      `SELECT id, user_id, medium, provider_user_id, provider_channel_id, code_hash,
              created_at, expires_at, consumed_at
         FROM workflow_approval_medium_challenges
        WHERE id = $1`,
      [id]
    )
    if (!rows[0]) throw new Error(`no challenge row ${id}`)
    return rows[0]
  }

  async function insertRow(targetPool: Pool, row: SeedRow): Promise<string> {
    const { rows } = await targetPool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_challenges
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          code_hash, created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, NULL, $4, $5, COALESCE($6, NOW()), $7, $8)
       RETURNING id`,
      [
        row.userId,
        row.medium ?? 'telegram',
        row.providerUserId ?? TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
        row.targetId ?? TARGET_A,
        row.codeHash,
        row.createdAt ?? null,
        row.expiresAt,
        row.consumedAt ?? null,
      ]
    )
    return rows[0]!.id
  }

  async function insertBaseRow(params: {
    userId: string
    targetId: string
    codeHash: string
    ttlSec?: number
  }): Promise<{ id: string; expiresAt: string }> {
    const { rows } = await pool.query<{ id: string; expiresAt: string }>(BASE_INSERT_SQL, [
      params.userId,
      TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
      params.targetId,
      params.codeHash,
      params.ttlSec ?? 120,
    ])
    return rows[0]!
  }

  async function indexDefinition(targetPool: Pool = pool): Promise<string | undefined> {
    const { rows } = await targetPool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'workflow_approval_medium_challenges' AND indexname = $1`,
      [INDEX_NAME]
    )
    return rows[0]?.indexdef
  }

  function expectIndexOnUnconsumedPending(definition: string | undefined): void {
    expect(definition).toContain(`CREATE UNIQUE INDEX ${INDEX_NAME}`)
    expect(definition).toContain('(medium, code_hash)')
    expect(definition).toContain(`provider_user_id = '${TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID}'`)
    expect(definition).toContain('consumed_at IS NULL')
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    const database = `tgpcode_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pools.push(pool)
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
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
    testState.queuedCodes = []
    draws.mockClear()
    await pool.query(
      `TRUNCATE workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                rate_limit_buckets, user_agents, users CASCADE`
    )
    await pool.query(
      `INSERT INTO users(id, email, name)
       VALUES ($1, $2, 'telegram code fixture a'), ($3, $4, 'telegram code fixture b')`,
      [USER_A, EMAIL_A, USER_B, EMAIL_B]
    )
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2), ($3, $4)`, [
      USER_A,
      HOST_A,
      USER_B,
      HOST_B,
    ])
    gateway = new MockGateway(NS)
    await seedChannel('tg-a', HOST_A)
    await seedChannel('tg-b', HOST_B)
    app = routeApp()
  })

  it('a fresh database has 0168 and a create then a confirm succeed', async () => {
    const receipts = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      WORKFLOW_APPROVAL_LINK_CODE_LIMITS_MIGRATION,
    ])
    expect(receipts.rowCount).toBe(1)
    expectIndexOnUnconsumedPending(await indexDefinition())

    const challenge = await createChallengeFor(USER_A, 'tg-a')
    expect(challenge.code).toMatch(/^\d{6}$/)
    expect((await rowById(challenge.challengeId)).code_hash).toBe(
      telegramProviderEventCodeHash(challenge.code)
    )

    const answer = await confirm('hostA', challenge.code, 'tg-a')
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ ok: true, userEmail: EMAIL_A })
    expect((await rowById(challenge.challengeId)).consumed_at).not.toBeNull()
  })

  it('a create that draws a held code draws another', async () => {
    const N = '111111'
    const M = '222222'
    testState.queuedCodes = [Number(N), Number(N), Number(M)]
    const held = await createChallengeFor(USER_A, 'tg-a')
    const other = await createChallengeFor(USER_B, 'tg-b')
    expect(held.code).toBe(N)
    expect(other.code).toBe(M)
    expect(draws).toHaveBeenCalledTimes(3)

    const wrongHost = await confirm('hostB', N, 'tg-b')
    expect(wrongHost.status).toBe(404)
    expect(wrongHost.body).toEqual({ error: 'challenge_not_found' })
    const accountsForB = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [USER_B]
    )
    expect(accountsForB.rowCount).toBe(0)

    const answer = await confirm('hostA', N, 'tg-a')
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ ok: true, userEmail: EMAIL_A })
    const accountsForA = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [USER_A]
    )
    expect(accountsForA.rowCount).toBe(1)
  })

  it('an expired holder is retired and its code issued again', async () => {
    const N = '111111'
    const held = await createChallengeFor(USER_A, 'tg-a', [N])
    expect(held.code).toBe(N)
    const expired = await pool.query(
      `UPDATE workflow_approval_medium_challenges
          SET expires_at = NOW() - interval '1 second'
        WHERE id = $1`,
      [held.challengeId]
    )
    expect(expired.rowCount).toBe(1)

    const next = await createChallengeFor(USER_B, 'tg-b', [N])
    expect(next.code).toBe(N)
    expect((await rowById(held.challengeId)).consumed_at).not.toBeNull()
    const newRow = await rowById(next.challengeId)
    expect(newRow.consumed_at).toBeNull()
    expect(newRow.code_hash).toBe(telegramProviderEventCodeHash(N))

    const answer = await confirm('hostB', N, 'tg-b')
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ ok: true, userEmail: EMAIL_B })
    expect((await rowById(next.challengeId)).consumed_at).not.toBeNull()
  })

  it('five held draws end the create loudly', async () => {
    const codes = ['111111', '222222', '333333', '444444', '555555']
    for (const code of codes) {
      await createChallengeFor(USER_A, 'tg-a', [code])
    }
    const pendingBefore = await pool.query<{ id: string; consumed_at: Date | null }>(
      `SELECT id, consumed_at FROM workflow_approval_medium_challenges
        WHERE provider_user_id = $1
        ORDER BY id`,
      [TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID]
    )
    expect(pendingBefore.rows).toHaveLength(5)
    expect(pendingBefore.rows.every(row => row.consumed_at === null)).toBe(true)

    draws.mockClear()
    testState.queuedCodes = codes.map(Number)
    await expect(createChallengeFor(USER_B, 'tg-b')).rejects.toThrow(
      new Error('challenge_code_unavailable')
    )
    expect(draws).toHaveBeenCalledTimes(5)

    const pendingAfter = await pool.query<{ id: string; consumed_at: Date | null }>(
      `SELECT id, consumed_at FROM workflow_approval_medium_challenges
        WHERE provider_user_id = $1
        ORDER BY id`,
      [TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID]
    )
    expect(pendingAfter.rows).toEqual(pendingBefore.rows)
  })

  it('a second create of one user keeps the first code live', async () => {
    const N = '111111'
    const M = '222222'
    const first = await createChallengeFor(USER_A, 'tg-a', [N])
    const second = await createChallengeFor(USER_A, 'tg-a', [M])
    expect(first.code).toBe(N)
    expect(second.code).toBe(M)
    const live = await pool.query<{ id: string; consumed_at: Date | null }>(
      `SELECT id, consumed_at FROM workflow_approval_medium_challenges
        WHERE provider_user_id = $1 AND consumed_at IS NULL
        ORDER BY id`,
      [TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID]
    )
    expect(live.rows.map(row => row.id).sort()).toEqual(
      [first.challengeId, second.challengeId].sort()
    )

    const firstConfirm = await confirm('hostA', N, 'tg-a')
    expect(firstConfirm.status).toBe(200)
    expect(firstConfirm.body).toMatchObject({ ok: true, userEmail: EMAIL_A })
    expect((await rowById(first.challengeId)).consumed_at).not.toBeNull()
    expect((await rowById(second.challengeId)).consumed_at).toBeNull()

    const secondConfirm = await confirm('hostA', M, 'tg-a')
    expect(secondConfirm.status).toBe(200)
    expect(secondConfirm.body).toMatchObject({ ok: true, userEmail: EMAIL_A })
    expect((await rowById(second.challengeId)).consumed_at).not.toBeNull()
  })

  it('a live code confirms behind 201 newer rows', async () => {
    const N = '666666'
    const oldest = await createChallengeFor(USER_A, 'tg-a', [N])
    const oldestRow = await rowById(oldest.challengeId)
    expect(oldestRow.consumed_at).toBeNull()

    for (let index = 1; index <= 201; index += 1) {
      await insertRow(pool, {
        userId: USER_A,
        codeHash: saltedHash(USER_A, String(200_000 + index)),
        createdAt: new Date(oldestRow.created_at.getTime() + index).toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      })
    }
    const { rows } = await pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM workflow_approval_medium_challenges
        WHERE provider_user_id = $1
          AND provider_channel_id = $2
          AND created_at > (
            SELECT created_at FROM workflow_approval_medium_challenges WHERE id = $3
          )
          AND consumed_at IS NULL`,
      [TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID, TARGET_A, oldest.challengeId]
    )
    expect(Number(rows[0]!.count)).toBe(201)

    const answer = await confirm('hostA', N, 'tg-a')
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ ok: true, userEmail: EMAIL_A })
    expect((await rowById(oldest.challengeId)).consumed_at).not.toBeNull()
  })

  it("the previous image's insert is admitted on the migrated schema", async () => {
    const code = '333333'
    const firstHash = saltedHash(USER_A, code)
    const secondHash = saltedHash(USER_A, code)
    expect(firstHash).not.toBe(secondHash)

    const first = await insertBaseRow({ userId: USER_A, targetId: TARGET_A, codeHash: firstHash })
    const second = await insertBaseRow({
      userId: USER_A,
      targetId: TARGET_A,
      codeHash: secondHash,
    })

    const firstRow = await rowById(first.id)
    const secondRow = await rowById(second.id)
    expect(firstRow.consumed_at).toBeNull()
    expect(secondRow.consumed_at).toBeNull()
    expect(firstRow.code_hash).toBe(firstHash)
    expect(secondRow.code_hash).toBe(secondHash)
  })

  it('an exact hash has two parts', () => {
    expect(telegramProviderEventCodeHash('123456').split(':')).toHaveLength(2)
  })

  it('a salted row is not found and blocks no create', async () => {
    const N = '888888'
    const salted = saltedHash(USER_A, N)
    expect(salted).not.toBe(telegramProviderEventCodeHash(N))
    const saltedRow = await insertBaseRow({ userId: USER_A, targetId: TARGET_A, codeHash: salted })
    const saltedId = saltedRow.id
    expect((await rowById(saltedId)).consumed_at).toBeNull()

    const miss = await confirm('hostA', N, 'tg-a')
    expect(miss.status).toBe(404)
    expect(miss.body).toEqual({ error: 'challenge_not_found' })
    expect((await rowById(saltedId)).consumed_at).toBeNull()

    const created = await createChallengeFor(USER_A, 'tg-a', [N])
    expect(created.code).toBe(N)
    expect((await rowById(created.challengeId)).code_hash).toBe(telegramProviderEventCodeHash(N))
    expect((await rowById(saltedId)).consumed_at).toBeNull()
  })

  it('0168 retires every unconsumed pending row and builds the index', async () => {
    const target = await createDatabase()
    await target.query(`DROP INDEX IF EXISTS ${INDEX_NAME}`)
    const live = new Date(Date.now() + 120_000).toISOString()
    const expired = new Date(Date.now() - 60_000).toISOString()
    const earlier = '2026-01-01T10:01:00.000Z'

    const pendingLive = [
      await insertRow(target, {
        userId: USER_A,
        codeHash: saltedHash(USER_A, '111111'),
        expiresAt: live,
      }),
      await insertRow(target, {
        userId: USER_B,
        codeHash: saltedHash(USER_B, '222222'),
        expiresAt: live,
      }),
    ]
    const pendingExpired = [
      await insertRow(target, {
        userId: USER_A,
        codeHash: saltedHash(USER_A, '333333'),
        expiresAt: expired,
      }),
      await insertRow(target, {
        userId: USER_B,
        codeHash: saltedHash(USER_B, '444444'),
        expiresAt: expired,
      }),
    ]
    const alreadyConsumed = await insertRow(target, {
      userId: USER_A,
      codeHash: saltedHash(USER_A, '555555'),
      expiresAt: expired,
      consumedAt: earlier,
    })
    const linkSessions = [
      await insertRow(target, {
        userId: USER_A,
        medium: 'slack',
        providerUserId: LINK_SESSION_PROVIDER_USER_ID,
        codeHash: `reader-link-sha256:${'a'.repeat(64)}`,
        expiresAt: live,
      }),
      await insertRow(target, {
        userId: USER_B,
        medium: 'teams',
        providerUserId: LINK_SESSION_PROVIDER_USER_ID,
        codeHash: `reader-link-sha256:${'b'.repeat(64)}`,
        expiresAt: expired,
      }),
    ]

    await applyWorkflowApprovalLinkCodeLimits(target)

    for (const id of [...pendingLive, ...pendingExpired]) {
      expect((await rowById(id, target)).consumed_at).not.toBeNull()
    }
    expect((await rowById(alreadyConsumed, target)).consumed_at?.toISOString()).toBe(earlier)
    for (const id of linkSessions) {
      expect((await rowById(id, target)).consumed_at).toBeNull()
    }
    expectIndexOnUnconsumedPending(await indexDefinition(target))
  }, 120_000)

  it('0168 keeps the timestamp of a row consumed while it waits', async () => {
    const target = await createDatabase()
    await target.query(`DROP INDEX IF EXISTS ${INDEX_NAME}`)
    const live = new Date(Date.now() + 120_000).toISOString()
    const consumedMeanwhile = await insertRow(target, {
      userId: USER_A,
      codeHash: saltedHash(USER_A, '666666'),
      expiresAt: live,
    })
    const other = await insertRow(target, {
      userId: USER_A,
      codeHash: saltedHash(USER_A, '777777'),
      expiresAt: live,
    })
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
      const applied = applyWorkflowApprovalLinkCodeLimits(migrator).then(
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
    const otherConsumed = (await rowById(other, target)).consumed_at
    expect(otherConsumed).not.toBeNull()
    expect(otherConsumed!.getTime()).toBeGreaterThan(new Date(consumedAt).getTime())
    expectIndexOnUnconsumedPending(await indexDefinition(target))
  }, 120_000)

  it('a create and a confirm of one code leave a previous-image row of that code untouched', async () => {
    const N = '999999'
    const salted = saltedHash(USER_A, N)
    expect(salted).not.toBe(telegramProviderEventCodeHash(N))
    const saltedRow = await insertBaseRow({ userId: USER_A, targetId: TARGET_B, codeHash: salted })
    const saltedId = saltedRow.id
    const before = await rowById(saltedId)
    expect(before.consumed_at).toBeNull()

    const exact = await createChallengeFor(USER_B, 'tg-b', [N])
    expect(exact.code).toBe(N)
    const exactRows = await pool.query<{ id: string; consumed_at: Date | null }>(
      `SELECT id, consumed_at FROM workflow_approval_medium_challenges WHERE code_hash = $1`,
      [telegramProviderEventCodeHash(N)]
    )
    expect(exactRows.rows).toEqual([{ id: exact.challengeId, consumed_at: null }])

    const answer = await confirm('hostB', N, 'tg-b')
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ ok: true, userEmail: EMAIL_B })
    expect((await rowById(exact.challengeId)).consumed_at).not.toBeNull()

    const after = await rowById(saltedId)
    expect(after.consumed_at).toBeNull()
    expect(after.code_hash).toBe(salted)
  })
})
