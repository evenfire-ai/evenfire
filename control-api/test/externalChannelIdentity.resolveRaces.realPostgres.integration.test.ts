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
import type { Logger } from '../src/observability/logger.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS } from '../src/services/advisoryLockClasses.js'
import { disableCommunicationChannelAccounts } from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Concurrent Slack sender resolves on real
// PostgreSQL, the key's unmatched rows deleted by a match and by a
// code link, a code link that commits while a no-match lookup waits
// on `users.info`, and a user's email change that commits between the email
// match and the link. Every resolve goes through the real mcp-host resolve
// route (`POST /workflow-approval-mediums/resolve`) with an mcp-host control
// token, as the test plan requires. The harness copies the resolve suite's Slack Web API
// fake, `db.js` binding and capture of the identity service's logger. Each concurrent request runs on its own pool
// client: the service takes them from the shared pool, and the race helper
// checks that two distinct backends wait on the lock.
//
// The races are made deterministic in two stages. The fake parks every
// `users.info` call until all racing resolves have arrived, so each one has
// passed steps 1-3 before any writes. For the writes, a separate client holds
// a SHARE ROW EXCLUSIVE lock on the written table until both writers wait on
// it (`pg_locks`), so both insert at the same moment after the release. Two
// email links of one key do not both reach the insert: one waits there and the
// other waits for the key lock that the first one holds.

const routeTestState = vi.hoisted(() => ({
  databasePool: null as unknown,
  identityLogger: null as Logger | null,
}))

// The service's own child logger, kept so a test can read what it logs.
vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'external-channel-identity') {
      routeTestState.identityLogger = child as unknown as Logger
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
  botToken: string
  authCalls: number
  usersInfoCalls: number
}

type ChannelFixture = { users: string[] }

type TableLock = { commit: () => Promise<void>; rollback: () => Promise<void> }

