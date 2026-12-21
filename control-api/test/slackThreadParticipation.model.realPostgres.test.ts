import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import {
  type FakeChannelReader,
  startFakeChannelReader,
} from '../../workflow-approval-request-reader/test/helpers/fakeBoundaries.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { FakeSlackWebApi } from './helpers/fakeSlackWebApi.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  READER_TOKEN,
  type SlackApp,
  WORKSPACE_ID,
  seedSlackApp,
  verifySlackEvent,
} from './helpers/slackVerifyHarness.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

/**
 * PR07 C6 S9 (rows R5, R28, R71, R73) and S10 (rows R19, R47, R50, R72, R74,
 * R83, R84, R95): the model-based tests of the concurrent-state module.
 *
 * Real pieces: the reader's webhook server and its gate
 * (workflow-approval-request-reader/src/server.ts, no dependencies, so this
 * package can run it), control-api's verify route and participation store on
 * real PostgreSQL. Stubs: the Slack Web API (auth.test, users.info) and
 * channel-reader's hand-off endpoint. `fc.scheduler()` orders the awaits of
 * every verify call: each participation statement and each users.info answer
 * is a scheduled task, so concurrent calls interleave in every order the
 * scheduler picks (the C3 gaps of R71-R74, R84, R95).
 *
 * At rest the tests check the C4 predicates over the rows, the verify answers
 * and the hand-offs: L1 (hand-off part), L2, SF-1, SF-2, SF-3 (through a probe
 * after the run, answered by the production state read), SF-4/SF-10 (the gate
 * against each answer) and K-1 (committed participation statements per verify
 * call, in the SP-18 order). K-2 is S4's. A
 * channel-reader forward per (receiving channel, id) is pinned by S7 and S12:
 * here every hand-off of one event carries the same provider event id, the key
 * channel-reader accepts once.
 *
 * PR07 fix round 1, C6 S10 (rows R19, R20, R50; X3): the naming-rule cap under
 * concurrency. Its commands go to the verify route directly, with the
 * `opensThread` each command states, and are checked at rest against a
 * reference model for SF-2, SF-3, LV-3, LV-5 and CO-1.
 */

type Statement = 'INSERT' | 'SELECT' | 'UPDATE'

type VerifyCall = {
  targetId: string
  opensThread: unknown
  event: Record<string, unknown>
  /** Participation statements committed by this call, in order. */
  steps: Statement[]
  /** users.info requests this call sent, counted in its own async context (CO-1). */
  usersInfo: number
  status: number
  answer: Record<string, unknown> | null
}

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  /** Holds each participation statement until the scheduler releases it. */
  gate: null as null | ((label: string) => Promise<void>),
  /** Called after each participation statement completes. */
  committed: null as null | ((statement: string) => void),
  /** Set per run by E10: called after each statement, with the verify call that committed it. */
  afterCommit: null as null | ((statement: Statement, call: VerifyCall | undefined) => void),
}))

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
        if (property === 'query' && typeof value === 'function') {
          return async (text: unknown, ...rest: unknown[]) => {
            if (
              typeof text !== 'string' ||
              !text.includes('communication_channel_thread_participation')
            ) {
              return value.call(target, text, ...rest)
            }
            const statement = text.trim().split(/\s+/)[0]!.toUpperCase()
            if (testState.gate) await testState.gate(statement)
            const result = await value.call(target, text, ...rest)
            testState.committed?.(statement)
            return result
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

const BOT_A = 'U0BOTA00001'
const BOT_B = 'U0BOTB00002'
/** A bot of another installation: named in the thread, no channel here (R89). */
const BOT_C = 'U0BOTC00003'
const PERSON = 'U0PERSON001'
const NAMED_PERSON = 'U0PERSON002'
const BOT_IDS: Record<string, string> = { A: BOT_A, B: BOT_B, C: BOT_C }
const MENTIONABLE: Record<string, string> = { ...BOT_IDS, P: NAMED_PERSON }

/** One vector of the shared thread-open table (E11), read by both packages. */
type SlackThreadOpenCase = {
  name: string
  text: string
  botUserId: string
  readerOpensThread: boolean
  controlApiEffectiveOpensThread: boolean
}

const SLACK_THREAD_OPEN_CASES = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/slack-thread-open-cases.json', import.meta.url),
    'utf8'
  )
) as SlackThreadOpenCase[]

const callContext = new AsyncLocalStorage<VerifyCall>()

function loopbackUrl(server: http.Server): string {
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  return url.toString().replace(/\/$/, '')
}

async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return loopbackUrl(server)
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
}

/**
 * A fake Slack Web API: auth.test per token and users.info per user. Each
 * users.info answer waits for the scheduler, like a statement.
 */
async function startSlack() {
  const identities = new Map<string, string>()
  /** Users whose next users.info answer is an HTTP 500, once each. */
  const failingOnce = new Set<string>()
  /** users.info requests received per user, counted before the scheduler gate. */
  const usersInfoRequests = new Map<string, number>()
  const server = http.createServer(async (req, res) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
    const url = new URL(req.url ?? '/', 'http://fake.invalid')
    const method = url.pathname.split('/').pop()
    req.resume()
    const json = (value: unknown) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (method === 'auth.test') {
      const userId = identities.get(token)
      return json(
        userId
          ? { ok: true, team_id: WORKSPACE_ID, user_id: userId, bot_id: 'B0FIXTURE01' }
          : { ok: false, error: 'invalid_auth' }
      )
    }
    if (method === 'users.info') {
      const user = url.searchParams.get('user') ?? ''
      usersInfoRequests.set(user, (usersInfoRequests.get(user) ?? 0) + 1)
      if (testState.gate) await testState.gate(`users.info ${user}`)
      if (failingOnce.delete(user)) {
        return res.writeHead(500, { 'content-type': 'application/json' }).end('{"ok":false}')
      }
      return json({
        ok: true,
        user: { id: user, team_id: WORKSPACE_ID, is_bot: Object.values(BOT_IDS).includes(user) },
      })
    }
    res.writeHead(404).end()
  })
  const baseUrl = `${await listen(server)}/api`
  const fake = {
    botIdentity(token: string, _teamId: string, userId: string) {
      identities.set(token, userId)
    },
  }
  return {
    baseUrl,
    fake: fake as unknown as FakeSlackWebApi,
    failOnce: (user: string) => failingOnce.add(user),
    clearFailures: () => failingOnce.clear(),
    usersInfoRequests: (user: string) => usersInfoRequests.get(user) ?? 0,
    close: () => closeServer(server),
  }
}

/**
 * One control-api replica: its own app (so its own auth.test and users.info
 * caches) over the one database. An outer layer records each verify call's
 * request, answer and committed statements.
 */
