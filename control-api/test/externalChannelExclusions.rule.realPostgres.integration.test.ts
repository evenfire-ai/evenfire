import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { initDb } from '../src/db.js'
import {
  type ExternalChannelExclusionScope,
  type ExternalChannelReceivingScope,
  exclusionCovers,
  isExcludedFrom,
  isExcludedTelegramAccount,
  readActiveExclusions,
  readKeyLinkState,
  storedProviderScopeId,
} from '../src/services/externalChannelExclusions.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// What an exclusion covers and which provider accounts it reaches, on real
// PostgreSQL. The rows are written directly, with chosen end times.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Medium = 'slack' | 'teams'
type EndReason = 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation'

const MEDIUMS: Medium[] = ['slack', 'teams']
const SCOPE_KIND = { slack: 'slack_workspace', teams: 'teams_tenant' } as const
const SCOPE_ID = { slack: 'T0FIXTURE1', teams: '3f0c1e52-7a4b-4c1d-9e8f-0a1b2c3d4e5f' }
const OTHER_SCOPE_ID = { slack: 'T0FIXTURE2', teams: '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a' }

const EARLIER = '2026-01-01T10:00:00.000000Z'
const JUST_BEFORE_ENDED = '2026-01-02T09:59:59.999999Z'
const ENDED = '2026-01-02T10:00:00.000000Z'
const LATER = '2026-01-03T10:00:00.000000Z'

const FREE = { excluded: false, emailLinkBlocked: false }
const CODE_ONLY = { excluded: false, emailLinkBlocked: true }
const CLOSED = { excluded: true, emailLinkBlocked: true }

type Scope = ExternalChannelExclusionScope
const ALL: Scope = { kind: 'all_channels' }
const TELEGRAM: Scope = { kind: 'telegram' }
const own = (medium: Medium): Scope => ({
  kind: SCOPE_KIND[medium],
  providerScopeId: SCOPE_ID[medium],
})
const elsewhere = (medium: Medium): Scope => ({
  kind: SCOPE_KIND[medium],
  providerScopeId: OTHER_SCOPE_ID[medium],
})

describe('what an exclusion scope covers', () => {
  const receiving: Record<string, ExternalChannelReceivingScope> = {
    slack: { medium: 'slack', providerScopeId: SCOPE_ID.slack },
    otherSlack: { medium: 'slack', providerScopeId: OTHER_SCOPE_ID.slack },
    unknownSlack: { medium: 'slack', providerScopeId: null },
    teams: { medium: 'teams', providerScopeId: SCOPE_ID.teams },
    upperCaseTeams: { medium: 'teams', providerScopeId: ` ${SCOPE_ID.teams.toUpperCase()} ` },
    otherTeams: { medium: 'teams', providerScopeId: OTHER_SCOPE_ID.teams },
    telegram: { medium: 'telegram', providerScopeId: null },
  }

  it.each<{ scope: Scope; covered: string[] }>([
    { scope: ALL, covered: Object.keys(receiving) },
    { scope: own('slack'), covered: ['slack'] },
    { scope: own('teams'), covered: ['teams', 'upperCaseTeams'] },
    {
      scope: { kind: 'teams_tenant', providerScopeId: SCOPE_ID.teams.toUpperCase() },
      covered: ['teams', 'upperCaseTeams'],
    },
    // A Slack id is compared as it is, and never with a Teams tenant.
    {
      scope: { kind: 'slack_workspace', providerScopeId: SCOPE_ID.slack.toLowerCase() },
      covered: [],
    },
    { scope: { kind: 'slack_workspace', providerScopeId: SCOPE_ID.teams }, covered: [] },
    { scope: TELEGRAM, covered: ['telegram'] },
  ])('$scope covers $covered', ({ scope, covered }) => {
    expect(Object.keys(receiving).filter(name => exclusionCovers(scope, receiving[name]!))).toEqual(
      covered
    )
  })

  it('one covering exclusion is enough, and none excludes nobody', () => {
    const exclusions = [elsewhere('slack'), own('teams')].map(scope => ({
      id: randomUUID(),
      scope,
    }))
    expect(isExcludedFrom(exclusions, receiving.teams!)).toBe(true)
    expect(isExcludedFrom(exclusions, receiving.slack!)).toBe(false)
    expect(isExcludedFrom([], receiving.teams!)).toBe(false)
  })

  it('stores an id without surrounding spaces, and a Teams tenant in lower case', () => {
    expect(storedProviderScopeId('slack_workspace', ' T0FIXTURE1\n')).toBe('T0FIXTURE1')
    expect(storedProviderScopeId('teams_tenant', ` ${SCOPE_ID.teams.toUpperCase()} `)).toBe(
      SCOPE_ID.teams
    )
  })
})

