import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { ApiException } from '@kubernetes/client-node'
import { randomBytes } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import type { Logger } from '../src/observability/logger.js'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { telegramCodeConfirmSenderKey } from '../src/services/workflowApprovalMediumTelegramProviderEventService.js'
import {
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
  telegramProviderEventCodeHash,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import {
  HCC_STANDALONE_RECIPE_NAME,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// The Telegram code confirm route
// (POST /workflow-approval-mediums/telegram/challenges/confirm-provider-event)
// on real PostgreSQL, with the real route and service. Only the apiserver is a
// double (MockGateway, with spies on getResource and mutateResource).

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  telegramLogger: null as Logger | null,
}))

// The confirm service's own child logger, kept so a test can read what it logs.
vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'workflow-approval-medium-telegram') {
      testState.telegramLogger = child as unknown as Logger
    }
    return child
  }) as typeof actual.rootLogger.child
  return actual
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool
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
const SENDER = '700000101'
const SENDER_2 = '700000102'
const ATTEMPTS = 10
const FIXTURE_READ = '/* fixture read */'
const CONFIRM_PATH = '/workflow-approval-mediums/telegram/challenges/confirm-provider-event'

type Caller = 'hostA' | 'hostB' | 'hostBA' | 'recipe'
type BodyTarget = {
  hostRef: string
  communicationChannelNamespace: string
  communicationChannelName: string
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function tokenFor(caller: Caller): string {
  if (caller === 'recipe') {
    return issueMcpHostControlJwt(
      config.sandboxNamespace,
      'fixture-recipe',
      [`${config.sandboxNamespace}/fixture-recipe`],
      { scopes: [SCOPE] }
    ).token
  }
  if (caller === 'hostBA') {
    return issueMcpHostControlJwt(
      config.hostsNamespace,
      HCC_STANDALONE_RECIPE_NAME,
      [HOST_B, HOST_A],
      { scopes: [SCOPE] }
    ).token
  }
  const host = caller === 'hostA' ? HOST_A : HOST_B
  return issueMcpHostControlJwt(config.hostsNamespace, HCC_STANDALONE_RECIPE_NAME, [host], {
    scopes: [SCOPE],
    hccCredential: { hostUid: `uid-${host}` },
  }).token
}

function target(name: string, hostRef: string): BodyTarget {
  return { hostRef, communicationChannelNamespace: NS, communicationChannelName: name }
}

function confirmBody(
  code: string,
  providerTarget: BodyTarget,
  providerTargets?: BodyTarget[],
  providerUserId = SENDER
): Record<string, unknown> {
  return {
    code,
    providerUserId,
    providerChannelId: providerUserId,
    providerChannelType: 'private',
    providerTarget,
    ...(providerTargets ? { providerTargets } : {}),
  }
}

function otherCode(code: string): string {
  return code === '000000' ? '000001' : '000000'
}

describeRealPostgres('Telegram code confirm guards (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gateway: MockGateway
  let app: express.Express
  let getResource: ReturnType<typeof vi.spyOn>
  let mutateResource: ReturnType<typeof vi.spyOn>
  let realGetResource: MockGateway['getResource']
  const statements: string[] = []
  const ioEvents: string[] = []
  let failLimiterStatements = false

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

  // The routes with every Host-level limit of the route set at three requests
  // per window.
  function limitedRouteApp(): express.Express {
    const previousLimit = config.approvalRlRequestPerMin
    config.approvalRlRequestPerMin = 3
    try {
      return routeApp()
    } finally {
      config.approvalRlRequestPerMin = previousLimit
    }
  }

  // The routes with the Telegram sender limit set to the given value per window.
  function senderLimitedRouteApp(maxPerWindow: number): express.Express {
    const previousLimit = config.approvalRlTelegramCodeConfirmSenderPerMin
    config.approvalRlTelegramCodeConfirmSenderPerMin = maxPerWindow
    try {
      return routeApp()
    } finally {
      config.approvalRlTelegramCodeConfirmSenderPerMin = previousLimit
    }
  }

  // Every statement any pooled client runs is recorded, and limiter statements
  // fail while `failLimiterStatements` is set.
  function instrument(client: PoolClient): void {
    const original = client.query.bind(client) as (...args: unknown[]) => unknown
    ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (
      ...args: unknown[]
    ) => {
      const first = args[0]
      const text =
        typeof first === 'string' ? first : ((first as { text?: string } | undefined)?.text ?? '')
      statements.push(text)
      if (!text.includes('rate_limit_buckets') && !text.includes(FIXTURE_READ)) {
        ioEvents.push(`sql ${text}`)
      }
      if (failLimiterStatements && text.includes('rate_limit_buckets')) {
        const error = new Error('limiter backend unavailable')
        const callback = args[args.length - 1]
        if (typeof callback === 'function') {
          process.nextTick(() => (callback as (err: Error) => void)(error))
          return undefined
        }
        return Promise.reject(error)
      }
      return original(...args)
    }
  }

  // Challenge reads by the code under test; the test's reads carry the
  // FIXTURE_READ marker.
  function challengeReads(): number {
    return statements.filter(
      text =>
        !text.includes(FIXTURE_READ) &&
        /SELECT[\s\S]*FROM workflow_approval_medium_challenges/i.test(text)
    ).length
  }

  function challengeLookups(): number {
    return statements.filter(
      text =>
        !text.includes(FIXTURE_READ) &&
        /SELECT[\s\S]*FROM workflow_approval_medium_challenges/i.test(text) &&
        !/FOR UPDATE/i.test(text)
    ).length
  }

  function challengeLocks(): number {
    return statements.filter(
      text =>
        !text.includes(FIXTURE_READ) &&
        /SELECT[\s\S]*FROM workflow_approval_medium_challenges[\s\S]*FOR UPDATE/i.test(text)
    ).length
  }

  // Channel reads are counted on the getResource spy. MockGateway.mutateResource
  // reads its store without calling getResource, so these counts cover the reads
  // that decide ownership. In production, the association write reads the channel
  // again (ResourceService.mutateResource), which these witnesses do not count.
  function channelReads(name: string): number {
    return getResource.mock.calls.filter(
      call => call[0] === 'communicationchannels' && call[1] === name && call[2] === NS
    ).length
  }

  // The ordered non-limiter statements and channel reads since the last reset.
  function resetIo(): void {
    getResource.mockClear()
    mutateResource.mockClear()
    statements.length = 0
    ioEvents.length = 0
  }

  function hideChannelFieldOnce(field: 'hostRef' | 'credentialsSecretRef'): void {
    getResource.mockImplementationOnce(async (plural, name, namespace) => {
      const current = structuredClone(await realGetResource(plural, name, namespace)) as {
        spec?: Record<string, unknown>
      }
      if (current.spec) delete current.spec[field]
      return current
    })
  }

  async function confirmThrough(
    application: express.Express,
    caller: Caller,
    body: Record<string, unknown>
  ) {
    const res = await request(application)
      .post(CONFIRM_PATH)
      .set('Authorization', `Bearer ${tokenFor(caller)}`)
      .send(body)
    return { status: res.status, body: res.body as Record<string, unknown> }
  }

  async function confirm(caller: Caller, body: Record<string, unknown>) {
    return confirmThrough(app, caller, body)
  }

  function spyOnTelegramWarn(): ReturnType<typeof vi.spyOn> {
    const logger = testState.telegramLogger
    if (!logger) throw new Error('the Telegram confirm service created no logger')
    return vi.spyOn(logger, 'warn').mockImplementation(() => {})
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
          access: { users: [USER_A], teams: [] },
        },
      },
      NS
    )
  }

  async function channelSpec(name: string): Promise<Record<string, unknown>> {
    const rows = (await gateway.listResource('communicationchannels', NS)) as Array<{
      metadata: { name: string }
      spec: Record<string, unknown>
    }>
    const row = rows.find(candidate => candidate.metadata.name === name)
    if (!row) throw new Error(`no channel ${name}`)
    return structuredClone(row.spec)
  }

  async function moveChannelHost(name: string, hostRef: string): Promise<void> {
    const spec = await channelSpec(name)
    await gateway.updateResource(
      'communicationchannels',
      name,
      { metadata: {}, spec: { ...spec, hostRef } },
      NS
    )
  }

  async function telegramEntries(name: string): Promise<Array<Record<string, unknown>>> {
    const spec = await channelSpec(name)
    return Array.isArray(spec.telegram) ? (spec.telegram as Array<Record<string, unknown>>) : []
  }

  async function challengeState(id: string) {
    const { rows } = await pool.query<{
      attempts: number
      consumed_at: Date | null
      expires_at: Date
    }>(
      `${FIXTURE_READ} SELECT attempts, consumed_at, expires_at
         FROM workflow_approval_medium_challenges WHERE id = $1`,
      [id]
    )
    if (!rows[0]) throw new Error(`no challenge row ${id}`)
    return rows[0]
  }

  async function accountRows(): Promise<number> {
    const { rows } = await pool.query<{ count: string }>(
      `${FIXTURE_READ} SELECT count(*) AS count FROM workflow_approval_medium_accounts`
    )
    return Number(rows[0]!.count)
  }

  async function createChallenge(name: string): Promise<{ id: string; code: string }> {
    const { items } = await listTelegramApprovalTargets({
      gateway: gateway as unknown as K8sGateway,
      userId: USER_A,
    })
    const selected = items.find(item => item.channelName === name)
    if (!selected) throw new Error(`no Telegram target ${name}`)
    const challenge = await createTelegramProviderEventChallenge({
      gateway: gateway as unknown as K8sGateway,
      userId: USER_A,
      targetId: selected.id,
    })
    resetIo()
    return { id: challenge.challengeId, code: challenge.code }
  }

  async function counterOf(key: string): Promise<number | null> {
    const { rows } = await pool.query<{ count: number }>(
      `${FIXTURE_READ} SELECT count FROM rate_limit_buckets WHERE bucket_key = $1`,
      [key]
    )
    if (rows.length > 1) throw new Error(`more than one window counted for ${key}`)
    return rows[0] ? Number(rows[0].count) : null
  }

  // Pins Date a few seconds after the start of a limiter window, so every
  // request of a test lands in that window until the test moves Date on.
  function pinToWindowStart(): number {
    const windowStart = Math.ceil(Date.now() / 60_000) * 60_000
    vi.useFakeTimers({ toFake: ['Date'], now: windowStart + 2_000 })
    return windowStart
  }

  async function expectHostAConfirms(code: string, name = 'tg-a'): Promise<void> {
    const answer = await confirm('hostA', confirmBody(code, target(name, HOST_A)))
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ ok: true })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `tgguard_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pool.on('connect', client => instrument(client))
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database]
      )
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    vi.useRealTimers()
    failLimiterStatements = false
    await pool.query(
      `TRUNCATE workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                rate_limit_buckets, user_agents, users CASCADE`
    )
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'telegram fixture')`, [
      USER_A,
      'telegram-user@example.test',
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      USER_A,
      HOST_A,
    ])
    gateway = new MockGateway(NS)
    await seedChannel('tg-a', HOST_A)
    await seedChannel('tg-a2', HOST_A)
    await seedChannel('tg-b', HOST_B)
    realGetResource = gateway.getResource.bind(gateway)
    getResource = vi
      .spyOn(gateway, 'getResource')
      .mockImplementation(async (plural, name, namespace) => {
        ioEvents.push(`get ${plural} ${namespace}/${name}`)
        return realGetResource(plural, name, namespace)
      })
    mutateResource = vi.spyOn(gateway, 'mutateResource')
    app = routeApp()
    resetIo()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('code confirm', () => {
    it('answers 200 { ok: true } and consumes the challenge', async () => {
      const challenge = await createChallenge('tg-a')

      const res = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        ok: true,
        accountId: expect.any(String),
        userEmail: 'telegram-user@example.test',
      })
      expect((await challengeState(challenge.id)).consumed_at).not.toBeNull()
      const entries = await telegramEntries('tg-a')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ confirmedByUserId: USER_A })
      expect(mutateResource).toHaveBeenCalledTimes(1)
      expect(await accountRows()).toBe(1)
    })

    it('answers 200 when the request names several channels', async () => {
      const challenge = await createChallenge('tg-a')

      const res = await confirm(
        'hostA',
        confirmBody(challenge.code, target('tg-a2', HOST_A), [
          target('tg-a2', HOST_A),
          target('tg-a', HOST_A),
        ])
      )

      expect(res.status).toBe(200)
      expect(await telegramEntries('tg-a')).toHaveLength(1)
      expect(await telegramEntries('tg-a2')).toHaveLength(0)
    })

    it.each([
      ['answers 404 challenge_not_found for a caller that does not own the channel', 'hostB'],
      ['answers 404 challenge_not_found to a recipe token', 'recipe'],
    ] as const)('%s', async (_title, caller) => {
      const challenge = await createChallenge('tg-a')
      const seededSpec = await channelSpec('tg-a')
      const rowBefore = await challengeState(challenge.id)

      const live = await confirm(caller, confirmBody(challenge.code, target('tg-a', HOST_A)))
      // Witness: the lookup ran; the caller did not issue the code and reads no channel.
      expect(challengeReads()).toBe(1)
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-a')).toBe(0)
      expect(challengeLocks()).toBe(0)
      resetIo()

      const miss = await confirm(
        caller,
        confirmBody(otherCode(challenge.code), target('tg-a', HOST_A))
      )
      // Witness: the lookup ran; a code with no row reads no channel.
      expect(challengeReads()).toBe(1)
      expect(channelReads('tg-a')).toBe(0)
      expect(challengeLocks()).toBe(0)

      expect(live.status).toBe(404)
      expect(live.body).toEqual({ error: 'challenge_not_found' })
      expect(miss).toEqual(live)
      expect(mutateResource).not.toHaveBeenCalled()
      expect(await channelSpec('tg-a')).toEqual(seededSpec)
      expect(await accountRows()).toBe(0)
      expect(await challengeState(challenge.id)).toEqual(rowBefore)

      // Closing witness: the code is still usable.
      await expectHostAConfirms(challenge.code)
    })

    it('answers 404 challenge_not_found for a code of a channel the request does not name', async () => {
      const challenge = await createChallenge('tg-a')

      const res = await confirm('hostB', confirmBody(challenge.code, target('tg-b', HOST_B)))

      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran and no channel was read.
      expect(challengeReads()).toBe(1)
      expect(channelReads('tg-b')).toBe(0)
      expect(channelReads('tg-a')).toBe(0)
      expect(challengeLocks()).toBe(0)
      expect(mutateResource).not.toHaveBeenCalled()

      await expectHostAConfirms(challenge.code)
    })

    it('answers 404 challenge_not_found and reads no channel when the caller did not issue the code', async () => {
      const challenge = await createChallenge('tg-a')

      const res = await confirm(
        'hostB',
        confirmBody(challenge.code, target('tg-b', HOST_B), [
          target('tg-b', HOST_B),
          target('tg-a', HOST_A),
        ])
      )

      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; the caller did not issue the code and reads no channel.
      expect(challengeReads()).toBe(1)
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-b')).toBe(0)
      expect(channelReads('tg-a')).toBe(0)
      expect(challengeLocks()).toBe(0)
      expect(mutateResource).not.toHaveBeenCalled()

      await expectHostAConfirms(challenge.code)
    })

    it("answers 404 challenge_not_found when the request names another channel than the code's", async () => {
      const challenge = await createChallenge('tg-a')

      const res = await confirm('hostA', confirmBody(challenge.code, target('tg-a2', HOST_A)))

      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'challenge_not_found' })
      expect(challengeReads()).toBe(1)
      expect(challengeLocks()).toBe(0)

      await expectHostAConfirms(challenge.code)
    })

    it('answers 200 when the request also names a channel that does not exist and a name that is not a Kubernetes name', async () => {
      const challenge = await createChallenge('tg-a')

      const res = await confirm(
        'hostA',
        confirmBody(challenge.code, target('tg-a', HOST_A), [
          target('tg-a', HOST_A),
          target('gone', HOST_A),
          target('UPPER', HOST_A),
        ])
      )

      expect(res.status).toBe(200)
      // Witness: the row's channel was read once; the other names were not read.
      expect(channelReads('tg-a')).toBe(1)
      expect(channelReads('gone')).toBe(0)
      expect(channelReads('UPPER')).toBe(0)
    })

    type OwnershipRow = {
      state: 'live' | 'consumed' | 'expired'
      caller: Caller
      mode: 'owned' | 'no-owner' | 'deleted'
      expectedReads: 0 | 1
      expectedStatus: 200 | 404 | 409
      expectedError?: string
    }
    const ownershipRows: OwnershipRow[] = [
      { state: 'live', caller: 'hostB', mode: 'owned', expectedReads: 0, expectedStatus: 404 },
      { state: 'consumed', caller: 'hostB', mode: 'owned', expectedReads: 0, expectedStatus: 404 },
      { state: 'expired', caller: 'hostB', mode: 'owned', expectedReads: 0, expectedStatus: 404 },
      { state: 'live', caller: 'hostA', mode: 'no-owner', expectedReads: 1, expectedStatus: 404 },
      {
        state: 'consumed',
        caller: 'hostA',
        mode: 'no-owner',
        expectedReads: 1,
        expectedStatus: 404,
      },
      {
        state: 'expired',
        caller: 'hostA',
        mode: 'no-owner',
        expectedReads: 1,
        expectedStatus: 404,
      },
      { state: 'live', caller: 'hostA', mode: 'deleted', expectedReads: 1, expectedStatus: 404 },
      {
        state: 'consumed',
        caller: 'hostA',
        mode: 'deleted',
        expectedReads: 1,
        expectedStatus: 404,
      },
      { state: 'expired', caller: 'hostA', mode: 'deleted', expectedReads: 1, expectedStatus: 404 },
      {
        state: 'expired',
        caller: 'hostA',
        mode: 'owned',
        expectedReads: 1,
        expectedStatus: 409,
        expectedError: 'challenge_expired',
      },
      { state: 'live', caller: 'hostBA', mode: 'owned', expectedReads: 1, expectedStatus: 200 },
    ]
    it.each(ownershipRows)(
      'a row on a named channel answers as no row unless the caller owns the channel',
      async row => {
        const challenge = await createChallenge('tg-a')
        if (row.state === 'consumed') {
          const updated = await pool.query(
            `UPDATE workflow_approval_medium_challenges
                SET consumed_at = NOW()
              WHERE id = $1`,
            [challenge.id]
          )
          expect(updated.rowCount).toBe(1)
        } else if (row.state === 'expired') {
          const updated = await pool.query(
            `UPDATE workflow_approval_medium_challenges
                SET expires_at = NOW() - interval '1 second'
              WHERE id = $1`,
            [challenge.id]
          )
          expect(updated.rowCount).toBe(1)
        }
        const rowBefore = await challengeState(challenge.id)
        resetIo()
        if (row.mode === 'no-owner') hideChannelFieldOnce('hostRef')
        if (row.mode === 'deleted') {
          await gateway.deleteResource('communicationchannels', 'tg-a', NS)
        }

        const answer = await confirm(
          row.caller,
          confirmBody(challenge.code, target('tg-a', HOST_A))
        )

        // Witness: the caller that issued the code reads the row's channel once;
        // otherwise the lookup ran and no channel was read.
        if (row.expectedReads === 1) {
          expect(getResource).toHaveBeenCalledTimes(1)
          expect(getResource).toHaveBeenCalledWith('communicationchannels', 'tg-a', NS)
        } else {
          expect(getResource).not.toHaveBeenCalled()
          expect(challengeLookups()).toBe(1)
        }
        expect(answer.status).toBe(row.expectedStatus)
        if (row.expectedStatus === 200) {
          expect(answer.body).toMatchObject({
            ok: true,
            accountId: expect.any(String),
            userEmail: 'telegram-user@example.test',
          })
          expect(mutateResource).toHaveBeenCalledTimes(1)
        } else {
          expect(answer.body).toEqual({
            error: row.expectedError ?? 'challenge_not_found',
          })
          expect(mutateResource).not.toHaveBeenCalled()
          expect(await challengeState(challenge.id)).toEqual(rowBefore)
        }
      }
    )

    it("a confirm reads only the row's channel", async () => {
      const otherNames = Array.from({ length: 20 }, (_, index) => `tg-other-${index + 1}`)
      const primaryTarget = target('tg-a', HOST_A)
      const manyTargets = otherNames.map(name => target(name, HOST_A))
      const challenge = await createChallenge('tg-a')
      const failingRead = Object.assign(new Error('unexpected channel read'), {
        statusCode: 500,
      })
      getResource.mockImplementation(async (plural, name, namespace) => {
        if (plural === 'communicationchannels' && name !== 'tg-a') throw failingRead
        return realGetResource(plural, name, namespace)
      })

      const answer = await confirm('hostA', confirmBody(challenge.code, primaryTarget, manyTargets))
      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({
        ok: true,
        accountId: expect.any(String),
        userEmail: 'telegram-user@example.test',
      })
      // Witness: the row's channel was read once, before the association.
      expect(getResource).toHaveBeenCalledTimes(1)
      expect(getResource).toHaveBeenCalledWith('communicationchannels', 'tg-a', NS)
      expect(mutateResource).toHaveBeenCalledTimes(1)
      expect(getResource.mock.invocationCallOrder[0]).toBeLessThan(
        mutateResource.mock.invocationCallOrder[0]!
      )

      resetIo()
      const miss = await confirm(
        'hostA',
        confirmBody(otherCode(challenge.code), primaryTarget, manyTargets)
      )
      expect(miss.status).toBe(404)
      expect(miss.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; with no row there was no channel read.
      expect(challengeReads()).toBe(1)
      expect(getResource).not.toHaveBeenCalled()
      expect(mutateResource).not.toHaveBeenCalled()

      const live = await createChallenge('tg-a')
      resetIo()
      const invalid = await confirm('hostA', confirmBody(live.code, target('UPPER', HOST_A)))
      expect(invalid.status).toBe(404)
      expect(invalid.body).toEqual({ error: 'challenge_not_found' })
      expect(challengeReads()).toBe(0)
      expect(getResource).not.toHaveBeenCalled()
      expect(mutateResource).not.toHaveBeenCalled()

      // Witness: adding tg-a as a second named pair runs one lookup.
      resetIo()
      const withTgA = await confirm(
        'hostA',
        confirmBody(live.code, target('UPPER', HOST_A), [target('tg-a', HOST_A)])
      )
      expect(withTgA.status).toBe(200)
      expect(challengeLookups()).toBe(1)
      expect(getResource).toHaveBeenCalledTimes(1)
      expect(getResource).toHaveBeenCalledWith('communicationchannels', 'tg-a', NS)
    })

    it("an error of the read of the row's channel is answered by its class", async () => {
      const errorRows = [
        {
          expectedStatus: 403,
          expectedError: 'channel read forbidden',
          makeError: () =>
            new ApiException(
              403,
              'Forbidden',
              {
                kind: 'Status',
                apiVersion: 'v1',
                status: 'Failure',
                message: 'channel read forbidden',
                reason: 'Forbidden',
                code: 403,
              },
              {}
            ),
        },
        {
          expectedStatus: 429,
          expectedError: 'Too Many Requests',
          makeError: () =>
            new ApiException(
              429,
              'Too Many Requests',
              {
                kind: 'Status',
                apiVersion: 'v1',
                status: 'Failure',
                reason: 'TooManyRequests',
                code: 429,
              },
              {}
            ),
        },
        {
          expectedStatus: 500,
          expectedError: 'Internal Server Error',
          makeError: () =>
            new ApiException(
              500,
              'Internal Server Error',
              {
                kind: 'Status',
                apiVersion: 'v1',
                status: 'Failure',
                message: 'backend exploded',
                reason: 'InternalError',
                code: 500,
              },
              {}
            ),
        },
        {
          expectedStatus: 500,
          expectedError: 'Internal Server Error',
          makeError: () => new Error('apiserver unavailable'),
        },
      ]

      for (const row of errorRows) {
        const challenge = await createChallenge('tg-a')
        const rowBefore = await challengeState(challenge.id)
        resetIo()
        getResource.mockImplementationOnce(async () => {
          throw row.makeError()
        })

        const answer = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))
        expect(answer.status).toBe(row.expectedStatus)
        if (row.expectedStatus < 500) {
          expect(answer.body).toEqual({
            error: row.expectedError,
            correlationId: expect.any(String),
          })
        } else {
          expect(answer.body).toMatchObject({ error: row.expectedError })
        }
        // Witness: the lookup ran and the row's channel was read exactly once.
        expect(challengeReads()).toBe(1)
        expect(getResource).toHaveBeenCalledTimes(1)
        expect(getResource).toHaveBeenCalledWith('communicationchannels', 'tg-a', NS)
        expect(mutateResource).not.toHaveBeenCalled()
        expect(await challengeState(challenge.id)).toEqual(rowBefore)

        // Closing witness: with the read restored, the code confirms.
        await expectHostAConfirms(challenge.code)
      }

      const controlChallenge = await createChallenge('tg-a')
      const controlRowBefore = await challengeState(controlChallenge.id)
      let noRowCode = '000000'
      for (let candidate = 0; ; candidate += 1) {
        noRowCode = String(candidate).padStart(6, '0')
        const existing = await pool.query(
          `${FIXTURE_READ} SELECT 1 FROM workflow_approval_medium_challenges WHERE code_hash = $1`,
          [telegramProviderEventCodeHash(noRowCode)]
        )
        if ((existing.rowCount ?? 0) === 0) break
      }
      expect(telegramProviderEventCodeHash(noRowCode)).not.toBe(
        telegramProviderEventCodeHash(controlChallenge.code)
      )
      resetIo()
      getResource.mockImplementationOnce(async () => {
        throw new Error('apiserver unavailable')
      })

      const control = await confirm('hostA', confirmBody(noRowCode, target('tg-a', HOST_A)))
      expect(control.status).toBe(404)
      expect(control.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; with no row nothing was read or written.
      expect(challengeReads()).toBe(1)
      expect(getResource).not.toHaveBeenCalled()
      expect(mutateResource).not.toHaveBeenCalled()
      expect(await challengeState(controlChallenge.id)).toEqual(controlRowBefore)
    })

    it('a channel the caller does not own answers not found even when it is not ready', async () => {
      const challenge = await createChallenge('tg-a')
      const rowBefore = await challengeState(challenge.id)

      const throughB = await confirm('hostB', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(throughB.status).toBe(404)
      expect(throughB.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; the caller did not issue the code and reads no channel.
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-a')).toBe(0)
      expect(mutateResource).not.toHaveBeenCalled()

      resetIo()
      hideChannelFieldOnce('credentialsSecretRef')
      const throughA = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(throughA.status).toBe(409)
      expect(throughA.body).toEqual({ error: 'telegram_target_not_ready' })
      expect(channelReads('tg-a')).toBe(1)
      expect(mutateResource).not.toHaveBeenCalled()
      expect(await challengeState(challenge.id)).toEqual(rowBefore)
    })

    it('answers 404 challenge_not_found for a code that has no row', async () => {
      const challenge = await createChallenge('tg-a')
      const rowBefore = await challengeState(challenge.id)
      const noRowCode = otherCode(challenge.code)
      expect(noRowCode).not.toBe(challenge.code)
      resetIo()

      const res = await confirm('hostA', confirmBody(noRowCode, target('tg-a', HOST_A)))
      expect(res.status).toBe(404)
      expect(res.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; with no row nothing was read or written.
      expect(challengeReads()).toBe(1)
      expect(channelReads('tg-a')).toBe(0)
      expect(mutateResource).not.toHaveBeenCalled()
      expect(await challengeState(challenge.id)).toEqual(rowBefore)

      await expectHostAConfirms(challenge.code)
    })

    type NotIssuerRow = {
      caller: 'hostB' | 'recipe'
      state: 'live' | 'consumed' | 'expired'
    }
    const notIssuerRows: NotIssuerRow[] = [
      { caller: 'hostB', state: 'live' },
      { caller: 'hostB', state: 'consumed' },
      { caller: 'hostB', state: 'expired' },
      { caller: 'recipe', state: 'live' },
      { caller: 'recipe', state: 'consumed' },
      { caller: 'recipe', state: 'expired' },
    ]
    it.each(notIssuerRows)(
      'a confirm by a Host that did not issue the code finds no code',
      async row => {
        const warn = spyOnTelegramWarn()
        const challenge = await createChallenge('tg-a')
        if (row.state === 'consumed') {
          const updated = await pool.query(
            `UPDATE workflow_approval_medium_challenges
                SET consumed_at = NOW()
              WHERE id = $1`,
            [challenge.id]
          )
          expect(updated.rowCount).toBe(1)
        } else if (row.state === 'expired') {
          const updated = await pool.query(
            `UPDATE workflow_approval_medium_challenges
                SET expires_at = NOW() - interval '1 second'
              WHERE id = $1`,
            [challenge.id]
          )
          expect(updated.rowCount).toBe(1)
        }
        const rowBefore = await challengeState(challenge.id)
        const accountsBefore = await accountRows()
        resetIo()

        const answer = await confirm(
          row.caller,
          confirmBody(challenge.code, target('tg-a', HOST_A))
        )
        expect(answer.status).toBe(404)
        expect(answer.body).toEqual({ error: 'challenge_not_found' })
        // Witness: the lookup ran; a caller that did not issue the code reads no channel.
        expect(challengeLookups()).toBe(1)
        expect(channelReads('tg-a')).toBe(0)
        expect(warn).not.toHaveBeenCalled()
        expect(mutateResource).not.toHaveBeenCalled()
        expect(await challengeState(challenge.id)).toEqual(rowBefore)
        expect(await accountRows()).toBe(accountsBefore)

        const miss = await confirm(
          row.caller,
          confirmBody(otherCode(challenge.code), target('tg-a', HOST_A))
        )
        expect(miss.status).toBe(answer.status)
        expect(miss.body).toEqual(answer.body)

        if (row.state === 'live') {
          await expectHostAConfirms(challenge.code)
        }
      }
    )

    it('a confirm by a Host that did not issue the code answers the same when the channel cannot be read', async () => {
      const warn = spyOnTelegramWarn()
      const challenge = await createChallenge('tg-a')
      const failingRead = new Error('apiserver unavailable')
      getResource.mockImplementation(async (plural, name, namespace) => {
        if (plural === 'communicationchannels' && name === 'tg-a') throw failingRead
        return realGetResource(plural, name, namespace)
      })

      resetIo()
      const throughB = await confirm('hostB', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(throughB.status).toBe(404)
      expect(throughB.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; the caller that did not issue the code reads no channel.
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-a')).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      expect(mutateResource).not.toHaveBeenCalled()

      resetIo()
      const throughA = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(throughA.status).toBe(500)
      // Witness: the lookup ran and the issuing Host attempted the channel read once.
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-a')).toBe(1)

      getResource.mockImplementation(async (plural, name, namespace) => {
        ioEvents.push(`get ${plural} ${namespace}/${name}`)
        return realGetResource(plural, name, namespace)
      })
      resetIo()
      await expectHostAConfirms(challenge.code)
    })

    it('a code issued before its channel moved to another Host is not found through the new Host, and confirms after the channel moves back', async () => {
      const warn = spyOnTelegramWarn()
      const challenge = await createChallenge('tg-a')
      await moveChannelHost('tg-a', HOST_B)

      resetIo()
      const throughB = await confirm('hostB', confirmBody(challenge.code, target('tg-a', HOST_B)))
      expect(throughB.status).toBe(404)
      expect(throughB.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran; the new Host reads no channel.
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-a')).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      expect(mutateResource).not.toHaveBeenCalled()

      resetIo()
      const throughA = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(throughA.status).toBe(404)
      expect(throughA.body).toEqual({ error: 'challenge_not_found' })
      // Witness: the lookup ran and the issuing Host read the moved channel once.
      expect(challengeLookups()).toBe(1)
      expect(channelReads('tg-a')).toBe(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        {
          event: 'telegram_code_confirm_target_host_ref_mismatch',
          reason: 'host_ref_mismatch',
          communicationChannelRef: `${NS}/tg-a`,
          callerHostRefs: [HOST_A],
        },
        'Telegram code confirm: the matched row channel is not owned by the caller'
      )
      expect(mutateResource).not.toHaveBeenCalled()

      await moveChannelHost('tg-a', HOST_A)
      resetIo()
      const restored = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(restored.status).toBe(200)
      expect(restored.body).toMatchObject({ ok: true })
      expect(challengeLookups()).toBe(1)
    })
  })

  describe('sender limit', () => {
    async function sendWrongCodes(
      caller: Caller,
      code: string,
      sender: string,
      times: number
    ): Promise<number[]> {
      const statuses: number[] = []
      for (let attempt = 0; attempt < times; attempt += 1) {
        const res = await confirm(
          caller,
          confirmBody(otherCode(code), target('tg-a', HOST_A), undefined, sender)
        )
        statuses.push(res.status)
      }
      return statuses
    }

    it('answers 429 telegram_code_confirm_rate_limited at the sender limit without reading a challenge, and 200 in the next window', async () => {
      const windowStart = pinToWindowStart()
      const challenge = await createChallenge('tg-a')
      const rowBefore = await challengeState(challenge.id)

      expect(await sendWrongCodes('hostA', challenge.code, SENDER, ATTEMPTS)).toEqual(
        Array(ATTEMPTS).fill(404)
      )
      // Witness: every admitted request read the challenges.
      expect(challengeReads()).toBe(ATTEMPTS)
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER))).toBe(ATTEMPTS)
      const readsBefore = challengeReads()
      const channelReadsBefore = channelReads('tg-a')

      const limited = await confirm('hostA', confirmBody(challenge.code, target('tg-a', HOST_A)))
      expect(limited.status).toBe(429)
      expect(limited.body).toEqual({
        error: 'telegram_code_confirm_rate_limited',
        retryAfterSeconds: expect.any(Number),
      })
      expect(challengeReads()).toBe(readsBefore)
      expect(channelReads('tg-a')).toBe(channelReadsBefore)
      expect(await challengeState(challenge.id)).toEqual(rowBefore)

      vi.setSystemTime(windowStart + 60_000 + 2_000)
      await expectHostAConfirms(challenge.code)
    })

    it('a limited sender does not spend the Host limit', async () => {
      pinToWindowStart()
      const challenge = await createChallenge('tg-a')
      expect(await sendWrongCodes('hostA', challenge.code, SENDER, ATTEMPTS)).toEqual(
        Array(ATTEMPTS).fill(404)
      )
      const hostKey = `code-confirm-host:${HOST_A}`
      const hostCounterBefore = await counterOf(hostKey)
      // Witness: the admitted attempts counted the Host and ran the lookup.
      expect(hostCounterBefore).toBeGreaterThan(0)
      expect(challengeReads()).toBeGreaterThan(0)
      const readsBefore = challengeReads()
      const channelReadsBefore = channelReads('tg-a')

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const refused = await confirm(
          'hostA',
          confirmBody(otherCode(challenge.code), target('tg-a', HOST_A))
        )
        expect(refused.status).toBe(429)
        expect(refused.body).toEqual({
          error: 'telegram_code_confirm_rate_limited',
          retryAfterSeconds: expect.any(Number),
        })
      }
      expect(await counterOf(hostKey)).toBe(hostCounterBefore)
      expect(challengeReads()).toBe(readsBefore)
      expect(channelReads('tg-a')).toBe(channelReadsBefore)

      // Witness: a request of a second sender is admitted and raises the Host counter by one.
      const second = await confirm(
        'hostA',
        confirmBody(otherCode(challenge.code), target('tg-a', HOST_A), undefined, SENDER_2)
      )
      expect(second.status).toBe(404)
      expect(await counterOf(hostKey)).toBe(hostCounterBefore + 1)
    })

    it('a request the Host limit refuses has counted its sender', async () => {
      pinToWindowStart()
      const limitedApp = limitedRouteApp()
      const challenge = await createChallenge('tg-a')

      const fill: number[] = []
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = await confirmThrough(
          limitedApp,
          'hostA',
          confirmBody('abc', target('tg-a', HOST_A))
        )
        fill.push(res.status)
      }
      expect(fill).toEqual([400, 400, 400])

      const refused = await confirmThrough(
        limitedApp,
        'hostA',
        confirmBody(otherCode(challenge.code), target('tg-a', HOST_A))
      )
      expect(refused.status).toBe(429)
      expect(refused.body).toMatchObject({ error: 'Too Many Requests' })
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER))).toBe(1)
    })

    it('a malformed body counts against the Host only', async () => {
      const windowStart = pinToWindowStart()
      const limitedApp = limitedRouteApp()
      const challenge = await createChallenge('tg-a')
      const hostKey = `code-confirm-host:${HOST_A}`
      const senderKey = telegramCodeConfirmSenderKey(HOST_A, SENDER)

      const badCode = await confirmThrough(
        limitedApp,
        'hostA',
        confirmBody('abc', target('tg-a', HOST_A))
      )
      const badIdentity = await confirmThrough(limitedApp, 'hostA', {
        ...confirmBody(otherCode(challenge.code), target('tg-a', HOST_A)),
        providerChannelType: 'channel',
      })
      expect(badCode.status).toBe(400)
      expect(badCode.body).toEqual({ error: 'invalid_code' })
      expect(badIdentity.status).toBe(400)
      expect(badIdentity.body).toEqual({ error: 'invalid_provider_identity' })
      expect(await counterOf(senderKey)).toBeNull()
      expect(await counterOf(hostKey)).toBe(2)

      const third = await confirmThrough(
        limitedApp,
        'hostA',
        confirmBody('abc', target('tg-a', HOST_A))
      )
      expect(third.status).toBe(400)
      const overHost = await confirmThrough(
        limitedApp,
        'hostA',
        confirmBody('abc', target('tg-a', HOST_A))
      )
      expect(overHost.status).toBe(429)
      expect(overHost.body).toMatchObject({ error: 'Too Many Requests' })
      expect(await counterOf(senderKey)).toBeNull()

      // Witness: a well-formed request in the next window is counted for the sender.
      vi.setSystemTime(windowStart + 60_000 + 2_000)
      const wellFormed = await confirmThrough(
        limitedApp,
        'hostA',
        confirmBody(otherCode(challenge.code), target('tg-a', HOST_A))
      )
      expect(wellFormed.status).toBe(404)
      expect(await counterOf(senderKey)).toBe(1)
    })

    it('answers 404 challenge_not_found for a second sender id after the first is limited', async () => {
      pinToWindowStart()
      const challenge = await createChallenge('tg-a')
      expect(await sendWrongCodes('hostA', challenge.code, SENDER, ATTEMPTS + 1)).toEqual([
        ...Array(ATTEMPTS).fill(404),
        429,
      ])

      const second = await confirm(
        'hostA',
        confirmBody(otherCode(challenge.code), target('tg-a', HOST_A), undefined, SENDER_2)
      )

      expect(second.status).toBe(404)
      expect(second.body).toEqual({ error: 'challenge_not_found' })
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER_2))).toBe(1)
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER))).toBe(ATTEMPTS + 1)
    })

    it('refuses the fourth attempt when the sender limit is three', async () => {
      pinToWindowStart()
      const limitedApp = senderLimitedRouteApp(3)
      const challenge = await createChallenge('tg-a')
      const statuses: number[] = []
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const res = await confirmThrough(
          limitedApp,
          'hostA',
          confirmBody(otherCode(challenge.code), target('tg-a', HOST_A))
        )
        statuses.push(res.status)
      }

      expect(statuses).toEqual([404, 404, 404, 429])
      expect(challengeReads()).toBe(3)
    })

    it('answers 404 challenge_not_found for the same sender id through a second Host token after it is limited', async () => {
      pinToWindowStart()
      const challenge = await createChallenge('tg-a')
      expect(await sendWrongCodes('hostA', challenge.code, SENDER, ATTEMPTS + 1)).toEqual([
        ...Array(ATTEMPTS).fill(404),
        429,
      ])

      const second = await confirm(
        'hostB',
        confirmBody(otherCode(challenge.code), target('tg-b', HOST_B))
      )

      expect(second.status).toBe(404)
      expect(second.body).toEqual({ error: 'challenge_not_found' })
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_B, SENDER))).toBe(1)
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER))).toBe(ATTEMPTS + 1)
    })

    it('answers 503 rate_limit_unavailable without reading a challenge when the limiter cannot count', async () => {
      const challenge = await createChallenge('tg-a')
      const rowBefore = await challengeState(challenge.id)
      expect(await sendWrongCodes('hostA', challenge.code, SENDER, 1)).toEqual([404])
      // Witness: an admitted request reads the challenges.
      expect(challengeReads()).toBeGreaterThan(0)
      const readsBefore = challengeReads()
      const channelReadsBefore = channelReads('tg-a')

      failLimiterStatements = true
      const unavailable = await confirm(
        'hostA',
        confirmBody(challenge.code, target('tg-a', HOST_A))
      )
      failLimiterStatements = false

      expect(unavailable.status).toBe(503)
      expect(unavailable.body).toMatchObject({ error: 'rate_limit_unavailable' })
      expect(challengeReads()).toBe(readsBefore)
      expect(channelReads('tg-a')).toBe(channelReadsBefore)
      expect(await challengeState(challenge.id)).toEqual(rowBefore)

      await expectHostAConfirms(challenge.code)
    })

    it('answers 400 without counting a sender when the code or sender identity is malformed', async () => {
      pinToWindowStart()
      const challenge = await createChallenge('tg-a')
      const statuses: Array<{ status: number; body: Record<string, unknown> }> = []
      for (let attempt = 0; attempt < ATTEMPTS + 1; attempt += 1) {
        statuses.push(await confirm('hostA', confirmBody('abc', target('tg-a', HOST_A))))
      }
      for (let attempt = 0; attempt < ATTEMPTS + 1; attempt += 1) {
        statuses.push(
          await confirm('hostA', {
            ...confirmBody(otherCode(challenge.code), target('tg-a', HOST_A)),
            providerChannelType: 'channel',
          })
        )
      }

      expect(statuses.map(answer => answer.status)).toEqual(Array(2 * (ATTEMPTS + 1)).fill(400))
      expect(statuses[0]!.body).toEqual({ error: 'invalid_code' })
      expect(statuses[ATTEMPTS + 1]!.body).toEqual({ error: 'invalid_provider_identity' })
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER))).toBeNull()

      // Witness: a well-formed request is admitted and counted.
      expect(await sendWrongCodes('hostA', challenge.code, SENDER, 1)).toEqual([404])
      expect(await counterOf(telegramCodeConfirmSenderKey(HOST_A, SENDER))).toBe(1)
    })
  })
})
