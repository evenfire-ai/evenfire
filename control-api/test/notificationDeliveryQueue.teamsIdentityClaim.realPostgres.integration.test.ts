import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import {
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import {
  enqueueApprovalRequestedNotification,
  enqueueApprovalUpdatedNotification,
  enqueuePluginWorkloadSdkNotification,
} from '../src/services/notificationEmitter.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// On real PostgreSQL: Teams deliveries are claimed per CommunicationChannel
// (channel ref plus tenant, no conversation list), matched to the approver
// through an active Teams identity in the binding tenant, and acknowledged
// through the same identity. Plugin deliveries are claimed through a
// code-confirmed row of the polled channel. Every value is synthetic.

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
const SERVICE_URL = 'https://service.fixture.example.test/teams/'

type Binding = {
  medium: 'teams'
  providerChannelId: string
  providerWorkspaceId: string
  communicationChannelRef?: string
  serviceUrl?: string
}

type Audience = { userId: string } | { teamId: string }

type ClaimedRow = {
  id: string
  medium: string
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string
  serviceUrl?: string
}

function suffix(): string {
  return randomBytes(4).toString('hex')
}

/** A synthetic Entra object id, in the lower-case form identities store. */
function objectId(): string {
  return randomUUID().toLowerCase()
}

describeRealPostgres('Teams delivery claim and terminal through identities', () => {
  let adminPool: Pool
  let pool: Pool
  const database = `ndq_teams_identity_${randomBytes(6).toString('hex')}`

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

  async function createUser(): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`approver-${suffix()}@fixture.example.test`]
    )
    return result.rows[0].id
  }

  async function createTeam(userIds: string[]): Promise<string> {
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name) VALUES ($1) RETURNING id`,
      [`team-${suffix()}`]
    )
    for (const userId of userIds) {
      await pool.query(
        `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
        [team.rows[0].id, userId]
      )
    }
    return team.rows[0].id
  }

  async function createTeamsIdentity(input: {
    userId: string
    tenant: string
    accountId: string
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'teams', $2, $3, 'email')
       RETURNING id`,
      [input.userId, input.tenant, input.accountId]
    )
    return result.rows[0].id
  }

  async function createTeamsRow(input: {
    userId: string
    tenant: string
    senderId: string
    conversation: string
    ref: string | null
    projected?: boolean
  }): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, projected, verified_at)
       VALUES ($1, 'teams', $2, $3, $4, $5, $6, now())`,
      [
        input.userId,
        input.senderId,
        input.tenant,
        input.conversation,
        input.ref,
        input.projected === true,
      ]
    )
  }

  /**
   * An approval request whose payload carries the binding, in the given
   * status, with the trigger intent of the Host that started it.
   */
  async function approvalFromHost(input: {
    hostRef: string
    audience: Audience
    binding: Binding
    status: 'pending' | 'approved' | 'consumed'
  }): Promise<{
    approvalRequestId: string
    expiresAt: string
    payload: { message: string; metadata: { workflowTrigger: { providerBinding: Binding } } }
  }> {
    const payload = {
      message: 'Approve the recipe run',
      metadata: { workflowTrigger: { providerBinding: input.binding } },
    }
    const approval = await pool.query<{ id: string; expires_at: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, target_team_id,
          payload, idempotency_key)
       VALUES ($1, 'recipe', now() + INTERVAL '1 hour', $2, $3, $4, $5, $6)
       RETURNING id, expires_at`,
      [
        SANDBOX_NS,
        input.status,
        'userId' in input.audience ? input.audience.userId : null,
        'teamId' in input.audience ? input.audience.teamId : null,
        JSON.stringify(payload),
        `idem-${suffix()}`,
      ]
    )
    const approvalRequestId = approval.rows[0].id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [approvalRequestId, SANDBOX_NS, input.hostRef]
    )
    return { approvalRequestId, expiresAt: approval.rows[0].expires_at, payload }
  }

  async function requestedDelivery(input: {
    hostRef: string
    audience: Audience
    binding: Binding
  }): Promise<string> {
    const { approvalRequestId, expiresAt, payload } = await approvalFromHost({
      ...input,
      status: 'pending',
    })
    await enqueueApprovalRequestedNotification(pool as unknown as DbClient, {
      approvalRequestId,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      ...('userId' in input.audience
        ? { targetUserId: input.audience.userId }
        : { targetTeamId: input.audience.teamId }),
      payload,
      expiresAt,
    })
    return producedDelivery(`${approvalRequestId}:approval.requested`)
  }

  // The real producer (enqueueApprovalUpdatedNotification) writes the row.
  async function updatedDelivery(input: {
    hostRef: string
    userId: string
    binding: Binding
  }): Promise<string> {
    const { approvalRequestId } = await approvalFromHost({
      hostRef: input.hostRef,
      audience: { userId: input.userId },
      binding: input.binding,
      status: 'approved',
    })
    await enqueueApprovalUpdatedNotification(pool as unknown as DbClient, {
      approvalRequestId,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      targetUserId: input.userId,
      status: 'approved',
    })
    return producedDelivery(`${approvalRequestId}:approval.updated:approved`)
  }

  // The workflow_runs trigger (notify_workflow_run_update) writes the row
  // when the run reaches a final phase.
  async function runCompletedDelivery(input: {
    hostRef: string
    userId: string
    binding: Binding
  }): Promise<string> {
    const { approvalRequestId } = await approvalFromHost({
      hostRef: input.hostRef,
      audience: { userId: input.userId },
      binding: input.binding,
      status: 'consumed',
    })
    const run = await pool.query<{ run_id: string }>(
      `INSERT INTO workflow_runs
         (recipe_namespace, recipe_name, phase, actor_type, trigger_source, approval_request_id)
       VALUES ($1, 'recipe', 'Running', 'user', 'onDemand', $2)
       RETURNING run_id`,
      [SANDBOX_NS, approvalRequestId]
    )
    const runId = run.rows[0].run_id
    await pool.query(`UPDATE workflow_runs SET phase = 'Succeeded' WHERE run_id = $1`, [runId])
    return producedDelivery(`workflow.run.completed:${runId}:Succeeded`)
  }

  /** A user opted in to the channel fallback, with no stored preferred medium. */
  async function pluginUser(): Promise<string> {
    const userId = await createUser()
    await pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
       VALUES ($1::uuid, NULL, NULL, true)`,
      [userId]
    )
    return userId
  }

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
    const id = await producedDelivery(`${notificationId}:plugin_workload_sdk.notification`)
    // The producer holds the delivery for the desktop grace window; the poll
    // here runs as after that window ends.
    await makeDue(id)
    return id
  }

  async function producedDelivery(dedupeKey: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [dedupeKey]
    )
    expect(rows).toHaveLength(1)
    return rows[0].id
  }

  async function deliveryState(id: string) {
    const { rows } = await pool.query<{
      status: string
      attempts: number
      claimedRef: string | null
    }>(
      `SELECT status, attempts, claimed_communication_channel_ref AS "claimedRef"
         FROM notification_deliveries WHERE id = $1`,
      [id]
    )
    return rows[0]
  }

  /** Moves the lease of a claimed delivery to the past, so the next poll may claim it again. */
  async function makeDue(id: string): Promise<void> {
    await pool.query(
      `UPDATE notification_deliveries SET next_attempt_at = now() - INTERVAL '1 second' WHERE id = $1`,
      [id]
    )
  }

  function controlToken(hostRef: string): string {
    const callerName = hostRef.slice(`${SANDBOX_NS}/`.length)
    return issueMcpHostControlJwt(SANDBOX_NS, callerName, [hostRef], {
      scopes: ['workflow:approval:resolve'],
    }).token
  }

  /** A MockGateway holding the given `ns/name` CommunicationChannels, each owned by its Host. */
  async function gatewayOwning(owners: Record<string, string>): Promise<MockGateway> {
    const gateway = new MockGateway()
    for (const [ref, hostRef] of Object.entries(owners)) {
      const [namespace, name] = ref.split('/')
      await gateway.createResource(
        'communicationchannels',
        { metadata: { name }, spec: { hostRef } },
        namespace
      )
    }
    return gateway
  }

  function routeApp(gateway: MockGateway) {
    const app = express()
    app.use(express.json())
    app.use(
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

  function claim(
    app: express.Express,
    hostRef: string,
    query: {
      communicationChannelRef?: string
      providerWorkspaceId: string
      providerChannelId?: string
    }
  ) {
    return request(app)
      .get('/workflow-approval-notifications/deliveries')
      .query({ medium: 'teams', limit: '10', ...query })
      .set('Authorization', `Bearer ${controlToken(hostRef)}`)
  }

  async function claimed(
    app: express.Express,
    hostRef: string,
    ref: string,
    tenant: string
  ): Promise<ClaimedRow[]> {
    const response = await claim(app, hostRef, {
      communicationChannelRef: ref,
      providerWorkspaceId: tenant,
    })
    expect(response.status).toBe(200)
    return response.body.deliveries as ClaimedRow[]
  }

  function terminal(
    app: express.Express,
    action: 'ack' | 'fail',
    id: string,
    hostRef: string,
    fields: { providerUserId: string; providerChannelId: string; providerWorkspaceId: string }
  ) {
    return request(app)
      .post(`/workflow-approval-notifications/deliveries/${id}/${action}`)
      .set('Authorization', `Bearer ${controlToken(hostRef)}`)
      .send({ medium: 'teams', ...fields })
  }

  function scenario() {
    const id = suffix()
    return {
      hostRef: `${SANDBOX_NS}/caller-${id}`,
      foreignHostRef: `${SANDBOX_NS}/other-${id}`,
      tenant: randomUUID(),
      conversation: `19:${id}@thread.tacv2`,
      ref: `channels/teams-a-${id}`,
      otherRef: `channels/teams-b-${id}`,
    }
  }

  function binding(s: ReturnType<typeof scenario>, overrides: Partial<Binding> = {}): Binding {
    return {
      medium: 'teams',
      providerChannelId: s.conversation,
      providerWorkspaceId: s.tenant,
      communicationChannelRef: s.ref,
      serviceUrl: SERVICE_URL,
      ...overrides,
    }
  }

  it('a Teams claim without a channel ref answers 400 and claims nothing; the poll with the ref claims the delivery', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    // An active row in the conversation: a conversation poll would match it.
    await createTeamsRow({
      userId,
      tenant: s.tenant,
      senderId: accountId,
      conversation: s.conversation,
      ref: s.ref,
    })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const refused = await claim(app, s.hostRef, {
      providerWorkspaceId: s.tenant,
      providerChannelId: s.conversation,
    })
    expect(refused.status).toBe(400)
    expect(refused.body).toEqual({ error: 'communication_channel_ref_required' })
    await expect(
      claimNotificationDeliveries({
        medium: 'teams',
        adapter: teamsChannelMediumAdapter,
        providerChannelIds: [s.conversation],
        providerWorkspaceId: s.tenant,
        hostRef: s.hostRef,
      })
    ).rejects.toThrow('communication_channel_ref_required')
    expect(await deliveryState(delivery)).toMatchObject({ status: 'queued', attempts: 0 })

    expect((await claimed(app, s.hostRef, s.ref, s.tenant)).map(row => row.id)).toEqual([delivery])
  })

  it("the channel's Host check applies to Teams claims: another Host gets 403, the channel's Host then claims the delivery", async () => {
    const s = scenario()
    const userId = await createUser()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId: objectId() })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const foreign = await claim(app, s.foreignHostRef, {
      communicationChannelRef: s.ref,
      providerWorkspaceId: s.tenant,
    })
    expect(foreign.status).toBe(403)
    expect(foreign.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(await deliveryState(delivery)).toMatchObject({ status: 'queued', attempts: 0 })

    expect((await claimed(app, s.hostRef, s.ref, s.tenant)).map(row => row.id)).toEqual([delivery])
  })

  it('an approver with an identity and no row in the origin gets one card there, addressed by object id and origin address', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const rows = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: delivery,
      medium: 'teams',
      providerUserId: accountId,
      providerWorkspaceId: s.tenant,
      providerChannelId: s.conversation,
      serviceUrl: SERVICE_URL,
    })
    expect(await deliveryState(delivery)).toMatchObject({ status: 'retrying', attempts: 1 })
  })

  it('an approval.updated delivery claimed through a Teams identity carries the origin address', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    const delivery = await updatedDelivery({ hostRef: s.hostRef, userId, binding: binding(s) })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const rows = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: delivery,
      medium: 'teams',
      providerUserId: accountId,
      providerWorkspaceId: s.tenant,
      providerChannelId: s.conversation,
      serviceUrl: SERVICE_URL,
    })
    expect(await deliveryState(delivery)).toMatchObject({ status: 'retrying', attempts: 1 })
  })

  it('a workflow.run.completed delivery claimed through a Teams identity carries the origin address', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    const delivery = await runCompletedDelivery({
      hostRef: s.hostRef,
      userId,
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const rows = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: delivery,
      medium: 'teams',
      providerUserId: accountId,
      providerWorkspaceId: s.tenant,
      providerChannelId: s.conversation,
      serviceUrl: SERVICE_URL,
    })
    expect(await deliveryState(delivery)).toMatchObject({ status: 'retrying', attempts: 1 })
  })

  it('a team audience with two linked members gets the delivery once', async () => {
    const s = scenario()
    const first = await createUser()
    const second = await createUser()
    await createTeamsIdentity({ userId: first, tenant: s.tenant, accountId: objectId() })
    await createTeamsIdentity({ userId: second, tenant: s.tenant, accountId: objectId() })
    const teamId = await createTeam([first, second])
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { teamId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    expect((await claimed(app, s.hostRef, s.ref, s.tenant)).map(row => row.id)).toEqual([delivery])
  })

  it("only the identity in the binding's tenant matches a person with identities in two tenants", async () => {
    const s = scenario()
    const otherTenant = randomUUID()
    const twoTenants = await createUser()
    const inTenant = objectId()
    await createTeamsIdentity({ userId: twoTenants, tenant: otherTenant, accountId: objectId() })
    await createTeamsIdentity({ userId: twoTenants, tenant: s.tenant, accountId: inTenant })
    const otherTenantOnly = await createUser()
    await createTeamsIdentity({
      userId: otherTenantOnly,
      tenant: otherTenant,
      accountId: objectId(),
    })
    const matched = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId: twoTenants },
      binding: binding(s),
    })
    const unmatched = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId: otherTenantOnly },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const rows = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(rows.map(row => [row.id, row.providerUserId, row.providerWorkspaceId])).toEqual([
      [matched, inTenant, s.tenant],
    ])
    expect(await deliveryState(unmatched)).toMatchObject({ status: 'queued', attempts: 0 })
  })

  it('a request whose binding has no channel ref is not claimed, even with an active row in the conversation', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    await createTeamsRow({
      userId,
      tenant: s.tenant,
      senderId: accountId,
      conversation: s.conversation,
      ref: s.ref,
    })
    const refless = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s, { communicationChannelRef: undefined }),
    })
    const withRef = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    expect((await claimed(app, s.hostRef, s.ref, s.tenant)).map(row => row.id)).toEqual([withRef])
    expect(await deliveryState(refless)).toMatchObject({ status: 'queued', attempts: 0 })
  })

  it('a Teams plugin notification is claimed only through a code-confirmed row of the polled channel', async () => {
    const s = scenario()
    const projectedUser = await pluginUser()
    const otherChannelUser = await pluginUser()
    const confirmedUser = await pluginUser()
    await createTeamsRow({
      userId: projectedUser,
      tenant: s.tenant,
      senderId: objectId(),
      conversation: s.conversation,
      ref: s.ref,
      projected: true,
    })
    // The same person has a code-confirmed Teams row in another channel, so
    // Teams is the medium the claim picks for them: only the projected flag
    // keeps the polled channel's row out.
    await createTeamsRow({
      userId: projectedUser,
      tenant: s.tenant,
      senderId: objectId(),
      conversation: `19:other-${suffix()}@thread.tacv2`,
      ref: s.otherRef,
    })
    await createTeamsRow({
      userId: otherChannelUser,
      tenant: s.tenant,
      senderId: objectId(),
      conversation: s.conversation,
      ref: s.otherRef,
    })
    const confirmedSender = objectId()
    await createTeamsRow({
      userId: confirmedUser,
      tenant: s.tenant,
      senderId: confirmedSender,
      conversation: s.conversation,
      ref: s.ref,
    })
    const onProjected = await pluginDelivery(projectedUser)
    const onOtherChannel = await pluginDelivery(otherChannelUser)
    const onConfirmed = await pluginDelivery(confirmedUser)
    const app = routeApp(
      await gatewayOwning({ [s.ref]: s.hostRef, [s.otherRef]: s.foreignHostRef })
    )

    const rows = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(rows.map(row => [row.id, row.providerUserId])).toEqual([[onConfirmed, confirmedSender]])
    expect(await deliveryState(onConfirmed)).toMatchObject({
      status: 'retrying',
      claimedRef: s.ref,
    })
    expect(await deliveryState(onProjected)).toMatchObject({ status: 'queued', attempts: 0 })
    expect(await deliveryState(onOtherChannel)).toMatchObject({ status: 'queued', attempts: 0 })
  })

  it('the claimer acknowledges with the recipient id of the claim, and the delivery is not claimed again', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    const acked = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const [row] = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(row).toMatchObject({ id: acked, providerUserId: accountId })
    const ack = await terminal(app, 'ack', acked, s.hostRef, {
      providerUserId: row.providerUserId,
      providerChannelId: row.providerChannelId,
      providerWorkspaceId: row.providerWorkspaceId!,
    })
    expect(ack.status).toBe(204)
    expect(await deliveryState(acked)).toMatchObject({ status: 'sent', attempts: 1 })

    await makeDue(acked)
    const sibling = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    expect((await claimed(app, s.hostRef, s.ref, s.tenant)).map(next => next.id)).toEqual([sibling])
  })

  it('an identity ended between claim and acknowledge answers 404; the delivery is claimed again for another person of the audience', async () => {
    const s = scenario()
    const first = await createUser()
    const second = await createUser()
    const accounts = new Map([
      [first, objectId()],
      [second, objectId()],
    ])
    for (const [userId, accountId] of accounts) {
      await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    }
    const teamId = await createTeam([first, second])
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { teamId },
      binding: binding(s),
    })
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    const [row] = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(row.id).toBe(delivery)
    expect([...accounts.values()]).toContain(row.providerUserId)
    await pool.query(
      `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = 'user_unlink'
        WHERE medium = 'teams' AND provider_scope_id = $1 AND provider_account_id = $2`,
      [s.tenant, row.providerUserId]
    )
    const fields = {
      providerUserId: row.providerUserId,
      providerChannelId: row.providerChannelId,
      providerWorkspaceId: s.tenant,
    }
    expect((await terminal(app, 'ack', delivery, s.hostRef, fields)).status).toBe(404)
    expect(await deliveryState(delivery)).toMatchObject({ status: 'retrying', attempts: 1 })

    await makeDue(delivery)
    const [again] = await claimed(app, s.hostRef, s.ref, s.tenant)
    expect(again.id).toBe(delivery)
    expect([...accounts.values()].filter(id => id !== row.providerUserId)).toEqual([
      again.providerUserId,
    ])
  })

  it("the channel's Host check applies to a Teams acknowledge and fail: another Host gets 404, the channel's Host acknowledges", async () => {
    const s = scenario()
    const userId = await pluginUser()
    const senderId = objectId()
    await createTeamsRow({
      userId,
      tenant: s.tenant,
      senderId,
      conversation: s.conversation,
      ref: s.ref,
    })
    const delivery = await pluginDelivery(userId)
    const app = routeApp(await gatewayOwning({ [s.ref]: s.hostRef }))

    expect((await claimed(app, s.hostRef, s.ref, s.tenant)).map(row => row.id)).toEqual([delivery])
    const fields = {
      providerUserId: senderId,
      providerChannelId: s.conversation,
      providerWorkspaceId: s.tenant,
    }
    expect((await terminal(app, 'ack', delivery, s.foreignHostRef, fields)).status).toBe(404)
    expect((await terminal(app, 'fail', delivery, s.foreignHostRef, fields)).status).toBe(404)
    expect(await deliveryState(delivery)).toMatchObject({ status: 'retrying', attempts: 1 })

    expect((await terminal(app, 'ack', delivery, s.hostRef, fields)).status).toBe(204)
    expect(await deliveryState(delivery)).toMatchObject({ status: 'sent' })
  })

  it('a claim whose medium adapter does not match the polled medium is refused before any statement', async () => {
    const s = scenario()
    const userId = await createUser()
    const accountId = objectId()
    await createTeamsIdentity({ userId, tenant: s.tenant, accountId })
    await createTeamsRow({
      userId,
      tenant: s.tenant,
      senderId: accountId,
      conversation: s.conversation,
      ref: s.ref,
    })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: binding(s),
    })
    for (const adapter of [null, slackChannelMediumAdapter]) {
      await expect(
        claimNotificationDeliveries({
          medium: 'teams',
          adapter,
          providerChannelIds: [s.conversation],
          providerWorkspaceId: s.tenant,
          communicationChannelRef: s.ref,
          hostRef: s.hostRef,
        })
      ).rejects.toThrow('external_channel_medium_adapter_mismatch')
    }
    expect(await deliveryState(delivery)).toMatchObject({ status: 'queued', attempts: 0 })

    const rows = await claimNotificationDeliveries({
      medium: 'teams',
      adapter: teamsChannelMediumAdapter,
      providerWorkspaceId: s.tenant,
      communicationChannelRef: s.ref,
      hostRef: s.hostRef,
    })
    expect(rows.map(row => row.id)).toEqual([delivery])
  })
})
