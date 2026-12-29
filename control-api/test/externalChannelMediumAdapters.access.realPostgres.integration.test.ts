import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import {
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { ResourceService } from '../src/services/resourceService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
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

const HOST = TEAMS_FIXTURE.hostRef
const OTHER_HOST = TEAMS_FIXTURE.otherHostRef
const NAMESPACE = TEAMS_FIXTURE.namespace
const F_T = TEAMS_FIXTURE.teamsChannelName
const F_S = TEAMS_FIXTURE.slackChannelName
const OTHER_NAMESPACE = 'outside-fixture-namespace'

const recordedStatements: string[] = []
let grantsFailure: Error | null = null

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function statementText(text: unknown): string {
  if (typeof text === 'string') return text
  if (text && typeof text === 'object' && 'text' in text) {
    const value = (text as { text?: unknown }).text
    if (typeof value === 'string') return value
  }
  throw new Error('unexpected database query statement')
}

function readsGrantsTables(sql: string): boolean {
  return /\bFROM\s+(?:user_agents|team_members|team_agents)\b/i.test(sql)
}

function grantsTableStatements(): string[] {
  return recordedStatements.filter(readsGrantsTables)
}

function expectGrantsReadOnce(options: { teamAgents?: number } = {}): void {
  const statements = grantsTableStatements()
  expect(statements.filter(sql => /\bFROM\s+user_agents\b/i.test(sql))).toHaveLength(1)
  expect(statements.filter(sql => /\bFROM\s+team_members\b/i.test(sql))).toHaveLength(1)
  expect(statements.filter(sql => /\bFROM\s+team_agents\b/i.test(sql))).toHaveLength(
    options.teamAgents ?? 0
  )
}

function expectNoGrantsRead(): void {
  expect(grantsTableStatements()).toEqual([])
}

async function namespaceNotAllowedError(namespace: string): Promise<Error> {
  const customApi = {
    getNamespacedCustomObject: () => {
      throw new Error('the resource service should refuse the namespace before any api call')
    },
    listNamespacedCustomObject: () => {
      throw new Error('the resource service should refuse the namespace before any api call')
    },
  }
  const resources = new ResourceService(customApi as never, 'control-plane', {
    communicationchannels: NAMESPACE,
  })
  const outcome = await resources.getResource('communicationchannels', F_T, namespace).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error })
  )
  if (outcome.ok) throw new Error('the resource service accepted a namespace outside its allowlist')
  if (!(outcome.error instanceof Error)) throw new Error('the resource service threw a non-Error')
  return outcome.error
}

