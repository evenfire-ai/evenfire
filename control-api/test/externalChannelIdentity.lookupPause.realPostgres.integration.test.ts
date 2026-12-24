import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import {
  disableCommunicationChannelAccounts,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import {
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type TeamsBotConnectorFake,
  type TeamsFakeAnswer,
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
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The pause of a channel's email lookups as a sender meets it, on real
// PostgreSQL: a message of an unlinked sender, and a message of a member whose
// email link is due for its daily check. Slack is a local HTTP server and Teams
// a fake at `fetch`; both record every request.
//
// A pause ends by the database's `now()`, so a test expires it with a statement
// that leaves `updated_at` alone, the value a probe's claim compares. The cached
// `auth.test` answer ends by the process clock, which `advanceProcessClock`
// moves. Every channel gets its own bot token, because that cache is per token.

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

const NS = TEAMS_FIXTURE.namespace
const HOST = TEAMS_FIXTURE.hostRef
const WORKSPACE = 'T0CONTRACT1'
const OTHER_WORKSPACE = 'T0OTHERTEAM'
const ALL_SCOPES = 'users:read,users:read.email'
const WAIT_TIMEOUT_MS = 5000

const LOOKUP_FAILED = { ok: false, status: 502, error: 'email_lookup_failed' }
const PERMISSION_MISSING = { ok: false, status: 403, error: 'lookup_permission_missing' }
const NOT_FOUND = { ok: false, status: 404, error: 'medium_account_not_found' }

// The `users.info` users of the shared contract table, by row name.
const ACCOUNT_KINDS = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../tests/contracts/slack-user-account-kinds.json', import.meta.url)),
    'utf8'
  )
) as { rows: Array<{ name: string; user: { profile: Record<string, unknown> } }> }

function slackUser(kind: string, id: string | null, email: string | null) {
  const row = ACCOUNT_KINDS.rows.find(candidate => candidate.name === kind)
  if (!row) throw new Error(`no Slack account kind named ${kind}`)
  return {
    ...row.user,
    id,
    profile: { ...row.user.profile, ...(email === null ? {} : { email }) },
  }
}

type SlackAnswer =
  | { kind: 'user'; email: string | null; account?: string }
  | { kind: 'status'; status: number; retryAfter?: string }
  /** HTTP 200 with `ok: false` and the Slack error code. */
  | { kind: 'error'; error: string }
  | { kind: 'destroy' }
  | { kind: 'hang' }

type SlackMethod = 'auth.test' | 'users.info'

type SlackBot = {
  scopes: string
  teamId: string
  /** Null: `auth.test` succeeds with the scopes and the team above. */
  authFailure: Exclude<SlackAnswer, { kind: 'user' }> | null
  /** Null: `users.info` answers per user. */
  usersFailure: Exclude<SlackAnswer, { kind: 'user' }> | null
  users: Map<string, SlackAnswer>
}

type SlackRequest = { method: string; token: string; user: string | null }

type SlackHold = {
  token: string
  method: SlackMethod
  user: string | null
  waiting: Array<() => void>
}

type Channel = { name: string; ref: string; bot: SlackBot; token: string }

