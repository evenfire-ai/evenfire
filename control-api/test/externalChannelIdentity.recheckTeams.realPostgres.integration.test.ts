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
  type TeamsFakeAnswer,
  type TeamsGatewayFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  teamsFixtureChannel,
  teamsFixtureSecretData,
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  loggers: [] as Array<{ module: string; logger: Logger }>,
  // The text of every statement sent through the pool, outside a transaction.
  poolStatements: [] as string[],
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    testState.loggers.push({
      module: String(bindings.module),
      logger: child as unknown as Logger,
    })
    return child
  }) as unknown as typeof actual.rootLogger.child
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
        if (typeof value !== 'function') return value
        if (property !== 'query') return value.bind(target)
        return (...args: unknown[]) => {
          const [statement] = args
          testState.poolStatements.push(
            typeof statement === 'string' ? statement : (statement as { text: string }).text
          )
          return value.apply(target, args)
        }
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

const HOST = TEAMS_FIXTURE.hostRef
const TENANT = TEAMS_FIXTURE.tenantId
const OTHER_TENANT = TEAMS_FIXTURE.otherTenantId
const OBJECT_ID = TEAMS_FIXTURE.objectUserId
const CHANNEL = TEAMS_FIXTURE.teamsChannelName
const OTHER_CHANNEL = TEAMS_FIXTURE.otherTeamsChannelName
const OTHER_CONVERSATION = '19:other-conversation-fixture@thread.tacv2'
const LOOKUP_LOGGER = 'teams-member-lookup'
// The address of the fake's default member answer, so the default answer is the
// linked member's own address.
const MEMBER_EMAIL = 'sender-fixture@example.test'

const ADMITTED_BY = ['account row', 'identity'] as const
type AdmittedBy = (typeof ADMITTED_BY)[number]

/** Token requests, member reads and Secret reads of one message. */
type ProviderCalls = { token: number; member: number; secret: number }
const NO_CALLS: ProviderCalls = { token: 0, member: 0, secret: 0 }
const SECRET_READ: ProviderCalls = { ...NO_CALLS, secret: 1 }
const TOKEN_ASKED: ProviderCalls = { ...SECRET_READ, token: 1 }
const MEMBER_ASKED: ProviderCalls = { ...TOKEN_ASKED, member: 1 }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

/** The connector's member answer; a field set to undefined is left out. */
function member(overrides: Record<string, unknown> = {}): TeamsFakeAnswer {
  return {
    kind: 'json',
    status: 200,
    body: {
      aadObjectId: OBJECT_ID,
      tenantId: TENANT,
      userPrincipalName: MEMBER_EMAIL,
      email: MEMBER_EMAIL,
      userRole: 'user',
      ...overrides,
    },
  }
}

// The Bot Connector REST reference documents every 4xx and 5xx body as an
// ErrorResponse object whose `error` has `code` and `message`:
// https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference
function connectorError(status: number, code: string): TeamsFakeAnswer {
  return { kind: 'json', status, body: { error: { code, message: 'fixture message' } } }
}

type LinkedMember = { userId: string; identityId: string; checkedAt: string | null }

