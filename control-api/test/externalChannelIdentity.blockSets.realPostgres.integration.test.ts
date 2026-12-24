import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { Logger } from '../src/observability/logger.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { endEmailLink } from '../src/services/externalChannelEmailLinkRecheck.js'
import {
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import { createMediumLinkSession } from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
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
  teamsFixtureChannel,
  teamsFixtureSecretData,
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// What an ended External channel identity allows afterwards: no email link of
// its key, whatever ended it, and a new link by code. Messages and codes go
// through the mcp-host routes and links are ended by the services that end them
// in production, on real PostgreSQL; Slack and Teams are replaced at `fetch`,
// the Kubernetes API at the gateway.
//
// The statements of the product code are recorded in order. A test can run a
// step right after one of them, while the request that sent it waits.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  identityLogger: null as Logger | null,
  statements: [] as string[],
  interruption: null as { after: RegExp; run: () => Promise<void> } | null,
  interrupted: false,
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'external-channel-identity') {
      testState.identityLogger = child as unknown as Logger
    }
    return child
  }) as typeof actual.rootLogger.child
  return actual
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()

  /** `target` with its queries recorded, except those the interrupting step sends. */
  function recorded<T extends object>(target: T, connect?: () => Promise<unknown>): T {
    return new Proxy(target, {
      get(_target, property) {
        if (property === 'connect' && connect) return connect
        const value: unknown = Reflect.get(target, property, target)
        if (typeof value !== 'function') return value
        if (property !== 'query') return value.bind(target)
        return async (...args: unknown[]) => {
          const result: unknown = await value.apply(target, args)
          if (testState.interrupted) return result
          const text = String(args[0])
          testState.statements.push(text)
          const { interruption } = testState
          if (interruption?.after.test(text)) {
            testState.interruption = null
            testState.interrupted = true
            try {
              await interruption.run()
            } finally {
              testState.interrupted = false
            }
          }
          return result
        }
      },
    })
  }

  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool as Pool | null
        if (!target) throw new Error('realpg_test_database_pool_not_bound')
        return Reflect.get(
          recorded(target, async () => recorded(await target.connect())),
          property
        )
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

type Medium = 'slack' | 'teams'
type EndReason = 'retire' | 'email_revalidation' | 'user_unlink' | 'admin_removal'

const MEDIUMS: Medium[] = ['slack', 'teams']
const END_REASONS: EndReason[] = ['retire', 'email_revalidation', 'user_unlink', 'admin_removal']
const REASONS_BY_MEDIUM = MEDIUMS.flatMap(medium => END_REASONS.map(reason => ({ medium, reason })))

const ADAPTER = { slack: slackChannelMediumAdapter, teams: teamsChannelMediumAdapter }
const SCOPE_ID = { slack: TEAMS_FIXTURE.slackWorkspaceId, teams: TEAMS_FIXTURE.tenantId }
const CHANNEL_REF = { slack: TEAMS_FIXTURE.slackRef, teams: TEAMS_FIXTURE.teamsRef }
/** The one sender of the tests: the ids its messages carry and its key's account id. */
const SENDER = {
  slack: {
    providerUserId: 'U0ENDEDKEY',
    accountId: 'U0ENDEDKEY',
    conversationId: 'D0ENDEDKEY',
  },
  teams: {
    providerUserId: TEAMS_FIXTURE.senderId,
    accountId: TEAMS_FIXTURE.objectUserId,
    conversationId: TEAMS_FIXTURE.conversationId,
  },
}

const OTHER_CONVERSATION = { slack: 'D0OTHER', teams: '19:other-fixture@thread.tacv2' }

const ANA = 'ana@example.test'
const BEA = 'bea@example.test'
const NOT_FOUND = { status: 404, body: { error: 'medium_account_not_found' } }
const ACCESS_DENIED = { status: 403, body: { error: 'communication_channel_access_denied' } }

