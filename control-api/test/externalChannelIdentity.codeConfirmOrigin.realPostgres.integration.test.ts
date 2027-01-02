import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { listLinkedPeople } from '../src/services/externalChannelPeopleService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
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
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// A person whose link came from the email match confirms a code for the same
// External channel identity, and the date the channel's People list shows for
// the link. Links are created by the resolve route and confirmed by the confirm
// route, on real PostgreSQL; Slack and Teams are replaced at `fetch`, the
// Kubernetes API at the gateway.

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

type Medium = 'slack' | 'teams'

/** One sender: the ids its messages carry and the account id of its identity key. */
type Sender = { providerUserId: string; accountId: string; conversationId: string; email: string }

const SENDERS: Record<Medium, { confirmed: Sender; unconfirmed: Sender }> = {
  slack: {
    confirmed: {
      providerUserId: 'U0CONFIRMED',
      accountId: 'U0CONFIRMED',
      conversationId: 'D0CONFIRMED',
      email: 'confirmed@example.test',
    },
    unconfirmed: {
      providerUserId: 'U0EMAILONLY',
      accountId: 'U0EMAILONLY',
      conversationId: 'D0EMAILONLY',
      email: 'email-only@example.test',
    },
  },
  teams: {
    confirmed: {
      providerUserId: TEAMS_FIXTURE.senderId,
      accountId: TEAMS_FIXTURE.objectUserId,
      conversationId: TEAMS_FIXTURE.conversationId,
      email: 'confirmed@example.test',
    },
    unconfirmed: {
      providerUserId: TEAMS_FIXTURE.otherSenderId,
      accountId: TEAMS_FIXTURE.otherObjectUserId,
      conversationId: TEAMS_FIXTURE.conversationId,
      email: 'email-only@example.test',
    },
  },
}

const FIRST_LINK_DATE = '2026-01-15T10:00:00.000Z'

const SCOPE_ID: Record<Medium, string> = {
  slack: TEAMS_FIXTURE.slackWorkspaceId,
  teams: TEAMS_FIXTURE.tenantId,
}
const CHANNEL: Record<Medium, string> = {
  slack: TEAMS_FIXTURE.slackChannelName,
  teams: TEAMS_FIXTURE.teamsChannelName,
}
const OTHER_CHANNEL: Record<Medium, string> = {
  slack: 'slack-other-fixture',
  teams: TEAMS_FIXTURE.otherTeamsChannelName,
}

function refOf(channelName: string): string {
  return `${TEAMS_FIXTURE.namespace}/${channelName}`
}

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

