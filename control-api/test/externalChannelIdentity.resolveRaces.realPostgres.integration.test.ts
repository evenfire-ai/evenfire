import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { disableCommunicationChannelAccounts } from '../src/services/externalChannelIdentityService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Concurrent Slack sender resolves on real
// PostgreSQL, the key's unmatched rows deleted by a match and by a
// code link, and a code link that commits while a no-match lookup waits
// on `users.info`. Every resolve goes through the real mcp-host resolve
// route (`POST /workflow-approval-mediums/resolve`) with an mcp-host control
// token, as the test plan requires. The harness copies the resolve suite's Slack Web API
// fake and `db.js` binding. Each concurrent request runs on its own pool
// client: the service takes them from the shared pool, and the race helper
// checks that two distinct backends wait on the lock.
//
// The races are made deterministic in two stages. The fake parks every
// `users.info` call until all racing resolves have arrived, so each one has
// passed steps 1-3 before any writes. For the writes, a separate client holds
// a SHARE ROW EXCLUSIVE lock on the written table until both writers wait on
// it (`pg_locks`), so both insert at the same moment after the release.

const routeTestState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = routeTestState.databasePool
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

const WORKSPACE = 'T0FIXTURE1'
const SANDBOX_NS = 'sandbox-recipes'
const HOST = `${SANDBOX_NS}/caller-race`
const NS = 'channels'
const SENDER = 'U0SENDER1'
const CONV = 'D0CONV1'
const CONV2 = 'D0CONV2'
const BOT_TOKEN = 'xoxb-fixture-token'
// Every hold ends well inside the 3 s Slack fetch timeout (slackAuthTest.ts).
const WAIT_TIMEOUT_MS = 2000

type RouteResult = { status: number; body: unknown }

const NOT_FOUND: RouteResult = { status: 404, body: { error: 'medium_account_not_found' } }

function resolved(userId: string): RouteResult {
  return { status: 200, body: { userId } }
}

type SlackFake = {
  authStatus: number
  scopes: string | null
  botTeamId: string | null
  usersInfoStatus: number
  email: string | null
  senderTeamId: string | null
  authCalls: number
  usersInfoCalls: number
}

type ChannelFixture = { users: string[] }

type TableLock = { commit: () => Promise<void>; rollback: () => Promise<void> }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