/** What a message is answered when the key's last link ended with `reason`. */
const answerAfter = (reason: (typeof END_REASONS)[number]) =>
  reason === 'admin_removal' ? ACCESS_DENIED : NOT_FOUND

const BLOCKED_KEY_READ = /"hasBlockingEnd"/
const LOCKED_IDENTITY_READ = /FROM external_channel_identities[\s\S]*FOR UPDATE/
const IDENTITY_INSERT = /INSERT INTO external_channel_identities/
const ACCOUNT_INSERT = /INSERT INTO workflow_approval_medium_accounts/

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function jsonAnswer(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function resolved(userId: string) {
  return { status: 200, body: { userId } }
}

function countStatements(pattern: RegExp): number {
  return testState.statements.filter(text => pattern.test(text)).length
}

describeRealPostgres('links of a key whose identity ended (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let teamsFake: TeamsBotConnectorFake
  let app: express.Express
  let slackCalls: string[]
  /** The email both providers return for the sender. */
  let providerEmail: string

  /** Slack's Web API at `fetch`; every other address goes to the Teams fake. */
  function stubProviders(): void {
    slackCalls = []
    teamsFake = createTeamsBotConnectorFake({
      memberAnswer: () => ({
        kind: 'json',
        status: 200,
        body: {
          aadObjectId: SENDER.teams.accountId,
          tenantId: SCOPE_ID.teams,
          userPrincipalName: providerEmail,
          email: providerEmail,
          userRole: 'user',
        },
      }),
    })
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (!url.startsWith(`${slackRoot}/`)) return teamsFake.fetchMock(input, init)
      const method = new URL(url).pathname.split('/').pop() ?? ''
      slackCalls.push(method)
      if (method === 'auth.test') {
        return jsonAnswer(
          { ok: true, user_id: 'U0BOT', team_id: SCOPE_ID.slack },
          { 'x-oauth-scopes': 'users:read,users:read.email' }
        )
      }
      if (method !== 'users.info') throw new Error(`unexpected Slack call ${url}`)
      return jsonAnswer({
        ok: true,
        user: {
          id: SENDER.slack.accountId,
          team_id: SCOPE_ID.slack,
          profile: { email: providerEmail },
        },
      })
    })
  }

  /** The reads of the sender's email, and every provider call. */
  function providerCalls(medium: Medium): { lookups: number; total: number } {
    if (medium === 'slack') {
      return {
        lookups: slackCalls.filter(method => method === 'users.info').length,
        total: slackCalls.length,
      }
    }
    return {
      lookups: teamsFake.calls.member.length,
      total: teamsFake.calls.token.length + teamsFake.calls.member.length,
    }
  }

  /** Counts provider calls and statements from here on. */
  function resetRecords(): void {
    slackCalls.length = 0
    teamsFake.calls.token.length = 0
    teamsFake.calls.member.length = 0
    testState.statements.length = 0
  }

  async function postAsHost(path: string, body: Record<string, unknown>) {
    const { token } = issueMcpHostControlJwt(
      'sandbox-recipes',
      'ended-identity-fixture',
      [TEAMS_FIXTURE.hostRef],
      { scopes: ['workflow:approval:resolve'] }
    )
    const response = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  function sendMessage(medium: Medium) {
    const sender = SENDER[medium]
    if (medium === 'teams') {
      return postAsHost(
        '/workflow-approval-mediums/resolve',
        teamsResolveBody({
          identity: teamsReaderMessageIdentity({
            senderId: sender.providerUserId,
            directoryUserId: sender.accountId,
          }),
        })
      )
    }
    return postAsHost('/workflow-approval-mediums/resolve', {
      providerIdentity: {
        medium,
        providerUserId: sender.providerUserId,
        providerWorkspaceId: SCOPE_ID.slack,
        providerChannelId: sender.conversationId,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: TEAMS_FIXTURE.hostRef,
          communicationChannelNamespace: TEAMS_FIXTURE.namespace,
          communicationChannelName: TEAMS_FIXTURE.slackChannelName,
        },
      },
    })
  }

  /** Issues a code to the user and confirms it as the sender. */
  async function confirmCode(
    medium: Medium,
    userId: string,
    conversationId: string = SENDER[medium].conversationId
  ) {
    const sender = SENDER[medium]
    const session = await createMediumLinkSession({
      userId,
      medium,
      providerWorkspaceId: SCOPE_ID[medium],
      communicationChannelRef: CHANNEL_REF[medium],
    })
    const answer = await postAsHost('/workflow-approval-mediums/link-sessions/confirm', {
      nonce: session.nonce,
      medium,
      providerUserId: sender.providerUserId,
      providerWorkspaceId: SCOPE_ID[medium],
      ...(medium === 'teams' ? { providerDirectoryUserId: sender.accountId } : {}),
      providerChannelId: conversationId,
      providerChannelType: medium === 'slack' ? 'im' : 'channel',
      communicationChannelRef: CHANNEL_REF[medium],
    })
    const { rows } = await pool.query<{ consumed: boolean }>(
      `SELECT consumed_at IS NOT NULL AS consumed
         FROM workflow_approval_medium_challenges WHERE id = $1`,
      [session.id]
    )
    return { ...answer, consumed: rows[0]!.consumed }
  }

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'ended key fixture')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      id,
      TEAMS_FIXTURE.hostRef,
    ])
    return id
  }

  /** Two members who may both use the channels. */
  async function insertMembers(): Promise<{ ana: string; bea: string }> {
    const ana = await insertUser(ANA)
    const bea = await insertUser(BEA)
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [ana, bea] }))
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [ana, bea] }))
    return { ana, bea }
  }

  async function identities() {
    const { rows } = await pool.query(
      `SELECT id, user_id, origin, disabled_reason, disabled_at::text AS disabled_at
         FROM external_channel_identities ORDER BY created_at, id`
    )
    return rows as Array<{
      id: string
      user_id: string
      origin: string
      disabled_reason: string | null
      disabled_at: string | null
    }>
  }

  function activeIdentity(userId: string, origin: 'email' | 'code') {
    return {
      id: expect.any(String) as string,
      user_id: userId,
      origin,
      disabled_reason: null,
      disabled_at: null,
    }
  }

  function endedIdentity(userId: string, reason: EndReason) {
    return {
      id: expect.any(String) as string,
      user_id: userId,
      origin: 'email',
      disabled_reason: reason,
      disabled_at: expect.any(String) as string,
    }
  }

  async function activeAccountUsers(): Promise<string[]> {
    const { rows } = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL`
    )
    return rows.map(row => row.user_id)
  }

  /** An email identity written with a plain statement, as an earlier release leaves it. */
  async function insertIdentityRow(
    medium: Medium,
    userId: string,
    reason: EndReason | null
  ): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at,
          disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, 'email', now(),
               CASE WHEN $5::text IS NOT NULL THEN now() END, $5::text)`,
      [userId, medium, SCOPE_ID[medium], SENDER[medium].accountId, reason]
    )
  }

  async function retireUser(userId: string): Promise<void> {
    const actorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'ended-identity-fixture', 'admin', 'active')`,
      [actorId, `retire-actor-${actorId}`]
    )
    await pool.query(
      `INSERT INTO gfs_desktop_operator_links
         (id, lineage_id, generation, user_id, control_admin_id, state, source, created_by,
          row_version)
       VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1::uuid, $2::uuid,
               'active', 'initial_setup', $2::uuid, 1)`,
      [userId, actorId]
    )
    await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      userId,
      'account retired with its channel links',
      `ended-identity-fixture-${actorId}`,
      `ended-identity-request-${actorId}`
    )
  }

  /** Ends the user's active link the way production does for `reason`. */
  async function endLink(medium: Medium, userId: string, reason: EndReason): Promise<void> {
    const identity = await pool.query<{ id: string }>(
      `SELECT id FROM external_channel_identities WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    const account = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    const identityId = identity.rows[0]!.id
    const accountId = account.rows[0]!.id
    switch (reason) {
      case 'retire':
        await retireUser(userId)
        break
      case 'email_revalidation':
        await endEmailLink({
          adapter: ADAPTER[medium],
          key: {
            providerScopeId: SCOPE_ID[medium],
            providerAccountId: SENDER[medium].accountId,
          },
          identityId,
          userId,
          outcome: { kind: 'not_email_linkable' },
        })
        break
      case 'user_unlink':
        await disableVerifiedMediumAccountWithTelegramAssociations({
          gateway: gatewayFake.gateway,
          userId,
          accountId,
        })
        break
      case 'admin_removal':
        await disableVerifiedMediumAccount({ userId, accountId, removedBy: 'admin-fixture' })
        break
    }
    const ended = await pool.query(
      `SELECT disabled_reason FROM external_channel_identities WHERE id = $1`,
      [identityId]
    )
    expect(ended.rows).toEqual([{ disabled_reason: reason }])
    expect(await activeAccountUsers()).toEqual([])
  }

  /** Links the sender to the member with `email` through a message. */
  async function linkByEmail(medium: Medium, email: string, userId: string): Promise<void> {
    providerEmail = email
    expect(await sendMessage(medium)).toEqual(resolved(userId))
  }

  /** The messages the identity service logs until `restore`. */
  function captureIdentityLogs(): { messages: string[]; restore: () => void } {
    const logger = testState.identityLogger
    if (!logger) throw new Error('the identity service created no logger')
    const messages: string[] = []
    const spies = (['info', 'warn', 'error'] as const).map(level =>
      vi.spyOn(logger, level).mockImplementation(((_fields: unknown, message: unknown) => {
        messages.push(String(message))
      }) as never)
    )
    return {
      messages,
      restore: () => {
        for (const spy of spies) spy.mockRestore()
      },
    }
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciblocksets_${randomBytes(6).toString('hex')}`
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
                workflow_approval_medium_challenges, user_notification_preferences, user_agents,
                rate_limit_buckets, users CASCADE`
    )
    stubProviders()
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.teamsSecretName,
      teamsFixtureSecretData()
    )
    // The answer to `auth.test` is kept per bot token, so each test has its own.
    gatewayFake.setSecret(TEAMS_FIXTURE.namespace, TEAMS_FIXTURE.slackSecretName, {
      'slack-bot-token': Buffer.from(`xoxb-fixture-${randomUUID()}`).toString('base64'),
    })
    testState.interruption = null
    testState.statements.length = 0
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
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('an ended key is not linked by email again, one case per reason', () => {
    it.each(REASONS_BY_MEDIUM)('$medium link ended with $reason', async ({ medium, reason }) => {
      const { ana } = await insertMembers()
      // The same key with no ended identity is looked up once and linked.
      await linkByEmail(medium, ANA, ana)
      expect(providerCalls(medium).lookups).toBe(1)
      await endLink(medium, ana, reason)
      const ended = await identities()
      expect(ended).toEqual([endedIdentity(ana, reason)])

      // The provider returns the same member's email, then another member's.
      for (const email of [ANA, BEA]) {
        providerEmail = email
        resetRecords()
        expect(await sendMessage(medium)).toEqual(answerAfter(reason))
        expect(countStatements(BLOCKED_KEY_READ)).toBe(1)
        expect(providerCalls(medium)).toEqual({ lookups: 0, total: 0 })
        expect(await identities()).toEqual(ended)
        expect(await activeAccountUsers()).toEqual([])
      }
    })
  })

  it.each(REASONS_BY_MEDIUM)(
    'a $medium key with an active email identity is admitted although an older one ended with $reason',
    async ({ medium, reason }) => {
      const { ana, bea } = await insertMembers()
      await insertIdentityRow(medium, bea, reason)
      await insertIdentityRow(medium, ana, null)
      const before = await identities()
      expect(before).toEqual([endedIdentity(bea, reason), activeIdentity(ana, 'email')])
      providerEmail = ANA

      expect(await sendMessage(medium)).toEqual(resolved(ana))

      expect(providerCalls(medium)).toEqual({ lookups: 0, total: 0 })
      expect(await identities()).toEqual(before)
      expect(await activeAccountUsers()).toEqual([ana])
    }
  )

  it.each(MEDIUMS)(
    'a new %s email link counts as checked when it is made, and a code link has no check time',
    async medium => {
      const { ana, bea } = await insertMembers()
      const checkTimes = async () => {
        const { rows } = await pool.query(
          `SELECT user_id, origin, email_checked_at = created_at AS checked_at_creation
             FROM external_channel_identities WHERE disabled_at IS NULL`
        )
        return rows as unknown[]
      }

      await linkByEmail(medium, ANA, ana)
      expect(await checkTimes()).toEqual([
        { user_id: ana, origin: 'email', checked_at_creation: true },
      ])
      // The next message finds the link checked and asks the provider nothing.
      expect(await sendMessage(medium)).toEqual(resolved(ana))
      expect(providerCalls(medium).lookups).toBe(1)

      await endLink(medium, ana, 'user_unlink')
      expect(await confirmCode(medium, bea)).toMatchObject({ status: 200, consumed: true })
      expect(await checkTimes()).toEqual([
        { user_id: bea, origin: 'code', checked_at_creation: null },
      ])
    }
  )

  describe('a retire or an end that commits during the link is seen by the link transaction', () => {
    it.each(REASONS_BY_MEDIUM)(
      '$medium: another link of the key is made and ended with $reason after the blocked-key read',
      async ({ medium, reason }) => {
        const { bea } = await insertMembers()
        const logs = captureIdentityLogs()
        try {
          testState.interruption = {
            after: BLOCKED_KEY_READ,
            run: async () => {
              await linkByEmail(medium, BEA, bea)
              await endLink(medium, bea, reason)
              providerEmail = ANA
              resetRecords()
              logs.messages.length = 0
            },
          }
          expect(await sendMessage(medium)).toEqual(answerAfter(reason))
        } finally {
          logs.restore()
        }

        expect(testState.interruption).toBeNull()
        // The lookup matched, and the transaction read the ended identity and
        // stopped there: it wrote nothing that it had to roll back.
        expect(providerCalls(medium).lookups).toBe(1)
        expect(countStatements(LOCKED_IDENTITY_READ)).toBe(1)
        expect(countStatements(IDENTITY_INSERT)).toBe(0)
        expect(logs.messages).toEqual([])
        expect(await identities()).toEqual([endedIdentity(bea, reason)])
        expect(await activeAccountUsers()).toEqual([])
      }
    )

    it.each(REASONS_BY_MEDIUM)(
      '$medium: an identity of the key ended with $reason is committed after the insert of the link',
      async ({ medium, reason }) => {
        const { bea } = await insertMembers()
        providerEmail = ANA
        const logs = captureIdentityLogs()
        try {
          // Only a process of an earlier release writes here: it takes no key lock.
          testState.interruption = {
            after: IDENTITY_INSERT,
            run: () => insertIdentityRow(medium, bea, reason),
          }
          expect(await sendMessage(medium)).toEqual(NOT_FOUND)
        } finally {
          logs.restore()
        }

        expect(providerCalls(medium).lookups).toBe(1)
        expect(countStatements(IDENTITY_INSERT)).toBe(1)
        expect(countStatements(ACCOUNT_INSERT)).toBe(0)
        expect(logs.messages).toEqual([
          `${medium} email link rolled back: the sender's link was ended while it ran`,
        ])
        expect(await identities()).toEqual([endedIdentity(bea, reason)])
        expect(await activeAccountUsers()).toEqual([])
      }
    )

    it.each(
      MEDIUMS.flatMap(medium => [
        { medium, point: 'the blocked-key read', after: BLOCKED_KEY_READ },
        { medium, point: 'the insert of the link', after: IDENTITY_INSERT },
      ])
    )(
      '$medium: the same pause after $point links when nothing else commits',
      async ({ medium, after }) => {
        const { ana } = await insertMembers()
        providerEmail = ANA
        const run = vi.fn(async () => {})
        testState.interruption = { after, run }

        expect(await sendMessage(medium)).toEqual(resolved(ana))

        expect(run).toHaveBeenCalledTimes(1)
        expect(providerCalls(medium).lookups).toBe(1)
        expect(await identities()).toEqual([activeIdentity(ana, 'email')])
        expect(await activeAccountUsers()).toEqual([ana])
      }
    )
  })

  describe('a code confirm after each reason', () => {
    // A retired member can confirm nothing, and a member's own unlink is made
    // active again (next test), so another member confirms in those two cases.
    const newLinkCases = [
      { reason: 'retire', confirmer: 'another member' },
      { reason: 'user_unlink', confirmer: 'another member' },
      { reason: 'email_revalidation', confirmer: 'the same member' },
    ] as const

    it.each(MEDIUMS.flatMap(medium => newLinkCases.map(row => ({ medium, ...row }))))(
      '$medium link ended with $reason: a code of $confirmer makes a new link and keeps the ended one',
      async ({ medium, reason, confirmer }) => {
        const { ana, bea } = await insertMembers()
        await linkByEmail(medium, ANA, ana)
        await endLink(medium, ana, reason)
        const [ended] = await identities()
        const confirmedBy = confirmer === 'the same member' ? ana : bea

        expect(await confirmCode(medium, confirmedBy)).toMatchObject({
          status: 200,
          consumed: true,
        })

        const after = await identities()
        expect(after).toEqual([ended, activeIdentity(confirmedBy, 'code')])
        expect(after[1]!.id).not.toBe(ended!.id)
        resetRecords()
        expect(await sendMessage(medium)).toEqual(resolved(confirmedBy))
        expect(providerCalls(medium)).toEqual({ lookups: 0, total: 0 })
      }
    )

    it.each(MEDIUMS)(
      '%s link ended with admin_removal: every code is refused and stays unused',
      async medium => {
        const { ana, bea } = await insertMembers()
        await linkByEmail(medium, ANA, ana)
        await endLink(medium, ana, 'admin_removal')
        const ended = await identities()

        for (const member of [ana, bea]) {
          expect(await confirmCode(medium, member)).toMatchObject({ status: 404, consumed: false })
        }

        expect(await identities()).toEqual(ended)
        expect(await sendMessage(medium)).toEqual(answerAfter('admin_removal'))
      }
    )

    it.each(MEDIUMS)(
      "%s: a code after the member's own unlink makes the same link active again",
      async medium => {
        const { ana } = await insertMembers()
        await linkByEmail(medium, ANA, ana)
        await endLink(medium, ana, 'user_unlink')
        const [ended] = await identities()

        expect(await confirmCode(medium, ana)).toMatchObject({ status: 200, consumed: true })

        expect(await identities()).toEqual([{ ...activeIdentity(ana, 'code'), id: ended!.id }])
        expect(await sendMessage(medium)).toEqual(resolved(ana))
      }
    )

    it.each(MEDIUMS)(
      '%s: a code keeps the own active code link; the code of another member gets 409 and stays unused',
      async medium => {
        const { ana, bea } = await insertMembers()
        expect(await confirmCode(medium, ana)).toMatchObject({ status: 200, consumed: true })
        const linked = await identities()
        expect(linked).toEqual([activeIdentity(ana, 'code')])

        expect(await confirmCode(medium, ana)).toMatchObject({ status: 200, consumed: true })
        expect(await identities()).toEqual(linked)

        // In a conversation with no account row, only the identity refuses the code.
        expect(await confirmCode(medium, bea, OTHER_CONVERSATION[medium])).toEqual({
          status: 409,
          body: { ok: false, error: 'medium_identity_already_bound' },
          consumed: false,
        })
        expect(await identities()).toEqual(linked)
        expect(await activeAccountUsers()).toEqual([ana])
      }
    )
  })
})
