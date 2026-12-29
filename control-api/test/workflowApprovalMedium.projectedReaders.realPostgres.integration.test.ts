import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { createExternalNotificationsRouter } from '../src/routes/external/notifications.routes.js'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { createMcpHostPluginWorkloadSdkRoutes } from '../src/routes/mcp-host/plugin-workload-sdk.routes.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { enqueuePluginWorkloadSdkNotification } from '../src/services/notificationEmitter.js'
import { listNotificationStreamEventsForUser } from '../src/services/notificationStreamService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import {
  addSlackTargetAssociation,
  resolveSlackCommunicationChannelTarget,
} from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import { issueMcpHostAccessJwt, issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// On real PostgreSQL, the readers that rank, prefer or accept a provider user
// id skip the account row the email link projected, and the Profile targets of
// a Slack account come from its channel ref. The projected rows are written
// through the real resolve route (POST /workflow-approval-mediums/resolve).
// Each reader case is observed first without, then with the projected rows.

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

const WORKSPACE = 'T0PROJREAD1'
const NS = 'channels'
const CALLER_NS = 'sandbox-recipes'
const CALLER_NAME = 'projected-readers'
const HOST_REF = `${CALLER_NS}/${CALLER_NAME}`
const CODE_CHANNEL = 'slack-code'
const EMAIL_CHANNEL = 'slack-email'
const CODE_REF = `${NS}/${CODE_CHANNEL}`
const EMAIL_REF = `${NS}/${EMAIL_CHANNEL}`
const BOT_TOKEN = 'xoxb-fixture-token'
const SIGNING_SECRET = 'fixture-signing-secret'
const SENDER_U = 'U0SENDERU1'
const SENDER_V = 'U0SENDERV1'
const SENDER_W = 'U0SENDERW1'
const CONV_U_CODE = 'D0UCODE1'
const CONV_U_EMAIL = 'D0UEMAIL1'
const CONV_V_EMAIL = 'D0VEMAIL1'
const CONV_W_CODE = 'D0WCODE1'
const TELEGRAM_CHAT_U = '700000001'
const SDK_RECIPE_NS = 'sdk-recipes'
const SDK_EVENT = 'lead.followup.due'
const SDK_CALLER = 'api'

// Literal targets the Profile shows for the two channels (SVS projectTarget).
const EMAIL_TARGET = {
  id: 'slack:eyJuYW1lc3BhY2UiOiJjaGFubmVscyIsIm5hbWUiOiJzbGFjay1lbWFpbCJ9',
  medium: 'slack',
  agentName: HOST_REF,
  channelName: EMAIL_CHANNEL,
  channelNamespace: NS,
  botLabel: 'slack-email Slack app',
  botUsername: null,
  botDeepLink: null,
  providerWorkspaceId: WORKSPACE,
  replyOnlyWhenMentioned: false,
  status: 'ready',
}
const CODE_TARGET = {
  id: 'slack:eyJuYW1lc3BhY2UiOiJjaGFubmVscyIsIm5hbWUiOiJzbGFjay1jb2RlIn0',
  medium: 'slack',
  agentName: HOST_REF,
  channelName: CODE_CHANNEL,
  channelNamespace: NS,
  botLabel: 'slack-code Slack app',
  botUsername: null,
  botDeepLink: null,
  providerWorkspaceId: WORKSPACE,
  replyOnlyWhenMentioned: false,
  status: 'ready',
}

type SlackGroupFixture = Record<string, unknown>
type ChannelFixture = { users: string[]; slack: SlackGroupFixture[] }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

function base64(value: string): string {
  return Buffer.from(value).toString('base64')
}

type World = {
  u: string
  v: string
  w: string
  uTelegramRow: string
  uCodeRow: string
  wCodeRow: string
  uSession: string
  vSession: string
  wSession: string
}

type ProjectedRows = { u: string; v: string }

describeRealPostgres('Projected account rows in Profile, preferences and targetRef readers', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousRoot: string
  let closeSlack: () => Promise<void>
  const slack = { authCalls: 0, usersInfoCalls: 0, emails: new Map<string, string>() }
  const channels = new Map<string, ChannelFixture>()

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      const channel = channels.get(name)
      if (plural !== 'communicationchannels' || namespace !== NS || !channel) throw notFound()
      return channelResource(name, channel)
    },
    async listResource(plural: string) {
      if (plural !== 'communicationchannels') return []
      return [...channels.entries()].map(([name, channel]) => channelResource(name, channel))
    },
    async getSecret(name: string, namespace: string) {
      const owner = [...channels.keys()].find(channel => `cc-${channel}-credentials` === name)
      if (namespace !== NS || !owner) throw notFound()
      return {
        data: {
          'slack-bot-token': base64(BOT_TOKEN),
          'slack-signing-secret': base64(SIGNING_SECRET),
        },
      }
    },
    async mutateResource(
      plural: string,
      name: string,
      mutate: (current: {
        spec?: Record<string, unknown>
      }) => { spec?: Record<string, unknown> } | null,
      namespace: string
    ) {
      const channel = channels.get(name)
      if (plural !== 'communicationchannels' || namespace !== NS || !channel) throw notFound()
      const next = mutate(channelResource(name, channel))
      if (next?.spec && Array.isArray(next.spec.slack)) {
        channel.slack = next.spec.slack as SlackGroupFixture[]
      }
      return next
    },
  } as unknown as K8sGateway

  function channelResource(name: string, channel: ChannelFixture) {
    return {
      metadata: { name, namespace: NS },
      spec: {
        hostRef: HOST_REF,
        credentialsSecretRef: { name: `cc-${name}-credentials` },
        slackSettings: { workspaceId: WORKSPACE },
        access: { users: channel.users },
        slack: channel.slack,
      },
    }
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `projreaders_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid')
      if (url.pathname === '/api/auth.test') {
        slack.authCalls += 1
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-oauth-scopes': 'users:read,users:read.email',
        })
        res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: WORKSPACE }))
        return
      }
      if (url.pathname === '/api/users.info') {
        slack.usersInfoCalls += 1
        const user = url.searchParams.get('user') ?? ''
        const email = slack.emails.get(user)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            user: { id: user, team_id: WORKSPACE, profile: email ? { email } : {} },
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
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, notification_deliveries,
                plugin_workload_sdk_grants, users CASCADE`
    )
    slack.authCalls = 0
    slack.usersInfoCalls = 0
    slack.emails.clear()
    channels.clear()
  })

  async function insertUser(label: string): Promise<{ id: string; email: string }> {
    const id = randomUUID()
    const email = `${label}-${id}@fixture.example.test`
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, $3)`, [
      id,
      email,
      `projected readers ${label}`,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST_REF])
    return { id, email }
  }

  // The channel fallback is opt-in: with no preferences row the GET answers
  // channelFallbackEnabled false and a PUT that keeps it on without the opt-in
  // marker is refused. The PUTs below keep it on, so V and W start opted in.
  // The four columns exist at the base SHA too.
  async function optInChannelFallback(userId: string): Promise<void> {
    await pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
       VALUES ($1::uuid, NULL, NULL, true)`,
      [userId]
    )
  }

  async function session(user: { id: string; email: string }): Promise<string> {
    const issued = await createUserSession({
      userId: user.id,
      email: user.email,
      authenticationMethods: ['pwd'],
    })
    return issued.token
  }

  // The code link as the confirm route runs it (UAR link-sessions confirm): the
  // reader confirm writes the account row and the `code` identity, then the
  // route adds the provider user to the channel's `spec.slack[].userIds`.
  async function codeLink(userId: string, providerUserId: string, conv: string): Promise<string> {
    const linkSession = await createMediumLinkSession({
      userId,
      medium: 'slack',
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: CODE_REF,
    })
    const confirmed = await confirmMediumLinkSessionFromReader({
      nonce: linkSession.nonce,
      identity: {
        medium: 'slack',
        providerUserId,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: conv,
        communicationChannelRef: CODE_REF,
      },
      adapter: slackChannelMediumAdapter,
    })
    if (!confirmed.ok) throw new Error(`code link failed: ${confirmed.error}`)
    const target = await resolveSlackCommunicationChannelTarget({
      gateway,
      userId,
      channelName: CODE_CHANNEL,
      channelNamespace: NS,
    })
    await addSlackTargetAssociation(gateway, target, {
      userId,
      providerUserId,
      providerWorkspaceId: WORKSPACE,
      providerChannelId: conv,
      providerChannelType: 'im',
    })
    return confirmed.account.id
  }

  async function backdate(rowId: string, hoursAgo: number): Promise<void> {
    const result = await pool.query(
      `UPDATE workflow_approval_medium_accounts
          SET created_at = now() - make_interval(hours => $2::int),
              updated_at = now() - make_interval(hours => $2::int),
              verified_at = now() - make_interval(hours => $2::int)
        WHERE id = $1`,
      [rowId, hoursAgo]
    )
    expect(result.rowCount).toBe(1)
  }

  // U: a Telegram row (t1) and a code-linked Slack row (t0); V: email-only, no
  // row until the resolve projects one; W: a code-linked Slack row only.
  async function seedWorld(): Promise<World> {
    const u = await insertUser('u')
    const v = await insertUser('v')
    const w = await insertUser('w')
    channels.set(CODE_CHANNEL, { users: [u.id, w.id], slack: [] })
    channels.set(EMAIL_CHANNEL, { users: [u.id, v.id], slack: [] })
    slack.emails.set(SENDER_V, v.email)

    const telegram = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          verified_at)
       VALUES ($1, 'telegram', $2, NULL, $2, now())
       RETURNING id`,
      [u.id, TELEGRAM_CHAT_U]
    )
    const uTelegramRow = telegram.rows[0]!.id
    const uCodeRow = await codeLink(u.id, SENDER_U, CONV_U_CODE)
    const wCodeRow = await codeLink(w.id, SENDER_W, CONV_W_CODE)
    await backdate(uCodeRow, 2)
    await backdate(wCodeRow, 2)
    await backdate(uTelegramRow, 1)

    return {
      u: u.id,
      v: v.id,
      w: w.id,
      uTelegramRow,
      uCodeRow,
      wCodeRow,
      uSession: await session(u),
      vSession: await session(v),
      wSession: await session(w),
    }
  }

  function resolveApp() {
    const app = express()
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
    return app
  }

  function profileApp() {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = {
        sub: 'administrator-fixture',
      }
      next()
    })
    app.use(createAdminUsersRouter(gateway))
    app.use(createExternalWorkflowApprovalMediumsRouter(gateway))
    app.use(createExternalNotificationsRouter())
    app.use(createMcpHostPluginWorkloadSdkRoutes())
    return app
  }

  async function resolveThroughRoute(sender: string, conv: string) {
    const token = issueMcpHostControlJwt(CALLER_NS, CALLER_NAME, [HOST_REF], {
      scopes: ['workflow:approval:resolve'],
    }).token
    return request(resolveApp())
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send({
        providerIdentity: {
          medium: 'slack',
          providerUserId: sender,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: conv,
          providerChannelType: 'im',
          providerTarget: {
            hostRef: HOST_REF,
            communicationChannelNamespace: NS,
            communicationChannelName: EMAIL_CHANNEL,
          },
        },
      })
  }

  // The resolve, through the real route: U (step 2, code identity) and V (step 4, email
  // match) message the email channel, and the resolve projects one row each,
  // written after every other row (t2).
  async function projectEmailLinkRows(world: World): Promise<ProjectedRows> {
    const uResolve = await resolveThroughRoute(SENDER_U, CONV_U_EMAIL)
    expect(uResolve.status).toBe(200)
    expect(uResolve.body).toEqual({ userId: world.u })
    const vResolve = await resolveThroughRoute(SENDER_V, CONV_V_EMAIL)
    expect(vResolve.status).toBe(200)
    expect(vResolve.body).toEqual({ userId: world.v })
    expect(slack.usersInfoCalls).toBe(1)

    const { rows } = await pool.query<{
      id: string
      user_id: string
      provider_channel_id: string
      communication_channel_ref: string
      projected: boolean
      newest: boolean
    }>(
      `SELECT id, user_id, provider_channel_id, communication_channel_ref, projected,
              updated_at > (SELECT max(updated_at) FROM workflow_approval_medium_accounts
                             WHERE NOT projected) AS newest
         FROM workflow_approval_medium_accounts
        WHERE projected
        ORDER BY provider_channel_id`
    )
    expect(rows.map(({ id: _id, ...row }) => row)).toEqual([
      {
        user_id: world.u,
        provider_channel_id: CONV_U_EMAIL,
        communication_channel_ref: EMAIL_REF,
        projected: true,
        newest: true,
      },
      {
        user_id: world.v,
        provider_channel_id: CONV_V_EMAIL,
        communication_channel_ref: EMAIL_REF,
        projected: true,
        newest: true,
      },
    ])
    return { u: rows[0]!.id, v: rows[1]!.id }
  }

  type ListedAccount = { id: string; isPreferred: boolean; targets?: unknown[] }

  function preferredIds(items: ListedAccount[]): string[] {
    return items.filter(item => item.isPreferred).map(item => item.id)
  }

  function listedIds(items: ListedAccount[]): string[] {
    return items.map(item => item.id).sort()
  }

  async function observeUPreference(world: World) {
    const app = profileApp()
    const admin = await request(app).get(`/admin/users/${world.u}/workflow-approval-mediums`)
    const external = await request(app)
      .get('/external/workflow-approval-mediums')
      .set('x-user-session-token', world.uSession)
    expect(admin.status).toBe(200)
    expect(external.status).toBe(200)
    return {
      admin: admin.body.items as ListedAccount[],
      external: external.body.items as ListedAccount[],
    }
  }

  async function putPreferences(token: string, body: Record<string, unknown>) {
    return request(profileApp())
      .put('/external/me/notification-preferences')
      .set('x-user-session-token', token)
      .send({ channelFallbackEnabled: true, ...body })
  }

  async function getPreferences(token: string) {
    const response = await request(profileApp())
      .get('/external/me/notification-preferences')
      .set('x-user-session-token', token)
    expect(response.status).toBe(200)
    return response.body as Record<string, unknown>
  }

  async function observeVAndWPreferences(world: World, projectedRows: ProjectedRows | null) {
    const vGet = await getPreferences(world.vSession)
    const vPutMedium = await putPreferences(world.vSession, { preferredMedium: 'slack' })
    // Without the row V has no account id to name; an unknown id takes the
    // same reader (getVerifiedMediumAccountById) and refusal.
    const vPutAccount = await putPreferences(world.vSession, {
      preferredMedium: null,
      preferredAccountId: projectedRows?.v ?? randomUUID(),
    })
    const wGet = await getPreferences(world.wSession)
    const wPutMedium = await putPreferences(world.wSession, { preferredMedium: 'slack' })
    const wPutAccount = await putPreferences(world.wSession, {
      preferredMedium: 'slack',
      preferredAccountId: world.wCodeRow,
    })
    return {
      vGet,
      vPutMedium: { status: vPutMedium.status, body: vPutMedium.body },
      vPutAccount: { status: vPutAccount.status, body: vPutAccount.body },
      wGet,
      wPutMedium: { status: wPutMedium.status, body: wPutMedium.body },
      wPutAccount: { status: wPutAccount.status, body: wPutAccount.body },
    }
  }

  function expectedVAndWPreferences(world: World) {
    return {
      vGet: {
        preferredMedium: null,
        preferredAccountId: null,
        channelFallbackEnabled: true,
        verifiedMedia: [],
      },
      vPutMedium: { status: 400, body: { error: 'preferred_medium_not_verified' } },
      vPutAccount: { status: 400, body: { error: 'preferred_account_not_found' } },
      wGet: {
        preferredMedium: null,
        preferredAccountId: null,
        channelFallbackEnabled: true,
        verifiedMedia: ['slack'],
      },
      wPutMedium: {
        status: 200,
        body: {
          preferredMedium: 'slack',
          preferredAccountId: null,
          channelFallbackEnabled: true,
          verifiedMedia: ['slack'],
        },
      },
      wPutAccount: {
        status: 200,
        body: {
          preferredMedium: 'slack',
          preferredAccountId: world.wCodeRow,
          channelFallbackEnabled: true,
          verifiedMedia: ['slack'],
        },
      },
    }
  }

  it('Profile and preferences skip the projected row: U keeps its preferred row, V has no Slack medium, W does', async () => {
    const world = await seedWorld()
    await optInChannelFallback(world.v)
    await optInChannelFallback(world.w)
    const expectedPreferences = expectedVAndWPreferences(world)

    // Without the projected rows.
    const uWithout = await observeUPreference(world)
    expect(listedIds(uWithout.admin)).toEqual([world.uCodeRow, world.uTelegramRow].sort())
    expect(preferredIds(uWithout.admin)).toEqual([world.uTelegramRow])
    expect(preferredIds(uWithout.external)).toEqual([world.uTelegramRow])
    expect(await observeVAndWPreferences(world, null)).toEqual(expectedPreferences)

    // W's accepted PUTs are cleared so the with-row pass starts from the same
    // state; then the projected rows (t2, newer than every other row).
    const cleared = await pool.query(
      `DELETE FROM user_notification_preferences WHERE user_id = $1`,
      [world.w]
    )
    expect(cleared.rowCount).toBe(1)
    await optInChannelFallback(world.w)
    const projectedRows = await projectEmailLinkRows(world)
    const uWith = await observeUPreference(world)
    expect(listedIds(uWith.admin)).toEqual(
      [world.uCodeRow, world.uTelegramRow, projectedRows.u].sort()
    )
    expect(listedIds(uWith.external)).toEqual(
      [world.uCodeRow, world.uTelegramRow, projectedRows.u].sort()
    )
    expect(preferredIds(uWith.admin)).toEqual([world.uTelegramRow])
    expect(preferredIds(uWith.external)).toEqual([world.uTelegramRow])
    expect(await observeVAndWPreferences(world, projectedRows)).toEqual(expectedPreferences)

    // Prefer on the projected row is refused on both routes; Prefer on U's code row,
    // last (it moves updated_at), succeeds on both.
    const app = profileApp()
    const adminPreferProjected = await request(app).put(
      `/admin/users/${world.u}/workflow-approval-mediums/${projectedRows.u}/preference`
    )
    const externalPreferProjected = await request(app)
      .put(`/external/workflow-approval-mediums/${projectedRows.u}/preference`)
      .set('x-user-session-token', world.uSession)
    expect({ status: adminPreferProjected.status, body: adminPreferProjected.body }).toEqual({
      status: 404,
      body: { error: 'medium_account_not_found' },
    })
    expect({ status: externalPreferProjected.status, body: externalPreferProjected.body }).toEqual({
      status: 404,
      body: { error: 'medium_account_not_found' },
    })
    const adminPreferCode = await request(app).put(
      `/admin/users/${world.u}/workflow-approval-mediums/${world.uCodeRow}/preference`
    )
    const externalPreferCode = await request(app)
      .put(`/external/workflow-approval-mediums/${world.uCodeRow}/preference`)
      .set('x-user-session-token', world.uSession)
    expect(adminPreferCode.status).toBe(200)
    expect(adminPreferCode.body.account).toMatchObject({ id: world.uCodeRow, isPreferred: true })
    expect(externalPreferCode.status).toBe(200)
    expect(externalPreferCode.body.account).toMatchObject({
      id: world.uCodeRow,
      isPreferred: true,
    })
    const projected = await pool.query<{ updated_after_code: boolean }>(
      `SELECT x.updated_at < c.updated_at AS updated_after_code
         FROM workflow_approval_medium_accounts x, workflow_approval_medium_accounts c
        WHERE x.id = $1 AND c.id = $2`,
      [projectedRows.u, world.uCodeRow]
    )
    expect(projected.rows).toEqual([{ updated_after_code: true }])
  })

  async function insertClientNotificationsGrant(recipeName: string, targetRef: string) {
    // Written directly: upsertGrant refuses a policy whose only target is not
    // usable, which is exactly V's state.
    await pool.query(
      `INSERT INTO plugin_workload_sdk_grants
         (recipe_namespace, recipe_name, capability_family, allowed_event_types,
          allowed_target_refs, allowed_user_refs, allowed_callers, policy_reviewed_at,
          policy_reviewed_by)
       VALUES ($1, $2, 'clientNotifications', $3::jsonb, $4::jsonb, '[]'::jsonb, $5::jsonb,
               now(), 'operator-fixture')`,
      [
        SDK_RECIPE_NS,
        recipeName,
        JSON.stringify([SDK_EVENT]),
        JSON.stringify([targetRef]),
        JSON.stringify([SDK_CALLER]),
      ]
    )
  }

  async function capabilitiesReady(recipeName: string): Promise<boolean> {
    const token = issueMcpHostAccessJwt(SDK_RECIPE_NS, recipeName, undefined, {
      workflowControlScopes: ['plugin-workload-sdk'],
    }).token
    const response = await request(profileApp())
      .get('/mcp-host/plugin-workload-sdk/capabilities')
      .set('Authorization', `Bearer ${token}`)
    expect(response.status).toBe(200)
    expect(response.body.clientNotificationsPolicyState).toBe('active')
    return response.body.clientNotificationsReady as boolean
  }

  async function enqueueTargetRefNotification(notificationId: string, targetRef: string) {
    await enqueuePluginWorkloadSdkNotification(pool as unknown as DbClient, {
      notificationId,
      recipeNamespace: SDK_RECIPE_NS,
      recipeName: 'targetref-stream',
      callerRef: SDK_CALLER,
      eventType: SDK_EVENT,
      targetRef,
      title: 'Follow up',
      body: 'Lead is due',
    })
  }

  async function streamNotificationIds(userId: string): Promise<string[]> {
    const events = await listNotificationStreamEventsForUser(userId)
    return events.map(event => event.id)
  }

  // V's and W's grants and one queued targetRef notification each; returns the
  // observation and its expected value (V not a usable target, W one).
  async function seedTargetRefNotifications(world: World) {
    await insertClientNotificationsGrant('targetref-v', SENDER_V)
    await insertClientNotificationsGrant('targetref-w', SENDER_W)
    const deliveryV = randomUUID()
    const deliveryW = randomUUID()
    await enqueueTargetRefNotification(deliveryV, SENDER_V)
    await enqueueTargetRefNotification(deliveryW, SENDER_W)
    const deliveries = await pool.query<{ id: string; target: string }>(
      `SELECT id, audience->>'targetRef' AS target FROM notification_deliveries
        WHERE event_type = 'plugin_workload_sdk.notification' AND status = 'queued'
        ORDER BY audience->>'targetRef'`
    )
    expect(deliveries.rows.map(row => row.target)).toEqual([SENDER_V, SENDER_W])
    const deliveryIdOf = (target: string) => deliveries.rows.find(row => row.target === target)!.id

    const observe = async () => ({
      vReady: await capabilitiesReady('targetref-v'),
      wReady: await capabilitiesReady('targetref-w'),
      vStream: await streamNotificationIds(world.v),
      wStream: await streamNotificationIds(world.w),
    })
    const expected = {
      vReady: false,
      wReady: true,
      vStream: [],
      wStream: [deliveryIdOf(SENDER_W)],
    }
    return { observe, expected }
  }

  it('targetRef readers skip the projected row: V is not a usable target and gets no stream event, W is and does', async () => {
    const world = await seedWorld()
    const { observe, expected } = await seedTargetRefNotifications(world)

    expect(await observe()).toEqual(expected)
    await projectEmailLinkRows(world)
    expect(await observe()).toEqual(expected)
  })

  async function profileItems(token: string): Promise<ListedAccount[]> {
    const response = await request(profileApp())
      .get('/external/workflow-approval-mediums')
      .set('x-user-session-token', token)
    expect(response.status).toBe(200)
    return response.body.items as ListedAccount[]
  }

  function targetsOf(items: ListedAccount[], id: string): unknown[] | undefined {
    return items.find(item => item.id === id)?.targets
  }

  async function seedWithProjectedRows() {
    const world = await seedWorld()
    const projectedRows = await projectEmailLinkRows(world)
    // The email channel holds no Slack group: a projected row's target can only
    // come from its ref. The code channel holds the code links' groups.
    expect(channels.get(EMAIL_CHANNEL)!.slack).toEqual([])
    expect(channels.get(CODE_CHANNEL)!.slack).toEqual([
      expect.objectContaining({ channelId: CONV_U_CODE, userIds: [SENDER_U] }),
      expect.objectContaining({ channelId: CONV_W_CODE, userIds: [SENDER_W] }),
    ])
    return { world, projectedRows }
  }

  it('Profile target of an email-linked (projected) account comes from its ref', async () => {
    const { world, projectedRows } = await seedWithProjectedRows()
    const vItems = await profileItems(world.vSession)
    expect(vItems.map(item => item.id)).toEqual([projectedRows.v])
    expect(targetsOf(vItems, projectedRows.v)).toEqual([EMAIL_TARGET])
  })

  it('Profile target of a code-linked account is its channel', async () => {
    const { world } = await seedWithProjectedRows()
    const wItems = await profileItems(world.wSession)
    expect(wItems.map(item => item.id)).toEqual([world.wCodeRow])
    expect(targetsOf(wItems, world.wCodeRow)).toEqual([CODE_TARGET])
  })

  it('Profile lists an account whose channel was deleted with no target', async () => {
    const { world, projectedRows } = await seedWithProjectedRows()
    const before = await profileItems(world.vSession)
    expect(targetsOf(before, projectedRows.v)).toEqual([EMAIL_TARGET])
    // The deleted channel: absent from the list, a 404 rejection on a read.
    channels.delete(EMAIL_CHANNEL)
    await expect(
      gateway.getResource('communicationchannels', EMAIL_CHANNEL, NS)
    ).rejects.toMatchObject({ statusCode: 404 })
    const after = await profileItems(world.vSession)
    expect(after.map(item => item.id)).toEqual([projectedRows.v])
    expect(targetsOf(after, projectedRows.v)).toEqual([])
  })

  // The same world with no projected row: the results the base (afcdd79703)
  // already gave. It needs no projected row, so it can run on the base once the
  // beforeEach TRUNCATE leaves out the two identity tables the base does not have.
  it('without a projected row the readers give the base results', async () => {
    const world = await seedWorld()
    await optInChannelFallback(world.v)
    await optInChannelFallback(world.w)
    const u = await observeUPreference(world)
    expect(listedIds(u.admin)).toEqual([world.uCodeRow, world.uTelegramRow].sort())
    expect(preferredIds(u.admin)).toEqual([world.uTelegramRow])
    expect(preferredIds(u.external)).toEqual([world.uTelegramRow])
    expect(await observeVAndWPreferences(world, null)).toEqual(expectedVAndWPreferences(world))
    const { observe, expected } = await seedTargetRefNotifications(world)
    expect(await observe()).toEqual(expected)
    const wItems = await profileItems(world.wSession)
    expect(wItems.map(item => item.id)).toEqual([world.wCodeRow])
    expect(targetsOf(wItems, world.wCodeRow)).toEqual([CODE_TARGET])
    expect(await profileItems(world.vSession)).toEqual([])
  })
})
