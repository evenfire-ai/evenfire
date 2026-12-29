import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import {
  listSlackApprovalTargets,
  resolveSlackCommunicationChannelTarget,
  resolveSlackProviderEventTarget,
} from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import {
  listTeamsApprovalTargets,
  resolveTeamsCommunicationChannelTarget,
  resolveTeamsProviderEventTarget,
} from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import {
  listTelegramApprovalTargets,
  resolveTelegramProviderEventTarget,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The channels a person can link with a code, and the issue of that code, for a
// person excluded from the external channels. Kubernetes and Slack are the
// doubles; the grants and the exclusions are rows of real PostgreSQL.

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))
const slackAuthTest = vi.hoisted(() => vi.fn())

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

vi.mock('../src/services/slackAuthTest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackAuthTest.js')>()),
  slackAuthTest,
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const HOST = TEAMS_FIXTURE.hostRef
const NAMESPACE = TEAMS_FIXTURE.namespace
const WORKSPACE = TEAMS_FIXTURE.slackWorkspaceId
const OTHER_WORKSPACE = 'T0FIXTURE2'
const TENANT = TEAMS_FIXTURE.tenantId

/** Four channels open to everyone who has the agent. */
const SLACK = TEAMS_FIXTURE.slackChannelName
const SLACK_NO_WORKSPACE = 'slack-no-workspace-fixture'
const TEAMS = TEAMS_FIXTURE.teamsChannelName
const TELEGRAM = 'telegram-fixture'
const CHANNELS = [SLACK, SLACK_NO_WORKSPACE, TEAMS, TELEGRAM]

type Channel = Parameters<TeamsGatewayFake['setChannel']>[0]
type Scope = [kind: string, providerScopeId: string | null]

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function openToEveryone(channel: Channel): Channel {
  return { ...channel, spec: { ...channel.spec, access: { mode: 'workspace' } } }
}