describeRealPostgres('excluded keys and Telegram accounts (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecerule_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    pool = new Pool({ connectionString: url.toString() })
    await initDb({ connect: () => pool.connect() })
  }, 120_000)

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

  async function member(): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'exclusion fixture')`, [
      id,
      `${id}@example.test`,
    ])
    return id
  }

  function newKey(medium: Medium, providerScopeId: string = SCOPE_ID[medium]) {
    return { medium, providerScopeId, providerAccountId: `account-${randomUUID()}` }
  }
  type Key = ReturnType<typeof newKey>

  async function activeIdentity(key: Key, userId: string): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, $2, $3, $4, 'code')`,
      [userId, key.medium, key.providerScopeId, key.providerAccountId]
    )
  }

  async function endedIdentity(
    key: Key,
    userId: string,
    reason: EndReason,
    endedAt: string = ENDED
  ): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin,
          created_at, disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, 'email', '2025-12-01T00:00:00Z', $5, $6)`,
      [userId, key.medium, key.providerScopeId, key.providerAccountId, endedAt, reason]
    )
  }

  async function exclude(
    userId: string,
    scope: Scope,
    revertedAt: string | null = null,
    db: Pool | PoolClient = pool
  ): Promise<string> {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO external_channel_exclusions
         (user_id, scope_kind, provider_scope_id, created_by, reverted_at)
       VALUES ($1, $2, $3, 'fixture-admin', $4)
       RETURNING id`,
      [userId, scope.kind, 'providerScopeId' in scope ? scope.providerScopeId : null, revertedAt]
    )
    return inserted.rows[0]!.id
  }

  async function revert(exclusionId: string, revertedAt: string): Promise<void> {
    const reverted = await pool.query(
      'UPDATE external_channel_exclusions SET reverted_at = $2 WHERE id = $1',
      [exclusionId, revertedAt]
    )
    expect(reverted.rowCount).toBe(1)
  }

  async function accountRow(
    userId: string,
    providerUserId: string,
    state: 'active' | 'disabled',
    medium = 'telegram'
  ): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_channel_id, communication_channel_ref,
          verified_at, disabled_at)
       VALUES ($1, $2, $3, $4, 'channels/fixture', now(), $5)`,
      [
        userId,
        medium,
        providerUserId,
        `conversation-${randomUUID()}`,
        state === 'active' ? null : ENDED,
      ]
    )
  }

  it('reads the active exclusions of one member', async () => {
    const [ana, bea] = [await member(), await member()]
    const stored = []
    for (const scope of [ALL, own('slack'), elsewhere('slack'), own('teams'), TELEGRAM]) {
      stored.push({ id: await exclude(ana, scope), scope })
    }
    await exclude(ana, elsewhere('teams'), LATER)
    const other = await exclude(bea, TELEGRAM)

    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
    expect((await readActiveExclusions(pool, ana)).sort(byId)).toEqual(stored.sort(byId))
    expect(await readActiveExclusions(pool, bea)).toEqual([{ id: other, scope: TELEGRAM }])
    expect(await readActiveExclusions(pool, await member())).toEqual([])
  })

  describe.each(MEDIUMS)('a %s key', medium => {
    it('with no identity is free', async () => {
      expect(await readKeyLinkState(pool, newKey(medium))).toEqual(FREE)
    })

    it('with an active identity is free, whatever ended before', async () => {
      const [ana, bea] = [await member(), await member()]
      const key = newKey(medium)
      await endedIdentity(key, ana, 'admin_removal')
      await exclude(ana, ALL)
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)

      await activeIdentity(key, bea)
      expect(await readKeyLinkState(pool, key)).toEqual(FREE)
    })

    it.each<EndReason>(['user_unlink', 'retire', 'email_revalidation', 'admin_removal'])(
      'is excluded after %s when an active exclusion of its last holder covers it',
      async reason => {
        // A removal alone excludes the key too; the other reasons need the exclusion.
        const without = newKey(medium)
        await endedIdentity(without, await member(), reason)
        expect(await readKeyLinkState(pool, without)).toEqual(
          reason === 'admin_removal' ? CLOSED : CODE_ONLY
        )

        for (const scope of [ALL, own(medium)]) {
          const ana = await member()
          const key = newKey(medium)
          await endedIdentity(key, ana, reason)
          await exclude(ana, scope)
          expect(await readKeyLinkState(pool, key), scope.kind).toEqual(CLOSED)
        }
      }
    )

    it('is not excluded by an exclusion that does not cover it', async () => {
      const ana = await member()
      const key = newKey(medium)
      await endedIdentity(key, ana, 'user_unlink')
      await exclude(ana, TELEGRAM)
      await exclude(ana, elsewhere(medium))
      await exclude(ana, own(medium === 'slack' ? 'teams' : 'slack'))
      await exclude(ana, own(medium), LATER)
      expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)

      await exclude(ana, own(medium))
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)
    })

    it('is covered in the database by the scopes the predicate names', async () => {
      const receiving = { medium, providerScopeId: SCOPE_ID[medium] }
      const covering = []
      for (const scope of [ALL, TELEGRAM, ...MEDIUMS.flatMap(m => [own(m), elsewhere(m)])]) {
        const ana = await member()
        const key = newKey(medium)
        await endedIdentity(key, ana, 'user_unlink')
        await exclude(ana, scope)
        const { excluded } = await readKeyLinkState(pool, key)
        expect(excluded, JSON.stringify(scope)).toBe(exclusionCovers(scope, receiving))
        if (excluded) covering.push(scope)
      }
      expect(covering).toEqual([ALL, own(medium)])
    })

    it('belongs to the holder whose identity ended last', async () => {
      const [ana, bea] = [await member(), await member()]
      const key = newKey(medium)
      await exclude(ana, own(medium))
      await endedIdentity(key, ana, 'user_unlink', EARLIER)
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)

      await endedIdentity(key, bea, 'user_unlink', ENDED)
      expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)

      await exclude(bea, own(medium))
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)
    })

    it('belongs to each holder whose identity ended at that same time', async () => {
      const [ana, bea, cal] = [await member(), await member(), await member()]
      const key = newKey(medium)
      for (const user of [ana, bea, cal]) await endedIdentity(key, user, 'user_unlink')
      expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)
      await exclude(bea, own(medium))
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)

      const removed = newKey(medium)
      await endedIdentity(removed, ana, 'user_unlink')
      await endedIdentity(removed, cal, 'admin_removal')
      expect(await readKeyLinkState(pool, removed)).toEqual(CLOSED)
    })

    it('stays closed by a removal until a covering exclusion is reverted at or after it', async () => {
      const cases: Array<{ scope: Scope; revertedAt: string; expected: typeof FREE }> = [
        { scope: own(medium), revertedAt: LATER, expected: FREE },
        { scope: own(medium), revertedAt: ENDED, expected: FREE },
        { scope: own(medium), revertedAt: JUST_BEFORE_ENDED, expected: CLOSED },
        { scope: ALL, revertedAt: LATER, expected: FREE },
        { scope: elsewhere(medium), revertedAt: LATER, expected: CLOSED },
        { scope: TELEGRAM, revertedAt: LATER, expected: CLOSED },
      ]
      for (const { scope, revertedAt, expected } of cases) {
        const ana = await member()
        const key = newKey(medium)
        await endedIdentity(key, ana, 'admin_removal')
        await exclude(ana, scope, revertedAt)
        expect(await readKeyLinkState(pool, key), `${scope.kind} ${revertedAt}`).toEqual(expected)
      }
    })

    it('stays excluded by the exclusion that is left after another one is reverted', async () => {
      const ana = await member()
      const key = newKey(medium)
      await endedIdentity(key, ana, 'admin_removal')
      await exclude(ana, own(medium), LATER)
      expect(await readKeyLinkState(pool, key)).toEqual(FREE)

      await exclude(ana, ALL)
      expect((await readKeyLinkState(pool, key)).excluded).toBe(true)
    })

    it('is not reopened by the revert of another member', async () => {
      const [ana, bea] = [await member(), await member()]
      const key = newKey(medium)
      await endedIdentity(key, ana, 'admin_removal')
      await exclude(bea, own(medium), LATER)
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)
    })

    it('blocks the email, not the code, for a removal that is not its last end', async () => {
      const [ana, bea] = [await member(), await member()]
      const key = newKey(medium)
      await endedIdentity(key, ana, 'admin_removal', EARLIER)
      expect(await readKeyLinkState(pool, key)).toEqual(CLOSED)

      // The later holder was removed too, and their exclusion was reverted.
      await endedIdentity(key, bea, 'admin_removal', ENDED)
      await exclude(bea, own(medium), LATER)
      expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)
    })

    it.each<EndReason>(['user_unlink', 'retire', 'email_revalidation'])(
      'keeps the email blocked by an older %s after the removal is reverted',
      async reason => {
        const ana = await member()
        const key = newKey(medium)
        await endedIdentity(key, ana, 'admin_removal')
        await exclude(ana, own(medium), LATER)
        expect(await readKeyLinkState(pool, key)).toEqual(FREE)

        await endedIdentity(key, ana, reason, EARLIER)
        expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)
      }
    )

    it('of a removed member who no longer exists blocks the email and allows the code', async () => {
      const ana = await member()
      const key = newKey(medium)
      await endedIdentity(key, ana, 'admin_removal')
      await exclude(ana, own(medium))
      await exclude(ana, ALL, LATER)
      expect((await readKeyLinkState(pool, key)).excluded).toBe(true)

      await pool.query('DELETE FROM users WHERE id = $1', [ana])
      const left = await pool.query(
        'SELECT 1 FROM external_channel_exclusions WHERE user_id = $1',
        [ana]
      )
      expect(left.rowCount).toBe(0)
      expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)
    })

    it('is read inside a transaction with what that transaction wrote', async () => {
      const ana = await member()
      const key = newKey(medium)
      await endedIdentity(key, ana, 'user_unlink')
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const id = await exclude(ana, own(medium), null, client)
        expect(await readKeyLinkState(client, key)).toEqual(CLOSED)
        expect(await readActiveExclusions(client, ana)).toEqual([{ id, scope: own(medium) }])
        expect(await readKeyLinkState(pool, key)).toEqual(CODE_ONLY)
        expect(await readActiveExclusions(pool, ana)).toEqual([])
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    })
  })

  it('compares a Teams tenant without its letter case, and a Slack workspace with it', async () => {
    const ana = await member()
    const upperCase = newKey('teams', SCOPE_ID.teams.toUpperCase())
    await endedIdentity(upperCase, ana, 'user_unlink')
    expect(await readKeyLinkState(pool, upperCase)).toEqual(CODE_ONLY)
    await exclude(ana, own('teams'))
    expect(await readKeyLinkState(pool, upperCase)).toEqual(CLOSED)

    const removed = newKey('teams', SCOPE_ID.teams.toUpperCase())
    const cal = await member()
    await endedIdentity(removed, cal, 'admin_removal')
    const exclusion = await exclude(cal, own('teams'))
    expect(await readKeyLinkState(pool, removed)).toEqual(CLOSED)
    await revert(exclusion, LATER)
    expect(await readKeyLinkState(pool, removed)).toEqual(FREE)

    const bea = await member()
    const lowerCase = newKey('slack', SCOPE_ID.slack.toLowerCase())
    await endedIdentity(lowerCase, bea, 'user_unlink')
    await exclude(bea, own('slack'))
    expect(await readKeyLinkState(pool, lowerCase)).toEqual(CODE_ONLY)
  })

  describe('a Telegram account', () => {
    it.each(['active', 'disabled'] as const)(
      'with an %s row of an excluded member is excluded, also for its other holder',
      async state => {
        for (const scope of [TELEGRAM, ALL]) {
          const [ana, bea] = [await member(), await member()]
          const account = `telegram-${randomUUID()}`
          await accountRow(bea, account, 'active')
          await accountRow(ana, account, state)
          expect(await isExcludedTelegramAccount(pool, account)).toBe(false)

          const exclusion = await exclude(ana, scope)
          expect(await isExcludedTelegramAccount(pool, account), scope.kind).toBe(true)

          await revert(exclusion, LATER)
          expect(await isExcludedTelegramAccount(pool, account)).toBe(false)
        }
      }
    )

    it('is not excluded by another scope, another account or another medium', async () => {
      const ana = await member()
      const account = `telegram-${randomUUID()}`
      await accountRow(ana, account, 'active')
      await exclude(ana, own('slack'))
      await exclude(ana, own('teams'))
      expect(await isExcludedTelegramAccount(pool, account)).toBe(false)

      await exclude(ana, TELEGRAM)
      expect(await isExcludedTelegramAccount(pool, account)).toBe(true)
      expect(await isExcludedTelegramAccount(pool, `telegram-${randomUUID()}`)).toBe(false)

      const slackAccount = `slack-${randomUUID()}`
      await accountRow(ana, slackAccount, 'active', 'slack')
      expect(await isExcludedTelegramAccount(pool, slackAccount)).toBe(false)
    })
  })
})
