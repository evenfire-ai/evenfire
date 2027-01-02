/**
 * Who may connect an OAuth account, at the authorize URL and at the provider's
 * callback, against a real Postgres and a real gateway. A personal account may
 * be connected by whoever enters an agent whose Context enables the server,
 * directly or through any of their active teams, or is granted that Context
 * directly; a shared one, only through direct grants. And what each read that
 * fails, or never answers, does to that.
 *
 * Grants and memberships are written by the production writers and Context
 * allowlists by the production allowlist writer. The provider's token endpoint is
 * stubbed.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.mcpOauth.consentUnion.realPostgres.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { setTeamAgents } from '../src/services/directory/agentAccess.js'
import { setTeamContexts } from '../src/services/directory/contextAccess.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import { createTeamForUser } from '../src/services/directory/teams.js'
import {
  seedActiveMember,
  seedAgentHost,
  seedAllowlistedContext,
  seedControlAdmin,
} from './fixtures/contextAllowlist.js'
import { unansweredReads } from './helpers/accessCatalogCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'
import { MockGateway } from './mockGateway.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => current().query(text, values),
    connect: () => current().connect(),
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: (work: Parameters<typeof actual.withTransaction>[0]) =>
      actual.withTransaction(work, current()),
  }
})

vi.mock('../src/services/rateLimiterService.js', () => ({
  checkAndIncrement: vi.fn().mockResolvedValue({
    allowed: true,
    backendAvailable: true,
    remaining: 59,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
  }),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

const PERSONAL = 'personal-drive'
const SHARED = 'shared-drive'
const CLIENT = 'google-drive'
const SECRET_NAME = 'google-creds'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'

/** `ctx` enables both servers and `ctx-other` none. */
const CONTEXTS = { ctx: [PERSONAL, SHARED], 'ctx-other': [] as string[] }
const HOSTS = { agent: 'ctx', 'agent-2': 'ctx', 'agent-other': 'ctx-other' }

type Account = 'personal' | 'shared'
interface Grants {
  agents?: string[]
  contexts?: string[]
  team?: { agents?: string[]; contexts?: string[] }
}
const DENIED = { status: 403, error: 'context_membership_denied' }
const OK = { status: 200, error: undefined }

