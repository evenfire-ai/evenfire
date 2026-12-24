import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from './helpers/fakeSlackWebApi.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  BOT_A,
  BOT_B,
  CHANNEL,
  OTHER_PERSON,
  PERSON,
  READER_TOKEN,
  type SlackApp,
  type SlackAppSettings,
  nextTs,
  seedSlackApp,
  slackEdit,
  slackMessage,
  verifiedBody,
  verifySlackEvent,
} from './helpers/slackVerifyHarness.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// C6 S3 (X3, X4, X7, X12) and the route half of S4 (X5, X6): the verify route's
// participation work on real PostgreSQL, with the store's statements counted
// (K-1: at most one insert, exactly one state read, at most one update; none
// without `opensThread`, for a DM, a bot post, or a failed auth.test) and the
// Slack users.info calls counted (K-2).

const routeTestState = vi.hoisted(() => ({
  databasePool: null as unknown,
  statements: [] as string[],
  /** A participation statement kind (`UPDATE`, ...) that fails after it is recorded. */
  failStatement: null as string | null,
}))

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
        if (property === 'query' && typeof value === 'function') {
          return (text: unknown, ...rest: unknown[]) => {
            if (
              typeof text === 'string' &&
              text.includes('communication_channel_thread_participation')
            ) {
              const statement = text.trim().split(/\s+/)[0].toUpperCase()
              routeTestState.statements.push(statement)
              if (routeTestState.failStatement === statement) {
                return Promise.reject(new Error('fixture_statement_failure'))
              }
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

// The reader's bare-mention verify requests (C6 S4 captures them from the
// reader's `createServer`; S15 replays them here). Their signed events name
// this bot, channel and timestamps.
const BARE_MENTION_FIXTURE = new URL(
  './fixtures/verify-signature-slack-request-body-bare-mention.json',
  import.meta.url
)
const BARE_MENTION_REPLY_FIXTURE = new URL(
  './fixtures/verify-signature-slack-request-body-bare-mention-reply.json',
  import.meta.url
)
const FIXTURE_BOT = 'U0FIXTUREA'
const FIXTURE_CHANNEL = 'C0FIXTURE1'
const FIXTURE_TOP_LEVEL_TS = '1764500000.000200'
const FIXTURE_THREAD_ROOT_TS = '1764500000.000100'

/** A verify request fixture and the Slack event its `rawBodyBase64` carries. */
function readVerifyFixture(file: URL): {
  request: Record<string, unknown>
  event: Record<string, unknown>
} {
  const fields = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  expect(Object.keys(fields).sort()).toEqual(
    ['botIdentity', 'opensThread', 'rawBodyBase64', 'signature', 'timestamp'].sort()
  )
  expect(fields.botIdentity).toBe('required')
  const payload = JSON.parse(
    Buffer.from(String(fields.rawBodyBase64), 'base64').toString('utf8')
  ) as { event: Record<string, unknown> }
  return { request: fields, event: payload.event }
}

describeRealPostgres('verify-signature thread participation (S3, S4)', () => {
  let adminPool: Pool
  let pool: Pool
  let fake: FakeSlackWebApi
  let previousSlackApiRoot: string
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>
  let appA: SlackApp
  let appB: SlackApp
  const database = `thread_route_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    routeTestState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    fake = await startFakeSlackWebApi()
    previousSlackApiRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = fake.baseUrl
  })

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousSlackApiRoot
    await fake?.close()
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    routeTestState.databasePool = pool
    routeTestState.failStatement = null
    fake.reset()
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
    appA = await seedSlackApp(gateway, fake, 'slack-a', BOT_A)
    appB = await seedSlackApp(gateway, fake, 'slack-b', BOT_B)
    fake.user(appA.token, BOT_B, { kind: 'user', isBot: true })
    fake.user(appB.token, BOT_A, { kind: 'user', isBot: true })
    fake.user(appA.token, PERSON, { kind: 'user', isBot: false })
    routeTestState.statements.length = 0
  })

  async function rows(threadRootId: string): Promise<Row[]> {
    const result = await pool.query<Row>(
      `SELECT communication_channel_ref AS ref, shared_since IS NOT NULL AS shared
         FROM communication_channel_thread_participation
        WHERE conversation_id = $1 AND thread_root_id = $2
        ORDER BY communication_channel_ref`,
      [CHANNEL, threadRootId]
    )
    return result.rows
  }

  /** One verify call; returns the response and the store statements it made. */
  async function verify(slackApp: SlackApp, payload: unknown, opensThread?: unknown) {
    routeTestState.statements.length = 0
    const response = await verifySlackEvent(app, slackApp, payload, { opensThread })
    return { response, statements: [...routeTestState.statements] }
  }

  function reply(root: string, text: string, parentUserId?: string) {
    return slackMessage({ ts: nextTs(), threadTs: root, text, parentUserId })
  }

  /** Opens a thread A follows alone and returns its root. */
  async function soleThread(): Promise<string> {
    const root = nextTs()
    const { response } = await verify(
      appA,
      slackMessage({ ts: root, text: `<@${BOT_A}> start` }),
      true
    )
    expect(response.body.threadState).toBe('sole')
    return root
  }

  async function fixtureRows(threadRootId: string): Promise<Row[]> {
    const result = await pool.query<Row>(
      `SELECT communication_channel_ref AS ref, shared_since IS NOT NULL AS shared
         FROM communication_channel_thread_participation
        WHERE conversation_id = $1 AND thread_root_id = $2
        ORDER BY communication_channel_ref`,
      [FIXTURE_CHANNEL, threadRootId]
    )
    return result.rows
  }

  /** One verify call with a reader request fixture's own bytes, signed for `slackApp`. */
  async function replayVerifyFixture(slackApp: SlackApp, fixture: Record<string, unknown>) {
    routeTestState.statements.length = 0
    const rawBody = Buffer.from(String(fixture.rawBodyBase64), 'base64')
    const timestamp = `${Math.floor(Date.now() / 1000)}`
    const signature = `v0=${createHmac('sha256', slackApp.signingSecret)
      .update(`v0:${timestamp}:${rawBody.toString('utf8')}`)
      .digest('hex')}`
    const response = await request(app)
      .post(
        `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
          slackApp.targetId
        )}/verify-signature`
      )
      .set('authorization', `Bearer ${READER_TOKEN}`)
      .set('x-service-token', 'workflow-approval-reader')
      .send({ ...fixture, timestamp, signature })
    return { response, statements: [...routeTestState.statements] }
  }

  describe('opensThread', () => {
    it('true with a mention of A: one insert, one read, sole', async () => {
      const root = nextTs()
      const { response, statements } = await verify(
        appA,
        slackMessage({ ts: root, text: `<@${BOT_A}> hello` }),
        true
      )
      expect(response.status).toBe(200)
      expect(response.body).toEqual({
        ...verifiedBody(appA),
        botUserId: BOT_A,
        threadState: 'sole',
      })
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    // Fix round 1, S16 (X14): the reader now sends `true` for a bare mention, so
    // `false` with A as the only id comes only from a command such as
    // `<@A> /approve`. The route keeps the reader's value: no row, and the
    // answer is the stored state.
    it('false for a command naming only A: no row, the answer is the stored state (S16)', async () => {
      const root = nextTs()
      const command = await verify(
        appA,
        slackMessage({ ts: root, text: `<@${BOT_A}> /approve` }),
        false
      )
      expect(command.response.status).toBe(200)
      expect(command.response.body.threadState).toBe('none')
      expect(command.statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([])

      // Witness: in the same thread, `<@A> hi` with `true` inserts A's row, and the
      // next command reads that row back without inserting.
      const opened = await verify(appA, reply(root, `<@${BOT_A}> hi`, PERSON), true)
      expect(opened.response.body.threadState).toBe('sole')
      expect(opened.statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])

      const again = await verify(appA, reply(root, `<@${BOT_A}> /approve`, PERSON), false)
      expect(again.response.status).toBe(200)
      expect(again.response.body.threadState).toBe('sole')
      expect(again.statements).toEqual(['SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    // Fix round 1, S16 (G1 round 3): a command that names one other id keeps R's
    // result. Under a root A posted, A's row is inserted (the one other id reads
    // `false` as `true`, and A wrote the first post); at top level nothing
    // addresses A, so there is no row.
    it('false for `<@X> verify 123456`: a row under a root A posted, none at top level (S16)', async () => {
      const root = nextTs()
      const underBotRoot = await verify(
        appA,
        reply(root, `<@${PERSON}> verify 123456`, BOT_A),
        false
      )
      expect(underBotRoot.response.status).toBe(200)
      expect(underBotRoot.response.body.threadState).toBe('sole')
      expect(underBotRoot.statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])

      const top = nextTs()
      const atTopLevel = await verify(
        appA,
        slackMessage({ ts: top, text: `<@${PERSON}> verify 123456` }),
        false
      )
      expect(atTopLevel.response.status).toBe(200)
      expect(atTopLevel.response.body.threadState).toBe('none')
      expect(atTopLevel.statements).toEqual(['SELECT'])
      expect(await rows(top)).toEqual([])
    })

    it('absent: the base answer and no statement', async () => {
      const root = nextTs()
      const { response, statements } = await verify(
        appA,
        slackMessage({ ts: root, text: `<@${BOT_A}> hello` })
      )
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ...verifiedBody(appA), botUserId: BOT_A })
      expect(statements).toEqual([])
      expect(await rows(root)).toEqual([])
      expect(fake.authTestCalls()).toHaveLength(1)
    })

    it('non-boolean: 400 and no statement', async () => {
      const root = nextTs()
      const payload = slackMessage({ ts: root, text: `<@${BOT_A}> hello` })
      const { response, statements } = await verify(appA, payload, 'yes')
      expect(response.status).toBe(400)
      expect(response.body).toEqual({ error: 'invalid_signature_payload' })
      expect(statements).toEqual([])
      const accepted = await verify(appA, payload, true)
      expect(accepted.statements).toEqual(['INSERT', 'SELECT'])
    })

    // Fix round 1, C6 S15 (control-api half, X14): the two bare-mention verify
    // requests the reader's server sends, captured once from `createServer` by
    // the reader's S4 test, are replayed byte for byte; only the timestamp and
    // the signature are replaced, to fall inside the route's five-minute window.
    it('a bare mention opens the thread', async () => {
      const fixtureApp = await seedSlackApp(gateway, fake, 'slack-fixture', FIXTURE_BOT)
      const topLevel = readVerifyFixture(BARE_MENTION_FIXTURE)
      const threadReply = readVerifyFixture(BARE_MENTION_REPLY_FIXTURE)
      // The fixtures are the producer's: `opensThread` is the reader's `true`, and
      // the signed events are the bare mention of the fixture's bot.
      expect(topLevel.request.opensThread).toBe(true)
      expect(threadReply.request.opensThread).toBe(true)
      expect(topLevel.event).toMatchObject({
        type: 'app_mention',
        channel: FIXTURE_CHANNEL,
        text: `<@${FIXTURE_BOT}>`,
        ts: FIXTURE_TOP_LEVEL_TS,
      })
      expect(topLevel.event.thread_ts).toBeUndefined()
      expect(threadReply.event).toMatchObject({
        type: 'app_mention',
        channel: FIXTURE_CHANNEL,
        text: `<@${FIXTURE_BOT}>`,
        thread_ts: FIXTURE_THREAD_ROOT_TS,
      })

      const opened = await replayVerifyFixture(fixtureApp, topLevel.request)
      expect(opened.response.status).toBe(200)
      expect(opened.response.body).toEqual({
        ...verifiedBody(fixtureApp),
        botUserId: FIXTURE_BOT,
        threadState: 'sole',
      })
      expect(opened.statements).toEqual(['INSERT', 'SELECT'])
      expect(await fixtureRows(FIXTURE_TOP_LEVEL_TS)).toEqual([
        { ref: fixtureApp.ref, shared: false },
      ])

      const openedFromReply = await replayVerifyFixture(fixtureApp, threadReply.request)
      expect(openedFromReply.response.status).toBe(200)
      expect(openedFromReply.response.body.threadState).toBe('sole')
      expect(openedFromReply.statements).toEqual(['INSERT', 'SELECT'])
      expect(await fixtureRows(FIXTURE_THREAD_ROOT_TS)).toEqual([
        { ref: fixtureApp.ref, shared: false },
      ])

      // An unmentioned reply in each opened thread reads the stored row: `sole`.
      for (const root of [FIXTURE_TOP_LEVEL_TS, FIXTURE_THREAD_ROOT_TS]) {
        const unmentioned = await verify(
          fixtureApp,
          slackMessage({ ts: nextTs(), threadTs: root, text: 'thanks', channel: FIXTURE_CHANNEL }),
          false
        )
        expect(unmentioned.response.status).toBe(200)
        expect(unmentioned.response.body.threadState).toBe('sole')
        expect(unmentioned.statements).toEqual(['SELECT'])
        expect(await fixtureRows(root)).toEqual([{ ref: fixtureApp.ref, shared: false }])
      }
    })
  })

  describe('first-post author (X4)', () => {
    it.each([
      {
        name: 'parent_user_id is A',
        payload: (root: string) => reply(root, 'what changed?', BOT_A),
        expected: 'sole',
        statements: ['INSERT', 'SELECT'],
      },
      {
        name: 'root.user is A',
        payload: (root: string) =>
          slackMessage({ ts: nextTs(), threadTs: root, text: 'what changed?', rootUser: BOT_A }),
        expected: 'sole',
        statements: ['INSERT', 'SELECT'],
      },
      {
        name: 'neither (R57)',
        payload: (root: string) => reply(root, 'what changed?'),
        expected: 'none',
        statements: ['SELECT'],
      },
      {
        name: 'another id',
        payload: (root: string) => reply(root, 'what changed?', PERSON),
        expected: 'none',
        statements: ['SELECT'],
      },
    ])('$name', async ({ payload, expected, statements }) => {
      const root = nextTs()
      const result = await verify(appA, payload(root), true)
      expect(result.response.status).toBe(200)
      expect(result.response.body.threadState).toBe(expected)
      expect(result.statements).toEqual(statements)
      expect(await rows(root)).toHaveLength(expected === 'none' ? 0 : 1)
    })
  })

  describe('failures', () => {
    it('a database that cannot be reached is 502, never none', async () => {
      const broken = new Pool({ connectionString: databaseUrl(adminUrl!, `${database}_missing`) })
      routeTestState.databasePool = broken
      try {
        const { response, statements } = await verify(
          appA,
          slackMessage({ ts: nextTs(), text: `<@${BOT_A}> hello` }),
          true
        )
        expect(response.status).toBe(502)
        expect(response.body).toEqual({ error: 'slack_thread_participation_failed' })
        // Liveness: the insert was attempted.
        expect(statements).toEqual(['INSERT'])
      } finally {
        routeTestState.databasePool = pool
        await broken.end()
      }
    })

    it('R96: a failing auth.test is 502 before any statement', async () => {
      fake.authTestError(appA.token, 'invalid_auth')
      const root = nextTs()
      const { response, statements } = await verify(
        appA,
        slackMessage({ ts: root, text: `<@${BOT_A}> hello` }),
        true
      )
      expect(response.status).toBe(502)
      expect(response.body).toEqual({
        error: 'slack_auth_test_failed',
        providerError: 'invalid_auth',
      })
      expect(fake.authTestCalls()).toHaveLength(1)
      expect(statements).toEqual([])
      expect(await rows(root)).toEqual([])
    })
  })

  it.each([
    { name: 'true', settings: { replyInThreads: true, replyOnlyWhenMentioned: true } },
    { name: 'false', settings: { replyInThreads: false, replyOnlyWhenMentioned: true } },
    { name: 'unset', settings: { replyOnlyWhenMentioned: true } },
  ])(
    'R42, R43: replyInThreads $name writes the same row',
    async ({ settings }: { settings: SlackAppSettings }) => {
      const slackApp = await seedSlackApp(gateway, fake, 'slack-threads', 'U0BOTD00004', settings)
      const root = nextTs()
      const { response, statements } = await verify(
        slackApp,
        slackMessage({ ts: root, text: '<@U0BOTD00004> hello' }),
        true
      )
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('sole')
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: slackApp.ref, shared: false }])
    }
  )

  it.each([
    { name: 'bare', text: `<@${BOT_B}>` },
    { name: 'command form', text: `<@${BOT_B}> run weekly-report` },
    { name: 'verify', text: `<@${BOT_B}> verify 482913` },
  ])(
    'R91: under a post by A, a $name mention of B with opensThread false writes A row, shared',
    async ({ text }) => {
      const root = nextTs()
      const { response, statements } = await verify(appA, reply(root, text, BOT_A), false)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('shared')
      expect(statements).toEqual(['INSERT', 'SELECT', 'UPDATE'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(fake.usersInfoCalls(BOT_B)).toHaveLength(1)
    }
  )

  it('R50: a bare <@A> <@B> writes both rows, shared for both', async () => {
    const root = nextTs()
    const both = slackMessage({ ts: root, text: `<@${BOT_A}> <@${BOT_B}>` })
    const first = await verify(appA, both, true)
    expect(first.response.body.threadState).toBe('shared')
    expect(first.statements).toEqual(['INSERT', 'SELECT', 'UPDATE'])
    const second = await verify(appB, both, true)
    expect(second.response.body.threadState).toBe('shared')
    expect(second.statements).toEqual(['INSERT', 'SELECT'])
    expect(await rows(root)).toEqual([
      { ref: appA.ref, shared: true },
      { ref: appB.ref, shared: false },
    ])
  })

  it('R16: a file-only reply in a thread A follows alone is a person message, sole', async () => {
    const root = await soleThread()
    const fileOnly = slackMessage({
      ts: nextTs(),
      threadTs: root,
      text: '',
      subtype: 'file_share',
      files: [{ id: 'F0FIXTURE01' }],
      parentUserId: PERSON,
    })
    const { response, statements } = await verify(appA, fileOnly, true)
    expect(response.body.threadState).toBe('sole')
    expect(statements).toEqual(['SELECT'])
  })

  it('R24: a thread_broadcast reply in a thread A follows alone is sole', async () => {
    const root = await soleThread()
    const broadcast = slackMessage({
      ts: nextTs(),
      threadTs: root,
      text: 'sharing with the channel',
      subtype: 'thread_broadcast',
      rootUser: PERSON,
    })
    const { response, statements } = await verify(appA, broadcast, true)
    expect(response.body.threadState).toBe('sole')
    expect(statements).toEqual(['SELECT'])
  })

  describe('edits and bot posts (X12)', () => {
    it('an edit that adds a mention of A is read from event.message and inserts', async () => {
      const root = nextTs()
      const edit = slackEdit({
        ts: nextTs(),
        threadTs: root,
        text: `<@${BOT_A}> please look`,
        previousText: 'please look',
        parentUserId: PERSON,
      })
      const { response, statements } = await verify(appA, edit, true)
      expect(response.body.threadState).toBe('sole')
      expect(statements).toEqual(['INSERT', 'SELECT'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it.each([
      {
        name: 'an edit with the text unchanged',
        payload: (root: string) =>
          slackEdit({
            ts: nextTs(),
            threadTs: root,
            text: `<@${BOT_A}> <@${BOT_B}> look`,
            previousText: `<@${BOT_A}> <@${BOT_B}> look`,
            parentUserId: PERSON,
          }),
      },
      {
        name: 'a bot post',
        payload: (root: string) =>
          slackMessage({
            ts: nextTs(),
            threadTs: root,
            text: `<@${BOT_A}> <@${BOT_B}> look`,
            botId: 'B0FIXTURE02',
            user: BOT_B,
          }),
      },
      {
        name: 'a bot edit',
        payload: (root: string) =>
          slackEdit({
            ts: nextTs(),
            threadTs: root,
            text: `<@${BOT_A}> <@${BOT_B}> look`,
            previousText: 'look',
            botId: 'B0FIXTURE02',
            user: BOT_B,
          }),
      },
    ])('$name changes no row and makes no statement', async ({ payload }) => {
      const root = await soleThread()
      const before = await rows(root)
      const { response, statements } = await verify(appA, payload(root), true)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('none')
      expect(statements).toEqual([])
      // Liveness: the route read A's id for this request.
      expect(response.body.botUserId).toBe(BOT_A)
      expect(await rows(root)).toEqual(before)
      expect(fake.usersInfoCalls()).toHaveLength(0)
    })
  })

  describe('naming rule (X5, X6 through the route)', () => {
    it('a person named in a sole thread stays sole; a second message makes no call', async () => {
      const root = await soleThread()
      const first = await verify(appA, reply(root, `<@${PERSON}> what do you think?`, PERSON), true)
      expect(first.response.body.threadState).toBe('sole')
      expect(first.statements).toEqual(['SELECT'])
      expect(fake.usersInfoCalls(PERSON)).toHaveLength(1)
      const second = await verify(appA, reply(root, `<@${PERSON}> ping`, PERSON), true)
      expect(second.response.body.threadState).toBe('sole')
      expect(fake.usersInfoCalls(PERSON)).toHaveLength(1)
    })

    it.each([
      { name: 'user_not_found', answer: { kind: 'error' as const, error: 'user_not_found' } },
      { name: 'user_not_visible', answer: { kind: 'error' as const, error: 'user_not_visible' } },
    ])('$name is not a bot: sole', async ({ answer }) => {
      fake.user(appA.token, OTHER_PERSON, answer)
      const root = await soleThread()
      const { response, statements } = await verify(
        appA,
        reply(root, `<@${OTHER_PERSON}> hi`, PERSON),
        true
      )
      expect(response.body.threadState).toBe('sole')
      expect(statements).toEqual(['SELECT'])
      expect(fake.usersInfoCalls(OTHER_PERSON)).toHaveLength(1)
    })

    it('@here, @channel and a subteam make no users.info call', async () => {
      const root = await soleThread()
      const { response } = await verify(
        appA,
        reply(root, '<!here> <!channel> <!subteam^S0FIXTURE1> heads up', PERSON),
        true
      )
      expect(response.body.threadState).toBe('sole')
      // Liveness: the state was read.
      expect(routeTestState.statements).toEqual(['SELECT'])
      expect(fake.usersInfoCalls()).toHaveLength(0)
    })

    it.each([
      {
        name: 'a timeout',
        answer: { kind: 'user' as const, isBot: true, delayMs: 1500 },
        error: 'timeout',
      },
      { name: 'HTTP 500', answer: { kind: 'status' as const, status: 500 }, error: 'http_500' },
      { name: 'a rate limit', answer: { kind: 'status' as const, status: 429 }, error: 'http_429' },
      {
        name: 'ok:false invalid_auth',
        answer: { kind: 'error' as const, error: 'invalid_auth' },
        error: 'invalid_auth',
      },
      { name: 'a network error', answer: { kind: 'destroy' as const }, error: 'network_error' },
    ])('$name is 502, never "not a bot", and shares nothing', async ({ answer, error }) => {
      fake.user(appA.token, OTHER_PERSON, answer)
      const root = await soleThread()
      const { response, statements } = await verify(
        appA,
        reply(root, `<@${OTHER_PERSON}> hi`, PERSON),
        true
      )
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'slack_users_info_failed', providerError: error })
      expect(statements).toEqual(['SELECT'])
      expect(fake.usersInfoCalls(OTHER_PERSON)).toHaveLength(1)
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
    })

    it('after a 502, the ids that answered stay cached and only the failed one is asked again', async () => {
      fake.user(appA.token, OTHER_PERSON, { kind: 'destroy' })
      const root = await soleThread()
      const text = `<@${PERSON}> <@${OTHER_PERSON}> thoughts?`
      const failed = await verify(appA, reply(root, text, PERSON), true)
      expect(failed.response.status).toBe(502)
      expect(fake.usersInfoCalls(PERSON)).toHaveLength(1)
      expect(fake.usersInfoCalls(OTHER_PERSON)).toHaveLength(1)
      fake.user(appA.token, OTHER_PERSON, { kind: 'user', isBot: false })
      const retried = await verify(appA, reply(root, text, PERSON), true)
      expect(retried.response.body.threadState).toBe('sole')
      expect(fake.usersInfoCalls(PERSON)).toHaveLength(1)
      expect(fake.usersInfoCalls(OTHER_PERSON)).toHaveLength(2)
      await verify(appA, reply(root, text, PERSON), true)
      expect(fake.usersInfoCalls()).toHaveLength(3)
    })

    it('several ids are asked in parallel and one bot shares the thread', async () => {
      const root = await soleThread()
      const { response, statements } = await verify(
        appA,
        reply(root, `<@${PERSON}> <@${BOT_B}> both of you`, PERSON),
        true
      )
      expect(response.body.threadState).toBe('shared')
      expect(statements).toEqual(['SELECT', 'UPDATE'])
      expect(fake.usersInfoCalls(PERSON)).toHaveLength(1)
      expect(fake.usersInfoCalls(BOT_B)).toHaveLength(1)
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
    })

    it('no users.info call when A has no row or the thread is already shared', async () => {
      const none = await verify(appA, reply(nextTs(), `<@${BOT_B}> hi`, PERSON), true)
      expect(none.response.body.threadState).toBe('none')
      expect(none.statements).toEqual(['SELECT'])
      const root = await soleThread()
      await verify(appA, reply(root, `<@${BOT_B}> hi`, PERSON), true)
      expect(fake.usersInfoCalls()).toHaveLength(1)
      const shared = await verify(appA, reply(root, `<@${PERSON}> hi`, PERSON), true)
      expect(shared.response.body.threadState).toBe('shared')
      expect(shared.statements).toEqual(['SELECT'])
      expect(fake.usersInfoCalls()).toHaveLength(1)
    })

    it('naming rule: a bot answer decides shared whatever the other answers (D4)', async () => {
      // Case 1: X is ratelimited and BOT1 is a bot, X named first.
      const X1 = 'U0PERSON003'
      const BOT1 = 'U0BOTC00003'
      fake.user(appA.token, X1, { kind: 'error', error: 'ratelimited' })
      fake.user(appA.token, BOT1, { kind: 'user', isBot: true })
      const root1 = await soleThread()
      const case1 = await verify(appA, reply(root1, `<@${X1}> <@${BOT1}>`, PERSON), true)
      expect(case1.response.status).toBe(200)
      expect(case1.response.body.threadState).toBe('shared')
      expect(case1.statements).toEqual(['SELECT', 'UPDATE'])
      expect(await rows(root1)).toEqual([{ ref: appA.ref, shared: true }])
      expect(fake.usersInfoCalls(X1)).toHaveLength(1)
      expect(fake.usersInfoCalls(BOT1)).toHaveLength(1)

      // Case 2: the reverse mention order gives the same result.
      const X2 = 'U0PERSON004'
      const BOT2 = 'U0BOTC00004'
      fake.user(appA.token, X2, { kind: 'error', error: 'ratelimited' })
      fake.user(appA.token, BOT2, { kind: 'user', isBot: true })
      const root2 = await soleThread()
      const case2 = await verify(appA, reply(root2, `<@${BOT2}> <@${X2}>`, PERSON), true)
      expect(case2.response.status).toBe(200)
      expect(case2.response.body.threadState).toBe('shared')
      expect(case2.statements).toEqual(['SELECT', 'UPDATE'])
      expect(await rows(root2)).toEqual([{ ref: appA.ref, shared: true }])
      expect(fake.usersInfoCalls(X2)).toHaveLength(1)
      expect(fake.usersInfoCalls(BOT2)).toHaveLength(1)

      // Case 3: a thrown network error and a bot answer.
      const X3 = 'U0PERSON005'
      const BOT3 = 'U0BOTC00005'
      fake.user(appA.token, X3, { kind: 'destroy' })
      fake.user(appA.token, BOT3, { kind: 'user', isBot: true })
      const root3 = await soleThread()
      const case3 = await verify(appA, reply(root3, `<@${X3}> <@${BOT3}>`, PERSON), true)
      expect(case3.response.status).toBe(200)
      expect(case3.response.body.threadState).toBe('shared')
      expect(case3.statements).toEqual(['SELECT', 'UPDATE'])
      expect(await rows(root3)).toEqual([{ ref: appA.ref, shared: true }])
      expect(fake.usersInfoCalls(X3)).toHaveLength(1)
      expect(fake.usersInfoCalls(BOT3)).toHaveLength(1)

      // Case 4: no bot, one ratelimited and one "not a bot": 502 with the first failure.
      const X4 = 'U0PERSON006'
      const Y4 = 'U0PERSON007'
      fake.user(appA.token, X4, { kind: 'error', error: 'ratelimited' })
      fake.user(appA.token, Y4, { kind: 'user', isBot: false })
      const root4 = await soleThread()
      const case4 = await verify(appA, reply(root4, `<@${X4}> <@${Y4}>`, PERSON), true)
      expect(case4.response.status).toBe(502)
      expect(case4.response.body).toEqual({
        error: 'slack_users_info_failed',
        providerError: 'ratelimited',
      })
      expect(case4.statements).toEqual(['SELECT'])
      expect(await rows(root4)).toEqual([{ ref: appA.ref, shared: false }])
      expect(fake.usersInfoCalls(X4)).toHaveLength(1)
      expect(fake.usersInfoCalls(Y4)).toHaveLength(1)

      // Case 5: two failed answers, the first in otherIds order decides.
      const X5 = 'U0PERSON008'
      const Y5 = 'U0PERSON009'
      fake.user(appA.token, X5, { kind: 'error', error: 'ratelimited' })
      fake.user(appA.token, Y5, { kind: 'error', error: 'missing_scope' })
      const root5 = await soleThread()
      const case5 = await verify(appA, reply(root5, `<@${X5}> <@${Y5}>`, PERSON), true)
      expect(case5.response.status).toBe(502)
      expect(case5.response.body).toEqual({
        error: 'slack_users_info_failed',
        providerError: 'ratelimited',
      })
      expect(case5.statements).toEqual(['SELECT'])
      expect(await rows(root5)).toEqual([{ ref: appA.ref, shared: false }])
      expect(fake.usersInfoCalls(X5)).toHaveLength(1)
      expect(fake.usersInfoCalls(Y5)).toHaveLength(1)
    })
  })

  /**
   * `count` distinct synthetic person ids, each registered with A's token as
   * "not a bot", so an unexpected `users.info` call is answered and counted.
   */
  function people(tag: string, count: number): string[] {
    const ids = Array.from(
      { length: count },
      (_, i) => `U0P${tag}${String(i + 1).padStart(4, '0')}`
    )
    for (const id of ids) fake.user(appA.token, id, { kind: 'user', isBot: false })
    return ids
  }

  function naming(ids: string[]): string {
    return `${ids.map(id => `<@${id}>`).join(' ')} please look`
  }

  function usersInfoCallsFor(ids: string[]): number {
    const wanted = new Set(ids)
    return fake.usersInfoCalls().filter(call => call.user !== null && wanted.has(call.user)).length
  }

  describe('more than 50 other ids (X3, S5)', () => {
    it('R15: 51 other ids in a sole thread share it with no users.info call', async () => {
      const many = [...people('A', 50), BOT_B]
      const root = await soleThread()
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      const { response, statements } = await verify(appA, reply(root, naming(many), PERSON), true)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('shared')
      expect(statements).toEqual(['SELECT', 'UPDATE'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(usersInfoCallsFor(many)).toBe(0)
      // Witness: the same fake answers a 2-id message in another sole thread twice.
      const few = people('B', 2)
      const otherRoot = await soleThread()
      const control = await verify(appA, reply(otherRoot, naming(few), PERSON), true)
      expect(control.response.body.threadState).toBe('sole')
      expect(usersInfoCallsFor(few)).toBe(2)
    })

    it('R65: 51 other ids, none a bot, still share the thread with no call', async () => {
      const many = people('C', 51)
      const root = await soleThread()
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      const { response } = await verify(appA, reply(root, naming(many), PERSON), true)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('shared')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(usersInfoCallsFor(many)).toBe(0)
      // Witness: 2 of the same ids in another sole thread are asked, and are not bots.
      const otherRoot = await soleThread()
      const control = await verify(appA, reply(otherRoot, naming(many.slice(0, 2)), PERSON), true)
      expect(control.response.body.threadState).toBe('sole')
      expect(usersInfoCallsFor(many)).toBe(2)
    })

    it('R66: 51 other ids with a failing users.info answer 200 shared, not 502', async () => {
      const many = people('D', 51)
      fake.user(appA.token, many[0]!, { kind: 'status', status: 500 })
      const root = await soleThread()
      const { response } = await verify(appA, reply(root, naming(many), PERSON), true)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('shared')
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(usersInfoCallsFor(many)).toBe(0)
      // Witness: the same failing fake gives 502 for a 2-id message in another sole thread.
      const otherRoot = await soleThread()
      const control = await verify(appA, reply(otherRoot, naming(many.slice(0, 2)), PERSON), true)
      expect(control.response.status).toBe(502)
      expect(control.response.body).toEqual({
        error: 'slack_users_info_failed',
        providerError: 'http_500',
      })
      expect(usersInfoCallsFor(many)).toBe(2)
    })

    it('R16: with state none or shared there is no update and no call', async () => {
      const many = people('E', 51)
      const noneRoot = nextTs()
      const none = await verify(appA, reply(noneRoot, naming(many), PERSON), true)
      expect(none.response.status).toBe(200)
      expect(none.response.body.threadState).toBe('none')
      // Witness: the state was read once; no insert, no update.
      expect(none.statements).toEqual(['SELECT'])
      expect(await rows(noneRoot)).toEqual([])

      const sharedRoot = await soleThread()
      const sharing = await verify(appA, reply(sharedRoot, `<@${BOT_B}> hi`, PERSON), true)
      expect(sharing.response.body.threadState).toBe('shared')
      const shared = await verify(appA, reply(sharedRoot, naming(many), PERSON), true)
      expect(shared.response.status).toBe(200)
      expect(shared.response.body.threadState).toBe('shared')
      expect(shared.statements).toEqual(['SELECT'])
      expect(usersInfoCallsFor(many)).toBe(0)
    })

    it("R17: 51 other ids and A's own mention last insert A's row, then share it", async () => {
      const many = people('F', 51)
      const root = nextTs()
      const { response, statements } = await verify(
        appA,
        slackMessage({ ts: root, text: `${naming(many)} <@${BOT_A}>` }),
        true
      )
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('shared')
      expect(statements).toEqual(['INSERT', 'SELECT', 'UPDATE'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: true }])
      expect(usersInfoCallsFor(many)).toBe(0)
    })

    it('R21: 51 other ids and a failed update is 502 and the row stays sole', async () => {
      const many = people('G', 51)
      const root = await soleThread()
      routeTestState.failStatement = 'UPDATE'
      const { response, statements } = await verify(appA, reply(root, naming(many), PERSON), true)
      routeTestState.failStatement = null
      expect(response.status).toBe(502)
      expect(response.body).toEqual({ error: 'slack_thread_participation_failed' })
      // Witness: the update was attempted.
      expect(statements).toEqual(['SELECT', 'UPDATE'])
      expect(await rows(root)).toEqual([{ ref: appA.ref, shared: false }])
      expect(usersInfoCallsFor(many)).toBe(0)
    })
  })

  describe('50 or fewer other ids (X3, S6)', () => {
    it('R13, R12: 50 other ids are each asked; none a bot stays sole, one bot shares', async () => {
      const fifty = people('H', 50)
      const root = await soleThread()
      const { response, statements } = await verify(appA, reply(root, naming(fifty), PERSON), true)
      expect(response.body.threadState).toBe('sole')
      expect(statements).toEqual(['SELECT'])
      expect(usersInfoCallsFor(fifty)).toBe(50)

      const withBot = [...people('I', 49), BOT_B]
      const botRoot = await soleThread()
      const named = await verify(appA, reply(botRoot, naming(withBot), PERSON), true)
      expect(named.response.body.threadState).toBe('shared')
      expect(named.statements).toEqual(['SELECT', 'UPDATE'])
      expect(usersInfoCallsFor(withBot)).toBe(50)
      expect(await rows(botRoot)).toEqual([{ ref: appA.ref, shared: true }])
    })

    it('R13: user_not_found among 50 other ids is not a bot', async () => {
      const fifty = people('J', 50)
      fake.user(appA.token, fifty[49]!, { kind: 'error', error: 'user_not_found' })
      const root = await soleThread()
      const { response } = await verify(appA, reply(root, naming(fifty), PERSON), true)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('sole')
      expect(usersInfoCallsFor(fifty)).toBe(50)
    })

    it('R67: 60 mentions of 50 distinct other ids are 50 calls; sole, or shared with a bot', async () => {
      const fifty = people('K', 50)
      const sixty = [...fifty, ...fifty.slice(0, 10)]
      const root = await soleThread()
      const { response } = await verify(appA, reply(root, naming(sixty), PERSON), true)
      expect(response.status).toBe(200)
      expect(response.body.threadState).toBe('sole')
      expect(usersInfoCallsFor(fifty)).toBe(50)

      const withBot = [...people('L', 49), BOT_B]
      const botRoot = await soleThread()
      const named = await verify(
        appA,
        reply(botRoot, naming([...withBot, ...withBot.slice(0, 10)]), PERSON),
        true
      )
      expect(named.response.body.threadState).toBe('shared')
      expect(usersInfoCallsFor(withBot)).toBe(50)
      expect(await rows(botRoot)).toEqual([{ ref: appA.ref, shared: true }])
    })

    it('two concurrent verify requests for the same sole thread message naming 50 ids make 50 users.info calls', async () => {
      const fifty = people('M', 50)
      for (const id of fifty) {
        fake.user(appA.token, id, { kind: 'user', isBot: false, delayMs: 50 })
      }
      const root = await soleThread()
      const payload = reply(root, naming(fifty), PERSON)
      const [first, second] = await Promise.all([
        verifySlackEvent(app, appA, payload, { opensThread: true }),
        verifySlackEvent(app, appA, payload, { opensThread: true }),
      ])
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      expect(first.body).toEqual({
        ...verifiedBody(appA),
        botUserId: BOT_A,
        threadState: 'sole',
      })
      expect(second.body).toEqual(first.body)
      expect(usersInfoCallsFor(fifty)).toBe(50)
      expect(fake.usersInfoCalls()).toHaveLength(50)
    })
  })
})
