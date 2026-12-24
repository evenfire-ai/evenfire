import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS } from '../src/services/advisoryLockClasses.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { revertExclusion } from '../src/services/externalChannelExclusionService.js'
import { lockExternalChannelIdentityKey } from '../src/services/externalChannelIdentityKeyLock.js'
import {
  disableIdentityByIdForUser,
  listActiveIdentitiesWithoutAccount,
} from '../src/services/externalChannelIdentityRevocationService.js'
import {
  disableCommunicationChannelAccounts,
  disableExternalChannelIdentityKey,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import {
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// Ending an external channel identity by its id (the person's and the
// administrator's lists and deletes), and the delete of an already disabled
// Slack account row, on real PostgreSQL with a local Slack Web API fake and a
// CommunicationChannel gateway double.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  externalUserId: null as string | null,
}))

// The person's session: each request is authenticated as `externalUserId`.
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

const WORKSPACE = 'T0FIXTURE1'
const HOST = 'host-fixture'
const NS = 'channels'
const SENDER = 'U0SENDER1'
const CONV = 'D0CONV1'
const BOT_TOKEN = 'xoxb-fixture-token'
const TEAMS_SENDER_B = 'teams-sender-fixture-b'
const TEAMS_OBJECT_ID = TEAMS_FIXTURE.objectUserId

