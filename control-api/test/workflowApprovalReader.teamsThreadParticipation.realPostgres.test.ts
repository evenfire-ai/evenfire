import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { type DbClient, initDb } from '../src/db.js'
import type { Logger } from '../src/observability/logger.js'
import {
  type ThreadKey,
  insertThreadParticipation,
  markThreadShared,
  readThreadState,
} from '../src/services/communicationChannelThreadParticipation.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  FakeMicrosoft,
  Gate,
  type GrantAccess,
  type PersonWithUser,
  READER_TOKEN,
  TEAMS_CHANNEL,
  TEAM_GROUP_ID,
  type TeamsApp,
  type TeamsPerson,
  type ThreadMessage,
  endLookupPause,
  giveHost,
  grantDirectAccess,
  grantTeamAccess,
  linkPerson,
  linkPersonByEmailCheckDue,
  openToWorkspace,
  participationPath,
  personWithUser,
  postParticipation,
  seedTeamsApp,
  strangerInTeams,
  unlinkPerson,
} from './helpers/teamsThreadParticipationHarness.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// The reader's Teams thread-participation route on real PostgreSQL, with a fake
// of the Microsoft hosts. The pool records each participation statement, can
// refuse one kind, and can hold the next one of a kind before it runs, so a test
// chooses the order in which overlapping calls reach the database.

type Statement = 'INSERT' | 'SELECT' | 'UPDATE'

const pg = vi.hoisted(() => ({
  databasePool: null as unknown,
  statements: [] as string[],
  fail: null as { statement: string; error: Error } | null,
  /** Runs before the next statement of a kind; each entry is used once. */
  before: [] as Array<{ statement: string; run: () => void | Promise<void> }>,
}))

const testLog = vi.hoisted(() => ({ route: null as Logger | null }))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const createChild = actual.rootLogger.child.bind(actual.rootLogger)
  actual.rootLogger.child = ((bindings: Record<string, unknown>) => {
    const child = createChild(bindings)
    if (bindings.module === 'workflow-approval-reader-routes') {
      testLog.route = child as unknown as Logger
    }
    return child
  }) as typeof actual.rootLogger.child
  return actual
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = pg.databasePool
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
        const value = Reflect.get(target, property, target)
        if (property === 'query' && typeof value === 'function') {
          return async (text: unknown, ...rest: unknown[]) => {
            if (
              typeof text === 'string' &&
              text.includes('communication_channel_thread_participation')
            ) {
              const statement = text.trim().split(/\s+/)[0].toUpperCase()
              pg.statements.push(statement)
              const index = pg.before.findIndex(entry => entry.statement === statement)
              if (index >= 0) await pg.before.splice(index, 1)[0].run()
              if (pg.fail?.statement === statement) throw pg.fail.error
            }
            return value.call(target, text, ...rest)
          }
        }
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

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type Row = { ref: string; shared: boolean }

let lastMessageId = 1764500000000
/** A new Teams message id: the epoch milliseconds of the post, as text. */
function nextMessageId(): string {
  lastMessageId += 1000
  return String(lastMessageId)
}

