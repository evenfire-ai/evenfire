import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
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

// The mcp-host resolve route (POST /workflow-approval-mediums/resolve) on real
// PostgreSQL, driven through createUserApprovalRequestsRoutes with a local
// Slack Web API fake and a CommunicationChannel gateway double. Every answer
// the route gives here is also recorded in
// tests/contracts/control-api-resolve-response-bodies.json, which the
// mcp-host and channel-reader tests read instead of writing bodies by hand.
// The last test compares that file with the answers of this run.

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

const FIXTURE_FILE = fileURLToPath(
  new URL('../../tests/contracts/control-api-resolve-response-bodies.json', import.meta.url)
)
const FIXTURE_DESCRIPTION =
  'Answers of the control-api resolve route (POST /workflow-approval-mediums/resolve) for one ' +
  'request each, recorded from the live route by ' +
  'control-api/test/externalChannelIdentity.resolveRoute.realPostgres.integration.test.ts, which ' +
  'fails when the route answers differently. cases is sorted by case; each entry is ' +
  '{ case, status, body }, with status the HTTP status and body the JSON body. The user ids are ' +
  'the fixed ids of the recording test: memberU is 0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01, memberV ' +
  'is 0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d02.'

const WORKSPACE = 'T0FIXTURE1'
const HOST = 'host-fixture'
const OTHER_HOST = 'host-other'
const LIMITED_HOST = 'host-limited'
const NS = 'channels'
const SENDER = 'U0SENDER1'
const CONV = 'D0CONV1'
const SCOPE = 'workflow:approval:resolve'
const MEMBER_U = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const MEMBER_V = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d02'
const MEMBER_U_EMAIL = 'member-u@example.test'
const MEMBER_V_EMAIL = 'member-v@example.test'
const TEAMS_TENANT = 'tenant-fixture'
const TEAMS_SENDER = 'teams-sender-fixture'
const TEAMS_CONV = 'teams-conv-fixture'

type SlackFake = {
  authStatus: number
  scopes: string | null
  usersInfoStatus: number
  email: string | null
  botToken: string
  authCalls: number
  usersInfoCalls: number
}

type ChannelFixture = {
  mode?: 'workspace'
  users: string[]
  hostRef: string
  botHandle?: string
  telegram?: Array<{ channelId: string; chatType: string }>
}
type RouteAnswer = { status: number; body: unknown }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

function controlToken(hostRefs: string[]): string {
  return issueMcpHostControlJwt('sandbox-recipes', 'resolve-route-fixture', hostRefs, {
    scopes: [SCOPE],
  }).token
}

function slackIdentity(channelName: string, hostRef = HOST) {
  return {
    medium: 'slack',
    providerUserId: SENDER,
    providerWorkspaceId: WORKSPACE,
    providerChannelId: CONV,
    providerChannelType: 'im',
    providerTarget: {
      hostRef,
      communicationChannelNamespace: NS,
      communicationChannelName: channelName,
    },
  }
}

