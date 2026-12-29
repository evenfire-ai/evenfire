import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createAdminTracingRouter } from '../src/routes/admin/tracing/index.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { endEmailLink } from '../src/services/externalChannelEmailLinkRecheck.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { GovernedEventReadService } from '../src/services/tracing/governedEventReadService.js'
import { PostgresGovernedEventReadRepository } from '../src/services/tracing/postgresGovernedEventReadRepository.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The administrative event of an ended email link, on real PostgreSQL: one per
// end, readable through the administrative events query, and none when the end
// rolls back. Slack is replaced at `fetch`, the Kubernetes API at the gateway.
// The failures of the append and of the commit are raised by PostgreSQL
// triggers the tests create, so the transaction under test is the real one.

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))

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
const SENDER = 'U0ENDEVENT'
const CONVERSATION = 'D0ENDEVENT'
const MEMBER_EMAIL = 'member@example.test'
const NOBODYS_EMAIL = 'nobody@example.test'
const KEY = { providerScopeId: WORKSPACE, providerAccountId: SENDER }
const APPEND_REFUSED = 'fixture refuses the administrative event'
const COMMIT_REFUSED = 'fixture refuses the commit'

type SlackUser = { email: string; is_restricted?: boolean }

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

function slackAdapter() {
  const adapter = externalChannelMediumAdapterFor('slack')
  if (!adapter) throw new Error('no Slack adapter')
  return adapter
}

