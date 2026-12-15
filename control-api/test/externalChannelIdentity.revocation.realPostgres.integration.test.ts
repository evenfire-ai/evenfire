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
import {
  disableIdentityByIdForUser,
  listActiveIdentitiesWithoutAccount,
} from '../src/services/externalChannelIdentityRevocationService.js'
import {
  disableCommunicationChannelAccounts,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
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

type ChannelFixture = { users: string[] }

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

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      const channel = channels.get(`${namespace}/${name}`)
      if (plural !== 'communicationchannels' || !channel) throw notFound()
      return {
        metadata: { name, namespace },
        spec: {
          hostRef: HOST,
          credentialsSecretRef: { name: `cc-${name}-credentials` },
          slackSettings: { workspaceId: WORKSPACE },
          access: { users: channel.users },
        },
      }
    },
    async getSecret() {
      return { data: { 'slack-bot-token': Buffer.from(BOT_TOKEN).toString('base64') } }
    },
    async listResource() {
      return []
    },
  } as unknown as K8sGateway

  function adminApp() {
    const instance = express()
    instance.use(express.json())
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
    channels.set(`${NS}/${name}`, { users })
    return `${NS}/${name}`
  }

  function resolve(channelName: string, conv = CONV) {
    return resolveExternalChannelSender(
      {
        providerUserId: SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: conv,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NS,
          communicationChannelName: channelName,
        },
      },
      { gateway }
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
      expect(after.body).toEqual({ items: [], identities: [expected] })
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

    it('a list holds only Slack identities; an active Teams identity of the person is not listed', async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'teams', 'tenant-fixture-1', 'teams-user-fixture-1', 'code')`,
        [ana]
      )
      expect((await identities()).filter(row => row.active)).toHaveLength(2)

      // The Slack identity in the same answer is the witness that the list was read.
      await expect(listActiveIdentitiesWithoutAccount(ana)).resolves.toMatchObject([
        { id: identityId, medium: 'slack' },
      ])
      const listed = await request(adminApp())
        .get(`/admin/users/${ana}/workflow-approval-mediums`)
        .expect(200)
      expect(listed.body.identities).toMatchObject([{ id: identityId, medium: 'slack' }])
      expect(listed.body.identities).toHaveLength(1)
    })
  })

  describe('delete by identity id', () => {
    it.each([
      ['user_unlink', 'the person'],
      ['admin_removal', 'the administrator'],
    ] as const)(
      'ends the identity with %s when %s deletes it; no account row changes and the key stays ended',
      async reason => {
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
        await expect(resolve('slack-c')).resolves.toMatchObject({ status: 404 })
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
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual({ ok: true, userId: ana })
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
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual({ ok: true, userId: ana })
    })

    it("the administrator's delete of an identity whose key has an account row written after the list was read answers 409", async () => {
      const { userId: ana, identityId } = await identityLeftByChannelDeletion('ana@example.test')
      const listed = await request(adminApp())
        .get(`/admin/users/${ana}/workflow-approval-mediums`)
        .expect(200)
      expect(listed.body.identities).toMatchObject([{ id: identityId }])

      const refB = addChannel('slack-b', [ana])
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual({ ok: true, userId: ana })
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

      // Another person links the same key with a code after the removal.
      const bob = await insertUser('bob@example.test')
      addChannel('slack-b', [bob])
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
      await expect(resolve('slack-b', 'D0CONV2')).resolves.toEqual({ ok: true, userId: ana })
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
      await expect(disableVerifiedMediumAccount({ userId: ana, accountId: anaRow })).resolves.toBe(
        true
      )

      // Another person links the key, and that person's channel is then deleted,
      // so no active row of the key remains.
      const bob = await insertUser('bob@example.test')
      const refB = addChannel('slack-b', [bob])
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
      ['a Teams row', 'teams', WORKSPACE],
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
})
