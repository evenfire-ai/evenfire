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
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { createMediumLinkSession } from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { encodeSlackTargetId } from '../src/utils/slackTargetId.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The reader confirm route of link sessions
// (POST /workflow-approval-mediums/link-sessions/confirm) and the creation of
// Slack and Teams link sessions, on real PostgreSQL, with a CommunicationChannel
// gateway double and a local Slack Web API fake.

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
    ;(req as express.Request & { externalAuth?: { userId: string } }).externalAuth = {
      userId: testState.externalUserId,
    }
    next()
  },
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const WORKSPACE = 'T0CONFIRM1'
const AUTH_WORKSPACE = 'T0AUTHTEST1'
const TENANT = '2b7c1f0e-5d1a-4c3e-9a8b-0f1e2d3c4b5a'
const OTHER_TENANT = '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928'
const TEAMS_APP_ID = '4f3e2d1c-0b9a-4876-8543-210fedcba987'
const HOST = 'host-confirm'
const OTHER_HOST = 'host-elsewhere'
const NS = 'channels'
const SLACK_REF = `${NS}/slack-a`
const OTHER_SLACK_REF = `${NS}/slack-b`
const UNSET_SLACK_REF = `${NS}/slack-unset`
const TEAMS_REF = `${NS}/teams-a`
const TEAMS_CONV = '19:conversation-confirm'
const BOT_TOKEN = 'xoxb-fixture-token'
const SCOPE = 'workflow:approval:resolve'
const USER_A = '5a1e7c1a-3b2f-4a6e-9c81-5f2a7b3c4d01'
const SENTINEL = '__reader_link__'
const ATTEMPTS = 5
const FIXTURE_READ = '/* fixture read */'

type ChannelSpec = Record<string, unknown>

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

function controlToken(hostRefs: string[]): string {
  return issueMcpHostControlJwt('sandbox-recipes', 'confirm-guards-fixture', hostRefs, {
    scopes: [SCOPE],
  }).token
}

function hashOf(code: string): string {
  return `reader-link-sha256:${createHash('sha256').update(code).digest('hex')}`
}

function otherCode(code: string): string {
  return code === '000000' ? '000001' : '000000'
}

type Medium = 'slack' | 'teams'

function confirmBody(
  medium: Medium,
  sender: string,
  nonce: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  if (medium === 'slack') {
    return {
      nonce,
      medium: 'slack',
      providerUserId: sender,
      providerWorkspaceId: WORKSPACE,
      providerChannelId: `D${sender}`,
      providerChannelType: 'im',
      communicationChannelRef: SLACK_REF,
      ...overrides,
    }
  }
  return {
    nonce,
    medium: 'teams',
    providerUserId: `29:${sender}`,
    providerWorkspaceId: TENANT,
    providerDirectoryUserId: '00000000-0000-4000-8000-0000000000b1',
    providerChannelId: TEAMS_CONV,
    providerChannelType: 'channel',
    communicationChannelRef: TEAMS_REF,
    ...overrides,
  }
}

function senderKey(callerKey: string, medium: Medium, sender: string, ref?: string): string {
  const channelRef = ref ?? (medium === 'slack' ? SLACK_REF : TEAMS_REF)
  const providerUserId = medium === 'slack' ? sender : `29:${sender}`
  return `link-session-confirm:${callerKey}:${medium}:${channelRef}:${providerUserId}`
}