describeRealPostgres('targets of a person excluded from the external channels', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let excluded: string
  let other: string

  async function createMember(name: string): Promise<string> {
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`${name}@fixture.example.test`]
    )
    const userId = user.rows[0]!.id
    await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      HOST,
    ])
    return userId
  }

  async function exclude(userId: string, [kind, providerScopeId]: Scope): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id)
       VALUES ($1, $2, $3)`,
      [userId, kind, providerScopeId]
    )
  }

  /** The target ids by channel name, as the lists give them to a person who sees them all. */
  async function targetIds(userId: string): Promise<Record<string, string>> {
    const params = { gateway: gatewayFake.gateway, userId }
    const lists = await Promise.all([
      listSlackApprovalTargets(params),
      listTeamsApprovalTargets(params),
      listTelegramApprovalTargets(params),
    ])
    return Object.fromEntries(
      lists.flatMap(({ items }) => items.map(item => [item.channelName, item.id]))
    )
  }

  function issue(userId: string, channelName: string, targetId: string) {
    const params = { gateway: gatewayFake.gateway, userId, targetId }
    if (channelName === TEAMS) return resolveTeamsProviderEventTarget(params)
    if (channelName === TELEGRAM) return resolveTelegramProviderEventTarget(params)
    return resolveSlackProviderEventTarget(params)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ece_targets_${randomBytes(6).toString('hex')}`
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
    await pool.query(`TRUNCATE users CASCADE`)
    excluded = await createMember('excluded')
    other = await createMember('other')

    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setChannel(openToEveryone(slackFixtureChannel()))
    gatewayFake.setChannel(
      openToEveryone(slackFixtureChannel({ name: SLACK_NO_WORKSPACE, workspaceId: '' }))
    )
    gatewayFake.setChannel(openToEveryone(teamsFixtureChannel()))
    gatewayFake.setChannel({
      metadata: { name: TELEGRAM, namespace: NAMESPACE },
      spec: {
        hostRef: HOST,
        credentialsSecretRef: { name: 'telegram-credentials-fixture' },
        telegramSettings: { botHandle: 'fixture_bot' },
        access: { mode: 'workspace' },
      },
    } as Channel)
    gatewayFake.setSecret(NAMESPACE, TEAMS_FIXTURE.slackSecretName, {
      ...slackFixtureSecretData(),
      'slack-signing-secret': Buffer.from('fixture-signing-secret').toString('base64'),
    })

    slackAuthTest.mockReset()
    slackAuthTest.mockResolvedValue({ ok: true, userId: 'U0BOT', teamId: WORKSPACE, scopes: [] })
  })

  it.each<{ scope: Scope; hidden: string[] }>([
    { scope: ['slack_workspace', WORKSPACE], hidden: [SLACK] },
    { scope: ['slack_workspace', OTHER_WORKSPACE], hidden: [] },
    { scope: ['teams_tenant', TENANT], hidden: [TEAMS] },
    { scope: ['telegram', null], hidden: [TELEGRAM] },
    { scope: ['all_channels', null], hidden: CHANNELS },
  ])('an exclusion from $scope hides $hidden and refuses their codes', async item => {
    const ids = await targetIds(excluded)
    expect(Object.keys(ids).sort()).toEqual([...CHANNELS].sort())

    await exclude(excluded, item.scope)

    const visible = CHANNELS.filter(name => !item.hidden.includes(name))
    expect(Object.keys(await targetIds(excluded)).sort()).toEqual([...visible].sort())
    expect(Object.keys(await targetIds(other)).sort()).toEqual([...CHANNELS].sort())
    for (const name of item.hidden) {
      const medium = name === TEAMS || name === TELEGRAM ? name.split('-')[0] : 'slack'
      await expect(issue(excluded, name, ids[name]!), name).rejects.toThrow(
        `${medium}_target_not_found`
      )
      await expect(issue(other, name, ids[name]!), name).resolves.toMatchObject({
        channelName: name,
      })
    }
    // The workspace of this channel is known only after auth.test; it has its own test.
    for (const name of visible.filter(channel => channel !== SLACK_NO_WORKSPACE)) {
      await expect(issue(excluded, name, ids[name]!), name).resolves.toMatchObject({
        channelName: name,
      })
    }
  })

  // The confirmation of a code reads the channel again, and an exclusion can
  // have arrived since the code was issued.
  it.each([
    {
      medium: 'slack',
      channelName: SLACK,
      resolve: resolveSlackCommunicationChannelTarget,
      covering: ['slack_workspace', WORKSPACE] as Scope,
      elsewhere: ['slack_workspace', OTHER_WORKSPACE] as Scope,
    },
    {
      medium: 'teams',
      channelName: TEAMS,
      resolve: resolveTeamsCommunicationChannelTarget,
      covering: ['teams_tenant', TENANT] as Scope,
      elsewhere: ['teams_tenant', TEAMS_FIXTURE.otherTenantId] as Scope,
    },
  ])('the channel of a $medium code is refused at the confirmation', async item => {
    const confirm = (userId: string) =>
      item.resolve({
        gateway: gatewayFake.gateway,
        userId,
        channelName: item.channelName,
        channelNamespace: NAMESPACE,
      })
    const target = { channelName: item.channelName }

    await exclude(excluded, item.elsewhere)
    await expect(confirm(excluded)).resolves.toMatchObject(target)
    await exclude(excluded, item.covering)
    await expect(confirm(excluded)).rejects.toThrow(`${item.medium}_target_not_found`)
    await expect(confirm(other)).resolves.toMatchObject(target)
  })

  it('a Slack channel without a workspace is listed, and its code is refused once auth.test names an excluded one', async () => {
    await exclude(excluded, ['slack_workspace', WORKSPACE])
    const ids = await targetIds(excluded)
    expect(Object.keys(ids)).toContain(SLACK_NO_WORKSPACE)
    expect(slackAuthTest).not.toHaveBeenCalled()

    await expect(issue(excluded, SLACK_NO_WORKSPACE, ids[SLACK_NO_WORKSPACE]!)).rejects.toThrow(
      'slack_target_not_found'
    )
    expect(slackAuthTest).toHaveBeenCalledTimes(1)
    await expect(issue(other, SLACK_NO_WORKSPACE, ids[SLACK_NO_WORKSPACE]!)).resolves.toMatchObject(
      { channelName: SLACK_NO_WORKSPACE, providerWorkspaceId: WORKSPACE }
    )
    expect(slackAuthTest).toHaveBeenCalledTimes(2)

    // The same person and channel, when the bot token belongs to another workspace.
    slackAuthTest.mockResolvedValue({
      ok: true,
      userId: 'U0BOT',
      teamId: OTHER_WORKSPACE,
      scopes: [],
    })
    await expect(
      issue(excluded, SLACK_NO_WORKSPACE, ids[SLACK_NO_WORKSPACE]!)
    ).resolves.toMatchObject({ providerWorkspaceId: OTHER_WORKSPACE })
  })

  it('an exclusion from all channels refuses a Slack channel without a workspace before auth.test', async () => {
    const ids = await targetIds(excluded)
    await exclude(excluded, ['all_channels', null])

    await expect(issue(excluded, SLACK_NO_WORKSPACE, ids[SLACK_NO_WORKSPACE]!)).rejects.toThrow(
      'slack_target_not_found'
    )
    expect(slackAuthTest).not.toHaveBeenCalled()
    await expect(issue(other, SLACK_NO_WORKSPACE, ids[SLACK_NO_WORKSPACE]!)).resolves.toMatchObject(
      { providerWorkspaceId: WORKSPACE }
    )
    expect(slackAuthTest).toHaveBeenCalledTimes(1)
  })

  it('a reverted exclusion shows the channels again', async () => {
    const ids = await targetIds(excluded)
    await exclude(excluded, ['all_channels', null])
    expect(await targetIds(excluded)).toEqual({})

    await pool.query(
      `UPDATE external_channel_exclusions SET reverted_at = clock_timestamp() WHERE user_id = $1`,
      [excluded]
    )
    expect(await targetIds(excluded)).toEqual(ids)
  })
})
