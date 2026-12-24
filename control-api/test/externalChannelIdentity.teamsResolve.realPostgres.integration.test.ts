import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import type { Logger } from '../src/observability/logger.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type TeamsBotConnectorFake,
  type TeamsGatewayFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  identityLogger: null as Logger | null,
  lookupLogger: null as Logger | null,
  // Spy on the transactions the product code opens; it always delegates to the
  // real withTransaction on the test pool.
  withTransactionSpy: null as { mock: { calls: unknown[] }; mockClear(): void } | null,
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'external-channel-identity') {
      testState.identityLogger = child as unknown as Logger
    }
    if (bindings.module === 'teams-member-lookup') {
      testState.lookupLogger = child as unknown as Logger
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
  const withTransaction = vi.fn(<T>(work: (db: DbClient) => Promise<T>) =>
    actual.withTransaction(work, testPool as unknown as Pool)
  )
  testState.withTransactionSpy = withTransaction
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction,
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const HOST = TEAMS_FIXTURE.hostRef
const OTHER_HOST = TEAMS_FIXTURE.otherHostRef
const TENANT = TEAMS_FIXTURE.tenantId
const OTHER_TENANT = TEAMS_FIXTURE.otherTenantId
const OBJECT_ID = TEAMS_FIXTURE.objectUserId
const SENDER_ID = TEAMS_FIXTURE.senderId
const CONV = TEAMS_FIXTURE.conversationId
const F_T = TEAMS_FIXTURE.teamsChannelName
const F_S = TEAMS_FIXTURE.slackChannelName

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function controlToken(hostRefs: string[] = [HOST]): string {
  return issueMcpHostControlJwt('sandbox-recipes', 'teams-resolve-fixture', hostRefs, {
    scopes: ['workflow:approval:resolve'],
  }).token
}

type RouteAnswer = { status: number; body: unknown }

describeRealPostgres('Teams sender resolve (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let botFake: TeamsBotConnectorFake
  let app: express.Express

  function routeApp(): express.Express {
    const instance = express()
    instance.use(express.json())
    instance.use(
      createUserApprovalRequestsRoutes(
        gatewayFake.gateway,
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
    instance.use(
      (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({
          error: 'internal_error',
          detail: err instanceof Error ? err.message : String(err),
        })
      }
    )
    return instance
  }

  async function resolveThroughRoute(
    body: Record<string, unknown>,
    hostRefs: string[] = [HOST]
  ): Promise<RouteAnswer> {
    const response = await request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${controlToken(hostRefs)}`)
      .send(body)
    return { status: response.status, body: response.body as unknown }
  }

  function setTeamsChannel(
    options: Parameters<typeof teamsFixtureChannel>[0] = {}
  ): ReturnType<typeof teamsFixtureChannel> {
    const channel = teamsFixtureChannel(options)
    gatewayFake.setChannel(channel)
    return channel
  }

  function setSlackChannel(
    options: Parameters<typeof slackFixtureChannel>[0] = {}
  ): ReturnType<typeof slackFixtureChannel> {
    const channel = slackFixtureChannel(options)
    gatewayFake.setChannel(channel)
    return channel
  }

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'teams fixture user')`, [
      id,
      email,
    ])
    return id
  }

  async function grantHost(userId: string, agentName = HOST): Promise<void> {
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      agentName,
    ])
  }

  async function grantAccess(
    userId: string,
    channelName: string,
    via: 'user' | 'team' = 'user',
    hostRef = HOST
  ): Promise<string | null> {
    await grantHost(userId, hostRef)
    if (via === 'user') {
      const channel = gatewayFake.getChannel(TEAMS_FIXTURE.namespace, channelName)
      const currentUsers = Array.isArray(
        (channel?.spec as { access?: { users?: unknown } } | undefined)?.access?.users
      )
        ? (((channel!.spec as { access: { users?: string[] } }).access.users as string[]) ?? [])
        : []
      const channelOptions =
        channelName === F_S
          ? { name: channelName, hostRef, accessUsers: [...currentUsers, userId] }
          : { name: channelName, hostRef, accessUsers: [...currentUsers, userId] }
      if (channelName === F_S) setSlackChannel(channelOptions)
      else setTeamsChannel(channelOptions)
      return null
    }
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name) VALUES ($1) RETURNING id`,
      [`teams-fixture-${randomUUID()}`]
    )
    const teamId = team.rows[0]!.id
    await pool.query(
      `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
      [teamId, userId]
    )
    await pool.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
      teamId,
      hostRef,
    ])
    const channel = gatewayFake.getChannel(TEAMS_FIXTURE.namespace, channelName)
    const currentTeams = Array.isArray(
      (channel?.spec as { access?: { teams?: unknown } } | undefined)?.access?.teams
    )
      ? (((channel!.spec as { access: { teams?: string[] } }).access.teams as string[]) ?? [])
      : []
    if (channelName === F_S) {
      setSlackChannel({
        name: channelName,
        hostRef,
        accessTeams: [...currentTeams, teamId],
      })
    } else {
      setTeamsChannel({
        name: channelName,
        hostRef,
        accessTeams: [...currentTeams, teamId],
      })
    }
    return teamId
  }

  // An email link checked now: a resolve asks the provider nothing about it.
  async function insertTeamsIdentity(params: {
    userId: string
    workspace?: string
    objectId?: string
    origin?: 'email' | 'code'
    disabledReason?: 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation' | null
  }): Promise<string> {
    const disabled = params.disabledReason ?? null
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at,
          disabled_at, disabled_reason)
       VALUES ($1, 'teams', $2, $3, $4::text, CASE WHEN $4::text = 'email' THEN now() END,
               CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, $5)
       RETURNING id`,
      [
        params.userId,
        params.workspace ?? TENANT,
        (params.objectId ?? OBJECT_ID).toLowerCase(),
        params.origin ?? 'code',
        disabled,
      ]
    )
    return rows[0]!.id
  }

  async function insertTeamsAccount(params: {
    userId: string
    senderId?: string
    workspace?: string
    channelId?: string
    ref?: string
    objectId?: string | null
    projected?: boolean
    disabled?: boolean
  }): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, projected, disabled_at)
       VALUES ($1, 'teams', $2, $3, $4, $5, $6, now(), $7,
               CASE WHEN $8::boolean THEN now() ELSE NULL END)
       RETURNING id`,
      [
        params.userId,
        params.senderId ?? SENDER_ID,
        params.objectId === undefined
          ? OBJECT_ID.toLowerCase()
          : params.objectId === null
            ? null
            : params.objectId.toLowerCase(),
        params.workspace ?? TENANT,
        params.channelId ?? CONV,
        params.ref ?? TEAMS_FIXTURE.teamsRef,
        params.projected ?? false,
        params.disabled ?? false,
      ]
    )
    return rows[0]!.id
  }

  async function insertRemembered(params: {
    ref?: string
    objectId?: string
    outcome: 'provider_only' | 'no_user_match' | 'match_denied'
    matchedUserId?: string | null
    lookedUpAt?: string
    attemptCount?: number
  }): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders
         (communication_channel_ref, medium, provider_scope_id, provider_account_id,
          attempt_count, first_seen_at, last_seen_at, looked_up_at, outcome, matched_user_id)
       VALUES ($1, 'teams', $2, $3, $4, now(), now(), COALESCE($5::timestamptz, now()), $6, $7)`,
      [
        params.ref ?? TEAMS_FIXTURE.teamsRef,
        TENANT,
        (params.objectId ?? OBJECT_ID).toLowerCase(),
        params.attemptCount ?? 1,
        params.lookedUpAt ?? null,
        params.outcome,
        params.matchedUserId ?? null,
      ]
    )
  }

  /** Moves the end of every lookup pause into the past, as time does. */
  async function endLookupPause() {
    const { rowCount } = await pool.query(
      `UPDATE external_channel_lookup_pauses SET paused_until = now() - interval '1 second'`
    )
    expect(rowCount).toBe(1)
  }

  async function identities() {
    const { rows } = await pool.query(
      `SELECT id, user_id, medium, provider_scope_id, provider_account_id, origin,
              disabled_reason, disabled_at IS NULL AS active
         FROM external_channel_identities ORDER BY created_at, id`
    )
    return rows
  }

  async function accounts() {
    const { rows } = await pool.query(
      `SELECT id, user_id, medium, provider_user_id, provider_directory_user_id,
              provider_workspace_id, provider_channel_id, communication_channel_ref,
              projected, disabled_at::text AS disabled_at
         FROM workflow_approval_medium_accounts ORDER BY created_at, id`
    )
    return rows
  }

  async function remembered() {
    const { rows } = await pool.query(
      `SELECT communication_channel_ref, medium, provider_scope_id, provider_account_id,
              attempt_count, outcome, matched_user_id, looked_up_at
         FROM external_channel_unmatched_senders ORDER BY communication_channel_ref`
    )
    return rows as Array<{
      communication_channel_ref: string
      medium: string
      provider_scope_id: string
      provider_account_id: string
      attempt_count: number
      outcome: string | null
      matched_user_id: string | null
      looked_up_at: Date
    }>
  }

  function captureLogs() {
    const loggers = [testState.identityLogger, testState.lookupLogger].filter(
      (logger): logger is Logger => logger !== null
    )
    if (loggers.length !== 2) throw new Error('the identity and lookup loggers were not created')
    const lines: Array<{ level: string; fields: Record<string, unknown>; message: string }> = []
    const spies = loggers.flatMap(logger =>
      (['debug', 'info', 'warn', 'error'] as const).map(level =>
        vi.spyOn(logger, level).mockImplementation(((fields: unknown, message: unknown) => {
          lines.push({
            level,
            fields:
              fields && typeof fields === 'object'
                ? (fields as Record<string, unknown>)
                : { value: fields },
            message: String(message),
          })
        }) as never)
      )
    )
    return {
      lines,
      restore() {
        for (const spy of spies) spy.mockRestore()
      },
    }
  }

  function memberAnswer(overrides: Record<string, unknown> = {}) {
    return {
      kind: 'json' as const,
      status: 200,
      body: {
        aadObjectId: OBJECT_ID,
        tenantId: TENANT,
        userPrincipalName: 'sender-fixture@example.test',
        email: 'sender-fixture@example.test',
        userRole: 'user',
        ...overrides,
      },
    }
  }

  function resolveBodyFor(
    overrides: {
      senderId?: string
      directoryUserId?: string | null
      tenantId?: string
      serviceUrl?: string | null
      text?: string
      channelName?: string
      hostRef?: string
    } = {}
  ): Record<string, unknown> {
    const identity = teamsReaderMessageIdentity({
      senderId: overrides.senderId ?? SENDER_ID,
      directoryUserId:
        overrides.directoryUserId === undefined ? OBJECT_ID : overrides.directoryUserId,
      tenantId: overrides.tenantId ?? TENANT,
      serviceUrl:
        overrides.serviceUrl === undefined ? TEAMS_FIXTURE.serviceUrl : overrides.serviceUrl,
      text: overrides.text,
    })
    return teamsResolveBody({
      identity,
      channelName: overrides.channelName ?? F_T,
      hostRef: overrides.hostRef ?? HOST,
    })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciteams_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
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

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges,
                user_notification_preferences, notification_deliveries, user_agents,
                team_agents, team_members, teams, rate_limit_buckets, users CASCADE`
    )
    gatewayFake = createTeamsGatewayFake()
    botFake = createTeamsBotConnectorFake()
    setTeamsChannel()
    setSlackChannel()
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.teamsSecretName,
      teamsFixtureSecretData()
    )
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.slackSecretName,
      slackFixtureSecretData(`xoxb-fixture-${randomUUID()}`)
    )
    app = routeApp()
  })

  describe('accepted paths', () => {
    it('an account row of the conversation for the object id and ref resolves the row user after one access check', async () => {
      const user = await insertUser('r27@example.test')
      await grantAccess(user, F_T)
      await insertTeamsAccount({ userId: user })
      const readsBefore = gatewayFake.resourceReads(F_T)

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(gatewayFake.resourceReads(F_T)).toBe(readsBefore + 1)
      expect(botFake.calls.member).toHaveLength(0)
      expect(botFake.calls.token).toHaveLength(0)
      expect(await identities()).toEqual([])
      expect(await accounts()).toHaveLength(1)

      // Twin on F-S (Slack-only): the Teams projection is null, so the same
      // row is refused by the access member.
      const slackOnly = await insertUser('r27-slack@example.test')
      await grantAccess(slackOnly, F_S)
      await insertTeamsAccount({ userId: slackOnly, ref: TEAMS_FIXTURE.slackRef })
      const refused = await resolveThroughRoute(resolveBodyFor({ channelName: F_S }))
      expect(refused).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
    })

    it('an account row of the conversation for another ref projects a row for the receiving channel with sender id and object id', async () => {
      const user = await insertUser('r28@example.test')
      await grantAccess(user, F_T)
      const otherRef = TEAMS_FIXTURE.otherTeamsRef
      await insertTeamsIdentity({ userId: user })
      await insertTeamsAccount({ userId: user, ref: otherRef })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(0)
      const rows = await accounts()
      expect(rows).toHaveLength(2)
      const projected = rows.find(row => row.communication_channel_ref === TEAMS_FIXTURE.teamsRef)
      expect(projected).toMatchObject({
        user_id: user,
        medium: 'teams',
        provider_user_id: SENDER_ID,
        provider_directory_user_id: OBJECT_ID.toLowerCase(),
        provider_workspace_id: TENANT,
        provider_channel_id: CONV,
        projected: true,
        disabled_at: null,
      })
    })

    it("an active row with no object id is not matched at step 1; the sender continues to the active identity and that user gets the conversation's keyed row", async () => {
      const legacy = await insertUser('r29-legacy@example.test')
      const linked = await insertUser('r29-linked@example.test')
      await grantAccess(linked, F_T)
      await insertTeamsIdentity({ userId: linked })
      const legacyRow = await insertTeamsAccount({ userId: legacy, objectId: null })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: linked } })
      expect(botFake.calls.member).toHaveLength(0)
      expect(botFake.calls.token).toHaveLength(0)
      expect(await identities()).toEqual([
        expect.objectContaining({ user_id: linked, active: true }),
      ])
      const rows = await accounts()
      expect(rows.find(row => row.id === legacyRow)).toMatchObject({
        user_id: legacy,
        provider_directory_user_id: null,
        disabled_at: expect.any(String),
      })
      expect(rows.filter(row => row.disabled_at === null)).toEqual([
        expect.objectContaining({
          user_id: linked,
          provider_user_id: SENDER_ID,
          provider_directory_user_id: OBJECT_ID.toLowerCase(),
          provider_channel_id: CONV,
          communication_channel_ref: TEAMS_FIXTURE.teamsRef,
          projected: true,
        }),
      ])
    })

    it('an active identity without a row projects the row with sender id and object id', async () => {
      const user = await insertUser('r30@example.test')
      await grantAccess(user, F_T)
      await insertTeamsIdentity({ userId: user })

      const readsBefore = gatewayFake.resourceReads(F_T)
      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(0)
      expect(gatewayFake.resourceReads(F_T)).toBe(readsBefore + 1)
      expect(await identities()).toHaveLength(1)
      expect(await accounts()).toEqual([
        expect.objectContaining({
          user_id: user,
          medium: 'teams',
          provider_user_id: SENDER_ID,
          provider_directory_user_id: OBJECT_ID.toLowerCase(),
          provider_workspace_id: TENANT,
          provider_channel_id: CONV,
          communication_channel_ref: TEAMS_FIXTURE.teamsRef,
          projected: true,
          disabled_at: null,
        }),
      ])
    })

    it('a linked person resolves by identity without a lookup even when the address is absent or unsupported', async () => {
      const user = await insertUser('r43@example.test')
      await grantAccess(user, F_T)
      await insertTeamsIdentity({ userId: user })

      const absent = await resolveThroughRoute(resolveBodyFor({ serviceUrl: null }))
      expect(absent).toEqual({ status: 200, body: { userId: user } })
      const unsupported = await resolveThroughRoute(
        resolveBodyFor({ serviceUrl: 'https://example.test/not-teams/' })
      )
      expect(unsupported).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(0)
      expect(botFake.calls.token).toHaveLength(0)
      expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
    })

    it('an email lookup with one accessible user writes an email identity and one projected row with both ids and logs the link', async () => {
      const user = await insertUser('r50@example.test')
      await grantAccess(user, F_T)
      botFake.setMemberAnswer(memberAnswer({ email: 'r50@example.test' }))
      const capture = captureLogs()
      try {
        const answer = await resolveThroughRoute(resolveBodyFor())

        expect(answer).toEqual({ status: 200, body: { userId: user } })
        expect(botFake.calls.member).toHaveLength(1)
        expect(botFake.calls.token).toHaveLength(1)
        expect(botFake.calls.memberInfos[0]).toMatchObject({
          conversationId: CONV,
          askedObjectId: OBJECT_ID,
        })
        expect(await identities()).toEqual([
          expect.objectContaining({
            user_id: user,
            medium: 'teams',
            provider_scope_id: TENANT,
            provider_account_id: OBJECT_ID.toLowerCase(),
            origin: 'email',
            active: true,
          }),
        ])
        expect(await accounts()).toEqual([
          expect.objectContaining({
            user_id: user,
            medium: 'teams',
            provider_user_id: SENDER_ID,
            provider_directory_user_id: OBJECT_ID.toLowerCase(),
            provider_channel_id: CONV,
            communication_channel_ref: TEAMS_FIXTURE.teamsRef,
            projected: true,
          }),
        ])
        expect(gatewayFake.getChannel(TEAMS_FIXTURE.namespace, F_T)?.spec).not.toHaveProperty(
          'teams'
        )
        expect(
          capture.lines.some(
            line =>
              line.message === 'teams email link created' &&
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef
          )
        ).toBe(true)
        expect(JSON.stringify(capture.lines)).not.toContain('r50@example.test')
      } finally {
        capture.restore()
      }
    })

    it('mixed-case object ids share one lower-case identity key and one projected row', async () => {
      const user = await insertUser('canonical@example.test')
      await grantAccess(user, F_T)
      const mixedCase = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D'
      botFake.setMemberAnswer(
        memberAnswer({
          aadObjectId: mixedCase,
          email: 'canonical@example.test',
        })
      )

      const first = await resolveThroughRoute(resolveBodyFor({ directoryUserId: mixedCase }))
      expect(first).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(await identities()).toEqual([
        expect.objectContaining({
          provider_account_id: mixedCase.toLowerCase(),
          origin: 'email',
        }),
      ])
      expect(await accounts()).toEqual([
        expect.objectContaining({
          provider_directory_user_id: mixedCase.toLowerCase(),
          provider_user_id: SENDER_ID,
          projected: true,
        }),
      ])

      const second = await resolveThroughRoute(
        resolveBodyFor({ directoryUserId: mixedCase.toLowerCase() })
      )
      expect(second).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(await identities()).toHaveLength(1)
      expect(await accounts()).toHaveLength(1)
    })

    it('two bots of one person in one conversation keep one identity by object id and one row per sender id and ref', async () => {
      const user = await insertUser('r56@example.test')
      await grantAccess(user, F_T)
      botFake.setMemberAnswer(memberAnswer({ email: 'r56@example.test' }))

      const first = await resolveThroughRoute(resolveBodyFor({ senderId: SENDER_ID }))
      expect(first).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)

      const second = await resolveThroughRoute(
        resolveBodyFor({ senderId: TEAMS_FIXTURE.otherSenderId })
      )
      expect(second).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(await identities()).toHaveLength(1)
      const rows = await accounts()
      expect(rows).toHaveLength(2)
      expect(
        rows.map(row => [row.provider_user_id, row.provider_directory_user_id]).sort()
      ).toEqual(
        [
          [SENDER_ID, OBJECT_ID.toLowerCase()],
          [TEAMS_FIXTURE.otherSenderId, OBJECT_ID.toLowerCase()],
        ].sort()
      )
    })

    it('two attachment uploads then the message make three resolves, one member lookup, one identity and one projected row', async () => {
      const user = await insertUser('r128@example.test')
      await grantAccess(user, F_T)
      botFake.setMemberAnswer(memberAnswer({ email: 'r128@example.test' }))

      const first = await resolveThroughRoute(resolveBodyFor())
      const second = await resolveThroughRoute(resolveBodyFor())
      const message = await resolveThroughRoute(resolveBodyFor())
      expect([first, second, message]).toEqual([
        { status: 200, body: { userId: user } },
        { status: 200, body: { userId: user } },
        { status: 200, body: { userId: user } },
      ])
      expect(botFake.calls.member).toHaveLength(1)
      expect(botFake.calls.token).toHaveLength(1)
      expect(await identities()).toHaveLength(1)
      expect(await accounts()).toHaveLength(1)
      // One access read per resolve: the email link resolve reads host owner,
      // lookup channel and access channel; the row resolves read access once.
      expect(gatewayFake.resourceReads(F_T)).toBe(5)
    })

    it('accepts a member answer whose aadObjectId differs from the asked object id only in letter case', async () => {
      const user = await insertUser('case-control@example.test')
      await grantAccess(user, F_T)
      botFake.setMemberAnswer(
        memberAnswer({ aadObjectId: OBJECT_ID.toUpperCase(), email: 'case-control@example.test' })
      )

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(await identities()).toEqual([
        expect.objectContaining({ provider_account_id: OBJECT_ID, origin: 'email' }),
      ])
    })

    it('access through one team grant and channel team access resolves the row user', async () => {
      const user = await insertUser('team-access@example.test')
      await grantAccess(user, F_T, 'team')
      await insertTeamsAccount({ userId: user })
      botFake.setMemberAnswer({ kind: 'json', status: 500, body: {} })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(0)
    })

    it('accepts the annotation appName variant of F-T', async () => {
      const user = await insertUser('annotation@example.test')
      await grantHost(user, HOST)
      setTeamsChannel({
        annotationAppName: TEAMS_FIXTURE.appName,
        omitAppName: true,
        accessUsers: [user],
      })
      await insertTeamsAccount({ userId: user })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
    })
  })

  describe('rows the previous image wrote without a directory id', () => {
    // A legacy row is what the previous image's Teams code confirm writes after
    // migration 0170 (during the rollout or after a rollback):
    // `INSERT INTO workflow_approval_medium_accounts (user_id, medium,
    // provider_user_id, provider_workspace_id, provider_channel_id,
    // communication_channel_ref, verified_at, projected) VALUES (..., NOW(), false)`
    // (control-api/src/services/workflowApprovalMediumLinkSessionService.ts:363-386@af2595792f).
    // `insertTeamsAccount({ objectId: null })` writes the same columns, with no
    // directory id, `projected = false` and no `disabled_at`.

    async function insertPreference(userId: string, accountId: string): Promise<void> {
      await pool.query(
        `INSERT INTO user_notification_preferences
           (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
         VALUES ($1, 'teams', $2, true)`,
        [userId, accountId]
      )
    }

    async function preferredAccountOf(userId: string): Promise<string | null> {
      const { rows } = await pool.query<{ preferred_account_id: string | null }>(
        `SELECT preferred_account_id FROM user_notification_preferences WHERE user_id = $1`,
        [userId]
      )
      expect(rows).toHaveLength(1)
      return rows[0]!.preferred_account_id
    }

    it('an active Teams row the previous image wrote without a directory id is disabled, and the sender is linked by email on the first message', async () => {
      const user = await insertUser('r55-same@example.test')
      await grantAccess(user, F_T)
      const legacyRow = await insertTeamsAccount({ userId: user, objectId: null })
      await insertPreference(user, legacyRow)
      botFake.setMemberAnswer(memberAnswer({ email: 'r55-same@example.test' }))

      const first = await resolveThroughRoute(resolveBodyFor())

      expect(first).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(botFake.calls.token).toHaveLength(1)
      expect(await identities()).toEqual([
        expect.objectContaining({
          user_id: user,
          provider_scope_id: TENANT,
          provider_account_id: OBJECT_ID.toLowerCase(),
          origin: 'email',
          active: true,
        }),
      ])
      const rows = await accounts()
      expect(rows.find(row => row.id === legacyRow)).toMatchObject({
        provider_directory_user_id: null,
        disabled_at: expect.any(String),
      })
      expect(rows.filter(row => row.disabled_at === null)).toEqual([
        expect.objectContaining({
          user_id: user,
          provider_user_id: SENDER_ID,
          provider_directory_user_id: OBJECT_ID.toLowerCase(),
          provider_channel_id: CONV,
          communication_channel_ref: TEAMS_FIXTURE.teamsRef,
          projected: true,
        }),
      ])
      expect(await preferredAccountOf(user)).toBeNull()

      // Liveness witness: the second message is served from the keyed row by
      // the account read at step 1, with no further token or member call.
      const second = await resolveThroughRoute(resolveBodyFor())
      expect(second).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(botFake.calls.token).toHaveLength(1)
    })

    it('a previous-image row of another user is disabled, and the email-matched user is linked', async () => {
      const previousUser = await insertUser('r55-previous@example.test')
      const matchedUser = await insertUser('r55-matched@example.test')
      // Only the email-matched user is granted access to the channel.
      await grantAccess(matchedUser, F_T)
      const legacyRow = await insertTeamsAccount({ userId: previousUser, objectId: null })
      await insertPreference(previousUser, legacyRow)
      botFake.setMemberAnswer(memberAnswer({ email: 'r55-matched@example.test' }))

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: matchedUser } })
      expect(botFake.calls.member).toHaveLength(1)
      const keyIdentities = (await identities()).filter(
        row =>
          row.medium === 'teams' &&
          row.provider_scope_id === TENANT &&
          row.provider_account_id === OBJECT_ID.toLowerCase() &&
          row.active === true
      )
      expect(keyIdentities).toEqual([
        expect.objectContaining({ user_id: matchedUser, origin: 'email' }),
      ])
      expect(keyIdentities.some(row => row.user_id === previousUser)).toBe(false)
      const rows = await accounts()
      expect(rows.find(row => row.id === legacyRow)).toMatchObject({
        user_id: previousUser,
        disabled_at: expect.any(String),
      })
      expect(rows.filter(row => row.disabled_at === null)).toEqual([
        expect.objectContaining({
          user_id: matchedUser,
          provider_directory_user_id: OBJECT_ID.toLowerCase(),
          communication_channel_ref: TEAMS_FIXTURE.teamsRef,
          projected: true,
        }),
      ])
      expect(await preferredAccountOf(previousUser)).toBeNull()
    })

    it("a sender whose key already has an identity gets the conversation's row with the directory id over a previous-image row", async () => {
      // The identity mirrors the email identity that linkIdentityAndAccountByEmail
      // writes (insertIdentity(..., 'email'), externalChannelIdentityService.ts:692,
      // :789-795). Sequence that produces this state: the person is email-linked
      // on the new image; after a rollback, the previous image's code confirm
      // writes a Teams row without a directory id in a conversation
      // (workflowApprovalMediumLinkSessionService.ts:363-386@af2595792f); the next
      // message on the new image resolves through the identity.
      const user = await insertUser('r55-identity@example.test')
      await grantAccess(user, F_T)
      await insertTeamsIdentity({ userId: user, origin: 'email' })
      const legacyRow = await insertTeamsAccount({ userId: user, objectId: null })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(0)
      expect(botFake.calls.token).toHaveLength(0)
      const rows = await accounts()
      expect(rows.find(row => row.id === legacyRow)).toMatchObject({
        provider_directory_user_id: null,
        disabled_at: expect.any(String),
      })
      expect(rows.filter(row => row.disabled_at === null)).toEqual([
        expect.objectContaining({
          user_id: user,
          provider_user_id: SENDER_ID,
          provider_directory_user_id: OBJECT_ID.toLowerCase(),
          provider_channel_id: CONV,
          communication_channel_ref: TEAMS_FIXTURE.teamsRef,
          projected: true,
        }),
      ])
    })

    it("a resolve that step 1 answered from another channel's row never disables the receiving channel's keyed row", async () => {
      const user = await insertUser('r55-two-refs@example.test')
      await grantAccess(user, F_T)
      setTeamsChannel({ name: TEAMS_FIXTURE.otherTeamsChannelName, accessUsers: [user] })
      await insertTeamsIdentity({ userId: user, origin: 'email' })
      const rowA = await insertTeamsAccount({ userId: user, ref: TEAMS_FIXTURE.teamsRef })
      const rowB = await insertTeamsAccount({ userId: user, ref: TEAMS_FIXTURE.otherTeamsRef })
      testState.withTransactionSpy!.mockClear()

      const answerA = await resolveThroughRoute(resolveBodyFor())
      const answerB = await resolveThroughRoute(
        resolveBodyFor({ channelName: TEAMS_FIXTURE.otherTeamsChannelName })
      )

      expect(answerA).toEqual({ status: 200, body: { userId: user } })
      expect(answerB).toEqual({ status: 200, body: { userId: user } })
      // Liveness witness: exactly one of the two resolves reached the
      // projection (step 1 answered it from the other ref's row); the other
      // returned at step 1 without a transaction.
      expect(testState.withTransactionSpy!.mock.calls).toHaveLength(1)
      expect(botFake.calls.member).toHaveLength(0)
      expect(botFake.calls.token).toHaveLength(0)
      const active = (await accounts()).filter(row => row.disabled_at === null)
      expect(active).toHaveLength(2)
      expect(active.map(row => row.id).sort()).toEqual([rowA, rowB].sort())
      for (const row of active) {
        expect(row).toMatchObject({
          user_id: user,
          provider_directory_user_id: OBJECT_ID.toLowerCase(),
          projected: false,
          disabled_at: null,
        })
      }
    })

    it.each([
      {
        title: 'another conversation',
        other: { channelId: '19:conversation-other-fixture@thread.tacv2' },
      },
      {
        title: 'this conversation under another channel ref',
        other: { ref: TEAMS_FIXTURE.otherTeamsRef },
      },
    ])(
      'a previous-image row of the same sender in $title is left active with its preference',
      async ({ other }) => {
        const user = await insertUser('r55-d03@example.test')
        await grantAccess(user, F_T)
        await insertTeamsIdentity({ userId: user, origin: 'email' })
        const sameKey = await insertTeamsAccount({ userId: user, objectId: null })
        const otherRow = await insertTeamsAccount({ userId: user, objectId: null, ...other })
        await insertPreference(user, otherRow)

        const answer = await resolveThroughRoute(resolveBodyFor())

        expect(answer).toEqual({ status: 200, body: { userId: user } })
        const rows = await accounts()
        // Liveness witness: the disable ran and matched the row of this key.
        expect(rows.find(row => row.id === sameKey)).toMatchObject({
          provider_directory_user_id: null,
          disabled_at: expect.any(String),
        })
        expect(rows.find(row => row.id === otherRow)).toMatchObject({
          provider_directory_user_id: null,
          disabled_at: null,
        })
        expect(await preferredAccountOf(user)).toBe(otherRow)
        expect(
          rows.filter(
            row =>
              row.disabled_at === null &&
              row.provider_channel_id === CONV &&
              row.communication_channel_ref === TEAMS_FIXTURE.teamsRef
          )
        ).toEqual([
          expect.objectContaining({
            user_id: user,
            provider_directory_user_id: OBJECT_ID.toLowerCase(),
            projected: true,
          }),
        ])
      }
    )
  })

  describe('refusals', () => {
    it('a Teams message without tenant is refused by the route; without object id it answers 404, logs the channel ref and reads no channel, Secret or member', async () => {
      const routeUser = await insertUser('r26-route@example.test')
      void routeUser
      const missingTenant = await resolveThroughRoute({
        providerIdentity: {
          medium: 'teams',
          providerUserId: SENDER_ID,
          providerDirectoryUserId: OBJECT_ID,
          providerChannelId: CONV,
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: TEAMS_FIXTURE.namespace,
            communicationChannelName: F_T,
          },
        },
      })
      expect(missingTenant).toEqual({
        status: 400,
        body: { error: 'teams tenant identity is required' },
      })

      await insertTeamsAccount({ userId: routeUser, objectId: null })
      gatewayFake.resetCounts()
      const capture = captureLogs()
      try {
        const body = resolveBodyFor({ directoryUserId: null })
        const answer = await resolveThroughRoute(body)
        expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
        expect(gatewayFake.resourceReads(F_T)).toBe(0)
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
        expect(botFake.calls.token).toHaveLength(0)
        expect(botFake.calls.member).toHaveLength(0)
        expect(await identities()).toEqual([])
        expect(await remembered()).toEqual([])
        expect(
          capture.lines.some(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
              line.fields.outcome === 'identity_key_missing'
          )
        ).toBe(true)
      } finally {
        capture.restore()
      }
    })

    it('a message tenant that differs from the channel tenant answers 404 without a Secret read, token or member call', async () => {
      const capture = captureLogs()
      try {
        const answer = await resolveThroughRoute(resolveBodyFor({ tenantId: OTHER_TENANT }))

        expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
        expect(botFake.calls.token).toHaveLength(0)
        expect(botFake.calls.member).toHaveLength(0)
        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])
        expect(await remembered()).toEqual([])
        expect(
          capture.lines.some(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
              line.fields.outcome === 'refused_unremembered'
          )
        ).toBe(true)
      } finally {
        capture.restore()
      }
    })

    it.each([
      ['absent', null],
      ['empty', ''],
      ['other host', 'https://example.test/teams/'],
      ['http scheme', 'https://smba.trafficmanager.net.evil.test/'],
    ])(
      'a message with %s address answers 404 without a token request, member call or stored row',
      async (_label, serviceUrl) => {
        const capture = captureLogs()
        try {
          const answer = await resolveThroughRoute(resolveBodyFor({ serviceUrl }))

          expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
          expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
          expect(botFake.calls.token).toHaveLength(0)
          expect(botFake.calls.member).toHaveLength(0)
          expect(await identities()).toEqual([])
          expect(await accounts()).toEqual([])
          expect(await remembered()).toEqual([])
          expect(
            capture.lines.some(
              line =>
                line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
                line.fields.outcome === 'refused_unremembered'
            )
          ).toBe(true)
        } finally {
          capture.restore()
        }
      }
    )

    it('a channel without a Teams projection, a missing Secret and a Secret holding only the Slack token fail the lookup with 502 and store nothing', async () => {
      const trap = await insertUser('r44@example.test')
      await grantAccess(trap, F_T)
      const capture = captureLogs()
      try {
        // Channel without appId: projection is null, no Secret read.
        setTeamsChannel({ omitAppId: true, accessUsers: [trap] })
        const noProjection = await resolveThroughRoute(resolveBodyFor())
        expect(noProjection).toEqual({ status: 502, body: { error: 'email_lookup_failed' } })
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
        expect(botFake.calls.token).toHaveLength(0)

        // The failure paused the channel: with the projection back, the answer
        // is the same and the Secret is not read.
        setTeamsChannel({ accessUsers: [trap] })
        expect(await resolveThroughRoute(resolveBodyFor())).toEqual({
          status: 502,
          body: { error: 'email_lookup_failed' },
        })
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)

        // Secret holds only the Slack bot token.
        await endLookupPause()
        gatewayFake.setSecret(
          TEAMS_FIXTURE.namespace,
          TEAMS_FIXTURE.teamsSecretName,
          slackFixtureSecretData(`xoxb-fixture-${randomUUID()}`)
        )
        const slackSecret = await resolveThroughRoute(resolveBodyFor())
        expect(slackSecret).toEqual({ status: 502, body: { error: 'email_lookup_failed' } })
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(1)
        expect(botFake.calls.token).toHaveLength(0)
        expect(botFake.calls.member).toHaveLength(0)

        // Secret missing entirely.
        await endLookupPause()
        gatewayFake.setSecret(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.teamsSecretName, null)
        const missingSecret = await resolveThroughRoute(resolveBodyFor())
        expect(missingSecret).toEqual({ status: 502, body: { error: 'email_lookup_failed' } })
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(2)
        expect(botFake.calls.token).toHaveLength(0)

        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])
        expect(
          capture.lines.filter(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
              line.fields.outcome === 'failed'
          ).length
        ).toBeGreaterThanOrEqual(3)
      } finally {
        capture.restore()
      }
    })

    it.each([
      [
        'token refused',
        { token: { kind: 'json', status: 400, body: { error: 'invalid_client' } } },
      ],
      [
        '429',
        {
          member: {
            kind: 'json',
            status: 429,
            body: { error: { code: 'TooManyRequests', message: 'fixture message' } },
          },
        },
      ],
      ['5xx', { member: { kind: 'json', status: 503, body: {} } }],
      ['body not JSON', { member: { kind: 'text', status: 200, body: '<html>proxy</html>' } }],
      ['network error', { member: { kind: 'networkError', error: new Error('socket hang up') } }],
      [
        'bot not in conversation',
        {
          member: {
            kind: 'json',
            status: 403,
            body: { error: { code: 'BotNotInConversationRoster', message: 'fixture message' } },
          },
        },
      ],
    ] as const)(
      '%s answers 502 email_lookup_failed and stores nothing',
      async (_label, scripted) => {
        if ('token' in scripted) botFake.setTokenAnswer(scripted.token as never)
        if ('member' in scripted) botFake.setMemberAnswer(scripted.member as never)
        const capture = captureLogs()
        try {
          const answer = await resolveThroughRoute(resolveBodyFor())

          expect(answer).toEqual({ status: 502, body: { error: 'email_lookup_failed' } })
          expect(await identities()).toEqual([])
          expect(await accounts()).toEqual([])
          expect(await remembered()).toEqual([])
          expect(
            capture.lines.some(
              line =>
                line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
                line.fields.outcome === 'failed'
            )
          ).toBe(true)
          expect(JSON.stringify(capture.lines)).not.toContain('sentinel')
        } finally {
          capture.restore()
        }
      }
    )

    it('404 MemberNotFoundInConversation answers 404 medium_account_not_found and stores nothing', async () => {
      botFake.setMemberAnswer({
        kind: 'json',
        status: 404,
        // The documented Bot Connector ErrorResponse shape (see
        // services.teamsMemberLookup.test.ts for the reference page).
        body: { error: { code: 'MemberNotFoundInConversation', message: 'fixture message' } },
      })

      const capture = captureLogs()
      try {
        const answer = await resolveThroughRoute(resolveBodyFor())

        expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
        expect(botFake.calls.member).toHaveLength(1)
        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])
        expect(await remembered()).toEqual([])
        expect(
          capture.lines.some(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
              line.fields.outcome === 'refused_unremembered'
          )
        ).toBe(true)
      } finally {
        capture.restore()
      }
    })

    it.each([
      ['userRole absent', { userRole: undefined }],
      ['userRole not user', { userRole: 'guest' }],
      ['#EXT# sign-in name', { userPrincipalName: 'guesta_b#EXT#@example.test' }],
      ['answer tenant differs', { tenantId: OTHER_TENANT }],
      ['answer object id differs', { aadObjectId: TEAMS_FIXTURE.otherObjectUserId }],
      ['answer object id absent', { aadObjectId: undefined }],
      ['email empty', { email: '' }],
    ])(
      '%s answers 404 and remembers provider_only with no email stored',
      async (_label, override) => {
        botFake.setMemberAnswer(memberAnswer(override))
        const capture = captureLogs()
        try {
          const answer = await resolveThroughRoute(resolveBodyFor())

          expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
          expect(botFake.calls.member).toHaveLength(1)
          expect(botFake.calls.token).toHaveLength(1)
          const rows = await remembered()
          expect(rows).toEqual([
            expect.objectContaining({
              medium: 'teams',
              provider_scope_id: TENANT,
              provider_account_id: OBJECT_ID,
              attempt_count: 1,
              outcome: 'provider_only',
              matched_user_id: null,
            }),
          ])
          expect(JSON.stringify(rows)).not.toContain('sentinel')
          expect(
            capture.lines.some(
              line =>
                line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
                line.fields.outcome === 'refused_remembered'
            )
          ).toBe(true)
          expect(JSON.stringify(capture.lines)).not.toContain('sender-fixture@example.test')
          expect(await identities()).toEqual([])
          expect(await accounts()).toEqual([])
        } finally {
          capture.restore()
        }
      }
    )

    it('an email that matches no active user or two active users answers 404 and remembers no_user_match', async () => {
      const first = await insertUser('two@example.test')
      const second = await insertUser('TWO@example.test')
      void first
      void second
      botFake.setMemberAnswer(memberAnswer({ email: 'two@example.test' }))
      const capture = captureLogs()
      try {
        const two = await resolveThroughRoute(resolveBodyFor())
        expect(two).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
        expect(botFake.calls.member).toHaveLength(1)
        expect(await remembered()).toEqual([
          expect.objectContaining({
            outcome: 'no_user_match',
            matched_user_id: null,
            attempt_count: 1,
          }),
        ])
        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])

        // One user whose email matches none of the active users.
        await pool.query('DELETE FROM users')
        await insertUser('other@example.test')
        botFake.setMemberAnswer(memberAnswer({ email: 'nobody@example.test' }))
        const none = await resolveThroughRoute(resolveBodyFor())
        expect(none).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
        expect((await remembered())[0]).toMatchObject({
          outcome: 'no_user_match',
          matched_user_id: null,
          attempt_count: 1,
        })
        expect(
          capture.lines.some(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
              line.fields.outcome === 'email'
          )
        ).toBe(true)
        expect(JSON.stringify(capture.lines)).not.toContain('two@example.test')
        expect(JSON.stringify(capture.lines)).not.toContain('nobody@example.test')
      } finally {
        capture.restore()
      }
    })

    it('one user without access answers 403 and remembers match_denied with the user and no email', async () => {
      const user = await insertUser('r49@example.test')
      botFake.setMemberAnswer(memberAnswer({ email: 'r49@example.test' }))
      const capture = captureLogs()
      try {
        const answer = await resolveThroughRoute(resolveBodyFor())

        expect(answer).toEqual({
          status: 403,
          body: { error: 'communication_channel_access_denied' },
        })
        expect(botFake.calls.member).toHaveLength(1)
        const rows = await remembered()
        expect(rows).toEqual([
          expect.objectContaining({ outcome: 'match_denied', matched_user_id: user }),
        ])
        expect(JSON.stringify(rows)).not.toContain('r49@example.test')
        expect(
          capture.lines.some(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.teamsRef &&
              line.fields.outcome === 'email'
          )
        ).toBe(true)
        expect(JSON.stringify(capture.lines)).not.toContain('r49@example.test')
        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])
      } finally {
        capture.restore()
      }
    })

    it('a Teams lookup on the Slack-only F-S channel fails without a Secret, token or member call', async () => {
      const capture = captureLogs()
      try {
        const answer = await resolveThroughRoute(resolveBodyFor({ channelName: F_S }))

        expect(answer).toEqual({ status: 502, body: { error: 'email_lookup_failed' } })
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.slackSecretName)).toBe(0)
        expect(botFake.calls.token).toHaveLength(0)
        expect(botFake.calls.member).toHaveLength(0)
        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])
        expect(
          capture.lines.some(
            line =>
              line.fields.communicationChannelRef === TEAMS_FIXTURE.slackRef &&
              line.fields.outcome === 'failed'
          )
        ).toBe(true)
      } finally {
        capture.restore()
      }
    })
  })

  describe('blocked, Host and access', () => {
    it.each([
      ['user_unlink', 404, 'medium_account_not_found'],
      ['admin_removal', 403, 'communication_channel_access_denied'],
      ['retire', 404, 'medium_account_not_found'],
      ['email_revalidation', 404, 'medium_account_not_found'],
    ] as const)(
      'a key ended with %s answers %i without a channel or member read and writes nothing',
      async (reason, status, error) => {
        const user = await insertUser(`r31-${reason}@example.test`)
        await grantAccess(user, F_T)
        await insertTeamsIdentity({ userId: user, disabledReason: reason })
        gatewayFake.resetCounts()

        const answer = await resolveThroughRoute(resolveBodyFor())

        expect(answer).toEqual({ status, body: { error } })
        expect(gatewayFake.resourceReads(F_T)).toBe(0)
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
        expect(botFake.calls.token).toHaveLength(0)
        expect(botFake.calls.member).toHaveLength(0)
        expect(await identities()).toHaveLength(1)
        expect(await accounts()).toEqual([])
        expect(await remembered()).toEqual([])
      }
    )

    it('an unlinked sender on a channel of another Host answers 403 at step 3 before the remembered sender and credentials are read', async () => {
      setTeamsChannel({ hostRef: OTHER_HOST })
      await insertRemembered({ outcome: 'provider_only', attemptCount: 1 })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(botFake.calls.token).toHaveLength(0)
      expect(botFake.calls.member).toHaveLength(0)
      expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
      expect((await remembered())[0]).toMatchObject({ attempt_count: 1 })
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
    })

    it('the named Host owns the caller but the channel belongs to another Host; a row hit answers 403 and writes nothing', async () => {
      const user = await insertUser('r33@example.test')
      await grantHost(user, HOST)
      setTeamsChannel({ hostRef: OTHER_HOST, accessUsers: [user] })
      await insertTeamsAccount({ userId: user })
      const rowsBefore = await accounts()

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(answer.body).not.toHaveProperty('userId')
      expect(await accounts()).toEqual(rowsBefore)
      expect(await identities()).toEqual([])
      expect(await remembered()).toEqual([])
      expect(botFake.calls.token).toHaveLength(0)
      expect(botFake.calls.member).toHaveLength(0)
      expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
    })

    it('after a link, removing the direct Host grant answers 403 and writes nothing', async () => {
      const user = await insertUser('r34-direct@example.test')
      await grantAccess(user, F_T)
      await insertTeamsIdentity({ userId: user })
      await insertTeamsAccount({ userId: user, projected: true })
      await pool.query('DELETE FROM user_agents WHERE user_id = $1 AND agent_name = $2', [
        user,
        HOST,
      ])
      const rowsBefore = await accounts()

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(await accounts()).toEqual(rowsBefore)
      expect(await identities()).toHaveLength(1)
      expect(botFake.calls.token).toHaveLength(0)
      expect(botFake.calls.member).toHaveLength(0)
    })

    it('after a link through a team, removing the team membership removes the Host grant and answers 403', async () => {
      const user = await insertUser('r34-team@example.test')
      const teamId = await grantAccess(user, F_T, 'team')
      await insertTeamsAccount({ userId: user })
      await pool.query('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [
        teamId,
        user,
      ])
      const rowsBefore = await accounts()

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(await accounts()).toEqual(rowsBefore)
      expect(botFake.calls.member).toHaveLength(0)
    })

    it.each(['row', 'identity'] as const)(
      'the Slack-only F-S channel refuses a Teams sender found at step 1 or 2 (%s)',
      async source => {
        const user = await insertUser(`r35-${source}@example.test`)
        await grantAccess(user, F_S)
        if (source === 'row')
          await insertTeamsAccount({ userId: user, ref: TEAMS_FIXTURE.slackRef })
        else await insertTeamsIdentity({ userId: user })
        const rowsBefore = await accounts()

        const answer = await resolveThroughRoute(resolveBodyFor({ channelName: F_S }))

        expect(answer).toEqual({
          status: 403,
          body: { error: 'communication_channel_access_denied' },
        })
        expect(await accounts()).toEqual(rowsBefore)
        expect(botFake.calls.member).toHaveLength(0)
      }
    )

    it('an identity hit on a channel of another Host answers 403 and projects no row', async () => {
      const user = await insertUser('r156@example.test')
      await grantHost(user, HOST)
      setTeamsChannel({ hostRef: OTHER_HOST })
      await insertTeamsIdentity({ userId: user })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(await accounts()).toEqual([])
      expect(await identities()).toHaveLength(1)
      expect(botFake.calls.token).toHaveLength(0)
      expect(botFake.calls.member).toHaveLength(0)
    })

    it('with the Host grant intact but no access entry the row is refused; adding the entry resolves it', async () => {
      const user = await insertUser('r157@example.test')
      await grantHost(user, HOST)
      await insertTeamsAccount({ userId: user })

      const denied = await resolveThroughRoute(resolveBodyFor())
      expect(denied).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(botFake.calls.member).toHaveLength(0)

      setTeamsChannel({ accessUsers: [user] })
      const accepted = await resolveThroughRoute(resolveBodyFor())
      expect(accepted).toEqual({ status: 200, body: { userId: user } })
    })

    it('a channel read that fails inside the access check is thrown to the route and writes nothing', async () => {
      const user = await insertUser('r36@example.test')
      await grantAccess(user, F_T)
      await insertTeamsAccount({ userId: user })
      const rowsBefore = await accounts()
      gatewayFake.failGetResource(TEAMS_FIXTURE.namespace, F_T, new Error('apiserver unavailable'))

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer.status).toBe(500)
      expect(await accounts()).toEqual(rowsBefore)
      expect(await identities()).toEqual([])
      expect(botFake.calls.member).toHaveLength(0)
    })
  })

  describe('remembered senders', () => {
    it('a valid remembered sender answers 404 without a member call and moves its last seen time', async () => {
      await insertRemembered({ outcome: 'provider_only', attemptCount: 1 })
      await pool.query(
        `UPDATE external_channel_unmatched_senders SET last_seen_at = now() - interval '1 hour'`
      )

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(botFake.calls.member).toHaveLength(0)
      expect(botFake.calls.token).toHaveLength(0)
      expect((await remembered())[0]).toMatchObject({
        outcome: 'provider_only',
        attempt_count: 1,
      })
      const seen = await pool.query(
        `SELECT last_seen_at > now() - interval '30 minutes' AS moved
           FROM external_channel_unmatched_senders`
      )
      expect(seen.rows).toEqual([{ moved: true }])
    })

    it.each(['no_user_match', 'match_denied'] as const)(
      'a remembered %s sender gets a new member call after a user email changes',
      async outcome => {
        const user = await insertUser('r38@example.test')
        await grantAccess(user, F_T)
        await insertRemembered({
          outcome,
          matchedUserId: outcome === 'match_denied' ? user : null,
          lookedUpAt: new Date(Date.now() - 60_000).toISOString(),
        })
        await pool.query('UPDATE users SET email_set_at = now() WHERE id = $1', [user])
        botFake.setMemberAnswer(memberAnswer({ email: 'r38@example.test' }))

        const answer = await resolveThroughRoute(resolveBodyFor())

        expect(answer).toEqual({ status: 200, body: { userId: user } })
        expect(botFake.calls.member).toHaveLength(1)
      }
    )

    it('a remembered provider_only sender gets no member call for a day whatever changes in Evenfire', async () => {
      const user = await insertUser('r39@example.test')
      await grantAccess(user, F_T)
      await insertRemembered({
        outcome: 'provider_only',
        lookedUpAt: new Date(Date.now() - 60_000).toISOString(),
      })
      await pool.query('UPDATE users SET email_set_at = now(), email = $2 WHERE id = $1', [
        user,
        'changed-r39@example.test',
      ])

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(botFake.calls.member).toHaveLength(0)
      expect((await remembered())[0]).toMatchObject({ attempt_count: 1, outcome: 'provider_only' })
    })

    it('a remembered match_denied sender whose user now has access passes the access check and makes a new member call', async () => {
      const user = await insertUser('r40@example.test')
      await grantAccess(user, F_T)
      await insertRemembered({
        outcome: 'match_denied',
        matchedUserId: user,
        lookedUpAt: new Date().toISOString(),
      })
      botFake.setMemberAnswer(memberAnswer({ email: 'r40@example.test' }))

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({ status: 200, body: { userId: user } })
      expect(botFake.calls.member).toHaveLength(1)
      expect(await identities()).toEqual([
        expect.objectContaining({ user_id: user, origin: 'email', active: true }),
      ])
    })

    it('a remembered match_denied sender whose user still has no access answers 403 without a member call', async () => {
      const user = await insertUser('r40-denied@example.test')
      await insertRemembered({
        outcome: 'match_denied',
        matchedUserId: user,
        lookedUpAt: new Date().toISOString(),
      })

      const answer = await resolveThroughRoute(resolveBodyFor())

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(botFake.calls.member).toHaveLength(0)
    })
  })
})
