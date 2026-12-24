import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import jwt from 'jsonwebtoken'
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createInternalWorkflowApprovalReaderRouter } from '../src/routes/internal/workflowApprovalReader.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { disableCommunicationChannelAccounts } from '../src/services/externalChannelIdentityService.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import { acknowledgeNotificationDelivery } from '../src/services/notificationDeliveryTerminalService.js'
import { enqueueApprovalRequestedNotification } from '../src/services/notificationEmitter.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import type { McpHostControlClaims } from '../src/utils/auth/mcpHostJwtToken.js'
import { fakeSlackChannelCluster, slackSpec } from './helpers/fakeSlackChannelCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// On real PostgreSQL: the decision side of the Slack approval identity match
// and of per-channel Slack rows (a text reply resolves requests, not account
// rows).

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

// The trigger fields beside the binding. The requester counts only when
// `namespace`, `name` and `caller` are all present.
type TriggerIntent = {
  namespace: string
  name: string
  caller: string
  requesterUserId: string
}

function suffix(): string {
  return randomBytes(4).toString('hex')
}

describeRealPostgres('Slack approval decisions and text-reply resolve', () => {
  let adminPool: Pool
  let pool: Pool
  const database = `decision_identity_${randomBytes(6).toString('hex')}`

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

  async function createApproval(input: {
    hostRef: string
    audience: Audience
    binding: Binding | null
    intent?: TriggerIntent
  }): Promise<string> {
    const { audience, binding, intent } = input
    const payload = {
      metadata: binding ? { workflowTrigger: { ...intent, providerBinding: binding } } : {},
    }
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, target_team_id,
          payload, idempotency_key)
       VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4, $5)
       RETURNING id`,
      [
        SANDBOX_NS,
        'userId' in audience ? audience.userId : null,
        'teamId' in audience ? audience.teamId : null,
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

  function controlToken(hostRef: string): string {
    const callerName = hostRef.slice(`${SANDBOX_NS}/`.length)
    return issueMcpHostControlJwt(SANDBOX_NS, callerName, [hostRef], {
      scopes: ['workflow:approval:resolve'],
    }).token
  }

  function routeApp() {
    const app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        new MockGateway() as never,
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

  async function createRow(input: {
    userId: string
    medium: 'slack' | 'telegram'
    workspaceId: string | null
    accountId: string
    channelId: string
    ref: string
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       RETURNING id`,
      [input.userId, input.medium, input.accountId, input.workspaceId, input.channelId, input.ref]
    )
    return result.rows[0].id
  }

  // A pending approval whose `approval.requested` delivery is `sent`, reached
  // as in production: the producer enqueues it, the poller of the binding
  // claims it and acknowledges it as `providerUserId`.
  async function sentRequest(input: {
    hostRef: string
    audience: Audience
    providerUserId: string
    binding: Binding
    intent?: TriggerIntent
  }): Promise<string> {
    const { hostRef, audience, providerUserId, binding, intent } = input
    const approvalRequestId = await createApproval({ hostRef, audience, binding, intent })
    await enqueueApprovalRequestedNotification(pool, {
      approvalRequestId,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      ...('userId' in audience
        ? { targetUserId: audience.userId }
        : { targetTeamId: audience.teamId }),
      payload: {
        message: 'approve?',
        metadata: { workflowTrigger: { ...intent, providerBinding: binding } },
      },
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    })
    const delivery = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [`${approvalRequestId}:approval.requested`]
    )
    expect(delivery.rowCount).toBe(1)
    const deliveryId = delivery.rows[0].id

    const claimed = await claimNotificationDeliveries({
      medium: binding.medium,
      hostRef,
      adapter: externalChannelMediumAdapterFor(binding.medium),
      db: pool,
      ...(binding.medium === 'slack'
        ? {
            communicationChannelRef: binding.communicationChannelRef,
            providerWorkspaceId: binding.providerWorkspaceId,
          }
        : { providerChannelIds: [binding.providerChannelId] }),
    })
    expect(claimed.map(row => row.id)).toEqual([deliveryId])

    const acknowledged = await acknowledgeNotificationDelivery(
      {
        id: deliveryId,
        medium: binding.medium,
        providerUserId,
        providerChannelId: binding.providerChannelId,
        providerWorkspaceId: binding.providerWorkspaceId || null,
        hostRef,
        adapter: externalChannelMediumAdapterFor(binding.medium),
        ownsCommunicationChannel: async () => {
          throw new Error('an approval delivery never asks for the channel owner')
        },
      },
      pool
    )
    expect(acknowledged).toBe(true)
    return approvalRequestId
  }

  function resolvePending(
    app: ReturnType<typeof routeApp>,
    token: string,
    identity: Record<string, string>
  ) {
    return request(app)
      .post('/workflow-approvals/pending/resolve')
      .send({ providerIdentity: identity, recipeName: 'recipe' })
      .set('Authorization', `Bearer ${token}`)
  }

  it('an approver with rows for two bots in one conversation resolves one pending request once', async () => {
    const s = scenario()
    const userId = await createUser()
    for (const ref of [s.ref, s.otherRef]) {
      await createRow({
        userId,
        medium: 'slack',
        workspaceId: s.workspaceId,
        accountId: 'U-two-bots',
        channelId: s.channelId,
        ref,
      })
    }
    // A Slack delivery whose binding has a ref is claimed and acknowledged
    // through the approver's identity, not through the account rows.
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-two-bots' })
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const requestInput = {
      hostRef: s.hostRef,
      audience: { userId },
      providerUserId: 'U-two-bots',
      binding,
    }
    const approvalRequestId = await sentRequest(requestInput)
    const app = routeApp()
    const token = controlToken(s.hostRef)
    const identity = {
      medium: 'slack',
      providerUserId: 'U-two-bots',
      providerWorkspaceId: s.workspaceId,
      providerChannelId: s.channelId,
    }

    const activeRows = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND provider_channel_id = $2 AND disabled_at IS NULL`,
      [userId, s.channelId]
    )
    expect(activeRows.rowCount).toBe(2)
    const resolved = await resolvePending(app, token, identity)
    expect(resolved.status).toBe(200)
    expect(resolved.body).toEqual({ approvalRequestId })

    // Control: a second pending request of the same recipe is ambiguous.
    await sentRequest(requestInput)
    const ambiguous = await resolvePending(app, token, identity)
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.body).toEqual({ error: 'pending_workflow_approval_ambiguous' })
  })

  it('a Telegram user with two active rows (two chats) resolves the binding-chat request', async () => {
    const s = scenario()
    const userId = await createUser()
    const chatId = `-100${parseInt(suffix(), 16)}`
    // Two active Telegram rows: the binding chat and another chat.
    await createRow({
      userId,
      medium: 'telegram',
      workspaceId: null,
      accountId: '424242',
      channelId: chatId,
      ref: s.ref,
    })
    await createRow({
      userId,
      medium: 'telegram',
      workspaceId: null,
      accountId: '424242',
      channelId: `${chatId}9`,
      ref: s.otherRef,
    })
    const approvalRequestId = await sentRequest({
      hostRef: s.hostRef,
      audience: { userId },
      providerUserId: '424242',
      binding: { medium: 'telegram', providerChannelId: chatId, providerWorkspaceId: '' },
    })

    const app = routeApp()
    const token = controlToken(s.hostRef)
    const resolved = await resolvePending(app, token, {
      medium: 'telegram',
      providerUserId: '424242',
      providerChannelId: chatId,
    })

    expect(resolved.status).toBe(200)
    expect(resolved.body).toEqual({ approvalRequestId })

    // The request is bound to one chat: the user's other chat, whose account
    // row is also active, resolves nothing.
    const fromOtherChat = await resolvePending(app, token, {
      medium: 'telegram',
      providerUserId: '424242',
      providerChannelId: `${chatId}9`,
    })
    expect(fromOtherChat.status).toBe(404)
    expect(fromOtherChat.body).toEqual({ error: 'pending_workflow_approval_not_found' })
  })

  function aliasFor(ref: string): string {
    return createHash('sha256').update(ref).digest('hex').slice(0, 16)
  }

  async function slackDecisionSetup() {
    const s = scenario()
    const userId = await createUser()
    await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'agent-a')`, [
      userId,
    ])
    await pool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'recipe')`,
      [userId, SANDBOX_NS]
    )
    const identityId = await createIdentity({
      userId,
      workspaceId: s.workspaceId,
      accountId: 'U-CLICK',
    })
    const cluster = fakeSlackChannelCluster()
    const [namespace, name] = s.ref.split('/')
    cluster.addChannel(
      name,
      { ...slackSpec({ flag: false, secret: `secret-${suffix()}` }), access: { users: [userId] } },
      namespace
    )
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const approvalRequestId = await createApproval({
      hostRef: s.hostRef,
      audience: { userId },
      binding,
    })
    const claims = jwt.decode(controlToken(s.hostRef)) as McpHostControlClaims
    return {
      s,
      userId,
      identityId,
      cluster,
      approvalRequestId,
      claims: { ...claims, hostRefs: [s.hostRef, 'agent-a'] },
    }
  }

  async function decide(input: {
    s: ReturnType<typeof scenario>
    approvalRequestId: string
    alias: string
    claims: McpHostControlClaims
    gateway: unknown
    providerEventId?: string
  }) {
    const providerEventId =
      input.providerEventId ?? `slack:${input.s.workspaceId}:${input.s.channelId}:evt-${suffix()}`
    const result = await recordProviderApprovalDecision({
      serviceUrl: null,
      approvalRequestId: input.approvalRequestId,
      mediumIdentity: {
        medium: 'slack',
        providerUserId: 'U-CLICK',
        providerWorkspaceId: input.s.workspaceId,
        providerChannelId: input.s.channelId,
        providerTarget: { communicationChannelAlias: input.alias },
      },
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
    return { result, eventResult: event.rows[0]?.result ?? null }
  }

  // The seed is an identity with no account row of its key. The matcher and the
  // claim read active rows only, so it stands for a key whose last channel was
  // deleted: its identity stays and its rows are disabled.
  it('a Slack button whose binding has a ref is accepted through the identity, with no account row', async () => {
    const setup = await slackDecisionSetup()
    const { result, eventResult } = await decide({
      ...setup,
      alias: aliasFor(setup.s.ref),
      gateway: setup.cluster.gateway,
    })

    expect(result).toMatchObject({ ok: true })
    expect(eventResult).not.toBe('unverified_medium')
    const status = await pool.query(`SELECT status FROM workflow_approval_requests WHERE id = $1`, [
      setup.approvalRequestId,
    ])
    expect(status.rows[0].status).toBe('approved')
    const rows = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [setup.userId]
    )
    expect(rows.rowCount).toBe(0)
  })

  it('another ref alias, a disabled identity, SVS false, or a caller without the CC host is refused', async () => {
    const refusals: Array<{ result: unknown; eventResult: string | null }> = []
    {
      const setup = await slackDecisionSetup()
      refusals.push(
        await decide({
          ...setup,
          alias: aliasFor(setup.s.otherRef),
          gateway: setup.cluster.gateway,
        })
      )
    }
    {
      const setup = await slackDecisionSetup()
      await pool.query(
        `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = 'user_unlink' WHERE id = $1`,
        [setup.identityId]
      )
      refusals.push(
        await decide({ ...setup, alias: aliasFor(setup.s.ref), gateway: setup.cluster.gateway })
      )
    }
    {
      const setup = await slackDecisionSetup()
      await pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [setup.userId])
      refusals.push(
        await decide({ ...setup, alias: aliasFor(setup.s.ref), gateway: setup.cluster.gateway })
      )
    }
    {
      const setup = await slackDecisionSetup()
      refusals.push(
        await decide({
          ...setup,
          claims: { ...setup.claims, hostRefs: [setup.s.hostRef] },
          alias: aliasFor(setup.s.ref),
          gateway: setup.cluster.gateway,
        })
      )
    }

    for (const refusal of refusals) {
      expect(refusal.result).toEqual({
        ok: false,
        status: 403,
        error: 'medium_identity_not_verified',
      })
      expect(refusal.eventResult).toBe('unverified_medium')
    }
    expect(refusals).toHaveLength(4)
  })

  it("after the delete of the key's last channel, a Slack button on another accessible channel is accepted", async () => {
    const setup = await slackDecisionSetup()
    // The key's only active row is on the other channel (A); the approvals
    // are bound to the channel the user can access (B).
    await createRow({
      userId: setup.userId,
      medium: 'slack',
      workspaceId: setup.s.workspaceId,
      accountId: 'U-CLICK',
      channelId: setup.s.channelId,
      ref: setup.s.otherRef,
    })
    const secondApproval = await createApproval({
      hostRef: setup.s.hostRef,
      audience: { userId: setup.userId },
      binding: {
        medium: 'slack',
        providerChannelId: setup.s.channelId,
        providerWorkspaceId: setup.s.workspaceId,
        communicationChannelRef: setup.s.ref,
      },
    })

    // Witness: the first approval is accepted through the identity.
    await expect(
      decide({ ...setup, alias: aliasFor(setup.s.ref), gateway: setup.cluster.gateway })
    ).resolves.toMatchObject({ result: { ok: true } })

    await expect(disableCommunicationChannelAccounts(setup.s.otherRef)).resolves.toBe(1)
    expect(await accountRowRefs(setup.userId, setup.s.channelId)).toEqual([])

    await expect(
      decide({
        ...setup,
        approvalRequestId: secondApproval,
        alias: aliasFor(setup.s.ref),
        gateway: setup.cluster.gateway,
      })
    ).resolves.toMatchObject({ result: { ok: true } })
    const identity = await pool.query(
      `SELECT disabled_at, disabled_reason FROM external_channel_identities WHERE id = $1`,
      [setup.identityId]
    )
    expect(identity.rows).toEqual([{ disabled_at: null, disabled_reason: null }])
  })

  it('a Slack button whose binding has no ref keeps the base row check: refused without a row, accepted with one', async () => {
    const s = scenario()
    const userId = await createUser()
    // The access the decision needs, so the refusal below is caused by the
    // missing account row alone.
    await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'agent-a')`, [
      userId,
    ])
    await pool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'recipe')`,
      [userId, SANDBOX_NS]
    )
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-CLICK' })
    const approvalRequestId = await createApproval({
      hostRef: s.hostRef,
      audience: { userId },
      binding: {
        medium: 'slack',
        providerChannelId: s.channelId,
        providerWorkspaceId: s.workspaceId,
      },
    })
    const claims = jwt.decode(controlToken(s.hostRef)) as McpHostControlClaims
    const { result, eventResult } = await decide({
      s,
      approvalRequestId,
      alias: aliasFor(s.ref),
      claims: { ...claims, hostRefs: [s.hostRef, 'agent-a'] },
      gateway: fakeSlackChannelCluster().gateway,
    })

    expect(result).toEqual({ ok: false, status: 403, error: 'medium_identity_not_verified' })
    expect(eventResult).toBe('unverified_medium')

    // The same click is accepted once an account row of that ref exists.
    await createRow({
      userId,
      medium: 'slack',
      workspaceId: s.workspaceId,
      accountId: 'U-CLICK',
      channelId: s.channelId,
      ref: s.ref,
    })
    const accepted = await decide({
      s,
      approvalRequestId,
      alias: aliasFor(s.ref),
      claims: { ...claims, hostRefs: [s.hostRef, 'agent-a'] },
      gateway: fakeSlackChannelCluster().gateway,
    })

    expect(accepted.result).toMatchObject({ ok: true })
    expect(accepted.eventResult).toBe('decided')
    const status = await pool.query(`SELECT status FROM workflow_approval_requests WHERE id = $1`, [
      approvalRequestId,
    ])
    expect(status.rows[0].status).toBe('approved')
  })

  // One approval with a team audience, its delivery claimed and acknowledged
  // through the identity of an active member of that team.
  async function teamDecisionSetup(input: { requesterUserId?: string } = {}) {
    const s = scenario()
    const userId = await createUser()
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`,
      [`approvers-${suffix()}`]
    )
    const teamId = team.rows[0].id
    await pool.query(
      `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`,
      [teamId, userId]
    )
    await pool.query(
      `INSERT INTO team_workflow_triggers (team_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'recipe')`,
      [teamId, SANDBOX_NS]
    )
    await pool.query(
      `INSERT INTO workflow_recipe_allowed_teams (team_id, recipe_namespace, recipe_name) VALUES ($1, $2, 'recipe')`,
      [teamId, SANDBOX_NS]
    )
    await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'agent-a')`, [
      userId,
    ])
    await createIdentity({ userId, workspaceId: s.workspaceId, accountId: 'U-CLICK' })
    const cluster = fakeSlackChannelCluster()
    const [namespace, name] = s.ref.split('/')
    cluster.addChannel(
      name,
      { ...slackSpec({ flag: false, secret: `secret-${suffix()}` }), access: { users: [userId] } },
      namespace
    )
    const approvalRequestId = await sentRequest({
      hostRef: s.hostRef,
      audience: { teamId },
      providerUserId: 'U-CLICK',
      binding: {
        medium: 'slack',
        providerChannelId: s.channelId,
        providerWorkspaceId: s.workspaceId,
        communicationChannelRef: s.ref,
      },
      ...(input.requesterUserId
        ? {
            intent: {
              namespace: SANDBOX_NS,
              name: 'recipe',
              caller: s.hostRef,
              requesterUserId: input.requesterUserId,
            },
          }
        : {}),
    })
    const claims = jwt.decode(controlToken(s.hostRef)) as McpHostControlClaims
    return {
      s,
      userId,
      teamId,
      approvalRequestId,
      alias: aliasFor(s.ref),
      gateway: cluster.gateway,
      claims: { ...claims, hostRefs: [s.hostRef, 'agent-a'] },
    }
  }

  async function decisionOf(approvalRequestId: string) {
    const result = await pool.query(
      `SELECT status, decision_maker->>'teamId' AS "teamId", decided_by_user_id AS "decidedBy"
         FROM workflow_approval_requests WHERE id = $1`,
      [approvalRequestId]
    )
    return result.rows
  }

  it('a Slack button of an active team member decides a team approval and records the team', async () => {
    const setup = await teamDecisionSetup()
    const { result, eventResult } = await decide(setup)

    expect(result).toMatchObject({ ok: true })
    expect(eventResult).toBe('decided')
    expect(await decisionOf(setup.approvalRequestId)).toEqual([
      { status: 'approved', teamId: setup.teamId, decidedBy: setup.userId },
    ])
  })

  it('a Slack button of a deleted team member is refused and the team approval stays pending', async () => {
    const setup = await teamDecisionSetup()
    const deleted = await pool.query(
      `UPDATE team_members SET status = 'deleted' WHERE team_id = $1 AND user_id = $2`,
      [setup.teamId, setup.userId]
    )
    expect(deleted.rowCount).toBe(1)
    const { result, eventResult } = await decide(setup)

    expect(result).toEqual({ ok: false, status: 403, error: 'approval_not_authorized' })
    // 'forbidden' is the team check; an identity that does not match records
    // 'unverified_medium'.
    expect(eventResult).toBe('forbidden')
    expect(await decisionOf(setup.approvalRequestId)).toEqual([
      { status: 'pending', teamId: null, decidedBy: null },
    ])
  })

  it('a Slack button of a team member who is not the requester of the run is refused', async () => {
    const requesterUserId = await createUser()
    const setup = await teamDecisionSetup({ requesterUserId })
    const { result, eventResult } = await decide(setup)

    expect(result).toEqual({ ok: false, status: 403, error: 'approval_requester_mismatch' })
    expect(eventResult).toBe('forbidden')
    expect(await decisionOf(setup.approvalRequestId)).toEqual([
      { status: 'pending', teamId: null, decidedBy: null },
    ])
  })

  // The reader's can-approve route and the mcp-host resolve and provider
  // decision routes, mounted on one app with the fake channel gateway.
  function decisionRoutesApp(gateway: unknown) {
    const app = express()
    app.use(express.json())
    app.use(createInternalWorkflowApprovalReaderRouter(gateway as never))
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
    return app
  }

  // A control token of the request's caller that also names the channels' Host.
  function decisionRouteToken(hostRef: string): string {
    const callerName = hostRef.slice(`${SANDBOX_NS}/`.length)
    return issueMcpHostControlJwt(SANDBOX_NS, callerName, [hostRef, 'agent-a'], {
      scopes: ['workflow:approval:resolve', 'workflow:approval:decide'],
    }).token
  }

  function canApprove(
    app: ReturnType<typeof decisionRoutesApp>,
    s: ReturnType<typeof scenario>,
    approvalRequestId: string,
    alias: string
  ) {
    const readerToken = config.internalServiceTokens['workflow-approval-reader']
    if (!readerToken) throw new Error('workflow-approval-reader service token is not configured')
    return request(app)
      .get(`/internal/workflow-approval-reader/approvals/${approvalRequestId}/can-approve`)
      .query({
        medium: 'slack',
        providerUserId: 'U-CLICK',
        providerWorkspaceId: s.workspaceId,
        providerChannelId: s.channelId,
        channelAlias: alias,
      })
      .set('Authorization', `Bearer ${readerToken}`)
      .set('x-service-token', 'workflow-approval-reader')
  }

  function receivingTarget(ref: string) {
    const [communicationChannelNamespace, communicationChannelName] = ref.split('/')
    return { hostRef: 'agent-a', communicationChannelNamespace, communicationChannelName }
  }

  function resolveSender(
    app: ReturnType<typeof decisionRoutesApp>,
    s: ReturnType<typeof scenario>,
    input: { ref: string; channelType: string }
  ) {
    return request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${decisionRouteToken(s.hostRef)}`)
      .send({
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U-CLICK',
          providerWorkspaceId: s.workspaceId,
          providerChannelId: s.channelId,
          providerChannelType: input.channelType,
          providerTarget: receivingTarget(input.ref),
        },
      })
  }

  async function postDecision(
    app: ReturnType<typeof decisionRoutesApp>,
    s: ReturnType<typeof scenario>,
    approvalRequestId: string,
    providerTarget: Record<string, string>
  ) {
    const providerEventId = `slack:${s.workspaceId}:${s.channelId}:evt-${suffix()}`
    const response = await request(app)
      .post(`/workflow-approvals/${approvalRequestId}/provider-decision`)
      .set('Authorization', `Bearer ${decisionRouteToken(s.hostRef)}`)
      .send({
        decision: 'approve',
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U-CLICK',
          providerWorkspaceId: s.workspaceId,
          providerChannelId: s.channelId,
          providerEventId,
          providerTarget,
        },
      })
    const event = await pool.query<{ result: string | null }>(
      `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [providerEventId]
    )
    return { response, eventResult: event.rows[0]?.result ?? null }
  }

  async function requestStatus(approvalRequestId: string): Promise<string> {
    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM workflow_approval_requests WHERE id = $1`,
      [approvalRequestId]
    )
    return rows[0].status
  }

  async function accountRowRefs(userId: string, channelId: string): Promise<string[]> {
    const { rows } = await pool.query<{ ref: string }>(
      `SELECT communication_channel_ref AS ref FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND provider_channel_id = $2 AND disabled_at IS NULL
        ORDER BY communication_channel_ref`,
      [userId, channelId]
    )
    return rows.map(row => row.ref)
  }

  // The seed is an identity with no account row of its key. The matcher and the
  // claim read active rows only, so it stands for a key whose last channel was
  // deleted: its identity stays and its rows are disabled.
  it('a Slack button whose binding has a ref is approvable and accepted through the reader and decision routes, with no account row', async () => {
    const setup = await slackDecisionSetup()
    const app = decisionRoutesApp(setup.cluster.gateway)
    const alias = aliasFor(setup.s.ref)

    const check = await canApprove(app, setup.s, setup.approvalRequestId, alias)
    expect(check.status).toBe(200)
    expect(check.body).toEqual({ canApprove: true })

    const { response, eventResult } = await postDecision(app, setup.s, setup.approvalRequestId, {
      communicationChannelAlias: alias,
    })
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ success: true, duplicate: false })
    expect(eventResult).toBe('decided')
    expect(await requestStatus(setup.approvalRequestId)).toBe('approved')
    expect(await accountRowRefs(setup.userId, setup.s.channelId)).toEqual([])
  })

  it('a Slack button carrying another bot alias is refused by the reader and decision routes, and nothing is decided', async () => {
    const setup = await slackDecisionSetup()
    const app = decisionRoutesApp(setup.cluster.gateway)
    const alias = aliasFor(setup.s.otherRef)

    const check = await canApprove(app, setup.s, setup.approvalRequestId, alias)
    expect(check.status).toBe(200)
    expect(check.body).toEqual({ canApprove: false, reason: 'cross_bot_mismatch' })

    const { response, eventResult } = await postDecision(app, setup.s, setup.approvalRequestId, {
      communicationChannelAlias: alias,
    })
    expect(response.status).toBe(403)
    expect(response.body).toEqual({ error: 'medium_identity_not_verified' })
    // The decision route ran and recorded its refusal; the request stays pending.
    expect(eventResult).toBe('unverified_medium')
    expect(await requestStatus(setup.approvalRequestId)).toBe('pending')
  })

  it('a Slack text decision in a direct message is accepted after the resolve route writes the conversation row', async () => {
    const setup = await slackDecisionSetup()
    const app = decisionRoutesApp(setup.cluster.gateway)
    expect(await accountRowRefs(setup.userId, setup.s.channelId)).toEqual([])

    const resolved = await resolveSender(app, setup.s, { ref: setup.s.ref, channelType: 'im' })
    expect(resolved.status).toBe(200)
    expect(resolved.body).toEqual({ userId: setup.userId })

    const { response, eventResult } = await postDecision(
      app,
      setup.s,
      setup.approvalRequestId,
      receivingTarget(setup.s.ref)
    )
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ success: true, duplicate: false })
    expect(eventResult).toBe('decided')
    expect(await requestStatus(setup.approvalRequestId)).toBe('approved')
    expect(await accountRowRefs(setup.userId, setup.s.channelId)).toEqual([setup.s.ref])
  })

  it('a Slack text decision mentioning one of two bots in a shared conversation is accepted after the resolve route adds that bot row', async () => {
    const setup = await slackDecisionSetup()
    const [otherNamespace, otherName] = setup.s.otherRef.split('/')
    setup.cluster.addChannel(
      otherName,
      {
        ...slackSpec({ flag: true, secret: `secret-${suffix()}` }),
        access: { users: [setup.userId] },
      },
      otherNamespace
    )
    const app = decisionRoutesApp(setup.cluster.gateway)

    // The approver first wrote to the other bot in this conversation.
    const first = await resolveSender(app, setup.s, {
      ref: setup.s.otherRef,
      channelType: 'channel',
    })
    expect(first.status).toBe(200)
    expect(await accountRowRefs(setup.userId, setup.s.channelId)).toEqual([setup.s.otherRef])

    // The command mentioning the request's bot resolves through that bot.
    const mentioned = await resolveSender(app, setup.s, {
      ref: setup.s.ref,
      channelType: 'channel',
    })
    expect(mentioned.status).toBe(200)
    expect(mentioned.body).toEqual({ userId: setup.userId })

    const { response, eventResult } = await postDecision(
      app,
      setup.s,
      setup.approvalRequestId,
      receivingTarget(setup.s.ref)
    )
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ success: true, duplicate: false })
    expect(eventResult).toBe('decided')
    expect(await requestStatus(setup.approvalRequestId)).toBe('approved')
    expect(await accountRowRefs(setup.userId, setup.s.channelId)).toEqual(
      [setup.s.ref, setup.s.otherRef].sort()
    )
  })

  it('a Slack button approvable before the identity is disabled is refused at the decision route', async () => {
    const setup = await slackDecisionSetup()
    const app = decisionRoutesApp(setup.cluster.gateway)
    const alias = aliasFor(setup.s.ref)

    const check = await canApprove(app, setup.s, setup.approvalRequestId, alias)
    expect(check.status).toBe(200)
    expect(check.body).toEqual({ canApprove: true })

    await pool.query(
      `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = 'user_unlink' WHERE id = $1`,
      [setup.identityId]
    )
    const { response, eventResult } = await postDecision(app, setup.s, setup.approvalRequestId, {
      communicationChannelAlias: alias,
    })
    expect(response.status).toBe(403)
    expect(response.body).toEqual({ error: 'medium_identity_not_verified' })
    expect(eventResult).toBe('unverified_medium')
    expect(await requestStatus(setup.approvalRequestId)).toBe('pending')
  })

  async function providerEventRows(providerEventId: string): Promise<number> {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT count(*) FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [providerEventId]
    )
    return Number(rows[0].count)
  }

  it('a CommunicationChannel read error rolls the Slack decision back; a missing channel is still refused', async () => {
    // The email links were checked just now, so the only channel read is the one
    // inside the decision transaction.
    const checkedSetup = async () => {
      const setup = await slackDecisionSetup()
      await pool.query(
        `UPDATE external_channel_identities SET email_checked_at = now() WHERE id = $1`,
        [setup.identityId]
      )
      return setup
    }
    const setup = await checkedSetup()
    const evt = `slack:${setup.s.workspaceId}:${setup.s.channelId}:evt-${suffix()}`

    // a: the channel read fails with an apiserver 500: the decision rejects and no event row is kept.
    setup.cluster.gateway.getResource.mockClear()
    setup.cluster.gateway.getResource.mockRejectedValueOnce(
      Object.assign(new Error('apiserver unavailable'), { statusCode: 500 })
    )
    await expect(
      decide({
        ...setup,
        alias: aliasFor(setup.s.ref),
        gateway: setup.cluster.gateway,
        providerEventId: evt,
      })
    ).rejects.toMatchObject({ statusCode: 500 })
    expect(setup.cluster.gateway.getResource).toHaveBeenCalledTimes(1)
    expect(await providerEventRows(evt)).toBe(0)

    // b: the same event id again with a healthy read is a first evaluation (step a left nothing behind).
    const { result } = await decide({
      ...setup,
      alias: aliasFor(setup.s.ref),
      gateway: setup.cluster.gateway,
      providerEventId: evt,
    })
    expect(result).toMatchObject({ ok: true, duplicate: false })
    const status = await pool.query(`SELECT status FROM workflow_approval_requests WHERE id = $1`, [
      setup.approvalRequestId,
    ])
    expect(status.rows[0].status).toBe('approved')

    // c: the channel does not exist (404): the refusal of the base is kept.
    const fresh = await checkedSetup()
    const empty = fakeSlackChannelCluster()
    const refused = await decide({ ...fresh, alias: aliasFor(fresh.s.ref), gateway: empty.gateway })
    expect(refused.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(refused.eventResult).toBe('unverified_medium')
    expect(empty.gateway.getResource).toHaveBeenCalledTimes(1)
  })

  it('inside the decision transaction, a CommunicationChannel read error rolls an alias-only Telegram DM decision back', async () => {
    const s = scenario()
    const userId = await createUser()
    const chatId = String(parseInt(suffix(), 16))
    await createRow({
      userId,
      medium: 'telegram',
      workspaceId: null,
      accountId: '424242',
      channelId: chatId,
      ref: s.ref,
    })
    const approvalRequestId = await createApproval({
      hostRef: s.hostRef,
      audience: { userId },
      binding: { medium: 'telegram', providerChannelId: chatId, providerWorkspaceId: '' },
    })
    const decoded = jwt.decode(controlToken(s.hostRef)) as McpHostControlClaims
    const claims = { ...decoded, hostRefs: [s.hostRef, 'agent-a'] }
    const cluster = fakeSlackChannelCluster()
    const telegramDecision = (providerEventId: string) =>
      recordProviderApprovalDecision({
        serviceUrl: null,
        approvalRequestId,
        mediumIdentity: {
          medium: 'telegram',
          providerUserId: '424242',
          providerWorkspaceId: null,
          providerChannelId: chatId,
          providerChannelType: 'private',
          providerTarget: { communicationChannelAlias: aliasFor(s.ref) },
        },
        providerEventId,
        decision: 'approve',
        caller: claims,
        gateway: cluster.gateway as never,
        note: null,
      })

    // a: the read inside the transaction fails with an apiserver 500: rejected, no event row kept.
    const evtA = `telegram:${chatId}:evt-${suffix()}`
    cluster.gateway.getResource.mockRejectedValueOnce(
      Object.assign(new Error('apiserver unavailable'), { statusCode: 500 })
    )
    await expect(telegramDecision(evtA)).rejects.toMatchObject({ statusCode: 500 })
    expect(cluster.gateway.getResource).toHaveBeenCalledTimes(1)
    expect(await providerEventRows(evtA)).toBe(0)

    // b: the channel does not exist (404): the base refusal and its committed event row are kept.
    const evtB = `telegram:${chatId}:evt-${suffix()}`
    await expect(telegramDecision(evtB)).resolves.toEqual({
      ok: false,
      status: 403,
      error: 'communication_channel_not_found',
    })
    const eventB = await pool.query<{ result: string | null }>(
      `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [evtB]
    )
    expect(eventB.rows[0]?.result).toBe('forbidden')
    expect(cluster.gateway.getResource).toHaveBeenCalledTimes(2)
  })
})
