import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import type { UiAuthedRequest } from '../src/middleware/controlUIAuth.js'
import { createAdminExternalChannelPeopleRouter } from '../src/routes/admin/externalChannelPeople.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { insertIdentity } from '../src/services/externalChannelIdentityService.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import type {
  listLinkedPeople,
  listUnlinkedSenders,
} from '../src/services/externalChannelPeopleService.js'
import { ResourceService } from '../src/services/resourceService.js'
import { upsertVerifiedTelegramAccount } from '../src/services/workflowApprovalMediumTelegramAccountService.js'
import { addTelegramTargetAssociation } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The two lists of an External channel's People page, on real PostgreSQL
// through the admin routes.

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

const NAMESPACE = config.communicationChannelsNamespace
const CHANNEL = 'support'
const OTHER_CHANNEL = 'sales'
const WORKSPACE = 'T0PEOPLE1'
const OTHER_WORKSPACE = 'T0PEOPLE2'
const TENANT = '3b1f6c20-0000-4000-8000-0000000000aa'
const DAY_MS = 24 * 60 * 60 * 1000

type Spec = Record<string, unknown>
type LinkedPeople = Awaited<ReturnType<typeof listLinkedPeople>>
type UnlinkedSenders = Awaited<ReturnType<typeof listUnlinkedSenders>>
type LinkedPerson = LinkedPeople['items'][number]

