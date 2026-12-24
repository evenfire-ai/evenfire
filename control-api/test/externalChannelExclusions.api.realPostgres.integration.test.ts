import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import type { DbClient } from '../src/db.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  type ExternalChannelReceivingScope,
  isExcludedFrom,
  isExcludedTelegramAccount,
  readActiveExclusions,
  readKeyLinkState,
} from '../src/services/externalChannelExclusions.js'
import { lockExternalChannelIdentityKey } from '../src/services/externalChannelIdentityKeyLock.js'
import {
  ADMIN,
  type EndReason,
  type ExclusionFixtures,
  OTHER_ADMIN,
  OTHER_WORKSPACE,
  TENANT,
  WORKSPACE,
  adminApp,
  exclusionFixtures,
  newKey,
} from './helpers/externalChannelExclusionAdminFixtures.js'
import {
  type ExclusionDatabase,
  createExclusionDatabase,
} from './helpers/externalChannelExclusionScenario.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The administrator API that excludes a member from the External channels, lists
// the exclusions and reverts one, on real PostgreSQL.

const testState = vi.hoisted(() => ({ pool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.pool
        if (!target) throw new Error('realpg_test_database_pool_not_bound')
        const value = Reflect.get(target as object, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const FREE = { excluded: false, emailLinkBlocked: false }
const CODE_ONLY = { excluded: false, emailLinkBlocked: true }
const CLOSED = { excluded: true, emailLinkBlocked: true }

const IN_WORKSPACE = { kind: 'slack_workspace', providerScopeId: WORKSPACE }
const IN_TENANT = { kind: 'teams_tenant', providerScopeId: TENANT }
const EVERYWHERE = { kind: 'all_channels' }
const ON_TELEGRAM = { kind: 'telegram' }

const RECEIVING: Record<string, ExternalChannelReceivingScope> = {
  workspace: { medium: 'slack', providerScopeId: WORKSPACE },
  otherWorkspace: { medium: 'slack', providerScopeId: OTHER_WORKSPACE },
  tenant: { medium: 'teams', providerScopeId: TENANT },
  telegram: { medium: 'telegram', providerScopeId: null },
}

describeRealPostgres('administrator API of the exclusions (real PostgreSQL)', () => {
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let db: ExclusionFixtures

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'eceapi')
    db = exclusionFixtures(database.pool)
    testState.pool = db.pool
  }, 120_000)

  afterAll(async () => {
    try {
      if (database) {
        await endPoolAndWaitForClients(database.pool)
        await adminPool.query(`DROP DATABASE "${database.name}" WITH (FORCE)`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  const path = (userId: string) => `/admin/users/${userId}/external-channel-exclusions`
  const exclude = (userId: string, scope: unknown, session: string | null = ADMIN) =>
    request(adminApp(session)).post(path(userId)).send({ scope })
  const revert = (userId: string, exclusionId: string, session: string | null = OTHER_ADMIN) =>
    request(adminApp(session)).delete(`${path(userId)}/${exclusionId}`)
  const list = (userId: string, session: string | null = ADMIN) =>
    request(adminApp(session)).get(path(userId))

  /** The names of the places the member is excluded from now. */
  async function excludedFrom(userId: string): Promise<string[]> {
    const exclusions = await readActiveExclusions(db.pool, userId)
    return Object.keys(RECEIVING).filter(name => isExcludedFrom(exclusions, RECEIVING[name]!))
  }

  it('excluding twice keeps one active record, and the second call ends what was linked since', async () => {
    const ana = await db.member()
    const key = newKey('slack', WORKSPACE)
    const linked = await db.link(ana, key)

    const first = await exclude(ana, IN_WORKSPACE).expect(201)
    expect(first.body).toEqual({
      id: expect.any(String),
      scope: IN_WORKSPACE,
      createdAt: expect.any(String),
      createdBy: ADMIN,
      revertedAt: null,
      revertedBy: null,
    })
    expect(await db.identityState(linked.identityId)).toBe('admin_removal')
    expect(await db.activeAccounts([linked.accountId])).toEqual([])

    // A link that a process without the exclusions could still write.
    const again = await db.link(ana, key)
    const second = await exclude(ana, IN_WORKSPACE, OTHER_ADMIN).expect(200)

    expect(second.body).toEqual(first.body)
    expect(await db.exclusionsOf(ana)).toHaveLength(1)
    expect(await db.identityState(again.identityId)).toBe('admin_removal')
    expect(await db.activeAccounts([again.accountId])).toEqual([])
  })

  it('an exclusion and a removal at the same time leave one active record', async () => {
    const ana = await db.member()
    const linked = await db.link(ana, newKey('slack', WORKSPACE))
    const holder = await db.begin()
    let statuses: number[]
    try {
      await holder.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [ana])
      const removed = request(adminApp())
        .delete(`/admin/users/${ana}/workflow-approval-mediums/${linked.accountId}`)
        .then(response => response.status)
      await db.waitForBlocked(1)
      const excluded = exclude(ana, IN_WORKSPACE).then(response => response.status)
      await db.waitForBlocked(2)
      await holder.query('COMMIT')
      statuses = await Promise.all([removed, excluded])
    } finally {
      holder.release()
    }

    // The removal waited first, so it wrote the record and the exclusion kept it.
    expect(statuses).toEqual([204, 200])
    expect(await db.exclusionsOf(ana)).toMatchObject([{ scope: IN_WORKSPACE, active: true }])
    expect(await db.identityState(linked.identityId)).toBe('admin_removal')
    expect(await db.activeAccounts([linked.accountId])).toEqual([])
  })

  it('a revert waits for an exclusion of the same member that is under way, and covers what it ended', async () => {
    const ana = await db.member()
    const key = newKey('slack', WORKSPACE)
    await db.link(ana, key)
    const first = await exclude(ana, IN_WORKSPACE).expect(201)
    // A link that a process without the exclusions could still write.
    const again = await db.link(ana, key)
    const holder = await db.begin()
    let revertBeforeTheExclusionEnds: string
    let statuses: number[]
    try {
      // The second exclusion holds Ana's row and waits for this key.
      await lockExternalChannelIdentityKey(holder, 'slack', key)
      const excluded = exclude(ana, IN_WORKSPACE).then(response => response.status)
      await db.waitForBlocked(1)
      const reverted = revert(ana, first.body.id).then(response => response.status)
      revertBeforeTheExclusionEnds = await Promise.race([
        reverted.then(() => 'done'),
        db.waitForBlocked(2).then(() => 'waiting'),
      ])
      await holder.query('COMMIT')
      statuses = await Promise.all([excluded, reverted])
    } finally {
      holder.release()
    }

    expect(revertBeforeTheExclusionEnds).toBe('waiting')
    // The exclusion kept the record that the revert then closed.
    expect(statuses).toEqual([200, 204])
    expect(await db.exclusionsOf(ana)).toMatchObject([{ id: first.body.id, active: false }])
    expect(await db.identityState(again.identityId)).toBe('admin_removal')
    expect(await readKeyLinkState(db.pool, key)).toEqual(FREE)
  })

  it('a revert frees the key for an email and a code, and links nobody again', async () => {
    const ana = await db.member()
    const linked = await db.link(ana, newKey('slack', WORKSPACE))
    const telegramAccount = randomUUID()
    const telegram = await db.account(ana, { medium: 'telegram', providerUserId: telegramAccount })
    const workspace = await exclude(ana, IN_WORKSPACE).expect(201)
    const onTelegram = await exclude(ana, ON_TELEGRAM).expect(201)
    expect(await readKeyLinkState(db.pool, linked.key)).toEqual(CLOSED)
    expect(await isExcludedTelegramAccount(db.pool, telegramAccount)).toBe(true)

    await revert(ana, workspace.body.id).expect(204)

    expect(await readKeyLinkState(db.pool, linked.key)).toEqual(FREE)
    expect(await isExcludedTelegramAccount(db.pool, telegramAccount)).toBe(true)
    expect(await db.exclusionsOf(ana)).toMatchObject([
      { id: workspace.body.id, createdBy: ADMIN, revertedBy: OTHER_ADMIN, active: false },
      { id: onTelegram.body.id, revertedBy: null, active: true },
    ])

    await revert(ana, onTelegram.body.id).expect(204)
    expect(await isExcludedTelegramAccount(db.pool, telegramAccount)).toBe(false)
    expect(await db.identityState(linked.identityId)).toBe('admin_removal')
    expect(await db.activeAccounts([linked.accountId, telegram])).toEqual([])

    // The scope can be excluded again, as a new record.
    const next = await exclude(ana, IN_WORKSPACE).expect(201)
    expect(next.body.id).not.toBe(workspace.body.id)
    expect(await readKeyLinkState(db.pool, linked.key)).toMatchObject({ excluded: true })
  })

  it('excluding again after a revert returns the active record, not the reverted one', async () => {
    const ana = await db.member()
    const reverted = await exclude(ana, IN_WORKSPACE).expect(201)
    await revert(ana, reverted.body.id).expect(204)
    const active = await exclude(ana, IN_WORKSPACE).expect(201)
    expect(active.body.id).not.toBe(reverted.body.id)

    const repeated = await exclude(ana, IN_WORKSPACE).expect(200)

    expect(repeated.body).toEqual(active.body)
  })

  it('clears the preferred account of another member whose Telegram link the exclusion ends', async () => {
    const [ana, bob] = [await db.member(), await db.member()]
    const shared = randomUUID()
    await db.account(ana, { medium: 'telegram', providerUserId: shared, disabled: true })
    const ended = await db.account(bob, { medium: 'telegram', providerUserId: shared })
    await db.pool.query(
      `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
       VALUES ($1, 'telegram', $2)`,
      [bob, ended]
    )

    await exclude(ana, ON_TELEGRAM).expect(201)

    expect(await db.activeAccounts([ended])).toEqual([])
    const { rows } = await db.pool.query(
      `SELECT preferred_medium, preferred_account_id FROM user_notification_preferences
        WHERE user_id = $1`,
      [bob]
    )
    expect(rows).toEqual([{ preferred_medium: 'telegram', preferred_account_id: null }])
  })

  it('each exclusion is reverted on its own', async () => {
    const ana = await db.member()
    const bob = await db.member()
    const workspace = await exclude(ana, IN_WORKSPACE).expect(201)
    const everywhere = await exclude(ana, EVERYWHERE).expect(201)
    expect(await excludedFrom(ana)).toEqual(Object.keys(RECEIVING))
    expect(await excludedFrom(bob)).toEqual([])

    await revert(ana, everywhere.body.id).expect(204)
    expect(await excludedFrom(ana)).toEqual(['workspace'])

    await exclude(ana, EVERYWHERE).expect(201)
    await revert(ana, workspace.body.id).expect(204)
    expect(await excludedFrom(ana)).toEqual(Object.keys(RECEIVING))
  })

  it.each<{ reason: Exclude<EndReason, 'admin_removal'> }>([
    { reason: 'user_unlink' },
    { reason: 'retire' },
    { reason: 'email_revalidation' },
  ])(
    'after a revert, an older $reason of the key still blocks the email and leaves the code',
    async ({ reason }) => {
      const ana = await db.member()
      const key = newKey('slack', WORKSPACE)
      await db.identity(ana, key, { reason, at: '2025-12-02T00:00:00Z' })
      await db.link(ana, key)
      const excluded = await exclude(ana, IN_WORKSPACE).expect(201)
      expect(await readKeyLinkState(db.pool, key)).toEqual(CLOSED)

      await revert(ana, excluded.body.id).expect(204)

      expect(await readKeyLinkState(db.pool, key)).toEqual(CODE_ONLY)
    }
  )

  it('after a revert, the older removal of another member still blocks the email and leaves the code', async () => {
    const ana = await db.member()
    const bob = await db.member()
    const key = newKey('slack', WORKSPACE)
    await db.identity(bob, key, { reason: 'admin_removal', at: '2025-12-02T00:00:00Z' })
    await db.link(ana, key)
    const excluded = await exclude(ana, IN_WORKSPACE).expect(201)
    expect(await readKeyLinkState(db.pool, key)).toEqual(CLOSED)

    await revert(ana, excluded.body.id).expect(204)

    expect(await readKeyLinkState(db.pool, key)).toEqual(CODE_ONLY)
  })

  it('reverts only an active exclusion of the member in the path', async () => {
    const ana = await db.member()
    const bob = await db.member()
    const excluded = await exclude(ana, IN_WORKSPACE).expect(201)

    await revert(bob, excluded.body.id).expect(404)
    await revert(ana, randomUUID()).expect(404)
    await revert(randomUUID(), excluded.body.id).expect(404)
    await revert(ana, 'not-a-uuid').expect(400, { error: 'Invalid exclusion id format' })
    expect(await db.exclusionsOf(ana)).toMatchObject([{ active: true, revertedBy: null }])

    await revert(ana, excluded.body.id).expect(204)
    const { rows: closed } = await db.pool.query(
      `SELECT * FROM external_channel_exclusions WHERE id = $1`,
      [excluded.body.id]
    )
    await revert(ana, excluded.body.id, ADMIN).expect(404)
    const { rows: unchanged } = await db.pool.query(
      `SELECT * FROM external_channel_exclusions WHERE id = $1`,
      [excluded.body.id]
    )
    expect(closed).toMatchObject([{ reverted_by: OTHER_ADMIN, reverted_at: expect.any(Date) }])
    expect(unchanged).toEqual(closed)
  })

  it('refuses a scope that is not one of the four forms and writes nothing', async () => {
    const ana = await db.member()
    const linked = await db.link(ana, newKey('slack', WORKSPACE))
    const refused: unknown[] = [
      undefined,
      null,
      'all_channels',
      {},
      { kind: 'discord' },
      { kind: 'slack' },
      { kind: 'slack_workspace' },
      { kind: 'teams_tenant' },
      { kind: 'slack_workspace', providerScopeId: '' },
      { kind: 'teams_tenant', providerScopeId: '  ' },
      { kind: 'slack_workspace', providerScopeId: 7 },
      { kind: 'slack_workspace', providerScopeId: WORKSPACE.toLowerCase() },
      { kind: 'slack_workspace', providerScopeId: 'E0FIXTURE1' },
      { kind: 'slack_workspace', providerScopeId: TENANT },
      { kind: 'teams_tenant', providerScopeId: WORKSPACE },
      { kind: 'teams_tenant', providerScopeId: 'fixture.example.test' },
      { kind: 'telegram', providerScopeId: WORKSPACE },
      { kind: 'all_channels', providerScopeId: TENANT },
    ]
    for (const scope of refused) {
      const response = await exclude(ana, scope)
      expect({ scope, status: response.status, body: response.body }).toEqual({
        scope,
        status: 400,
        body: { error: 'invalid_exclusion_scope' },
      })
    }
    expect(await db.exclusionsOf(ana)).toEqual([])
    expect(await db.identityState(linked.identityId)).toBe('active')

    for (const scope of [IN_WORKSPACE, IN_TENANT, ON_TELEGRAM, EVERYWHERE]) {
      await exclude(ana, scope).expect(201)
    }
    expect((await db.exclusionsOf(ana)).map(exclusion => exclusion.scope)).toEqual([
      IN_WORKSPACE,
      IN_TENANT,
      ON_TELEGRAM,
      EVERYWHERE,
    ])
  })

  it('a Teams tenant is one scope whatever its letter case', async () => {
    const ana = await db.member()
    const lower = await db.link(ana, newKey('teams', TENANT))
    const upper = await db.link(ana, newKey('teams', TENANT.toUpperCase()))

    const first = await exclude(ana, {
      kind: 'teams_tenant',
      providerScopeId: ` ${TENANT.toUpperCase()} `,
    }).expect(201)
    expect(first.body.scope).toEqual(IN_TENANT)
    for (const link of [lower, upper]) {
      expect(await db.identityState(link.identityId)).toBe('admin_removal')
      expect(await readKeyLinkState(db.pool, link.key)).toEqual(CLOSED)
    }
    expect(await db.activeAccounts([lower.accountId, upper.accountId])).toEqual([])

    const second = await exclude(ana, IN_TENANT).expect(200)
    expect(second.body.id).toBe(first.body.id)
    expect(await db.exclusionsOf(ana)).toHaveLength(1)
  })

  it('answers 401 without an administrator session and writes nothing', async () => {
    const ana = await db.member()
    const linked = await db.link(ana, newKey('teams', TENANT))
    const withoutAccount = await db.identity(ana, newKey('teams', TENANT))
    const excluded = await exclude(ana, IN_WORKSPACE).expect(201)
    const mediums = `/admin/users/${ana}/workflow-approval-mediums`

    const unauthorized = { error: 'Unauthorized' }
    await list(ana, null).expect(401, unauthorized)
    await exclude(ana, IN_TENANT, null).expect(401, unauthorized)
    await revert(ana, excluded.body.id, null).expect(401, unauthorized)
    const anonymous = adminApp(null)
    await request(anonymous).delete(`${mediums}/${linked.accountId}`).expect(401, unauthorized)
    await request(anonymous)
      .delete(`${mediums}/identities/${withoutAccount}`)
      .expect(401, unauthorized)

    expect(await db.exclusionsOf(ana)).toMatchObject([{ scope: IN_WORKSPACE, active: true }])
    expect(await db.identityState(linked.identityId)).toBe('active')
    expect(await db.identityState(withoutAccount)).toBe('active')
    expect(await db.activeAccounts([linked.accountId])).toEqual([linked.accountId])

    // The same requests with a session.
    await list(ana).expect(200)
    await revert(ana, excluded.body.id).expect(204)
    await exclude(ana, IN_TENANT).expect(201)
  })

  it('lists active exclusions first, then the newest, at most 100, and says when there are more', async () => {
    const ana = await db.member()
    const bob = await db.member()
    await exclude(bob, EVERYWHERE).expect(201)
    expect((await list(ana).expect(200)).body).toEqual({ items: [], truncated: false })

    const insert = (scopeId: string, createdAt: string, revertedAt: string | null) =>
      db.pool.query(
        `INSERT INTO external_channel_exclusions
           (user_id, scope_kind, provider_scope_id, created_at, reverted_at)
         VALUES ($1, 'slack_workspace', $2, $3, $4)`,
        [ana, scopeId, createdAt, revertedAt]
      )
    await insert('T0ACTIVEOLD', '2026-01-01T00:00:00Z', null)
    await insert('T0ACTIVENEW', '2026-01-02T00:00:00Z', null)
    await insert('T0REVERTEDOLD', '2026-01-03T00:00:00Z', '2026-01-05T00:00:00Z')
    await insert('T0REVERTEDNEW', '2026-01-04T00:00:00Z', '2026-01-04T12:00:00Z')

    const listed = await list(ana).expect(200)
    expect(
      listed.body.items.map((item: { scope: { providerScopeId: string } }) => {
        return item.scope.providerScopeId
      })
    ).toEqual(['T0ACTIVENEW', 'T0ACTIVEOLD', 'T0REVERTEDNEW', 'T0REVERTEDOLD'])
    // A record the upgrade wrote has no author.
    expect(listed.body.items[3]).toEqual({
      id: expect.any(String),
      scope: { kind: 'slack_workspace', providerScopeId: 'T0REVERTEDOLD' },
      createdAt: '2026-01-03T00:00:00.000Z',
      createdBy: null,
      revertedAt: '2026-01-05T00:00:00.000Z',
      revertedBy: null,
    })

    const insertOlder = (count: number) =>
      db.pool.query(
        `INSERT INTO external_channel_exclusions(user_id, scope_kind, created_at, reverted_at)
         SELECT $1, 'telegram', '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z'
           FROM generate_series(1, $2::int)`,
        [ana, count]
      )
    await insertOlder(96)
    const full = await list(ana).expect(200)
    expect(full.body.items).toHaveLength(100)
    expect(full.body.truncated).toBe(false)

    await insertOlder(1)
    const capped = await list(ana).expect(200)
    expect(capped.body.items).toHaveLength(100)
    expect(capped.body.truncated).toBe(true)
    expect(capped.body.items.slice(0, 4)).toEqual(listed.body.items)
  })

  it('answers 404 for a member that does not exist and accepts a retired one', async () => {
    const nobody = randomUUID()
    await list(nobody).expect(404, { error: 'not_found' })
    await exclude(nobody, EVERYWHERE).expect(404, { error: 'not_found' })

    const ana = await db.member()
    const actorId = randomUUID()
    await db.pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'exclusion-fixture', 'admin', 'active')`,
      [actorId, `exclusion-actor-${actorId}`]
    )
    const before = await exclude(ana, IN_WORKSPACE).expect(201)
    const retired = await retireDesktopUser(
      { kind: 'control_admin', controlAdminId: actorId },
      ana,
      'exclusion fixture',
      `retire-${randomUUID()}`,
      `retire-request-${randomUUID()}`,
      { retainWithoutLinkHistory: true }
    )
    expect(retired.outcome).toBe('retired')

    expect((await list(ana).expect(200)).body.items).toEqual([before.body])
    await exclude(ana, EVERYWHERE).expect(201)
    await revert(ana, before.body.id).expect(204)
    expect(await db.exclusionsOf(ana)).toMatchObject([
      { scope: IN_WORKSPACE, active: false },
      { scope: EVERYWHERE, active: true },
    ])
  })
})