describeRealPostgres(
  'mcp-host resolve route for external channel senders (real PostgreSQL)',
  () => {
    let adminPool: Pool
    let pool: Pool
    let database: string
    let previousRoot: string
    let closeSlack: () => Promise<void>
    let app: express.Express
    const recorded = new Map<string, RouteAnswer>()
    const slack: SlackFake = {
      authStatus: 200,
      scopes: 'users:read,users:read.email',
      usersInfoStatus: 200,
      email: null,
      botToken: '',
      authCalls: 0,
      usersInfoCalls: 0,
    }
    const channels = new Map<string, ChannelFixture>()
    // When set, every channel read after the first `users.info` call throws an
    // error with no HTTP status (the route answers 500) and is recorded.
    let failChannelReadsAfterLookup = false
    const failedChannelReads: string[] = []

    const gateway = {
      async getResource(plural: string, name: string, namespace: string) {
        if (failChannelReadsAfterLookup && slack.usersInfoCalls > 0) {
          failedChannelReads.push(`${namespace}/${name}`)
          throw new Error('apiserver unavailable')
        }
        const channel = channels.get(`${namespace}/${name}`)
        if (plural !== 'communicationchannels' || !channel) throw notFound()
        return {
          metadata: { name, namespace },
          spec: {
            hostRef: channel.hostRef,
            credentialsSecretRef: { name: `cc-${name}-credentials` },
            slackSettings: {
              workspaceId: WORKSPACE,
              ...(channel.botHandle ? { botHandle: channel.botHandle } : {}),
            },
            access: {
              ...(channel.mode ? { mode: channel.mode } : {}),
              users: channel.users,
            },
            ...(channel.telegram ? { telegram: channel.telegram } : {}),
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

    function routeApp(): express.Express {
      const routeApplication = express()
      routeApplication.use(express.json())
      routeApplication.use(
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
      return routeApplication
    }

    async function resolveThroughRoute(
      hostRefs: string[],
      body: Record<string, unknown>,
      application: express.Express = app
    ): Promise<RouteAnswer> {
      const res = await request(application)
        .post('/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${controlToken(hostRefs)}`)
        .send(body)
      return { status: res.status, body: res.body as unknown }
    }

    function record(name: string, answer: RouteAnswer): void {
      if (recorded.has(name)) throw new Error(`route answer recorded twice: ${name}`)
      recorded.set(name, answer)
    }

    beforeAll(async () => {
      adminPool = new Pool({ connectionString: adminUrl })
      database = `eciroute_${randomBytes(6).toString('hex')}`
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
          res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: WORKSPACE }))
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
                team_id: WORKSPACE,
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
      app = routeApp()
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
        usersInfoStatus: 200,
        email: MEMBER_U_EMAIL,
        // The service keeps an `auth.test` answer per token for a minute.
        botToken: `xoxb-fixture-${randomUUID()}`,
        authCalls: 0,
        usersInfoCalls: 0,
      })
      channels.clear()
      channels.set(`${NS}/slack-a`, { users: [MEMBER_U, MEMBER_V], hostRef: HOST })
      failChannelReadsAfterLookup = false
      failedChannelReads.length = 0
    })

    async function insertUser(id: string, email: string): Promise<void> {
      await pool.query(
        `INSERT INTO users(id, email, name) VALUES ($1, $2, 'resolve route fixture')`,
        [id, email]
      )
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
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
        `SELECT id, user_id, communication_channel_ref, projected, disabled_at IS NULL AS active
         FROM workflow_approval_medium_accounts ORDER BY created_at, communication_channel_ref`
      )
      return rows as Array<{
        id: string
        user_id: string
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

    /** Links member U by email through the route; the witness that the lookup path is live. */
    async function linkMemberUByEmail(): Promise<void> {
      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a') })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_U } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: null, active: true },
      ])
    }

    it('answers 404 for a Teams sender without reading identities or calling a provider', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'teams', $2, $3, 'teams-conv-elsewhere', 'channels/teams-a', now())`,
        [MEMBER_U, TEAMS_SENDER, TEAMS_TENANT]
      )
      const teamsBody = (providerUserId: string) => ({
        providerIdentity: {
          medium: 'teams',
          providerUserId,
          providerWorkspaceId: TEAMS_TENANT,
          providerChannelId: TEAMS_CONV,
          providerChannelType: 'personal',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: NS,
            communicationChannelName: 'teams-a',
          },
        },
      })
      const queries = vi.spyOn(pool, 'query')
      const sqlOf = (call: unknown[]) => {
        const first = call[0] as string | { text?: string }
        return typeof first === 'string' ? first : (first?.text ?? '')
      }
      try {
        const otherConversation = await resolveThroughRoute([HOST], teamsBody(TEAMS_SENDER))
        const accountReads = queries.mock.calls.filter(call =>
          sqlOf(call).includes('FROM workflow_approval_medium_accounts')
        ).length
        const noRows = await resolveThroughRoute([HOST], teamsBody('teams-sender-without-rows'))
        const calls = queries.mock.calls.map(sqlOf)

        expect(otherConversation).toEqual({
          status: 404,
          body: { error: 'medium_account_not_found' },
        })
        expect(noRows).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
        // Witness: the identity-only account read ran once per request.
        expect(accountReads).toBe(1)
        expect(
          calls.filter(sql => sql.includes('FROM workflow_approval_medium_accounts'))
        ).toHaveLength(2)
        expect(calls.filter(sql => sql.includes('external_channel_identities'))).toHaveLength(0)
        record('teams sender with an account row only in another conversation', otherConversation)
        record('teams sender with no account row', noRows)
      } finally {
        queries.mockRestore()
      }
      expect(slack.authCalls).toBe(0)
      expect(slack.usersInfoCalls).toBe(0)
    })

    it('refuses a trace binding for another host twice; the projected row it wrote grants nothing', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      const body = {
        providerIdentity: slackIdentity('slack-a'),
        traceBinding: {
          runId: '4b7e2f10-9c3d-4e5a-8f61-2a3b4c5d6e7f',
          sessionId: 'session-fixture',
          origin: 'channel_event',
        },
      }
      // The caller key is the token's first host; the target names the second.
      const first = await resolveThroughRoute([OTHER_HOST, HOST], body)
      expect(first).toEqual({ status: 403, body: { error: 'trace_binding_host_mismatch' } })
      const afterFirst = await accounts()
      expect(afterFirst.map(row => [row.user_id, row.projected, row.active])).toEqual([
        [MEMBER_U, true, true],
      ])
      expect(slack.usersInfoCalls).toBe(1)

      const second = await resolveThroughRoute([OTHER_HOST, HOST], body)
      expect(second).toEqual({ status: 403, body: { error: 'trace_binding_host_mismatch' } })
      expect(await accounts()).toEqual(afterFirst)
      expect(slack.usersInfoCalls).toBe(1)

      // Witness: without the trace binding the same caller resolves, so the trace check refused.
      await expect(
        resolveThroughRoute([OTHER_HOST, HOST], { providerIdentity: slackIdentity('slack-a') })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_U } })
      record('trace binding naming another host than the caller', first)
      record('trace binding naming another host than the caller, repeated', second)
    })

    it('answers 429 before any provider call once the caller has used its resolve limit', async () => {
      channels.set(`${NS}/slack-limited`, { users: [], hostRef: LIMITED_HOST })
      slack.scopes = 'users:read'
      const previousLimit = config.approvalRlRequestPerMin
      config.approvalRlRequestPerMin = 1
      let limitedApp: express.Express
      try {
        limitedApp = routeApp()
      } finally {
        config.approvalRlRequestPerMin = previousLimit
      }
      const body = { providerIdentity: slackIdentity('slack-limited', LIMITED_HOST) }

      // Witness: an admitted request reaches auth.test; its refusal is not cached.
      await expect(resolveThroughRoute([LIMITED_HOST], body, limitedApp)).resolves.toEqual({
        status: 403,
        body: { error: 'lookup_permission_missing' },
      })
      expect(slack.authCalls).toBe(1)
      slack.authCalls = 0

      const limited = await resolveThroughRoute([LIMITED_HOST], body, limitedApp)
      expect(limited.status).toBe(429)
      expect(limited.body).toMatchObject({ error: 'Too Many Requests', code: 'rate_limited' })
      expect(slack.authCalls).toBe(0)
      expect(slack.usersInfoCalls).toBe(0)
    })

    const ACCESS_DENIED_ANSWER = {
      status: 403,
      body: { error: 'communication_channel_access_denied' },
    }

    function sqlOf(call: unknown[]): string {
      const first = call[0] as string | { text?: string }
      return typeof first === 'string' ? first : (first?.text ?? '')
    }

    /** Spies on every read the resolve can make after the rate-limit count. */
    function spyOnResolveReads() {
      const queries = vi.spyOn(pool, 'query')
      const resources = vi.spyOn(gateway, 'getResource')
      const secrets = vi.spyOn(gateway, 'getSecret')
      return {
        reads: () => ({
          queries: queries.mock.calls.map(sqlOf).filter(sql => !sql.includes('rate_limit')),
          resources: resources.mock.calls.length,
          secrets: secrets.mock.calls.length,
          slack: slack.authCalls + slack.usersInfoCalls,
        }),
        clear: () => {
          queries.mockClear()
          resources.mockClear()
          secrets.mockClear()
          slack.authCalls = 0
          slack.usersInfoCalls = 0
        },
        restore: () => {
          queries.mockRestore()
          resources.mockRestore()
          secrets.mockRestore()
        },
      }
    }

    const NO_READS = { queries: [], resources: 0, secrets: 0, slack: 0 }

    async function insertMediumAccount(row: {
      medium: string
      providerUserId: string
      workspace: string | null
      conversation: string
      ref: string
    }): Promise<void> {
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
        [MEMBER_U, row.medium, row.providerUserId, row.workspace, row.conversation, row.ref]
      )
    }

    function teamsBody(hostRef: string | undefined, medium = 'teams') {
      return {
        providerIdentity: {
          medium,
          providerUserId: TEAMS_SENDER,
          providerWorkspaceId: TEAMS_TENANT,
          providerChannelId: TEAMS_CONV,
          providerChannelType: 'personal',
          providerTarget: {
            ...(hostRef === undefined ? {} : { hostRef }),
            communicationChannelNamespace: NS,
            communicationChannelName: 'teams-a',
          },
        },
      }
    }

    const TELEGRAM_SENDER = 'tg-sender-fixture'
    const TELEGRAM_CHAT = 'tg-chat-fixture'

    async function seedTelegramMemberU(): Promise<void> {
      channels.set(`${NS}/tg-a`, {
        users: [MEMBER_U],
        hostRef: HOST,
        telegram: [{ channelId: TELEGRAM_CHAT, chatType: 'private' }],
      })
      await insertMediumAccount({
        medium: 'telegram',
        providerUserId: TELEGRAM_SENDER,
        workspace: null,
        conversation: TELEGRAM_CHAT,
        ref: `${NS}/tg-a`,
      })
    }

    function telegramBody(hostRef: string, medium = 'telegram') {
      return {
        providerIdentity: {
          medium,
          providerUserId: TELEGRAM_SENDER,
          providerChannelId: TELEGRAM_CHAT,
          providerChannelType: 'private',
          providerTarget: {
            hostRef,
            communicationChannelNamespace: NS,
            communicationChannelName: 'tg-a',
          },
        },
      }
    }

    it('refuses a caller that does not own the receiving host before any read, with or without an account row', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      const body = { providerIdentity: slackIdentity('slack-a') }
      const spies = spyOnResolveReads()
      let notOwner: RouteAnswer
      try {
        // No account row and no identity.
        notOwner = await resolveThroughRoute([OTHER_HOST], body)
        expect(notOwner).toEqual(ACCESS_DENIED_ANSWER)
        expect(spies.reads()).toEqual(NO_READS)

        // Witness: the owner's request for the same body reaches every spy.
        await expect(resolveThroughRoute([HOST], body)).resolves.toEqual({
          status: 200,
          body: { userId: MEMBER_U },
        })
        const ownerReads = spies.reads()
        expect(ownerReads.queries.length).toBeGreaterThan(0)
        expect(ownerReads.resources).toBeGreaterThan(0)
        expect(ownerReads.secrets).toBeGreaterThan(0)
        expect(ownerReads.slack).toBe(2)

        // The owner's link left an account row of the conversation.
        expect((await accounts()).map(row => row.communication_channel_ref)).toEqual([
          'channels/slack-a',
        ])
        spies.clear()
        await expect(resolveThroughRoute([OTHER_HOST], body)).resolves.toEqual(ACCESS_DENIED_ANSWER)
        expect(spies.reads()).toEqual(NO_READS)

        // Witness: the owner now resolves through that row, with reads.
        await expect(resolveThroughRoute([HOST], body)).resolves.toEqual({
          status: 200,
          body: { userId: MEMBER_U },
        })
        const rowReads = spies.reads()
        expect(rowReads.queries.length).toBeGreaterThan(0)
        expect(rowReads.resources).toBeGreaterThan(0)
      } finally {
        spies.restore()
      }
      record('caller that does not own the receiving host', notOwner)
    })

    it('refuses a Telegram, a Teams and a trace-bound request for a host the caller does not own', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await seedTelegramMemberU()
      await insertMediumAccount({
        medium: 'teams',
        providerUserId: TEAMS_SENDER,
        workspace: TEAMS_TENANT,
        conversation: TEAMS_CONV,
        ref: `${NS}/teams-a`,
      })

      await expect(resolveThroughRoute([OTHER_HOST], telegramBody(HOST))).resolves.toEqual(
        ACCESS_DENIED_ANSWER
      )
      await expect(resolveThroughRoute([OTHER_HOST], teamsBody(HOST))).resolves.toEqual(
        ACCESS_DENIED_ANSWER
      )
      // Witness: the owner of the same targets passes the access check: the
      // Telegram target resolves, and the Teams target, which has no account
      // row and no directory id here, reaches the lookup and answers 404.
      await expect(resolveThroughRoute([HOST], telegramBody(HOST))).resolves.toEqual({
        status: 200,
        body: { userId: MEMBER_U },
      })
      await expect(resolveThroughRoute([HOST], teamsBody(HOST))).resolves.toEqual({
        status: 404,
        body: { error: 'medium_account_not_found' },
      })

      const traceBound = {
        providerIdentity: slackIdentity('slack-a'),
        traceBinding: {
          runId: '4b7e2f10-9c3d-4e5a-8f61-2a3b4c5d6e7f',
          sessionId: 'session-fixture',
          origin: 'channel_event',
        },
      }
      await expect(resolveThroughRoute([OTHER_HOST], traceBound)).resolves.toEqual(
        ACCESS_DENIED_ANSWER
      )
      expect(slack.usersInfoCalls).toBe(0)
      // Witness: a caller that owns the target reaches the trace binding check.
      await expect(resolveThroughRoute([OTHER_HOST, HOST], traceBound)).resolves.toEqual({
        status: 403,
        body: { error: 'trace_binding_host_mismatch' },
      })
      expect(slack.usersInfoCalls).toBe(1)
    })

    it('refuses a missing or blank target host and trims the owner target host', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      const missing = slackIdentity('slack-a')
      delete (missing.providerTarget as { hostRef?: string }).hostRef

      await expect(resolveThroughRoute([HOST], { providerIdentity: missing })).resolves.toEqual(
        ACCESS_DENIED_ANSWER
      )
      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a', '   ') })
      ).resolves.toEqual(ACCESS_DENIED_ANSWER)
      expect(slack.authCalls).toBe(0)
      expect(slack.usersInfoCalls).toBe(0)

      // Witness: the owner's host with surrounding whitespace is trimmed and resolves.
      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a', ` ${HOST} `) })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_U } })
      expect(slack.usersInfoCalls).toBe(1)
    })

    it('checks the target host before every medium branch, whatever the medium spelling', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await seedTelegramMemberU()
      const slackUpper = {
        providerIdentity: { ...slackIdentity('slack-a'), medium: 'SLACK' },
      }

      // Not owned: 403 for every medium, before its branch.
      await expect(resolveThroughRoute([OTHER_HOST], slackUpper)).resolves.toEqual(
        ACCESS_DENIED_ANSWER
      )
      await expect(
        resolveThroughRoute([OTHER_HOST], telegramBody(HOST, ' Telegram '))
      ).resolves.toEqual(ACCESS_DENIED_ANSWER)
      for (const medium of ['email', '', 'discord']) {
        await expect(resolveThroughRoute([OTHER_HOST], teamsBody(HOST, medium))).resolves.toEqual(
          ACCESS_DENIED_ANSWER
        )
        await expect(resolveThroughRoute([HOST], teamsBody(undefined, medium))).resolves.toEqual(
          ACCESS_DENIED_ANSWER
        )
      }
      expect(slack.usersInfoCalls).toBe(0)

      // Owned: each spelling keeps its own branch.
      await expect(resolveThroughRoute([HOST], slackUpper)).resolves.toEqual({
        status: 200,
        body: { userId: MEMBER_U },
      })
      expect(slack.usersInfoCalls).toBe(1)
      await expect(resolveThroughRoute([HOST], telegramBody(HOST, ' Telegram '))).resolves.toEqual({
        status: 200,
        body: { userId: MEMBER_U },
      })
      for (const medium of ['email', '']) {
        await expect(resolveThroughRoute([HOST], teamsBody(HOST, medium))).resolves.toMatchObject({
          status: 500,
        })
      }
      await expect(resolveThroughRoute([HOST], teamsBody(HOST, 'discord'))).resolves.toEqual({
        status: 404,
        body: { error: 'medium_account_not_found' },
      })
      await insertMediumAccount({
        medium: 'discord',
        providerUserId: TEAMS_SENDER,
        workspace: TEAMS_TENANT,
        conversation: TEAMS_CONV,
        ref: `${NS}/teams-a`,
      })
      await expect(resolveThroughRoute([HOST], teamsBody(HOST, 'discord'))).resolves.toEqual({
        status: 200,
        body: { userId: MEMBER_U },
      })
    })

    it('answers 400, a missing scope and 429 before the target host check', async () => {
      await expect(
        resolveThroughRoute([OTHER_HOST], {
          providerIdentity: { ...slackIdentity('slack-a'), providerUserId: '' },
        })
      ).resolves.toEqual({ status: 400, body: { error: 'provider identity user is required' } })

      const unscoped = await request(app)
        .post('/workflow-approval-mediums/resolve')
        .set(
          'Authorization',
          `Bearer ${
            issueMcpHostControlJwt('sandbox-recipes', 'resolve-route-fixture', [OTHER_HOST], {
              scopes: ['workflow:approval:decide'],
            }).token
          }`
        )
        .send({ providerIdentity: slackIdentity('slack-a') })
      expect({ status: unscoped.status, body: unscoped.body as unknown }).toEqual({
        status: 403,
        body: { error: 'insufficient_scope' },
      })

      const previousLimit = config.approvalRlRequestPerMin
      config.approvalRlRequestPerMin = 1
      let limitedApp: express.Express
      try {
        limitedApp = routeApp()
      } finally {
        config.approvalRlRequestPerMin = previousLimit
      }
      const body = { providerIdentity: slackIdentity('slack-a') }
      // A caller of its own, so the bucket the other 429 test filled does not count.
      const limitedCaller = 'host-limited-guard'
      // Witness: the first request is admitted and reaches the guard.
      await expect(resolveThroughRoute([limitedCaller], body, limitedApp)).resolves.toEqual(
        ACCESS_DENIED_ANSWER
      )
      const limited = await resolveThroughRoute([limitedCaller], body, limitedApp)
      expect(limited.status).toBe(429)
      expect(limited.body).toMatchObject({ error: 'Too Many Requests', code: 'rate_limited' })
    })

    it('links a first email match and answers with the user', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)

      const linked = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(linked).toEqual({ status: 200, body: { userId: MEMBER_U } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: null, active: true },
      ])
      expect((await accounts()).map(row => [row.communication_channel_ref, row.projected])).toEqual(
        [['channels/slack-a', true]]
      )
      record('first email match', linked)
    })

    it('records a sender whose email matches no user and answers 404', async () => {
      slack.email = 'nobody@example.test'

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await unmatched()).toEqual([
        {
          communication_channel_ref: 'channels/slack-a',
          attempt_count: 1,
        },
      ])
      expect(await identities()).toEqual([])
      record('sender whose email matches no user', answer)
    })

    it('answers 404 without a lookup for a key the user unlinked', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()
      const [row] = await accounts()
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: MEMBER_U,
          accountId: row!.id,
        })
      ).resolves.toBe(true)

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(slack.usersInfoCalls).toBe(1)
      expect((await identities()).map(identity => identity.disabled_reason)).toEqual([
        'user_unlink',
      ])
      record('key disabled by a user unlink of an account row', answer)
    })

    it('answers 403 without a lookup for a key an admin removed', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()
      const [row] = await accounts()
      await expect(
        disableVerifiedMediumAccount({
          userId: MEMBER_U,
          accountId: row!.id,
          removedBy: 'admin-fixture',
        })
      ).resolves.toBe(true)

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(slack.usersInfoCalls).toBe(1)
      expect((await identities()).map(identity => identity.disabled_reason)).toEqual([
        'admin_removal',
      ])
      record('key disabled by an admin removal', answer)
    })

    it('answers with the new user after another user code-links a key its owner unlinked', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await insertUser(MEMBER_V, MEMBER_V_EMAIL)
      await linkMemberUByEmail()
      const [row] = await accounts()
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: MEMBER_U,
          accountId: row!.id,
        })
      ).resolves.toBe(true)
      const session = await createMediumLinkSession({
        userId: MEMBER_V,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: `${NS}/slack-a`,
      })
      await expect(
        confirmMediumLinkSessionFromReader({
          nonce: session.nonce,
          identity: {
            medium: 'slack',
            providerUserId: SENDER,
            providerWorkspaceId: WORKSPACE,
            providerChannelId: CONV,
            communicationChannelRef: `${NS}/slack-a`,
          },
          adapter: slackChannelMediumAdapter,
        })
      ).resolves.toMatchObject({ ok: true })

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 200, body: { userId: MEMBER_V } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: 'user_unlink', active: false },
        { user_id: MEMBER_V, origin: 'code', disabled_reason: null, active: true },
      ])
      record('code link by another user after the owner unlinked the key', answer)
    })

    it('answers 404 to a new user created with the address of a deleted user until a code links the key', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()
      const actorId = randomUUID()
      await pool.query(
        `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'resolve-route-retire-fixture', 'admin', 'active')`,
        [actorId, `resolve-route-actor-${actorId}`]
      )
      await expect(
        retireDesktopUser(
          { kind: 'control_admin', controlAdminId: actorId },
          MEMBER_U,
          'member removed before its address is reused',
          'resolve-route-retire-fixture-v1',
          'resolve-route-retire-request-v1'
        )
      ).resolves.toMatchObject({ id: MEMBER_U, outcome: 'deleted' })
      const remaining = await pool.query(`SELECT id FROM users WHERE id = $1`, [MEMBER_U])
      expect(remaining.rows).toEqual([])
      await insertUser(MEMBER_V, MEMBER_U_EMAIL)

      // The address matches the new user, but the key ended with a retirement:
      // no lookup runs and nothing is linked by email.
      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a') })
      ).resolves.toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: 'retire', active: false },
      ])

      const session = await createMediumLinkSession({
        userId: MEMBER_V,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: `${NS}/slack-a`,
      })
      await expect(
        confirmMediumLinkSessionFromReader({
          nonce: session.nonce,
          identity: {
            medium: 'slack',
            providerUserId: SENDER,
            providerWorkspaceId: WORKSPACE,
            providerChannelId: CONV,
            communicationChannelRef: `${NS}/slack-a`,
          },
          adapter: slackChannelMediumAdapter,
        })
      ).resolves.toMatchObject({ ok: true })

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 200, body: { userId: MEMBER_V } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: 'retire', active: false },
        { user_id: MEMBER_V, origin: 'code', disabled_reason: null, active: true },
      ])
      record('new user with the address of a deleted user who links with a code', answer)
    })

    it('answers 404 without a lookup for a key its owner unlinked after the user who linked it next is deleted', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await insertUser(MEMBER_V, MEMBER_V_EMAIL)
      await linkMemberUByEmail()
      const [row] = await accounts()
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: MEMBER_U,
          accountId: row!.id,
        })
      ).resolves.toBe(true)
      const session = await createMediumLinkSession({
        userId: MEMBER_V,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: `${NS}/slack-a`,
      })
      await expect(
        confirmMediumLinkSessionFromReader({
          nonce: session.nonce,
          identity: {
            medium: 'slack',
            providerUserId: SENDER,
            providerWorkspaceId: WORKSPACE,
            providerChannelId: CONV,
            communicationChannelRef: `${NS}/slack-a`,
          },
          adapter: slackChannelMediumAdapter,
        })
      ).resolves.toMatchObject({ ok: true })
      const actorId = randomUUID()
      await pool.query(
        `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'resolve-route-retire-fixture', 'admin', 'active')`,
        [actorId, `resolve-route-actor-${actorId}`]
      )
      await expect(
        retireDesktopUser(
          { kind: 'control_admin', controlAdminId: actorId },
          MEMBER_V,
          'member removed after linking an unlinked key',
          'resolve-route-retire-fixture-v1',
          'resolve-route-retire-unlinked-key-v1'
        )
      ).resolves.toMatchObject({ id: MEMBER_V, outcome: 'deleted' })
      const ended = [
        { user_id: MEMBER_U, origin: 'email', disabled_reason: 'user_unlink', active: false },
        { user_id: MEMBER_V, origin: 'code', disabled_reason: 'retire', active: false },
      ]
      expect(await identities()).toEqual(ended)

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      // The one lookup is the first link's: the older unlink stops this message
      // before Slack is asked, although the key's last identity ended by a retire.
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual(ended)
    })

    it('answers 403 when the bot token lacks the email scope, with nothing written', async () => {
      slack.scopes = 'users:read'

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 403, body: { error: 'lookup_permission_missing' } })
      expect(slack.authCalls).toBe(1)
      expect(slack.usersInfoCalls).toBe(0)
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
      expect(await unmatched()).toEqual([])
      record('bot token without the email lookup scope', answer)
    })

    it('a missing email scope answers 403 with its code', async () => {
      const fixture = JSON.parse(readFileSync(FIXTURE_FILE, 'utf8')) as {
        cases: { case: string; status: number; body: unknown }[]
      }
      const entries = fixture.cases.filter(
        entry => (entry.body as { error?: unknown }).error === 'lookup_permission_missing'
      )
      expect(entries).toEqual([
        {
          case: 'bot token without the email lookup scope',
          status: 403,
          body: { error: 'lookup_permission_missing' },
        },
      ])
      slack.scopes = 'users:read'

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      // Witness: the lookup reached auth.test, which reported the scopes.
      expect(slack.authCalls).toBe(1)
      expect(answer).toEqual({ status: entries[0]!.status, body: entries[0]!.body })
    })

    it('answers 502 when the Slack lookup fails, with nothing written', async () => {
      slack.authStatus = 500

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 502, body: { error: 'email_lookup_failed' } })
      expect(slack.authCalls).toBe(1)
      expect(slack.usersInfoCalls).toBe(0)
      expect(await identities()).toEqual([])
      expect(await unmatched()).toEqual([])
      record('slack lookup provider failure', answer)
    })

    it('answers 403 when the matched user cannot access the receiving channel, and remembers the denial', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      channels.set(`${NS}/slack-a`, { users: [], hostRef: HOST })
      // An unmatched row of the key on another channel: a denied match leaves it.
      await pool.query(
        `INSERT INTO external_channel_unmatched_senders
           (communication_channel_ref, medium, provider_scope_id, provider_account_id,
            attempt_count, first_seen_at, last_seen_at, looked_up_at)
         VALUES ('channels/slack-z', 'slack', $1, $2, 1, now(), now(), now())`,
        [WORKSPACE, SENDER]
      )

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
      expect(await unmatched()).toEqual([
        { communication_channel_ref: 'channels/slack-a', attempt_count: 1 },
        { communication_channel_ref: 'channels/slack-z', attempt_count: 1 },
      ])
      record('matched user without access to the receiving channel', answer)

      // The denied match is remembered: the next message gets the same answer
      // with no lookup.
      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a') })
      ).resolves.toEqual(answer)
      expect(slack.usersInfoCalls).toBe(1)
      expect(await unmatched()).toEqual([
        { communication_channel_ref: 'channels/slack-a', attempt_count: 1 },
        { communication_channel_ref: 'channels/slack-z', attempt_count: 1 },
      ])
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])

      // Access granted: the lookup links the identity and the row together.
      channels.set(`${NS}/slack-a`, { users: [MEMBER_U], hostRef: HOST })
      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a') })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_U } })
      expect(slack.usersInfoCalls).toBe(2)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: null, active: true },
      ])
      expect((await accounts()).map(row => [row.communication_channel_ref, row.projected])).toEqual(
        [['channels/slack-a', true]]
      )
      expect(await unmatched()).toEqual([])
    })

    it('answers 500 with nothing written when the access read of the matched user throws', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      failChannelReadsAfterLookup = true

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer.status).toBe(500)
      // Witness: the lookup matched the user, then the access read of the
      // receiving channel was attempted once and threw.
      expect(slack.usersInfoCalls).toBe(1)
      expect(failedChannelReads).toEqual([`${NS}/slack-a`])
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
      expect(await unmatched()).toEqual([])
    })

    it('after the delete of the last channel, the next message through another channel resolves through the identity with no lookup', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      channels.set(`${NS}/slack-b`, { users: [MEMBER_U], hostRef: HOST })
      await linkMemberUByEmail()
      const linked = await pool.query(`SELECT * FROM external_channel_identities`)
      channels.delete(`${NS}/slack-a`)
      await expect(disableCommunicationChannelAccounts(`${NS}/slack-a`)).resolves.toBe(1)

      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-b') })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_U } })

      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: null, active: true },
      ])
      expect((await pool.query(`SELECT * FROM external_channel_identities`)).rows).toEqual(
        linked.rows
      )
      expect(
        (await accounts()).map(row => [row.communication_channel_ref, row.projected, row.active])
      ).toEqual([
        ['channels/slack-a', true, false],
        ['channels/slack-b', true, true],
      ])
    })

    it('after the delete of the last channel, a key one user unlinked and another linked by code resolves to the second user with no lookup', async () => {
      channels.set(`${NS}/slack-b`, { users: [MEMBER_U, MEMBER_V], hostRef: HOST })
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await insertUser(MEMBER_V, MEMBER_V_EMAIL)
      await linkMemberUByEmail()
      const [row] = await accounts()
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: MEMBER_U,
          accountId: row!.id,
        })
      ).resolves.toBe(true)
      const session = await createMediumLinkSession({
        userId: MEMBER_V,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: `${NS}/slack-a`,
      })
      await expect(
        confirmMediumLinkSessionFromReader({
          nonce: session.nonce,
          identity: {
            medium: 'slack',
            providerUserId: SENDER,
            providerWorkspaceId: WORKSPACE,
            providerChannelId: CONV,
            communicationChannelRef: `${NS}/slack-a`,
          },
          adapter: slackChannelMediumAdapter,
        })
      ).resolves.toMatchObject({ ok: true })
      const linked = await pool.query(
        `SELECT * FROM external_channel_identities WHERE disabled_at IS NULL`
      )
      expect(linked.rows).toHaveLength(1)
      channels.delete(`${NS}/slack-a`)
      await expect(disableCommunicationChannelAccounts(`${NS}/slack-a`)).resolves.toBe(1)

      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-b') })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_V } })

      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: 'user_unlink', active: false },
        { user_id: MEMBER_V, origin: 'code', disabled_reason: null, active: true },
      ])
      expect(
        (await pool.query(`SELECT * FROM external_channel_identities WHERE disabled_at IS NULL`))
          .rows
      ).toEqual(linked.rows)
      expect(
        (await accounts())
          .filter(row => row.active)
          .map(row => [row.user_id, row.communication_channel_ref, row.projected])
      ).toEqual([[MEMBER_V, 'channels/slack-b', true]])
    })

    it('adds the channel profile to the answer of a linked sender only when it is requested', async () => {
      channels.set(`${NS}/slack-a`, { users: [MEMBER_U], hostRef: HOST, botHandle: '@scout' })
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()
      const body = { providerIdentity: slackIdentity('slack-a'), includeChannelProfile: true }

      // Without a profile row the user name is the person's name.
      await expect(resolveThroughRoute([HOST], body)).resolves.toEqual({
        status: 200,
        body: {
          userId: MEMBER_U,
          channelProfile: {
            personName: 'resolve route fixture',
            appName: 'scout',
            audience: 'selected',
          },
        },
      })

      await pool.query(
        `INSERT INTO profiles(user_id, display_name) VALUES ($1, ' Member U Fixture ')`,
        [MEMBER_U]
      )
      const withProfile = await resolveThroughRoute([HOST], body)
      expect(withProfile).toEqual({
        status: 200,
        body: {
          userId: MEMBER_U,
          channelProfile: {
            personName: 'Member U Fixture',
            appName: 'scout',
            audience: 'selected',
          },
        },
      })
      record('linked sender with the channel profile requested', withProfile)

      await expect(
        resolveThroughRoute([HOST], { providerIdentity: slackIdentity('slack-a') })
      ).resolves.toEqual({ status: 200, body: { userId: MEMBER_U } })
    })

    it('gives the organization as the audience of a channel open to everyone who has the agent', async () => {
      // Nobody is listed, so the mode alone admits the sender.
      channels.set(`${NS}/slack-a`, {
        mode: 'workspace',
        users: [],
        hostRef: HOST,
        botHandle: '@scout',
      })
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
        includeChannelProfile: true,
      })
      expect(answer).toEqual({
        status: 200,
        body: {
          userId: MEMBER_U,
          channelProfile: {
            personName: 'resolve route fixture',
            appName: 'scout',
            audience: 'organization',
          },
        },
      })
      record('linked sender on an open channel with the channel profile requested', answer)
    })

    it('matches every answer of this run with the shared fixture file', async () => {
      const cases = [...recorded.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([name, answer]) => ({ case: name, status: answer.status, body: answer.body }))
      expect(cases).toHaveLength(16)
      await expect(
        `${JSON.stringify({ description: FIXTURE_DESCRIPTION, cases }, null, 2)}\n`
      ).toMatchFileSnapshot(FIXTURE_FILE)
    })
  }
)
