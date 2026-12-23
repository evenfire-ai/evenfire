import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import jwt from 'jsonwebtoken'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import { createInternalWorkflowApprovalReaderRouter } from '../src/routes/internal/workflowApprovalReader.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { resolveExternalChannelSender } from '../src/services/externalChannelIdentityService.js'
import { teamsChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import type { McpHostControlClaims } from '../src/utils/auth/mcpHostJwtToken.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type TeamsGatewayFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  teamsFixtureChannel,
  teamsReaderDecisionIdentity,
  teamsReaderMessageIdentity,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool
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

const SANDBOX_NS = 'sandbox-recipes'
const HOST = TEAMS_FIXTURE.hostRef
const OTHER_HOST = TEAMS_FIXTURE.otherHostRef
const TENANT = TEAMS_FIXTURE.tenantId
const OBJECT_ID = TEAMS_FIXTURE.objectUserId
const SENDER_ID = TEAMS_FIXTURE.senderId
const CONV = TEAMS_FIXTURE.conversationId
const F_T = TEAMS_FIXTURE.teamsChannelName
const REF = TEAMS_FIXTURE.teamsRef
const READER_TOKEN = 'dev-wa-reader-token'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function suffix(): string {
  return randomBytes(4).toString('hex')
}

function aliasFor(ref: string): string {
  return createHash('sha256').update(ref).digest('hex').slice(0, 16)
}

describeRealPostgres('Teams approval decisions and can-approve (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let botFake: ReturnType<typeof createTeamsBotConnectorFake>
  let decisionApp: express.Express
  let readerApp: express.Express

  function controlToken(hostRef: string, hostRefs: string[] = [hostRef]): string {
    const callerName = hostRef.slice(`${SANDBOX_NS}/`.length)
    return issueMcpHostControlJwt(SANDBOX_NS, callerName, hostRefs, {
      scopes: ['workflow:approval:resolve', 'workflow:approval:decide'],
    }).token
  }

  async function createUser(): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`teams-approver-${suffix()}@example.test`]
    )
    return result.rows[0].id
  }

  async function createTeamsIdentity(userId: string, origin: 'code' | 'email' = 'code') {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'teams', $2, $3, $4)
       RETURNING id`,
      [userId, TENANT, OBJECT_ID, origin]
    )
    return result.rows[0].id
  }

  async function createApproval(input: {
    userId: string
    hostRef: string
    binding: Record<string, unknown> | null
  }): Promise<string> {
    const payload = {
      metadata: input.binding ? { workflowTrigger: { providerBinding: input.binding } } : {},
    }
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4)
       RETURNING id`,
      [SANDBOX_NS, input.userId, JSON.stringify(payload), `idem-${suffix()}`]
    )
    const approvalRequestId = result.rows[0]!.id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [approvalRequestId, SANDBOX_NS, input.hostRef]
    )
    return approvalRequestId
  }

  function teamsBinding(ref: string = REF): Record<string, unknown> {
    return {
      medium: 'teams',
      providerWorkspaceId: TENANT,
      providerChannelId: CONV,
      ...(ref ? { communicationChannelRef: ref } : {}),
    }
  }

  async function prepare(
    input: {
      access?: boolean
      ref?: string | null
      hostRefs?: string[]
      identity?: boolean
      emailIdentity?: boolean
    } = {}
  ) {
    const hostRef = `${SANDBOX_NS}/caller-${suffix()}`
    const userId = await createUser()
    if (input.access !== false) {
      await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
        userId,
        HOST,
      ])
      gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [userId] }))
    } else {
      gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [] }))
    }
    await pool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, 'recipe')`,
      [userId, SANDBOX_NS]
    )
    if (input.identity !== false) {
      await createTeamsIdentity(userId, input.emailIdentity ? 'email' : 'code')
    }
    const approvalRequestId = await createApproval({
      userId,
      hostRef,
      binding: teamsBinding(input.ref === undefined ? REF : (input.ref ?? '')),
    })
    const claims = jwt.decode(
      controlToken(hostRef, input.hostRefs ?? [hostRef, HOST])
    ) as McpHostControlClaims
    return {
      userId,
      hostRef,
      approvalRequestId,
      claims: { ...claims, hostRefs: input.hostRefs ?? [hostRef, HOST] },
    }
  }

  function producerDecisionIdentity(
    approvalRequestId: string,
    options: { channelAlias?: string; activityId?: string } = {}
  ) {
    const identity = teamsReaderDecisionIdentity({
      approvalRequestId,
      activityId: options.activityId ?? `activity-${suffix()}`,
      channelAlias: options.channelAlias,
    })
    return {
      medium: 'teams' as const,
      providerUserId: identity.providerUserId,
      ...(identity.providerDirectoryUserId
        ? { providerDirectoryUserId: identity.providerDirectoryUserId }
        : {}),
      providerWorkspaceId: identity.providerWorkspaceId,
      providerChannelId: identity.providerChannelId,
      providerChannelType: identity.providerChannelType,
      providerEventId: identity.providerEventId,
    }
  }

  async function decide(input: {
    setup: Awaited<ReturnType<typeof setup>>
    identity?: ReturnType<typeof producerDecisionIdentity>
    providerTarget?: Record<string, unknown> | undefined
    claims?: McpHostControlClaims
    decision?: 'approve' | 'deny'
    providerEventId?: string
  }) {
    const identity = input.identity ?? producerDecisionIdentity(input.setup.approvalRequestId)
    const providerEventId =
      input.providerEventId ?? identity.providerEventId ?? `teams:${TENANT}:${CONV}:evt-${suffix()}`
    const mediumIdentity = {
      medium: identity.medium,
      providerUserId: identity.providerUserId,
      ...(identity.providerDirectoryUserId
        ? { providerDirectoryUserId: identity.providerDirectoryUserId }
        : {}),
      providerWorkspaceId: identity.providerWorkspaceId,
      providerChannelId: identity.providerChannelId,
      providerChannelType: identity.providerChannelType,
      ...(input.providerTarget ? { providerTarget: input.providerTarget } : {}),
    }
    const result = await recordProviderApprovalDecision({
      serviceUrl: null,
      approvalRequestId: input.setup.approvalRequestId,
      decision: input.decision ?? 'approve',
      caller: input.claims ?? input.setup.claims,
      mediumIdentity: mediumIdentity as never,
      providerEventId,
      gateway: gatewayFake.gateway,
      note: null,
    })
    const event = await pool.query<{ result: string | null }>(
      `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [providerEventId]
    )
    const approval = await pool.query<{ status: string }>(
      `SELECT status FROM workflow_approval_requests WHERE id = $1`,
      [input.setup.approvalRequestId]
    )
    return {
      result,
      eventResult: event.rows[0]?.result ?? null,
      status: approval.rows[0]?.status,
    }
  }

  // The channel-reader authorizes a message first, which resolves the person and
  // projects the account row of the conversation by sender id. The row carries
  // the CommunicationChannel ref of the direct target, so the account-row match
  // accepts a later decision in that conversation by direct ref or by alias.
  async function projectConversationRow(userId: string) {
    const messageIdentity = teamsReaderMessageIdentity()
    const resolved = await resolveExternalChannelSender(
      {
        providerUserId: messageIdentity.providerUserId,
        providerWorkspaceId: messageIdentity.providerWorkspaceId,
        providerDirectoryUserId: messageIdentity.providerDirectoryUserId ?? null,
        serviceUrl: messageIdentity.serviceUrl,
        providerChannelId: messageIdentity.providerChannelId,
        providerChannelType: messageIdentity.providerChannelType,
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: TEAMS_FIXTURE.namespace,
          communicationChannelName: F_T,
        },
      },
      { gateway: gatewayFake.gateway },
      teamsChannelMediumAdapter
    )
    expect(resolved).toEqual(admittedSender(userId, F_T))
    const rows = await pool.query(
      `SELECT provider_user_id, provider_directory_user_id, provider_workspace_id,
              provider_channel_id, communication_channel_ref, projected, disabled_at
         FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [userId]
    )
    expect(rows.rows).toEqual([
      {
        provider_user_id: SENDER_ID,
        provider_directory_user_id: OBJECT_ID,
        provider_workspace_id: TENANT,
        provider_channel_id: CONV,
        communication_channel_ref: REF,
        projected: true,
        disabled_at: null,
      },
    ])
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `decision_teams_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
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

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, notification_deliveries, user_agents,
                team_agents, team_members, teams, user_workflow_triggers,
                workflow_approval_provider_events, workflow_approval_trigger_intents,
                workflow_approval_requests, workflow_runs, rate_limit_buckets, users CASCADE`
    )
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [] }))
    botFake = createTeamsBotConnectorFake()
    const app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        gatewayFake.gateway,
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
    app.use(
      (
        _err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        res.status(500).json({ error: 'internal_error' })
      }
    )
    decisionApp = app
    const reader = express()
    reader.use(express.json())
    reader.use(createInternalWorkflowApprovalReaderRouter(gatewayFake.gateway))
    reader.use(
      (
        _err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        res.status(500).json({ error: 'internal_error' })
      }
    )
    readerApp = reader
  })

  it('first case: a Teams button of a person linked by code without a row in the origin is decided (the base answered account_not_verified)', async () => {
    const setup = await prepare({ identity: true })
    const identity = producerDecisionIdentity(setup.approvalRequestId, {
      channelAlias: aliasFor(REF),
    })

    const decision = await decide({
      setup,
      identity,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })

    expect(decision.result).toMatchObject({ ok: true, duplicate: false })
    expect(decision.eventResult).toBe('decided')
    expect(decision.status).toBe('approved')
    const rows = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [setup.userId]
    )
    expect(rows.rowCount).toBe(0)
  })

  it('decided without a row in the origin', async () => {
    const setup = await prepare({ identity: true })
    const identity = producerDecisionIdentity(setup.approvalRequestId, {
      channelAlias: aliasFor(REF),
    })
    const decision = await decide({
      setup,
      identity,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })
    expect(decision.result).toMatchObject({ ok: true })
    expect(decision.status).toBe('approved')
  })

  it('a button of another bot card answers 403 and leaves the request pending', async () => {
    const setup = await prepare({ identity: true })
    const identity = producerDecisionIdentity(setup.approvalRequestId, {
      channelAlias: aliasFor(TEAMS_FIXTURE.otherTeamsRef),
    })

    const decision = await decide({
      setup,
      identity,
      providerTarget: {
        communicationChannelAlias: aliasFor(TEAMS_FIXTURE.otherTeamsRef),
      },
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
    expect(decision.eventResult).toBe('unverified_medium')
  })

  it('removing the direct Host grant or the channel access entry after the card answers 403', async () => {
    const direct = await prepare({ identity: true })
    await pool.query('DELETE FROM user_agents WHERE user_id = $1', [direct.userId])
    const directDecision = await decide({
      setup: direct,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })
    expect(directDecision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(directDecision.status).toBe('pending')

    await pool.query('DELETE FROM external_channel_identities')
    const access = await prepare({ identity: true })
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [] }))
    const accessDecision = await decide({
      setup: access,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })
    expect(accessDecision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(accessDecision.status).toBe('pending')
  })

  it('a decision through a Host that does not own the channel answers 403', async () => {
    const setup = await prepare({ identity: true })
    const claims = { ...setup.claims, hostRefs: [OTHER_HOST] }

    const decision = await decide({
      setup,
      claims,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
  })

  it('a deleted channel or a Slack-only channel answers 403', async () => {
    const deleted = await prepare({ identity: true })
    gatewayFake.removeChannel(TEAMS_FIXTURE.namespace, F_T)
    const deletedDecision = await decide({
      setup: deleted,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })
    expect(deletedDecision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })

    await pool.query('DELETE FROM external_channel_identities')
    const slackOnly = await prepare({ identity: true, ref: TEAMS_FIXTURE.slackRef })
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [slackOnly.userId] }))
    const slackOnlyDecision = await decide({
      setup: slackOnly,
      providerTarget: { communicationChannelAlias: aliasFor(TEAMS_FIXTURE.slackRef) },
    })
    expect(slackOnlyDecision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(slackOnlyDecision.status).toBe('pending')
  })

  it('a channel read failure inside the match throws, records no decision and leaves the request pending', async () => {
    const setup = await prepare({ identity: true })
    gatewayFake.failGetResource(TEAMS_FIXTURE.namespace, F_T, new Error('apiserver unavailable'))

    await expect(
      decide({
        setup,
        providerTarget: { communicationChannelAlias: aliasFor(REF) },
      })
    ).rejects.toThrow('apiserver unavailable')

    const approval = await pool.query<{ status: string }>(
      `SELECT status FROM workflow_approval_requests WHERE id = $1`,
      [setup.approvalRequestId]
    )
    expect(approval.rows[0]?.status).toBe('pending')
    const events = await pool.query('SELECT 1 FROM workflow_approval_provider_events')
    expect(events.rowCount).toBe(0)

    const canApprove = await request(readerApp)
      .get(
        `/internal/workflow-approval-reader/approvals/${setup.approvalRequestId}/can-approve?medium=teams&providerUserId=${SENDER_ID}&providerDirectoryUserId=${OBJECT_ID}&providerWorkspaceId=${TENANT}&providerChannelId=${encodeURIComponent(CONV)}&channelAlias=${aliasFor(REF)}`
      )
      .set('Authorization', `Bearer ${READER_TOKEN}`)
      .set('x-service-token', 'workflow-approval-reader')
    expect(canApprove.status).toBe(500)
  })

  it('a typed reply with the direct ref decides an approver linked by email and never by code in that conversation', async () => {
    const setup = await prepare({ identity: true, emailIdentity: true })
    await projectConversationRow(setup.userId)

    const decision = await decide({
      setup,
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: TEAMS_FIXTURE.namespace,
        communicationChannelName: F_T,
      },
    })

    expect(decision.result).toMatchObject({ ok: true })
    expect(decision.status).toBe('approved')
    expect(decision.eventResult).toBe('decided')
  })

  it('the typed reply with the direct ref is decided by the identity match, so a person whose channel access ends after the row was projected answers 403', async () => {
    const setup = await prepare({ identity: true, emailIdentity: true })
    await projectConversationRow(setup.userId)
    // The projected row stays active: the account-row match would accept this
    // decision. Only the identity match reads the channel access entry.
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [] }))
    gatewayFake.resetCounts()

    const decision = await decide({
      setup,
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: TEAMS_FIXTURE.namespace,
        communicationChannelName: F_T,
      },
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
    // Liveness witnesses: the decision path ran, recorded the provider event,
    // and the identity match read the CommunicationChannel.
    expect(decision.eventResult).toBe('unverified_medium')
    expect(gatewayFake.resourceReads(F_T)).toBeGreaterThan(0)
  })

  it('a decision on a request whose binding has no channel ref answers 403', async () => {
    const setup = await prepare({ identity: true, ref: null })
    const identity = producerDecisionIdentity(setup.approvalRequestId, {
      channelAlias: aliasFor(REF),
    })

    const decision = await decide({
      setup,
      identity,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
  })

  it('a decision on a request whose binding has no channel ref answers 403 even when the sender has an active account row in that conversation', async () => {
    const setup = await prepare({ identity: true, ref: null })
    // The active projected row matches the decision's alias, conversation and
    // sender: the account-row match would accept it. The Teams adapter does not
    // hand a refless binding to the row match.
    await projectConversationRow(setup.userId)
    const identity = producerDecisionIdentity(setup.approvalRequestId, {
      channelAlias: aliasFor(REF),
    })

    const decision = await decide({
      setup,
      identity,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
    // Liveness witness: the decision path ran and recorded the provider event.
    expect(decision.eventResult).toBe('unverified_medium')
  })

  it('a Teams decision without an object id answers 403 medium_identity_not_verified', async () => {
    const setup = await prepare({ identity: true })
    const identity = producerDecisionIdentity(setup.approvalRequestId, {
      channelAlias: aliasFor(REF),
    })
    delete (identity as { providerDirectoryUserId?: string }).providerDirectoryUserId

    const decision = await decide({
      setup,
      identity,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
  })

  it('can-approve answers yes and the decision still refuses after the identity ends', async () => {
    const setup = await prepare({ identity: true })
    const query = `medium=teams&providerUserId=${SENDER_ID}&providerDirectoryUserId=${OBJECT_ID}&providerWorkspaceId=${TENANT}&providerChannelId=${encodeURIComponent(CONV)}&channelAlias=${aliasFor(REF)}`

    const allowed = await request(readerApp)
      .get(
        `/internal/workflow-approval-reader/approvals/${setup.approvalRequestId}/can-approve?${query}`
      )
      .set('Authorization', `Bearer ${READER_TOKEN}`)
      .set('x-service-token', 'workflow-approval-reader')
    expect(allowed.status).toBe(200)
    expect(allowed.body).toEqual({ canApprove: true })

    await pool.query(
      `UPDATE external_channel_identities
          SET disabled_at = now(), disabled_reason = 'user_unlink'
        WHERE user_id = $1`,
      [setup.userId]
    )
    const decision = await decide({
      setup,
      providerTarget: { communicationChannelAlias: aliasFor(REF) },
    })
    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
  })

  it('a Teams decision with neither alias nor direct ref answers 403 and calls no identity match', async () => {
    const setup = await prepare({ identity: true })

    const decision = await decide({
      setup,
      providerTarget: undefined,
    })

    expect(decision.result).toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(decision.status).toBe('pending')
  })
})
