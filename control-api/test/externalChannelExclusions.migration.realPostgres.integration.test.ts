import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { CONTROL_API_MIGRATIONS, initDb } from '../src/db.js'
import { EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION } from '../src/migrations/externalChannelExclusions.js'
import { rootLogger } from '../src/observability/logger.js'
import { readKeyLinkState } from '../src/services/externalChannelExclusions.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Migration 0172 on real PostgreSQL, through initDb's own runner: the table and
// its rules, and the exclusions it records for the removals of earlier releases.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Medium = 'slack' | 'teams'
type EndReason = 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation'
type Key = { medium: Medium; providerScopeId: string; providerAccountId: string }
type ExclusionRow = { user_id: string; scope_kind: string; provider_scope_id: string | null }

const MEDIUMS: Medium[] = ['slack', 'teams']
const SCOPE_KIND = { slack: 'slack_workspace', teams: 'teams_tenant' } as const
// The Teams tenant keeps the letter case of the channel in identities and accounts.
const SCOPE_ID = { slack: 'T0FIXTURE1', teams: '3F0C1E52-7A4B-4C1D-9E8F-0A1B2C3D4E5F' }
const STORED_SCOPE_ID = { slack: 'T0FIXTURE1', teams: '3f0c1e52-7a4b-4c1d-9e8f-0a1b2c3d4e5f' }
const OTHER_SCOPE_ID = { slack: 'T0FIXTURE2', teams: '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a' }

const EARLIER = '2026-01-01T10:00:00Z'
const ENDED = '2026-01-02T10:00:00Z'

const CLOSED = { excluded: true, emailLinkBlocked: true }
const CODE_ONLY = { excluded: false, emailLinkBlocked: true }
const FREE = { excluded: false, emailLinkBlocked: false }

const migration0172 = () => {
  const migration = CONTROL_API_MIGRATIONS.find(
    candidate => candidate.version === EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION
  )
  if (!migration) throw new Error('0172 is not registered')
  return migration
}