async function startReplica(gateway: MockGateway, calls: VerifyCall[]) {
  const inner = createApp(gateway as never)
  const outer = express()
  outer.use(express.json({ limit: '1mb' }))
  outer.use((req, res, next) => {
    if (!req.path.endsWith('/verify-signature')) return next()
    const rawBody = Buffer.from(String(req.body?.rawBodyBase64 ?? ''), 'base64').toString('utf8')
    const payload = JSON.parse(rawBody) as { event: Record<string, unknown> }
    const call: VerifyCall = {
      targetId: decodeURIComponent(req.path.split('/').at(-2) ?? ''),
      opensThread: req.body?.opensThread,
      event: payload.event,
      steps: [],
      usersInfo: 0,
      status: 0,
      answer: null,
    }
    calls.push(call)
    const json = res.json.bind(res)
    res.json = (body: unknown) => {
      call.status = res.statusCode
      call.answer = body as Record<string, unknown>
      return json(body)
    }
    callContext.run(call, next)
  })
  outer.use(inner)
  const server = http.createServer(outer)
  const baseUrl = await listen(server)
  return { baseUrl, close: () => closeServer(server) }
}

/** One reader process: a fresh module instance, so no state is shared between readers. */
async function startReader(controlApiBaseUrl: string, channelReader: FakeChannelReader) {
  vi.resetModules()
  const { createServer } = await import('../../workflow-approval-request-reader/src/server.js')
  const reader = createServer({
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: '',
    mcpHostTargets: [],
    enabledMedia: new Set(['slack']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 120_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 100_000,
    controlApiBaseUrl,
    controlApiToken: READER_TOKEN,
    controlApiTimeoutMs: 20_000,
    channelReaderUrlTemplate: channelReader.urlTemplate,
    channelReaderHandoffToken: READER_TOKEN,
    channelReaderHandoffTimeoutMs: 20_000,
  })
  const baseUrl = await listen(reader)
  return { baseUrl, close: () => closeServer(reader) }
}

/** Posts one Slack delivery to the reader, signed with the target's secret. */
async function deliver(
  readerBaseUrl: string,
  app: SlackApp,
  payload: unknown,
  retryNum = 0
): Promise<number> {
  const rawBody = JSON.stringify(payload)
  const timestamp = `${Math.floor(Date.now() / 1000)}`
  const signature = `v0=${createHmac('sha256', app.signingSecret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest('hex')}`
  const response = await fetch(
    `${readerBaseUrl}/webhooks/slack/${encodeURIComponent(app.targetId)}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': signature,
        ...(retryNum > 0 ? { 'x-slack-retry-num': String(retryNum) } : {}),
      },
      body: rawBody,
    }
  )
  await response.arrayBuffer()
  return response.status
}

let tsCounter = 0
function nextTs(): string {
  tsCounter += 1
  return `1765900000.${String(tsCounter).padStart(6, '0')}`
}

let conversationCounter = 0
function nextConversation(): string {
  conversationCounter += 1
  return `C0MODEL${String(conversationCounter).padStart(4, '0')}`
}

type Mention = 'A' | 'B' | 'C' | 'P'
type EventSpec = { place: 'reply' | 'top'; mentions: Mention[]; bot: 'A' | 'B' | null }
type RootAuthor = 'person' | 'A' | 'B'

type ModelEvent = {
  spec: EventSpec
  ts: string
  root: string
  payload: Record<string, unknown>
}

function buildEvent(
  conversation: string,
  root: string,
  rootAuthor: RootAuthor,
  spec: EventSpec
): ModelEvent {
  const ts = nextTs()
  const threadRoot = spec.place === 'reply' ? root : ts
  const mentionText = spec.mentions.map(m => `<@${MENTIONABLE[m]}>`).join(' ')
  const text = spec.bot ? 'the report is ready' : `${mentionText} please check the totals`.trim()
  const author = spec.bot ? BOT_IDS[spec.bot]! : PERSON
  const event: Record<string, unknown> = {
    type: 'message',
    channel: conversation,
    channel_type: 'channel',
    ts,
    text,
    user: author,
    ...(spec.bot
      ? { bot_id: `B0BOT${spec.bot}00001` }
      : { client_msg_id: `00000000-0000-4000-8000-${ts.replace('.', '').slice(-12)}` }),
    ...(spec.place === 'reply'
      ? {
          thread_ts: root,
          parent_user_id: rootAuthor === 'person' ? PERSON : BOT_IDS[rootAuthor],
        }
      : {}),
  }
  return {
    spec,
    ts,
    root: threadRoot,
    payload: { type: 'event_callback', team_id: WORKSPACE_ID, event },
  }
}

/** `X` is addressed by a person's event: its text names X, or X wrote the thread's first post. */
function addresses(event: ModelEvent, bot: 'A' | 'B', rootAuthor: RootAuthor): boolean {
  if (event.spec.bot) return false
  return event.spec.mentions.includes(bot) || (event.spec.place === 'reply' && rootAuthor === bot)
}

/**
 * E10: the reference model of the C0 state rule, a pure function of the events of one
 * thread and the target bot. Per bot: `followed` once a person's event addresses the
 * bot (its text names it, or it wrote the thread's first post); `shared` once a second
 * bot follows the thread or a named bot is seen while this bot follows alone; never
 * back. `order_dependent_r89` is residual R89 (E1): this bot is the only one that
 * follows, no event addressing it names another bot, and an event that does not
 * address it names another bot (a bot of another installation, with no channel here).
 * Whether that event commits before or after this bot's row exists decides `sole` or
 * `shared`; E1 pins the sequential case (`<@C> summarize`, then `<@A> you too`, then
 * `thanks` = `none`, `sole`, `sole`).
 */
type ReferenceThreadState =
  | { kind: 'deterministic'; state: 'none' | 'sole' | 'shared' }
  | { kind: 'order_dependent_r89'; states: ['sole', 'shared'] }

function namesOtherBot(event: ModelEvent, bot: 'A' | 'B'): boolean {
  if (event.spec.bot !== null) return false
  return event.spec.mentions.some(mention => mention !== bot && mention !== 'P')
}

function referenceThreadState(
  events: readonly ModelEvent[],
  bot: 'A' | 'B',
  rootAuthor: RootAuthor
): ReferenceThreadState {
  if (!events.some(event => addresses(event, bot, rootAuthor))) {
    return { kind: 'deterministic', state: 'none' }
  }
  const otherBot: 'A' | 'B' = bot === 'A' ? 'B' : 'A'
  if (events.some(event => addresses(event, otherBot, rootAuthor))) {
    return { kind: 'deterministic', state: 'shared' }
  }
  if (events.some(event => addresses(event, bot, rootAuthor) && namesOtherBot(event, bot))) {
    return { kind: 'deterministic', state: 'shared' }
  }
  if (events.some(event => !addresses(event, bot, rootAuthor) && namesOtherBot(event, bot))) {
    return { kind: 'order_dependent_r89', states: ['sole', 'shared'] }
  }
  return { kind: 'deterministic', state: 'sole' }
}

/** The C0 state rule over the rows of one thread. */
function modelState(
  rows: Array<{ ref: string; shared: boolean }>,
  ref: string
): 'none' | 'sole' | 'shared' {
  const own = rows.find(row => row.ref === ref)
  if (!own) return 'none'
  if (own.shared) return 'shared'
  return rows.some(row => row.ref !== ref) ? 'shared' : 'sole'
}

/** K-1 for one call: at most one insert, exactly one state read, at most one update, in that order. */
function checkK1(call: VerifyCall): void {
  const statements = call.steps
  const label = `${call.targetId} ${String(call.event.ts)}`
  if (call.event.bot_id) {
    expect(statements, `K-1 bot post ${label}`).toEqual([])
    return
  }
  expect(typeof call.opensThread, `opensThread sent ${label}`).toBe('boolean')
  const selects = statements.filter(step => step === 'SELECT').length
  const inserts = statements.filter(step => step === 'INSERT').length
  const updates = statements.filter(step => step === 'UPDATE').length
  expect(selects, `K-1 one state read ${label}`).toBe(1)
  expect(inserts, `K-1 at most one insert ${label}`).toBeLessThanOrEqual(1)
  expect(updates, `K-1 at most one update ${label}`).toBeLessThanOrEqual(1)
  const order = statements.map(step => ({ INSERT: 0, SELECT: 1, UPDATE: 2 })[step])
  expect(order, `K-1 order ${label}`).toEqual([...order].sort((a, b) => a - b))
}

/**
 * The `fc.assert` parameters of the model properties. `FC_SEED` fixes the seed; without
 * it the seed comes from the clock. The seed is printed for every run, green or red,
 * because `fc.assert` reports it only on failure.
 */
function fcParameters(numRuns: number): { numRuns: number; seed: number } {
  const raw = process.env.FC_SEED
  let seed: number
  if (raw !== undefined) {
    seed = Number(raw)
    if (raw.trim() === '' || !Number.isSafeInteger(seed)) {
      throw new Error('FC_SEED must be an integer')
    }
  } else {
    seed = Date.now() % 2 ** 31
  }
  console.info(`fc seed ${seed} numRuns ${numRuns}`)
  return { numRuns, seed }
}

describeRealPostgres('Slack thread participation under concurrency (S9, S10)', () => {
  let adminPool: Pool
  let pool: Pool
  let slack: Awaited<ReturnType<typeof startSlack>>
  let previousSlackApiRoot: string
  const database = `thread_model_${randomBytes(6).toString('hex')}`

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    slack = await startSlack()
    previousSlackApiRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = slack.baseUrl
    testState.committed = statement => {
      const call = callContext.getStore()
      call?.steps.push(statement as Statement)
      testState.afterCommit?.(statement as Statement, call)
    }
  })

  afterAll(async () => {
    testState.committed = null
    testState.gate = null
    config.workflowApprovalSlackApiRoot = previousSlackApiRoot
    await slack?.close()
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  async function threadRows(conversation: string, root: string) {
    const result = await pool.query<{ ref: string; shared: boolean }>(
      `SELECT communication_channel_ref AS ref, shared_since IS NOT NULL AS shared
         FROM communication_channel_thread_participation
        WHERE conversation_id = $1 AND thread_root_id = $2
        ORDER BY communication_channel_ref`,
      [conversation, root]
    )
    return result.rows
  }

  // S10: a batch of events in one conversation, every event delivered to both
  // bots' receiving channels and some delivered again as Slack retries, all at
  // once; the scheduler orders every statement and users.info answer.
  it('keeps the C4 predicates at rest for any interleaving (S10)', async () => {
    const mention = fc.constantFrom<Mention>('A', 'B', 'C', 'P')
    const eventSpec: fc.Arbitrary<EventSpec> = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          place: fc.constantFrom<'reply' | 'top'>('reply', 'reply', 'top'),
          mentions: fc.uniqueArray(mention, { maxLength: 3 }),
          bot: fc.constant(null),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          place: fc.constant<'reply'>('reply'),
          mentions: fc.constant([] as Mention[]),
          bot: fc.constantFrom<'A' | 'B'>('A', 'B'),
        }),
      }
    )
    let runs = 0
    let committedStatements = 0
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<RootAuthor>('person', 'A', 'B'),
        fc.array(eventSpec, { minLength: 1, maxLength: 6 }),
        fc.array(fc.nat(5), { maxLength: 2 }),
        async (s, rootAuthor, specs, retryIndexes) => {
          runs += 1
          const gateway = new MockGateway('channels')
          const appA = await seedSlackApp(gateway, slack.fake, `model-a-${runs}`, BOT_A)
          const appB = await seedSlackApp(gateway, slack.fake, `model-b-${runs}`, BOT_B)
          const apps = { A: appA, B: appB }
          const calls: VerifyCall[] = []
          const replica = await startReplica(gateway, calls)
          const channelReader = await startFakeChannelReader()
          const reader = await startReader(replica.baseUrl, channelReader)
          const conversation = nextConversation()
          const root = nextTs()
          const events = specs.map(spec => buildEvent(conversation, root, rootAuthor, spec))
          const retries = retryIndexes.filter(index => index < events.length)
          try {
            testState.gate = label => s.schedule(Promise.resolve(), label)
            const deliveries: Promise<number>[] = []
            for (const event of events) {
              for (const bot of ['A', 'B'] as const) {
                deliveries.push(deliver(reader.baseUrl, apps[bot], event.payload))
              }
            }
            for (const index of retries) {
              for (const bot of ['A', 'B'] as const) {
                deliveries.push(deliver(reader.baseUrl, apps[bot], events[index]!.payload, 1))
              }
            }
            const statuses = await s.waitFor(Promise.all(deliveries))
            testState.gate = null
            expect(statuses.every(status => status === 200)).toBe(true)
            await new Promise(resolve => setTimeout(resolve, 50))

            // Liveness witness: every delivery reached the verify route and was answered
            // 200 with a thread state.
            expect(calls).toHaveLength(deliveries.length)
            for (const call of calls) {
              expect(call.status, JSON.stringify(call.answer)).toBe(200)
              // A person's message carries `opensThread` and gets a thread state; a bot
              // post makes no participation statement (K-1), checked below.
              if (!call.event.bot_id) {
                expect(['none', 'sole', 'shared']).toContain(call.answer?.threadState)
              }
              checkK1(call)
              committedStatements += call.steps.length
            }

            const roots = [...new Set([root, ...events.map(event => event.root)])]
            for (const threadRoot of roots) {
              const rows = await threadRows(conversation, threadRoot)
              const inRoot = events.filter(event => event.root === threadRoot)
              for (const bot of ['A', 'B'] as const) {
                const ref = apps[bot].ref
                const addressed = inRoot.some(event => addresses(event, bot, rootAuthor))
                // L2 and SF-1/SF-2: a row exactly when a person's event addressed the bot.
                expect(
                  rows.some(row => row.ref === ref),
                  `L2/SF-1 ${bot} root ${threadRoot}`
                ).toBe(addressed)
                // E10: at rest the rows read the state the reference model computes from
                // the events only (E1's order-dependent R89 case allows either).
                const reference = referenceThreadState(inRoot, bot, rootAuthor)
                const observed = modelState(rows, ref)
                if (reference.kind === 'deterministic') {
                  expect(observed, `E10 reference ${bot} root ${threadRoot}`).toBe(reference.state)
                } else {
                  expect(reference.states, `R89 ${bot} root ${threadRoot}`).toContain(observed)
                }
              }
              expect(rows.every(row => row.ref === appA.ref || row.ref === appB.ref)).toBe(true)
            }

            // SF-4, SF-10, L1 (hand-off part): per event and receiving channel, a hand-off
            // happened exactly when one of its deliveries passed the gate on its answer.
            for (const event of events) {
              for (const bot of ['A', 'B'] as const) {
                const app = apps[bot]
                const answers = calls
                  .filter(call => call.targetId === app.targetId && call.event.ts === event.ts)
                  .map(call => call.answer?.threadState)
                expect(answers.length).toBeGreaterThan(0)
                const handoffs = channelReader.handoffs.filter(
                  handoff =>
                    handoff.host === `host-${app.name}` &&
                    (handoff.body as { providerMessageTs?: string }).providerMessageTs === event.ts
                )
                const passes =
                  !event.spec.bot &&
                  (event.spec.mentions.includes(bot) ||
                    (event.spec.place === 'reply' && answers.some(state => state === 'sole')))
                const label = `${bot} ${JSON.stringify(event.spec)} answers ${answers.join(',')}`
                if (passes) expect(handoffs.length, label).toBeGreaterThan(0)
                else expect(handoffs, label).toEqual([])
                const ids = new Set(
                  handoffs.map(h => (h.body as { providerEventId?: string }).providerEventId)
                )
                expect(ids.size, label).toBeLessThanOrEqual(1)
              }
            }

            // SF-3 at rest, through the production state read: a reply that names nobody,
            // after the run, gets the state the C0 rule gives for the stored rows (every
            // run, R89 included), and the gate hands it off only in a `sole` thread. The
            // probe is itself a reply under `rootAuthor`; when the thread's first post is a
            // bot's, the probe addresses that bot. E10: the probe also gets the state the
            // reference model computes from the events only. That check is exact except on
            // residual R89 (E1), whose order this random property does not fix, so here it
            // accepts either state; E10 forces both orders of R89.
            const rowsAtRest = await threadRows(conversation, root)
            const handoffsBefore = channelReader.handoffs.length
            const callsBefore = calls.length
            const probe = buildEvent(conversation, root, rootAuthor, {
              place: 'reply',
              mentions: [],
              bot: null,
            })
            for (const bot of ['A', 'B'] as const) {
              expect(await deliver(reader.baseUrl, apps[bot], probe.payload)).toBe(200)
            }
            await new Promise(resolve => setTimeout(resolve, 50))
            const rowsAfterProbe = await threadRows(conversation, root)
            const inRootEvents = events.filter(event => event.root === root)
            const eventTsInRoot = new Set(inRootEvents.map(event => event.ts))
            const probeHandoffs = channelReader.handoffs.slice(handoffsBefore)
            for (const bot of ['A', 'B'] as const) {
              const probeCall = calls
                .slice(callsBefore)
                .find(call => call.targetId === apps[bot].targetId)
              expect(probeCall?.answer?.threadState, `SF-3 probe ${bot}`).toBe(
                modelState(rowsAfterProbe, apps[bot].ref)
              )
              if (modelState(rowsAtRest, apps[bot].ref) === 'shared') {
                expect(probeCall?.answer?.threadState, `SF-3 stays shared ${bot}`).toBe('shared')
              }
              const handed = probeHandoffs.filter(h => h.host === `host-${apps[bot].name}`)
              expect(handed.length, `probe hand-off ${bot}`).toBe(
                modelState(rowsAfterProbe, apps[bot].ref) === 'sole' ? 1 : 0
              )
              expect(probeCall, `probe call ${bot}`).toBeDefined()
              const observedProbe = probeCall?.answer?.threadState
              const referenceProbe = referenceThreadState([...inRootEvents, probe], bot, rootAuthor)
              if (referenceProbe.kind === 'deterministic') {
                expect(observedProbe, `E10/SF-3 probe ${bot}`).toBe(referenceProbe.state)
              } else {
                expect(referenceProbe.states, `E10/SF-3 probe R89 ${bot}`).toContain(observedProbe)
              }
              // SF-2: a thread answered `shared` during the run stays `shared` at rest.
              const answeredShared = calls.some(
                call =>
                  call.targetId === apps[bot].targetId &&
                  eventTsInRoot.has(String(call.event.ts)) &&
                  call.answer?.threadState === 'shared'
              )
              if (answeredShared) {
                expect(observedProbe, `SF-2 stays shared ${bot}`).toBe('shared')
              }
            }
          } finally {
            testState.gate = null
            await reader.close()
            await channelReader.close()
            await replica.close()
          }
        }
      ),
      fcParameters(30)
    )
    expect(runs).toBe(30)
    expect(committedStatements).toBeGreaterThan(0)
  }, 240_000)

  // E10: for one fixed set of events, every interleaving of the commits gives every
  // bot the reference model's final state. The test forces both orders of residual
  // R89 (E1): a bot of another installation named in a thread before this bot is
  // addressed. When A's row commits first, the event naming the other bot reads it
  // and shares the thread (`shared`); when the naming event reads first, there is no
  // row yet and A then follows alone (`sole`). The naming rule runs only while the
  // bot follows the thread alone (the naming rule's early return in
  // `slackThreadParticipation`, `control-api/src/routes/internal/workflowApprovalReader.ts`).
  // E1 pins the sequential case as `none`, `sole`, `sole`.
  it('E10: every interleaving of the same fixed event set gives each bot the reference final state', async () => {
    type R89Order = 'insertFirst' | 'selectFirst'
    type Scenario = {
      name: string
      rootAuthor: RootAuthor
      specs: EventSpec[]
      r89Order?: R89Order
    }
    /** A participation statement of A's verify call for `events[event]`. */
    type HeldStep = { event: 0 | 1; statement: Statement }
    /**
     * R89: the statement held at the gate, and the statement whose commit releases it.
     * `events[0]` names C, `events[1]` names A; both are A's calls.
     */
    const r89Holds: Record<R89Order, { held: HeldStep; prerequisite: HeldStep }> = {
      insertFirst: {
        held: { event: 0, statement: 'SELECT' },
        prerequisite: { event: 1, statement: 'INSERT' },
      },
      selectFirst: {
        held: { event: 1, statement: 'INSERT' },
        prerequisite: { event: 0, statement: 'SELECT' },
      },
    }
    const r89Expected: Record<R89Order, 'sole' | 'shared'> = {
      insertFirst: 'shared',
      selectFirst: 'sole',
    }
    /** Below the reader's verify budget (`waitMs`, workflow-approval-request-reader/src/server.ts). */
    const holdTimeoutMs = 1000
    const scenarios: Scenario[] = [
      {
        name: 'both bots follow the same thread',
        rootAuthor: 'person',
        specs: [
          { place: 'reply', mentions: ['A'], bot: null },
          { place: 'reply', mentions: ['B'], bot: null },
        ],
      },
      {
        name: 'one bot follows and an event naming another bot addresses it',
        rootAuthor: 'person',
        specs: [{ place: 'reply', mentions: ['A', 'C'], bot: null }],
      },
      {
        name: 'a bot named by a reply under its own first post',
        rootAuthor: 'A',
        specs: [{ place: 'reply', mentions: ['C'], bot: null }],
      },
      {
        name: "R89, A follows first: the event naming C reads A's row and shares it",
        rootAuthor: 'person',
        specs: [
          { place: 'reply', mentions: ['C'], bot: null },
          { place: 'reply', mentions: ['A'], bot: null },
        ],
        r89Order: 'insertFirst',
      },
      {
        name: 'R89, the event naming C reads first: no row, A then follows alone',
        rootAuthor: 'person',
        specs: [
          { place: 'reply', mentions: ['C'], bot: null },
          { place: 'reply', mentions: ['A'], bot: null },
        ],
        r89Order: 'selectFirst',
      },
    ]
    const probeSpec: EventSpec = { place: 'reply', mentions: [], bot: null }
    const modelEventsFor = (specs: EventSpec[]): ModelEvent[] =>
      specs.map((spec, index) => ({
        spec,
        ts: `1730000000.${String(index + 1).padStart(6, '0')}`,
        root: 'thread',
        payload: {},
      }))
    const runsPerScenario = 4
    let scenarioRuns = 0
    for (const scenario of scenarios) {
      const expectedRest = {
        A: referenceThreadState(modelEventsFor(scenario.specs), 'A', scenario.rootAuthor),
        B: referenceThreadState(modelEventsFor(scenario.specs), 'B', scenario.rootAuthor),
      }
      const expectedProbe = {
        A: referenceThreadState(
          modelEventsFor([...scenario.specs, probeSpec]),
          'A',
          scenario.rootAuthor
        ),
        B: referenceThreadState(
          modelEventsFor([...scenario.specs, probeSpec]),
          'B',
          scenario.rootAuthor
        ),
      }
      if (scenario.r89Order) {
        expect(expectedRest.A.kind, `${scenario.name} R89 classification`).toBe(
          'order_dependent_r89'
        )
      }
      /**
       * The one state every run of this scenario must reach: the reference state, or for
       * residual R89 the state of the order the scenario forces, taken from the reference
       * states by name.
       */
      const required = (
        reference: ReferenceThreadState,
        label: string
      ): 'none' | 'sole' | 'shared' => {
        if (reference.kind === 'deterministic') return reference.state
        expect(scenario.r89Order, `${label} R89 needs a forced order`).toBeDefined()
        const state = r89Expected[scenario.r89Order!]
        expect(reference.states.includes(state), `${label} R89 states include ${state}`).toBe(true)
        return state
      }
      const requiredRest = {
        A: required(expectedRest.A, `${scenario.name} rest A`),
        B: required(expectedRest.B, `${scenario.name} rest B`),
      }
      const requiredProbe = {
        A: required(expectedProbe.A, `${scenario.name} probe A`),
        B: required(expectedProbe.B, `${scenario.name} probe B`),
      }
      const hold = scenario.r89Order ? r89Holds[scenario.r89Order] : null
      const seen: Record<'A' | 'B', Set<string>> = { A: new Set(), B: new Set() }
      let runs = 0
      let holdsReleased = 0
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async s => {
          runs += 1
          scenarioRuns += 1
          const gateway = new MockGateway('channels')
          const appA = await seedSlackApp(gateway, slack.fake, `e10-a-${scenarioRuns}`, BOT_A)
          const appB = await seedSlackApp(gateway, slack.fake, `e10-b-${scenarioRuns}`, BOT_B)
          const apps = { A: appA, B: appB }
          const calls: VerifyCall[] = []
          const replica = await startReplica(gateway, calls)
          const channelReader = await startFakeChannelReader()
          const reader = await startReader(replica.baseUrl, channelReader)
          const conversation = nextConversation()
          const root = nextTs()
          const events = scenario.specs.map(spec =>
            buildEvent(conversation, root, scenario.rootAuthor, spec)
          )
          const probe = buildEvent(conversation, root, scenario.rootAuthor, probeSpec)
          /** The statement `step` of A's verify call for `events[step.event]`. */
          const isStep = (step: HeldStep, statement: string, call: VerifyCall | undefined) =>
            call !== undefined &&
            call.targetId === appA.targetId &&
            call.event.ts === events[step.event]!.ts &&
            statement === step.statement
          let prerequisiteCommitted = false
          let releaseHeld: (() => void) | null = null
          let holdTimer: ReturnType<typeof setTimeout> | undefined
          let holdExpired = false
          const usersInfoCBefore = slack.usersInfoRequests(BOT_C)
          try {
            testState.afterCommit = (statement, call) => {
              if (hold && isStep(hold.prerequisite, statement, call)) {
                prerequisiteCommitted = true
                releaseHeld?.()
              }
            }
            testState.gate = async statement => {
              const call = callContext.getStore()
              const label = call
                ? `${call.targetId} ${String(call.event.ts)} ${statement}`
                : statement
              if (hold && isStep(hold.held, statement, call)) {
                // R89: the held statement waits for its prerequisite's commit; every
                // other statement stays in the scheduler's random order.
                if (!prerequisiteCommitted) {
                  await new Promise<void>((resolve, reject) => {
                    holdTimer = setTimeout(() => {
                      holdExpired = true
                      reject(new Error(`R89 hold expired: ${label}`))
                    }, holdTimeoutMs)
                    releaseHeld = () => {
                      clearTimeout(holdTimer)
                      resolve()
                    }
                  })
                }
                holdsReleased += 1
              }
              return s.schedule(Promise.resolve(), label)
            }
            const deliveries: Promise<number>[] = []
            for (const event of events) {
              for (const bot of ['A', 'B'] as const) {
                deliveries.push(deliver(reader.baseUrl, apps[bot], event.payload))
              }
            }
            const statuses = await s.waitFor(Promise.all(deliveries))
            testState.gate = null
            expect(holdExpired, `${scenario.name} R89 hold expired`).toBe(false)
            expect(statuses.every(status => status === 200)).toBe(true)
            await new Promise(resolve => setTimeout(resolve, 50))
            // Liveness witness: every delivery reached the real verify route.
            expect(calls).toHaveLength(deliveries.length)
            for (const call of calls) {
              expect(call.status, JSON.stringify(call.answer)).toBe(200)
              checkK1(call)
            }
            if (scenario.r89Order) {
              // Liveness witnesses of the forced order, from A's recorded calls.
              const aCall = (index: 0 | 1) =>
                calls.find(
                  call => call.targetId === appA.targetId && call.event.ts === events[index]!.ts
                )
              const namingCall = aCall(0)
              const addressingCall = aCall(1)
              if (scenario.r89Order === 'insertFirst') {
                expect(namingCall?.steps, `${scenario.name} A naming event steps`).toEqual([
                  'SELECT',
                  'UPDATE',
                ])
                expect(
                  namingCall?.answer?.threadState,
                  `${scenario.name} A naming event answer`
                ).toBe('shared')
                expect(
                  slack.usersInfoRequests(BOT_C),
                  `${scenario.name} users.info ${BOT_C} asked`
                ).toBeGreaterThan(usersInfoCBefore)
              } else {
                expect(namingCall?.steps, `${scenario.name} A naming event steps`).toEqual([
                  'SELECT',
                ])
                expect(
                  namingCall?.answer?.threadState,
                  `${scenario.name} A naming event answer`
                ).toBe('none')
                expect(addressingCall?.steps, `${scenario.name} A addressing event steps`).toEqual([
                  'INSERT',
                  'SELECT',
                ])
                expect(
                  addressingCall?.answer?.threadState,
                  `${scenario.name} A addressing event answer`
                ).toBe('sole')
              }
            }
            const rowsAtRest = await threadRows(conversation, root)
            for (const bot of ['A', 'B'] as const) {
              expect(
                modelState(rowsAtRest, apps[bot].ref),
                `E10 rest ${scenario.name} ${bot}`
              ).toBe(requiredRest[bot])
            }
            const callsBeforeProbe = calls.length
            for (const bot of ['A', 'B'] as const) {
              expect(await deliver(reader.baseUrl, apps[bot], probe.payload)).toBe(200)
            }
            await new Promise(resolve => setTimeout(resolve, 50))
            const rowsAfterProbe = await threadRows(conversation, root)
            for (const bot of ['A', 'B'] as const) {
              const probeCall = calls
                .slice(callsBeforeProbe)
                .find(call => call.targetId === apps[bot].targetId)
              expect(probeCall, `E10 probe call ${scenario.name} ${bot}`).toBeDefined()
              const observedProbe = probeCall?.answer?.threadState
              expect(observedProbe, `E10 probe matches stored rows ${scenario.name} ${bot}`).toBe(
                modelState(rowsAfterProbe, apps[bot].ref)
              )
              expect(observedProbe, `E10 probe ${scenario.name} ${bot}`).toBe(requiredProbe[bot])
              seen[bot].add(String(observedProbe))
            }
          } finally {
            clearTimeout(holdTimer)
            testState.afterCommit = null
            testState.gate = null
            await reader.close()
            await channelReader.close()
            await replica.close()
          }
        }),
        fcParameters(runsPerScenario)
      )
      expect(runs, `${scenario.name} runs`).toBe(runsPerScenario)
      if (hold) {
        expect(holdsReleased, `${scenario.name} R89 holds released`).toBe(runsPerScenario)
      }
      for (const bot of ['A', 'B'] as const) {
        expect([...seen[bot]], `${scenario.name} ${bot} every interleaving`).toEqual([
          requiredProbe[bot],
        ])
      }
    }
    expect(scenarioRuns).toBe(scenarios.length * runsPerScenario)
  }, 240_000)

  // S9: the two copies of one post (`message` and `app_mention`, one
  // `client_msg_id`) reach two readers, each calling its own control-api
  // replica with its own caches, over one database.
  it('two copies through two replicas: one row, one event id, both answered (S9)', async () => {
    let runs = 0
    /** Runs both copies; with no scheduler, copy 1 runs to the end before copy 2 starts. */
    async function copies(s: fc.Scheduler | null, place: 'top' | 'reply'): Promise<void> {
      runs += 1
      const gateway = new MockGateway('channels')
      const appA = await seedSlackApp(gateway, slack.fake, `copies-a-${runs}`, BOT_A)
      const calls: VerifyCall[] = []
      const replicas = [await startReplica(gateway, calls), await startReplica(gateway, calls)]
      const channelReader = await startFakeChannelReader()
      const readers = [
        await startReader(replicas[0]!.baseUrl, channelReader),
        await startReader(replicas[1]!.baseUrl, channelReader),
      ]
      const conversation = nextConversation()
      const root = nextTs()
      const event = buildEvent(conversation, root, 'person', {
        place,
        mentions: [],
        bot: null,
      })
      // R5: A's mention in the middle of the text.
      const message = event.payload.event as Record<string, unknown>
      message.text = `could <@${BOT_A}> check the totals`
      const appMention = {
        ...event.payload,
        event: { ...message, type: 'app_mention' },
      }
      try {
        let statuses: number[]
        if (s) {
          testState.gate = label => s.schedule(Promise.resolve(), label)
          statuses = await s.waitFor(
            Promise.all([
              deliver(readers[0]!.baseUrl, appA, event.payload),
              deliver(readers[1]!.baseUrl, appA, appMention),
            ])
          )
          testState.gate = null
        } else {
          statuses = [
            await deliver(readers[0]!.baseUrl, appA, event.payload),
            await deliver(readers[1]!.baseUrl, appA, appMention),
          ]
        }
        expect(statuses).toEqual([200, 200])
        await new Promise(resolve => setTimeout(resolve, 50))

        // Witness: both verify calls returned 200 with a thread state.
        expect(calls).toHaveLength(2)
        for (const call of calls) {
          expect(call.status).toBe(200)
          expect(['sole', 'shared']).toContain(call.answer?.threadState)
          checkK1(call)
        }
        expect(new Set(calls.map(call => call.event.type))).toEqual(
          new Set(['message', 'app_mention'])
        )
        // One row for (A, conversation, root).
        const rows = await threadRows(conversation, event.root)
        expect(rows).toEqual([{ ref: appA.ref, shared: false }])
        // At least one hand-off, and every hand-off carries the one event id
        // channel-reader accepts once (S7, S12 pin the single forward).
        const handoffs = channelReader.handoffs.filter(h => h.host === `host-${appA.name}`)
        expect(handoffs.length).toBeGreaterThanOrEqual(1)
        const ids = new Set(
          handoffs.map(h => (h.body as { providerEventId?: string }).providerEventId)
        )
        expect(ids.size).toBe(1)
      } finally {
        testState.gate = null
        for (const reader of readers) await reader.close()
        await channelReader.close()
        for (const replica of replicas) await replica.close()
      }
    }
    // The fixed interleaving first, then any interleaving the scheduler picks.
    await copies(null, 'reply')
    await copies(null, 'top')
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.constantFrom<'top' | 'reply'>('top', 'reply'), copies),
      fcParameters(20)
    )
    expect(runs).toBe(22)
  }, 120_000)

  // Fix round 1, S10: a person's message with k other ids (k in 0, 1, 2, 50, 51,
  // 60), with or without the receiving bot's own mention (placed last), with
  // `opensThread` true or false, its `app_mention` twin, a redelivery after a
  // 502, and a bare mention of the receiving bot (`opensThread: true`, as the
  // reader sends it after X14). Every command goes to the verify route of one
  // replica for channel A or B; the scheduler orders every statement and
  // users.info answer.
  it('keeps SF-2, SF-3, LV-3, LV-5 and CO-1 at rest with the naming cap (fix round 1 S10)', async () => {
    type K = 0 | 1 | 2 | 50 | 51 | 60
    type Command = {
      app: 'A' | 'B'
      place: 'top' | 'reply'
      k: K
      own: boolean
      opensThread: boolean
      twin: boolean
      flaky: boolean
      bare: boolean
    }
    const FLAKY = 'U0FLAKY0001'
    const kinds = new Map<string, number>()
    const seen = (kind: string) => kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    let runs = 0
    let serial = 0

    const realFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const call = callContext.getStore()
      if (call && String(input instanceof Request ? input.url : input).includes('/users.info')) {
        call.usersInfo += 1
      }
      return realFetch(input, init)
    })

    function textOf(command: Command, bot: string, others: string[]): string {
      if (command.bare) return `<@${bot}>`
      const parts = others.map(id => `<@${id}>`)
      if (command.own) parts.push(`<@${bot}>`)
      return `${parts.join(' ')} please check the totals`.trim()
    }

    async function postVerify(
      baseUrl: string,
      app: SlackApp,
      payload: unknown,
      opensThread: boolean
    ): Promise<number> {
      const rawBody = Buffer.from(JSON.stringify(payload))
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const signature = `v0=${createHmac('sha256', app.signingSecret)
        .update(`v0:${timestamp}:${rawBody.toString('utf8')}`)
        .digest('hex')}`
      const response = await realFetch(
        `${baseUrl}/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
          app.targetId
        )}/verify-signature`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${READER_TOKEN}`,
            'x-service-token': 'workflow-approval-reader',
          },
          body: JSON.stringify({
            rawBodyBase64: rawBody.toString('base64'),
            signature,
            timestamp,
            botIdentity: 'required',
            opensThread,
          }),
        }
      )
      await response.arrayBuffer()
      return response.status
    }

    async function run(s: fc.Scheduler | null, commands: Command[]): Promise<void> {
      runs += 1
      const gateway = new MockGateway('channels')
      const appA = await seedSlackApp(gateway, slack.fake, `cap-a-${runs}`, BOT_A)
      const appB = await seedSlackApp(gateway, slack.fake, `cap-b-${runs}`, BOT_B)
      const apps = { A: appA, B: appB }
      const calls: VerifyCall[] = []
      const replica = await startReplica(gateway, calls)
      const conversation = nextConversation()
      const root = nextTs()
      slack.clearFailures()
      slack.failOnce(FLAKY)
      const planned = commands.map(command => {
        serial += 1
        const ts = nextTs()
        const others = Array.from(
          { length: command.bare ? 0 : command.k },
          (_, i) => `U0M${String(serial).padStart(4, '0')}${String(i).padStart(3, '0')}`
        )
        if (command.flaky && others.length > 0) others[0] = FLAKY
        const bot = BOT_IDS[command.app]!
        const event: Record<string, unknown> = {
          type: 'message',
          channel: conversation,
          channel_type: 'channel',
          ts,
          text: textOf(command, bot, others),
          user: PERSON,
          client_msg_id: `00000000-0000-4000-8000-${ts.replace('.', '').slice(-12)}`,
          ...(command.place === 'reply' ? { thread_ts: root, parent_user_id: PERSON } : {}),
        }
        const opensThread = command.bare ? true : command.opensThread
        const copies = [event]
        if (command.twin && (command.own || command.bare)) {
          copies.push({ ...event, type: 'app_mention' })
        }
        return {
          command,
          ts,
          thread: command.place === 'reply' ? root : ts,
          others: others.length,
          opensThread,
          copies,
        }
      })

      /** One copy as Slack sends it: redelivered once after a 502. */
      async function deliverCopy(
        app: SlackApp,
        event: Record<string, unknown>,
        opensThread: boolean
      ) {
        const payload = { type: 'event_callback', team_id: WORKSPACE_ID, event }
        const first = await postVerify(replica.baseUrl, app, payload, opensThread)
        if (first !== 502) return [first]
        return [first, await postVerify(replica.baseUrl, app, payload, opensThread)]
      }

      try {
        let statuses: number[][]
        if (s) {
          testState.gate = label => s.schedule(Promise.resolve(), label)
          statuses = await s.waitFor(
            Promise.all(
              planned.flatMap(p =>
                p.copies.map(copy => deliverCopy(apps[p.command.app], copy, p.opensThread))
              )
            )
          )
          testState.gate = null
        } else {
          statuses = []
          for (const p of planned) {
            for (const copy of p.copies) {
              statuses.push(await deliverCopy(apps[p.command.app], copy, p.opensThread))
            }
          }
        }
        // Every copy ends answered 200; a 502 is only the first answer of a copy that
        // named the failing users.info id, and it was redelivered.
        for (const answer of statuses) expect(answer.at(-1)).toBe(200)
        const failedOnce = statuses.filter(answer => answer.length === 2)
        if (failedOnce.length > 0) seen('redelivery after a 502')

        // Liveness witness: every delivery reached the route.
        expect(calls).toHaveLength(statuses.flat().length)
        for (const call of calls) {
          checkK1(call)
          // CO-1: at most 50 users.info calls per verify call.
          expect(
            call.usersInfo,
            `CO-1 ${call.targetId} ${String(call.event.ts)}`
          ).toBeLessThanOrEqual(50)
          if (call.status === 502) {
            expect(call.answer).toEqual({
              error: 'slack_users_info_failed',
              providerError: 'http_500',
            })
            expect(String(call.event.text)).toContain(FLAKY)
          } else {
            expect(call.status).toBe(200)
          }
        }

        // The rows and the state at rest, read through the production state read: an
        // unmentioned reply in each thread, for each channel, that inserts nothing.
        const threads = [...new Set([root, ...planned.map(p => p.thread)])]
        const probes = new Map<string, unknown>()
        const rowsAtRest = new Map<string, Array<{ ref: string; shared: boolean }>>()
        for (const thread of threads) {
          rowsAtRest.set(thread, await threadRows(conversation, thread))
          for (const bot of ['A', 'B'] as const) {
            const before = calls.length
            const probe = {
              type: 'message',
              channel: conversation,
              channel_type: 'channel',
              ts: nextTs(),
              thread_ts: thread,
              parent_user_id: PERSON,
              text: 'any news?',
              user: PERSON,
            }
            const payload = { type: 'event_callback', team_id: WORKSPACE_ID, event: probe }
            expect(await postVerify(replica.baseUrl, apps[bot], payload, true)).toBe(200)
            const probeCall = calls[before]!
            expect(probeCall.steps).toEqual(['SELECT'])
            probes.set(`${bot} ${thread}`, probeCall.answer?.threadState)
          }
          expect(await threadRows(conversation, thread)).toEqual(rowsAtRest.get(thread))
        }

        for (const thread of threads) {
          const rows = rowsAtRest.get(thread)!
          for (const bot of ['A', 'B'] as const) {
            const ref = apps[bot].ref
            const label = `${bot} thread ${thread}`
            const mine = planned.filter(p => p.command.app === bot && p.thread === thread)
            const myCalls = calls.filter(
              call =>
                call.targetId === apps[bot].targetId &&
                mine.some(p => p.ts === call.event.ts) &&
                call.status === 200
            )
            // Reference model: a row exactly when a command to this channel names its bot
            // with `opensThread` true (no first post here is the bot's).
            const expectRow = mine.some(p => (p.command.own || p.command.bare) && p.opensThread)
            expect(
              rows.some(row => row.ref === ref),
              `row ${label}`
            ).toBe(expectRow)
            // Shared at rest when another channel has a row, or when a call with more
            // than 50 other ids read a row of this channel (LV-3's condition).
            const capCalls = myCalls.filter(call => {
              const p = mine.find(item => item.ts === call.event.ts)!
              return p.others > 50
            })
            for (const call of capCalls) {
              // SF-3, CO-1: never `sole`, never a users.info call above the cap.
              expect(call.answer?.threadState, `SF-3 ${label}`).not.toBe('sole')
              expect(call.usersInfo, `cap without users.info ${label}`).toBe(0)
            }
            const lv3 = capCalls.some(call => call.answer?.threadState !== 'none')
            const expected = !expectRow
              ? 'none'
              : rows.some(row => row.ref !== ref) || lv3
                ? 'shared'
                : 'sole'
            expect(probes.get(`${bot} ${thread}`), `reference ${label}`).toBe(expected)
            expect(probes.get(`${bot} ${thread}`), `C0 state rule ${label}`).toBe(
              modelState(rows, ref)
            )
            // LV-3: after a 200 with more than 50 other ids that read a row, `shared`.
            if (lv3) expect(probes.get(`${bot} ${thread}`), `LV-3 ${label}`).toBe('shared')
            // SF-2: a thread answered `shared` once is `shared` at rest.
            if (myCalls.some(call => call.answer?.threadState === 'shared')) {
              expect(probes.get(`${bot} ${thread}`), `SF-2 ${label}`).toBe('shared')
            }
            // LV-5: a bare mention leaves a row; with the other channel's row, `shared`.
            if (mine.some(p => p.command.bare)) {
              expect(
                rows.some(row => row.ref === ref),
                `LV-5 ${label}`
              ).toBe(true)
              if (rows.some(row => row.ref !== ref)) {
                expect(probes.get(`${bot} ${thread}`), `LV-5 R50 ${label}`).toBe('shared')
              }
            }
          }
        }
        for (const p of planned) {
          seen(p.command.bare ? 'bare mention' : `k=${p.command.k}`)
          if (p.copies.length === 2) seen('twin')
        }
      } finally {
        testState.gate = null
        slack.clearFailures()
        await replica.close()
      }
    }

    const command = (fields: Partial<Command> & Pick<Command, 'app' | 'k'>): Command => ({
      place: 'reply',
      own: false,
      opensThread: true,
      twin: false,
      flaky: false,
      bare: false,
      ...fields,
    })

    try {
      // A fixed sequence first, one command after another, that runs every kind once:
      // A opens the thread; a 502 then its redelivery; 50 ids asked; 51 ids share it
      // (LV-3); a bare mention to B at top level; B joins the thread with its twin copy
      // (R50); 60 ids with A's own mention last (R17); B in a shared thread.
      await run(null, [
        command({ app: 'A', k: 0, own: true }),
        command({ app: 'A', k: 2, flaky: true }),
        command({ app: 'A', k: 50 }),
        command({ app: 'A', k: 51 }),
        command({ app: 'B', k: 0, place: 'top', bare: true }),
        command({ app: 'B', k: 1, own: true, twin: true }),
        command({ app: 'A', k: 60, own: true, place: 'top' }),
        command({ app: 'B', k: 2 }),
      ])
      const commandArb: fc.Arbitrary<Command> = fc.oneof(
        {
          weight: 5,
          arbitrary: fc.record({
            app: fc.constantFrom<'A' | 'B'>('A', 'B'),
            place: fc.constantFrom<'top' | 'reply'>('reply', 'reply', 'top'),
            k: fc.constantFrom<K>(0, 1, 2, 50, 51, 60),
            own: fc.boolean(),
            opensThread: fc.boolean(),
            twin: fc.boolean(),
            flaky: fc.boolean(),
            bare: fc.constant(false),
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            app: fc.constantFrom<'A' | 'B'>('A', 'B'),
            place: fc.constantFrom<'top' | 'reply'>('reply', 'top'),
            k: fc.constant<K>(0),
            own: fc.constant(true),
            opensThread: fc.constant(true),
            twin: fc.boolean(),
            flaky: fc.constant(false),
            bare: fc.constant(true),
          }),
        }
      )
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.array(commandArb, { minLength: 1, maxLength: 5 }),
          (s, commands) => run(s, commands)
        ),
        fcParameters(15)
      )
    } finally {
      fetchSpy.mockRestore()
    }
    expect(runs).toBe(16)
    // Witness: every command kind ran at least once.
    for (const kind of [
      'k=0',
      'k=1',
      'k=2',
      'k=50',
      'k=51',
      'k=60',
      'bare mention',
      'twin',
      'redelivery after a 502',
    ]) {
      expect(kinds.get(kind) ?? 0, kind).toBeGreaterThan(0)
    }
  }, 240_000)

  // E11, control-api half of the shared thread-open table: the reader's
  // `slackOpensThread` test reads the same file. `opensThread` sent here is the
  // reader's value (`readerOpensThread`); control-api, knowing the target bot's id,
  // applies `input.opensThread || (!ownMentioned && otherIds.length === 1)`
  // (`slackThreadParticipation` in
  // `control-api/src/routes/internal/workflowApprovalReader.ts`). Each vector is a
  // person's reply under the target bot's own post, so `addressesBot` (`ownMentioned || firstPostAuthor ===
  // botUserId`) is true and the effective value decides whether the row is inserted.
  // The fake Slack answers `users.info` with `is_bot: true` for BOT_A, BOT_B and
  // BOT_C and `false` otherwise.
  it('E11: the shared thread-open table covers both decisions and the reader/control-api disagreement', () => {
    expect(SLACK_THREAD_OPEN_CASES.length).toBeGreaterThan(10)
    expect(SLACK_THREAD_OPEN_CASES.some(c => c.readerOpensThread)).toBe(true)
    expect(SLACK_THREAD_OPEN_CASES.some(c => !c.readerOpensThread)).toBe(true)
    expect(SLACK_THREAD_OPEN_CASES.some(c => c.controlApiEffectiveOpensThread)).toBe(true)
    expect(SLACK_THREAD_OPEN_CASES.some(c => !c.controlApiEffectiveOpensThread)).toBe(true)
    expect(
      SLACK_THREAD_OPEN_CASES.filter(c => !c.readerOpensThread && c.controlApiEffectiveOpensThread)
        .length
    ).toBeGreaterThan(0)
    expect(SLACK_THREAD_OPEN_CASES.every(c => c.botUserId === BOT_A || c.botUserId === BOT_B)).toBe(
      true
    )
  })

  it.each(SLACK_THREAD_OPEN_CASES.map(c => [`${c.name} (own ${c.botUserId})`, c] as const))(
    'E11 vector %s',
    async (_title, testCase) => {
      const gateway = new MockGateway('channels')
      const app = createApp(gateway as never)
      const appA = await seedSlackApp(gateway, slack.fake, 'open-case-a', BOT_A)
      const appB = await seedSlackApp(gateway, slack.fake, 'open-case-b', BOT_B)
      const target = testCase.botUserId === BOT_A ? appA : appB
      const conversation = nextConversation()
      const root = nextTs()
      const payload = {
        type: 'event_callback',
        team_id: WORKSPACE_ID,
        event: {
          type: 'message',
          channel: conversation,
          channel_type: 'channel',
          ts: nextTs(),
          thread_ts: root,
          parent_user_id: target.botUserId,
          text: testCase.text,
          user: PERSON,
          client_msg_id: `00000000-0000-4000-8000-${root.replace('.', '').slice(-12)}`,
        },
      }
      const response = await verifySlackEvent(app, target, payload, {
        opensThread: testCase.readerOpensThread,
      })
      expect(response.status).toBe(200)
      expect(response.body.botUserId).toBe(target.botUserId)
      expect(response.body.communicationChannelRef).toBe(target.ref)
      const result = await pool.query<{ ref: string }>(
        `SELECT communication_channel_ref AS ref
           FROM communication_channel_thread_participation
          WHERE conversation_id = $1 AND thread_root_id = $2`,
        [conversation, root]
      )
      if (testCase.controlApiEffectiveOpensThread) {
        expect(result.rows.map(row => row.ref)).toEqual([target.ref])
        expect(['sole', 'shared']).toContain(response.body.threadState)
      } else {
        expect(result.rows).toEqual([])
        expect(response.body.threadState).toBe('none')
      }
    }
  )
})
