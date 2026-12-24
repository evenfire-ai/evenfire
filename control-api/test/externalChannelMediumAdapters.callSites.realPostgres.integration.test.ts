import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { createInternalWorkflowApprovalReaderRouter } from '../src/routes/internal/workflowApprovalReader.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  externalChannelMediumAdapterFor,
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import {
  acknowledgeNotificationDelivery,
  claimNotificationDeliveries,
  failNotificationDelivery,
} from '../src/services/notificationDeliveryQueueService.js'
import { enqueueApprovalRequestedNotification } from '../src/services/notificationEmitter.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type TeamsGatewayFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
  teamsReaderDecisionIdentity,
  teamsReaderEnrollmentIdentity,
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  externalUserId: '',
}))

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

vi.mock('../src/middleware/externalSessionAuth.js', () => ({
  requireValidExternalSessionToken: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => {
    if (!testState.externalUserId) throw new Error('realpg_test_session_user_not_bound')
    ;(req as express.Request & { externalAuth?: { userId: string } }).externalAuth = {
      userId: testState.externalUserId,
    }
    next()
  },
}))

function requireAdminUrl(): string {
  const value = process.env.CONTROL_API_REAL_PG_ADMIN_URL
  if (!value) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required for this suite')
  return value
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type Medium = 'teams' | 'slack'

const SANDBOX_NS = 'sandbox-recipes'
const CALLER_RECIPE_NAME = 'callsite-fixture'
const RECIPE_NAME = 'recipe'
const DECISION_CALLER = `${SANDBOX_NS}/${CALLER_RECIPE_NAME}`
const READER_SERVICE = 'workflow-approval-reader'
const NS = TEAMS_FIXTURE.namespace
const HOST = TEAMS_FIXTURE.hostRef
const OTHER_HOST = TEAMS_FIXTURE.otherHostRef
const TENANT = TEAMS_FIXTURE.tenantId
const OBJECT_ID = TEAMS_FIXTURE.objectUserId.toLowerCase()
const TEAMS_SENDER = TEAMS_FIXTURE.senderId
const TEAMS_CONV = TEAMS_FIXTURE.conversationId
const F_T = TEAMS_FIXTURE.teamsChannelName
const REF_T = TEAMS_FIXTURE.teamsRef
const WORKSPACE = TEAMS_FIXTURE.slackWorkspaceId
const F_S = TEAMS_FIXTURE.slackChannelName
const REF_S = TEAMS_FIXTURE.slackRef
const SLACK_SENDER = 'U0CALLSITE1'
const SLACK_CONV = 'D0CALLSITE1'

type MediumInfo = {
  medium: Medium
  workspace: string
  senderId: string
  directoryId: string | null
  accountId: string
  conversationId: string
  channelName: string
  ref: string
  secretName: string
}

const TEAMS_INFO: MediumInfo = {
  medium: 'teams',
  workspace: TENANT,
  senderId: TEAMS_SENDER,
  directoryId: OBJECT_ID,
  accountId: OBJECT_ID,
  conversationId: TEAMS_CONV,
  channelName: F_T,
  ref: REF_T,
  secretName: TEAMS_FIXTURE.teamsSecretName,
}

const SLACK_INFO: MediumInfo = {
  medium: 'slack',
  workspace: WORKSPACE,
  senderId: SLACK_SENDER,
  directoryId: null,
  accountId: SLACK_SENDER,
  conversationId: SLACK_CONV,
  channelName: F_S,
  ref: REF_S,
  secretName: TEAMS_FIXTURE.slackSecretName,
}

function mediumInfo(medium: Medium): MediumInfo {
  return medium === 'teams' ? TEAMS_INFO : SLACK_INFO
}

function aliasFor(ref: string): string {
  return createHash('sha256').update(ref).digest('hex').slice(0, 16)
}

function resolveToken(): string {
  return issueMcpHostControlJwt(SANDBOX_NS, CALLER_RECIPE_NAME, [HOST], {
    scopes: ['workflow:approval:resolve'],
  }).token
}

function decideToken(): string {
  return issueMcpHostControlJwt(SANDBOX_NS, CALLER_RECIPE_NAME, [HOST], {
    scopes: ['workflow:approval:decide'],
  }).token
}

function readerServiceToken(): string {
  const token = config.internalServiceTokens[READER_SERVICE]
  if (!token) throw new Error('workflow-approval-reader internal service token is not configured')
  return token
}

type CapturedStatement = { text: string; values: unknown[] }

type SecretRead = { name: string; namespace: string; keys: string[] }

const THREE_TABLES = [
  'external_channel_identities',
  'workflow_approval_medium_accounts',
  'external_channel_unmatched_senders',
] as const

let activeStatementSink: CapturedStatement[] | null = null
let secretReads: SecretRead[] = []
const instrumentedClients = new WeakSet<object>()

function parseQueryArgs(args: unknown[]): CapturedStatement {
  const first = args[0]
  if (typeof first === 'string') {
    const values = Array.isArray(args[1]) ? (args[1] as unknown[]) : []
    return { text: first, values }
  }
  if (first && typeof first === 'object') {
    const configArg = first as { text?: unknown; values?: unknown }
    return {
      text: typeof configArg.text === 'string' ? configArg.text : '',
      values: Array.isArray(configArg.values) ? (configArg.values as unknown[]) : [],
    }
  }
  return { text: '', values: [] }
}

function instrumentClient(client: PoolClient): void {
  if (instrumentedClients.has(client)) return
  instrumentedClients.add(client)
  const original = client.query.bind(client) as (...args: unknown[]) => unknown
  ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (
    ...args: unknown[]
  ) => {
    if (activeStatementSink) activeStatementSink.push(parseQueryArgs(args))
    return original(...args)
  }
}

function stripSqlComments(sql: string): string {
  let output = ''
  let index = 0
  let inQuote = false
  while (index < sql.length) {
    const char = sql[index]!
    if (inQuote) {
      if (char === "'") {
        if (sql[index + 1] === "'") {
          output += "''"
          index += 2
          continue
        }
        inQuote = false
        output += char
        index += 1
        continue
      }
      output += char
      index += 1
      continue
    }
    if (char === "'") {
      inQuote = true
      output += char
      index += 1
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      index += 2
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    output += char
    index += 1
  }
  return output
}

function stringLiteralsOf(sql: string): string[] {
  const literals: string[] = []
  let index = 0
  while (index < sql.length) {
    if (sql[index] !== "'") {
      index += 1
      continue
    }
    index += 1
    let literal = ''
    while (index < sql.length) {
      if (sql[index] === "'") {
        if (sql[index + 1] === "'") {
          literal += "'"
          index += 2
          continue
        }
        index += 1
        break
      }
      literal += sql[index]
      index += 1
    }
    literals.push(literal)
  }
  return literals
}

function mediumBindingsOf(statement: CapturedStatement): Medium[] {
  const sql = stripSqlComments(statement.text)
  const bindings: Medium[] = []
  for (const literal of stringLiteralsOf(sql)) {
    const normalized = literal.trim().toLowerCase()
    if (normalized === 'slack' || normalized === 'teams') bindings.push(normalized)
  }
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'slack' || normalized === 'teams') bindings.push(normalized)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
    }
  }
  visit(statement.values)
  return bindings
}

function statementSql(statement: CapturedStatement): string {
  return stripSqlComments(statement.text).toLowerCase()
}

function touchesThreeTables(statement: CapturedStatement): boolean {
  const sql = statementSql(statement)
  return THREE_TABLES.some(table => new RegExp(`\\b${table}\\b`).test(sql))
}

function expectMediumBindings(
  statements: CapturedStatement[],
  medium: Medium,
  options: { requireBinding?: boolean } = {}
): void {
  expect(statements.length).toBeGreaterThan(0)
  const opposite: Medium = medium === 'teams' ? 'slack' : 'teams'
  const oppositeHits: Array<{ text: string; bindings: Medium[] }> = []
  const expectedOnThreeTables: Medium[] = []
  for (const statement of statements) {
    const bindings = mediumBindingsOf(statement)
    if (bindings.includes(opposite)) {
      oppositeHits.push({ text: statement.text, bindings })
    }
    if (touchesThreeTables(statement)) {
      expectedOnThreeTables.push(...bindings.filter(binding => binding === medium))
    }
  }
  expect(oppositeHits).toEqual([])
  if (options.requireBinding !== false) {
    expect(expectedOnThreeTables.length).toBeGreaterThan(0)
  }
}

function captureStatements<T>(
  work: () => Promise<T>
): Promise<{ result: T; statements: CapturedStatement[] }> {
  const sink: CapturedStatement[] = []
  activeStatementSink = sink
  return work()
    .then(result => ({ result, statements: [...sink] }))
    .finally(() => {
      activeStatementSink = null
    })
}