describeRealPostgres('code confirm of an email link (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let teamsFake: TeamsBotConnectorFake
  let app: express.Express
  let slackCalls: Array<{ method: string; user: string | null }>

  /** Slack's Web API at `fetch`; every other address goes to the Teams fake. */
  function stubProviders(): void {
    slackCalls = []
    teamsFake = createTeamsBotConnectorFake({
      memberAnswer: info => {
        const sender = Object.values(SENDERS.teams).find(
          candidate => candidate.accountId === info.askedObjectId
        )
        if (!sender) throw new Error(`unexpected Teams member read ${info.askedObjectId}`)
        return {
          kind: 'json',
          status: 200,
          body: {
            aadObjectId: sender.accountId,
            tenantId: TEAMS_FIXTURE.tenantId,
            userPrincipalName: sender.email,
            email: sender.email,
            userRole: 'user',
          },
        }
      },
    })
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (!url.startsWith(`${slackRoot}/`)) return teamsFake.fetchMock(input, init)
      const parsed = new URL(url)
      const method = parsed.pathname.split('/').pop() ?? ''
      const user = parsed.searchParams.get('user')
      slackCalls.push({ method, user })
      if (method === 'auth.test') {
        return jsonAnswer(
          { ok: true, user_id: 'U0BOT', team_id: TEAMS_FIXTURE.slackWorkspaceId },
          { 'x-oauth-scopes': 'users:read,users:read.email' }
        )
      }
      const sender = Object.values(SENDERS.slack).find(candidate => candidate.accountId === user)
      if (method !== 'users.info' || !sender) throw new Error(`unexpected Slack call ${url}`)
      return jsonAnswer({
        ok: true,
        user: {
          id: sender.accountId,
          team_id: TEAMS_FIXTURE.slackWorkspaceId,
          profile: { email: sender.email },
        },
      })
    })
  }

  /** The account ids whose email was looked up, and the number of provider calls. */
  function providerCalls(medium: Medium): { lookups: Array<string | null>; total: number } {
    if (medium === 'slack') {
      return {
        lookups: slackCalls.filter(call => call.method === 'users.info').map(call => call.user),
        total: slackCalls.length,
      }
    }
    return {
      lookups: teamsFake.calls.memberInfos.map(info => info.askedObjectId),
      total: teamsFake.calls.token.length + teamsFake.calls.member.length,
    }
  }

  /** The errors the route did not answer itself. */
  const routeErrors: unknown[] = []

  async function postAsHost(path: string, body: Record<string, unknown>) {
    const { token } = issueMcpHostControlJwt(
      'sandbox-recipes',
      'code-confirm-origin-fixture',
      [TEAMS_FIXTURE.hostRef],
      { scopes: ['workflow:approval:resolve'] }
    )
    const response = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  function sendMessage(medium: Medium, sender: Sender) {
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
          communicationChannelName: CHANNEL.slack,
        },
      },
    })
  }

  function confirmCode(medium: Medium, sender: Sender, nonce: string, channelName: string) {
    return postAsHost('/workflow-approval-mediums/link-sessions/confirm', {
      nonce,
      medium,
      providerUserId: sender.providerUserId,
      providerWorkspaceId: SCOPE_ID[medium],
      ...(medium === 'teams' ? { providerDirectoryUserId: sender.accountId } : {}),
      providerChannelId: sender.conversationId,
      providerChannelType: medium === 'slack' ? 'im' : 'channel',
      communicationChannelRef: refOf(channelName),
    })
  }

  function createSession(medium: Medium, userId: string, channelName: string) {
    return createMediumLinkSession({
      userId,
      medium,
      providerWorkspaceId: SCOPE_ID[medium],
      communicationChannelRef: refOf(channelName),
    })
  }

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'confirm origin user')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      id,
      TEAMS_FIXTURE.hostRef,
    ])
    return id
  }

  /** Both channels of the medium, open to the given users. */
  function setChannels(medium: Medium, accessUsers: string[]): void {
    for (const name of [CHANNEL[medium], OTHER_CHANNEL[medium]]) {
      gatewayFake.setChannel(
        medium === 'slack'
          ? slackFixtureChannel({ name, accessUsers })
          : teamsFixtureChannel({ name, accessUsers })
      )
    }
  }

  async function identitiesOf(userId: string) {
    const { rows } = await pool.query(
      `SELECT id, origin, disabled_at IS NULL AS active
         FROM external_channel_identities WHERE user_id = $1 ORDER BY created_at, id`,
      [userId]
    )
    return rows as Array<{ id: string; origin: string; active: boolean }>
  }

  async function sessionConsumed(sessionId: string): Promise<boolean> {
    const { rows } = await pool.query<{ consumed: boolean }>(
      `SELECT consumed_at IS NOT NULL AS consumed
         FROM workflow_approval_medium_challenges WHERE id = $1`,
      [sessionId]
    )
    return rows[0]!.consumed
  }

  /** Links the sender through its first message and returns the email identity. */
  async function linkByEmail(medium: Medium, sender: Sender, userId: string): Promise<string> {
    expect(await sendMessage(medium, sender)).toEqual({ status: 200, body: { userId } })
    const rows = await identitiesOf(userId)
    expect(rows).toEqual([{ id: expect.any(String), origin: 'email', active: true }])
    return rows[0]!.id
  }

  /** The server's clock, which dates the links: it may run on another machine. */
  async function databaseNow(): Promise<number> {
    const { rows } = await pool.query<{ now: Date }>(`SELECT clock_timestamp() AS now`)
    return rows[0]!.now.getTime()
  }

  /** Moves the date of the user's one identity to the past, as if it were an old link. */
  async function backdateLink(userId: string): Promise<void> {
    const moved = await pool.query(
      `UPDATE external_channel_identities SET created_at = $2 WHERE user_id = $1`,
      [userId, FIRST_LINK_DATE]
    )
    expect(moved.rowCount).toBe(1)
  }

  async function linkedPeople(medium: Medium, channelName = CHANNEL[medium]) {
    return (await listLinkedPeople(refOf(channelName), [])).items
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eciconfirmorigin_${randomBytes(6).toString('hex')}`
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
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, rate_limit_buckets, users CASCADE`
    )
    stubProviders()
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.teamsSecretName,
      teamsFixtureSecretData()
    )
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.slackSecretName,
      slackFixtureSecretData()
    )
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
    app.use((error: unknown, _req: Request, _res: Response, next: NextFunction) => {
      routeErrors.push(error)
      next(error)
    })
  })

  afterEach(() => {
    routeErrors.length = 0
    vi.unstubAllGlobals()
  })

  describe.each(['slack', 'teams'] as const)('%s', medium => {
    const { confirmed } = SENDERS[medium]

    it('a code confirm turns the own email link into a code link', async () => {
      const userId = await insertUser(confirmed.email)
      setChannels(medium, [userId])
      const identityId = await linkByEmail(medium, confirmed, userId)
      const session = await createSession(medium, userId, CHANNEL[medium])

      const answer = await confirmCode(medium, confirmed, session.nonce, CHANNEL[medium])

      expect(answer).toMatchObject({ status: 200, body: { ok: true } })
      expect(await sessionConsumed(session.id)).toBe(true)
      expect(await identitiesOf(userId)).toEqual([{ id: identityId, origin: 'code', active: true }])
    })

    it('the People list shows a real link by email, then by code in a second channel', async () => {
      const userId = await insertUser(confirmed.email)
      setChannels(medium, [userId])
      const linkedFrom = await databaseNow()
      await linkByEmail(medium, confirmed, userId)
      const linkedUntil = await databaseNow()

      const person = {
        userId,
        name: 'confirm origin user',
        email: confirmed.email,
        medium,
        providerWorkspaceId: SCOPE_ID[medium],
        providerAccountId: confirmed.accountId,
        linkedBy: 'email',
        linkedSince: expect.any(String),
      }
      const people = await linkedPeople(medium)
      expect(people).toEqual([person])
      const { linkedSince } = people[0]!
      expect(Date.parse(linkedSince)).toBeGreaterThanOrEqual(linkedFrom)
      expect(Date.parse(linkedSince)).toBeLessThanOrEqual(linkedUntil)
      expect(await linkedPeople(medium, OTHER_CHANNEL[medium])).toEqual([])

      const session = await createSession(medium, userId, OTHER_CHANNEL[medium])
      const answer = await confirmCode(medium, confirmed, session.nonce, OTHER_CHANNEL[medium])
      expect(answer).toMatchObject({ status: 200, body: { ok: true } })

      // One link stands for both channels, so both show its method and date.
      const confirmedPerson = { ...person, linkedBy: 'code', linkedSince }
      expect(await linkedPeople(medium)).toEqual([confirmedPerson])
      expect(await linkedPeople(medium, OTHER_CHANNEL[medium])).toEqual([confirmedPerson])
    })

    it('a new link by code after an unlink shows its own date', async () => {
      const userId = await insertUser(confirmed.email)
      setChannels(medium, [userId])
      const identityId = await linkByEmail(medium, confirmed, userId)
      await backdateLink(userId)
      expect(await linkedPeople(medium)).toEqual([
        expect.objectContaining({ userId, linkedBy: 'email', linkedSince: FIRST_LINK_DATE }),
      ])

      const accounts = await pool.query<{ id: string }>(
        `SELECT id FROM workflow_approval_medium_accounts WHERE user_id = $1 AND disabled_at IS NULL`,
        [userId]
      )
      expect(accounts.rows).toHaveLength(1)
      expect(
        await disableVerifiedMediumAccountWithTelegramAssociations({
          gateway: gatewayFake.gateway,
          userId,
          accountId: accounts.rows[0]!.id,
        })
      ).toBe(true)
      expect(await linkedPeople(medium)).toEqual([])

      const session = await createSession(medium, userId, CHANNEL[medium])
      const relinkedFrom = await databaseNow()
      const answer = await confirmCode(medium, confirmed, session.nonce, CHANNEL[medium])
      expect(answer).toMatchObject({ status: 200, body: { ok: true } })

      // The confirm took the ended link up again; it did not write a second one.
      expect(await identitiesOf(userId)).toEqual([{ id: identityId, origin: 'code', active: true }])
      const people = await linkedPeople(medium)
      expect(people).toEqual([expect.objectContaining({ userId, linkedBy: 'code' })])
      expect(Date.parse(people[0]!.linkedSince)).toBeGreaterThanOrEqual(relinkedFrom)
      expect(Date.parse(people[0]!.linkedSince)).toBeLessThanOrEqual(await databaseNow())
    })

    it('a code confirm of an email link keeps the date of the link', async () => {
      const userId = await insertUser(confirmed.email)
      setChannels(medium, [userId])
      await linkByEmail(medium, confirmed, userId)
      await backdateLink(userId)
      const session = await createSession(medium, userId, CHANNEL[medium])

      const answer = await confirmCode(medium, confirmed, session.nonce, CHANNEL[medium])

      expect(answer).toMatchObject({ status: 200, body: { ok: true } })
      expect(await linkedPeople(medium)).toEqual([
        expect.objectContaining({ userId, linkedBy: 'code', linkedSince: FIRST_LINK_DATE }),
      ])
    })

    it('a refused account write leaves the email link as it was', async () => {
      const userId = await insertUser(confirmed.email)
      const otherUserId = await insertUser('other-member@example.test')
      setChannels(medium, [userId, otherUserId])
      const identityId = await linkByEmail(medium, confirmed, userId)
      // Another person holds the account row of this conversation in the other
      // channel, so the confirm there changes the identity and is then refused.
      const held = await pool.query<{ id: string }>(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
            provider_channel_id, communication_channel_ref, verified_at, projected)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), false)
         RETURNING id`,
        [
          otherUserId,
          medium,
          confirmed.providerUserId,
          medium === 'teams' ? confirmed.accountId : null,
          SCOPE_ID[medium],
          confirmed.conversationId,
          refOf(OTHER_CHANNEL[medium]),
        ]
      )
      const session = await createSession(medium, userId, OTHER_CHANNEL[medium])

      const refused = await confirmCode(medium, confirmed, session.nonce, OTHER_CHANNEL[medium])

      expect(refused).toEqual({
        status: 409,
        body: { ok: false, error: 'medium_identity_already_bound' },
      })
      expect(await sessionConsumed(session.id)).toBe(false)
      expect(await identitiesOf(userId)).toEqual([
        { id: identityId, origin: 'email', active: true },
      ])

      // Witness: only the account write stood in the way. Without that row the
      // same code confirms and the same identity becomes a code link.
      await pool.query(`DELETE FROM workflow_approval_medium_accounts WHERE id = $1`, [
        held.rows[0]!.id,
      ])
      const accepted = await confirmCode(medium, confirmed, session.nonce, OTHER_CHANNEL[medium])
      expect(accepted).toMatchObject({ status: 200, body: { ok: true } })
      expect(await identitiesOf(userId)).toEqual([{ id: identityId, origin: 'code', active: true }])
    })

    it('a day later only the email link that no code confirmed is looked up again', async () => {
      const { unconfirmed } = SENDERS[medium]
      const userId = await insertUser(confirmed.email)
      const emailOnlyUserId = await insertUser(unconfirmed.email)
      setChannels(medium, [userId, emailOnlyUserId])
      await linkByEmail(medium, confirmed, userId)
      await linkByEmail(medium, unconfirmed, emailOnlyUserId)
      expect(providerCalls(medium).lookups).toEqual([confirmed.accountId, unconfirmed.accountId])
      const session = await createSession(medium, userId, CHANNEL[medium])
      const answer = await confirmCode(medium, confirmed, session.nonce, CHANNEL[medium])
      expect(answer).toMatchObject({ status: 200, body: { ok: true } })
      const aged = await pool.query(
        `UPDATE external_channel_identities SET email_checked_at = now() - interval '25 hours'`
      )
      expect(aged.rowCount).toBe(2)
      const before = providerCalls(medium)

      expect(await sendMessage(medium, confirmed)).toEqual({ status: 200, body: { userId } })
      expect(providerCalls(medium)).toEqual(before)

      // Control: the link of the same age that no code confirmed is looked up once.
      expect(await sendMessage(medium, unconfirmed)).toEqual({
        status: 200,
        body: { userId: emailOnlyUserId },
      })
      expect(providerCalls(medium).lookups).toEqual([...before.lookups, unconfirmed.accountId])
    })
  })

  describe('what a Slack code confirm stores on the channel', () => {
    const { confirmed } = SENDERS.slack
    const channelName = CHANNEL.slack
    // An entry of the list that earlier versions wrote on every confirm.
    const oldEntry = {
      channelId: 'D0OLDENTRY',
      workspaceId: SCOPE_ID.slack,
      userIds: ['U0OLDENTRY'],
    }
    const storedSpec = () =>
      gatewayFake.getChannel(TEAMS_FIXTURE.namespace, channelName)?.spec as Record<string, unknown>

    /** The channel with these Slack settings and the old list, open to the user. */
    function setSlackChannel(userId: string, slackSettings: Record<string, unknown>) {
      const channel = slackFixtureChannel({ name: channelName, accessUsers: [userId] })
      const spec = { ...channel.spec, slackSettings, slack: [oldEntry] }
      gatewayFake.setChannel({ ...channel, spec })
      return spec
    }

    it('stores the workspace of the code on a channel that has none, and nothing else', async () => {
      const userId = await insertUser(confirmed.email)
      const spec = setSlackChannel(userId, { botHandle: 'evenfire-fixture' })
      const session = await createSession('slack', userId, channelName)

      const answer = await confirmCode('slack', confirmed, session.nonce, channelName)

      expect(answer).toMatchObject({ status: 200, body: { ok: true } })
      expect(await identitiesOf(userId)).toEqual([
        { id: expect.any(String), origin: 'code', active: true },
      ])
      expect(gatewayFake.channelWrites).toEqual([channelName])
      expect(storedSpec()).toEqual({
        ...spec,
        slackSettings: { botHandle: 'evenfire-fixture', workspaceId: SCOPE_ID.slack },
      })
    })

    it('writes nothing on a channel that stores the workspace', async () => {
      const userId = await insertUser(confirmed.email)
      const spec = setSlackChannel(userId, { workspaceId: SCOPE_ID.slack })
      const session = await createSession('slack', userId, channelName)

      const answer = await confirmCode('slack', confirmed, session.nonce, channelName)

      expect(answer).toMatchObject({ status: 200, body: { ok: true } })
      expect(await identitiesOf(userId)).toEqual([
        { id: expect.any(String), origin: 'code', active: true },
      ])
      expect(gatewayFake.channelWrites).toEqual([])
      expect(storedSpec()).toEqual(spec)
    })

    it('does not write the channel for a code from another workspace than the stored one', async () => {
      const userId = await insertUser(confirmed.email)
      const spec = setSlackChannel(userId, { workspaceId: 'T0OTHERSTORED' })
      const session = await createSession('slack', userId, channelName)

      const answer = await confirmCode('slack', confirmed, session.nonce, channelName)

      // The workspaces are compared after the link is stored, so the answer is
      // an error and the person stays linked.
      expect(answer.status).toBe(500)
      expect(routeErrors).toEqual([new Error('slack_workspace_mismatch')])
      expect(await sessionConsumed(session.id)).toBe(true)
      expect(await identitiesOf(userId)).toHaveLength(1)
      expect(gatewayFake.channelWrites).toEqual([])
      expect(storedSpec()).toEqual(spec)
    })
  })
})