describeRealPostgres('Teams thread participation of the reader route', () => {
  let adminPool: Pool
  let pool: Pool
  let microsoft: FakeMicrosoft
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>
  let appA: TeamsApp
  let appB: TeamsApp
  /** A linked person with access to both apps: the author of a message unless a test names another. */
  let member: PersonWithUser
  const database = `teams_thread_route_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    pg.databasePool = pool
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
    pg.fail = null
    pg.before.length = 0
    microsoft = new FakeMicrosoft()
    vi.stubGlobal('fetch', microsoft.fetch)
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
    // The database outlives a case, so each case has its own channels and people.
    const suffix = randomBytes(4).toString('hex')
    appA = await seedTeamsApp(gateway, `teams-a-${suffix}`)
    appB = await seedTeamsApp(gateway, `teams-b-${suffix}`)
    member = await personWithUser(pool)
    await linkPerson(pool, member)
    await grantDirectAccess(pool, gateway, appA, member.userId)
    await grantDirectAccess(pool, gateway, appB, member.userId)
    pg.statements.length = 0
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    // Every hold a test asked for was reached.
    expect(pg.before).toEqual([])
  })

  async function rows(rootId: string): Promise<Row[]> {
    const result = await pool.query<Row>(
      `SELECT communication_channel_ref AS ref, shared_since IS NOT NULL AS shared
         FROM communication_channel_thread_participation
        WHERE conversation_id = $1 AND thread_root_id = $2
        ORDER BY communication_channel_ref`,
      [TEAMS_CHANNEL, rootId]
    )
    return result.rows
  }

  /** A reply without any mention; `fields` changes it. */
  function reply(rootId: string, fields: Partial<ThreadMessage> = {}): ThreadMessage {
    return {
      channelId: TEAMS_CHANNEL,
      rootId,
      teamGroupId: TEAM_GROUP_ID,
      namesThisBot: false,
      namesAnotherBot: false,
      opensThread: false,
      sender: member.sender,
      ...fields,
    }
  }

  /** A message that mentions the bot and opens the thread; `fields` changes it. */
  function mention(rootId: string, fields: Partial<ThreadMessage> = {}): ThreadMessage {
    return reply(rootId, { namesThisBot: true, opensThread: true, ...fields })
  }

  async function post(message: unknown, teamsApp = appA, on = app) {
    pg.statements.length = 0
    const response = await postParticipation(on, teamsApp, message)
    expect(pg.statements.length).toBeLessThanOrEqual(3)
    return { response, statements: [...pg.statements] }
  }

  async function stateOf(message: ThreadMessage, teamsApp = appA, on = app): Promise<string> {
    const { response } = await post(message, teamsApp, on)
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true, threadState: response.body.threadState })
    return response.body.threadState as string
  }

  /** Starts a call without waiting for its answer. */
  function start(message: ThreadMessage, teamsApp = appA, on = app) {
    return postParticipation(on, teamsApp, message).then(response => response)
  }

  /** Runs `run` before the next statement of a kind, after `skip` others of that kind. */
  function beforeNext(statement: Statement, run: () => void | Promise<void>, skip = 0): void {
    for (let n = 0; n < skip; n += 1) pg.before.push({ statement, run: () => undefined })
    pg.before.push({ statement, run })
  }

  /** Holds the next statement of a kind before it runs, after `skip` others of that kind. */
  function holdNext(statement: Statement, skip = 0): Gate {
    const gate = new Gate()
    beforeNext(statement, () => gate.wait(), skip)
    return gate
  }

  /** A person Bot Connector knows and no Evenfire user matches. */
  function stranger(): TeamsPerson {
    const person = strangerInTeams()
    microsoft.joined(person)
    return person
  }

  /** A person with access to `appA` whom no message has linked yet; their address matches. */
  async function newcomer(grant: GrantAccess): Promise<PersonWithUser> {
    const person = await personWithUser(pool)
    await grant(pool, gateway, appA, person.userId)
    microsoft.joined(person)
    return person
  }

  async function linkedWithoutAccess(): Promise<PersonWithUser> {
    const person = await personWithUser(pool)
    await linkPerson(pool, person)
    return person
  }

  async function identities(person: TeamsPerson) {
    const result = await pool.query(
      `SELECT user_id AS "userId", disabled_reason AS "disabledReason"
         FROM external_channel_identities
        WHERE medium = 'teams' AND provider_account_id = $1`,
      [person.directoryUserId]
    )
    return result.rows
  }

  async function accounts(person: TeamsPerson) {
    const result = await pool.query(
      `SELECT provider_user_id AS "providerUserId", provider_channel_id AS conversation,
              communication_channel_ref AS ref
         FROM workflow_approval_medium_accounts
        WHERE medium = 'teams' AND provider_directory_user_id = $1 AND disabled_at IS NULL`,
      [person.directoryUserId]
    )
    return result.rows
  }

  /** The route's info lines from now on. */
  function routeInfoLines() {
    if (!testLog.route) throw new Error('the logger of the route was not created')
    // The logger outlives a test, so the calls of an earlier spy go first.
    return vi.spyOn(testLog.route, 'info').mockClear()
  }

  /** The line that says why a mention did not start the follow-up; it names no person. */
  const notStarted = (reason: string) => [
    {
      event: 'teams_thread_follow_up_not_started',
      communicationChannelRef: appA.ref,
      reason,
    },
    expect.any(String),
  ]

  /** What the last lookup of an unlinked person found, per channel. */
  async function remembered(person: TeamsPerson) {
    const result = await pool.query(
      `SELECT communication_channel_ref AS ref, outcome
         FROM external_channel_unmatched_senders
        WHERE medium = 'teams' AND provider_account_id = $1`,
      [person.directoryUserId]
    )
    return result.rows
  }

  /** Holds the next read of a thread's first message; the stored one answers it later. */
  function holdGraph(): Gate {
    const gate = new Gate()
    microsoft.queueGraph(async call => {
      await gate.wait()
      return microsoft.storedMessage(call)
    })
    return gate
  }

  describe('messages that mention the bot', () => {
    it('the first mention that opens a thread stores the row; the thread is followed', async () => {
      const root = nextMessageId()
      const { response, statements } = await post(mention(root))
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ok: true, threadState: 'sole' })
      expect(statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(0)
    })

    it('a first mention that also names another bot stores the row already shared, in one statement', async () => {
      const root = nextMessageId()
      const { response, statements } = await post(mention(root, { namesAnotherBot: true }))
      expect(response.body).toEqual({ ok: true, threadState: 'shared' })
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(await stateOf(reply(root))).toBe('shared')
    })

    it('a mention with a command stores no row and is answered none', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const { response, statements } = await post(mention(root, { opensThread: false }))
      expect(response.body).toEqual({ ok: true, threadState: 'none' })
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      // A message that mentions the bot never reads who started the thread.
      expect(microsoft.graphCalls).toHaveLength(0)
      // Witness: a mention that opens the same thread stores the row.
      expect(await stateOf(mention(root))).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('a mention with a command that names another bot stores the row already shared, also under the bot post', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const command = mention(root, { opensThread: false, namesAnotherBot: true })
      const { response, statements } = await post(command)
      expect(response.body).toEqual({ ok: true, threadState: 'shared' })
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(await stateOf(reply(root))).toBe('shared')
    })
  })

  describe('the sender of the mention that opens a thread', () => {
    const grants: Array<[string, GrantAccess]> = [
      ['directly', grantDirectAccess],
      ['only through a team', grantTeamAccess],
    ]

    it.each(grants)('linked, with access %s: the thread is followed', async (_name, grant) => {
      const root = nextMessageId()
      const person = await linkedWithoutAccess()
      await grant(pool, gateway, appA, person.userId)
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.body).toEqual({ ok: true, threadState: 'sole' })
      expect(statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(microsoft.memberCalls).toHaveLength(0)
      // The team case gives the user neither the Host nor the channel directly.
      const own = await pool.query(`SELECT 1 FROM user_agents WHERE user_id = $1`, [person.userId])
      expect(own.rows).toHaveLength(grant === grantDirectAccess ? 1 : 0)
    })

    it.each(grants)(
      'not linked, with access %s: the lookup links the person and the thread is followed',
      async (_name, grant) => {
        const root = nextMessageId()
        const person = await newcomer(grant)
        // Differs from the body's `channelId`, as in a reply without `channelData.channel.id`.
        const conversation = `${TEAMS_CHANNEL};messageid=${root}`
        const sender = { ...person.sender, providerChannelId: conversation }
        const { response } = await post(mention(root, { sender }))
        expect(response.body).toEqual({ ok: true, threadState: 'sole' })
        expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
        expect(microsoft.memberCalls.map(call => call.url)).toEqual([
          `https://smba.trafficmanager.net/fixture/v3/conversations/${encodeURIComponent(
            conversation
          )}/members/${person.directoryUserId}`,
        ])
        expect(await identities(person)).toEqual([{ userId: person.userId, disabledReason: null }])
        expect(await accounts(person)).toEqual([
          { providerUserId: person.sender.providerUserId, conversation, ref: appA.ref },
        ])

        expect(await stateOf(mention(nextMessageId(), { sender }))).toBe('sole')
        expect(microsoft.memberCalls).toHaveLength(1)
      }
    )

    it('not linked and without a user: none and no row', async () => {
      const root = nextMessageId()
      const person = stranger()
      const info = routeInfoLines()
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ok: true, threadState: 'none' })
      expect(info.mock.calls).toEqual([notStarted('medium_account_not_found')])
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      expect(microsoft.memberCalls).toHaveLength(1)
      expect(await remembered(person)).toEqual([{ ref: appA.ref, outcome: 'no_user_match' }])
    })

    it('linked and never given access: none and no row', async () => {
      const root = nextMessageId()
      const person = await linkedWithoutAccess()
      const getResource = vi.spyOn(gateway, 'getResource')
      const info = routeInfoLines()
      expect(await stateOf(mention(root, { sender: person.sender }))).toBe('none')
      expect(info.mock.calls).toEqual([notStarted('communication_channel_access_denied')])
      expect(await rows(root)).toEqual([])
      expect(getResource).toHaveBeenCalledTimes(2)
      expect(await stateOf(mention(root))).toBe('sole')
      expect(info).toHaveBeenCalledTimes(1)
    })

    it('linked, with the agent and not listed, in a channel open to the workspace: the thread is followed', async () => {
      const person = await linkedWithoutAccess()
      await giveHost(pool, appA, person.userId)
      // Witness: while the channel is for its members only, the same person has no access.
      const before = nextMessageId()
      expect(await stateOf(mention(before, { sender: person.sender }))).toBe('none')
      expect(await rows(before)).toEqual([])

      await openToWorkspace(gateway, appA)
      const root = nextMessageId()
      expect(await stateOf(mention(root, { sender: person.sender }))).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('linked and without the agent, in a channel open to the workspace: none and no row', async () => {
      await openToWorkspace(gateway, appA)
      const root = nextMessageId()
      const person = await linkedWithoutAccess()
      const getResource = vi.spyOn(gateway, 'getResource')
      expect(await stateOf(mention(root, { sender: person.sender }))).toBe('none')
      expect(await rows(root)).toEqual([])
      expect(getResource).toHaveBeenCalledTimes(2)

      // Witness: the agent is all that was missing.
      await giveHost(pool, appA, person.userId)
      expect(await stateOf(mention(root, { sender: person.sender }))).toBe('sole')
    })

    it('linked and no longer with access: none and no row', async () => {
      expect(await stateOf(mention(nextMessageId()))).toBe('sole')
      expect(await accounts(member)).toEqual([
        {
          providerUserId: member.sender.providerUserId,
          conversation: TEAMS_CHANNEL,
          ref: appA.ref,
        },
      ])
      const channel = (await gateway.getResource(
        'communicationchannels',
        appA.name,
        'channels'
      )) as { spec: { access?: unknown } }
      channel.spec.access = { users: [], teams: [] }

      const root = nextMessageId()
      const getResource = vi.spyOn(gateway, 'getResource')
      expect(await stateOf(mention(root))).toBe('none')
      expect(await rows(root)).toEqual([])
      expect(getResource).toHaveBeenCalledTimes(2)
      expect(await accounts(member)).toHaveLength(1)
    })

    it.each(['user_unlink', 'admin_removal'] as const)(
      'with access, after a %s: none, no row and no lookup',
      async reason => {
        const root = nextMessageId()
        const person = await newcomer(grantDirectAccess)
        await linkPerson(pool, person)
        await unlinkPerson(pool, person, reason)
        const getResource = vi.spyOn(gateway, 'getResource')
        expect(await stateOf(mention(root, { sender: person.sender }))).toBe('none')
        expect(await rows(root)).toEqual([])
        expect(microsoft.memberCalls).toHaveLength(0)
        // Witness: the target was read, and the blocked link is what the check found.
        expect(getResource).toHaveBeenCalledTimes(1)
        expect(await identities(person)).toEqual([
          { userId: person.userId, disabledReason: reason },
        ])
      }
    )

    it('without a directory id: none and no row', async () => {
      const root = nextMessageId()
      const sender = { ...member.sender, providerDirectoryUserId: null }
      const getResource = vi.spyOn(gateway, 'getResource')
      expect(await stateOf(mention(root, { sender }))).toBe('none')
      expect(await rows(root)).toEqual([])
      expect(getResource).toHaveBeenCalledTimes(1)
      expect(await stateOf(mention(root))).toBe('sole')
    })

    it('502 and no row when the lookup fails', async () => {
      const root = nextMessageId()
      const person = await newcomer(grantDirectAccess)
      microsoft.queueMember(() =>
        Response.json({ error: { code: 'ServiceError' } }, { status: 500 })
      )
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({
        error: 'teams_sender_access_failed',
        providerError: 'email_lookup_failed',
      })
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      expect(microsoft.memberCalls).toHaveLength(1)
    })

    it('502 without a member read while the lookups of the channel are paused; followed after the pause', async () => {
      const failing = await newcomer(grantDirectAccess)
      microsoft.queueMember(() =>
        Response.json({ error: { code: 'ServiceError' } }, { status: 500 })
      )
      const first = await post(mention(nextMessageId(), { sender: failing.sender }))
      expect(first.response.status).toBe(502)
      expect(microsoft.memberCalls).toHaveLength(1)

      const root = nextMessageId()
      const person = await newcomer(grantDirectAccess)
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({
        error: 'teams_sender_access_failed',
        providerError: 'email_lookup_failed',
      })
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      expect(microsoft.memberCalls).toHaveLength(1)
      // The pause stops lookups only: a linked person still starts the follow-up.
      expect(await stateOf(mention(nextMessageId()))).toBe('sole')

      await endLookupPause(pool, appA.ref)
      expect(await stateOf(mention(root, { sender: person.sender }))).toBe('sole')
      expect(microsoft.memberCalls).toHaveLength(2)
    })

    describe('linked by email, with the daily check of the link due', () => {
      async function linkedByEmail(): Promise<PersonWithUser> {
        const person = await newcomer(grantDirectAccess)
        await linkPersonByEmailCheckDue(pool, person)
        return person
      }
      const links = async (person: PersonWithUser) =>
        (
          await pool.query(
            `SELECT disabled_reason AS "endedBy",
                    email_checked_at > now() - interval '1 hour' AS checked
               FROM external_channel_identities
              WHERE medium = 'teams' AND provider_account_id = $1`,
            [person.directoryUserId]
          )
        ).rows

      it('the same email: the link is kept, the thread is followed, and the next mention asks nothing', async () => {
        const root = nextMessageId()
        const person = await linkedByEmail()
        expect(await stateOf(mention(root, { sender: person.sender }))).toBe('sole')
        expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
        expect(await links(person)).toEqual([{ endedBy: null, checked: true }])
        expect(microsoft.memberCalls).toHaveLength(1)
        expect(await stateOf(mention(nextMessageId(), { sender: person.sender }))).toBe('sole')
        expect(microsoft.memberCalls).toHaveLength(1)
      })

      it('another email: the check ends the link, and the thread is not followed', async () => {
        const root = nextMessageId()
        const person = await linkedByEmail()
        microsoft.joined({ ...person, email: `changed-${person.email}` })
        const info = routeInfoLines()
        const { response, statements } = await post(mention(root, { sender: person.sender }))
        expect(response.body).toEqual({ ok: true, threadState: 'none' })
        expect(info.mock.calls).toEqual([notStarted('medium_account_not_found')])
        expect(statements).toEqual(['SELECT'])
        expect(await rows(root)).toEqual([])
        expect(await links(person)).toEqual([{ endedBy: 'email_revalidation', checked: false }])
        expect(microsoft.memberCalls).toHaveLength(1)
      })

      it('a check that fails: the link is kept unchecked, and the thread is followed', async () => {
        const root = nextMessageId()
        const person = await linkedByEmail()
        microsoft.queueMember(() =>
          Response.json({ error: { code: 'ServiceError' } }, { status: 500 })
        )
        expect(await stateOf(mention(root, { sender: person.sender }))).toBe('sole')
        expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
        expect(await links(person)).toEqual([{ endedBy: null, checked: false }])
        expect(microsoft.memberCalls).toHaveLength(1)
      })
    })

    it.each([
      ['the target', 1, 'teams_target_read_failed'],
      ['the access check', 2, 'teams_sender_access_failed'],
    ])('502 and no row when %s cannot read the channel resource', async (_name, failing, error) => {
      const root = nextMessageId()
      const read = gateway.getResource.bind(gateway)
      const getResource = vi.spyOn(gateway, 'getResource')
      getResource.mockImplementation((...args) =>
        getResource.mock.calls.length === failing
          ? Promise.reject(Object.assign(new Error('fixture read failure'), { statusCode: 503 }))
          : read(...args)
      )
      const { response, statements } = await post(mention(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error })
      expect(statements).toEqual(['SELECT'])
      expect(getResource).toHaveBeenCalledTimes(failing)
      expect(await rows(root)).toEqual([])
      getResource.mockImplementation(read)
      expect(await stateOf(mention(root))).toBe('sole')
    })

    it('is not checked when the bot already has a row', async () => {
      const root = nextMessageId()
      const person = await linkedWithoutAccess()
      expect(await stateOf(mention(root))).toBe('sole')
      const getResource = vi.spyOn(gateway, 'getResource')
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.body).toEqual({ ok: true, threadState: 'sole' })
      expect(statements).toEqual(['SELECT'])
      expect(getResource).not.toHaveBeenCalled()
      // Witness: in a thread without a row the same sender is checked.
      expect(await stateOf(mention(nextMessageId(), { sender: person.sender }))).toBe('none')
      expect(getResource).toHaveBeenCalledTimes(2)
    })

    it('is not checked when the mention names another bot: the row is stored already shared', async () => {
      const root = nextMessageId()
      const person = await linkedWithoutAccess()
      const getResource = vi.spyOn(gateway, 'getResource')
      const { response, statements } = await post(
        mention(root, { sender: person.sender, namesAnotherBot: true })
      )
      expect(response.body).toEqual({ ok: true, threadState: 'shared' })
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(getResource).not.toHaveBeenCalled()
      expect(await stateOf(mention(nextMessageId(), { sender: person.sender }))).toBe('none')
      expect(getResource).toHaveBeenCalledTimes(2)
    })

    it('without access, under the bot post: the mention stores nothing, a plain reply does', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const { sender } = await linkedWithoutAccess()
      expect(await stateOf(mention(root, { sender }))).toBe('none')
      expect(await rows(root)).toEqual([])
      expect(microsoft.graphCalls).toHaveLength(0)
      expect(await stateOf(reply(root, { sender }))).toBe('sole')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(microsoft.graphCalls).toHaveLength(1)
    })

    it('without access, in a thread our other bot follows: that bot stops by its own delivery', async () => {
      const root = nextMessageId()
      const { sender } = await linkedWithoutAccess()
      expect(await stateOf(mention(root), appB)).toBe('sole')
      expect(await stateOf(mention(root, { sender }), appA)).toBe('none')
      expect(await rows(root)).toEqual([{ ref: appB.ref, shared: false }])
      expect(await stateOf(reply(root), appB)).toBe('sole')
      expect(await stateOf(reply(root, { sender, namesAnotherBot: true }), appB)).toBe('shared')
      expect(await rows(root)).toEqual([{ ref: appB.ref, shared: true }])
    })

    it('without access, before our other bot is mentioned: only that bot follows the thread', async () => {
      const root = nextMessageId()
      const person = stranger()
      microsoft.postedByPerson(root)
      expect(await stateOf(mention(root, { sender: person.sender }), appA)).toBe('none')
      expect(microsoft.memberCalls).toHaveLength(1)
      expect(await stateOf(mention(root), appB)).toBe('sole')
      expect(await stateOf(reply(root, { namesAnotherBot: true }), appA)).toBe('none')
      expect(await rows(root)).toEqual([{ ref: appB.ref, shared: false }])
      expect(await stateOf(reply(root), appB)).toBe('sole')
    })
  })

  describe('another bot in the thread', () => {
    it('a reply that names another bot shares a followed thread for good', async () => {
      const root = nextMessageId()
      expect(await stateOf(mention(root))).toBe('sole')
      const { response, statements } = await post(reply(root, { namesAnotherBot: true }))
      expect(response.body).toEqual({ ok: true, threadState: 'shared' })
      expect(statements).toEqual(['SELECT', 'UPDATE'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(await stateOf(reply(root))).toBe('shared')
      expect(await stateOf(mention(root))).toBe('shared')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
    })

    it('a later mention that names another bot shares a followed thread in its insert', async () => {
      const root = nextMessageId()
      expect(await stateOf(mention(root))).toBe('sole')
      const { response, statements } = await post(mention(root, { namesAnotherBot: true }))
      expect(response.body).toEqual({ ok: true, threadState: 'shared' })
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(await stateOf(reply(root))).toBe('shared')
    })

    it('the row of our other channel makes the thread shared for both', async () => {
      const root = nextMessageId()
      expect(await stateOf(mention(root), appB)).toBe('sole')
      expect(await stateOf(mention(root), appA)).toBe('shared')
      expect(await stateOf(reply(root), appB)).toBe('shared')
      expect(await rows(root)).toEqual([
        { ref: appA.ref, shared: false },
        { ref: appB.ref, shared: false },
      ])
    })
  })

  describe('insert already shared, on an existing row', () => {
    const key = (threadRootId: string): ThreadKey => ({
      communicationChannelRef: 'channels/store-teams',
      conversationId: TEAMS_CHANNEL,
      threadRootId,
    })

    async function sharedSince(rootId: string): Promise<string | null> {
      const result = await pool.query<{ at: string | null }>(
        `SELECT shared_since::text AS at FROM communication_channel_thread_participation
          WHERE conversation_id = $1 AND thread_root_id = $2`,
        [TEAMS_CHANNEL, rootId]
      )
      expect(result.rows).toHaveLength(1)
      return result.rows[0].at
    }

    it('shares a row that is not shared', async () => {
      const root = nextMessageId()
      await insertThreadParticipation(pool, key(root), { shared: false })
      expect(await sharedSince(root)).toBeNull()
      await insertThreadParticipation(pool, key(root), { shared: true })
      expect(await sharedSince(root)).not.toBeNull()
      expect(await readThreadState(pool, key(root))).toBe('shared')
    })

    it.each([true, false])('keeps the time of a shared row, with shared %s', async shared => {
      const root = nextMessageId()
      await insertThreadParticipation(pool, key(root), { shared: false })
      await markThreadShared(pool, key(root))
      const first = await sharedSince(root)
      expect(first).not.toBeNull()
      await insertThreadParticipation(pool, key(root), { shared })
      expect(await sharedSince(root)).toBe(first)
    })
  })

  describe('failures and refusals', () => {
    const poolExhausted = new Error('timeout exceeded when trying to connect')
    const statementRefused = Object.assign(new Error('fixture statement failure'), {
      code: '57014',
    })

    it.each([
      ['the insert is refused', 'INSERT', statementRefused, 'mention', []],
      ['the insert finds no free connection', 'INSERT', poolExhausted, 'mention', []],
      ['the state read is refused', 'SELECT', statementRefused, 'reply', [false]],
      ['the state read finds no free connection', 'SELECT', poolExhausted, 'reply', [false]],
      ['the share mark is refused', 'UPDATE', statementRefused, 'share', [false]],
    ] as const)('502 when %s', async (_name, statement, error, kind, stored) => {
      const root = nextMessageId()
      if (kind !== 'mention') expect(await stateOf(mention(root))).toBe('sole')
      const message =
        kind === 'mention' ? mention(root) : reply(root, { namesAnotherBot: kind === 'share' })
      pg.fail = { statement, error }
      const failed = await post(message)
      expect(failed.response.status).toBe(502)
      expect(failed.response.body).toEqual({ error: 'teams_thread_participation_failed' })
      expect(failed.statements.at(-1)).toBe(statement)
      expect(await rows(root)).toEqual(stored.map(shared => ({ ref: appA.ref, shared })))
      // Witness: the same message is answered once the database works again.
      pg.fail = null
      expect(await stateOf(message)).toBe(kind === 'share' ? 'shared' : 'sole')
    })

    it('an insert that commits before a failed state read keeps the row; a later reply is followed', async () => {
      const root = nextMessageId()
      const refuse = () => {
        throw statementRefused
      }
      beforeNext('SELECT', refuse, 1)
      const { response, statements } = await post(mention(root))
      expect(response.status).toBe(502)
      expect(statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(await stateOf(reply(root))).toBe('sole')
    })

    it('a first mention whose first state read fails stores no row; a later mention is followed', async () => {
      const root = nextMessageId()
      const getResource = vi.spyOn(gateway, 'getResource')
      pg.fail = { statement: 'SELECT', error: statementRefused }
      const { response, statements } = await post(mention(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_thread_participation_failed' })
      expect(statements).toEqual(['SELECT'])
      expect(getResource).not.toHaveBeenCalled()
      expect(await rows(root)).toEqual([])
      pg.fail = null
      expect(await stateOf(mention(root))).toBe('sole')
    })

    it('known gap: after a failed share mark the thread is still followed until another bot is named again', async () => {
      const root = nextMessageId()
      expect(await stateOf(mention(root))).toBe('sole')
      pg.fail = { statement: 'UPDATE', error: statementRefused }
      const { response } = await post(reply(root, { namesAnotherBot: true }))
      expect(response.status).toBe(502)
      pg.fail = null
      expect(await stateOf(reply(root))).toBe('sole')
      expect(await stateOf(reply(root, { namesAnotherBot: true }))).toBe('shared')
      expect(await stateOf(reply(root))).toBe('shared')
    })

    const valid = {
      channelId: TEAMS_CHANNEL,
      rootId: '1764400000000',
      teamGroupId: TEAM_GROUP_ID,
      namesThisBot: true,
      namesAnotherBot: false,
      opensThread: true,
      sender: {
        providerUserId: '29:fixture-person',
        providerDirectoryUserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        providerChannelId: TEAMS_CHANNEL,
        serviceUrl: 'https://smba.trafficmanager.net/fixture/',
      },
    }
    const without = (field: keyof typeof valid) => {
      const body: Record<string, unknown> = { ...valid }
      delete body[field]
      return body
    }
    const withSender = (fields: Record<string, unknown>) => ({
      ...valid,
      sender: { ...valid.sender, ...fields },
    })
    const withoutInSender = (field: keyof typeof valid.sender) => {
      const sender: Record<string, unknown> = { ...valid.sender }
      delete sender[field]
      return { ...valid, sender }
    }
    it.each<[string, unknown]>([
      ['an empty body', {}],
      ['a list', [valid]],
      ['no channel id', without('channelId')],
      ['an empty channel id', { ...valid, channelId: '' }],
      ['a channel id of 257 characters', { ...valid, channelId: 'c'.repeat(257) }],
      ['a channel id that is not text', { ...valid, channelId: 7 }],
      ['a channel id of one dot', { ...valid, channelId: '.' }],
      ['a channel id of two dots', { ...valid, channelId: '..' }],
      ['no root id', without('rootId')],
      ['an empty root id', { ...valid, rootId: '' }],
      ['a root id of 129 characters', { ...valid, rootId: '1'.repeat(129) }],
      ['a root id that is not text', { ...valid, rootId: 1764400000000 }],
      ['a root id of one dot', { ...valid, rootId: '.' }],
      ['a root id of two dots', { ...valid, rootId: '..' }],
      ['no team group id', without('teamGroupId')],
      ['a team group id that is not a GUID', { ...valid, teamGroupId: '19:team@thread.tacv2' }],
      ['no namesThisBot', without('namesThisBot')],
      ['a namesThisBot that is not a boolean', { ...valid, namesThisBot: 'true' }],
      ['no namesAnotherBot', without('namesAnotherBot')],
      ['a namesAnotherBot that is not a boolean', { ...valid, namesAnotherBot: 0 }],
      ['no opensThread', without('opensThread')],
      ['an opensThread that is not a boolean', { ...valid, opensThread: null }],
      ['an unknown field', { ...valid, extra: true }],
      ['no sender', without('sender')],
      ['a sender that is null', { ...valid, sender: null }],
      ['a sender that is a list', { ...valid, sender: [valid.sender] }],
      ['an unknown field of the sender', withSender({ extra: true })],
      ['no user id', withoutInSender('providerUserId')],
      ['an empty user id', withSender({ providerUserId: '' })],
      ['a user id of 257 characters', withSender({ providerUserId: 'u'.repeat(257) })],
      ['no directory id field', withoutInSender('providerDirectoryUserId')],
      ['a directory id that is not a GUID', withSender({ providerDirectoryUserId: 'person' })],
      ['an empty directory id', withSender({ providerDirectoryUserId: '' })],
      ['no conversation id of the sender', withoutInSender('providerChannelId')],
      ['an empty conversation id of the sender', withSender({ providerChannelId: '' })],
      [
        'a conversation id of the sender of 257 characters',
        withSender({ providerChannelId: 'c'.repeat(257) }),
      ],
      ['no service URL', withoutInSender('serviceUrl')],
      ['an empty service URL', withSender({ serviceUrl: '' })],
      ['a service URL of 2049 characters', withSender({ serviceUrl: 'u'.repeat(2049) })],
      ['a service URL that is not text', withSender({ serviceUrl: 7 })],
    ])('400 and no statement for %s', async (_name, body) => {
      const { response, statements } = await post(body)
      expect(response.status).toBe(400)
      expect(response.body).toEqual({ error: 'invalid_teams_thread_message' })
      expect(statements).toEqual([])
      // Witness: the valid body these are built from runs its statements.
      const accepted = await post({
        ...valid,
        rootId: nextMessageId(),
        sender: member.sender,
      })
      expect(accepted.response.status).toBe(200)
      expect(accepted.statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
    })

    it('accepts ids of the longest length', async () => {
      const longest = {
        ...valid,
        channelId: 'c'.repeat(256),
        rootId: nextMessageId().padEnd(128),
        sender: {
          providerUserId: 'u'.repeat(256),
          providerDirectoryUserId: member.directoryUserId,
          providerChannelId: 'c'.repeat(256),
          serviceUrl: 'https://smba.trafficmanager.net/'.padEnd(2048, 'u'),
        },
      }
      const { response } = await post(longest)
      expect(response.body).toEqual({ ok: true, threadState: 'sole' })
    })

    it('400 for a target id that does not decode, and no statement', async () => {
      const { response, statements } = await post(valid, {
        ...appA,
        targetId: 'teams:not-a-target',
      })
      expect(response.status).toBe(400)
      expect(response.body).toEqual({ error: 'invalid_target_id' })
      expect(statements).toEqual([])
      const accepted = await post({ ...valid, rootId: nextMessageId(), sender: member.sender })
      expect(accepted.statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
    })

    it.each<[string, Record<string, string>]>([
      ['no credential', {}],
      [
        'another service with its own token',
        { authorization: 'Bearer dev-rpc-proxy-token', 'x-service-token': 'rpc-proxy' },
      ],
      [
        'a wrong token',
        {
          authorization: 'Bearer fixture-wrong-token',
          'x-service-token': 'workflow-approval-reader',
        },
      ],
    ])('401 and no statement for %s', async (_name, headers) => {
      const body = { ...valid, rootId: nextMessageId(), sender: member.sender }
      const refused = await request(app)
        .post(participationPath(appA.targetId))
        .set(headers)
        .send(body)
      expect(refused.status).toBe(401)
      expect(pg.statements).toEqual([])
      expect(await rows(body.rootId)).toEqual([])
      const accepted = await request(app)
        .post(participationPath(appA.targetId))
        .set({
          authorization: `Bearer ${READER_TOKEN}`,
          'x-service-token': 'workflow-approval-reader',
        })
        .send(body)
      expect(accepted.status).toBe(200)
      expect(pg.statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
    })
  })

  describe('replies in a thread without a row', () => {
    it('under the bot post: one read of the first message, then the row answers', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const { response, statements } = await post(reply(root))
      expect(response.body).toEqual({ ok: true, threadState: 'sole' })
      expect(statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])

      expect(microsoft.tokenCalls).toHaveLength(1)
      const form = new URLSearchParams(String(microsoft.tokenCalls[0].init.body))
      expect(form.get('scope')).toBe('https://graph.microsoft.com/.default')
      expect(form.get('client_id')).toBe(appA.appId)
      expect(microsoft.graphCalls).toHaveLength(1)
      const [read] = microsoft.graphCalls
      expect(read.url).toBe(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_GROUP_ID}/channels/${encodeURIComponent(
          TEAMS_CHANNEL
        )}/messages/${root}`
      )
      expect(read.init.redirect).toBe('error')
      expect(new Headers(read.init.headers).get('authorization')).toBe(
        'Bearer fixture-graph-token-1'
      )

      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(1)
    })

    it('under the bot post, naming another bot: the row is stored already shared', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const { response, statements } = await post(reply(root, { namesAnotherBot: true }))
      expect(response.body).toEqual({ ok: true, threadState: 'shared' })
      expect(statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(await stateOf(reply(root))).toBe('shared')
      expect(microsoft.graphCalls).toHaveLength(1)
    })

    it.each([
      ['a person', (root: string) => microsoft.postedByPerson(root)],
      ['the system', (root: string) => microsoft.postedBySystem(root)],
      ['our other app', (root: string) => microsoft.postedByApp(root, appB)],
      ['nobody: the message does not exist', () => undefined],
    ])('under a post by %s: none, read once in 24 hours', async (_name, posted) => {
      vi.useFakeTimers({ toFake: ['performance'] })
      const root = nextMessageId()
      posted(root)
      const { response, statements } = await post(reply(root))
      expect(response.body).toEqual({ ok: true, threadState: 'none' })
      expect(statements).toEqual(['SELECT'])
      expect(await stateOf(reply(root))).toBe('none')
      expect(microsoft.graphCalls).toHaveLength(1)
      expect(await rows(root)).toEqual([])
      vi.advanceTimersByTime(24 * 60 * 60 * 1000)
      expect(await stateOf(reply(root))).toBe('none')
      expect(microsoft.graphCalls).toHaveLength(2)
    })

    it('a mention wins over a thread remembered as somebody else’s', async () => {
      const root = nextMessageId()
      microsoft.postedByPerson(root)
      expect(await stateOf(reply(root))).toBe('none')
      expect(await stateOf(mention(root))).toBe('sole')
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(1)
    })

    it('without permission to read the channel: none, and not remembered', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      microsoft.queueGraph(() => Response.json({ error: { code: 'Forbidden' } }, { status: 403 }))
      expect(await stateOf(reply(root))).toBe('none')
      expect(await rows(root)).toEqual([])
      // Once the permission is there, the next reply is followed.
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(2)
    })

    it('without the team group id: none, no read, and not remembered', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const { response, statements } = await post(reply(root, { teamGroupId: null }))
      expect(response.body).toEqual({ ok: true, threadState: 'none' })
      expect(statements).toEqual(['SELECT'])
      expect(microsoft.graphCalls).toHaveLength(0)
      expect(microsoft.tokenCalls).toHaveLength(0)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(1)
    })

    it('reads the channel resource only when it reads the first message or checks the sender', async () => {
      const getResource = vi.spyOn(gateway, 'getResource')
      const root = nextMessageId()
      expect(await stateOf(mention(root))).toBe('sole')
      // The target, then the access check's own read.
      expect(getResource).toHaveBeenCalledTimes(2)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(await stateOf(mention(root))).toBe('sole')
      expect(getResource).toHaveBeenCalledTimes(2)
      expect(await stateOf(reply(nextMessageId()))).toBe('none')
      expect(getResource).toHaveBeenCalledTimes(3)
    })
  })

  describe('a first message that cannot be read', () => {
    const answers = (status: number, body: unknown = { error: { code: 'fixture' } }) =>
      Response.json(body, { status })
    const networkError = () => {
      throw new TypeError('fetch failed')
    }

    it.each<[string, () => void, string]>([
      ['401', () => microsoft.queueGraph(() => answers(401)), 'graph_http_401'],
      ['429', () => microsoft.queueGraph(() => answers(429)), 'graph_http_429'],
      ['500', () => microsoft.queueGraph(() => answers(500)), 'graph_http_500'],
      ['503', () => microsoft.queueGraph(() => answers(503)), 'graph_http_503'],
      ['a network error', () => microsoft.queueGraph(networkError), 'graph_network_error'],
      [
        'a body that is not JSON',
        () => microsoft.queueGraph(() => new Response('<html></html>')),
        'graph_invalid_body',
      ],
      [
        'a refused token',
        () => microsoft.queueToken(() => answers(401, { error: 'invalid_client' })),
        'graph_token_exchange_failed',
      ],
      [
        'a network error on the token',
        () => microsoft.queueToken(networkError),
        'graph_token_network_error',
      ],
    ])('502 for %s, and the next reply reads again', async (_name, arrange, providerError) => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      arrange()
      const { response, statements } = await post(reply(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_thread_author_failed', providerError })
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      expect(await stateOf(reply(root))).toBe('sole')
    })

    it('502 when the channel resource cannot be read', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      gateway.failGetResource('communicationchannels', { statusCode: 503 })
      const { response } = await post(reply(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_target_read_failed' })
      expect(microsoft.tokenCalls).toHaveLength(0)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.tokenCalls).toHaveLength(1)
    })

    it('502 when the channel has no app password', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      gateway.seedSecret(`${appA.name}-credentials`, 'channels', { data: {} })
      const { response } = await post(reply(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_app_password_missing' })
      expect(microsoft.tokenCalls).toHaveLength(0)
      gateway.seedSecret(`${appA.name}-credentials`, 'channels', {
        data: { 'teams-app-password': Buffer.from(appA.appPassword).toString('base64') },
      })
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.tokenCalls).toHaveLength(1)
    })

    it('502 when the channel resource is incomplete', async () => {
      const root = nextMessageId()
      const { spec } = (await gateway.getResource(
        'communicationchannels',
        appA.name,
        'channels'
      )) as { spec: { hostRef?: string } }
      delete spec.hostRef
      const { response, statements } = await post(reply(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_target_not_ready' })
      expect(statements).toEqual(['SELECT'])
    })

    it('a late 401 of an old token keeps the newer token', async () => {
      const [first, second, third, fourth] = Array.from({ length: 4 }, () => nextMessageId())
      for (const root of [first, second, third, fourth]) microsoft.postedByPerson(root)
      const late = new Gate()
      microsoft.queueGraph(async () => {
        await late.wait()
        return answers(401)
      })
      const firstCall = start(reply(first))
      await late.reached
      // The second read uses the same token and drops it.
      microsoft.queueGraph(() => answers(401))
      expect((await post(reply(second))).response.status).toBe(502)
      expect(await stateOf(reply(third))).toBe('none')
      expect(microsoft.tokenCalls).toHaveLength(2)
      late.open()
      expect((await firstCall).status).toBe(502)
      expect(await stateOf(reply(fourth))).toBe('none')
      expect(microsoft.tokenCalls).toHaveLength(2)
      expect(
        microsoft.graphCalls.map(call => new Headers(call.init.headers).get('authorization'))
      ).toEqual([
        'Bearer fixture-graph-token-1',
        'Bearer fixture-graph-token-1',
        'Bearer fixture-graph-token-2',
        'Bearer fixture-graph-token-2',
      ])
    })

    it('known gap: a reply that names another bot and cannot be read leaves the thread to the next reply', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      microsoft.queueGraph(() => answers(503))
      expect((await post(reply(root, { namesAnotherBot: true }))).response.status).toBe(502)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(await stateOf(reply(root, { namesAnotherBot: true }))).toBe('shared')
      expect(await stateOf(reply(root))).toBe('shared')
    })
  })

  describe('the deadline of 3500 ms', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    })

    function pass(ms: number): void {
      vi.setSystemTime(Date.now() + ms)
    }

    /** Lets `ms` pass on the clock just before a statement runs (see `beforeNext`). */
    function passBefore(statement: Statement, ms: number, skip = 0): void {
      beforeNext(statement, () => pass(ms), skip)
    }

    it('answers when 3499 ms have passed', async () => {
      passBefore('SELECT', 3499)
      expect(await stateOf(mention(nextMessageId()))).toBe('sole')
    })

    it('answers the state when it ends during the last statement', async () => {
      const root = nextMessageId()
      passBefore('SELECT', 3500, 1)
      const { response, statements } = await post(mention(root))
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ok: true, threadState: 'sole' })
      expect(statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(await stateOf(reply(root))).toBe('sole')
    })

    it('502 without the next statement when it ends during the insert', async () => {
      passBefore('INSERT', 3500)
      const { response, statements } = await post(mention(nextMessageId()))
      expect(response.status).toBe(502)
      expect(statements).toEqual(['SELECT', 'INSERT'])
    })

    it('502 without the access check or a row when it ends during the first state read', async () => {
      const root = nextMessageId()
      const getResource = vi.spyOn(gateway, 'getResource')
      passBefore('SELECT', 3500)
      const { response, statements } = await post(mention(root))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_thread_participation_timeout' })
      expect(statements).toEqual(['SELECT'])
      expect(getResource).not.toHaveBeenCalled()
      expect(await rows(root)).toEqual([])
      expect(await stateOf(mention(root))).toBe('sole')
      expect(getResource).toHaveBeenCalledTimes(2)
    })

    it('502 without a row when it ends while a sender with access is looked up; the sender is linked', async () => {
      const root = nextMessageId()
      const person = await newcomer(grantDirectAccess)
      microsoft.queueMember(call => {
        pass(3500)
        return microsoft.storedMember(call)
      })
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_thread_participation_timeout' })
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      // Witness: the check ran to its end.
      expect(await identities(person)).toEqual([{ userId: person.userId, disabledReason: null }])
      expect(await accounts(person)).toEqual([
        {
          providerUserId: person.sender.providerUserId,
          conversation: TEAMS_CHANNEL,
          ref: appA.ref,
        },
      ])
    })

    it('answers none without a row when it ends before a sender is found to have no user', async () => {
      const root = nextMessageId()
      const person = stranger()
      microsoft.queueMember(call => {
        pass(3500)
        return microsoft.storedMember(call)
      })
      const { response, statements } = await post(mention(root, { sender: person.sender }))
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ok: true, threadState: 'none' })
      expect(statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])
      expect(await remembered(person)).toEqual([{ ref: appA.ref, outcome: 'no_user_match' }])
    })

    it('502 for the time, not for the lookup, when it ends before the lookup fails', async () => {
      const root = nextMessageId()
      const person = await newcomer(grantDirectAccess)
      microsoft.queueMember(() => {
        pass(3500)
        return Response.json({ error: { code: 'ServiceError' } }, { status: 500 })
      })
      const { response } = await post(mention(root, { sender: person.sender }))
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'teams_thread_participation_timeout' })
      expect(microsoft.memberCalls).toHaveLength(1)
      expect(await rows(root)).toEqual([])
    })

    it('502 without a token request when it ends before that request', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      passBefore('SELECT', 3500)
      const { response } = await post(reply(root))
      expect(response.status).toBe(502)
      expect(microsoft.tokenCalls).toHaveLength(0)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.tokenCalls).toHaveLength(1)
    })

    it('502 without the message read when it ends during the token request', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      microsoft.queueToken(() => {
        vi.setSystemTime(Date.now() + 3500)
        return Response.json({ access_token: 'fixture-graph-token-slow', expires_in: 3599 })
      })
      const { response } = await post(reply(root))
      expect(response.status).toBe(502)
      expect(microsoft.tokenCalls).toHaveLength(1)
      expect(microsoft.graphCalls).toHaveLength(0)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(1)
    })
  })

  describe('overlapping messages of one thread', () => {
    it('a reply that names another bot, read before the first mention is stored, does not count', async () => {
      const root = nextMessageId()
      microsoft.postedByPerson(root)
      const graph = holdGraph()
      const naming = start(reply(root, { namesAnotherBot: true }))
      await graph.reached
      expect(await stateOf(mention(root))).toBe('sole')
      graph.open()
      expect((await naming).body).toEqual({ ok: true, threadState: 'none' })
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(await stateOf(reply(root))).toBe('sole')
    })

    it.each([
      ['the first mention', () => undefined, mention],
      ['a reply under the bot post', (root: string) => microsoft.postedByApp(root, appA), reply],
    ])(
      'a reply that names another bot, read after the row of %s, shares the thread',
      async (_name, posted, message) => {
        const root = nextMessageId()
        posted(root)
        const read = holdNext('SELECT')
        const naming = start(reply(root, { namesAnotherBot: true }))
        await read.reached
        expect(await stateOf(message(root))).toBe('sole')
        read.open()
        expect((await naming).body).toEqual({ ok: true, threadState: 'shared' })
        expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
        expect(await stateOf(reply(root))).toBe('shared')
      }
    )

    it('a shared row stored during the read of the first message is answered shared', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const graph = holdGraph()
      const plain = start(reply(root))
      await graph.reached
      expect(await stateOf(mention(root, { namesAnotherBot: true }))).toBe('shared')
      graph.open()
      expect((await plain).body).toEqual({ ok: true, threadState: 'shared' })
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
    })

    it.each([
      ['the one that names a bot is stored first', true],
      ['the plain one is stored first', false],
    ])(
      'two replies under the bot post, one naming another bot: %s, and the thread ends shared',
      async (_name, namingFirst) => {
        const root = nextMessageId()
        microsoft.postedByApp(root, appA)
        const graph = [holdGraph(), holdGraph()]
        const first = start(reply(root, { namesAnotherBot: namingFirst }))
        await graph[0].reached
        const second = start(reply(root, { namesAnotherBot: !namingFirst }))
        await graph[1].reached
        graph[0].open()
        expect((await first).body.threadState).toBe(namingFirst ? 'shared' : 'sole')
        graph[1].open()
        expect((await second).body.threadState).toBe('shared')
        expect(pg.statements).toEqual(['SELECT', 'SELECT', 'INSERT', 'SELECT', 'INSERT', 'SELECT'])
        expect(microsoft.graphCalls).toHaveLength(2)
        expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
        expect(await stateOf(reply(root))).toBe('shared')
      }
    )

    it('replies at once in a thread without a row each read the first message; later ones do not', async () => {
      const root = nextMessageId()
      microsoft.postedByApp(root, appA)
      const graph = [holdGraph(), holdGraph(), holdGraph()]
      const calls = graph.map(() => start(reply(root)))
      await Promise.all(graph.map(gate => gate.reached))
      for (const gate of graph) gate.open()
      const answers = await Promise.all(calls)
      expect(answers.map(answer => answer.body.threadState)).toEqual(['sole', 'sole', 'sole'])
      expect(microsoft.graphCalls).toHaveLength(3)
      expect(await stateOf(reply(root))).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(3)
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('known gap: a reply handled before the insert of the mention commits is answered none', async () => {
      const root = nextMessageId()
      microsoft.postedByPerson(root)
      const insert = holdNext('INSERT')
      const opening = start(mention(root))
      await insert.reached
      expect(await stateOf(reply(root))).toBe('none')
      insert.open()
      expect((await opening).body.threadState).toBe('sole')
      expect(await stateOf(reply(root))).toBe('sole')
    })

    it('a caller that stops waiting does not undo the row', async () => {
      const root = nextMessageId()
      const insert = holdNext('INSERT')
      const read = holdNext('SELECT', 1)
      const abandoned = postParticipation(app, appA, mention(root))
      let answered = false
      abandoned.end(() => {
        answered = true
      })
      await insert.reached
      abandoned.abort()
      insert.open()
      await read.reached
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      read.open()
      expect(await stateOf(reply(root))).toBe('sole')
      expect(answered).toBe(false)
    })
  })

  describe('replicas and restarts', () => {
    it('two replicas share the row and each keeps its own memory', async () => {
      const replica = createApp(gateway as never)
      const person = nextMessageId()
      microsoft.postedByPerson(person)
      for (const on of [app, replica, app, replica]) {
        expect(await stateOf(reply(person), appA, on)).toBe('none')
      }
      expect(microsoft.graphCalls).toHaveLength(2)
      expect(microsoft.tokenCalls).toHaveLength(2)

      const own = nextMessageId()
      microsoft.postedByApp(own, appA)
      expect(await stateOf(reply(own), appA, app)).toBe('sole')
      expect(await stateOf(reply(own, { namesAnotherBot: true }), appA, replica)).toBe('shared')
      expect(await stateOf(reply(own), appA, app)).toBe('shared')
      expect(microsoft.graphCalls).toHaveLength(3)
    })

    it('a restart keeps the rows and reads the first message of other threads again', async () => {
      const followed = nextMessageId()
      const person = nextMessageId()
      microsoft.postedByPerson(person)
      expect(await stateOf(mention(followed))).toBe('sole')
      expect(await stateOf(reply(person))).toBe('none')
      const restarted = createApp(gateway as never)
      expect(await stateOf(reply(followed), appA, restarted)).toBe('sole')
      expect(microsoft.graphCalls).toHaveLength(1)
      expect(await stateOf(reply(person), appA, restarted)).toBe('none')
      expect(microsoft.graphCalls).toHaveLength(2)
    })
  })
})