// Repository-local real-PostgreSQL suites skip without an admin URL; CONTROL_API_REAL_PG_REQUIRED=1
// makes a missing URL fail loud (test/realPostgres.requirement.ts).
const describeRealPostgres = process.env.CONTROL_API_REAL_PG_ADMIN_URL ? describe : describe.skip

describeRealPostgres('external channel medium adapter call sites (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let recordedGateway: K8sGateway
  let app: express.Express
  let previousSlackRoot: string
  let closeSlack: () => Promise<void>
  let slackAuthCalls = 0
  let slackUsersInfoCalls = 0
  let slackLookupEmail = ''

  function createRecordedGateway(fake: TeamsGatewayFake): K8sGateway {
    const target = fake.gateway as unknown as Record<string, unknown>
    const getSecret = fake.gateway.getSecret.bind(fake.gateway) as (
      name: string,
      namespace: string
    ) => Promise<{ data?: Record<string, string> }>
    return new Proxy(target, {
      get(base, property) {
        if (property === 'getSecret') {
          return async (name: string, namespace: string) => {
            const result = await getSecret(name, namespace)
            const keys = result.data ? Object.keys(result.data) : []
            secretReads.push({ name, namespace, keys })
            return result
          }
        }
        const value = Reflect.get(base, property, base)
        return typeof value === 'function' ? value.bind(base) : value
      },
    }) as unknown as K8sGateway
  }

  function buildApp(): express.Express {
    const instance = express()
    instance.use(express.json())
    instance.use(
      createUserApprovalRequestsRoutes(
        recordedGateway,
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
    instance.use(createExternalWorkflowApprovalMediumsRouter(recordedGateway))
    instance.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = {
        sub: 'administrator-fixture',
      }
      next()
    })
    instance.use(createAdminUsersRouter(recordedGateway))
    instance.use(createInternalWorkflowApprovalReaderRouter(recordedGateway))
    instance.use(
      (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({
          error: 'internal_error',
          detail: err instanceof Error ? err.message : String(err),
        })
      }
    )
    return instance
  }

  beforeAll(async () => {
    const adminUrl = requireAdminUrl()
    adminPool = new Pool({ connectionString: adminUrl })
    database = `callsites_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    pool.on('connect', client => instrumentClient(client))
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid')
      if (url.pathname === '/api/auth.test') {
        slackAuthCalls += 1
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-oauth-scopes': 'users:read,users:read.email',
        })
        res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: WORKSPACE }))
        return
      }
      if (url.pathname === '/api/users.info') {
        slackUsersInfoCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            user: {
              id: url.searchParams.get('user'),
              team_id: WORKSPACE,
              profile: { email: slackLookupEmail },
            },
          })
        )
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    previousSlackRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
    closeSlack = () => new Promise(resolve => server.close(() => resolve()))
  })

  afterAll(async () => {
    try {
      config.workflowApprovalSlackApiRoot = previousSlackRoot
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

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges,
                user_notification_preferences, notification_deliveries, user_agents,
                team_agents, team_members, teams, user_workflow_triggers,
                workflow_approval_provider_events, workflow_approval_trigger_intents,
                workflow_approval_requests, workflow_runs, rate_limit_buckets,
                control_admin_users, desktop_user_retirement_operations, users CASCADE`
    )
    activeStatementSink = null
    secretReads = []
    slackAuthCalls = 0
    slackUsersInfoCalls = 0
    slackLookupEmail = ''
    testState.externalUserId = ''
    gatewayFake = createTeamsGatewayFake()
    recordedGateway = createRecordedGateway(gatewayFake)
    gatewayFake.setSecret(NS, TEAMS_FIXTURE.teamsSecretName, teamsFixtureSecretData())
    gatewayFake.setSecret(
      NS,
      TEAMS_FIXTURE.slackSecretName,
      slackFixtureSecretData(`xoxb-fixture-${randomUUID()}`)
    )
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [] }))
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [] }))
    app = buildApp()
  })

  function expectSecretReadsOnlyFor(medium: Medium, options: { requireAny?: boolean } = {}): void {
    const info = mediumInfo(medium)
    for (const read of secretReads) {
      expect(read.name).toBe(info.secretName)
      expect(read.namespace).toBe(NS)
    }
    if (medium === 'teams') {
      for (const read of secretReads) {
        expect(read.keys).not.toContain('slack-bot-token')
      }
      expect(
        gatewayFake.getSecretCalls.every(call => call.name === TEAMS_FIXTURE.teamsSecretName)
      ).toBe(true)
    } else {
      for (const read of secretReads) {
        expect(read.keys).not.toContain('teams-app-password')
      }
      expect(
        gatewayFake.getSecretCalls.every(call => call.name === TEAMS_FIXTURE.slackSecretName)
      ).toBe(true)
    }
    if (options.requireAny === true) expect(secretReads.length).toBeGreaterThan(0)
  }

  async function insertUser(label: string): Promise<{ id: string; email: string }> {
    const id = randomUUID()
    const email = `${label}-${id}@fixture.example.test`
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, $3)`, [
      id,
      email,
      `callsite fixture ${label}`,
    ])
    return { id, email }
  }

  async function grantHost(userId: string): Promise<void> {
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [userId, HOST])
  }

  function setTeamsChannel(
    options: { accessUsers?: string[]; groupUserIds?: string[] } = {}
  ): void {
    const channel = teamsFixtureChannel({ accessUsers: options.accessUsers ?? [] })
    const spec = channel.spec as Record<string, unknown>
    if (options.groupUserIds) {
      spec.teams = [
        {
          channelId: TEAMS_CONV,
          tenantId: TENANT,
          serviceUrl: TEAMS_FIXTURE.serviceUrl,
          userIds: [...options.groupUserIds],
        },
      ]
    }
    gatewayFake.setChannel(channel)
  }

  function setSlackChannel(
    options: { accessUsers?: string[]; hostRef?: string; groupUserIds?: string[] } = {}
  ): void {
    const channel = slackFixtureChannel({
      hostRef: options.hostRef ?? HOST,
      accessUsers: options.accessUsers ?? [],
    })
    const spec = channel.spec as Record<string, unknown>
    if (options.groupUserIds) {
      spec.slack = [
        {
          channelId: SLACK_CONV,
          workspaceId: WORKSPACE,
          userIds: [...options.groupUserIds],
        },
      ]
    }
    gatewayFake.setChannel(channel)
  }

  async function seedIdentity(
    medium: Medium,
    userId: string,
    options: {
      origin?: 'code' | 'email'
      disabledReason?: 'user_unlink' | 'admin_removal' | 'retire' | null
    } = {}
  ): Promise<string> {
    const info = mediumInfo(medium)
    const disabledReason = options.disabledReason ?? null
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at,
          disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, $5::text, CASE WHEN $5::text = 'email' THEN now() END,
               CASE WHEN $6::text IS NULL THEN NULL ELSE now() END, $6)
       RETURNING id`,
      [userId, medium, info.workspace, info.accountId, options.origin ?? 'code', disabledReason]
    )
    return rows[0]!.id
  }

  async function seedAccount(
    medium: Medium,
    userId: string,
    options: {
      senderId?: string
      directoryId?: string | null
      channelId?: string
      ref?: string
      projected?: boolean
      disabled?: boolean
    } = {}
  ): Promise<string> {
    const info = mediumInfo(medium)
    const directoryId = options.directoryId === undefined ? info.directoryId : options.directoryId
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, projected, disabled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8,
               CASE WHEN $9::boolean THEN now() ELSE NULL END)
       RETURNING id`,
      [
        userId,
        medium,
        options.senderId ?? info.senderId,
        directoryId,
        info.workspace,
        options.channelId ?? info.conversationId,
        options.ref ?? info.ref,
        options.projected ?? false,
        options.disabled ?? false,
      ]
    )
    return rows[0]!.id
  }

  async function seedPreference(userId: string, medium: Medium, accountId: string): Promise<void> {
    await pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id)
       VALUES ($1, $2, $3)`,
      [userId, medium, accountId]
    )
  }

  async function preferredAccountId(userId: string): Promise<string | null> {
    const { rows } = await pool.query<{ preferred_account_id: string | null }>(
      `SELECT preferred_account_id FROM user_notification_preferences WHERE user_id = $1`,
      [userId]
    )
    return rows[0]?.preferred_account_id ?? null
  }

  function bindingFor(medium: Medium, includeServiceUrl = false): Record<string, unknown> {
    const info = mediumInfo(medium)
    return {
      medium,
      providerWorkspaceId: info.workspace,
      providerChannelId: info.conversationId,
      communicationChannelRef: info.ref,
      ...(includeServiceUrl && medium === 'teams' ? { serviceUrl: TEAMS_FIXTURE.serviceUrl } : {}),
    }
  }

  async function seedApprovalRequest(params: {
    userId: string
    binding: Record<string, unknown>
    triggerCallerKey: string
    withUserTrigger?: boolean
  }): Promise<{ id: string; expiresAt: string }> {
    const payload = {
      message: 'Approve the synthetic fixture step',
      metadata: { workflowTrigger: { providerBinding: params.binding } },
    }
    const { rows } = await pool.query<{ id: string; expiresAt: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ($1, $2, now() + INTERVAL '1 hour', 'pending', $3, $4, $5)
       RETURNING id, expires_at::text AS "expiresAt"`,
      [SANDBOX_NS, RECIPE_NAME, params.userId, JSON.stringify(payload), `idem-${randomUUID()}`]
    )
    const approvalId = rows[0]!.id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, $3, $4)`,
      [approvalId, SANDBOX_NS, RECIPE_NAME, params.triggerCallerKey]
    )
    if (params.withUserTrigger) {
      await pool.query(
        `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
         VALUES ($1, $2, $3)`,
        [params.userId, SANDBOX_NS, RECIPE_NAME]
      )
    }
    return { id: approvalId, expiresAt: rows[0]!.expiresAt }
  }

  async function enqueueApprovalDelivery(params: {
    userId: string
    approvalId: string
    binding: Record<string, unknown>
    expiresAt: string
  }): Promise<string> {
    const payload = {
      message: 'Approve the synthetic fixture step',
      metadata: { workflowTrigger: { providerBinding: params.binding } },
    }
    await enqueueApprovalRequestedNotification(pool as unknown as DbClient, {
      approvalRequestId: params.approvalId,
      recipeNamespace: SANDBOX_NS,
      recipeName: RECIPE_NAME,
      targetUserId: params.userId,
      payload,
      expiresAt: params.expiresAt,
    })
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [`${params.approvalId}:approval.requested`]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }

  async function prepareDeliveryScenario(medium: Medium): Promise<{
    user: { id: string; email: string }
    approvalId: string
    deliveryId: string
  }> {
    const info = mediumInfo(medium)
    const user = await insertUser(`delivery-${medium}`)
    if (medium === 'teams') setTeamsChannel({ accessUsers: [user.id] })
    else setSlackChannel({ accessUsers: [user.id] })
    await seedIdentity(medium, user.id)
    const binding = bindingFor(medium, true)
    const approval = await seedApprovalRequest({
      userId: user.id,
      binding,
      triggerCallerKey: HOST,
    })
    const deliveryId = await enqueueApprovalDelivery({
      userId: user.id,
      approvalId: approval.id,
      binding,
      expiresAt: approval.expiresAt,
    })
    return { user, approvalId: approval.id, deliveryId }
  }

  async function claimDeliveries(
    medium: Medium,
    application: express.Express = app
  ): Promise<{ status: number; deliveries: Array<Record<string, unknown>> }> {
    const info = mediumInfo(medium)
    const res = await request(application)
      .get('/workflow-approval-notifications/deliveries')
      .query({
        medium,
        providerWorkspaceId: info.workspace,
        communicationChannelRef: info.ref,
        limit: '10',
      })
      .set('Authorization', `Bearer ${resolveToken()}`)
    return {
      status: res.status,
      deliveries: (res.body as { deliveries: Array<Record<string, unknown>> }).deliveries,
    }
  }

  async function retireUser(userId: string) {
    const actorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'callsite-retirement-fixture', 'admin', 'active')`,
      [actorId, `callsite-retirement-${actorId}`]
    )
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      userId,
      'callsite fixture retirement',
      `retire-${randomUUID()}`,
      `retire-request-${randomUUID()}`,
      { retainWithoutLinkHistory: true }
    )
  }

  describe('externalChannelMediumAdapterFor', () => {
    it('returns the Slack and Teams adapters for those media and null for telegram, discord and an unknown string', () => {
      expect(externalChannelMediumAdapterFor('slack')).toBe(slackChannelMediumAdapter)
      expect(externalChannelMediumAdapterFor('teams')).toBe(teamsChannelMediumAdapter)
      expect(externalChannelMediumAdapterFor('telegram')).toBeNull()
      expect(externalChannelMediumAdapterFor('discord')).toBeNull()
      expect(externalChannelMediumAdapterFor('mystery-medium')).toBeNull()
    })
  })

  describe('resolve route: resolveExternalChannelSender', () => {
    it('links an unlinked Teams sender by email on F-T and binds teams for the lookup and projection', async () => {
      const user = await insertUser('resolve-teams-email')
      await grantHost(user.id)
      setTeamsChannel({ accessUsers: [user.id] })
      await pool.query(`UPDATE users SET email_set_at = now() - INTERVAL '1 hour' WHERE id = $1`, [
        user.id,
      ])
      await pool.query(
        `INSERT INTO external_channel_unmatched_senders
           (communication_channel_ref, medium, provider_scope_id, provider_account_id,
            attempt_count, first_seen_at, last_seen_at, looked_up_at, outcome, matched_user_id)
         VALUES ($1, 'teams', $2, $3, 1, now(), now(), now(), 'match_denied', $4)`,
        [REF_T, TENANT, OBJECT_ID, user.id]
      )
      const botFake = createTeamsBotConnectorFake()
      botFake.setMemberAnswer({
        kind: 'json',
        status: 200,
        body: {
          aadObjectId: OBJECT_ID,
          tenantId: TENANT,
          userPrincipalName: user.email,
          email: user.email,
          userRole: 'user',
        },
      })

      const body = teamsResolveBody({
        identity: teamsReaderMessageIdentity(),
        channelName: F_T,
        hostRef: HOST,
      })
      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as unknown }
      })

      expect(answer).toEqual({ status: 200, body: { userId: user.id } })
      expect(botFake.calls.token).toHaveLength(1)
      expect(botFake.calls.member).toHaveLength(1)
      expect(
        statements.some(
          statement =>
            /UPDATE\s+external_channel_unmatched_senders/i.test(statement.text) &&
            statement.values.includes(REF_T)
        )
      ).toBe(true)
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams', { requireAny: true })
      expect(gatewayFake.secretReads(TEAMS_FIXTURE.slackSecretName)).toBe(0)
      const identities = await pool.query(
        `SELECT medium, provider_scope_id, provider_account_id, origin, disabled_at IS NULL AS active
           FROM external_channel_identities`
      )
      expect(identities.rows).toEqual([
        {
          medium: 'teams',
          provider_scope_id: TENANT,
          provider_account_id: OBJECT_ID,
          origin: 'email',
          active: true,
        },
      ])
      const accounts = await pool.query(
        `SELECT user_id, medium, provider_user_id, provider_directory_user_id,
                communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accounts.rows).toEqual([
        {
          user_id: user.id,
          medium: 'teams',
          provider_user_id: TEAMS_SENDER,
          provider_directory_user_id: OBJECT_ID,
          communication_channel_ref: REF_T,
          projected: true,
        },
      ])
    })

    it('links an unlinked Slack sender by email on F-S and binds slack for the lookup and projection', async () => {
      const user = await insertUser('resolve-slack-email')
      await grantHost(user.id)
      setSlackChannel({ accessUsers: [user.id] })
      slackLookupEmail = user.email
      const body = {
        providerIdentity: {
          medium: 'slack',
          providerUserId: SLACK_SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: SLACK_CONV,
          providerChannelType: 'im',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: NS,
            communicationChannelName: F_S,
          },
        },
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as unknown }
      })

      expect(answer).toEqual({ status: 200, body: { userId: user.id } })
      expect(slackAuthCalls).toBe(1)
      expect(slackUsersInfoCalls).toBe(1)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack', { requireAny: true })
      expect(gatewayFake.secretReads(TEAMS_FIXTURE.teamsSecretName)).toBe(0)
      const identities = await pool.query(
        `SELECT medium, provider_scope_id, provider_account_id, origin, disabled_at IS NULL AS active
           FROM external_channel_identities`
      )
      expect(identities.rows).toEqual([
        {
          medium: 'slack',
          provider_scope_id: WORKSPACE,
          provider_account_id: SLACK_SENDER,
          origin: 'email',
          active: true,
        },
      ])
      const accounts = await pool.query(
        `SELECT user_id, medium, provider_user_id, provider_directory_user_id,
                communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accounts.rows).toEqual([
        {
          user_id: user.id,
          medium: 'slack',
          provider_user_id: SLACK_SENDER,
          provider_directory_user_id: null,
          communication_channel_ref: REF_S,
          projected: true,
        },
      ])
    })

    it('resolves an active Teams identity on F-T and projects the F-T account row binding teams', async () => {
      const user = await insertUser('resolve-teams-identity')
      await grantHost(user.id)
      setTeamsChannel({ accessUsers: [user.id] })
      await seedIdentity('teams', user.id)
      const body = teamsResolveBody({
        identity: teamsReaderMessageIdentity(),
        channelName: F_T,
        hostRef: HOST,
      })

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as unknown }
      })

      expect(answer).toEqual({ status: 200, body: { userId: user.id } })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const accounts = await pool.query(
        `SELECT user_id, medium, provider_user_id, provider_directory_user_id,
                communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accounts.rows).toEqual([
        {
          user_id: user.id,
          medium: 'teams',
          provider_user_id: TEAMS_SENDER,
          provider_directory_user_id: OBJECT_ID,
          communication_channel_ref: REF_T,
          projected: true,
        },
      ])
    })

    it('resolves an active Slack identity on F-S and projects the F-S account row binding slack', async () => {
      const user = await insertUser('resolve-slack-identity')
      await grantHost(user.id)
      setSlackChannel({ accessUsers: [user.id] })
      await seedIdentity('slack', user.id)
      const body = {
        providerIdentity: {
          medium: 'slack',
          providerUserId: SLACK_SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: SLACK_CONV,
          providerChannelType: 'im',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: NS,
            communicationChannelName: F_S,
          },
        },
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as unknown }
      })

      expect(answer).toEqual({ status: 200, body: { userId: user.id } })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const accounts = await pool.query(
        `SELECT user_id, medium, provider_user_id, provider_directory_user_id,
                communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accounts.rows).toEqual([
        {
          user_id: user.id,
          medium: 'slack',
          provider_user_id: SLACK_SENDER,
          provider_directory_user_id: null,
          communication_channel_ref: REF_S,
          projected: true,
        },
      ])
    })
  })

  describe('code confirm route: confirmMediumLinkSessionFromReader', () => {
    it('confirms a Teams code on F-T and writes the identity and account binding teams', async () => {
      const user = await insertUser('confirm-teams')
      await grantHost(user.id)
      setTeamsChannel({ accessUsers: [user.id] })
      const session = await createMediumLinkSession({
        userId: user.id,
        medium: 'teams',
        providerWorkspaceId: TENANT,
        communicationChannelRef: REF_T,
      })
      const enrollment = teamsReaderEnrollmentIdentity()
      const body = {
        nonce: session.nonce,
        medium: 'teams',
        providerUserId: enrollment.providerUserId,
        providerWorkspaceId: enrollment.providerWorkspaceId,
        providerDirectoryUserId: enrollment.providerDirectoryUserId,
        providerChannelId: enrollment.providerChannelId,
        providerChannelType: enrollment.providerChannelType ?? undefined,
        communicationChannelRef: REF_T,
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/link-sessions/confirm')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as Record<string, unknown> }
      })

      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({ ok: true, account: { userId: user.id } })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT user_id, medium, provider_scope_id, provider_account_id, origin,
                disabled_at IS NULL AS active
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        {
          user_id: user.id,
          medium: 'teams',
          provider_scope_id: TENANT,
          provider_account_id: OBJECT_ID,
          origin: 'code',
          active: true,
        },
      ])
      const accountRows = await pool.query(
        `SELECT user_id, medium, provider_user_id, provider_directory_user_id,
                provider_channel_id, communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([
        {
          user_id: user.id,
          medium: 'teams',
          provider_user_id: enrollment.providerUserId,
          provider_directory_user_id: OBJECT_ID,
          provider_channel_id: enrollment.providerChannelId,
          communication_channel_ref: REF_T,
          projected: false,
        },
      ])
      const sessionRow = await pool.query<{ consumed_at: Date | null }>(
        `SELECT consumed_at FROM workflow_approval_medium_challenges WHERE id = $1`,
        [session.id]
      )
      expect(sessionRow.rows[0]?.consumed_at).not.toBeNull()
    })

    it('confirms a Slack code on F-S and writes the identity and account binding slack', async () => {
      const user = await insertUser('confirm-slack')
      await grantHost(user.id)
      setSlackChannel({ accessUsers: [user.id] })
      const session = await createMediumLinkSession({
        userId: user.id,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: REF_S,
      })
      const body = {
        nonce: session.nonce,
        medium: 'slack',
        providerUserId: SLACK_SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: SLACK_CONV,
        providerChannelType: 'im',
        communicationChannelRef: REF_S,
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/link-sessions/confirm')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as Record<string, unknown> }
      })

      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({ ok: true, account: { userId: user.id } })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT user_id, medium, provider_scope_id, provider_account_id, origin,
                disabled_at IS NULL AS active
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        {
          user_id: user.id,
          medium: 'slack',
          provider_scope_id: WORKSPACE,
          provider_account_id: SLACK_SENDER,
          origin: 'code',
          active: true,
        },
      ])
      const accountRows = await pool.query(
        `SELECT user_id, medium, provider_user_id, provider_directory_user_id,
                provider_channel_id, communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([
        {
          user_id: user.id,
          medium: 'slack',
          provider_user_id: SLACK_SENDER,
          provider_directory_user_id: null,
          provider_channel_id: SLACK_CONV,
          communication_channel_ref: REF_S,
          projected: false,
        },
      ])
      const sessionRow = await pool.query<{ consumed_at: Date | null }>(
        `SELECT consumed_at FROM workflow_approval_medium_challenges WHERE id = $1`,
        [session.id]
      )
      expect(sessionRow.rows[0]?.consumed_at).not.toBeNull()
    })
  })

  describe('person unlink route: disableVerifiedMediumAccountWithTelegramAssociations', () => {
    it('unlinks an active Teams account row on F-T and binds teams for the key disable and association removal', async () => {
      const user = await insertUser('unlink-teams')
      await grantHost(user.id)
      setTeamsChannel({ accessUsers: [user.id], groupUserIds: [TEAMS_SENDER] })
      await seedIdentity('teams', user.id)
      const accountId = await seedAccount('teams', user.id)
      await seedPreference(user.id, 'teams', accountId)
      testState.externalUserId = user.id

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(`/external/workflow-approval-mediums/${accountId}`)
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT disabled_at IS NULL AS active, disabled_reason FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([{ active: false, disabled_reason: 'user_unlink' }])
      const accountRows = await pool.query(
        `SELECT disabled_at IS NULL AS active FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([{ active: false }])
      expect(await preferredAccountId(user.id)).toBeNull()
      const spec = gatewayFake.getChannel(NS, F_T)?.spec as
        | { teams?: Array<{ userIds?: string[] }> }
        | undefined
      const teamUserIds = (spec?.teams ?? []).flatMap(group => group.userIds ?? [])
      expect(teamUserIds).not.toContain(TEAMS_SENDER)
      expect(
        statements.some(statement => statement.text.includes('external_channel_identities'))
      ).toBe(true)
    })

    it('unlinks an active Slack account row on F-S and binds slack for the key disable and association removal', async () => {
      const user = await insertUser('unlink-slack')
      await grantHost(user.id)
      setSlackChannel({ accessUsers: [user.id], groupUserIds: [SLACK_SENDER] })
      await seedIdentity('slack', user.id)
      const accountId = await seedAccount('slack', user.id)
      await seedPreference(user.id, 'slack', accountId)
      testState.externalUserId = user.id

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(`/external/workflow-approval-mediums/${accountId}`)
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT disabled_at IS NULL AS active, disabled_reason FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([{ active: false, disabled_reason: 'user_unlink' }])
      const accountRows = await pool.query(
        `SELECT disabled_at IS NULL AS active FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([{ active: false }])
      expect(await preferredAccountId(user.id)).toBeNull()
      const spec = gatewayFake.getChannel(NS, F_S)?.spec as
        | { slack?: Array<{ userIds?: string[] }> }
        | undefined
      const slackUserIds = (spec?.slack ?? []).flatMap(group => group.userIds ?? [])
      expect(slackUserIds).not.toContain(SLACK_SENDER)
      expect(
        statements.some(statement => statement.text.includes('external_channel_identities'))
      ).toBe(true)
    })
  })

  describe('link and unlink on an open channel', () => {
    it.each(['teams', 'slack'] as const)(
      'a %s link and its unlink leave the right senders and keep the access mode',
      async medium => {
        const info = mediumInfo(medium)
        const user = await insertUser(`open-${medium}`)
        await grantHost(user.id)
        const access = { mode: 'workspace', users: [], teams: [] }
        const channel = medium === 'teams' ? teamsFixtureChannel() : slackFixtureChannel()
        // A Slack link adds no sender. The unlink still removes one an earlier
        // version stored.
        const storedSenders =
          medium === 'slack'
            ? {
                slack: [{ channelId: SLACK_CONV, workspaceId: WORKSPACE, userIds: [SLACK_SENDER] }],
              }
            : {}
        gatewayFake.setChannel({ ...channel, spec: { ...channel.spec, access, ...storedSenders } })
        const storedSpec = () =>
          gatewayFake.getChannel(NS, info.channelName)?.spec as Record<string, unknown>
        const linkedSenders = () =>
          ((storedSpec()[medium] ?? []) as Array<{ userIds?: string[] }>).flatMap(
            group => group.userIds ?? []
          )
        const session = await createMediumLinkSession({
          userId: user.id,
          medium,
          providerWorkspaceId: info.workspace,
          communicationChannelRef: info.ref,
        })
        const sender =
          medium === 'teams'
            ? teamsReaderEnrollmentIdentity()
            : {
                providerUserId: SLACK_SENDER,
                providerWorkspaceId: WORKSPACE,
                providerChannelId: SLACK_CONV,
                providerChannelType: 'im',
              }

        const linked = await request(app)
          .post('/workflow-approval-mediums/link-sessions/confirm')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send({
            ...sender,
            nonce: session.nonce,
            medium,
            communicationChannelRef: info.ref,
          })
        expect(linked.status).toBe(200)
        expect(gatewayFake.channelWrites).toHaveLength(medium === 'slack' ? 0 : 1)
        expect(linkedSenders()).toEqual([sender.providerUserId])
        expect(storedSpec().access).toEqual(access)

        testState.externalUserId = user.id
        const { rows } = await pool.query<{ id: string }>(
          `SELECT id FROM workflow_approval_medium_accounts WHERE user_id = $1`,
          [user.id]
        )
        await request(app).delete(`/external/workflow-approval-mediums/${rows[0]!.id}`).expect(204)
        expect(linkedSenders()).toEqual([])
        expect(storedSpec().access).toEqual(access)
      }
    )
  })

  describe('administrator removal route: disableVerifiedMediumAccount', () => {
    it('removes a Teams account row through the administrator route and binds teams', async () => {
      const user = await insertUser('admin-teams')
      await seedIdentity('teams', user.id)
      const accountId = await seedAccount('teams', user.id)
      await seedPreference(user.id, 'teams', accountId)

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(
          `/admin/users/${user.id}/workflow-approval-mediums/${accountId}`
        )
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT disabled_at IS NULL AS active, disabled_reason FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([{ active: false, disabled_reason: 'admin_removal' }])
      const accountRows = await pool.query(
        `SELECT disabled_at IS NULL AS active FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([{ active: false }])
      expect(await preferredAccountId(user.id)).toBeNull()
    })

    it('removes a Slack account row through the administrator route and binds slack', async () => {
      const user = await insertUser('admin-slack')
      await seedIdentity('slack', user.id)
      const accountId = await seedAccount('slack', user.id)
      await seedPreference(user.id, 'slack', accountId)

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(
          `/admin/users/${user.id}/workflow-approval-mediums/${accountId}`
        )
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT disabled_at IS NULL AS active, disabled_reason FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([{ active: false, disabled_reason: 'admin_removal' }])
      const accountRows = await pool.query(
        `SELECT disabled_at IS NULL AS active FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([{ active: false }])
      expect(await preferredAccountId(user.id)).toBeNull()
    })
  })

  describe('retirement: disableWorkflowApprovalMedium through retireDesktopUser', () => {
    it('retires a user with a Teams identity and binds teams for the key disable', async () => {
      const user = await insertUser('retire-teams')
      await seedIdentity('teams', user.id)
      const accountId = await seedAccount('teams', user.id)
      await seedPreference(user.id, 'teams', accountId)

      const { result: retired, statements } = await captureStatements(async () =>
        retireUser(user.id)
      )

      expect(retired).toMatchObject({ id: user.id, outcome: 'retired' })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT disabled_at IS NULL AS active, disabled_reason FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([{ active: false, disabled_reason: 'retire' }])
      const accountRows = await pool.query(
        `SELECT disabled_at IS NULL AS active FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([{ active: false }])
      expect(await preferredAccountId(user.id)).toBe(accountId)
      const userRow = await pool.query<{ lifecycle_state: string }>(
        `SELECT lifecycle_state FROM users WHERE id = $1`,
        [user.id]
      )
      expect(userRow.rows[0]?.lifecycle_state).toBe('retired')
    })

    it('retires a user with a Slack identity and binds slack for the key disable', async () => {
      const user = await insertUser('retire-slack')
      await seedIdentity('slack', user.id)
      const accountId = await seedAccount('slack', user.id)
      await seedPreference(user.id, 'slack', accountId)

      const { result: retired, statements } = await captureStatements(async () =>
        retireUser(user.id)
      )

      expect(retired).toMatchObject({ id: user.id, outcome: 'retired' })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT disabled_at IS NULL AS active, disabled_reason FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([{ active: false, disabled_reason: 'retire' }])
      const accountRows = await pool.query(
        `SELECT disabled_at IS NULL AS active FROM workflow_approval_medium_accounts`
      )
      expect(accountRows.rows).toEqual([{ active: false }])
      expect(await preferredAccountId(user.id)).toBe(accountId)
      const userRow = await pool.query<{ lifecycle_state: string }>(
        `SELECT lifecycle_state FROM users WHERE id = $1`,
        [user.id]
      )
      expect(userRow.rows[0]?.lifecycle_state).toBe('retired')
    })
  })

  describe('delete by identity: disableIdentityByIdForUser', () => {
    it('ends a Teams identity through the person route without binding slack', async () => {
      const user = await insertUser('delete-identity-person-teams')
      const identityId = await seedIdentity('teams', user.id)
      testState.externalUserId = user.id

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(
          `/external/workflow-approval-mediums/identities/${identityId}`
        )
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams', { requireBinding: false })
      expect(
        statements.some(
          statement =>
            statementSql(statement).includes('external_channel_identities') &&
            statement.values.includes(identityId)
        )
      ).toBe(true)
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT medium, disabled_at IS NULL AS active, disabled_reason
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        { medium: 'teams', active: false, disabled_reason: 'user_unlink' },
      ])
    })

    it('ends a Slack identity through the person route and binds slack on the active-account check', async () => {
      const user = await insertUser('delete-identity-person-slack')
      const identityId = await seedIdentity('slack', user.id)
      testState.externalUserId = user.id

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(
          `/external/workflow-approval-mediums/identities/${identityId}`
        )
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT medium, disabled_at IS NULL AS active, disabled_reason
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        { medium: 'slack', active: false, disabled_reason: 'user_unlink' },
      ])
    })

    it('ends a Teams identity through the administrator route without binding slack', async () => {
      const user = await insertUser('delete-identity-admin-teams')
      const identityId = await seedIdentity('teams', user.id)

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(
          `/admin/users/${user.id}/workflow-approval-mediums/identities/${identityId}`
        )
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams', { requireBinding: false })
      expect(
        statements.some(
          statement =>
            statementSql(statement).includes('external_channel_identities') &&
            statement.values.includes(identityId)
        )
      ).toBe(true)
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT medium, disabled_at IS NULL AS active, disabled_reason
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        { medium: 'teams', active: false, disabled_reason: 'admin_removal' },
      ])
    })

    it('ends a Slack identity through the administrator route and binds slack on the active-account check', async () => {
      const user = await insertUser('delete-identity-admin-slack')
      const identityId = await seedIdentity('slack', user.id)

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(
          `/admin/users/${user.id}/workflow-approval-mediums/identities/${identityId}`
        )
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const identityRows = await pool.query(
        `SELECT medium, disabled_at IS NULL AS active, disabled_reason
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        { medium: 'slack', active: false, disabled_reason: 'admin_removal' },
      ])
    })
  })

  describe('delete of an already disabled row: disableVerifiedMediumAccountWithTelegramAssociations', () => {
    it('deletes a disabled Teams account row through the person route without binding slack', async () => {
      const user = await insertUser('disabled-row-teams')
      const accountId = await seedAccount('teams', user.id, { disabled: true })
      testState.externalUserId = user.id

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(`/external/workflow-approval-mediums/${accountId}`)
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams', { requireBinding: false })
      expect(
        statements.some(
          statement =>
            statementSql(statement).includes('workflow_approval_medium_accounts') &&
            statement.values.includes(accountId)
        )
      ).toBe(true)
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const remaining = await pool.query(`SELECT 1 FROM workflow_approval_medium_accounts`)
      expect(remaining.rowCount).toBe(0)
      const deletedMedium = await pool.query<{ medium: string }>(
        `SELECT medium FROM workflow_approval_medium_accounts WHERE id = $1`,
        [accountId]
      )
      expect(deletedMedium.rows).toEqual([])
    })

    it('deletes a disabled Slack account row and ends the identity through the person route binding slack', async () => {
      const user = await insertUser('disabled-row-slack')
      const identityId = await seedIdentity('slack', user.id)
      const accountId = await seedAccount('slack', user.id, { disabled: true })
      testState.externalUserId = user.id

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app).delete(`/external/workflow-approval-mediums/${accountId}`)
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const remaining = await pool.query(`SELECT 1 FROM workflow_approval_medium_accounts`)
      expect(remaining.rowCount).toBe(0)
      const identityRows = await pool.query(
        `SELECT id, medium, disabled_at IS NULL AS active, disabled_reason
           FROM external_channel_identities`
      )
      expect(identityRows.rows).toEqual([
        { id: identityId, medium: 'slack', active: false, disabled_reason: 'user_unlink' },
      ])
    })
  })

  describe('button decision route: matchButtonDecisionIdentity', () => {
    it('decides a Teams button through the identity of F-T and binds teams for the match', async () => {
      const user = await insertUser('decision-teams')
      await grantHost(user.id)
      setTeamsChannel({ accessUsers: [user.id] })
      await seedIdentity('teams', user.id)
      const approval = await seedApprovalRequest({
        userId: user.id,
        binding: bindingFor('teams'),
        triggerCallerKey: DECISION_CALLER,
        withUserTrigger: true,
      })
      const readerDecision = teamsReaderDecisionIdentity({
        approvalRequestId: approval.id,
        activityId: `activity-${randomUUID()}`,
        channelAlias: aliasFor(REF_T),
      })
      expect(readerDecision.providerEventId.startsWith(`teams:${TENANT}:${TEAMS_CONV}:`)).toBe(true)
      const body = {
        decision: 'approve',
        providerIdentity: {
          medium: 'teams',
          providerUserId: readerDecision.providerUserId,
          providerWorkspaceId: readerDecision.providerWorkspaceId,
          providerChannelId: readerDecision.providerChannelId,
          providerChannelType: readerDecision.providerChannelType ?? undefined,
          providerDirectoryUserId: readerDecision.providerDirectoryUserId,
          providerEventId: readerDecision.providerEventId,
          providerTarget: { communicationChannelAlias: aliasFor(REF_T) },
        },
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post(`/workflow-approvals/${approval.id}/provider-decision`)
          .set('Authorization', `Bearer ${decideToken()}`)
          .send(body)
        return { status: res.status, body: res.body as Record<string, unknown> }
      })

      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({ success: true, duplicate: false })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const approvalRow = await pool.query<{ status: string }>(
        `SELECT status FROM workflow_approval_requests WHERE id = $1`,
        [approval.id]
      )
      expect(approvalRow.rows[0]?.status).toBe('approved')
      const eventRow = await pool.query<{ result: string | null }>(
        `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
        [readerDecision.providerEventId]
      )
      expect(eventRow.rows[0]?.result).toBe('decided')
    })

    it('decides a Slack button through the identity of F-S and binds slack for the match', async () => {
      const user = await insertUser('decision-slack')
      await grantHost(user.id)
      setSlackChannel({ accessUsers: [user.id] })
      await seedIdentity('slack', user.id)
      const approval = await seedApprovalRequest({
        userId: user.id,
        binding: bindingFor('slack'),
        triggerCallerKey: DECISION_CALLER,
        withUserTrigger: true,
      })
      const providerEventId = `slack:${WORKSPACE}:${SLACK_CONV}:evt-${randomUUID()}`
      const body = {
        decision: 'approve',
        providerIdentity: {
          medium: 'slack',
          providerUserId: SLACK_SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: SLACK_CONV,
          providerChannelType: 'im',
          providerEventId,
          providerTarget: { communicationChannelAlias: aliasFor(REF_S) },
        },
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post(`/workflow-approvals/${approval.id}/provider-decision`)
          .set('Authorization', `Bearer ${decideToken()}`)
          .send(body)
        return { status: res.status, body: res.body as Record<string, unknown> }
      })

      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({ success: true, duplicate: false })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const approvalRow = await pool.query<{ status: string }>(
        `SELECT status FROM workflow_approval_requests WHERE id = $1`,
        [approval.id]
      )
      expect(approvalRow.rows[0]?.status).toBe('approved')
      const eventRow = await pool.query<{ result: string | null }>(
        `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
        [providerEventId]
      )
      expect(eventRow.rows[0]?.result).toBe('decided')
    })
  })

  describe('reader decision route: matchButtonDecisionIdentity', () => {
    it('allows the Teams reader decision on F-T through the identity and binds teams', async () => {
      const user = await insertUser('reader-teams')
      await grantHost(user.id)
      setTeamsChannel({ accessUsers: [user.id] })
      await seedIdentity('teams', user.id)
      const approval = await seedApprovalRequest({
        userId: user.id,
        binding: bindingFor('teams'),
        triggerCallerKey: HOST,
      })

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app)
          .get(`/internal/workflow-approval-reader/approvals/${approval.id}/can-approve`)
          .query({
            medium: 'teams',
            providerUserId: TEAMS_SENDER,
            providerDirectoryUserId: OBJECT_ID,
            providerWorkspaceId: TENANT,
            providerChannelId: TEAMS_CONV,
            channelAlias: aliasFor(REF_T),
          })
          .set('Authorization', `Bearer ${readerServiceToken()}`)
          .set('x-service-token', READER_SERVICE)
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ canApprove: true })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
    })

    it('allows the Slack reader decision on F-S through the identity and binds slack', async () => {
      const user = await insertUser('reader-slack')
      await grantHost(user.id)
      setSlackChannel({ accessUsers: [user.id] })
      await seedIdentity('slack', user.id)
      const approval = await seedApprovalRequest({
        userId: user.id,
        binding: bindingFor('slack'),
        triggerCallerKey: HOST,
      })

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app)
          .get(`/internal/workflow-approval-reader/approvals/${approval.id}/can-approve`)
          .query({
            medium: 'slack',
            providerUserId: SLACK_SENDER,
            providerWorkspaceId: WORKSPACE,
            providerChannelId: SLACK_CONV,
            channelAlias: aliasFor(REF_S),
          })
          .set('Authorization', `Bearer ${readerServiceToken()}`)
          .set('x-service-token', READER_SERVICE)
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ canApprove: true })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
    })
  })

  describe('claim route: claimNotificationDeliveries', () => {
    it('claims a Teams delivery on F-T and binds teams for the claim', async () => {
      const { deliveryId } = await prepareDeliveryScenario('teams')

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .get('/workflow-approval-notifications/deliveries')
          .query({
            medium: 'teams',
            providerWorkspaceId: TENANT,
            communicationChannelRef: REF_T,
            limit: '10',
          })
          .set('Authorization', `Bearer ${resolveToken()}`)
        return {
          status: res.status,
          body: res.body as { deliveries: Array<Record<string, unknown>> },
        }
      })

      expect(answer.status).toBe(200)
      expect(answer.body.deliveries).toHaveLength(1)
      expect(answer.body.deliveries[0]).toMatchObject({
        id: deliveryId,
        medium: 'teams',
        providerUserId: OBJECT_ID,
        providerWorkspaceId: TENANT,
        providerChannelId: TEAMS_CONV,
      })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const delivery = await pool.query<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM notification_deliveries WHERE id = $1`,
        [deliveryId]
      )
      expect(delivery.rows[0]).toEqual({ status: 'retrying', attempts: 1 })
    })

    it('claims a Slack delivery on F-S and binds slack for the claim', async () => {
      const { deliveryId } = await prepareDeliveryScenario('slack')

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .get('/workflow-approval-notifications/deliveries')
          .query({
            medium: 'slack',
            providerWorkspaceId: WORKSPACE,
            communicationChannelRef: REF_S,
            limit: '10',
          })
          .set('Authorization', `Bearer ${resolveToken()}`)
        return {
          status: res.status,
          body: res.body as { deliveries: Array<Record<string, unknown>> },
        }
      })

      expect(answer.status).toBe(200)
      expect(answer.body.deliveries).toHaveLength(1)
      expect(answer.body.deliveries[0]).toMatchObject({
        id: deliveryId,
        medium: 'slack',
        providerUserId: SLACK_SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: SLACK_CONV,
      })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const delivery = await pool.query<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM notification_deliveries WHERE id = $1`,
        [deliveryId]
      )
      expect(delivery.rows[0]).toEqual({ status: 'retrying', attempts: 1 })
    })
  })

  describe('acknowledge route: acknowledgeNotificationDelivery', () => {
    it('acknowledges a claimed Teams delivery on F-T and binds teams for the terminal write', async () => {
      const { deliveryId } = await prepareDeliveryScenario('teams')
      const claimed = await claimDeliveries('teams')
      expect(claimed.status).toBe(200)
      expect(claimed.deliveries).toHaveLength(1)
      const row = claimed.deliveries[0]!

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post(`/workflow-approval-notifications/deliveries/${deliveryId}/ack`)
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send({
            medium: 'teams',
            providerUserId: row.providerUserId,
            providerChannelId: row.providerChannelId,
            providerWorkspaceId: row.providerWorkspaceId,
          })
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const delivery = await pool.query<{ status: string; delivered_medium: string | null }>(
        `SELECT status, delivered_medium FROM notification_deliveries WHERE id = $1`,
        [deliveryId]
      )
      expect(delivery.rows[0]).toEqual({ status: 'sent', delivered_medium: 'teams' })
    })

    it('acknowledges a claimed Slack delivery on F-S and binds slack for the terminal write', async () => {
      const { deliveryId } = await prepareDeliveryScenario('slack')
      const claimed = await claimDeliveries('slack')
      expect(claimed.status).toBe(200)
      expect(claimed.deliveries).toHaveLength(1)
      const row = claimed.deliveries[0]!

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post(`/workflow-approval-notifications/deliveries/${deliveryId}/ack`)
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send({
            medium: 'slack',
            providerUserId: row.providerUserId,
            providerChannelId: row.providerChannelId,
            providerWorkspaceId: row.providerWorkspaceId,
          })
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const delivery = await pool.query<{ status: string; delivered_medium: string | null }>(
        `SELECT status, delivered_medium FROM notification_deliveries WHERE id = $1`,
        [deliveryId]
      )
      expect(delivery.rows[0]).toEqual({ status: 'sent', delivered_medium: 'slack' })
    })
  })

  describe('fail route: failNotificationDelivery', () => {
    it('fails a claimed Teams delivery on F-T and binds teams for the terminal write', async () => {
      const { deliveryId } = await prepareDeliveryScenario('teams')
      const claimed = await claimDeliveries('teams')
      expect(claimed.status).toBe(200)
      expect(claimed.deliveries).toHaveLength(1)
      const row = claimed.deliveries[0]!

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post(`/workflow-approval-notifications/deliveries/${deliveryId}/fail`)
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send({
            medium: 'teams',
            providerUserId: row.providerUserId,
            providerChannelId: row.providerChannelId,
            providerWorkspaceId: row.providerWorkspaceId,
          })
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
      const delivery = await pool.query<{
        status: string
        delivered_medium: string | null
      }>(`SELECT status, delivered_medium FROM notification_deliveries WHERE id = $1`, [deliveryId])
      expect(delivery.rows[0]).toEqual({ status: 'retrying', delivered_medium: null })
    })

    it('fails a claimed Slack delivery on F-S and binds slack for the terminal write', async () => {
      const { deliveryId } = await prepareDeliveryScenario('slack')
      const claimed = await claimDeliveries('slack')
      expect(claimed.status).toBe(200)
      expect(claimed.deliveries).toHaveLength(1)
      const row = claimed.deliveries[0]!

      const { result: response, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post(`/workflow-approval-notifications/deliveries/${deliveryId}/fail`)
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send({
            medium: 'slack',
            providerUserId: row.providerUserId,
            providerChannelId: row.providerChannelId,
            providerWorkspaceId: row.providerWorkspaceId,
          })
        return { status: res.status, body: res.body as unknown }
      })

      expect(response.status).toBe(204)
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      const delivery = await pool.query<{ status: string; delivered_medium: string | null }>(
        `SELECT status, delivered_medium FROM notification_deliveries WHERE id = $1`,
        [deliveryId]
      )
      expect(delivery.rows[0]).toEqual({ status: 'retrying', delivered_medium: null })
    })
  })

  describe('pending-delivery resolve route: resolvePendingWorkflowApprovalDelivery', () => {
    it('finds the pending Teams approval on F-T and binds teams for the lookup', async () => {
      const user = await insertUser('pending-teams')
      const approval = await seedApprovalRequest({
        userId: user.id,
        binding: bindingFor('teams'),
        triggerCallerKey: HOST,
      })
      const deliveryId = await enqueueApprovalDelivery({
        userId: user.id,
        approvalId: approval.id,
        binding: bindingFor('teams'),
        expiresAt: approval.expiresAt,
      })
      await pool.query(`UPDATE notification_deliveries SET status = 'sent' WHERE id = $1`, [
        deliveryId,
      ])
      await seedAccount('teams', user.id)
      const body = {
        ...teamsResolveBody({
          identity: teamsReaderMessageIdentity(),
          channelName: F_T,
          hostRef: HOST,
        }),
        recipeName: RECIPE_NAME,
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approvals/pending/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as unknown }
      })

      expect(answer).toEqual({ status: 200, body: { approvalRequestId: approval.id } })
      expectMediumBindings(statements, 'teams')
      expectSecretReadsOnlyFor('teams')
      expect(secretReads).toEqual([])
    })

    it('finds the pending Slack approval on F-S and binds slack for the lookup', async () => {
      const user = await insertUser('pending-slack')
      const approval = await seedApprovalRequest({
        userId: user.id,
        binding: bindingFor('slack'),
        triggerCallerKey: HOST,
      })
      const deliveryId = await enqueueApprovalDelivery({
        userId: user.id,
        approvalId: approval.id,
        binding: bindingFor('slack'),
        expiresAt: approval.expiresAt,
      })
      await pool.query(`UPDATE notification_deliveries SET status = 'sent' WHERE id = $1`, [
        deliveryId,
      ])
      await seedAccount('slack', user.id)
      const body = {
        providerIdentity: {
          medium: 'slack',
          providerUserId: SLACK_SENDER,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: SLACK_CONV,
          providerChannelType: 'im',
        },
        recipeName: RECIPE_NAME,
      }

      const { result: answer, statements } = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approvals/pending/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(body)
        return { status: res.status, body: res.body as unknown }
      })

      expect(answer).toEqual({ status: 200, body: { approvalRequestId: approval.id } })
      expectMediumBindings(statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
    })
  })

  describe('slack, channel of another Host', () => {
    const slackResolveBody = (): Record<string, unknown> => ({
      providerIdentity: {
        medium: 'slack',
        providerUserId: SLACK_SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: SLACK_CONV,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NS,
          communicationChannelName: F_S,
        },
      },
    })

    it('refuses a linked Slack account row on a channel of another Host and resolves the same person on a channel of the named Host', async () => {
      const user = await insertUser('other-host-account')
      await grantHost(user.id)
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
            provider_channel_id, communication_channel_ref, verified_at)
         VALUES ($1, 'slack', $2, NULL, $3, $4, $5, now())`,
        [user.id, SLACK_SENDER, WORKSPACE, SLACK_CONV, REF_S]
      )
      setSlackChannel({ hostRef: OTHER_HOST, accessUsers: [user.id] })

      const denied = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(slackResolveBody())
        return { status: res.status, body: res.body as unknown }
      })

      expect(denied.result).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expectMediumBindings(denied.statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      expect(slackAuthCalls).toBe(0)
      expect(slackUsersInfoCalls).toBe(0)
      const accountsAfterDenial = await pool.query(
        `SELECT id, user_id, communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accountsAfterDenial.rows).toHaveLength(1)
      expect(accountsAfterDenial.rows[0]).toMatchObject({
        user_id: user.id,
        communication_channel_ref: REF_S,
        projected: false,
      })

      setSlackChannel({ hostRef: HOST, accessUsers: [user.id] })
      const accepted = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(slackResolveBody())
        return { status: res.status, body: res.body as unknown }
      })

      expect(accepted.result).toEqual({ status: 200, body: { userId: user.id } })
      expectMediumBindings(accepted.statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      expect(slackAuthCalls).toBe(0)
      expect(slackUsersInfoCalls).toBe(0)
      const accountsAfterAcceptance = await pool.query(
        `SELECT id, user_id, communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accountsAfterAcceptance.rows).toHaveLength(1)
      expect(accountsAfterAcceptance.rows[0]).toMatchObject({
        id: accountsAfterDenial.rows[0]!.id,
        user_id: user.id,
        communication_channel_ref: REF_S,
        projected: false,
      })
    })

    it('refuses a linked Slack identity on a channel of another Host and resolves the same person on a channel of the named Host', async () => {
      const user = await insertUser('other-host-identity')
      await grantHost(user.id)
      await seedIdentity('slack', user.id)
      setSlackChannel({ hostRef: OTHER_HOST, accessUsers: [user.id] })

      const denied = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(slackResolveBody())
        return { status: res.status, body: res.body as unknown }
      })

      expect(denied.result).toEqual({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expectMediumBindings(denied.statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      expect(slackAuthCalls).toBe(0)
      expect(slackUsersInfoCalls).toBe(0)
      const accountsAfterDenial = await pool.query(
        `SELECT 1 FROM workflow_approval_medium_accounts`
      )
      expect(accountsAfterDenial.rowCount).toBe(0)

      setSlackChannel({ hostRef: HOST, accessUsers: [user.id] })
      const accepted = await captureStatements(async () => {
        const res = await request(app)
          .post('/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${resolveToken()}`)
          .send(slackResolveBody())
        return { status: res.status, body: res.body as unknown }
      })

      expect(accepted.result).toEqual({ status: 200, body: { userId: user.id } })
      expectMediumBindings(accepted.statements, 'slack')
      expectSecretReadsOnlyFor('slack')
      expect(secretReads).toEqual([])
      expect(slackAuthCalls).toBe(0)
      expect(slackUsersInfoCalls).toBe(0)
      const accountsAfterAcceptance = await pool.query(
        `SELECT user_id, medium, communication_channel_ref, projected
           FROM workflow_approval_medium_accounts`
      )
      expect(accountsAfterAcceptance.rows).toEqual([
        {
          user_id: user.id,
          medium: 'slack',
          communication_channel_ref: REF_S,
          projected: true,
        },
      ])
    })
  })

  describe('guard', () => {
    const teamsConfirmIdentity = () => ({
      medium: 'teams',
      providerUserId: TEAMS_SENDER,
      providerWorkspaceId: TENANT,
      providerDirectoryUserId: OBJECT_ID,
      providerChannelId: TEAMS_CONV,
      communicationChannelRef: REF_T,
    })
    const slackConfirmIdentity = () => ({
      medium: 'slack',
      providerUserId: SLACK_SENDER,
      providerWorkspaceId: WORKSPACE,
      providerChannelId: SLACK_CONV,
      communicationChannelRef: REF_S,
    })

    it('refuses a null or other-medium adapter for the claim and runs statements with the matching adapter', async () => {
      const wrongCalls: Array<{
        medium: Medium
        adapter: typeof slackChannelMediumAdapter | typeof teamsChannelMediumAdapter | null
      }> = [
        { medium: 'teams', adapter: null },
        { medium: 'slack', adapter: null },
        { medium: 'teams', adapter: slackChannelMediumAdapter },
        { medium: 'slack', adapter: teamsChannelMediumAdapter },
      ]
      for (const wrong of wrongCalls) {
        const info = mediumInfo(wrong.medium)
        const { statements } = await captureStatements(async () => {
          await expect(
            claimNotificationDeliveries({
              medium: wrong.medium,
              adapter: wrong.adapter,
              providerChannelIds: [info.conversationId],
              providerWorkspaceId: info.workspace,
              communicationChannelRef: info.ref,
              hostRef: HOST,
            })
          ).rejects.toThrow(/^external_channel_medium_adapter_mismatch$/)
        })
        expect(statements).toEqual([])
      }
      for (const medium of ['teams', 'slack'] as const) {
        const info = mediumInfo(medium)
        const { result, statements } = await captureStatements(async () =>
          claimNotificationDeliveries({
            medium,
            adapter: medium === 'teams' ? teamsChannelMediumAdapter : slackChannelMediumAdapter,
            providerChannelIds: [],
            providerWorkspaceId: info.workspace,
            communicationChannelRef: info.ref,
            hostRef: HOST,
          })
        )
        expect(result).toEqual([])
        expectMediumBindings(statements, medium)
      }
    })

    it('refuses a null or other-medium adapter for the acknowledge and runs statements with the matching adapter', async () => {
      const acknowledgeParams = (
        medium: Medium,
        adapter: typeof slackChannelMediumAdapter | typeof teamsChannelMediumAdapter | null
      ) => {
        const info = mediumInfo(medium)
        return {
          id: randomUUID(),
          medium,
          providerUserId: info.accountId,
          providerChannelId: info.conversationId,
          providerWorkspaceId: info.workspace,
          hostRef: HOST,
          adapter,
          ownsCommunicationChannel: async () => true,
        }
      }
      const wrongCalls: Array<{
        medium: Medium
        adapter: typeof slackChannelMediumAdapter | typeof teamsChannelMediumAdapter | null
      }> = [
        { medium: 'teams', adapter: null },
        { medium: 'slack', adapter: null },
        { medium: 'teams', adapter: slackChannelMediumAdapter },
        { medium: 'slack', adapter: teamsChannelMediumAdapter },
      ]
      for (const wrong of wrongCalls) {
        const { statements } = await captureStatements(async () => {
          await expect(
            acknowledgeNotificationDelivery(acknowledgeParams(wrong.medium, wrong.adapter))
          ).rejects.toThrow(/^external_channel_medium_adapter_mismatch$/)
        })
        expect(statements).toEqual([])
      }
      for (const medium of ['teams', 'slack'] as const) {
        const { result, statements } = await captureStatements(async () =>
          acknowledgeNotificationDelivery(
            acknowledgeParams(
              medium,
              medium === 'teams' ? teamsChannelMediumAdapter : slackChannelMediumAdapter
            )
          )
        )
        expect(result).toBe(false)
        expectMediumBindings(statements, medium)
      }
    })

    it('refuses a null or other-medium adapter for the fail and runs statements with the matching adapter', async () => {
      const failParams = (
        medium: Medium,
        adapter: typeof slackChannelMediumAdapter | typeof teamsChannelMediumAdapter | null
      ) => {
        const info = mediumInfo(medium)
        return {
          id: randomUUID(),
          medium,
          providerUserId: info.accountId,
          providerChannelId: info.conversationId,
          providerWorkspaceId: info.workspace,
          hostRef: HOST,
          adapter,
          ownsCommunicationChannel: async () => true,
        }
      }
      const wrongCalls: Array<{
        medium: Medium
        adapter: typeof slackChannelMediumAdapter | typeof teamsChannelMediumAdapter | null
      }> = [
        { medium: 'teams', adapter: null },
        { medium: 'slack', adapter: null },
        { medium: 'teams', adapter: slackChannelMediumAdapter },
        { medium: 'slack', adapter: teamsChannelMediumAdapter },
      ]
      for (const wrong of wrongCalls) {
        const { statements } = await captureStatements(async () => {
          await expect(
            failNotificationDelivery(failParams(wrong.medium, wrong.adapter))
          ).rejects.toThrow(/^external_channel_medium_adapter_mismatch$/)
        })
        expect(statements).toEqual([])
      }
      for (const medium of ['teams', 'slack'] as const) {
        const { result, statements } = await captureStatements(async () =>
          failNotificationDelivery(
            failParams(
              medium,
              medium === 'teams' ? teamsChannelMediumAdapter : slackChannelMediumAdapter
            )
          )
        )
        expect(result).toBe(false)
        expectMediumBindings(statements, medium)
      }
    })

    it('refuses a null or other-medium adapter for the code confirm and runs statements with the matching adapter', async () => {
      const wrongCalls: Array<{
        identity: ReturnType<typeof teamsConfirmIdentity> | ReturnType<typeof slackConfirmIdentity>
        adapter: typeof slackChannelMediumAdapter | typeof teamsChannelMediumAdapter | null
      }> = [
        { identity: teamsConfirmIdentity(), adapter: null },
        { identity: slackConfirmIdentity(), adapter: null },
        { identity: teamsConfirmIdentity(), adapter: slackChannelMediumAdapter },
        { identity: slackConfirmIdentity(), adapter: teamsChannelMediumAdapter },
      ]
      for (const wrong of wrongCalls) {
        const { statements } = await captureStatements(async () => {
          await expect(
            confirmMediumLinkSessionFromReader({
              nonce: '123456',
              identity: wrong.identity,
              adapter: wrong.adapter,
            })
          ).rejects.toThrow(/^external_channel_medium_adapter_mismatch$/)
        })
        expect(statements).toEqual([])
      }
      for (const medium of ['teams', 'slack'] as const) {
        const identity = medium === 'teams' ? teamsConfirmIdentity() : slackConfirmIdentity()
        const { result, statements } = await captureStatements(async () =>
          confirmMediumLinkSessionFromReader({
            nonce: '123456',
            identity,
            adapter: medium === 'teams' ? teamsChannelMediumAdapter : slackChannelMediumAdapter,
          })
        )
        expect(result).toEqual({ ok: false, error: 'link_session_not_found' })
        expect(statements.length).toBeGreaterThan(0)
        expect(
          statements.some(
            statement =>
              statementSql(statement).includes('workflow_approval_medium_challenges') &&
              statement.values.includes(medium)
          )
        ).toBe(true)
      }
    })
  })
})
