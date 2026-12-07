import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import jwt from 'jsonwebtoken'
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import type { McpHostControlClaims } from '../src/utils/auth/mcpHostJwtToken.js'
import { fakeSlackChannelCluster, slackSpec } from './helpers/fakeSlackChannelCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// External Channels PR04, T35 of C6-and-gates-r11 on real PostgreSQL: the
// decision side of X23 and X02 (a text reply resolves requests, not account
// rows, R127).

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

describeRealPostgres('Slack approval decisions and text-reply resolve (X23, X02)', () => {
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
    const payload = {
      metadata: input.binding ? { workflowTrigger: { providerBinding: input.binding } } : {},
    }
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

  async function requestedDelivery(input: {
    hostRef: string
    audience: Audience
    binding: Binding | null
    expired?: boolean
  }): Promise<string> {
    const approvalRequestId = await createApproval(input)
    return enqueue({
      eventType: 'approval.requested',
      audience: input.audience,
      payload: { approvalRequestId },
    })
  }

  async function updatedDelivery(input: { hostRef: string; audience: Audience; binding: Binding }) {
    const approvalRequestId = await createApproval({ ...input, status: 'approved' })
    return enqueue({
      eventType: 'approval.updated',
      audience: input.audience,
      payload: { approvalRequestId, status: 'approved' },
    })
  }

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
       VALUES ($1, 'recipe', 'Succeeded', 'user', 'onDemand', $2)
       RETURNING run_id`,
      [SANDBOX_NS, approvalRequestId]
    )
    return enqueue({
      eventType: 'workflow.run.completed',
      audience: input.audience,
      payload: {
        approvalRequestId,
        workflowRunId: run.rows[0].run_id,
        phase: 'Succeeded',
        providerMedium: 'slack',
        providerChannelId: input.binding.providerChannelId,
        providerWorkspaceId: input.binding.providerWorkspaceId,
      },
    })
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

  async function sentRequest(input: {
    hostRef: string
    userId: string
    binding: Binding
  }): Promise<string> {
    const approvalRequestId = await createApproval({
      hostRef: input.hostRef,
      audience: { userId: input.userId },
      binding: input.binding,
    })
    await pool.query(
      `INSERT INTO notification_deliveries (event_type, dedupe_key, audience, payload, status)
       VALUES ('approval.requested', $1, $2, $3, 'sent')`,
      [
        `dedupe-${suffix()}`,
        JSON.stringify({ userId: input.userId }),
        JSON.stringify({
          approvalRequestId,
          metadata: { workflowTrigger: { providerBinding: input.binding } },
        }),
      ]
    )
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

  it('T35 (f): an approver with rows for two bots in one conversation resolves one pending request once (R127)', async () => {
    const s = scenario()
    const userId = await createUser()
    for (const ref of [s.ref, s.otherRef]) {
      await createRow({
        userId,
        medium: 'slack',
        workspaceId: s.workspaceId,
        accountId: 'U-R127',
        channelId: s.channelId,
        ref,
      })
    }
    const binding: Binding = {
      medium: 'slack',
      providerChannelId: s.channelId,
      providerWorkspaceId: s.workspaceId,
      communicationChannelRef: s.ref,
    }
    const approvalRequestId = await sentRequest({ hostRef: s.hostRef, userId, binding })
    const app = routeApp()
    const token = controlToken(s.hostRef)
    const identity = {
      medium: 'slack',
      providerUserId: 'U-R127',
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
    await sentRequest({ hostRef: s.hostRef, userId, binding })
    const ambiguous = await resolvePending(app, token, identity)
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.body).toEqual({ error: 'pending_workflow_approval_ambiguous' })
  })

  it('T35 (f): a Telegram user with two active rows (two chats) resolves the binding-chat request', async () => {
    const s = scenario()
    const userId = await createUser()
    const chatId = `-100${parseInt(suffix(), 16)}`
    // Two active Telegram rows: the binding chat and another chat (R127).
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
      userId,
      binding: { medium: 'telegram', providerChannelId: chatId, providerWorkspaceId: '' },
    })

    const resolved = await resolvePending(routeApp(), controlToken(s.hostRef), {
      medium: 'telegram',
      providerUserId: '424242',
      providerChannelId: chatId,
    })

    expect(resolved.status).toBe(200)
    expect(resolved.body).toEqual({ approvalRequestId })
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

  it('T35 (a): a Slack button whose binding has a ref is accepted through the identity, with no account row', async () => {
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

  it('T35 (c): another ref alias, a disabled identity, SVS false, or a caller without the CC host is refused', async () => {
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

  it('T35 (d): a binding without a ref keeps the base row check (refused without a row)', async () => {
    const s = scenario()
    const userId = await createUser()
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
  })

  async function providerEventRows(providerEventId: string): Promise<number> {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT count(*) FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [providerEventId]
    )
    return Number(rows[0].count)
  }

  it('T57 (site B): a CommunicationChannel read error rolls the Slack decision back; a missing channel is still refused', async () => {
    const setup = await slackDecisionSetup()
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
    const fresh = await slackDecisionSetup()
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

  it('T60 (site T-B inside the decision transaction): a CommunicationChannel read error rolls an alias-only Telegram DM decision back', async () => {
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
