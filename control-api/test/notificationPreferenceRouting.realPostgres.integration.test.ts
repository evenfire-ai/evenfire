import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import {
  type ClaimedNotificationDelivery,
  claimNotificationDeliveries,
} from '../src/services/notificationDeliveryQueueService.js'
import {
  getUserNotificationPreferences,
  upsertUserNotificationPreferences,
} from '../src/services/userNotificationPreferencesService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// Routing order of the three preference-routed claim branches, and the
// preferences read and write rules, on real PostgreSQL. Every claim asserts
// the account it routed to through its provider channel id, which is unique
// per seeded account.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip
const HOST_REF = 'sandbox-recipes/preference-routing'

type Medium = 'telegram' | 'slack'
type Account = { id: string; channel: string; medium: Medium; workspace: string | null }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function routed(rows: ClaimedNotificationDelivery[]): Array<[string, string]> {
  return rows.map(row => [row.id, row.providerChannelId])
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
      id?: string
      disabled?: boolean
      workspace?: string
    }
  ): Promise<Account> {
    const medium = options.medium ?? 'telegram'
    const channel = `${medium}-chat-${randomUUID()}`
    const workspace = medium === 'slack' ? (options.workspace ?? `workspace-${randomUUID()}`) : null
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (id, user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, disabled_at)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2::uuid, $3, $4, $5, $6,
               'fixture-namespace/fixture-channel', $7::timestamptz,
               CASE WHEN $8::boolean THEN NOW() ELSE NULL END)
       RETURNING id`,
      [
        options.id ?? null,
        userId,
        medium,
        `provider-${randomUUID()}`,
        workspace,
        channel,
        options.verifiedAt,
        options.disabled ?? false,
      ]
    )
    return { id: result.rows[0]!.id, channel, medium, workspace }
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

  async function seedSdkDelivery(userId: string): Promise<string> {
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO notification_deliveries
         (event_type, dedupe_key, audience, payload, status, next_attempt_at, expires_at)
       VALUES ('plugin_workload_sdk.notification', $1, $2::jsonb, $3::jsonb, 'queued',
               NOW() - INTERVAL '1 minute', NOW() + INTERVAL '1 hour')
       RETURNING id`,
      [
        `sdk-${randomUUID()}`,
        JSON.stringify({ userId }),
        JSON.stringify({ title: 'Fixture notification', body: 'Fixture body' }),
      ]
    )
    return result.rows[0]!.id
  }

  async function seedApprovalDelivery(
    audience: { userId: string } | { teamId: string },
    eventType: 'approval.requested' | 'approval.updated'
  ): Promise<string> {
    const approvalRequestId = randomUUID()
    const requested = eventType === 'approval.requested'
    await pool!.query(
      `INSERT INTO workflow_approval_requests (
         id, recipe_namespace, recipe_name, expires_at, status,
         target_user_id, target_team_id, payload, idempotency_key
       ) VALUES ($1, 'sandbox-recipes', 'preference-routing', NOW() + INTERVAL '1 hour',
                 $2, $3::uuid, $4::uuid, '{}'::jsonb, $5)`,
      [
        approvalRequestId,
        requested ? 'pending' : 'approved',
        'userId' in audience ? audience.userId : null,
        'teamId' in audience ? audience.teamId : null,
        `preference-routing-${approvalRequestId}`,
      ]
    )
    await pool!.query(
      `INSERT INTO workflow_approval_trigger_intents (
         approval_request_id, trigger_namespace, trigger_name, trigger_caller_key
       ) VALUES ($1, 'sandbox-recipes', 'preference-routing', $2)`,
      [approvalRequestId, HOST_REF]
    )
    const payload = requested
      ? { approvalRequestId, recipeNamespace: 'sandbox-recipes', recipeName: 'preference-routing' }
      : {
          approvalRequestId,
          recipeNamespace: 'sandbox-recipes',
          recipeName: 'preference-routing',
          status: 'approved',
        }
    const result = await pool!.query<{ id: string }>(
      `INSERT INTO notification_deliveries
         (event_type, dedupe_key, audience, payload, status, next_attempt_at, expires_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 'queued',
               NOW() - INTERVAL '1 minute', NOW() + INTERVAL '1 hour')
       RETURNING id`,
      [eventType, `approval-${randomUUID()}`, JSON.stringify(audience), JSON.stringify(payload)]
    )
    return result.rows[0]!.id
  }

  async function readDeliveryStatus(id: string): Promise<string> {
    const result = await pool!.query<{ status: string }>(
      `SELECT status FROM notification_deliveries WHERE id = $1`,
      [id]
    )
    return result.rows[0]!.status
  }

  function claim(
    medium: Medium,
    accounts: Account[],
    options: { limit?: number; db?: DbClient } = {}
  ): Promise<ClaimedNotificationDelivery[]> {
    const workspaces = new Set(accounts.map(account => account.workspace).filter(Boolean))
    if (medium === 'slack' && workspaces.size !== 1) {
      throw new Error('a Slack claim in this file polls exactly one workspace')
    }
    return claimNotificationDeliveries({
      medium,
      hostRef: HOST_REF,
      providerChannelIds: accounts.map(account => account.channel),
      providerWorkspaceId: medium === 'slack' ? [...workspaces][0] : undefined,
      limit: options.limit,
      db: options.db ?? pool!,
    })
  }

  // ─── D10 routing order ────────────────────────────────────────────────

  it('an active preferred account receives the notification and no other account does', async () => {
    const user = await seedUser()
    const older = await seedAccount(user, { verifiedAt: '2026-01-01T00:00:00Z' })
    const newer = await seedAccount(user, { verifiedAt: '2026-02-01T00:00:00Z' })
    await setPreferences(user, { fallback: true, accountId: older.id })
    const delivery = await seedSdkDelivery(user)

    expect(routed(await claim('telegram', [older, newer]))).toEqual([[delivery, older.channel]])

    // The preferred account is an active Slack account: the Telegram reader
    // gets nothing for this user, the Slack reader gets it on that account.
    const slackUser = await seedUser()
    const telegram = await seedAccount(slackUser, { verifiedAt: '2026-03-01T00:00:00Z' })
    const slack = await seedAccount(slackUser, {
      medium: 'slack',
      verifiedAt: '2026-01-01T00:00:00Z',
    })
    await setPreferences(slackUser, { fallback: true, accountId: slack.id })
    const slackDelivery = await seedSdkDelivery(slackUser)

    expect(await claim('telegram', [telegram])).toEqual([])
    expect(routed(await claim('slack', [slack]))).toEqual([[slackDelivery, slack.channel]])
  })

  it('an unusable preferred account routes to the most recently verified account', async () => {
    const user = await seedUser()
    const tOld = await seedAccount(user, { verifiedAt: '2026-01-01T00:00:00Z' })
    const tNew = await seedAccount(user, { verifiedAt: '2026-02-01T00:00:00Z' })
    const disabled = await seedAccount(user, { verifiedAt: '2026-03-01T00:00:00Z', disabled: true })
    await setPreferences(user, { fallback: true, accountId: disabled.id })
    const delivery = await seedSdkDelivery(user)

    expect(routed(await claim('telegram', [tOld, tNew]))).toEqual([[delivery, tNew.channel]])

    // The stored id is another user's active account (reassigned).
    const recipient = await seedUser()
    const other = await seedUser()
    const rOld = await seedAccount(recipient, { verifiedAt: '2026-01-01T00:00:00Z' })
    const rNew = await seedAccount(recipient, { verifiedAt: '2026-02-01T00:00:00Z' })
    const foreign = await seedAccount(other, { verifiedAt: '2026-04-01T00:00:00Z' })
    await setPreferences(recipient, { fallback: true, accountId: foreign.id })
    const recipientDelivery = await seedSdkDelivery(recipient)

    const claimed = await claim('telegram', [rOld, rNew, foreign])
    expect(routed(claimed)).toEqual([[recipientDelivery, rNew.channel]])
    const channels = claimed.map(row => row.providerChannelId)
    expect(channels).not.toContain(foreign.channel)
    expect(channels).not.toContain(rOld.channel)
  })

  it('an unusable preferred account ignores the stored medium; a NULL account follows the medium while it has an active account', async () => {
    // Case 1 (tier 2): the stored medium has an active account, but the
    // preferred account is disabled, so routing goes to N(u).
    const user = await seedUser()
    const slack = await seedAccount(user, { medium: 'slack', verifiedAt: '2026-01-01T00:00:00Z' })
    const newest = await seedAccount(user, { verifiedAt: '2026-02-01T00:00:00Z' })
    const disabled = await seedAccount(user, {
      medium: 'slack',
      verifiedAt: '2026-01-15T00:00:00Z',
      disabled: true,
    })
    await setPreferences(user, { fallback: true, medium: 'slack', accountId: disabled.id })
    const delivery = await seedSdkDelivery(user)

    expect(await claim('slack', [slack])).toEqual([])
    expect(routed(await claim('telegram', [newest]))).toEqual([[delivery, newest.channel]])

    // Case 2 (tier 3 / tier 4): no preferred account, stored medium Slack.
    const second = await seedUser()
    const secondSlack = await seedAccount(second, {
      medium: 'slack',
      verifiedAt: '2026-01-01T00:00:00Z',
    })
    const secondNewest = await seedAccount(second, { verifiedAt: '2026-02-01T00:00:00Z' })
    await setPreferences(second, { fallback: true, medium: 'slack' })

    const first = await seedSdkDelivery(second)
    expect(await claim('telegram', [secondNewest])).toEqual([])
    expect(routed(await claim('slack', [secondSlack]))).toEqual([[first, secondSlack.channel]])

    await setAccountDisabled(secondSlack.id, true)
    const whileDisabled = await seedSdkDelivery(second)
    expect(routed(await claim('telegram', [secondNewest]))).toEqual([
      [whileDisabled, secondNewest.channel],
    ])

    await setAccountDisabled(secondSlack.id, false)
    const reEnabled = await seedSdkDelivery(second)
    expect(await claim('telegram', [secondNewest])).toEqual([])
    expect(routed(await claim('slack', [secondSlack]))).toEqual([[reEnabled, secondSlack.channel]])
  })

  it('a NULL preferred account with a preferred medium keeps routing to that medium', async () => {
    const user = await seedUser()
    const slackA = await seedAccount(user, { medium: 'slack', verifiedAt: '2026-01-01T00:00:00Z' })
    const telegram = await seedAccount(user, { verifiedAt: '2026-03-01T00:00:00Z' })
    await setPreferences(user, { fallback: true, medium: 'slack' })

    const first = await seedSdkDelivery(user)
    expect(await claim('telegram', [telegram])).toEqual([])
    expect(routed(await claim('slack', [slackA]))).toEqual([[first, slackA.channel]])

    // A second active Slack account in the same workspace: still the medium.
    const slackB = await seedAccount(user, {
      medium: 'slack',
      verifiedAt: '2026-02-01T00:00:00Z',
      workspace: slackA.workspace!,
    })
    const second = await seedSdkDelivery(user)
    expect(await claim('telegram', [telegram])).toEqual([])
    const claimed = await claim('slack', [slackA, slackB])
    expect(claimed.map(row => row.id)).toEqual([second])
    expect([slackA.channel, slackB.channel]).toContain(claimed[0]!.providerChannelId)
  })

  it('a preferred medium with no active account routes to the most recently verified account; a user with no active account gets nothing', async () => {
    const userF = await seedUser()
    const fOld = await seedAccount(userF, { verifiedAt: '2026-01-01T00:00:00Z' })
    const fNew = await seedAccount(userF, { verifiedAt: '2026-02-01T00:00:00Z' })
    await seedAccount(userF, {
      medium: 'slack',
      verifiedAt: '2026-03-01T00:00:00Z',
      disabled: true,
    })
    await setPreferences(userF, { fallback: true, medium: 'slack' })
    const deliveryF = await seedSdkDelivery(userF)

    const userG = await seedUser()
    const gAccount = await seedAccount(userG, {
      verifiedAt: '2026-01-01T00:00:00Z',
      disabled: true,
    })
    await setPreferences(userG, { fallback: true })
    const deliveryG = await seedSdkDelivery(userG)

    expect(routed(await claim('telegram', [fOld, fNew, gAccount]))).toEqual([
      [deliveryF, fNew.channel],
    ])
    expect(await readDeliveryStatus(deliveryG)).toBe('queued')
  })

  it('approval.requested without a conversational origin is delivered when the stored preference points at nothing active', async () => {
    // Recipient: fallback explicitly off (every user after 0161), stored
    // medium Slack with no active Slack account, two Telegram accounts.
    const recipient = await seedUser()
    const rOld = await seedAccount(recipient, { verifiedAt: '2026-01-01T00:00:00Z' })
    const rNew = await seedAccount(recipient, { verifiedAt: '2026-02-01T00:00:00Z' })
    await setPreferences(recipient, { fallback: false, medium: 'slack' })
    const recipientDelivery = await seedApprovalDelivery(
      { userId: recipient },
      'approval.requested'
    )

    // Control user 1: no preferences row, one account.
    const control1 = await seedUser()
    const c1 = await seedAccount(control1, { verifiedAt: '2026-01-01T00:00:00Z' })
    const control1Delivery = await seedApprovalDelivery({ userId: control1 }, 'approval.requested')

    // Control user 2: no preferences row, two Telegram accounts.
    const control2 = await seedUser()
    const c2Old = await seedAccount(control2, { verifiedAt: '2026-01-01T00:00:00Z' })
    const c2New = await seedAccount(control2, { verifiedAt: '2026-02-01T00:00:00Z' })
    const control2Delivery = await seedApprovalDelivery({ userId: control2 }, 'approval.requested')

    // Team case: one member stranded, one member valid.
    const teamId = randomUUID()
    await pool!.query(`INSERT INTO teams (id, name) VALUES ($1, 'Preference Routing Team')`, [
      teamId,
    ])
    const stranded = await seedUser()
    const valid = await seedUser()
    const strandedAccount = await seedAccount(stranded, { verifiedAt: '2026-01-01T00:00:00Z' })
    const validAccount = await seedAccount(valid, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(stranded, { fallback: false, medium: 'slack' })
    for (const member of [stranded, valid]) {
      await pool!.query(
        `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
        [teamId, member]
      )
    }
    const teamDelivery = await seedApprovalDelivery({ teamId }, 'approval.requested')

    const claimed = await claim('telegram', [
      rOld,
      rNew,
      c1,
      c2Old,
      c2New,
      strandedAccount,
      validAccount,
    ])

    const byDelivery = new Map<string, string[]>()
    for (const row of claimed) {
      byDelivery.set(row.id, [...(byDelivery.get(row.id) ?? []), row.providerChannelId])
    }
    expect(byDelivery.get(recipientDelivery)).toEqual([rNew.channel])
    expect(byDelivery.get(control1Delivery)).toEqual([c1.channel])
    expect(byDelivery.get(control2Delivery)).toEqual([c2New.channel])
    const teamChannels = byDelivery.get(teamDelivery)
    expect(teamChannels).toHaveLength(1)
    expect([strandedAccount.channel, validAccount.channel]).toContain(teamChannels![0])
    expect(claimed).toHaveLength(4)
  })

  it('approval.updated for the same case is delivered when the stored preference points at nothing active', async () => {
    const recipient = await seedUser()
    const rOld = await seedAccount(recipient, { verifiedAt: '2026-01-01T00:00:00Z' })
    const rNew = await seedAccount(recipient, { verifiedAt: '2026-02-01T00:00:00Z' })
    await setPreferences(recipient, { fallback: false, medium: 'slack' })
    const delivery = await seedApprovalDelivery({ userId: recipient }, 'approval.updated')

    expect(routed(await claim('telegram', [rOld, rNew]))).toEqual([[delivery, rNew.channel]])
  })

  it('a tie on verified_at routes to the account with the greatest id', async () => {
    const user = await seedUser()
    const [lowerId, greaterId] = [randomUUID(), randomUUID()].sort()
    const sameTime = '2026-02-01T00:00:00Z'
    // Insert the greater id first so physical order does not favour it.
    const greater = await seedAccount(user, { id: greaterId!, verifiedAt: sameTime })
    const lower = await seedAccount(user, { id: lowerId!, verifiedAt: sameTime })
    await setPreferences(user, { fallback: true })
    for (let index = 0; index < 5; index += 1) await seedSdkDelivery(user)

    const channels: string[] = []
    for (let call = 0; call < 5; call += 1) {
      const claimed = await claim('telegram', [lower, greater], { limit: 1 })
      expect(claimed).toHaveLength(1)
      channels.push(claimed[0]!.providerChannelId)
    }
    expect(channels).toEqual(Array(5).fill(greater.channel))
  })

  it('the most recently verified account is used even when only an older account of the reader medium is polled', async () => {
    const user = await seedUser()
    const tOld = await seedAccount(user, { verifiedAt: '2026-01-01T00:00:00Z' })
    await seedAccount(user, { verifiedAt: '2026-02-01T00:00:00Z' }) // not polled
    await setPreferences(user, { fallback: true })
    const delivery = await seedSdkDelivery(user)

    const witness = await seedUser()
    const witnessAccount = await seedAccount(witness, { verifiedAt: '2026-01-01T00:00:00Z' })
    await setPreferences(witness, { fallback: true })
    const witnessDelivery = await seedSdkDelivery(witness)

    expect(routed(await claim('telegram', [tOld, witnessAccount]))).toEqual([
      [witnessDelivery, witnessAccount.channel],
    ])
    expect(await readDeliveryStatus(delivery)).toBe('queued')

    // N(u) is Slack; an older Telegram account is polled.
    const slackUser = await seedUser()
    const slackOldTelegram = await seedAccount(slackUser, { verifiedAt: '2026-01-01T00:00:00Z' })
    const slackNewest = await seedAccount(slackUser, {
      medium: 'slack',
      verifiedAt: '2026-02-01T00:00:00Z',
    })
    await setPreferences(slackUser, { fallback: true })
    const slackDelivery = await seedSdkDelivery(slackUser)

    expect(await claim('telegram', [slackOldTelegram])).toEqual([])
    expect(routed(await claim('slack', [slackNewest]))).toEqual([
      [slackDelivery, slackNewest.channel],
    ])
  })

  it('logs the claim plan', async () => {
    const captured: Array<{ text: string; values: unknown[] }> = []
    const recorder = {
      query: (text: string, values: unknown[]) => {
        captured.push({ text, values })
        return pool!.query(text, values)
      },
    } as unknown as DbClient
    const user = await seedUser()
    const account = await seedAccount(user, { verifiedAt: '2026-01-01T00:00:00Z' })
    await claim('telegram', [account], { db: recorder })
    expect(captured).toHaveLength(1)

    const plan = await pool!.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN ${captured[0]!.text}`,
      captured[0]!.values
    )
    const lines = plan.rows.map(row => row['QUERY PLAN'])
    expect(lines.length).toBeGreaterThan(0)
    process.stdout.write(`claim plan (K2 evidence):\n${lines.join('\n')}\n`)
  })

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
