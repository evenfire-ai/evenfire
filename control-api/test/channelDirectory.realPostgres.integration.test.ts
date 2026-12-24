import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import {
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
} from '../src/services/communicationChannelAccess.js'
import type { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from './helpers/fakeSlackWebApi.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The channel directory route (POST /workflow-approval-mediums/channel-directory)
// on real PostgreSQL. Every statement the route sends through the shared pool is
// logged, so a test can say which reads ran and that nothing was written. The
// answers recorded here are the shared fixture
// tests/contracts/channel-directory-responses.json; the last test compares it
// with the answers of this run.

const state = vi.hoisted(() => ({
  pool: null as unknown,
  statements: [] as string[],
  beforeStatement: null as ((sql: string) => Promise<void>) | null,
  limiterDown: false,
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const bound = (): Pool => {
    if (!state.pool) throw new Error('realpg_test_database_pool_not_bound')
    return state.pool as Pool
  }
  const loggedPool = {
    async query(text: string, values?: unknown[]) {
      state.statements.push(text)
      await state.beforeStatement?.(text)
      return bound().query(text, values)
    },
    connect() {
      state.statements.push('CONNECT')
      return bound().connect()
    },
  }
  return {
    ...actual,
    pool: loggedPool,
    corePool: loggedPool,
    rateLimitPool: {
      async query(text: string, values?: unknown[]) {
        if (state.limiterDown) throw new Error('limiter store unavailable')
        return bound().query(text, values)
      },
    },
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) => {
      state.statements.push('BEGIN')
      return actual.withTransaction(work, bound())
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const FIXTURE_FILE = fileURLToPath(
  new URL('../../tests/contracts/channel-directory-responses.json', import.meta.url)
)
const SYNTHETIC_CURSOR = 'synthetic-opaque-cursor'
const SYNTHETIC_RETRY_AFTER_SECONDS = 30
const FIXTURE_DESCRIPTION =
  'Answers of the control-api channel directory route ' +
  '(POST /workflow-approval-mediums/channel-directory) for one request each, recorded from the ' +
  'live route by control-api/test/channelDirectory.realPostgres.integration.test.ts, which fails ' +
  'when the route answers differently. cases is sorted by case; each entry is ' +
  '{ case, status, body }, with status the HTTP status and body the JSON body. Two values are ' +
  `replaced: nextCursor, an opaque string that depends on the request, is "${SYNTHETIC_CURSOR}", ` +
  `and the wait of the 429 answer is ${SYNTHETIC_RETRY_AFTER_SECONDS} seconds. name is null for a ` +
  'person or team without a name that can be shown. moreTeams is true only when teams was cut to ' +
  'five. nextCursor is absent on the last page. Every malformed body answers ' +
  'invalid_directory_query, a cursor of another request included.'

const ROUTE = '/workflow-approval-mediums/channel-directory'
const HOST = TEAMS_FIXTURE.hostRef
const OTHER_HOST = TEAMS_FIXTURE.otherHostRef
const ASKER = '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const SENDER = 'U0SENDER1'
const CANDIDATES = /WITH holders AS/
const ACCESS_SUBJECT_READ = /FROM user_agents ua\s+JOIN users/
const IDENTITY_READ = /FROM (workflow_approval_medium_accounts|external_channel_identities)/

type Answer = { status: number; body: any; headers: Record<string, unknown> }
type ChannelObject = Record<string, any>
type AccessSpec = { mode?: string; users?: unknown[]; teams?: unknown[] }
type PersonSeed = {
  id?: string
  email?: string
  name?: string | null
  displayName?: string | null
  agent?: boolean
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function controlToken(
  hostRefs: string[] = [HOST],
  scope: 'workflow:approval:resolve' | 'workflow:approval:decide' = 'workflow:approval:resolve'
): string {
  return issueMcpHostControlJwt('sandbox-recipes', 'channel-directory-fixture', hostRefs, {
    scopes: [scope],
  }).token
}

function slackIdentity(
  overrides: Record<string, unknown> = {},
  target: Record<string, unknown> = {}
) {
  return {
    medium: 'slack',
    providerUserId: SENDER,
    providerWorkspaceId: TEAMS_FIXTURE.slackWorkspaceId,
    providerChannelId: 'C0CONV1',
    providerChannelType: 'channel',
    ...overrides,
    providerTarget: {
      hostRef: HOST,
      communicationChannelNamespace: TEAMS_FIXTURE.namespace,
      communicationChannelName: TEAMS_FIXTURE.slackChannelName,
      ...target,
    },
  }
}

function teamsIdentity() {
  return slackIdentity(
    {
      medium: 'teams',
      providerUserId: TEAMS_FIXTURE.senderId,
      providerDirectoryUserId: TEAMS_FIXTURE.objectUserId,
      providerWorkspaceId: TEAMS_FIXTURE.tenantId,
      providerChannelId: TEAMS_FIXTURE.conversationId,
    },
    { communicationChannelName: TEAMS_FIXTURE.teamsChannelName }
  )
}

/** A repeatable random source, so a failing seed can be run again. */
function seededRandom(seed: number): () => number {
  let value = seed
  return () => {
    value = (value + 0x6d2b79f5) | 0
    let mixed = Math.imul(value ^ (value >>> 15), 1 | value)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const twoDigits = (index: number) => String(index).padStart(2, '0')

describeRealPostgres('channel directory route (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousSlackRoot: string
  let slackApi: FakeSlackWebApi
  let app: express.Express
  const channels = new Map<string, ChannelObject>()
  const channelReads: string[] = []
  let secretReads = 0
  const recorded = new Map<string, { status: number; body: unknown }>()

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      channelReads.push(`${namespace}/${name}`)
      const channel = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !channel) {
        throw Object.assign(new Error('not found'), { statusCode: 404 })
      }
      return structuredClone(channel)
    },
    async getSecret() {
      secretReads += 1
      return { data: slackFixtureSecretData() }
    },
    async listResource() {
      throw new Error('the directory lists no resource')
    },
  } as unknown as K8sGateway

  function routeApp(): express.Express {
    const application = express()
    application.use(express.json())
    application.use(
      createUserApprovalRequestsRoutes(gateway, {
        async bind() {
          throw new Error('no request of this suite binds a trace')
        },
      } as unknown as DirectRunAttributionBindingService)
    )
    return application
  }

  function addChannel(channel: unknown, access: AccessSpec): void {
    const stored = channel as ChannelObject
    stored.spec.access = access
    channels.set(`${stored.metadata.namespace}/${stored.metadata.name}`, stored)
  }

  /** Sets the access block of the Slack and Teams fixture channels. */
  function setAccess(access: AccessSpec): void {
    addChannel(slackFixtureChannel(), access)
    addChannel(teamsFixtureChannel(), access)
  }

  async function grant(userId: string, agentName = HOST): Promise<void> {
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      agentName,
    ])
  }

  async function person(seed: PersonSeed = {}): Promise<string> {
    const id = seed.id ?? randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, $3)`, [
      id,
      seed.email ?? `${id}@example.test`,
      seed.name ?? null,
    ])
    if (seed.displayName !== undefined) {
      await pool.query(`INSERT INTO profiles(user_id, display_name) VALUES ($1, $2)`, [
        id,
        seed.displayName,
      ])
    }
    if (seed.agent !== false) await grant(id)
    return id
  }

  /** Marks the person retired and keeps their grants, so the lifecycle alone decides. */
  async function retire(userId: string): Promise<void> {
    const { rows } = await pool.query(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $1, encode(sha256($1::uuid::text::bytea), 'hex'),
                 repeat('b', 64), 'left the company')
       RETURNING id`,
      [userId]
    )
    await pool.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(),
              retirement_reason = 'left the company', retired_by_type = 'platform_user',
              retired_by_desktop_user_id = $1, retirement_operation_id = $2
        WHERE id = $1`,
      [userId, (rows[0] as { id: string }).id]
    )
  }

  async function team(
    name: string,
    options: {
      agent?: boolean
      otherAgent?: boolean
      members?: string[]
      removed?: string[]
    } = {}
  ): Promise<string> {
    const { rows } = await pool.query(`INSERT INTO teams(name) VALUES ($1) RETURNING id`, [name])
    const { id } = rows[0] as { id: string }
    const agentNames = [
      ...(options.agent ? [HOST] : []),
      ...(options.otherAgent ? [OTHER_HOST] : []),
    ]
    for (const agentName of agentNames) {
      await pool.query(`INSERT INTO team_agents(team_id, agent_name) VALUES ($1, $2)`, [
        id,
        agentName,
      ])
    }
    const memberships = [
      ...(options.members ?? []).map(userId => [userId, 'active']),
      ...(options.removed ?? []).map(userId => [userId, 'deleted']),
    ]
    for (const [userId, status] of memberships) {
      await pool.query(
        `INSERT INTO team_members(team_id, user_id, role, status) VALUES ($1, $2, 'member', $3)`,
        [id, userId, status]
      )
    }
    return id
  }

  /** An active exclusion, or a reverted one, as the administrator page writes them. */
  async function exclude(
    userId: string,
    kind: 'all_channels' | 'slack_workspace' | 'teams_tenant' | 'telegram',
    providerScopeId: string | null = null,
    reverted = false
  ): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id, reverted_at)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)`,
      [userId, kind, providerScopeId, reverted]
    )
  }

  async function linkSlack(userId: string, account = SENDER): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
       VALUES ($1, 'slack', $2, $3, 'email', now())`,
      [userId, TEAMS_FIXTURE.slackWorkspaceId, account]
    )
  }

  async function ask(
    overrides: Record<string, unknown> = {},
    token = controlToken()
  ): Promise<Answer> {
    // Each request starts from an empty bucket, so the quota headers of two
    // answers differ only when the route makes them differ.
    await pool.query('DELETE FROM rate_limit_buckets')
    state.statements.length = 0
    channelReads.length = 0
    secretReads = 0
    const res = await request(app)
      .post(ROUTE)
      .set('Authorization', `Bearer ${token}`)
      .send({
        providerIdentity: slackIdentity(),
        admittedUserId: ASKER,
        list: 'people',
        ...overrides,
      })
    return { status: res.status, body: res.body, headers: res.headers }
  }

  /** Every page of one request, each a 200. */
  async function allPages(overrides: Record<string, unknown> = {}): Promise<any[]> {
    const pages: any[] = []
    let cursor: string | undefined
    do {
      const answer = await ask({ ...overrides, ...(cursor === undefined ? {} : { cursor }) })
      expect(answer.status).toBe(200)
      pages.push(answer.body)
      cursor = answer.body.nextCursor
    } while (cursor !== undefined)
    return pages
  }

  async function includedEmails(overrides: Record<string, unknown> = {}): Promise<string[]> {
    const pages = await allPages({ ...overrides, includeEmail: true })
    return pages.flatMap(page => page.people.map((row: { email: string }) => row.email)).sort()
  }

  function statementsLike(pattern: RegExp): string[] {
    return state.statements.filter(sql => pattern.test(sql))
  }

  /** Every logged statement is a read, and none ran in a transaction of its own client. */
  function expectOnlyReads(): void {
    expect(state.statements.filter(sql => !/^\s*(SELECT|WITH)\b/.test(sql))).toEqual([])
    expect(statementsLike(/\b(INSERT INTO|UPDATE \w+\s+SET|DELETE FROM)\b/)).toEqual([])
  }

  async function identityRows(): Promise<unknown[]> {
    const { rows } = await pool.query(
      `SELECT to_jsonb(i) AS row FROM external_channel_identities i
       UNION ALL
       SELECT to_jsonb(a) AS row FROM workflow_approval_medium_accounts a`
    )
    return rows
  }

  function record(name: string, answer: { status: number; body: unknown }): void {
    if (recorded.has(name)) throw new Error(`route answer recorded twice: ${name}`)
    recorded.set(name, { status: answer.status, body: answer.body })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `chandir_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    state.pool = pool
    await initDb({ connect: () => pool.connect() })
    slackApi = await startFakeSlackWebApi()
    previousSlackRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = slackApi.baseUrl
    app = routeApp()
  })

  afterAll(async () => {
    try {
      config.workflowApprovalSlackApiRoot = previousSlackRoot
      await slackApi?.close()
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
    state.beforeStatement = null
    state.limiterDown = false
    await pool.query(
      `TRUNCATE external_channel_identities, workflow_approval_medium_accounts,
                external_channel_unmatched_senders, external_channel_lookup_pauses,
                team_agents, team_members, teams, user_agents, profiles, users CASCADE`
    )
    slackApi.reset()
    channels.clear()
    setAccess({ mode: 'workspace' })
    await person({ id: ASKER, email: 'asker@example.test', name: 'Asker' })
    await linkSlack(ASKER)
  })

  describe('who may ask', () => {
    it('refuses a request without a token or without the scope before it is counted', async () => {
      const counted = async () =>
        (await pool.query(`SELECT bucket_key FROM rate_limit_buckets`)).rows
      await pool.query('DELETE FROM rate_limit_buckets')

      const anonymous = await request(app).post(ROUTE).send({ list: 'people' })
      expect(anonymous.status).toBe(401)
      record('no token', anonymous)
      expect(await counted()).toEqual([])

      const unscoped = await ask({}, controlToken([HOST], 'workflow:approval:decide'))
      expect(unscoped).toMatchObject({ status: 403, body: { error: 'insufficient_scope' } })
      record('token without the scope', unscoped)
      expect(await counted()).toEqual([])
      expect(state.statements).toEqual([])
      expect(channelReads).toEqual([])

      expect((await ask()).status).toBe(200)
      expect(await counted()).toEqual([{ bucket_key: `channel-directory:${HOST}` }])
    })

    it('reads the channel twice and the candidates once, writes nothing and calls no provider', async () => {
      const answer = await ask()

      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 200,
        body: { list: 'people', people: [{ name: 'Asker', teams: [], moreTeams: false }] },
      })
      expect(channelReads).toEqual([TEAMS_FIXTURE.slackRef, TEAMS_FIXTURE.slackRef])
      expect(statementsLike(IDENTITY_READ)).toHaveLength(2)
      expect(statementsLike(ACCESS_SUBJECT_READ)).toHaveLength(1)
      expect(statementsLike(CANDIDATES)).toHaveLength(1)
      expectOnlyReads()
      expect(secretReads).toBe(0)
      expect(slackApi.requests).toEqual([])
    })

    it('gives one answer for every refusal and reads no candidate before the last check', async () => {
      const other = await person({ name: 'Other person' })
      const target = (overrides: Record<string, unknown>) => ({
        providerIdentity: slackIdentity({}, overrides),
      })
      const depths = ['none', 'channel', 'identity', 'access', 'candidates'] as const
      const causes: Array<{
        cause: string
        /** The last read the refusal needs. */
        reads: (typeof depths)[number]
        arrange?: () => Promise<unknown> | void
        body?: Record<string, unknown>
        hostRefs?: string[]
      }> = [
        { cause: 'Host outside the token', reads: 'none', hostRefs: [OTHER_HOST] },
        { cause: 'no Host named', reads: 'none', body: target({ hostRef: '' }) },
        {
          cause: 'no channel named',
          reads: 'none',
          body: target({ communicationChannelName: undefined }),
        },
        {
          cause: 'no namespace named',
          reads: 'none',
          body: target({ communicationChannelNamespace: undefined }),
        },
        {
          cause: 'channel name that is no name',
          reads: 'none',
          body: target({ communicationChannelName: 'two words/more' }),
        },
        {
          cause: 'Telegram',
          reads: 'none',
          body: { providerIdentity: slackIdentity({ medium: 'telegram' }) },
        },
        {
          cause: 'channel of another Host',
          reads: 'channel',
          arrange: () =>
            addChannel(slackFixtureChannel({ name: 'foreign', hostRef: OTHER_HOST }), {
              mode: 'workspace',
            }),
          body: target({ communicationChannelName: 'foreign' }),
        },
        {
          cause: 'missing channel',
          reads: 'channel',
          body: target({ communicationChannelName: 'missing' }),
        },
        {
          cause: 'link ended',
          reads: 'identity',
          arrange: () =>
            pool.query(
              `UPDATE external_channel_identities
                  SET disabled_at = now(), disabled_reason = 'user_unlink'`
            ),
        },
        {
          cause: 'link of another person',
          reads: 'identity',
          arrange: () => pool.query(`UPDATE external_channel_identities SET user_id = $1`, [other]),
        },
        {
          cause: 'asker without the agent',
          reads: 'access',
          arrange: () => pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [ASKER]),
        },
        {
          cause: 'asker not in the list',
          reads: 'access',
          arrange: () => setAccess({ mode: 'members', users: [other] }),
        },
        {
          cause: 'asker loses the agent after the access check',
          reads: 'candidates',
          arrange: () => {
            state.beforeStatement = async sql => {
              if (CANDIDATES.test(sql)) {
                await pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [ASKER])
              }
            }
          },
        },
      ]
      // Clock values: they change with the second of the request, not with its cause.
      const clockHeaders = ['date', 'x-ratelimit-reset', 'ratelimit-reset', 'ratelimit']
      const comparable = ({ status, body, headers }: Answer) => ({
        status,
        body,
        headerNames: Object.keys(headers).sort(),
        headers: Object.fromEntries(
          Object.entries(headers).filter(([name]) => !clockHeaders.includes(name))
        ),
      })

      const answers = new Map<string, ReturnType<typeof comparable>>()
      for (const { cause, reads, arrange, body, hostRefs } of causes) {
        state.beforeStatement = null
        setAccess({ mode: 'workspace' })
        await pool.query(`DELETE FROM external_channel_identities`)
        await pool.query(`DELETE FROM users WHERE id = $1`, [ASKER])
        await person({ id: ASKER, name: 'Asker' })
        await linkSlack(ASKER)
        // The same request is granted until the cause is arranged.
        expect((await ask()).status, cause).toBe(200)

        await arrange?.()
        answers.set(cause, comparable(await ask(body, controlToken(hostRefs))))

        const depth = depths.indexOf(reads)
        expect(channelReads.length, cause).toBe([0, 1, 1, 2, 2][depth])
        expect(statementsLike(IDENTITY_READ).length, cause).toBe(depth >= 2 ? 2 : 0)
        expect(statementsLike(ACCESS_SUBJECT_READ).length, cause).toBe(depth >= 3 ? 1 : 0)
        expect(statementsLike(CANDIDATES).length, cause).toBe(depth === 4 ? 1 : 0)
        expectOnlyReads()
      }

      const [first] = answers.values()
      expect(first).toMatchObject({
        status: 403,
        body: { error: 'communication_channel_access_denied' },
      })
      expect(answers.size).toBe(causes.length)
      for (const [cause, answer] of answers) expect(answer, cause).toEqual(first)
      record('no access to the channel', first!)
    })

    it('treats an email link due for its daily check as active and leaves it untouched', async () => {
      await pool.query(`UPDATE external_channel_identities SET email_checked_at = NULL`)
      const before = await identityRows()
      expect(before).toHaveLength(1)

      expect((await ask()).status).toBe(200)

      expect(await identityRows()).toEqual(before)
      expectOnlyReads()
      expect(slackApi.requests).toEqual([])

      // The same link does make the sender check ask the provider.
      await request(app)
        .post('/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${controlToken()}`)
        .send({ providerIdentity: slackIdentity() })
      expect(slackApi.requests.length).toBeGreaterThan(0)
    })

    it.each(['slack', 'teams'] as const)(
      'finds a %s sender admitted from an account row alone',
      async medium => {
        const teams = medium === 'teams'
        await pool.query(`DELETE FROM external_channel_identities`)
        await pool.query(
          `INSERT INTO workflow_approval_medium_accounts
             (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
              provider_channel_id, communication_channel_ref, verified_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
          [
            ASKER,
            medium,
            ...(teams
              ? [
                  TEAMS_FIXTURE.senderId,
                  TEAMS_FIXTURE.objectUserId,
                  TEAMS_FIXTURE.tenantId,
                  TEAMS_FIXTURE.conversationId,
                  TEAMS_FIXTURE.teamsRef,
                ]
              : [SENDER, null, TEAMS_FIXTURE.slackWorkspaceId, 'C0CONV1', TEAMS_FIXTURE.slackRef]),
          ]
        )
        const providerIdentity = teams ? teamsIdentity() : slackIdentity()

        const answer = await ask({ providerIdentity })
        expect(answer.status).toBe(200)
        expect(answer.body.people).toEqual([{ name: 'Asker', teams: [], moreTeams: false }])
        expect(statementsLike(IDENTITY_READ)).toHaveLength(1)

        // The account row decides, as in the sender check: when it is another
        // person's, an identity of the asker does not grant the request.
        const other = await person({ name: 'Other person' })
        await pool.query(`UPDATE workflow_approval_medium_accounts SET user_id = $1`, [other])
        if (!teams) await linkSlack(ASKER)
        expect((await ask({ providerIdentity })).status).toBe(403)
        expect(statementsLike(IDENTITY_READ)).toHaveLength(1)
        expect(statementsLike(CANDIDATES)).toEqual([])
      }
    )

    it('finds a Teams sender by the active identity', async () => {
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'teams', $2, $3, 'code')`,
        [ASKER, TEAMS_FIXTURE.tenantId, TEAMS_FIXTURE.objectUserId]
      )
      const answer = await ask({ providerIdentity: teamsIdentity() })
      expect(answer.status).toBe(200)
      expect(answer.body.people).toEqual([{ name: 'Asker', teams: [], moreTeams: false }])
    })

    it('answers 429 at the limit and 503 when it cannot count', async () => {
      const previous = config.approvalRlChannelDirectoryPerMin
      config.approvalRlChannelDirectoryPerMin = 1
      let limited: express.Express
      try {
        limited = routeApp()
      } finally {
        config.approvalRlChannelDirectoryPerMin = previous
      }
      const send = async (application: express.Express) =>
        request(application)
          .post(ROUTE)
          .set('Authorization', `Bearer ${controlToken()}`)
          .send({ providerIdentity: slackIdentity(), admittedUserId: ASKER, list: 'people' })

      await pool.query('DELETE FROM rate_limit_buckets')
      let answer = await send(limited)
      expect(answer.status).toBe(200)
      // A request that lands in the next minute is the first of its window.
      for (let tries = 0; answer.status === 200 && tries < 3; tries += 1) {
        answer = await send(limited)
      }
      expect(answer.status).toBe(429)
      const message = (seconds: number) =>
        `This request limit has been reached. Try again in ${seconds} seconds.`
      expect(answer.body.message).toBe(message(answer.body.retryAfterSeconds))
      record('limit reached', {
        status: answer.status,
        body: {
          ...answer.body,
          message: message(SYNTHETIC_RETRY_AFTER_SECONDS),
          retryAfterSeconds: SYNTHETIC_RETRY_AFTER_SECONDS,
        },
      })

      state.limiterDown = true
      state.statements.length = 0
      const uncounted = await send(app)
      expect(uncounted.status).toBe(503)
      expect(state.statements).toEqual([])
      record('limit cannot be counted', uncounted)
    })
  })

  describe('who is in the list', () => {
    it('includes direct grants, grants through a team, and the agent and the channel through two teams', async () => {
      const direct = await person({ email: 'direct@example.test' })
      const throughTeam = await person({ email: 'team@example.test', agent: false })
      const twoTeams = await person({ email: 'two-teams@example.test', agent: false })
      const holders = await team('Holders', { agent: true, members: [throughTeam, twoTeams] })
      const listed = await team('Listed', { members: [twoTeams] })

      setAccess({ mode: 'members', users: [ASKER, direct], teams: [holders] })
      expect(await includedEmails()).toEqual([
        'asker@example.test',
        'direct@example.test',
        'team@example.test',
        'two-teams@example.test',
      ])

      setAccess({ mode: 'members', users: [ASKER], teams: [listed] })
      expect(await includedEmails()).toEqual(['asker@example.test', 'two-teams@example.test'])
    })

    it('excludes retired people, removed members, open invitations and people without the agent', async () => {
      const retired = await person({ email: 'retired@example.test' })
      const removed = await person({ email: 'removed@example.test', agent: false })
      const noAgent = await person({ email: 'no-agent@example.test', agent: false })
      const member = await person({ email: 'member@example.test', agent: false })
      const holders = await team('Holders', { agent: true, members: [member], removed: [removed] })
      await pool.query(
        `INSERT INTO invitations(team_id, email, role) VALUES ($1, 'invited@example.test', 'member')`,
        [holders]
      )
      const listed = { users: [ASKER, retired, removed, noAgent, member], teams: [holders] }

      for (const mode of ['workspace', 'members']) {
        setAccess({ mode, ...listed })
        expect(await includedEmails(), mode).toEqual([
          'asker@example.test',
          'member@example.test',
          'retired@example.test',
        ])
      }
      await retire(retired)
      for (const mode of ['workspace', 'members']) {
        setAccess({ mode, ...listed })
        expect(await includedEmails(), mode).toEqual(['asker@example.test', 'member@example.test'])
      }
    })

    it('leaves out the people excluded from where the question comes from, and only them', async () => {
      const slack = TEAMS_FIXTURE.slackWorkspaceId
      const people: Record<string, string> = {}
      for (const name of ['all', 'here', 'other-workspace', 'tenant', 'telegram', 'reverted']) {
        people[name] = await person({ email: `${name}@example.test`, agent: false })
      }
      const holders = await team('Holders', { agent: true, members: Object.values(people) })
      const alone = await person({ email: 'alone@example.test', agent: false })
      const onlyExcluded = await team('Only excluded', { agent: true, members: [alone] })
      await exclude(people['all']!, 'all_channels')
      await exclude(people['here']!, 'slack_workspace', slack)
      await exclude(alone, 'slack_workspace', slack)
      await exclude(people['other-workspace']!, 'slack_workspace', 'T0OTHERWORKSPACE')
      await exclude(people['tenant']!, 'teams_tenant', 'aaaaaaaa-0000-4000-8000-000000000001')
      await exclude(people['telegram']!, 'telegram')
      await exclude(people['reverted']!, 'slack_workspace', slack, true)

      const stillIn = ['asker', 'other-workspace', 'reverted', 'telegram', 'tenant']
      for (const mode of ['workspace', 'members']) {
        setAccess({ mode, users: [ASKER, people['here']], teams: [holders, onlyExcluded] })
        expect(await includedEmails(), mode).toEqual(stillIn.map(name => `${name}@example.test`))
        expect((await ask({ list: 'teams' })).body.teams, mode).toEqual([{ name: 'Holders' }])
      }
    })

    it('refuses an excluded person who asks', async () => {
      expect((await ask()).status).toBe(200)
      await exclude(ASKER, 'slack_workspace', TEAMS_FIXTURE.slackWorkspaceId)
      expect((await ask()).status).toBe(403)
      // The access rule ran, so the refusal is not a missing link.
      expect(statementsLike(/FROM external_channel_exclusions/)).toHaveLength(1)
      expect(statementsLike(CANDIDATES)).toEqual([])
    })

    it('does not read a leftover list on a workspace channel', async () => {
      await person({ email: 'unlisted@example.test' })
      setAccess({ mode: 'workspace', users: [ASKER], teams: [] })
      expect(await includedEmails()).toEqual(['asker@example.test', 'unlisted@example.test'])
      setAccess({ mode: 'members', users: [ASKER], teams: [] })
      expect(await includedEmails()).toEqual(['asker@example.test'])
    })

    it('includes a person an administrator created who never signed in', async () => {
      // A row in users and nothing else: no profile and no sign-in.
      const created = await person({ email: 'created@example.test', name: 'Created person' })
      setAccess({ mode: 'members', users: [ASKER, created] })
      expect(await includedEmails()).toEqual(['asker@example.test', 'created@example.test'])
    })

    it('ignores listed values that name nobody', async () => {
      const gone = await team('Gone', { agent: true, members: [ASKER] })
      await pool.query(`DELETE FROM teams WHERE id = $1`, [gone])
      setAccess({
        mode: 'members',
        users: [ASKER, 'not-a-uuid', '', null, 7],
        teams: [gone, 'not-a-uuid'],
      })
      expect(await includedEmails()).toEqual(['asker@example.test'])
      expect((await ask({ list: 'teams' })).body).toEqual({ list: 'teams', teams: [] })
    })

    it('shows only the teams that give access to the channel', async () => {
      const both = await person({ name: 'In both', agent: false })
      const listed = await team('Listed', { agent: true, members: [both] })
      await team('Not listed', { agent: true, members: [ASKER, both] })
      await team('Without the agent', { members: [ASKER, both] })
      const withoutAgent = await team('Listed without the agent', { members: [both] })
      await team('Nobody in it', { agent: true })
      // This team has an agent, but not the agent of the channel: it gives access to nobody.
      const otherOnly = await person({ name: 'Only the other agent', agent: false })
      await team('With another agent', { otherAgent: true, members: [ASKER, both, otherOnly] })

      setAccess({ mode: 'members', users: [ASKER], teams: [listed, withoutAgent] })
      expect((await ask()).body.people).toEqual([
        { name: 'Asker', teams: [], moreTeams: false },
        { name: 'In both', teams: ['Listed', 'Listed without the agent'], moreTeams: false },
      ])
      expect((await ask({ list: 'teams' })).body.teams).toEqual([
        { name: 'Listed' },
        { name: 'Listed without the agent' },
      ])

      setAccess({ mode: 'workspace', teams: [withoutAgent] })
      expect((await ask()).body.people).toEqual([
        { name: 'Asker', teams: ['Not listed'], moreTeams: false },
        { name: 'In both', teams: ['Listed', 'Not listed'], moreTeams: false },
      ])
      expect((await ask({ list: 'teams' })).body.teams).toEqual([
        { name: 'Listed' },
        { name: 'Not listed' },
      ])
    })

    it('matches the access check of every person for random people, teams, grants and lists', async () => {
      const seen = {
        included: 0,
        excluded: 0,
        workspace: 0,
        members: 0,
        byAdministrator: 0,
        refusedAskers: 0,
        otherAgentTeams: 0,
      }
      for (let seed = 1; seed <= 16; seed += 1) {
        const random = seededRandom(seed)
        const chance = (probability: number) => random() < probability
        await pool.query(
          `TRUNCATE external_channel_identities, team_agents, team_members, teams,
                    user_agents, profiles, users CASCADE`
        )
        const people: string[] = []
        for (let index = 0; index < 14; index += 1) {
          const id = await person({ email: `p${twoDigits(index)}@example.test`, agent: false })
          people.push(id)
          await linkSlack(id, `U0PERSON${index}`)
          if (chance(0.35)) await grant(id)
          if (chance(0.2)) await grant(id, OTHER_HOST)
          if (chance(0.1)) await exclude(id, 'all_channels')
          if (chance(0.1)) {
            await exclude(id, 'slack_workspace', TEAMS_FIXTURE.slackWorkspaceId, chance(0.3))
          }
          if (chance(0.1)) await exclude(id, 'slack_workspace', 'T0OTHERWORKSPACE')
          if (chance(0.15)) await retire(id)
        }
        const teams: string[] = []
        for (let index = 0; index < 5; index += 1) {
          const members = people.filter(() => chance(0.3))
          const removed = people.filter(id => !members.includes(id) && chance(0.2))
          const agent = chance(0.4)
          const otherAgent = chance(0.4)
          if (otherAgent && !agent && members.length > 0) seen.otherAgentTeams += 1
          teams.push(await team(`Team ${index}`, { agent, otherAgent, members, removed }))
        }
        const access: AccessSpec = {
          ...(chance(0.8) ? { mode: chance(0.4) ? 'workspace' : 'members' } : {}),
          users: [...people.filter(() => chance(0.3)), 'not-a-uuid'],
          teams: [...teams.filter(() => chance(0.4)), randomUUID()],
        }
        setAccess(access)
        seen[access.mode === 'workspace' ? 'workspace' : 'members'] += 1

        const spec = channels.get(TEAMS_FIXTURE.slackRef)!.spec
        const included: number[] = []
        for (const [index, id] of people.entries()) {
          const subject = await loadCommunicationChannelAccessSubject(id)
          const refusal = checkCommunicationChannelAccess(spec, subject, {
            medium: 'slack',
            providerScopeId: TEAMS_FIXTURE.slackWorkspaceId,
          })
          if (refusal === null) included.push(index)
          if (refusal === 'excluded') seen.byAdministrator += 1
        }
        seen.included += included.length
        seen.excluded += people.length - included.length

        const as = (index: number) => ({
          admittedUserId: people[index],
          providerIdentity: slackIdentity({ providerUserId: `U0PERSON${index}` }),
        })
        const outsider = people.findIndex((_, index) => !included.includes(index))
        if (outsider >= 0) {
          expect((await ask(as(outsider))).status, `seed ${seed}`).toBe(403)
          seen.refusedAskers += 1
        }
        if (included.length > 0) {
          expect(await includedEmails(as(included[0]!)), `seed ${seed}`).toEqual(
            included.map(index => `p${twoDigits(index)}@example.test`)
          )
        }
      }
      expect(seen.workspace).toBeGreaterThan(2)
      expect(seen.members).toBeGreaterThan(2)
      expect(seen.included).toBeGreaterThan(30)
      expect(seen.excluded).toBeGreaterThan(30)
      expect(seen.byAdministrator).toBeGreaterThan(10)
      expect(seen.refusedAskers).toBeGreaterThan(10)
      expect(seen.otherAgentTeams).toBeGreaterThan(10)
    })

    it('answers for 5,000 people with the agent and refuses 5,001 whole', async () => {
      await pool.query(
        `WITH added AS (
           INSERT INTO users(email, name)
           SELECT 'bulk-' || n || '@example.test', 'Bulk ' || lpad(n::text, 5, '0')
             FROM generate_series(1, 4999) AS n
           RETURNING id
         )
         INSERT INTO user_agents(user_id, agent_name) SELECT id, $1 FROM added`,
        [HOST]
      )
      setAccess({ mode: 'members', users: [ASKER] })
      const atTheLimit = await ask()
      expect(atTheLimit.status).toBe(200)
      expect(atTheLimit.body.people).toEqual([{ name: 'Asker', teams: [], moreTeams: false }])

      await person({ name: 'One more' })
      const tooMany = await ask()
      expect({ status: tooMany.status, body: tooMany.body }).toEqual({
        status: 503,
        body: { error: 'directory_too_large' },
      })
      expect(statementsLike(CANDIDATES)).toHaveLength(1)
      record('too many people', tooMany)
    })
  })

  describe('what a page holds', () => {
    it('never names a person or a team by an email address', async () => {
      // Fixed ids, because people without a shown name are in the order of their ids.
      await person({
        id: '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d02',
        email: 'address@example.test',
        name: 'address@example.test',
      })
      const blank = await person({
        id: '0d5e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d03',
        email: 'blank@example.test',
        name: null,
        displayName: '  ',
      })
      await person({ email: 'z@example.test', name: 'Account name', displayName: 'Zoe Display' })
      await person({ email: 'y@example.test', name: 'Yan Account', displayName: '' })
      const many = await person({ email: 'many@example.test', name: 'Many Teams' })
      await team('blank@example.test team', { agent: true, members: [blank] })
      for (const name of ['Six', 'Five', 'Four', 'Three', 'Two', 'One']) {
        await team(name, { agent: true, members: [many] })
      }

      const people = await ask()
      expect(people.status).toBe(200)
      expect(people.body).toEqual({
        list: 'people',
        people: [
          { name: 'Asker', teams: [], moreTeams: false },
          { name: 'Many Teams', teams: ['Five', 'Four', 'One', 'Six', 'Three'], moreTeams: true },
          { name: 'Yan Account', teams: [], moreTeams: false },
          { name: 'Zoe Display', teams: [], moreTeams: false },
          { name: null, teams: [], moreTeams: false },
          { name: null, teams: [null], moreTeams: false },
        ],
      })
      record('people without emails', people)

      const teams = await ask({ list: 'teams', includeEmail: true })
      expect({ status: teams.status, body: teams.body }).toEqual({
        status: 200,
        body: {
          list: 'teams',
          teams: ['Five', 'Four', 'One', 'Six', 'Three', 'Two', null].map(name => ({ name })),
        },
      })
      record('teams', teams)

      const emails = (await ask({ includeEmail: true })).body.people
      expect(emails.map((row: { email: string }) => row.email)).toEqual([
        'asker@example.test',
        'many@example.test',
        'y@example.test',
        'z@example.test',
        'address@example.test',
        'blank@example.test',
      ])
    })

    it('answers five teams without saying that there are more', async () => {
      for (const name of ['One', 'Two', 'Three', 'Four', 'Five']) {
        await team(name, { agent: true, members: [ASKER] })
      }
      expect((await ask()).body.people).toEqual([
        { name: 'Asker', teams: ['Five', 'Four', 'One', 'Three', 'Two'], moreTeams: false },
      ])
    })

    it('searches the shown name without case or accents, and nothing else', async () => {
      await person({ email: 'jose@example.test', name: 'José Núñez' })
      const outside = await person({ email: 'out@example.test', name: 'Outside', agent: false })
      await team('Équipe Nord', { agent: true, members: [ASKER] })
      const names = async (search: string, list = 'people') =>
        (await ask({ search, list })).body[list].map((row: { name: string }) => row.name)

      expect(await names('  NUNEZ ')).toEqual(['José Núñez'])
      expect(await names('josé')).toEqual(['José Núñez'])
      expect(await names('equipe', 'teams')).toEqual(['Équipe Nord'])
      expect(await names('')).toEqual(['Asker', 'José Núñez'])

      const nobody = await ask({ search: 'Nobody' })
      expect({ status: nobody.status, body: nobody.body }).toEqual({
        status: 200,
        body: { list: 'people', people: [] },
      })
      record('search that finds nobody', nobody)
      const outsider = await ask({ search: 'Outside' })
      expect({ status: outsider.status, body: outsider.body }).toEqual({
        status: nobody.status,
        body: nobody.body,
      })
      // An address, a team name and an id are not the name of a person.
      for (const search of ['jose@example.test', 'example', 'Nord', ASKER, outside]) {
        expect(await names(search), search).toEqual([])
      }
    })

    it('lists people and teams of the same name separately', async () => {
      await person({ email: 'twin-1@example.test', name: 'Twin' })
      await person({ email: 'twin-2@example.test', name: 'Twin' })
      await team('Same team', { agent: true, members: [ASKER] })
      await team('Same team', { agent: true, members: [ASKER] })
      const { people } = (await ask({ search: 'twin', includeEmail: true })).body
      expect(people.map((row: { name: string }) => row.name)).toEqual(['Twin', 'Twin'])
      expect(people.map((row: { email: string }) => row.email).sort()).toEqual([
        'twin-1@example.test',
        'twin-2@example.test',
      ])
      expect((await ask({ list: 'teams' })).body.teams).toEqual([
        { name: 'Same team' },
        { name: 'Same team' },
      ])
    })

    it('reaches every person once by paging and checks the access on each page', async () => {
      const expected = ['Asker']
      for (let index = 1; index < 120; index += 1) {
        const name = `Person ${String(index).padStart(3, '0')}`
        await person({ email: `person-${index}@example.test`, name })
        expected.push(name)
      }

      const pages = await allPages()
      expect(pages.map(page => page.people.length)).toEqual([50, 50, 20])
      expect(pages.flatMap(page => page.people.map((row: { name: string }) => row.name))).toEqual(
        expected
      )
      expect(Object.keys(pages[2])).toEqual(['list', 'people'])

      const withEmails = await ask({ includeEmail: true })
      expect(
        JSON.parse(Buffer.from(withEmails.body.nextCursor, 'base64url').toString('utf8'))
      ).toEqual({ v: 1, offset: 50, queryHash: expect.stringMatching(/^[0-9a-f]{64}$/) })
      record('people with emails and a next page', {
        status: withEmails.status,
        body: { ...withEmails.body, nextCursor: SYNTHETIC_CURSOR },
      })

      await pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [ASKER])
      expect((await ask({ cursor: pages[0].nextCursor })).status).toBe(403)
    })

    it('gives no cursor when the page is exactly full', async () => {
      for (let index = 1; index < 50; index += 1) await person({ name: `Person ${index}` })
      const full = await ask()
      expect(full.body.people).toHaveLength(50)
      expect(full.body).not.toHaveProperty('nextCursor')
      await person({ name: 'Person 50' })
      expect((await ask()).body).toHaveProperty('nextCursor')
    })

    it('refuses a cursor that is malformed or belongs to another request', async () => {
      for (let index = 0; index < 60; index += 1) await person({ name: `Person ${index}` })
      const search = 'person'
      const cursor = (await ask({ search })).body.nextCursor as string
      expect((await ask({ search, cursor })).body.people).toHaveLength(10)

      addChannel(slackFixtureChannel({ name: 'second' }), { mode: 'workspace' })
      const secondChannel = {
        providerIdentity: slackIdentity({}, { communicationChannelName: 'second' }),
      }
      expect((await ask({ ...secondChannel, search })).status).toBe(200)

      const encoded = (value: unknown) =>
        Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
      const { queryHash } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
      const requests: Array<Record<string, unknown>> = [
        { ...secondChannel, search, cursor },
        { search, cursor, list: 'teams' },
        { search: 'pers', cursor },
        { cursor },
        { search, cursor, includeEmail: true },
        { search, cursor: 'not a cursor' },
        { search, cursor: '' },
        { search, cursor: 7 },
        { search, cursor: null },
        { search, cursor: encoded(null) },
        { search, cursor: encoded({ v: 2, offset: 50, queryHash }) },
        ...[0, -50, 1.5, '50', null].map(offset => ({
          search,
          cursor: encoded({ v: 1, offset, queryHash }),
        })),
        { search, cursor: encoded({ v: 1, offset: 50 }) },
        { search, cursor: encoded({ v: 1, offset: 50, queryHash, pad: 'x'.repeat(600) }) },
      ]
      for (const [index, body] of requests.entries()) {
        const answer = await ask(body)
        expect({ status: answer.status, body: answer.body }, JSON.stringify(body)).toEqual({
          status: 400,
          body: { error: 'invalid_directory_query' },
        })
        expect(channelReads).toEqual([])
        expect(state.statements).toEqual([])
        if (index === 0) record('body that is not valid', answer)
      }
    })
  })

  it('matches every recorded answer with the shared fixture file', async () => {
    const cases = [...recorded.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, answer]) => ({ case: name, status: answer.status, body: answer.body }))
    expect(cases).toHaveLength(11)
    await expect(
      `${JSON.stringify({ description: FIXTURE_DESCRIPTION, cases }, null, 2)}\n`
    ).toMatchFileSnapshot(FIXTURE_FILE)
  })
})
