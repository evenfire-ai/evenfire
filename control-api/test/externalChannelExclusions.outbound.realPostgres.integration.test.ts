import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import { enqueueApprovalRequestedNotification } from '../src/services/notificationEmitter.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import {
  type McpHostControlClaims,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { fakeSlackChannelCluster, slackSpec } from './helpers/fakeSlackChannelCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// What reaches a person excluded from the external channels, and what their
// buttons still do: the approval buttons and the notifications of Slack.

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

const SANDBOX_NS = 'sandbox-recipes'
const CALLER = `${SANDBOX_NS}/caller-fixture`
const HOST = 'agent-a'
const WORKSPACE = 'T0FIXTURE1'
const CONVERSATION = 'C0FIXTURE1'
const CHANNEL_REF = 'channels/slack-fixture'
const REFUSED = {
  result: { ok: false, status: 403, error: 'medium_identity_not_verified' },
  eventResult: 'unverified_medium',
}

type Person = { userId: string; slackId: string }

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('approvals of a person excluded from the external channels', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let cluster: ReturnType<typeof fakeSlackChannelCluster>
  let excluded: Person
  let other: Person

  async function createApprover(slackId: string): Promise<Person> {
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`${slackId.toLowerCase()}@fixture.example.test`]
    )
    const userId = user.rows[0]!.id
    await pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      HOST,
    ])
    await pool.query(
      `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
       VALUES ($1, $2, 'recipe')`,
      [userId, SANDBOX_NS]
    )
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin)
       VALUES ($1, 'slack', $2, $3, 'email')`,
      [userId, WORKSPACE, slackId]
    )
    return { userId, slackId }
  }

  /** A pending approval of the person, with its notification waiting in the queue. */
  async function createApproval({ userId }: Person): Promise<{ id: string; deliveryId: string }> {
    const payload = {
      message: 'Approve the recipe run',
      metadata: {
        workflowTrigger: {
          providerBinding: {
            medium: 'slack',
            providerChannelId: CONVERSATION,
            providerWorkspaceId: WORKSPACE,
            communicationChannelRef: CHANNEL_REF,
          },
        },
      },
    }
    const approval = await pool.query<{ id: string; expires_at: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4)
       RETURNING id, expires_at`,
      [SANDBOX_NS, userId, JSON.stringify(payload), `idem-${randomUUID()}`]
    )
    const { id, expires_at: expiresAt } = approval.rows[0]!
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, $2, 'recipe', $3)`,
      [id, SANDBOX_NS, CALLER]
    )
    await enqueueApprovalRequestedNotification(pool as unknown as DbClient, {
      approvalRequestId: id,
      recipeNamespace: SANDBOX_NS,
      recipeName: 'recipe',
      targetUserId: userId,
      payload,
      expiresAt,
    })
    const delivery = await pool.query<{ id: string }>(
      `SELECT id FROM notification_deliveries WHERE dedupe_key = $1`,
      [`${id}:approval.requested`]
    )
    return { id, deliveryId: delivery.rows[0]!.id }
  }

  /** The person presses Approve on a new approval of theirs. */
  async function pressApprove(person: Person) {
    const approval = await createApproval(person)
    const claims = jwt.decode(
      issueMcpHostControlJwt(SANDBOX_NS, 'caller-fixture', [CALLER], {
        scopes: ['workflow:approval:resolve'],
      }).token
    ) as McpHostControlClaims
    const providerEventId = `slack:${WORKSPACE}:${CONVERSATION}:${randomUUID()}`
    const result = await recordProviderApprovalDecision({
      serviceUrl: null,
      approvalRequestId: approval.id,
      mediumIdentity: {
        medium: 'slack',
        providerUserId: person.slackId,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: CONVERSATION,
        providerTarget: {
          communicationChannelAlias: createHash('sha256')
            .update(CHANNEL_REF)
            .digest('hex')
            .slice(0, 16),
        },
      },
      providerEventId,
      decision: 'approve',
      caller: { ...claims, hostRefs: [CALLER, HOST] },
      gateway: cluster.gateway as never,
      note: null,
    })
    const event = await pool.query<{ result: string | null }>(
      `SELECT result FROM workflow_approval_provider_events WHERE provider_event_id = $1`,
      [providerEventId]
    )
    const status = await pool.query<{ status: string }>(
      `SELECT status FROM workflow_approval_requests WHERE id = $1`,
      [approval.id]
    )
    return {
      result,
      eventResult: event.rows[0]?.result ?? null,
      status: status.rows[0]!.status,
    }
  }

  async function exclude({ userId }: Person, workspaceId: string): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_exclusions (user_id, scope_kind, provider_scope_id)
       VALUES ($1, 'slack_workspace', $2)`,
      [userId, workspaceId]
    )
  }

  /** What the removal of a person does to their links, beside the exclusion. */
  async function endLinks({ userId }: Person): Promise<void> {
    const ended = await pool.query(
      `UPDATE external_channel_identities
          SET disabled_at = now(), disabled_reason = 'admin_removal' WHERE user_id = $1`,
      [userId]
    )
    expect(ended.rowCount).toBe(1)
  }

  function claim() {
    return claimNotificationDeliveries({
      medium: 'slack',
      adapter: slackChannelMediumAdapter,
      communicationChannelRef: CHANNEL_REF,
      providerWorkspaceId: WORKSPACE,
      hostRef: CALLER,
      limit: 10,
    })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ece_outbound_${randomBytes(6).toString('hex')}`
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
    await pool.query(
      `TRUNCATE users, external_channel_identities, workflow_approval_medium_accounts,
         notification_deliveries CASCADE`
    )
    excluded = await createApprover('U0EXCLUDED')
    other = await createApprover('U0OTHER')
    cluster = fakeSlackChannelCluster()
    const [namespace, name] = CHANNEL_REF.split('/') as [string, string]
    cluster.addChannel(
      name,
      { ...slackSpec({ flag: false, secret: 'secret-fixture' }), access: { mode: 'workspace' } },
      namespace
    )
  })

  it('the button of an excluded person decides nothing, even while the link is active', async () => {
    const accepted = { result: { ok: true }, status: 'approved' }
    await expect(pressApprove(excluded)).resolves.toMatchObject(accepted)
    await exclude(excluded, 'T0FIXTURE2')
    await expect(pressApprove(excluded)).resolves.toMatchObject(accepted)

    await exclude(excluded, WORKSPACE)
    await expect(pressApprove(excluded)).resolves.toEqual({ ...REFUSED, status: 'pending' })
    await expect(pressApprove(other)).resolves.toMatchObject(accepted)
  })

  it('the button of an excluded person whose link ended decides nothing', async () => {
    await exclude(excluded, WORKSPACE)
    await endLinks(excluded)

    await expect(pressApprove(excluded)).resolves.toEqual({ ...REFUSED, status: 'pending' })
    await expect(pressApprove(other)).resolves.toMatchObject({
      result: { ok: true },
      status: 'approved',
    })
  })

  // The claim reads links only: the removal ends them together with the
  // exclusion, and that is what stops the notifications.
  it('no notification of an excluded person whose link ended is delivered', async () => {
    const before = await createApproval(excluded)
    expect((await claim()).map(row => row.id)).toEqual([before.deliveryId])

    await exclude(excluded, WORKSPACE)
    await endLinks(excluded)
    await createApproval(excluded)
    const delivered = await createApproval(other)
    expect((await claim()).map(row => row.id)).toEqual([delivered.deliveryId])
  })
})
