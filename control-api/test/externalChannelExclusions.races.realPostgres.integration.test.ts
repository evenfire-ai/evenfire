import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import type { DbClient } from '../src/db.js'
import { lockExternalChannelIdentityKey } from '../src/services/externalChannelIdentityKeyLock.js'
import { admittedSender } from './helpers/admittedSender.js'
import {
  ACCESS_DENIED,
  type ExclusionDatabase,
  type ExclusionScenario,
  NOT_FOUND,
  WORKSPACE,
  createExclusionDatabase,
  excludeInTransaction,
  startExclusionScenario,
} from './helpers/externalChannelExclusionScenario.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// An exclusion that commits while a message, a link code or the daily check of
// an email link runs, on real PostgreSQL. One side holds its locks in an open
// transaction, and the test waits until the other side waits for it.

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

const WAIT_TIMEOUT_MS = 5000
const THIS_WORKSPACE = { kind: 'slack_workspace', providerScopeId: WORKSPACE } as const

type OpenTransaction = {
  client: PoolClient
  pid: number
  commit: () => Promise<void>
  rollback: () => Promise<void>
}

describeRealPostgres('exclusions against concurrent links (real PostgreSQL)', () => {
  let pool: Pool
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let scenario: ExclusionScenario

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'ecerace')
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

  async function openTransaction(): Promise<OpenTransaction> {
    const client = await pool.connect()
    let open = true
    const end = async (statement: 'COMMIT' | 'ROLLBACK') => {
      if (!open) return
      open = false
      try {
        await client.query(statement)
      } finally {
        client.release()
      }
    }
    await client.query('BEGIN')
    const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)
    return {
      client,
      pid: rows[0]!.pid,
      commit: () => end('COMMIT'),
      rollback: () => end('ROLLBACK'),
    }
  }

  /** The one backend that waits for a lock `pid` holds, and the statement it waits in. */
  async function waiterOf(pid: number): Promise<{ pid: number; query: string }> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    for (;;) {
      const { rows } = await pool.query<{ pid: number; query: string }>(
        `SELECT pid, query FROM pg_stat_activity
          WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
        [pid]
      )
      if (rows.length === 1) return rows[0]!
      if (Date.now() > deadline) throw new Error(`${rows.length} backends wait for ${pid}`)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  /**
   * Runs `work` while an exclusion that did all its writes is still open, until
   * `work` waits for it; then ends the exclusion.
   */
  async function duringExclusion<T>(
    userId: string,
    end: 'commit' | 'rollback',
    work: () => Promise<T>
  ): Promise<{ result: T; waitedIn: string }> {
    const exclusion = await openTransaction()
    let settled: Promise<unknown> = Promise.resolve()
    try {
      await excludeInTransaction(exclusion.client, userId, THIS_WORKSPACE)
      const running = work()
      settled = Promise.allSettled([running])
      const { query } = await waiterOf(exclusion.pid)
      await exclusion[end]()
      return { result: await running, waitedIn: query }
    } finally {
      await exclusion.rollback()
      await settled
    }
  }

  /**
   * Holds `work` at its first write of an account row, when it has its locks,
   * starts an exclusion, waits until that waits for `work`, and lets both end.
   */
  async function exclusionDuring<T>(
    userId: string,
    work: () => Promise<T>
  ): Promise<{ result: T; waitedIn: string }> {
    const holder = await openTransaction()
    const started: Array<Promise<unknown>> = []
    try {
      await holder.client.query(
        `LOCK TABLE workflow_approval_medium_accounts IN SHARE ROW EXCLUSIVE MODE`
      )
      const running = work()
      started.push(Promise.allSettled([running]))
      const worker = await waiterOf(holder.pid)
      const excluding = scenario.exclude(userId, THIS_WORKSPACE)
      started.push(Promise.allSettled([excluding]))
      const { query } = await waiterOf(worker.pid)
      await holder.rollback()
      const result = await running
      await excluding
      return { result, waitedIn: query }
    } finally {
      await holder.rollback()
      await Promise.all(started)
    }
  }

  const USER_ROW_READ = /FROM users\s[\s\S]*FOR SHARE/
  const USER_ROW_LOCK = /FROM users [\s\S]*FOR NO KEY UPDATE/
  const KEY_LOCK = /pg_advisory_xact_lock/

  it('an email link that waits for an exclusion reads it and links nobody', async () => {
    const free = await scenario.member()
    const excluded = await scenario.member()

    const rolledBack = await duringExclusion(free.userId, 'rollback', () =>
      scenario.message(free.account, 'one')
    )
    expect(rolledBack.result).toEqual(admittedSender(free.userId, 'one'))

    const committed = await duringExclusion(excluded.userId, 'commit', () =>
      scenario.message(excluded.account, 'one')
    )
    expect(committed.waitedIn).toMatch(USER_ROW_READ)
    expect(committed.result).toEqual(ACCESS_DENIED)
    expect((await scenario.identities()).map(row => row.userId)).toEqual([free.userId])
    expect((await scenario.activeRows()).map(row => row.userId)).toEqual([free.userId])
  })

  it('a code confirm that waits for an exclusion reads it and links nobody', async () => {
    const free = await scenario.member()
    const excluded = await scenario.member()

    const rolledBack = await duringExclusion(free.userId, 'rollback', () =>
      scenario.confirmCode(free.userId, scenario.slackKey(free.account))
    )
    expect(rolledBack.result.result).toMatchObject({ ok: true })

    const committed = await duringExclusion(excluded.userId, 'commit', () =>
      scenario.confirmCode(excluded.userId, scenario.slackKey(excluded.account))
    )
    expect(committed.waitedIn).toMatch(USER_ROW_READ)
    expect(committed.result.result).toEqual({ ok: false, error: 'slack_target_not_found' })
    expect((await scenario.identities()).map(row => row.userId)).toEqual([free.userId])
  })

  it.each(['email', 'code'] as const)(
    'an exclusion that waits for a link by %s ends the link it finds',
    async origin => {
      const { userId, account } = await scenario.member()
      const link = async () =>
        origin === 'email'
          ? scenario.message(account, 'one')
          : (await scenario.confirmCode(userId, scenario.slackKey(account))).result

      const { result, waitedIn } = await exclusionDuring(userId, link)

      expect(result).toMatchObject({ ok: true })
      expect(waitedIn).toMatch(USER_ROW_LOCK)
      expect(await scenario.identities()).toEqual([
        { userId, account, origin, ended: 'admin_removal' },
      ])
      expect(await scenario.activeRows()).toEqual([])
      expect(await scenario.message(account, 'one')).toEqual(ACCESS_DENIED)
    }
  )

  it('an exclusion between the access check and the account row answers 403 and writes no row', async () => {
    const free = await scenario.member()
    const excluded = await scenario.member()
    for (const { userId, account } of [free, excluded]) {
      await scenario.insertIdentity(userId, scenario.slackKey(account))
    }

    const rolledBack = await duringExclusion(free.userId, 'rollback', () =>
      scenario.message(free.account, 'one')
    )
    expect(rolledBack.result).toEqual(admittedSender(free.userId, 'one'))

    const committed = await duringExclusion(excluded.userId, 'commit', () =>
      scenario.message(excluded.account, 'one')
    )
    expect(committed.waitedIn).toMatch(KEY_LOCK)
    expect(committed.result).toEqual(ACCESS_DENIED)
    expect((await scenario.activeRows()).map(row => row.userId)).toEqual([free.userId])
  })

  it('a member who unlinks between the access check and the account row is answered as unlinked', async () => {
    const { userId, account } = await scenario.member()
    const key = scenario.slackKey(account)
    await scenario.insertIdentity(userId, key)
    const unlink = await openTransaction()
    let settled: Promise<unknown> = Promise.resolve()
    try {
      await lockExternalChannelIdentityKey(unlink.client, key.medium, key)
      const running = scenario.message(account, 'one')
      settled = Promise.allSettled([running])
      expect((await waiterOf(unlink.pid)).query).toMatch(KEY_LOCK)
      await unlink.client.query(
        `UPDATE external_channel_identities
            SET disabled_at = now(), disabled_reason = 'user_unlink' WHERE user_id = $1`,
        [userId]
      )
      await unlink.commit()
      expect(await running).toEqual(NOT_FOUND)
    } finally {
      await unlink.rollback()
      await settled
    }
    expect(await scenario.activeRows()).toEqual([])
  })

  it('a message that read the exclusions before one commits is answered once; the next is refused', async () => {
    const { userId, account } = await scenario.member()
    expect(await scenario.message(account, 'one')).toEqual(admittedSender(userId, 'one'))

    const exclusion = await openTransaction()
    try {
      await excludeInTransaction(exclusion.client, userId, THIS_WORKSPACE)
      // The account row of this conversation exists, so the message takes no lock.
      expect(await scenario.message(account, 'one')).toEqual(admittedSender(userId, 'one'))
      await exclusion.commit()
    } finally {
      await exclusion.rollback()
    }
    expect(await scenario.message(account, 'one')).toEqual(ACCESS_DENIED)
  })

  describe('against the daily check of an email link whose email changed', () => {
    async function linkDueForCheck() {
      const person = await scenario.member()
      const key = scenario.slackKey(person.account)
      await scenario.insertIdentity(person.userId, key, { origin: 'email' })
      await pool.query(
        `UPDATE external_channel_identities SET email_checked_at = now() - interval '2 days'`
      )
      scenario.slack.emails.set(person.account, 'changed@example.test')
      return person
    }

    it('the check that waits for the exclusion finds no active link and writes nothing', async () => {
      const { userId, account } = await linkDueForCheck()

      const { result, waitedIn } = await duringExclusion(userId, 'commit', () =>
        scenario.message(account, 'one')
      )

      expect(waitedIn).toMatch(USER_ROW_READ)
      expect(scenario.slack.usersInfoCalls).toBe(1)
      expect(result).toEqual(ACCESS_DENIED)
      expect(await scenario.identities()).toEqual([
        { userId, account, origin: 'email', ended: 'admin_removal' },
      ])
    })

    it('the exclusion that waits for the check finds no active link and still excludes', async () => {
      const { userId, account } = await linkDueForCheck()

      const { waitedIn } = await exclusionDuring(userId, () => scenario.message(account, 'one'))

      expect(waitedIn).toMatch(USER_ROW_LOCK)
      expect(await scenario.identities()).toEqual([
        { userId, account, origin: 'email', ended: 'email_revalidation' },
      ])
      expect(await scenario.message(account, 'one')).toEqual(ACCESS_DENIED)
    })
  })

  it('when overlapping endings leave the excluded holder with the earlier end time, the other member counts as the last holder', async () => {
    const before = await scenario.member()
    const excluded = await scenario.member()
    const other = await scenario.member()
    const key = scenario.slackKey(before.account)
    await scenario.insertIdentity(before.userId, key)

    // The transaction of the exclusion starts first, so its `now()` is the
    // earlier one, although it ends the link that was written last.
    const exclusion = await openTransaction()
    try {
      await scenario.endLink(key, 'user_unlink')
      expect((await scenario.confirmCode(excluded.userId, key)).result).toMatchObject({ ok: true })
      await excludeInTransaction(exclusion.client, excluded.userId, THIS_WORKSPACE)
      await exclusion.commit()
    } finally {
      await exclusion.rollback()
    }
    const { rows } = await pool.query<{ userId: string }>(
      `SELECT user_id AS "userId" FROM external_channel_identities ORDER BY disabled_at DESC`
    )
    expect(rows).toEqual([{ userId: before.userId }, { userId: excluded.userId }])

    // The known gap: the account is not recognised as the excluded member's.
    expect(await scenario.message(before.account, 'one')).toEqual(NOT_FOUND)
    expect((await scenario.confirmCode(other.userId, key)).result).toMatchObject({ ok: true })
    // The member stays excluded on every account.
    expect((await scenario.confirmCode(excluded.userId, key)).result).toEqual({
      ok: false,
      error: 'slack_target_not_found',
    })
  })
})