const fails = (status: number) => (response: ServerResponse) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ kind: 'Status', code: status, message: 'injected' }))
}
describeRealPostgres('who may connect an OAuth account (real Postgres)', () => {
  const database = `control_api_consent_union_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const originalCallbackBaseUrl = config.oauthCallbackBaseUrl
  let adminPool: Pool
  let dbPool: Pool
  let operator: string
  let app: Express
  let personalServer: object
  let fetchSpy: ReturnType<typeof vi.spyOn>

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    dbPool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    config.oauthCallbackBaseUrl = 'https://control.example.com'

    await kube.start()
    // Built on the gateway fake, where the fixtures and their writers work, and copied.
    const source = new MockGateway()
    const copy = async (plural: 'contexts' | 'hosts', name: string, namespace: string) =>
      kube.put(plural, namespace, {
        ...((await source.getResource(plural, name, namespace)) as object),
      })
    for (const [name, servers] of Object.entries(CONTEXTS)) {
      await seedAllowlistedContext(source, name, servers, config.contextsNamespace)
      await copy('contexts', name, config.contextsNamespace)
    }
    for (const [name, contextRef] of Object.entries(HOSTS)) {
      await seedAgentHost(source, name, contextRef)
      await copy('hosts', name, config.hostsNamespace)
    }
    // Hand-written: no exported producer builds McpServer CRs.
    for (const [name, grantScope] of [
      [PERSONAL, 'user'],
      [SHARED, 'context'],
    ]) {
      const server = {
        metadata: { name, namespace: config.mcpServersNamespace, uid: randomUUID() },
        spec: {
          transport: { type: 'streamableHttp', url: `https://${name}.example.com/mcp` },
          auth: { type: 'oauth' },
          oauth: {
            id: CLIENT,
            provider: 'google',
            clientIdRef: { name: SECRET_NAME, key: 'client-id' },
            clientSecretRef: { name: SECRET_NAME, key: 'client-secret' },
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
            grantScope,
          },
        },
      }
      kube.put('mcpservers', config.mcpServersNamespace, server)
      if (name === PERSONAL) personalServer = server
    }
    kube.put('secrets', config.mcpServersNamespace, {
      metadata: { name: SECRET_NAME, namespace: config.mcpServersNamespace },
      data: {
        'client-id': Buffer.from('GOOGLE_CLIENT_ID').toString('base64'),
        'client-secret': Buffer.from('GOOGLE_CLIENT_SECRET').toString('base64'),
      },
    })
    app = createApp(gatewayTo(kube))
  }, 120_000)

  afterAll(async () => {
    try {
      config.oauthCallbackBaseUrl = originalCallbackBaseUrl
      await kube.close()
      if (dbPool) await endPoolAndWaitForClients(dbPool)
      testDb.pool = undefined
      if (adminPool) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await dbPool.query('DELETE FROM oauth_grants')
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input) !== TOKEN_ENDPOINT) throw new Error(`unexpected fetch ${String(input)}`)
      return Response.json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
    })
  })

  afterEach(() => {
    kube.resetAnswers()
    fetchSpy.mockRestore()
  })

  async function seedUser(grants: Grants): Promise<{ userId: string; teamId: string }> {
    const userId = await seedActiveMember(db(), grants)
    const { id: teamId } = await createTeamForUser(
      await seedActiveMember(db(), {}),
      `team-${randomUUID()}`
    )
    await addMemberToTeam(teamId, userId, operator)
    await setTeamAgents(teamId, grants.team?.agents ?? [], operator)
    await setTeamContexts(teamId, grants.team?.contexts ?? [], operator)
    return { userId, teamId }
  }

  const bodyFor = (userId: string, account: Account) =>
    account === 'personal'
      ? { mcpServerName: PERSONAL, userId }
      : { mcpServerName: SHARED, userId, contextId: 'ctx' }
  const internal = (call: request.Test) =>
    call.set({
      authorization: `Bearer ${config.internalServiceTokens['rpc-proxy']}`,
      'x-service-token': 'rpc-proxy',
    })
  const requestUrl = (userId: string, account: Account) =>
    internal(request(app).post('/api/v1/internal/mcp-oauth/authorize-url')).send(
      bodyFor(userId, account)
    )
  const answerOf = (response: request.Response) => ({
    status: response.status,
    error: response.body?.error as unknown,
  })

  /** The answer to asking for the URL. */
  const mint = async (userId: string, account: Account) =>
    answerOf(await requestUrl(userId, account))

  /** The callback of a URL the user was given, ready to be sent later. */
  async function pendingCallback(userId: string, account: Account) {
    const response = await requestUrl(userId, account)
    if (response.status !== 200) throw new Error(`mint ${response.status} ${response.text}`)
    const authorizeUrl = new URL(response.body.authorizeUrl as string)
    const path = new URL(authorizeUrl.searchParams.get('redirect_uri')!).pathname
    const state = authorizeUrl.searchParams.get('state')
    return async () => answerOf(await request(app).get(path).query({ code: 'CODE', state }))
  }

  const storedGrants = async () =>
    (await dbPool.query('SELECT recipe_name, user_id::text, context_id FROM oauth_grants')).rows

  async function expectNothingConnected(): Promise<void> {
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(await storedGrants()).toEqual([])
  }

  const timed = async <T>(work: () => Promise<T>) => {
    const startedAt = performance.now()
    return { answer: await work(), elapsedMs: performance.now() - startedAt }
  }

  it.each<[string, Grants, Record<Account, boolean>]>([
    ['an agent of the user', { agents: ['agent'] }, { personal: true, shared: true }],
    ['a Context of the user', { contexts: ['ctx'] }, { personal: true, shared: true }],
    ['an agent of a team', { team: { agents: ['agent'] } }, { personal: true, shared: false }],
    [
      'a Context of a team, without an agent',
      { team: { contexts: ['ctx'] } },
      { personal: false, shared: false },
    ],
    [
      'an agent of a team whose Context does not enable the server',
      { team: { agents: ['agent-other'], contexts: ['ctx'] } },
      { personal: false, shared: false },
    ],
    [
      'an agent that no longer exists',
      { agents: ['agent-gone'], team: { agents: ['agent-gone-2'] } },
      { personal: false, shared: false },
    ],
    ['nothing', {}, { personal: false, shared: false }],
  ])('through %s', async (_name, grants, allowed) => {
    const { userId } = await seedUser(grants)
    for (const account of ['personal', 'shared'] as const) {
      await dbPool.query('DELETE FROM oauth_grants')
      if (!allowed[account]) {
        expect({ account, ...(await mint(userId, account)) }).toEqual({ account, ...DENIED })
        expect(await storedGrants()).toEqual([])
        continue
      }
      const callback = await pendingCallback(userId, account)
      expect({ account, ...(await callback()) }).toEqual({ account, ...OK })
      expect(await storedGrants()).toEqual([
        account === 'personal'
          ? expect.objectContaining({ recipe_name: PERSONAL, user_id: userId })
          : expect.objectContaining({ recipe_name: SHARED, context_id: 'ctx' }),
      ])
    }
  })

  it('refuses the callback, for both accounts, of a user whose access became that of a former or team-only member', async () => {
    const leavesTeam = await seedUser({ team: { agents: ['agent'] } })
    const teamLosesAgent = await seedUser({ team: { agents: ['agent'] } })
    const callbacks = [
      await pendingCallback(leavesTeam.userId, 'personal'),
      await pendingCallback(teamLosesAgent.userId, 'personal'),
    ]
    await softDeleteMember(leavesTeam.teamId, leavesTeam.userId, operator)
    await setTeamAgents(teamLosesAgent.teamId, [], operator)

    const keepsTeamOnly = await seedUser({ agents: ['agent'], team: { agents: ['agent'] } })
    callbacks.push(await pendingCallback(keepsTeamOnly.userId, 'shared'))
    await dbPool.query('DELETE FROM user_agents WHERE user_id = $1', [keepsTeamOnly.userId])

    for (const callback of callbacks) expect(await callback()).toEqual(DENIED)
    await expectNothingConnected()
  })

  const disconnect = async (userId: string, account: Account) =>
    answerOf(
      await internal(request(app).delete('/api/v1/internal/mcp-oauth/grant')).send(
        bodyFor(userId, account)
      )
    )

  it('disconnects as before: anyone their own account, only direct access a shared one', async () => {
    const { userId } = await seedUser({ team: { agents: ['agent'] } })
    const direct = await seedUser({ agents: ['agent'] })
    await (
      await pendingCallback(userId, 'personal')
    )()
    await (
      await pendingCallback(direct.userId, 'shared')
    )()

    expect(await disconnect(userId, 'shared')).toMatchObject({ status: 403 })
    expect(await storedGrants()).toHaveLength(2)
    expect(await disconnect(userId, 'personal')).toMatchObject({ status: 204 })
    expect(await disconnect(direct.userId, 'shared')).toMatchObject({ status: 204 })
    expect(await storedGrants()).toEqual([])
  })

  describe('with a Host that cannot be read', () => {
    it.each<[string, Account, Grants]>([
      ['of a team', 'personal', { agents: ['agent'], team: { agents: ['agent-2'] } }],
      ['of the user', 'personal', { agents: ['agent-2'], team: { agents: ['agent'] } }],
      ['of the user', 'shared', { agents: ['agent', 'agent-2'] }],
    ])('%s, another agent still connects the %s account', async (_whose, account, grants) => {
      const { userId } = await seedUser(grants)
      const callback = await pendingCallback(userId, account)
      kube.answerReadOf('hosts', 'agent-2', fails(500))
      expect(await mint(userId, account)).toEqual(OK)
      expect(await callback()).toEqual(OK)
    })

    // A 403 is the apiserver refusing control-api, never an answer about the user.
    it.each<[number, Account, Grants]>([
      [500, 'personal', { team: { agents: ['agent'] } }],
      [403, 'personal', { team: { agents: ['agent'] } }],
      [500, 'personal', { agents: ['agent-other'], team: { agents: ['agent'] } }],
      [403, 'shared', { agents: ['agent'] }],
    ])(
      'answered with %i and nothing else that allows the %s account, fails with 500',
      async (status, account, grants) => {
        const { userId } = await seedUser(grants)
        const callback = await pendingCallback(userId, account)
        kube.answerReadOf('hosts', 'agent', fails(status))
        expect(await mint(userId, account)).toMatchObject({ status: 500 })
        expect(await callback()).toMatchObject({ status: 500 })
        await expectNothingConnected()

        kube.resetAnswers()
        expect(await callback()).toEqual(OK)
      }
    )

    it('does not read the agents of the teams for a shared account', async () => {
      const { userId } = await seedUser({ team: { agents: ['agent'] } })
      kube.answerReadOf('hosts', 'agent', fails(500))
      const before = kube.requests.length
      expect(await mint(userId, 'shared')).toEqual(DENIED)
      expect(kube.requests.slice(before).filter(read => read.plural === 'hosts')).toEqual([])
    })
  })

  describe('with the server or its Secret that cannot be read', () => {
    /** A user with a personal account connected, and what they can ask for. */
    async function connectedUser() {
      const { userId } = await seedUser({ agents: ['agent'] })
      await (
        await pendingCallback(userId, 'personal')
      )()
      const callback = await pendingCallback(userId, 'personal')
      fetchSpy.mockClear()
      return {
        url: () => mint(userId, 'personal'),
        callback,
        disconnect: () => disconnect(userId, 'personal'),
      }
    }

    it.each([403, 500])('answered with %i, fails with 500 and changes nothing', async status => {
      const { url, callback, disconnect } = await connectedUser()
      kube.answerReadOf('mcpservers', PERSONAL, fails(status))
      for (const ask of [url, callback, disconnect]) {
        expect(await ask()).toEqual({ status: 500, error: 'Internal Server Error' })
      }
      kube.resetAnswers()
      kube.answerReadOf('secrets', SECRET_NAME, fails(status))
      for (const ask of [url, callback]) {
        expect(await ask()).toEqual({ status: 500, error: 'Internal Server Error' })
      }
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(await storedGrants()).toHaveLength(1)

      kube.resetAnswers()
      expect(await callback()).toEqual(OK)
    })

    it('that does not exist, says so', async () => {
      const { url, callback, disconnect } = await connectedUser()
      kube.answerReadOf('mcpservers', PERSONAL, fails(404))
      for (const ask of [url, callback, disconnect]) {
        expect(await ask()).toEqual({ status: 404, error: 'server_not_found' })
      }
      kube.resetAnswers()
      kube.answerReadOf('secrets', SECRET_NAME, fails(404))
      for (const ask of [url, callback]) {
        expect(await ask()).toEqual({ status: 503, error: 'integration_not_configured' })
      }
      expect(await storedGrants()).toHaveLength(1)
    })

    it('fails with 500 when only the second read of the server for the URL is refused', async () => {
      const { url } = await connectedUser()
      const reads = () => kube.requests.filter(read => read.plural === 'mcpservers').length
      const before = reads()
      kube.answerReadOf('mcpservers', PERSONAL, response => {
        if (reads() > before + 1) return fails(403)(response)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(personalServer))
      })
      expect(await url()).toEqual({ status: 500, error: 'Internal Server Error' })
      expect(reads()).toBe(before + 2)
    })
  })

  describe('with a read that never answers', () => {
    // Between an answer that waits for nothing and one that waits for the deadline of 5 s.
    const IMMEDIATE_MS = 4_000
    // Below two deadlines in a row.
    const ONE_DEADLINE_MS = 9_500

    const { waiting, answer: neverAnswers } = unansweredReads()
    afterEach(() => waiting.clear())

    /** And the read is abandoned, not left open against the apiserver. */
    async function expectFailsAtTheDeadline(work: () => Promise<{ status: number }>) {
      const { answer, elapsedMs } = await timed(() =>
        Promise.race([
          work(),
          new Promise<{ status: string }>(resolve =>
            setTimeout(() => resolve({ status: 'no answer' }), ONE_DEADLINE_MS)
          ),
        ])
      )
      expect(answer.status).toBe(500)
      expect(elapsedMs).toBeGreaterThan(4_900)
      expect(elapsedMs).toBeLessThan(ONE_DEADLINE_MS)
      await vi.waitFor(() => expect(waiting.size).toBe(0), { timeout: 5_000 })
    }

    it('does not wait for the Host of a team when the agent of the user allows', async () => {
      const { userId } = await seedUser({ agents: ['agent'], team: { agents: ['agent-2'] } })
      const callback = await pendingCallback(userId, 'personal')
      kube.answerReadOf('hosts', 'agent-2', neverAnswers)
      for (const work of [() => mint(userId, 'personal'), callback]) {
        const { answer, elapsedMs } = await timed(work)
        expect(answer).toEqual(OK)
        expect(elapsedMs).toBeLessThan(IMMEDIATE_MS)
      }
    }, 30_000)

    it.each([
      ['the only Host', 'hosts', 'agent'],
      ['the list of Contexts', 'contexts', null],
    ])(
      'fails with 500 once %s is past its deadline',
      async (_name, plural, name) => {
        const { userId } = await seedUser({ team: { agents: ['agent'] } })
        const callback = await pendingCallback(userId, 'personal')
        kube.answerReadOf(plural, name, neverAnswers)
        await expectFailsAtTheDeadline(() => mint(userId, 'personal'))
        await expectFailsAtTheDeadline(callback)
        await expectNothingConnected()
      },
      30_000
    )

    it('fails with 500 once the server is past its deadline, for the URL, the callback and the disconnect', async () => {
      const { userId } = await seedUser({ agents: ['agent'] })
      const callback = await pendingCallback(userId, 'personal')
      kube.answerReadOf('mcpservers', PERSONAL, neverAnswers)
      await Promise.all(
        [() => mint(userId, 'personal'), callback, () => disconnect(userId, 'personal')].map(
          expectFailsAtTheDeadline
        )
      )
      await expectNothingConnected()
    }, 30_000)

    it('fails with 500 once the Secret is past its deadline, for the URL and the callback', async () => {
      const { userId } = await seedUser({ agents: ['agent'] })
      const callback = await pendingCallback(userId, 'personal')
      kube.answerReadOf('secrets', SECRET_NAME, neverAnswers)
      await Promise.all([() => mint(userId, 'personal'), callback].map(expectFailsAtTheDeadline))
      await expectNothingConnected()
    }, 30_000)

    it('fails with 500 once the Context of a shared account is past its deadline', async () => {
      const { userId } = await seedUser({ agents: ['agent'] })
      kube.answerReadOf('contexts', 'ctx', neverAnswers)
      await expectFailsAtTheDeadline(() => mint(userId, 'shared'))
    }, 30_000)

    it('fails with 500 once the grants of the user are past their deadline', async () => {
      const { userId } = await seedUser({ agents: ['agent'] })
      const blocker = await dbPool.connect()
      try {
        await blocker.query('BEGIN')
        await blocker.query('LOCK TABLE team_agents IN ACCESS EXCLUSIVE MODE')
        await expectFailsAtTheDeadline(() => mint(userId, 'personal'))
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
      }
    }, 30_000)
  })
})
