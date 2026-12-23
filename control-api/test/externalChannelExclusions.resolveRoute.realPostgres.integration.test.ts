import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { Pool } from 'pg'
import request from 'supertest'
import type { DbClient } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import {
  type ExclusionDatabase,
  type ExclusionScenario,
  HOST,
  NAMESPACE,
  OTHER_WORKSPACE,
  WORKSPACE,
  createExclusionDatabase,
  startExclusionScenario,
} from './helpers/externalChannelExclusionScenario.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// What the resolve route answers the Host for a Slack message of an excluded
// person, on real PostgreSQL.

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

const THIS_WORKSPACE = { kind: 'slack_workspace', providerScopeId: WORKSPACE } as const
const DENIED = { status: 403, body: { error: 'communication_channel_access_denied' } }

describeRealPostgres('resolve route for excluded people (real PostgreSQL)', () => {
  let pool: Pool
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let scenario: ExclusionScenario
  let app: express.Express

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'eceroute')
    pool = database.pool
    testState.databasePool = pool
    scenario = await startExclusionScenario(pool)
    app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        scenario.gateway,
        new DirectRunAttributionBindingService(async () => {
          throw new Error('these messages bind no run')
        })
      )
    )
  }, 120_000)

  afterAll(async () => {
    try {
      await scenario?.close()
      if (database) {
        await endPoolAndWaitForClients(database.pool)
        await adminPool.query(`DROP DATABASE "${database.name}" WITH (FORCE)`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await scenario.reset()
    scenario.addChannel('one', WORKSPACE)
    scenario.addChannel('two', OTHER_WORKSPACE)
  })

  async function send(account: string, channelName: 'one' | 'two') {
    const { token } = issueMcpHostControlJwt('sandbox-recipes', 'exclusion-route', [HOST], {
      scopes: ['workflow:approval:resolve'],
    })
    const response = await request(app)
      .post('/workflow-approval-mediums/resolve')
      .set('Authorization', `Bearer ${token}`)
      .send({
        providerIdentity: {
          medium: 'slack',
          providerUserId: account,
          providerWorkspaceId: channelName === 'one' ? WORKSPACE : OTHER_WORKSPACE,
          providerChannelId: `D0${account}`,
          providerChannelType: 'im',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: NAMESPACE,
            communicationChannelName: channelName,
          },
        },
      })
    return { status: response.status, body: response.body as unknown }
  }

  const resolved = (userId: string) => ({ status: 200, body: { userId } })

  it('answers 403 in the excluded workspace only, and 200 to everyone else', async () => {
    const excluded = await scenario.member()
    const other = await scenario.member()
    for (const { userId, account } of [excluded, other]) {
      expect(await send(account, 'one')).toEqual(resolved(userId))
      expect(await send(account, 'two')).toEqual(resolved(userId))
    }

    await scenario.exclude(excluded.userId, THIS_WORKSPACE)

    expect(await send(excluded.account, 'one')).toEqual(DENIED)
    expect(await send(excluded.account, 'two')).toEqual(resolved(excluded.userId))
    expect(await send(other.account, 'one')).toEqual(resolved(other.userId))
  })

  it('answers 403 for an account an administrator removed without an exclusion record', async () => {
    const removed = await scenario.member()
    const unlinked = await scenario.member()
    for (const { userId, account } of [removed, unlinked]) {
      expect(await send(account, 'one')).toEqual(resolved(userId))
    }
    const lookups = scenario.slack.usersInfoCalls
    await scenario.endLink(scenario.slackKey(removed.account), 'admin_removal')
    await scenario.endLink(scenario.slackKey(unlinked.account), 'user_unlink')

    expect(await send(removed.account, 'one')).toEqual(DENIED)
    expect(await send(unlinked.account, 'one')).toEqual({
      status: 404,
      body: { error: 'medium_account_not_found' },
    })
    expect(await send(removed.account, 'two')).toEqual(resolved(removed.userId))
    // Only the message in the other workspace asked the provider.
    expect(scenario.slack.usersInfoCalls).toBe(lookups + 1)
  })

  describe('while the exclusions cannot be read', () => {
    async function withoutExclusions<T>(work: () => Promise<T>): Promise<T> {
      await pool.query(`ALTER TABLE external_channel_exclusions RENAME TO exclusions_unreadable`)
      try {
        return await work()
      } finally {
        await pool.query(`ALTER TABLE exclusions_unreadable RENAME TO external_channel_exclusions`)
      }
    }

    it('answers 500 to a sender who is not linked, and writes nothing', async () => {
      const { userId, account } = await scenario.member()

      expect((await withoutExclusions(() => send(account, 'one'))).status).toBe(500)
      expect(await scenario.identities()).toEqual([])
      expect(await send(account, 'one')).toEqual(resolved(userId))
    })

    it('answers 500 to a linked sender', async () => {
      const { userId, account } = await scenario.member()
      expect(await send(account, 'one')).toEqual(resolved(userId))

      expect((await withoutExclusions(() => send(account, 'one'))).status).toBe(500)
      expect(await send(account, 'one')).toEqual(resolved(userId))
    })
  })
})