type ChannelFixture = {
  resource: {
    metadata: { name: string; namespace: string }
    spec: Record<string, unknown>
  }
  secretName: string
  secretData: Record<string, string>
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

describeRealPostgres('External channel identity revocation (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousRoot: string
  let closeSlack: () => Promise<void>
  const slack = { email: null as string | null, authCalls: 0, usersInfoCalls: 0 }
  const channels = new Map<string, ChannelFixture>()
  let beforeGetResource: ((namespace: string, name: string) => Promise<void> | void) | null = null

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      if (beforeGetResource) await beforeGetResource(namespace, name)
      const channel = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !channel) throw notFound()
      return structuredClone(channel.resource)
    },
    async getSecret(name: string, namespace: string) {
      const channel = [...channels.values()].find(
        candidate =>
          candidate.resource.metadata.namespace === namespace && candidate.secretName === name
      )
      if (!channel) throw notFound()
      return { data: structuredClone(channel.secretData) }
    },
    async listResource(plural: string) {
      if (plural !== 'communicationchannels') return []
      return [...channels.values()].map(channel => structuredClone(channel.resource))
    },
    async mutateResource(
      plural: string,
      name: string,
      mutate: (current: unknown) => unknown,
      namespace?: string
    ) {
      const key = `${namespace ?? NS}/${name}`
      const channel = channels.get(key)
      if (plural !== 'communicationchannels' || !channel) throw notFound()
      const result = mutate(structuredClone(channel.resource))
      if (result && typeof result === 'object') {
        channel.resource = {
          ...channel.resource,
          ...(result as Record<string, unknown>),
        } as ChannelFixture['resource']
      }
      return structuredClone(channel.resource)
    },
  } as unknown as K8sGateway

  function adminApp() {
    const instance = express()
    instance.use(express.json())
    instance.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = {
        sub: 'administrator-fixture',
      }
      next()
    })
    instance.use(createAdminUsersRouter(gateway))
    return instance
  }

  /** The person's medium routes, with a session of `userId`. */
  function personApp(userId: string) {
    testState.externalUserId = userId
    const instance = express()
    instance.use(express.json())
    instance.use(createExternalWorkflowApprovalMediumsRouter(gateway))
    return instance
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecirev_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid')
      if (url.pathname === '/api/auth.test') {
        slack.authCalls += 1
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-oauth-scopes': 'users:read,users:read.email',
        })
        res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: WORKSPACE }))
        return
      }
      if (url.pathname === '/api/users.info') {
        slack.usersInfoCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            user: {
              id: url.searchParams.get('user'),
              team_id: WORKSPACE,
              profile: slack.email === null ? {} : { email: slack.email },
            },
          })
        )
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
    closeSlack = () => new Promise(resolve => server.close(() => resolve()))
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
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                workflow_approval_medium_accounts, workflow_approval_medium_challenges,
                user_notification_preferences, user_agents, users CASCADE`
    )
    testState.externalUserId = null
    slack.email = null
    slack.authCalls = 0
    slack.usersInfoCalls = 0
    channels.clear()
    beforeGetResource = null
  })

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'revocation fixture')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
    return id
  }

  function addChannel(name: string, users: string[]): string {
    const resource = slackFixtureChannel({
      name,
      accessUsers: users,
      secretName: `cc-${name}-credentials`,
    })
    channels.set(`${NS}/${name}`, {
      resource: {
        metadata: { name, namespace: NS },
        spec: resource.spec as Record<string, unknown>,
      },
      secretName: `cc-${name}-credentials`,
      secretData: slackFixtureSecretData(BOT_TOKEN),
    })
    return `${NS}/${name}`
  }

  function addTeamsChannel(
    name: string,
    options: {
      users?: string[]
      teams?: string[]
      hostRef?: string
      tenantId?: string
      senderIds?: string[]
      conversationId?: string
    } = {}
  ): string {
    const resource = teamsFixtureChannel({
      name,
      hostRef: options.hostRef,
      tenantId: options.tenantId,
      secretName: `teams-${name}-credentials`,
      accessUsers: options.users,
      accessTeams: options.teams,
    })
    if (options.senderIds || options.conversationId) {
      ;(resource.spec as Record<string, unknown>).teams = [
        {
          channelId: options.conversationId ?? TEAMS_FIXTURE.conversationId,
          tenantId: options.tenantId ?? TEAMS_FIXTURE.tenantId,
          userIds: options.senderIds ?? [],
        },
      ]
    }
    channels.set(`${NS}/${name}`, {
      resource: {
        metadata: { name, namespace: NS },
        spec: resource.spec as Record<string, unknown>,
      },
      secretName: `teams-${name}-credentials`,
      secretData: teamsFixtureSecretData(),
    })
    return `${NS}/${name}`
  }

  function addSlackChannelWithGroups(name: string, users: string[], senderIds: string[]): string {
    const resource = slackFixtureChannel({
      name,
      accessUsers: users,
      secretName: `cc-${name}-credentials`,
    })
    ;(resource.spec as Record<string, unknown>).slack = [
      {
        workspaceId: WORKSPACE,
        channelId: CONV,
        userIds: senderIds,
      },
    ]
    channels.set(`${NS}/${name}`, {
      resource: {
        metadata: { name, namespace: NS },
        spec: resource.spec as Record<string, unknown>,
      },
      secretName: `cc-${name}-credentials`,
      secretData: slackFixtureSecretData(BOT_TOKEN),
    })
    return `${NS}/${name}`
  }

  function teamsIdentityFields(overrides: Record<string, unknown> = {}) {
    return {
      medium: 'teams',
      providerUserId: TEAMS_FIXTURE.senderId,
      providerWorkspaceId: TEAMS_FIXTURE.tenantId,
      providerDirectoryUserId: TEAMS_OBJECT_ID,
      providerChannelId: TEAMS_FIXTURE.conversationId,
      providerChannelType: 'channel',
      ...overrides,
    }
  }

  function resolveTeams(
    input: {
      senderId?: string
      objectId?: string | null
      tenantId?: string
      channelName?: string
      conversationId?: string
    } = {}
  ) {
    return resolveExternalChannelSender(
      {
        providerUserId: input.senderId ?? TEAMS_FIXTURE.senderId,
        providerWorkspaceId: input.tenantId ?? TEAMS_FIXTURE.tenantId,
        providerDirectoryUserId: input.objectId === undefined ? TEAMS_OBJECT_ID : input.objectId,
        serviceUrl: TEAMS_FIXTURE.serviceUrl,
        providerChannelId: input.conversationId ?? TEAMS_FIXTURE.conversationId,
        providerChannelType: 'channel',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NS,
          communicationChannelName: input.channelName ?? TEAMS_FIXTURE.teamsChannelName,
        },
      },
      { gateway },
      teamsChannelMediumAdapter
    )
  }

  async function teamsCodeLink(
    userId: string,
    options: {
      senderId?: string
      objectId?: string
      channelName?: string
      conversationId?: string
    } = {}
  ) {
    const session = await createMediumLinkSession({
      userId,
      medium: 'teams',
      providerWorkspaceId: TEAMS_FIXTURE.tenantId,
      communicationChannelRef: `${NS}/${options.channelName ?? TEAMS_FIXTURE.teamsChannelName}`,
    })
    return confirmMediumLinkSessionFromReader({
      nonce: session.nonce,
      identity: {
        medium: 'teams',
        providerUserId: options.senderId ?? TEAMS_FIXTURE.senderId,
        providerWorkspaceId: TEAMS_FIXTURE.tenantId,
        providerDirectoryUserId: options.objectId ?? TEAMS_OBJECT_ID,
        providerChannelId: options.conversationId ?? TEAMS_FIXTURE.conversationId,
        communicationChannelRef: `${NS}/${options.channelName ?? TEAMS_FIXTURE.teamsChannelName}`,
      },
      adapter: teamsChannelMediumAdapter,
    })
  }

  async function insertTeamsIdentity(
    userId: string,
    options: {
      objectId?: string
      reason?: 'user_unlink' | 'admin_removal' | 'retire' | null
      origin?: 'email' | 'code'
    } = {}
  ): Promise<string> {
    const reason = options.reason ?? null
    const result = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin,
          disabled_at, disabled_reason)
       VALUES ($1, 'teams', $2, $3, $4, CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, $5)
       RETURNING id`,
      [
        userId,
        TEAMS_FIXTURE.tenantId,
        (options.objectId ?? TEAMS_OBJECT_ID).toLowerCase(),
        options.origin ?? 'code',
        reason,
      ]
    )
    return result.rows[0]!.id
  }

  async function insertTeamsAccount(params: {
    userId: string
    senderId?: string
    objectId?: string | null
    ref?: string
    channelId?: string
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, projected)
       VALUES ($1, 'teams', $2, $3, $4, $5, $6, now(), true)
       RETURNING id`,
      [
        params.userId,
        params.senderId ?? TEAMS_FIXTURE.senderId,
        params.objectId === undefined
          ? TEAMS_OBJECT_ID.toLowerCase()
          : params.objectId === null
            ? null
            : params.objectId.toLowerCase(),
        TEAMS_FIXTURE.tenantId,
        params.channelId ?? TEAMS_FIXTURE.conversationId,
        params.ref ?? `${NS}/${TEAMS_FIXTURE.teamsChannelName}`,
      ]
    )
    return result.rows[0]!.id
  }

  async function rememberUserPreferredAccount(userId: string, accountId: string) {
    await pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
       VALUES ($1, 'teams', $2)
       ON CONFLICT (user_id)
       DO UPDATE SET preferred_account_id = EXCLUDED.preferred_account_id`,
      [userId, accountId]
    )
  }

  async function retirePlatformUser(userId: string) {
    const actorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'revocation-retire-fixture', 'admin', 'active')`,
      [actorId, `revocation-actor-${actorId}`]
    )
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      userId,
      'teams revocation fixture',
      `retire-${randomUUID()}`,
      `retire-request-${randomUUID()}`,
      { retainWithoutLinkHistory: true }
    )
  }

  function resolve(channelName: string, conv = CONV) {
    return resolveExternalChannelSender(
      {
        providerUserId: SENDER,
        providerWorkspaceId: WORKSPACE,
        providerDirectoryUserId: null,
        serviceUrl: null,
        providerChannelId: conv,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NS,
          communicationChannelName: channelName,
        },
      },
      { gateway },
      slackChannelMediumAdapter
    )
  }

  async function codeLink(userId: string, channelName: string) {
    const session = await createMediumLinkSession({
      userId,
      medium: 'slack',
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: `${NS}/${channelName}`,
    })
    return confirmMediumLinkSessionFromReader({
      nonce: session.nonce,
      identity: {
        medium: 'slack',
        providerUserId: SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: CONV,
        communicationChannelRef: `${NS}/${channelName}`,
      },
      adapter: slackChannelMediumAdapter,
    })
  }

  async function identities() {
    const { rows } = await pool.query(
      `SELECT id, user_id, origin, disabled_reason, disabled_at IS NULL AS active
         FROM external_channel_identities ORDER BY created_at, id`
    )
    return rows as Array<{
      id: string
      user_id: string
      origin: string
      disabled_reason: string | null
      active: boolean
    }>
  }

  /** Every account row with the columns a disable or a delete changes. */
  async function accountSnapshot() {
    const { rows } = await pool.query(
      `SELECT id, user_id, communication_channel_ref, projected,
              disabled_at::text AS disabled_at, updated_at::text AS updated_at
         FROM workflow_approval_medium_accounts ORDER BY created_at, communication_channel_ref`
    )
    return rows as Array<{
      id: string
      user_id: string
      communication_channel_ref: string
      projected: boolean
      disabled_at: string | null
      updated_at: string
    }>
  }

  async function accountIdOn(userId: string, ref: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND communication_channel_ref = $2`,
      [userId, ref]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }

  /** A code-linked Slack identity whose only channel was then deleted. */
  async function identityLeftByChannelDeletion(email: string) {
    const userId = await insertUser(email)
    const ref = addChannel('slack-a', [userId])
    expect(await codeLink(userId, 'slack-a')).toMatchObject({ ok: true })
    channels.delete(ref)
    await expect(disableCommunicationChannelAccounts(ref)).resolves.toBe(1)
    const [identity] = await identities()
    expect(identity).toMatchObject({ user_id: userId, active: true })
    return { userId, ref, identityId: identity!.id }
  }

  /** Reverts the one active exclusion that an administrator's removal left on the member. */
  async function revertOnlyExclusion(userId: string) {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM external_channel_exclusions WHERE user_id = $1 AND reverted_at IS NULL`,
      [userId]
    )
    expect(rows).toHaveLength(1)
    await expect(
      revertExclusion({ userId, exclusionId: rows[0]!.id, revertedBy: 'administrator-fixture' })
    ).resolves.toBe(true)
  }

  /** The ISO 8601 creation time of one identity row, as the lists return it. */
  async function identityCreatedAt(identityId: string): Promise<string> {
    const { rows } = await pool.query<{ created_at: Date }>(
      `SELECT created_at FROM external_channel_identities WHERE id = $1`,
      [identityId]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.created_at.toISOString()
  }

  /** The service's list and the answers of the administrator's and the person's list routes. */
  async function everyList(userId: string) {
    const service = await listActiveIdentitiesWithoutAccount(userId)
    const admin = await request(adminApp())
      .get(`/admin/users/${userId}/workflow-approval-mediums`)
      .expect(200)
    const person = await request(personApp(userId))
      .get('/external/workflow-approval-mediums')
      .expect(200)
    return { service, admin: admin.body, person: person.body }
  }

  describe('lists of identities without an account row', () => {
    it('an identity with an active account row is not listed; after its channel is deleted both lists show it', async () => {
      const ana = await insertUser('ana@example.test')
      const ref = addChannel('slack-a', [ana])
      expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
      const [identity] = await identities()

      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toEqual([])
      const before = await request(adminApp())
        .get(`/admin/users/${ana}/workflow-approval-mediums`)
        .expect(200)
      expect(before.body.items).toHaveLength(1)
      expect(before.body.identities).toEqual([])

      channels.delete(ref)
      await expect(disableCommunicationChannelAccounts(ref)).resolves.toBe(1)

      const created = await pool.query<{ created_at: Date }>(
        `SELECT created_at FROM external_channel_identities WHERE id = $1`,
        [identity!.id]
      )
      const expected = {
        id: identity!.id,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        createdAt: created.rows[0]!.created_at.toISOString(),
      }
      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toEqual([expected])
      const after = await request(adminApp())
        .get(`/admin/users/${ana}/workflow-approval-mediums`)
        .expect(200)
      expect(after.body).toEqual({ items: [], identities: [expected], endedIdentities: [] })
    })

    it("a list holds only the person's own active identities", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const bob = await insertUser('bob@example.test')

      await expect(listActiveIdentitiesWithoutAccount(bob)).resolves.toEqual([])
      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toMatchObject([
        { id: identityId },
      ])

      await expect(
        disableIdentityByIdForUser({ userId: ana, identityId, reason: 'user_unlink' })
      ).resolves.toBe(true)
      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toEqual([])
    })

    it.each([
      ['the Teams row is disabled', 'row'],
      ['the Teams channel is deleted', 'channel'],
    ] as const)(
      'a Teams identity whose key has an active Teams row is not listed; after %s both lists show it next to the Slack identity',
      async (_label, ending) => {
        const { userId: ana, identityId: slackIdentityId } =
          await identityLeftByChannelDeletion('ana@example.test')
        const teamsRef = addTeamsChannel('teams-a', { users: [ana] })
        const teamsIdentityId = await insertTeamsIdentity(ana)
        // The row's sender id differs from the object id: only the object-id
        // column holds the identity's account.
        const teamsRowId = await insertTeamsAccount({ userId: ana, ref: teamsRef })
        const slackListed = {
          id: slackIdentityId,
          medium: 'slack',
          providerWorkspaceId: WORKSPACE,
          createdAt: await identityCreatedAt(slackIdentityId),
        }

        // The Slack identity in the same answers and the Teams row among the
        // items are the witnesses that the lists were read.
        const before = await everyList(ana)
        expect(before.service).toEqual([slackListed])
        expect(before.admin.identities).toEqual([slackListed])
        expect(before.admin.items.map((item: { id: string }) => item.id)).toEqual([teamsRowId])
        expect(before.person.identities).toEqual([slackListed])
        expect(before.person.items.map((item: { id: string }) => item.id)).toEqual([teamsRowId])

        if (ending === 'row') {
          await pool.query(
            `UPDATE workflow_approval_medium_accounts
                SET disabled_at = now(), updated_at = now()
              WHERE id = $1`,
            [teamsRowId]
          )
        } else {
          channels.delete(teamsRef)
          await expect(disableCommunicationChannelAccounts(teamsRef)).resolves.toBe(1)
        }

        const teamsListed = {
          id: teamsIdentityId,
          medium: 'teams',
          providerWorkspaceId: TEAMS_FIXTURE.tenantId,
          createdAt: await identityCreatedAt(teamsIdentityId),
        }
        const after = await everyList(ana)
        expect(after.service).toEqual([slackListed, teamsListed])
        expect(after.admin).toEqual({
          items: [],
          identities: [slackListed, teamsListed],
          endedIdentities: [],
        })
        expect(after.person).toEqual({ items: [], identities: [slackListed, teamsListed] })
      }
    )

    it('a row of another medium does not stand for an identity, even when its columns hold the same values', async () => {
      const ana = await insertUser('ana@example.test')
      const objectId = TEAMS_OBJECT_ID.toLowerCase()
      const slackAccountId = 'U0COLLIDE1'
      const teamsIdentityId = await insertTeamsIdentity(ana)
      const slackIdentity = await pool.query<{ id: string }>(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, $3, 'code')
         RETURNING id`,
        [ana, TEAMS_FIXTURE.tenantId, slackAccountId]
      )
      const slackIdentityId = slackIdentity.rows[0]!.id

      // An active Slack row in the tenant whose user id and directory id hold
      // the Teams identity's object id.
      const slackRef = addChannel('slack-a', [ana])
      const slackRow = await pool.query<{ id: string }>(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
            provider_channel_id, communication_channel_ref, verified_at, projected)
         VALUES ($1, 'slack', $2, $2, $3, $4, $5, now(), true)
         RETURNING id`,
        [ana, objectId, TEAMS_FIXTURE.tenantId, CONV, slackRef]
      )
      // An active Teams row in the tenant whose sender id holds the Slack
      // identity's account; its object id is another one.
      const teamsRef = addTeamsChannel('teams-a', { users: [ana] })
      const teamsRowId = await insertTeamsAccount({
        userId: ana,
        senderId: slackAccountId,
        objectId: 'other-object-fixture',
        ref: teamsRef,
      })

      const expected = [
        {
          id: teamsIdentityId,
          medium: 'teams',
          providerWorkspaceId: TEAMS_FIXTURE.tenantId,
          createdAt: await identityCreatedAt(teamsIdentityId),
        },
        {
          id: slackIdentityId,
          medium: 'slack',
          providerWorkspaceId: TEAMS_FIXTURE.tenantId,
          createdAt: await identityCreatedAt(slackIdentityId),
        },
      ]
      const lists = await everyList(ana)
      expect(lists.service).toEqual(expected)
      expect(lists.admin.identities).toEqual(expected)
      expect(lists.person.identities).toEqual(expected)
      // Both rows are active and listed as accounts in the same answers.
      expect(lists.admin.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [slackRow.rows[0]!.id, teamsRowId].sort()
      )
      expect(lists.person.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [slackRow.rows[0]!.id, teamsRowId].sort()
      )
    })
  })

  describe('delete of a Teams identity by its id', () => {
    function listAs(actor: 'person' | 'administrator', userId: string) {
      return actor === 'person'
        ? request(personApp(userId)).get('/external/workflow-approval-mediums').expect(200)
        : request(adminApp()).get(`/admin/users/${userId}/workflow-approval-mediums`).expect(200)
    }

    function deleteAs(actor: 'person' | 'administrator', userId: string, identityId: string) {
      return actor === 'person'
        ? request(personApp(userId)).delete(
            `/external/workflow-approval-mediums/identities/${identityId}`
          )
        : request(adminApp()).delete(
            `/admin/users/${userId}/workflow-approval-mediums/identities/${identityId}`
          )
    }

    it.each([['person'], ['administrator']] as const)(
      "an active Teams row of the key written after the list was read makes the %s's delete answer 409 and nothing changes",
      async actor => {
        const ana = await insertUser('ana@example.test')
        const teamsRef = addTeamsChannel('teams-a', { users: [ana] })
        const teamsIdentityId = await insertTeamsIdentity(ana)
        const listed = await listAs(actor, ana)
        expect(listed.body.identities).toMatchObject([{ id: teamsIdentityId, medium: 'teams' }])

        // After the list read, an active Teams row of the key is written.
        const rowId = await insertTeamsAccount({ userId: ana, ref: teamsRef })
        const identitiesBefore = await identities()
        expect(identitiesBefore).toEqual([
          {
            id: teamsIdentityId,
            user_id: ana,
            origin: 'code',
            disabled_reason: null,
            active: true,
          },
        ])
        const rowsBefore = await accountSnapshot()
        expect(rowsBefore).toMatchObject([{ id: rowId, disabled_at: null }])

        const response = await deleteAs(actor, ana, teamsIdentityId).expect(409)

        expect(response.body).toEqual({ error: 'identity_has_account' })
        expect(await identities()).toEqual(identitiesBefore)
        expect(await accountSnapshot()).toEqual(rowsBefore)
      }
    )

    it.each([
      ['user_unlink', 'person'],
      ['admin_removal', 'administrator'],
    ] as const)(
      'a Teams identity with no active Teams row of its key is ended with %s by the %s; an active Slack row with the same values does not refuse it and no account row changes',
      async (reason, actor) => {
        const ana = await insertUser('ana@example.test')
        const teamsRef = addTeamsChannel('teams-a', { users: [ana] })
        const teamsIdentityId = await insertTeamsIdentity(ana)
        const rowId = await insertTeamsAccount({ userId: ana, ref: teamsRef })
        channels.delete(teamsRef)
        await expect(disableCommunicationChannelAccounts(teamsRef)).resolves.toBe(1)
        // An active Slack row in the tenant whose user id and directory id
        // hold the Teams identity's object id.
        const slackRef = addChannel('slack-a', [ana])
        const objectId = TEAMS_OBJECT_ID.toLowerCase()
        const slackRow = await pool.query<{ id: string }>(
          `INSERT INTO workflow_approval_medium_accounts
             (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
              provider_channel_id, communication_channel_ref, verified_at, projected)
           VALUES ($1, 'slack', $2, $2, $3, $4, $5, now(), true)
           RETURNING id`,
          [ana, objectId, TEAMS_FIXTURE.tenantId, CONV, slackRef]
        )

        const listed = await listAs(actor, ana)
        expect(listed.body.identities).toMatchObject([{ id: teamsIdentityId, medium: 'teams' }])
        const rowsBefore = await accountSnapshot()
        expect(rowsBefore).toHaveLength(2)
        expect(rowsBefore.find(row => row.id === rowId)!.disabled_at).not.toBeNull()
        expect(rowsBefore.find(row => row.id === slackRow.rows[0]!.id)!.disabled_at).toBeNull()

        await deleteAs(actor, ana, teamsIdentityId).expect(204)

        expect(await identities()).toEqual([
          {
            id: teamsIdentityId,
            user_id: ana,
            origin: 'code',
            disabled_reason: reason,
            active: false,
          },
        ])
        expect(await accountSnapshot()).toEqual(rowsBefore)
        const after = await listAs(actor, ana)
        expect(after.body.identities).toEqual([])
      }
    )
  })

  describe('delete by identity id', () => {
    it.each([
      ['user_unlink', 'the person', { status: 404, error: 'medium_account_not_found' }],
      // The administrator's removal also excludes the person from the workspace.
      [
        'admin_removal',
        'the administrator',
        {
          status: 403,
          error: 'communication_channel_access_denied',
          accessRefusal: 'excluded',
        },
      ],
    ] as const)(
      'ends the identity with %s when %s deletes it; no account row changes and the key stays ended',
      async (reason, _who, refusal) => {
        const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
        const rowsBefore = await accountSnapshot()
        expect(rowsBefore).toHaveLength(1)

        if (reason === 'user_unlink') {
          await expect(
            disableIdentityByIdForUser({ userId: ana, identityId, reason })
          ).resolves.toBe(true)
        } else {
          await request(adminApp())
            .delete(`/admin/users/${ana}/workflow-approval-mediums/identities/${identityId}`)
            .expect(204)
        }

        expect(await identities()).toEqual([
          { id: identityId, user_id: ana, origin: 'code', disabled_reason: reason, active: false },
        ])
        expect(await accountSnapshot()).toEqual(rowsBefore)

        // The next message is refused before any lookup, and no email link
        // brings the identity back.
        slack.email = 'ana@example.test'
        addChannel('slack-c', [ana])
        const lookups = { auth: slack.authCalls, usersInfo: slack.usersInfoCalls }
        await expect(resolve('slack-c')).resolves.toEqual({ ok: false, ...refusal })
        expect({ auth: slack.authCalls, usersInfo: slack.usersInfoCalls }).toEqual(lookups)
        expect((await identities()).map(row => row.active)).toEqual([false])
      }
    )

    it("ends only the identity with that id; the person's identity of another key stays active and listed", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const other = await pool.query<{ id: string }>(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, 'U0SENDER2', 'code')
         RETURNING id`,
        [ana, WORKSPACE]
      )
      const otherId = other.rows[0]!.id
      expect((await listActiveIdentitiesWithoutAccount(ana)).map(item => item.id).sort()).toEqual(
        [identityId, otherId].sort()
      )

      await expect(
        disableIdentityByIdForUser({ userId: ana, identityId, reason: 'user_unlink' })
      ).resolves.toBe(true)

      const byId = new Map((await identities()).map(row => [row.id, row]))
      expect(byId.get(identityId)).toMatchObject({ disabled_reason: 'user_unlink', active: false })
      expect(byId.get(otherId)).toMatchObject({ disabled_reason: null, active: true })
      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toMatchObject([
        { id: otherId },
      ])
    })

    it('an account row of the key written after the list was read refuses the delete', async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toMatchObject([
        { id: identityId },
      ])

      // After the list read, a message on another channel projects a new row.
      const refB = addChannel('slack-b', [ana])
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual(admittedSender(ana, 'slack-b'))
      const projectedId = await accountIdOn(ana, refB)
      const rowsBefore = await accountSnapshot()
      expect(rowsBefore.find(row => row.id === projectedId)).toMatchObject({
        projected: true,
        disabled_at: null,
      })

      await expect(
        disableIdentityByIdForUser({ userId: ana, identityId, reason: 'user_unlink' })
      ).rejects.toThrow('identity_has_account')

      expect((await identities())[0]).toMatchObject({
        id: identityId,
        disabled_reason: null,
        active: true,
      })
      expect(await accountSnapshot()).toEqual(rowsBefore)
      // The key keeps resolving to the person.
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual(admittedSender(ana, 'slack-b'))
    })

    it("the administrator's delete of an identity whose key has an account row written after the list was read answers 409", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const listed = await request(adminApp())
        .get(`/admin/users/${ana}/workflow-approval-mediums`)
        .expect(200)
      expect(listed.body.identities).toMatchObject([{ id: identityId }])

      const refB = addChannel('slack-b', [ana])
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual(admittedSender(ana, 'slack-b'))
      const projectedId = await accountIdOn(ana, refB)
      const rowsBefore = await accountSnapshot()
      expect(rowsBefore.find(row => row.id === projectedId)).toMatchObject({
        projected: true,
        disabled_at: null,
      })

      const response = await request(adminApp())
        .delete(`/admin/users/${ana}/workflow-approval-mediums/identities/${identityId}`)
        .expect(409)

      expect(response.body).toEqual({ error: 'identity_has_account' })
      expect((await identities())[0]).toMatchObject({
        id: identityId,
        disabled_reason: null,
        active: true,
      })
      expect(await accountSnapshot()).toEqual(rowsBefore)
    })

    it("another person's identity id answers 404 and nothing is written", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const bob = await insertUser('bob@example.test')
      const rowsBefore = await accountSnapshot()

      await expect(
        disableIdentityByIdForUser({ userId: bob, identityId, reason: 'user_unlink' })
      ).resolves.toBe(false)
      await request(adminApp())
        .delete(`/admin/users/${bob}/workflow-approval-mediums/identities/${identityId}`)
        .expect(404)
      expect(await identities()).toEqual([
        { id: identityId, user_id: ana, origin: 'code', disabled_reason: null, active: true },
      ])
      expect(await accountSnapshot()).toEqual(rowsBefore)

      // Witness: the owner's delete of the same id ends it.
      await expect(
        disableIdentityByIdForUser({ userId: ana, identityId, reason: 'user_unlink' })
      ).resolves.toBe(true)
      expect((await identities())[0]?.active).toBe(false)
    })

    it('an identity already ended answers 404; a newer identity of the key held by another person stays active', async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      await request(adminApp())
        .delete(`/admin/users/${ana}/workflow-approval-mediums/identities/${identityId}`)
        .expect(204)

      // Another person links the same key with a code, which works only after
      // the exclusion that the removal left is reverted.
      const bob = await insertUser('bob@example.test')
      addChannel('slack-b', [bob])
      const afterRemoval = await identities()
      expect(await codeLink(bob, 'slack-b')).toEqual({ ok: false, error: 'slack_target_not_found' })
      expect(await identities()).toEqual(afterRemoval)
      await revertOnlyExclusion(ana)
      expect(await codeLink(bob, 'slack-b')).toMatchObject({ ok: true })
      const rowsBefore = await accountSnapshot()

      await expect(
        disableIdentityByIdForUser({ userId: ana, identityId, reason: 'user_unlink' })
      ).resolves.toBe(false)
      await request(adminApp())
        .delete(`/admin/users/${ana}/workflow-approval-mediums/identities/${identityId}`)
        .expect(404)

      expect(
        (await identities()).map(row => [row.user_id, row.disabled_reason, row.active])
      ).toEqual([
        [ana, 'admin_removal', false],
        [bob, null, true],
      ])
      expect(await accountSnapshot()).toEqual(rowsBefore)
    })

    it.each([
      ['slack', WORKSPACE, SENDER],
      ['teams', TEAMS_FIXTURE.tenantId, TEAMS_OBJECT_ID.toLowerCase()],
    ] as const)(
      'a %s delete waits for the key lock and writes nothing when the identity ended meanwhile',
      async (medium, scope, account) => {
        const ana = await insertUser('ana@example.test')
        const bob = await insertUser('bob@example.test')
        const insertIdentityOf = `INSERT INTO external_channel_identities
             (user_id, medium, provider_scope_id, provider_account_id, origin)
           VALUES ($1, $2, $3, $4, 'code')
           RETURNING id`
        const inserted = await pool.query<{ id: string }>(insertIdentityOf, [
          ana,
          medium,
          scope,
          account,
        ])
        const identityId = inserted.rows[0]!.id

        const writer = await pool.connect()
        let deleted: Promise<boolean>
        try {
          await writer.query('BEGIN')
          await lockExternalChannelIdentityKey(writer, medium, {
            providerScopeId: scope,
            providerAccountId: account,
          })
          deleted = disableIdentityByIdForUser({
            userId: ana,
            identityId,
            reason: 'admin_removal',
            removedBy: 'admin-fixture',
          })
          // Witness: the delete read the identity and stopped at the key lock.
          await vi.waitFor(
            async () => {
              const { rows } = await pool.query<{ waiting: number }>(
                `SELECT count(*)::int AS waiting
                   FROM pg_locks
                  WHERE locktype = 'advisory' AND NOT granted AND classid = $1::bigint::oid
                    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
                [EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS]
              )
              expect(rows[0]!.waiting).toBe(1)
            },
            { timeout: 5_000, interval: 20 }
          )
          await writer.query(
            `UPDATE external_channel_identities
                SET disabled_at = now(), disabled_reason = 'user_unlink'
              WHERE id = $1`,
            [identityId]
          )
          await writer.query(insertIdentityOf, [bob, medium, scope, account])
          await writer.query('COMMIT')
        } catch (error) {
          await writer.query('ROLLBACK')
          throw error
        } finally {
          writer.release()
        }

        await expect(deleted).resolves.toBe(false)
        const rows = await identities()
        expect(rows).toHaveLength(2)
        expect(rows.find(row => row.user_id === ana)).toMatchObject({
          id: identityId,
          disabled_reason: 'user_unlink',
          active: false,
        })
        expect(rows.find(row => row.user_id === bob)).toMatchObject({
          disabled_reason: null,
          active: true,
        })
      }
    )
  })

  describe("the person's list and delete by identity through the medium routes", () => {
    /** Every identity row with the columns an end of the identity writes. */
    async function identityRows() {
      const { rows } = await pool.query(
        `SELECT id, user_id, disabled_reason, disabled_at::text AS disabled_at
           FROM external_channel_identities ORDER BY created_at, id`
      )
      return rows
    }

    it("the person's list shows an identity once no active account row of its key is left", async () => {
      const ana = await insertUser('ana@example.test')
      const ref = addChannel('slack-a', [ana])
      expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
      const [identity] = await identities()

      const before = await request(personApp(ana))
        .get('/external/workflow-approval-mediums')
        .expect(200)
      expect(before.body.items).toHaveLength(1)
      expect(before.body.identities).toEqual([])

      channels.delete(ref)
      await expect(disableCommunicationChannelAccounts(ref)).resolves.toBe(1)

      const created = await pool.query<{ created_at: Date }>(
        `SELECT created_at FROM external_channel_identities WHERE id = $1`,
        [identity!.id]
      )
      const after = await request(personApp(ana))
        .get('/external/workflow-approval-mediums')
        .expect(200)
      expect(after.body).toEqual({
        items: [],
        identities: [
          {
            id: identity!.id,
            medium: 'slack',
            providerWorkspaceId: WORKSPACE,
            createdAt: created.rows[0]!.created_at.toISOString(),
          },
        ],
      })

      // Another person's list does not show it.
      const bob = await insertUser('bob@example.test')
      const bobs = await request(personApp(bob))
        .get('/external/workflow-approval-mediums')
        .expect(200)
      expect(bobs.body).toEqual({ items: [], identities: [] })
    })

    it('the person ends the identity by its id with user_unlink; no account row changes and the key stays ended', async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const rowsBefore = await accountSnapshot()
      expect(rowsBefore).toHaveLength(1)

      await request(personApp(ana))
        .delete(`/external/workflow-approval-mediums/identities/${identityId}`)
        .expect(204)

      expect(await identities()).toEqual([
        {
          id: identityId,
          user_id: ana,
          origin: 'code',
          disabled_reason: 'user_unlink',
          active: false,
        },
      ])
      expect(await accountSnapshot()).toEqual(rowsBefore)
      const listed = await request(personApp(ana))
        .get('/external/workflow-approval-mediums')
        .expect(200)
      expect(listed.body.identities).toEqual([])

      // The next message is refused before any lookup, and no email link
      // brings the identity back.
      slack.email = 'ana@example.test'
      addChannel('slack-c', [ana])
      const lookups = { auth: slack.authCalls, usersInfo: slack.usersInfoCalls }
      await expect(resolve('slack-c')).resolves.toMatchObject({ status: 404 })
      expect({ auth: slack.authCalls, usersInfo: slack.usersInfoCalls }).toEqual(lookups)
      expect((await identities()).map(row => row.active)).toEqual([false])
    })

    it("the person's delete of an identity whose key has an account row written after the list was read answers 409", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const listed = await request(personApp(ana))
        .get('/external/workflow-approval-mediums')
        .expect(200)
      expect(listed.body.identities).toMatchObject([{ id: identityId }])

      const refB = addChannel('slack-b', [ana])
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual(admittedSender(ana, 'slack-b'))
      const projectedId = await accountIdOn(ana, refB)
      const rowsBefore = await accountSnapshot()
      expect(rowsBefore.find(row => row.id === projectedId)).toMatchObject({
        projected: true,
        disabled_at: null,
      })

      const response = await request(personApp(ana))
        .delete(`/external/workflow-approval-mediums/identities/${identityId}`)
        .expect(409)

      expect(response.body).toEqual({ error: 'identity_has_account' })
      expect((await identities())[0]).toMatchObject({
        id: identityId,
        disabled_reason: null,
        active: true,
      })
      expect(await accountSnapshot()).toEqual(rowsBefore)
    })

    it("another person's identity id answers 404 to the person and nothing is written", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const bob = await insertUser('bob@example.test')
      const identitiesBefore = await identityRows()
      const rowsBefore = await accountSnapshot()

      const refused = await request(personApp(bob))
        .delete(`/external/workflow-approval-mediums/identities/${identityId}`)
        .expect(404)
      expect(refused.body).toEqual({ error: 'identity_not_found' })
      expect(await identityRows()).toEqual(identitiesBefore)
      expect(await accountSnapshot()).toEqual(rowsBefore)

      // Witness: the same request with the owner's session ends it.
      await request(personApp(ana))
        .delete(`/external/workflow-approval-mediums/identities/${identityId}`)
        .expect(204)
      expect(await identities()).toMatchObject([
        { id: identityId, user_id: ana, disabled_reason: 'user_unlink', active: false },
      ])
    })

    it('an identity the person already ended answers 404 and nothing is written', async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      await request(personApp(ana))
        .delete(`/external/workflow-approval-mediums/identities/${identityId}`)
        .expect(204)
      const identitiesBefore = await identityRows()
      expect(identitiesBefore).toMatchObject([{ id: identityId, disabled_reason: 'user_unlink' }])
      const rowsBefore = await accountSnapshot()

      const refused = await request(personApp(ana))
        .delete(`/external/workflow-approval-mediums/identities/${identityId}`)
        .expect(404)
      expect(refused.body).toEqual({ error: 'identity_not_found' })
      expect(await identityRows()).toEqual(identitiesBefore)
      expect(await accountSnapshot()).toEqual(rowsBefore)
    })

    it('an identity id that is not a UUID answers 400 and nothing is written', async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const identitiesBefore = await identityRows()

      const refused = await request(personApp(ana))
        .delete('/external/workflow-approval-mediums/identities/not-a-uuid')
        .expect(400)
      expect(refused.body).toEqual({ error: 'invalid_identity_id' })
      expect(await identityRows()).toEqual(identitiesBefore)
      expect(identitiesBefore).toMatchObject([{ id: identityId, disabled_reason: null }])
    })
  })

  describe('delete of an already disabled Slack row', () => {
    it("ends the person's identity when no other active row has the key", async () => {
      const {
        userId: ana,
        ref,
        identityId,
      } = await identityLeftByChannelDeletion('ana@example.test')
      const rowId = await accountIdOn(ana, ref)

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowId,
        })
      ).resolves.toBe(true)

      expect(await accountSnapshot()).toEqual([])
      expect(await identities()).toEqual([
        {
          id: identityId,
          user_id: ana,
          origin: 'code',
          disabled_reason: 'user_unlink',
          active: false,
        },
      ])
    })

    it('leaves the identity of another person who now holds the key', async () => {
      const ana = await insertUser('ana@example.test')
      addChannel('slack-a', [ana])
      expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
      const anaRow = await accountIdOn(ana, `${NS}/slack-a`)
      await expect(
        disableVerifiedMediumAccount({ userId: ana, accountId: anaRow, removedBy: 'admin-fixture' })
      ).resolves.toBe(true)

      // Another person links the key once the exclusion that the removal left is
      // reverted, and that person's channel is then deleted, so no active row of
      // the key remains.
      const bob = await insertUser('bob@example.test')
      const refB = addChannel('slack-b', [bob])
      const afterRemoval = await identities()
      expect(await codeLink(bob, 'slack-b')).toEqual({ ok: false, error: 'slack_target_not_found' })
      expect(await identities()).toEqual(afterRemoval)
      await revertOnlyExclusion(ana)
      expect(await codeLink(bob, 'slack-b')).toMatchObject({ ok: true })
      channels.delete(refB)
      await expect(disableCommunicationChannelAccounts(refB)).resolves.toBe(1)

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: anaRow,
        })
      ).resolves.toBe(true)

      expect((await accountSnapshot()).map(row => row.user_id)).toEqual([bob])
      expect(
        (await identities()).map(row => [row.user_id, row.disabled_reason, row.active])
      ).toEqual([
        [ana, 'admin_removal', false],
        [bob, null, true],
      ])
    })

    it('leaves the identity when another active row has the key', async () => {
      const ana = await insertUser('ana@example.test')
      const refA = addChannel('slack-a', [ana])
      const refB = addChannel('slack-b', [ana])
      expect(await codeLink(ana, 'slack-a')).toMatchObject({ ok: true })
      expect(await codeLink(ana, 'slack-b')).toMatchObject({ ok: true })
      channels.delete(refA)
      await expect(disableCommunicationChannelAccounts(refA)).resolves.toBe(1)
      const rowA = await accountIdOn(ana, refA)
      const rowB = await accountIdOn(ana, refB)

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowA,
        })
      ).resolves.toBe(true)

      expect((await accountSnapshot()).map(row => [row.id, row.disabled_at])).toEqual([
        [rowB, null],
      ])
      expect((await identities()).map(row => [row.disabled_reason, row.active])).toEqual([
        [null, true],
      ])
    })

    it("another person's delete of the disabled row answers false and changes nothing", async () => {
      const {
        userId: ana,
        ref,
        identityId,
      } = await identityLeftByChannelDeletion('ana@example.test')
      const rowId = await accountIdOn(ana, ref)
      const bob = await insertUser('bob@example.test')
      const rowsBefore = await accountSnapshot()

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: bob,
          accountId: rowId,
        })
      ).resolves.toBe(false)
      expect(await accountSnapshot()).toEqual(rowsBefore)
      expect((await identities())[0]).toMatchObject({ id: identityId, active: true })

      // Witness: the owner's delete of the same row goes through.
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowId,
        })
      ).resolves.toBe(true)
      expect(await accountSnapshot()).toEqual([])
    })

    it.each([
      ['a Slack row without workspace', 'slack', null],
      // Same workspace and user ids as the Slack identity's key.
      ['a Teams row without object id', 'teams', WORKSPACE],
    ] as const)(
      '%s keeps the plain delete and the identity stays',
      async (_label, medium, scope) => {
        const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
        const { rows } = await pool.query<{ id: string }>(
          `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at, disabled_at)
         VALUES ($1, $2, $3, $4, 'D0OTHER1', 'channels/other', now(), now())
         RETURNING id`,
          [ana, medium, SENDER, scope]
        )

        await expect(
          disableVerifiedMediumAccountWithTelegramAssociations({
            gateway,
            userId: ana,
            accountId: rows[0]!.id,
          })
        ).resolves.toBe(true)

        expect((await accountSnapshot()).some(row => row.id === rows[0]!.id)).toBe(false)
        expect((await identities())[0]).toMatchObject({ id: identityId, active: true })
      }
    )
  })

  describe('delete of an already disabled Teams row', () => {
    /** A Teams identity of the person and one row of its key, left disabled by the channel's deletion. */
    async function teamsIdentityLeftByChannelDeletion(email: string) {
      const userId = await insertUser(email)
      const ref = addTeamsChannel('teams-a', { users: [userId] })
      const identityId = await insertTeamsIdentity(userId)
      const rowId = await insertTeamsAccount({ userId, ref })
      channels.delete(ref)
      await expect(disableCommunicationChannelAccounts(ref)).resolves.toBe(1)
      expect(await accountSnapshot()).toEqual([
        expect.objectContaining({ id: rowId, user_id: userId, disabled_at: expect.any(String) }),
      ])
      expect(await identities()).toEqual([
        expect.objectContaining({ id: identityId, user_id: userId, active: true }),
      ])
      return { userId, ref, identityId, rowId }
    }

    it("ends the person's identity with user_unlink when no other active row has the key", async () => {
      const {
        userId: ana,
        identityId,
        rowId,
      } = await teamsIdentityLeftByChannelDeletion('ana@example.test')

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowId,
        })
      ).resolves.toBe(true)

      expect(await accountSnapshot()).toEqual([])
      expect(await identities()).toEqual([
        {
          id: identityId,
          user_id: ana,
          origin: 'code',
          disabled_reason: 'user_unlink',
          active: false,
        },
      ])
    })

    it('leaves the identity of another person who now holds the key', async () => {
      const ana = await insertUser('ana@example.test')
      const bob = await insertUser('bob@example.test')
      // Ana's identity of the key was removed by an administrator; Bob holds the
      // key now, and no active row of the key is left.
      const anaIdentity = await insertTeamsIdentity(ana, { reason: 'admin_removal' })
      const bobIdentity = await insertTeamsIdentity(bob)
      const anaRow = await insertTeamsAccount({ userId: ana })
      await pool.query(
        `UPDATE workflow_approval_medium_accounts SET disabled_at = now() WHERE id = $1`,
        [anaRow]
      )

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: anaRow,
        })
      ).resolves.toBe(true)

      expect(await accountSnapshot()).toEqual([])
      expect(
        (await identities()).map(row => [row.id, row.user_id, row.disabled_reason, row.active])
      ).toEqual([
        [anaIdentity, ana, 'admin_removal', false],
        [bobIdentity, bob, null, true],
      ])
    })

    it('leaves the identity when another active row has the key under another sender id', async () => {
      const {
        userId: ana,
        identityId,
        rowId,
      } = await teamsIdentityLeftByChannelDeletion('ana@example.test')
      // The same object id reached through a second bot: another sender id.
      const otherRow = await insertTeamsAccount({
        userId: ana,
        senderId: TEAMS_SENDER_B,
        ref: addTeamsChannel('teams-b', { users: [ana] }),
        channelId: 'conv-teams-b',
      })

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowId,
        })
      ).resolves.toBe(true)

      expect((await accountSnapshot()).map(row => [row.id, row.disabled_at])).toEqual([
        [otherRow, null],
      ])
      expect(await identities()).toEqual([
        { id: identityId, user_id: ana, origin: 'code', disabled_reason: null, active: true },
      ])
    })

    it('a Teams row with object id NULL keeps the plain delete and the identity of the object id stays', async () => {
      const ana = await insertUser('ana@example.test')
      const identityId = await insertTeamsIdentity(ana)
      const nullRow = await insertTeamsAccount({ userId: ana, objectId: null })
      await pool.query(
        `UPDATE workflow_approval_medium_accounts SET disabled_at = now() WHERE id = $1`,
        [nullRow]
      )

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: nullRow,
        })
      ).resolves.toBe(true)

      expect(await accountSnapshot()).toEqual([])
      expect(await identities()).toEqual([
        { id: identityId, user_id: ana, origin: 'code', disabled_reason: null, active: true },
      ])
    })
  })

  describe('key-wide disable and revocation through the adapter', () => {
    async function fullIdentityRows() {
      const { rows } = await pool.query(
        `SELECT id, user_id, medium, provider_scope_id, provider_account_id, origin,
                disabled_reason, disabled_at IS NULL AS active
           FROM external_channel_identities ORDER BY created_at, id`
      )
      return rows as Array<{
        id: string
        user_id: string
        medium: string
        provider_scope_id: string
        provider_account_id: string
        origin: string
        disabled_reason: string | null
        active: boolean
      }>
    }

    async function preferredAccountId(userId: string): Promise<string | null> {
      const { rows } = await pool.query<{ preferred_account_id: string | null }>(
        `SELECT preferred_account_id FROM user_notification_preferences WHERE user_id = $1`,
        [userId]
      )
      return rows[0]?.preferred_account_id ?? null
    }

    async function teamRows(userId: string) {
      const { rows } = await pool.query(
        `SELECT id, medium, provider_user_id, provider_directory_user_id,
                provider_channel_id, communication_channel_ref, disabled_at IS NULL AS active
           FROM workflow_approval_medium_accounts
          WHERE user_id = $1
          ORDER BY created_at, id`,
        [userId]
      )
      return rows as Array<{
        id: string
        medium: string
        provider_user_id: string
        provider_directory_user_id: string | null
        provider_channel_id: string | null
        communication_channel_ref: string
        active: boolean
      }>
    }

    it('Slack person unlink disables the identity and every active row of the key through the Slack adapter', async () => {
      const ana = await insertUser('r75-slack-unlink@example.test')
      const refA = addSlackChannelWithGroups('slack-a', [ana], [SENDER])
      const refB = addSlackChannelWithGroups('slack-b', [ana], [SENDER])
      await expect(codeLink(ana, 'slack-a')).resolves.toMatchObject({ ok: true })
      await expect(codeLink(ana, 'slack-b')).resolves.toMatchObject({ ok: true })
      const rowA = await accountIdOn(ana, refA)
      await rememberUserPreferredAccount(ana, rowA)

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowA,
        })
      ).resolves.toBe(true)

      expect(await fullIdentityRows()).toEqual([
        expect.objectContaining({
          user_id: ana,
          medium: 'slack',
          disabled_reason: 'user_unlink',
          active: false,
        }),
      ])
      expect((await accountSnapshot()).map(row => row.disabled_at === null)).toEqual([false, false])
      expect(await preferredAccountId(ana)).toBeNull()
      for (const name of ['slack-a', 'slack-b']) {
        const channel = channels.get(`${NS}/${name}`)
        const groups = ((channel?.resource.spec as { slack?: unknown[] }).slack ?? []) as Array<{
          userIds?: string[]
        }>
        expect(groups.flatMap(group => group.userIds ?? [])).not.toContain(SENDER)
      }
      void refB
    })

    it('Slack administrator removal disables the identity and rows of the key through the Slack adapter', async () => {
      const ana = await insertUser('r75-slack-admin@example.test')
      const ref = addChannel('slack-a', [ana])
      await expect(codeLink(ana, 'slack-a')).resolves.toMatchObject({ ok: true })
      const rowId = await accountIdOn(ana, ref)
      await rememberUserPreferredAccount(ana, rowId)

      await expect(
        disableVerifiedMediumAccount({ userId: ana, accountId: rowId, removedBy: 'admin-fixture' })
      ).resolves.toBe(true)

      expect(await fullIdentityRows()).toEqual([
        expect.objectContaining({
          user_id: ana,
          medium: 'slack',
          disabled_reason: 'admin_removal',
          active: false,
        }),
      ])
      expect((await accountSnapshot())[0]?.disabled_at).not.toBeNull()
      expect(await preferredAccountId(ana)).toBeNull()
    })

    it('Slack retirement ends the identity with retire, disables rows and consumes a live code, leaving preferences', async () => {
      const ana = await insertUser('r75-slack-retire@example.test')
      const ref = addChannel('slack-a', [ana])
      await expect(codeLink(ana, 'slack-a')).resolves.toMatchObject({ ok: true })
      const rowId = await accountIdOn(ana, ref)
      await rememberUserPreferredAccount(ana, rowId)
      const live = await createMediumLinkSession({
        userId: ana,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: ref,
      })

      await retirePlatformUser(ana)

      expect(await fullIdentityRows()).toEqual([
        expect.objectContaining({
          user_id: ana,
          medium: 'slack',
          disabled_reason: 'retire',
          active: false,
        }),
      ])
      expect((await accountSnapshot())[0]?.disabled_at).not.toBeNull()
      expect(await preferredAccountId(ana)).toBe(rowId)
      const session = await pool.query<{ consumed_at: Date | null }>(
        `SELECT consumed_at FROM workflow_approval_medium_challenges WHERE id = $1`,
        [live.id]
      )
      expect(session.rows[0]?.consumed_at).not.toBeNull()
    })

    it('Teams person unlink disables both sender-id rows by the object-id key and removes each association with its sender id', async () => {
      const ana = await insertUser('r76-teams-unlink@example.test')
      const refA = addTeamsChannel('teams-a', {
        users: [ana],
        senderIds: [TEAMS_FIXTURE.senderId],
        conversationId: 'conv-teams-a',
      })
      const refB = addTeamsChannel('teams-b', {
        users: [ana],
        senderIds: [TEAMS_SENDER_B],
        conversationId: 'conv-teams-b',
      })
      await insertTeamsIdentity(ana)
      const rowA = await insertTeamsAccount({
        userId: ana,
        senderId: TEAMS_FIXTURE.senderId,
        ref: refA,
        channelId: 'conv-teams-a',
      })
      await insertTeamsAccount({
        userId: ana,
        senderId: TEAMS_SENDER_B,
        ref: refB,
        channelId: 'conv-teams-b',
      })
      await rememberUserPreferredAccount(ana, rowA)

      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: rowA,
        })
      ).resolves.toBe(true)

      expect(await fullIdentityRows()).toEqual([
        expect.objectContaining({
          user_id: ana,
          medium: 'teams',
          provider_account_id: TEAMS_OBJECT_ID.toLowerCase(),
          disabled_reason: 'user_unlink',
          active: false,
        }),
      ])
      const rows = await teamRows(ana)
      expect(rows).toHaveLength(2)
      expect(rows.every(row => !row.active)).toBe(true)
      expect(await preferredAccountId(ana)).toBeNull()
      const channelA = channels.get(`${NS}/teams-a`)!
      const channelB = channels.get(`${NS}/teams-b`)!
      const groupsOf = (name: string) =>
        ((channels.get(`${NS}/${name}`)?.resource.spec as { teams?: unknown[] }).teams ??
          []) as Array<{ channelId?: string; tenantId?: string; userIds?: string[] }>
      expect(groupsOf('teams-a').flatMap(group => group.userIds ?? [])).not.toContain(
        TEAMS_FIXTURE.senderId
      )
      expect(groupsOf('teams-b').flatMap(group => group.userIds ?? [])).not.toContain(
        TEAMS_SENDER_B
      )
      void channelA
      void channelB
    })

    it('Teams administrator removal ends the identity admin_removal, disables rows of the key and clears preferences', async () => {
      const ana = await insertUser('r77-teams-admin@example.test')
      const ref = addTeamsChannel('teams-a', { users: [ana] })
      await insertTeamsIdentity(ana)
      const rowId = await insertTeamsAccount({ userId: ana, ref })
      const secondRow = await insertTeamsAccount({
        userId: ana,
        senderId: TEAMS_SENDER_B,
        ref: `${NS}/teams-b`,
      })
      await rememberUserPreferredAccount(ana, rowId)

      await expect(
        disableVerifiedMediumAccount({ userId: ana, accountId: rowId, removedBy: 'admin-fixture' })
      ).resolves.toBe(true)

      expect(await fullIdentityRows()).toEqual([
        expect.objectContaining({
          user_id: ana,
          medium: 'teams',
          disabled_reason: 'admin_removal',
          active: false,
        }),
      ])
      const rows = await teamRows(ana)
      expect(rows.map(row => [row.id, row.active]).sort()).toEqual(
        [
          [rowId, false],
          [secondRow, false],
        ].sort()
      )
      expect(await preferredAccountId(ana)).toBeNull()
    })

    it('Teams retirement disables the identity with retire, projected rows and a live code, leaving preferences', async () => {
      const ana = await insertUser('r78-teams-retire@example.test')
      const ref = addTeamsChannel('teams-a', { users: [ana] })
      await insertTeamsIdentity(ana)
      const rowId = await insertTeamsAccount({ userId: ana, ref })
      await insertTeamsAccount({ userId: ana, senderId: TEAMS_SENDER_B, ref })
      await rememberUserPreferredAccount(ana, rowId)
      const live = await createMediumLinkSession({
        userId: ana,
        medium: 'teams',
        providerWorkspaceId: TEAMS_FIXTURE.tenantId,
        communicationChannelRef: ref,
      })

      await retirePlatformUser(ana)

      expect(await fullIdentityRows()).toEqual([
        expect.objectContaining({
          user_id: ana,
          medium: 'teams',
          disabled_reason: 'retire',
          active: false,
        }),
      ])
      expect((await teamRows(ana)).every(row => !row.active)).toBe(true)
      expect(await preferredAccountId(ana)).toBe(rowId)
      const session = await pool.query<{ consumed_at: Date | null }>(
        `SELECT consumed_at FROM workflow_approval_medium_challenges WHERE id = $1`,
        [live.id]
      )
      expect(session.rows[0]?.consumed_at).not.toBeNull()
    })

    it.each([
      ['Teams row with object id NULL', 'teams', null, TEAMS_FIXTURE.senderId],
      ['Telegram row', 'telegram', null, '123456'],
      ['Discord row', 'discord', 'guild-fixture', 'discord-user-fixture'],
      ['Slack row without workspace', 'slack', null, SENDER],
    ] as const)(
      '%s keeps the plain disable on a person unlink',
      async (_label, medium, workspace, providerUserId) => {
        const ana = await insertUser(`r79-unlink-${medium}@example.test`)
        const identityId =
          medium === 'teams'
            ? await insertTeamsIdentity(ana)
            : await pool
                .query<{ id: string }>(
                  `INSERT INTO external_channel_identities
                   (user_id, medium, provider_scope_id, provider_account_id, origin)
                 VALUES ($1, 'slack', $2, 'OTHER-KEY', 'code') RETURNING id`,
                  [ana, WORKSPACE]
                )
                .then(result => result.rows[0]!.id)
        const inserted = await pool.query<{ id: string }>(
          `INSERT INTO workflow_approval_medium_accounts
             (user_id, medium, provider_user_id, provider_directory_user_id,
              provider_workspace_id, provider_channel_id, communication_channel_ref, verified_at)
           VALUES ($1, $2, $3, NULL, $4, 'conv-plain', 'channels/plain', now())
           RETURNING id`,
          [ana, medium, providerUserId, workspace]
        )
        const rowId = inserted.rows[0]!.id
        await pool.query(
          `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
           VALUES ($1, 'teams', $2)`,
          [ana, rowId]
        )

        await expect(
          disableVerifiedMediumAccountWithTelegramAssociations({
            gateway,
            userId: ana,
            accountId: rowId,
          })
        ).resolves.toBe(true)

        const row = await pool.query<{ disabled_at: Date | null }>(
          `SELECT disabled_at FROM workflow_approval_medium_accounts WHERE id = $1`,
          [rowId]
        )
        expect(row.rows[0]?.disabled_at).not.toBeNull()
        expect(await preferredAccountId(ana)).toBeNull()
        const identity = (await fullIdentityRows()).find(item => item.id === identityId)
        expect(identity).toMatchObject({ active: true, disabled_reason: null })
      }
    )

    it.each([
      ['Teams row with object id NULL', 'teams', null, TEAMS_FIXTURE.senderId],
      ['Telegram row', 'telegram', null, '123456'],
      ['Discord row', 'discord', 'guild-fixture', 'discord-user-fixture'],
      ['Slack row without workspace', 'slack', null, SENDER],
    ] as const)(
      '%s keeps the plain disable on an administrator removal',
      async (_label, medium, workspace, providerUserId) => {
        const ana = await insertUser(`r79-admin-${medium}@example.test`)
        const identityId =
          medium === 'teams'
            ? await insertTeamsIdentity(ana)
            : await pool
                .query<{ id: string }>(
                  `INSERT INTO external_channel_identities
                   (user_id, medium, provider_scope_id, provider_account_id, origin)
                 VALUES ($1, 'slack', $2, 'OTHER-KEY', 'code') RETURNING id`,
                  [ana, WORKSPACE]
                )
                .then(result => result.rows[0]!.id)
        const inserted = await pool.query<{ id: string }>(
          `INSERT INTO workflow_approval_medium_accounts
             (user_id, medium, provider_user_id, provider_directory_user_id,
              provider_workspace_id, provider_channel_id, communication_channel_ref, verified_at)
           VALUES ($1, $2, $3, NULL, $4, 'conv-plain', 'channels/plain', now())
           RETURNING id`,
          [ana, medium, providerUserId, workspace]
        )
        const rowId = inserted.rows[0]!.id
        await pool.query(
          `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
           VALUES ($1, 'teams', $2)`,
          [ana, rowId]
        )

        await expect(
          disableVerifiedMediumAccount({
            userId: ana,
            accountId: rowId,
            removedBy: 'admin-fixture',
          })
        ).resolves.toBe(true)

        const row = await pool.query<{ disabled_at: Date | null }>(
          `SELECT disabled_at FROM workflow_approval_medium_accounts WHERE id = $1`,
          [rowId]
        )
        expect(row.rows[0]?.disabled_at).not.toBeNull()
        expect(await preferredAccountId(ana)).toBeNull()
        const identity = (await fullIdentityRows()).find(item => item.id === identityId)
        expect(identity).toMatchObject({ active: true, disabled_reason: null })
      }
    )

    it('the key-wide disabler with the Teams adapter disables both sender-id rows by the object-id column', async () => {
      const ana = await insertUser('r80-teams-key@example.test')
      const ref = addTeamsChannel('teams-a', { users: [ana] })
      await insertTeamsIdentity(ana)
      const rowA = await insertTeamsAccount({
        userId: ana,
        senderId: TEAMS_FIXTURE.senderId,
        ref,
      })
      const rowB = await insertTeamsAccount({
        userId: ana,
        senderId: TEAMS_SENDER_B,
        ref,
      })

      const disabled = await disableExternalChannelIdentityKey(
        pool as never,
        teamsChannelMediumAdapter,
        {
          providerScopeId: TEAMS_FIXTURE.tenantId,
          providerAccountId: TEAMS_OBJECT_ID.toLowerCase(),
        },
        'user_unlink'
      )

      expect(disabled.map(row => row.providerUserId).sort()).toEqual(
        [TEAMS_FIXTURE.senderId, TEAMS_SENDER_B].sort()
      )
      const rows = await teamRows(ana)
      expect(rows.find(row => row.id === rowA)?.active).toBe(false)
      expect(rows.find(row => row.id === rowB)?.active).toBe(false)
      expect((await fullIdentityRows())[0]).toMatchObject({
        active: false,
        disabled_reason: 'user_unlink',
      })
    })

    it('a Teams message resolve racing a person unlink of the key leaves no active identity and no active row of the key', async () => {
      const ana = await insertUser('r87-teams@example.test')
      const raceRef = addTeamsChannel('teams-race', { users: [ana] })
      await insertTeamsIdentity(ana)
      const oldRow = await insertTeamsAccount({
        userId: ana,
        ref: `${NS}/teams-old`,
        channelId: 'conv-teams-old',
      })
      let reachedResolve!: () => void
      const reached = new Promise<void>(resolve => {
        reachedResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>(resolve => {
        releaseResolve = resolve
      })
      beforeGetResource = async (namespace, name) => {
        if (namespace === NS && name === 'teams-race') {
          reachedResolve()
          await release
        }
      }
      const resolving = resolveTeams({
        channelName: 'teams-race',
        conversationId: 'conv-teams-race',
      })
      await reached
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: oldRow,
        })
      ).resolves.toBe(true)
      releaseResolve()
      await expect(resolving).resolves.toMatchObject({
        ok: false,
        status: 404,
        error: 'medium_account_not_found',
      })
      const activeRows = await pool.query(
        `SELECT 1 FROM workflow_approval_medium_accounts
          WHERE medium = 'teams' AND provider_directory_user_id = $1 AND disabled_at IS NULL`,
        [TEAMS_OBJECT_ID.toLowerCase()]
      )
      expect(activeRows.rowCount).toBe(0)
      expect((await fullIdentityRows()).every(row => !row.active)).toBe(true)
      void raceRef
    })

    it('a Slack message resolve racing a person unlink of the key leaves no active identity and no active row of the key', async () => {
      const ana = await insertUser('r87-slack@example.test')
      const raceRef = addChannel('slack-race', [ana])
      const oldRef = addChannel('slack-old', [ana])
      await expect(codeLink(ana, 'slack-old')).resolves.toMatchObject({ ok: true })
      const oldRow = await accountIdOn(ana, oldRef)
      let reachedResolve!: () => void
      const reached = new Promise<void>(resolve => {
        reachedResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>(resolve => {
        releaseResolve = resolve
      })
      beforeGetResource = async (namespace, name) => {
        if (namespace === NS && name === 'slack-race') {
          reachedResolve()
          await release
        }
      }
      const resolving = resolve('slack-race')
      await reached
      await expect(
        disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: ana,
          accountId: oldRow,
        })
      ).resolves.toBe(true)
      releaseResolve()
      await expect(resolving).resolves.toMatchObject({
        ok: false,
        status: 404,
        error: 'medium_account_not_found',
      })
      const activeRows = await pool.query(
        `SELECT 1 FROM workflow_approval_medium_accounts
          WHERE medium = 'slack' AND provider_workspace_id = $1 AND provider_user_id = $2
            AND disabled_at IS NULL`,
        [WORKSPACE, SENDER]
      )
      expect(activeRows.rowCount).toBe(0)
      expect((await fullIdentityRows()).every(row => !row.active)).toBe(true)
      void raceRef
    })

    it.each([
      ['user_unlink', 404, 'medium_account_not_found', 'a new code links it'],
      [
        'admin_removal',
        403,
        'communication_channel_access_denied',
        'a new code links it once the exclusion is reverted',
      ],
    ] as const)(
      'Teams key ended by %s treats a mixed-case object id as the same key, refuses with %i %s and no lookup, and %s',
      async (reason, status, error, _nextLink) => {
        const ana = await insertUser(`r172-${reason}@example.test`)
        addTeamsChannel(TEAMS_FIXTURE.teamsChannelName, { users: [ana] })
        const identityId = await insertTeamsIdentity(ana, { origin: 'code' })
        await expect(
          disableIdentityByIdForUser(
            reason === 'admin_removal'
              ? { userId: ana, identityId, reason, removedBy: 'administrator-fixture' }
              : { userId: ana, identityId, reason }
          )
        ).resolves.toBe(true)
        let reads = 0
        beforeGetResource = () => {
          reads += 1
        }

        await expect(
          resolveTeams({
            objectId: TEAMS_OBJECT_ID.toUpperCase(),
            channelName: TEAMS_FIXTURE.teamsChannelName,
          })
        ).resolves.toEqual({
          ok: false,
          status,
          error,
          ...(reason === 'admin_removal' ? { accessRefusal: 'excluded' } : {}),
        })
        expect(reads).toBe(0)
        const beforeLink = await fullIdentityRows()
        expect(beforeLink).toHaveLength(1)
        expect(beforeLink[0]).toMatchObject({ active: false, disabled_reason: reason })

        beforeGetResource = null
        const linkByCode = () =>
          teamsCodeLink(ana, {
            objectId: TEAMS_OBJECT_ID.toUpperCase(),
            channelName: TEAMS_FIXTURE.teamsChannelName,
          })
        if (reason === 'admin_removal') {
          await expect(linkByCode()).resolves.toEqual({
            ok: false,
            error: 'teams_target_not_found',
          })
          expect(await fullIdentityRows()).toEqual(beforeLink)
          await revertOnlyExclusion(ana)
        }
        await expect(linkByCode()).resolves.toMatchObject({ ok: true })
        const afterLink = await fullIdentityRows()
        expect(afterLink.filter(row => row.active)).toEqual([
          expect.objectContaining({
            user_id: ana,
            medium: 'teams',
            provider_account_id: TEAMS_OBJECT_ID.toLowerCase(),
            origin: 'code',
            active: true,
          }),
        ])
        if (reason === 'admin_removal') expect(afterLink).toHaveLength(2)
        else expect(afterLink).toHaveLength(1)
      }
    )
  })
})
