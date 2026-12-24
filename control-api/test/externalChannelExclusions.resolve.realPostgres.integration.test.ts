import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { DbClient } from '../src/db.js'
import type { Logger } from '../src/observability/logger.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { admittedSender } from './helpers/admittedSender.js'
import {
  ACCESS_DENIED,
  type ExclusionDatabase,
  type ExclusionScenario,
  NOT_FOUND,
  OTHER_WORKSPACE,
  WORKSPACE,
  createExclusionDatabase,
  startExclusionScenario,
} from './helpers/externalChannelExclusionScenario.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  FakeMicrosoft,
  type PersonWithUser,
  TEAMS_CHANNEL,
  TEAM_GROUP_ID,
  grantDirectAccess,
  linkPerson,
  personWithUser,
  postParticipation,
  seedTeamsApp,
} from './helpers/teamsThreadParticipationHarness.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// Messages of excluded people whose account is not linked: what they are
// answered, whether the provider is asked, and what is written. On real
// PostgreSQL, through the shared resolve and the reader's Teams thread route.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  readerLogger: null as Logger | null,
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'workflow-approval-reader-routes') {
      testState.readerLogger = child as unknown as Logger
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

const THIS_WORKSPACE = { kind: 'slack_workspace', providerScopeId: WORKSPACE } as const

describeRealPostgres('messages of excluded senders (real PostgreSQL)', () => {
  let pool: Pool
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let scenario: ExclusionScenario

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'ecerslv')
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

  beforeEach(async () => {
    await scenario.reset()
    scenario.addChannel('one')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const linked = (userId: string, account: string) => ({
    userId,
    account,
    origin: 'email',
    ended: null,
  })

  it('an excluded member whose email matches is refused and not linked; another member is linked', async () => {
    const excluded = await scenario.member()
    const other = await scenario.member()
    await scenario.exclude(excluded.userId, THIS_WORKSPACE)

    expect(await scenario.message(excluded.account, 'one')).toEqual(ACCESS_DENIED)
    expect(await scenario.message(other.account, 'one')).toEqual(
      admittedSender(other.userId, 'one')
    )

    // Both senders were looked up; only one was linked.
    expect(scenario.slack.usersInfoCalls).toBe(2)
    expect(await scenario.identities()).toEqual([linked(other.userId, other.account)])
    expect(await scenario.activeRows()).toEqual([
      { userId: other.userId, conversation: `D0${other.account}` },
    ])
  })

  it('the denied match of an excluded member is remembered, so the next message asks no provider', async () => {
    const excluded = await scenario.member()
    await scenario.exclude(excluded.userId, THIS_WORKSPACE)

    expect(await scenario.message(excluded.account, 'one')).toEqual(ACCESS_DENIED)
    expect(await scenario.message(excluded.account, 'one')).toEqual(ACCESS_DENIED)

    expect(scenario.slack.usersInfoCalls).toBe(1)
    expect(await scenario.rememberedSenders()).toEqual([
      { account: excluded.account, outcome: 'match_denied' },
    ])

    // A remembered denial checks the access again, so a revert needs no cleanup.
    await scenario.revert(excluded.userId)
    expect(await scenario.message(excluded.account, 'one')).toEqual(
      admittedSender(excluded.userId, 'one')
    )
  })

  it('an excluded member whose Slack email matches nobody cannot be recognised and is answered as unlinked', async () => {
    const excluded = await scenario.member()
    await scenario.exclude(excluded.userId, THIS_WORKSPACE)
    scenario.slack.emails.set(excluded.account, 'elsewhere@example.test')

    expect(await scenario.message(excluded.account, 'one')).toEqual(NOT_FOUND)

    expect(scenario.slack.usersInfoCalls).toBe(1)
    expect(await scenario.rememberedSenders()).toEqual([
      { account: excluded.account, outcome: 'no_user_match' },
    ])
  })

  it('a member who unlinked themself and was then excluded is refused with no lookup', async () => {
    const excluded = await scenario.member()
    const other = await scenario.member()
    for (const { userId, account } of [excluded, other]) {
      await scenario.insertIdentity(userId, scenario.slackKey(account), { ended: 'user_unlink' })
    }
    await scenario.exclude(excluded.userId, THIS_WORKSPACE)

    expect(await scenario.message(excluded.account, 'one')).toEqual(ACCESS_DENIED)
    expect(await scenario.message(other.account, 'one')).toEqual(NOT_FOUND)
    expect(scenario.slack.usersInfoCalls).toBe(0)
  })

  it('an exclusion from all channels reaches a workspace that is connected later', async () => {
    const excluded = await scenario.member()
    const other = await scenario.member()
    expect(await scenario.message(excluded.account, 'one')).toMatchObject({ ok: true })
    await scenario.exclude(excluded.userId, { kind: 'all_channels' })
    scenario.addChannel('later', OTHER_WORKSPACE)

    expect(await scenario.message(excluded.account, 'later')).toEqual(ACCESS_DENIED)
    expect(await scenario.message(other.account, 'later')).toEqual(
      admittedSender(other.userId, 'later')
    )
    expect(await scenario.identities()).toEqual([
      { ...linked(excluded.userId, excluded.account), ended: 'admin_removal' },
      linked(other.userId, other.account),
    ])
  })

  it('a failed, paused or not permitted lookup answers the same for an excluded sender', async () => {
    const excluded = await scenario.member()
    const other = await scenario.member()
    await scenario.exclude(excluded.userId, THIS_WORKSPACE)
    scenario.addChannel('two')

    for (const [channel, sender] of [
      ['one', excluded],
      ['two', other],
    ] as const) {
      const failed = { ok: false, status: 502, error: 'email_lookup_failed' }
      scenario.slack.status = 500
      expect(await scenario.message(sender.account, channel)).toEqual(failed)
      scenario.slack.status = 200
      const calls = scenario.slack.usersInfoCalls
      expect(await scenario.message(sender.account, channel)).toEqual(failed)
      expect(scenario.slack.usersInfoCalls).toBe(calls)
    }

    scenario.slack.scopes = 'users:read'
    scenario.addChannel('three')
    scenario.addChannel('four')
    for (const [channel, sender] of [
      ['three', excluded],
      ['four', other],
    ] as const) {
      expect(await scenario.message(sender.account, channel)).toEqual({
        ok: false,
        status: 403,
        error: 'lookup_permission_missing',
      })
    }
    expect(await scenario.identities()).toEqual([])
  })

  it('a retired member without an exclusion is answered as unlinked, with one as refused', async () => {
    const retired = await scenario.member()
    expect(await scenario.message(retired.account, 'one')).toMatchObject({ ok: true })
    const actorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'exclusion-retire-fixture', 'admin', 'active')`,
      [actorId, `retire-actor-${actorId}`]
    )
    // An active operator link makes the retirement keep the user row.
    await pool.query(
      `INSERT INTO gfs_desktop_operator_links
         (id, lineage_id, generation, user_id, control_admin_id, state, source, created_by,
          row_version)
       VALUES (gen_random_uuid(), gen_random_uuid(), 1, $1::uuid, $2::uuid,
               'active', 'initial_setup', $2::uuid, 1)`,
      [retired.userId, actorId]
    )
    await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      retired.userId,
      'exclusion fixture',
      'exclusion-retire-fixture-v1',
      `exclusion-retire-${actorId}`
    )
    expect(await scenario.identities()).toEqual([
      { ...linked(retired.userId, retired.account), ended: 'retire' },
    ])

    expect(await scenario.message(retired.account, 'one')).toEqual(NOT_FOUND)
    await scenario.exclude(retired.userId, THIS_WORKSPACE)
    expect(await scenario.message(retired.account, 'one')).toEqual(ACCESS_DENIED)
  })

  it('an excluded member on an account that another member unlinked is answered as unlinked, with no lookup', async () => {
    const excluded = await scenario.member()
    const holder = await scenario.member()
    await scenario.exclude(excluded.userId, THIS_WORKSPACE)
    await scenario.insertIdentity(holder.userId, scenario.slackKey(excluded.account), {
      ended: 'user_unlink',
    })

    expect(await scenario.message(excluded.account, 'one')).toEqual(NOT_FOUND)
    expect(scenario.slack.usersInfoCalls).toBe(0)
    // The same member is recognised on an account with no history.
    scenario.slack.emails.set('U0NOHISTORY', excluded.email)
    expect(await scenario.message('U0NOHISTORY', 'one')).toEqual(ACCESS_DENIED)
    expect(scenario.slack.usersInfoCalls).toBe(1)
  })

  it('after the exclusion of a removed person is reverted, their email links the account again', async () => {
    const removed = await scenario.member()
    expect(await scenario.message(removed.account, 'one')).toMatchObject({ ok: true })
    await scenario.exclude(removed.userId, THIS_WORKSPACE)
    expect(await scenario.message(removed.account, 'one')).toEqual(ACCESS_DENIED)

    await scenario.revert(removed.userId)
    expect(await scenario.message(removed.account, 'one')).toEqual(
      admittedSender(removed.userId, 'one')
    )
    expect(await scenario.identities()).toEqual([
      { ...linked(removed.userId, removed.account), ended: 'admin_removal' },
      linked(removed.userId, removed.account),
    ])
  })

  it.each(['user_unlink', 'retire', 'email_revalidation', 'admin_removal'] as const)(
    'after a revert, an older %s of the account still blocks its email link and leaves the code',
    async reason => {
      const removed = await scenario.member()
      const earlier = await scenario.member()
      const key = scenario.slackKey(removed.account)
      await scenario.insertIdentity(earlier.userId, key, {
        ended: reason,
        endedAt: '2026-01-01T00:00:00Z',
      })
      await scenario.insertIdentity(removed.userId, key)
      await scenario.exclude(removed.userId, THIS_WORKSPACE)
      expect(await scenario.message(removed.account, 'one')).toEqual(ACCESS_DENIED)

      await scenario.revert(removed.userId)
      expect(await scenario.message(removed.account, 'one')).toEqual(NOT_FOUND)
      expect(scenario.slack.usersInfoCalls).toBe(0)
      expect((await scenario.confirmCode(removed.userId, key)).result).toMatchObject({ ok: true })
      expect(await scenario.message(removed.account, 'one')).toEqual(
        admittedSender(removed.userId, 'one')
      )
    }
  )

  it('a Teams thread that an excluded person opens is not followed', async () => {
    const microsoft = new FakeMicrosoft()
    vi.stubGlobal('fetch', microsoft.fetch)
    const gateway = new MockGateway('channels')
    const app = createApp(gateway as never)
    const teamsApp = await seedTeamsApp(gateway, 'teams-exclusion')
    const log = vi.spyOn(testState.readerLogger!, 'info')
    const person = async (): Promise<PersonWithUser> => {
      const created = await personWithUser(pool)
      await linkPerson(pool, created)
      await grantDirectAccess(pool, gateway, teamsApp, created.userId)
      return created
    }
    const excluded = await person()
    const other = await person()
    await scenario.exclude(excluded.userId, {
      kind: 'teams_tenant',
      providerScopeId: teamsApp.tenantId,
    })
    const openThread = (rootId: string, { sender }: PersonWithUser) =>
      postParticipation(app, teamsApp, {
        channelId: TEAMS_CHANNEL,
        rootId,
        teamGroupId: TEAM_GROUP_ID,
        namesThisBot: true,
        namesAnotherBot: false,
        opensThread: true,
        sender,
      })

    const refused = await openThread('1764500001000', excluded)
    const followed = await openThread('1764500002000', other)

    expect(refused.status).toBe(200)
    expect(refused.body).toEqual({ ok: true, threadState: 'none' })
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'teams_thread_follow_up_not_started',
        reason: 'communication_channel_access_denied',
      }),
      expect.any(String)
    )
    expect(followed.status).toBe(200)
    expect(followed.body.threadState).not.toBe('none')
    const { rows } = await pool.query(
      `SELECT thread_root_id AS root FROM communication_channel_thread_participation`
    )
    expect(rows).toEqual([{ root: '1764500002000' }])
  })
})
