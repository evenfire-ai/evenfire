import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import { resolveExternalChannelSender } from '../src/services/externalChannelIdentityService.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  teamsFixtureChannel,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The access check of a message from a person who keeps the agent and an active
// link in two workspaces, while an exclusion covers one or both. The link stays
// active on purpose, so that the access check alone decides the answer.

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

const HOST = TEAMS_FIXTURE.hostRef
const DENIED = {
  ok: false,
  status: 403,
  error: 'communication_channel_access_denied',
  accessRefusal: 'excluded',
}

type Channel = Parameters<TeamsGatewayFake['setChannel']>[0]
type Person = { userId: string; slackId: string; objectId: string }
type Place = { channelName: string; scopeId: string }

// The channel, and so its messages, name the Teams tenant in upper case; an
// exclusion stores it in lower case.
const MEDIUMS = [
  {
    medium: 'slack' as const,
    kind: 'slack_workspace',
    first: { channelName: 'slack-first', scopeId: 'T0FIXTURE1' },
    second: { channelName: 'slack-second', scopeId: 'T0FIXTURE2' },
  },
  {
    medium: 'teams' as const,
    kind: 'teams_tenant',
    first: { channelName: 'teams-first', scopeId: 'AAAAAAAA-1111-4111-8111-111111111111' },
    second: { channelName: 'teams-second', scopeId: 'BBBBBBBB-1111-4111-8111-111111111111' },
  },
]

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres.each(MEDIUMS)(
  'messages of a person excluded from the external channels: $medium',
  ({ medium, kind, first, second }) => {
    let adminPool: Pool
    let pool: Pool
    let database: string
    let gatewayFake: TeamsGatewayFake
    let excluded: Person
    let other: Person

    async function createLinkedMember(name: string, slackId: string, objectId: string) {
      const user = await pool.query<{ id: string }>(
        `INSERT INTO users (email) VALUES ($1) RETURNING id`,
        [`${name}@fixture.example.test`]
      )
      const person: Person = { userId: user.rows[0]!.id, slackId, objectId }
      await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
        person.userId,
        HOST,
      ])
      for (const { scopeId } of [first, second]) {
        await pool.query(
          `INSERT INTO external_channel_identities
             (user_id, medium, provider_scope_id, provider_account_id, origin)
           VALUES ($1, $2, $3, $4, 'code')`,
          [person.userId, medium, scopeId, medium === 'slack' ? slackId : objectId]
        )
      }
      return person
    }

    function message(person: Person, place: Place) {
      const slack = medium === 'slack'
      return resolveExternalChannelSender(
        {
          providerUserId: slack ? person.slackId : `teams-${person.objectId}`,
          providerWorkspaceId: place.scopeId,
          providerDirectoryUserId: slack ? null : person.objectId,
          serviceUrl: slack ? null : TEAMS_FIXTURE.serviceUrl,
          providerChannelId: slack ? `D0${person.slackId}` : `conversation-${person.objectId}`,
          providerChannelType: slack ? 'im' : 'personal',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: TEAMS_FIXTURE.namespace,
            communicationChannelName: place.channelName,
          },
        },
        { gateway: gatewayFake.gateway },
        externalChannelMediumAdapterFor(medium)!
      )
    }

    async function exclude(scopeKind: string, providerScopeId: string | null): Promise<void> {
      await pool.query(
        `INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id)
         VALUES ($1, $2, $3)`,
        [excluded.userId, scopeKind, providerScopeId]
      )
    }

    beforeAll(async () => {
      adminPool = new Pool({ connectionString: adminUrl })
      database = `ece_access_${randomBytes(6).toString('hex')}`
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
        `TRUNCATE users, external_channel_identities, workflow_approval_medium_accounts CASCADE`
      )
      excluded = await createLinkedMember('excluded', 'U0EXCLUDED', TEAMS_FIXTURE.objectUserId)
      other = await createLinkedMember('other', 'U0OTHER', TEAMS_FIXTURE.otherObjectUserId)
      gatewayFake = createTeamsGatewayFake()
      for (const { channelName: name, scopeId } of [first, second]) {
        const channel: Channel =
          medium === 'slack'
            ? slackFixtureChannel({ name, workspaceId: scopeId })
            : teamsFixtureChannel({ name, tenantId: scopeId })
        gatewayFake.setChannel({
          ...channel,
          spec: { ...channel.spec, access: { mode: 'workspace' } },
        })
      }
    })

    // The first message goes through the identity and writes the account row of
    // the conversation; a later one is matched by that row.
    it.each([{ earlierMessages: 0 }, { earlierMessages: 1 }])(
      'an exclusion from one workspace refuses there and nowhere else ($earlierMessages earlier messages)',
      async ({ earlierMessages }) => {
        const admitted = (place: Place) => admittedSender(excluded.userId, place.channelName)
        for (let sent = 0; sent < earlierMessages; sent += 1) {
          await expect(message(excluded, first)).resolves.toEqual(admitted(first))
          await expect(message(excluded, second)).resolves.toEqual(admitted(second))
        }

        await exclude(kind, medium === 'teams' ? first.scopeId.toLowerCase() : first.scopeId)

        await expect(message(excluded, first)).resolves.toEqual(DENIED)
        await expect(message(excluded, second)).resolves.toEqual(admitted(second))
        await expect(message(other, first)).resolves.toEqual(
          admittedSender(other.userId, first.channelName)
        )
      }
    )

    it('an exclusion from all channels refuses in every workspace, until it is reverted', async () => {
      const admitted = (place: Place) => admittedSender(excluded.userId, place.channelName)
      await expect(message(excluded, first)).resolves.toEqual(admitted(first))

      await exclude('all_channels', null)
      for (const place of [first, second]) {
        await expect(message(excluded, place)).resolves.toEqual(DENIED)
        await expect(message(other, place)).resolves.toEqual(
          admittedSender(other.userId, place.channelName)
        )
      }

      await pool.query(
        `UPDATE external_channel_exclusions SET reverted_at = clock_timestamp()
          WHERE user_id = $1`,
        [excluded.userId]
      )
      await expect(message(excluded, first)).resolves.toEqual(admitted(first))
      await expect(message(excluded, second)).resolves.toEqual(admitted(second))
    })

    it('an exclusion from the other medium or from Telegram refuses nothing here', async () => {
      const elsewhere = MEDIUMS.find(item => item.medium !== medium)!
      await exclude(elsewhere.kind, elsewhere.first.scopeId)
      await exclude('telegram', null)
      await expect(message(excluded, first)).resolves.toEqual(
        admittedSender(excluded.userId, first.channelName)
      )
      // The rows are read: one that covers this place refuses the same message.
      await exclude(kind, medium === 'teams' ? first.scopeId.toLowerCase() : first.scopeId)
      await expect(message(excluded, first)).resolves.toEqual(DENIED)
    })
  }
)
