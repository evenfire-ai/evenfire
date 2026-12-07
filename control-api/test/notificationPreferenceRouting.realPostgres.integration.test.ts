import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { initDb } from '../src/db.js'
import {
  getUserNotificationPreferences,
  upsertUserNotificationPreferences,
} from '../src/services/userNotificationPreferencesService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// The preferences read and write rules on real PostgreSQL.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

type Medium = 'telegram' | 'slack'
type Account = { id: string; medium: Medium }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('notification preference routing on real PostgreSQL', () => {
  const database = `preference_routing_${randomBytes(6).toString('hex')}`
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

  // ─── Preferences read (X6) and write (X12) ────────────────────────────

  it('reports no preferred medium when it has no active account, and reports it again when one is connected', async () => {
    const user = await seedUser()
    const slack = await seedAccount(user, { medium: 'slack', verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(user, { fallback: false, medium: 'slack' })

    await setAccountDisabled(slack.id, true)
    expect(await getUserNotificationPreferences(user, pool!)).toMatchObject({
      preferredMedium: null,
    })

    await setAccountDisabled(slack.id, false)
    expect(await getUserNotificationPreferences(user, pool!)).toMatchObject({
      preferredMedium: 'slack',
    })
  })

  it('reports no preferred account when it is disabled or belongs to another user', async () => {
    const disabledUser = await seedUser()
    const disabled = await seedAccount(disabledUser, {
      verifiedAt: '2026-01-01T00:00:00Z',
      disabled: true,
    })
    await setPreferences(disabledUser, { fallback: false, accountId: disabled.id })
    expect(await getUserNotificationPreferences(disabledUser, pool!)).toMatchObject({
      preferredAccountId: null,
    })

    const reassignedUser = await seedUser()
    const other = await seedUser()
    const foreign = await seedAccount(other, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(reassignedUser, { fallback: false, accountId: foreign.id })
    expect(await getUserNotificationPreferences(reassignedUser, pool!)).toMatchObject({
      preferredAccountId: null,
    })

    const ownUser = await seedUser()
    const own = await seedAccount(ownUser, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(ownUser, { fallback: false, medium: 'slack', accountId: own.id })
    expect(await getUserNotificationPreferences(ownUser, pool!)).toMatchObject({
      preferredMedium: null,
      preferredAccountId: own.id,
    })
  })

  it('a PUT that echoes what the GET reported succeeds for a user whose stored medium is unusable', async () => {
    const user = await seedUser()
    const slack = await seedAccount(user, {
      medium: 'slack',
      verifiedAt: '2026-01-01T00:00:00Z',
      disabled: true,
    })
    await setPreferences(user, { fallback: false, medium: 'slack' })

    const reported = await getUserNotificationPreferences(user, pool!)
    expect(reported.preferredMedium).toBeNull()
    await expect(
      upsertUserNotificationPreferences(
        user,
        {
          preferredMedium: reported.preferredMedium,
          channelFallbackEnabled: true,
          channelFallbackOptIn: true,
        },
        pool!
      )
    ).resolves.toMatchObject({ channelFallbackEnabled: true })
    expect(await readPreferences(user)).toMatchObject({
      preferred_medium: null,
      channel_fallback_enabled: true,
    })

    await setAccountDisabled(slack.id, false)
    expect(await getUserNotificationPreferences(user, pool!)).toMatchObject({
      preferredMedium: null,
    })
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
})
