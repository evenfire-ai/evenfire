import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { RPCClient } from '../../channel-reader/src/rpcClient.js'
import { parseTeamsContextSendersAnswer } from '../../channel-reader/src/teamsContextRead.js'
import { createApp } from '../src/app.js'
import { type DbClient, initDb } from '../src/db.js'
import { teamsContextSendersLogger } from '../src/services/teamsContextSenders.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// The sender check of a Teams context read, asked over HTTP the way the Host
// asks it, with the linked people in real PostgreSQL. The cluster is the
// in-memory gateway; a stubbed `fetch` records any call to Microsoft.

const routeTestState = vi.hoisted(() => {
  // What channel-reader's config, which its client imports, requires at load.
  process.env.CLERUM_HOST_REF ??= 'agent-a'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_DEPTH ??= '64'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_TOTAL ??= '256'
  return { databasePool: null as unknown }
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = routeTestState.databasePool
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

const ROUTE = '/api/v1/workflow-approval-mediums/teams/context-senders'
const CHANNELS_NS = 'channels'
const HOST = 'agent-a'
const OTHER_HOST = 'agent-b'
// Letters in every id, so that a comparison that depends on case shows.
const TENANT = 'aaaaaaaa-0000-4000-8000-00000000000a'
const OTHER_TENANT = 'bbbbbbbb-0000-4000-8000-00000000000b'
const THIS_APP = 'cccccccc-0000-4000-8000-000000000001'
const OTHER_APP = 'cccccccc-0000-4000-8000-000000000002'
const FOREIGN_APP = 'cccccccc-0000-4000-8000-000000000003'
const UNREADY_APP = 'cccccccc-0000-4000-8000-000000000004'
const STRANGER_APP = 'cccccccc-0000-4000-8000-000000000005'
const IDS_ERROR =
  'userIds and applicationIds must be lists of distinct lower-case GUIDs, 1 to 1002 together'

function person(n: number): string {
  return `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type SendersBody = Record<string, unknown>

describeRealPostgres('Teams context sender check on real PostgreSQL', () => {
  let adminPool: Pool
  let pool: Pool
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>
  const outbound = vi.fn(async () => {
    throw new Error('the sender check must not call out')
  })
  const database = `teams_context_senders_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    vi.restoreAllMocks()
    outbound.mockClear()
    vi.stubGlobal('fetch', outbound)
    await pool.query('DELETE FROM external_channel_identities')
    await pool.query('DELETE FROM workflow_approval_medium_accounts')
    gateway = new MockGateway('mcp-server')
    vi.spyOn(gateway, 'getResource')
    vi.spyOn(gateway, 'listResource')
    vi.spyOn(gateway, 'getSecret')
    vi.spyOn(pool, 'query')
    app = createApp(gateway as never)
  })

  async function addTeamsChannel(
    name: string,
    options: { appId: string; tenantId?: string; hostRef?: string; ready?: boolean }
  ): Promise<void> {
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name },
        spec: {
          hostRef: options.hostRef ?? HOST,
          // Without a credentials Secret the channel has no ready projection.
          ...(options.ready === false
            ? {}
            : { credentialsSecretRef: { name: `${name}-credentials` } }),
          teamsSettings: {
            appName: `Fixture ${name}`,
            appId: options.appId,
            tenantId: options.tenantId ?? TENANT,
            replyOnlyWhenMentioned: true,
          },
        },
      },
      CHANNELS_NS
    )
  }

  async function insertUser(label: string): Promise<string> {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO users(id, email, name) VALUES ($1, $2, 'context senders fixture')`,
      [id, `${label}-${id}@example.test`]
    )
    return id
  }

  async function retireUser(userId: string): Promise<void> {
    const retirer = await insertUser('retirer')
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture retirement')
       RETURNING id`,
      [retirer, userId]
    )
    await pool.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(),
              retirement_reason = 'fixture retirement', retired_by_type = 'platform_user',
              retired_by_desktop_user_id = $2, retirement_operation_id = $3
        WHERE id = $1`,
      [userId, retirer, operation.rows[0]!.id]
    )
  }

  async function linkIdentity(
    userId: string,
    objectId: string,
    options: { medium?: 'slack' | 'teams'; tenant?: string; disabled?: boolean } = {}
  ): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, 'code',
               CASE WHEN $5::boolean THEN now() END,
               CASE WHEN $5::boolean THEN 'user_unlink' END)`,
      [
        userId,
        options.medium ?? 'teams',
        options.tenant ?? TENANT,
        objectId,
        options.disabled === true,
      ]
    )
  }

  async function addAccountRow(
    userId: string,
    objectId: string,
    options: { tenant?: string; disabled?: boolean } = {}
  ): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, disabled_at)
       VALUES ($1, 'teams', $2, $3, $4, 'fixture-conversation', 'channels/elsewhere', now(),
               CASE WHEN $5::boolean THEN now() END)`,
      [
        userId,
        `29:fixture-${objectId}`,
        objectId,
        options.tenant ?? TENANT,
        options.disabled === true,
      ]
    )
  }

  function sendersBody(overrides: SendersBody = {}): SendersBody {
    return {
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: CHANNELS_NS,
        communicationChannelName: 'receiving',
      },
      providerWorkspaceId: TENANT,
      userIds: [],
      applicationIds: [THIS_APP],
      ...overrides,
    }
  }

  function ask(body: SendersBody, scope = 'workflow:approval:resolve') {
    const { token } = issueMcpHostControlJwt('sandbox-recipes', 'caller', [HOST, 'agent-c'], {
      scopes: [scope] as never,
    })
    return request(app).post(ROUTE).set('Authorization', `Bearer ${token}`).send(body)
  }

  const channelGets = () =>
    vi
      .mocked(gateway.getResource)
      .mock.calls.filter(([plural]) => plural === 'communicationchannels')
  const channelLists = () =>
    vi
      .mocked(gateway.listResource)
      .mock.calls.filter(([plural]) => plural === 'communicationchannels')
  const identityQueries = () =>
    vi
      .mocked(pool.query)
      .mock.calls.map(([sql]) => String(sql))
      .filter(sql => /SELECT[\s\S]*FROM external_channel_identities/.test(sql))

  describe('classification', () => {
    it('members are active links and active account rows of the tenant, of active users', async () => {
      await addTeamsChannel('receiving', { appId: THIS_APP })
      const linked = person(1)
      const account = person(2)
      const both = person(3)
      const otherTenant = person(4)
      const disabled = person(5)
      const retired = person(6)
      const slackOnly = person(7)
      const nobody = person(8)
      await linkIdentity(await insertUser('linked'), linked)
      await addAccountRow(await insertUser('account'), account)
      const bothUser = await insertUser('both')
      await linkIdentity(bothUser, both)
      await addAccountRow(bothUser, both)
      const otherTenantUser = await insertUser('other-tenant')
      await linkIdentity(otherTenantUser, otherTenant, { tenant: OTHER_TENANT })
      await addAccountRow(otherTenantUser, otherTenant, { tenant: OTHER_TENANT })
      const disabledUser = await insertUser('disabled')
      await linkIdentity(disabledUser, disabled, { disabled: true })
      await addAccountRow(disabledUser, disabled, { disabled: true })
      const retiredUser = await insertUser('retired')
      await linkIdentity(retiredUser, retired)
      await addAccountRow(retiredUser, retired)
      await retireUser(retiredUser)
      await linkIdentity(await insertUser('slack-only'), slackOnly, { medium: 'slack' })

      const res = await ask(
        sendersBody({
          userIds: [nobody, slackOnly, retired, disabled, otherTenant, both, account, linked],
          applicationIds: [],
        })
      )

      expect(res.status).toBe(200)
      // In the order sent.
      expect(res.body).toEqual({
        members: [both, account, linked],
        thisBot: null,
        evenfireBots: [],
      })
      expect(channelLists()).toEqual([['communicationchannels', '*']])
      expect(identityQueries()).toHaveLength(1)
    })

    it('tells its own bot and the other Evenfire bots of the tenant from any other app', async () => {
      // An administrator can type the ids of a channel in upper case.
      await addTeamsChannel('receiving', {
        appId: THIS_APP.toUpperCase(),
        tenantId: TENANT.toUpperCase(),
      })
      await addTeamsChannel('same-app', { appId: THIS_APP, hostRef: OTHER_HOST })
      await addTeamsChannel('other', { appId: OTHER_APP.toUpperCase(), hostRef: OTHER_HOST })
      await addTeamsChannel('foreign', { appId: FOREIGN_APP, tenantId: OTHER_TENANT })
      await addTeamsChannel('unready', { appId: UNREADY_APP, ready: false })
      await gateway.createResource(
        'communicationchannels',
        {
          metadata: { name: 'slack' },
          spec: {
            hostRef: HOST,
            credentialsSecretRef: { name: 'slack-credentials' },
            slackSettings: { botHandle: 'Fixture Bot' },
          },
        },
        CHANNELS_NS
      )
      const member = person(1)
      await linkIdentity(await insertUser('linked'), member)

      const res = await ask(
        sendersBody({
          // An app id among the people, and a person among the apps, match nothing.
          userIds: [member, OTHER_APP],
          applicationIds: [STRANGER_APP, UNREADY_APP, FOREIGN_APP, OTHER_APP, THIS_APP, member],
        })
      )

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        members: [member],
        thisBot: THIS_APP,
        evenfireBots: [OTHER_APP],
      })
      expect(channelGets()).toEqual([['communicationchannels', 'receiving', CHANNELS_NS]])
      expect(channelLists()).toEqual([['communicationchannels', '*']])
      expect(gateway.getSecret).not.toHaveBeenCalled()
      expect(outbound).not.toHaveBeenCalled()
    })

    it('does not name a bot or a member that was not sent', async () => {
      await addTeamsChannel('receiving', { appId: THIS_APP })
      await addTeamsChannel('other', { appId: OTHER_APP })
      await linkIdentity(await insertUser('linked'), person(1))

      const res = await ask(sendersBody({ applicationIds: [STRANGER_APP] }))

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ members: [], thisBot: null, evenfireBots: [] })
      expect(identityQueries()).toHaveLength(1)
    })

    it('refuses the channel of another Host before any identity row or channel list is read', async () => {
      // Ready, of the same tenant and with a linked person: only the owner of
      // the channel makes the difference.
      await addTeamsChannel('receiving', { appId: THIS_APP, hostRef: OTHER_HOST })
      await linkIdentity(await insertUser('linked'), person(1))

      const res = await ask(sendersBody({ userIds: [person(1)] }))

      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(channelGets()).toEqual([['communicationchannels', 'receiving', CHANNELS_NS]])
      expect(channelLists()).toHaveLength(0)
      expect(identityQueries()).toHaveLength(0)
      expect(gateway.getSecret).not.toHaveBeenCalled()
    })

    it('refuses a Host the caller does not serve before the channel is read', async () => {
      await addTeamsChannel('receiving', { appId: THIS_APP, hostRef: OTHER_HOST })
      await addTeamsChannel('own', { appId: THIS_APP })
      const target = (hostRef: string, communicationChannelName: string) => ({
        providerTarget: {
          hostRef,
          communicationChannelNamespace: CHANNELS_NS,
          communicationChannelName,
        },
      })

      const refused = await ask(sendersBody(target(OTHER_HOST, 'receiving')))
      expect(refused.status).toBe(403)
      expect(refused.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(channelGets()).toHaveLength(0)

      const accepted = await ask(sendersBody(target(HOST, 'own')))
      expect(accepted.status).toBe(200)
      expect(channelGets()).toHaveLength(1)
    })

    it('answers 409 and no list for a read of another tenant than the channel', async () => {
      await addTeamsChannel('receiving', { appId: THIS_APP })
      await linkIdentity(await insertUser('linked'), person(1), { tenant: OTHER_TENANT })

      const res = await ask(
        sendersBody({ providerWorkspaceId: OTHER_TENANT, userIds: [person(1)] })
      )

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'teams_tenant_mismatch' })
      expect(channelLists()).toHaveLength(1)
      expect(identityQueries()).toHaveLength(0)
    })

    it.each([
      ['is not ready', { ready: false, listed: true }],
      ['is not in the list', { ready: true, listed: false }],
    ])(
      'answers 502, never 404, for a receiving channel that %s',
      async (_label, { ready, listed }) => {
        const warn = vi.spyOn(teamsContextSendersLogger, 'warn').mockImplementation(() => undefined)
        await addTeamsChannel('receiving', { appId: THIS_APP, ready })
        if (!listed) vi.mocked(gateway.listResource).mockResolvedValue([])

        const res = await ask(sendersBody())

        expect(res.status).toBe(502)
        expect(res.body).toEqual({ error: 'receiving_channel_unavailable' })
        expect(channelLists()).toHaveLength(1)
        expect(identityQueries()).toHaveLength(0)
        expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
          {
            event: 'teams_context_senders_receiving_channel_unavailable',
            channel: 'channels/receiving',
          },
        ])
      }
    )
  })

  it("accepts what channel-reader's own client sends, and channel-reader accepts the answer", async () => {
    await addTeamsChannel('receiving', { appId: THIS_APP })
    await addTeamsChannel('sibling', { appId: OTHER_APP, hostRef: OTHER_HOST })
    const [linked, nobody] = [person(1), person(2)]
    await linkIdentity(await insertUser('linked'), linked)
    // The Host relays the body and the answer unchanged.
    const relayed: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      relayed.push(new URL(url).pathname)
      const res = await ask(JSON.parse(String(init.body)) as SendersBody)
      return Response.json(res.body, { status: res.status })
    })
    const sent = {
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: CHANNELS_NS,
        communicationChannelName: 'receiving',
      },
      providerWorkspaceId: TENANT,
      userIds: [linked, nobody],
      applicationIds: [THIS_APP, OTHER_APP, STRANGER_APP],
    }

    const result = await new RPCClient('http://mcp-host.test').teamsContextSenders(sent, 10_000)

    expect(relayed).toEqual(['/v1/runtime/provider-messages/teams-context-senders'])
    if (!result.ok) throw result.error
    expect(parseTeamsContextSendersAnswer(result.answer, sent)).toEqual({
      members: new Set([linked]),
      thisBot: THIS_APP,
      evenfireBots: new Set([OTHER_APP]),
    })
  })

  describe('request', () => {
    const people = (count: number) => Array.from({ length: count }, (_, i) => person(i))

    it.each<[string, SendersBody, string]>([
      [
        'no channel name',
        { providerTarget: { hostRef: HOST, communicationChannelNamespace: CHANNELS_NS } },
        'providerTarget communication channel is required',
      ],
      ['no tenant', { providerWorkspaceId: ' ' }, 'teams tenant identity is required'],
      ['no userIds', { userIds: undefined }, IDS_ERROR],
      ['no applicationIds', { applicationIds: undefined }, IDS_ERROR],
      ['no id in either list', { applicationIds: [] }, IDS_ERROR],
      ['1003 ids in both lists', { userIds: people(1002) }, IDS_ERROR],
      ['a repeated id', { userIds: [person(1), person(1)] }, IDS_ERROR],
      ['an upper-case id', { applicationIds: [THIS_APP.toUpperCase()] }, IDS_ERROR],
      ['an id that is not a GUID', { userIds: ['29:fixture'] }, IDS_ERROR],
      ['an id that is not a string', { userIds: [7] }, IDS_ERROR],
    ])('answers 400 for %s, before any channel is read', async (_label, overrides, error) => {
      await addTeamsChannel('receiving', { appId: THIS_APP })

      const res = await ask(sendersBody(overrides))

      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error })
      expect(channelGets()).toHaveLength(0)
      expect(channelLists()).toHaveLength(0)
    })

    it('accepts 1002 ids, the most one read can hold', async () => {
      await addTeamsChannel('receiving', { appId: THIS_APP })
      await linkIdentity(await insertUser('linked'), person(1000))

      const res = await ask(sendersBody({ userIds: people(1001) }))

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ members: [person(1000)], thisBot: THIS_APP, evenfireBots: [] })
    })

    it('refuses a token without the resolve scope before any channel is read', async () => {
      await addTeamsChannel('receiving', { appId: THIS_APP })

      const refused = await ask(sendersBody(), 'workflow:trigger')
      expect(refused.status).toBe(403)
      expect(channelGets()).toHaveLength(0)

      const accepted = await ask(sendersBody())
      expect(accepted.status).toBe(200)
      expect(channelGets()).toHaveLength(1)
    })
  })
})
