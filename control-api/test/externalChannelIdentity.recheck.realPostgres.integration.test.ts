import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createInternalWorkflowApprovalReaderRouter } from '../src/routes/internal/workflowApprovalReader.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { matchActiveUserByEmail } from '../src/services/externalChannelIdentityService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The daily check of an email link on the message path, through the mcp-host
// resolve route and on real PostgreSQL. Slack is replaced at `fetch`, the
// Kubernetes API at the gateway. A day passes by moving `email_checked_at`
// back, because the product compares it with the database's clock.

type LogLine = { level: string; fields: unknown }

const testState = vi.hoisted(() => ({ databasePool: null as unknown, logLines: [] as unknown[] }))

// Every module logs through a child of the root logger; each child also
// records its lines here.
vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings) as unknown as Record<string, unknown>
    for (const level of ['info', 'warn', 'error']) {
      child[level] = (fields: unknown) => {
        testState.logLines.push({ level, fields })
      }
    }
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

const WORKSPACE = TEAMS_FIXTURE.slackWorkspaceId
const OTHER_WORKSPACE = 'T0FIXTURE2'
const SENDER = 'U0RECHECK'
const CONVERSATION = 'D0RECHECK'
const OTHER_CONVERSATION = 'D0RECHECK2'
const MEMBER_EMAIL = 'member@example.test'
const OTHER_MEMBER_EMAIL = 'other-member@example.test'
const RECIPE_NAMESPACE = 'sandbox-recipes'
const CALLER_HOST = `${RECIPE_NAMESPACE}/recheck-caller`
const NOT_FOUND = { status: 404, body: { error: 'medium_account_not_found' } }

type ControlScopes = NonNullable<Parameters<typeof issueMcpHostControlJwt>[3]>['scopes']
type SlackMethod = 'auth.test' | 'users.info'

/** What Slack answers. `failure` replaces the answer of one method. */
type SlackAnswers = {
  botTeamId: string
  scopes: string
  user: Record<string, unknown>
  failure: {
    method: SlackMethod
    how: 'http_500' | 'not_ok' | 'network' | SenderNotFoundError
  } | null
}

/** The Slack errors that are about the asked user. */
const SENDER_NOT_FOUND_ERRORS = ['user_not_found', 'user_not_visible'] as const
type SenderNotFoundError = (typeof SENDER_NOT_FOUND_ERRORS)[number]

function memberAnswer(email: string | null, extra: Record<string, unknown> = {}) {
  return { team_id: WORKSPACE, profile: email === null ? {} : { email }, ...extra }
}