type PauseRow = {
  ref: string
  medium: string
  cause: string
  /** `paused_until - updated_at`: a new pause takes both from one `now()`. */
  seconds: number
  pausedUntil: string
  updatedAt: string
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

async function waitUntil(what: string, reached: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (!(await reached())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describeRealPostgres(
  'External channel sender resolve with paused lookups (real PostgreSQL)',
  () => {
    let adminPool: Pool
    let pool: Pool
    let database: string
    let previousRoot: string
    let slackOrigin: string
    let closeSlack: () => Promise<void>
    let gatewayFake: TeamsGatewayFake
    let botFake: TeamsBotConnectorFake
    const realFetch = globalThis.fetch

    const bots = new Map<string, SlackBot>()
    const slackRequests: SlackRequest[] = []
    const holds: SlackHold[] = []

    async function answerSlack(entry: SlackRequest, res: ServerResponse): Promise<void> {
      const hold = holds.find(
        candidate =>
          candidate.token === entry.token &&
          candidate.method === entry.method &&
          (candidate.user === null || candidate.user === entry.user)
      )
      if (hold) await new Promise<void>(release => hold.waiting.push(release))
      if (res.destroyed) return

      const bot = bots.get(entry.token)
      // A status no assertion expects: an unknown token or user is a test mistake.
      if (!bot) return void res.writeHead(418).end('{}')
      const answer: SlackAnswer | null | undefined =
        entry.method === 'auth.test'
          ? bot.authFailure
          : (bot.usersFailure ?? bot.users.get(entry.user ?? ''))
      if (answer === undefined) return void res.writeHead(418).end('{}')
      if (answer?.kind === 'destroy') return void res.socket?.destroy()
      if (answer?.kind === 'hang') return
      if (answer?.kind === 'status') {
        res.writeHead(answer.status, {
          'content-type': 'application/json',
          ...(answer.retryAfter === undefined ? {} : { 'retry-after': answer.retryAfter }),
        })
        return void res.end('{}')
      }
      if (answer?.kind === 'error') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return void res.end(JSON.stringify({ ok: false, error: answer.error }))
      }
      if (answer === null) {
        res.writeHead(200, { 'content-type': 'application/json', 'x-oauth-scopes': bot.scopes })
        return void res.end(
          JSON.stringify({
            ok: true,
            user_id: 'U0BOT1',
            team_id: bot.teamId,
            bot_id: 'B0FIXTURE01',
          })
        )
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          user: slackUser(
            answer.account ?? 'full member with four false flags',
            entry.user,
            answer.email
          ),
        })
      )
    }

    beforeAll(async () => {
      adminPool = new Pool({ connectionString: adminUrl })
      database = `ecilookup_${randomBytes(6).toString('hex')}`
      await adminPool.query(`CREATE DATABASE "${database}"`)
      pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
      testState.databasePool = pool
      await initDb({ connect: () => pool.connect() })

      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://fake.invalid')
        const entry = {
          method: url.pathname.split('/').pop() ?? '',
          token: String(req.headers.authorization ?? '').replace(/^Bearer /, ''),
          user: url.searchParams.get('user'),
        }
        slackRequests.push(entry)
        req.resume()
        void answerSlack(entry, res)
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      slackOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      previousRoot = config.workflowApprovalSlackApiRoot
      config.workflowApprovalSlackApiRoot = `${slackOrigin}/api`
      closeSlack = () => {
        server.closeAllConnections()
        return new Promise(resolve => server.close(() => resolve()))
      }
    })

    afterAll(async () => {
      try {
        config.workflowApprovalSlackApiRoot = previousRoot
        await closeSlack?.()
        if (pool) await endPoolAndWaitForClients(pool)
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      } finally {
        await adminPool?.end()
      }
    })

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE external_channel_lookup_pauses, external_channel_identities,
                external_channel_unmatched_senders, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, user_notification_preferences,
                rate_limit_buckets, user_agents, users CASCADE`
      )
      bots.clear()
      slackRequests.length = 0
      holds.length = 0
      gatewayFake = createTeamsGatewayFake()
      // The Teams fake replaces the global `fetch` and refuses any other host.
      botFake = createTeamsBotConnectorFake()
      const teamsFetch = botFake.fetchMock
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).startsWith(slackOrigin) ? realFetch(input, init) : teamsFetch(input, init)
      )
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      expect(botFake.calls.unexpected).toEqual([])
    })

    // --- fixtures -------------------------------------------------------------

    async function insertUser(email: string): Promise<string> {
      const id = randomUUID()
      await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'pause fixture')`, [
        id,
        email,
      ])
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
      return id
    }

    /**
     * A channel with its own bot. `medium: 'both'` carries a Slack and a Teams bot,
     * so one channel ref has a pause per medium.
     */
    function addChannel(
      name: string,
      users: string[] = [],
      options: { token?: string; medium?: 'slack' | 'teams' | 'both' } = {}
    ): Channel {
      const medium = options.medium ?? 'slack'
      const token = options.token ?? `xoxb-fixture-${randomUUID()}`
      const secretName = `cc-${name}-credentials`
      const shared = { name, secretName, accessUsers: users }
      const slack = slackFixtureChannel({ ...shared, workspaceId: WORKSPACE })
      const teams = teamsFixtureChannel(shared)
      const both = {
        ...teams,
        spec: { ...(teams.spec as object), ...(slack.spec as object) },
      } as typeof teams
      gatewayFake.setChannel(medium === 'slack' ? slack : medium === 'teams' ? teams : both)
      gatewayFake.setSecret(NS, secretName, {
        ...(medium === 'teams' ? {} : slackFixtureSecretData(token as never)),
        ...(medium === 'slack' ? {} : teamsFixtureSecretData()),
      })
      const bot = bots.get(token) ?? {
        scopes: ALL_SCOPES,
        teamId: WORKSPACE,
        authFailure: null,
        usersFailure: null,
        users: new Map<string, SlackAnswer>(),
      }
      bots.set(token, bot)
      return { name, ref: `${NS}/${name}`, bot, token }
    }

    function target(channel: Channel) {
      return {
        hostRef: HOST,
        communicationChannelNamespace: NS,
        communicationChannelName: channel.name,
      }
    }

    function slackMessage(channel: Channel, sender: string) {
      return resolveExternalChannelSender(
        {
          providerUserId: sender,
          providerWorkspaceId: WORKSPACE,
          providerDirectoryUserId: null,
          serviceUrl: null,
          providerChannelId: `D0${sender}`,
          providerChannelType: 'im',
          providerTarget: target(channel),
        },
        { gateway: gatewayFake.gateway },
        slackChannelMediumAdapter
      )
    }

    function teamsMessage(channel: Channel, objectId: string) {
      const identity = teamsReaderMessageIdentity({
        senderId: `29:${objectId}`,
        directoryUserId: objectId,
      })
      return resolveExternalChannelSender(
        {
          providerUserId: identity.providerUserId,
          providerWorkspaceId: identity.providerWorkspaceId,
          providerDirectoryUserId: identity.providerDirectoryUserId ?? null,
          serviceUrl: identity.serviceUrl,
          providerChannelId: identity.providerChannelId,
          providerChannelType: identity.providerChannelType,
          providerTarget: target(channel),
        },
        { gateway: gatewayFake.gateway },
        teamsChannelMediumAdapter
      )
    }

    /** The Bot Connector's member answer for the object id each request asks for. */
    function teamsMembers(emailOf: Record<string, string>) {
      botFake.setMemberAnswer(
        (info): TeamsFakeAnswer => ({
          kind: 'json',
          status: 200,
          body: {
            aadObjectId: info.askedObjectId,
            tenantId: TEAMS_FIXTURE.tenantId,
            userPrincipalName: emailOf[info.askedObjectId] ?? 'nobody@example.test',
            email: emailOf[info.askedObjectId] ?? 'nobody@example.test',
            userRole: 'user',
          },
        })
      )
    }

    /** An active email link whose last check is two days old. */
    async function insertDueLink(params: {
      userId: string
      medium: 'slack' | 'teams'
      account: string
    }): Promise<void> {
      await pool.query(
        `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
       VALUES ($1, $2, $3, $4, 'email', now() - interval '2 days')`,
        [
          params.userId,
          params.medium,
          params.medium === 'slack' ? WORKSPACE : TEAMS_FIXTURE.tenantId,
          params.account,
        ]
      )
    }

    async function links() {
      const { rows } = await pool.query(
        `SELECT user_id AS "userId", origin, disabled_at IS NULL AS active,
              email_checked_at > now() - interval '1 day' AS "checkedToday"
         FROM external_channel_identities ORDER BY created_at, id`
      )
      return rows as Array<{
        userId: string
        origin: string
        active: boolean
        checkedToday: boolean | null
      }>
    }

    function dueLinkOf(userId: string) {
      return { userId, origin: 'email', active: true, checkedToday: false }
    }

    function checkedLinkOf(userId: string) {
      return { userId, origin: 'email', active: true, checkedToday: true }
    }

    async function rememberedSenders(): Promise<string[]> {
      const { rows } = await pool.query<{ account: string }>(
        `SELECT communication_channel_ref || ' ' || provider_account_id AS account
         FROM external_channel_unmatched_senders ORDER BY 1`
      )
      return rows.map(row => row.account)
    }

    async function pauses(): Promise<PauseRow[]> {
      const { rows } = await pool.query(
        `SELECT communication_channel_ref AS ref, medium, cause,
              extract(epoch FROM paused_until - updated_at)::float8 AS seconds,
              paused_until::text AS "pausedUntil", updated_at::text AS "updatedAt"
         FROM external_channel_lookup_pauses ORDER BY communication_channel_ref, medium`
      )
      return rows as PauseRow[]
    }

    async function expirePause(
      channel: Channel,
      medium: 'slack' | 'teams' = 'slack'
    ): Promise<void> {
      const expired = await pool.query(
        `UPDATE external_channel_lookup_pauses SET paused_until = now() - interval '1 second'
        WHERE communication_channel_ref = $1 AND medium = $2`,
        [channel.ref, medium]
      )
      expect(expired.rowCount).toBe(1)
    }

    function advanceProcessClock(ms: number): void {
      const now = Date.now.bind(Date)
      vi.spyOn(Date, 'now').mockImplementation(() => now() + ms)
    }

    function slackCalls(channel: Channel, method?: SlackMethod): number {
      return slackRequests.filter(
        entry => entry.token === channel.token && (method === undefined || entry.method === method)
      ).length
    }

    /** Every provider request and every Secret read so far. */
    function externalReads() {
      return {
        slack: slackRequests.length,
        teamsToken: botFake.calls.token.length,
        teamsMember: botFake.calls.member.length,
        secrets: gatewayFake.getSecretCalls.length,
      }
    }

    /** Holds the answers of one Slack method until each one is released. */
    function holdSlack(
      channel: Channel,
      method: SlackMethod,
      user: string | null = null
    ): SlackHold {
      const hold: SlackHold = { token: channel.token, method, user, waiting: [] }
      holds.push(hold)
      return hold
    }

    function releaseAll(hold: SlackHold): void {
      holds.splice(holds.indexOf(hold), 1)
      for (const release of hold.waiting.splice(0)) release()
    }

    /** Runs `start` with writes to the pause table held until `writers` backends wait. */
    async function releaseWritersTogether<T>(
      writers: number,
      start: () => Promise<T>[]
    ): Promise<T[]> {
      const holder = await pool.connect()
      let pending: Promise<T[]>
      try {
        await holder.query('BEGIN')
        await holder.query(`LOCK TABLE external_channel_lookup_pauses IN SHARE ROW EXCLUSIVE MODE`)
        pending = Promise.all(start())
        // The await below reports a rejection; this only stops Node from calling it
        // unhandled while the loop still waits for the writers.
        pending.catch(() => undefined)
        await waitUntil(`${writers} waiting writers`, async () => {
          const { rows } = await holder.query(
            `SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks
            WHERE relation = 'external_channel_lookup_pauses'::regclass AND NOT granted`
          )
          return rows[0].waiting === writers
        })
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
      return pending
    }

    /** Makes one kind of statement on the pause table fail until the returned call. */
    async function failPauseStatement(
      operation: 'INSERT' | 'UPDATE' | 'DELETE'
    ): Promise<() => Promise<void>> {
      await pool.query(
        `CREATE OR REPLACE FUNCTION refuse_pause_statement() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'pause statement refused'; END $$`
      )
      await pool.query(
        `CREATE TRIGGER refuse_pause_statement BEFORE ${operation} ON external_channel_lookup_pauses
         FOR EACH ROW EXECUTE FUNCTION refuse_pause_statement()`
      )
      return async () => {
        await pool.query(`DROP TRIGGER refuse_pause_statement ON external_channel_lookup_pauses`)
      }
    }

    async function slackMessageThroughRoute(channel: Channel, sender: string) {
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
      app.use(clerumErrorHandler)
      const { token } = issueMcpHostControlJwt('sandbox-recipes', 'lookup-pause-fixture', [HOST], {
        scopes: ['workflow:approval:resolve'],
      })
      const response = await request(app)
        .post('/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'slack',
            providerUserId: sender,
            providerWorkspaceId: WORKSPACE,
            providerChannelId: `D0${sender}`,
            providerChannelType: 'im',
            providerTarget: target(channel),
          },
        })
      return { status: response.status, body: response.body as unknown }
    }

    // --- Slack ----------------------------------------------------------------

    describe('a failing channel is called once per pause window', () => {
      it.each<SlackMethod>(['auth.test', 'users.info'])(
        'an unlinked sender pauses the channel for the wait Slack asks for on %s, and no sender is looked up meanwhile',
        async method => {
          const channel = addChannel('slack-a')
          const limited = { kind: 'status', status: 429, retryAfter: '30' } as const
          if (method === 'auth.test') channel.bot.authFailure = limited
          else channel.bot.usersFailure = limited

          expect(await slackMessage(channel, 'U0ONE')).toEqual(LOOKUP_FAILED)

          expect(slackCalls(channel, method)).toBe(1)
          const [pause, ...others] = await pauses()
          expect(others).toEqual([])
          expect(pause).toMatchObject({
            ref: channel.ref,
            medium: 'slack',
            cause: 'failed',
            seconds: 30,
          })

          const before = externalReads()
          expect(before.secrets).toBe(1)
          for (const sender of ['U0ONE', 'U0TWO', 'U0THREE', 'U0ONE', 'U0TWO', 'U0THREE']) {
            expect(await slackMessage(channel, sender)).toEqual(LOOKUP_FAILED)
          }
          expect(externalReads()).toEqual(before)
          expect(await pauses()).toEqual([pause])
          expect(await rememberedSenders()).toEqual([])
          expect(await links()).toEqual([])
        }
      )

      it.each<[string, (channel: Channel) => void, number]>([
        [
          'a 429 without a wait',
          channel => (channel.bot.usersFailure = { kind: 'status', status: 429 }),
          2,
        ],
        ['a 503', channel => (channel.bot.authFailure = { kind: 'status', status: 503 }), 1],
        [
          'a Slack error that is not about the sender',
          channel => (channel.bot.usersFailure = { kind: 'error', error: 'internal_error' }),
          2,
        ],
        ['a broken connection', channel => (channel.bot.usersFailure = { kind: 'destroy' }), 2],
        ['no answer in time', channel => (channel.bot.authFailure = { kind: 'hang' }), 1],
        [
          'a missing Secret',
          channel => gatewayFake.setSecret(NS, `cc-${channel.name}-credentials`, null),
          0,
        ],
        [
          'a Secret without the token',
          channel => gatewayFake.setSecret(NS, `cc-${channel.name}-credentials`, {}),
          0,
        ],
      ])('%s pauses the channel for 60 seconds', async (_what, breakLookup, calls) => {
        const channel = addChannel('slack-a')
        breakLookup(channel)

        expect(await slackMessage(channel, 'U0ONE')).toEqual(LOOKUP_FAILED)
        const before = externalReads()
        expect(before).toMatchObject({ slack: calls, secrets: 1 })
        expect(await pauses()).toEqual([
          expect.objectContaining({ ref: channel.ref, cause: 'failed', seconds: 60 }),
        ])

        expect(await slackMessage(channel, 'U0TWO')).toEqual(LOOKUP_FAILED)
        expect(externalReads()).toEqual(before)
      })

      it.each(['user_not_found', 'user_not_visible'])(
        'a Slack answer %s for one sender does not pause the channel',
        async error => {
          const ana = await insertUser('ana@example.test')
          const channel = addChannel('slack-a', [ana])
          channel.bot.users.set('U0ONE', { kind: 'error', error })
          channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })

          expect(await slackMessage(channel, 'U0ONE')).toEqual(NOT_FOUND)
          expect(slackCalls(channel, 'users.info')).toBe(1)
          const remembered = await pool.query(
            `SELECT communication_channel_ref AS ref, provider_account_id AS account, outcome
               FROM external_channel_unmatched_senders`
          )
          expect(remembered.rows).toEqual([
            { ref: channel.ref, account: 'U0ONE', outcome: 'provider_only' },
          ])
          expect(await pauses()).toEqual([])

          // Another sender of the channel is looked up and linked.
          expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))
          expect(slackCalls(channel, 'users.info')).toBe(2)

          // The first sender is remembered, so Slack is not asked again.
          expect(await slackMessage(channel, 'U0ONE')).toEqual(NOT_FOUND)
          expect(slackCalls(channel, 'users.info')).toBe(2)
        }
      )

      it('a missing email permission pauses the channel and keeps its own answer', async () => {
        const channel = addChannel('slack-a')
        channel.bot.scopes = 'users:read'

        expect(await slackMessage(channel, 'U0ONE')).toEqual(PERMISSION_MISSING)
        expect(slackCalls(channel, 'auth.test')).toBe(1)
        const paused = await pauses()
        expect(paused).toEqual([
          expect.objectContaining({ ref: channel.ref, cause: 'permission_missing', seconds: 60 }),
        ])

        const before = externalReads()
        for (const sender of ['U0ONE', 'U0TWO', 'U0THREE']) {
          expect(await slackMessage(channel, sender)).toEqual(PERMISSION_MISSING)
        }
        expect(externalReads()).toEqual(before)
        expect(await pauses()).toEqual(paused)
        expect(await rememberedSenders()).toEqual([])
      })

      it('a missing permission read from the cached auth.test pauses a second channel of the bot without a Slack call', async () => {
        const first = addChannel('slack-a')
        const second = addChannel('slack-b', [], { token: first.token })
        first.bot.scopes = 'users:read'
        expect(await slackMessage(first, 'U0ONE')).toEqual(PERMISSION_MISSING)
        expect(slackCalls(first)).toBe(1)

        expect(await slackMessage(second, 'U0ONE')).toEqual(PERMISSION_MISSING)

        expect(slackCalls(second)).toBe(1)
        expect((await pauses()).map(row => [row.ref, row.cause])).toEqual([
          [first.ref, 'permission_missing'],
          [second.ref, 'permission_missing'],
        ])
      })

      it('requests in flight at the first failure finish their lookups; the next request is refused one', async () => {
        const channel = addChannel('slack-a')
        channel.bot.authFailure = { kind: 'status', status: 503 }
        const hold = holdSlack(channel, 'auth.test')
        const pending = ['U0ONE', 'U0TWO', 'U0THREE'].map(sender => slackMessage(channel, sender))
        await waitUntil('three held lookups', () => hold.waiting.length === 3)
        expect(await pauses()).toEqual([])

        hold.waiting.shift()!()
        expect(await Promise.race(pending)).toEqual(LOOKUP_FAILED)
        expect(await pauses()).toEqual([expect.objectContaining({ cause: 'failed', seconds: 60 })])
        expect(await slackMessage(channel, 'U0FOUR')).toEqual(LOOKUP_FAILED)
        expect(slackCalls(channel)).toBe(3)

        releaseAll(hold)
        expect(await Promise.all(pending)).toEqual([LOOKUP_FAILED, LOOKUP_FAILED, LOOKUP_FAILED])
        expect(slackCalls(channel)).toBe(3)
        expect(await pauses()).toHaveLength(1)
      })

      it('two requests at once after the pause make one lookup, and its success ends the pause', async () => {
        const ana = await insertUser('ana@example.test')
        const ben = await insertUser('ben@example.test')
        const channel = addChannel('slack-a', [ana, ben])
        channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })
        channel.bot.users.set('U0BEN', { kind: 'user', email: 'ben@example.test' })
        channel.bot.authFailure = { kind: 'status', status: 503 }
        expect(await slackMessage(channel, 'U0ANA')).toEqual(LOOKUP_FAILED)
        expect(slackCalls(channel)).toBe(1)
        channel.bot.authFailure = null
        await expirePause(channel)

        const answers = await releaseWritersTogether(2, () => [
          slackMessage(channel, 'U0ANA'),
          slackMessage(channel, 'U0BEN'),
        ])

        const refused = answers[0]!.ok ? 1 : 0
        expect(answers[refused]).toEqual(LOOKUP_FAILED)
        expect(answers[1 - refused]).toEqual(
          admittedSender(refused === 1 ? ana : ben, channel.name)
        )
        expect(slackCalls(channel, 'auth.test')).toBe(2)
        expect(slackCalls(channel, 'users.info')).toBe(1)
        expect(await pauses()).toEqual([])

        // The refused sender links with its next message.
        expect(await slackMessage(channel, refused === 1 ? 'U0BEN' : 'U0ANA')).toEqual(
          admittedSender(refused === 1 ? ben : ana, channel.name)
        )
      })

      it('the lookup after a pause holds the others back for 10 seconds while it runs', async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('slack-a', [ana])
        channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })
        channel.bot.authFailure = { kind: 'status', status: 503 }
        expect(await slackMessage(channel, 'U0ANA')).toEqual(LOOKUP_FAILED)
        channel.bot.authFailure = null
        await expirePause(channel)

        const hold = holdSlack(channel, 'users.info')
        const probe = slackMessage(channel, 'U0ANA')
        await waitUntil('the held lookup', () => hold.waiting.length === 1)
        expect(await pauses()).toEqual([expect.objectContaining({ cause: 'failed', seconds: 10 })])
        const before = externalReads()
        expect(await slackMessage(channel, 'U0TWO')).toEqual(LOOKUP_FAILED)
        expect(externalReads()).toEqual(before)

        releaseAll(hold)
        expect(await probe).toEqual(admittedSender(ana, channel.name))
        expect(await pauses()).toEqual([])
      })

      it.each<[string, (bot: SlackBot) => void, boolean]>([
        [
          'an email of a member',
          bot => bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' }),
          true,
        ],
        [
          'an email of nobody',
          bot => bot.users.set('U0ANA', { kind: 'user', email: 'nobody@example.test' }),
          false,
        ],
        ['no email', bot => bot.users.set('U0ANA', { kind: 'user', email: null }), false],
        [
          'an account of another workspace',
          bot =>
            bot.users.set('U0ANA', {
              kind: 'user',
              email: 'ana@example.test',
              account: 'another team',
            }),
          false,
        ],
        [
          'a guest',
          bot =>
            bot.users.set('U0ANA', {
              kind: 'user',
              email: 'ana@example.test',
              account: 'multi-channel guest',
            }),
          false,
        ],
        [
          'a sender Slack does not know',
          bot => bot.users.set('U0ANA', { kind: 'error', error: 'user_not_found' }),
          false,
        ],
        [
          'a sender Slack does not show',
          bot => bot.users.set('U0ANA', { kind: 'error', error: 'user_not_visible' }),
          false,
        ],
        ['a bot of another workspace', bot => (bot.teamId = OTHER_WORKSPACE), false],
      ])(
        'a lookup after the pause that finds %s ends the pause',
        async (_what, prepare, linked) => {
          const ana = await insertUser('ana@example.test')
          const channel = addChannel('slack-a', [ana])
          channel.bot.users.set('U0TWO', { kind: 'user', email: 'nobody@example.test' })
          channel.bot.authFailure = { kind: 'status', status: 503 }
          expect(await slackMessage(channel, 'U0ANA')).toEqual(LOOKUP_FAILED)
          expect(await pauses()).toHaveLength(1)
          channel.bot.authFailure = null
          prepare(channel.bot)
          await expirePause(channel)

          expect(await slackMessage(channel, 'U0ANA')).toEqual(
            linked ? admittedSender(ana, channel.name) : NOT_FOUND
          )
          expect(slackCalls(channel, 'auth.test')).toBe(2)
          expect(await pauses()).toEqual([])

          // Lookups are open again: another sender gets the answer of a lookup.
          expect(await slackMessage(channel, 'U0TWO')).toEqual(NOT_FOUND)
        }
      )

      it('a lookup after the pause that fails again pauses anew with its own cause and wait', async () => {
        const channel = addChannel('slack-a')
        channel.bot.authFailure = { kind: 'status', status: 429, retryAfter: '30' }
        expect(await slackMessage(channel, 'U0ONE')).toEqual(LOOKUP_FAILED)
        const [first] = await pauses()
        expect(first).toMatchObject({ cause: 'failed', seconds: 30 })

        channel.bot.authFailure = null
        channel.bot.scopes = 'users:read'
        await expirePause(channel)
        expect(await slackMessage(channel, 'U0ONE')).toEqual(PERMISSION_MISSING)
        expect(slackCalls(channel)).toBe(2)
        const [second] = await pauses()
        expect(second).toMatchObject({ cause: 'permission_missing', seconds: 60 })
        expect(second!.updatedAt).not.toBe(first!.updatedAt)

        expect(await slackMessage(channel, 'U0TWO')).toEqual(PERMISSION_MISSING)
        expect(slackCalls(channel)).toBe(2)
      })

      it('a permission granted to the same token is seen after both the pause and the cached auth.test ended', async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('slack-a', [ana])
        channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })
        channel.bot.scopes = 'users:read'
        expect(await slackMessage(channel, 'U0ANA')).toEqual(PERMISSION_MISSING)
        expect(slackCalls(channel)).toBe(1)
        const [first] = await pauses()

        channel.bot.scopes = ALL_SCOPES
        // Paused: not seen.
        expect(await slackMessage(channel, 'U0ANA')).toEqual(PERMISSION_MISSING)
        // The pause ended, the cached answer did not: not seen, and paused anew.
        await expirePause(channel)
        expect(await slackMessage(channel, 'U0ANA')).toEqual(PERMISSION_MISSING)
        expect(slackCalls(channel)).toBe(1)
        const [second] = await pauses()
        expect(second).toMatchObject({ cause: 'permission_missing', seconds: 60 })
        expect(second!.updatedAt).not.toBe(first!.updatedAt)

        advanceProcessClock(61_000)
        await expirePause(channel)
        expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))
        expect(slackCalls(channel, 'auth.test')).toBe(2)
        expect(slackCalls(channel, 'users.info')).toBe(1)
        expect(await pauses()).toEqual([])
      })

      it('a lookup that outlasts its hold does not end the pause a later one wrote', async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('slack-a', [ana])
        channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })
        channel.bot.users.set('U0TWO', { kind: 'status', status: 429, retryAfter: '300' })
        channel.bot.authFailure = { kind: 'status', status: 503 }
        expect(await slackMessage(channel, 'U0ANA')).toEqual(LOOKUP_FAILED)
        channel.bot.authFailure = null
        await expirePause(channel)

        const hold = holdSlack(channel, 'users.info', 'U0ANA')
        const slow = slackMessage(channel, 'U0ANA')
        await waitUntil('the held lookup', () => hold.waiting.length === 1)
        await expirePause(channel)
        expect(await slackMessage(channel, 'U0TWO')).toEqual(LOOKUP_FAILED)
        expect(slackCalls(channel, 'users.info')).toBe(2)
        const later = await pauses()
        expect(later).toEqual([expect.objectContaining({ cause: 'failed', seconds: 300 })])

        releaseAll(hold)
        expect(await slow).toEqual(admittedSender(ana, channel.name))
        expect(await pauses()).toEqual(later)
      })

      it('a pause read that fails answers 500 without a Slack call', async () => {
        const channel = addChannel('slack-a')
        channel.bot.users.set('U0ONE', { kind: 'user', email: 'nobody@example.test' })
        await pool.query(`ALTER TABLE external_channel_lookup_pauses RENAME TO pauses_away`)
        try {
          await expect(slackMessage(channel, 'U0ONE')).rejects.toThrow(
            'relation "external_channel_lookup_pauses" does not exist'
          )
          expect(await slackMessageThroughRoute(channel, 'U0ONE')).toMatchObject({ status: 500 })
          expect(externalReads()).toMatchObject({ slack: 0, secrets: 0 })
        } finally {
          await pool.query(`ALTER TABLE pauses_away RENAME TO external_channel_lookup_pauses`)
        }

        // The same request with the table back is a lookup.
        expect(await slackMessageThroughRoute(channel, 'U0ONE')).toEqual({
          status: 404,
          body: { error: 'medium_account_not_found' },
        })
        expect(slackCalls(channel, 'users.info')).toBe(1)
      })

      it('a claim of an ended pause that fails answers 500 without a Slack call', async () => {
        const channel = addChannel('slack-a')
        channel.bot.users.set('U0ONE', { kind: 'user', email: 'nobody@example.test' })
        channel.bot.authFailure = { kind: 'status', status: 503 }
        expect(await slackMessage(channel, 'U0ONE')).toEqual(LOOKUP_FAILED)
        channel.bot.authFailure = null
        await expirePause(channel)

        const before = externalReads()
        const restore = await failPauseStatement('UPDATE')
        try {
          await expect(slackMessage(channel, 'U0ONE')).rejects.toThrow('pause statement refused')
          expect(await slackMessageThroughRoute(channel, 'U0ONE')).toMatchObject({ status: 500 })
          expect(externalReads()).toEqual(before)
        } finally {
          await restore()
        }

        expect(await slackMessage(channel, 'U0ONE')).toEqual(NOT_FOUND)
        expect(slackCalls(channel, 'users.info')).toBe(1)
      })

      it('a pause that cannot be written answers 500 instead of the failed lookup', async () => {
        const channel = addChannel('slack-a')
        channel.bot.authFailure = { kind: 'status', status: 503 }
        const restore = await failPauseStatement('INSERT')
        try {
          await expect(slackMessage(channel, 'U0ONE')).rejects.toThrow('pause statement refused')
          expect(await slackMessageThroughRoute(channel, 'U0ONE')).toMatchObject({ status: 500 })
          expect(slackCalls(channel)).toBe(2)
          expect(await pauses()).toEqual([])
        } finally {
          await restore()
        }
      })

      it.each<[string, (bot: SlackBot) => void, SlackMethod, object, object]>([
        [
          'a 429 with a wait on auth.test',
          bot => (bot.authFailure = { kind: 'status', status: 429, retryAfter: '30' }),
          'auth.test',
          { cause: 'failed', seconds: 30 },
          LOOKUP_FAILED,
        ],
        [
          'a 429 with a wait on users.info',
          bot => (bot.usersFailure = { kind: 'status', status: 429, retryAfter: '30' }),
          'users.info',
          { cause: 'failed', seconds: 30 },
          LOOKUP_FAILED,
        ],
        [
          'a 503',
          bot => (bot.usersFailure = { kind: 'status', status: 503 }),
          'users.info',
          { cause: 'failed', seconds: 60 },
          LOOKUP_FAILED,
        ],
        [
          'a missing email permission',
          bot => (bot.scopes = 'users:read'),
          'auth.test',
          { cause: 'permission_missing', seconds: 60 },
          PERMISSION_MISSING,
        ],
      ])(
        'the daily check of an email link that meets %s keeps the link and pauses the channel',
        async (_what, breakLookup, method, pause, unlinkedAnswer) => {
          const ana = await insertUser('ana@example.test')
          const channel = addChannel('slack-a', [ana])
          await insertDueLink({ userId: ana, medium: 'slack', account: 'U0ANA' })
          expect(await links()).toEqual([dueLinkOf(ana)])
          breakLookup(channel.bot)

          expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))

          expect(slackCalls(channel, method)).toBe(1)
          const paused = await pauses()
          expect(paused).toEqual([
            expect.objectContaining({ ref: channel.ref, medium: 'slack', ...pause }),
          ])
          expect(await links()).toEqual([dueLinkOf(ana)])

          const before = externalReads()
          for (let message = 0; message < 3; message += 1) {
            expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))
          }
          expect(await slackMessage(channel, 'U0TWO')).toEqual(unlinkedAnswer)
          expect(externalReads()).toEqual(before)
          expect(await pauses()).toEqual(paused)
          expect(await links()).toEqual([dueLinkOf(ana)])
        }
      )

      it("a pause written for another sender keeps a due link unchecked, and the link's next check ends the pause", async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('slack-a', [ana])
        await insertDueLink({ userId: ana, medium: 'slack', account: 'U0ANA' })
        channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })
        channel.bot.authFailure = { kind: 'status', status: 503 }
        expect(await slackMessage(channel, 'U0TWO')).toEqual(LOOKUP_FAILED)
        expect(slackCalls(channel)).toBe(1)
        channel.bot.authFailure = null

        const paused = await pauses()
        const before = externalReads()
        for (let message = 0; message < 3; message += 1) {
          expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))
        }
        expect(externalReads()).toEqual(before)
        expect(await pauses()).toEqual(paused)
        expect(await links()).toEqual([dueLinkOf(ana)])

        // Witness: the same link is checked once the pause has ended.
        await expirePause(channel)
        expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))
        expect(slackCalls(channel, 'users.info')).toBe(1)
        expect(await links()).toEqual([checkedLinkOf(ana)])
        expect(await pauses()).toEqual([])
      })
    })

    describe('a workspace mismatch costs one auth.test per cache time', () => {
      it('for messages of unlinked senders', async () => {
        const channel = addChannel('slack-a')
        channel.bot.teamId = OTHER_WORKSPACE

        for (const sender of ['U0ONE', 'U0TWO', 'U0ONE', 'U0TWO']) {
          expect(await slackMessage(channel, sender)).toEqual(NOT_FOUND)
        }
        expect(slackCalls(channel, 'auth.test')).toBe(1)
        expect(slackCalls(channel, 'users.info')).toBe(0)
        expect(await pauses()).toEqual([])
        expect(await rememberedSenders()).toEqual([])

        advanceProcessClock(61_000)
        expect(await slackMessage(channel, 'U0ONE')).toEqual(NOT_FOUND)
        expect(slackCalls(channel, 'auth.test')).toBe(2)
      })

      it('for messages of a member whose email link is due, which stays unchecked', async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('slack-a', [ana])
        await insertDueLink({ userId: ana, medium: 'slack', account: 'U0ANA' })
        channel.bot.teamId = OTHER_WORKSPACE

        for (let message = 0; message < 4; message += 1) {
          expect(await slackMessage(channel, 'U0ANA')).toEqual(admittedSender(ana, channel.name))
        }
        expect(slackCalls(channel, 'auth.test')).toBe(1)
        expect(slackCalls(channel, 'users.info')).toBe(0)
        expect(await pauses()).toEqual([])
        expect(await links()).toEqual([dueLinkOf(ana)])
      })
    })

    describe('deleting a channel removes its pause rows', () => {
      async function pausedChannel(name: string, users: string[]): Promise<Channel> {
        const channel = addChannel(name, users, { medium: 'both' })
        channel.bot.users.set('U0ANA', { kind: 'user', email: 'ana@example.test' })
        channel.bot.users.set('U0NOBODY', { kind: 'user', email: 'nobody@example.test' })
        channel.bot.users.set('U0TWO', { kind: 'status', status: 503 })
        expect(await slackMessage(channel, 'U0ANA')).toMatchObject({ ok: true })
        expect(await slackMessage(channel, 'U0NOBODY')).toEqual(NOT_FOUND)
        expect(await slackMessage(channel, 'U0TWO')).toEqual(LOOKUP_FAILED)
        expect(await teamsMessage(channel, randomUUID())).toEqual(LOOKUP_FAILED)
        return channel
      }

      async function pausedMedia() {
        return (await pauses()).map(row => [row.ref, row.medium])
      }

      async function activeAccounts(channel: Channel): Promise<number> {
        const { rows } = await pool.query(
          `SELECT count(*)::int AS active FROM workflow_approval_medium_accounts
          WHERE communication_channel_ref = $1 AND disabled_at IS NULL`,
          [channel.ref]
        )
        return rows[0].active
      }

      it('of both media, and leaves the pauses of another channel', async () => {
        const ana = await insertUser('ana@example.test')
        botFake.setMemberAnswer({ kind: 'json', status: 500, body: {} })
        const deleted = await pausedChannel('slack-a', [ana])
        const kept = await pausedChannel('slack-b', [ana])
        expect(await pausedMedia()).toEqual([
          [deleted.ref, 'slack'],
          [deleted.ref, 'teams'],
          [kept.ref, 'slack'],
          [kept.ref, 'teams'],
        ])

        expect(await disableCommunicationChannelAccounts(deleted.ref)).toBe(1)

        expect(await pausedMedia()).toEqual([
          [kept.ref, 'slack'],
          [kept.ref, 'teams'],
        ])
        expect(await rememberedSenders()).toEqual([`${kept.ref} U0NOBODY`])

        // A channel created again under the name starts with open lookups.
        const lookups = slackCalls(deleted, 'users.info')
        expect(await slackMessage(deleted, 'U0NOBODY')).toEqual(NOT_FOUND)
        expect(slackCalls(deleted, 'users.info')).toBe(lookups + 1)
        expect(await slackMessage(kept, 'U0THREE')).toEqual(LOOKUP_FAILED)
        expect(slackRequests.filter(entry => entry.user === 'U0THREE')).toEqual([])
      })

      it('in the transaction that disables its accounts', async () => {
        const ana = await insertUser('ana@example.test')
        botFake.setMemberAnswer({ kind: 'json', status: 500, body: {} })
        const channel = await pausedChannel('slack-a', [ana])
        const before = await pauses()
        expect(before).toHaveLength(2)

        const restore = await failPauseStatement('DELETE')
        try {
          await expect(disableCommunicationChannelAccounts(channel.ref)).rejects.toThrow(
            'pause statement refused'
          )
        } finally {
          await restore()
        }
        expect(await activeAccounts(channel)).toBe(1)
        expect(await rememberedSenders()).toEqual([`${channel.ref} U0NOBODY`])
        expect(await pauses()).toEqual(before)

        // A deletion refused at its commit, after every statement ran.
        await pool.query(
          `CREATE OR REPLACE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql
             AS $$ BEGIN RAISE EXCEPTION 'commit refused'; END $$`
        )
        await pool.query(
          `CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON workflow_approval_medium_accounts
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`
        )
        try {
          await expect(disableCommunicationChannelAccounts(channel.ref)).rejects.toThrow(
            'commit refused'
          )
        } finally {
          await pool.query(`DROP TRIGGER refuse_commit ON workflow_approval_medium_accounts`)
        }
        expect(await activeAccounts(channel)).toBe(1)
        expect(await pauses()).toEqual(before)

        expect(await disableCommunicationChannelAccounts(channel.ref)).toBe(1)
        expect(await activeAccounts(channel)).toBe(0)
        expect(await rememberedSenders()).toEqual([])
        expect(await pauses()).toEqual([])
      })
    })

    // --- Teams ----------------------------------------------------------------

    describe('a failing Teams channel is called once per pause window', () => {
      const memberReadFails: TeamsFakeAnswer = { kind: 'json', status: 503, body: {} }

      it('for messages of unlinked senders', async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('teams-a', [ana], { medium: 'teams' })
        const anaObject = randomUUID()
        botFake.setMemberAnswer(memberReadFails)

        expect(await teamsMessage(channel, anaObject)).toEqual(LOOKUP_FAILED)
        const before = externalReads()
        expect(before).toMatchObject({ teamsMember: 1, secrets: 1 })
        const paused = await pauses()
        expect(paused).toEqual([
          expect.objectContaining({
            ref: channel.ref,
            medium: 'teams',
            cause: 'failed',
            seconds: 60,
          }),
        ])

        for (const objectId of [anaObject, randomUUID(), randomUUID(), anaObject]) {
          expect(await teamsMessage(channel, objectId)).toEqual(LOOKUP_FAILED)
        }
        expect(externalReads()).toEqual(before)
        expect(await pauses()).toEqual(paused)
        expect(await rememberedSenders()).toEqual([])
        expect(await links()).toEqual([])

        // The first message after the pause is looked up and ends it.
        teamsMembers({ [anaObject]: 'ana@example.test' })
        await expirePause(channel, 'teams')
        expect(await teamsMessage(channel, anaObject)).toEqual(admittedSender(ana, channel.name))
        expect(botFake.calls.member).toHaveLength(2)
        expect(await pauses()).toEqual([])
      })

      it('and the pause of one medium does not hold back the other medium of the channel', async () => {
        const slackDown = addChannel('both-a', [], { medium: 'both' })
        slackDown.bot.usersFailure = { kind: 'status', status: 503 }
        expect(await slackMessage(slackDown, 'U0ONE')).toEqual(LOOKUP_FAILED)
        expect((await pauses()).map(row => [row.ref, row.medium])).toEqual([
          [slackDown.ref, 'slack'],
        ])
        teamsMembers({})
        expect(await teamsMessage(slackDown, randomUUID())).toEqual(NOT_FOUND)
        expect(botFake.calls.member).toHaveLength(1)
        // The Slack pause still holds.
        expect(await slackMessage(slackDown, 'U0TWO')).toEqual(LOOKUP_FAILED)
        expect(slackCalls(slackDown, 'users.info')).toBe(1)

        const teamsDown = addChannel('both-b', [], { medium: 'both' })
        teamsDown.bot.users.set('U0ONE', { kind: 'user', email: 'nobody@example.test' })
        botFake.setMemberAnswer(memberReadFails)
        expect(await teamsMessage(teamsDown, randomUUID())).toEqual(LOOKUP_FAILED)
        expect((await pauses()).map(row => [row.ref, row.medium])).toEqual([
          [slackDown.ref, 'slack'],
          [teamsDown.ref, 'teams'],
        ])
        expect(await slackMessage(teamsDown, 'U0ONE')).toEqual(NOT_FOUND)
        expect(slackCalls(teamsDown, 'users.info')).toBe(1)
        // The Teams pause still holds.
        const memberReads = botFake.calls.member.length
        expect(await teamsMessage(teamsDown, randomUUID())).toEqual(LOOKUP_FAILED)
        expect(botFake.calls.member).toHaveLength(memberReads)
      })

      it('for the daily check of an email link, which keeps the link', async () => {
        const ana = await insertUser('ana@example.test')
        const channel = addChannel('teams-a', [ana], { medium: 'teams' })
        const anaObject = randomUUID()
        await insertDueLink({ userId: ana, medium: 'teams', account: anaObject })
        expect(await links()).toEqual([dueLinkOf(ana)])
        botFake.setMemberAnswer(memberReadFails)

        expect(await teamsMessage(channel, anaObject)).toEqual(admittedSender(ana, channel.name))
        expect(botFake.calls.member).toHaveLength(1)
        const paused = await pauses()
        expect(paused).toEqual([
          expect.objectContaining({ medium: 'teams', cause: 'failed', seconds: 60 }),
        ])

        const before = externalReads()
        for (let message = 0; message < 3; message += 1) {
          expect(await teamsMessage(channel, anaObject)).toEqual(admittedSender(ana, channel.name))
        }
        expect(await teamsMessage(channel, randomUUID())).toEqual(LOOKUP_FAILED)
        expect(externalReads()).toEqual(before)
        expect(await pauses()).toEqual(paused)
        expect(await links()).toEqual([dueLinkOf(ana)])

        // Witness: the same link is checked once the pause has ended.
        teamsMembers({ [anaObject]: 'ana@example.test' })
        await expirePause(channel, 'teams')
        expect(await teamsMessage(channel, anaObject)).toEqual(admittedSender(ana, channel.name))
        expect(botFake.calls.member).toHaveLength(2)
        expect(await links()).toEqual([checkedLinkOf(ana)])
        expect(await pauses()).toEqual([])
      })
    })
  }
)
