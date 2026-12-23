import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, withTransaction } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import {
  completeControlAdminInvitation,
  createControlAdminInvitation,
} from '../src/services/adminAuthService.js'
import { grantAgentAdditively } from '../src/services/directory/agentGrantAdditive.js'
import { passwordLoginData } from '../src/services/directory/login.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { excludeMember } from '../src/services/externalChannelExclusionService.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import { enqueueApprovalRequestedNotification } from '../src/services/notificationEmitter.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { createMediumLinkSession } from '../src/services/workflowApprovalMediumLinkSessionService.js'
import {
  listSlackApprovalTargets,
  resolveSlackProviderEventTarget,
} from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import {
  listTeamsApprovalTargets,
  resolveTeamsProviderEventTarget,
} from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import {
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import {
  type McpHostControlClaims,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { ADMIN, adminApp } from './helpers/externalChannelExclusionAdminFixtures.js'
import { createExclusionDatabase } from './helpers/externalChannelExclusionScenario.js'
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
  teamsReaderMessageIdentity,
  teamsResolveBody,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// A person an administrator excludes through the administrator API, followed
// through every way back into Slack, Teams and Telegram. The routes, the
// services and PostgreSQL are real; Kubernetes and the two providers are fakes.
// Every refusal is paired with a person who is not excluded and passes the same
// steps.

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

const describeRealPostgres = process.env.CONTROL_API_REAL_PG_ADMIN_URL ? describe : describe.skip

const HOST = TEAMS_FIXTURE.hostRef
const NAMESPACE = TEAMS_FIXTURE.namespace
const WORKSPACE = TEAMS_FIXTURE.slackWorkspaceId
const OTHER_WORKSPACE = 'T0FIXTURE2'
const TENANT = TEAMS_FIXTURE.tenantId

const SLACK = TEAMS_FIXTURE.slackChannelName
const SLACK_ELSEWHERE = 'slack-elsewhere-fixture'
const SLACK_NO_WORKSPACE = 'slack-no-workspace-fixture'
const TEAMS = TEAMS_FIXTURE.teamsChannelName
const TELEGRAM = 'telegram-fixture'

const SLACK_ROOT = 'https://slack.fixture.invalid/api'
const TELEGRAM_GROUP = '-100700000300'

type Medium = 'slack' | 'teams'
type Answer = { status: number; body: Record<string, unknown> }
type Member = { userId: string; email: string }

const MEDIUMS: Medium[] = ['slack', 'teams']
const CHANNEL_OF = { slack: SLACK, teams: TEAMS } as const
const SCOPE_OF = {
  slack: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
  teams: { kind: 'teams_tenant', providerScopeId: TENANT },
} as const

const DENIED = { status: 403, body: { error: 'communication_channel_access_denied' } }
const NOT_LINKED = { status: 404, body: { error: 'medium_account_not_found' } }
const TELEGRAM_CODE_REFUSED = { status: 404, body: { error: 'telegram_target_not_found' } }
const answeredAs = (userId: string): Answer => ({ status: 200, body: { userId } })
const codeRefused = (medium: Medium): Answer => ({
  status: 404,
  body: { ok: false, error: `${medium}_target_not_found` },
})

describeRealPostgres('a person an administrator excludes from the external channels', () => {
  let pool: Pool
  let closeDatabase: () => Promise<void>
  let cluster: TeamsGatewayFake
  let app: express.Express
  let controlAdminId: string
  /** The email the provider gives for an account; one that is not here matches nobody. */
  const emails = new Map<string, string>()
  let lookups = 0
  const previousSlackRoot = config.workflowApprovalSlackApiRoot

  beforeAll(async () => {
    const database = await createExclusionDatabase('ece_end_to_end')
    pool = database.pool
    closeDatabase = database.close
    testState.databasePool = pool
    config.workflowApprovalSlackApiRoot = SLACK_ROOT
    const admin = await pool.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, password_hash, role, status)
       VALUES ('admin-fixture', 'unused-fixture-hash', 'admin', 'active') RETURNING id`
    )
    controlAdminId = admin.rows[0]!.id
  }, 120_000)

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousSlackRoot
    await closeDatabase?.()
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_exclusions, external_channel_identities,
                external_channel_unmatched_senders, external_channel_lookup_pauses,
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                workflow_approval_requests, notification_deliveries, rate_limit_buckets,
                password_verification_pace, users CASCADE`
    )
    emails.clear()
    lookups = 0
    startCluster()
    startProviders()
    app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        cluster.gateway,
        new DirectRunAttributionBindingService(async () => {
          throw new Error('these messages bind no run')
        })
      )
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** Five channels of one Host, each open to everyone who has its agent. */
  function startCluster(): void {
    cluster = createTeamsGatewayFake()
    const slackChannels = [
      { name: SLACK, workspaceId: WORKSPACE },
      { name: SLACK_ELSEWHERE, workspaceId: OTHER_WORKSPACE },
      { name: SLACK_NO_WORKSPACE, workspaceId: '' },
    ]
    const channels = [
      ...slackChannels.map(item =>
        slackFixtureChannel({ ...item, secretName: `${item.name}-secret` })
      ),
      teamsFixtureChannel(),
      {
        metadata: { name: TELEGRAM, namespace: NAMESPACE },
        spec: {
          hostRef: HOST,
          credentialsSecretRef: { name: 'telegram-secret-fixture' },
          telegramSettings: { botHandle: '@clerum_fixture_bot' },
        },
      } as ReturnType<typeof teamsFixtureChannel>,
    ]
    for (const channel of channels) {
      cluster.setChannel({ ...channel, spec: { ...channel.spec, access: { mode: 'workspace' } } })
    }
    for (const { name, workspaceId } of slackChannels) {
      // The service keeps an `auth.test` answer per token for a minute.
      const token = `xoxb-fixture-${workspaceId || WORKSPACE}-${randomUUID()}`
      cluster.setSecret(NAMESPACE, `${name}-secret`, {
        ...slackFixtureSecretData(token),
        'slack-signing-secret': Buffer.from('fixture-signing-secret').toString('base64'),
      })
    }
    cluster.setSecret(NAMESPACE, TEAMS_FIXTURE.teamsSecretName, teamsFixtureSecretData())
  }

  /** Slack and the Teams Bot Connector at the HTTP boundary. */
  function startProviders(): void {
    const emailOf = (account: string) => emails.get(account) ?? `nobody-${account}@example.test`
    const teams = createTeamsBotConnectorFake({
      memberAnswer: ({ askedObjectId, tenantId }) => {
        lookups += 1
        const email = emailOf(askedObjectId)
        return {
          kind: 'json',
          status: 200,
          body: {
            aadObjectId: askedObjectId,
            tenantId: tenantId === 'amer' ? TENANT : tenantId,
            userPrincipalName: email,
            email,
            userRole: 'user',
          },
        }
      },
    })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(SLACK_ROOT)) return teams.fetchMock(input, init)
      const url = new URL(String(input))
      const teamId = /xoxb-fixture-(\w+)-/.exec(
        String(new Headers(init?.headers).get('authorization'))
      )![1]
      const answer = (body: Record<string, unknown>) =>
        Response.json(
          { ok: true, ...body },
          { headers: { 'x-oauth-scopes': 'users:read,users:read.email' } }
        )
      if (url.pathname.endsWith('/auth.test')) return answer({ user_id: 'U0BOT', team_id: teamId })
      lookups += 1
      const id = url.searchParams.get('user')!
      return answer({ user: { id, team_id: teamId, profile: { email: emailOf(id) } } })
    })
  }

  /** A member who has the agent of the channels. */
  async function member(options: { agent: boolean } = { agent: true }): Promise<Member> {
    const userId = randomUUID()
    const email = `${userId}@example.test`
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'exclusion fixture')`, [
      userId,
      email,
    ])
    if (options.agent) {
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
        userId,
        HOST,
      ])
    }
    return { userId, email }
  }

  /** A provider account; with a member, the provider gives the member's email for it. */
  function newAccount(medium: Medium, owner?: Member): string {
    const account =
      medium === 'teams' ? randomUUID() : `U0${randomBytes(5).toString('hex').toUpperCase()}`
    if (owner) emails.set(account, owner.email)
    return account
  }

  const excludeByApi = (userId: string, scope: unknown) =>
    request(adminApp()).post(`/admin/users/${userId}/external-channel-exclusions`).send({ scope })

  /** Excludes the member as an administrator does, and returns the id of the exclusion. */
  async function exclude(userId: string, scope: unknown): Promise<string> {
    return (await excludeByApi(userId, scope).expect(201)).body.id
  }

  async function revert(userId: string, exclusionId: string): Promise<void> {
    await request(adminApp())
      .delete(`/admin/users/${userId}/external-channel-exclusions/${exclusionId}`)
      .expect(204)
  }

  async function post(path: string, body: Record<string, unknown>): Promise<Answer> {
    const { token } = issueMcpHostControlJwt('sandbox-recipes', 'exclusion-end-to-end', [HOST], {
      scopes: ['workflow:approval:resolve'],
    })
    const response = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    return { status: response.status, body: response.body }
  }

  const providerTarget = (communicationChannelName: string) => ({
    hostRef: HOST,
    communicationChannelNamespace: NAMESPACE,
    communicationChannelName,
  })

  /** The answer to one message of the account, asked as the Host asks it. */
  function message(medium: Medium, account: string, channelName: string = CHANNEL_OF[medium]) {
    const body =
      medium === 'teams'
        ? teamsResolveBody({
            identity: teamsReaderMessageIdentity({
              senderId: `29:${account}`,
              directoryUserId: account,
            }),
            channelName,
          })
        : {
            providerIdentity: {
              medium,
              providerUserId: account,
              providerWorkspaceId: channelName === SLACK_ELSEWHERE ? OTHER_WORKSPACE : WORKSPACE,
              providerChannelId: `D0${account}`,
              providerChannelType: 'im',
              providerTarget: providerTarget(channelName),
            },
          }
    return post('/workflow-approval-mediums/resolve', body)
  }

  /** Lists the channels for the member, picks one and issues its link code. */
  async function issueCode(
    userId: string,
    medium: Medium,
    channelName: string = CHANNEL_OF[medium]
  ): Promise<string> {
    const params = { gateway: cluster.gateway, userId }
    const { items } = await (medium === 'teams'
      ? listTeamsApprovalTargets(params)
      : listSlackApprovalTargets(params))
    const targetId = items.find(item => item.channelName === channelName)?.id
    if (!targetId) throw new Error(`${medium}_target_not_listed`)
    const target = await (medium === 'teams'
      ? resolveTeamsProviderEventTarget({ ...params, targetId })
      : resolveSlackProviderEventTarget({ ...params, targetId }))
    const session = await createMediumLinkSession({
      userId,
      medium,
      providerWorkspaceId: target.providerWorkspaceId!,
      communicationChannelRef: `${target.channelNamespace}/${target.channelName}`,
    })
    return session.nonce
  }

  function confirmCode(
    medium: Medium,
    nonce: string,
    account: string,
    channelName: string = CHANNEL_OF[medium]
  ): Promise<Answer> {
    return post('/workflow-approval-mediums/link-sessions/confirm', {
      nonce,
      medium,
      providerUserId: medium === 'teams' ? `29:${account}` : account,
      ...(medium === 'teams' ? { providerDirectoryUserId: account } : {}),
      providerWorkspaceId: medium === 'teams' ? TENANT : WORKSPACE,
      providerChannelId: medium === 'teams' ? TEAMS_FIXTURE.conversationId : `D0${account}`,
      providerChannelType: medium === 'teams' ? 'channel' : 'im',
      communicationChannelRef: `${NAMESPACE}/${channelName}`,
    })
  }

  /** The member's links: `active`, or the reason each identity ended with. */
  async function linksOf(userId: string): Promise<string[]> {
    const { rows } = await pool.query<{ state: string }>(
      `SELECT COALESCE(disabled_reason, 'active') AS state
         FROM external_channel_identities WHERE user_id = $1 ORDER BY created_at, id`,
      [userId]
    )
    return rows.map(row => row.state)
  }

  /** The member's active account rows, by conversation. */
  async function activeRowsOf(userId: string): Promise<string[]> {
    const { rows } = await pool.query<{ conversation: string }>(
      `SELECT provider_channel_id AS conversation FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND disabled_at IS NULL ORDER BY provider_channel_id`,
      [userId]
    )
    return rows.map(row => row.conversation)
  }

  async function activeExclusionsOf(userId: string): Promise<number> {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM external_channel_exclusions
        WHERE user_id = $1 AND reverted_at IS NULL`,
      [userId]
    )
    return rows[0]!.count
  }

  async function holdsAgent(userId: string): Promise<boolean> {
    const held = await pool.query(
      `SELECT 1 FROM user_agents WHERE user_id = $1 AND agent_name = $2`,
      [userId, HOST]
    )
    return held.rowCount === 1
  }

  describe.each(MEDIUMS)('%s', medium => {
    it('does not come back by email or by code, also after a new grant to everyone and a new login', async () => {
      const people = { excluded: await member(), other: await member() }
      const linked = { excluded: '', other: '' }
      const codes = { excluded: [] as string[], other: [] as string[] }
      for (const name of ['excluded', 'other'] as const) {
        const person = people[name]
        linked[name] = newAccount(medium, person)
        expect(await message(medium, linked[name])).toEqual(answeredAs(person.userId))
        // Codes the person asked for while they had access.
        for (let index = 0; index < 4; index += 1) {
          codes[name].push(await issueCode(person.userId, medium))
        }
      }

      /** Every way in: the linked account, a second one with the email, a code from each. */
      const attempts = async (name: 'excluded' | 'other') => ({
        linkedAccount: await message(medium, linked[name]),
        accountWithTheEmail: await message(medium, newAccount(medium, people[name])),
        codeFromTheLinkedAccount: await confirmCode(medium, codes[name].pop()!, linked[name]),
        codeFromAnotherAccount: await confirmCode(medium, codes[name].pop()!, newAccount(medium)),
      })
      const refused = {
        linkedAccount: DENIED,
        accountWithTheEmail: DENIED,
        codeFromTheLinkedAccount: codeRefused(medium),
        codeFromAnotherAccount: codeRefused(medium),
      }
      const accepted = {
        linkedAccount: answeredAs(people.other.userId),
        accountWithTheEmail: answeredAs(people.other.userId),
        codeFromTheLinkedAccount: { status: 200 },
        codeFromAnotherAccount: { status: 200 },
      }

      await exclude(people.excluded.userId, SCOPE_OF[medium])

      expect(await attempts('excluded')).toEqual(refused)
      expect(await attempts('other')).toMatchObject(accepted)
      await expect(issueCode(people.excluded.userId, medium)).rejects.toThrow(
        `${medium}_target_not_listed`
      )

      // Both lose the agent and get it back with everyone, and both sign in again.
      await pool.query(`DELETE FROM user_agents`)
      expect(await message(medium, linked.other)).toEqual(DENIED)
      await withTransaction(db =>
        grantAgentAdditively({
          db,
          agentName: HOST,
          contextRef: null,
          subjects: { kind: 'every_active_user' },
          operatorSub: controlAdminId,
          detailRef: null,
        })
      )
      for (const { userId, email } of Object.values(people)) {
        const password = randomUUID()
        await pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
          userId,
          await bcrypt.hash(password, 12),
        ])
        // One password check at a time is allowed; the two people sign in back to back.
        await pool.query(`DELETE FROM password_verification_pace`)
        expect(await passwordLoginData({ email, password })).toMatchObject({ user: { id: userId } })
        expect(await holdsAgent(userId)).toBe(true)
      }

      expect(await attempts('excluded')).toEqual(refused)
      expect(await attempts('other')).toMatchObject(accepted)
      expect(await linksOf(people.excluded.userId)).toEqual(['admin_removal'])
      expect(await activeRowsOf(people.excluded.userId)).toEqual([])
    })

    it('links again by email and by code once the exclusion is reverted', async () => {
      const { userId, email } = await member()
      const byEmail = newAccount(medium, { userId, email })
      const byCode = newAccount(medium)
      expect(await message(medium, byEmail)).toEqual(answeredAs(userId))
      expect(await confirmCode(medium, await issueCode(userId, medium), byCode)).toMatchObject({
        status: 200,
      })
      const waitingCode = await issueCode(userId, medium)
      const exclusion = await exclude(userId, SCOPE_OF[medium])
      expect(await linksOf(userId)).toEqual(['admin_removal', 'admin_removal'])
      expect(await message(medium, byEmail)).toEqual(DENIED)
      expect(await message(medium, byCode)).toEqual(DENIED)
      expect(await confirmCode(medium, waitingCode, byCode)).toEqual(codeRefused(medium))

      await revert(userId, exclusion)

      expect(await linksOf(userId)).toEqual(['admin_removal', 'admin_removal'])
      expect(await message(medium, byEmail)).toEqual(answeredAs(userId))
      expect(await message(medium, byCode)).toEqual(NOT_LINKED)
      expect(await confirmCode(medium, waitingCode, byCode)).toMatchObject({ status: 200 })
      expect(await message(medium, byCode)).toEqual(answeredAs(userId))
    })

    it('is refused again when excluded a second time with no link in between', async () => {
      const person = await member()
      const account = newAccount(medium, person)
      expect(await message(medium, account)).toEqual(answeredAs(person.userId))
      await revert(person.userId, await exclude(person.userId, SCOPE_OF[medium]))
      const before = lookups

      const second = await exclude(person.userId, SCOPE_OF[medium])

      expect(await message(medium, account)).toEqual(DENIED)
      expect(await message(medium, newAccount(medium, person))).toEqual(DENIED)
      expect(await linksOf(person.userId)).toEqual(['admin_removal'])
      // Only the account nobody had linked was looked up.
      expect(lookups).toBe(before + 1)

      await revert(person.userId, second)
      expect(await message(medium, account)).toEqual(answeredAs(person.userId))
      expect(await linksOf(person.userId)).toEqual(['admin_removal', 'active'])
    })

    it('links with a code, not by email, on an account taken from a deleted member before', async () => {
      const deleted = await member()
      const person = await member()
      const account = newAccount(medium, deleted)
      expect(await message(medium, account)).toEqual(answeredAs(deleted.userId))
      await exclude(deleted.userId, SCOPE_OF[medium])
      await expect(
        retireDesktopUser(
          { kind: 'control_admin', controlAdminId },
          deleted.userId,
          'removed by the test',
          `removal-${randomUUID()}`,
          null,
          { retainWithoutLinkHistory: false }
        )
      ).resolves.toMatchObject({ outcome: 'deleted' })
      expect(await activeExclusionsOf(deleted.userId)).toBe(0)

      // The account serves the next person, who links it with a code.
      emails.set(account, person.email)
      const link = async () => confirmCode(medium, await issueCode(person.userId, medium), account)
      expect(await link()).toMatchObject({ status: 200 })
      const exclusion = await exclude(person.userId, SCOPE_OF[medium])
      expect(await message(medium, account)).toEqual(DENIED)
      await revert(person.userId, exclusion)

      // The removal from the deleted member still stands, so the email links nobody.
      const before = lookups
      expect(await message(medium, account)).toEqual(NOT_LINKED)
      expect(lookups).toBe(before)
      expect(await linksOf(person.userId)).toEqual(['admin_removal'])
      expect(await message(medium, newAccount(medium, person))).toEqual(answeredAs(person.userId))

      expect(await link()).toMatchObject({ status: 200 })
      expect(await message(medium, account)).toEqual(answeredAs(person.userId))
    })

    it('gets no access from an invitation that hands over the teams of its inviter', async () => {
      /** An administrator whose own member has the agent through a team hands over to `email`. */
      const handOverTo = async ({ email }: Member) => {
        const username = `inviter-${randomUUID()}`
        const inviter = await pool.query<{ id: string }>(
          `INSERT INTO control_admin_users (username, email, password_hash, role, status)
           VALUES ($1, $2, 'unused-fixture-hash', 'admin', 'active') RETURNING id`,
          [username, `${username}@example.test`]
        )
        const team = await pool.query<{ id: string }>(
          `INSERT INTO teams (name) VALUES ($1) RETURNING id`,
          [`team-${randomUUID()}`]
        )
        await pool.query(
          `WITH inviter AS (INSERT INTO users (email, name) VALUES ($1, 'inviter') RETURNING id),
                agent AS (INSERT INTO team_agents (team_id, agent_name) VALUES ($2, $3))
           INSERT INTO team_members (team_id, user_id, role, status)
           SELECT $2, id, 'admin', 'active' FROM inviter`,
          [`${username}@example.test`, team.rows[0]!.id, HOST]
        )
        const invitation = await createControlAdminInvitation(email, inviter.rows[0]!.id, {
          replaceInviter: true,
        })
        if ('error' in invitation) throw new Error(invitation.error)
        const completed = await completeControlAdminInvitation({
          email,
          invitationId: invitation.id,
          username: `invited-${randomUUID()}`,
          passwordHash: 'unused-fixture-hash',
        })
        if ('error' in completed) throw new Error(completed.error)
        return team.rows[0]!.id
      }
      const teamsOf = async (userId: string) =>
        (
          await pool.query<{ team_id: string }>(
            `SELECT team_id FROM team_members WHERE user_id = $1 AND status = 'active'`,
            [userId]
          )
        ).rows.map(row => row.team_id)
      const excluded = await member({ agent: false })
      const other = await member({ agent: false })
      await exclude(excluded.userId, SCOPE_OF[medium])
      for (const person of [excluded, other]) {
        expect(await message(medium, newAccount(medium, person))).toEqual(DENIED)
      }

      for (const person of [excluded, other]) {
        const team = await handOverTo(person)
        expect(await teamsOf(person.userId)).toEqual([team])
      }

      expect(await message(medium, newAccount(medium, excluded))).toEqual(DENIED)
      expect(await linksOf(excluded.userId)).toEqual([])
      expect(await message(medium, newAccount(medium, other))).toEqual(answeredAs(other.userId))
      if (medium === 'slack') {
        // The teams are real: the same person is answered where no exclusion applies.
        expect(await message(medium, newAccount(medium, excluded), SLACK_ELSEWHERE)).toEqual(
          answeredAs(excluded.userId)
        )
      }
    })
  })

  it('cannot confirm a code of a Slack channel without a workspace, and nothing is written', async () => {
    const excluded = await member()
    const other = await member()
    const code = await issueCode(excluded.userId, 'slack', SLACK_NO_WORKSPACE)
    const otherCode = await issueCode(other.userId, 'slack', SLACK_NO_WORKSPACE)
    await exclude(excluded.userId, SCOPE_OF.slack)
    const channelBefore = cluster.getChannel(NAMESPACE, SLACK_NO_WORKSPACE)
    cluster.resetCounts()

    expect(await confirmCode('slack', code, newAccount('slack'), SLACK_NO_WORKSPACE)).toEqual(
      codeRefused('slack')
    )

    expect(await linksOf(excluded.userId)).toEqual([])
    expect(
      (
        await pool.query(`SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1`, [
          excluded.userId,
        ])
      ).rowCount
    ).toBe(0)
    // The channel was read, and gave no reason to refuse; it was not written.
    expect(cluster.resourceReads(SLACK_NO_WORKSPACE)).toBeGreaterThan(0)
    expect(cluster.mutateResourceCalls).toEqual([])
    expect(cluster.getChannel(NAMESPACE, SLACK_NO_WORKSPACE)).toEqual(channelBefore)

    expect(
      await confirmCode('slack', otherCode, newAccount('slack'), SLACK_NO_WORKSPACE)
    ).toMatchObject({ status: 200 })
    expect(await linksOf(other.userId)).toEqual(['active'])
    expect(cluster.mutateResourceCalls).toMatchObject([{ name: SLACK_NO_WORKSPACE }])
    expect(cluster.getChannel(NAMESPACE, SLACK_NO_WORKSPACE)).not.toEqual(channelBefore)
  })

  describe('telegram', () => {
    type Conversation = { providerChannelId: string; providerChannelType: 'private' | 'group' }
    const direct = (account: string): Conversation => ({
      providerChannelId: account,
      providerChannelType: 'private',
    })
    const GROUP: Conversation = { providerChannelId: TELEGRAM_GROUP, providerChannelType: 'group' }

    const messageFrom = (account: string, conversation = direct(account)) =>
      post('/workflow-approval-mediums/resolve', {
        providerIdentity: {
          medium: 'telegram',
          providerUserId: account,
          ...conversation,
          providerTarget: providerTarget(TELEGRAM),
        },
      })

    async function telegramCode(userId: string): Promise<string> {
      const params = { gateway: cluster.gateway, userId }
      const { items } = await listTelegramApprovalTargets(params)
      if (items.length !== 1) throw new Error('telegram_target_not_listed')
      return (await createTelegramProviderEventChallenge({ ...params, targetId: items[0]!.id }))
        .code
    }

    const confirmFrom = (code: string, account: string, conversation = direct(account)) =>
      post('/workflow-approval-mediums/telegram/challenges/confirm-provider-event', {
        code,
        providerUserId: account,
        ...conversation,
        providerTarget: providerTarget(TELEGRAM),
      })

    async function link(userId: string, account: string, conversation?: Conversation) {
      const answer = await confirmFrom(await telegramCode(userId), account, conversation)
      expect(answer).toMatchObject({ status: 200 })
      return String(answer.body.accountId)
    }

    const newTelegramAccount = () => String(700_000_000 + (randomBytes(3).readUIntBE(0, 3) % 1e8))

    it.each([
      { how: 'an exclusion from Telegram', scope: { kind: 'telegram' } },
      { how: 'an exclusion from all channels', scope: { kind: 'all_channels' } },
      { how: 'the removal of the linked account', scope: null },
    ])('$how ends every row of the account and refuses every conversation', async ({ scope }) => {
      const excluded = await member()
      const sharing = await member()
      const shared = newTelegramAccount()
      const own = newTelegramAccount()
      const excludedRow = await link(excluded.userId, shared)
      await link(sharing.userId, shared, GROUP)
      await link(sharing.userId, own)
      const codes = [await telegramCode(excluded.userId), await telegramCode(excluded.userId)]
      const sharingCode = await telegramCode(sharing.userId)
      expect(await messageFrom(shared)).toEqual(answeredAs(excluded.userId))
      expect(await messageFrom(shared, GROUP)).toEqual(answeredAs(sharing.userId))

      if (scope) {
        await exclude(excluded.userId, scope)
      } else {
        await request(adminApp())
          .delete(`/admin/users/${excluded.userId}/workflow-approval-mediums/${excludedRow}`)
          .expect(204)
      }

      expect(await activeRowsOf(excluded.userId)).toEqual([])
      expect(await activeRowsOf(sharing.userId)).toEqual([own])
      expect(await activeExclusionsOf(excluded.userId)).toBe(1)
      expect(await activeExclusionsOf(sharing.userId)).toBe(0)
      for (const conversation of [
        direct(shared),
        GROUP,
        { ...GROUP, providerChannelId: '-100700000399' },
      ]) {
        expect(await messageFrom(shared, conversation)).toEqual(DENIED)
      }
      expect(await messageFrom(own)).toEqual(answeredAs(sharing.userId))

      // Neither the person from any account, nor another member from this one.
      expect(await confirmFrom(codes[0]!, shared)).toEqual(TELEGRAM_CODE_REFUSED)
      expect(await confirmFrom(codes[1]!, newTelegramAccount())).toEqual(TELEGRAM_CODE_REFUSED)
      expect(await confirmFrom(sharingCode, shared, GROUP)).toEqual(TELEGRAM_CODE_REFUSED)
      await expect(telegramCode(excluded.userId)).rejects.toThrow('telegram_target_not_listed')
      // The other member links any other account.
      await link(sharing.userId, newTelegramAccount())

      const [exclusion] = (
        await pool.query<{ id: string }>(
          `SELECT id FROM external_channel_exclusions WHERE user_id = $1`,
          [excluded.userId]
        )
      ).rows
      await revert(excluded.userId, exclusion!.id)
      expect(await messageFrom(shared)).toEqual(NOT_LINKED)
      expect(await confirmFrom(codes[0]!, shared)).toMatchObject({ status: 200 })
      expect(await confirmFrom(sharingCode, shared, GROUP)).toMatchObject({ status: 200 })
      expect(await messageFrom(shared)).toEqual(answeredAs(excluded.userId))
      expect(await messageFrom(shared, GROUP)).toEqual(answeredAs(sharing.userId))
    })

    it('an account the person had unlinked, and another member holds, is refused as well', async () => {
      const excluded = await member()
      const holder = await member()
      const account = newTelegramAccount()
      const row = await link(excluded.userId, account)
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway: cluster.gateway,
          userId: excluded.userId,
          accountId: row,
        })
      ).resolves.toBeTruthy()
      await link(holder.userId, account)
      expect(await messageFrom(account)).toEqual(answeredAs(holder.userId))

      const exclusion = await exclude(excluded.userId, { kind: 'telegram' })

      expect(await activeRowsOf(holder.userId)).toEqual([])
      expect(await messageFrom(account)).toEqual(DENIED)
      expect(await messageFrom(account, GROUP)).toEqual(DENIED)

      await revert(excluded.userId, exclusion)
      await link(holder.userId, account)
      expect(await messageFrom(account)).toEqual(answeredAs(holder.userId))
    })
  })

  describe.each(MEDIUMS)('approvals in %s', medium => {
    const RECIPES = 'sandbox-recipes'
    const CALLER = `${RECIPES}/caller-fixture`
    const channelRef = `${NAMESPACE}/${CHANNEL_OF[medium]}`
    const conversation = medium === 'teams' ? TEAMS_FIXTURE.conversationId : 'C0FIXTURE1'
    const scopeId = SCOPE_OF[medium].providerScopeId

    /** A pending approval of the member, with its notification waiting in the queue. */
    async function createApproval(userId: string) {
      const payload = {
        message: 'Approve the recipe run',
        metadata: {
          workflowTrigger: {
            providerBinding: {
              medium,
              providerChannelId: conversation,
              providerWorkspaceId: scopeId,
              communicationChannelRef: channelRef,
            },
          },
        },
      }
      const approval = await pool.query<{ id: string; expires_at: string }>(
        `INSERT INTO workflow_approval_requests
           (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
            idempotency_key)
         VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4)
         RETURNING id, expires_at`,
        [RECIPES, userId, JSON.stringify(payload), `idem-${randomUUID()}`]
      )
      const { id, expires_at: expiresAt } = approval.rows[0]!
      await pool.query(
        `INSERT INTO workflow_approval_trigger_intents
           (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
         VALUES ($1, $2, 'recipe', $3)`,
        [id, RECIPES, CALLER]
      )
      await enqueueApprovalRequestedNotification(pool as unknown as DbClient, {
        approvalRequestId: id,
        recipeNamespace: RECIPES,
        recipeName: 'recipe',
        targetUserId: userId,
        payload,
        expiresAt,
      })
      return id
    }

    /** The approvals whose notification the next poll of the channel hands out. */
    async function deliveredApprovals(): Promise<string[]> {
      const claimed = await claimNotificationDeliveries({
        medium,
        adapter: externalChannelMediumAdapterFor(medium),
        communicationChannelRef: channelRef,
        providerWorkspaceId: scopeId,
        hostRef: CALLER,
        limit: 10,
      })
      const { rows } = await pool.query<{ id: string }>(
        `SELECT split_part(dedupe_key, ':', 1) AS id
           FROM notification_deliveries WHERE id = ANY($1::uuid[])`,
        [claimed.map(row => row.id)]
      )
      return rows.map(row => row.id)
    }

    async function pressApprove(approvalRequestId: string, account: string) {
      const claims = jwt.decode(
        issueMcpHostControlJwt(RECIPES, 'caller-fixture', [CALLER], {
          scopes: ['workflow:approval:resolve'],
        }).token
      ) as McpHostControlClaims
      const result = await recordProviderApprovalDecision({
        serviceUrl: medium === 'teams' ? TEAMS_FIXTURE.serviceUrl : null,
        approvalRequestId,
        mediumIdentity: {
          medium,
          providerUserId: medium === 'teams' ? `29:${account}` : account,
          ...(medium === 'teams' ? { providerDirectoryUserId: account } : {}),
          providerWorkspaceId: scopeId,
          providerChannelId: conversation,
          providerTarget: {
            communicationChannelAlias: createHash('sha256')
              .update(channelRef)
              .digest('hex')
              .slice(0, 16),
          },
        },
        providerEventId: `${medium}:${scopeId}:${conversation}:${randomUUID()}`,
        decision: 'approve',
        caller: { ...claims, hostRefs: [CALLER, HOST] },
        gateway: cluster.gateway,
        note: null,
      })
      const { rows } = await pool.query<{ status: string }>(
        `SELECT status FROM workflow_approval_requests WHERE id = $1`,
        [approvalRequestId]
      )
      return { result, status: rows[0]!.status }
    }

    it('an excluded person gets no notification, and a button sent before decides nothing', async () => {
      const excluded = await member()
      const other = await member()
      const accounts = new Map<string, string>()
      const sentBefore = new Map<string, string>()
      for (const person of [excluded, other]) {
        const account = newAccount(medium, person)
        accounts.set(person.userId, account)
        expect(await message(medium, account)).toEqual(answeredAs(person.userId))
        await pool.query(
          `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
           VALUES ($1, $2, 'recipe')`,
          [person.userId, RECIPES]
        )
        sentBefore.set(person.userId, await createApproval(person.userId))
      }
      expect((await deliveredApprovals()).sort()).toEqual([...sentBefore.values()].sort())
      await createApproval(excluded.userId)

      await exclude(excluded.userId, SCOPE_OF[medium])

      await createApproval(excluded.userId)
      const forOther = await createApproval(other.userId)
      expect(await deliveredApprovals()).toEqual([forOther])
      expect(
        await pressApprove(sentBefore.get(excluded.userId)!, accounts.get(excluded.userId)!)
      ).toEqual({
        result: { ok: false, status: 403, error: 'medium_identity_not_verified' },
        status: 'pending',
      })
      expect(
        await pressApprove(sentBefore.get(other.userId)!, accounts.get(other.userId)!)
      ).toMatchObject({ result: { ok: true }, status: 'approved' })
    })
  })

  // The two sides are real calls. A lock on a table stops one of them where it
  // already holds its own locks, so the order of the two commits is certain.
  describe('while a link is being written', () => {
    const excludeFromWorkspace = (userId: string) =>
      excludeMember({ userId, scope: SCOPE_OF.slack, createdBy: ADMIN })

    async function waiterOf(pid: number): Promise<{ pid: number; query: string }> {
      const deadline = Date.now() + 10_000
      for (;;) {
        const { rows } = await pool.query<{ pid: number; query: string }>(
          `SELECT pid, query FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
          [pid]
        )
        if (rows.length === 1) return rows[0]!
        if (Date.now() > deadline) throw new Error(`${rows.length} backends wait for ${pid}`)
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }

    /**
     * Starts `first`, which stops at its first write to `table`, then runs
     * `meanwhile` with the pid of its backend, lets it go on, and waits for both.
     */
    async function whileStoppedAt<A, B>(
      table: 'external_channel_exclusions' | 'workflow_approval_medium_accounts',
      first: () => Promise<A>,
      meanwhile: (firstPid: number) => Promise<() => Promise<B>>
    ): Promise<{ first: A; second: B }> {
      const holder: PoolClient = await pool.connect()
      let running: Promise<A> | undefined
      try {
        await holder.query('BEGIN')
        const { rows } = await holder.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)
        await holder.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`)
        running = first()
        running.catch(() => undefined)
        const second = await meanwhile((await waiterOf(rows[0]!.pid)).pid)
        await holder.query('ROLLBACK')
        return { first: await running, second: await second() }
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
        await running?.catch(() => undefined)
      }
    }

    /** Starts `second`, which has to wait for the first side, and returns its result later. */
    const waitingFor =
      <B>(second: () => Promise<B>) =>
      async (firstPid: number) => {
        const running = second()
        running.catch(() => undefined)
        const { query } = await waiterOf(firstPid)
        expect(query).toMatch(/FROM users\s/)
        return () => running
      }

    async function start(origin: 'email' | 'code') {
      const person = await member()
      const account = newAccount('slack', person)
      const code = origin === 'code' ? await issueCode(person.userId, 'slack') : ''
      return {
        ...person,
        account,
        link: () =>
          origin === 'email' ? message('slack', account) : confirmCode('slack', code, account),
      }
    }

    it.each(['email', 'code'] as const)(
      'a link by %s that waits for the exclusion is refused',
      async origin => {
        const { userId, account, link } = await start(origin)

        const { first, second } = await whileStoppedAt(
          'external_channel_exclusions',
          () => excludeFromWorkspace(userId),
          waitingFor(link)
        )

        expect(first).toMatchObject({ kind: 'excluded', created: true })
        expect(second).toEqual(origin === 'email' ? DENIED : codeRefused('slack'))
        expect(await linksOf(userId)).toEqual([])
        expect(await activeRowsOf(userId)).toEqual([])

        // The same link, with nobody excluded.
        const free = await start(origin)
        expect(free.account).not.toBe(account)
        expect(await free.link()).toMatchObject({ status: 200 })
      }
    )

    it.each(['email', 'code'] as const)(
      'a link by %s that commits first is ended by the exclusion that waited for it',
      async origin => {
        const { userId, account, link } = await start(origin)

        const { first, second } = await whileStoppedAt(
          'workflow_approval_medium_accounts',
          link,
          waitingFor(() => excludeFromWorkspace(userId))
        )

        expect(first).toMatchObject({ status: 200 })
        expect(second).toMatchObject({ kind: 'excluded', created: true })
        expect(await linksOf(userId)).toEqual(['admin_removal'])
        expect(await activeRowsOf(userId)).toEqual([])
        expect(await message('slack', account)).toEqual(DENIED)
      }
    )

    it('a message that read the exclusions before one commits is answered once, the next is refused', async () => {
      const { userId, account } = await start('email')
      expect(await message('slack', account)).toEqual(answeredAs(userId))

      const { first, second } = await whileStoppedAt(
        'external_channel_exclusions',
        () => excludeFromWorkspace(userId),
        async () => {
          const answer = await message('slack', account)
          return async () => answer
        }
      )

      expect(first).toMatchObject({ kind: 'excluded', created: true })
      expect(second).toEqual(answeredAs(userId))
      expect(await message('slack', account)).toEqual(DENIED)
    })
  })
})
