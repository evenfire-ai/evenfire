import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import {
  acknowledgeNotificationDelivery,
  failNotificationDelivery,
} from '../src/services/notificationDeliveryQueueService.js'
import {
  enqueueApprovalRequestedNotification,
  enqueuePluginWorkloadSdkNotification,
} from '../src/services/notificationEmitter.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// Slack delivery claim round trip, control-api hop, on real PostgreSQL. The
// claim request replayed here is the one mcp-host sends for the body
// channel-reader posts, and the queued approval carries the provider binding
// the workflow trigger tool writes; all three are captured by their producers'
// tests in tests/contracts/workflow-approval-claim-requests.json. The replay
// must reach the claim route under the production mount path, pass the check
// that the polling Host owns the CommunicationChannel, and claim the delivery
// through the approver's identity in the binding workspace.

type ClaimContract = {
  slackChannelPoll: {
    scenario: {
      communicationChannel: { namespace: string; name: string; hostRef: string }
      providerUserId: string
    }
    providerBinding: Record<string, unknown>
    channelReaderClaim: { body: { hostRef: string } }
    controlApiClaim: { method: string; path: string; search: string }
  }
}

const contract = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../tests/contracts/workflow-approval-claim-requests.json'),
    'utf8'
  )
) as ClaimContract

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

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const SANDBOX_NS = 'sandbox-recipes'

