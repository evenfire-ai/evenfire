import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import {
  NOTIFICATION_CHANNEL_FALLBACK_DEFAULT_OFF_MIGRATION,
  applyNotificationChannelFallbackDefaultOff,
} from '../src/migrations/notificationChannelFallbackDefaultOff.js'
import { acknowledgeDesktopNotificationDelivery } from '../src/services/notificationAckService.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip
const HOST_REF = 'sandbox-recipes/fallback-default-off'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

describeRealPostgres('0161 notification channel fallback default off on real PostgreSQL', () => {
  const database = `fallback_default_off_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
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
      medium?: 'telegram' | 'slack'
      channel?: string | null
      verifiedAt?: string
      disabledAt?: string
    } = {}
  ): Promise<{ id: string; channel: string | null }> {
    const channel = options.channel === undefined ? `chat-${randomUUID()}` : options.channel
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_channel_id, communication_channel_ref,
          verified_at, disabled_at)
       VALUES ($1::uuid, $2, $3, $4, 'fixture-namespace/fixture-channel', $5::timestamptz,
               $6::timestamptz)
       RETURNING id`,
      [
        userId,
        options.medium ?? 'telegram',
        `provider-${randomUUID()}`,
        channel,
        options.verifiedAt ?? new Date().toISOString(),
        options.disabledAt ?? null,
      ]
    )
    return { id: result.rows[0]!.id, channel }
  }

  async function setPreferences(
    userId: string,
    values: { fallback: boolean; medium?: 'telegram' | 'slack' | null; accountId?: string | null }
  ): Promise<void> {
    await pool!.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
       VALUES ($1::uuid, $2, $3::uuid, $4)`,
      [userId, values.medium ?? null, values.accountId ?? null, values.fallback]
    )
  }

  async function seedSdkDelivery(
    userId: string,
    status: 'queued' | 'retrying' = 'queued'
  ): Promise<string> {
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO notification_deliveries
         (event_type, dedupe_key, audience, payload, status, attempts, next_attempt_at, expires_at)
       VALUES ('plugin_workload_sdk.notification', $1, $2::jsonb, $3::jsonb, $4,
               CASE WHEN $4 = 'retrying' THEN 1 ELSE 0 END,
               NOW() - INTERVAL '1 minute', NOW() + INTERVAL '1 hour')
       RETURNING id`,
      [
        `sdk-${randomUUID()}`,
        JSON.stringify({ userId }),
        JSON.stringify({ title: 'Fixture notification', body: 'Fixture body' }),
        status,
      ]
    )
    return result.rows[0]!.id
  }

  async function readDelivery(id: string) {
    const result = await pool!.query<{
      status: string
      attempts: number
      expires_at: Date | null
      delivered_medium: string | null
    }>(
      `SELECT status, attempts, expires_at, delivered_medium
         FROM notification_deliveries
        WHERE id = $1`,
      [id]
    )
    return result.rows[0]!
  }

  // An approval delivery the non-conversational approval arms route: the request
  // has no providerBinding, its trigger intent carries this suite's host ref, and
  // the delivery names the request (and, for approval.updated, its terminal status).
  async function seedApprovalDelivery(
    userId: string,
    eventType: 'approval.requested' | 'approval.updated'
  ): Promise<string> {
    const approvalRequestId = randomUUID()
    const requestStatus = eventType === 'approval.requested' ? 'pending' : 'approved'
    await pool!.query(
      `INSERT INTO workflow_approval_requests (
         id, recipe_namespace, recipe_name, expires_at, status,
         target_user_id, payload, idempotency_key
       ) VALUES ($1, 'sandbox-recipes', 'fallback-default-off', NOW() + INTERVAL '1 hour',
                 $2, $3, $4::jsonb, $5)`,
      [
        approvalRequestId,
        requestStatus,
        userId,
        JSON.stringify({ metadata: {} }),
        `fallback-default-off-approval-${approvalRequestId}`,
      ]
    )
    await pool!.query(
      `INSERT INTO workflow_approval_trigger_intents (
         approval_request_id, trigger_namespace, trigger_name, trigger_caller_key
       ) VALUES ($1, 'sandbox-recipes', 'fallback-default-off', $2)`,
      [approvalRequestId, HOST_REF]
    )
    const payload =
      eventType === 'approval.requested'
        ? { approvalRequestId }
        : { approvalRequestId, status: requestStatus }
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO notification_deliveries
         (event_type, dedupe_key, audience, payload, status, attempts, next_attempt_at, expires_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 'queued', 0,
               NOW() - INTERVAL '1 minute', NOW() + INTERVAL '1 hour')
       RETURNING id`,
      [eventType, `approval-${randomUUID()}`, JSON.stringify({ userId }), JSON.stringify(payload)]
    )
    return result.rows[0]!.id
  }

  async function readPreferenceRow(userId: string) {
    const result = await pool!.query<{
      preferred_medium: string | null
      preferred_account_id: string | null
      channel_fallback_enabled: boolean
      updated_at: string
    }>(
      `SELECT preferred_medium, preferred_account_id, channel_fallback_enabled,
              updated_at::text AS updated_at
         FROM user_notification_preferences
        WHERE user_id = $1`,
      [userId]
    )
    return result.rows[0]!
  }

  function claimTelegram(channels: Array<string | null>) {
    return claimNotificationDeliveries({
      medium: 'telegram',
      hostRef: HOST_REF,
      providerChannelIds: channels,
      db: pool!,
      adapter: null,
    })
  }

  it('a fresh database ends with channel_fallback_enabled DEFAULT false', async () => {
    const receipt = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM schema_migrations WHERE version = $1`,
      [NOTIFICATION_CHANNEL_FALLBACK_DEFAULT_OFF_MIGRATION]
    )
    expect(receipt.rows).toEqual([{ count: '1' }])

    const column = await pool!.query<{ column_default: string | null }>(
      `SELECT column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_notification_preferences'
          AND column_name = 'channel_fallback_enabled'`
    )
    expect(column.rows).toEqual([{ column_default: 'false' }])

    const userId = await seedUser()
    await pool!.query(`INSERT INTO user_notification_preferences (user_id) VALUES ($1::uuid)`, [
      userId,
    ])
    const stored = await pool!.query<{ channel_fallback_enabled: boolean }>(
      `SELECT channel_fallback_enabled FROM user_notification_preferences WHERE user_id = $1`,
      [userId]
    )
    expect(stored.rows).toEqual([{ channel_fallback_enabled: false }])
  })

  it('0161 turns every existing row off and keeps the stored medium', async () => {
    await pool!.query(
      `ALTER TABLE user_notification_preferences ALTER COLUMN channel_fallback_enabled SET DEFAULT true`
    )
    const noMedium = await seedUser()
    const slackNoAccount = await seedUser()
    const withAccount = await seedUser()
    const offSlackNoAccount = await seedUser()
    const account = await seedAccount(withAccount)
    await setPreferences(noMedium, { fallback: true })
    await setPreferences(slackNoAccount, { fallback: true, medium: 'slack' })
    await setPreferences(withAccount, { fallback: true, medium: 'telegram', accountId: account.id })
    await setPreferences(offSlackNoAccount, { fallback: false, medium: 'slack' })
    const users = [noMedium, slackNoAccount, withAccount, offSlackNoAccount]
    await pool!.query(
      `UPDATE user_notification_preferences
          SET updated_at = TIMESTAMPTZ '2026-01-02 03:04:05+00'
        WHERE user_id = ANY($1::uuid[])`,
      [users]
    )

    await applyNotificationChannelFallbackDefaultOff(pool!)

    const rows = await pool!.query<{
      user_id: string
      channel_fallback_enabled: boolean
      preferred_medium: string | null
      preferred_account_id: string | null
      updated_at: Date
    }>(
      `SELECT user_id, channel_fallback_enabled, preferred_medium, preferred_account_id, updated_at
         FROM user_notification_preferences
        WHERE user_id = ANY($1::uuid[])`,
      [users]
    )
    expect(rows.rows).toHaveLength(4)
    const byUser = new Map(rows.rows.map(row => [row.user_id, row]))
    for (const row of rows.rows) {
      expect(row.channel_fallback_enabled).toBe(false)
      expect(row.updated_at.toISOString()).toBe('2026-01-02T03:04:05.000Z')
    }
    expect(byUser.get(noMedium)).toMatchObject({
      preferred_medium: null,
      preferred_account_id: null,
    })
    expect(byUser.get(slackNoAccount)).toMatchObject({
      preferred_medium: 'slack',
      preferred_account_id: null,
    })
    expect(byUser.get(withAccount)).toMatchObject({
      preferred_medium: 'telegram',
      preferred_account_id: account.id,
    })
    expect(byUser.get(offSlackNoAccount)).toMatchObject({
      preferred_medium: 'slack',
      preferred_account_id: null,
    })

    const column = await pool!.query<{ column_default: string | null }>(
      `SELECT column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_notification_preferences'
          AND column_name = 'channel_fallback_enabled'`
    )
    expect(column.rows).toEqual([{ column_default: 'false' }])
  })

  it('initDb does not reset a later opt-in', async () => {
    const userId = await seedUser()
    await setPreferences(userId, { fallback: true })

    await initDb({ connect: () => pool!.connect() })

    const receipt = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM schema_migrations WHERE version = $1`,
      [NOTIFICATION_CHANNEL_FALLBACK_DEFAULT_OFF_MIGRATION]
    )
    expect(receipt.rows).toEqual([{ count: '1' }])
    const stored = await pool!.query<{ channel_fallback_enabled: boolean }>(
      `SELECT channel_fallback_enabled FROM user_notification_preferences WHERE user_id = $1`,
      [userId]
    )
    expect(stored.rows).toEqual([{ channel_fallback_enabled: true }])
  }, 120_000)

  it('the SDK channel claim returns only users who opted in', async () => {
    const userA = await seedUser()
    const userB = await seedUser()
    const userC = await seedUser()
    const accountA = await seedAccount(userA)
    const accountB = await seedAccount(userB)
    const accountC = await seedAccount(userC)
    await setPreferences(userB, { fallback: false })
    await setPreferences(userC, { fallback: true })
    const deliveryA = await seedSdkDelivery(userA)
    const deliveryB = await seedSdkDelivery(userB)
    const deliveryC = await seedSdkDelivery(userC)
    const expiresA = (await readDelivery(deliveryA)).expires_at
    const expiresB = (await readDelivery(deliveryB)).expires_at

    const claimed = await claimTelegram([accountA.channel, accountB.channel, accountC.channel])

    expect(claimed.map(row => [row.id, row.providerChannelId])).toEqual([
      [deliveryC, accountC.channel],
    ])
    expect(await readDelivery(deliveryC)).toMatchObject({ status: 'retrying', attempts: 1 })
    expect(await readDelivery(deliveryA)).toMatchObject({ status: 'queued', attempts: 0 })
    expect(await readDelivery(deliveryB)).toMatchObject({ status: 'queued', attempts: 0 })

    // A reset user's queued row stays in the state the Desktop stream selects:
    // queued and unexpired (notificationStreamService.ts:433-434).
    const afterA = await readDelivery(deliveryA)
    const afterB = await readDelivery(deliveryB)
    expect(afterA.expires_at?.toISOString()).toBe(expiresA?.toISOString())
    expect(afterB.expires_at?.toISOString()).toBe(expiresB?.toISOString())
    expect(afterA.expires_at!.getTime()).toBeGreaterThan(Date.now())
    expect(afterB.expires_at!.getTime()).toBeGreaterThan(Date.now())
  })

  it('an opted-in user with a preferred account is claimed on that account only; opted-out is not', async () => {
    const userD = await seedUser()
    const userE = await seedUser()
    const olderD = await seedAccount(userD, { verifiedAt: '2026-01-01T00:00:00Z' })
    const newerD = await seedAccount(userD, { verifiedAt: '2026-02-01T00:00:00Z' })
    const accountE = await seedAccount(userE)
    await setPreferences(userD, { fallback: true, accountId: olderD.id })
    await setPreferences(userE, { fallback: false, accountId: accountE.id })
    const deliveryD = await seedSdkDelivery(userD)
    const deliveryE = await seedSdkDelivery(userE)

    const claimed = await claimTelegram([olderD.channel, newerD.channel, accountE.channel])

    expect(claimed.map(row => [row.id, row.providerChannelId])).toEqual([
      [deliveryD, olderD.channel],
    ])
    expect(await readDelivery(deliveryE)).toMatchObject({ status: 'queued', attempts: 0 })
  })

  it('a queued SDK row of a reset user stays available to Desktop', async () => {
    const resetUser = await seedUser()
    const optedIn = await seedUser()
    const resetAccount = await seedAccount(resetUser)
    const optedInAccount = await seedAccount(optedIn)
    await setPreferences(resetUser, { fallback: false })
    await setPreferences(optedIn, { fallback: true })
    const resetDelivery = await seedSdkDelivery(resetUser)
    const optedInDelivery = await seedSdkDelivery(optedIn)
    const recordedExpiry = (await readDelivery(resetDelivery)).expires_at

    const claimed = await claimTelegram([resetAccount.channel, optedInAccount.channel])

    expect(claimed.map(row => row.id)).toEqual([optedInDelivery])
    const after = await readDelivery(resetDelivery)
    expect(after).toMatchObject({ status: 'queued', attempts: 0 })
    expect(after.expires_at?.toISOString()).toBe(recordedExpiry?.toISOString())
    expect(after.expires_at!.getTime()).toBeGreaterThan(Date.now())
  })

  it('a retrying SDK row of a reset user is acked by Desktop and not re-claimed', async () => {
    const resetUser = await seedUser()
    const optedIn = await seedUser()
    const resetAccount = await seedAccount(resetUser)
    const optedInAccount = await seedAccount(optedIn)
    await setPreferences(resetUser, { fallback: false })
    await setPreferences(optedIn, { fallback: true })
    const retrying = await seedSdkDelivery(resetUser, 'retrying')
    const optedInDelivery = await seedSdkDelivery(optedIn)

    const claimed = await claimTelegram([resetAccount.channel, optedInAccount.channel])

    expect(claimed.map(row => row.id)).toEqual([optedInDelivery])
    expect(await readDelivery(retrying)).toMatchObject({ status: 'retrying', attempts: 1 })

    await expect(
      acknowledgeDesktopNotificationDelivery(resetUser, retrying, pool!)
    ).resolves.toEqual({ status: 'acked' })
    expect(await readDelivery(retrying)).toMatchObject({
      status: 'sent',
      delivered_medium: 'desktop',
    })
  })

  // ─── SDK routing of the stored preferred medium ─────────────────────────
  // Every test of this group claims on Telegram: a claim on another medium needs a
  // provider workspace, which these fixtures do not set. Each claim lists only
  // the channels of the test's own users.

  it('a stored medium with an active account wins over a more recently verified medium', async () => {
    // Preconditions: one poll; no concurrent claim; one account per medium;
    // distinct verified_at values.
    const user = await seedUser()
    const telegram = await seedAccount(user, { verifiedAt: '2026-01-01T00:00:00Z' })
    const slack = await seedAccount(user, { medium: 'slack', verifiedAt: '2026-02-01T00:00:00Z' })
    await setPreferences(user, { fallback: true, medium: 'telegram' })
    const delivery = await seedSdkDelivery(user)

    const claimed = await claimTelegram([telegram.channel, slack.channel])

    expect(claimed.map(row => [row.id, row.medium])).toEqual([[delivery, 'telegram']])
  })

  it('without a stored medium the most recently verified medium is used', async () => {
    const userA = await seedUser()
    const userB = await seedUser()
    const slackA = await seedAccount(userA, {
      medium: 'slack',
      verifiedAt: '2026-01-01T00:00:00Z',
    })
    const telegramA = await seedAccount(userA, { verifiedAt: '2026-02-01T00:00:00Z' })
    const telegramB = await seedAccount(userB, { verifiedAt: '2026-01-01T00:00:00Z' })
    const slackB = await seedAccount(userB, {
      medium: 'slack',
      verifiedAt: '2026-02-01T00:00:00Z',
    })
    await setPreferences(userA, { fallback: true })
    await setPreferences(userB, { fallback: true })
    const deliveryA = await seedSdkDelivery(userA)
    const deliveryB = await seedSdkDelivery(userB)

    const claimed = await claimTelegram([
      slackA.channel,
      telegramA.channel,
      telegramB.channel,
      slackB.channel,
    ])

    // Liveness witness: the same call returned A's delivery.
    expect(claimed.map(row => [row.id, row.medium])).toEqual([[deliveryA, 'telegram']])
    expect(await readDelivery(deliveryB)).toMatchObject({ status: 'queued', attempts: 0 })
  })

  it('a stored medium with no active account of it is skipped', async () => {
    // Preconditions: one poll; no concurrent claim; one account per medium;
    // distinct verified_at values.
    const userC = await seedUser()
    const userD = await seedUser()
    const telegramC = await seedAccount(userC, { verifiedAt: '2026-01-01T00:00:00Z' })
    const telegramD = await seedAccount(userD, { verifiedAt: '2026-01-01T00:00:00Z' })
    // D's only Slack account is disabled and was verified after its Telegram account.
    const disabledSlackD = await seedAccount(userD, {
      medium: 'slack',
      verifiedAt: '2026-02-01T00:00:00Z',
      disabledAt: '2026-03-01T00:00:00Z',
    })
    await setPreferences(userC, { fallback: true, medium: 'slack' })
    await setPreferences(userD, { fallback: true, medium: 'slack' })
    const deliveryC = await seedSdkDelivery(userC)
    const deliveryD = await seedSdkDelivery(userD)
    const preferencesBefore = [await readPreferenceRow(userC), await readPreferenceRow(userD)]

    const claimed = await claimTelegram([
      telegramC.channel,
      telegramD.channel,
      disabledSlackD.channel,
    ])

    expect(
      claimed.map(row => [row.id, row.medium]).sort((a, b) => a[0]!.localeCompare(b[0]!))
    ).toEqual(
      [
        [deliveryC, 'telegram'],
        [deliveryD, 'telegram'],
      ].sort((a, b) => a[0]!.localeCompare(b[0]!))
    )
    // The claim does not write the stored row: the medium stays unbound.
    expect([await readPreferenceRow(userC), await readPreferenceRow(userD)]).toEqual(
      preferencesBefore
    )
    expect(preferencesBefore.map(row => row.preferred_medium)).toEqual(['slack', 'slack'])
  })

  it('a disabled preferred account stays strict', async () => {
    const userE = await seedUser()
    const userF = await seedUser()
    const disabledTelegramE = await seedAccount(userE, {
      verifiedAt: '2026-01-01T00:00:00Z',
      disabledAt: '2026-03-01T00:00:00Z',
    })
    const activeTelegramE = await seedAccount(userE, { verifiedAt: '2026-02-01T00:00:00Z' })
    const telegramF = await seedAccount(userF, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(userE, {
      fallback: true,
      medium: 'slack',
      accountId: disabledTelegramE.id,
    })
    await setPreferences(userF, { fallback: true })
    const deliveryE = await seedSdkDelivery(userE)
    const deliveryF = await seedSdkDelivery(userF)

    const claimed = await claimTelegram([
      disabledTelegramE.channel,
      activeTelegramE.channel,
      telegramF.channel,
    ])

    // Liveness witness: the same call returned F's delivery.
    expect(claimed.map(row => [row.id, row.medium])).toEqual([[deliveryF, 'telegram']])
    expect(await readDelivery(deliveryE)).toMatchObject({ status: 'queued', attempts: 0 })
  })

  it('an active account of the stored medium held by another user does not count', async () => {
    // Preconditions: one poll; no concurrent claim; one account per medium;
    // distinct verified_at values.
    const userG = await seedUser()
    const userH = await seedUser()
    const telegramG = await seedAccount(userG, { verifiedAt: '2026-01-01T00:00:00Z' })
    await seedAccount(userH, { medium: 'slack', verifiedAt: '2026-02-01T00:00:00Z' })
    await setPreferences(userG, { fallback: true, medium: 'slack' })
    const deliveryG = await seedSdkDelivery(userG)

    const claimed = await claimTelegram([telegramG.channel])

    expect(claimed.map(row => [row.id, row.medium])).toEqual([[deliveryG, 'telegram']])
  })

  it('the approval arms keep excluding a user whose stored medium has no active account', async () => {
    const userI = await seedUser()
    const telegramI = await seedAccount(userI, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(userI, { fallback: false, medium: 'slack' })
    const requested = await seedApprovalDelivery(userI, 'approval.requested')
    const updated = await seedApprovalDelivery(userI, 'approval.updated')

    const first = await claimTelegram([telegramI.channel])

    expect(first).toEqual([])
    expect(await readDelivery(requested)).toMatchObject({ status: 'queued', attempts: 0 })
    expect(await readDelivery(updated)).toMatchObject({ status: 'queued', attempts: 0 })

    // Liveness witness: the same fixture is claimed by the approval arms once
    // the stored medium no longer excludes it.
    await pool!.query(
      `UPDATE user_notification_preferences SET preferred_medium = NULL WHERE user_id = $1`,
      [userI]
    )
    const second = await claimTelegram([telegramI.channel])

    expect(second.map(row => row.id).sort()).toEqual([requested, updated].sort())
  })
})