describeRealPostgres('Teams email link recheck (real PostgreSQL)', () => {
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

  async function sendMessage(
    options: {
      serviceUrl?: string | null
      channelName?: string
      conversationId?: string
    } = {}
  ): Promise<{ status: number; body: unknown }> {
    const token = issueMcpHostControlJwt('sandbox-recipes', 'teams-recheck-fixture', [HOST], {
      scopes: ['workflow:approval:resolve'],
    }).token
    const response = await request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send(
        teamsResolveBody({
          identity: teamsReaderMessageIdentity({
            ...(options.serviceUrl === undefined ? {} : { serviceUrl: options.serviceUrl }),
            ...(options.conversationId ? { channelId: options.conversationId } : {}),
          }),
          channelName: options.channelName ?? CHANNEL,
          hostRef: HOST,
        })
      )
    return { status: response.status, body: response.body as unknown }
  }

  function accessUsers(channelName: string): string[] {
    const channel = gatewayFake.getChannel(TEAMS_FIXTURE.namespace, channelName)
    if (!channel) throw new Error(`the fixture has no channel ${channelName}`)
    return (channel.spec as { access: { users: string[] } }).access.users
  }

  /** A member who may write to both Teams channels of the Host. */
  async function insertMember(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'teams fixture user')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
    for (const name of [CHANNEL, OTHER_CHANNEL]) {
      gatewayFake.setChannel(teamsFixtureChannel({ name, accessUsers: [...accessUsers(name), id] }))
    }
    return id
  }

  function resetCounts(): void {
    gatewayFake.resetCounts()
    for (const calls of Object.values(botFake.calls)) calls.length = 0
    testState.poolStatements.length = 0
  }

  /**
   * A member linked by the email lookup of a first message, with one account
   * row in each of two channels, and a check time in the past. Admitted by
   * `identity`: the row of the receiving channel has been disabled.
   */
  async function linkMember(
    options: { admittedBy?: AdmittedBy; checkedAgo?: string | null } = {}
  ): Promise<LinkedMember> {
    const userId = await insertMember(MEMBER_EMAIL)
    expect(await sendMessage()).toEqual({ status: 200, body: { userId } })
    expect(
      await sendMessage({ channelName: OTHER_CHANNEL, conversationId: OTHER_CONVERSATION })
    ).toEqual({ status: 200, body: { userId } })
    expect(providerCalls()).toEqual(MEMBER_ASKED)

    if (options.admittedBy === 'identity') {
      const { rowCount } = await pool.query(
        `UPDATE workflow_approval_medium_accounts SET disabled_at = now()
          WHERE communication_channel_ref = $1`,
        [TEAMS_FIXTURE.teamsRef]
      )
      expect(rowCount).toBe(1)
    }
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
       SELECT user_id, 'teams', id FROM workflow_approval_medium_accounts
        WHERE communication_channel_ref = $1
       ON CONFLICT (user_id) DO UPDATE
         SET preferred_medium = EXCLUDED.preferred_medium,
             preferred_account_id = EXCLUDED.preferred_account_id`,
      [TEAMS_FIXTURE.otherTeamsRef]
    )
    const checkedAgo = options.checkedAgo === undefined ? '25 hours' : options.checkedAgo
    const { rows } = await pool.query<{ id: string; checked_at: string | null }>(
      `UPDATE external_channel_identities SET email_checked_at = now() - $1::interval
        WHERE origin = 'email' AND disabled_at IS NULL
        RETURNING id, email_checked_at::text AS checked_at`,
      [checkedAgo]
    )
    expect(rows).toHaveLength(1)
    resetCounts()
    return { userId, identityId: rows[0]!.id, checkedAt: rows[0]!.checked_at }
  }

  function providerCalls(): ProviderCalls {
    expect(botFake.calls.unexpected).toEqual([])
    return {
      token: botFake.calls.token.length,
      member: botFake.calls.member.length,
      secret: gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName),
    }
  }

  /** The reads of the check time, which only the recheck makes. */
  function checkTimeReads(): number {
    return testState.poolStatements.filter(
      statement => /^\s*SELECT\b/i.test(statement) && statement.includes('email_checked_at')
    ).length
  }

  async function identities() {
    const { rows } = await pool.query<{
      id: string
      user_id: string
      origin: string
      disabled_reason: string | null
      active: boolean
      checked_at: string | null
      checked_just_now: boolean | null
    }>(
      `SELECT id, user_id, origin, disabled_reason, disabled_at IS NULL AS active,
              email_checked_at::text AS checked_at,
              email_checked_at BETWEEN now() - interval '1 minute' AND now() AS checked_just_now
         FROM external_channel_identities ORDER BY created_at, id`
    )
    return rows
  }

  async function accountRows(): Promise<Array<{ ref: string; active: boolean }>> {
    const { rows } = await pool.query<{ ref: string; active: boolean }>(
      `SELECT communication_channel_ref AS ref, bool_or(disabled_at IS NULL) AS active
         FROM workflow_approval_medium_accounts GROUP BY 1 ORDER BY 1`
    )
    return rows
  }

  async function preferredAccounts(): Promise<Array<string | null>> {
    const { rows } = await pool.query<{ preferred_account_id: string | null }>(
      `SELECT preferred_account_id FROM user_notification_preferences`
    )
    return rows.map(row => row.preferred_account_id)
  }

  async function pauses() {
    const { rows } = await pool.query(
      `SELECT communication_channel_ref AS ref, medium, cause,
              EXTRACT(EPOCH FROM paused_until - updated_at)::int AS seconds
         FROM external_channel_lookup_pauses`
    )
    return rows
  }

  async function endEvents(identityId: string) {
    const { rows } = await pool.query(
      `SELECT source_event_id, event_kind, action, outcome, operator_sub, target_type, target_ref,
              target_user_id, payload_metadata
         FROM administrative_events WHERE target_ref = $1`,
      [`external_channel_identity:${identityId}`]
    )
    return rows
  }

  function captureLogs() {
    const lines: Array<{
      module: string
      level: string
      fields: Record<string, unknown>
      message: string
    }> = []
    if (!testState.loggers.some(({ module }) => module === LOOKUP_LOGGER)) {
      throw new Error('the lookup logger was not created')
    }
    const spies = testState.loggers.flatMap(({ module, logger }) =>
      (['debug', 'info', 'warn', 'error'] as const).map(level =>
        vi.spyOn(logger, level).mockImplementation(((fields: unknown, message: unknown) => {
          lines.push({
            module,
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
      /** Visible lines, other than the lookup's own, that name the cause. */
      naming: (cause: string) =>
        lines.filter(
          line =>
            line.module !== LOOKUP_LOGGER &&
            line.level !== 'debug' &&
            Object.values(line.fields).includes(cause)
        ),
      lookupLines: () => lines.filter(line => line.module === LOOKUP_LOGGER),
      restore() {
        for (const spy of spies) spy.mockRestore()
      },
    }
  }

  let logs: ReturnType<typeof captureLogs> | null = null

  /** One line for the kept link, one of the lookup, and no personal data in either. */
  function expectOneLineFor(cause: string): void {
    if (!logs) throw new Error('the log lines were not captured')
    expect(logs.lookupLines()).toHaveLength(1)
    expect(logs.naming(cause)).toHaveLength(1)
    const text = JSON.stringify(logs.lines)
    expect(text).not.toContain(MEMBER_EMAIL)
    expect(text).not.toContain(OBJECT_ID)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecirecheckteams_${randomBytes(6).toString('hex')}`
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

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                user_notification_preferences, user_agents, rate_limit_buckets, users CASCADE`
    )
    gatewayFake = createTeamsGatewayFake()
    botFake = createTeamsBotConnectorFake()
    gatewayFake.setChannel(teamsFixtureChannel())
    gatewayFake.setChannel(teamsFixtureChannel({ name: OTHER_CHANNEL }))
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.teamsSecretName,
      teamsFixtureSecretData()
    )
    app = routeApp()
  })

  afterEach(() => {
    logs?.restore()
    logs = null
    vi.unstubAllGlobals()
  })

  describe('message resolve rechecks a due Teams email link, one case per cause', () => {
    describe.each(ADMITTED_BY)('a sender admitted by %s', admittedBy => {
      it.each([
        { label: "the member's own address", answer: member(), checkedAgo: '25 hours' },
        {
          label: "the member's own address in another case",
          answer: member({ email: MEMBER_EMAIL.toUpperCase() }),
          checkedAgo: '25 hours',
        },
        {
          label: "the member's own address, for a link never checked",
          answer: member(),
          checkedAgo: null,
        },
      ])('keeps and stamps the link: $label', async ({ answer, checkedAgo }) => {
        const linked = await linkMember({ admittedBy, checkedAgo })
        botFake.setMemberAnswer(answer)

        expect(await sendMessage()).toEqual({ status: 200, body: { userId: linked.userId } })

        expect(providerCalls()).toEqual(MEMBER_ASKED)
        expect(botFake.calls.memberInfos[0]).toMatchObject({
          conversationId: TEAMS_FIXTURE.conversationId,
          askedObjectId: OBJECT_ID,
        })
        expect(checkTimeReads()).toBe(1)
        expect(await identities()).toEqual([
          expect.objectContaining({
            id: linked.identityId,
            origin: 'email',
            active: true,
            checked_just_now: true,
          }),
        ])
        expect(await pauses()).toEqual([])
        expect(await endEvents(linked.identityId)).toEqual([])

        // Checked within the day: the next message asks nobody.
        expect(await sendMessage()).toEqual({ status: 200, body: { userId: linked.userId } })
        expect(providerCalls()).toEqual(MEMBER_ASKED)
      })

      it.each<{ cause: string; label: string; answer: TeamsFakeAnswer }>([
        {
          cause: 'external_tenant',
          label: 'an answer with another tenant',
          answer: member({ tenantId: OTHER_TENANT }),
        },
        {
          cause: 'no_email',
          label: 'an answer with an empty email',
          answer: member({ email: '' }),
        },
        {
          cause: 'no_email',
          label: 'an answer with no email',
          answer: member({ email: undefined }),
        },
        {
          cause: 'member_not_found',
          label: 'a 404 MemberNotFoundInConversation',
          answer: connectorError(404, 'MemberNotFoundInConversation'),
        },
        {
          cause: 'member_mismatch',
          label: 'an answer with another object id',
          answer: member({ aadObjectId: TEAMS_FIXTURE.otherObjectUserId }),
        },
        ...(['aadObjectId', 'tenantId', 'userRole'] as const).flatMap(field =>
          [
            { label: `an answer without ${field}`, value: undefined },
            { label: `an answer with a blank ${field}`, value: '  ' },
          ].map(({ label, value }) => ({
            cause: 'incomplete_answer',
            label,
            answer: member({ [field]: value }),
          }))
        ),
      ])(
        'keeps and stamps the link, with one log line: $cause, $label',
        async ({ cause, answer }) => {
          const linked = await linkMember({ admittedBy })
          botFake.setMemberAnswer(answer)
          logs = captureLogs()

          expect(await sendMessage()).toEqual({ status: 200, body: { userId: linked.userId } })

          expect(providerCalls()).toEqual(MEMBER_ASKED)
          expect(await identities()).toEqual([
            expect.objectContaining({
              id: linked.identityId,
              origin: 'email',
              active: true,
              checked_just_now: true,
            }),
          ])
          expect(await pauses()).toEqual([])
          expect(await endEvents(linked.identityId)).toEqual([])
          expectOneLineFor(cause)

          // Checked within the day: the next message asks nobody.
          expect(await sendMessage()).toEqual({ status: 200, body: { userId: linked.userId } })
          expect(providerCalls()).toEqual(MEMBER_ASKED)
        }
      )

      it.each<{
        cause: string
        label: string
        arrange?: () => void
        serviceUrl?: string | null
        calls: ProviderCalls
        // The ownership check and the access check read the channel once each;
        // a lookup that gets past the service address reads it once more.
        channelReads: number
      }>([
        {
          cause: 'tenant_mismatch',
          label: 'the channel now belongs to another tenant',
          arrange: () =>
            gatewayFake.setChannel(
              teamsFixtureChannel({ tenantId: OTHER_TENANT, accessUsers: accessUsers(CHANNEL) })
            ),
          calls: NO_CALLS,
          channelReads: 3,
        },
        {
          cause: 'address_unusable',
          label: 'a message without a service address',
          serviceUrl: null,
          calls: NO_CALLS,
          channelReads: 2,
        },
        {
          cause: 'address_unusable',
          label: 'a service address that is not accepted',
          serviceUrl: 'https://example.test/amer/',
          calls: NO_CALLS,
          channelReads: 2,
        },
      ])(
        'keeps the link without a stamp or a pause, with one log line: $cause, $label',
        async ({ cause, arrange, serviceUrl, calls, channelReads }) => {
          const linked = await linkMember({ admittedBy })
          arrange?.()
          logs = captureLogs()

          expect(await sendMessage({ serviceUrl })).toEqual({
            status: 200,
            body: { userId: linked.userId },
          })

          expect(checkTimeReads()).toBe(1)
          expect(gatewayFake.resourceReads(CHANNEL)).toBe(channelReads)
          expect(providerCalls()).toEqual(calls)
          expect(await identities()).toEqual([
            expect.objectContaining({
              id: linked.identityId,
              origin: 'email',
              active: true,
              checked_at: linked.checkedAt,
            }),
          ])
          expect(await pauses()).toEqual([])
          expect(await endEvents(linked.identityId)).toEqual([])
          expectOneLineFor(cause)
        }
      )

      it.each<{
        label: string
        // Replaces the channel for the lookup's own read, the second of three.
        channelOfLookup?: () => void
        secret?: Record<string, string> | null
        token?: TeamsFakeAnswer
        answer?: TeamsFakeAnswer
        calls: ProviderCalls
      }>([
        {
          label: 'the channel cannot be read',
          channelOfLookup: () =>
            gatewayFake.failGetResource(
              TEAMS_FIXTURE.namespace,
              CHANNEL,
              Object.assign(new Error('fixture 503'), { statusCode: 503 })
            ),
          calls: NO_CALLS,
        },
        {
          label: 'the channel is missing',
          channelOfLookup: () => gatewayFake.removeChannel(TEAMS_FIXTURE.namespace, CHANNEL),
          calls: NO_CALLS,
        },
        {
          label: 'the channel has no Teams settings',
          channelOfLookup: () => gatewayFake.setChannel(slackFixtureChannel({ name: CHANNEL })),
          calls: NO_CALLS,
        },
        { label: 'the Secret is missing', secret: null, calls: SECRET_READ },
        { label: 'the Secret has no app password', secret: {}, calls: SECRET_READ },
        {
          label: 'the token request is refused',
          token: { kind: 'json', status: 400, body: { error: 'invalid_client' } },
          calls: TOKEN_ASKED,
        },
        {
          label: 'the token request times out',
          token: { kind: 'timeoutError' },
          calls: TOKEN_ASKED,
        },
        {
          label: 'a 403 BotNotInConversationRoster',
          answer: connectorError(403, 'BotNotInConversationRoster'),
          calls: MEMBER_ASKED,
        },
        {
          label: 'a 404 ConversationNotFound',
          answer: connectorError(404, 'ConversationNotFound'),
          calls: MEMBER_ASKED,
        },
        {
          label: 'a 5xx of the member request',
          answer: { kind: 'text', status: 500, body: '<html>service unavailable</html>' },
          calls: MEMBER_ASKED,
        },
        {
          label: 'a member answer that is not JSON',
          answer: { kind: 'text', status: 200, body: '<html>proxy page</html>' },
          calls: MEMBER_ASKED,
        },
        {
          label: 'a network error of the member request',
          answer: { kind: 'networkError', error: new Error('fixture network error') },
          calls: MEMBER_ASKED,
        },
        {
          label: 'a timeout of the member request',
          answer: { kind: 'timeoutError' },
          calls: MEMBER_ASKED,
        },
      ])(
        'keeps the link without a stamp and pauses the channel for 60 s: failed, $label',
        async ({ channelOfLookup, secret, token, answer, calls }) => {
          const linked = await linkMember({ admittedBy })
          if (secret !== undefined) {
            gatewayFake.setSecret(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.teamsSecretName, secret)
          }
          if (token) botFake.setTokenAnswer(token)
          if (answer) botFake.setMemberAnswer(answer)
          if (channelOfLookup) {
            const channel = teamsFixtureChannel({ accessUsers: accessUsers(CHANNEL) })
            gatewayFake.setOnGetResource(() => {
              gatewayFake.clearGetResourceFailure(TEAMS_FIXTURE.namespace, CHANNEL)
              gatewayFake.setChannel(channel)
              if (gatewayFake.resourceReads(CHANNEL) === 2) channelOfLookup()
            })
          }
          logs = captureLogs()

          expect(await sendMessage()).toEqual({ status: 200, body: { userId: linked.userId } })

          expect(gatewayFake.resourceReads(CHANNEL)).toBe(3)
          expect(providerCalls()).toEqual(calls)
          expect(await identities()).toEqual([
            expect.objectContaining({
              id: linked.identityId,
              origin: 'email',
              active: true,
              checked_at: linked.checkedAt,
            }),
          ])
          expect(await pauses()).toEqual([
            { ref: TEAMS_FIXTURE.teamsRef, medium: 'teams', cause: 'failed', seconds: 60 },
          ])
          expect(await endEvents(linked.identityId)).toEqual([])
          expectOneLineFor('failed')
        }
      )

      it.each<{
        reason: 'email_changed' | 'not_email_linkable'
        label: string
        arrange?: () => Promise<void>
        answer?: TeamsFakeAnswer
      }>([
        {
          reason: 'email_changed',
          label: "another member's address",
          arrange: async () => {
            await insertMember('other-member-fixture@example.test')
          },
          answer: member({ email: 'other-member-fixture@example.test' }),
        },
        {
          reason: 'email_changed',
          label: 'an address of no member',
          answer: member({ email: 'nobody-fixture@example.test' }),
        },
        {
          reason: 'email_changed',
          label: 'the address the member had before it was changed in the product',
          arrange: async () => {
            const { rowCount } = await pool.query(`UPDATE users SET email = $1 WHERE email = $2`, [
              'renamed-fixture@example.test',
              MEMBER_EMAIL,
            ])
            expect(rowCount).toBe(1)
          },
        },
        {
          reason: 'not_email_linkable',
          label: 'the role guest',
          answer: member({ userRole: 'guest' }),
        },
        {
          reason: 'not_email_linkable',
          label: 'an external sign-in name',
          answer: member({ userPrincipalName: 'sender-fixture_ext#EXT#@example.test' }),
        },
      ])(
        'ends the link and its account rows, with one event: $reason, $label',
        async ({ reason, arrange, answer }) => {
          const linked = await linkMember({ admittedBy })
          await arrange?.()
          if (answer) botFake.setMemberAnswer(answer)
          resetCounts()
          expect(await preferredAccounts()).toEqual([expect.any(String)])

          const refused = await sendMessage()

          expect(providerCalls()).toEqual(MEMBER_ASKED)
          expect(refused).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
          const ended = [
            expect.objectContaining({
              id: linked.identityId,
              user_id: linked.userId,
              origin: 'email',
              active: false,
              disabled_reason: 'email_revalidation',
            }),
          ]
          expect(await identities()).toEqual(ended)
          expect(await accountRows()).toEqual([
            { ref: TEAMS_FIXTURE.teamsRef, active: false },
            { ref: TEAMS_FIXTURE.otherTeamsRef, active: false },
          ])
          expect(await preferredAccounts()).toEqual([null])
          expect(await pauses()).toEqual([])
          const events = [
            {
              source_event_id: `external_channel_identity:${linked.identityId}:ended`,
              event_kind: 'service_action',
              action: 'external_channel_link_ended',
              outcome: 'committed',
              operator_sub: null,
              target_type: 'external_channel_identity',
              target_ref: `external_channel_identity:${linked.identityId}`,
              target_user_id: linked.userId,
              payload_metadata: { reason_code: reason, resource_class: 'teams' },
            },
          ]
          expect(await endEvents(linked.identityId)).toEqual(events)

          // The next message is refused without a lookup and ends nothing again,
          // even when the provider names the member's own address once more.
          botFake.setMemberAnswer(member())
          expect(await sendMessage()).toEqual(refused)
          expect(providerCalls()).toEqual(MEMBER_ASKED)
          expect(await identities()).toEqual(ended)
          expect(await endEvents(linked.identityId)).toEqual(events)
        }
      )
    })

    it('stamps the check time of a new Teams email link, and the next message asks nobody', async () => {
      const userId = await insertMember(MEMBER_EMAIL)

      expect(await sendMessage()).toEqual({ status: 200, body: { userId } })

      expect(providerCalls()).toEqual(MEMBER_ASKED)
      expect(await identities()).toEqual([
        expect.objectContaining({
          user_id: userId,
          origin: 'email',
          active: true,
          checked_just_now: true,
        }),
      ])

      expect(await sendMessage()).toEqual({ status: 200, body: { userId } })
      expect(providerCalls()).toEqual(MEMBER_ASKED)
    })
  })
})