async function waitFor(condition: () => Promise<boolean> | boolean, label: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describeRealPostgres('External channel identity resolve races (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousRoot: string
  let closeSlack: () => Promise<void>
  let app: express.Express
  let token: string
  const slack: SlackFake = {
    authStatus: 200,
    scopes: 'users:read,users:read.email',
    botTeamId: WORKSPACE,
    usersInfoStatus: 200,
    email: null,
    senderTeamId: WORKSPACE,
    authCalls: 0,
    usersInfoCalls: 0,
  }
  const channels = new Map<string, ChannelFixture>()
  // While `usersInfoHeld` is set, `users.info` answers are parked here and
  // sent, with the fake's state at that moment, by `releaseUsersInfo`.
  let usersInfoHeld = false
  const heldUsersInfo: Array<() => void> = []

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      const channel = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !channel) throw notFound()
      return {
        metadata: { name, namespace },
        spec: {
          hostRef: HOST,
          credentialsSecretRef: { name: `cc-${name}-credentials` },
          slackSettings: { workspaceId: WORKSPACE },
          access: { users: channel.users },
        },
      }
    },
    async getSecret() {
      return { data: { 'slack-bot-token': Buffer.from(BOT_TOKEN).toString('base64') } }
    },
    async listResource() {
      return []
    },
  } as unknown as K8sGateway

  function answerUsersInfo(res: ServerResponse, user: string | null): void {
    res.writeHead(slack.usersInfoStatus, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        ok: true,
        user: {
          id: user,
          team_id: slack.senderTeamId,
          profile: slack.email === null ? {} : { email: slack.email },
        },
      })
    )
  }

  function holdUsersInfo(): void {
    usersInfoHeld = true
  }

  function releaseUsersInfo(): void {
    usersInfoHeld = false
    for (const answer of heldUsersInfo.splice(0)) answer()
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecirace_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        gateway,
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
    token = issueMcpHostControlJwt(SANDBOX_NS, 'caller-race', [HOST], {
      scopes: ['workflow:approval:resolve'],
    }).token

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid')
      if (url.pathname === '/api/auth.test') {
        slack.authCalls += 1
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (slack.scopes !== null) headers['x-oauth-scopes'] = slack.scopes
        res.writeHead(slack.authStatus, headers)
        res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: slack.botTeamId }))
        return
      }
      if (url.pathname === '/api/users.info') {
        slack.usersInfoCalls += 1
        const user = url.searchParams.get('user')
        if (usersInfoHeld) {
          heldUsersInfo.push(() => answerUsersInfo(res, user))
          return
        }
        answerUsersInfo(res, user)
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
    closeSlack = () => new Promise(resolve => server.close(() => resolve()))
  })

  afterAll(async () => {
    try {
      releaseUsersInfo()
      config.workflowApprovalSlackApiRoot = previousRoot
      await closeSlack?.()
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
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, users CASCADE`
    )
    Object.assign(slack, {
      authStatus: 200,
      scopes: 'users:read,users:read.email',
      botTeamId: WORKSPACE,
      usersInfoStatus: 200,
      email: null,
      senderTeamId: WORKSPACE,
      authCalls: 0,
      usersInfoCalls: 0,
    })
    channels.clear()
    usersInfoHeld = false
    heldUsersInfo.length = 0
  })

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'race fixture')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
    return id
  }

  function addChannel(name: string, users: string[]): string {
    channels.set(`${NS}/${name}`, { users })
    return `${NS}/${name}`
  }

  /** One message through the real resolve route; the request is sent now. */
  function resolve(channelName: string, options: { conv?: string } = {}): Promise<RouteResult> {
    return request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send({
        providerIdentity: {
          medium: 'slack',
          providerUserId: SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: options.conv ?? CONV,
          providerChannelType: 'im',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: NS,
            communicationChannelName: channelName,
          },
        },
      })
      .then(response => ({ status: response.status, body: response.body as unknown }))
  }

  async function identities() {
    const { rows } = await pool.query(
      `SELECT user_id, origin, disabled_reason, disabled_at IS NULL AS active
         FROM external_channel_identities ORDER BY created_at`
    )
    return rows as Array<{
      user_id: string
      origin: string
      disabled_reason: string | null
      active: boolean
    }>
  }

  async function accounts() {
    const { rows } = await pool.query(
      `SELECT user_id, provider_channel_id, communication_channel_ref, projected,
              disabled_at IS NULL AS active
         FROM workflow_approval_medium_accounts
        ORDER BY communication_channel_ref, provider_channel_id`
    )
    return rows as Array<{
      user_id: string
      provider_channel_id: string
      communication_channel_ref: string
      projected: boolean
      active: boolean
    }>
  }

  async function unmatched() {
    const { rows } = await pool.query(
      `SELECT communication_channel_ref, attempt_count
         FROM external_channel_unmatched_senders ORDER BY communication_channel_ref`
    )
    return rows as Array<{
      communication_channel_ref: string
      attempt_count: number
    }>
  }

  async function codeLink(userId: string, channelName: string) {
    const session = await createMediumLinkSession({
      userId,
      medium: 'slack',
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: `${NS}/${channelName}`,
    })
    return confirmMediumLinkSessionFromReader({
      nonce: session.nonce,
      identity: {
        medium: 'slack',
        providerUserId: SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: CONV,
        communicationChannelRef: `${NS}/${channelName}`,
      },
    })
  }

  /**
   * Locks `table` on a separate client. SHARE ROW EXCLUSIVE parks writers
   * only; ACCESS EXCLUSIVE also parks plain reads of the table.
   */
  async function lockTable(
    table: string,
    mode: 'SHARE ROW EXCLUSIVE' | 'ACCESS EXCLUSIVE' = 'SHARE ROW EXCLUSIVE'
  ): Promise<TableLock> {
    const client: PoolClient = await pool.connect()
    let open = true
    const end = async (statement: 'COMMIT' | 'ROLLBACK') => {
      if (!open) return
      open = false
      try {
        await client.query(statement)
      } finally {
        client.release()
      }
    }
    try {
      await client.query('BEGIN')
      await client.query(`LOCK TABLE ${table} IN ${mode} MODE`)
    } catch (err) {
      await end('ROLLBACK')
      throw err
    }
    return { commit: () => end('COMMIT'), rollback: () => end('ROLLBACK') }
  }

  /** Backend pids of this database waiting for a lock on `table`. */
  async function lockWaiters(table: string): Promise<number[]> {
    const { rows } = await pool.query<{ pid: number }>(
      `SELECT l.pid
         FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE c.relname = $1 AND NOT l.granted AND a.datname = current_database()
        ORDER BY l.pid`,
      [table]
    )
    return rows.map(row => row.pid)
  }

  /** Backend pids of this database waiting for any lock (relation, row or transaction). */
  async function lockWaitingBackends(): Promise<number[]> {
    const { rows } = await pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
        ORDER BY pid`
    )
    return rows.map(row => row.pid)
  }

  async function seedIdentity(userId: string): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'slack', $2, $3, 'email')`,
      [userId, WORKSPACE, SENDER]
    )
  }

  async function seedRow(userId: string, ref: string, conv: string): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'slack', $2, $3, $4, $5, now())`,
      [userId, SENDER, WORKSPACE, conv, ref]
    )
  }

  /**
   * I1: no active Slack identity without an active Slack row of its key. I2
   * (part): no active Slack row without an active identity of its key.
   */
  async function identityRowViolations(): Promise<string[]> {
    const violations: string[] = []
    const i1 = await pool.query(
      `SELECT eci.id FROM external_channel_identities eci
        WHERE eci.medium = 'slack' AND eci.disabled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM workflow_approval_medium_accounts w
             WHERE w.medium = 'slack' AND w.provider_workspace_id = eci.provider_scope_id
               AND w.provider_user_id = eci.provider_account_id AND w.disabled_at IS NULL)`
    )
    if ((i1.rowCount ?? 0) > 0) violations.push('I1: active identity without an active row')
    const i2 = await pool.query(
      `SELECT w.id FROM workflow_approval_medium_accounts w
        WHERE w.medium = 'slack' AND w.disabled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM external_channel_identities eci
             WHERE eci.medium = 'slack' AND eci.provider_scope_id = w.provider_workspace_id
               AND eci.provider_account_id = w.provider_user_id AND eci.disabled_at IS NULL)`
    )
    if ((i2.rowCount ?? 0) > 0) violations.push('I2: active row without an active identity')
    return violations
  }

  /**
   * Starts every resolve at once, parks their `users.info` calls until all
   * arrived, then lets them write together: the written table is locked on a
   * separate client until every resolve waits on it. Returns the results and
   * the waiting backend pids (one per pool client).
   */
  async function race(
    calls: Array<() => Promise<RouteResult>>,
    writtenTable: string
  ): Promise<{ results: RouteResult[]; waiters: number[] }> {
    holdUsersInfo()
    const pending = calls.map(call => call())
    const settled = Promise.allSettled(pending)
    let lock: TableLock | null = null
    try {
      await waitFor(() => heldUsersInfo.length === calls.length, 'users.info arrivals')
      lock = await lockTable(writtenTable)
      releaseUsersInfo()
      let waiters: number[] = []
      await waitFor(async () => {
        waiters = await lockWaiters(writtenTable)
        return waiters.length === calls.length
      }, `${calls.length} writers waiting on ${writtenTable}`)
      await lock.commit()
      return { results: await Promise.all(pending), waiters }
    } finally {
      releaseUsersInfo()
      await lock?.rollback()
      await settled
    }
  }

  it('concurrent first messages through channels A and B that match write one identity and two account rows', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'

    const { results, waiters } = await race(
      [() => resolve('slack-a'), () => resolve('slack-b')],
      'external_channel_identities'
    )

    expect(results).toEqual([resolved(ana), resolved(ana)])
    expect(new Set(waiters).size).toBe(2)
    expect(slack.usersInfoCalls).toBe(2)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect(await accounts()).toEqual([
      {
        user_id: ana,
        provider_channel_id: CONV,
        communication_channel_ref: 'channels/slack-a',
        projected: true,
        active: true,
      },
      {
        user_id: ana,
        provider_channel_id: CONV,
        communication_channel_ref: 'channels/slack-b',
        projected: true,
        active: true,
      },
    ])
    expect(await unmatched()).toEqual([])
  })

  it('concurrent first messages through channels A and B with no match write one unmatched row per channel', async () => {
    addChannel('slack-a', [])
    addChannel('slack-b', [])
    slack.email = 'nobody@example.test'

    const { results, waiters } = await race(
      [() => resolve('slack-a'), () => resolve('slack-b')],
      'external_channel_unmatched_senders'
    )

    expect(results).toEqual([NOT_FOUND, NOT_FOUND])
    expect(new Set(waiters).size).toBe(2)
    expect(slack.usersInfoCalls).toBe(2)
    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 1,
      },
      {
        communication_channel_ref: 'channels/slack-b',
        attempt_count: 1,
      },
    ])
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
  })

  it('concurrent messages through one channel with no match write one unmatched row counted twice after two lookups', async () => {
    addChannel('slack-a', [])
    slack.email = 'nobody@example.test'

    const { results, waiters } = await race(
      [() => resolve('slack-a'), () => resolve('slack-a')],
      'external_channel_unmatched_senders'
    )

    expect(results).toEqual([NOT_FOUND, NOT_FOUND])
    expect(new Set(waiters).size).toBe(2)
    expect(slack.usersInfoCalls).toBe(2)
    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 2,
      },
    ])
    expect(await identities()).toEqual([])
  })

  it('an email match through A deletes the unmatched rows of the key in every channel', async () => {
    addChannel('slack-a', [])
    addChannel('slack-b', [])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(NOT_FOUND)
    await expect(resolve('slack-b')).resolves.toEqual(NOT_FOUND)
    expect((await unmatched()).map(row => row.communication_channel_ref)).toEqual([
      'channels/slack-a',
      'channels/slack-b',
    ])

    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    await pool.query(
      `UPDATE external_channel_unmatched_senders
          SET looked_up_at = now() - interval '25 hours'
        WHERE communication_channel_ref = 'channels/slack-a'`
    )
    await expect(resolve('slack-a')).resolves.toEqual(resolved(ana))
    expect(slack.usersInfoCalls).toBe(3)

    expect(await unmatched()).toEqual([])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])

    // A later message through B, from a conversation with no account row,
    // resolves through the identity (step 2) without a lookup.
    await expect(resolve('slack-b', { conv: CONV2 })).resolves.toEqual(resolved(ana))
    expect(slack.usersInfoCalls).toBe(3)
    expect(await unmatched()).toEqual([])
  })

  it('a code link deletes the unmatched rows of the key in every channel', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'nobody@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(NOT_FOUND)
    await expect(resolve('slack-b')).resolves.toEqual(NOT_FOUND)
    expect((await unmatched()).map(row => row.communication_channel_ref)).toEqual([
      'channels/slack-a',
      'channels/slack-b',
    ])

    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })

    expect(await unmatched()).toEqual([])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: null, active: true },
    ])

    await expect(resolve('slack-b', { conv: CONV2 })).resolves.toEqual(resolved(ana))
    expect(slack.usersInfoCalls).toBe(2)
    expect(await unmatched()).toEqual([])
  })

  it('a code link committed while a no-match lookup waits leaves one unmatched row; the next message resolves through step 2', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'nobody@example.test'

    holdUsersInfo()
    const pending = resolve('slack-a')
    const settled = Promise.allSettled([pending])
    try {
      await waitFor(() => heldUsersInfo.length === 1, 'users.info arrival')
      expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
      expect(await identities()).toEqual([
        { user_id: ana, origin: 'code', disabled_reason: null, active: true },
      ])
      releaseUsersInfo()
      await expect(pending).resolves.toEqual(NOT_FOUND)
    } finally {
      releaseUsersInfo()
      await settled
    }

    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 1,
      },
    ])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: null, active: true },
    ])

    // The next message through A, from a conversation with no account row,
    // reads the identity before the unmatched row: 200, no lookup, and the
    // row's count is unchanged.
    await expect(resolve('slack-a', { conv: CONV2 })).resolves.toEqual(resolved(ana))
    expect(slack.usersInfoCalls).toBe(1)
    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 1,
      },
    ])
    expect((await accounts()).map(row => [row.provider_channel_id, row.projected])).toEqual([
      [CONV, false],
      [CONV2, true],
    ])
  })

  it('an email match whose key is code-linked and admin-unlinked while users.info waits answers 403 when the matched user cannot access the receiving channel, with nothing written', async () => {
    await insertUser('ana@example.test')
    const bob = await insertUser('bob@example.test')
    addChannel('slack-a', [])
    addChannel('slack-b', [bob])
    slack.email = 'ana@example.test'

    holdUsersInfo()
    const pending = resolve('slack-a')
    const settled = Promise.allSettled([pending])
    try {
      await waitFor(() => heldUsersInfo.length === 1, 'users.info arrival')
      expect(await codeLink(bob, 'slack-b')).toMatchObject({ ok: true })
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM workflow_approval_medium_accounts WHERE user_id = $1 AND disabled_at IS NULL`,
        [bob]
      )
      expect(rows).toHaveLength(1)
      await expect(
        disableVerifiedMediumAccount({ userId: bob, accountId: rows[0]!.id })
      ).resolves.toBe(true)
      expect(await identities()).toEqual([
        { user_id: bob, origin: 'code', disabled_reason: 'admin_removal', active: false },
      ])
      releaseUsersInfo()
      // The access read runs before the link transaction, so the matched
      // user's missing access answers 403 before the unlink reason is read.
      await expect(pending).resolves.toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
    } finally {
      releaseUsersInfo()
      await settled
    }

    expect(slack.usersInfoCalls).toBe(1)
    expect(await identities()).toEqual([
      { user_id: bob, origin: 'code', disabled_reason: 'admin_removal', active: false },
    ])
    expect(
      (await accounts()).map(row => [row.user_id, row.communication_channel_ref, row.active])
    ).toEqual([[bob, 'channels/slack-b', false]])
  })

  it('an email match whose user is made non-active while its access read waits answers 403 with no identity and no row', async () => {
    const ana = await insertUser('ana@example.test')
    const retirer = await insertUser('retirer@example.test')
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture retirement')
       RETURNING id`,
      [retirer, ana]
    )
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'

    holdUsersInfo()
    const pending = resolve('slack-a')
    const settled = Promise.allSettled([pending])
    let lock: TableLock | null = null
    try {
      await waitFor(() => heldUsersInfo.length === 1, 'users.info arrival')
      // The access read lists the user's agents from user_agents
      // (getUserAgents); ACCESS EXCLUSIVE parks that read.
      lock = await lockTable('user_agents', 'ACCESS EXCLUSIVE')
      releaseUsersInfo()
      await waitFor(
        async () => (await lockWaiters('user_agents')).length > 0,
        'access read waiting on user_agents'
      )
      // Parked in the access read after the email match: nothing written yet.
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
      await pool.query(
        `UPDATE users
            SET lifecycle_state = 'retired', retired_at = now(),
                retirement_reason = 'fixture retirement', retired_by_type = 'platform_user',
                retired_by_desktop_user_id = $2, retirement_operation_id = $3
          WHERE id = $1`,
        [ana, retirer, operation.rows[0]!.id]
      )
      await lock.commit()
      await expect(pending).resolves.toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
    } finally {
      releaseUsersInfo()
      await lock?.rollback()
      await settled
    }

    expect(slack.usersInfoCalls).toBe(1)
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
  })

  it("two concurrent deletes of the channels holding the key's only rows disable the identity", async () => {
    const ana = await insertUser('ana@example.test')
    await seedIdentity(ana)
    await seedRow(ana, `${NS}/slack-a`, CONV)
    await seedRow(ana, `${NS}/slack-b`, CONV2)

    // Both deletes park at the unmatched-row DELETE, after their row UPDATE
    // and before the identity statements.
    const lock = await lockTable('external_channel_unmatched_senders')
    const deletes = [
      disableCommunicationChannelAccounts(`${NS}/slack-a`),
      disableCommunicationChannelAccounts(`${NS}/slack-b`),
    ]
    const settled = Promise.allSettled(deletes)
    try {
      await waitFor(
        async () => (await lockWaiters('external_channel_unmatched_senders')).length === 2,
        'both deletes past their row update'
      )
      await lock.commit()
      await expect(Promise.all(deletes)).resolves.toEqual([1, 1])
    } finally {
      await lock.rollback()
      await settled
    }

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: 'channel_deleted', active: false },
    ])
    expect((await accounts()).map(row => row.active)).toEqual([false, false])
    expect(await identityRowViolations()).toEqual([])
  })

  it('a projection holding the identity while channel A is deleted commits its row and the identity stays', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    await seedIdentity(ana)
    await seedRow(ana, `${NS}/slack-a`, CONV)

    // An uncommitted copy of the row the projection writes makes its insert
    // wait while it holds the identity FOR SHARE.
    const blocker: PoolClient = await pool.connect()
    let open = true
    const endBlocker = async () => {
      if (!open) return
      open = false
      try {
        await blocker.query('ROLLBACK')
      } finally {
        blocker.release()
      }
    }
    await blocker.query('BEGIN')
    await blocker.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, projected)
       VALUES ($1, 'slack', $2, $3, $4, $5, now(), true)`,
      [ana, SENDER, WORKSPACE, CONV2, `${NS}/slack-b`]
    )
    const message = resolve('slack-b', { conv: CONV2 })
    const deletion = (async () => {
      await waitFor(
        async () => (await lockWaitingBackends()).length === 1,
        'projection insert waiting'
      )
      return disableCommunicationChannelAccounts(`${NS}/slack-a`)
    })()
    const settled = Promise.allSettled([message, deletion])
    try {
      await waitFor(
        async () => (await lockWaitingBackends()).length === 2,
        'delete waiting on the identity the projection holds'
      )
      await endBlocker()
      await expect(message).resolves.toEqual(resolved(ana))
      await expect(deletion).resolves.toBe(1)
    } finally {
      await endBlocker()
      await settled
    }

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect(
      (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
    ).toEqual([
      ['channels/slack-a', false, false],
      ['channels/slack-b', true, true],
    ])
    expect(await identityRowViolations()).toEqual([])
  })

  it('a projection that waits on the identity a channel delete holds writes nothing and answers 404', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    await seedIdentity(ana)
    await seedRow(ana, `${NS}/slack-a`, CONV)

    // The delete parks at its identity UPDATE, holding the identity FOR UPDATE.
    const lock = await lockTable('external_channel_identities')
    const deletion = disableCommunicationChannelAccounts(`${NS}/slack-a`)
    let message: Promise<RouteResult> | null = null
    const settled = Promise.allSettled([deletion])
    try {
      await waitFor(
        async () => (await lockWaiters('external_channel_identities')).length === 1,
        'delete waiting at its identity update'
      )
      message = resolve('slack-b', { conv: CONV2 })
      await waitFor(
        async () => (await lockWaitingBackends()).length === 2,
        'projection waiting on the identity'
      )
      await lock.commit()
      await expect(deletion).resolves.toBe(1)
      await expect(message).resolves.toEqual(NOT_FOUND)
    } finally {
      await lock.rollback()
      await settled
      if (message) await Promise.allSettled([message])
    }

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: 'channel_deleted', active: false },
    ])
    expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
      ['channels/slack-a', false],
    ])
    expect(await identityRowViolations()).toEqual([])
  })
})
