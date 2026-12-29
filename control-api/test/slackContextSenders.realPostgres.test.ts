import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { slackAuthTest } from '../src/services/slackAuthTest.js'
import { classifySlackContextSenders } from '../src/services/slackContextSenders.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from './helpers/fakeSlackChannelCluster.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// C6 S14 (R25, R26) and S30 (R60): the members query of the Slack context
// sender classification on real PostgreSQL. The receiving channel's bot
// identity comes from a stubbed auth.test; the rows are real.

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
vi.mock('../src/services/slackAuthTest.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/slackAuthTest.js')>()
  return { ...actual, slackAuthTest: vi.fn() }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const WORKSPACE = 'T0FIXTURE1'
const OTHER_WORKSPACE = 'T0FIXTURE2'
const HOST = 'agent-a'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('Slack context senders members on real PostgreSQL (S14, S30)', () => {
  let adminPool: Pool
  let pool: Pool
  const database = `slack_context_senders_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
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
    await pool.query('DELETE FROM external_channel_identities')
    await pool.query('DELETE FROM workflow_approval_medium_accounts')
  })

  async function insertUser(label: string): Promise<string> {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO users(id, email, name) VALUES ($1, $2, 'context senders fixture')`,
      [id, `${label}-${id}@example.test`]
    )
    return id
  }

  async function retireUser(userId: string): Promise<void> {
    const retirer = await insertUser('retirer')
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO desktop_user_retirement_operations(
         actor_type, actor_desktop_user_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('platform_user', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture retirement')
       RETURNING id`,
      [retirer, userId]
    )
    await pool.query(
      `UPDATE users
          SET lifecycle_state = 'retired', retired_at = now(),
              retirement_reason = 'fixture retirement', retired_by_type = 'platform_user',
              retired_by_desktop_user_id = $2, retirement_operation_id = $3
        WHERE id = $1`,
      [userId, retirer, operation.rows[0]!.id]
    )
  }

  async function linkIdentity(
    userId: string,
    providerAccountId: string,
    options: { scope?: string; disabled?: boolean } = {}
  ): Promise<void> {
    await pool.query(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, disabled_at, disabled_reason)
       VALUES ($1, 'slack', $2, $3, 'code',
               CASE WHEN $4::boolean THEN now() END,
               CASE WHEN $4::boolean THEN 'user_unlink' END)`,
      [userId, options.scope ?? WORKSPACE, providerAccountId, options.disabled === true]
    )
  }

  async function addAccountRow(
    userId: string,
    providerUserId: string,
    options: { workspace?: string; disabled?: boolean } = {}
  ): Promise<void> {
    await pool.query(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, disabled_at)
       VALUES ($1, 'slack', $2, $3, 'D0FIXTURE1', 'channels/elsewhere', now(),
               CASE WHEN $4::boolean THEN now() END)`,
      [userId, providerUserId, options.workspace ?? WORKSPACE, options.disabled === true]
    )
  }

  function receivingChannelCluster() {
    const cluster = fakeSlackChannelCluster()
    const token = fixtureBotToken('receiving')
    cluster.addChannel('receiving', slackSpec({ flag: true, secret: 'receiving-credentials' }))
    cluster.addSlackSecret('receiving-credentials', token)
    vi.mocked(slackAuthTest).mockImplementation(async called =>
      called === token
        ? { ok: true, teamId: WORKSPACE, userId: 'U0THISBOT', scopes: null }
        : { ok: false, providerError: 'invalid_auth' }
    )
    return cluster.gateway as unknown as K8sGateway
  }

  async function classify(senderIds: string[]) {
    return classifySlackContextSenders(
      { receivingChannelRef: 'channels/receiving', providerWorkspaceId: WORKSPACE, senderIds },
      { gateway: receivingChannelCluster() }
    )
  }

  it('R25, R26: members are active links and active account rows of the workspace, of active users', async () => {
    const active = await insertUser('active')
    await linkIdentity(active, 'U0ACTIVE')
    const otherWorkspace = await insertUser('other-workspace')
    await linkIdentity(otherWorkspace, 'U0OTHERWS', { scope: OTHER_WORKSPACE })
    await addAccountRow(otherWorkspace, 'U0OTHERWS', { workspace: OTHER_WORKSPACE })
    const disabled = await insertUser('disabled')
    await linkIdentity(disabled, 'U0DISABLED', { disabled: true })
    await addAccountRow(disabled, 'U0DISABLED', { disabled: true })
    const retired = await insertUser('retired')
    await linkIdentity(retired, 'U0RETIRED')
    await addAccountRow(retired, 'U0RETIRED')
    await retireUser(retired)
    const accountOnly = await insertUser('account-only')
    await addAccountRow(accountOnly, 'U0ACCOUNT')
    const senderIds = ['U0ACTIVE', 'U0OTHERWS', 'U0DISABLED', 'U0RETIRED', 'U0ACCOUNT', 'U0NOBODY']

    const result = await classify(senderIds)

    expect(result).toEqual({
      ok: true,
      answer: {
        members: ['U0ACTIVE', 'U0ACCOUNT'],
        thisBot: null,
        evenfireBots: [],
        readableExternalBots: [],
      },
    })
    if (!result.ok) throw new Error('classification refused')
    for (const list of [
      result.answer.members,
      result.answer.evenfireBots,
      result.answer.readableExternalBots,
    ]) {
      expect(list.every(id => senderIds.includes(id))).toBe(true)
    }
    // No read writes a link.
    const identities = await pool.query(
      'SELECT count(*)::int AS n FROM external_channel_identities'
    )
    expect(identities.rows[0]).toEqual({ n: 4 })
  })

  it('R25: the same account linked in another workspace only is not a member of this one', async () => {
    const user = await insertUser('two-workspaces')
    await linkIdentity(user, 'U0SHARED', { scope: OTHER_WORKSPACE })
    const witness = await insertUser('witness')
    await linkIdentity(witness, 'U0WITNESS')

    const result = await classify(['U0SHARED', 'U0WITNESS'])

    expect(result).toMatchObject({ ok: true, answer: { members: ['U0WITNESS'] } })
  })

  it('member without channel access: an active link of a user without access to the receiving channel is a member', async () => {
    const user = await insertUser('no-access')
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, 'agent-z')`, [user])
    await linkIdentity(user, 'U0NOACCESS')
    const granted = await pool.query(
      'SELECT count(*)::int AS n FROM user_agents WHERE user_id = $1 AND agent_name = $2',
      [user, HOST]
    )
    expect(granted.rows[0]).toEqual({ n: 0 })

    const result = await classify(['U0NOACCESS', 'U0THISBOT'])

    expect(result).toEqual({
      ok: true,
      answer: {
        members: ['U0NOACCESS'],
        thisBot: 'U0THISBOT',
        evenfireBots: [],
        readableExternalBots: [],
      },
    })
  })
})