/** The channel Secret with a bot token no other test used. */
function unusedBotTokenSecret(): Record<string, string> {
  const token = `fixture-token-${randomUUID()}`
  return { 'slack-bot-token': Buffer.from(token, 'utf8').toString('base64') }
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('daily check of an email link by a message (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let app: express.Express
  let slack: SlackAnswers
  let slackCalls: SlackMethod[]

  function stubSlack(): void {
    slackCalls = []
    slack = {
      botTeamId: WORKSPACE,
      scopes: 'users:read,users:read.email',
      user: memberAnswer(MEMBER_EMAIL),
      failure: null,
    }
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const method = url.pathname.split('/').pop() as SlackMethod
      if (
        !String(input).startsWith(`${slackRoot}/`) ||
        !/^(auth\.test|users\.info)$/.test(method)
      ) {
        throw new Error(`unexpected request ${url.pathname}`)
      }
      slackCalls.push(method)
      const how = slack.failure?.method === method ? slack.failure.how : null
      if (how === 'network') throw new TypeError('fetch failed')
      const body =
        how === 'not_ok' || how === 'user_not_found' || how === 'user_not_visible'
          ? { ok: false, error: how === 'not_ok' ? 'internal_error' : how }
          : method === 'auth.test'
            ? { ok: true, user_id: 'U0BOT', team_id: slack.botTeamId }
            : { ok: true, user: { id: url.searchParams.get('user'), ...slack.user } }
      return new Response(JSON.stringify(body), {
        status: how === 'http_500' ? 500 : 200,
        headers: { 'content-type': 'application/json', 'x-oauth-scopes': slack.scopes },
      })
    })
  }

  function callCounts() {
    return {
      auth: slackCalls.filter(method => method === 'auth.test').length,
      info: slackCalls.filter(method => method === 'users.info').length,
    }
  }

  /** A token no earlier call used, so no cached auth.test answer applies to it. */
  function rotateBotToken(): void {
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.slackSecretName,
      unusedBotTokenSecret()
    )
  }

  function forgetCalls(): void {
    slackCalls.length = 0
    testState.logLines.length = 0
    gatewayFake.resetCounts()
  }

  async function post(path: string, hostRefs: string[], scopes: ControlScopes, body: object) {
    const { token } = issueMcpHostControlJwt(RECIPE_NAMESPACE, 'recheck-caller', hostRefs, {
      scopes,
    })
    const response = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  const receivingChannel = {
    hostRef: TEAMS_FIXTURE.hostRef,
    communicationChannelNamespace: TEAMS_FIXTURE.namespace,
    communicationChannelName: TEAMS_FIXTURE.slackChannelName,
  }

  /** One message of the sender; `overrides` replaces fields, and undefined drops one. */
  function sendMessage(overrides: Record<string, unknown> = {}) {
    return post(
      '/workflow-approval-mediums/resolve',
      [TEAMS_FIXTURE.hostRef],
      ['workflow:approval:resolve'],
      {
        providerIdentity: {
          medium: 'slack',
          providerUserId: SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: CONVERSATION,
          providerChannelType: 'im',
          providerTarget: receivingChannel,
          ...overrides,
        },
      }
    )
  }

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'recheck member')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      id,
      TEAMS_FIXTURE.hostRef,
    ])
    return id
  }

  type Link = { userId: string; identityId: string; accountId: string }

  /** Moves the check of every link back. A link never checked stays without a time. */
  async function age(interval: string): Promise<void> {
    const moved = await pool.query(
      `UPDATE external_channel_identities
          SET email_checked_at = email_checked_at - $1::interval`,
      [interval]
    )
    expect(moved.rowCount).toBeGreaterThan(0)
  }

  /** Links the member through the first message and makes the row its preferred account. */
  async function emailLink(): Promise<Link> {
    const userId = await insertUser(MEMBER_EMAIL)
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [userId] }))
    expect(await sendMessage()).toEqual({ status: 200, body: { userId } })
    expect(callCounts()).toEqual({ auth: 1, info: 1 })
    const identity = await pool.query<{ id: string }>(
      `SELECT id FROM external_channel_identities WHERE user_id = $1 AND origin = 'email'`,
      [userId]
    )
    const account = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    expect([identity.rowCount, account.rowCount]).toEqual([1, 1])
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_account_id) VALUES ($1, $2)`,
      [userId, account.rows[0]!.id]
    )
    rotateBotToken()
    forgetCalls()
    return { userId, identityId: identity.rows[0]!.id, accountId: account.rows[0]!.id }
  }

  async function dueEmailLink(): Promise<Link> {
    const link = await emailLink()
    await age('25 hours')
    return link
  }

  async function stateOf(link: Link) {
    const { rows } = await pool.query(
      `SELECT i.origin, i.disabled_reason, i.disabled_at IS NULL AS active,
              CASE WHEN i.email_checked_at IS NULL THEN 'never'
                   WHEN i.email_checked_at > now() - interval '1 minute' THEN 'now'
                   WHEN i.email_checked_at > now() - interval '1 day' THEN 'today'
                   ELSE 'due' END AS checked,
              (SELECT a.disabled_at IS NULL FROM workflow_approval_medium_accounts a
                WHERE a.id = $2) AS "accountActive",
              (SELECT p.preferred_account_id = $2 FROM user_notification_preferences p
                WHERE p.user_id = i.user_id) AS preferred
         FROM external_channel_identities i WHERE i.id = $1`,
      [link.identityId, link.accountId]
    )
    return rows[0] as Record<string, unknown>
  }

  function keptState(checked: 'never' | 'now' | 'today' | 'due') {
    return {
      origin: 'email',
      disabled_reason: null,
      active: true,
      checked,
      accountActive: true,
      preferred: true,
    }
  }

  async function activeAccounts(userId: string): Promise<number> {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    return rowCount ?? 0
  }

  async function endEvents(identityId: string): Promise<number> {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM administrative_events WHERE target_ref = $1`,
      [`external_channel_identity:${identityId}`]
    )
    return rowCount ?? 0
  }

  async function pauseCauses(): Promise<string[]> {
    const { rows } = await pool.query<{ cause: string }>(
      `SELECT cause FROM external_channel_lookup_pauses`
    )
    return rows.map(row => row.cause)
  }

  /** The log lines with a field whose value is the lookup kind. */
  function linesNaming(kind: string): LogLine[] {
    return (testState.logLines as LogLine[]).filter(
      line =>
        typeof line.fields === 'object' &&
        line.fields !== null &&
        Object.values(line.fields).includes(kind)
    )
  }

  /** A pending approval the member may decide, asked for in the sender's conversation. */
  async function pendingApproval(userId: string): Promise<string> {
    await pool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, 'recipe') ON CONFLICT DO NOTHING`,
      [userId, RECIPE_NAMESPACE]
    )
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ($1, 'recipe', now() + interval '1 hour', 'pending', $2, $3, $4)
       RETURNING id`,
      [
        RECIPE_NAMESPACE,
        userId,
        JSON.stringify({
          metadata: {
            workflowTrigger: {
              providerBinding: {
                medium: 'slack',
                providerChannelId: CONVERSATION,
                providerWorkspaceId: WORKSPACE,
                communicationChannelRef: TEAMS_FIXTURE.slackRef,
              },
            },
          },
        }),
        `recheck-${randomUUID()}`,
      ]
    )
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [rows[0]!.id, RECIPE_NAMESPACE, CALLER_HOST]
    )
    return rows[0]!.id
  }

  const channelAlias = createHash('sha256')
    .update(TEAMS_FIXTURE.slackRef)
    .digest('hex')
    .slice(0, 16)

  function canApprove(approvalRequestId: string) {
    const serviceToken = config.internalServiceTokens['workflow-approval-reader']
    if (!serviceToken) throw new Error('workflow-approval-reader service token is not configured')
    return request(app)
      .get(`/internal/workflow-approval-reader/approvals/${approvalRequestId}/can-approve`)
      .query({
        medium: 'slack',
        providerUserId: SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: CONVERSATION,
        channelAlias,
      })
      .set('Authorization', `Bearer ${serviceToken}`)
      .set('x-service-token', 'workflow-approval-reader')
  }

  function decide(approvalRequestId: string, providerTarget: Record<string, string>) {
    return post(
      `/workflow-approvals/${approvalRequestId}/provider-decision`,
      [CALLER_HOST, TEAMS_FIXTURE.hostRef],
      ['workflow:approval:resolve', 'workflow:approval:decide'],
      {
        decision: 'approve',
        providerIdentity: {
          medium: 'slack',
          providerUserId: SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: CONVERSATION,
          providerEventId: `slack:${WORKSPACE}:${CONVERSATION}:${randomUUID()}`,
          providerTarget,
        },
      }
    )
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecirecheck_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, workflow_approval_requests,
                user_notification_preferences, user_workflow_triggers, user_agents,
                rate_limit_buckets, users CASCADE`
    )
    stubSlack()
    gatewayFake = createTeamsGatewayFake()
    rotateBotToken()
    app = express()
    app.use(express.json())
    app.use(createInternalWorkflowApprovalReaderRouter(gatewayFake.gateway))
    app.use(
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
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe.each([
    ['account row', CONVERSATION],
    ['identity', OTHER_CONVERSATION],
  ] as const)(
    'message resolve rechecks a due email link, one case per lookup outcome (sender matched by %s)',
    (_match, providerChannelId) => {
      type Kept = {
        answers: Partial<SlackAnswers>
        checked: 'now' | 'due'
        calls: { auth: number; info: number }
        /** The kind the log line names; null when the outcome logs nothing. */
        logged: string | null
        pause: string[]
        noToken?: boolean
      }
      const ONE_LOOKUP = { auth: 1, info: 1 }
      const kept: Array<[string, Kept]> = [
        [
          "the member's own email, in another letter case",
          {
            answers: { user: memberAnswer('Member@Example.TEST') },
            checked: 'now',
            calls: ONE_LOOKUP,
            logged: null,
            pause: [],
          },
        ],
        [
          'an account of another Slack team',
          {
            answers: { user: memberAnswer(MEMBER_EMAIL, { team_id: OTHER_WORKSPACE }) },
            checked: 'now',
            calls: ONE_LOOKUP,
            logged: 'external_team',
            pause: [],
          },
        ],
        [
          'no email in the answer',
          {
            answers: { user: memberAnswer(null) },
            checked: 'now',
            calls: ONE_LOOKUP,
            logged: 'no_email',
            pause: [],
          },
        ],
        [
          'a bot of another workspace',
          {
            answers: { botTeamId: OTHER_WORKSPACE },
            checked: 'due',
            calls: { auth: 1, info: 0 },
            logged: 'workspace_mismatch',
            pause: [],
          },
        ],
        [
          'no email permission',
          {
            answers: { scopes: 'users:read' },
            checked: 'due',
            calls: { auth: 1, info: 0 },
            logged: 'permission_missing',
            pause: ['permission_missing'],
          },
        ],
        [
          'a missing bot token',
          {
            answers: {},
            noToken: true,
            checked: 'due',
            calls: { auth: 0, info: 0 },
            logged: 'failed',
            pause: ['failed'],
          },
        ],
        ...SENDER_NOT_FOUND_ERRORS.map((how): [string, Kept] => [
          `a sender Slack does not find (${how})`,
          {
            answers: { failure: { method: 'users.info', how } },
            checked: 'now',
            calls: ONE_LOOKUP,
            logged: 'sender_not_found',
            pause: [],
          },
        ]),
        ...(
          [
            ['auth.test', 'http_500', { auth: 1, info: 0 }],
            ['users.info', 'http_500', ONE_LOOKUP],
            ['users.info', 'not_ok', ONE_LOOKUP],
            ['users.info', 'network', ONE_LOOKUP],
          ] as const
        ).map(([method, how, calls]): [string, Kept] => [
          `a failed ${method} (${how})`,
          {
            answers: { failure: { method, how } },
            checked: 'due',
            calls,
            logged: 'failed',
            pause: ['failed'],
          },
        ]),
      ]

      it.each(kept)('keeps the link: %s', async (_name, expected) => {
        const link = await dueEmailLink()
        Object.assign(slack, expected.answers)
        if (expected.noToken) {
          gatewayFake.setSecret(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.slackSecretName, {})
        }

        expect(await sendMessage({ providerChannelId })).toEqual({
          status: 200,
          body: { userId: link.userId },
        })

        expect(callCounts()).toEqual(expected.calls)
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.slackSecretName)).toBe(1)
        expect(await stateOf(link)).toEqual(keptState(expected.checked))
        expect(await pauseCauses()).toEqual(expected.pause)
        expect(await endEvents(link.identityId)).toBe(0)
        if (expected.logged) expect(linesNaming(expected.logged)).toHaveLength(1)
      })

      it('does not ask Slack again within the day when the sender was not found', async () => {
        const link = await dueEmailLink()
        slack.failure = { method: 'users.info', how: 'user_not_found' }
        const linked = { status: 200, body: { userId: link.userId } }

        expect(await sendMessage({ providerChannelId })).toEqual(linked)
        expect(callCounts().info).toBe(1)
        expect(await sendMessage({ providerChannelId })).toEqual(linked)
        expect(callCounts().info).toBe(1)
        expect(await stateOf(link)).toEqual(keptState('now'))
      })

      const ended: Array<[string, () => Promise<Partial<SlackAnswers>>]> = [
        [
          'the email of another active member',
          async () => {
            await insertUser(OTHER_MEMBER_EMAIL)
            return { user: memberAnswer(OTHER_MEMBER_EMAIL) }
          },
        ],
        ['an email no member has', async () => ({ user: memberAnswer('nobody@example.test') })],
        [
          'the old email of a member whose email changed',
          async () => {
            const changed = await pool.query(`UPDATE users SET email = $1 WHERE email = $2`, [
              'renamed@example.test',
              MEMBER_EMAIL,
            ])
            expect(changed.rowCount).toBe(1)
            return {}
          },
        ],
        ...(['is_restricted', 'is_ultra_restricted', 'is_bot', 'deleted'] as const).map(
          (flag): [string, () => Promise<Partial<SlackAnswers>>] => [
            `an account that is not linked by email (${flag})`,
            async () => ({ user: memberAnswer(MEMBER_EMAIL, { [flag]: true }) }),
          ]
        ),
      ]

      it.each(ended)('ends the link: %s', async (_name, prepare) => {
        const link = await dueEmailLink()
        Object.assign(slack, await prepare())

        expect(await sendMessage({ providerChannelId })).toEqual(NOT_FOUND)

        expect(callCounts()).toEqual({ auth: 1, info: 1 })
        expect(await stateOf(link)).toMatchObject({
          origin: 'email',
          disabled_reason: 'email_revalidation',
          active: false,
          accountActive: false,
          preferred: null,
        })
        expect(await activeAccounts(link.userId)).toBe(0)
        expect(await endEvents(link.identityId)).toBe(1)
        expect(await pauseCauses()).toEqual([])

        // The key stays ended: the next message is refused without a lookup.
        expect(await sendMessage({ providerChannelId })).toEqual(NOT_FOUND)
        expect(callCounts()).toEqual({ auth: 1, info: 1 })
        const identities = await pool.query(`SELECT 1 FROM external_channel_identities`)
        expect(identities.rowCount).toBe(1)
      })

      it('checks a link that was never checked', async () => {
        const link = await emailLink()
        await pool.query(`UPDATE external_channel_identities SET email_checked_at = NULL`)
        expect(await stateOf(link)).toEqual(keptState('never'))

        expect(await sendMessage({ providerChannelId })).toEqual({
          status: 200,
          body: { userId: link.userId },
        })

        expect(callCounts()).toEqual({ auth: 1, info: 1 })
        expect(await stateOf(link)).toEqual(keptState('now'))
      })
    }
  )

  describe('no Slack call for a fresh link, a code link, a row without identity and the advisory check', () => {
    const NO_CALLS = { auth: 0, info: 0 }

    /** The same link a day later is looked up once, so the zero calls were not a dead path. */
    async function expectCheckedADayLater(link: Link): Promise<void> {
      await age('25 hours')
      expect((await sendMessage()).status).toBe(200)
      expect(callCounts()).toEqual({ auth: 1, info: 1 })
      expect(await stateOf(link)).toEqual(keptState('now'))
    }

    it.each([
      ['created by the email match one minute earlier', '1 minute'],
      ['checked an hour earlier', '1 hour'],
      ['checked 23 hours earlier', '23 hours'],
    ])('an email link %s', async (_name, interval) => {
      const link = await emailLink()
      await age(interval)

      expect(await sendMessage()).toEqual({ status: 200, body: { userId: link.userId } })

      expect(callCounts()).toEqual(NO_CALLS)
      expect(gatewayFake.getSecretCalls).toEqual([])
      expect(await stateOf(link)).toEqual(keptState('today'))
      await expectCheckedADayLater(link)
    })

    it('a code link, however old its last check', async () => {
      const link = await dueEmailLink()
      await pool.query(`UPDATE external_channel_identities SET origin = 'code'`)

      expect(await sendMessage()).toEqual({ status: 200, body: { userId: link.userId } })

      expect(callCounts()).toEqual(NO_CALLS)
      expect(gatewayFake.getSecretCalls).toEqual([])
      expect(await stateOf(link)).toEqual({ ...keptState('due'), origin: 'code' })

      await pool.query(`UPDATE external_channel_identities SET origin = 'email'`)
      await expectCheckedADayLater(link)
    })

    it('an account row whose key has no identity', async () => {
      const link = await dueEmailLink()
      const { rows } = await pool.query<{ row: string }>(
        `DELETE FROM external_channel_identities RETURNING to_jsonb(external_channel_identities)::text AS row`
      )
      expect(rows).toHaveLength(1)

      expect(await sendMessage()).toEqual({ status: 200, body: { userId: link.userId } })

      expect(callCounts()).toEqual(NO_CALLS)
      expect(gatewayFake.getSecretCalls).toEqual([])
      expect(await activeAccounts(link.userId)).toBe(1)

      await pool.query(
        `INSERT INTO external_channel_identities
         SELECT * FROM jsonb_populate_record(NULL::external_channel_identities, $1::jsonb)`,
        [rows[0]!.row]
      )
      await expectCheckedADayLater(link)
    })

    it('the advisory approval check of a due email link', async () => {
      const link = await dueEmailLink()
      const approvalRequestId = await pendingApproval(link.userId)

      const answer = await canApprove(approvalRequestId)

      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 200,
        body: { canApprove: true },
      })
      expect(callCounts()).toEqual(NO_CALLS)
      expect(gatewayFake.getSecretCalls).toEqual([])
      expect(await stateOf(link)).toEqual(keptState('due'))
      await expectCheckedADayLater(link)
    })
  })

  it('a shared address keeps the link of the member who owns it', async () => {
    const link = await dueEmailLink()
    // The second member has the same address in another letter case.
    const secondUserId = await insertUser(MEMBER_EMAIL.toUpperCase())
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [link.userId, secondUserId] }))
    expect(await matchActiveUserByEmail(pool, MEMBER_EMAIL)).toMatchObject({ userId: null })

    expect(await sendMessage()).toEqual({ status: 200, body: { userId: link.userId } })

    expect(callCounts()).toEqual({ auth: 1, info: 1 })
    expect(await stateOf(link)).toEqual(keptState('now'))
    expect(await activeAccounts(secondUserId)).toBe(0)
  })

  describe('no credentials read without ownership or a complete channel', () => {
    async function expectNoCredentialsRead(link: Link): Promise<void> {
      expect(callCounts()).toEqual({ auth: 0, info: 0 })
      expect(gatewayFake.getSecretCalls).toEqual([])
      expect(await stateOf(link)).toEqual(keptState('due'))
      expect(await pauseCauses()).toEqual([])
      expect(await endEvents(link.identityId)).toBe(0)
    }

    /** The same sender through its owned channel is looked up with one credentials read. */
    async function expectOwnedChannelChecks(link: Link): Promise<void> {
      forgetCalls()
      gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [link.userId] }))
      expect(await sendMessage()).toEqual({ status: 200, body: { userId: link.userId } })
      expect(gatewayFake.secretReads(TEAMS_FIXTURE.slackSecretName)).toBe(1)
      expect(callCounts()).toEqual({ auth: 1, info: 1 })
      expect(await stateOf(link)).toEqual(keptState('now'))
    }

    const without = (field: keyof typeof receivingChannel) => {
      const target: Record<string, string> = { ...receivingChannel }
      delete target[field]
      return { providerTarget: target }
    }

    it.each([
      ['a channel of another Host', {}, 1, 403],
      ['a target without a Host', without('hostRef'), 0, 403],
      ['a target without a namespace', without('communicationChannelNamespace'), 0, 403],
      ['a target without a channel name', without('communicationChannelName'), 0, 403],
      ['a message without a workspace', { providerWorkspaceId: undefined }, 0, null],
    ] as const)('%s', async (name, overrides, ownershipReads, status) => {
      const link = await emailLink()
      if (name === 'a channel of another Host') {
        gatewayFake.setChannel(
          slackFixtureChannel({
            hostRef: TEAMS_FIXTURE.otherHostRef,
            accessUsers: [link.userId],
          })
        )
      }
      // The answer for a link that is not due is the answer without a check.
      const unchecked = await sendMessage(overrides)
      if (status !== null) expect(unchecked.status).toBe(status)
      const uncheckedReads = gatewayFake.getResourceCalls.length
      forgetCalls()
      await age('25 hours')

      expect(await sendMessage(overrides)).toEqual(unchecked)

      expect(gatewayFake.getResourceCalls).toHaveLength(uncheckedReads + ownershipReads)
      await expectNoCredentialsRead(link)
      await expectOwnedChannelChecks(link)
    })

    it('an ownership read that throws answers 5xx', async () => {
      const link = await dueEmailLink()
      gatewayFake.failGetResource(
        TEAMS_FIXTURE.namespace,
        TEAMS_FIXTURE.slackChannelName,
        new Error('apiserver unavailable')
      )

      expect((await sendMessage()).status).toBe(500)

      expect(gatewayFake.resourceReads(TEAMS_FIXTURE.slackChannelName)).toBe(1)
      await expectNoCredentialsRead(link)
      gatewayFake.clearGetResourceFailure(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.slackChannelName)
      await expectOwnedChannelChecks(link)
    })

    it('an identity read that throws answers 5xx', async () => {
      const link = await dueEmailLink()
      const query = pool.query.bind(pool) as (...args: unknown[]) => unknown
      let refusedReads = 0
      const spy = vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
        const first = args[0] as string | { text: string }
        const sql = typeof first === 'string' ? first : first.text
        if (!sql.includes('external_channel_identities')) return query(...args)
        refusedReads += 1
        return Promise.reject(new Error('identity read failed'))
      }) as never)

      const answer = await sendMessage()
      spy.mockRestore()

      expect(answer.status).toBe(500)
      expect(refusedReads).toBe(1)
      expect(gatewayFake.getResourceCalls).toEqual([])
      await expectNoCredentialsRead(link)
      await expectOwnedChannelChecks(link)
    })

    const button = { communicationChannelAlias: channelAlias }
    it.each([
      ['a button click, channel of another Host', button, 'other_host', 403],
      ['a button click, channel deleted', button, 'deleted', 403],
      ['a typed reply, channel of another Host', receivingChannel, 'other_host', 200],
    ] as const)(
      'an approval decision: %s',
      async (_name, providerTarget, channelState, expectedStatus) => {
        const link = await dueEmailLink()
        const approvalRequestId = await pendingApproval(link.userId)
        if (channelState === 'deleted') {
          gatewayFake.removeChannel(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.slackChannelName)
        } else {
          gatewayFake.setChannel(
            slackFixtureChannel({
              hostRef: TEAMS_FIXTURE.otherHostRef,
              accessUsers: [link.userId],
            })
          )
        }

        const answer = await decide(approvalRequestId, { ...providerTarget })

        expect(answer.status, JSON.stringify(answer.body)).toBe(expectedStatus)
        if (expectedStatus === 403) {
          expect(answer.body).toEqual({ error: 'medium_identity_not_verified' })
        }
        expect(gatewayFake.resourceReads(TEAMS_FIXTURE.slackChannelName)).toBeGreaterThan(0)
        await expectNoCredentialsRead(link)

        // The same decision through the owned channel checks the link once and decides.
        forgetCalls()
        gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [link.userId] }))
        const owned = await decide(await pendingApproval(link.userId), { ...providerTarget })
        expect(owned.status, JSON.stringify(owned.body)).toBe(200)
        expect(gatewayFake.secretReads(TEAMS_FIXTURE.slackSecretName)).toBe(1)
        expect(callCounts()).toEqual({ auth: 1, info: 1 })
        expect(await stateOf(link)).toEqual(keptState('now'))
      }
    )
  })
})
