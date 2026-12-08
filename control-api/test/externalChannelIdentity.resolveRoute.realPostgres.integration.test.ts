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
import { unlinkOwnSlackIdentity } from '../src/services/externalChannelIdentityService.js'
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
const BOT_TOKEN = 'xoxb-fixture-token'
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
  authCalls: number
  usersInfoCalls: number
}

type ChannelFixture = { users: string[]; hostRef: string }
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
      authCalls: 0,
      usersInfoCalls: 0,
    }
    const channels = new Map<string, ChannelFixture>()

    const gateway = {
      async getResource(plural: string, name: string, namespace: string) {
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
        return { data: { 'slack-bot-token': Buffer.from(BOT_TOKEN).toString('base64') } }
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
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, users CASCADE`
      )
      Object.assign(slack, {
        authStatus: 200,
        scopes: 'users:read,users:read.email',
        usersInfoStatus: 200,
        email: MEMBER_U_EMAIL,
        authCalls: 0,
        usersInfoCalls: 0,
      })
      channels.clear()
      channels.set(`${NS}/slack-a`, { users: [MEMBER_U, MEMBER_V], hostRef: HOST })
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

    it('gives a caller that does not own the receiving host the base answer, then links for the owner', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      const body = { providerIdentity: slackIdentity('slack-a') }

      const notOwner = await resolveThroughRoute([OTHER_HOST], body)
      expect(notOwner).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(slack.authCalls).toBe(0)
      expect(slack.usersInfoCalls).toBe(0)
      expect(await identities()).toEqual([])
      expect(await accounts()).toEqual([])
      expect(await unmatched()).toEqual([])

      const owner = await resolveThroughRoute([HOST], body)
      expect(owner).toEqual({ status: 200, body: { userId: MEMBER_U } })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: null, active: true },
      ])
      record('caller that does not own the receiving host', notOwner)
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

    it('answers 404 without a lookup for a key an admin removed', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()
      const [row] = await accounts()
      await expect(
        disableVerifiedMediumAccount({ userId: MEMBER_U, accountId: row!.id })
      ).resolves.toBe(true)

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(slack.usersInfoCalls).toBe(1)
      expect((await identities()).map(identity => identity.disabled_reason)).toEqual([
        'admin_removal',
      ])
      record('key disabled by an admin removal', answer)
    })

    it('answers 404 without a lookup for a key whose identity the user unlinked', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      await linkMemberUByEmail()
      const identityRow = await pool.query<{ id: string }>(
        `SELECT id FROM external_channel_identities WHERE disabled_at IS NULL`
      )
      const unlinked = await unlinkOwnSlackIdentity({
        userId: MEMBER_U,
        identityId: identityRow.rows[0]!.id,
      })
      expect(unlinked?.rows).toHaveLength(1)

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 404, body: { error: 'medium_account_not_found' } })
      expect(slack.usersInfoCalls).toBe(1)
      expect((await identities()).map(identity => identity.disabled_reason)).toEqual([
        'user_unlink',
      ])
      record('key disabled by an identity unlink', answer)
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

    it('links the new user created with the address of a deleted user', async () => {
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

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({ status: 200, body: { userId: MEMBER_V } })
      expect(slack.usersInfoCalls).toBe(2)
      expect(await identities()).toEqual([
        { user_id: MEMBER_U, origin: 'email', disabled_reason: 'retire', active: false },
        { user_id: MEMBER_V, origin: 'email', disabled_reason: null, active: true },
      ])
      record('new user created with the address of a deleted user', answer)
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

    it('answers 403 when the matched user cannot access the receiving channel', async () => {
      await insertUser(MEMBER_U, MEMBER_U_EMAIL)
      channels.set(`${NS}/slack-a`, { users: [], hostRef: HOST })

      const answer = await resolveThroughRoute([HOST], {
        providerIdentity: slackIdentity('slack-a'),
      })

      expect(answer).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(slack.usersInfoCalls).toBe(1)
      expect(await accounts()).toEqual([])
      record('matched user without access to the receiving channel', answer)
    })

    it('matches every answer of this run with the shared fixture file', async () => {
      const cases = [...recorded.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([name, answer]) => ({ case: name, status: answer.status, body: answer.body }))
      expect(cases).toHaveLength(15)
      await expect(
        `${JSON.stringify({ description: FIXTURE_DESCRIPTION, cases }, null, 2)}\n`
      ).toMatchFileSnapshot(FIXTURE_FILE)
    })
  }
)
