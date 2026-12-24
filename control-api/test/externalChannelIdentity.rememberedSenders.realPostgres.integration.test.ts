import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { listUnlinkedSenders } from '../src/services/externalChannelPeopleService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The rows that remember an unlinked sender: what a message writes to them, and
// when an email link of the sender deletes them, and that ending the link does
// not write them back. Messages go through the
// mcp-host resolve route on real PostgreSQL; Slack is replaced at `fetch`, the
// Kubernetes API at the gateway.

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
const SENDER = 'U0REMEMBERED'
const OTHER_REF = 'channels/slack-other-fixture'
const NOT_FOUND = { status: 404, body: { error: 'medium_account_not_found' } }
const WAIT_TIMEOUT_MS = 2000

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function jsonAnswer(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

describeRealPostgres('remembered senders of External channels (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let app: express.Express
  let slackLookups: number
  let slackEmail: string

  function stubSlack(): void {
    slackLookups = 0
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith(`${slackRoot}/auth.test`)) {
        return jsonAnswer(
          { ok: true, user_id: 'U0BOT', team_id: WORKSPACE },
          { 'x-oauth-scopes': 'users:read,users:read.email' }
        )
      }
      if (!url.startsWith(`${slackRoot}/users.info`)) throw new Error(`unexpected fetch ${url}`)
      slackLookups += 1
      return jsonAnswer({
        ok: true,
        user: { id: SENDER, team_id: WORKSPACE, profile: { email: slackEmail } },
      })
    })
  }

  async function sendMessage() {
    const { token } = issueMcpHostControlJwt(
      'sandbox-recipes',
      'remembered-sender-fixture',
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
          providerChannelId: 'D0REMEMBERED',
          providerChannelType: 'im',
          providerTarget: {
            hostRef: TEAMS_FIXTURE.hostRef,
            communicationChannelNamespace: TEAMS_FIXTURE.namespace,
            communicationChannelName: TEAMS_FIXTURE.slackChannelName,
          },
        },
      })
    return { status: response.status, body: response.body as unknown }
  }

  /** The one remembered row of the sender in the receiving channel. */
  async function rememberedRow() {
    const { rows } = await pool.query(
      `SELECT attempt_count, outcome, extract(epoch FROM last_seen_at)::float8 AS last_seen
         FROM external_channel_unmatched_senders WHERE communication_channel_ref = $1`,
      [TEAMS_FIXTURE.slackRef]
    )
    expect(rows).toHaveLength(1)
    return rows[0] as { attempt_count: number; outcome: string; last_seen: number }
  }

  async function waitForBackendBlockedBy(pid: number): Promise<number> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    for (;;) {
      const { rows } = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
        [pid]
      )
      if (rows.length === 1) return rows[0]!.pid
      if (Date.now() > deadline) throw new Error('timed out waiting for the link to block')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciremembered_${randomBytes(6).toString('hex')}`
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
    stubSlack()
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setChannel(slackFixtureChannel())
    // The answer to `auth.test` is kept per bot token, so each test has its own.
    gatewayFake.setSecret(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.slackSecretName, {
      'slack-bot-token': Buffer.from(`xoxb-fixture-${randomUUID()}`).toString('base64'),
    })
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
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('attempt_count is no longer written', async () => {
    slackEmail = 'nobody@example.test'
    expect(await sendMessage()).toEqual(NOT_FOUND)
    let previous = await rememberedRow()
    expect(previous).toMatchObject({ attempt_count: 1, outcome: 'no_user_match' })

    for (let message = 1; message <= 3; message += 1) {
      expect(await sendMessage()).toEqual(NOT_FOUND)
      const current = await rememberedRow()
      expect(current.last_seen).toBeGreaterThan(previous.last_seen)
      expect(current.attempt_count).toBe(1)
      previous = current
    }
    expect(slackLookups).toBe(1)

    // A new lookup, a day later, updates the row that is already there.
    await pool.query(
      `UPDATE external_channel_unmatched_senders SET looked_up_at = now() - interval '25 hours'`
    )
    expect(await sendMessage()).toEqual(NOT_FOUND)
    expect(slackLookups).toBe(2)
    const current = await rememberedRow()
    expect(current.last_seen).toBeGreaterThan(previous.last_seen)
    expect(current.attempt_count).toBe(1)

    const source = await readFile(
      new URL('../src/services/externalChannelIdentityService.ts', import.meta.url),
      'utf8'
    )
    expect(source).toContain('INSERT INTO external_channel_unmatched_senders')
    expect(source).not.toContain('attempt_count')
  })

  it('an email link writes the identity and the account row before it deletes the remembered rows of the key', async () => {
    slackEmail = 'ana@example.test'
    const ana = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'remembered fixture')`, [
      ana,
      slackEmail,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      ana,
      TEAMS_FIXTURE.hostRef,
    ])
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [ana] }))
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders
         (communication_channel_ref, medium, provider_scope_id, provider_account_id,
          first_seen_at, last_seen_at, looked_up_at, outcome)
       VALUES ($1, 'slack', $2, $3, now(), now(), now(), 'no_user_match')`,
      [OTHER_REF, WORKSPACE, SENDER]
    )

    // A message through the other channel holds the row there, so the link stops
    // at its delete and shows what it wrote before it.
    const holder = await pool.connect()
    let linking: ReturnType<typeof sendMessage> | undefined
    try {
      await holder.query('BEGIN')
      const { rows } = await holder.query<{ pid: number }>(
        `UPDATE external_channel_unmatched_senders SET last_seen_at = now()
         RETURNING pg_backend_pid() AS pid`
      )
      expect(rows).toHaveLength(1)
      linking = sendMessage()
      const linker = await waitForBackendBlockedBy(rows[0]!.pid)
      // A row lock takes RowShareLock on its table; only a write takes this mode.
      const written = await pool.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_locks l
           JOIN pg_class c ON c.oid = l.relation
          WHERE l.pid = $1 AND l.granted AND l.mode = 'RowExclusiveLock'
            AND c.relname IN ('external_channel_identities', 'external_channel_unmatched_senders',
                              'workflow_approval_medium_accounts')
          ORDER BY c.relname`,
        [linker]
      )
      expect(written.rows.map(row => row.relname)).toEqual([
        'external_channel_identities',
        'external_channel_unmatched_senders',
        'workflow_approval_medium_accounts',
      ])
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
      await Promise.allSettled([linking])
    }

    expect(await linking).toEqual({ status: 200, body: { userId: ana } })
    expect(slackLookups).toBe(1)
    const remaining = await pool.query(`SELECT 1 FROM external_channel_unmatched_senders`)
    expect(remaining.rowCount).toBe(0)
    const links = await pool.query(
      `SELECT eci.user_id, eci.origin, account.projected
         FROM external_channel_identities eci
         JOIN workflow_approval_medium_accounts account ON account.user_id = eci.user_id
        WHERE eci.disabled_at IS NULL AND account.disabled_at IS NULL`
    )
    expect(links.rows).toEqual([{ user_id: ana, origin: 'email', projected: true }])
  })

  it('a link takes the sender off the list of senders without a link, and ending it does not bring them back', async () => {
    const listed = async () =>
      (await listUnlinkedSenders(TEAMS_FIXTURE.slackRef)).items.map(item => item.providerAccountId)
    slackEmail = 'ana@example.test'
    expect(await sendMessage()).toEqual(NOT_FOUND)
    expect(await listed()).toEqual([SENDER])

    // The user arrives, and the next daily lookup links the sender.
    const ana = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'remembered fixture')`, [
      ana,
      slackEmail,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      ana,
      TEAMS_FIXTURE.hostRef,
    ])
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [ana] }))
    await pool.query(
      `UPDATE external_channel_unmatched_senders SET looked_up_at = now() - interval '25 hours'`
    )
    expect(await sendMessage()).toEqual({ status: 200, body: { userId: ana } })
    expect(slackLookups).toBe(2)
    expect(await listed()).toEqual([])

    const accounts = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts WHERE user_id = $1 AND disabled_at IS NULL`,
      [ana]
    )
    expect(accounts.rows).toHaveLength(1)
    expect(
      await disableVerifiedMediumAccountWithTelegramAssociations({
        gateway: gatewayFake.gateway,
        userId: ana,
        accountId: accounts.rows[0]!.id,
      })
    ).toBe(true)
    const ended = await pool.query(`SELECT disabled_reason FROM external_channel_identities`)
    expect(ended.rows).toEqual([{ disabled_reason: 'user_unlink' }])
    expect(await listed()).toEqual([])

    // The next message is refused without a lookup, so it writes no row.
    expect(await sendMessage()).toEqual(NOT_FOUND)
    expect(slackLookups).toBe(2)
    expect(await listed()).toEqual([])
    const rows = await pool.query(`SELECT 1 FROM external_channel_unmatched_senders`)
    expect(rows.rowCount).toBe(0)
  })
})
