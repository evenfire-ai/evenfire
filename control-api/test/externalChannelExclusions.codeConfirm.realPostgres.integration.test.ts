import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import type { DbClient } from '../src/db.js'
import type { Logger } from '../src/observability/logger.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { excludeMember, revertExclusion } from '../src/services/externalChannelExclusionService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { createMediumLinkSession } from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { admittedSender } from './helpers/admittedSender.js'
import {
  ACCESS_DENIED,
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

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  linkSessionLogger: null as Logger | null,
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'medium-link-session') {
      testState.linkSessionLogger = child as unknown as Logger
    }
    return child
  }) as unknown as typeof actual.rootLogger.child
  return actual
})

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

    it('logs the last holder whose exclusion refuses another member, without the account or the code', async () => {
      const earlier = await scenario.member()
      const excluded = await scenario.member()
      const other = await scenario.member()
      const key = newKey(medium)
      for (const { userId } of [earlier, excluded]) {
        await expectLinks(userId, key)
        await scenario.endLink(key, 'user_unlink')
      }
      await scenario.exclude(excluded.userId, SCOPE[medium])
      const info = vi.spyOn(testState.linkSessionLogger!, 'info')
      try {
        await expectRefused(other.userId, key)
        expect(info.mock.calls).toEqual([
          [
            { medium, userId: other.userId, lastHolderUserId: excluded.userId },
            'link code refused: the last member linked to the account is excluded or was removed',
          ],
        ])
      } finally {
        info.mockRestore()
      }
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

  // The previous release runs again after a rollback. It does not know the
  // exclusions table. These are the statements v0.14.0 sends for a Slack account;
  // it writes no identity for a Teams account.
  describe('rows the previous release writes or reads', () => {
    const previousRelease = {
      /** The end of a link, for a removal by an administrator. */
      async remove(key: Key): Promise<void> {
        const ended = await pool.query(
          `UPDATE external_channel_identities
        SET disabled_at = now(), disabled_reason = $4
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3
        AND disabled_at IS NULL`,
          [key.medium, key.providerScopeId, key.providerAccountId, 'admin_removal']
        )
        const rows = await pool.query(
          `UPDATE workflow_approval_medium_accounts
        SET disabled_at = now(), updated_at = now()
      WHERE medium = $1 AND provider_workspace_id = $2 AND provider_user_id = $3
        AND disabled_at IS NULL`,
          [key.medium, key.providerScopeId, key.providerAccountId]
        )
        expect([ended.rowCount, rows.rowCount]).toEqual([1, 1])
      },
      /** The identity of a link by code. */
      async link(userId: string, key: Key): Promise<void> {
        const linked = await pool.query(
          `INSERT INTO external_channel_identities
       (user_id, medium, provider_scope_id, provider_account_id, origin)
     VALUES ($1, 'slack', $2, $3, $4)
     ON CONFLICT DO NOTHING`,
          [userId, key.providerScopeId, key.providerAccountId, 'code']
        )
        expect(linked.rowCount).toBe(1)
      },
      /** Whether an email match may not link the account. */
      async blocksEmail(key: Key): Promise<boolean> {
        const { rows } = await pool.query(
          `SELECT bool_or(disabled_at IS NULL) AS "hasActive",
            bool_or(disabled_reason = ANY($4::text[])) AS "hasBlockingEnd"
       FROM external_channel_identities
      WHERE medium = $1 AND provider_scope_id = $2 AND provider_account_id = $3`,
          [
            key.medium,
            key.providerScopeId,
            key.providerAccountId,
            ['user_unlink', 'admin_removal', 'retire', 'email_revalidation'],
          ]
        )
        return rows[0].hasActive !== true && rows[0].hasBlockingEnd === true
      },
    }

    it('a removal it writes blocks the email and the code, until an exclusion is added and reverted', async () => {
      scenario.addChannel('open')
      const removed = await scenario.member()
      const key = scenario.slackKey(removed.account)
      await expect(scenario.message(removed.account, 'open')).resolves.toEqual(
        admittedSender(removed.userId, 'open')
      )
      await previousRelease.remove(key)

      await expect(scenario.message(removed.account, 'open')).resolves.toEqual(ACCESS_DENIED)
      await expectRefused(removed.userId, key)
      const { rows } = await pool.query('SELECT 1 FROM external_channel_exclusions')
      expect(rows).toEqual([])

      const excluded = await excludeMember({
        userId: removed.userId,
        scope: SCOPE.slack,
        createdBy: 'fixture-admin',
      })
      if (excluded.kind !== 'excluded') throw new Error(`not excluded: ${excluded.kind}`)
      await expectRefused(removed.userId, key)
      await revertExclusion({
        userId: removed.userId,
        exclusionId: excluded.exclusion.id,
        revertedBy: 'fixture-admin',
      })
      await expectLinks(removed.userId, key)
    })

    // Known limit: the link stays until an administrator excludes the member again.
    it('a link it writes for an excluded member is refused for messages, and ends with the next exclusion', async () => {
      scenario.addChannel('open')
      const excluded = await scenario.member()
      const other = await scenario.member()
      const key = scenario.slackKey(excluded.account)
      await scenario.exclude(excluded.userId, SCOPE.slack)
      await previousRelease.link(excluded.userId, key)

      await expect(scenario.message(excluded.account, 'open')).resolves.toEqual(ACCESS_DENIED)
      await expect(scenario.message(other.account, 'open')).resolves.toEqual(
        admittedSender(other.userId, 'open')
      )
      const link = { userId: excluded.userId, account: excluded.account, origin: 'code' }
      expect(await scenario.identities()).toContainEqual({ ...link, ended: null })

      await excludeMember({
        userId: excluded.userId,
        scope: SCOPE.slack,
        createdBy: 'fixture-admin',
      })
      expect(await scenario.identities()).toContainEqual({ ...link, ended: 'admin_removal' })
      await expect(scenario.message(excluded.account, 'open')).resolves.toEqual(ACCESS_DENIED)
    })

    it('it still blocks the email of an account whose holder was excluded, and not of another account', async () => {
      const excluded = await scenario.member()
      const [linked, neverLinked] = [newKey('slack'), newKey('slack')]
      await expectLinks(excluded.userId, linked)
      expect(await previousRelease.blocksEmail(linked)).toBe(false)
      await excludeMember({
        userId: excluded.userId,
        scope: SCOPE.slack,
        createdBy: 'fixture-admin',
      })

      expect(await previousRelease.blocksEmail(linked)).toBe(true)
      // It ignores the exclusion itself: an account with no ended link can link.
      expect(await previousRelease.blocksEmail(neverLinked)).toBe(false)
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