describeRealPostgres('Link session confirm guards (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousRoot: string
  let closeSlack: () => Promise<void>
  let app: express.Express
  const statements: string[] = []
  let failLimiterStatements = false
  const slack = {
    authCalls: 0,
    authAnswer: { ok: true, user_id: 'U0BOT1', team_id: AUTH_WORKSPACE } as Record<string, unknown>,
  }
  const channels = new Map<string, ChannelSpec>()
  let communicationChannelReads = 0

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      if (plural === 'communicationchannels') communicationChannelReads += 1
      const spec = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !spec) throw notFound()
      return structuredClone({ metadata: { name, namespace }, spec })
    },
    async getSecret() {
      return { data: { 'slack-bot-token': Buffer.from(BOT_TOKEN).toString('base64') } }
    },
    async listResource() {
      return []
    },
    async mutateResource(
      plural: string,
      name: string,
      mutate: (current: { metadata: unknown; spec: ChannelSpec }) => { spec?: ChannelSpec },
      namespace: string
    ) {
      const spec = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !spec) throw notFound()
      const next = mutate(structuredClone({ metadata: { name, namespace }, spec }))
      channels.set(`${namespace}/${name}`, structuredClone(next.spec ?? spec))
      return next
    },
  } as unknown as K8sGateway

  function routeApp(): express.Express {
    const application = express()
    application.use(express.json())
    application.use(
      createUserApprovalRequestsRoutes(
        gateway,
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
    application.use(createExternalWorkflowApprovalMediumsRouter(gateway))
    return application
  }

  // Every statement any pooled client runs is recorded, and limiter statements
  // fail while `failLimiterStatements` is set.
  function instrument(client: PoolClient): void {
    const original = client.query.bind(client) as (...args: unknown[]) => unknown
    ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (
      ...args: unknown[]
    ) => {
      const first = args[0]
      const text =
        typeof first === 'string' ? first : ((first as { text?: string } | undefined)?.text ?? '')
      statements.push(text)
      if (failLimiterStatements && text.includes('rate_limit_buckets')) {
        const error = new Error('limiter backend unavailable')
        const callback = args[args.length - 1]
        if (typeof callback === 'function') {
          process.nextTick(() => (callback as (err: Error) => void)(error))
          return undefined
        }
        return Promise.reject(error)
      }
      return original(...args)
    }
  }

  // Reads of link sessions by the code under test; the test's own reads carry
  // the FIXTURE_READ marker.
  function sessionReads(): number {
    return statements.filter(
      text =>
        !text.includes(FIXTURE_READ) &&
        /SELECT[\s\S]*FROM workflow_approval_medium_challenges/i.test(text)
    ).length
  }

  async function confirmThrough(
    application: express.Express,
    hostRefs: string[],
    body: Record<string, unknown>
  ) {
    const res = await request(application)
      .post('/workflow-approval-mediums/link-sessions/confirm')
      .set('Authorization', `Bearer ${controlToken(hostRefs)}`)
      .send(body)
    return { status: res.status, body: res.body as Record<string, unknown> }
  }

  function confirm(body: Record<string, unknown>, hostRefs: string[] = [HOST]) {
    return confirmThrough(app, hostRefs, body)
  }

  // The routes with every Host-level limit of the route set at three requests
  // per window.
  function limitedRouteApp(): express.Express {
    const previousLimit = config.approvalRlRequestPerMin
    config.approvalRlRequestPerMin = 3
    try {
      return routeApp()
    } finally {
      config.approvalRlRequestPerMin = previousLimit
    }
  }

  // Resolve calls with an empty body: each is answered 400 by the handler once
  // its Host limiter admits it, and 429 when that limiter refuses it.
  async function resolveStatuses(application: express.Express, calls: number): Promise<number[]> {
    const statuses: number[] = []
    for (let call = 0; call < calls; call += 1) {
      const res = await request(application)
        .post('/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${controlToken([HOST])}`)
        .send({})
      statuses.push(res.status)
    }
    return statuses
  }

  async function telegramConfirmThrough(application: express.Express, code: string) {
    const res = await request(application)
      .post('/workflow-approval-mediums/telegram/challenges/confirm-provider-event')
      .set('Authorization', `Bearer ${controlToken([HOST])}`)
      .send({
        code,
        providerUserId: '700000001',
        providerChannelId: '700000001',
        providerChannelType: 'private',
      })
    return { status: res.status, body: res.body as Record<string, unknown> }
  }

  async function createSession(medium: Medium, ref?: string) {
    return createMediumLinkSession({
      userId: USER_A,
      medium,
      providerWorkspaceId: medium === 'slack' ? WORKSPACE : TENANT,
      communicationChannelRef: ref ?? (medium === 'slack' ? SLACK_REF : TEAMS_REF),
    })
  }

  async function sessionRow(id: string) {
    const { rows } = await pool.query<{
      consumed: boolean
      expires_at: Date
      provider_workspace_id: string | null
      provider_channel_id: string | null
    }>(
      `${FIXTURE_READ} SELECT consumed_at IS NOT NULL AS consumed, expires_at, provider_workspace_id,
              provider_channel_id
         FROM workflow_approval_medium_challenges WHERE id = $1`,
      [id]
    )
    if (!rows[0]) throw new Error(`no session row ${id}`)
    return rows[0]
  }

  async function counterOf(key: string): Promise<number | null> {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count FROM rate_limit_buckets WHERE bucket_key = $1`,
      [key]
    )
    if (rows.length > 1) throw new Error(`more than one window counted for ${key}`)
    return rows[0] ? Number(rows[0].count) : null
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `lsguard_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pool.on('connect', client => instrument(client))
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid')
      if (url.pathname === '/api/auth.test') {
        slack.authCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(slack.authAnswer))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
    closeSlack = () => new Promise(resolve => server.close(() => resolve()))
    app = routeApp()
  })

  afterAll(async () => {
    try {
      config.workflowApprovalSlackApiRoot = previousRoot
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

  beforeEach(async () => {
    vi.useRealTimers()
    failLimiterStatements = false
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                rate_limit_buckets, user_agents, users CASCADE`
    )
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'confirm fixture')`, [
      USER_A,
      'confirm-owner@example.test',
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [USER_A, HOST])
    const slackChannel = (workspaceId: string | null): ChannelSpec => ({
      hostRef: HOST,
      credentialsSecretRef: { name: 'cc-slack-credentials' },
      slackSettings: workspaceId ? { workspaceId } : { replyOnlyWhenMentioned: false },
      access: { users: [USER_A] },
    })
    channels.clear()
    communicationChannelReads = 0
    channels.set(SLACK_REF, slackChannel(WORKSPACE))
    channels.set(OTHER_SLACK_REF, slackChannel(WORKSPACE))
    channels.set(UNSET_SLACK_REF, slackChannel(null))
    channels.set(TEAMS_REF, {
      hostRef: HOST,
      credentialsSecretRef: { name: 'cc-teams-credentials' },
      teamsSettings: { appName: 'Fixture app', appId: TEAMS_APP_ID, tenantId: TENANT },
      access: { users: [USER_A] },
      teams: [{ channelId: TEAMS_CONV, tenantId: TENANT, userIds: [], replyInThreads: false }],
    })
    slack.authCalls = 0
    slack.authAnswer = { ok: true, user_id: 'U0BOT1', team_id: AUTH_WORKSPACE }
    statements.length = 0
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // Pins Date a few seconds after the start of a limiter window, so every
  // attempt of a test lands in that window until the test moves Date on.
  function pinToWindowStart(): number {
    const windowStart = Math.ceil(Date.now() / 60_000) * 60_000
    vi.useFakeTimers({ toFake: ['Date'], now: windowStart + 2_000 })
    return windowStart
  }

  describe.each(['slack', 'teams'] as const)('%s confirm attempts', medium => {
    it('refuses the sixth attempt of a sender in one window without reading the session, and admits five more in the next window', async () => {
      const windowStart = pinToWindowStart()
      const session = await createSession(medium)
      const wrong = otherCode(session.nonce)

      const firstWindow: number[] = []
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        firstWindow.push((await confirm(confirmBody(medium, 'U0SENDER1', wrong))).status)
      }
      // Witness: every admitted attempt read the session.
      expect(firstWindow).toEqual(Array(ATTEMPTS).fill(404))
      const readsBefore = sessionReads()
      expect(readsBefore).toBeGreaterThanOrEqual(ATTEMPTS)
      expect(await counterOf(senderKey(HOST, medium, 'U0SENDER1'))).toBe(ATTEMPTS)

      const sixth = await confirm(confirmBody(medium, 'U0SENDER1', session.nonce))
      expect(sixth.status).toBe(429)
      expect(sixth.body).toMatchObject({ ok: false, error: 'link_session_rate_limited' })
      expect(sessionReads()).toBe(readsBefore)
      expect((await sessionRow(session.id)).consumed).toBe(false)

      // The next fixed window admits the same sender again.
      vi.setSystemTime(windowStart + 60_000 + 2_000)
      const secondWindow: number[] = []
      for (let attempt = 0; attempt < ATTEMPTS - 1; attempt += 1) {
        secondWindow.push((await confirm(confirmBody(medium, 'U0SENDER1', wrong))).status)
      }
      expect(secondWindow).toEqual(Array(ATTEMPTS - 1).fill(404))
      const owner = await confirm(confirmBody(medium, 'U0SENDER1', session.nonce))
      expect(owner.status).toBe(200)
      expect((await sessionRow(session.id)).consumed).toBe(true)
    })

    it('counts each sender of a channel on its own', async () => {
      pinToWindowStart()
      const session = await createSession(medium)
      const wrong = otherCode(session.nonce)
      const senders = ['U0S1', 'U0S2', 'U0S3', 'U0S4', 'U0S5']

      for (const sender of senders) {
        const answers: number[] = []
        for (let attempt = 0; attempt < ATTEMPTS + 1; attempt += 1) {
          answers.push((await confirm(confirmBody(medium, sender, wrong))).status)
        }
        expect(answers).toEqual([...Array(ATTEMPTS).fill(404), 429])
        expect(await counterOf(senderKey(HOST, medium, sender))).toBe(ATTEMPTS + 1)
      }

      // Another channel of the same sender is counted apart.
      if (medium === 'slack') {
        const other = await confirm(
          confirmBody(medium, 'U0S1', wrong, { communicationChannelRef: OTHER_SLACK_REF })
        )
        expect(other.status).toBe(404)
        expect(await counterOf(senderKey(HOST, medium, 'U0S1', OTHER_SLACK_REF))).toBe(1)
      }

      // The code owner's confirm in the same window reaches the session.
      const owner = await confirm(confirmBody(medium, 'U0OWNER', session.nonce))
      expect(owner.status).toBe(200)
      expect((await sessionRow(session.id)).consumed).toBe(true)
    })

    it('a limited sender does not spend the Host limit', async () => {
      pinToWindowStart()
      const session = await createSession(medium)
      const wrong = otherCode(session.nonce)

      const admitted: number[] = []
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        admitted.push((await confirm(confirmBody(medium, 'U0SENDER1', wrong))).status)
      }
      expect(admitted).toEqual(Array(ATTEMPTS).fill(404))

      const hostCounterBefore = await counterOf(`code-confirm-host:${HOST}`)
      const channelReadsBefore = communicationChannelReads
      const sessionReadsBefore = sessionReads()
      // Witness: every admitted attempt counted the Host and read the channel.
      expect(hostCounterBefore).toBeGreaterThan(0)
      expect(channelReadsBefore).toBeGreaterThan(0)

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const refused = await confirm(confirmBody(medium, 'U0SENDER1', wrong))
        expect(refused.status).toBe(429)
        expect(refused.body).toMatchObject({ ok: false, error: 'link_session_rate_limited' })
      }
      expect(await counterOf(`code-confirm-host:${HOST}`)).toBe(hostCounterBefore)
      expect(communicationChannelReads).toBe(channelReadsBefore)
      expect(sessionReads()).toBe(sessionReadsBefore)
    })

    it('answers 503 when the limiter cannot count, without reading the session', async () => {
      pinToWindowStart()
      const session = await createSession(medium)
      // Witness: with the limiter counting, the same body reaches the session.
      const admitted = await confirm(confirmBody(medium, 'U0SENDER1', otherCode(session.nonce)))
      expect(admitted.status).toBe(404)
      const readsBefore = sessionReads()
      expect(readsBefore).toBeGreaterThan(0)

      failLimiterStatements = true
      const refused = await confirm(confirmBody(medium, 'U0SENDER1', session.nonce))
      failLimiterStatements = false

      expect(refused.status).toBe(503)
      expect(refused.body).toMatchObject({ error: 'rate_limit_unavailable' })
      expect(sessionReads()).toBe(readsBefore)
      expect((await sessionRow(session.id)).consumed).toBe(false)
    })

    it('a Host that does not own the channel counts in its own sender bucket', async () => {
      pinToWindowStart()
      const session = await createSession(medium)

      const foreign = await confirm(confirmBody(medium, 'U0SENDER1', session.nonce), [OTHER_HOST])
      expect(foreign.status).toBe(403)
      expect(foreign.body).toEqual({ ok: false, error: 'channel_host_not_allowed' })
      expect(sessionReads()).toBe(0)
      expect(await counterOf(senderKey(OTHER_HOST, medium, 'U0SENDER1'))).toBe(1)
      expect(await counterOf(senderKey(HOST, medium, 'U0SENDER1'))).toBeNull()

      const owner = await confirm(confirmBody(medium, 'U0SENDER1', session.nonce))
      expect(owner.status).toBe(200)
      expect(sessionReads()).toBeGreaterThan(0)
      expect(await counterOf(senderKey(HOST, medium, 'U0SENDER1'))).toBe(1)
    })

    it('answers 404 for a channel that does not exist', async () => {
      pinToWindowStart()
      const session = await createSession(medium)

      const unknown = await confirm(
        confirmBody(medium, 'U0SENDER1', session.nonce, {
          communicationChannelRef: `${NS}/missing`,
        })
      )
      expect(unknown.status).toBe(404)
      expect(unknown.body).toEqual({ ok: false, error: 'communication_channel_not_found' })
      expect(sessionReads()).toBe(0)

      // Witness: the same code through its own channel confirms.
      expect((await confirm(confirmBody(medium, 'U0SENDER1', session.nonce))).status).toBe(200)
    })

    it('counts the code confirm requests of a Host on their own', async () => {
      pinToWindowStart()
      const limitedApp = limitedRouteApp()

      // A code that is not six digits is answered 400 once the Host limiter
      // admits the request, and 429 when it refuses it.
      const confirms: Array<{ status: number; body: Record<string, unknown> }> = []
      for (let call = 0; call < 4; call += 1) {
        confirms.push(
          await confirmThrough(limitedApp, [HOST], confirmBody(medium, 'U0SENDER1', 'abc'))
        )
      }
      expect(confirms.map(answer => answer.status)).toEqual([400, 400, 400, 429])
      expect(confirms[0]!.body).toEqual({ ok: false, error: 'invalid_nonce' })
      // Witness: the confirm route's Host limiter ran and refused.
      expect(confirms[3]!.body).toMatchObject({ code: 'rate_limited' })
      expect(sessionReads()).toBe(0)
      expect(await counterOf(senderKey(HOST, medium, 'U0SENDER1'))).toBeNull()

      // The resolve route of the same Host still has its whole limit.
      expect(await resolveStatuses(limitedApp, 3)).toEqual([400, 400, 400])
    })

    it('a request the Host limit refuses has counted its sender, and the code stays valid', async () => {
      const windowStart = pinToWindowStart()
      const limitedApp = limitedRouteApp()
      const session = await createSession(medium)
      const before = await sessionRow(session.id)

      // Confirms with a malformed code fill the Host's confirm limit; each is
      // answered 400 before the Host limiter refuses further confirms.
      const fill: number[] = []
      for (let call = 0; call < 3; call += 1) {
        fill.push(
          (await confirmThrough(limitedApp, [HOST], confirmBody(medium, 'U0SENDER1', 'abc'))).status
        )
      }
      expect(fill).toEqual([400, 400, 400])

      const refused = await confirmThrough(
        limitedApp,
        [HOST],
        confirmBody(medium, 'U0SENDER1', session.nonce)
      )
      expect(refused.status).toBe(429)
      expect(refused.body).toMatchObject({ code: 'rate_limited' })
      // The Host limiter runs after the sender limiter, so the refused request counted its sender.
      expect(await counterOf(senderKey(HOST, medium, 'U0SENDER1'))).toBe(1)
      expect(sessionReads()).toBe(0)
      const after = await sessionRow(session.id)
      expect(after.consumed).toBe(false)
      expect(after.expires_at.getTime()).toBe(before.expires_at.getTime())

      // The code stays valid through the same limited app in the next window.
      vi.setSystemTime(windowStart + 60_000 + 2_000)
      const owner = await confirmThrough(
        limitedApp,
        [HOST],
        confirmBody(medium, 'U0SENDER1', session.nonce)
      )
      expect(owner.status).toBe(200)
      expect((await sessionRow(session.id)).consumed).toBe(true)
    })

    it('confirms a code through a Host whose resolve limit is reached', async () => {
      pinToWindowStart()
      const limitedApp = limitedRouteApp()
      const session = await createSession(medium)

      expect(await resolveStatuses(limitedApp, 3)).toEqual([400, 400, 400])
      // Witness: the resolve limit of the Host is reached.
      expect(await resolveStatuses(limitedApp, 1)).toEqual([429])

      const confirmed = await confirmThrough(
        limitedApp,
        [HOST],
        confirmBody(medium, 'U0SENDER1', session.nonce)
      )
      expect(confirmed.status).toBe(200)
      expect((await sessionRow(session.id)).consumed).toBe(true)
    })
  })

  it('counts the Telegram code confirms of a Host with the other code confirms', async () => {
    pinToWindowStart()
    const limitedApp = limitedRouteApp()

    const telegram: Array<{ status: number; body: Record<string, unknown> }> = []
    for (let call = 0; call < 4; call += 1) {
      telegram.push(await telegramConfirmThrough(limitedApp, 'abc'))
    }
    expect(telegram.map(answer => answer.status)).toEqual([400, 400, 400, 429])
    expect(telegram[0]!.body).toEqual({ error: 'invalid_code' })
    // Witness: the Telegram route's Host limiter ran and refused.
    expect(telegram[3]!.body).toMatchObject({ code: 'rate_limited' })

    // The Slack code confirm route counts against the same Host limit.
    const slack = await confirmThrough(limitedApp, [HOST], confirmBody('slack', 'U0SENDER1', 'abc'))
    expect(slack.status).toBe(429)
    expect(slack.body).toMatchObject({ code: 'rate_limited' })

    // The resolve route of the same Host still has its whole limit.
    expect(await resolveStatuses(limitedApp, 3)).toEqual([400, 400, 400])
  })

  it('counts the Telegram code confirms of a Host with the other code confirms while the limiter counts in memory', async () => {
    pinToWindowStart()
    const limitedApp = limitedRouteApp()
    failLimiterStatements = true
    try {
      const telegram: Array<{ status: number; body: Record<string, unknown> }> = []
      for (let call = 0; call < 4; call += 1) {
        telegram.push(await telegramConfirmThrough(limitedApp, 'abc'))
      }
      expect(telegram.map(answer => answer.status)).toEqual([400, 400, 400, 429])
      expect(telegram[0]!.body).toEqual({ error: 'invalid_code' })
      // Witness: the Telegram route's Host limiter ran and refused.
      expect(telegram[3]!.body).toMatchObject({ code: 'rate_limited' })

      // The Slack code confirm route counts against the same in-memory Host limit.
      const slack = await confirmThrough(
        limitedApp,
        [HOST],
        confirmBody('slack', 'U0SENDER1', 'abc')
      )
      expect(slack.status).toBe(429)
      expect(slack.body).toMatchObject({ code: 'rate_limited' })

      // The resolve route of the same Host still has its whole limit.
      expect(await resolveStatuses(limitedApp, 3)).toEqual([400, 400, 400])
    } finally {
      failLimiterStatements = false
    }
  })

  it.each([
    ['while the limiter counts in PostgreSQL', false],
    ['while the limiter counts in memory', true],
  ] as const)("keeps each Host's code-confirm limit separate %s", async (_label, inMemory) => {
    pinToWindowStart()
    const limitedApp = limitedRouteApp()
    failLimiterStatements = inMemory
    try {
      // A code that is not six digits is answered 400 once the Host limiter
      // admits the request, and 429 when it refuses it.
      const first: Array<{ status: number; body: Record<string, unknown> }> = []
      for (let call = 0; call < 4; call += 1) {
        first.push(
          await confirmThrough(limitedApp, [HOST], confirmBody('slack', 'U0SENDER1', 'abc'))
        )
      }
      expect(first.map(answer => answer.status)).toEqual([400, 400, 400, 429])
      expect(first[0]!.body).toEqual({ ok: false, error: 'invalid_nonce' })
      // Witness: the first Host's confirm limiter ran and refused.
      expect(first[3]!.body).toMatchObject({ code: 'rate_limited' })

      // Another Host in the same window still has its whole confirm limit.
      const other: Array<{ status: number; body: Record<string, unknown> }> = []
      for (let call = 0; call < 3; call += 1) {
        other.push(
          await confirmThrough(limitedApp, [OTHER_HOST], confirmBody('slack', 'U0SENDER1', 'abc'))
        )
      }
      expect(other.map(answer => answer.status)).toEqual([400, 400, 400])
      expect(other[0]!.body).toEqual({ ok: false, error: 'invalid_nonce' })
    } finally {
      failLimiterStatements = false
    }

    if (inMemory) {
      // Witness: the limiter tried PostgreSQL before it counted in memory.
      expect(statements.some(text => text.includes('rate_limit_buckets'))).toBe(true)
      expect(await counterOf(`code-confirm-host:${HOST}`)).toBeNull()
    } else {
      expect(await counterOf(`code-confirm-host:${HOST}`)).toBe(4)
      expect(await counterOf(`code-confirm-host:${OTHER_HOST}`)).toBe(3)
    }
  })

  it('counts the deliveries claim and the pending resolve of a Host against its resolve limit, not its code-confirm limit', async () => {
    pinToWindowStart()
    const limitedApp = limitedRouteApp()

    // A claim without a medium and a pending resolve without a provider
    // identity are answered 400 once the Host limiter admits them, and 429
    // when it refuses them.
    async function claimThrough(host: string) {
      const res = await request(limitedApp)
        .get('/workflow-approval-notifications/deliveries')
        .set('Authorization', `Bearer ${controlToken([host])}`)
      return { status: res.status, body: res.body as Record<string, unknown> }
    }
    async function pendingResolveThrough(host: string) {
      const res = await request(limitedApp)
        .post('/workflow-approvals/pending/resolve')
        .set('Authorization', `Bearer ${controlToken([host])}`)
        .send({})
      return { status: res.status, body: res.body as Record<string, unknown> }
    }

    // The resolve route fills the first Host's resolve limit.
    expect(await resolveStatuses(limitedApp, 3)).toEqual([400, 400, 400])
    // Witness: the resolve limit of the first Host is reached.
    expect(await resolveStatuses(limitedApp, 1)).toEqual([429])
    const claimRefused = await claimThrough(HOST)
    expect(claimRefused.status).toBe(429)
    expect(claimRefused.body).toMatchObject({ code: 'rate_limited' })
    const pendingRefused = await pendingResolveThrough(HOST)
    expect(pendingRefused.status).toBe(429)
    expect(pendingRefused.body).toMatchObject({ code: 'rate_limited' })

    // The code confirms of another Host fill only its code-confirm limit.
    const confirms: number[] = []
    for (let call = 0; call < 4; call += 1) {
      confirms.push(
        (await confirmThrough(limitedApp, [OTHER_HOST], confirmBody('slack', 'U0SENDER1', 'abc')))
          .status
      )
    }
    // Witness: the other Host's confirm limiter ran and refused.
    expect(confirms).toEqual([400, 400, 400, 429])
    const claimAdmitted = await claimThrough(OTHER_HOST)
    expect(claimAdmitted.status).not.toBe(429)
    expect(claimAdmitted).toEqual({
      status: 400,
      body: { error: 'unsupported_notification_medium' },
    })
    const pendingAdmitted = await pendingResolveThrough(OTHER_HOST)
    expect(pendingAdmitted.status).not.toBe(429)
    expect(pendingAdmitted).toEqual({
      status: 400,
      body: { error: 'providerIdentity is required' },
    })
  })

  it('counts one sender across two control-api replicas in one row', async () => {
    pinToWindowStart()
    const session = await createSession('slack')
    const wrong = otherCode(session.nonce)
    const replicaA = routeApp()
    const replicaB = routeApp()

    const answers = await Promise.all(
      Array.from({ length: 2 * ATTEMPTS }, (_unused, index) =>
        confirmThrough(
          index % 2 === 0 ? replicaA : replicaB,
          [HOST],
          confirmBody('slack', 'U0SENDER1', wrong)
        )
      )
    )
    const statuses = answers.map(answer => answer.status).sort()
    expect(statuses).toEqual([...Array(ATTEMPTS).fill(404), ...Array(ATTEMPTS).fill(429)])
    expect(await counterOf(senderKey(HOST, 'slack', 'U0SENDER1'))).toBe(2 * ATTEMPTS)
  })

  describe('sessions', () => {
    async function seedSession(row: {
      medium: string
      code: string
      workspace: string | null
      ref: string | null
      expiresAt?: string
      providerUserId?: string
    }): Promise<string> {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO workflow_approval_medium_challenges
           (id, user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            code_hash, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id`,
        [
          randomUUID(),
          USER_A,
          row.medium,
          row.providerUserId ?? SENTINEL,
          row.workspace,
          row.ref,
          hashOf(row.code),
          new Date(
            (row.expiresAt ? Date.parse(row.expiresAt) : Date.now() + 120_000) - 120_000
          ).toISOString(),
          row.expiresAt ?? new Date(Date.now() + 120_000).toISOString(),
        ]
      )
      return rows[0]!.id
    }

    async function createThroughProfile(targetId: string) {
      testState.externalUserId = USER_A
      const res = await request(app)
        .post('/external/workflow-approval-mediums/link-sessions')
        .send({ medium: 'slack', targetId })
      return { status: res.status, body: res.body as Record<string, unknown> }
    }

    async function sessionCount(): Promise<number> {
      const { rows } = await pool.query<{ n: number }>(
        `${FIXTURE_READ} SELECT count(*)::int AS n FROM workflow_approval_medium_challenges`
      )
      return rows[0]!.n
    }

    it('stores the workspace auth.test reports for a Slack channel that has none configured', async () => {
      const created = await createThroughProfile(encodeSlackTargetId(NS, 'slack-unset'))

      expect(created.status).toBe(202)
      expect(slack.authCalls).toBe(1)
      const row = await sessionRow(String(created.body.linkSessionId))
      expect(row.provider_workspace_id).toBe(AUTH_WORKSPACE)
      expect(row.provider_channel_id).toBe(UNSET_SLACK_REF)
    })

    it('answers 409 and stores no session when auth.test does not report the workspace', async () => {
      slack.authAnswer = { ok: false, error: 'invalid_auth' }

      const refused = await createThroughProfile(encodeSlackTargetId(NS, 'slack-unset'))

      expect(refused.status).toBe(409)
      expect(refused.body).toEqual({ error: 'slack_workspace_unavailable' })
      expect(slack.authCalls).toBe(1)
      expect(await sessionCount()).toBe(0)

      // Witness: a channel with a configured workspace issues a session.
      const created = await createThroughProfile(encodeSlackTargetId(NS, 'slack-a'))
      expect(created.status).toBe(202)
      expect(await sessionCount()).toBe(1)
    })

    it.each([
      [
        'without a workspace',
        { workspace: null, ref: SLACK_REF },
        'link_session_workspace_mismatch',
      ],
      [
        'without a channel ref',
        { workspace: WORKSPACE, ref: null },
        'link_session_channel_mismatch',
      ],
      [
        'of another channel',
        { workspace: WORKSPACE, ref: OTHER_SLACK_REF },
        'link_session_channel_mismatch',
      ],
    ] as const)(
      'refuses a Slack session %s and does not consume it',
      async (_label, row, error) => {
        const refusedId = await seedSession({ medium: 'slack', code: '424242', ...row })

        const refused = await confirm(confirmBody('slack', 'U0SENDER1', '424242'))
        expect(refused.status).toBe(409)
        expect(refused.body).toEqual({ ok: false, error })
        expect((await sessionRow(refusedId)).consumed).toBe(false)

        // Witness: a valid session confirms in the same test.
        const valid = await createSession('slack')
        expect((await confirm(confirmBody('slack', 'U0SENDER2', valid.nonce))).status).toBe(200)
        expect((await sessionRow(valid.id)).consumed).toBe(true)
      }
    )

    it('refuses a Teams code sent from another tenant and does not consume it', async () => {
      const session = await createSession('teams')

      const refused = await confirm(
        confirmBody('teams', 'U0SENDER1', session.nonce, { providerWorkspaceId: OTHER_TENANT })
      )
      expect(refused.status).toBe(409)
      expect(refused.body).toEqual({ ok: false, error: 'link_session_workspace_mismatch' })
      expect((await sessionRow(session.id)).consumed).toBe(false)

      const valid = await confirm(confirmBody('teams', 'U0SENDER1', session.nonce))
      expect(valid.status).toBe(200)
      expect((await sessionRow(session.id)).consumed).toBe(true)
    })

    it('drops the reply setting stored on a Teams conversation when a code links it', async () => {
      const session = await createSession('teams')

      const linked = await confirm(confirmBody('teams', 'U0SENDER1', session.nonce))

      expect(linked.status).toBe(200)
      expect(linked.body).not.toHaveProperty('replyInThreads')
      const groups = channels.get(TEAMS_REF)!.teams as Array<Record<string, unknown>>
      expect(groups).toHaveLength(1)
      // Witness: the association was written for the sender.
      expect(groups[0]!.userIds).toEqual(['29:U0SENDER1'])
      expect(groups[0]).toMatchObject({ channelId: TEAMS_CONV, tenantId: TENANT })
      expect(groups[0]).not.toHaveProperty('replyInThreads')
    })

    it('deletes only Slack and Teams sessions expired more than a day ago when a session is created', async () => {
      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
      const oldSlack = await seedSession({
        medium: 'slack',
        code: '111111',
        workspace: WORKSPACE,
        ref: SLACK_REF,
        expiresAt: hoursAgo(25),
      })
      const oldTeams = await seedSession({
        medium: 'teams',
        code: '222222',
        workspace: TENANT,
        ref: TEAMS_REF,
        expiresAt: hoursAgo(25),
      })
      const recentSlack = await seedSession({
        medium: 'slack',
        code: '333333',
        workspace: WORKSPACE,
        ref: SLACK_REF,
        expiresAt: hoursAgo(1),
      })
      const oldTelegram = await seedSession({
        medium: 'telegram',
        code: '444444',
        workspace: null,
        ref: null,
        expiresAt: hoursAgo(25),
      })

      const created = await createSession('slack')

      const { rows } = await pool.query<{ id: string }>(
        `${FIXTURE_READ} SELECT id FROM workflow_approval_medium_challenges ORDER BY id`
      )
      expect(rows.map(row => row.id).sort()).toEqual([created.id, recentSlack, oldTelegram].sort())
      expect(rows.map(row => row.id)).not.toContain(oldSlack)
      expect(rows.map(row => row.id)).not.toContain(oldTeams)
    })
  })
})