describeRealPostgres('Slack delivery claim round trip: control-api replay', () => {
  let adminPool: Pool
  let pool: Pool
  const database = `ndq_claim_round_trip_${randomBytes(6).toString('hex')}`
  let previousDesktopFirst: boolean

  beforeAll(async () => {
    // Desktop-first holds a plugin notification for the desktop grace window
    // (notificationEmitter.ts next_attempt_at); with it off the delivery is
    // claimable at once, as after the grace window ends. Only the plugin SDK
    // block below enqueues plugin notifications.
    previousDesktopFirst = config.notificationsDesktopFirstEnabled
    config.notificationsDesktopFirstEnabled = false
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
      config.notificationsDesktopFirstEnabled = previousDesktopFirst
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  function routeApp(gateway: MockGateway) {
    const app = express()
    app.use(express.json())
    // Mounted under the same prefix app.ts gives the API router.
    app.use(
      '/api/v1',
      createUserApprovalRequestsRoutes(
        gateway as never,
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
    app.use(clerumErrorHandler)
    return app
  }

  async function gatewayWithChannelOwnedBy(hostRef: string): Promise<MockGateway> {
    const { namespace, name } = contract.slackChannelPoll.scenario.communicationChannel
    const gateway = new MockGateway()
    await gateway.createResource(
      'communicationchannels',
      { metadata: { name }, spec: { hostRef } },
      namespace
    )
    return gateway
  }

  /** Queues one approval.requested delivery for a user with a Slack identity. */
  async function queuedDelivery(pollingHostRef: string, providerUserId: string): Promise<string> {
    const { providerBinding } = contract.slackChannelPoll
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`approver-${randomBytes(4).toString('hex')}@fixture.example.test`]
    )
    const userId = user.rows[0].id
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'slack', $2, $3, 'email')`,
      [userId, providerBinding.providerWorkspaceId, providerUserId]
    )
    const payload = {
      message: 'Approve the recipe run',
      metadata: { workflowTrigger: { providerBinding } },
    }
    const approval = await pool.query<{ id: string; expires_at: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload, idempotency_key)
       VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4)
       RETURNING id, expires_at`,
      [SANDBOX_NS, userId, JSON.stringify(payload), `idem-${randomBytes(4).toString('hex')}`]
    )
    const approvalRequestId = approval.rows[0].id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [approvalRequestId, SANDBOX_NS, pollingHostRef]
    )
    // The delivery is written by the producer the approval service calls.
    await enqueueApprovalRequestedNotification(pool, {
      approvalRequestId,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      targetUserId: userId,
      payload,
      expiresAt: approval.rows[0].expires_at,
    })
    const delivery = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [`${approvalRequestId}:approval.requested`]
    )
    expect(delivery.rows).toHaveLength(1)
    return delivery.rows[0].id
  }

  async function deliveryRow(id: string) {
    const { rows } = await pool.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM notification_deliveries WHERE id = $1`,
      [id]
    )
    return rows[0]
  }

  it('the captured claim request claims the delivery only for the Host that owns the polled CommunicationChannel', async () => {
    const { channelReaderClaim, controlApiClaim, scenario } = contract.slackChannelPoll
    // mcp-host sends no hostRef: control-api takes the polling Host from the
    // control token, which the Host whose channel-reader posted the body holds.
    const pollingHostRef = channelReaderClaim.body.hostRef
    expect(controlApiClaim.method).toBe('GET')
    const token = issueMcpHostControlJwt(SANDBOX_NS, 'source-recipe', [pollingHostRef], {
      scopes: ['workflow:approval:resolve'],
    }).token
    const deliveryId = await queuedDelivery(pollingHostRef, scenario.providerUserId)
    const replay = (gateway: MockGateway) =>
      request(routeApp(gateway))
        .get(`${controlApiClaim.path}${controlApiClaim.search}`)
        .set('Authorization', `Bearer ${token}`)

    // The channel's spec.hostRef names another Host: refused, nothing claimed.
    const foreignGateway = await gatewayWithChannelOwnedBy('other-host')
    const foreignRead = vi.spyOn(foreignGateway, 'getResource')
    const refused = await replay(foreignGateway)
    expect(refused.status).toBe(403)
    expect(refused.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(foreignRead).toHaveBeenCalledTimes(1)
    expect(foreignRead).toHaveBeenLastCalledWith(
      'communicationchannels',
      scenario.communicationChannel.name,
      scenario.communicationChannel.namespace
    )
    expect(await deliveryRow(deliveryId)).toEqual({ status: 'queued', attempts: 0 })

    // Witness: the same request from the owning Host claims the row left queued.
    const ownerGateway = await gatewayWithChannelOwnedBy(pollingHostRef)
    const ownerRead = vi.spyOn(ownerGateway, 'getResource')
    const claimed = await replay(ownerGateway)
    expect(claimed.status).toBe(200)
    expect(ownerRead).toHaveBeenCalledTimes(1)
    const deliveries = claimed.body.deliveries as Array<Record<string, unknown>>
    expect(deliveries.map(delivery => delivery.id)).toEqual([deliveryId])
    expect(deliveries[0]).toMatchObject({
      medium: 'slack',
      eventType: 'approval.requested',
      providerUserId: 'U123',
      providerChannelId: 'C123',
      providerWorkspaceId: 'T123',
    })
  })

  it('after a channel moves, the new Host claims at once, the old Host stops within 30 seconds, and resolve refuses the old Host at once', async () => {
    const { controlApiClaim, providerBinding, scenario } = contract.slackChannelPoll
    const { namespace, name } = scenario.communicationChannel
    const oldHost = 'moving-host-old'
    const newHost = 'moving-host-new'
    const tokenFor = (hostRef: string) =>
      issueMcpHostControlJwt(SANDBOX_NS, 'source-recipe', [hostRef], {
        scopes: ['workflow:approval:resolve'],
      }).token
    // One router, so one owner cache, for the whole sequence.
    const gateway = await gatewayWithChannelOwnedBy(oldHost)
    const app = routeApp(gateway)
    const reads = vi.spyOn(gateway, 'getResource')
    const channelReads = () =>
      reads.mock.calls.filter(([plural]) => plural === 'communicationchannels').length
    const claim = (hostRef: string) =>
      request(app)
        .get(`${controlApiClaim.path}${controlApiClaim.search}`)
        .set('Authorization', `Bearer ${tokenFor(hostRef)}`)
    const claimedIds = (body: { deliveries: Array<{ id: string }> }) =>
      body.deliveries.map(delivery => delivery.id)
    // The owner cache runs on performance.now(); time moves only through it.
    const realNow = performance.now.bind(performance)
    let shift = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + shift)
    try {
      // Witness: before the move the old Host claims its delivery, after one read.
      const beforeMove = await queuedDelivery(oldHost, 'U-moving-old-1')
      const first = await claim(oldHost)
      expect(first.status).toBe(200)
      expect(claimedIds(first.body)).toEqual([beforeMove])
      expect(channelReads()).toBe(1)

      await gateway.updateResource(
        'communicationchannels',
        name,
        { spec: { hostRef: newHost } },
        namespace
      )

      // Inside the 30 seconds the old Host is still answered from its entry.
      // The real clock also runs, so the shift stays clear of the bound.
      shift = 29_000
      const stale = await queuedDelivery(oldHost, 'U-moving-old-2')
      const staleClaim = await claim(oldHost)
      expect(staleClaim.status).toBe(200)
      expect(claimedIds(staleClaim.body)).toEqual([stale])
      expect(channelReads()).toBe(1)

      // Resolve reads the owner live: the old Host is refused at once.
      const resolved = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${tokenFor(oldHost)}`)
        .send({
          providerIdentity: {
            medium: 'slack',
            providerUserId: 'U-moving-sender',
            providerWorkspaceId: providerBinding.providerWorkspaceId,
            providerChannelId: 'D-moving-sender',
            providerChannelType: 'im',
            providerTarget: {
              hostRef: oldHost,
              communicationChannelNamespace: namespace,
              communicationChannelName: name,
            },
          },
        })
      expect(resolved.status).toBe(403)
      expect(resolved.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(channelReads()).toBe(2)

      // The new Host claims at once, while the old Host's entry is unexpired.
      const moved = await queuedDelivery(newHost, 'U-moving-new')
      const newClaim = await claim(newHost)
      expect(newClaim.status).toBe(200)
      expect(claimedIds(newClaim.body)).toEqual([moved])
      expect(channelReads()).toBe(3)

      // The new owner's read replaced the entry: the old Host is refused.
      const left = await queuedDelivery(oldHost, 'U-moving-old-3')
      const refused = await claim(oldHost)
      expect(refused.status).toBe(403)
      expect(refused.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(channelReads()).toBe(4)
      expect(await deliveryRow(left)).toEqual({ status: 'queued', attempts: 0 })
    } finally {
      clock.mockRestore()
    }
  })

  it('ack and fail are refused for another user, workspace, conversation or Host', async () => {
    const { controlApiClaim } = contract.slackChannelPoll
    const host = 'terminal-host'
    const tokenFor = (hostRef: string) =>
      issueMcpHostControlJwt(SANDBOX_NS, 'source-recipe', [hostRef], {
        scopes: ['workflow:approval:resolve'],
      }).token
    const app = routeApp(await gatewayWithChannelOwnedBy(host))
    type Values = {
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId: string
    }
    const cases: Array<{
      action: 'ack' | 'fail'
      wrong: string
      refused: (values: Values) => Values
      hostRef: string
    }> = []
    for (const action of ['ack', 'fail'] as const) {
      cases.push(
        {
          action,
          wrong: 'user',
          hostRef: host,
          refused: v => ({ ...v, providerUserId: 'U-not-the-approver' }),
        },
        {
          action,
          wrong: 'workspace',
          hostRef: host,
          refused: v => ({ ...v, providerWorkspaceId: 'T-other-workspace' }),
        },
        {
          action,
          wrong: 'conversation',
          hostRef: host,
          refused: v => ({ ...v, providerChannelId: 'C-other-conversation' }),
        },
        { action, wrong: 'Host', hostRef: 'other-terminal-host', refused: v => v }
      )
    }
    // One claimed delivery per case, all claimed by the Host in one poll.
    const deliveryIds: string[] = []
    for (const [index] of cases.entries()) {
      deliveryIds.push(await queuedDelivery(host, `U-terminal-${index}`))
    }
    const claimed = await request(app)
      .get(`${controlApiClaim.path}${controlApiClaim.search}`)
      .set('Authorization', `Bearer ${tokenFor(host)}`)
    expect(claimed.status).toBe(200)
    const deliveries = claimed.body.deliveries as Array<Values & { id: string }>
    expect(deliveries.map(delivery => delivery.id).sort()).toEqual([...deliveryIds].sort())

    const snapshot = async (id: string) => {
      const { rows } = await pool.query<{ status: string; attempts: number; next: number }>(
        `SELECT status, attempts, extract(epoch FROM next_attempt_at)::float8 AS next
           FROM notification_deliveries WHERE id = $1`,
        [id]
      )
      return rows[0]
    }
    const terminal = (action: 'ack' | 'fail', id: string, hostRef: string, values: Values) =>
      request(app)
        .post(`/api/v1/workflow-approval-notifications/deliveries/${id}/${action}`)
        .set('Authorization', `Bearer ${tokenFor(hostRef)}`)
        .send({ medium: 'slack', ...values })

    for (const [index, testCase] of cases.entries()) {
      const label = `${testCase.action} for another ${testCase.wrong}`
      const delivery = deliveries.find(row => row.id === deliveryIds[index])!
      const values: Values = {
        providerUserId: delivery.providerUserId,
        providerChannelId: delivery.providerChannelId,
        providerWorkspaceId: delivery.providerWorkspaceId,
      }
      const claimedRow = await snapshot(delivery.id)
      expect.soft({ label, row: claimedRow }).toMatchObject({
        label,
        row: { status: 'retrying', attempts: 1 },
      })

      const refused = await terminal(
        testCase.action,
        delivery.id,
        testCase.hostRef,
        testCase.refused(values)
      )
      expect.soft({ label, status: refused.status }).toEqual({ label, status: 404 })
      expect.soft({ label, row: await snapshot(delivery.id) }).toEqual({ label, row: claimedRow })

      // Witness: the same call with the claimed values succeeds.
      const accepted = await terminal(testCase.action, delivery.id, host, values)
      expect.soft({ label, status: accepted.status }).toEqual({ label, status: 204 })
      const after = await snapshot(delivery.id)
      if (testCase.action === 'ack') {
        expect.soft({ label, status: after.status }).toEqual({ label, status: 'sent' })
      } else {
        expect.soft({ label, moved: after.next > claimedRow.next }).toEqual({ label, moved: true })
      }
    }
  })

  // Plugin SDK deliveries (plugin_workload_sdk.notification): the claim records
  // the medium it claimed through (claimed_medium) and, for a medium with an
  // adapter (Slack, Teams), the CommunicationChannel
  // (claimed_communication_channel_ref); ack and fail
  // accept only the recorded medium.
  describe('plugin SDK deliveries: ack and fail follow the claim', () => {
    const PLUGIN_HOST = 'plugin-host'
    const WORKSPACE = 'T123'

    type Account = {
      medium: 'slack' | 'telegram' | 'teams'
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId: string | null
      communicationChannelRef: string | null
    }

    const slackAccount = (channelName: string, providerUserId: string): Account => ({
      medium: 'slack',
      providerUserId,
      providerChannelId: `D-${providerUserId}`,
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: `channels/${channelName}`,
    })
    const telegramAccount = (chatId: string): Account => ({
      medium: 'telegram',
      providerUserId: chatId,
      providerChannelId: chatId,
      providerWorkspaceId: null,
      communicationChannelRef: null,
    })
    const teamsAccount = (tenant: string, conversation: string, channelName: string): Account => ({
      medium: 'teams',
      providerUserId: `aad-${tenant}`,
      providerChannelId: conversation,
      providerWorkspaceId: tenant,
      communicationChannelRef: `channels/${channelName}`,
    })

    const tokenFor = (hostRef: string) =>
      issueMcpHostControlJwt(SANDBOX_NS, 'source-recipe', [hostRef], {
        scopes: ['workflow:approval:resolve'],
      }).token

    /** A gateway holding `channels/<name>` CommunicationChannels owned by the given Hosts. */
    async function gatewayOwning(owners: Record<string, string>): Promise<MockGateway> {
      const gateway = new MockGateway()
      for (const [name, hostRef] of Object.entries(owners)) {
        await gateway.createResource(
          'communicationchannels',
          { metadata: { name }, spec: { hostRef } },
          'channels'
        )
      }
      return gateway
    }

    /** A user opted in to the channel fallback, with a stored preferred medium. */
    async function pluginUser(preferredMedium: Account['medium'] | null): Promise<string> {
      const user = await pool.query<{ id: string }>(
        `INSERT INTO users (email) VALUES ($1) RETURNING id`,
        [`plugin-${randomBytes(4).toString('hex')}@fixture.example.test`]
      )
      const userId = user.rows[0].id
      await pool.query(
        `INSERT INTO user_notification_preferences
           (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
         VALUES ($1::uuid, $2, NULL, true)`,
        [userId, preferredMedium]
      )
      return userId
    }

    async function preferMedium(userId: string, medium: Account['medium']): Promise<void> {
      await pool.query(
        `UPDATE user_notification_preferences SET preferred_medium = $2 WHERE user_id = $1::uuid`,
        [userId, medium]
      )
    }

    /** One active, code-confirmed (not projected) account row. */
    async function insertAccount(userId: string, account: Account): Promise<void> {
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())`,
        [
          userId,
          account.medium,
          account.providerUserId,
          account.providerWorkspaceId,
          account.providerChannelId,
          account.communicationChannelRef,
        ]
      )
    }

    /** The real producer (enqueuePluginWorkloadSdkNotification) writes the delivery. */
    async function pluginDelivery(userId: string): Promise<string> {
      const notificationId = randomUUID()
      await enqueuePluginWorkloadSdkNotification(pool as unknown as DbClient, {
        notificationId,
        recipeNamespace: SANDBOX_NS,
        recipeName: 'recipe',
        callerRef: `${SANDBOX_NS}/recipe`,
        eventType: 'recipe.notice',
        userRef: userId,
        title: 'Fixture notice',
        body: 'Fixture body',
      })
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
        [`${notificationId}:plugin_workload_sdk.notification`]
      )
      expect(rows).toHaveLength(1)
      return rows[0].id
    }

    /** One claim through the real route, polling the account's channel or conversation. */
    async function claimedIds(
      app: express.Express,
      hostRef: string,
      account: Account
    ): Promise<string[]> {
      const query: Record<string, string> = { medium: account.medium, limit: '10' }
      if (account.medium === 'slack' || account.medium === 'teams') {
        // Slack and Teams poll per CommunicationChannel.
        query.communicationChannelRef = account.communicationChannelRef!
        query.providerWorkspaceId = account.providerWorkspaceId!
      } else {
        query.providerChannelId = account.providerChannelId
        if (account.providerWorkspaceId) query.providerWorkspaceId = account.providerWorkspaceId
      }
      const response = await request(app)
        .get('/api/v1/workflow-approval-notifications/deliveries')
        .query(query)
        .set('Authorization', `Bearer ${tokenFor(hostRef)}`)
      expect(response.status).toBe(200)
      return (response.body.deliveries as Array<{ id: string }>).map(row => row.id).sort()
    }

    /** Ack or fail through the real route with the account's provider values. */
    function terminal(
      app: express.Express,
      action: 'ack' | 'fail',
      id: string,
      hostRef: string,
      account: Account
    ) {
      return request(app)
        .post(`/api/v1/workflow-approval-notifications/deliveries/${id}/${action}`)
        .set('Authorization', `Bearer ${tokenFor(hostRef)}`)
        .send({
          medium: account.medium,
          providerUserId: account.providerUserId,
          providerChannelId: account.providerChannelId,
          providerWorkspaceId: account.providerWorkspaceId,
        })
    }

    async function claimState(id: string) {
      const { rows } = await pool.query<{
        status: string
        attempts: number
        claimedMedium: string | null
        claimedRef: string | null
      }>(
        `SELECT status, attempts, claimed_medium AS "claimedMedium",
                claimed_communication_channel_ref AS "claimedRef"
           FROM notification_deliveries WHERE id = $1`,
        [id]
      )
      return rows[0]
    }

    /** Moves the lease of a claimed delivery to the past, so the next poll claims it again. */
    async function makeDue(id: string): Promise<void> {
      await pool.query(
        `UPDATE notification_deliveries SET next_attempt_at = now() - INTERVAL '1 second' WHERE id = $1`,
        [id]
      )
    }

    it('Telegram and Teams deliveries record their medium and are acked and failed through it', async () => {
      const app = routeApp(await gatewayOwning({ 'plugin-teams-10': PLUGIN_HOST }))
      const accounts = [
        telegramAccount('7300010'),
        teamsAccount('tenant-plugin-10', '19:plugin-10@thread.tacv2', 'plugin-teams-10'),
      ]
      for (const account of accounts) {
        const userId = await pluginUser(null)
        await insertAccount(userId, account)
        const acked = await pluginDelivery(userId)
        const failed = await pluginDelivery(userId)

        expect(await claimedIds(app, PLUGIN_HOST, account)).toEqual([acked, failed].sort())
        for (const id of [acked, failed]) {
          expect({ medium: account.medium, row: await claimState(id) }).toEqual({
            medium: account.medium,
            row: {
              status: 'retrying',
              attempts: 1,
              claimedMedium: account.medium,
              claimedRef: account.medium === 'teams' ? account.communicationChannelRef : null,
            },
          })
        }
        expect((await terminal(app, 'ack', acked, PLUGIN_HOST, account)).status).toBe(204)
        expect((await terminal(app, 'fail', failed, PLUGIN_HOST, account)).status).toBe(204)
        expect(await claimState(acked)).toMatchObject({ status: 'sent' })
        expect(await claimState(failed)).toMatchObject({ status: 'retrying', attempts: 1 })
      }
    })

    it('a delivery claimed through Slack is refused through Telegram, even with a matching Telegram row', async () => {
      const slack = slackAccount('plugin-r30', 'U-plugin-r30')
      const telegram = telegramAccount('7300030')
      const app = routeApp(await gatewayOwning({ 'plugin-r30': PLUGIN_HOST }))
      // Both rows are active: the stored preference makes the poll claim through Slack.
      const userId = await pluginUser('slack')
      await insertAccount(userId, slack)
      await insertAccount(userId, telegram)
      const delivery = await pluginDelivery(userId)

      expect(await claimedIds(app, PLUGIN_HOST, slack)).toEqual([delivery])
      const claimed = await claimState(delivery)
      for (const action of ['ack', 'fail'] as const) {
        const refused = await terminal(app, action, delivery, PLUGIN_HOST, telegram)
        expect({ action, status: refused.status }).toEqual({ action, status: 404 })
        expect(await claimState(delivery)).toEqual(claimed)
      }
      expect(claimed).toEqual({
        status: 'retrying',
        attempts: 1,
        claimedMedium: 'slack',
        claimedRef: 'channels/plugin-r30',
      })

      // Witness: the same delivery is acked through the medium it was claimed through.
      expect((await terminal(app, 'ack', delivery, PLUGIN_HOST, slack)).status).toBe(204)
      expect(await claimState(delivery)).toMatchObject({ status: 'sent' })
    })

    it('a delivery never claimed, or claimed with no recorded medium, is refused through every medium', async () => {
      const slack = slackAccount('plugin-r31', 'U-plugin-r31')
      const telegram = telegramAccount('7300031')
      const gateway = await gatewayOwning({ 'plugin-r31': PLUGIN_HOST })
      const app = routeApp(gateway)
      const reads = vi.spyOn(gateway, 'getResource')
      const userId = await pluginUser('telegram')
      await insertAccount(userId, slack)
      await insertAccount(userId, telegram)
      const queued = await pluginDelivery(userId)
      // A claim that recorded no medium: the previous image's claim UPDATE
      // sets status, attempts and the lease only.
      const unrecorded = await pluginDelivery(userId)
      await pool.query(
        `UPDATE notification_deliveries
            SET status = 'retrying', attempts = 1, next_attempt_at = now() + INTERVAL '30 seconds'
          WHERE id = $1`,
        [unrecorded]
      )
      const before = { queued: await claimState(queued), unrecorded: await claimState(unrecorded) }
      expect(before).toEqual({
        queued: { status: 'queued', attempts: 0, claimedMedium: null, claimedRef: null },
        unrecorded: { status: 'retrying', attempts: 1, claimedMedium: null, claimedRef: null },
      })

      for (const [label, id] of [
        ['never claimed', queued],
        ['no recorded medium', unrecorded],
      ] as const) {
        for (const account of [telegram, slack]) {
          for (const action of ['ack', 'fail'] as const) {
            const refused = await terminal(app, action, id, PLUGIN_HOST, account)
            expect({ label, medium: account.medium, action, status: refused.status }).toEqual({
              label,
              medium: account.medium,
              action,
              status: 404,
            })
          }
        }
      }
      expect({
        queued: await claimState(queued),
        unrecorded: await claimState(unrecorded),
      }).toEqual(before)
      // No channel was recorded, so the Slack refusals read no channel owner.
      expect(reads).not.toHaveBeenCalled()

      // Witness: once claimed through Telegram, both deliveries are acked through it.
      await makeDue(unrecorded)
      expect(await claimedIds(app, PLUGIN_HOST, telegram)).toEqual([queued, unrecorded].sort())
      for (const id of [queued, unrecorded]) {
        expect((await terminal(app, 'ack', id, PLUGIN_HOST, telegram)).status).toBe(204)
      }
    })

    it('a re-claim through Telegram records Telegram and clears the channel; the first Slack claimant is refused', async () => {
      const slack = slackAccount('plugin-r34', 'U-plugin-r34')
      const telegram = telegramAccount('7300034')
      const app = routeApp(await gatewayOwning({ 'plugin-r34': PLUGIN_HOST }))
      const userId = await pluginUser('slack')
      await insertAccount(userId, slack)
      await insertAccount(userId, telegram)
      const delivery = await pluginDelivery(userId)

      expect(await claimedIds(app, PLUGIN_HOST, slack)).toEqual([delivery])
      expect(await claimState(delivery)).toMatchObject({
        claimedMedium: 'slack',
        claimedRef: 'channels/plugin-r34',
      })

      await preferMedium(userId, 'telegram')
      await makeDue(delivery)
      expect(await claimedIds(app, PLUGIN_HOST, telegram)).toEqual([delivery])
      const reclaimed = await claimState(delivery)
      expect(reclaimed).toEqual({
        status: 'retrying',
        attempts: 2,
        claimedMedium: 'telegram',
        claimedRef: null,
      })

      const refused = await terminal(app, 'ack', delivery, PLUGIN_HOST, slack)
      expect(refused.status).toBe(404)
      expect(await claimState(delivery)).toEqual(reclaimed)

      // Witness: the Telegram claimant acks the same delivery.
      expect((await terminal(app, 'ack', delivery, PLUGIN_HOST, telegram)).status).toBe(204)
      expect(await claimState(delivery)).toMatchObject({ status: 'sent' })
    })

    /** Channel owner reads of `channels/<name>` the gateway has served. */
    function channelReads(reads: ReturnType<typeof vi.spyOn>, name: string): number {
      return reads.mock.calls.filter(
        ([plural, readName]) => plural === 'communicationchannels' && readName === name
      ).length
    }

    async function leaseState(id: string) {
      const { rows } = await pool.query<{ status: string; attempts: number; next: number }>(
        `SELECT status, attempts, extract(epoch FROM next_attempt_at)::float8 AS next
           FROM notification_deliveries WHERE id = $1`,
        [id]
      )
      return rows[0]
    }

    it('a Slack plugin delivery is acked only by the owner of the claimed channel, through an active row of that channel', async () => {
      const otherHost = 'plugin-s6-other-host'
      const gateway = await gatewayOwning({ 'plugin-s6a': PLUGIN_HOST, 'plugin-s6b': PLUGIN_HOST })
      const app = routeApp(gateway)
      const reads = vi.spyOn(gateway, 'getResource')
      const onA = slackAccount('plugin-s6a', 'U-plugin-s6')
      const userId = await pluginUser('slack')
      await insertAccount(userId, onA)
      const owned = await pluginDelivery(userId)
      const foreign = await pluginDelivery(userId)
      const disabledRow = await pluginDelivery(userId)
      const otherChannelRow = await pluginDelivery(userId)
      const all = [owned, foreign, disabledRow, otherChannelRow]

      expect(await claimedIds(app, PLUGIN_HOST, onA)).toEqual([...all].sort())
      for (const id of all) {
        expect(await claimState(id)).toMatchObject({
          status: 'retrying',
          claimedMedium: 'slack',
          claimedRef: 'channels/plugin-s6a',
        })
      }
      expect(channelReads(reads, 'plugin-s6a')).toBe(1)

      // Another Host: refused after one live read of the claimed channel.
      const before = await claimState(foreign)
      expect((await terminal(app, 'ack', foreign, otherHost, onA)).status).toBe(404)
      expect(await claimState(foreign)).toEqual(before)
      expect(channelReads(reads, 'plugin-s6a')).toBe(2)

      // The owner Host acks.
      expect((await terminal(app, 'ack', owned, PLUGIN_HOST, onA)).status).toBe(204)
      expect(await claimState(owned)).toMatchObject({ status: 'sent' })

      // The caller owns the claimed channel (the predicate answers true), but
      // the only row of that channel is disabled: refused.
      const owns = vi.fn(async (_ref: string) => true)
      const terminalValues = {
        medium: 'slack',
        adapter: slackChannelMediumAdapter,
        providerUserId: onA.providerUserId,
        providerChannelId: onA.providerChannelId,
        providerWorkspaceId: WORKSPACE,
        hostRef: PLUGIN_HOST,
        ownsCommunicationChannel: owns,
      }
      await pool.query(
        `UPDATE workflow_approval_medium_accounts SET disabled_at = now()
          WHERE user_id = $1::uuid AND communication_channel_ref = 'channels/plugin-s6a'`,
        [userId]
      )
      expect(await acknowledgeNotificationDelivery({ id: disabledRow, ...terminalValues })).toBe(
        false
      )
      expect(owns).toHaveBeenCalledTimes(1)
      expect(owns).toHaveBeenLastCalledWith('channels/plugin-s6a')
      await expect(owns.mock.results[0]!.value).resolves.toBe(true)

      // The same conversation is active on another channel the caller owns:
      // still refused, the claim bound the delivery to channel A.
      await insertAccount(userId, slackAccount('plugin-s6b', 'U-plugin-s6'))
      expect(
        await acknowledgeNotificationDelivery({ id: otherChannelRow, ...terminalValues })
      ).toBe(false)
      expect(owns).toHaveBeenCalledTimes(2)
      expect(owns).toHaveBeenLastCalledWith('channels/plugin-s6a')
      for (const id of [disabledRow, otherChannelRow]) {
        expect(await claimState(id)).toMatchObject({
          status: 'retrying',
          claimedRef: 'channels/plugin-s6a',
        })
      }
    })

    it('a Slack plugin delivery is failed only by the owner of the claimed channel', async () => {
      const gateway = await gatewayOwning({ 'plugin-s7': PLUGIN_HOST })
      const app = routeApp(gateway)
      const reads = vi.spyOn(gateway, 'getResource')
      const onA = slackAccount('plugin-s7', 'U-plugin-s7')
      const userId = await pluginUser('slack')
      await insertAccount(userId, onA)
      const delivery = await pluginDelivery(userId)
      expect(await claimedIds(app, PLUGIN_HOST, onA)).toEqual([delivery])
      const claimed = await leaseState(delivery)
      expect(claimed).toMatchObject({ status: 'retrying', attempts: 1 })

      expect((await terminal(app, 'fail', delivery, 'plugin-s7-other-host', onA)).status).toBe(404)
      expect(await leaseState(delivery)).toEqual(claimed)
      expect(channelReads(reads, 'plugin-s7')).toBe(2)

      // Witness: the owner's fail moves the lease and keeps the delivery retrying.
      expect((await terminal(app, 'fail', delivery, PLUGIN_HOST, onA)).status).toBe(204)
      const failed = await leaseState(delivery)
      expect(failed).toMatchObject({ status: 'retrying', attempts: 1 })
      expect(failed.next).toBeGreaterThan(claimed.next)

      // The `failed` outcome: a delivery claimed through the same channel whose
      // attempts reached the terminal limit (the fail SET turns attempts >= 5
      // into `failed`). Another Host is refused and leaves it unchanged; the
      // owner's fail ends it.
      const lastAttempt = await pluginDelivery(userId)
      expect(await claimedIds(app, PLUGIN_HOST, onA)).toEqual([lastAttempt])
      await pool.query(`UPDATE notification_deliveries SET attempts = 5 WHERE id = $1`, [
        lastAttempt,
      ])
      const atLimit = await leaseState(lastAttempt)
      expect(atLimit).toMatchObject({ status: 'retrying', attempts: 5 })
      const readsBefore = channelReads(reads, 'plugin-s7')
      expect((await terminal(app, 'fail', lastAttempt, 'plugin-s7-other-host', onA)).status).toBe(
        404
      )
      expect(await leaseState(lastAttempt)).toEqual(atLimit)
      expect(channelReads(reads, 'plugin-s7')).toBe(readsBefore + 1)
      expect((await terminal(app, 'fail', lastAttempt, PLUGIN_HOST, onA)).status).toBe(204)
      expect(await leaseState(lastAttempt)).toMatchObject({ status: 'failed', attempts: 5 })
    })

    it('a re-claim through another channel binds the delivery to it; the first claimant is refused', async () => {
      const hostOne = 'plugin-r34-host-1'
      const hostTwo = 'plugin-r34-host-2'
      const app = routeApp(
        await gatewayOwning({
          'plugin-r34a': hostOne,
          'plugin-r34b': hostTwo,
          'plugin-r34c': hostOne,
          'plugin-r34d': hostOne,
        })
      )

      // Re-claimed on another Host's channel, for the same conversation.
      const onA = slackAccount('plugin-r34a', 'U-plugin-r34-x')
      const onB = slackAccount('plugin-r34b', 'U-plugin-r34-x')
      const userX = await pluginUser('slack')
      await insertAccount(userX, onA)
      await insertAccount(userX, onB)
      const movedHost = await pluginDelivery(userX)
      expect(await claimedIds(app, hostOne, onA)).toEqual([movedHost])
      await makeDue(movedHost)
      expect(await claimedIds(app, hostTwo, onB)).toEqual([movedHost])
      const onHostTwo = await claimState(movedHost)
      expect(onHostTwo).toMatchObject({
        claimedMedium: 'slack',
        claimedRef: 'channels/plugin-r34b',
      })
      expect((await terminal(app, 'ack', movedHost, hostOne, onA)).status).toBe(404)
      expect(await claimState(movedHost)).toEqual(onHostTwo)
      // Witness: the second claimant acks it.
      expect((await terminal(app, 'ack', movedHost, hostTwo, onB)).status).toBe(204)

      // Re-claimed on another channel of the same Host, which has no row of
      // the first claimant's conversation.
      const onC = slackAccount('plugin-r34c', 'U-plugin-r34-y')
      const onD = {
        ...slackAccount('plugin-r34d', 'U-plugin-r34-y'),
        providerChannelId: 'D-r34-other',
      }
      const userY = await pluginUser('slack')
      await insertAccount(userY, onC)
      await insertAccount(userY, onD)
      const movedChannel = await pluginDelivery(userY)
      expect(await claimedIds(app, hostOne, onC)).toEqual([movedChannel])
      await makeDue(movedChannel)
      expect(await claimedIds(app, hostOne, onD)).toEqual([movedChannel])
      const onChannelD = await claimState(movedChannel)
      expect(onChannelD).toMatchObject({ claimedRef: 'channels/plugin-r34d' })
      expect((await terminal(app, 'ack', movedChannel, hostOne, onC)).status).toBe(404)
      expect(await claimState(movedChannel)).toEqual(onChannelD)
      // Witness: the conversation of channel D acks it.
      expect((await terminal(app, 'ack', movedChannel, hostOne, onD)).status).toBe(204)
    })

    // A re-claim that lands between the terminal path's owner read of the
    // claimed channel and its UPDATE. The owner callback runs in that window,
    // so it performs the second Host's real-route re-claim the first time it
    // is asked about the first channel, then answers as the first channel's
    // owner would. Both channels hold a row of the same conversation, so only
    // the live claimed-channel predicate can refuse the first claimant.
    async function reclaimRace(tag: 'r35' | 'r36') {
      const hostOne = `plugin-${tag}-host-1`
      const hostTwo = `plugin-${tag}-host-2`
      const app = routeApp(
        await gatewayOwning({ [`plugin-${tag}a`]: hostOne, [`plugin-${tag}b`]: hostTwo })
      )
      const onA = slackAccount(`plugin-${tag}a`, `U-plugin-${tag}`)
      const onB = slackAccount(`plugin-${tag}b`, `U-plugin-${tag}`)
      const userId = await pluginUser('slack')
      await insertAccount(userId, onA)
      await insertAccount(userId, onB)

      function ownerThatLosesTheLease(id: string) {
        const reclaims: string[][] = []
        const state: { afterReclaim?: Awaited<ReturnType<typeof leaseState>> } = {}
        const owns = vi.fn(async (ref: string) => {
          if (ref === onA.communicationChannelRef && reclaims.length === 0) {
            await makeDue(id)
            reclaims.push(await claimedIds(app, hostTwo, onB))
            state.afterReclaim = await leaseState(id)
          }
          return ref === onA.communicationChannelRef
        })
        return {
          owns,
          reclaims,
          get afterReclaim() {
            return state.afterReclaim
          },
        }
      }

      const asA = (id: string, owns: (ref: string) => Promise<boolean>) => ({
        id,
        medium: 'slack',
        adapter: slackChannelMediumAdapter,
        providerUserId: onA.providerUserId,
        providerChannelId: onA.providerChannelId,
        providerWorkspaceId: WORKSPACE,
        hostRef: hostOne,
        ownsCommunicationChannel: owns,
      })

      return { app, hostOne, hostTwo, onA, onB, userId, ownerThatLosesTheLease, asA }
    }

    it("a re-claim through another channel between the owner read and the update refuses the first claimant's ack", async () => {
      const { app, hostOne, hostTwo, onA, onB, userId, ownerThatLosesTheLease, asA } =
        await reclaimRace('r35')
      const acked = await pluginDelivery(userId)
      expect(await claimedIds(app, hostOne, onA)).toEqual([acked])
      expect(await claimState(acked)).toMatchObject({
        status: 'retrying',
        attempts: 1,
        claimedMedium: 'slack',
        claimedRef: 'channels/plugin-r35a',
      })
      const a = ownerThatLosesTheLease(acked)

      expect(await acknowledgeNotificationDelivery(asA(acked, a.owns))).toBe(false)
      // The owner check passed for the first channel, and the second Host's
      // re-claim ran inside the window and claimed this delivery.
      expect(a.owns.mock.calls).toEqual([['channels/plugin-r35a']])
      await expect(a.owns.mock.results[0]!.value).resolves.toBe(true)
      expect(a.reclaims).toEqual([[acked]])
      // The first claimant's ack wrote nothing.
      expect(await claimState(acked)).toEqual({
        status: 'retrying',
        attempts: 2,
        claimedMedium: 'slack',
        claimedRef: 'channels/plugin-r35b',
      })
      // Witness: the second claimant acks it.
      expect((await terminal(app, 'ack', acked, hostTwo, onB)).status).toBe(204)
      expect(await claimState(acked)).toMatchObject({ status: 'sent' })
    })

    it("a re-claim through another channel between the owner read and the update refuses the first claimant's fail", async () => {
      const { app, hostOne, hostTwo, onA, onB, userId, ownerThatLosesTheLease, asA } =
        await reclaimRace('r36')
      const failed = await pluginDelivery(userId)
      expect(await claimedIds(app, hostOne, onA)).toEqual([failed])
      const f = ownerThatLosesTheLease(failed)

      expect(await failNotificationDelivery(asA(failed, f.owns))).toBe(false)
      expect(f.owns.mock.calls).toEqual([['channels/plugin-r36a']])
      await expect(f.owns.mock.results[0]!.value).resolves.toBe(true)
      expect(f.reclaims).toEqual([[failed]])
      // The lease is exactly as the second Host's claim left it: the first
      // claimant's fail moved neither the attempts nor next_attempt_at.
      const leaseB = await leaseState(failed)
      expect(leaseB).toEqual(f.afterReclaim)
      expect(leaseB).toMatchObject({ status: 'retrying', attempts: 2 })
      // Witness: the second claimant's fail moves the lease.
      expect((await terminal(app, 'fail', failed, hostTwo, onB)).status).toBe(204)
      expect((await leaseState(failed)).next).toBeGreaterThan(leaseB.next)
    })

    it('a failed owner read of the claimed channel answers 500 and leaves the delivery claimed', async () => {
      const onA = slackAccount('plugin-s11', 'U-plugin-s11')
      const userId = await pluginUser('slack')
      await insertAccount(userId, onA)
      const delivery = await pluginDelivery(userId)
      expect(
        await claimedIds(
          routeApp(await gatewayOwning({ 'plugin-s11': PLUGIN_HOST })),
          PLUGIN_HOST,
          onA
        )
      ).toEqual([delivery])
      const claimed = await leaseState(delivery)

      // A new router holds no owner entry, so the ack reads the owner live.
      const failing = await gatewayOwning({ 'plugin-s11': PLUGIN_HOST })
      const reads = vi.spyOn(failing, 'getResource')
      failing.failGetResource('communicationchannels', new Error('apiserver unavailable'))
      const response = await terminal(routeApp(failing), 'ack', delivery, PLUGIN_HOST, onA)
      expect(response.status).toBe(500)
      expect(reads).toHaveBeenCalledTimes(1)
      expect(reads).toHaveBeenLastCalledWith('communicationchannels', 'plugin-s11', 'channels')
      expect(await leaseState(delivery)).toEqual(claimed)
    })

    it('ack reads only the claimed channel, not the other channels of the same conversation', async () => {
      const hostA = 'plugin-s25-host-a'
      const hostB = 'plugin-s25-host-b'
      const gateway = await gatewayOwning({ 'plugin-s25a': hostA, 'plugin-s25b': hostB })
      const app = routeApp(gateway)
      const readStore = gateway.getResource.bind(gateway)
      const reads = vi.spyOn(gateway, 'getResource')
      const onA = slackAccount('plugin-s25a', 'U-plugin-s25')
      const onB = slackAccount('plugin-s25b', 'U-plugin-s25')
      const userId = await pluginUser('slack')
      await insertAccount(userId, onA)
      await insertAccount(userId, onB)
      const first = await pluginDelivery(userId)
      const second = await pluginDelivery(userId)
      const third = await pluginDelivery(userId)
      expect(await claimedIds(app, hostA, onA)).toEqual([first, second, third].sort())
      expect(reads).toHaveBeenCalledTimes(1)
      expect(channelReads(reads, 'plugin-s25a')).toBe(1)

      expect((await terminal(app, 'ack', first, hostA, onA)).status).toBe(204)
      expect(reads).toHaveBeenCalledTimes(1)

      reads.mockImplementation(async (plural, name, namespace) => {
        if (name === 'plugin-s25b') throw new Error('apiserver unavailable')
        return readStore(plural, name, namespace)
      })
      expect((await terminal(app, 'ack', second, hostA, onA)).status).toBe(204)
      expect(reads).toHaveBeenCalledTimes(1)

      const before = await claimState(third)
      expect((await terminal(app, 'ack', third, hostB, onB)).status).toBe(404)
      expect(reads).toHaveBeenCalledTimes(2)
      expect(reads).toHaveBeenLastCalledWith('communicationchannels', 'plugin-s25a', 'channels')
      expect(await claimState(third)).toEqual(before)
      expect({ first: await claimState(first), second: await claimState(second) }).toMatchObject({
        first: { status: 'sent' },
        second: { status: 'sent' },
      })
    })
  })
})
