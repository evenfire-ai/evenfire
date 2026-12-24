import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import {
  acknowledgeNotificationDelivery,
  claimNotificationDeliveries,
  claimUserBoundNotificationDeliveries,
  failNotificationDelivery,
} from '../src/services/notificationDeliveryQueueService.js'
import {
  enqueueApprovalRequestedNotification,
  enqueueApprovalUpdatedNotification,
  enqueuePluginWorkloadSdkNotification,
} from '../src/services/notificationEmitter.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { admittedSender } from './helpers/admittedSender.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// On real PostgreSQL: projected account rows, written by the Slack sender
// resolve, in the notification claims.
// - The Slack plugin-notification claim reaches only
//   code-confirmed conversations of the polled CommunicationChannel; the
//   Telegram claim branches give the base results for the same fixtures.
// - A projected row is never a user's default delivery
//   target in the Telegram default-medium subqueries or the user-bound claim.
// Every case calls the claim services directly, never the Slack claim route.

const routeTestState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = routeTestState.databasePool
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

const CALLER = 'sandbox-recipes/r1'
const WORKSPACE = 'T0PROJECTED1'
const HOST = 'host-fixture'
const NS = 'channels'
const BOT_TOKEN = 'xoxb-fixture-token'

type Binding = { medium: string; providerChannelId: string; providerWorkspaceId?: string }
type ClaimRow = {
  id: string
  medium: string
  providerUserId: string
  providerChannelId: string | null
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

function claimed(rows: ClaimRow[]): ClaimRow[] {
  return rows
    .map(row => ({
      id: row.id,
      medium: row.medium,
      providerUserId: row.providerUserId,
      providerChannelId: row.providerChannelId,
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

function expected(rows: ClaimRow[]): ClaimRow[] {
  return [...rows].sort((left, right) => left.id.localeCompare(right.id))
}

describeRealPostgres('Projected account rows in the notification claims (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let previousDesktopFirst: boolean
  let previousRoot: string
  let closeSlack: (() => Promise<void>) | undefined
  const emails = new Map<string, string>()

  beforeAll(async () => {
    // Slack Web API fake for the resolve service: auth.test answers the
    // workspace, users.info answers the sender's email from `emails`. It is
    // started and closed in the file's only hooks, beside the database.
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid')
      if (url.pathname === '/api/auth.test') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-oauth-scopes': 'users:read,users:read.email',
        })
        res.end(JSON.stringify({ ok: true, user_id: 'U0BOT1', team_id: WORKSPACE }))
        return
      }
      if (url.pathname === '/api/users.info') {
        const user = url.searchParams.get('user') ?? ''
        const email = emails.get(user)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            user: { id: user, team_id: WORKSPACE, profile: email ? { email } : {} },
          })
        )
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    closeSlack = () => new Promise(resolve => server.close(() => resolve()))
    const { port } = server.address() as AddressInfo
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`

    adminPool = new Pool({ connectionString: adminUrl })
    database = `ndq_projected_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    // Desktop-first holds a plugin notification for the desktop grace window
    // (notificationEmitter.ts next_attempt_at); with it off the delivery is
    // claimable at once, as after the grace window ends.
    previousDesktopFirst = config.notificationsDesktopFirstEnabled
    config.notificationsDesktopFirstEnabled = false
  })

  afterAll(async () => {
    try {
      config.notificationsDesktopFirstEnabled = previousDesktopFirst
      config.workflowApprovalSlackApiRoot = previousRoot
      await closeSlack?.()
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

  async function insertUser(email: string): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'claim fixture')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
    return id
  }

  // The plugin branch of the claim escalates only for a user whose preferences
  // row has channel_fallback_enabled = true (opt-in). NULL preferences keep the
  // claim's default medium choice. The four columns exist at the base SHA too.
  async function optInChannelFallback(userId: string): Promise<void> {
    await pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, preferred_medium, preferred_account_id, channel_fallback_enabled)
       VALUES ($1::uuid, NULL, NULL, true)`,
      [userId]
    )
  }

  // Columns that exist at the base SHA too, so the Telegram fixtures run
  // unchanged there. `projected` keeps its default (false).
  async function insertAccount(input: {
    userId: string
    medium: 'telegram' | 'slack'
    providerUserId: string
    providerChannelId: string
    providerWorkspaceId?: string
    communicationChannelRef?: string
    hoursAgo: number
  }): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6,
               now() - make_interval(hours => $7::int),
               now() - make_interval(hours => $7::int),
               now() - make_interval(hours => $7::int))
       RETURNING id`,
      [
        input.userId,
        input.medium,
        input.providerUserId,
        input.providerWorkspaceId ?? null,
        input.providerChannelId,
        input.communicationChannelRef ?? null,
        input.hoursAgo,
      ]
    )
    return rows[0]!.id
  }

  async function createApproval(input: {
    userId: string
    binding: Binding | null
    status?: string
  }): Promise<string> {
    const payload = approvalPayload(input.binding)
    const result = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ('sandbox-recipes', 'r1', now() + INTERVAL '1 hour', $1, $2, $3, $4)
       RETURNING id`,
      [input.status ?? 'pending', input.userId, JSON.stringify(payload), `idem-${randomUUID()}`]
    )
    const approvalRequestId = result.rows[0]!.id
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, 'sandbox-recipes', 'r1', $2)`,
      [approvalRequestId, CALLER]
    )
    return approvalRequestId
  }

  function approvalPayload(binding: Binding | null) {
    return {
      message: 'Approve the recipe run',
      metadata: binding ? { workflowTrigger: { providerBinding: binding } } : {},
    }
  }

  /** The one delivery a producer wrote under `dedupeKey`. */
  async function producedDelivery(dedupeKey: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [dedupeKey]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }

  // The approval service's producer writes the delivery, with the approval's
  // expiry and metadata.
  async function requestedDelivery(userId: string, binding: Binding | null): Promise<string> {
    const approvalRequestId = await createApproval({ userId, binding })
    const approval = await pool.query<{ expires_at: string }>(
      `SELECT expires_at FROM workflow_approval_requests WHERE id = $1`,
      [approvalRequestId]
    )
    await enqueueApprovalRequestedNotification(pool as unknown as DbClient, {
      approvalRequestId,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'r1',
      targetUserId: userId,
      payload: approvalPayload(binding),
      expiresAt: approval.rows[0]!.expires_at,
    })
    return producedDelivery(`${approvalRequestId}:approval.requested`)
  }

  async function updatedDelivery(userId: string, binding: Binding | null): Promise<string> {
    const approvalRequestId = await createApproval({ userId, binding, status: 'approved' })
    await enqueueApprovalUpdatedNotification(pool as unknown as DbClient, {
      approvalRequestId,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'r1',
      targetUserId: userId,
      status: 'approved',
    })
    return producedDelivery(`${approvalRequestId}:approval.updated:approved`)
  }

  // The workflow_runs trigger writes the delivery when the run reaches a
  // final phase.
  async function runCompletedDelivery(userId: string, binding: Binding): Promise<string> {
    const approvalRequestId = await createApproval({ userId, binding, status: 'consumed' })
    const run = await pool.query<{ run_id: string }>(
      `INSERT INTO workflow_runs
         (recipe_namespace, recipe_name, phase, actor_type, trigger_source, approval_request_id)
       VALUES ('sandbox-recipes', 'r1', 'Running', 'user', 'onDemand', $1)
       RETURNING run_id`,
      [approvalRequestId]
    )
    await pool.query(`UPDATE workflow_runs SET phase = 'Succeeded' WHERE run_id = $1`, [
      run.rows[0]!.run_id,
    ])
    return producedDelivery(`workflow.run.completed:${run.rows[0]!.run_id}:Succeeded`)
  }

  // The real producer (enqueuePluginWorkloadSdkNotification) writes the row.
  async function pluginDelivery(userId: string): Promise<string> {
    const notificationId = randomUUID()
    await enqueuePluginWorkloadSdkNotification(pool as unknown as DbClient, {
      notificationId,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'r1',
      callerRef: CALLER,
      eventType: 'recipe.notice',
      userRef: userId,
      title: 'Fixture notice',
      body: 'Fixture body',
    })
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [`${notificationId}:plugin_workload_sdk.notification`]
    )
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }

  function claimTelegram(chatIds: string[]) {
    return claimNotificationDeliveries({
      medium: 'telegram',
      providerChannelIds: chatIds,
      hostRef: CALLER,
      limit: 20,
      adapter: null,
    })
  }

  describe('Telegram', () => {
    beforeEach(async () => {
      // Base tables only: this block also runs on the base SHA (the base oracle).
      await pool.query(
        `TRUNCATE notification_deliveries, workflow_runs, workflow_approval_trigger_intents,
                  workflow_approval_requests, workflow_approval_medium_accounts,
                  user_notification_preferences, user_agents, users CASCADE`
      )
    })

    it('Telegram: every claim branch gives the base result for the same fixtures', async () => {
      const userId = await insertUser('telegram-approver@example.test')
      await optInChannelFallback(userId)
      await insertAccount({
        userId,
        medium: 'telegram',
        providerUserId: '700001',
        providerChannelId: '700001',
        hoursAgo: 1,
      })
      const binding: Binding = { medium: 'telegram', providerChannelId: '-100700001' }
      const boundRequested = await requestedDelivery(userId, binding)
      const boundUpdated = await updatedDelivery(userId, binding)
      const boundCompleted = await runCompletedDelivery(userId, binding)
      const requested = await requestedDelivery(userId, null)
      const updated = await updatedDelivery(userId, null)
      const plugin = await pluginDelivery(userId)

      const rows = await claimTelegram(['-100700001', '700001'])

      expect(claimed(rows)).toEqual(
        expected([
          {
            id: boundRequested,
            medium: 'telegram',
            providerUserId: '700001',
            providerChannelId: '-100700001',
          },
          {
            id: boundUpdated,
            medium: 'telegram',
            providerUserId: '700001',
            providerChannelId: '-100700001',
          },
          {
            id: boundCompleted,
            medium: 'telegram',
            providerUserId: '700001',
            providerChannelId: '-100700001',
          },
          {
            id: requested,
            medium: 'telegram',
            providerUserId: '700001',
            providerChannelId: '700001',
          },
          {
            id: updated,
            medium: 'telegram',
            providerUserId: '700001',
            providerChannelId: '700001',
          },
          { id: plugin, medium: 'telegram', providerUserId: '700001', providerChannelId: '700001' },
        ])
      )
    })
  })

  describe('Slack projected rows', () => {
    const channels = new Map<string, string[]>()

    // CommunicationChannel double: the CC's
    // `spec.hostRef` equals the target's `hostRef`, and an absent CC is a
    // rejection with statusCode 404.
    const gateway = {
      async getResource(plural: string, name: string, namespace: string) {
        const users = channels.get(`${namespace}/${name}`)
        if (plural !== 'communicationchannels' || !users) throw notFound()
        return {
          metadata: { name, namespace },
          spec: {
            hostRef: HOST,
            credentialsSecretRef: { name: `cc-${name}-credentials` },
            slackSettings: { workspaceId: WORKSPACE },
            access: { users },
          },
        }
      },
      async getSecret() {
        return { data: { 'slack-bot-token': Buffer.from(BOT_TOKEN).toString('base64') } }
      },
      async listResource() {
        return []
      },
    } as unknown as K8sGateway

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                  notification_deliveries, workflow_runs, workflow_approval_trigger_intents,
                  workflow_approval_requests, workflow_approval_medium_accounts,
                  workflow_approval_medium_challenges, user_notification_preferences,
                  user_agents, users CASCADE`
      )
      emails.clear()
      channels.clear()
    })

    function addChannel(name: string, users: string[]): string {
      channels.set(`${NS}/${name}`, users)
      return `${NS}/${name}`
    }

    // The projected row comes from the real resolve service. The module is loaded
    // here, not at the top of the file, so the Telegram block above runs
    // unchanged on the base SHA, where this module does not exist.
    async function resolve(sender: string, channelName: string, conversation: string) {
      const { resolveExternalChannelSender } =
        await import('../src/services/externalChannelIdentityService.js')
      return resolveExternalChannelSender(
        {
          providerUserId: sender,
          providerWorkspaceId: WORKSPACE,
          providerDirectoryUserId: null,
          serviceUrl: null,
          providerChannelId: conversation,
          providerChannelType: conversation.startsWith('D') ? 'im' : 'channel',
          providerTarget: {
            hostRef: HOST,
            communicationChannelNamespace: NS,
            communicationChannelName: channelName,
          },
        },
        { gateway },
        slackChannelMediumAdapter
      )
    }

    async function codeLink(
      userId: string,
      sender: string,
      channelName: string,
      conversation: string
    ) {
      const session = await createMediumLinkSession({
        userId,
        medium: 'slack',
        providerWorkspaceId: WORKSPACE,
        communicationChannelRef: `${NS}/${channelName}`,
      })
      return confirmMediumLinkSessionFromReader({
        nonce: session.nonce,
        identity: {
          medium: 'slack',
          providerUserId: sender,
          providerWorkspaceId: WORKSPACE,
          providerChannelId: conversation,
          communicationChannelRef: `${NS}/${channelName}`,
        },
        adapter: slackChannelMediumAdapter,
      })
    }

    async function insertCodeIdentity(userId: string, sender: string, hoursAgo: number) {
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin, created_at)
         VALUES ($1, 'slack', $2, $3, 'code', now() - make_interval(hours => $4::int))`,
        [userId, WORKSPACE, sender, hoursAgo]
      )
    }

    async function slackRows(userId: string) {
      const { rows } = await pool.query<{
        provider_channel_id: string
        communication_channel_ref: string
        projected: boolean
      }>(
        `SELECT provider_channel_id, communication_channel_ref, projected
           FROM workflow_approval_medium_accounts
          WHERE user_id = $1 AND medium = 'slack' AND disabled_at IS NULL
          ORDER BY created_at`,
        [userId]
      )
      return rows
    }

    // The projected row of (user, conversation): projected, verified_at equal to
    // updated_at, and newer on both columns than every other row of the user.
    async function expectNewestProjectedRow(userId: string, conversation: string) {
      const { rows } = await pool.query<{
        projected: boolean
        same_stamp: boolean
        newest: boolean
      }>(
        `SELECT x.projected,
                x.verified_at = x.updated_at AS same_stamp,
                NOT EXISTS (
                  SELECT 1 FROM workflow_approval_medium_accounts o
                   WHERE o.user_id = x.user_id AND o.id <> x.id
                     AND (o.verified_at >= x.verified_at OR o.updated_at >= x.updated_at)
                ) AS newest
           FROM workflow_approval_medium_accounts x
          WHERE x.user_id = $1 AND x.provider_channel_id = $2 AND x.disabled_at IS NULL`,
        [userId, conversation]
      )
      expect(rows).toEqual([{ projected: true, same_stamp: true, newest: true }])
    }

    function claimSlack(ref: string) {
      return claimNotificationDeliveries({
        medium: 'slack',
        communicationChannelRef: ref,
        providerWorkspaceId: WORKSPACE,
        hostRef: CALLER,
        limit: 20,
        adapter: slackChannelMediumAdapter,
      })
    }

    it('Slack: a plugin notification goes to the code-confirmed conversation, never to a projected row', async () => {
      const ana = await insertUser('ana@example.test')
      const bob = await insertUser('bob@example.test')
      const carol = await insertUser('carol@example.test')
      await optInChannelFallback(ana)
      await optInChannelFallback(bob)
      await optInChannelFallback(carol)
      const refA = addChannel('slack-a', [ana])
      const refB = addChannel('slack-b', [ana, bob, carol])
      emails.set('U0ANA1', 'ana@example.test')
      emails.set('U0CAROL1', 'carol@example.test')

      // Resolve in channel A first, so the projected row is ana's oldest row
      // of ref A; then a code confirm in her DM through ref A; then a resolve
      // through ref B (identity hit, a second projected row).
      await expect(resolve('U0ANA1', 'slack-a', 'C0CHANA1')).resolves.toEqual(
        admittedSender(ana, 'slack-a')
      )
      expect(await codeLink(ana, 'U0ANA1', 'slack-a', 'D0ANADM1')).toMatchObject({ ok: true })
      await expect(resolve('U0ANA1', 'slack-b', 'C0CHANB1')).resolves.toEqual(
        admittedSender(ana, 'slack-b')
      )
      expect(await codeLink(bob, 'U0BOB1', 'slack-b', 'D0BOBDM1')).toMatchObject({ ok: true })
      // Carol is resolved by email through ref B: the projected row is her
      // only row.
      await expect(resolve('U0CAROL1', 'slack-b', 'C0CHANB2')).resolves.toEqual(
        admittedSender(carol, 'slack-b')
      )

      // A projected row alone: never claimed. Bob's code-confirmed row is
      // claimed in the same poll, and carol's delivery stays queued.
      const forCarol = await pluginDelivery(carol)
      const firstControl = await pluginDelivery(bob)
      expect(claimed(await claimSlack(refB))).toEqual([
        {
          id: firstControl,
          medium: 'slack',
          providerUserId: 'U0BOB1',
          providerChannelId: 'D0BOBDM1',
        },
      ])
      const { rows: carolStatus } = await pool.query<{ status: string }>(
        `SELECT status FROM notification_deliveries WHERE id = $1`,
        [forCarol]
      )
      expect(carolStatus).toEqual([{ status: 'queued' }])
      expect(await slackRows(carol)).toEqual([
        { provider_channel_id: 'C0CHANB2', communication_channel_ref: refB, projected: true },
      ])

      // Both rows under the polled ref: claimed once, to the code-confirmed DM.
      const first = await pluginDelivery(ana)
      expect(claimed(await claimSlack(refA))).toEqual([
        { id: first, medium: 'slack', providerUserId: 'U0ANA1', providerChannelId: 'D0ANADM1' },
      ])
      // The rows behind that claim: the projected channel row is ana's oldest
      // row of ref A.
      expect(await slackRows(ana)).toEqual([
        { provider_channel_id: 'C0CHANA1', communication_channel_ref: refA, projected: true },
        { provider_channel_id: 'D0ANADM1', communication_channel_ref: refA, projected: false },
        { provider_channel_id: 'C0CHANB1', communication_channel_ref: refB, projected: true },
      ])

      // Ana's only row under ref B is projected: not claimed through ref B.
      // Bob's code-confirmed row is claimed in the same poll; ana's delivery
      // is then claimed through ref A, to her DM.
      const second = await pluginDelivery(ana)
      const control = await pluginDelivery(bob)
      expect(claimed(await claimSlack(refB))).toEqual([
        { id: control, medium: 'slack', providerUserId: 'U0BOB1', providerChannelId: 'D0BOBDM1' },
      ])
      expect(claimed(await claimSlack(refA))).toEqual([
        { id: second, medium: 'slack', providerUserId: 'U0ANA1', providerChannelId: 'D0ANADM1' },
      ])

      // A code confirm in that channel: the row stops being projected and the
      // channel receives the notification, as at base.
      expect(await codeLink(ana, 'U0ANA1', 'slack-b', 'C0CHANB1')).toMatchObject({ ok: true })
      const third = await pluginDelivery(ana)
      expect(claimed(await claimSlack(refB))).toEqual([
        { id: third, medium: 'slack', providerUserId: 'U0ANA1', providerChannelId: 'C0CHANB1' },
      ])
      expect(await slackRows(ana)).toEqual([
        { provider_channel_id: 'C0CHANA1', communication_channel_ref: refA, projected: true },
        { provider_channel_id: 'D0ANADM1', communication_channel_ref: refA, projected: false },
        { provider_channel_id: 'C0CHANB1', communication_channel_ref: refB, projected: false },
      ])

      // Witness for carol's queued delivery above: once her row is
      // code-confirmed, the same delivery is claimed through ref B. Her opt-in
      // is seeded, so only the projected state of her row kept it out.
      expect(await codeLink(carol, 'U0CAROL1', 'slack-b', 'C0CHANB2')).toMatchObject({ ok: true })
      expect(claimed(await claimSlack(refB))).toEqual([
        {
          id: forCarol,
          medium: 'slack',
          providerUserId: 'U0CAROL1',
          providerChannelId: 'C0CHANB2',
        },
      ])
    })

    it('the Telegram default-medium subqueries ignore a newer projected Slack row', async () => {
      const u = await insertUser('u-telegram@example.test')
      await optInChannelFallback(u)
      addChannel('slack-b', [u])
      await insertCodeIdentity(u, 'U0USER1', 2)
      await insertAccount({
        userId: u,
        medium: 'slack',
        providerUserId: 'U0USER1',
        providerWorkspaceId: WORKSPACE,
        providerChannelId: 'D0USERDM1',
        communicationChannelRef: `${NS}/slack-a`,
        hoursAgo: 2,
      })
      await insertAccount({
        userId: u,
        medium: 'telegram',
        providerUserId: '700101',
        providerChannelId: '700101',
        hoursAgo: 1,
      })

      // One delivery per default-medium subquery, keyed by event type so a
      // missing row names the subquery that dropped it.
      async function threeDeliveries() {
        const requested = await requestedDelivery(u, null)
        const updated = await updatedDelivery(u, null)
        const plugin = await pluginDelivery(u)
        return [
          { eventType: 'approval.requested', id: requested },
          { eventType: 'approval.updated', id: updated },
          { eventType: 'plugin_workload_sdk.notification', id: plugin },
        ].map(row => ({
          ...row,
          medium: 'telegram',
          providerUserId: '700101',
          providerChannelId: '700101',
        }))
      }

      function byEventType(rows: Array<ClaimRow & { eventType: string }>) {
        return rows
          .map(row => ({
            eventType: row.eventType,
            id: row.id,
            medium: row.medium,
            providerUserId: row.providerUserId,
            providerChannelId: row.providerChannelId,
          }))
          .sort((left, right) => left.eventType.localeCompare(right.eventType))
      }

      const without = await threeDeliveries()
      expect(byEventType(await claimTelegram(['700101']))).toEqual(without)

      await expect(resolve('U0USER1', 'slack-b', 'C0USERCH1')).resolves.toEqual(
        admittedSender(u, 'slack-b')
      )
      await expectNewestProjectedRow(u, 'C0USERCH1')

      const withRow = await threeDeliveries()
      const rows = await claimTelegram(['700101'])
      expect(byEventType(rows)).toEqual(withRow)
      expect(rows).toHaveLength(3)
    })

    it('the plugin claim skips a stored Slack medium whose only active Slack row is projected', async () => {
      // Loaded here for the same reason as resolve: externalChannelIdentityService
      // does not exist on the base SHA the Telegram block runs against.
      const { disableCommunicationChannelAccounts } =
        await import('../src/services/externalChannelIdentityService.js')
      const { upsertUserNotificationPreferences } =
        await import('../src/services/userNotificationPreferencesService.js')
      const u = await insertUser('u-stored-slack@example.test')
      const w = await insertUser('w-stored-control@example.test')
      addChannel('slack-b', [u])
      await insertCodeIdentity(u, 'U0STORED1', 3)
      await insertAccount({
        userId: u,
        medium: 'slack',
        providerUserId: 'U0STORED1',
        providerWorkspaceId: WORKSPACE,
        providerChannelId: 'D0STORED1',
        communicationChannelRef: `${NS}/slack-a`,
        hoursAgo: 2,
      })
      await insertAccount({
        userId: u,
        medium: 'telegram',
        providerUserId: '700301',
        providerChannelId: '700301',
        hoursAgo: 3,
      })
      // The real writer accepts 'slack' only while a code-confirmed Slack row is active.
      expect(
        await upsertUserNotificationPreferences(u, {
          preferredMedium: 'slack',
          channelFallbackEnabled: true,
          channelFallbackOptIn: true,
        })
      ).toMatchObject({ preferredMedium: 'slack', channelFallbackEnabled: true })
      await insertCodeIdentity(w, 'U0WSTORE1', 2)
      await insertAccount({
        userId: w,
        medium: 'slack',
        providerUserId: 'U0WSTORE1',
        providerWorkspaceId: WORKSPACE,
        providerChannelId: 'D0WSTORE1',
        communicationChannelRef: `${NS}/slack-b`,
        hoursAgo: 2,
      })
      await optInChannelFallback(w)
      await expect(resolve('U0STORED1', 'slack-b', 'C0STORED1')).resolves.toEqual(
        admittedSender(u, 'slack-b')
      )
      await expectNewestProjectedRow(u, 'C0STORED1')

      // With the code-confirmed row active, the stored Slack medium wins.
      const d1 = await pluginDelivery(u)
      expect(claimed(await claimSlack(`${NS}/slack-a`))).toEqual([
        { id: d1, medium: 'slack', providerUserId: 'U0STORED1', providerChannelId: 'D0STORED1' },
      ])

      // CommunicationChannel slack-a is deleted through the real producer. The
      // projected row of slack-b stays, and so does the stored medium.
      await expect(disableCommunicationChannelAccounts(`${NS}/slack-a`)).resolves.toBe(1)
      expect(await slackRows(u)).toEqual([
        {
          provider_channel_id: 'C0STORED1',
          communication_channel_ref: `${NS}/slack-b`,
          projected: true,
        },
      ])
      const prefs = await pool.query<{
        preferred_medium: string | null
        preferred_account_id: string | null
      }>(
        `SELECT preferred_medium, preferred_account_id
           FROM user_notification_preferences WHERE user_id = $1`,
        [u]
      )
      expect(prefs.rows).toEqual([{ preferred_medium: 'slack', preferred_account_id: null }])

      const d2 = await pluginDelivery(u)
      const dw = await pluginDelivery(w)
      // The Slack poll claims w's delivery (the poll ran) and never u's projected row.
      expect(claimed(await claimSlack(`${NS}/slack-b`))).toEqual([
        { id: dw, medium: 'slack', providerUserId: 'U0WSTORE1', providerChannelId: 'D0WSTORE1' },
      ])
      // A stored medium whose only active row is projected is skipped, so the
      // delivery goes to the user's code-confirmed Telegram account.
      expect(claimed(await claimTelegram(['700301']))).toEqual([
        { id: d2, medium: 'telegram', providerUserId: '700301', providerChannelId: '700301' },
      ])
    })

    it('the user-bound claim neither targets nor prefers a projected row', async () => {
      const u = await insertUser('u-bound@example.test')
      const v = await insertUser('v-email@example.test')
      const w = await insertUser('w-control@example.test')
      addChannel('slack-a', [v])
      addChannel('slack-b', [u])
      emails.set('U0VEMAIL1', 'v-email@example.test')
      await insertCodeIdentity(u, 'U0UBOUND1', 2)
      await insertAccount({
        userId: u,
        medium: 'slack',
        providerUserId: 'U0UBOUND1',
        providerWorkspaceId: WORKSPACE,
        providerChannelId: 'D0UBOUND1',
        communicationChannelRef: `${NS}/slack-a`,
        hoursAgo: 2,
      })
      await insertAccount({
        userId: u,
        medium: 'telegram',
        providerUserId: '700201',
        providerChannelId: '700201',
        hoursAgo: 1,
      })
      await insertCodeIdentity(w, 'U0WCTRL1', 2)
      await insertAccount({
        userId: w,
        medium: 'slack',
        providerUserId: 'U0WCTRL1',
        providerWorkspaceId: WORKSPACE,
        providerChannelId: 'D0WCTRL1',
        communicationChannelRef: `${NS}/slack-a`,
        hoursAgo: 2,
      })

      async function claimRound() {
        const forU = await requestedDelivery(u, null)
        const forV = await requestedDelivery(v, null)
        const forW = await requestedDelivery(w, null)
        const slack = await claimUserBoundNotificationDeliveries({
          medium: 'slack',
          providerWorkspaceId: null,
          limit: 20,
        })
        const telegram = await claimUserBoundNotificationDeliveries({
          medium: 'telegram',
          providerWorkspaceId: null,
          limit: 20,
        })
        // V's delivery is claimed by neither poll; W's (Slack) and U's
        // (Telegram) are the witnesses that both claims ran.
        expect(claimed(slack)).toEqual([
          { id: forW, medium: 'slack', providerUserId: 'U0WCTRL1', providerChannelId: 'D0WCTRL1' },
        ])
        expect(claimed(telegram)).toEqual([
          { id: forU, medium: 'telegram', providerUserId: '700201', providerChannelId: '700201' },
        ])
        expect([...slack, ...telegram].map(row => row.mcpHostRef)).toEqual([CALLER, CALLER])
        const { rows } = await pool.query<{ status: string }>(
          `SELECT status FROM notification_deliveries WHERE id = $1`,
          [forV]
        )
        expect(rows).toEqual([{ status: 'queued' }])
      }

      await claimRound()

      await expect(resolve('U0UBOUND1', 'slack-b', 'C0UBOUND1')).resolves.toEqual(
        admittedSender(u, 'slack-b')
      )
      await expect(resolve('U0VEMAIL1', 'slack-a', 'C0VEMAIL1')).resolves.toEqual(
        admittedSender(v, 'slack-a')
      )
      await expectNewestProjectedRow(u, 'C0UBOUND1')
      await expectNewestProjectedRow(v, 'C0VEMAIL1')
      expect(await slackRows(v)).toEqual([
        {
          provider_channel_id: 'C0VEMAIL1',
          communication_channel_ref: `${NS}/slack-a`,
          projected: true,
        },
      ])

      await claimRound()
    })

    it('Slack: ack and fail of a plugin delivery are refused when the only row of the claimed channel is projected', async () => {
      const userId = await insertUser(`s8-${randomUUID()}@fixture.example.test`)
      await optInChannelFallback(userId)
      const ref = `${NS}/slack-s8`
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at, projected)
         VALUES ($1, 'slack', 'U0S8', $2, 'D0S8', $3, now(), true)`,
        [userId, WORKSPACE, ref]
      )
      const delivery = await pluginDelivery(userId)
      // A claim through the channel, as the claim UPDATE records it.
      await pool.query(
        `UPDATE notification_deliveries
            SET status = 'retrying', attempts = 1,
                next_attempt_at = now() + INTERVAL '30 seconds',
                claimed_medium = 'slack', claimed_communication_channel_ref = $2
          WHERE id = $1`,
        [delivery, ref]
      )
      const state = async () =>
        (
          await pool.query<{ status: string; attempts: number }>(
            `SELECT status, attempts FROM notification_deliveries WHERE id = $1`,
            [delivery]
          )
        ).rows[0]
      const owns = vi.fn(async (_ref: string) => true)
      const values = {
        id: delivery,
        medium: 'slack',
        providerUserId: 'U0S8',
        providerChannelId: 'D0S8',
        providerWorkspaceId: WORKSPACE,
        hostRef: HOST,
        ownsCommunicationChannel: owns,
        adapter: slackChannelMediumAdapter,
      }

      expect(await acknowledgeNotificationDelivery(values)).toBe(false)
      expect(await failNotificationDelivery(values)).toBe(false)
      expect(owns.mock.calls).toEqual([[ref], [ref]])
      for (const result of owns.mock.results) await expect(result.value).resolves.toBe(true)
      expect(await state()).toEqual({ status: 'retrying', attempts: 1 })

      // Witness: once the row is code-confirmed, the same ack succeeds.
      await pool.query(
        `UPDATE workflow_approval_medium_accounts SET projected = false WHERE user_id = $1::uuid`,
        [userId]
      )
      expect(await acknowledgeNotificationDelivery(values)).toBe(true)
      expect(await state()).toMatchObject({ status: 'sent' })
    })
  })
})