describeRealPostgres('external channel medium adapter access (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake

  function slackAccess(params: {
    userId: string
    hostRef?: string
    channelName?: string
    channelNamespace?: string
  }): Promise<boolean> {
    return slackChannelMediumAdapter.canAccessChannel({
      gateway: gatewayFake.gateway,
      userId: params.userId,
      hostRef: params.hostRef ?? HOST,
      channelName: params.channelName ?? F_S,
      channelNamespace: params.channelNamespace ?? NAMESPACE,
    })
  }

  function teamsAccess(params: {
    userId: string
    hostRef?: string
    channelName?: string
    channelNamespace?: string
  }): Promise<boolean> {
    return teamsChannelMediumAdapter.canAccessChannel({
      gateway: gatewayFake.gateway,
      userId: params.userId,
      hostRef: params.hostRef ?? HOST,
      channelName: params.channelName ?? F_T,
      channelNamespace: params.channelNamespace ?? NAMESPACE,
    })
  }

  function setSlackChannel(options: Parameters<typeof slackFixtureChannel>[0] = {}) {
    const channel = slackFixtureChannel(options)
    gatewayFake.setChannel(channel)
    return channel
  }

  function setTeamsChannel(options: Parameters<typeof teamsFixtureChannel>[0] = {}) {
    const channel = teamsFixtureChannel(options)
    gatewayFake.setChannel(channel)
    return channel
  }

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'access fixture user')`, [
      id,
      email,
    ])
    return id
  }

  async function grantUserHost(userId: string, agentName = HOST): Promise<void> {
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      agentName,
    ])
  }

  async function grantTeamHost(userId: string, agentName = HOST): Promise<string> {
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams(name) VALUES ($1) RETURNING id`,
      ['access-team-fixture']
    )
    const teamId = team.rows[0]!.id
    await pool.query(
      `INSERT INTO team_members(team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
      [teamId, userId]
    )
    await pool.query(`INSERT INTO team_agents(team_id, agent_name) VALUES ($1, $2)`, [
      teamId,
      agentName,
    ])
    return teamId
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecmaccess_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = new Proxy(pool, {
      get(target, property) {
        if (property === 'query') {
          return (text: unknown, ...rest: unknown[]) => {
            const sql = statementText(text)
            recordedStatements.push(sql)
            if (grantsFailure && readsGrantsTables(sql)) {
              return Promise.reject(grantsFailure)
            }
            const query = target.query.bind(target) as unknown as (
              ...args: unknown[]
            ) => Promise<unknown>
            return query(text, ...rest)
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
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
    await pool.query(`TRUNCATE user_agents, team_agents, team_members, teams, users CASCADE`)
    recordedStatements.length = 0
    grantsFailure = null
    gatewayFake = createTeamsGatewayFake()
    setTeamsChannel()
    setSlackChannel()
    gatewayFake.setSecret(NAMESPACE, TEAMS_FIXTURE.teamsSecretName, teamsFixtureSecretData())
    gatewayFake.setSecret(NAMESPACE, TEAMS_FIXTURE.slackSecretName, slackFixtureSecretData())
  })

  afterEach(() => {
    grantsFailure = null
  })

  describe('slack member', () => {
    it('returns false without reading the grants when the channel does not exist', async () => {
      const user = await insertUser('slack-missing-fixture@example.test')
      await grantUserHost(user, HOST)
      gatewayFake.removeChannel(NAMESPACE, F_S)

      await expect(slackAccess({ userId: user, channelName: F_S })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the Slack projection is null on a Teams-only channel', async () => {
      const user = await insertUser('slack-teams-only-fixture@example.test')
      await grantUserHost(user, HOST)

      await expect(slackAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel belongs to another Host', async () => {
      const user = await insertUser('slack-other-host-fixture@example.test')
      await grantUserHost(user, OTHER_HOST)
      setSlackChannel({ hostRef: OTHER_HOST, accessUsers: [user] })

      await expect(slackAccess({ userId: user, hostRef: HOST, channelName: F_S })).resolves.toBe(
        false
      )

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false after reading the grants when the person holds no grant of the channel Host', async () => {
      const user = await insertUser('slack-no-grant-fixture@example.test')
      setSlackChannel({ accessUsers: [user] })

      await expect(slackAccess({ userId: user, channelName: F_S })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns false after reading the grants when the person has the grant but no access entry', async () => {
      const user = await insertUser('slack-no-access-fixture@example.test')
      await grantUserHost(user, HOST)

      await expect(slackAccess({ userId: user, channelName: F_S })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns true when the person holds the grant and a direct access entry', async () => {
      const user = await insertUser('slack-direct-access-fixture@example.test')
      await grantUserHost(user, HOST)
      setSlackChannel({ accessUsers: [user] })

      await expect(slackAccess({ userId: user, channelName: F_S })).resolves.toBe(true)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns true when the person reaches the channel only through a team', async () => {
      const user = await insertUser('slack-team-access-fixture@example.test')
      const teamId = await grantTeamHost(user, HOST)
      setSlackChannel({ accessTeams: [teamId] })

      await expect(slackAccess({ userId: user, channelName: F_S })).resolves.toBe(true)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectGrantsReadOnce({ teamAgents: 1 })
      const directGrants = await pool.query<{ agent_name: string }>(
        `SELECT agent_name FROM user_agents WHERE user_id = $1`,
        [user]
      )
      expect(directGrants.rows).toEqual([])
    })

    it('throws the 503 channel read error itself without reading the grants', async () => {
      const user = await insertUser('slack-503-fixture@example.test')
      await grantUserHost(user, HOST)
      setSlackChannel({ accessUsers: [user] })
      const error = Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), {
        code: 503,
      })
      gatewayFake.failGetResource(NAMESPACE, F_S, error)

      await expect(slackAccess({ userId: user, channelName: F_S })).rejects.toBe(error)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectNoGrantsRead()
    })

    it('throws the timeout channel read error itself without reading the grants', async () => {
      const user = await insertUser('slack-timeout-fixture@example.test')
      await grantUserHost(user, HOST)
      setSlackChannel({ accessUsers: [user] })
      const error = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      gatewayFake.failGetResource(NAMESPACE, F_S, error)

      await expect(slackAccess({ userId: user, channelName: F_S })).rejects.toBe(error)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectNoGrantsRead()
    })

    it('propagates a grants read failure instead of returning false', async () => {
      const user = await insertUser('slack-grants-failure-fixture@example.test')
      await grantUserHost(user, HOST)
      setSlackChannel({ accessUsers: [user] })
      const failure = new Error('grants store unavailable fixture')
      grantsFailure = failure
      try {
        await expect(slackAccess({ userId: user, channelName: F_S })).rejects.toBe(failure)
      } finally {
        grantsFailure = null
      }

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectGrantsReadOnce()
    })
  })

  describe('teams member', () => {
    it('returns false without reading the grants when the channel does not exist', async () => {
      const user = await insertUser('teams-missing-fixture@example.test')
      await grantUserHost(user, HOST)
      gatewayFake.removeChannel(NAMESPACE, F_T)

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants on a Slack-only channel', async () => {
      const user = await insertUser('teams-slack-only-fixture@example.test')
      await grantUserHost(user, HOST)
      setSlackChannel({ accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_S })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_S)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel has no appName and no annotation', async () => {
      const user = await insertUser('teams-no-appname-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ omitAppName: true, accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel has no appId', async () => {
      const user = await insertUser('teams-no-appid-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ omitAppId: true, accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel has no tenantId', async () => {
      const user = await insertUser('teams-no-tenantid-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ omitTenantId: true, accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel appId is not a UUID', async () => {
      const user = await insertUser('teams-bad-appid-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ appId: 'not-a-guid-fixture', accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel tenantId is not a UUID', async () => {
      const user = await insertUser('teams-bad-tenantid-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ tenantId: 'not-a-guid-fixture', accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel has no hostRef', async () => {
      const user = await insertUser('teams-no-hostref-fixture@example.test')
      await grantUserHost(user, HOST)
      const channel = teamsFixtureChannel({ accessUsers: [user] })
      delete channel.spec!.hostRef
      gatewayFake.setChannel(channel)

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel has no credentials Secret name', async () => {
      const user = await insertUser('teams-no-secret-name-fixture@example.test')
      await grantUserHost(user, HOST)
      const channel = teamsFixtureChannel({ accessUsers: [user] })
      delete channel.spec!.credentialsSecretRef!.name
      gatewayFake.setChannel(channel)

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false without reading the grants when the channel belongs to another Host', async () => {
      const user = await insertUser('teams-other-host-fixture@example.test')
      await grantUserHost(user, OTHER_HOST)
      setTeamsChannel({ hostRef: OTHER_HOST, accessUsers: [user] })

      await expect(teamsAccess({ userId: user, hostRef: HOST, channelName: F_T })).resolves.toBe(
        false
      )

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('returns false after reading the grants when the person holds no grant of the channel Host', async () => {
      const user = await insertUser('teams-no-grant-fixture@example.test')
      setTeamsChannel({ accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns false after reading the grants when the person has the grant but no access entry', async () => {
      const user = await insertUser('teams-no-access-fixture@example.test')
      await grantUserHost(user, HOST)

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(false)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns true on the appName variant when the person holds the grant and a direct access entry', async () => {
      const user = await insertUser('teams-appname-direct-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ accessUsers: [user] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(true)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns true on the appName variant when the person reaches the channel only through a team', async () => {
      const user = await insertUser('teams-appname-team-fixture@example.test')
      const teamId = await grantTeamHost(user, HOST)
      setTeamsChannel({ accessTeams: [teamId] })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(true)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce({ teamAgents: 1 })
    })

    it('returns true on the annotation variant when the person holds the grant and a direct access entry', async () => {
      const user = await insertUser('teams-annotation-direct-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({
        omitAppName: true,
        annotationAppName: TEAMS_FIXTURE.appName,
        accessUsers: [user],
      })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(true)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce()
    })

    it('returns true on the annotation variant when the person reaches the channel only through a team', async () => {
      const user = await insertUser('teams-annotation-team-fixture@example.test')
      const teamId = await grantTeamHost(user, HOST)
      setTeamsChannel({
        omitAppName: true,
        annotationAppName: TEAMS_FIXTURE.appName,
        accessTeams: [teamId],
      })

      await expect(teamsAccess({ userId: user, channelName: F_T })).resolves.toBe(true)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce({ teamAgents: 1 })
    })

    it('throws the 503 channel read error itself without reading the grants', async () => {
      const user = await insertUser('teams-503-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ accessUsers: [user] })
      const error = Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), {
        code: 503,
      })
      gatewayFake.failGetResource(NAMESPACE, F_T, error)

      await expect(teamsAccess({ userId: user, channelName: F_T })).rejects.toBe(error)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('throws the timeout channel read error itself without reading the grants', async () => {
      const user = await insertUser('teams-timeout-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ accessUsers: [user] })
      const error = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      gatewayFake.failGetResource(NAMESPACE, F_T, error)

      await expect(teamsAccess({ userId: user, channelName: F_T })).rejects.toBe(error)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('throws the namespace-not-allowed gateway error itself without reading the grants', async () => {
      const user = await insertUser('teams-namespace-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ accessUsers: [user] })
      const error = await namespaceNotAllowedError(OTHER_NAMESPACE)
      expect(error.message).toBe(`Namespace not allowed: ${OTHER_NAMESPACE}`)
      gatewayFake.failGetResource(OTHER_NAMESPACE, F_T, error)

      await expect(
        teamsAccess({ userId: user, channelName: F_T, channelNamespace: OTHER_NAMESPACE })
      ).rejects.toBe(error)

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectNoGrantsRead()
    })

    it('propagates a grants read failure instead of returning false', async () => {
      const user = await insertUser('teams-grants-failure-fixture@example.test')
      await grantUserHost(user, HOST)
      setTeamsChannel({ accessUsers: [user] })
      const failure = new Error('grants store unavailable fixture')
      grantsFailure = failure
      try {
        await expect(teamsAccess({ userId: user, channelName: F_T })).rejects.toBe(failure)
      } finally {
        grantsFailure = null
      }

      expect(gatewayFake.resourceReads(F_T)).toBe(1)
      expectGrantsReadOnce()
    })
  })
})