describeRealPostgres('administrative event of an ended email link (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let app: express.Express
  let slackUser: SlackUser
  let usersInfoCalls: number

  function stubSlack(): void {
    usersInfoCalls = 0
    slackUser = { email: MEMBER_EMAIL }
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const answer = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-oauth-scopes': 'users:read,users:read.email',
          },
        })
      if (String(input).startsWith(`${slackRoot}/auth.test`)) {
        return answer({ ok: true, user_id: 'U0BOT', team_id: WORKSPACE })
      }
      if (String(input).startsWith(`${slackRoot}/users.info`)) {
        usersInfoCalls += 1
        const { email, ...flags } = slackUser
        return answer({
          ok: true,
          user: {
            id: url.searchParams.get('user'),
            team_id: WORKSPACE,
            ...flags,
            profile: { email },
          },
        })
      }
      throw new Error(`unexpected request ${url.pathname}`)
    })
  }

  async function sendMessage() {
    const { token } = issueMcpHostControlJwt(
      'sandbox-recipes',
      'end-event-fixture',
      [TEAMS_FIXTURE.hostRef],
      { scopes: ['workflow:approval:resolve'] }
    )
    const response = await request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send({
        providerIdentity: {
          medium: 'slack',
          providerUserId: SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: CONVERSATION,
          providerChannelType: 'im',
          providerTarget: {
            hostRef: TEAMS_FIXTURE.hostRef,
            communicationChannelNamespace: TEAMS_FIXTURE.namespace,
            communicationChannelName: TEAMS_FIXTURE.slackChannelName,
          },
        },
      })
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  async function identity(identityId: string) {
    const { rows } = await pool.query(
      `SELECT origin, disabled_reason, disabled_at IS NULL AS active,
              email_checked_at < now() - interval '1 day' AS due
         FROM external_channel_identities WHERE id = $1`,
      [identityId]
    )
    return rows[0] as Record<string, unknown>
  }

  async function activeAccounts(userId: string): Promise<number> {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    return rows[0]!.count
  }

  /** The events that name the identity. The table is append-only, so no test clears it. */
  async function eventsOf(identityId: string) {
    const { rows } = await pool.query(
      `SELECT event_id, event_kind, action, outcome, target_type, target_user_id::text,
              operator_sub, payload_metadata
         FROM administrative_events WHERE target_ref = $1`,
      [`external_channel_identity:${identityId}`]
    )
    return rows as Array<Record<string, unknown>>
  }

  /** Links the member by the first message, then moves the check back past the period. */
  async function dueEmailLink(): Promise<{ userId: string; identityId: string }> {
    const userId = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'end event member')`, [
      userId,
      MEMBER_EMAIL,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      TEAMS_FIXTURE.hostRef,
    ])
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [userId] }))
    expect(await sendMessage()).toEqual({ status: 200, body: { userId } })
    const { rows } = await pool.query<{ id: string }>(
      `UPDATE external_channel_identities SET email_checked_at = now() - interval '25 hours'
        WHERE user_id = $1 AND origin = 'email' RETURNING id`,
      [userId]
    )
    expect(rows).toHaveLength(1)
    expect(await activeAccounts(userId)).toBe(1)
    usersInfoCalls = 0
    return { userId, identityId: rows[0]!.id }
  }

  function endLink(link: { userId: string; identityId: string }) {
    return endEmailLink({
      adapter: slackAdapter(),
      key: KEY,
      identityId: link.identityId,
      userId: link.userId,
      outcome: { kind: 'email_changed', providerEmail: NOBODYS_EMAIL },
    })
  }

  /** How often a fixture trigger ran. Sequences keep their value across a rollback. */
  async function triggerRuns(sequence: 'fixture_appends' | 'fixture_commits'): Promise<number> {
    const { rows } = await pool.query<{ runs: number }>(
      `SELECT CASE WHEN is_called THEN last_value::int ELSE 0 END AS runs FROM ${sequence}`
    )
    return rows[0]!.runs
  }

  async function dropFixtureTriggers(): Promise<void> {
    await pool.query(`
      DROP TRIGGER IF EXISTS fixture_event_append ON administrative_events;
      DROP TRIGGER IF EXISTS fixture_end_commit ON external_channel_identities;
      ALTER SEQUENCE fixture_appends RESTART;
      ALTER SEQUENCE fixture_commits RESTART;
    `)
  }

  /** The event is inserted, then its statement fails. */
  async function refuseAppend(): Promise<void> {
    await pool.query(`
      CREATE TRIGGER fixture_event_append AFTER INSERT ON administrative_events
        FOR EACH ROW EXECUTE FUNCTION fixture_event_append('refuse')`)
  }

  /** Every statement of the end passes, the event's included, and COMMIT fails. */
  async function refuseCommit(): Promise<void> {
    await pool.query(`
      CREATE TRIGGER fixture_event_append AFTER INSERT ON administrative_events
        FOR EACH ROW EXECUTE FUNCTION fixture_event_append('count');
      CREATE CONSTRAINT TRIGGER fixture_end_commit AFTER UPDATE ON external_channel_identities
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.disabled_at IS NOT NULL)
        EXECUTE FUNCTION fixture_end_commit()`)
  }

  async function expectNothingWritten(link: { userId: string; identityId: string }) {
    expect(await identity(link.identityId)).toEqual({
      origin: 'email',
      disabled_reason: null,
      active: true,
      due: true,
    })
    expect(await activeAccounts(link.userId)).toBe(1)
    expect(await eventsOf(link.identityId)).toEqual([])
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciendevent_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    await pool.query(`
      CREATE SEQUENCE fixture_appends;
      CREATE SEQUENCE fixture_commits;
      CREATE FUNCTION fixture_event_append() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('fixture_appends');
        IF TG_ARGV[0] = 'refuse' THEN RAISE EXCEPTION '${APPEND_REFUSED}'; END IF;
        RETURN NULL;
      END $$;
      CREATE FUNCTION fixture_end_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('fixture_commits');
        RAISE EXCEPTION '${COMMIT_REFUSED}';
      END $$;
    `)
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
    await dropFixtureTriggers()
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, user_notification_preferences,
                user_agents, rate_limit_buckets, users CASCADE`
    )
    stubSlack()
    gatewayFake = createTeamsGatewayFake()
    // The auth.test answer is cached per token: a token of its own keeps each
    // test's calls apart.
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.slackSecretName,
      unusedBotTokenSecret()
    )
    app = express()
    app.use(express.json())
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
    app.use(
      createAdminTracingRouter({
        read: async query => {
          const client = await pool.connect()
          try {
            return await new GovernedEventReadService(
              new PostgresGovernedEventReadRepository(client)
            ).read(query)
          } finally {
            client.release()
          }
        },
      })
    )
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await dropFixtureTriggers()
  })

  describe('one administrative event per end, none on rollback', () => {
    it.each([
      ['email_changed', { email: NOBODYS_EMAIL }],
      ['not_email_linkable', { email: MEMBER_EMAIL, is_restricted: true }],
    ] as const)('an end with reason %s writes one event', async (reasonCode, answer) => {
      const link = await dueEmailLink()
      slackUser = answer

      expect(await sendMessage()).toEqual({
        status: 404,
        body: { error: 'medium_account_not_found' },
      })

      expect(usersInfoCalls).toBe(1)
      expect(await identity(link.identityId)).toMatchObject({
        disabled_reason: 'email_revalidation',
        active: false,
      })
      const events = await eventsOf(link.identityId)
      expect(events).toEqual([
        {
          event_id: expect.any(String),
          event_kind: 'service_action',
          action: 'external_channel_link_ended',
          outcome: 'committed',
          target_type: 'external_channel_identity',
          target_user_id: link.userId,
          operator_sub: null,
          payload_metadata: { reason_code: reasonCode, resource_class: 'slack' },
        },
      ])

      // The next message finds the key ended: no second lookup and no second event.
      expect((await sendMessage()).status).toBe(404)
      expect(usersInfoCalls).toBe(1)
      expect(await eventsOf(link.identityId)).toEqual(events)
    })

    it('the administrative events query finds the event by its action and by its target type', async () => {
      const ended = await dueEmailLink()
      expect(await endLink(ended)).toBe('ended')
      const [event] = await eventsOf(ended.identityId)
      const window = {
        families: 'administrative',
        occurredFrom: new Date(Date.now() - 60 * 60_000).toISOString(),
        occurredTo: new Date(Date.now() + 60 * 60_000).toISOString(),
        limit: '200',
      }
      const find = async (filter: Record<string, string>) => {
        const response = await request(app)
          .get('/admin/tracing/events')
          .query({ ...window, ...filter })
        expect(response.status, JSON.stringify(response.body)).toBe(200)
        return response.body.events as Array<Record<string, unknown>>
      }

      const matching: Array<Record<string, string>> = [
        { action: 'external_channel_link_ended' },
        { targetType: 'external_channel_identity' },
      ]
      for (const filter of matching) {
        const found = await find(filter)
        expect(found.filter(row => row.eventId === event!.event_id)).toEqual([
          expect.objectContaining({
            eventFamily: 'administrative',
            targetType: 'external_channel_identity',
            targetRef: `external_channel_identity:${ended.identityId}`,
          }),
        ])
      }
      // The filters select: neither another action nor another target type returns it.
      const others: Array<Record<string, string>> = [
        { action: 'permission_revoke' },
        { targetType: 'permission' },
      ]
      for (const filter of others) {
        const found = await find(filter)
        expect(found.map(row => row.eventId)).not.toContain(event!.event_id)
      }
    })

    it('a refused append answers 5xx and leaves the link active and due', async () => {
      const link = await dueEmailLink()
      slackUser = { email: NOBODYS_EMAIL }
      await refuseAppend()

      expect((await sendMessage()).status).toBe(500)

      expect(usersInfoCalls).toBe(1)
      expect(await triggerRuns('fixture_appends')).toBe(1)
      await expectNothingWritten(link)

      // Only the append stood in the way: the next message checks and ends the link.
      await dropFixtureTriggers()
      expect((await sendMessage()).status).toBe(404)
      expect(usersInfoCalls).toBe(2)
      expect(await eventsOf(link.identityId)).toHaveLength(1)
    })

    it('a failure at COMMIT answers 5xx and leaves the link active and due', async () => {
      const link = await dueEmailLink()
      slackUser = { email: NOBODYS_EMAIL }
      await refuseCommit()

      expect((await sendMessage()).status).toBe(500)

      expect(usersInfoCalls).toBe(1)
      // The event was inserted before COMMIT and went with the rollback.
      expect(await triggerRuns('fixture_appends')).toBe(1)
      expect(await triggerRuns('fixture_commits')).toBe(1)
      await expectNothingWritten(link)

      await dropFixtureTriggers()
      expect((await sendMessage()).status).toBe(404)
      expect(usersInfoCalls).toBe(2)
      expect(await eventsOf(link.identityId)).toHaveLength(1)
    })

    it.each([
      ['the append', refuseAppend, APPEND_REFUSED, { appends: 1, commits: 0 }],
      ['COMMIT', refuseCommit, COMMIT_REFUSED, { appends: 1, commits: 1 }],
    ] as const)(
      'the end passes on the error of %s and can run again',
      async (_step, refuse, message, runs) => {
        const link = await dueEmailLink()
        await refuse()

        await expect(endLink(link)).rejects.toThrow(message)

        expect({
          appends: await triggerRuns('fixture_appends'),
          commits: await triggerRuns('fixture_commits'),
        }).toEqual(runs)
        await expectNothingWritten(link)

        await dropFixtureTriggers()
        expect(await endLink(link)).toBe('ended')
        expect(await activeAccounts(link.userId)).toBe(0)
        expect(await eventsOf(link.identityId)).toHaveLength(1)
      }
    )
  })
})