/** The answers of the two lists that the tests of Control UI's People page read. */
const contract = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/external-channel-people.json', import.meta.url),
    'utf8'
  )
) as {
  linkedPeople: LinkedPeople
  unlinkedSenders: UnlinkedSenders
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

/** Stored channels behind the real ResourceService; any other Kubernetes call is an error. */
function channelCluster() {
  const specs = new Map<string, Spec>()
  const service = new ResourceService(
    {
      getNamespacedCustomObject: async ({ name }: { name: string }) => ({
        metadata: { name, namespace: NAMESPACE, resourceVersion: '1' },
        spec: structuredClone(specs.get(name)),
      }),
      replaceNamespacedCustomObject: async (params: { name: string; body: { spec: Spec } }) => {
        specs.set(params.name, structuredClone(params.body.spec))
        return params.body
      },
    } as never,
    'control-plane',
    { communicationchannels: NAMESPACE }
  )
  return {
    specs,
    gateway: {
      getResource: service.getResource.bind(service),
      mutateResource: service.mutateResource.bind(service),
    } as unknown as K8sGateway,
  }
}

describeRealPostgres('People of an External channel (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let cluster: ReturnType<typeof channelCluster>

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecpeople_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                workflow_approval_medium_accounts, users CASCADE`
    )
    cluster = channelCluster()
    cluster.specs.set(CHANNEL, { hostRef: 'support-host' })
    cluster.specs.set(OTHER_CHANNEL, { hostRef: 'sales-host' })
  })

  function ref(channel: string): string {
    return `${NAMESPACE}/${channel}`
  }

  function app() {
    const server = express()
    // The remove route records which administrator removed the link.
    server.use((req, _res, next) => {
      ;(req as UiAuthedRequest).adminAuth = { sub: 'fixture-admin' } as UiAuthedRequest['adminAuth']
      next()
    })
    server.use(createAdminExternalChannelPeopleRouter(cluster.gateway))
    server.use(createAdminUsersRouter(cluster.gateway))
    server.use(clerumErrorHandler)
    return server
  }

  async function readList(channel: string, list: 'linked-people' | 'unlinked-senders') {
    const res = await request(app())
      .get(`/admin/communication-channels/${channel}/${list}`)
      .expect(200)
    return res.body as { items: Array<Record<string, unknown>>; more: boolean }
  }

  const linkedPeople = (channel = CHANNEL) => readList(channel, 'linked-people')
  const unlinkedSenders = (channel = CHANNEL) => readList(channel, 'unlinked-senders')

  async function linkedUserIds(channel = CHANNEL): Promise<unknown[]> {
    return (await linkedPeople(channel)).items.map(item => item.userId)
  }

  async function unlinkedAccountIds(): Promise<unknown[]> {
    return (await unlinkedSenders()).items.map(item => item.providerAccountId)
  }

  async function insertUser(
    name: string,
    email: string,
    id: string = randomUUID()
  ): Promise<string> {
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, $3)`, [id, email, name])
    return id
  }

  /** The server's clock, which dates the links: it may run on another machine. */
  async function databaseNow(): Promise<number> {
    const { rows } = await pool.query<{ now: Date }>(`SELECT clock_timestamp() AS now`)
    return rows[0]!.now.getTime()
  }

  /** An account row with the columns the identity service writes for a sender. */
  async function insertAccount(params: {
    userId: string
    medium: 'slack' | 'teams'
    account: string
    workspace?: string
    directoryId?: string
    conversation?: string
    channel?: string
    verifiedAt?: string
    disabled?: boolean
  }): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, projected, disabled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, CASE WHEN $9::boolean THEN now() END)`,
      [
        params.userId,
        params.medium,
        params.account,
        params.directoryId ?? null,
        params.workspace ?? (params.medium === 'slack' ? WORKSPACE : TENANT),
        params.conversation ?? 'C0ONE',
        ref(params.channel ?? CHANNEL),
        params.verifiedAt ?? '2026-12-05T10:00:00.000Z',
        params.disabled ?? false,
      ]
    )
  }

  async function linkIdentity(params: {
    userId: string
    medium: 'slack' | 'teams'
    account: string
    workspace?: string
    origin: 'email' | 'code'
    createdAt: string
  }): Promise<void> {
    const adapter = externalChannelMediumAdapterFor(params.medium)
    if (!adapter) throw new Error(`no adapter for ${params.medium}`)
    const providerScopeId = params.workspace ?? (params.medium === 'slack' ? WORKSPACE : TENANT)
    const { inserted } = await insertIdentity(
      pool as unknown as DbClient,
      adapter,
      { providerScopeId, providerAccountId: params.account },
      params.userId,
      params.origin
    )
    expect(inserted).toBe(true)
    await pool.query(
      `UPDATE external_channel_identities SET created_at = $3
        WHERE medium = $1 AND provider_account_id = $2 AND provider_scope_id = $4
          AND disabled_at IS NULL`,
      [params.medium, params.account, params.createdAt, providerScopeId]
    )
  }

  describe('linked people, Slack and Teams', () => {
    it('lists a person of two Slack conversations once, with the method and date of the link', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const account = { userId: ana, medium: 'slack', account: 'U0ANA' } as const
      await insertAccount({ ...account, conversation: 'C0ONE' })
      await insertAccount({ ...account, conversation: 'C0TWO' })
      await linkIdentity({ ...account, origin: 'email', createdAt: '2026-12-01T10:00:00.000Z' })

      expect(await linkedPeople()).toEqual({
        items: [
          {
            userId: ana,
            name: 'Ana',
            email: 'ana@example.test',
            medium: 'slack',
            providerWorkspaceId: WORKSPACE,
            providerAccountId: 'U0ANA',
            linkedBy: 'email',
            linkedSince: '2026-12-01T10:00:00.000Z',
          },
        ],
        more: false,
      })
    })

    it('lists a Teams person once by directory id when the account id differs per conversation', async () => {
      const directoryId = '3b1f6c20-0000-4000-8000-0000000000b1'
      const bea = await insertUser('Bea', 'bea@example.test')
      const person = { userId: bea, medium: 'teams', directoryId } as const
      await insertAccount({ ...person, account: '29:bea-in-one', conversation: '19:one' })
      await insertAccount({ ...person, account: '29:bea-in-two', conversation: '19:two' })
      await linkIdentity({
        userId: bea,
        medium: 'teams',
        account: directoryId,
        origin: 'code',
        createdAt: '2026-12-04T10:00:00.000Z',
      })

      expect((await linkedPeople()).items).toEqual([
        {
          userId: bea,
          name: 'Bea',
          email: 'bea@example.test',
          medium: 'teams',
          providerWorkspaceId: TENANT,
          providerAccountId: directoryId,
          linkedBy: 'code',
          linkedSince: '2026-12-04T10:00:00.000Z',
        },
      ])
    })

    it('lists a person without an active identity with no method and the oldest confirmation', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      const account = { userId: ana, medium: 'slack', account: 'U0ANA' } as const
      await insertAccount({
        ...account,
        conversation: 'C0ONE',
        verifiedAt: '2026-12-07T10:00:00.000Z',
      })
      await insertAccount({
        ...account,
        conversation: 'C0TWO',
        verifiedAt: '2026-12-06T10:00:00.000Z',
      })
      // An ended identity of the same person is no record of today's link.
      await linkIdentity({ ...account, origin: 'email', createdAt: '2026-12-01T10:00:00.000Z' })
      await pool.query(
        `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = 'user_unlink'`
      )
      await insertAccount({
        userId: bob,
        medium: 'teams',
        account: '29:bob-without-directory-id',
        verifiedAt: '2026-12-08T10:00:00.000Z',
      })

      expect((await linkedPeople()).items).toEqual([
        expect.objectContaining({
          userId: ana,
          linkedBy: null,
          linkedSince: '2026-12-06T10:00:00.000Z',
        }),
        expect.objectContaining({
          userId: bob,
          providerAccountId: '29:bob-without-directory-id',
          linkedBy: null,
          linkedSince: '2026-12-08T10:00:00.000Z',
        }),
      ])
    })

    it('keeps the links of one Slack account id in two workspaces apart', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      const link = async (
        userId: string,
        account: string,
        workspace: string,
        origin: 'email' | 'code',
        createdAt: string
      ) => {
        await insertAccount({ userId, medium: 'slack', account, workspace })
        await linkIdentity({ userId, medium: 'slack', account, workspace, origin, createdAt })
        return expect.objectContaining({
          userId,
          providerWorkspaceId: workspace,
          providerAccountId: account,
          linkedBy: origin,
          linkedSince: createdAt,
        })
      }
      // Two users share one account id, and Ana has another one in both workspaces.
      const expected = [
        await link(ana, 'U0BOTH', WORKSPACE, 'email', '2026-12-01T10:00:00.000Z'),
        await link(ana, 'U0SHARED', WORKSPACE, 'code', '2026-12-02T10:00:00.000Z'),
        await link(ana, 'U0BOTH', OTHER_WORKSPACE, 'code', '2026-12-03T10:00:00.000Z'),
        await link(bob, 'U0SHARED', OTHER_WORKSPACE, 'email', '2026-12-04T10:00:00.000Z'),
      ]

      expect((await linkedPeople()).items).toEqual(expected)
    })

    it('leaves out a disabled account and a person seen only in another channel', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      const eve = await insertUser('Eve', 'eve@example.test')
      const medium = 'slack'
      await insertAccount({ userId: ana, medium, account: 'U0ANA' })
      await insertAccount({ userId: bob, medium, account: 'U0BOB', disabled: true })
      await insertAccount({ userId: eve, medium, account: 'U0EVE', channel: OTHER_CHANNEL })
      await linkIdentity({
        userId: eve,
        medium,
        account: 'U0EVE',
        origin: 'email',
        createdAt: '2026-12-01T10:00:00.000Z',
      })

      expect(await linkedUserIds()).toEqual([ana])
      expect(await linkedUserIds(OTHER_CHANNEL)).toEqual([eve])
    })
  })

  describe('linked people, Telegram', () => {
    const GROUP = '-100200300'

    // A confirmation is stored only while its channel has Telegram on.
    beforeEach(() => {
      for (const channel of [CHANNEL, OTHER_CHANNEL]) {
        cluster.specs.set(channel, {
          hostRef: `${channel}-host`,
          access: { mode: 'workspace' },
          credentialsSecretRef: { name: `cc-${channel}-credentials` },
          telegramSettings: { botHandle: `@${channel}_bot` },
        })
      }
    })

    function telegramEntries(channel: string): Spec[] {
      return cluster.specs.get(channel)?.telegram as Spec[]
    }

    /** The entry that a code confirmation stores in the channel, for a person who has its agent. */
    async function associate(channel: string, userId: string, account: string, group?: string) {
      await pool.query(
        `INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, `${channel}-host`]
      )
      return addTelegramTargetAssociation(
        cluster.gateway,
        {
          id: ref(channel),
          medium: 'telegram',
          agentName: `${channel}-host`,
          channelName: channel,
          channelNamespace: NAMESPACE,
          botLabel: channel,
          botUsername: null,
          botDeepLink: null,
          replyOnlyWhenMentioned: false,
          status: 'ready',
        },
        {
          userId,
          providerUserId: account,
          providerChannelId: group ?? account,
          providerChannelType: group ? 'group' : 'private',
        }
      )
    }

    /** What a code confirmation stores: the entry of the channel, then the account row. */
    async function confirmTelegram(params: {
      channel?: string
      userId: string
      account: string
      /** The group's chat id; left out, the person's private chat, whose id is theirs. */
      group?: string
      /** The date of the confirmation, written to the entry and to the account row. */
      confirmedAt?: string
    }): Promise<string> {
      const channel = params.channel ?? CHANNEL
      const conversation = params.group ?? params.account
      const confirmedAt = params.confirmedAt ?? '2026-12-01T10:00:00.000Z'
      const association = await associate(channel, params.userId, params.account, params.group)
      expect(association).toEqual({ changed: true, previousGroup: null })
      telegramEntries(channel).at(-1)!.confirmedAt = confirmedAt
      const account = await upsertVerifiedTelegramAccount(
        pool as unknown as DbClient,
        params.userId,
        { providerUserId: params.account, providerChannelId: conversation },
        ref(channel)
      )
      if (!account.ok) throw new Error(account.error)
      await pool.query(
        `UPDATE workflow_approval_medium_accounts SET verified_at = $2 WHERE id = $1`,
        [account.accountId, confirmedAt]
      )
      return account.accountId
    }

    it('lists in each channel only the confirmer of a group that two bots share', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      await confirmTelegram({ userId: ana, account: '7001', group: GROUP })
      await confirmTelegram({ channel: OTHER_CHANNEL, userId: bob, account: '7002', group: GROUP })

      expect(await linkedPeople()).toEqual({
        items: [
          {
            userId: ana,
            name: 'Ana',
            email: 'ana@example.test',
            medium: 'telegram',
            providerWorkspaceId: null,
            providerAccountId: '7001',
            linkedBy: 'code',
            linkedSince: '2026-12-01T10:00:00.000Z',
          },
        ],
        more: false,
      })
      expect(await linkedUserIds(OTHER_CHANNEL)).toEqual([bob])
    })

    it('answers the linked people that the tests of the People page read', async () => {
      const [slack, telegram, teams] = contract.linkedPeople.items as [
        LinkedPerson,
        LinkedPerson,
        LinkedPerson,
      ]
      await insertUser(slack.name!, slack.email, slack.userId)
      await insertUser(teams.name!, teams.email, teams.userId)
      for (const person of [slack, teams]) {
        const account = {
          userId: person.userId,
          medium: person.medium as 'slack' | 'teams',
          account: person.providerAccountId,
          workspace: person.providerWorkspaceId!,
        }
        await insertAccount(account)
        await linkIdentity({
          ...account,
          origin: person.linkedBy!,
          createdAt: person.linkedSince,
        })
      }
      await confirmTelegram({
        userId: telegram.userId,
        account: telegram.providerAccountId,
        confirmedAt: telegram.linkedSince,
      })

      expect(await linkedPeople()).toEqual(contract.linkedPeople)
    })

    it('lists a private chat confirmed on two bots in both channels', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      await confirmTelegram({ userId: ana, account: '7001' })
      await confirmTelegram({ channel: OTHER_CHANNEL, userId: ana, account: '7001' })
      const { rows } = await pool.query(
        `SELECT communication_channel_ref AS ref FROM workflow_approval_medium_accounts`
      )
      expect(rows).toEqual([{ ref: ref(OTHER_CHANNEL) }])

      expect(await linkedUserIds()).toEqual([ana])
      expect(await linkedUserIds(OTHER_CHANNEL)).toEqual([ana])
    })

    it('shows in each channel the date its own bot confirmed a private chat', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const person = { userId: ana, account: '7001' }
      const here = '2026-12-02T10:00:00.000Z'
      const there = '2026-12-08T10:00:00.000Z'
      await confirmTelegram({ ...person, confirmedAt: here })
      expect((await linkedPeople()).items).toEqual([
        expect.objectContaining({ userId: ana, linkedSince: here }),
      ])

      await confirmTelegram({ ...person, channel: OTHER_CHANNEL, confirmedAt: there })

      const { rows } = await pool.query<{ verified_at: Date }>(
        `SELECT verified_at FROM workflow_approval_medium_accounts`
      )
      // Both bots share one account row, which holds the later date.
      expect(rows.map(row => row.verified_at.toISOString())).toEqual([there])
      expect((await linkedPeople()).items).toEqual([
        expect.objectContaining({ userId: ana, linkedSince: here }),
      ])
      expect((await linkedPeople(OTHER_CHANNEL)).items).toEqual([
        expect.objectContaining({ userId: ana, linkedSince: there }),
      ])
    })

    it.each([
      ['no date', undefined],
      ['a text that is not a date', 'soon'],
      ['a text that only ends like a year', 'step 1'],
      ['a date that does not exist', '2026-13-45T10:00:00.000Z'],
    ])('shows the date of the account for an entry with %s', async (_case, confirmedAt) => {
      const ana = await insertUser('Ana', 'ana@example.test')
      await confirmTelegram({ userId: ana, account: '7001' })
      await confirmTelegram({
        userId: ana,
        account: '7001',
        group: GROUP,
        confirmedAt: '2026-12-04T10:00:00.000Z',
      })
      const group = telegramEntries(CHANNEL).at(-1)!
      if (confirmedAt === undefined) delete group.confirmedAt
      else group.confirmedAt = confirmedAt
      // The account row now names the other channel, so the entry's own date is read.
      await confirmTelegram({
        channel: OTHER_CHANNEL,
        userId: ana,
        account: '7001',
        group: GROUP,
        confirmedAt: '2026-12-06T10:00:00.000Z',
      })

      expect((await linkedPeople()).items).toEqual([
        expect.objectContaining({ userId: ana, linkedSince: '2026-12-06T10:00:00.000Z' }),
      ])
    })

    it('lists a person of two confirmed conversations once, with the newest confirmation', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const person = { userId: ana, account: '7001' }
      await confirmTelegram({ ...person, confirmedAt: '2026-12-03T10:00:00.000Z' })
      await confirmTelegram({ ...person, group: GROUP, confirmedAt: '2026-12-01T10:00:00.000Z' })
      // Another channel's bot confirms the group later; the date here is of this channel.
      await confirmTelegram({
        ...person,
        channel: OTHER_CHANNEL,
        group: GROUP,
        confirmedAt: '2026-12-09T10:00:00.000Z',
      })

      expect((await linkedPeople()).items).toEqual([
        expect.objectContaining({ userId: ana, linkedSince: '2026-12-03T10:00:00.000Z' }),
      ])
    })

    it('shows the newest date of two entries for the same private chat', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      await confirmTelegram({ userId: ana, account: '7001' })
      // An entry an administrator wrote names no confirmer; the confirmation adds its own.
      telegramEntries(CHANNEL).unshift({
        channelId: '7001',
        chatType: 'private',
        confirmedAt: '2026-11-20T10:00:00.000Z',
      })
      await confirmTelegram({
        channel: OTHER_CHANNEL,
        userId: ana,
        account: '7001',
        confirmedAt: '2026-12-09T10:00:00.000Z',
      })

      expect((await linkedPeople()).items).toEqual([
        expect.objectContaining({ userId: ana, linkedSince: '2026-12-01T10:00:00.000Z' }),
      ])
    })

    it('reads an entry without a confirmer as its person in a private chat and as nobody in a group', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      await confirmTelegram({ channel: OTHER_CHANNEL, userId: ana, account: '7001' })
      await confirmTelegram({ channel: OTHER_CHANNEL, userId: bob, account: '7002', group: GROUP })
      cluster.specs.set(CHANNEL, {
        hostRef: 'support-host',
        telegram: [
          { channelId: '7001', chatType: 'private' },
          { channelId: GROUP, chatType: 'group' },
          // A confirmer that is no Evenfire user id matches nobody and is no error.
          { channelId: GROUP, chatType: 'group', confirmedByUserId: '7002' },
        ],
      })

      expect(await linkedUserIds()).toEqual([ana])
      expect(await linkedUserIds(OTHER_CHANNEL)).toEqual([ana, bob])
    })

    it('does not list another linked person of a group someone else confirmed', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      await confirmTelegram({ userId: ana, account: '7001', group: GROUP })
      const linked = await upsertVerifiedTelegramAccount(
        pool as unknown as DbClient,
        bob,
        { providerUserId: '7002', providerChannelId: GROUP },
        ref(CHANNEL)
      )
      expect(linked.ok).toBe(true)

      expect(await linkedUserIds()).toEqual([ana])
    })

    it('does not list a person an administrator unlinked while the channel keeps their entry', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const bob = await insertUser('Bob', 'bob@example.test')
      await confirmTelegram({ userId: ana, account: '7001' })
      const bobAccountId = await confirmTelegram({ userId: bob, account: '7002' })
      expect(await linkedUserIds()).toEqual([ana, bob])

      await request(app())
        .delete(`/admin/users/${bob}/workflow-approval-mediums/${bobAccountId}`)
        .expect(204)

      expect(cluster.specs.get(CHANNEL)?.telegram).toEqual([
        expect.objectContaining({ confirmedByUserId: ana }),
        expect.objectContaining({ confirmedByUserId: bob }),
      ])
      expect(await linkedUserIds()).toEqual([ana])
    })

    it('shows the new date of a person who confirms again after an administrator unlinked them', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const accountId = await confirmTelegram({ userId: ana, account: '7001' })
      await request(app())
        .delete(`/admin/users/${ana}/workflow-approval-mediums/${accountId}`)
        .expect(204)
      expect(await linkedUserIds()).toEqual([])
      // The removal excluded the person, who can confirm again once it is reverted.
      const exclusions = `/admin/users/${ana}/external-channel-exclusions`
      const { body } = await request(app()).get(exclusions).expect(200)
      expect(body.items).toMatchObject([{ scope: { kind: 'telegram' }, revertedAt: null }])
      await request(app()).delete(`${exclusions}/${body.items[0].id}`).expect(204)

      const before = await databaseNow()
      // The channel kept the entry, so the new confirmation leaves it with its first date.
      expect(await associate(CHANNEL, ana, '7001')).toEqual({ changed: false })
      const again = await upsertVerifiedTelegramAccount(
        pool as unknown as DbClient,
        ana,
        { providerUserId: '7001', providerChannelId: '7001' },
        ref(CHANNEL)
      )
      expect(again).toEqual({ ok: true, accountId })
      expect(telegramEntries(CHANNEL).map(entry => entry.confirmedAt)).toEqual([
        '2026-12-01T10:00:00.000Z',
      ])

      const { items } = await linkedPeople()
      expect(items.map(item => item.userId)).toEqual([ana])
      expect(Date.parse(String(items[0]!.linkedSince))).toBeGreaterThanOrEqual(before)
    })
  })

  describe('unlinked senders and the limit', () => {
    async function insertSender(params: {
      account: string
      medium?: 'slack' | 'teams'
      workspace?: string
      channel?: string
      outcome?: 'provider_only' | 'no_user_match' | 'match_denied'
      matchedUserId?: string
      lastSeenAt: Date
    }): Promise<void> {
      const medium = params.medium ?? 'slack'
      // A sender who comes back keeps the first date: only the last one counts.
      await pool.query(
        `INSERT INTO external_channel_unmatched_senders
           (communication_channel_ref, medium, provider_scope_id, provider_account_id,
            first_seen_at, last_seen_at, looked_up_at, outcome, matched_user_id)
         VALUES ($1, $2, $3, $4, $5::timestamptz - interval '40 days', $5, $5, $6, $7)`,
        [
          ref(params.channel ?? CHANNEL),
          medium,
          params.workspace ?? (medium === 'slack' ? WORKSPACE : TENANT),
          params.account,
          params.lastSeenAt,
          params.outcome ?? null,
          params.matchedUserId ?? null,
        ]
      )
    }

    async function retireUser(userId: string): Promise<void> {
      const actorId = randomUUID()
      await pool.query(
        `INSERT INTO control_admin_users (id, username, password_hash, role, status)
         VALUES ($1, $2, 'fixture-password-hash', 'admin', 'active')`,
        [actorId, `people-fixture-${actorId}`]
      )
      const operation = await pool.query<{ id: string }>(
        `INSERT INTO desktop_user_retirement_operations (
           actor_type, actor_control_admin_id, target_user_id,
           idempotency_key_hash, request_fingerprint, reason, request_id
         )
         VALUES ('control_admin', $1, $2, repeat('a', 64), repeat('b', 64),
                 'people fixture', 'people-fixture')
         RETURNING id`,
        [actorId, userId]
      )
      await pool.query(
        `UPDATE users
            SET lifecycle_state = 'retired', retired_at = now(),
                retirement_reason = 'people fixture', retired_by_type = 'control_admin',
                retired_by_control_admin_id = $3, retirement_request_id = 'people-fixture',
                retirement_operation_id = $2, lifecycle_version = lifecycle_version + 1
          WHERE id = $1`,
        [userId, operation.rows[0]!.id, actorId]
      )
    }

    const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS)
    const padded = (index: number) => String(index).padStart(3, '0')

    it('returns 200 of 201 people with equal names, in the same order on every read', async () => {
      const emails = Array.from({ length: 201 }, (_, index) => `sam-${padded(index)}@example.test`)
      // Written in the reverse of the expected order.
      for (const index of emails.map((_, position) => position).reverse()) {
        const userId = await insertUser('Sam', emails[index]!)
        await insertAccount({ userId, medium: 'slack', account: `U${padded(index)}` })
      }

      const first = await linkedPeople()
      expect(first.items.map(item => item.email)).toEqual(emails.slice(0, 200))
      expect(first.more).toBe(true)
      expect(await linkedPeople()).toEqual(first)

      await pool.query(
        `DELETE FROM workflow_approval_medium_accounts WHERE provider_user_id = 'U000'`
      )
      const full = await linkedPeople()
      expect(full.items.map(item => item.email)).toEqual(emails.slice(1))
      expect(full.more).toBe(false)
    })

    it('returns 200 of 201 senders seen at the same time, in the order of their key', async () => {
      const accounts = Array.from({ length: 201 }, (_, index) => `U${padded(index)}`)
      const lastSeenAt = daysAgo(1)
      for (const account of [...accounts].reverse()) await insertSender({ account, lastSeenAt })

      const first = await unlinkedSenders()
      expect(first.items.map(item => item.providerAccountId)).toEqual(accounts.slice(0, 200))
      expect(first.more).toBe(true)
      expect(await unlinkedSenders()).toEqual(first)
    })

    it('lists the outcome of each sender, newest first, with no user for the outcomes without one', async () => {
      const seen = [daysAgo(1), daysAgo(2), daysAgo(3)] as const
      const objectId = '3b1f6c20-0000-4000-8000-0000000000c1'
      await insertSender({ account: 'U0OLD', lastSeenAt: seen[2] })
      await insertSender({ account: 'U0GUEST', outcome: 'provider_only', lastSeenAt: seen[0] })
      await insertSender({
        medium: 'teams',
        account: objectId,
        outcome: 'no_user_match',
        lastSeenAt: seen[1],
      })
      await insertSender({ account: 'U0OTHER', channel: OTHER_CHANNEL, lastSeenAt: seen[0] })

      expect(await unlinkedSenders()).toEqual({
        items: [
          {
            medium: 'slack',
            providerWorkspaceId: WORKSPACE,
            providerAccountId: 'U0GUEST',
            outcome: 'provider_only',
            matchedUser: null,
            lastSeenAt: seen[0].toISOString(),
          },
          {
            medium: 'teams',
            providerWorkspaceId: TENANT,
            providerAccountId: objectId,
            outcome: 'no_user_match',
            matchedUser: null,
            lastSeenAt: seen[1].toISOString(),
          },
          {
            medium: 'slack',
            providerWorkspaceId: WORKSPACE,
            providerAccountId: 'U0OLD',
            outcome: null,
            matchedUser: null,
            lastSeenAt: seen[2].toISOString(),
          },
        ],
        more: false,
      })
    })

    it('answers the senders that the tests of the People page read', async () => {
      // The list ends 30 days ago, so the dates of the file move to the last days.
      const items = contract.unlinkedSenders.items.map((item, index) => ({
        ...item,
        lastSeenAt: daysAgo(index + 1).toISOString(),
      }))
      for (const item of items) {
        const user = item.matchedUser
        if (user) await insertUser(user.name!, user.email, user.userId)
        await insertSender({
          account: item.providerAccountId,
          medium: item.medium,
          workspace: item.providerWorkspaceId,
          outcome: item.outcome!,
          matchedUserId: user?.userId,
          lastSeenAt: new Date(item.lastSeenAt),
        })
      }

      expect(await unlinkedSenders()).toEqual({ ...contract.unlinkedSenders, items })
    })

    it('keeps the senders of two workspaces with the same account id apart', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const account = 'U0SAME'
      await insertSender({ account, lastSeenAt: daysAgo(1) })
      await insertSender({ account, workspace: OTHER_WORKSPACE, lastSeenAt: daysAgo(2) })
      const workspaces = async () =>
        (await unlinkedSenders()).items.map(item => item.providerWorkspaceId)
      expect(await workspaces()).toEqual([WORKSPACE, OTHER_WORKSPACE])

      await linkIdentity({
        userId: ana,
        medium: 'slack',
        account,
        origin: 'code',
        createdAt: '2026-12-01T10:00:00.000Z',
      })

      // The link in one workspace hides only the sender of that workspace.
      expect(await workspaces()).toEqual([OTHER_WORKSPACE])
    })

    it('leaves out a sender not seen for 30 days and one linked since through another channel', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      await insertSender({ account: 'U0RECENT', lastSeenAt: daysAgo(29) })
      await insertSender({ account: 'U0STALE', lastSeenAt: daysAgo(31) })
      await insertSender({ account: 'U0ANA', outcome: 'no_user_match', lastSeenAt: daysAgo(1) })
      expect(await unlinkedAccountIds()).toEqual(['U0ANA', 'U0RECENT'])

      await linkIdentity({
        userId: ana,
        medium: 'slack',
        account: 'U0ANA',
        origin: 'code',
        createdAt: '2026-12-01T10:00:00.000Z',
      })

      expect(await unlinkedAccountIds()).toEqual(['U0RECENT'])

      // Only an active link hides a row. A real link also deletes the sender's
      // rows, so a row beside an ended link comes only from a lookup that was in
      // flight when the link was written. The usual end of a link is in
      // `externalChannelIdentity.rememberedSenders`.
      await pool.query(
        `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = 'user_unlink'`
      )
      expect(await unlinkedAccountIds()).toEqual(['U0ANA', 'U0RECENT'])
    })

    it('names the matched user of a refused lookup only while that user is active', async () => {
      const active = await insertUser('Ana', 'ana@example.test')
      const retired = await insertUser('Bob', 'bob@example.test')
      const deleted = await insertUser('Eve', 'eve@example.test')
      const outcome = 'match_denied'
      for (const [index, [account, matchedUserId]] of [
        ['U0ANA', active] as const,
        ['U0BOB', retired] as const,
        ['U0EVE', deleted] as const,
      ].entries()) {
        await insertSender({ account, outcome, matchedUserId, lastSeenAt: daysAgo(index + 1) })
      }
      await retireUser(retired)
      await pool.query(`DELETE FROM users WHERE id = $1`, [deleted])

      expect((await unlinkedSenders()).items).toEqual([
        expect.objectContaining({
          providerAccountId: 'U0ANA',
          outcome,
          matchedUser: { userId: active, name: 'Ana', email: 'ana@example.test' },
        }),
        expect.objectContaining({ providerAccountId: 'U0BOB', outcome, matchedUser: null }),
        expect.objectContaining({ providerAccountId: 'U0EVE', outcome, matchedUser: null }),
      ])
    })

    it('keeps a refused sender whose user got access later until a lookup links them', async () => {
      const ana = await insertUser('Ana', 'ana@example.test')
      const lastSeenAt = daysAgo(1)
      await insertSender({
        account: 'U0ANA',
        outcome: 'match_denied',
        matchedUserId: ana,
        lastSeenAt,
      })
      await insertSender({ account: 'U0GUEST', outcome: 'provider_only', lastSeenAt: daysAgo(2) })
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, 'support-host')`, [
        ana,
      ])

      expect((await unlinkedSenders()).items).toEqual([
        expect.objectContaining({
          providerAccountId: 'U0ANA',
          outcome: 'match_denied',
          matchedUser: { userId: ana, name: 'Ana', email: 'ana@example.test' },
          lastSeenAt: lastSeenAt.toISOString(),
        }),
        expect.objectContaining({ providerAccountId: 'U0GUEST' }),
      ])

      await linkIdentity({
        userId: ana,
        medium: 'slack',
        account: 'U0ANA',
        origin: 'email',
        createdAt: '2026-12-10T10:00:00.000Z',
      })
      expect(await unlinkedAccountIds()).toEqual(['U0GUEST'])
    })
  })
})
