import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import {
  type LookupGate,
  type LookupPauseCause,
  enterLookupGate,
  settleLookup,
} from '../src/services/externalChannelLookupPause.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// The pause of a channel's email lookups on real PostgreSQL, called directly.
// The module compares with the database's `now()`, so a pause is expired by
// moving `paused_until` back with a statement. That statement leaves
// `updated_at` alone, because `updated_at` is what a probe's claim compares.
//
// The concurrent cases hold a SHARE ROW EXCLUSIVE lock on the table: reads pass
// and writes wait. Two calls therefore both finish their read before either
// writes, and `pg_locks` shows two distinct backends waiting before the release.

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
  return { ...actual, pool: testPool }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const REF = 'channels/paused-channel'
const WAIT_TIMEOUT_MS = 5000

type OpenOrProbe = Exclude<LookupGate, { state: 'paused' }>

type PauseRow = {
  cause: string
  pausedUntil: string
  updatedAt: string
  /** `paused_until - updated_at`: both come from one `now()` on a new pause. */
  seconds: number
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('External channel lookup pause (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `eclpause_${randomBytes(6).toString('hex')}`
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
    await pool.query(`TRUNCATE external_channel_lookup_pauses`)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function pauseRow(medium: 'slack' | 'teams' = 'slack'): Promise<PauseRow | null> {
    const { rows } = await pool.query(
      `SELECT cause, paused_until::text AS "pausedUntil", updated_at::text AS "updatedAt",
              extract(epoch FROM paused_until - updated_at)::float8 AS seconds
         FROM external_channel_lookup_pauses
        WHERE communication_channel_ref = $1 AND medium = $2`,
      [REF, medium]
    )
    return (rows[0] as PauseRow | undefined) ?? null
  }

  async function expirePause(): Promise<void> {
    const expired = await pool.query(
      `UPDATE external_channel_lookup_pauses SET paused_until = now() - interval '1 second'
        WHERE communication_channel_ref = $1`,
      [REF]
    )
    expect(expired.rowCount).toBe(1)
  }

  function fail(
    gate: OpenOrProbe,
    cause: LookupPauseCause = 'failed',
    retryAfterSeconds: number | null = null
  ): Promise<void> {
    return settleLookup({
      ref: REF,
      medium: 'slack',
      gate,
      failure: { cause, retryAfterSeconds },
    })
  }

  function succeed(gate: OpenOrProbe): Promise<void> {
    return settleLookup({ ref: REF, medium: 'slack', gate, failure: null })
  }

  /** Enters the gate of an expired pause and returns the claimed probe. */
  async function claimProbe(): Promise<Extract<LookupGate, { state: 'probe' }>> {
    const gate = await enterLookupGate(REF, 'slack')
    if (gate.state !== 'probe') throw new Error(`expected a probe, got ${gate.state}`)
    return gate
  }

  /** Runs `start` with writes to the table held until `writers` backends wait. */
  async function releaseTogether<T>(writers: number, start: () => Promise<T>[]): Promise<T[]> {
    const holder = await pool.connect()
    let pending: Promise<T[]> | null = null
    try {
      await holder.query('BEGIN')
      await holder.query(`LOCK TABLE external_channel_lookup_pauses IN SHARE ROW EXCLUSIVE MODE`)
      pending = Promise.all(start())
      // The rejection is reported by the await below; this only stops Node from
      // calling it unhandled while the loop still waits for the writers.
      pending.catch(() => undefined)
      const deadline = Date.now() + WAIT_TIMEOUT_MS
      for (;;) {
        const { rows } = await holder.query(
          `SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks
            WHERE relation = 'external_channel_lookup_pauses'::regclass AND NOT granted`
        )
        if (rows[0].waiting === writers) break
        if (Date.now() > deadline) {
          throw new Error(`timed out: ${rows[0].waiting} of ${writers} writers wait`)
        }
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    return pending
  }

  it('is open without a pause, and a lookup that does not fail writes nothing', async () => {
    const gate = await enterLookupGate(REF, 'slack')
    expect(gate).toEqual({ state: 'open' })
    await succeed(gate as OpenOrProbe)
    expect(await pauseRow()).toBeNull()

    // Witness: the same gate does write when its lookup fails.
    await fail(gate as OpenOrProbe)
    expect(await pauseRow()).toMatchObject({ cause: 'failed' })
  })

  it.each<LookupPauseCause>(['failed', 'permission_missing'])(
    'pauses the channel after a lookup that ends in %s and answers with that cause',
    async cause => {
      await fail({ state: 'open' }, cause)
      const written = await pauseRow()
      expect(written).toMatchObject({ cause, seconds: 60 })

      expect(await enterLookupGate(REF, 'slack')).toEqual({ state: 'paused', cause })
      expect(await enterLookupGate(REF, 'slack')).toEqual({ state: 'paused', cause })
      // A paused request does not prolong the pause.
      expect(await pauseRow()).toEqual(written)
    }
  )

  it('keeps the pauses of two media and of two channels apart', async () => {
    await fail({ state: 'open' })
    expect(await enterLookupGate(REF, 'slack')).toEqual({ state: 'paused', cause: 'failed' })
    expect(await enterLookupGate(REF, 'teams')).toEqual({ state: 'open' })
    expect(await enterLookupGate('channels/other-channel', 'slack')).toEqual({ state: 'open' })

    // A probe of one medium ends only the pause of that medium.
    await settleLookup({
      ref: REF,
      medium: 'teams',
      gate: { state: 'open' },
      failure: { cause: 'failed', retryAfterSeconds: 300 },
    })
    await pool.query(
      `UPDATE external_channel_lookup_pauses SET paused_until = now() - interval '1 second'
        WHERE medium = 'slack'`
    )
    await succeed(await claimProbe())
    expect(await pauseRow('slack')).toBeNull()
    expect(await pauseRow('teams')).toMatchObject({ seconds: 300 })
  })

  it.each<[number | null, number]>([
    [null, 60],
    [1, 1],
    [30, 30],
    [600, 600],
    [601, 600],
    [100_000, 600],
    [0, 60],
    [-1, 60],
    [1.5, 60],
    [Number.NaN, 60],
  ])('a requested wait of %s pauses for %s seconds', async (retryAfterSeconds, seconds) => {
    await fail({ state: 'open' }, 'failed', retryAfterSeconds)
    expect(await pauseRow()).toMatchObject({ seconds })
  })

  it('keeps the later end when a second failure arrives, with the new cause', async () => {
    await fail({ state: 'open' }, 'failed', 600)
    const first = await pauseRow()
    await fail({ state: 'open' }, 'permission_missing', 30)
    const second = await pauseRow()
    expect(second?.pausedUntil).toBe(first?.pausedUntil)
    expect(second?.cause).toBe('permission_missing')
    expect(second?.updatedAt).not.toBe(first?.updatedAt)

    await pool.query(`TRUNCATE external_channel_lookup_pauses`)
    await fail({ state: 'open' }, 'failed', 30)
    await fail({ state: 'open' }, 'failed', 600)
    expect(await pauseRow()).toMatchObject({ seconds: 600 })
  })

  it('two first failures at once leave one pause with the later end', async () => {
    await releaseTogether(2, () => [
      fail({ state: 'open' }, 'failed', 600),
      fail({ state: 'open' }, 'failed', 30),
    ])
    const { rows } = await pool.query(
      `SELECT paused_until > now() + interval '500 seconds' AS later
         FROM external_channel_lookup_pauses`
    )
    expect(rows).toEqual([{ later: true }])
  })

  it('gives one probe to requests that find the pause expired at once', async () => {
    await fail({ state: 'open' }, 'permission_missing')
    await expirePause()

    const gates = await releaseTogether(2, () => [
      enterLookupGate(REF, 'slack'),
      enterLookupGate(REF, 'slack'),
    ])
    expect(gates.map(gate => gate.state).sort()).toEqual(['paused', 'probe'])
    expect(gates).toContainEqual({ state: 'paused', cause: 'permission_missing' })

    // The claim holds the channel for ten seconds and names the row's time.
    const row = await pauseRow()
    expect(row).toMatchObject({ cause: 'permission_missing', seconds: 10 })
    expect(gates).toContainEqual({ state: 'probe', claim: row?.updatedAt })
    expect(await enterLookupGate(REF, 'slack')).toEqual({
      state: 'paused',
      cause: 'permission_missing',
    })
  })

  it('a probe that does not fail ends the pause', async () => {
    await fail({ state: 'open' })
    await expirePause()
    await succeed(await claimProbe())
    expect(await pauseRow()).toBeNull()
    expect(await enterLookupGate(REF, 'slack')).toEqual({ state: 'open' })
  })

  it('a probe that fails again pauses with the new time and cause', async () => {
    await fail({ state: 'open' }, 'failed', 600)
    await expirePause()
    const probe = await claimProbe()
    await fail(probe, 'permission_missing', 45)
    const row = await pauseRow()
    expect(row).toMatchObject({ cause: 'permission_missing', seconds: 45 })
    expect(row?.updatedAt).not.toBe(probe.claim)
  })

  it('a lost probe can be replaced once its hold ends', async () => {
    await fail({ state: 'open' })
    await expirePause()
    const lost = await claimProbe()
    expect(await enterLookupGate(REF, 'slack')).toEqual({ state: 'paused', cause: 'failed' })
    await expirePause()
    const next = await claimProbe()
    expect(next.claim).not.toBe(lost.claim)
  })

  it('a probe that outlasts its hold does not end a later pause or claim', async () => {
    await fail({ state: 'open' })
    await expirePause()
    const slow = await claimProbe()
    await expirePause()
    const second = await claimProbe()

    // The second probe is still looking up: its hold stays.
    const held = await pauseRow()
    expect(held).toMatchObject({ seconds: 10 })
    await succeed(slow)
    expect(await pauseRow()).toEqual(held)

    // The second probe failed: its pause stays.
    await fail(second, 'permission_missing', 120)
    const paused = await pauseRow()
    expect(paused).toMatchObject({ cause: 'permission_missing', seconds: 120 })
    await succeed(slow)
    expect(await pauseRow()).toEqual(paused)

    // Witness: a probe that still has its claim does end the pause.
    await expirePause()
    await succeed(await claimProbe())
    expect(await pauseRow()).toBeNull()
  })

  it('a request that entered before the pause does not end it', async () => {
    const early = await enterLookupGate(REF, 'slack')
    expect(early).toEqual({ state: 'open' })
    await fail({ state: 'open' }, 'failed', 90)
    const paused = await pauseRow()
    expect(paused).toMatchObject({ seconds: 90 })
    await succeed(early as OpenOrProbe)
    expect(await pauseRow()).toEqual(paused)
  })

  it('a failing statement rejects instead of answering', async () => {
    const outage = new Error('database unavailable')
    const query = vi.spyOn(pool, 'query')

    query.mockRejectedValueOnce(outage as never)
    await expect(enterLookupGate(REF, 'slack')).rejects.toBe(outage)
    query.mockRejectedValueOnce(outage as never)
    await expect(fail({ state: 'open' })).rejects.toBe(outage)

    await fail({ state: 'open' })
    await expirePause()
    // The read answers and the claim fails.
    const calls = query.mock.calls.length
    query
      .mockResolvedValueOnce({ rows: [{ cause: 'failed', live: false }] } as never)
      .mockRejectedValueOnce(outage as never)
    await expect(enterLookupGate(REF, 'slack')).rejects.toBe(outage)
    expect(query.mock.calls.length).toBe(calls + 2)

    const probe = await claimProbe()
    query.mockRejectedValueOnce(outage as never)
    await expect(succeed(probe)).rejects.toBe(outage)
    expect(await pauseRow()).toMatchObject({ seconds: 10 })
  })
})
