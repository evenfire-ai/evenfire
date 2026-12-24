import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { disableCommunicationChannelAccounts } from '../src/services/externalChannelIdentityService.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import {
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import {
  HCC_STANDALONE_RECIPE_NAME,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// What an exclusion does on Telegram: the code confirm route and the resolve
// route on real PostgreSQL, with the real services. Only the apiserver is a
// double (MockGateway, with a spy on mutateResource, which writes the channel
// association).
//
// Links and unlinks go through the real code. An exclusion is written with
// plain statements, so these tests check what the two routes make of its rows
// and not the function that writes them.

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

const HOST = 'host-tg'
const NS = 'channels'
const CHANNEL = 'tg-main'
const SECOND_CHANNEL = 'tg-second'
const SCOPE = 'workflow:approval:resolve'

// The person the administrator excludes, and two members nobody excludes.
const EXCLUDED = '1f6b0c52-0d1e-4a73-9c55-2f9f7a1b6c01'
const OTHER = '1f6b0c52-0d1e-4a73-9c55-2f9f7a1b6c02'
const THIRD = '1f6b0c52-0d1e-4a73-9c55-2f9f7a1b6c03'
const MEMBERS = [EXCLUDED, OTHER, THIRD]

const ACCOUNT = '700000201'
const FREE_ACCOUNT = '700000202'
const THIRD_ACCOUNT = '700000203'
const GROUP = '-100700000201'

const DENIED = { status: 403, body: { error: 'communication_channel_access_denied' } }
const NOT_LINKED = { status: 404, body: { error: 'medium_account_not_found' } }
const CONFIRM_REFUSED = { status: 404, body: { error: 'telegram_target_not_found' } }

type Answer = { status: number; body: Record<string, unknown> }
type Conversation = { providerChannelId: string; providerChannelType: 'private' | 'group' }

const privateChat = (account: string): Conversation => ({
  providerChannelId: account,
  providerChannelType: 'private',
})
const GROUP_CHAT: Conversation = { providerChannelId: GROUP, providerChannelType: 'group' }

function answeredAs(userId: string): Answer {
  return { status: 200, body: { userId } }
}

describeRealPostgres('exclusions on Telegram (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gateway: MockGateway
  let app: express.Express
  let mutateResource: ReturnType<typeof vi.spyOn>
  const statements: string[] = []
  // Runs after a statement answered and before the caller gets the answer.
  let afterStatement: ((text: string) => Promise<void>) | null = null

  function instrument(client: PoolClient): void {
    const original = client.query.bind(client) as (...args: unknown[]) => unknown
    ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (
      ...args: unknown[]
    ) => {
      const first = args[0]
      const text =
        typeof first === 'string' ? first : ((first as { text?: string } | undefined)?.text ?? '')
      statements.push(text)
      const answer = original(...args)
      const hook = afterStatement
      if (!hook || !(answer instanceof Promise)) return answer
      return answer.then(async result => {
        await hook(text)
        return result as unknown
      })
    }
  }

  const providerTarget = (channel: string) => ({
    hostRef: HOST,
    communicationChannelNamespace: NS,
    communicationChannelName: channel,
  })

  async function post(path: string, body: Record<string, unknown>): Promise<Answer> {
    const { token } = issueMcpHostControlJwt(
      config.hostsNamespace,
      HCC_STANDALONE_RECIPE_NAME,
      [HOST],
      { scopes: [SCOPE], hccCredential: { hostUid: `uid-${HOST}` } }
    )
    const res = await request(app).post(path).set('Authorization', `Bearer ${token}`).send(body)
    return { status: res.status, body: res.body as Record<string, unknown> }
  }

  /** The answer to a Telegram message of the account. */
  function message(
    account: string,
    conversation: Conversation = privateChat(account.trim())
  ): Promise<Answer> {
    return post('/workflow-approval-mediums/resolve', {
      providerIdentity: {
        medium: 'telegram',
        providerUserId: account,
        ...conversation,
        providerTarget: providerTarget(CHANNEL),
      },
    })
  }

  async function issueCode(userId: string, channel = CHANNEL): Promise<string> {
    const { items } = await listTelegramApprovalTargets({
      gateway: gateway as unknown as K8sGateway,
      userId,
    })
    const target = items.find(item => item.channelName === channel)
    if (!target) throw new Error(`no Telegram target ${channel}`)
    const { code } = await createTelegramProviderEventChallenge({
      gateway: gateway as unknown as K8sGateway,
      userId,
      targetId: target.id,
    })
    return code
  }

  function confirm(
    code: string,
    account: string,
    conversation: Conversation = privateChat(account),
    channel = CHANNEL
  ): Promise<Answer> {
    return post('/workflow-approval-mediums/telegram/challenges/confirm-provider-event', {
      code,
      providerUserId: account,
      ...conversation,
      providerTarget: providerTarget(channel),
    })
  }

  /** Links the account with a code and returns the id of its row. */
  async function link(
    userId: string,
    account: string,
    conversation?: Conversation,
    channel?: string
  ): Promise<string> {
    const answer = await confirm(await issueCode(userId, channel), account, conversation, channel)
    expect(answer).toEqual({
      status: 200,
      body: { ok: true, accountId: expect.any(String), userEmail: `${userId}@example.test` },
    })
    return String(answer.body.accountId)
  }

  /** The member's own unlink of an active row; on a disabled row it deletes the row. */
  async function unlinkOrDelete(userId: string, accountId: string): Promise<void> {
    await expect(
      disableVerifiedMediumAccountWithTelegramAssociations({
        gateway: gateway as unknown as K8sGateway,
        userId,
        accountId,
      })
    ).resolves.toBe(true)
  }

  /**
   * The rows an exclusion leaves: the record and, when it covers Telegram, no
   * active row of any Telegram account the member ever linked, whoever holds it.
   */
  async function exclude(
    userId: string,
    scope: { kind: string; providerScopeId?: string } = { kind: 'telegram' }
  ): Promise<string> {
    const id = randomUUID()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, [userId])
      if (scope.kind === 'telegram' || scope.kind === 'all_channels') {
        await client.query(
          `UPDATE workflow_approval_medium_accounts
              SET disabled_at = now(), updated_at = now()
            WHERE medium = 'telegram' AND disabled_at IS NULL
              AND provider_user_id IN (
                SELECT provider_user_id FROM workflow_approval_medium_accounts
                 WHERE medium = 'telegram' AND user_id = $1)`,
          [userId]
        )
      }
      await client.query(
        `INSERT INTO external_channel_exclusions (id, user_id, scope_kind, provider_scope_id)
         VALUES ($1, $2, $3, $4)`,
        [id, userId, scope.kind, scope.providerScopeId ?? null]
      )
      await client.query('COMMIT')
    } finally {
      client.release()
    }
    return id
  }

  async function revert(exclusionId: string): Promise<void> {
    const { rowCount } = await pool.query(
      `UPDATE external_channel_exclusions SET reverted_at = clock_timestamp()
        WHERE id = $1 AND reverted_at IS NULL`,
      [exclusionId]
    )
    expect(rowCount).toBe(1)
  }

  async function excludedMembers(): Promise<string[]> {
    const { rows } = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM external_channel_exclusions WHERE reverted_at IS NULL`
    )
    return rows.map(row => row.user_id)
  }

  /** The stored rows of the account, by member. */
  async function storedRows(account: string): Promise<Array<{ userId: string; active: boolean }>> {
    const { rows } = await pool.query<{ userId: string; active: boolean }>(
      `SELECT user_id AS "userId", disabled_at IS NULL AS active
         FROM workflow_approval_medium_accounts
        WHERE medium = 'telegram' AND provider_user_id = $1
        ORDER BY user_id`,
      [account]
    )
    return rows
  }

  /** Who confirmed each conversation in the channel resource. */
  async function associations(): Promise<unknown[]> {
    const resource = (await gateway.getResource('communicationchannels', CHANNEL, NS)) as {
      spec: { telegram?: Array<{ channelId: string; confirmedByUserId: string }> }
    }
    return (resource.spec.telegram ?? []).map(group => [group.channelId, group.confirmedByUserId])
  }

  /** A refused confirm: nothing written in the channel resource, and no row changed. */
  async function expectRefusedWithoutAWrite(code: string, account: string): Promise<void> {
    const rows = await storedRows(account)
    mutateResource.mockClear()
    await expect(confirm(code, account)).resolves.toEqual(CONFIRM_REFUSED)
    expect(mutateResource).not.toHaveBeenCalled()
    expect(await storedRows(account)).toEqual(rows)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecetelegram_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    pool = new Pool({ connectionString: url.toString() })
    pool.on('connect', client => instrument(client))
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  }, 120_000)

  afterAll(async () => {
    try {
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

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_exclusions, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, rate_limit_buckets, user_agents, users CASCADE`
    )
    for (const userId of MEMBERS) {
      await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'telegram fixture')`, [
        userId,
        `${userId}@example.test`,
      ])
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
        userId,
        HOST,
      ])
    }
    gateway = new MockGateway(NS)
    for (const name of [CHANNEL, SECOND_CHANNEL]) {
      await gateway.createResource(
        'communicationchannels',
        {
          metadata: { name },
          spec: {
            hostRef: HOST,
            credentialsSecretRef: { name: `${name}-credentials` },
            telegramSettings: { botHandle: '@clerum_fixture_bot' },
            access: { users: MEMBERS, teams: [] },
          },
        },
        NS
      )
    }
    mutateResource = vi.spyOn(gateway, 'mutateResource')
    app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        gateway as unknown as K8sGateway,
        new DirectRunAttributionBindingService(async work => {
          const client = await pool.connect()
          try {
            return await work(client)
          } finally {
            client.release()
          }
        })
      )
    )
    app.use(clerumErrorHandler)
  })

  afterEach(() => {
    afterStatement = null
    vi.restoreAllMocks()
  })

  describe('messages', () => {
    it.each(['telegram', 'all_channels'])(
      'refuses an excluded member in every conversation, also one never linked (%s)',
      async kind => {
        await link(EXCLUDED, ACCOUNT)
        await link(EXCLUDED, ACCOUNT, GROUP_CHAT)
        await link(OTHER, FREE_ACCOUNT)
        await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(EXCLUDED))
        await expect(message(ACCOUNT, GROUP_CHAT)).resolves.toEqual(answeredAs(EXCLUDED))

        await exclude(EXCLUDED, { kind })

        await expect(message(ACCOUNT)).resolves.toEqual(DENIED)
        await expect(message(ACCOUNT, GROUP_CHAT)).resolves.toEqual(DENIED)
        await expect(
          message(ACCOUNT, { providerChannelId: '-100799', providerChannelType: 'group' })
        ).resolves.toEqual(DENIED)
        // The account lookup trims the sender id, and so does the exclusion read.
        await expect(message(` ${ACCOUNT} `)).resolves.toEqual(DENIED)
        await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
      }
    )

    // An older release that runs after a rollback writes such a row: it links a
    // member without reading the exclusions.
    it.each(['telegram', 'all_channels'])(
      'refuses an excluded member whose row is still active (%s)',
      async kind => {
        await link(EXCLUDED, ACCOUNT)
        await link(OTHER, FREE_ACCOUNT)
        await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(EXCLUDED))

        await pool.query(
          `INSERT INTO external_channel_exclusions (user_id, scope_kind) VALUES ($1, $2)`,
          [EXCLUDED, kind]
        )

        expect(await storedRows(ACCOUNT)).toEqual([{ userId: EXCLUDED, active: true }])
        await expect(message(ACCOUNT)).resolves.toEqual(DENIED)
        await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
      }
    )

    it('answers "not linked" for a disabled row when no active exclusion covers Telegram', async () => {
      const row = await link(EXCLUDED, ACCOUNT)
      await link(OTHER, FREE_ACCOUNT)
      await unlinkOrDelete(EXCLUDED, row)
      await expect(message(ACCOUNT)).resolves.toEqual(NOT_LINKED)

      await exclude(EXCLUDED, { kind: 'slack_workspace', providerScopeId: 'T0FIXTURE1' })
      await expect(message(ACCOUNT)).resolves.toEqual(NOT_LINKED)

      const exclusion = await exclude(EXCLUDED)
      await expect(message(ACCOUNT)).resolves.toEqual(DENIED)
      await revert(exclusion)
      await expect(message(ACCOUNT)).resolves.toEqual(NOT_LINKED)
      await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
    })

    it('refuses every conversation of an account another member also holds, and does not exclude them', async () => {
      await link(EXCLUDED, ACCOUNT)
      await link(OTHER, ACCOUNT, GROUP_CHAT)
      await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(EXCLUDED))

      await exclude(EXCLUDED)

      expect(await storedRows(ACCOUNT)).toEqual([
        { userId: EXCLUDED, active: false },
        { userId: OTHER, active: false },
      ])
      await expect(message(ACCOUNT)).resolves.toEqual(DENIED)
      await expect(message(ACCOUNT, GROUP_CHAT)).resolves.toEqual(DENIED)
      expect(await excludedMembers()).toEqual([EXCLUDED])
      await link(OTHER, FREE_ACCOUNT)
      await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
    })

    it.each([
      ['holds', false],
      ['held last', true],
    ] as const)(
      'refuses an account the excluded member had unlinked and another member %s',
      async (_holder, unlinked) => {
        await unlinkOrDelete(EXCLUDED, await link(EXCLUDED, ACCOUNT))
        const otherRow = await link(OTHER, ACCOUNT)
        await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
        if (unlinked) await unlinkOrDelete(OTHER, otherRow)

        await exclude(EXCLUDED)

        expect(await storedRows(ACCOUNT)).toEqual([
          { userId: EXCLUDED, active: false },
          { userId: OTHER, active: false },
        ])
        await expect(message(ACCOUNT)).resolves.toEqual(DENIED)
        expect(await excludedMembers()).toEqual([EXCLUDED])
      }
    )

    it('does not recognise an excluded member who never linked the account', async () => {
      const code = await issueCode(EXCLUDED)
      await exclude(EXCLUDED)

      // Known gap: Telegram gives no email, so nothing ties the account to the member.
      await expect(message(ACCOUNT)).resolves.toEqual(NOT_LINKED)

      await expectRefusedWithoutAWrite(code, ACCOUNT)
      await link(OTHER, FREE_ACCOUNT)
      await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
    })

    it('reads the accounts twice for an account with no matching row, and once for a linked one', async () => {
      await link(OTHER, FREE_ACCOUNT)
      const accountReads = () =>
        statements.filter(text => text.includes('workflow_approval_medium_accounts')).length

      statements.length = 0
      await expect(message(ACCOUNT)).resolves.toEqual(NOT_LINKED)
      expect(accountReads()).toBe(2)

      statements.length = 0
      await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
      expect(accountReads()).toBe(1)
    })
  })

  describe('code confirm', () => {
    it.each(['telegram', 'all_channels'])(
      'refuses an excluded member before the channel association is written (%s)',
      async kind => {
        const code = await issueCode(EXCLUDED)
        const otherCode = await issueCode(OTHER)
        const exclusion = await exclude(EXCLUDED, { kind })

        await expectRefusedWithoutAWrite(code, ACCOUNT)
        expect(await associations()).toEqual([])

        await expect(confirm(otherCode, FREE_ACCOUNT)).resolves.toMatchObject({ status: 200 })
        expect(mutateResource).toHaveBeenCalledTimes(1)
        expect(await associations()).toEqual([[FREE_ACCOUNT, OTHER]])

        // The refused code was not consumed.
        await revert(exclusion)
        await expect(confirm(code, ACCOUNT)).resolves.toMatchObject({ status: 200 })
      }
    )

    it.each([
      ['the member', EXCLUDED],
      ['another member who linked the account before', OTHER],
    ])(
      'removes the association when an exclusion of %s commits after it was written',
      async (_excluded, confirming) => {
        // The member themself has no stored row here, so only the read of their
        // own exclusions can refuse; the other member is refused by the account.
        if (confirming !== EXCLUDED) {
          await unlinkOrDelete(EXCLUDED, await link(EXCLUDED, ACCOUNT))
        }
        const code = await issueCode(confirming)
        const rows = await storedRows(ACCOUNT)
        const writeAssociation = MockGateway.prototype.mutateResource.bind(gateway)
        const writtenBeforeTheExclusion: unknown[] = []
        mutateResource.mockClear()
        mutateResource.mockImplementationOnce(async (...args: unknown[]) => {
          const written = await writeAssociation(...(args as Parameters<typeof writeAssociation>))
          writtenBeforeTheExclusion.push(...(await associations()))
          await exclude(EXCLUDED)
          return written
        })

        await expect(confirm(code, ACCOUNT)).resolves.toEqual(CONFIRM_REFUSED)

        expect(writtenBeforeTheExclusion).toEqual([[ACCOUNT, confirming]])
        expect(mutateResource).toHaveBeenCalledTimes(2)
        expect(await associations()).toEqual([])
        expect(await storedRows(ACCOUNT)).toEqual(rows)

        await link(THIRD, THIRD_ACCOUNT)
        expect(await associations()).toEqual([[THIRD_ACCOUNT, THIRD]])
      }
    )

    it('refuses another member on the account of an excluded person', async () => {
      await link(EXCLUDED, ACCOUNT)
      const code = await issueCode(OTHER)
      await exclude(EXCLUDED)

      await expectRefusedWithoutAWrite(code, ACCOUNT)

      await expect(confirm(code, FREE_ACCOUNT)).resolves.toMatchObject({ status: 200 })
      await expect(message(FREE_ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
    })

    it('refuses an account the excluded member linked before a later holder, until the revert', async () => {
      await unlinkOrDelete(EXCLUDED, await link(EXCLUDED, ACCOUNT))
      const laterRow = await link(OTHER, ACCOUNT)
      await unlinkOrDelete(OTHER, laterRow)
      const code = await issueCode(THIRD)
      const exclusion = await exclude(EXCLUDED)

      // The row that ended last is not the excluded member's.
      const { rows } = await pool.query<{ user_id: string }>(
        `SELECT user_id FROM workflow_approval_medium_accounts
          WHERE provider_user_id = $1 ORDER BY disabled_at DESC LIMIT 1`,
        [ACCOUNT]
      )
      expect(rows).toEqual([{ user_id: OTHER }])
      await expectRefusedWithoutAWrite(code, ACCOUNT)

      await unlinkOrDelete(OTHER, laterRow)
      expect(await storedRows(ACCOUNT)).toEqual([{ userId: EXCLUDED, active: false }])
      await expectRefusedWithoutAWrite(code, ACCOUNT)

      await link(THIRD, THIRD_ACCOUNT)
      await expect(message(THIRD_ACCOUNT)).resolves.toEqual(answeredAs(THIRD))

      await revert(exclusion)
      await expect(confirm(code, ACCOUNT)).resolves.toMatchObject({ status: 200 })
      await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(THIRD))
    })

    it('refuses an account whose rows of two members ended with the deletion of a channel', async () => {
      await link(EXCLUDED, ACCOUNT, undefined, SECOND_CHANNEL)
      await link(OTHER, ACCOUNT, GROUP_CHAT, SECOND_CHANNEL)
      const code = await issueCode(OTHER)
      await expect(disableCommunicationChannelAccounts(`${NS}/${SECOND_CHANNEL}`)).resolves.toBe(2)
      const exclusion = await exclude(EXCLUDED)

      await expectRefusedWithoutAWrite(code, ACCOUNT)
      await expect(message(ACCOUNT)).resolves.toEqual(DENIED)

      await revert(exclusion)
      await expect(confirm(code, ACCOUNT)).resolves.toMatchObject({ status: 200 })
      await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
    })

    it('forgets the account once the excluded member deletes their own disabled row', async () => {
      const row = await link(EXCLUDED, ACCOUNT)
      const excludedCode = await issueCode(EXCLUDED)
      await exclude(EXCLUDED)
      await expect(message(ACCOUNT)).resolves.toEqual(DENIED)

      await unlinkOrDelete(EXCLUDED, row)

      // Known gap: with no stored row left, nothing ties the account to the member.
      expect(await storedRows(ACCOUNT)).toEqual([])
      await expect(message(ACCOUNT)).resolves.toEqual(NOT_LINKED)
      // The member stays excluded, and another member can link the account.
      expect(await excludedMembers()).toEqual([EXCLUDED])
      await expectRefusedWithoutAWrite(excludedCode, ACCOUNT)
      await link(OTHER, ACCOUNT)
      await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
    })

    it('still links another member when the exclusion commits after the last check', async () => {
      await unlinkOrDelete(EXCLUDED, await link(EXCLUDED, ACCOUNT))
      const code = await issueCode(OTHER)
      const thirdCode = await issueCode(THIRD)
      let accountChecks = 0
      afterStatement = async text => {
        if (!text.includes('JOIN external_channel_exclusions')) return
        accountChecks += 1
        // The second check is the one inside the transaction that adds the row.
        if (accountChecks === 2) await exclude(EXCLUDED)
      }

      // Known gap: no lock per Telegram account orders the two transactions.
      await expect(confirm(code, ACCOUNT)).resolves.toMatchObject({ status: 200 })
      afterStatement = null

      expect(accountChecks).toBe(2)
      expect(await excludedMembers()).toEqual([EXCLUDED])
      expect(await storedRows(ACCOUNT)).toEqual([
        { userId: EXCLUDED, active: false },
        { userId: OTHER, active: true },
      ])
      await expect(message(ACCOUNT)).resolves.toEqual(answeredAs(OTHER))
      // The next confirm from the account reads the exclusion.
      await expectRefusedWithoutAWrite(thirdCode, ACCOUNT)
    })
  })
})