type OpenTransaction = TableLock & { client: PoolClient; pid: number }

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
    botToken: '',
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
      return { data: { 'slack-bot-token': Buffer.from(slack.botToken).toString('base64') } }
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
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, users CASCADE`
    )
    Object.assign(slack, {
      authStatus: 200,
      scopes: 'users:read,users:read.email',
      botTeamId: WORKSPACE,
      usersInfoStatus: 200,
      email: null,
      senderTeamId: WORKSPACE,
      // The service keeps an `auth.test` answer per token for a minute.
      botToken: `xoxb-fixture-${randomUUID()}`,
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
      adapter: slackChannelMediumAdapter,
    })
  }

  /** A transaction left open on its own client until `commit` or `rollback`. */
  async function openTransaction(): Promise<OpenTransaction> {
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
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)
      return {
        client,
        pid: rows[0]!.pid,
        commit: () => end('COMMIT'),
        rollback: () => end('ROLLBACK'),
      }
    } catch (err) {
      await end('ROLLBACK')
      throw err
    }
  }

  /**
   * Locks `table` on a separate client. SHARE ROW EXCLUSIVE parks writers
   * only; ACCESS EXCLUSIVE also parks plain reads of the table.
   */
  async function lockTable(
    table: string,
    mode: 'SHARE ROW EXCLUSIVE' | 'ACCESS EXCLUSIVE' = 'SHARE ROW EXCLUSIVE'
  ): Promise<TableLock> {
    const transaction = await openTransaction()
    try {
      await transaction.client.query(`LOCK TABLE ${table} IN ${mode} MODE`)
    } catch (err) {
      await transaction.rollback()
      throw err
    }
    return transaction
  }

  /** Backend pids of this database waiting for the lock of an identity key. */
  async function keyLockWaiters(): Promise<number[]> {
    const { rows } = await pool.query<{ pid: number }>(
      `SELECT l.pid
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.classid = $1::bigint::oid AND NOT l.granted
          AND a.datname = current_database()
        ORDER BY l.pid`,
      [EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS]
    )
    return rows.map(row => row.pid)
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

  /** Backend pids of this database that wait for a lock the backend `pid` holds. */
  async function blockedBy(pid: number): Promise<number[]> {
    const { rows } = await pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
        ORDER BY pid`,
      [pid]
    )
    return rows.map(row => row.pid)
  }

  // An email link checked now: a resolve asks the provider nothing about it.
  async function seedIdentity(userId: string): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
       VALUES ($1, 'slack', $2, $3, 'email', now())`,
      [userId, WORKSPACE, SENDER]
    )
  }

  async function seedRow(
    userId: string,
    ref: string,
    conv: string,
    db: Pick<PoolClient, 'query'> = pool
  ): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'slack', $2, $3, $4, $5, now())
       RETURNING id`,
      [userId, SENDER, WORKSPACE, conv, ref]
    )
    return rows[0]!.id
  }

  /**
   * An uncommitted copy of the projected row of `CONV` on `ref`: the production
   * insert of that row waits until the returned transaction ends.
   */
  async function holdRowInsert(userId: string, ref: string): Promise<OpenTransaction> {
    const holder = await openTransaction()
    try {
      await holder.client.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at, projected)
         VALUES ($1, 'slack', $2, $3, $4, $5, now(), true)`,
        [userId, SENDER, WORKSPACE, CONV, ref]
      )
    } catch (err) {
      await holder.rollback()
      throw err
    }
    return holder
  }

  /**
   * Runs `link` (which writes the row of `CONV` on slack-a) so that it loses
   * the identity insert to a concurrent link of the same user, and unlinks the
   * key while `link` waits at its own row insert. Both outcomes of the unlink
   * are accepted before the release: waiting on `link`, or done.
   */
  async function linkLosesInsertThenUnlink<T>(
    userId: string,
    link: () => Promise<T>
  ): Promise<{ linked: T; unlinked: boolean }> {
    const rowHolder = await holdRowInsert(userId, `${NS}/slack-a`)
    const identityHolder = await openTransaction()
    const started: Array<Promise<unknown>> = []
    try {
      await identityHolder.client.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, $3, 'code')`,
        [userId, WORKSPACE, SENDER]
      )
      const otherRow = await identityHolder.client.query<{ id: string }>(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at, projected)
         VALUES ($1, 'slack', $2, $3, $4, $5, now(), false)
         RETURNING id`,
        [userId, SENDER, WORKSPACE, CONV2, `${NS}/slack-b`]
      )

      const linking = link()
      started.push(Promise.allSettled([linking]))
      let linkers: number[] = []
      await waitFor(async () => {
        linkers = await blockedBy(identityHolder.pid)
        return linkers.length === 1
      }, 'the link waiting at its identity insert')
      const linker = linkers[0]!
      await identityHolder.commit()
      await waitFor(
        async () => (await blockedBy(rowHolder.pid)).includes(linker),
        'the link waiting at its row insert'
      )

      const unlinking = disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId,
        accountId: otherRow.rows[0]!.id,
      })
      let unlinkSettled = false
      started.push(
        Promise.allSettled([unlinking]).then(() => {
          unlinkSettled = true
        })
      )
      await waitFor(
        async () => unlinkSettled || (await blockedBy(linker)).length === 1,
        'the unlink to settle or to wait on the link'
      )
      await rowHolder.rollback()
      return { linked: await linking, unlinked: await unlinking }
    } finally {
      await identityHolder.rollback()
      await rowHolder.rollback()
      await Promise.all(started)
    }
  }

  /**
   * Runs an email link through slack-a up to its identity insert, which is
   * after it read that the key has no identity, commits what `meanwhile` writes
   * there and lets the link finish. The link holds the key lock, so `meanwhile`
   * stands for a process of an earlier release, which takes none: it writes
   * with plain statements on the client that holds the insert back.
   */
  async function emailLinkDuring(
    meanwhile: (client: PoolClient) => Promise<void>
  ): Promise<RouteResult> {
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders
         (communication_channel_ref, medium, provider_scope_id, provider_account_id,
          attempt_count, first_seen_at, last_seen_at, looked_up_at)
       VALUES ($1, 'slack', $2, $3, 1, now(), now(), now())`,
      [`${NS}/slack-b`, WORKSPACE, SENDER]
    )
    const insertHolder = await openTransaction()
    let linkSettled: Promise<unknown> = Promise.resolve()
    try {
      // Holds back the insert; the link's reads and row locks of the table pass.
      await insertHolder.client.query(
        `LOCK TABLE external_channel_identities IN SHARE ROW EXCLUSIVE MODE`
      )
      const linking = resolve('slack-a')
      linkSettled = Promise.allSettled([linking])
      await waitFor(
        async () => (await blockedBy(insertHolder.pid)).length === 1,
        'the email link waiting at its identity insert'
      )
      expect(slack.usersInfoCalls).toBe(1)
      await meanwhile(insertHolder.client)
      await insertHolder.commit()
      return await linking
    } finally {
      await insertHolder.rollback()
      await linkSettled
    }
  }

  /** The matched user of each row that remembers a denied match. */
  async function deniedSenders(): Promise<string[]> {
    const { rows } = await pool.query<{ matched_user_id: string }>(
      `SELECT matched_user_id FROM external_channel_unmatched_senders
        WHERE outcome = 'match_denied' ORDER BY communication_channel_ref`
    )
    return rows.map(row => row.matched_user_id)
  }

  /** Records what the identity service logs until `restore`. */
  function captureIdentityLogs(): { lines: unknown[][]; restore: () => void } {
    const logger = routeTestState.identityLogger
    if (!logger) throw new Error('the identity service created no logger')
    const lines: unknown[][] = []
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        lines.push([level, ...args])
      }) as never)
    )
    return {
      lines,
      restore: () => {
        for (const spy of spies) spy.mockRestore()
      },
    }
  }

  /** Waits until one backend waits on `updater`, at the link's read of the user row. */
  async function waitForLinkAtUserRow(updater: OpenTransaction): Promise<void> {
    await waitFor(
      async () => (await blockedBy(updater.pid)).length === 1,
      'the link waiting on the user row'
    )
    const [waiter] = await blockedBy(updater.pid)
    const { rows } = await pool.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity WHERE pid = $1`,
      [waiter]
    )
    expect(rows[0]?.query).toMatch(/FROM users\s[\s\S]*FOR SHARE/)
  }

  /** I2: no active Slack row without an active identity of its key held by the row's user. */
  async function identityRowViolations(): Promise<string[]> {
    const i2 = await pool.query(
      `SELECT w.id FROM workflow_approval_medium_accounts w
        WHERE w.medium = 'slack' AND w.disabled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM external_channel_identities eci
             WHERE eci.medium = 'slack' AND eci.provider_scope_id = w.provider_workspace_id
               AND eci.provider_account_id = w.provider_user_id AND eci.disabled_at IS NULL
               AND eci.user_id = w.user_id)`
    )
    return (i2.rowCount ?? 0) > 0 ? ["I2: active row without its user's active identity"] : []
  }

  /**
   * Starts every resolve at once, parks their `users.info` calls until all
   * arrived, then lets them write together: the written table is locked on a
   * separate client until every resolve waits on it or on the key lock. Returns
   * the results, the waiting backend pids (one per pool client) and those of
   * them that waited on the key lock.
   */
  async function race(
    calls: Array<() => Promise<RouteResult>>,
    writtenTable: string
  ): Promise<{ results: RouteResult[]; waiters: number[]; keyWaiters: number[] }> {
    holdUsersInfo()
    const pending = calls.map(call => call())
    const settled = Promise.allSettled(pending)
    let lock: TableLock | null = null
    try {
      await waitFor(() => heldUsersInfo.length === calls.length, 'users.info arrivals')
      lock = await lockTable(writtenTable)
      releaseUsersInfo()
      let waiters: number[] = []
      let keyWaiters: number[] = []
      await waitFor(async () => {
        keyWaiters = await keyLockWaiters()
        waiters = [...(await lockWaiters(writtenTable)), ...keyWaiters]
        return waiters.length === calls.length
      }, `${calls.length} writers waiting on ${writtenTable} or the key lock`)
      await lock.commit()
      return { results: await Promise.all(pending), waiters, keyWaiters }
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

    const { results, waiters, keyWaiters } = await race(
      [() => resolve('slack-a'), () => resolve('slack-b')],
      'external_channel_identities'
    )

    expect(results).toEqual([resolved(ana), resolved(ana)])
    expect(new Set(waiters).size).toBe(2)
    // One link waited at the insert; the other waited for the key lock.
    expect(keyWaiters).toHaveLength(1)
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

  it('concurrent messages through one channel with no match write one unmatched row after two lookups', async () => {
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
        attempt_count: 1,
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

  it('an email match whose key is code-linked and admin-unlinked while users.info waits answers 403 when the matched user cannot access the receiving channel, with only the denial remembered', async () => {
    const ana = await insertUser('ana@example.test')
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
        disableVerifiedMediumAccount({
          userId: bob,
          accountId: rows[0]!.id,
          removedBy: 'admin-fixture',
        })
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
    expect(await deniedSenders()).toEqual([ana])
  })

  it('an email match whose user is made non-active while its access read waits answers 403 with no identity and no account row', async () => {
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
    expect(await deniedSenders()).toEqual([ana])
  })

  it('an email change that commits while the link waits for the user row refuses the link, and the next message links once the email is back', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    const logs = captureIdentityLogs()
    try {
      const updater = await openTransaction()
      let settled: Promise<unknown> | null = null
      try {
        await updater.client.query(
          `UPDATE users SET email = 'renamed@example.test', email_set_at = now() WHERE id = $1`,
          [ana]
        )
        const pending = resolve('slack-a')
        settled = Promise.allSettled([pending])
        await waitForLinkAtUserRow(updater)
        expect(await identities()).toEqual([])
        expect(await accounts()).toEqual([])
        await updater.commit()
        await expect(pending).resolves.toEqual(NOT_FOUND)
      } finally {
        await updater.rollback()
        await settled
      }

      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
      // A 404 for a sender with no matching user would be remembered here.
      expect(await unmatched()).toEqual([])
      expect(logs.lines).toEqual([])

      await pool.query(
        `UPDATE users SET email = 'ana@example.test', email_set_at = now() WHERE id = $1`,
        [ana]
      )
      await expect(resolve('slack-a')).resolves.toEqual(resolved(ana))
    } finally {
      logs.restore()
    }

    expect(slack.usersInfoCalls).toBe(2)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect(logs.lines).toEqual([
      [
        'info',
        {
          communicationChannelRef: 'channels/slack-a',
          userId: ana,
          providerScopeId: WORKSPACE,
          providerAccountId: SENDER,
        },
        'slack email link created',
      ],
    ])
    expect(JSON.stringify(logs.lines)).not.toContain('@')
  })

  it('an email change of letter case only that commits while the link waits still links a sender whose Slack email has capitals', async () => {
    const ana = await insertUser('Ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ANA@example.test'

    const updater = await openTransaction()
    let settled: Promise<unknown> | null = null
    try {
      await updater.client.query(
        `UPDATE users SET email = 'ana@example.test', email_set_at = now() WHERE id = $1`,
        [ana]
      )
      const pending = resolve('slack-a')
      settled = Promise.allSettled([pending])
      await waitForLinkAtUserRow(updater)
      await updater.commit()
      await expect(pending).resolves.toEqual(resolved(ana))
    } finally {
      await updater.rollback()
      await settled
    }

    expect(slack.usersInfoCalls).toBe(1)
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
    ])
  })

  it('a matched user whose email is changed and who is then given access, both while the access read waits, is not linked', async () => {
    const ana = await insertUser('ana@example.test')
    await pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [ana])
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'

    holdUsersInfo()
    const pending = resolve('slack-a')
    const settled = Promise.allSettled([pending])
    let holder: OpenTransaction | null = null
    try {
      await waitFor(() => heldUsersInfo.length === 1, 'users.info arrival')
      holder = await openTransaction()
      await holder.client.query(`LOCK TABLE user_agents IN ACCESS EXCLUSIVE MODE`)
      releaseUsersInfo()
      await waitFor(
        async () => (await lockWaiters('user_agents')).length > 0,
        'access read waiting on user_agents'
      )
      // The email changes first: the grant's foreign key locks the user row
      // until the holder commits, and the update would wait for it.
      await pool.query(
        `UPDATE users SET email = 'renamed@example.test', email_set_at = now() WHERE id = $1`,
        [ana]
      )
      await holder.client.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
        ana,
        HOST,
      ])
      await holder.commit()
      // 404, not 403: the access read saw the grant and the link refused.
      await expect(pending).resolves.toEqual(NOT_FOUND)
    } finally {
      releaseUsersInfo()
      await holder?.rollback()
      await settled
    }

    expect(slack.usersInfoCalls).toBe(1)
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
    expect(await unmatched()).toEqual([])
  })

  it("two concurrent deletes of the channels holding the key's only rows leave the identity active", async () => {
    const ana = await insertUser('ana@example.test')
    await seedIdentity(ana)
    await seedRow(ana, `${NS}/slack-a`, CONV)
    await seedRow(ana, `${NS}/slack-b`, CONV2)

    // Both deletes park at the unmatched-row DELETE, after their row UPDATE.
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
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect((await accounts()).map(row => row.active)).toEqual([false, false])
    expect(await identityRowViolations()).toEqual([])
  })

  it('an email link that lost the identity insert leaves no active row when a user unlink of the key commits', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'

    const { linked, unlinked } = await linkLosesInsertThenUnlink(ana, () => resolve('slack-a'))

    expect(linked).toEqual(resolved(ana))
    expect(unlinked).toBe(true)
    expect(slack.usersInfoCalls).toBe(1)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: 'user_unlink', active: false },
    ])
    expect(
      (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
    ).toEqual([
      ['channels/slack-a', true, false],
      ['channels/slack-b', false, false],
    ])
    expect(await identityRowViolations()).toEqual([])

    await expect(resolve('slack-a')).resolves.toEqual(NOT_FOUND)
    expect(slack.usersInfoCalls).toBe(1)
  })

  it('a code confirm that lost the identity insert leaves no active row when a user unlink of the key commits', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'

    const { linked, unlinked } = await linkLosesInsertThenUnlink(ana, () =>
      codeLink(ana, 'slack-a')
    )

    expect(linked).toMatchObject({ ok: true })
    expect(unlinked).toBe(true)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: 'user_unlink', active: false },
    ])
    expect(
      (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
    ).toEqual([
      ['channels/slack-a', false, false],
      ['channels/slack-b', false, false],
    ])
    expect(await identityRowViolations()).toEqual([])

    await expect(resolve('slack-a')).resolves.toEqual(NOT_FOUND)
    expect(slack.usersInfoCalls).toBe(0)
  })

  it.each([
    ['user_unlink', NOT_FOUND],
    [
      'admin_removal',
      { status: 403, body: { error: 'communication_channel_access_denied' } } as RouteResult,
    ],
    ['retire', NOT_FOUND],
    ['email_revalidation', NOT_FOUND],
  ])(
    "an email link that started before the key's first identity was written and ended with %s writes nothing and answers 404; the next message is refused for the end",
    async (reason, nextAnswer) => {
      const ana = await insertUser('ana@example.test')
      addChannel('slack-a', [ana])
      addChannel('slack-b', [ana])
      slack.email = 'ana@example.test'
      const ended = [{ user_id: ana, origin: 'code', disabled_reason: reason, active: false }]

      const linked = await emailLinkDuring(async client => {
        await client.query(
          `INSERT INTO external_channel_identities
             (user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at,
              disabled_reason)
           VALUES ($1, 'slack', $2, $3, 'code', now(), $4)`,
          [ana, WORKSPACE, SENDER, reason]
        )
        const accountId = await seedRow(ana, `${NS}/slack-b`, CONV2, client)
        await client.query(
          `UPDATE workflow_approval_medium_accounts SET disabled_at = now() WHERE id = $1`,
          [accountId]
        )
      })

      // The end was written without the key lock, so the link saw it only after
      // its insert, and rolled back.
      expect(linked).toEqual(NOT_FOUND)
      expect(await identities()).toEqual(ended)
      expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
        ['channels/slack-b', false],
      ])
      // The link rolled back before it deleted the key's unmatched rows.
      expect(await unmatched()).toEqual([
        { communication_channel_ref: 'channels/slack-b', attempt_count: 1 },
      ])

      await expect(resolve('slack-a')).resolves.toEqual(nextAnswer)
      expect(slack.usersInfoCalls).toBe(1)
    }
  )

  it('an email link that lost the insert to a code identity of the same user links through it although the key has an admin removal, and logs no email link', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'

    const logs = captureIdentityLogs()
    let linked: RouteResult
    try {
      linked = await emailLinkDuring(async client => {
        await client.query(
          `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin, created_at,
            disabled_at, disabled_reason)
         VALUES ($1, 'slack', $2, $3, 'code', now() - interval '1 minute', now(),
                 'admin_removal'),
                ($1, 'slack', $2, $3, 'code', now(), NULL, NULL)`,
          [ana, WORKSPACE, SENDER]
        )
        await seedRow(ana, `${NS}/slack-b`, CONV2, client)
      })
    } finally {
      logs.restore()
    }

    expect(linked).toEqual(resolved(ana))
    // The link went through the code identity, so no email link was created.
    expect(logs.lines).toEqual([])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: 'admin_removal', active: false },
      { user_id: ana, origin: 'code', disabled_reason: null, active: true },
    ])
    expect(
      (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
    ).toEqual([
      ['channels/slack-a', true, true],
      ['channels/slack-b', false, true],
    ])
    expect(await unmatched()).toEqual([])
    expect(await identityRowViolations()).toEqual([])
  })

  it("a channel delete returns while another client holds the key's identity FOR UPDATE", async () => {
    const ana = await insertUser('ana@example.test')
    await seedIdentity(ana)
    await seedRow(ana, `${NS}/slack-a`, CONV)

    const holder = await openTransaction()
    let deleteSettled = false
    let settled: Promise<unknown> = Promise.resolve()
    try {
      const held = await holder.client.query(
        `SELECT id FROM external_channel_identities
          WHERE medium = 'slack' AND provider_scope_id = $1 AND provider_account_id = $2
          FOR UPDATE`,
        [WORKSPACE, SENDER]
      )
      expect(held.rowCount).toBe(1)

      const deletion = disableCommunicationChannelAccounts(`${NS}/slack-a`)
      settled = Promise.allSettled([deletion]).then(() => {
        deleteSettled = true
      })
      // Either state ends the wait, so a delete that locks the identity fails
      // the assertions below instead of timing out.
      let blocked: number[] = []
      await waitFor(async () => {
        blocked = await blockedBy(holder.pid)
        return deleteSettled || blocked.length > 0
      }, 'the delete to settle or to wait on the identity holder')

      expect(blocked).toEqual([])
      expect(deleteSettled).toBe(true)
      await expect(deletion).resolves.toBe(1)
      // Witness: the holder's transaction, and so its identity lock, is open.
      const activity = await pool.query(`SELECT state FROM pg_stat_activity WHERE pid = $1`, [
        holder.pid,
      ])
      expect(activity.rows).toEqual([{ state: 'idle in transaction' }])
    } finally {
      await holder.rollback()
      await settled
    }

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
      ['channels/slack-a', false],
    ])
  })

  it('a channel delete and a user unlink of a key with a row on the channel both commit', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-b', [ana])
    await seedIdentity(ana)
    await seedRow(ana, `${NS}/slack-a`, CONV)
    const rowB = await seedRow(ana, `${NS}/slack-b`, CONV2)

    // The delete parks at its unmatched-row DELETE, holding the row it disabled.
    const lock = await lockTable('external_channel_unmatched_senders')
    const deletion = disableCommunicationChannelAccounts(`${NS}/slack-a`)
    let unlink: Promise<boolean> | null = null
    const deleteSettled = Promise.allSettled([deletion])
    try {
      let deleter: number[] = []
      await waitFor(async () => {
        deleter = await lockWaiters('external_channel_unmatched_senders')
        return deleter.length === 1
      }, 'the delete past its row update')
      // The unlink names the row on the surviving channel; it disables the
      // identity first, then waits for the row the delete holds.
      unlink = disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: ana,
        accountId: rowB,
      })
      unlink.catch(() => undefined)
      await waitFor(
        async () => (await blockedBy(deleter[0]!)).length === 1,
        "the unlink waiting on the delete's row"
      )
      await lock.commit()
      await expect(deletion).resolves.toBe(1)
      await expect(unlink).resolves.toBe(true)
    } finally {
      await lock.rollback()
      await deleteSettled
      if (unlink) await Promise.allSettled([unlink])
    }

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: 'user_unlink', active: false },
    ])
    expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
      ['channels/slack-a', false],
      ['channels/slack-b', false],
    ])
  })

  it('an account row committed after its channel delete answers 403 on that channel and is disabled by an unlink of the key', async () => {
    const ana = await insertUser('ana@example.test')
    const ref = addChannel('slack-a', [ana])
    await seedIdentity(ana)

    const rowHolder = await holdRowInsert(ana, ref)
    let projectionSettled: Promise<unknown> = Promise.resolve()
    try {
      const projection = resolve('slack-a')
      projectionSettled = Promise.allSettled([projection])
      await waitFor(
        async () => (await blockedBy(rowHolder.pid)).length === 1,
        'the projection waiting at its row insert'
      )
      channels.delete(ref)
      await expect(disableCommunicationChannelAccounts(ref)).resolves.toBe(0)
      await rowHolder.rollback()
      await expect(projection).resolves.toEqual(resolved(ana))
    } finally {
      await rowHolder.rollback()
      await projectionSettled
    }

    // The state under test: an active row that names the deleted channel.
    const late = await pool.query<{ id: string; communication_channel_ref: string }>(
      `SELECT id, communication_channel_ref
         FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL`
    )
    expect(late.rows).toEqual([{ id: expect.any(String), communication_channel_ref: ref }])

    await expect(resolve('slack-a')).resolves.toEqual({
      status: 403,
      body: { error: 'communication_channel_access_denied' },
    })
    addChannel('slack-a', [ana])
    await expect(resolve('slack-a')).resolves.toEqual(resolved(ana))

    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: ana,
        accountId: late.rows[0]!.id,
      })
    ).resolves.toBe(true)
    expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
      [ref, false],
    ])
    expect(slack.usersInfoCalls).toBe(0)
  })

  it('two first messages log one link created line', async () => {
    const ana = await insertUser('ana@example.test')
    const ref = addChannel('slack-first-messages', [ana])
    slack.email = 'ana@example.test'

    const logs = captureIdentityLogs()
    let raced: Awaited<ReturnType<typeof race>>
    try {
      raced = await race(
        [() => resolve('slack-first-messages'), () => resolve('slack-first-messages')],
        'external_channel_identities'
      )
    } finally {
      logs.restore()
    }

    expect(raced.results).toEqual([resolved(ana), resolved(ana)])
    // Both looked the sender up and reached the link: one waited at its insert,
    // the other for the key lock.
    expect(slack.usersInfoCalls).toBe(2)
    expect(new Set(raced.waiters).size).toBe(2)
    expect(raced.keyWaiters).toHaveLength(1)
    expect(logs.lines).toEqual([
      [
        'info',
        {
          communicationChannelRef: ref,
          userId: ana,
          providerScopeId: WORKSPACE,
          providerAccountId: SENDER,
        },
        'slack email link created',
      ],
    ])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
  })
})
