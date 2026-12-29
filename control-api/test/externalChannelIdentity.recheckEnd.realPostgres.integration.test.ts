import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS } from '../src/services/advisoryLockClasses.js'
import { endEmailLink } from '../src/services/externalChannelEmailLinkRecheck.js'
import { lockExternalChannelIdentityKey } from '../src/services/externalChannelIdentityKeyLock.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import { createMediumLinkSession } from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { type TeamsGatewayFake, createTeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE, slackFixtureChannel } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// What the end of an email link does with writes that commit while its Slack
// lookup is in flight, and with writers that run at the same time as its
// transaction. Real routes, services and PostgreSQL; Slack is replaced at
// `fetch`, where each `users.info` answer is held until the test releases it.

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

const WORKSPACE = TEAMS_FIXTURE.slackWorkspaceId
const SENDER = 'U0RECHECKEND'
const CONVERSATION = 'D0RECHECKEND'
const MEMBER_EMAIL = 'member@example.test'
const NEW_EMAIL = 'new-address@example.test'
const KEY = { providerScopeId: WORKSPACE, providerAccountId: SENDER }
const REFUSED = { status: 404, body: { error: 'medium_account_not_found' } }
const DENIED = { status: 403, body: { error: 'communication_channel_access_denied' } }

/** The part of the `users.info` answer a test chooses. */
type SlackUser = { email: string; is_restricted?: boolean }
const SAME_EMAIL: SlackUser = { email: MEMBER_EMAIL }
const OTHER_EMAIL: SlackUser = { email: NEW_EMAIL }
const GUEST: SlackUser = { email: MEMBER_EMAIL, is_restricted: true }

type Link = { userId: string; identityId: string; accountId: string }

