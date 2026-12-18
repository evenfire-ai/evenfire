import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool, type PoolClient } from 'pg'
import { initDb } from '../src/db.js'
import {
  getUserNotificationPreferences,
  upsertUserNotificationPreferences,
} from '../src/services/userNotificationPreferencesService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// The preferences read and write rules on real PostgreSQL, including every case of
// the shared PUT case table (tests/contracts/notification-preferences-put-cases.json).

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

type Medium = 'telegram' | 'slack' | 'teams'
type Account = { id: string; medium: Medium }

type CaseStoredRow = { medium: Medium | null; account: string | null; fallback: boolean }
type PutCase = {
  id: string
  row: string
  description: string
  stored: CaseStoredRow | null
  active: Array<{ ref: string; medium: Medium }>
  body: Record<string, unknown>
  expect:
    | {
        status: 200
        stored: CaseStoredRow
        view: {
          preferredMedium: Medium | null
          preferredAccountId: string | null
          channelFallbackEnabled: boolean
          verifiedMedia: Medium[]
        }
      }
    | { status: 400 | 409; error: string }
}

const putCaseTable = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/notification-preferences-put-cases.json', import.meta.url),
    'utf8'
  )
) as { cases: PutCase[] }
const putCases = putCaseTable.cases

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('notification preferences PUT on real PostgreSQL', () => {
  const database = `preferences_put_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database), max: 6 })
    await initDb({ connect: () => pool!.connect() })
  }, 120_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  async function seedUser(): Promise<string> {
    const id = randomUUID()
    await pool!.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [id, `${id}@fixture.test`])
    return id
  }

  async function seedAccount(
    userId: string,
    options: {
      medium?: Medium
      verifiedAt: string
      disabled?: boolean
    }
  ): Promise<Account> {
    const medium = options.medium ?? 'telegram'
    const channel = `${medium}-chat-${randomUUID()}`
    const workspace = medium === 'slack' ? `workspace-${randomUUID()}` : null
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (id, user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, disabled_at)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5,
               'fixture-namespace/fixture-channel', $6::timestamptz,
               CASE WHEN $7::boolean THEN NOW() ELSE NULL END)
       RETURNING id`,
      [
        userId,
        medium,
        `provider-${randomUUID()}`,
        workspace,
        channel,
        options.verifiedAt,
        options.disabled ?? false,
      ]
    )
    return { id: result.rows[0]!.id, medium }
  }

  async function setAccountDisabled(accountId: string, disabled: boolean): Promise<void> {
    await pool!.query(
      `UPDATE workflow_approval_medium_accounts
          SET disabled_at = CASE WHEN $2::boolean THEN NOW() ELSE NULL END
        WHERE id = $1`,
      [accountId, disabled]
    )
  }

  async function setPreferences(
    userId: string,
    values: { fallback: boolean; medium?: Medium | null; accountId?: string | null }
  ): Promise<void> {
    await pool!.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
       VALUES ($1::uuid, $2, $3::uuid, $4)`,
      [userId, values.medium ?? null, values.accountId ?? null, values.fallback]
    )
  }

  async function readPreferences(userId: string) {
    const result = await pool!.query<{
      preferred_medium: string | null
      preferred_account_id: string | null
      channel_fallback_enabled: boolean
      updated_at: Date
    }>(
      `SELECT preferred_medium, preferred_account_id, channel_fallback_enabled, updated_at
         FROM user_notification_preferences
        WHERE user_id = $1`,
      [userId]
    )
    return result.rows[0]
  }

  // ─── Preferences read and write ───────────────────────────────────────

  it('GET reports the stored medium and account', async () => {
    // R20: a stored medium with no active account of that medium is reported as stored.
    const mediumUser = await seedUser()
    await seedAccount(mediumUser, { medium: 'telegram', verifiedAt: '2026-01-01T00:00:00Z' })
    const slack = await seedAccount(mediumUser, {
      medium: 'slack',
      verifiedAt: '2026-01-02T00:00:00Z',
      disabled: true,
    })
    await setPreferences(mediumUser, { fallback: false, medium: 'slack' })
    const mediumView = await getUserNotificationPreferences(mediumUser, pool!)
    expect(mediumView.verifiedMedia).toEqual(['telegram'])
    expect(mediumView.preferredMedium).toBe('slack')
    await setAccountDisabled(slack.id, false)
    expect(await getUserNotificationPreferences(mediumUser, pool!)).toMatchObject({
      preferredMedium: 'slack',
      verifiedMedia: ['slack', 'telegram'],
    })

    // R21: a stored account that is disabled, or owned by another user, is reported as stored.
    const disabledUser = await seedUser()
    await seedAccount(disabledUser, { verifiedAt: '2026-01-01T00:00:00Z' })
    const disabled = await seedAccount(disabledUser, {
      verifiedAt: '2026-01-02T00:00:00Z',
      disabled: true,
    })
    await setPreferences(disabledUser, { fallback: false, accountId: disabled.id })
    expect(await getUserNotificationPreferences(disabledUser, pool!)).toMatchObject({
      preferredAccountId: disabled.id,
      verifiedMedia: ['telegram'],
    })

    const reassignedUser = await seedUser()
    await seedAccount(reassignedUser, { medium: 'slack', verifiedAt: '2026-01-01T00:00:00Z' })
    const other = await seedUser()
    const foreign = await seedAccount(other, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(reassignedUser, { fallback: false, accountId: foreign.id })
    expect(await getUserNotificationPreferences(reassignedUser, pool!)).toMatchObject({
      preferredAccountId: foreign.id,
      verifiedMedia: ['slack'],
    })

    // R22: no row reports the fallback as off.
    const noRow = await seedUser()
    await seedAccount(noRow, { verifiedAt: '2026-01-01T00:00:00Z' })
    expect(await getUserNotificationPreferences(noRow, pool!)).toEqual({
      preferredMedium: null,
      preferredAccountId: null,
      channelFallbackEnabled: false,
      verifiedMedia: ['telegram'],
    })
    expect(await readPreferences(noRow)).toBeUndefined()
  })

  it('a PUT can turn the fallback on only with the opt-in marker or over a stored true', async () => {
    // R73: stored false + true + marker.
    const optInStored = await seedUser()
    await setPreferences(optInStored, { fallback: false })
    await upsertUserNotificationPreferences(
      optInStored,
      { preferredMedium: null, channelFallbackEnabled: true, channelFallbackOptIn: true },
      pool!
    )
    expect(await readPreferences(optInStored)).toMatchObject({ channel_fallback_enabled: true })

    // R73: no row + true + marker.
    const optInNew = await seedUser()
    await upsertUserNotificationPreferences(
      optInNew,
      { preferredMedium: null, channelFallbackEnabled: true, channelFallbackOptIn: true },
      pool!
    )
    expect(await readPreferences(optInNew)).toMatchObject({ channel_fallback_enabled: true })

    // R74: stored true + true + no marker + medium change.
    const storedTrue = await seedUser()
    await seedAccount(storedTrue, { medium: 'slack', verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(storedTrue, { fallback: true })
    await upsertUserNotificationPreferences(
      storedTrue,
      { preferredMedium: 'slack', channelFallbackEnabled: true },
      pool!
    )
    expect(await readPreferences(storedTrue)).toMatchObject({
      preferred_medium: 'slack',
      channel_fallback_enabled: true,
    })

    // R75: stored false + true + no marker → rejected, nothing written.
    const storedFalse = await seedUser()
    const storedFalseAccount = await seedAccount(storedFalse, {
      verifiedAt: '2026-01-01T00:00:00Z',
    })
    await seedAccount(storedFalse, { medium: 'slack', verifiedAt: '2026-01-02T00:00:00Z' })
    await setPreferences(storedFalse, {
      fallback: false,
      medium: 'telegram',
      accountId: storedFalseAccount.id,
    })
    const recordedFalse = await readPreferences(storedFalse)
    await expect(
      upsertUserNotificationPreferences(
        storedFalse,
        { preferredMedium: 'slack', preferredAccountId: null, channelFallbackEnabled: true },
        pool!
      )
    ).rejects.toThrow('channel_fallback_opt_in_required')
    expect(await readPreferences(storedFalse)).toEqual(recordedFalse)

    // R76: no row + true + no marker → rejected, no row created.
    const noRow = await seedUser()
    await expect(
      upsertUserNotificationPreferences(
        noRow,
        { preferredMedium: null, channelFallbackEnabled: true },
        pool!
      )
    ).rejects.toThrow('channel_fallback_opt_in_required')
    expect(await readPreferences(noRow)).toBeUndefined()

    // R77: false with and without the marker.
    const turnOffWithout = await seedUser()
    await setPreferences(turnOffWithout, { fallback: true })
    await upsertUserNotificationPreferences(
      turnOffWithout,
      { preferredMedium: null, channelFallbackEnabled: false },
      pool!
    )
    expect(await readPreferences(turnOffWithout)).toMatchObject({
      channel_fallback_enabled: false,
    })
    const turnOffWith = await seedUser()
    await setPreferences(turnOffWith, { fallback: true })
    await upsertUserNotificationPreferences(
      turnOffWith,
      { preferredMedium: null, channelFallbackEnabled: false, channelFallbackOptIn: true },
      pool!
    )
    expect(await readPreferences(turnOffWith)).toMatchObject({ channel_fallback_enabled: false })

    // R79: stored false + true + marker false → rejected.
    const markerFalse = await seedUser()
    await setPreferences(markerFalse, { fallback: false })
    const recordedMarkerFalse = await readPreferences(markerFalse)
    await expect(
      upsertUserNotificationPreferences(
        markerFalse,
        { preferredMedium: null, channelFallbackEnabled: true, channelFallbackOptIn: false },
        pool!
      )
    ).rejects.toThrow('channel_fallback_opt_in_required')
    expect(await readPreferences(markerFalse)).toEqual(recordedMarkerFalse)
  })

  it('the opt-in rule is decided on the row version committed by a concurrent writer', async () => {
    async function runCase(stored: boolean, concurrent: boolean) {
      const user = await seedUser()
      await setPreferences(user, { fallback: stored })
      const holder: PoolClient = await pool!.connect()
      const writer: PoolClient = await pool!.connect()
      try {
        const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
          .pid
        await holder.query('BEGIN')
        await holder.query(
          `UPDATE user_notification_preferences SET channel_fallback_enabled = $2 WHERE user_id = $1`,
          [user, concurrent]
        )
        const put = upsertUserNotificationPreferences(
          user,
          { preferredMedium: null, channelFallbackEnabled: true },
          writer
        ).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        )

        const deadline = Date.now() + 5_000
        let waiting = false
        while (!waiting) {
          if (Date.now() > deadline) {
            throw new Error(`PUT backend ${pid} never waited on a lock within 5 s`)
          }
          const activity = await pool!.query<{ wait_event_type: string | null }>(
            `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
            [pid]
          )
          waiting = activity.rows[0]?.wait_event_type === 'Lock'
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 25))
        }

        await holder.query('COMMIT')
        return { user, outcome: await put }
      } finally {
        holder.release()
        writer.release()
      }
    }

    const toFalse = await runCase(true, false)
    expect(toFalse.outcome.ok).toBe(false)
    expect(toFalse.outcome.ok ? null : String(toFalse.outcome.error)).toContain(
      'channel_fallback_opt_in_required'
    )
    expect(await readPreferences(toFalse.user)).toMatchObject({ channel_fallback_enabled: false })

    const toTrue = await runCase(false, true)
    expect(toTrue.outcome.ok).toBe(true)
    expect(await readPreferences(toTrue.user)).toMatchObject({ channel_fallback_enabled: true })
  })

  // ─── PUT case table (tests/contracts/notification-preferences-put-cases.json) ───

  let executedPutCases = 0

  function resolveAccountRef(value: unknown, refs: Map<string, string>): unknown {
    if (typeof value !== 'string' || !value.startsWith('@')) return value
    if (value === '@unknown') return randomUUID()
    const id = refs.get(value.slice(1))
    if (!id) throw new Error(`case table names an unknown account ref ${value}`)
    return id
  }

  async function readStoredRow(userId: string) {
    const row = await readPreferences(userId)
    if (!row) return null
    return {
      medium: row.preferred_medium,
      account: row.preferred_account_id,
      fallback: row.channel_fallback_enabled,
    }
  }

  it.each(putCases.map(testCase => [testCase.id, testCase] as const))(
    'PUT case table: %s',
    async (_id, testCase) => {
      const user = await seedUser()
      const refs = new Map<string, string>()
      for (const [index, active] of testCase.active.entries()) {
        const account = await seedAccount(user, {
          medium: active.medium,
          verifiedAt: `2026-01-0${index + 1}T00:00:00Z`,
        })
        refs.set(active.ref, account.id)
      }
      if (testCase.stored) {
        await setPreferences(user, {
          fallback: testCase.stored.fallback,
          medium: testCase.stored.medium,
          accountId: resolveAccountRef(testCase.stored.account, refs) as string | null,
        })
      }
      const body: Record<string, unknown> = { ...testCase.body }
      if ('preferredAccountId' in body) {
        body.preferredAccountId = resolveAccountRef(body.preferredAccountId, refs)
      }

      const before = await readStoredRow(user)
      const outcome = await upsertUserNotificationPreferences(user, body, pool!).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      )
      const after = await readStoredRow(user)

      if (testCase.expect.status === 200) {
        if (!outcome.ok) throw outcome.error
        const expected = testCase.expect
        expect(after).toEqual({
          medium: expected.stored.medium,
          account: resolveAccountRef(expected.stored.account, refs),
          fallback: expected.stored.fallback,
        })
        expect(outcome.value).toEqual({
          ...expected.view,
          preferredAccountId: resolveAccountRef(expected.view.preferredAccountId, refs),
        })
      } else {
        expect(outcome.ok).toBe(false)
        expect(outcome.ok ? null : (outcome.error as Error).message).toBe(testCase.expect.error)
        // The rejected request wrote nothing: the row (or its absence) is unchanged.
        expect(after).toEqual(before)
        expect(after).toEqual(
          testCase.stored
            ? {
                medium: testCase.stored.medium,
                account: resolveAccountRef(testCase.stored.account, refs),
                fallback: testCase.stored.fallback,
              }
            : null
        )
      }
      executedPutCases += 1
    }
  )

  it('PUT case table: every case of the table ran', () => {
    expect(putCases.length).toBeGreaterThan(0)
    expect(executedPutCases).toBe(putCases.length)
  })

  // ─── Absent fields under a concurrent writer ───────────────────────────

  it('a PUT that omits a field keeps the value a concurrent writer committed', async () => {
    const optInBody = { channelFallbackEnabled: true, channelFallbackOptIn: true }
    const mediumBody = { preferredMedium: 'slack' }

    // The first PUT runs inside an open transaction on `holder`; the second runs on
    // `writer` and must wait on that transaction's lock before the first commits.
    async function race(
      storedRow: boolean,
      first: Record<string, unknown>,
      second: Record<string, unknown>
    ) {
      const user = await seedUser()
      await seedAccount(user, { medium: 'telegram', verifiedAt: '2026-01-01T00:00:00Z' })
      await seedAccount(user, { medium: 'slack', verifiedAt: '2026-01-02T00:00:00Z' })
      if (storedRow) await setPreferences(user, { fallback: false, medium: 'telegram' })
      const holder: PoolClient = await pool!.connect()
      const writer: PoolClient = await pool!.connect()
      try {
        const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
          .pid
        await holder.query('BEGIN')
        await upsertUserNotificationPreferences(user, first, holder)
        const put = upsertUserNotificationPreferences(user, second, writer).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        )

        const deadline = Date.now() + 5_000
        let waiting = false
        while (!waiting) {
          if (Date.now() > deadline) {
            throw new Error(`PUT backend ${pid} never waited on a lock within 5 s`)
          }
          const activity = await pool!.query<{ wait_event_type: string | null }>(
            `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
            [pid]
          )
          waiting = activity.rows[0]?.wait_event_type === 'Lock'
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 25))
        }

        await holder.query('COMMIT')
        const outcome = await put
        if (!outcome.ok) throw outcome.error
        return { user, view: outcome.value }
      } finally {
        holder.release()
        writer.release()
      }
    }

    // R18: a stored row, both orders. R19: no row, both orders.
    for (const storedRow of [true, false]) {
      for (const [first, second] of [
        [optInBody, mediumBody],
        [mediumBody, optInBody],
      ] as const) {
        const { user, view } = await race(storedRow, first, second)
        expect(await readPreferences(user)).toMatchObject({
          preferred_medium: 'slack',
          channel_fallback_enabled: true,
        })
        expect(view).toMatchObject({ preferredMedium: 'slack', channelFallbackEnabled: true })
      }
    }
  })
})