describeRealPostgres('migration 0172 External channel exclusions (real PostgreSQL)', () => {
  let adminPool: Pool
  const pools: Pool[] = []
  const databases: string[] = []

  beforeAll(() => {
    adminPool = new Pool({ connectionString: adminUrl })
  })

  afterAll(async () => {
    try {
      for (const pool of pools) await endPoolAndWaitForClients(pool)
      for (const database of databases) {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [database]
        )
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  async function createDatabase(prefix: string): Promise<Pool> {
    const database = `${prefix}_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    databases.push(database)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    const pool = new Pool({ connectionString: url.toString() })
    pools.push(pool)
    return pool
  }

  async function forgetReceipt(pool: Pool): Promise<void> {
    const deleted = await pool.query('DELETE FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION,
    ])
    expect(deleted.rowCount).toBe(1)
  }

  // A database as the previous release leaves it: initDb runs every migration
  // with 0172's body replaced by nothing, then its receipt is removed so the
  // next initDb applies the real body.
  async function databaseBefore0172(prefix: string): Promise<Pool> {
    const pool = await createDatabase(prefix)
    const migration = migration0172()
    const realApply = migration.apply
    migration.apply = async () => {}
    try {
      await initDb({ connect: () => pool.connect() })
    } finally {
      migration.apply = realApply
    }
    await forgetReceipt(pool)
    const table = await pool.query<{ present: boolean }>(
      `SELECT to_regclass('public.external_channel_exclusions') IS NOT NULL AS present`
    )
    expect(table.rows).toEqual([{ present: false }])
    return pool
  }

  /** Runs initDb and returns the fields of every line 0172 logs. */
  async function runInitDbReading0172Log(pool: Pool): Promise<Array<Record<string, unknown>>> {
    const info = vi.fn()
    const childSpy = vi
      .spyOn(rootLogger, 'child')
      .mockReturnValue({ info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never)
    try {
      await initDb({ connect: () => pool.connect() })
    } finally {
      childSpy.mockRestore()
    }
    return info.mock.calls
      .map(([fields]) => fields as Record<string, unknown>)
      .filter(fields => fields.migration === EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION)
  }

  async function member(pool: Pool): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'exclusion fixture')`, [
      id,
      `${id}@example.test`,
    ])
    return id
  }

  function newKey(medium: Medium, providerScopeId: string = SCOPE_ID[medium]): Key {
    return { medium, providerScopeId, providerAccountId: `account-${randomUUID()}` }
  }

  async function identity(
    pool: Pool,
    key: Key,
    userId: string,
    end: { reason: EndReason; at?: string } | null
  ): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin,
          created_at, disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, 'code', '2025-12-01T00:00:00Z', $5, $6)`,
      [
        userId,
        key.medium,
        key.providerScopeId,
        key.providerAccountId,
        end ? (end.at ?? ENDED) : null,
        end?.reason ?? null,
      ]
    )
  }

  async function account(
    pool: Pool,
    userId: string,
    medium: Medium | 'telegram',
    workspaceId: string | null,
    disabledAt: string | null
  ): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, disabled_at)
       VALUES ($1, $2, $3, $4, $5, 'channels/fixture', now(), $6)`,
      [
        userId,
        medium,
        `account-${randomUUID()}`,
        workspaceId,
        `conversation-${randomUUID()}`,
        disabledAt,
      ]
    )
  }

  const removal = (at?: string) => ({ reason: 'admin_removal' as const, at })

  it('excludes each removed member from the workspace or tenant they are no longer linked in', async () => {
    const pool = await databaseBefore0172('mig0172_backfill')
    const expected: ExclusionRow[] = []
    const states: Array<{ name: string; key: Key; state: typeof FREE }> = []
    const excluded = (userId: string, medium: Medium, scope = STORED_SCOPE_ID[medium]) => {
      expected.push({ user_id: userId, scope_kind: SCOPE_KIND[medium], provider_scope_id: scope })
    }

    for (const medium of MEDIUMS) {
      const add = (name: string, key: Key, state: typeof FREE) => {
        states.push({ name: `${medium}: ${name}`, key, state })
      }

      const removed = await member(pool)
      const removedKey = newKey(medium)
      await identity(pool, removedKey, removed, { reason: 'user_unlink', at: EARLIER })
      await identity(pool, removedKey, removed, removal())
      excluded(removed, medium)
      add('removed', removedKey, CLOSED)

      // Two keys of one workspace, or of one tenant in two letter cases, are one scope.
      const removedTwice = await member(pool)
      const twiceKeys = [newKey(medium), newKey(medium, STORED_SCOPE_ID[medium])]
      for (const key of twiceKeys) {
        await identity(pool, key, removedTwice, removal())
        add('two removed accounts', key, CLOSED)
      }
      excluded(removedTwice, medium)

      const linkedElsewhere = await member(pool)
      const elsewhereKey = newKey(medium)
      await identity(pool, elsewhereKey, linkedElsewhere, removal())
      await identity(pool, newKey(medium, OTHER_SCOPE_ID[medium]), linkedElsewhere, null)
      await account(pool, linkedElsewhere, medium, OTHER_SCOPE_ID[medium], null)
      await account(pool, linkedElsewhere, medium, SCOPE_ID[medium], ENDED)
      excluded(linkedElsewhere, medium)
      add('active only in another workspace', elsewhereKey, CLOSED)

      const [first, second] = [await member(pool), await member(pool)]
      const sharedKey = newKey(medium)
      await identity(pool, sharedKey, first, removal())
      await identity(pool, sharedKey, second, removal())
      excluded(first, medium)
      excluded(second, medium)
      add('two members removed at the same time', sharedKey, CLOSED)

      const linkedAgain = await member(pool)
      const againKey = newKey(medium)
      await identity(pool, againKey, linkedAgain, removal())
      await identity(pool, againKey, linkedAgain, null)
      add('linked again with the same account', againKey, FREE)

      // The removed key stays closed for these two: an administrator has to
      // exclude the member and revert it to open the key.
      const otherAccount = await member(pool)
      const otherAccountKey = newKey(medium)
      await identity(pool, otherAccountKey, otherAccount, removal())
      await identity(pool, newKey(medium, STORED_SCOPE_ID[medium]), otherAccount, null)
      add('active with another account', otherAccountKey, CLOSED)

      const accountOnly = await member(pool)
      const accountOnlyKey = newKey(medium)
      await identity(pool, accountOnlyKey, accountOnly, removal())
      await account(pool, accountOnly, medium, STORED_SCOPE_ID[medium], null)
      add('active account row without an identity', accountOnlyKey, CLOSED)

      const takenOver = newKey(medium)
      await identity(pool, takenOver, await member(pool), removal(EARLIER))
      await identity(pool, takenOver, await member(pool), null)
      add('key held by another member now', takenOver, FREE)

      const endedLater = newKey(medium)
      await identity(pool, endedLater, await member(pool), removal(EARLIER))
      await identity(pool, endedLater, await member(pool), { reason: 'user_unlink' })
      add('removal is not the last end of the key', endedLater, CODE_ONLY)

      const unlinked = newKey(medium)
      await identity(pool, unlinked, await member(pool), { reason: 'user_unlink' })
      add('unlinked by the member', unlinked, CODE_ONLY)

      const deletedUser = newKey(medium)
      await identity(pool, deletedUser, randomUUID(), removal())
      add('removed member no longer exists', deletedUser, CODE_ONLY)
    }
    await account(pool, await member(pool), 'telegram', null, ENDED)

    const exclusions = async () =>
      (
        await pool.query<ExclusionRow & Record<string, unknown>>(
          `SELECT * FROM external_channel_exclusions ORDER BY user_id, scope_kind`
        )
      ).rows
    const links = async () =>
      (
        await pool.query(
          `SELECT (SELECT jsonb_agg(i ORDER BY i.id) FROM external_channel_identities i) AS identities,
                  (SELECT jsonb_agg(a ORDER BY a.id) FROM workflow_approval_medium_accounts a) AS accounts`
        )
      ).rows
    const linksBefore = await links()

    expect(await runInitDbReading0172Log(pool)).toEqual([
      { migration: EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION, exclusions: expected.length },
    ])
    expect(expected).toHaveLength(10)
    const afterFirstRun = await exclusions()
    expect(afterFirstRun).toEqual(
      [...expected]
        .sort((a, b) => (a.user_id < b.user_id ? -1 : 1))
        .map(row => ({
          ...row,
          id: expect.any(String),
          created_at: expect.any(Date),
          created_by: null,
          reverted_at: null,
          reverted_by: null,
        }))
    )
    for (const { name, key, state } of states) {
      expect(await readKeyLinkState(pool, key), name).toEqual(state)
    }
    expect(await links()).toEqual(linksBefore)

    // An administrator reverts one exclusion and widens another; then the
    // migration runs again. It neither brings the first back nor adds a row.
    const [reverted, widened] = afterFirstRun
    await pool.query(
      `UPDATE external_channel_exclusions SET reverted_at = now(), reverted_by = 'fixture-admin'
        WHERE id IN ($1, $2)`,
      [reverted!.id, widened!.id]
    )
    await pool.query(
      `INSERT INTO external_channel_exclusions (user_id, scope_kind, created_by)
       VALUES ($1, 'all_channels', 'fixture-admin')`,
      [widened!.user_id]
    )
    const beforeSecondRun = await exclusions()
    await forgetReceipt(pool)
    expect(await runInitDbReading0172Log(pool)).toEqual([])
    const receipt = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [
      EXTERNAL_CHANNEL_EXCLUSIONS_MIGRATION,
    ])
    expect(receipt.rowCount).toBe(1)
    expect(await exclusions()).toEqual(beforeSecondRun)
    expect(await links()).toEqual(linksBefore)
  }, 180_000)

  describe('the table', () => {
    let pool: Pool

    beforeAll(async () => {
      pool = await createDatabase('mig0172_table')
      await initDb({ connect: () => pool.connect() })
    }, 120_000)

    function insert(
      db: Pool | PoolClient,
      userId: string,
      kind: string,
      scopeId: string | null,
      reverted: { at: string | null; by: string | null } = { at: null, by: null }
    ) {
      return db.query(
        `INSERT INTO external_channel_exclusions
           (user_id, scope_kind, provider_scope_id, reverted_at, reverted_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, kind, scopeId, reverted.at, reverted.by]
      )
    }

    it('accepts an id exactly for a workspace or tenant, and only the four kinds', async () => {
      const id = await member(pool)
      for (const [kind, scopeId] of [
        ['all_channels', null],
        ['telegram', null],
        ['slack_workspace', SCOPE_ID.slack],
        ['teams_tenant', STORED_SCOPE_ID.teams],
      ] as const) {
        expect((await insert(pool, id, kind, scopeId)).rowCount, kind).toBe(1)
      }
      for (const [kind, scopeId] of [
        ['all_channels', SCOPE_ID.slack],
        ['all_channels', ''],
        ['telegram', SCOPE_ID.slack],
        ['telegram', ''],
        ['slack_workspace', null],
        ['slack_workspace', ''],
        ['teams_tenant', null],
        ['teams_tenant', ''],
      ] as const) {
        await expect(insert(pool, id, kind, scopeId), `${kind} ${scopeId}`).rejects.toMatchObject({
          code: '23514',
          constraint: 'external_channel_exclusions_provider_scope_state',
        })
      }
      await expect(insert(pool, id, 'whatsapp', null)).rejects.toMatchObject({
        code: '23514',
        constraint: 'external_channel_exclusions_scope_kind_check',
      })
    })

    it('names who reverted a record only once it is reverted, and needs a member', async () => {
      const id = await member(pool)
      await expect(
        insert(pool, id, 'telegram', null, { at: null, by: 'fixture-admin' })
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'external_channel_exclusions_reverted_state',
      })
      expect(
        (await insert(pool, id, 'telegram', null, { at: ENDED, by: 'fixture-admin' })).rowCount
      ).toBe(1)
      expect((await insert(pool, id, 'telegram', null, { at: ENDED, by: null })).rowCount).toBe(1)
      await expect(insert(pool, randomUUID(), 'telegram', null)).rejects.toMatchObject({
        code: '23503',
      })
    })

    it('holds one active record per member and scope', async () => {
      const [ana, bea] = [await member(pool), await member(pool)]
      const scopes = [
        ['all_channels', null],
        ['telegram', null],
        ['slack_workspace', SCOPE_ID.slack],
        ['slack_workspace', OTHER_SCOPE_ID.slack],
        ['teams_tenant', STORED_SCOPE_ID.teams],
      ] as const
      for (const [kind, scopeId] of scopes) {
        expect((await insert(pool, ana, kind, scopeId)).rowCount).toBe(1)
        expect((await insert(pool, bea, kind, scopeId)).rowCount).toBe(1)
      }
      for (const [kind, scopeId] of scopes) {
        await expect(insert(pool, ana, kind, scopeId), `${kind} ${scopeId}`).rejects.toMatchObject({
          code: '23505',
          constraint: 'idx_ece_active_user_scope',
        })
      }

      await pool.query(
        `UPDATE external_channel_exclusions SET reverted_at = now() WHERE user_id = $1`,
        [ana]
      )
      for (const [kind, scopeId] of scopes) {
        expect((await insert(pool, ana, kind, scopeId)).rowCount).toBe(1)
      }
    })

    it('refuses the second of two records inserted at the same time', async () => {
      const id = await member(pool)
      const [first, second] = [await pool.connect(), await pool.connect()]
      try {
        await first.query('BEGIN')
        await second.query('BEGIN')
        const backend = await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        await insert(first, id, 'telegram', null)
        const outcome = insert(second, id, 'telegram', null).then(
          () => 'inserted',
          (error: { code?: string }) => error.code
        )
        await vi.waitFor(async () => {
          const waiting = await adminPool.query(
            `SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`,
            [backend.rows[0]!.pid]
          )
          expect(waiting.rowCount).toBe(1)
        })
        await first.query('COMMIT')
        expect(await outcome).toBe('23505')
      } finally {
        await second.query('ROLLBACK')
        first.release()
        second.release()
      }
      const active = await pool.query(
        `SELECT 1 FROM external_channel_exclusions WHERE user_id = $1 AND reverted_at IS NULL`,
        [id]
      )
      expect(active.rowCount).toBe(1)
    })

    it('lets the runtime role read, add and revert a record, not delete one', async () => {
      const id = await member(pool)
      const runtime = await pool.connect()
      try {
        await runtime.query('SET ROLE control_api_runtime')
        expect((await insert(runtime, id, 'telegram', null)).rowCount).toBe(1)
        const reverted = await runtime.query(
          `UPDATE external_channel_exclusions SET reverted_at = clock_timestamp(), reverted_by = 'a'
            WHERE user_id = $1 AND reverted_at IS NULL`,
          [id]
        )
        expect(reverted.rowCount).toBe(1)
        const read = 'SELECT 1 FROM external_channel_exclusions WHERE user_id = $1'
        expect((await runtime.query(read, [id])).rowCount).toBe(1)
        await expect(
          runtime.query('DELETE FROM external_channel_exclusions WHERE user_id = $1', [id])
        ).rejects.toMatchObject({ code: '42501' })
        await expect(runtime.query('TRUNCATE external_channel_exclusions')).rejects.toMatchObject({
          code: '42501',
        })

        // Deleting the member needs no DELETE privilege on their records.
        expect((await runtime.query('DELETE FROM users WHERE id = $1', [id])).rowCount).toBe(1)
        expect((await runtime.query(read, [id])).rowCount).toBe(0)
      } finally {
        await runtime.query('RESET ROLE')
        runtime.release()
      }

      const privileges = await pool.query<{ role: string; granted: string[] }>(
        `SELECT role,
                COALESCE(array_agg(privilege ORDER BY privilege)
                  FILTER (WHERE has_table_privilege(role, 'external_channel_exclusions', privilege)),
                  '{}') AS granted
           FROM unnest(ARRAY['control_api_runtime', 'trace_maintenance_runtime',
                             'workflow_recipes_runtime']) AS role,
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
                             'TRIGGER']) AS privilege
          GROUP BY role
          ORDER BY role`
      )
      expect(privileges.rows).toEqual([
        { role: 'control_api_runtime', granted: ['INSERT', 'SELECT', 'UPDATE'] },
        { role: 'trace_maintenance_runtime', granted: [] },
        { role: 'workflow_recipes_runtime', granted: [] },
      ])
    })
  })
})
