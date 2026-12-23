import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { parseWorkflowApprovalDecisionCommand } from '../../channel-reader/src/workflowApprovalDecision.js'
import type { ReaderConfig } from '../../workflow-approval-request-reader/src/config.js'
import {
  normalizeTeamsDecision,
  normalizeTeamsMessage,
} from '../../workflow-approval-request-reader/src/decisionHandler.js'
import { submitMcpHostDecision } from '../../workflow-approval-request-reader/src/mcpHostClient.js'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { disableIdentityByIdForUser } from '../src/services/externalChannelIdentityRevocationService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { fixtureBotToken } from './helpers/fakeSlackChannelCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type TeamsBotConnectorFake,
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
  teamsReaderMessageIdentity,
  teamsResolveBody,
  teamsSyntheticActivity,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// An approval decision of a person linked by email, one day or more after the
// provider last confirmed the address. The routes, the services and PostgreSQL
// are real; Slack and Teams are replaced at `fetch`, the Kubernetes API at the
// gateway. One timeline records the provider calls and the SQL statements, so a
// test can compare their order.

type ProviderCall = {
  medium: Medium
  method: string
  url: string
  openTransactions: number
  startedAt: number
}

type TimelineEntry =
  | { kind: 'statement'; text: string; transaction: number | null }
  | { kind: 'call_started' | 'call_finished' | 'call_aborted'; call: ProviderCall; at: number }

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  timeline: [] as unknown[],
  transactions: 0,
  openTransactions: 0,
  /** Runs once, before the first statement that contains `text` is sent. */
  beforeStatement: null as { text: string; run: () => Promise<void> } | null,
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()

  /** The client or pool itself, with each `query` recorded in the timeline. */
  function recorded(resolveTarget: () => object, transaction: number | null) {
    return new Proxy(
      {},
      {
        get(_target, property) {
          const target = resolveTarget()
          const value = Reflect.get(target, property, target)
          if (typeof value !== 'function') return value
          if (property !== 'query') return value.bind(target)
          return async (statement: string | { text: string }, ...rest: unknown[]) => {
            const text = typeof statement === 'string' ? statement : statement.text
            testState.timeline.push({ kind: 'statement', text, transaction })
            const hook = testState.beforeStatement
            if (hook && text.includes(hook.text)) {
              testState.beforeStatement = null
              await hook.run()
            }
            return value.call(target, statement, ...rest)
          }
        },
      }
    )
  }

  const testPool = recorded(() => {
    const target = testState.databasePool
    if (!target || typeof target !== 'object') {
      throw new Error('realpg_test_database_pool_not_bound')
    }
    return target
  }, null)
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: async <T>(work: (db: DbClient) => Promise<T>) => {
      const transaction = ++testState.transactions
      testState.openTransactions += 1
      try {
        return await actual.withTransaction(
          db => work(recorded(() => db, transaction) as unknown as DbClient),
          testPool as unknown as Pool
        )
      } finally {
        testState.openTransactions -= 1
      }
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Medium = 'slack' | 'teams'

const SANDBOX_NS = 'sandbox-recipes'
const CALLER_NAME = 'decision-recheck-fixture'
const CALLER_REF = `${SANDBOX_NS}/${CALLER_NAME}`
const HOST = TEAMS_FIXTURE.hostRef
const SLACK_USER = 'U0DECIDER'
const SLACK_CONVERSATION = 'C0DECISIONS'
const MEMBER_EMAIL = 'decider@example.test'
const REF: Record<Medium, string> = { slack: TEAMS_FIXTURE.slackRef, teams: TEAMS_FIXTURE.teamsRef }
/** A second channel of the same Host. */
const OTHER_REF: Record<Medium, string> = {
  slack: `${TEAMS_FIXTURE.namespace}/slack-other-fixture`,
  teams: TEAMS_FIXTURE.otherTeamsRef,
}
const SECRET: Record<Medium, string> = {
  slack: TEAMS_FIXTURE.slackSecretName,
  teams: TEAMS_FIXTURE.teamsSecretName,
}
/** The call that reads the sender's address; the other call only authorizes it. */
const LOOKUP: Record<Medium, string> = { slack: 'users.info', teams: 'member' }
const BOTH_CALLS: Record<Medium, string[]> = {
  slack: ['auth.test', 'users.info'],
  teams: ['token', 'member'],
}
// Another region than the one of the message that created the link, so that a
// lookup with this address can only have taken it from the decision.
const DECISION_SERVICE_URL = TEAMS_FIXTURE.serviceUrl.replace('/amer/', '/emea/')
const REFUSED = { status: 403, body: { error: 'medium_identity_not_verified' } }
const DECIDED = { status: 200, body: { success: true, duplicate: false } }
/** The first statement of the transaction that decides. */
const DECISION_STATEMENT = 'INSERT INTO workflow_approval_provider_events'

const READER_CONFIG: ReaderConfig = {
  port: 0,
  mcpHostBaseUrl: 'http://mcp-host.fixture.invalid',
  mcpHostRef: CALLER_REF,
  mcpHostTargets: [{ hostRef: CALLER_REF, baseUrl: 'http://mcp-host.fixture.invalid' }],
  enabledMedia: new Set(['teams']),
  mcpHostTimeoutMs: 5000,
  mcpHostMessageTimeoutMs: 5000,
  rateLimitWindowMs: 60_000,
  rateLimitMaxRequests: 100,
  controlApiBaseUrl: '',
  controlApiToken: '',
  controlApiTimeoutMs: 4000,
  channelReaderUrlTemplate: '',
  channelReaderHandoffToken: '',
  channelReaderHandoffTimeoutMs: 1000,
}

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

function jsonAnswer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function timeline(): TimelineEntry[] {
  return testState.timeline as TimelineEntry[]
}

describeRealPostgres('recheck of an email link on a decision (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let teamsFake: TeamsBotConnectorFake
  let app: express.Express
  /** What Slack answers; `usersInfoStatus` other than 200 is a failed call. */
  let slack: {
    teamId: string
    scopes: string
    usersInfoStatus: number
    user: { email: string; teamId: string; flags: Record<string, boolean> }
  }
  let providerDelayMs: number

  /** A provider that takes `providerDelayMs`, and stops when the caller aborts, as `fetch` does. */
  function providerDelay(signal: AbortSignal | null | undefined): Promise<void> {
    if (providerDelayMs === 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, providerDelayMs)
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(signal.reason)
        },
        { once: true }
      )
    })
  }

  function slackAnswer(method: string, user: string | null): Response {
    if (method === 'auth.test') {
      return jsonAnswer(
        200,
        { ok: true, user_id: 'U0BOT', team_id: slack.teamId },
        { 'x-oauth-scopes': slack.scopes }
      )
    }
    if (method !== 'users.info' || user !== SLACK_USER) {
      throw new Error(`unexpected Slack call ${method}`)
    }
    if (slack.usersInfoStatus !== 200) return jsonAnswer(slack.usersInfoStatus, { ok: false })
    return jsonAnswer(200, {
      ok: true,
      user: {
        id: user,
        team_id: slack.user.teamId,
        ...slack.user.flags,
        profile: slack.user.email ? { email: slack.user.email } : {},
      },
    })
  }

  function stubProviders(): void {
    teamsFake = createTeamsBotConnectorFake()
    teamsMemberAnswers({})
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const parsed = new URL(url)
      const medium: Medium = url.startsWith(`${slackRoot}/`) ? 'slack' : 'teams'
      const method =
        medium === 'slack'
          ? (parsed.pathname.split('/').pop() ?? '')
          : parsed.pathname.includes('/members/')
            ? 'member'
            : 'token'
      const call: ProviderCall = {
        medium,
        method,
        url,
        openTransactions: testState.openTransactions,
        startedAt: performance.now(),
      }
      const record = (kind: 'call_started' | 'call_finished' | 'call_aborted') =>
        testState.timeline.push({ kind, call, at: performance.now() })
      record('call_started')
      try {
        await providerDelay(init?.signal)
      } catch (err) {
        record('call_aborted')
        throw err
      }
      const answer =
        medium === 'slack'
          ? slackAnswer(method, parsed.searchParams.get('user'))
          : await teamsFake.fetchMock(input, init)
      record('call_finished')
      return answer
    })
  }

  function teamsMemberAnswers(fields: Record<string, string>): void {
    teamsFake.setMemberAnswer({
      kind: 'json',
      status: 200,
      body: {
        aadObjectId: TEAMS_FIXTURE.objectUserId,
        tenantId: TEAMS_FIXTURE.tenantId,
        userPrincipalName: MEMBER_EMAIL,
        email: MEMBER_EMAIL,
        userRole: 'user',
        ...fields,
      },
    })
  }

  function providerAnswersEmail(medium: Medium, email: string): void {
    if (medium === 'slack') slack.user.email = email
    else teamsMemberAnswers({ email })
  }

  /** A new bot token: `auth.test` answers are cached per token for a short time. */
  function rotateSlackToken(): void {
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      SECRET.slack,
      slackFixtureSecretData(fixtureBotToken('decision'))
    )
  }

  async function postAsHost(path: string, body: Record<string, unknown>) {
    const { token } = issueMcpHostControlJwt(SANDBOX_NS, CALLER_NAME, [CALLER_REF, HOST], {
      scopes: ['workflow:approval:resolve', 'workflow:approval:decide'],
    })
    const response = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  function sendMessage(medium: Medium) {
    if (medium === 'teams') {
      return postAsHost(
        '/workflow-approval-mediums/resolve',
        teamsResolveBody({ identity: teamsReaderMessageIdentity() })
      )
    }
    return postAsHost('/workflow-approval-mediums/resolve', {
      providerIdentity: {
        medium,
        providerUserId: SLACK_USER,
        providerWorkspaceId: TEAMS_FIXTURE.slackWorkspaceId,
        providerChannelId: SLACK_CONVERSATION,
        providerChannelType: 'channel',
        providerTarget: directTarget(medium),
      },
    })
  }

  function directTarget(medium: Medium, ref = REF[medium]): Record<string, string> {
    const [communicationChannelNamespace, communicationChannelName] = ref.split('/')
    return { hostRef: HOST, communicationChannelNamespace, communicationChannelName }
  }

  function aliasTarget(medium: Medium, ref = REF[medium]): Record<string, string> {
    return { communicationChannelAlias: aliasFor(ref) }
  }

  /** A member who may decide, with access to the channel of the medium. */
  async function insertMember(medium: Medium): Promise<string> {
    const userId = randomUUID()
    await pool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'decider')`, [
      userId,
      MEMBER_EMAIL,
    ])
    await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      HOST,
    ])
    await pool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, 'recipe')`,
      [userId, SANDBOX_NS]
    )
    gatewayFake.setChannel(
      medium === 'slack'
        ? slackFixtureChannel({ accessUsers: [userId] })
        : teamsFixtureChannel({ accessUsers: [userId] })
    )
    return userId
  }

  /**
   * A member linked by the first message, last checked `checkedHoursAgo` hours
   * ago. The timeline starts empty after it.
   */
  async function linkedMember(medium: Medium, checkedHoursAgo = 25) {
    const userId = await insertMember(medium)
    expect(await sendMessage(medium)).toEqual({ status: 200, body: { userId } })
    const { rows } = await pool.query<{ id: string }>(
      `UPDATE external_channel_identities
          SET email_checked_at = email_checked_at - make_interval(hours => $2)
        WHERE user_id = $1 AND origin = 'email' AND email_checked_at IS NOT NULL
        RETURNING id`,
      [userId, checkedHoursAgo]
    )
    expect(rows).toHaveLength(1)
    expect(await accountRows(userId)).toEqual({ active: 1, disabled: 0 })
    testState.timeline.length = 0
    return { userId, identityId: rows[0]!.id }
  }

  /** Gives the member access to the second channel and an active account row in it. */
  async function joinOtherChannel(medium: Medium, userId: string): Promise<void> {
    const options = { name: OTHER_REF[medium].split('/')[1]!, accessUsers: [userId] }
    gatewayFake.setChannel(
      medium === 'slack' ? slackFixtureChannel(options) : teamsFixtureChannel(options)
    )
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at)
       SELECT user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
              $2, now()
         FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [userId, OTHER_REF[medium]]
    )
    expect(await accountRows(userId)).toEqual({ active: 2, disabled: 0 })
  }

  async function deleteAccountRows(userId: string): Promise<void> {
    const deleted = await pool.query(
      `DELETE FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [userId]
    )
    expect(deleted.rowCount).toBe(1)
  }

  async function createApproval(userId: string, medium: Medium, ref: string | null = REF[medium]) {
    const binding = {
      medium,
      providerWorkspaceId:
        medium === 'slack' ? TEAMS_FIXTURE.slackWorkspaceId : TEAMS_FIXTURE.tenantId,
      providerChannelId: medium === 'slack' ? SLACK_CONVERSATION : TEAMS_FIXTURE.conversationId,
      ...(ref ? { communicationChannelRef: ref } : {}),
    }
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4)
       RETURNING id`,
      [
        SANDBOX_NS,
        userId,
        JSON.stringify({ metadata: { workflowTrigger: { providerBinding: binding } } }),
        `idem-${suffix()}`,
      ]
    )
    const approvalRequestId = result.rows[0]!.id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [approvalRequestId, SANDBOX_NS, CALLER_REF]
    )
    return approvalRequestId
  }

  function slackDecisionIdentity(
    providerTarget: Record<string, string> | null
  ): Record<string, unknown> {
    return {
      medium: 'slack',
      providerUserId: SLACK_USER,
      providerWorkspaceId: TEAMS_FIXTURE.slackWorkspaceId,
      providerChannelId: SLACK_CONVERSATION,
      providerEventId: `slack:${TEAMS_FIXTURE.slackWorkspaceId}:${SLACK_CONVERSATION}:evt-${suffix()}`,
      ...(providerTarget ? { providerTarget } : {}),
    }
  }

  /**
   * The identity object the approval reader posts for a click on a Teams card:
   * a synthetic activity through the reader's own parser and Host client. The
   * Host forwards the object as it received it.
   */
  async function teamsButtonIdentity(
    approvalRequestId: string,
    options: { directoryUserId?: null } = {}
  ): Promise<Record<string, unknown>> {
    const command = normalizeTeamsDecision(
      teamsSyntheticActivity({
        ...options,
        activityId: `activity-${suffix()}`,
        serviceUrl: DECISION_SERVICE_URL,
        text: 'Approve',
        action: `approve:${approvalRequestId}:${CALLER_REF}:${aliasFor(REF.teams)}`,
      })
    )
    if (!command) throw new Error('the reader built no Teams decision')
    const providerFetch = globalThis.fetch
    const posted: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      posted.push(String(init?.body))
      return jsonAnswer(200, { success: true })
    })
    try {
      expect(await submitMcpHostDecision(READER_CONFIG, command)).toMatchObject({ ok: true })
    } finally {
      vi.stubGlobal('fetch', providerFetch)
    }
    expect(posted).toHaveLength(1)
    const body = JSON.parse(posted[0]!) as { providerIdentity: Record<string, unknown> }
    expect(body.providerIdentity).toMatchObject({
      serviceUrl: DECISION_SERVICE_URL,
      providerTarget: aliasTarget('teams'),
    })
    return body.providerIdentity
  }

  /**
   * The identity object of a decision typed in Teams: the reader's message
   * hand-off, as the channel reader copies it, through its command parser.
   */
  function teamsTypedReplyIdentity(ref: string = REF.teams): Record<string, unknown> {
    const handoff = normalizeTeamsMessage(
      teamsSyntheticActivity({
        activityId: `activity-${suffix()}`,
        serviceUrl: DECISION_SERVICE_URL,
        text: '/approve recipe',
      })
    )
    if (!handoff) throw new Error('the reader built no Teams message')
    const command = parseWorkflowApprovalDecisionCommand({
      channelType: 'teams',
      channelId: handoff.providerConversationId,
      sender: handoff.providerUserId,
      content: '/approve recipe',
      timestamp: new Date(),
      messageId: handoff.providerMessageId,
      providerIdentity: {
        medium: 'teams',
        providerUserId: handoff.providerUserId,
        providerWorkspaceId: handoff.providerWorkspaceId,
        providerDirectoryUserId: handoff.providerDirectoryUserId,
        providerChannelId: handoff.providerChannelId,
        providerChannelType: handoff.providerChannelType ?? null,
        providerEventId: handoff.providerEventId,
        serviceUrl: handoff.serviceUrl,
        providerTarget: directTarget('teams', ref),
      },
    } as Parameters<typeof parseWorkflowApprovalDecisionCommand>[0])
    if (!command) throw new Error('the channel reader parsed no decision')
    expect(command.providerIdentity).toMatchObject({ serviceUrl: DECISION_SERVICE_URL })
    return command.providerIdentity as unknown as Record<string, unknown>
  }

  async function decide(approvalRequestId: string, providerIdentity: Record<string, unknown>) {
    const answer = await postAsHost(`/workflow-approvals/${approvalRequestId}/provider-decision`, {
      decision: 'approve',
      providerIdentity,
    })
    const event = await pool.query<{ result: string }>(
      `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [providerIdentity.providerEventId]
    )
    const approval = await pool.query<{ status: string }>(
      `SELECT status FROM workflow_approval_requests WHERE id = $1`,
      [approvalRequestId]
    )
    return { answer, event: event.rows[0]?.result, approval: approval.rows[0]?.status }
  }

  type Decision = Awaited<ReturnType<typeof decide>>

  function expectRefused(decision: Decision): void {
    expect(decision).toEqual({ answer: REFUSED, event: 'unverified_medium', approval: 'pending' })
  }

  function expectDecided(decision: Decision): void {
    expect(decision).toMatchObject({ answer: DECIDED, event: 'decided', approval: 'approved' })
  }

  async function linkState(identityId: string) {
    const { rows } = await pool.query(
      `SELECT disabled_reason AS reason,
              email_checked_at > now() - interval '5 minutes' AS stamped
         FROM external_channel_identities WHERE id = $1`,
      [identityId]
    )
    return rows[0] as { reason: string | null; stamped: boolean | null }
  }

  async function checkedAt(identityId: string): Promise<string> {
    const { rows } = await pool.query<{ at: string }>(
      `SELECT email_checked_at::text AS at FROM external_channel_identities WHERE id = $1`,
      [identityId]
    )
    return rows[0]!.at
  }

  async function accountRows(userId: string) {
    const { rows } = await pool.query(
      `SELECT count(*) FILTER (WHERE disabled_at IS NULL)::int AS active,
              count(*) FILTER (WHERE disabled_at IS NOT NULL)::int AS disabled
         FROM workflow_approval_medium_accounts WHERE user_id = $1`,
      [userId]
    )
    return rows[0] as { active: number; disabled: number }
  }

  async function endedEvents(identityId: string): Promise<number> {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM administrative_events
        WHERE action = 'external_channel_link_ended' AND target_ref = $1`,
      [`external_channel_identity:${identityId}`]
    )
    return rowCount ?? 0
  }

  async function pauseRows() {
    const { rows } = await pool.query(
      `SELECT communication_channel_ref AS ref, medium, cause
         FROM external_channel_lookup_pauses ORDER BY 1, 2`
    )
    return rows as Array<{ ref: string; medium: string; cause: string }>
  }

  function startedCalls(): ProviderCall[] {
    return timeline().flatMap(entry => (entry.kind === 'call_started' ? [entry.call] : []))
  }

  function startedMethods(): string[] {
    return startedCalls().map(call => call.method)
  }

  /** The index of the first statement of the transaction that reserves the decision's event. */
  function decisionTransactionStart(): number {
    const reserve = timeline().find(
      entry => entry.kind === 'statement' && entry.text.includes(DECISION_STATEMENT)
    )
    if (reserve?.kind !== 'statement' || reserve.transaction === null) {
      throw new Error('no decision transaction was recorded')
    }
    return timeline().findIndex(
      entry => entry.kind === 'statement' && entry.transaction === reserve.transaction
    )
  }

  /** Every provider call ended before the decision transaction, with no transaction open. */
  function expectCallsBeforeDecision(methods: string[]): void {
    expect(startedMethods()).toEqual(methods)
    expect(startedCalls().map(call => call.openTransactions)).toEqual(methods.map(() => 0))
    const start = decisionTransactionStart()
    const ended = timeline().flatMap((entry, index) =>
      entry.kind === 'call_finished' || entry.kind === 'call_aborted' ? [index] : []
    )
    expect(ended).toHaveLength(methods.length)
    for (const index of ended) expect(index).toBeLessThan(start)
  }

  function statements(part: 'before' | 'from', pattern: RegExp): number {
    const start = decisionTransactionStart()
    return timeline().filter(
      (entry, index) =>
        entry.kind === 'statement' &&
        pattern.test(entry.text) &&
        (part === 'before' ? index < start : index >= start)
    ).length
  }

  const IDENTITY_READ = /\bFROM external_channel_identities\b/
  const BINDING_READ = /providerBinding,communicationChannelRef/
  const ACCOUNT_ROW_READ = /\bFROM workflow_approval_medium_accounts\b/

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecidecisionrecheck_${randomBytes(6).toString('hex')}`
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

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, user_notification_preferences,
                user_agents, user_workflow_triggers, workflow_approval_provider_events,
                workflow_approval_trigger_intents, workflow_approval_requests, workflow_runs,
                rate_limit_buckets, users CASCADE`
    )
    slack = {
      teamId: TEAMS_FIXTURE.slackWorkspaceId,
      scopes: 'users:read,users:read.email',
      usersInfoStatus: 200,
      user: { email: MEMBER_EMAIL, teamId: TEAMS_FIXTURE.slackWorkspaceId, flags: {} },
    }
    providerDelayMs = 0
    testState.beforeStatement = null
    testState.timeline.length = 0
    stubProviders()
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setSecret(TEAMS_FIXTURE.namespace, SECRET.teams, teamsFixtureSecretData())
    rotateSlackToken()
    app = express()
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
      (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: String(err) })
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('provider decision rechecks before its transaction, button and typed reply', () => {
    const END_ANSWERS: Array<[string, () => void]> = [
      ['another address', () => providerAnswersEmail('slack', 'someone-else@example.test')],
      ['a guest account', () => (slack.user.flags = { is_restricted: true })],
    ]

    it.each(END_ANSWERS)(
      'a button click is refused when Slack reports %s',
      async (_who, answer) => {
        const { userId, identityId } = await linkedMember('slack')
        const approvalRequestId = await createApproval(userId, 'slack')
        answer()

        const decision = await decide(
          approvalRequestId,
          slackDecisionIdentity(aliasTarget('slack'))
        )

        expectCallsBeforeDecision(['users.info'])
        expectRefused(decision)
        expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
        expect(await accountRows(userId)).toEqual({ active: 0, disabled: 1 })
      }
    )

    it('a button click of a person with no account row in the channel is rechecked', async () => {
      const { userId, identityId } = await linkedMember('slack')
      await deleteAccountRows(userId)
      const approvalRequestId = await createApproval(userId, 'slack')
      providerAnswersEmail('slack', 'someone-else@example.test')

      const decision = await decide(approvalRequestId, slackDecisionIdentity(aliasTarget('slack')))

      expectCallsBeforeDecision(['users.info'])
      expectRefused(decision)
      expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
    })

    it.each(END_ANSWERS)('a typed reply is refused when Slack reports %s', async (_who, answer) => {
      const { userId, identityId } = await linkedMember('slack')
      const approvalRequestId = await createApproval(userId, 'slack')
      answer()

      const decision = await decide(approvalRequestId, slackDecisionIdentity(directTarget('slack')))

      expectCallsBeforeDecision(['users.info'])
      expectRefused(decision)
      expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
      expect(await accountRows(userId)).toEqual({ active: 0, disabled: 1 })
    })

    // The token is rotated in every case, so the first call is `auth.test`.
    const KEEP_ANSWERS: Array<{
      name: string
      answer: () => void
      calls: string[]
      stamped: boolean
      pause: string | null
    }> = [
      {
        name: "the member's own address",
        answer: () => providerAnswersEmail('slack', MEMBER_EMAIL.toUpperCase()),
        calls: ['auth.test', 'users.info'],
        stamped: true,
        pause: null,
      },
      {
        name: 'a sender of another workspace',
        answer: () => (slack.user.teamId = 'T0ELSEWHERE'),
        calls: ['auth.test', 'users.info'],
        stamped: true,
        pause: null,
      },
      {
        name: 'no address',
        answer: () => providerAnswersEmail('slack', ''),
        calls: ['auth.test', 'users.info'],
        stamped: true,
        pause: null,
      },
      {
        name: 'a bot of another workspace',
        answer: () => (slack.teamId = 'T0ELSEWHERE'),
        calls: ['auth.test'],
        stamped: false,
        pause: null,
      },
      {
        name: 'a failure',
        answer: () => (slack.usersInfoStatus = 500),
        calls: ['auth.test', 'users.info'],
        stamped: false,
        pause: 'failed',
      },
      {
        name: 'a token without the email scope',
        answer: () => (slack.scopes = 'users:read'),
        calls: ['auth.test'],
        stamped: false,
        pause: 'permission_missing',
      },
    ]

    describe.each([
      ['button click', aliasTarget],
      ['typed reply', directTarget],
    ])('%s', (_kind, target) => {
      it.each(KEEP_ANSWERS)('is decided when Slack reports $name', async kept => {
        const { userId, identityId } = await linkedMember('slack')
        const approvalRequestId = await createApproval(userId, 'slack')
        rotateSlackToken()
        kept.answer()

        const decision = await decide(approvalRequestId, slackDecisionIdentity(target('slack')))

        expectCallsBeforeDecision(kept.calls)
        expectDecided(decision)
        expect(await linkState(identityId)).toEqual({ reason: null, stamped: kept.stamped })
        expect(await accountRows(userId)).toEqual({ active: 1, disabled: 0 })
        expect(await pauseRows()).toEqual(
          kept.pause ? [{ ref: REF.slack, medium: 'slack', cause: kept.pause }] : []
        )
      })
    })

    // With no channel in the request, only the person's account rows name it.
    describe('a due email link is checked when the request names no channel', () => {
      it('and the click is decided when Slack answers the same address', async () => {
        const { userId, identityId } = await linkedMember('slack')
        const approvalRequestId = await createApproval(userId, 'slack', null)

        const decision = await decide(
          approvalRequestId,
          slackDecisionIdentity(aliasTarget('slack'))
        )

        expectCallsBeforeDecision(['users.info'])
        expectDecided(decision)
        expect(await linkState(identityId)).toEqual({ reason: null, stamped: true })
        expect(await accountRows(userId)).toEqual({ active: 1, disabled: 0 })
        expect(await endedEvents(identityId)).toBe(0)
      })

      it('and the click is refused when Slack answers another address', async () => {
        const { userId, identityId } = await linkedMember('slack')
        const approvalRequestId = await createApproval(userId, 'slack', null)
        providerAnswersEmail('slack', 'someone-else@example.test')

        const decision = await decide(
          approvalRequestId,
          slackDecisionIdentity(aliasTarget('slack'))
        )

        expectCallsBeforeDecision(['users.info'])
        expectRefused(decision)
        expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
        expect(await accountRows(userId)).toEqual({ active: 0, disabled: 1 })
        expect(await endedEvents(identityId)).toBe(1)
      })
    })

    it.each([
      ['an alias that names no channel', aliasTarget('slack')],
      ['no channel at all', null],
    ])('%s is refused with no lookup', async (_what, target) => {
      const { userId, identityId } = await linkedMember('slack')
      await deleteAccountRows(userId)

      const unresolved = await decide(
        await createApproval(userId, 'slack', null),
        slackDecisionIdentity(target)
      )

      expect(startedMethods()).toEqual([])
      expectRefused(unresolved)
      expect(await linkState(identityId)).toEqual({ reason: null, stamped: false })

      // Control: the same click on a request whose binding names the channel.
      testState.timeline.length = 0
      const resolved = await decide(
        await createApproval(userId, 'slack'),
        slackDecisionIdentity(aliasTarget('slack'))
      )
      expectCallsBeforeDecision(['users.info'])
      expectDecided(resolved)
    })

    it('a retry of a decided click answers the duplicate, also when it ends the link', async () => {
      const { userId, identityId } = await linkedMember('slack', 1)
      const approvalRequestId = await createApproval(userId, 'slack')
      const identity = slackDecisionIdentity(aliasTarget('slack'))
      expectDecided(await decide(approvalRequestId, identity))
      expect(startedMethods()).toEqual([])

      await pool.query(
        `UPDATE external_channel_identities
            SET email_checked_at = email_checked_at - interval '1 day' WHERE id = $1`,
        [identityId]
      )
      providerAnswersEmail('slack', 'someone-else@example.test')
      testState.timeline.length = 0
      const retry = await decide(approvalRequestId, identity)

      expectCallsBeforeDecision(['users.info'])
      expect(retry).toEqual({
        answer: { status: 200, body: { success: true, duplicate: true } },
        event: 'decided',
        approval: 'approved',
      })
      expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
    })

    it('a Teams decision makes no Slack call', async () => {
      const { userId } = await linkedMember('teams')
      const approvalRequestId = await createApproval(userId, 'teams')

      const decision = await decide(approvalRequestId, await teamsButtonIdentity(approvalRequestId))

      expect(startedCalls().filter(call => call.medium === 'slack')).toEqual([])
      expectCallsBeforeDecision(BOTH_CALLS.teams)
      expectDecided(decision)
    })

    it('a Telegram decision is decided with no lookup', async () => {
      const userId = await insertMember('slack')
      const chatId = '424242'
      const ref = `${TEAMS_FIXTURE.namespace}/telegram-fixture`
      gatewayFake.setChannelAt(TEAMS_FIXTURE.namespace, 'telegram-fixture', {
        metadata: { namespace: TEAMS_FIXTURE.namespace, name: 'telegram-fixture' },
        spec: {
          hostRef: HOST,
          telegram: [{ channelId: chatId, chatType: 'private', confirmedByUserId: userId }],
        },
      } as never)
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_channel_id, communication_channel_ref,
            verified_at)
         VALUES ($1, 'telegram', $2, $2, $3, now())`,
        [userId, chatId, ref]
      )
      const approvalRequestId = await createApproval(userId, 'slack')

      const decision = await decide(approvalRequestId, {
        medium: 'telegram',
        providerUserId: chatId,
        providerChannelId: chatId,
        providerChannelType: 'private',
        providerEventId: `telegram:${chatId}:${suffix()}`,
        providerTarget: { communicationChannelAlias: aliasFor(ref) },
      })

      expect(startedMethods()).toEqual([])
      expect(statements('before', IDENTITY_READ)).toBe(0)
      expectDecided(decision)
    })

    describe.each([
      ['a code link', 'code'],
      ['an email link checked an hour ago', 'email'],
    ] as const)('%s', (_link, origin) => {
      it.each([
        ['the binding of the request', REF.slack],
        ['the account rows of the person', null],
      ])('costs one identity read when the channel comes from %s', async (_source, bindingRef) => {
        const { userId, identityId } = await linkedMember('slack', 1)
        if (origin === 'code') {
          await pool.query(
            `UPDATE external_channel_identities SET origin = 'code', email_checked_at = NULL
              WHERE id = $1`,
            [identityId]
          )
        }
        const approvalRequestId = await createApproval(userId, 'slack', bindingRef)

        const decision = await decide(
          approvalRequestId,
          slackDecisionIdentity(aliasTarget('slack'))
        )

        expect(statements('before', IDENTITY_READ)).toBe(1)
        expect(statements('before', BINDING_READ)).toBe(0)
        expect(statements('before', ACCOUNT_ROW_READ)).toBe(0)
        expect(startedMethods()).toEqual([])
        // The patterns above match the reads of the decision transaction.
        expect(statements('from', BINDING_READ)).toBeGreaterThan(0)
        expect(statements('from', bindingRef ? IDENTITY_READ : ACCOUNT_ROW_READ)).toBeGreaterThan(0)
        expectDecided(decision)
      })
    })
  })

  // The person is linked, has an account row in both channels, and the Host owns both.
  it.each([
    {
      what: 'a Slack click with the alias of another channel than the bound one',
      medium: 'slack' as const,
      boundRef: REF.slack,
      target: () => aliasTarget('slack', OTHER_REF.slack),
    },
    {
      what: 'a Teams click with the alias of another channel than the bound one',
      medium: 'teams' as const,
      boundRef: REF.teams,
      target: () => aliasTarget('teams', OTHER_REF.teams),
    },
    {
      what: 'a Teams reply typed in another channel than the bound one',
      medium: 'teams' as const,
      boundRef: REF.teams,
      typedIn: OTHER_REF.teams,
      target: () => directTarget('teams', OTHER_REF.teams),
    },
    {
      what: 'a Teams click on a request that names no channel',
      medium: 'teams' as const,
      boundRef: null,
      target: () => aliasTarget('teams'),
    },
    {
      what: 'a Teams reply typed for a request that names no channel',
      medium: 'teams' as const,
      boundRef: null,
      typedIn: REF.teams,
      target: () => directTarget('teams'),
    },
  ])('$what is refused with no lookup', async ({ medium, boundRef, typedIn, target }) => {
    const { userId, identityId } = await linkedMember(medium)
    await joinOtherChannel(medium, userId)
    providerAnswersEmail(medium, 'someone-else@example.test')
    const lastCheck = await checkedAt(identityId)
    const clickOf = async (approvalRequestId: string, providerTarget: Record<string, string>) =>
      medium === 'slack'
        ? slackDecisionIdentity(providerTarget)
        : { ...(await teamsButtonIdentity(approvalRequestId)), providerTarget }
    const approvalRequestId = await createApproval(userId, medium, boundRef)
    const identity = typedIn
      ? teamsTypedReplyIdentity(typedIn)
      : await clickOf(approvalRequestId, target())
    expect(identity.providerTarget).toMatchObject(target())
    gatewayFake.resetCounts()

    const refused = await decide(approvalRequestId, identity)

    expectRefused(refused)
    expect(startedMethods()).toEqual([])
    expect(gatewayFake.getSecretCalls).toEqual([])
    expect(await linkState(identityId)).toEqual({ reason: null, stamped: false })
    expect(await checkedAt(identityId)).toBe(lastCheck)
    expect(await accountRows(userId)).toEqual({ active: 2, disabled: 0 })
    expect(await pauseRows()).toEqual([])
    expect(await endedEvents(identityId)).toBe(0)

    // Control: the same link is due, and a click that names the bound channel ends it.
    testState.timeline.length = 0
    const boundRequestId = boundRef ? approvalRequestId : await createApproval(userId, medium)
    const ending = await decide(boundRequestId, await clickOf(boundRequestId, aliasTarget(medium)))

    expectCallsBeforeDecision(medium === 'slack' ? ['users.info'] : BOTH_CALLS.teams)
    expect(gatewayFake.getSecretCalls).toEqual([
      { name: SECRET[medium], namespace: TEAMS_FIXTURE.namespace },
    ])
    expectRefused(ending)
    expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
    expect(await endedEvents(identityId)).toBe(1)
  })

  it('a Teams decision that names the bound channel and the ref of another is checked on the bound one', async () => {
    const { userId, identityId } = await linkedMember('teams')
    await joinOtherChannel('teams', userId)
    const approvalRequestId = await createApproval(userId, 'teams')
    const providerTarget = { ...directTarget('teams', OTHER_REF.teams), ...aliasTarget('teams') }
    const identity = { ...(await teamsButtonIdentity(approvalRequestId)), providerTarget }
    gatewayFake.resetCounts()

    const decision = await decide(approvalRequestId, identity)

    expectCallsBeforeDecision(BOTH_CALLS.teams)
    const channelName = (ref: string) => ref.split('/')[1]!
    expect(gatewayFake.resourceReads(channelName(REF.teams))).toBeGreaterThan(0)
    expect(gatewayFake.resourceReads(channelName(OTHER_REF.teams))).toBe(0)
    expectDecided(decision)
    expect(await linkState(identityId)).toEqual({ reason: null, stamped: true })
  })

  it('an identity ended between the recheck and the match is refused', async () => {
    const { userId, identityId } = await linkedMember('slack')
    await deleteAccountRows(userId)
    const approvalRequestId = await createApproval(userId, 'slack')
    const atUnlink: unknown[] = []
    testState.beforeStatement = {
      text: DECISION_STATEMENT,
      run: async () => {
        atUnlink.push(await linkState(identityId))
        atUnlink.push(
          await disableIdentityByIdForUser({ userId, identityId, reason: 'user_unlink' })
        )
      },
    }

    const decision = await decide(approvalRequestId, slackDecisionIdentity(aliasTarget('slack')))

    expect(startedMethods()).toEqual(['users.info'])
    // The recheck kept and stamped the link; then the person ended it.
    expect(atUnlink).toEqual([{ reason: null, stamped: true }, true])
    expectRefused(decision)
    expect(await linkState(identityId)).toMatchObject({ reason: 'user_unlink' })
  })

  describe('a Teams decision rechecks with the address it carries', () => {
    function expectLookupAtDecisionAddress(): void {
      const lookups = startedCalls().filter(call => call.method === LOOKUP.teams)
      expect(lookups).toHaveLength(1)
      expect(lookups[0]!.url.startsWith(DECISION_SERVICE_URL)).toBe(true)
    }

    it.each([
      ['with an account row in the conversation', true],
      ['with no account row, on the channel of the binding', false],
    ])('a button click ends the link, %s', async (_rows, withAccountRow) => {
      const { userId, identityId } = await linkedMember('teams')
      if (!withAccountRow) await deleteAccountRows(userId)
      const approvalRequestId = await createApproval(userId, 'teams')
      providerAnswersEmail('teams', 'someone-else@example.test')
      gatewayFake.resetCounts()

      const decision = await decide(approvalRequestId, await teamsButtonIdentity(approvalRequestId))

      expectCallsBeforeDecision(BOTH_CALLS.teams)
      expectLookupAtDecisionAddress()
      expect(gatewayFake.getSecretCalls).toEqual([
        { name: SECRET.teams, namespace: TEAMS_FIXTURE.namespace },
      ])
      expectRefused(decision)
      expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
      expect(await accountRows(userId)).toEqual({ active: 0, disabled: withAccountRow ? 1 : 0 })
    })

    it('a typed reply through the channel reader ends the link', async () => {
      const { userId, identityId } = await linkedMember('teams')
      const approvalRequestId = await createApproval(userId, 'teams')
      teamsMemberAnswers({ userRole: 'guest' })

      const decision = await decide(approvalRequestId, teamsTypedReplyIdentity())

      expectCallsBeforeDecision(BOTH_CALLS.teams)
      expectLookupAtDecisionAddress()
      expectRefused(decision)
      expect(await linkState(identityId)).toMatchObject({ reason: 'email_revalidation' })
      expect(await accountRows(userId)).toEqual({ active: 0, disabled: 1 })
    })

    it('a decision without an address keeps the link unstamped and is decided', async () => {
      const { userId, identityId } = await linkedMember('teams')
      const approvalRequestId = await createApproval(userId, 'teams')
      providerAnswersEmail('teams', 'someone-else@example.test')
      const { serviceUrl, ...identity } = await teamsButtonIdentity(approvalRequestId)
      expect(serviceUrl).toBe(DECISION_SERVICE_URL)

      const decision = await decide(approvalRequestId, identity)

      expect(statements('before', IDENTITY_READ)).toBe(1)
      expect(startedMethods()).toEqual([])
      expectDecided(decision)
      expect(await linkState(identityId)).toEqual({ reason: null, stamped: false })
      expect(await pauseRows()).toEqual([])
    })

    it('a decision without an object id is refused with no lookup', async () => {
      const { userId, identityId } = await linkedMember('teams')
      const approvalRequestId = await createApproval(userId, 'teams')
      const identity = await teamsButtonIdentity(approvalRequestId, { directoryUserId: null })
      expect(identity).not.toHaveProperty('providerDirectoryUserId')

      const decision = await decide(approvalRequestId, identity)

      expect(startedMethods()).toEqual([])
      expectRefused(decision)
      expect(await linkState(identityId)).toEqual({ reason: null, stamped: false })
    })
  })

  describe('a recheck ends its provider calls within 3000 ms', () => {
    const DELAY_MS = 2000
    const TEST_TIMEOUT_MS = 20_000

    function entryAt(kind: 'call_finished' | 'call_aborted', method: string): number {
      const entry = timeline().find(
        candidate => candidate.kind === kind && candidate.call.method === method
      )
      if (!entry || entry.kind === 'statement') throw new Error(`no ${kind} of ${method}`)
      return entry.at
    }

    describe.each(['slack', 'teams'] as const)('%s', medium => {
      const [first, second] = BOTH_CALLS[medium] as [string, string]

      it.each(['message', 'decision'] as const)(
        'a %s keeps the link, unstamped, and pauses the channel',
        async kind => {
          const { userId, identityId } = await linkedMember(medium)
          const approvalRequestId = await createApproval(userId, medium)
          const identity =
            medium === 'slack'
              ? slackDecisionIdentity(aliasTarget('slack'))
              : await teamsButtonIdentity(approvalRequestId)
          // An end answer: the link stays only because the second call was cut.
          providerAnswersEmail(medium, 'someone-else@example.test')
          if (medium === 'slack') rotateSlackToken()
          providerDelayMs = DELAY_MS

          const decision =
            kind === 'decision' ? await decide(approvalRequestId, identity) : undefined
          const message = kind === 'message' ? await sendMessage(medium) : undefined

          expect(startedMethods()).toEqual([first, second])
          const startedAt = startedCalls()[0]!.startedAt
          expect(entryAt('call_finished', first) - startedAt).toBeGreaterThan(DELAY_MS - 100)
          expect(entryAt('call_aborted', second) - startedAt).toBeLessThan(3500)
          if (decision) {
            expectCallsBeforeDecision([first, second])
            expectDecided(decision)
          } else {
            expect(message).toEqual({ status: 200, body: { userId } })
          }
          expect(await linkState(identityId)).toEqual({ reason: null, stamped: false })
          expect(await pauseRows()).toEqual([{ ref: REF[medium], medium, cause: 'failed' }])
        },
        TEST_TIMEOUT_MS
      )

      it(
        'the lookup of an unlinked sender is not cut',
        async () => {
          const userId = await insertMember(medium)
          providerDelayMs = DELAY_MS

          expect(await sendMessage(medium)).toEqual({ status: 200, body: { userId } })

          expect(startedMethods()).toEqual([first, second])
          const startedAt = startedCalls()[0]!.startedAt
          expect(entryAt('call_finished', second) - startedAt).toBeGreaterThan(3500)
          expect(await pauseRows()).toEqual([])
        },
        TEST_TIMEOUT_MS
      )
    })
  })
})
