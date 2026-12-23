import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import type { DbClient } from '../src/db.js'
import { excludeMember } from '../src/services/externalChannelExclusionService.js'
import {
  isExcludedTelegramAccount,
  readKeyLinkState,
} from '../src/services/externalChannelExclusions.js'
import { lockExternalChannelIdentityKey } from '../src/services/externalChannelIdentityKeyLock.js'
import {
  ADMIN,
  type ExclusionFixtures,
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

// What the two remove buttons of the administrator end, and whom they exclude,
// on real PostgreSQL.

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

const CLOSED = { excluded: true, emailLinkBlocked: true }
const FREE = { excluded: false, emailLinkBlocked: false }

describeRealPostgres('administrator removals exclude the member (real PostgreSQL)', () => {
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let db: ExclusionFixtures

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'ecerem')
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

  const removeAccount = (userId: string, accountId: string) =>
    request(adminApp()).delete(`/admin/users/${userId}/workflow-approval-mediums/${accountId}`)
  const removeIdentity = (userId: string, identityId: string) =>
    request(adminApp()).delete(
      `/admin/users/${userId}/workflow-approval-mediums/identities/${identityId}`
    )

  async function preferredAccount(userId: string): Promise<string | null> {
    const { rows } = await db.pool.query<{ id: string | null }>(
      `SELECT preferred_account_id AS id FROM user_notification_preferences WHERE user_id = $1`,
      [userId]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }

  it.each([
    {
      medium: 'slack' as const,
      scopeId: WORKSPACE,
      otherScopeId: OTHER_WORKSPACE,
      scope: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
    },
    {
      // The channel spells the tenant in upper case; the exclusion stores it in lower case.
      medium: 'teams' as const,
      scopeId: TENANT.toUpperCase(),
      otherScopeId: randomUUID(),
      scope: { kind: 'teams_tenant', providerScopeId: TENANT },
    },
  ])(
    'removing a $medium account ends every link of the member in its workspace or tenant and excludes the member there',
    async ({ medium, scopeId, otherScopeId, scope }) => {
      const ana = await db.member()
      const bob = await db.member()
      const removed = await db.link(ana, newKey(medium, scopeId))
      const second = await db.link(ana, newKey(medium, scopeId))
      const withoutIdentity = await db.accountOf(ana, newKey(medium, scopeId))
      const elsewhere = await db.link(ana, newKey(medium, otherScopeId))
      const bobs = await db.link(bob, newKey(medium, scopeId))
      await db.pool.query(
        `INSERT INTO user_notification_preferences(user_id, preferred_medium, preferred_account_id)
         VALUES ($1, 'slack', $2), ($3, 'slack', $4)`,
        [ana, second.accountId, bob, bobs.accountId]
      )
      const all = [removed, second, elsewhere, bobs].map(link => link.accountId)
      expect(await db.activeAccounts([...all, withoutIdentity])).toHaveLength(5)

      await removeAccount(ana, removed.accountId).expect(204)

      expect(await db.exclusionsOf(ana)).toEqual([
        { id: expect.any(String), scope, createdBy: ADMIN, revertedBy: null, active: true },
      ])
      expect(await db.identityState(removed.identityId)).toBe('admin_removal')
      expect(await db.identityState(second.identityId)).toBe('admin_removal')
      expect(await db.activeAccounts([...all, withoutIdentity])).toEqual([
        elsewhere.accountId,
        bobs.accountId,
      ])
      expect(await readKeyLinkState(db.pool, removed.key)).toEqual(CLOSED)
      expect(await readKeyLinkState(db.pool, second.key)).toEqual(CLOSED)
      expect(await preferredAccount(ana)).toBeNull()

      // The other workspace of the member and the other member of this one keep their links.
      expect(await db.identityState(elsewhere.identityId)).toBe('active')
      expect(await db.identityState(bobs.identityId)).toBe('active')
      expect(await db.exclusionsOf(bob)).toEqual([])
      expect(await preferredAccount(bob)).toBe(bobs.accountId)
    }
  )

  it('removing an identity that has no account row does the same', async () => {
    const ana = await db.member()
    const removed = newKey('slack', WORKSPACE)
    const identityId = await db.identity(ana, removed)
    const second = await db.link(ana, newKey('slack', WORKSPACE))
    const teams = await db.link(ana, newKey('teams', TENANT))

    await removeIdentity(ana, identityId).expect(204)

    expect(await db.exclusionsOf(ana)).toMatchObject([
      {
        scope: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
        createdBy: ADMIN,
        active: true,
      },
    ])
    expect(await db.identityState(identityId)).toBe('admin_removal')
    expect(await db.identityState(second.identityId)).toBe('admin_removal')
    expect(await db.activeAccounts([second.accountId, teams.accountId])).toEqual([teams.accountId])
    expect(await db.identityState(teams.identityId)).toBe('active')
    expect(await readKeyLinkState(db.pool, removed)).toEqual(CLOSED)
  })

  it('removing a Telegram account ends every Telegram row of the member and excludes from Telegram only', async () => {
    const ana = await db.member()
    const [firstAccount, secondAccount] = [randomUUID(), randomUUID()]
    const first = await db.account(ana, { medium: 'telegram', providerUserId: firstAccount })
    const second = await db.account(ana, { medium: 'telegram', providerUserId: secondAccount })
    const slack = await db.link(ana, newKey('slack', WORKSPACE))
    expect(await isExcludedTelegramAccount(db.pool, secondAccount)).toBe(false)

    await removeAccount(ana, first).expect(204)

    expect(await db.exclusionsOf(ana)).toMatchObject([
      { scope: { kind: 'telegram' }, createdBy: ADMIN, active: true },
    ])
    expect(await db.activeAccounts([first, second, slack.accountId])).toEqual([slack.accountId])
    expect(await db.identityState(slack.identityId)).toBe('active')
    expect(await isExcludedTelegramAccount(db.pool, firstAccount)).toBe(true)
    expect(await isExcludedTelegramAccount(db.pool, secondAccount)).toBe(true)
  })

  it('excluding from Telegram ends the rows other members hold of an account the member ever linked, and excludes only the member', async () => {
    const ana = await db.member()
    const bob = await db.member()
    const [shared, unlinkedBefore, bobsOwn] = [randomUUID(), randomUUID(), randomUUID()]
    const row = (providerUserId: string, disabled = false) => ({
      medium: 'telegram',
      providerUserId,
      disabled,
    })
    const anaShared = await db.account(ana, row(shared))
    await db.account(ana, row(unlinkedBefore, true))
    const bobShared = await db.account(bob, row(shared))
    const bobOnAnasFormer = await db.account(bob, row(unlinkedBefore))
    const bobOwn = await db.account(bob, row(bobsOwn))
    const rows = [anaShared, bobShared, bobOnAnasFormer, bobOwn]
    expect(await db.activeAccounts(rows)).toEqual(rows)

    await removeAccount(ana, anaShared).expect(204)

    expect(await db.activeAccounts(rows)).toEqual([bobOwn])
    expect(await db.exclusionsOf(bob)).toEqual([])
    expect(await isExcludedTelegramAccount(db.pool, shared)).toBe(true)
    expect(await isExcludedTelegramAccount(db.pool, unlinkedBefore)).toBe(true)
    expect(await isExcludedTelegramAccount(db.pool, bobsOwn)).toBe(false)
  })

  it('a link that ended while the removal waited answers 404, excludes nobody and ends nothing else', async () => {
    const ana = await db.member()
    const stale = await db.link(ana, newKey('slack', WORKSPACE))
    const staleIdentity = await db.identity(ana, newKey('slack', WORKSPACE))
    const other = await db.link(ana, newKey('slack', WORKSPACE))

    for (const { table, id, remove } of [
      {
        table: 'workflow_approval_medium_accounts',
        id: stale.accountId,
        remove: () => removeAccount(ana, stale.accountId),
      },
      {
        table: 'external_channel_identities',
        id: staleIdentity,
        remove: () => removeIdentity(ana, staleIdentity),
      },
    ]) {
      const writer = await db.begin()
      try {
        await writer.query(
          table === 'external_channel_identities'
            ? `UPDATE ${table} SET disabled_at = now(), disabled_reason = 'user_unlink' WHERE id = $1`
            : `UPDATE ${table} SET disabled_at = now() WHERE id = $1`,
          [id]
        )
        const answer = remove().then(response => response.status)
        await db.waitForBlocked(1)
        await writer.query('COMMIT')
        expect(await answer).toBe(404)
      } finally {
        writer.release()
      }
    }
    expect(await db.exclusionsOf(ana)).toEqual([])
    expect(await db.identityState(other.identityId)).toBe('active')
    expect(await db.activeAccounts([other.accountId])).toEqual([other.accountId])

    // The same button on a link that is still active removes and excludes.
    await removeAccount(ana, other.accountId).expect(204)
    expect(await db.exclusionsOf(ana)).toHaveLength(1)
    // Pressed again, it finds no active link and writes nothing.
    await removeAccount(ana, other.accountId).expect(404)
    expect(await db.exclusionsOf(ana)).toHaveLength(1)
  })

  it('an identity that has an active account row answers 409 and excludes nobody', async () => {
    const ana = await db.member()
    const linked = await db.link(ana, newKey('teams', TENANT))

    await removeIdentity(ana, linked.identityId).expect(409, { error: 'identity_has_account' })

    expect(await db.exclusionsOf(ana)).toEqual([])
    expect(await db.identityState(linked.identityId)).toBe('active')
    expect(await db.activeAccounts([linked.accountId])).toEqual([linked.accountId])

    // The account row is the way to remove it.
    await removeAccount(ana, linked.accountId).expect(204)
    expect(await db.identityState(linked.identityId)).toBe('admin_removal')
    expect(await db.exclusionsOf(ana)).toHaveLength(1)
  })

  it.each([
    { name: 'a Slack row without a workspace', row: { medium: 'slack' } },
    {
      name: 'a Teams row without a directory id',
      row: { medium: 'teams', workspaceId: TENANT },
    },
    { name: 'a Discord row', row: { medium: 'discord' } },
  ])('removing $name disables that row and excludes nobody', async ({ row }) => {
    const ana = await db.member()
    const removed = await db.account(ana, { ...row, providerUserId: randomUUID() })
    const sibling = await db.account(ana, { ...row, providerUserId: randomUUID() })
    const linked = await db.link(ana, newKey('teams', TENANT))

    await removeAccount(ana, removed).expect(204)

    expect(await db.activeAccounts([removed, sibling, linked.accountId])).toEqual([
      sibling,
      linked.accountId,
    ])
    expect(await db.identityState(linked.identityId)).toBe('active')
    expect(await db.exclusionsOf(ana)).toEqual([])
  })

  it('an exclusion from all channels ends Slack, Teams and Telegram and leaves other media alone', async () => {
    const ana = await db.member()
    const slack = await db.link(ana, newKey('slack', WORKSPACE))
    const teams = await db.link(ana, newKey('teams', TENANT))
    const telegram = await db.account(ana, { medium: 'telegram', providerUserId: randomUUID() })
    const slackWithoutWorkspace = await db.account(ana, {
      medium: 'slack',
      providerUserId: randomUUID(),
    })
    const discord = await db.account(ana, { medium: 'discord', providerUserId: randomUUID() })

    expect(
      await excludeMember({ userId: ana, scope: { kind: 'all_channels' }, createdBy: ADMIN })
    ).toMatchObject({ kind: 'excluded', created: true })

    expect(
      await db.activeAccounts([
        slack.accountId,
        teams.accountId,
        telegram,
        slackWithoutWorkspace,
        discord,
      ])
    ).toEqual([discord])
    expect(await db.identityState(slack.identityId)).toBe('admin_removal')
    expect(await db.identityState(teams.identityId)).toBe('admin_removal')
  })

  it('a link that is being written when the exclusion starts is ended by it', async () => {
    const ana = await db.member()
    const key = newKey('slack', WORKSPACE)
    expect(await readKeyLinkState(db.pool, key)).toEqual(FREE)
    // A link holds the member's row `FOR SHARE` until it commits.
    const linker = await db.begin()
    let excluded: ReturnType<typeof excludeMember>
    try {
      await linker.query(`SELECT 1 FROM users WHERE id = $1 FOR SHARE`, [ana])
      excluded = excludeMember({
        userId: ana,
        scope: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
        createdBy: ADMIN,
      })
      await db.waitForBlocked(1)
      await linker.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, $3, 'code')`,
        [ana, key.providerScopeId, key.providerAccountId]
      )
      await linker.query('COMMIT')
    } finally {
      linker.release()
    }

    expect(await excluded).toMatchObject({ kind: 'excluded', created: true })
    const { rows } = await db.pool.query(
      `SELECT disabled_reason FROM external_channel_identities WHERE user_id = $1`,
      [ana]
    )
    expect(rows).toEqual([{ disabled_reason: 'admin_removal' }])
    expect(await readKeyLinkState(db.pool, key)).toEqual(CLOSED)
  })

  it('an exclusion that waited keeps the link another member made of the same account meanwhile', async () => {
    const ana = await db.member()
    const bob = await db.member()
    const passedOn = newKey('slack', WORKSPACE)
    const anaPassedOn = await db.link(ana, passedOn)
    const anaKept = await db.link(ana, newKey('slack', WORKSPACE))
    const writer = await db.begin()
    let excluded: ReturnType<typeof excludeMember>
    let bobLink: string
    try {
      // The exclusion has read both links of Ana when it waits for this key.
      await lockExternalChannelIdentityKey(writer, 'slack', passedOn)
      excluded = excludeMember({
        userId: ana,
        scope: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
        createdBy: ADMIN,
      })
      await db.waitForBlocked(1)
      await writer.query(
        `UPDATE external_channel_identities
            SET disabled_at = clock_timestamp(), disabled_reason = 'user_unlink'
          WHERE id = $1`,
        [anaPassedOn.identityId]
      )
      const { rows } = await writer.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin)
         VALUES ($1, 'slack', $2, $3, 'code')
         RETURNING id`,
        [bob, passedOn.providerScopeId, passedOn.providerAccountId]
      )
      bobLink = rows[0].id
      await writer.query('COMMIT')
    } finally {
      writer.release()
    }

    expect(await excluded).toMatchObject({ kind: 'excluded', created: true })
    expect(await db.identityState(anaKept.identityId)).toBe('admin_removal')
    expect(await db.identityState(anaPassedOn.identityId)).toBe('user_unlink')
    expect(await db.identityState(bobLink)).toBe('active')
  })
})