/** The channel Secret with a bot token no other test used. */
function unusedBotTokenSecret(): Record<string, string> {
  const token = `fixture-token-${randomUUID()}`
  return { 'slack-bot-token': Buffer.from(token, 'utf8').toString('base64') }
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function slackAdapter() {
  const adapter = externalChannelMediumAdapterFor('slack')
  if (!adapter) throw new Error('no Slack adapter')
  return adapter
}

async function waitUntil(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 2_500
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describeRealPostgres('end of an email link beside other writers (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gatewayFake: TeamsGatewayFake
  let app: express.Express
  let holdLookups: boolean
  let usersInfoCalls: number
  let heldLookups: Array<(user: SlackUser) => void>

  function stubSlack(): void {
    holdLookups = false
    usersInfoCalls = 0
    heldLookups = []
    const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
    const answer = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-oauth-scopes': 'users:read,users:read.email',
        },
      })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith(`${slackRoot}/auth.test`)) {
        return answer({ ok: true, user_id: 'U0BOT', team_id: WORKSPACE })
      }
      if (!url.startsWith(`${slackRoot}/users.info`)) throw new Error('unexpected request')
      usersInfoCalls += 1
      const { email, ...flags } = holdLookups
        ? await new Promise<SlackUser>(resolve => heldLookups.push(resolve))
        : SAME_EMAIL
      return answer({
        ok: true,
        user: {
          id: new URL(url).searchParams.get('user'),
          team_id: WORKSPACE,
          ...flags,
          profile: { email },
        },
      })
    })
  }

  async function postAsHost(path: string, body: Record<string, unknown>) {
    const { token } = issueMcpHostControlJwt(
      'sandbox-recipes',
      'recheck-end-fixture',
      [TEAMS_FIXTURE.hostRef],
      { scopes: ['workflow:approval:resolve'] }
    )
    const response = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
    return { status: response.status, body: response.body as Record<string, unknown> }
  }

  function sendMessage() {
    return postAsHost('/workflow-approval-mediums/resolve', {
      providerIdentity: {
        medium: 'slack',
        providerUserId: SENDER,
        providerWorkspaceId: WORKSPACE,
        providerChannelId: CONVERSATION,
        providerChannelType: 'im',
        providerTarget: {
          hostRef: TEAMS_FIXTURE.hostRef,
          communicationChannelNamespace: TEAMS_FIXTURE.namespace,
          communicationChannelName: TEAMS_FIXTURE.slackChannelName,
        },
      },
    })
  }

  /** Sends messages and returns once Slack has been asked about each of them. */
  async function messagesInLookup(count: number) {
    holdLookups = true
    const answers = Array.from({ length: count }, () => sendMessage())
    await waitUntil(`${count} held Slack lookups`, () => heldLookups.length === count)
    return answers
  }

  /** Links the member by the first message, then moves the check back past the period. */
  async function dueEmailLink(): Promise<Link> {
    const userId = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'recheck end member')`, [
      userId,
      MEMBER_EMAIL,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
      userId,
      TEAMS_FIXTURE.hostRef,
    ])
    gatewayFake.setChannel(slackFixtureChannel({ accessUsers: [userId] }))
    expect(await sendMessage()).toEqual({ status: 200, body: { userId } })
    const identity = await pool.query<{ id: string }>(
      `UPDATE external_channel_identities SET email_checked_at = now() - interval '25 hours'
        WHERE user_id = $1 AND origin = 'email' RETURNING id`,
      [userId]
    )
    const account = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts
        WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    expect([identity.rowCount, account.rowCount]).toEqual([1, 1])
    usersInfoCalls = 0
    return { userId, identityId: identity.rows[0]!.id, accountId: account.rows[0]!.id }
  }

  async function identities() {
    const { rows } = await pool.query(
      `SELECT id, origin, disabled_reason AS reason,
              CASE WHEN email_checked_at > now() - interval '1 minute' THEN 'now'
                   WHEN email_checked_at < now() - interval '1 day' THEN 'due'
                   ELSE 'other' END AS checked
         FROM external_channel_identities ORDER BY created_at, id`
    )
    return rows as Array<{ id: string; origin: string; reason: string | null; checked: string }>
  }

  async function endEvents(identityId: string): Promise<number> {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM administrative_events WHERE target_ref = $1`,
      [`external_channel_identity:${identityId}`]
    )
    return rowCount ?? 0
  }

  async function activeAccounts(userId: string): Promise<number> {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM workflow_approval_medium_accounts WHERE user_id = $1 AND disabled_at IS NULL`,
      [userId]
    )
    return rowCount ?? 0
  }

  async function confirmCode(link: Link): Promise<void> {
    const session = await createMediumLinkSession({
      userId: link.userId,
      medium: 'slack',
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: TEAMS_FIXTURE.slackRef,
    })
    const answer = await postAsHost('/workflow-approval-mediums/link-sessions/confirm', {
      nonce: session.nonce,
      medium: 'slack',
      providerUserId: SENDER,
      providerWorkspaceId: WORKSPACE,
      providerChannelId: CONVERSATION,
      providerChannelType: 'im',
      communicationChannelRef: TEAMS_FIXTURE.slackRef,
    })
    expect(answer).toMatchObject({ status: 200, body: { ok: true } })
  }

  async function userUnlink(link: Link): Promise<void> {
    const removed = await disableVerifiedMediumAccountWithTelegramAssociations({
      gateway: gatewayFake.gateway,
      userId: link.userId,
      accountId: link.accountId,
    })
    expect(removed).toBe(true)
  }

  async function adminRemoval(link: Link): Promise<void> {
    const removed = await disableVerifiedMediumAccount({
      userId: link.userId,
      accountId: link.accountId,
      removedBy: 'admin-fixture',
    })
    expect(removed).toBe(true)
  }

  async function changeEmail(db: DbClient, link: Link, email: string): Promise<void> {
    const changed = await db.query(`UPDATE users SET email = $1 WHERE id = $2`, [
      email,
      link.userId,
    ])
    expect(changed.rowCount).toBe(1)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecirecheckend_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database), max: 20 })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
  })

  afterAll(async () => {
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, user_notification_preferences,
                user_agents, rate_limit_buckets, users CASCADE`
    )
    stubSlack()
    gatewayFake = createTeamsGatewayFake()
    gatewayFake.setSecret(
      TEAMS_FIXTURE.namespace,
      TEAMS_FIXTURE.slackSecretName,
      unusedBotTokenSecret()
    )
    app = express()
    app.use(express.json())
    app.use(
      createUserApprovalRequestsRoutes(
        gatewayFake.gateway,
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
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('the end re-reads the row under the key lock', () => {
    it.each([
      ['another email', OTHER_EMAIL],
      ['a guest account', GUEST],
    ])('with no other writer, %s ends the link', async (_name, user) => {
      const link = await dueEmailLink()
      const [answer] = await messagesInLookup(1)
      // The lookup runs with no transaction open and no key lock held.
      const open = await pool.query(
        `SELECT (SELECT count(*)::int FROM pg_stat_activity
                  WHERE datname = current_database() AND state LIKE 'idle in transaction%') AS transactions,
                (SELECT count(*)::int FROM pg_locks
                  WHERE locktype = 'advisory' AND classid::bigint = $1) AS "keyLocks"`,
        [EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS]
      )
      expect(open.rows).toEqual([{ transactions: 0, keyLocks: 0 }])

      heldLookups[0]!(user)

      expect(await answer).toEqual(REFUSED)
      expect(usersInfoCalls).toBe(1)
      expect(await identities()).toMatchObject([
        { id: link.identityId, origin: 'email', reason: 'email_revalidation' },
      ])
      expect(await activeAccounts(link.userId)).toBe(0)
      expect(await endEvents(link.identityId)).toBe(1)
    })

    type Change = {
      write: (link: Link) => Promise<void>
      refused: typeof REFUSED | null
      left: { origin: string; reason: string | null; checked?: string }
    }
    const changes: Array<[string, Change]> = [
      [
        'a code confirm',
        { write: confirmCode, refused: null, left: { origin: 'code', reason: null } },
      ],
      [
        'an unlink by the member',
        { write: userUnlink, refused: REFUSED, left: { origin: 'email', reason: 'user_unlink' } },
      ],
      [
        'a removal by an administrator',
        {
          write: adminRemoval,
          refused: DENIED,
          left: { origin: 'email', reason: 'admin_removal' },
        },
      ],
      [
        'an unlink and then a code confirm',
        {
          write: async link => {
            await userUnlink(link)
            await confirmCode(link)
          },
          refused: null,
          left: { origin: 'code', reason: null },
        },
      ],
    ]

    describe.each([
      ['another email', OTHER_EMAIL],
      ['a guest account', GUEST],
      ['the same email', SAME_EMAIL],
    ])('the lookup answers %s', (_name, user) => {
      it.each(changes)(
        'after %s, nothing is written',
        async (_change, { write, refused, left }) => {
          const link = await dueEmailLink()
          const [answer] = await messagesInLookup(1)
          await write(link)
          const before = await identities()
          expect(before).toMatchObject([{ id: link.identityId, ...left }])

          heldLookups[0]!(user)

          expect(await answer).toEqual(refused ?? { status: 200, body: { userId: link.userId } })
          expect(usersInfoCalls).toBe(1)
          // Same row, same origin and reason, and no new check time.
          expect(await identities()).toEqual(before)
          expect(await endEvents(link.identityId)).toBe(0)
        }
      )
    })

    it('after the member took the email Slack answers, the link is kept and checked', async () => {
      const link = await dueEmailLink()
      const [answer] = await messagesInLookup(1)
      await changeEmail(pool, link, NEW_EMAIL)

      heldLookups[0]!(OTHER_EMAIL)

      expect(await answer).toEqual({ status: 200, body: { userId: link.userId } })
      expect(usersInfoCalls).toBe(1)
      expect(await identities()).toEqual([
        { id: link.identityId, origin: 'email', reason: null, checked: 'now' },
      ])
      expect(await endEvents(link.identityId)).toBe(0)
    })

    it('a failed read of the member after the lookup answers 5xx and writes nothing', async () => {
      const link = await dueEmailLink()
      const [answer] = await messagesInLookup(1)
      // Every read of the member's email fails until the column has its name again.
      await pool.query(`ALTER TABLE users RENAME COLUMN email TO email_moved`)
      try {
        heldLookups[0]!(OTHER_EMAIL)
        expect((await answer!).status).toBe(500)
      } finally {
        await pool.query(`ALTER TABLE users RENAME COLUMN email_moved TO email`)
      }
      expect(await identities()).toEqual([
        { id: link.identityId, origin: 'email', reason: null, checked: 'due' },
      ])
      expect(await activeAccounts(link.userId)).toBe(1)
      expect(await endEvents(link.identityId)).toBe(0)

      // The next message asks Slack again and ends the link.
      const next = sendMessage()
      await waitUntil('the second lookup', () => heldLookups.length === 2)
      heldLookups[1]!(OTHER_EMAIL)
      expect(await next).toEqual(REFUSED)
      expect(await endEvents(link.identityId)).toBe(1)
    })
  })

  describe('two requests that read the link as due at once', () => {
    it('two end outcomes end the link once and refuse both', async () => {
      const link = await dueEmailLink()
      const answers = await messagesInLookup(2)

      heldLookups.forEach(release => release(OTHER_EMAIL))

      expect(await Promise.all(answers)).toEqual([REFUSED, REFUSED])
      expect(usersInfoCalls).toBe(2)
      expect(await identities()).toMatchObject([
        { id: link.identityId, reason: 'email_revalidation' },
      ])
      expect(await endEvents(link.identityId)).toBe(1)
    })

    it('two equal answers admit both', async () => {
      const link = await dueEmailLink()
      const answers = await messagesInLookup(2)

      heldLookups.forEach(release => release(SAME_EMAIL))

      const admitted = { status: 200, body: { userId: link.userId } }
      expect(await Promise.all(answers)).toEqual([admitted, admitted])
      expect(usersInfoCalls).toBe(2)
      expect(await identities()).toEqual([
        { id: link.identityId, origin: 'email', reason: null, checked: 'now' },
      ])
      expect(await endEvents(link.identityId)).toBe(0)
    })

    it.each([
      ['the equal answer first', [SAME_EMAIL, OTHER_EMAIL], [200, 404]],
      ['the end outcome first', [OTHER_EMAIL, SAME_EMAIL], [404, 404]],
    ])('one of each, %s: the link is ended', async (_name, users, statuses) => {
      const link = await dueEmailLink()
      const answers = await messagesInLookup(2)
      const seen: number[] = []

      for (const [index, user] of users.entries()) {
        heldLookups[index]!(user)
        // Which request holds which lookup is not fixed: the first to answer is the released one.
        const pending = answers.map((answer, position) =>
          answer.then(result => ({ result, position }))
        )
        const { result, position } = await Promise.race(pending)
        answers.splice(position, 1)
        seen.push(result.status)
      }

      expect(seen).toEqual(statuses)
      expect(usersInfoCalls).toBe(2)
      expect(await identities()).toMatchObject([
        { id: link.identityId, reason: 'email_revalidation' },
      ])
      expect(await activeAccounts(link.userId)).toBe(0)
      expect(await endEvents(link.identityId)).toBe(1)
    })
  })

  describe('a link read as fresh by a message and ended by another request', () => {
    /**
     * Holds the next account-row read, before it runs or with its rows already read.
     * `reached` returns once a message is at that read.
     */
    function holdAccountRowRead(moment: 'before' | 'after') {
      const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>
      let release = () => {}
      const released = new Promise<void>(resolve => (release = resolve))
      let reached = false
      const spy = vi.spyOn(pool, 'query').mockImplementation((async (...args: unknown[]) => {
        const sql = String(args[0])
        const isAccountRead =
          /^\s*SELECT/.test(sql) && sql.includes('workflow_approval_medium_accounts')
        if (reached || !isAccountRead) return query(...args)
        const rows = moment === 'after' ? await query(...args) : null
        reached = true
        await released
        return rows ?? query(...args)
      }) as never)
      return {
        reached: () => waitUntil('the held account-row read', () => reached),
        release: () => release(),
        restore: () => spy.mockRestore(),
      }
    }

    it.each([
      ['before the message reads its account row: refused', 'before', 404],
      ['after the message read its account row: admitted', 'after', 200],
    ] as const)('the end commits %s', async (_name, moment, status) => {
      const link = await dueEmailLink()
      // One request read the link as due and waits for Slack; another one checked it since.
      const [ending] = await messagesInLookup(1)
      await pool.query(`UPDATE external_channel_identities SET email_checked_at = now()`)
      const held = holdAccountRowRead(moment)
      try {
        const fresh = sendMessage()
        await held.reached()

        heldLookups[0]!(GUEST)
        await waitUntil('the committed end', async () => (await endEvents(link.identityId)) === 1)
        held.release()

        expect(await ending).toEqual(REFUSED)
        expect(await fresh).toEqual(
          status === 200 ? { status, body: { userId: link.userId } } : REFUSED
        )
      } finally {
        held.release()
        held.restore()
      }
      // The message that read the link as fresh asked Slack nothing.
      expect(usersInfoCalls).toBe(1)
      expect(await identities()).toMatchObject([
        { id: link.identityId, origin: 'email', reason: 'email_revalidation' },
      ])
      expect(await activeAccounts(link.userId)).toBe(0)
      expect(await sendMessage()).toEqual(REFUSED)
    })
  })

  describe('the end transaction beside another transaction', () => {
    function endLink(link: Link) {
      return endEmailLink({
        adapter: slackAdapter(),
        key: KEY,
        identityId: link.identityId,
        userId: link.userId,
        outcome: { kind: 'email_changed', providerEmail: NEW_EMAIL },
      })
    }

    async function backendPid(client: PoolClient): Promise<number> {
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)
      return rows[0]!.pid
    }

    /** The backends that wait for a lock the given backend holds. */
    async function blockedBy(pid: number): Promise<number[]> {
      const { rows } = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
        [pid]
      )
      return rows.map(row => row.pid)
    }

    async function waitForBlocked(pid: number): Promise<number[]> {
      await waitUntil('a backend blocked by the other one', async () => {
        return (await blockedBy(pid)).length > 0
      })
      return blockedBy(pid)
    }

    async function keyLockWaiters(): Promise<number[]> {
      const { rows } = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_locks
          WHERE locktype = 'advisory' AND classid::bigint = $1 AND NOT granted`,
        [EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS]
      )
      return rows.map(row => row.pid)
    }

    /** Runs `work` with a client whose open transaction is rolled back if `work` left it open. */
    async function withClient<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      try {
        return await work(client)
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }

    it('holds the member row: an email change waits until the end commits', async () => {
      const link = await dueEmailLink()
      await withClient(holder =>
        withClient(async writer => {
          // The key lock is taken after the member row, so an end that waits for
          // the key already holds the member.
          await holder.query('BEGIN')
          await lockExternalChannelIdentityKey(holder, 'slack', KEY)
          const end = endLink(link)
          await waitUntil(
            'the end at the key lock',
            async () => (await keyLockWaiters()).length === 1
          )
          const [endPid] = await keyLockWaiters()

          const writerPid = await backendPid(writer)
          const change = changeEmail(writer, link, NEW_EMAIL)
          expect(await waitForBlocked(endPid!)).toEqual([writerPid])

          await holder.query('COMMIT')
          // The end read the email from before the change, which then went through.
          expect(await end).toBe('ended')
          await change
        })
      )
      expect(await identities()).toMatchObject([
        { id: link.identityId, reason: 'email_revalidation' },
      ])
      expect(await endEvents(link.identityId)).toBe(1)
    })

    it('waits for an email change in progress and compares with the committed email', async () => {
      const link = await dueEmailLink()
      const result = await withClient(async writer => {
        await writer.query('BEGIN')
        const writerPid = await backendPid(writer)
        await changeEmail(writer, link, NEW_EMAIL)
        const end = endLink(link)
        expect(await waitForBlocked(writerPid)).toHaveLength(1)
        await writer.query('COMMIT')
        return end
      })

      expect(result).toBe('stamped')
      expect(await identities()).toEqual([
        { id: link.identityId, origin: 'email', reason: null, checked: 'now' },
      ])
      expect(await activeAccounts(link.userId)).toBe(1)
      expect(await endEvents(link.identityId)).toBe(0)
    })

    it('two ends of one link: one ends it, the other changes nothing', async () => {
      const link = await dueEmailLink()
      const results = await withClient(async holder => {
        await holder.query('BEGIN')
        await lockExternalChannelIdentityKey(holder, 'slack', KEY)
        const ends = [endLink(link), endLink(link)]
        await waitUntil(
          'both ends at the key lock',
          async () => (await keyLockWaiters()).length === 2
        )
        await holder.query('COMMIT')
        return Promise.all(ends)
      })

      expect([...results].sort()).toEqual(['ended', 'unchanged'])
      expect(await identities()).toMatchObject([
        { id: link.identityId, reason: 'email_revalidation' },
      ])
      expect(await activeAccounts(link.userId)).toBe(0)
      expect(await endEvents(link.identityId)).toBe(1)
    })
  })
})
