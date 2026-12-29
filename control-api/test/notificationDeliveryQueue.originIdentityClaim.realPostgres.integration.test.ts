import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import jwt from 'jsonwebtoken'
import { createHash, randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { disableCommunicationChannelAccounts } from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import {
  enqueueApprovalRequestedNotification,
  enqueueApprovalUpdatedNotification,
} from '../src/services/notificationEmitter.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import {
  type McpHostControlClaims,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, teamsFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// On real PostgreSQL: a Slack approval delivery is
// claimed by the poller of the binding's CommunicationChannel and matched to
// the approver through an active external channel identity in the binding
// workspace.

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

type Binding = {
  medium: string
  providerChannelId: string
  providerWorkspaceId: string
  communicationChannelRef?: string
}

type Audience = { userId: string } | { teamId: string }

function suffix(): string {
  return randomBytes(4).toString('hex')
}

describeRealPostgres('Slack approval delivery matched through identities', () => {
  let adminPool: Pool
  let pool: Pool
  const database = `ndq_origin_identity_${randomBytes(6).toString('hex')}`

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

  // The plugin branch of the claim escalates only for a user whose preferences
  // row has channel_fallback_enabled = true (opt-in, migration
  // 0161_notification_channel_fallback_default_off). NULL preferences keep the
  // claim's default medium choice.
  async function optInChannelFallback(userId: string): Promise<void> {
    await pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
       VALUES ($1::uuid, NULL, NULL, true)`,
      [userId]
    )
  }

  async function createTeam(members: Array<{ userId: string; status: 'active' | 'deleted' }>) {
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name) VALUES ($1) RETURNING id`,
      [`team-${suffix()}`]
    )
    for (const member of members) {
      await pool.query(
        `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', $3)`,
        [team.rows[0].id, member.userId, member.status]
      )
    }
    return team.rows[0].id
  }

  async function createIdentity(input: {
    userId: string
    workspaceId: string
    accountId: string
    createdAt?: string
    origin?: 'email' | 'code'
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, created_at)
       VALUES ($1, 'slack', $2, $3, $4, COALESCE($5::timestamptz, now()))
       RETURNING id`,
      [
        input.userId,
        input.workspaceId,
        input.accountId,
        input.origin ?? 'email',
        input.createdAt ?? null,
      ]
    )
    return result.rows[0].id
  }

  async function createAccountRow(input: {
    userId: string
    workspaceId: string
    accountId: string
    channelId: string
    ref: string
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, 'slack', $2, $3, $4, $5, now())
       RETURNING id`,
      [input.userId, input.accountId, input.workspaceId, input.channelId, input.ref]
    )
    return result.rows[0].id
  }

  async function createApproval(input: {
    hostRef: string
    audience: Audience
    binding: Binding | null
    status?: string
    expired?: boolean
  }): Promise<string> {
    const payload = approvalPayload(input.binding)
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, target_team_id,
          payload, idempotency_key)
       VALUES ($1, 'recipe', CASE WHEN $2 THEN now() - INTERVAL '1 minute' ELSE now() + INTERVAL '1 hour' END,
               $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        SANDBOX_NS,
        input.expired === true,
        input.status ?? 'pending',
        'userId' in input.audience ? input.audience.userId : null,
        'teamId' in input.audience ? input.audience.teamId : null,
        JSON.stringify(payload),
        `idem-${suffix()}`,
      ]
    )
    const approvalRequestId = result.rows[0].id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [approvalRequestId, SANDBOX_NS, input.hostRef]
    )
    return approvalRequestId
  }

  function audienceTarget(audience: Audience) {
    return 'userId' in audience
      ? { targetUserId: audience.userId }
      : { targetTeamId: audience.teamId }
  }

  function approvalPayload(binding: Binding | null) {
    return {
      message: 'Approve the recipe run',
      metadata: binding ? { workflowTrigger: { providerBinding: binding } } : {},
    }
  }

  async function enqueue(input: {
    eventType: string
    audience: Audience
    payload: Record<string, unknown>
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO notification_deliveries (event_type, dedupe_key, audience, payload, status)
       VALUES ($1, $2, $3, $4, 'queued')
       RETURNING id`,
      [
        input.eventType,
        `dedupe-${suffix()}`,
        JSON.stringify(input.audience),
        JSON.stringify(input.payload),
      ]
    )
    return result.rows[0].id
  }

  /** The one delivery a producer wrote under `dedupeKey`. */
  async function producedDelivery(dedupeKey: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [dedupeKey]
    )
    expect(rows).toHaveLength(1)
    return rows[0].id
  }

  // The approval service's producer writes the delivery, with the approval's
  // expiry and metadata.
  async function requestedDelivery(input: {
    hostRef: string
    audience: Audience
    binding: Binding | null
  }): Promise<string> {
    const approvalRequestId = await createApproval(input)
    const approval = await pool.query<{ expires_at: string }>(
      `SELECT expires_at FROM workflow_approval_requests WHERE id = $1`,
      [approvalRequestId]
    )
    await enqueueApprovalRequestedNotification(pool as unknown as DbClient, {
      approvalRequestId,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      ...audienceTarget(input.audience),
      payload: approvalPayload(input.binding),
      expiresAt: approval.rows[0].expires_at,
    })
    return producedDelivery(`${approvalRequestId}:approval.requested`)
  }

  // An approval.requested delivery of an approval that has already expired,
  // written by hand: the producer would give the delivery the approval's past
  // expiry, and the claim would then skip it for its own expiry instead of the
  // approval's.
  async function expiredApprovalRequestedDelivery(input: {
    hostRef: string
    audience: Audience
    binding: Binding
  }): Promise<string> {
    const approvalRequestId = await createApproval({ ...input, expired: true })
    return enqueue({
      eventType: 'approval.requested',
      audience: input.audience,
      payload: { approvalRequestId, metadata: approvalPayload(input.binding).metadata },
    })
  }

  async function updatedDelivery(input: { hostRef: string; audience: Audience; binding: Binding }) {
    const approvalRequestId = await createApproval({ ...input, status: 'approved' })
    await enqueueApprovalUpdatedNotification(pool as unknown as DbClient, {
      approvalRequestId,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      ...audienceTarget(input.audience),
      status: 'approved',
    })
    return producedDelivery(`${approvalRequestId}:approval.updated:approved`)
  }

  // The workflow_runs trigger writes the delivery when the run reaches a
  // final phase.
  async function runCompletedDelivery(input: {
    hostRef: string
    audience: Audience
    binding: Binding
    expired?: boolean
  }) {
    const approvalRequestId = await createApproval({ ...input, status: 'consumed' })
    const run = await pool.query<{ run_id: string }>(
      `INSERT INTO workflow_runs
         (recipe_namespace, recipe_name, phase, actor_type, trigger_source, approval_request_id)
       VALUES ($1, 'recipe', 'Running', 'user', 'onDemand', $2)
       RETURNING run_id`,
      [SANDBOX_NS, approvalRequestId]
    )
    await pool.query(`UPDATE workflow_runs SET phase = 'Succeeded' WHERE run_id = $1`, [
      run.rows[0].run_id,
    ])
    return producedDelivery(`workflow.run.completed:${run.rows[0].run_id}:Succeeded`)
  }

  function claimSlack(input: {
    ref: string
    workspaceId: string
    hostRef: string
    limit?: number
  }) {
    return claimNotificationDeliveries({
      medium: 'slack',
      adapter: slackChannelMediumAdapter,
      communicationChannelRef: input.ref,
      providerWorkspaceId: input.workspaceId,
      hostRef: input.hostRef,
      limit: input.limit ?? 10,
    })
  }

  function controlToken(hostRef: string): string {
    const callerName = hostRef.slice(`${SANDBOX_NS}/`.length)
    return issueMcpHostControlJwt(SANDBOX_NS, callerName, [hostRef], {
      scopes: ['workflow:approval:resolve'],
    }).token
  }

  function routeApp(gateway = new MockGateway()) {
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
    // As app.ts mounts it: errors passed to next(err) get the production answer.
    app.use(clerumErrorHandler)
    return app
  }

  /** A MockGateway holding the CommunicationChannel of `ref`, owned by `hostRef`. */
  async function gatewayWithChannel(ref: string, hostRef: string): Promise<MockGateway> {
    const gateway = new MockGateway()
    const [namespace, name] = ref.split('/')
    await gateway.createResource(
      'communicationchannels',
      { metadata: { name }, spec: { hostRef } },
      namespace
    )
    return gateway
  }

  function scenario() {
    const id = suffix()
    return {
      hostRef: `${SANDBOX_NS}/caller-${id}`,
      workspaceId: `T${id.toUpperCase()}`,
      channelId: `C${id.toUpperCase()}`,
      ref: `channels/slack-a-${id}`,
      otherRef: `channels/slack-b-${id}`,
    }
  }

  // The seed is an identity with no account row of its key. The matcher and the
  // claim read active rows only, so it stands for a key whose last channel was
  // deleted: its identity stays and its rows are disabled.
  it('each event type is claimed once by the binding ref through an email identity with no account row in the origin', async () => {
    const s = scenario()
    const userId = await createUser()
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-EMAIL-1' })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const audience = { userId }
    const requested = await requestedDelivery({ hostRef: s.hostRef, audience, binding })
    const completed = await runCompletedDelivery({ hostRef: s.hostRef, audience, binding })
    const updated = await updatedDelivery({ hostRef: s.hostRef, audience, binding })

    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed.map(row => row.id).sort()).toEqual([requested, completed, updated].sort())
    for (const row of claimed) {
      expect(row.medium).toBe('slack')
      expect(row.providerChannelId).toBe(s.channelId)
      expect(row.providerUserId).toBe('U-EMAIL-1')
      expect(row.providerWorkspaceId).toBe(s.workspaceId)
    }
  })

  it('a team audience is claimed through the second active member, the only one with an identity', async () => {
    const s = scenario()
    const first = await createUser()
    const second = await createUser()
    const teamId = await createTeam([
      { userId: first, status: 'active' },
      { userId: second, status: 'active' },
    ])
    await createIdentity({ userId: second, workspaceId: s.workspaceId, accountId: 'U-TEAM-2' })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { teamId },
      binding: {
        medium: 'slack',
        providerChannelId: s.channelId,
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      },
    })

    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed).toHaveLength(1)
    expect(claimed[0]).toMatchObject({
      id: delivery,
      providerUserId: 'U-TEAM-2',
      providerChannelId: s.channelId,
    })
  })

  it('a code-linked approver with an account row in the origin is claimed once', async () => {
    const s = scenario()
    const userId = await createUser()
    await createIdentity({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-CODE-1',
      origin: 'code',
    })
    await createAccountRow({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-CODE-1',
      channelId: s.channelId,
      ref: s.ref,
    })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: {
        medium: 'slack',
        providerChannelId: s.channelId,
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      },
    })

    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed).toEqual([
      expect.objectContaining({
        id: delivery,
        providerUserId: 'U-CODE-1',
        providerChannelId: s.channelId,
      }),
    ])
  })

  it('only the group of the binding ref claims; another CC on the same Host claims nothing', async () => {
    const s = scenario()
    const userId = await createUser()
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-TWO-BOTS' })
    // The approver's account row carries the other bot's ref in the origin.
    await createAccountRow({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-TWO-BOTS',
      channelId: s.channelId,
      ref: s.otherRef,
    })
    const delivery = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: {
        medium: 'slack',
        providerChannelId: s.channelId,
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      },
    })

    const otherBot = await claimSlack({
      ref: s.otherRef,
      workspaceId: s.workspaceId,
      hostRef: s.hostRef,
    })
    const bindingBot = await claimSlack({
      ref: s.ref,
      workspaceId: s.workspaceId,
      hostRef: s.hostRef,
    })

    expect(otherBot).toHaveLength(0)
    expect(bindingBot.map(row => row.id)).toEqual([delivery])
  })

  it('an identity in another workspace does not match; a matching delivery in the same poll does', async () => {
    const s = scenario()
    const foreign = await createUser()
    const local = await createUser()
    await createIdentity({
      userId: foreign,
      workspaceId: `${s.workspaceId}-OTHER`,
      accountId: 'U-FOREIGN',
    })
    await createIdentity({ userId: local, workspaceId: s.workspaceId, accountId: 'U-LOCAL' })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    await requestedDelivery({ hostRef: s.hostRef, audience: { userId: foreign }, binding })
    const witness = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId: local },
      binding,
    })

    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed.map(row => row.id)).toEqual([witness])
  })

  it('a binding without a ref is claimed only through the compatibility condition, with the base expiry check', async () => {
    const s = scenario()
    const withRow = await createUser()
    const withoutRow = await createUser()
    await createIdentity({ userId: withRow, workspaceId: s.workspaceId, accountId: 'U-COMPAT-ROW' })
    await createIdentity({
      userId: withoutRow,
      workspaceId: s.workspaceId,
      accountId: 'U-COMPAT-NOROW',
    })
    await createAccountRow({
      userId: withRow,
      workspaceId: s.workspaceId,
      accountId: 'U-COMPAT-ROW',
      channelId: s.channelId,
      ref: s.ref,
    })
    const legacyBinding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
    }
    const compat = await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId: withRow },
      binding: legacyBinding,
    })
    await requestedDelivery({
      hostRef: s.hostRef,
      audience: { userId: withoutRow },
      binding: legacyBinding,
    })
    await expiredApprovalRequestedDelivery({
      hostRef: s.hostRef,
      audience: { userId: withRow },
      binding: legacyBinding,
    })

    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed).toEqual([
      expect.objectContaining({
        id: compat,
        providerUserId: 'U-COMPAT-ROW',
        providerChannelId: s.channelId,
      }),
    ])
  })

  it('a run.completed of a binding without a ref is claimed past war.expires_at (base check)', async () => {
    const s = scenario()
    const userId = await createUser()
    await createAccountRow({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-COMPAT-RUN',
      channelId: s.channelId,
      ref: s.ref,
    })
    const delivery = await runCompletedDelivery({
      hostRef: s.hostRef,
      audience: { userId },
      binding: {
        medium: 'slack',
        providerChannelId: s.channelId,
        providerWorkspaceId: s.workspaceId,
      },
      expired: true,
    })

    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed.map(row => row.id)).toEqual([delivery])
  })

  it('a team audience gives one row per delivery, the oldest identity, and LIMIT counts deliveries', async () => {
    const s = scenario()
    const members = [await createUser(), await createUser(), await createUser()]
    const teamId = await createTeam(members.map(userId => ({ userId, status: 'active' as const })))
    await createIdentity({
      userId: members[1],
      workspaceId: s.workspaceId,
      accountId: 'U-OLDEST',
      createdAt: '2026-01-01T00:00:00Z',
    })
    await createIdentity({
      userId: members[0],
      workspaceId: s.workspaceId,
      accountId: 'U-MIDDLE',
      createdAt: '2026-02-01T00:00:00Z',
    })
    await createIdentity({
      userId: members[2],
      workspaceId: s.workspaceId,
      accountId: 'U-NEWEST',
      createdAt: '2026-03-01T00:00:00Z',
    })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const first = await requestedDelivery({ hostRef: s.hostRef, audience: { teamId }, binding })
    const second = await requestedDelivery({ hostRef: s.hostRef, audience: { teamId }, binding })

    const claimed = await claimSlack({
      ref: s.ref,
      workspaceId: s.workspaceId,
      hostRef: s.hostRef,
      limit: 2,
    })

    expect(claimed.map(row => row.id).sort()).toEqual([first, second].sort())
    expect(claimed.map(row => row.providerUserId)).toEqual(['U-OLDEST', 'U-OLDEST'])
  })

  it('ack and fail through the real routes match the identity the claim delivered', async () => {
    const s = scenario()
    const userId = await createUser()
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-ACK' })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const acked = await requestedDelivery({ hostRef: s.hostRef, audience: { userId }, binding })
    const failed = await requestedDelivery({ hostRef: s.hostRef, audience: { userId }, binding })
    const token = controlToken(s.hostRef)
    const app = routeApp(await gatewayWithChannel(s.ref, s.hostRef))

    const claimedResponse = await request(app)
      .get('/workflow-approval-notifications/deliveries')
      .query({
        medium: 'slack',
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      })
      .set('Authorization', `Bearer ${token}`)
    expect(claimedResponse.status).toBe(200)
    const claimed = claimedResponse.body.deliveries as Array<{
      id: string
      medium: string
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId: string
    }>
    expect(claimed.map(row => row.id).sort()).toEqual([acked, failed].sort())
    // The claim records the medium of an approval delivery and no channel: the
    // claimed channel is recorded only for a plugin delivery claimed through a
    // medium with an adapter (Slack, Teams).
    const recorded = await pool.query<{
      id: string
      claimedMedium: string | null
      claimedRef: string | null
    }>(
      `SELECT id, claimed_medium AS "claimedMedium",
              claimed_communication_channel_ref AS "claimedRef"
         FROM notification_deliveries WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[acked, failed]]
    )
    expect(recorded.rows).toEqual(
      [acked, failed].sort().map(id => ({ id, claimedMedium: 'slack', claimedRef: null }))
    )
    const byId = new Map(claimed.map(row => [row.id, row]))
    const fields = (id: string) => {
      const row = byId.get(id)!
      return {
        medium: row.medium,
        providerUserId: row.providerUserId,
        providerChannelId: row.providerChannelId,
        providerWorkspaceId: row.providerWorkspaceId,
      }
    }

    // A new router holds no owner entry: an owner call from ack or fail would
    // read the channel from this gateway.
    const terminalGateway = await gatewayWithChannel(s.ref, s.hostRef)
    const terminalApp = routeApp(terminalGateway)
    const terminalReads = vi.spyOn(terminalGateway, 'getResource')
    const ack = await request(terminalApp)
      .post(`/workflow-approval-notifications/deliveries/${acked}/ack`)
      .send(fields(acked))
      .set('Authorization', `Bearer ${token}`)
    const fail = await request(terminalApp)
      .post(`/workflow-approval-notifications/deliveries/${failed}/fail`)
      .send({ ...fields(failed), error: 'slack_post_failed' })
      .set('Authorization', `Bearer ${token}`)

    expect(ack.status).toBe(204)
    expect(fail.status).toBe(204)
    // An approval delivery records no channel: ack and fail make no owner call.
    expect(terminalReads).not.toHaveBeenCalled()
    const rows = await pool.query<{ id: string; status: string; attempts: number }>(
      `SELECT id, status, attempts FROM notification_deliveries WHERE id = ANY($1::uuid[])`,
      [[acked, failed]]
    )
    const state = new Map(rows.rows.map(row => [row.id, row]))
    expect(state.get(acked)).toMatchObject({ status: 'sent', attempts: 1 })
    expect(state.get(failed)).toMatchObject({ status: 'retrying', attempts: 1 })

    await pool.query(
      `UPDATE notification_deliveries SET next_attempt_at = now() - INTERVAL '1 minute' WHERE id = ANY($1::uuid[])`,
      [[acked, failed]]
    )
    const reclaimed = await claimSlack({
      ref: s.ref,
      workspaceId: s.workspaceId,
      hostRef: s.hostRef,
    })
    // The acked delivery is not re-posted; the failed one is retried.
    expect(reclaimed.map(row => row.id)).toEqual([failed])
  })

  it("after the delete of the key's last channel, ack and fail of the claimed deliveries answer 204 and the failed one is claimed again", async () => {
    const s = scenario()
    const userId = await createUser()
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-S27' })
    // The key's only active row is on the other channel.
    await createAccountRow({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-S27',
      channelId: s.channelId,
      ref: s.otherRef,
    })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const acked = await requestedDelivery({ hostRef: s.hostRef, audience: { userId }, binding })
    const failed = await requestedDelivery({ hostRef: s.hostRef, audience: { userId }, binding })
    const token = controlToken(s.hostRef)
    const app = routeApp(await gatewayWithChannel(s.ref, s.hostRef))

    const claimedResponse = await request(app)
      .get('/workflow-approval-notifications/deliveries')
      .query({
        medium: 'slack',
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      })
      .set('Authorization', `Bearer ${token}`)
    expect(claimedResponse.status).toBe(200)
    const claimed = claimedResponse.body.deliveries as Array<{
      id: string
      medium: string
      providerUserId: string
      providerChannelId: string
      providerWorkspaceId: string
    }>
    expect(claimed.map(row => row.id).sort()).toEqual([acked, failed].sort())
    const byId = new Map(claimed.map(row => [row.id, row]))
    const fields = (id: string) => {
      const row = byId.get(id)!
      return {
        medium: row.medium,
        providerUserId: row.providerUserId,
        providerChannelId: row.providerChannelId,
        providerWorkspaceId: row.providerWorkspaceId,
      }
    }

    await expect(disableCommunicationChannelAccounts(s.otherRef)).resolves.toBe(1)

    const ack = await request(app)
      .post(`/workflow-approval-notifications/deliveries/${acked}/ack`)
      .send(fields(acked))
      .set('Authorization', `Bearer ${token}`)
    const fail = await request(app)
      .post(`/workflow-approval-notifications/deliveries/${failed}/fail`)
      .send({ ...fields(failed), error: 'slack_post_failed' })
      .set('Authorization', `Bearer ${token}`)
    expect(ack.status).toBe(204)
    expect(fail.status).toBe(204)
    const rows = await pool.query<{ id: string; status: string; attempts: number }>(
      `SELECT id, status, attempts FROM notification_deliveries WHERE id = ANY($1::uuid[])`,
      [[acked, failed]]
    )
    const state = new Map(rows.rows.map(row => [row.id, row]))
    expect(state.get(acked)).toMatchObject({ status: 'sent', attempts: 1 })
    expect(state.get(failed)).toMatchObject({ status: 'retrying', attempts: 1 })

    // The key still has no active account row; the retry is claimed through the
    // identity.
    await pool.query(
      `UPDATE notification_deliveries SET next_attempt_at = now() - INTERVAL '1 minute' WHERE id = ANY($1::uuid[])`,
      [[acked, failed]]
    )
    const reclaimed = await claimSlack({
      ref: s.ref,
      workspaceId: s.workspaceId,
      hostRef: s.hostRef,
    })
    expect(reclaimed.map(row => row.id)).toEqual([failed])
  })

  // Teams claims by channel ref need the ref and an active Teams identity;
  // ack matches the identity's recipient id. The decision cases cover a binding
  // without a channel ref and an active identity with a matching binding ref.
  describe('Teams base comparison', () => {
    async function teamsSetup() {
      const s = scenario()
      const tenant = TEAMS_FIXTURE.tenantId
      const conversation = TEAMS_FIXTURE.conversationId
      const ref = TEAMS_FIXTURE.teamsRef
      const objectId = TEAMS_FIXTURE.otherObjectUserId
      const userId = await createUser()
      await pool.query(
        `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'recipe')`,
        [userId, SANDBOX_NS]
      )
      const binding: Binding = {
        medium: 'teams',
        providerChannelId: conversation,
        providerWorkspaceId: tenant,
        communicationChannelRef: ref,
      }
      return { s, tenant, conversation, ref, objectId, userId, binding }
    }

    async function teamsRow(userId: string, tenant: string, conversation: string, ref: string) {
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at)
         VALUES ($1, 'teams', 'aad-teams-user', $2, $3, $4, now())`,
        [userId, tenant, conversation, ref]
      )
    }

    it('Teams claim by channel ref needs the ref and the approver Teams identity, then ack by identity answers 204 and fail of the sent delivery answers 404', async () => {
      const { s, tenant, conversation, ref, objectId, userId, binding } = await teamsSetup()
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'teams', $2, $3, 'code')`,
        [userId, tenant, objectId]
      )
      const delivery = await requestedDelivery({
        hostRef: s.hostRef,
        audience: { userId },
        binding,
      })
      const app = routeApp(await gatewayWithChannel(ref, s.hostRef))
      const token = controlToken(s.hostRef)
      const state = async () =>
        (
          await pool.query<{ status: string; attempts: number }>(
            `SELECT status, attempts FROM notification_deliveries WHERE id = $1`,
            [delivery]
          )
        ).rows[0]

      // A Teams claim without a channel ref is refused and leaves the delivery
      // queued.
      const withoutRef = await request(app)
        .get('/workflow-approval-notifications/deliveries')
        .query({
          medium: 'teams',
          providerChannelIds: [conversation],
          providerWorkspaceId: tenant,
        })
        .set('Authorization', `Bearer ${token}`)
      expect(withoutRef.status).toBe(400)
      expect(withoutRef.body).toEqual({ error: 'communication_channel_ref_required' })
      expect(await state()).toMatchObject({ status: 'queued', attempts: 0 })

      // The claim by channel ref matches the active Teams identity in the
      // binding's tenant once, with the identity's object id as recipient.
      const claimed = await request(app)
        .get('/workflow-approval-notifications/deliveries')
        .query({
          medium: 'teams',
          providerWorkspaceId: tenant,
          communicationChannelRef: ref,
          limit: '10',
        })
        .set('Authorization', `Bearer ${token}`)
      expect(claimed.status).toBe(200)
      const deliveries = claimed.body.deliveries as Array<{
        id: string
        medium: string
        providerUserId: string
        providerChannelId: string
        providerWorkspaceId: string
      }>
      expect(deliveries).toHaveLength(1)
      expect(deliveries[0]).toMatchObject({
        id: delivery,
        medium: 'teams',
        providerUserId: objectId,
        providerChannelId: conversation,
        providerWorkspaceId: tenant,
      })
      expect(await state()).toMatchObject({ status: 'retrying', attempts: 1 })

      // While the claim's lease holds, a second claim by the same ref returns
      // nothing: the leased Teams delivery is not handed out again.
      const leased = await request(app)
        .get('/workflow-approval-notifications/deliveries')
        .query({
          medium: 'teams',
          providerWorkspaceId: tenant,
          communicationChannelRef: ref,
          limit: '10',
        })
        .set('Authorization', `Bearer ${token}`)
      expect(leased.status).toBe(200)
      expect(leased.body.deliveries).toEqual([])
      expect(await state()).toMatchObject({ status: 'retrying', attempts: 1 })

      const fields = {
        medium: 'teams',
        providerUserId: deliveries[0].providerUserId,
        providerChannelId: conversation,
        providerWorkspaceId: tenant,
      }
      const ack = await request(app)
        .post(`/workflow-approval-notifications/deliveries/${delivery}/ack`)
        .send(fields)
        .set('Authorization', `Bearer ${token}`)
      expect(ack.status).toBe(204)
      expect(await state()).toMatchObject({ status: 'sent', attempts: 1 })

      const fail = await request(app)
        .post(`/workflow-approval-notifications/deliveries/${delivery}/fail`)
        .send({ ...fields, error: 'teams_post_failed' })
        .set('Authorization', `Bearer ${token}`)
      expect(fail.status).toBe(404)
      expect(await state()).toMatchObject({ status: 'sent', attempts: 1 })
    })

    it('refuses a Teams decision whose binding has no channel ref with or without a row in the origin, and decides an active Teams identity with a matching binding ref without a row in the origin', async () => {
      const alias = (ref: string) => createHash('sha256').update(ref).digest('hex').slice(0, 16)
      const tenant = TEAMS_FIXTURE.tenantId
      const conversation = TEAMS_FIXTURE.conversationId
      const ref = TEAMS_FIXTURE.teamsRef
      const senderId = TEAMS_FIXTURE.senderId
      const objectId = TEAMS_FIXTURE.objectUserId
      const hostRef = `${SANDBOX_NS}/caller-${suffix()}`
      const decide = async (input: {
        approvalRequestId: string
        userId: string
        gateway: unknown
        mediumIdentity: Record<string, unknown>
        claims: McpHostControlClaims
      }) => {
        const providerEventId = `teams:${tenant}:${conversation}:evt-${suffix()}`
        const result = await recordProviderApprovalDecision({
          serviceUrl: null,
          approvalRequestId: input.approvalRequestId,
          mediumIdentity: input.mediumIdentity as never,
          providerEventId,
          decision: 'approve',
          caller: input.claims,
          gateway: input.gateway as never,
          note: null,
        })
        const event = await pool.query<{ result: string | null }>(
          `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
          [providerEventId]
        )
        const approval = await pool.query<{ status: string }>(
          `SELECT status FROM workflow_approval_requests WHERE id = $1`,
          [input.approvalRequestId]
        )
        return {
          result,
          eventResult: event.rows[0]?.result ?? null,
          status: approval.rows[0]?.status,
        }
      }
      const claimsFor = (): McpHostControlClaims => {
        const claims = jwt.decode(controlToken(hostRef)) as McpHostControlClaims
        return { ...claims, hostRefs: [hostRef, TEAMS_FIXTURE.hostRef] }
      }
      const addUserWithTrigger = async () => {
        const userId = await createUser()
        await pool.query(
          `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'recipe')`,
          [userId, SANDBOX_NS]
        )
        return userId
      }

      // No binding ref, with and without an account row in the origin.
      const noRefBinding = {
        medium: 'teams',
        providerChannelId: conversation,
        providerWorkspaceId: tenant,
      }
      const noRowUser = await addUserWithTrigger()
      const noRowApproval = await createApproval({
        hostRef,
        audience: { userId: noRowUser },
        binding: noRefBinding,
      })
      const rejectedWithoutRow = await decide({
        approvalRequestId: noRowApproval,
        userId: noRowUser,
        gateway: createTeamsGatewayFake().gateway,
        mediumIdentity: {
          medium: 'teams',
          providerUserId: senderId,
          providerDirectoryUserId: objectId,
          providerWorkspaceId: tenant,
          providerChannelId: conversation,
          providerTarget: { communicationChannelAlias: alias(ref) },
        },
        claims: claimsFor(),
      })

      const rowUser = await addUserWithTrigger()
      await teamsRow(rowUser, tenant, conversation, ref)
      const rowApproval = await createApproval({
        hostRef,
        audience: { userId: rowUser },
        binding: noRefBinding,
      })
      const rejectedWithRow = await decide({
        approvalRequestId: rowApproval,
        userId: rowUser,
        gateway: createTeamsGatewayFake().gateway,
        mediumIdentity: {
          medium: 'teams',
          providerUserId: senderId,
          providerDirectoryUserId: objectId,
          providerWorkspaceId: tenant,
          providerChannelId: conversation,
          providerTarget: { communicationChannelAlias: alias(ref) },
        },
        claims: claimsFor(),
      })

      expect(rejectedWithoutRow).toEqual({
        result: { ok: false, status: 403, error: 'medium_identity_not_verified' },
        eventResult: 'unverified_medium',
        status: 'pending',
      })
      expect(rejectedWithRow).toEqual({
        result: { ok: false, status: 403, error: 'medium_identity_not_verified' },
        eventResult: 'unverified_medium',
        status: 'pending',
      })

      // An active Teams identity with the object id and a binding whose
      // ref matches the click's alias is decided with no row in the origin.
      const linkedUser = await addUserWithTrigger()
      await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
        linkedUser,
        TEAMS_FIXTURE.hostRef,
      ])
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'teams', $2, $3, 'code')`,
        [linkedUser, tenant, objectId]
      )
      const gatewayFake = createTeamsGatewayFake()
      gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [linkedUser] }))
      const matchingRefBinding = {
        medium: 'teams',
        providerChannelId: conversation,
        providerWorkspaceId: tenant,
        communicationChannelRef: ref,
      }
      const linkedApproval = await createApproval({
        hostRef,
        audience: { userId: linkedUser },
        binding: matchingRefBinding,
      })
      const decided = await decide({
        approvalRequestId: linkedApproval,
        userId: linkedUser,
        gateway: gatewayFake.gateway,
        mediumIdentity: {
          medium: 'teams',
          providerUserId: senderId,
          providerDirectoryUserId: objectId,
          providerWorkspaceId: tenant,
          providerChannelId: conversation,
          providerTarget: { communicationChannelAlias: alias(ref) },
        },
        claims: claimsFor(),
      })
      expect(decided).toEqual({
        result: { ok: true, duplicate: false },
        eventResult: 'decided',
        status: 'approved',
      })
      const rows = await pool.query(
        `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1 AND medium = 'teams'`,
        [linkedUser]
      )
      expect(rows.rowCount).toBe(0)
    })
  })

  it('a Slack claim without a ref is refused; another Host gets nothing; a lapsed delivery stays unclaimed', async () => {
    const s = scenario()
    const userId = await createUser()
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-no-ref-claim' })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const lapsed = await requestedDelivery({ hostRef: s.hostRef, audience: { userId }, binding })
    const live = await requestedDelivery({ hostRef: s.hostRef, audience: { userId }, binding })

    await expect(
      claimNotificationDeliveries({
        medium: 'slack',
        adapter: slackChannelMediumAdapter,
        providerWorkspaceId: s.workspaceId,
        providerChannelIds: [s.channelId],
        hostRef: s.hostRef,
      })
    ).rejects.toThrow('communication_channel_ref_required')
    const otherHost = await claimSlack({
      ref: s.ref,
      workspaceId: s.workspaceId,
      hostRef: `${SANDBOX_NS}/another-${suffix()}`,
    })
    expect(otherHost).toHaveLength(0)

    await pool.query(
      `UPDATE workflow_approval_requests SET expires_at = now() - INTERVAL '1 minute'
        WHERE id::text = (SELECT payload->>'approvalRequestId' FROM notification_deliveries WHERE id = $1)`,
      [lapsed]
    )
    const claimed = await claimSlack({ ref: s.ref, workspaceId: s.workspaceId, hostRef: s.hostRef })

    expect(claimed.map(row => row.id)).toEqual([live])
  })

  it('the claim route answers 400 communication_channel_ref_required for a Slack poll without a ref (old mcp-host contract)', async () => {
    const s = scenario()
    const token = controlToken(s.hostRef)
    const app = routeApp(await gatewayWithChannel(s.ref, s.hostRef))

    const refused = await request(app)
      .get('/workflow-approval-notifications/deliveries')
      .query({
        medium: 'slack',
        providerWorkspaceId: s.workspaceId,
        providerChannelId: s.channelId,
      })
      .set('Authorization', `Bearer ${token}`)
    const accepted = await request(app)
      .get('/workflow-approval-notifications/deliveries')
      .query({
        medium: 'slack',
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      })
      .set('Authorization', `Bearer ${token}`)

    expect(refused.status).toBe(400)
    expect(refused.body).toMatchObject({ error: 'communication_channel_ref_required' })
    expect(accepted.status).toBe(200)
    expect(accepted.body).toEqual({ deliveries: [] })
  })

  it('a plugin delivery is claimed only by the Host that owns the polled CommunicationChannel', async () => {
    const s = scenario()
    const owner = s.hostRef
    const foreign = `${SANDBOX_NS}/foreign-${suffix()}`
    const [, name] = s.ref.split('/')
    const userId = await createUser()
    await optInChannelFallback(userId)
    await createAccountRow({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-PLUGIN',
      channelId: s.channelId,
      ref: s.ref,
    })
    const pluginDelivery = () =>
      enqueue({
        eventType: 'plugin_workload_sdk.notification',
        audience: { userId },
        payload: { title: 't', body: 'b', recipeName: 'r', callerRef: 'c' },
      })
    const id = await pluginDelivery()
    const gateway = new MockGateway()
    await gateway.createResource(
      'communicationchannels',
      { metadata: { name }, spec: { hostRef: owner } },
      'channels'
    )
    const read = vi.spyOn(gateway, 'getResource')
    const app = routeApp(gateway)
    const poll = (input: { hostRef: string; medium?: string; ref?: string }) =>
      request(app)
        .get('/workflow-approval-notifications/deliveries')
        .query({
          medium: input.medium ?? 'slack',
          providerWorkspaceId: s.workspaceId,
          communicationChannelRef: input.ref ?? s.ref,
        })
        .set('Authorization', `Bearer ${controlToken(input.hostRef)}`)
    const row = async (deliveryId: string) => {
      const { rows } = await pool.query<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM notification_deliveries WHERE id = $1`,
        [deliveryId]
      )
      return rows[0]
    }

    // a1: another Host names the owner's channel: refused before the service runs.
    const a1 = await poll({ hostRef: foreign })
    expect(a1.status).toBe(403)
    expect(a1.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenLastCalledWith('communicationchannels', name, 'channels')
    expect(await row(id)).toEqual({ status: 'queued', attempts: 0 })

    // a2: the medium in another case is still Slack for the check.
    const a2 = await poll({ hostRef: foreign, medium: 'SLACK' })
    expect(a2.status).toBe(403)
    expect(a2.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(read).toHaveBeenCalledTimes(2)
    expect(await row(id)).toEqual({ status: 'queued', attempts: 0 })

    // a3: a ref half with whitespace names no channel: refused with no read.
    const a3 = await poll({ hostRef: owner, ref: 'channels /cc-a' })
    expect(a3.status).toBe(403)
    expect(a3.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(read).toHaveBeenCalledTimes(2)
    expect(await row(id)).toEqual({ status: 'queued', attempts: 0 })

    // b: witness: the owner Host claims the row a1, a2 and a3 left queued. The
    // owner Host that a1 and a2 read is kept for 30 seconds, so this claim
    // reads nothing.
    const b = await poll({ hostRef: owner })
    expect(b.status).toBe(200)
    const deliveries = b.body.deliveries as Array<Record<string, unknown>>
    expect(deliveries.map(d => d.id)).toEqual([id])
    expect(deliveries[0]).toMatchObject({
      eventType: 'plugin_workload_sdk.notification',
      providerUserId: 'U-PLUGIN',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
    })
    expect(read).toHaveBeenCalledTimes(2)
    expect(await row(id)).toEqual({ status: 'retrying', attempts: 1 })

    // c1: a channel that does not exist is refused like a foreign one.
    const c1 = await poll({ hostRef: owner, ref: `channels/unseeded-${suffix()}` })
    expect(c1.status).toBe(403)
    expect(c1.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(read).toHaveBeenCalledTimes(3)

    // c2: a failed channel read is an error answer and claims nothing. A new
    // router holds no owner yet, so the owner's claim must read.
    gateway.failGetResource('communicationchannels', { statusCode: 503 })
    const fresh = await pluginDelivery()
    const c2 = await request(routeApp(gateway))
      .get('/workflow-approval-notifications/deliveries')
      .query({
        medium: 'slack',
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      })
      .set('Authorization', `Bearer ${controlToken(owner)}`)
    expect(c2.status).toBe(500)
    expect(c2.body.error).toBe('Internal Server Error')
    expect(await row(fresh)).toEqual({ status: 'queued', attempts: 0 })
    expect(read).toHaveBeenCalledTimes(4)
  })
})
