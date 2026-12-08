import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { enqueueApprovalRequestedNotification } from '../src/services/notificationEmitter.js'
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

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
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
})
