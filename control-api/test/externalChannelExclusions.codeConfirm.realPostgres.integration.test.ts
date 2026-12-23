import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import type { DbClient } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { createMediumLinkSession } from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import {
  type ExclusionDatabase,
  type ExclusionScenario,
  type Key,
  OTHER_WORKSPACE,
  TENANT,
  WORKSPACE,
  createExclusionDatabase,
  startExclusionScenario,
} from './helpers/externalChannelExclusionScenario.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, teamsFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// A link code of an excluded member, and a code confirmed from the Slack or
// Teams account of an excluded or removed person, on real PostgreSQL.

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

const SCOPE = {
  slack: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
  teams: { kind: 'teams_tenant', providerScopeId: TENANT },
} as const

describeRealPostgres('link codes and exclusions (real PostgreSQL)', () => {
  let pool: Pool
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let scenario: ExclusionScenario

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'ececonfirm')
    pool = database.pool
    testState.databasePool = pool
    scenario = await startExclusionScenario(pool)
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

  beforeEach(() => scenario.reset())

  function newKey(medium: 'slack' | 'teams'): Key {
    return {
      medium,
      providerScopeId: SCOPE[medium].providerScopeId,
      providerAccountId: medium === 'teams' ? randomUUID() : `U0${randomUUID().slice(0, 8)}`,
    }
  }

  /** The confirm is refused as for a person without access, and nothing changes. */
  async function expectRefused(userId: string, key: Key): Promise<void> {
    const identities = await scenario.identities()
    const rows = await scenario.activeRows()
    expect(await scenario.confirmCode(userId, key)).toEqual({
      result: { ok: false, error: `${key.medium}_target_not_found` },
      consumed: false,
    })
    expect(await scenario.identities()).toEqual(identities)
    expect(await scenario.activeRows()).toEqual(rows)
  }

  async function expectLinks(userId: string, key: Key): Promise<void> {
    expect(await scenario.confirmCode(userId, key)).toMatchObject({
      result: { ok: true, account: { userId } },
      consumed: true,
    })
    expect(await scenario.identities()).toContainEqual({
      userId,
      account: key.providerAccountId,
      origin: 'code',
      ended: null,
    })
  }

  describe.each(['slack', 'teams'] as const)('%s', medium => {
    it('refuses a removed person until the exclusion is reverted, while another member links', async () => {
      const removed = await scenario.member()
      const other = await scenario.member()
      const key = newKey(medium)
      await expectLinks(removed.userId, key)
      await scenario.exclude(removed.userId, SCOPE[medium])

      await expectRefused(removed.userId, key)
      await expectLinks(other.userId, newKey(medium))

      await scenario.revert(removed.userId)
      await expectLinks(removed.userId, key)
      expect(
        (await scenario.identities()).filter(row => row.account === key.providerAccountId)
      ).toEqual([
        expect.objectContaining({ userId: removed.userId, ended: 'admin_removal' }),
        expect.objectContaining({ userId: removed.userId, ended: null }),
      ])
    })

    it('refuses everyone on a key that ended with a removal without an exclusion record', async () => {
      const removed = await scenario.member()
      const other = await scenario.member()
      const key = newKey(medium)
      await expectLinks(removed.userId, key)
      await scenario.endLink(key, 'admin_removal')

      await expectRefused(removed.userId, key)
      await expectRefused(other.userId, key)
      // The refusal is about the key: neither of the two is excluded.
      await expectLinks(removed.userId, newKey(medium))
      await expectLinks(other.userId, newKey(medium))
    })

    it('refuses a second account of an excluded member, which another member can link', async () => {
      const excluded = await scenario.member()
      const other = await scenario.member()
      await scenario.exclude(excluded.userId, SCOPE[medium])
      const key = newKey(medium)

      await expectRefused(excluded.userId, key)
      await expectLinks(other.userId, key)
    })

    it('refuses another member on the key an excluded member had unlinked', async () => {
      const excluded = await scenario.member()
      const other = await scenario.member()
      const key = newKey(medium)
      await expectLinks(excluded.userId, key)
      await scenario.endLink(key, 'user_unlink')
      await scenario.exclude(excluded.userId, SCOPE[medium])

      await expectRefused(other.userId, key)

      await scenario.revert(excluded.userId)
      await expectLinks(other.userId, key)
    })

    it('refuses an excluded member before it looks at who holds the key', async () => {
      const excluded = await scenario.member()
      const holder = await scenario.member()
      const free = await scenario.member()
      await scenario.exclude(excluded.userId, SCOPE[medium])
      const heldKey = newKey(medium)
      await expectLinks(holder.userId, heldKey)
      // A link of the excluded member that an earlier release wrote.
      const ownKey = newKey(medium)
      await scenario.insertIdentity(excluded.userId, ownKey, { origin: 'email' })

      await expectRefused(excluded.userId, heldKey)
      await expectRefused(excluded.userId, ownKey)
      expect((await scenario.confirmCode(free.userId, heldKey)).result).toEqual({
        ok: false,
        error: 'medium_identity_already_bound',
      })
    })

    it('links a member whose exclusions are of other scopes', async () => {
      const { userId } = await scenario.member()
      await scenario.exclude(userId, { kind: 'slack_workspace', providerScopeId: OTHER_WORKSPACE })
      await scenario.exclude(userId, SCOPE[medium === 'slack' ? 'teams' : 'slack'])
      await pool.query(
        `INSERT INTO external_channel_exclusions (user_id, scope_kind) VALUES ($1, 'telegram')`,
        [userId]
      )

      await expectLinks(userId, newKey(medium))

      await scenario.exclude(userId, { kind: 'all_channels' })
      await expectRefused(userId, newKey(medium))
    })

    it('reactivates the identity that the member unlinked themself', async () => {
      const { userId } = await scenario.member()
      const key = newKey(medium)
      await scenario.insertIdentity(userId, key, { origin: 'email', ended: 'user_unlink' })

      await expectLinks(userId, key)
      expect(await scenario.identities()).toHaveLength(1)
    })

    it('answers that the account is bound when another member holds it', async () => {
      const holder = await scenario.member()
      const other = await scenario.member()
      const key = newKey(medium)
      await expectLinks(holder.userId, key)

      expect(await scenario.confirmCode(other.userId, key)).toEqual({
        result: { ok: false, error: 'medium_identity_already_bound' },
        consumed: false,
      })
      expect(await scenario.identities()).toEqual([
        expect.objectContaining({ userId: holder.userId, ended: null }),
      ])
    })

    it('confirms the active link of the same member', async () => {
      const { userId } = await scenario.member()
      const key = newKey(medium)
      await scenario.insertIdentity(userId, key, { origin: 'email' })

      await expectLinks(userId, key)
      await expectLinks(userId, key)
      expect(await scenario.identities()).toHaveLength(1)
    })
  })

  it('covers a Teams tenant whose channel writes its id in another letter case', async () => {
    const excluded = await scenario.member()
    const other = await scenario.member()
    const tenant = 'abcdefab-cdef-4abc-8def-abcdefabcdef'
    const key: Key = {
      medium: 'teams',
      providerScopeId: tenant.toUpperCase(),
      providerAccountId: randomUUID(),
    }
    await scenario.exclude(excluded.userId, { kind: 'teams_tenant', providerScopeId: tenant })

    await expectRefused(excluded.userId, key)
    await expectLinks(other.userId, key)
  })

  it('the confirm route answers 404 on the key of a removed person, and links the member elsewhere', async () => {
    const removed = await scenario.member()
    const other = await scenario.member()
    const gatewayFake = createTeamsGatewayFake()
    gatewayFake.setChannel(teamsFixtureChannel({ accessUsers: [other.userId] }))
    const app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        gatewayFake.gateway,
        new DirectRunAttributionBindingService(async () => {
          throw new Error('a confirm binds no run')
        })
      )
    )
    const { token } = issueMcpHostControlJwt(
      'sandbox-recipes',
      'exclusion-confirm-fixture',
      [TEAMS_FIXTURE.hostRef],
      { scopes: ['workflow:approval:resolve'] }
    )
    const confirmThroughRoute = async (objectId: string) => {
      const session = await createMediumLinkSession({
        userId: other.userId,
        medium: 'teams',
        providerWorkspaceId: TENANT,
        communicationChannelRef: TEAMS_FIXTURE.teamsRef,
      })
      return request(app)
        .post('/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({
          nonce: session.nonce,
          medium: 'teams',
          providerUserId: `29:fixture-${objectId}`,
          providerWorkspaceId: TENANT,
          providerDirectoryUserId: objectId,
          providerChannelId: TEAMS_FIXTURE.conversationId,
          providerChannelType: 'channel',
          communicationChannelRef: TEAMS_FIXTURE.teamsRef,
        })
    }
    const key = newKey('teams')
    await scenario.insertIdentity(removed.userId, key, { ended: 'admin_removal' })

    const refused = await confirmThroughRoute(key.providerAccountId)
    expect(refused.status).toBe(404)
    expect(refused.body).toEqual({ ok: false, error: 'teams_target_not_found' })

    const linked = await confirmThroughRoute(randomUUID())
    expect(linked.status).toBe(200)
  })
})
