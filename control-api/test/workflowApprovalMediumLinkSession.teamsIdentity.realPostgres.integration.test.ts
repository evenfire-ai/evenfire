import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { type DbClient, initDb } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { teamsChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  teamsFixtureChannel,
  teamsReaderMessageIdentity,
  teamsResolveBody,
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

const HOST = TEAMS_FIXTURE.hostRef
const TENANT = TEAMS_FIXTURE.tenantId
const OBJECT_ID = TEAMS_FIXTURE.objectUserId
const SENDER_ID = TEAMS_FIXTURE.senderId
const CONV = TEAMS_FIXTURE.conversationId
const F_T = TEAMS_FIXTURE.teamsChannelName
const REF = TEAMS_FIXTURE.teamsRef

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function controlToken(): string {
  return issueMcpHostControlJwt('sandbox-recipes', 'teams-confirm-fixture', [HOST], {
    scopes: ['workflow:approval:resolve'],
  }).token
}

describeRealPostgres('Teams code confirm and identity (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let app: express.Express

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'confirm fixture user')`, [
      id,
      email,
    ])
    return id
  }

  async function createSession(userId: string) {
    return createMediumLinkSession({
      userId,
      medium: 'teams',
      providerWorkspaceId: TENANT,
      communicationChannelRef: REF,
    })
  }

  function teamsIdentity(overrides: Record<string, unknown> = {}) {
    return {
      medium: 'teams',
      providerUserId: SENDER_ID,
      providerWorkspaceId: TENANT,
      providerDirectoryUserId: OBJECT_ID,
      providerChannelId: CONV,
      providerChannelType: 'channel',
      communicationChannelRef: REF,
      ...overrides,
    }
  }

  function confirm(userId: string, nonce: string, overrides: Record<string, unknown> = {}) {
    return confirmMediumLinkSessionFromReader({
      nonce,
      identity: teamsIdentity(overrides),
      adapter: teamsChannelMediumAdapter,
    })
  }

  async function levels() {
    const identities = await pool.query(
      `SELECT id, user_id, medium, provider_scope_id, provider_account_id, origin,
              disabled_reason, disabled_at IS NULL AS active
         FROM external_channel_identities ORDER BY created_at, id`
    )
    const accounts = await pool.query(
      `SELECT id, user_id, medium, provider_user_id, provider_directory_user_id,
              provider_workspace_id, provider_channel_id, communication_channel_ref,
              projected, disabled_at IS NULL AS active
         FROM workflow_approval_medium_accounts ORDER BY created_at, id`
    )
    const sessions = await pool.query(
      `SELECT id, consumed_at IS NOT NULL AS consumed
         FROM workflow_approval_medium_challenges ORDER BY created_at, id`
    )
    return { identities: identities.rows, accounts: accounts.rows, sessions: sessions.rows }
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciteamslink_${randomBytes(6).toString('hex')}`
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
                team_agents, team_members, teams, rate_limit_buckets, users CASCADE`
    )
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [] }))
    const instance = express()
    instance.use(express.json())
    instance.use(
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
    instance.use(
      (
        _err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        res.status(500).json({ error: 'internal_error' })
      }
    )
    app = instance
  })

  it('R59: a Teams confirm with object id writes a code identity and a confirmed row with both ids', async () => {
    const user = await insertUser('r59@example.test')
    const session = await createSession(user)

    const result = await confirm(user, session.nonce)

    expect(result).toMatchObject({ ok: true, account: { userId: user } })
    const state = await levels()
    expect(state.identities).toEqual([
      expect.objectContaining({
        user_id: user,
        medium: 'teams',
        provider_scope_id: TENANT,
        provider_account_id: OBJECT_ID,
        origin: 'code',
        disabled_reason: null,
        active: true,
      }),
    ])
    expect(state.accounts).toEqual([
      expect.objectContaining({
        user_id: user,
        medium: 'teams',
        provider_user_id: SENDER_ID,
        provider_directory_user_id: OBJECT_ID,
        provider_workspace_id: TENANT,
        provider_channel_id: CONV,
        communication_channel_ref: REF,
        projected: false,
        active: true,
      }),
    ])
    expect(state.sessions).toEqual([{ id: session.id, consumed: true }])
  })

  it('canonical X12: a Teams confirm with a mixed-case object id stores the lower-case identity key and directory id', async () => {
    const user = await insertUser('canonical-confirm@example.test')
    const mixed = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D'
    const session = await createSession(user)

    const result = await confirm(user, session.nonce, { providerDirectoryUserId: mixed })

    expect(result).toMatchObject({ ok: true })
    const state = await levels()
    expect(state.identities).toEqual([
      expect.objectContaining({ provider_account_id: mixed.toLowerCase(), origin: 'code' }),
    ])
    expect(state.accounts).toEqual([
      expect.objectContaining({ provider_directory_user_id: mixed.toLowerCase() }),
    ])
  })

  it('R60: a person with an email identity keeps it and an existing projected row becomes confirmed', async () => {
    const user = await insertUser('r60@example.test')
    const identity = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'teams', $2, $3, 'email')
       RETURNING id`,
      [user, TENANT, OBJECT_ID]
    )
    const projectedRow = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, projected)
       VALUES ($1, 'teams', $2, $3, $4, $5, $6, now(), true)
       RETURNING id`,
      [user, SENDER_ID, OBJECT_ID, TENANT, CONV, REF]
    )
    const session = await createSession(user)

    const result = await confirm(user, session.nonce)

    expect(result).toMatchObject({ ok: true })
    const state = await levels()
    expect(state.identities).toEqual([
      expect.objectContaining({
        id: identity.rows[0]!.id,
        user_id: user,
        origin: 'email',
        active: true,
      }),
    ])
    expect(state.accounts).toEqual([
      expect.objectContaining({
        id: projectedRow.rows[0]!.id,
        user_id: user,
        provider_directory_user_id: OBJECT_ID,
        projected: false,
        active: true,
      }),
    ])
  })

  it('R61: a code confirm whose key is active for another person answers medium_identity_already_bound and leaves the session unconsumed', async () => {
    const ana = await insertUser('r61-ana@example.test')
    const bob = await insertUser('r61-bob@example.test')
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'teams', $2, $3, 'code')`,
      [bob, TENANT, OBJECT_ID]
    )
    const session = await createSession(ana)

    const result = await confirm(ana, session.nonce)

    expect(result).toEqual({ ok: false, error: 'medium_identity_already_bound' })
    const state = await levels()
    expect(state.identities).toEqual([expect.objectContaining({ user_id: bob, active: true })])
    expect(state.accounts).toEqual([])
    expect(state.sessions).toEqual([{ id: session.id, consumed: false }])
  })

  it('R62: a key ended by user_unlink of the same person is re-activated with origin code', async () => {
    const user = await insertUser('r62-unlink@example.test')
    const prior = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin,
          disabled_at, disabled_reason)
       VALUES ($1, 'teams', $2, $3, 'email', now(), 'user_unlink')
       RETURNING id`,
      [user, TENANT, OBJECT_ID]
    )
    const session = await createSession(user)

    const result = await confirm(user, session.nonce)

    expect(result).toMatchObject({ ok: true })
    const state = await levels()
    expect(state.identities).toEqual([
      expect.objectContaining({
        id: prior.rows[0]!.id,
        user_id: user,
        origin: 'code',
        disabled_reason: null,
        active: true,
      }),
    ])
    expect(state.accounts).toHaveLength(1)
  })

  it('R62: a key ended by admin_removal inserts a new active code identity and keeps the old one disabled', async () => {
    const user = await insertUser('r62-admin@example.test')
    const prior = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin,
          disabled_at, disabled_reason)
       VALUES ($1, 'teams', $2, $3, 'email', now(), 'admin_removal')
       RETURNING id`,
      [user, TENANT, OBJECT_ID]
    )
    const session = await createSession(user)

    const result = await confirm(user, session.nonce)

    expect(result).toMatchObject({ ok: true })
    const state = await levels()
    expect(state.identities).toHaveLength(2)
    const oldRow = state.identities.find((row: { id: string }) => row.id === prior.rows[0]!.id) as
      | { disabled_reason: string; active: boolean }
      | undefined
    expect(oldRow).toMatchObject({ disabled_reason: 'admin_removal', active: false })
    const newRow = state.identities.find((row: { id: string }) => row.id !== prior.rows[0]!.id) as
      | { origin: string; active: boolean }
      | undefined
    expect(newRow).toMatchObject({ origin: 'code', active: true })
    expect(state.accounts).toHaveLength(1)
  })

  it('R63: the confirm route answers 409 teams_directory_id_missing without consuming the session, and the same code still confirms later', async () => {
    const user = await insertUser('r63@example.test')
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [user, HOST])
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [user] }))
    const session = await createSession(user)
    const token = controlToken()
    const body = {
      nonce: session.nonce,
      medium: 'teams',
      providerUserId: SENDER_ID,
      providerWorkspaceId: TENANT,
      providerChannelId: CONV,
      providerChannelType: 'channel',
      communicationChannelRef: REF,
    }

    const missing = await request(app)
      .post('/workflow-approval-mediums/link-sessions/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    expect(missing.status).toBe(409)
    expect(missing.body).toEqual({ ok: false, error: 'teams_directory_id_missing' })
    let state = await levels()
    expect(state.sessions).toEqual([{ id: session.id, consumed: false }])
    expect(state.identities).toEqual([])
    expect(state.accounts).toEqual([])

    const confirmed = await request(app)
      .post('/workflow-approval-mediums/link-sessions/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ ...body, providerDirectoryUserId: OBJECT_ID })
    expect(confirmed.status).toBe(200)
    state = await levels()
    expect(state.sessions).toEqual([{ id: session.id, consumed: true }])
    expect(state.identities).toHaveLength(1)
    expect(state.accounts).toHaveLength(1)
    expect(gatewayFake.getChannel(TEAMS_FIXTURE.namespace, F_T)?.spec).toHaveProperty(
      'teams',
      expect.any(Array)
    )
  })

  it('R65: when the channel spec write fails after the confirm commits, the response is 5xx while the person stays linked and resolvable', async () => {
    const user = await insertUser('r65@example.test')
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [user, HOST])
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [user] }))
    gatewayFake.failMutate(new Error('channel write failed'))
    const session = await createSession(user)
    const token = controlToken()

    const response = await request(app)
      .post('/workflow-approval-mediums/link-sessions/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({
        nonce: session.nonce,
        medium: 'teams',
        providerUserId: SENDER_ID,
        providerWorkspaceId: TENANT,
        providerDirectoryUserId: OBJECT_ID,
        providerChannelId: CONV,
        providerChannelType: 'channel',
        communicationChannelRef: REF,
      })

    expect(response.status).toBe(500)
    expect(response.body).toEqual({ error: 'internal_error' })
    const state = await levels()
    expect(state.identities).toEqual([
      expect.objectContaining({ user_id: user, origin: 'code', active: true }),
    ])
    expect(state.accounts).toEqual([
      expect.objectContaining({
        user_id: user,
        provider_user_id: SENDER_ID,
        provider_directory_user_id: OBJECT_ID,
        projected: false,
        active: true,
      }),
    ])
    expect(gatewayFake.getChannel(TEAMS_FIXTURE.namespace, F_T)?.spec).not.toHaveProperty('teams')

    // Recognition does not read spec.teams[]: the linked person resolves.
    gatewayFake.failMutate(null)
    const resolveBody = teamsResolveBody({
      identity: teamsReaderMessageIdentity(),
      channelName: F_T,
    })
    const resolved = await request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send(resolveBody)
    expect(resolved.status).toBe(200)
    expect(resolved.body).toEqual({ userId: user })
  })
})
