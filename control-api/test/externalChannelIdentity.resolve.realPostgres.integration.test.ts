import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import type { Logger } from '../src/observability/logger.js'
import { retireDesktopUser, updateAdminUserContext } from '../src/services/directory/users.js'
import { listExclusions, revertExclusion } from '../src/services/externalChannelExclusionService.js'
import {
  disableCommunicationChannelAccounts,
  matchActiveUserByEmail,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import {
  disableVerifiedMediumAccount,
  getVerifiedMediumAccountById,
} from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Scenario tests for the Slack sender resolve, the code-link confirm and the
// key-wide disablers, on real PostgreSQL with a local Slack Web API fake and a
// CommunicationChannel gateway double.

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
const HOST = 'host-fixture'
const NS = 'channels'
const SENDER = 'U0SENDER1'
const CONV = 'D0CONV1'
const ACCESS_DENIED = {
  ok: false,
  status: 403,
  error: 'communication_channel_access_denied',
  accessRefusal: 'channel_missing',
}

type SlackFake = {
  authStatus: number
  scopes: string | null
  botTeamId: string | null
  usersInfoStatus: number
  email: string | null
  senderTeamId: string | null
  /** Account flags `users.info` adds to the user, such as `is_restricted`. */
  accountFlags: Record<string, boolean>
  botToken: string
  authCalls: number
  usersInfoCalls: number
}

type ChannelFixture = { users: string[]; hostRef: string }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

describeRealPostgres('External channel identity resolve (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousRoot: string
  let closeSlack: () => Promise<void>
  const slack: SlackFake = {
    authStatus: 200,
    scopes: 'users:read,users:read.email',
    botTeamId: WORKSPACE,
    usersInfoStatus: 200,
    email: null,
    senderTeamId: WORKSPACE,
    accountFlags: {},
    botToken: '',
    authCalls: 0,
    usersInfoCalls: 0,
  }
  const channels = new Map<string, ChannelFixture>()
  let tokenPresent = true
  const gatewayReads = { getResource: 0, getSecret: 0 }
  let channelReadFailure: unknown = null

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      gatewayReads.getResource += 1
      if (channelReadFailure) throw channelReadFailure
      const channel = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !channel) throw notFound()
      return {
        metadata: { name, namespace },
        spec: {
          hostRef: channel.hostRef,
          credentialsSecretRef: { name: `cc-${name}-credentials` },
          slackSettings: { workspaceId: WORKSPACE },
          access: { users: channel.users },
        },
      }
    },
    async getSecret() {
      gatewayReads.getSecret += 1
      if (!tokenPresent) throw notFound()
      return { data: { 'slack-bot-token': Buffer.from(slack.botToken).toString('base64') } }
    },
    async listResource() {
      return []
    },
  } as unknown as K8sGateway

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecires_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })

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
        res.writeHead(slack.usersInfoStatus, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            user: {
              id: url.searchParams.get('user'),
              team_id: slack.senderTeamId,
              ...slack.accountFlags,
              profile: slack.email === null ? {} : { email: slack.email },
            },
          })
        )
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
      accountFlags: {},
      // The service keeps an `auth.test` answer per token for a minute.
      botToken: `xoxb-fixture-${randomUUID()}`,
      authCalls: 0,
      usersInfoCalls: 0,
    })
    channels.clear()
    tokenPresent = true
    gatewayReads.getResource = 0
    gatewayReads.getSecret = 0
    channelReadFailure = null
  })

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'resolve fixture')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
    return id
  }

  async function insertRetiredUser(email: string): Promise<string> {
    const id = randomUUID()
    const retiredBy = await insertUser(`retirer-${id}@example.test`)
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture retirement')
       RETURNING id`,
      [retiredBy, id]
    )
    await pool.query(
      `INSERT INTO users(
         id, email, name, lifecycle_state, retired_at, retirement_reason, retired_by_type,
         retired_by_desktop_user_id, retirement_operation_id
       ) VALUES ($1, $2, 'retired fixture', 'retired', now(), 'fixture retirement',
                 'platform_user', $3, $4)`,
      [id, email, retiredBy, operation.rows[0]!.id]
    )
    return id
  }

  /**
   * Retires a user through the admin service. An active operator link makes the
   * retirement keep the user row (outcome "retired") instead of deleting it.
   */
  async function retireUser(userId: string) {
    const actorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'resolve-retire-fixture', 'admin', 'active')`,
      [actorId, `retire-actor-${actorId}`]
    )
    await pool.query(
      `INSERT INTO gfs_desktop_operator_links
         (id, lineage_id, generation, user_id, control_admin_id, state, source, created_by, row_version)
       VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1::uuid, $2::uuid,
               'active', 'initial_setup', $2::uuid, 1)`,
      [userId, actorId]
    )
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      userId,
      'slack identity retired with the account',
      'resolve-retire-fixture-v1',
      `resolve-retire-request-${actorId}`
    )
  }

  function addChannel(name: string, users: string[], hostRef = HOST): string {
    channels.set(`${NS}/${name}`, { users, hostRef })
    return `${NS}/${name}`
  }

  function resolve(channelName: string, options: { conv?: string; workspaceId?: string } = {}) {
    return resolveExternalChannelSender(
      {
        providerUserId: SENDER,
        providerWorkspaceId: options.workspaceId ?? WORKSPACE,
        providerDirectoryUserId: null,
        serviceUrl: null,
        providerChannelId: options.conv ?? CONV,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NS,
          communicationChannelName: channelName,
        },
      },
      { gateway },
      slackChannelMediumAdapter
    )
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
         FROM workflow_approval_medium_accounts ORDER BY created_at, communication_channel_ref`
    )
    return rows as Array<{
      user_id: string
      provider_channel_id: string
      communication_channel_ref: string
      projected: boolean
      active: boolean
    }>
  }

  /** Moves the end of every lookup pause into the past, as time does. */
  async function endLookupPause() {
    const { rowCount } = await pool.query(
      `UPDATE external_channel_lookup_pauses SET paused_until = now() - interval '1 second'`
    )
    expect(rowCount).toBe(1)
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

  /** What the rows remember of the last lookup, with the count no message changes. */
  async function remembered() {
    const { rows } = await pool.query(
      `SELECT attempt_count, outcome, matched_user_id
         FROM external_channel_unmatched_senders ORDER BY communication_channel_ref`
    )
    return rows as Array<{
      attempt_count: number
      outcome: string | null
      matched_user_id: string | null
    }>
  }

  async function emailSetAt(userId: string): Promise<string> {
    const { rows } = await pool.query<{ at: string }>(
      `SELECT email_set_at::text AS at FROM users WHERE id = $1`,
      [userId]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.at
  }

  // An email link checked now: a resolve asks the provider nothing about it.
  async function insertIdentity(userId: string, origin: 'email' | 'code') {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
       VALUES ($1, 'slack', $2, $3, $4::text, CASE WHEN $4::text = 'email' THEN now() END)`,
      [userId, WORKSPACE, SENDER, origin]
    )
  }

  async function insertAccount(userId: string, ref: string, conv = CONV): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'slack', $2, $3, $4, $5, now())
       RETURNING id`,
      [userId, SENDER, WORKSPACE, conv, ref]
    )
    return rows[0]!.id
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

  it('an email-matching sender resolves, gets an email identity and a projected row', async () => {
    const ana = await insertUser('Ana@Example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'

    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))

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
    expect(slack.usersInfoCalls).toBe(1)
  })

  it('a sender whose email matches no user is recorded as unmatched', async () => {
    addChannel('slack-a', [])
    slack.email = 'nobody@example.test'

    await expect(resolve('slack-a')).resolves.toEqual({
      ok: false,
      status: 404,
      error: 'medium_account_not_found',
    })

    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 1,
      },
    ])
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'no_user_match', matched_user_id: null },
    ])
    expect(await identities()).toEqual([])
    expect(slack.usersInfoCalls).toBe(1)
  })

  it("an unmatched sender's row holds no email", async () => {
    addChannel('slack-a', [])
    slack.email = 'unmatched-address@fixture.example.test'

    await expect(resolve('slack-a')).resolves.toEqual({
      ok: false,
      status: 404,
      error: 'medium_account_not_found',
    })

    // The whole row, every column, as Postgres stores it.
    const { rows } = await pool.query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(u) AS row FROM external_channel_unmatched_senders u`
    )
    expect(rows).toHaveLength(1)
    const row = rows[0]!.row
    expect(row).toMatchObject({
      communication_channel_ref: 'channels/slack-a',
      provider_scope_id: WORKSPACE,
      provider_account_id: SENDER,
      attempt_count: 1,
      outcome: 'no_user_match',
    })
    expect(JSON.stringify(row)).not.toContain('unmatched-address')
    expect(JSON.stringify(row).toLowerCase()).not.toContain('@fixture.example.test')
    expect(slack.usersInfoCalls).toBe(1)
  })

  it('two users differing in case, or a retired user, are not a match', async () => {
    addChannel('slack-a', [])
    await insertUser('Twin@Example.test')
    await insertUser('twin@example.test')
    slack.email = 'TWIN@example.test'
    await expect(resolve('slack-a')).resolves.toMatchObject({ ok: false, status: 404 })
    expect(slack.usersInfoCalls).toBe(1)

    await pool.query('TRUNCATE external_channel_unmatched_senders')
    await insertRetiredUser('gone@example.test')
    slack.email = 'gone@example.test'
    await expect(resolve('slack-a')).resolves.toMatchObject({ ok: false, status: 404 })

    expect(slack.usersInfoCalls).toBe(2)
    expect(await identities()).toEqual([])
    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 1,
      },
    ])
  })

  it('no profile email is unmatched', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = null
    await expect(resolve('slack-a')).resolves.toMatchObject({ ok: false, status: 404 })
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'provider_only', matched_user_id: null },
    ])
    expect(await identities()).toEqual([])
    expect(slack.usersInfoCalls).toBe(1)
  })

  it('a sender of another Slack team is recorded once and not looked up again that day', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    // The sender's email would match Ana; the team decides.
    slack.email = 'ana@example.test'
    slack.senderTeamId = 'T0OTHER1'
    const notFound = { ok: false, status: 404, error: 'medium_account_not_found' }

    await expect(resolve('slack-a')).resolves.toEqual(notFound)
    expect(slack.authCalls).toBe(1)
    expect(slack.usersInfoCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)
    expect(await unmatched()).toEqual([
      { communication_channel_ref: 'channels/slack-a', attempt_count: 1 },
    ])
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])

    // The next message that day: no Secret read and no Slack call.
    await expect(resolve('slack-a')).resolves.toEqual(notFound)
    expect(slack.authCalls).toBe(1)
    expect(slack.usersInfoCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)
    expect(await unmatched()).toEqual([
      { communication_channel_ref: 'channels/slack-a', attempt_count: 1 },
    ])

    // A users.info answer without a team is recorded the same way.
    slack.senderTeamId = null
    await expect(resolve('slack-b')).resolves.toEqual(notFound)
    expect(slack.usersInfoCalls).toBe(2)
    await expect(resolve('slack-b')).resolves.toEqual(notFound)
    expect(slack.usersInfoCalls).toBe(2)
    expect(await unmatched()).toEqual([
      { communication_channel_ref: 'channels/slack-a', attempt_count: 1 },
      { communication_channel_ref: 'channels/slack-b', attempt_count: 1 },
    ])
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
  })

  it.each([
    ['a multi-channel guest', 'is_restricted'],
    ['a single-channel guest', 'is_ultra_restricted'],
    ['a bot', 'is_bot'],
    ['a deactivated account', 'deleted'],
  ])('%s whose email matches a user is not linked and is remembered', async (_who, flag) => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    slack.accountFlags = { [flag]: true }
    const notFound = { ok: false, status: 404, error: 'medium_account_not_found' }

    await expect(resolve('slack-a')).resolves.toEqual(notFound)
    expect(slack.usersInfoCalls).toBe(1)
    await expect(resolve('slack-a')).resolves.toEqual(notFound)
    expect(slack.usersInfoCalls).toBe(1)
    expect(slack.authCalls).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'provider_only', matched_user_id: null },
    ])
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])

    // The same account links once Slack reports the flag as false and the day is over.
    slack.accountFlags = { [flag]: false }
    await pool.query(
      `UPDATE external_channel_unmatched_senders SET looked_up_at = now() - interval '25 hours'`
    )
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
  })

  it('a new user does not start a lookup of a sender Slack alone decided', async () => {
    addChannel('slack-a', [])
    slack.email = 'ana@example.test'
    slack.accountFlags = { is_restricted: true }
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)

    await insertUser('ana@example.test')
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'provider_only', matched_user_id: null },
    ])
  })

  it('each email link logs one line that names the channel, the user and the Slack account, and no email', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    const logger = routeTestState.identityLogger
    if (!logger) throw new Error('the identity service created no logger')
    const lines: unknown[][] = []
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        lines.push([level, ...args])
      }) as never)
    )
    try {
      slack.email = 'nobody@example.test'
      await expect(resolve('slack-b')).resolves.toMatchObject({ status: 404 })
      expect(lines).toEqual([])

      slack.email = 'ana@example.test'
      await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
      await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
      await expect(resolve('slack-b')).resolves.toEqual(admittedSender(ana, 'slack-b'))
    } finally {
      for (const spy of spies) spy.mockRestore()
    }

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect(lines).toEqual([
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
    expect(JSON.stringify(lines)).not.toContain('@')
  })

  it('a workspace mismatch, a missing scope and a failed lookup write nothing', async () => {
    addChannel('slack-a', [])
    slack.email = 'nobody@example.test'

    // The message's workspace is not the bot's team: the lookup stops at auth.test.
    await expect(resolve('slack-a', { workspaceId: 'T0FAKE1' })).resolves.toEqual({
      ok: false,
      status: 404,
      error: 'medium_account_not_found',
    })
    expect(slack.authCalls).toBe(1)
    expect(slack.usersInfoCalls).toBe(0)
    expect(await unmatched()).toEqual([])

    // A new token lacks users:read.email.
    slack.botToken = `xoxb-fixture-${randomUUID()}`
    slack.scopes = 'users:read'
    await expect(resolve('slack-a')).resolves.toEqual({
      ok: false,
      status: 403,
      error: 'lookup_permission_missing',
    })
    expect(slack.authCalls).toBe(2)
    expect(slack.usersInfoCalls).toBe(0)
    expect(await unmatched()).toEqual([])

    // users.info fails, with a token that has the scope and after the pause.
    await endLookupPause()
    slack.botToken = `xoxb-fixture-${randomUUID()}`
    slack.scopes = 'users:read,users:read.email'
    slack.usersInfoStatus = 500
    await expect(resolve('slack-a')).resolves.toEqual({
      ok: false,
      status: 502,
      error: 'email_lookup_failed',
    })
    expect(slack.usersInfoCalls).toBe(1)
    expect(await unmatched()).toEqual([])

    // The bot token is missing: the Secret was read, Slack was not called.
    await endLookupPause()
    tokenPresent = false
    const secretReadsBefore = gatewayReads.getSecret
    await expect(resolve('slack-a')).resolves.toEqual({
      ok: false,
      status: 502,
      error: 'email_lookup_failed',
    })
    expect(gatewayReads.getSecret).toBe(secretReadsBefore + 1)
    expect(slack.authCalls).toBe(3)
    expect(await unmatched()).toEqual([])
    expect(await identities()).toEqual([])
  })

  it('the row is refreshed after a day and removed when the key is linked', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    slack.senderTeamId = 'T0OTHER1'
    const notFound = { ok: false, status: 404, error: 'medium_account_not_found' }

    await expect(resolve('slack-a')).resolves.toEqual(notFound)
    expect(slack.usersInfoCalls).toBe(1)
    expect(await unmatched()).toEqual([
      { communication_channel_ref: 'channels/slack-a', attempt_count: 1 },
    ])

    // After a day the lookup runs again and refreshes the row.
    await pool.query(
      `UPDATE external_channel_unmatched_senders SET looked_up_at = now() - interval '25 hours'`
    )
    await expect(resolve('slack-a')).resolves.toEqual(notFound)
    expect(slack.usersInfoCalls).toBe(2)
    const refreshed = await pool.query<{ attempt_count: number; fresh: boolean }>(
      `SELECT attempt_count, looked_up_at > now() - interval '1 hour' AS fresh
         FROM external_channel_unmatched_senders`
    )
    expect(refreshed.rows).toEqual([{ attempt_count: 1, fresh: true }])

    // A code link of the key removes its unmatched rows.
    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
    expect(await unmatched()).toEqual([])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: null, active: true },
    ])
  })

  it('a token without users:read.email answers 403, pauses the channel and remembers nothing of the sender', async () => {
    addChannel('slack-a', [])
    slack.scopes = 'users:read'
    const missing = {
      ok: false,
      status: 403,
      error: 'lookup_permission_missing',
    }
    await expect(resolve('slack-a')).resolves.toEqual(missing)
    expect(slack.authCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)

    // The channel is paused: the same answer, with no token read.
    await expect(resolve('slack-a')).resolves.toEqual(missing)
    expect(slack.authCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)

    // After the pause the token is read again and its scopes come from the cache.
    await endLookupPause()
    await expect(resolve('slack-a')).resolves.toEqual(missing)
    expect(gatewayReads.getSecret).toBe(2)
    expect(slack.authCalls).toBe(1)

    // A new token whose answer names no scopes is asked for and refused too.
    await endLookupPause()
    slack.botToken = `xoxb-fixture-${randomUUID()}`
    slack.scopes = null
    await expect(resolve('slack-a')).resolves.toEqual(missing)

    expect(slack.authCalls).toBe(2)
    expect(slack.usersInfoCalls).toBe(0)
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
    expect(await unmatched()).toEqual([])
  })

  it('provider failures and a missing token answer 502 and are repeated once their pause ends', async () => {
    addChannel('slack-a', [])
    const failed = { ok: false, status: 502, error: 'email_lookup_failed' }
    slack.authStatus = 500
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.authCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)
    // The channel is paused: the same answer, with no token read and no call.
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.authCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)
    // A failed auth.test is not cached: after the pause it is asked again.
    await endLookupPause()
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.authCalls).toBe(2)

    slack.authStatus = 200
    slack.usersInfoStatus = 500
    await endLookupPause()
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(1)
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(1)
    await endLookupPause()
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(2)
    expect(slack.authCalls).toBe(3)

    await endLookupPause()
    tokenPresent = false
    const secretReadsBefore = gatewayReads.getSecret
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(gatewayReads.getSecret).toBe(secretReadsBefore + 1)
    expect(slack.authCalls).toBe(3)
    expect(slack.usersInfoCalls).toBe(2)

    expect(await identities()).toEqual([])
    expect(await unmatched()).toEqual([])
  })

  it('a sender with an account row, or with only an identity, resolves without a lookup', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.scopes = 'users:read'
    await insertAccount(ana, 'channels/slack-a')
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))

    await pool.query('TRUNCATE workflow_approval_medium_accounts CASCADE')
    await insertIdentity(ana, 'code')
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))

    expect(slack.authCalls).toBe(0)
  })

  it('a CommunicationChannel read error propagates through the resolve; a missing channel is still refused', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    await insertIdentity(ana, 'code')

    // a: the channel read fails with an apiserver 500: the resolve rejects, nothing is projected.
    gatewayReads.getResource = 0
    channelReadFailure = Object.assign(new Error('apiserver unavailable'), { statusCode: 500 })
    await expect(resolve('slack-a')).rejects.toMatchObject({ statusCode: 500 })
    expect(gatewayReads.getResource).toBe(1)
    expect(await accounts()).toEqual([])

    // b: the channel does not exist (404): the refusal of the base is kept.
    gatewayReads.getResource = 0
    channelReadFailure = null
    channels.delete('channels/slack-a')
    await expect(resolve('slack-a')).resolves.toEqual({
      ok: false,
      status: 403,
      error: 'communication_channel_access_denied',
      accessRefusal: null,
    })
    expect(gatewayReads.getResource).toBe(1)

    // c: witness: the same sender resolves when the read works.
    gatewayReads.getResource = 0
    addChannel('slack-a', [ana])
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
  })

  it('a channel of another Host is refused before its credentials are read', async () => {
    const ana = await insertUser('ana@example.test')
    slack.email = 'ana@example.test'
    addChannel('slack-b', [ana], 'host-b')
    const refused = {
      ok: false,
      status: 403,
      error: 'communication_channel_access_denied',
      accessRefusal: null,
    }

    // a: a channel that does not exist is refused after one read; no Secret, no Slack call.
    await expect(resolve('slack-missing')).resolves.toEqual(refused)
    expect(gatewayReads.getResource).toBe(1)
    expect(gatewayReads.getSecret).toBe(0)
    expect(slack.authCalls).toBe(0)

    // b: a channel of another Host is refused; the ownership read is the only channel read.
    gatewayReads.getResource = 0
    await expect(resolve('slack-b')).resolves.toEqual(refused)
    expect(gatewayReads.getResource).toBe(1)
    expect(gatewayReads.getSecret).toBe(0)
    expect(slack.authCalls).toBe(0)
    expect(slack.usersInfoCalls).toBe(0)
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
    expect(await unmatched()).toEqual([])

    // c: control: the same sender links through a channel of the caller's Host.
    addChannel('slack-a', [ana])
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
    expect(slack.authCalls).toBe(1)
    expect(slack.usersInfoCalls).toBe(1)

    // d: a channel read that fails with something other than a 404 propagates.
    await pool.query(
      `TRUNCATE external_channel_identities, workflow_approval_medium_accounts CASCADE`
    )
    channelReadFailure = Object.assign(new Error('apiserver unavailable'), { statusCode: 500 })
    await expect(resolve('slack-a')).rejects.toMatchObject({ statusCode: 500 })
    expect(slack.authCalls).toBe(1)
  })

  it("a message whose workspace is not the bot's team links nothing", async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    const notFound = { ok: false, status: 404, error: 'medium_account_not_found' }

    // a: a workspace the bot is not in: the lookup stops at auth.test and nothing is written.
    await expect(resolve('slack-a', { workspaceId: 'T0FAKE1' })).resolves.toEqual(notFound)
    expect(slack.authCalls).toBe(1)
    expect(slack.usersInfoCalls).toBe(0)
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
    expect(await unmatched()).toEqual([])

    // b: control: the bot's own workspace links the same sender.
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
    expect(slack.usersInfoCalls).toBe(1)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])

    // c: after a user unlink, a fake workspace cannot link the account again.
    await pool.query(
      `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = 'user_unlink'`
    )
    await pool.query(`TRUNCATE workflow_approval_medium_accounts CASCADE`)
    const authCallsBefore = slack.authCalls
    const secretReadsBefore = gatewayReads.getSecret
    await expect(resolve('slack-a', { workspaceId: 'T0FAKE1' })).resolves.toEqual(notFound)
    // The lookup read the token and compared the team of the cached auth.test answer.
    expect(gatewayReads.getSecret).toBe(secretReadsBefore + 1)
    expect(slack.authCalls).toBe(authCallsBefore)
    const fake = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM external_channel_identities WHERE provider_scope_id = 'T0FAKE1'`
    )
    expect(fake.rows[0]!.n).toBe(0)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: 'user_unlink', active: false },
    ])
    expect(slack.usersInfoCalls).toBe(1)
  })

  it('a recent unmatched row answers 404 without a lookup; a user added later with the email links on the next message', async () => {
    addChannel('slack-a', [])
    slack.email = 'late@example.test'
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)
    expect((await unmatched())[0]?.attempt_count).toBe(1)
    expect(await identities()).toEqual([])

    const late = await insertUser('late@example.test')
    channels.set('channels/slack-a', { users: [late], hostRef: HOST })
    const order = await pool.query(
      `SELECT u.email_set_at > s.looked_up_at AS after_lookup
         FROM users u, external_channel_unmatched_senders s WHERE u.id = $1`,
      [late]
    )
    expect(order.rows).toEqual([{ after_lookup: true }])

    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(late, 'slack-a'))
    expect(slack.usersInfoCalls).toBe(2)
    // The second lookup used the auth.test answer of the first one.
    expect(slack.authCalls).toBe(1)
    expect(await identities()).toEqual([
      { user_id: late, origin: 'email', disabled_reason: null, active: true },
    ])
    expect(await unmatched()).toEqual([])
  })

  it("a user whose email an admin changes to the sender's links on the next message", async () => {
    const ana = await insertUser('old-address@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)
    const before = await emailSetAt(ana)

    await updateAdminUserContext(ana, 'ana@example.test', undefined, [])

    expect(await emailSetAt(ana)).not.toBe(before)
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
    expect(slack.usersInfoCalls).toBe(2)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
  })

  it('an admin save that keeps the email starts no new lookup', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'nobody@example.test'
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    const before = await emailSetAt(ana)

    await updateAdminUserContext(ana, 'ana@example.test', 'Renamed Ana', [])

    const saved = await pool.query(`SELECT name FROM users WHERE id = $1`, [ana])
    expect(saved.rows).toEqual([{ name: 'Renamed Ana' }])
    expect(await emailSetAt(ana)).toBe(before)
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)
    expect(slack.authCalls).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'no_user_match', matched_user_id: null },
    ])
  })

  it('a denied sender whose matched user retires stays denied until a user is added, then matches nobody', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(ACCESS_DENIED)

    expect(await retireUser(ana)).toMatchObject({ outcome: 'retired' })
    // A retired user holds no agent.
    await expect(resolve('slack-a')).resolves.toEqual({
      ...ACCESS_DENIED,
      accessRefusal: 'agent_missing',
    })
    expect(slack.usersInfoCalls).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'match_denied', matched_user_id: ana },
    ])

    await insertUser('someone-else@example.test')
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(2)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'no_user_match', matched_user_id: null },
    ])
    expect(await identities()).toEqual([])
  })

  it('a sender whose remembered lookup a new user ended is looked up again after each pause while Slack fails, with the row kept', async () => {
    addChannel('slack-a', [])
    slack.email = 'nobody@example.test'
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    const row = async () =>
      (
        await pool.query(
          `SELECT attempt_count, outcome, matched_user_id, looked_up_at::text, last_seen_at::text
             FROM external_channel_unmatched_senders`
        )
      ).rows
    const before = await row()
    expect(before).toHaveLength(1)

    await insertUser('someone-else@example.test')
    slack.usersInfoStatus = 500
    const failed = { ok: false, status: 502, error: 'email_lookup_failed' }
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(2)
    // While the channel is paused the answer is the same and Slack is not asked.
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(2)
    await endLookupPause()
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(3)
    expect(await row()).toEqual(before)
  })

  it('a lookup after the day bound that still finds no match restarts the bound', async () => {
    addChannel('slack-a', [])
    slack.email = 'nobody@example.test'
    await resolve('slack-a')
    await pool.query(
      `UPDATE external_channel_unmatched_senders SET looked_up_at = now() - interval '25 hours'`
    )
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(2)
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })

    expect(slack.usersInfoCalls).toBe(2)
    expect(await unmatched()).toEqual([
      {
        communication_channel_ref: 'channels/slack-a',
        attempt_count: 1,
      },
    ])
  })

  it('a projected row is not an account the user can pick; a code-linked row is', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'
    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
    await expect(resolve('slack-b')).resolves.toEqual(admittedSender(ana, 'slack-b'))
    const rows = await pool.query<{ id: string; projected: boolean }>(
      `SELECT id, projected FROM workflow_approval_medium_accounts ORDER BY communication_channel_ref`
    )
    expect(rows.rows.map(row => row.projected)).toEqual([false, true])

    await expect(getVerifiedMediumAccountById(ana, rows.rows[0]!.id)).resolves.toMatchObject({
      id: rows.rows[0]!.id,
      userId: ana,
    })
    await expect(getVerifiedMediumAccountById(ana, rows.rows[1]!.id)).resolves.toBeNull()
  })

  it('an unmatched row of channel A does not stop the lookup through channel B', async () => {
    addChannel('slack-a', [])
    addChannel('slack-b', [])
    slack.email = 'nobody@example.test'
    await resolve('slack-a')
    await resolve('slack-b')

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
  })

  it('an email match whose user cannot access the receiving channel answers 403 to every message after one lookup', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [])
    slack.email = 'ana@example.test'

    for (let message = 1; message <= 3; message += 1) {
      await expect(resolve('slack-a')).resolves.toEqual(ACCESS_DENIED)
    }

    expect(slack.usersInfoCalls).toBe(1)
    expect(slack.authCalls).toBe(1)
    expect(gatewayReads.getSecret).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'match_denied', matched_user_id: ana },
    ])
    expect(await identities()).toEqual([])
    expect(await accounts()).toEqual([])
  })

  it('the next message after a denied user gets access looks the sender up again and links it', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(ACCESS_DENIED)
    expect(slack.usersInfoCalls).toBe(1)

    channels.set('channels/slack-a', { users: [ana], hostRef: HOST })
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))

    expect(slack.usersInfoCalls).toBe(2)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect(await remembered()).toEqual([])
  })

  it('a granted remembered user is not linked when the new lookup matches another user', async () => {
    const ana = await insertUser('ana@example.test')
    const bob = await insertUser('bob@example.test')
    addChannel('slack-a', [])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(ACCESS_DENIED)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'match_denied', matched_user_id: ana },
    ])

    slack.email = 'bob@example.test'
    channels.set('channels/slack-a', { users: [ana, bob], hostRef: HOST })
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(bob, 'slack-a'))

    expect(slack.usersInfoCalls).toBe(2)
    expect(await identities()).toEqual([
      { user_id: bob, origin: 'email', disabled_reason: null, active: true },
    ])
    expect((await accounts()).map(row => row.user_id)).toEqual([bob])
  })

  it('a granted remembered user whose lookup fails is looked up again after each pause, with the row kept', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(ACCESS_DENIED)
    const lookedUpAt = async () =>
      (await pool.query(`SELECT looked_up_at::text FROM external_channel_unmatched_senders`)).rows
    const before = await lookedUpAt()
    expect(before).toHaveLength(1)

    channels.set('channels/slack-a', { users: [ana], hostRef: HOST })
    slack.usersInfoStatus = 500
    const failed = { ok: false, status: 502, error: 'email_lookup_failed' }
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(2)
    // While the channel is paused the answer is the same and Slack is not asked.
    await expect(resolve('slack-a')).resolves.toEqual(failed)
    expect(slack.usersInfoCalls).toBe(2)
    await endLookupPause()
    await expect(resolve('slack-a')).resolves.toEqual(failed)

    expect(slack.usersInfoCalls).toBe(3)
    expect(await remembered()).toEqual([
      { attempt_count: 1, outcome: 'match_denied', matched_user_id: ana },
    ])
    expect(await lookedUpAt()).toEqual(before)
    expect(await identities()).toEqual([])
  })

  it('a recent row with no outcome gets one lookup and is remembered from then on', async () => {
    addChannel('slack-a', [])
    slack.email = 'nobody@example.test'
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders
         (communication_channel_ref, medium, provider_scope_id, provider_account_id,
          attempt_count, first_seen_at, last_seen_at, looked_up_at)
       VALUES ('channels/slack-a', 'slack', $1, $2, 4, now(), now(), now())`,
      [WORKSPACE, SENDER]
    )

    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 4, outcome: 'no_user_match', matched_user_id: null },
    ])

    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
    expect(slack.usersInfoCalls).toBe(1)
    expect(await remembered()).toEqual([
      { attempt_count: 4, outcome: 'no_user_match', matched_user_id: null },
    ])
  })

  it('the email match returns its read time from the same statement, also with no match, and the row stores it unchanged', async () => {
    addChannel('slack-a', [])
    const ana = await insertUser('ana@example.test')
    const statements: string[] = []
    const db = {
      query: (text: string, values?: unknown[]) => {
        statements.push(text)
        return pool.query(text, values)
      },
    } as unknown as DbClient
    const unknownEmail = await matchActiveUserByEmail(db, 'nobody@example.test')
    expect(unknownEmail.userId).toBeNull()
    const match = await matchActiveUserByEmail(db, 'ana@example.test')
    expect(match.userId).toBe(ana)
    expect(statements).toHaveLength(2)
    const order = await pool.query(
      `SELECT $1::timestamptz <= $2::timestamptz AND $2::timestamptz <= now() AS ordered`,
      [unknownEmail.lookedUpAt, match.lookedUpAt]
    )
    expect(order.rows).toEqual([{ ordered: true }])

    // The time the resolve's own match read returned is the one its row holds.
    slack.email = 'nobody@example.test'
    const query = vi.spyOn(pool, 'query')
    let readTimes: string[]
    try {
      await expect(resolve('slack-a')).resolves.toMatchObject({ status: 404 })
      const results = (await Promise.all(
        query.mock.results.map(result => result.value as unknown)
      )) as Array<{ rows: Array<{ lookedUpAt?: string }> }>
      readTimes = results.flatMap(result => result.rows.flatMap(row => row.lookedUpAt ?? []))
    } finally {
      query.mockRestore()
    }
    expect(readTimes).toHaveLength(1)
    const stored = await pool.query(
      `SELECT looked_up_at = $1::timestamptz AS same FROM external_channel_unmatched_senders`,
      readTimes
    )
    expect(stored.rows).toEqual([{ same: true }])
  })

  it('a Postgres error on the account row insert of an email link rolls back the identity too', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    // The hook: a trigger that fails the sender's account row insert. Its
    // counter is a sequence, which a rollback does not reset.
    await pool.query(`CREATE SEQUENCE s17_insert_hook_fired`)
    await pool.query(
      `CREATE FUNCTION s17_fail_account_insert() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM nextval('s17_insert_hook_fired');
         RAISE EXCEPTION 's17 injected account insert failure';
       END $$`
    )
    await pool.query(
      `CREATE TRIGGER s17_fail_account_insert BEFORE INSERT ON workflow_approval_medium_accounts
         FOR EACH ROW WHEN (NEW.provider_user_id = '${SENDER}')
         EXECUTE FUNCTION s17_fail_account_insert()`
    )
    try {
      await expect(resolve('slack-a')).rejects.toThrow('s17 injected account insert failure')
      const fired = await pool.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value, is_called FROM s17_insert_hook_fired`
      )
      expect(fired.rows[0]).toEqual({ last_value: '1', is_called: true })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
    } finally {
      await pool.query(`DROP TRIGGER s17_fail_account_insert ON workflow_approval_medium_accounts`)
      await pool.query(`DROP FUNCTION s17_fail_account_insert()`)
      await pool.query(`DROP SEQUENCE s17_insert_hook_fired`)
    }
    expect(gatewayReads.getResource).toBeGreaterThanOrEqual(1)
  })

  it('messages through channels A and B keep one active row per channel', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })

    for (const name of ['slack-a', 'slack-b', 'slack-a', 'slack-b']) {
      await expect(resolve(name)).resolves.toEqual(admittedSender(ana, name))
    }

    expect(await accounts()).toEqual([
      {
        user_id: ana,
        provider_channel_id: CONV,
        communication_channel_ref: 'channels/slack-a',
        projected: false,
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
    expect(slack.authCalls).toBe(0)
  })

  it('a code link through B after A adds a row; a key bound to another user refuses', async () => {
    const ana = await insertUser('ana@example.test')
    const bob = await insertUser('bob@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])

    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
    expect(await codeLink(ana, 'slack-b')).toMatchObject({ ok: true })
    expect((await accounts()).map(row => row.communication_channel_ref)).toEqual([
      'channels/slack-a',
      'channels/slack-b',
    ])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: null, active: true },
    ])

    await expect(codeLink(bob, 'slack-a')).resolves.toEqual({
      ok: false,
      error: 'medium_identity_already_bound',
    })
    // Through a channel where the key has no account row, only the identity
    // refuses Bob, across conversations.
    await expect(codeLink(bob, 'slack-c')).resolves.toEqual({
      ok: false,
      error: 'medium_identity_already_bound',
    })
    expect(await identities()).toHaveLength(1)
    expect((await accounts()).map(row => [row.user_id, row.communication_channel_ref])).toEqual([
      [ana, 'channels/slack-a'],
      [ana, 'channels/slack-b'],
    ])
  })

  it('unlinks disable the key; an admin removal or user unlink blocks the email match', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'
    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
    await resolve('slack-b')
    const rows = await pool.query<{ id: string; communication_channel_ref: string }>(
      `SELECT id, communication_channel_ref FROM workflow_approval_medium_accounts ORDER BY communication_channel_ref`
    )
    const codeRowId = rows.rows[0]!.id
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_account_id) VALUES ($1, $2)`,
      [ana, rows.rows[1]!.id]
    )

    // Admin unlink of the code row disables the whole key (admin_removal).
    await expect(
      disableVerifiedMediumAccount({
        userId: ana,
        accountId: codeRowId,
        removedBy: 'admin-fixture',
      })
    ).resolves.toBe(true)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: 'admin_removal', active: false },
    ])
    expect((await accounts()).map(row => row.active)).toEqual([false, false])
    const pref = await pool.query(
      `SELECT preferred_account_id FROM user_notification_preferences WHERE user_id = $1`,
      [ana]
    )
    expect(pref.rows[0]).toEqual({ preferred_account_id: null })

    // Step 2b: the key of a removed person answers 403 without a lookup.
    const lookupsBefore = slack.authCalls
    await expect(resolve('slack-a')).resolves.toMatchObject({ status: 403 })
    expect(slack.authCalls).toBe(lookupsBefore)
    expect(await unmatched()).toEqual([])

    // A code link is refused after an admin removal, until an administrator lets
    // the person in again; then it creates a new identity.
    expect(await codeLink(ana, 'slack-a')).toEqual({ ok: false, error: 'slack_target_not_found' })
    expect(await identities()).toHaveLength(1)
    const [exclusion, ...others] = (await listExclusions(ana)).items
    expect(others).toEqual([])
    expect(exclusion).toMatchObject({
      scope: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
      revertedAt: null,
    })
    await expect(
      revertExclusion({ userId: ana, exclusionId: exclusion!.id, revertedBy: 'fixture-admin' })
    ).resolves.toBe(true)
    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
    expect((await identities()).map(row => [row.origin, row.active])).toEqual([
      ['code', false],
      ['code', true],
    ])

    // User unlink of an active row: user_unlink, key-wide.
    const active = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL`
    )
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: ana,
        accountId: active.rows[0]!.id,
      })
    ).resolves.toBe(true)
    expect((await identities())[1]).toEqual({
      user_id: ana,
      origin: 'code',
      disabled_reason: 'user_unlink',
      active: false,
    })

    // The same user's code link re-activates the user_unlink row (origin code).
    expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
    expect((await identities()).map(row => [row.disabled_reason, row.active])).toEqual([
      ['admin_removal', false],
      [null, true],
    ])

    // A user unlink of the re-activated row disables the key again; another
    // user's unlink of that row disables nothing.
    const reactivated = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL`
    )
    expect(reactivated.rows).toHaveLength(1)
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: randomUUID(),
        accountId: reactivated.rows[0]!.id,
      })
    ).resolves.toBe(false)
    expect((await identities())[1]?.active).toBe(true)
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId: ana,
        accountId: reactivated.rows[0]!.id,
      })
    ).resolves.toBe(true)
    expect((await identities())[1]?.disabled_reason).toBe('user_unlink')
    expect((await accounts()).every(row => !row.active)).toBe(true)
  })

  it('a key ended with any reason answers without a lookup, 403 after an admin removal and else 404; a key with no ended identity links', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    const seeded = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at,
          disabled_reason)
       VALUES ($1, 'slack', $2, $3, 'code', now(), 'user_unlink')
       RETURNING id`,
      [ana, WORKSPACE, SENDER]
    )

    for (const reason of ['user_unlink', 'admin_removal', 'retire', 'email_revalidation']) {
      await pool.query(
        `UPDATE external_channel_identities SET disabled_reason = $2 WHERE id = $1`,
        [seeded.rows[0]!.id, reason]
      )
      await expect(resolve('slack-a')).resolves.toMatchObject({
        status: reason === 'admin_removal' ? 403 : 404,
      })
      expect(slack.authCalls).toBe(0)
      expect(slack.usersInfoCalls).toBe(0)
      expect(await identities()).toEqual([
        { user_id: ana, origin: 'code', disabled_reason: reason, active: false },
      ])
    }

    // Control: the same sender with no ended identity is looked up and linked.
    await pool.query(`DELETE FROM external_channel_identities WHERE id = $1`, [seeded.rows[0]!.id])
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
    expect(slack.usersInfoCalls).toBe(1)
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
  })

  it('deleting channel A disables its rows, clears pointers and its unmatched rows; B and the identity stay', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'
    await resolve('slack-a')
    await resolve('slack-b')
    const rowA = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts WHERE communication_channel_ref = 'channels/slack-a'`
    )
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_account_id) VALUES ($1, $2)`,
      [ana, rowA.rows[0]!.id]
    )
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders
         (communication_channel_ref, medium, provider_scope_id, provider_account_id,
          attempt_count, first_seen_at, last_seen_at, looked_up_at)
       VALUES ('channels/slack-a', 'slack', $1, 'U0OTHER1', 1, now(), now(), now()),
              ('channels/slack-b', 'slack', $1, 'U0OTHER1', 1, now(), now(), now())`,
      [WORKSPACE]
    )

    await expect(disableCommunicationChannelAccounts('channels/slack-a')).resolves.toBe(1)

    expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
      ['channels/slack-a', false],
      ['channels/slack-b', true],
    ])
    const pref = await pool.query(
      `SELECT preferred_account_id FROM user_notification_preferences WHERE user_id = $1`,
      [ana]
    )
    expect(pref.rows[0]).toEqual({ preferred_account_id: null })
    expect((await unmatched()).map(row => row.communication_channel_ref)).toEqual([
      'channels/slack-b',
    ])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    await expect(disableCommunicationChannelAccounts('channels/slack-a')).resolves.toBe(0)

    // A channel holding only Telegram and Teams rows: its rows are disabled
    // and no identity is written or disabled.
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'telegram', 'tg-chat-fixture', NULL, 'tg-chat-fixture', 'channels/other-c', now()),
              ($1, 'teams', 'aad-fixture', 'tenant-fixture', 'teams-conv-fixture', 'channels/other-c', now())`,
      [ana]
    )
    await expect(disableCommunicationChannelAccounts('channels/other-c')).resolves.toBe(2)
    expect(
      (await accounts())
        .filter(row => row.communication_channel_ref === 'channels/other-c')
        .map(row => row.active)
    ).toEqual([false, false])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
  })

  it("deleting the channel that holds the key's only active rows disables the rows and leaves the identity active", async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
    const linked = await pool.query(`SELECT * FROM external_channel_identities`)
    expect(linked.rows).toHaveLength(1)
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_account_id)
       SELECT user_id, id FROM workflow_approval_medium_accounts`
    )
    await pool.query(
      `INSERT INTO external_channel_unmatched_senders
         (communication_channel_ref, medium, provider_scope_id, provider_account_id,
          attempt_count, first_seen_at, last_seen_at, looked_up_at)
       VALUES ('channels/slack-a', 'slack', $1, 'U0OTHER1', 1, now(), now(), now())`,
      [WORKSPACE]
    )

    await expect(disableCommunicationChannelAccounts('channels/slack-a')).resolves.toBe(1)

    expect((await accounts()).map(row => [row.communication_channel_ref, row.active])).toEqual([
      ['channels/slack-a', false],
    ])
    const pref = await pool.query(
      `SELECT preferred_account_id FROM user_notification_preferences WHERE user_id = $1`,
      [ana]
    )
    expect(pref.rows).toEqual([{ preferred_account_id: null }])
    expect(await unmatched()).toEqual([])
    expect(await identities()).toEqual([
      { user_id: ana, origin: 'email', disabled_reason: null, active: true },
    ])
    expect((await pool.query(`SELECT * FROM external_channel_identities`)).rows).toEqual(
      linked.rows
    )
  })

  it('a code confirm after the delete of the last channel turns the kept identity into a code link and writes the row', async () => {
    const ana = await insertUser('ana@example.test')
    addChannel('slack-a', [ana])
    addChannel('slack-b', [ana])
    slack.email = 'ana@example.test'
    await expect(resolve('slack-a')).resolves.toEqual(admittedSender(ana, 'slack-a'))
    const linked = await pool.query(`SELECT id, origin FROM external_channel_identities`)
    expect(linked.rows).toEqual([{ id: expect.any(String), origin: 'email' }])
    await expect(disableCommunicationChannelAccounts('channels/slack-a')).resolves.toBe(1)

    expect(await codeLink(ana, 'slack-b')).toMatchObject({ ok: true })

    expect(await identities()).toEqual([
      { user_id: ana, origin: 'code', disabled_reason: null, active: true },
    ])
    // The same identity, now linked by code.
    expect((await pool.query(`SELECT id, origin FROM external_channel_identities`)).rows).toEqual([
      { id: linked.rows[0]!.id, origin: 'code' },
    ])
    expect(
      (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
    ).toEqual([
      ['channels/slack-a', true, false],
      ['channels/slack-b', false, true],
    ])
  })

  it('retiring a user disables its identity and every row of the key', async () => {
    const userId = await insertUser('retire-fixture@example.test')
    await insertIdentity(userId, 'email')
    await insertAccount(userId, `${NS}/slack-a`)
    const projectedRow = await insertAccount(userId, `${NS}/slack-b`)
    await pool.query(
      `UPDATE workflow_approval_medium_accounts SET projected = true WHERE id = $1`,
      [projectedRow]
    )

    const result = await retireUser(userId)

    expect(result).toMatchObject({ id: userId, outcome: 'retired', replayed: false })
    expect(await identities()).toEqual([
      { user_id: userId, origin: 'email', disabled_reason: 'retire', active: false },
    ])
    expect(
      (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
    ).toEqual([
      ['channels/slack-a', false, false],
      ['channels/slack-b', true, false],
    ])
  })
})
