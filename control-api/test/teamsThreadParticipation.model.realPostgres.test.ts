import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { TEAMS_ACTIVITY } from '../../workflow-approval-request-reader/test/fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  startFakeChannelReader,
} from '../../workflow-approval-request-reader/test/helpers/fakeBoundaries.js'
import { type DbClient, initDb } from '../src/db.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type ChannelMessage,
  type Delivery,
  type FakeMicrosoft,
  type Gate,
  type GraphFault,
  type Mentionable,
  type OurBot,
  type People,
  type Reader,
  type Replica,
  type RouteCall,
  type Statement,
  StepDriver,
  type TeamsApp,
  type Verdict,
  activityFor,
  currentRouteCall,
  installFakeMicrosoft,
  isThreadReply,
  postActivity,
  readerConfig,
  seedPeople,
  seedTeamsApp,
  startControlApi,
  startReader,
  startReplica,
} from './helpers/teamsThreadHarness.js'
import { endLookupPause } from './helpers/teamsThreadParticipationHarness.js'
import {
  AUTHORS,
  type Author,
  type OwnRecord,
  type ThreadCall,
  applyCall,
  hasAccess,
  reachableRecords,
  threadStateOf,
} from './helpers/teamsThreadReferenceModel.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

/**
 * The model-based test of Teams thread participation under concurrency.
 *
 * Real pieces: the reader's webhook server with its gate and its seen-event map, the
 * participation route of control-api, its store and its check of the sender's access, on
 * real PostgreSQL. Fakes: Teams (the signed deliveries), Microsoft's keys, tokens, Graph
 * and Bot Connector, and channel-reader. Every participation statement, access check,
 * Graph read, Graph token request and route answer is a held step; one step is released
 * at a time, so a run is one exact interleaving and a seed replays it.
 *
 * At rest the answers, the hand-offs and the stored rows are checked against the
 * reference model (`helpers/teamsThreadReferenceModel.ts`), which knows only the rules of
 * the feature and the time order of the calls.
 */

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  /** Holds one participation statement; `fail` makes it throw instead of running. */
  beforeStatement: null as null | ((statement: string) => Promise<'run' | 'fail'>),
  /** Called after a participation statement committed. */
  afterStatement: null as null | ((statement: string) => void),
  /** Holds one check of a sender's access before it starts. */
  beforeAccessCheck: null as null | (() => Promise<void>),
}))

vi.mock('../src/services/externalChannelIdentityService.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/externalChannelIdentityService.js')>()
  return {
    ...actual,
    // Only the moment is the test's: the real resolve gives the answer.
    resolveExternalChannelSender: async (
      ...args: Parameters<typeof actual.resolveExternalChannelSender>
    ) => {
      await testState.beforeAccessCheck?.()
      return actual.resolveExternalChannelSender(...args)
    },
  }
})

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
          return async (query: unknown, ...rest: unknown[]) => {
            const text = typeof query === 'string' ? query : String(Object(query).text)
            if (!text.includes('communication_channel_thread_participation')) {
              return value.call(target, query, ...rest)
            }
            const statement = text.trim().split(/\s+/)[0]!.toUpperCase()
            const verdict = (await testState.beforeStatement?.(statement)) ?? 'run'
            if (verdict === 'fail') throw new Error('fixture_statement_failure')
            const result = await value.call(target, query, ...rest)
            testState.afterStatement?.(statement)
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

/**
 * The `fc.assert` parameters. `FC_SEED` fixes the seed; without it the seed comes from the
 * clock. The seed is printed for every run, because `fc.assert` reports it only on failure.
 */
function fcParameters(numRuns: number): { numRuns: number; seed: number } {
  const raw = process.env.FC_SEED
  const seed = raw === undefined ? Date.now() % 2 ** 31 : Number(raw)
  if (raw !== undefined && (raw.trim() === '' || !Number.isSafeInteger(seed))) {
    throw new Error('FC_SEED must be an integer')
  }
  console.info(`fc seed ${seed} numRuns ${numRuns}`)
  return { numRuns, seed }
}

// ─── What a message is, by the rules of the feature ─────────────────────────

const APPROVE = '/approve'
const VERIFY = 'verify 123456'
const TOOL_ACTION = 'tool:a:fixture_token_01'
const COMMANDS = [APPROVE, VERIFY, TOOL_ACTION]
const BARE = ''

const isCommand = (message: ChannelMessage) => COMMANDS.includes(message.body)
const namesBot = (message: ChannelMessage, bot: OurBot) => message.mentions.includes(bot)
const namesAnotherBot = (message: ChannelMessage, bot: OurBot) =>
  message.mentions.some(who => who !== 'P' && who !== bot)

/** An approval command nobody is mentioned in: it is answered without the thread's state. */
const isUnnamedApproval = (message: ChannelMessage) =>
  message.body === APPROVE && message.mentions.length === 0

/** Whether the reader needs the thread's state for this message. */
const needsThreadState = (message: ChannelMessage, bot: OurBot) =>
  !isUnnamedApproval(message) && (namesBot(message, bot) || isThreadReply(message))

type Act = 'message' | 'enrollment'

/** What an answered delivery of a message that mentions this bot does. */
function actOfMention(message: ChannelMessage, bot: OurBot): Act | null {
  const onlyThisBot = message.mentions.every(who => who === bot)
  if (message.body === VERIFY) return onlyThisBot ? 'enrollment' : null
  if (message.body === BARE && onlyThisBot) return null
  return 'message'
}

type Row = { ref: string; root: string; shared: boolean }

// ─── The reference model by itself ──────────────────────────────────────────

const call = (id: string, start: number, end: number, fields: Partial<ThreadCall>): ThreadCall => ({
  id,
  start,
  end,
  namesThisBot: false,
  namesAnotherBot: false,
  opensThread: false,
  author: 'allowed',
  authorRead: 'answered',
  ...fields,
})
const MENTION = { namesThisBot: true, opensThread: true, authorRead: 'not_read' } as const
const NAMES_ANOTHER = { namesAnotherBot: true } as const

describe('reference model of thread participation', () => {
  const outcome = (calls: ThreadCall[], rootIsOurs = false) =>
    [...reachableRecords(calls, rootIsOurs).final].sort()

  it.each<[string, ThreadCall[], boolean, OwnRecord[]]>([
    ['no call', [], false, ['absent']],
    ['a mention', [call('m', 1, 2, MENTION)], false, ['alone']],
    [
      'a mention with another bot',
      [call('m', 1, 2, { ...MENTION, ...NAMES_ANOTHER })],
      false,
      ['shared'],
    ],
    [
      'a mention with a command',
      [call('m', 1, 2, { ...MENTION, opensThread: false })],
      true,
      ['absent'],
    ],
    [
      'a command that names another bot',
      [call('m', 1, 2, { ...MENTION, ...NAMES_ANOTHER, opensThread: false })],
      false,
      ['shared'],
    ],
    [
      'a first mention by a new person',
      [call('m', 1, 2, { ...MENTION, author: 'first' })],
      false,
      ['alone'],
    ],
    [
      'a mention without access',
      [call('m', 1, 2, { ...MENTION, author: 'denied' })],
      false,
      ['absent'],
    ],
    [
      'a mention whose access is not decided',
      [call('m', 1, 2, { ...MENTION, author: 'undecided' })],
      false,
      ['absent'],
    ],
    [
      'a mention without access under our post',
      [call('m', 1, 2, { ...MENTION, author: 'denied' })],
      true,
      ['absent'],
    ],
    [
      'a mention with another bot, without access',
      [call('m', 1, 2, { ...MENTION, ...NAMES_ANOTHER, author: 'denied' })],
      false,
      ['shared'],
    ],
    [
      'a mention, then another bot named without access',
      [call('m', 1, 2, MENTION), call('r', 3, 4, { ...NAMES_ANOTHER, author: 'denied' })],
      false,
      ['shared'],
    ],
    [
      'a mention without access and one with access at once',
      [call('d', 1, 4, { ...MENTION, author: 'denied' }), call('m', 2, 3, MENTION)],
      false,
      ['alone'],
    ],
    [
      'a reply under our post, without access',
      [call('r', 1, 2, { author: 'denied' })],
      true,
      ['alone'],
    ],
    ['a reply under a person', [call('r', 1, 2, {})], false, ['absent']],
    ['a reply under our post', [call('r', 1, 2, {})], true, ['alone']],
    [
      'a reply under our post that names another bot',
      [call('r', 1, 2, NAMES_ANOTHER)],
      true,
      ['shared'],
    ],
    [
      'a reply whose author read failed',
      [call('r', 1, 2, { authorRead: 'failed' })],
      true,
      ['absent'],
    ],
    [
      'a reply whose author read was refused',
      [call('r', 1, 2, { authorRead: 'refused' })],
      true,
      ['absent'],
    ],
    [
      'a mention, then another bot',
      [call('m', 1, 2, MENTION), call('r', 3, 4, NAMES_ANOTHER)],
      false,
      ['shared'],
    ],
    [
      'another bot, then a mention',
      [call('r', 1, 2, NAMES_ANOTHER), call('m', 3, 4, MENTION)],
      false,
      ['alone'],
    ],
    [
      'a mention and another bot at once',
      [call('m', 1, 4, MENTION), call('r', 2, 3, NAMES_ANOTHER)],
      false,
      ['alone', 'shared'],
    ],
    [
      'two replies under our post at once, one with another bot',
      [call('q', 1, 4, {}), call('r', 2, 3, NAMES_ANOTHER)],
      true,
      ['shared'],
    ],
  ])('%s', (_name, calls, rootIsOurs, expected) => {
    expect(outcome(calls, rootIsOurs)).toEqual(expected)
  })

  const callFields = fc.record({
    namesThisBot: fc.boolean(),
    namesAnotherBot: fc.boolean(),
    opensThread: fc.boolean(),
    author: fc.constantFrom(...AUTHORS),
    authorRead: fc.constantFrom('not_read', 'answered', 'refused', 'failed') as fc.Arbitrary<
      ThreadCall['authorRead']
    >,
    start: fc.nat(8),
    length: fc.nat(6),
  })
  const callList = fc
    .array(callFields, { maxLength: 5 })
    .map(list =>
      list.map(({ start, length, ...fields }, index) =>
        call(`c${index}`, start, start + length, fields)
      )
    )

  it('reaches exactly what every time-respecting order of the calls gives', () => {
    const orders = (calls: ThreadCall[]): ThreadCall[][] =>
      calls.length === 0
        ? [[]]
        : calls
            .filter(first => calls.every(other => other === first || !(other.end < first.start)))
            .flatMap(first =>
              orders(calls.filter(other => other !== first)).map(rest => [first, ...rest])
            )
    fc.assert(
      fc.property(callList, fc.boolean(), (calls, rootIsOurs) => {
        const expected = new Set(
          orders(calls).map(order =>
            order.reduce<OwnRecord>((record, item) => applyCall(record, item, rootIsOurs), 'absent')
          )
        )
        expect(reachableRecords(calls, rootIsOurs).final).toEqual(expected)
      }),
      fcParameters(300)
    )
  })

  it('has one outcome for calls that do not overlap, and never leaves `shared`', () => {
    fc.assert(
      fc.property(callList, callList, fc.boolean(), (calls, later, rootIsOurs) => {
        const inOrder = calls.map((item, index) => ({
          ...item,
          start: 2 * index,
          end: 2 * index + 1,
        }))
        const { final } = reachableRecords(inOrder, rootIsOurs)
        expect(final.size).toBe(1)
        expect(
          later.reduce<OwnRecord>((record, item) => applyCall(record, item, rootIsOurs), 'shared')
        ).toBe('shared')
      }),
      fcParameters(300)
    )
  })

  it('reads the state from the own record and our other bots', () => {
    expect(threadStateOf('absent', true)).toBe('none')
    expect(threadStateOf('alone', false)).toBe('sole')
    expect(threadStateOf('alone', true)).toBe('shared')
    expect(threadStateOf('shared', false)).toBe('shared')
  })
})

// ─── The real reader and the real route ─────────────────────────────────────

describeRealPostgres('Teams thread participation under concurrency', () => {
  let adminPool: Pool
  let pool: Pool
  let microsoft: FakeMicrosoft
  let channelReader: FakeChannelReader
  let gateway: MockGateway
  const driver = new StepDriver()
  const deliveries = new Map<string, Delivery>()
  const readers: Reader[] = []
  const replicas: Replica[] = []
  /** One reader process for the runs that do not restart it. */
  let sharedReader: Reader
  const database = `teams_thread_model_${randomBytes(6).toString('hex')}`

  async function newReader(controlApiTimeoutMs?: number): Promise<Reader> {
    vi.resetModules()
    const { createServer } = await import('../../workflow-approval-request-reader/src/server.js')
    const reader = await startReader(
      createServer as never,
      deliveries,
      channelReader.urlTemplate,
      controlApiTimeoutMs
    )
    readers.push(reader)
    return reader
  }

  async function newReplica(): Promise<Replica> {
    const replica = await startReplica(gateway, driver, deliveries)
    replicas.push(replica)
    return replica
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    microsoft = installFakeMicrosoft(driver)
    channelReader = await startFakeChannelReader()
    microsoft.trackHandoffsTo(channelReader.urlTemplate.replace('{host}', ''))
    gateway = new MockGateway('channels')
    holdRouteCalls()
    sharedReader = await newReader()
  })

  /** Holds the steps of every route call. A call that no delivery made is an error. */
  function holdRouteCalls(): void {
    testState.beforeStatement = async statement => {
      const routeCall = currentRouteCall()
      if (!routeCall) throw new Error(`a participation ${statement} outside a route call`)
      const verdict = await driver.hold(routeCall.delivery, statement as Statement)
      if (verdict === 'fail') routeCall.failedStatements.push(statement as Statement)
      return verdict
    }
    testState.afterStatement = statement => {
      currentRouteCall()!.statements.push(statement as Statement)
    }
    testState.beforeAccessCheck = async () => {
      const routeCall = currentRouteCall()
      if (!routeCall) throw new Error('an access check outside a route call')
      routeCall.accessChecks += 1
      const verdict = await driver.hold(routeCall.delivery, 'ACCESS')
      if (verdict === 'fail') throw new Error('the author decides how an access check ends')
      routeCall.accessAt = driver.tick()
    }
  }

  function letCallsRun(): void {
    testState.beforeStatement = null
    testState.afterStatement = null
    testState.beforeAccessCheck = null
  }

  afterAll(async () => {
    letCallsRun()
    for (const reader of readers) await reader.close()
    for (const replica of replicas) await replica.close()
    await channelReader?.close()
    microsoft?.restore()
    try {
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  afterEach(() => {
    driver.open.clear()
    // Every request to Microsoft was one the fake knows.
    expect(microsoft.unexpected).toEqual([])
  })

  let conversationCounter = 0
  let messageCounter = 0
  const nextMessageId = () => {
    messageCounter += 1
    return String(1_765_900_000_000 + messageCounter)
  }

  /** The stored rows seen at one moment of a run. */
  type Snapshot = { tick: number; rows: Row[] }
  type Thread = { root: string; author: OurBot | null }

  /**
   * A conversation with bots and people of its own: a link, a remembered sender and a
   * failed lookup outlive the conversation they came from.
   */
  async function newConversation(): Promise<Conversation> {
    const apps = { A: await seedTeamsApp(gateway, 'A'), B: await seedTeamsApp(gateway, 'B') }
    return new Conversation(sharedReader, apps, await seedPeople(pool, gateway, microsoft, apps))
  }

  /** One Teams channel with its threads, its messages and every delivery of them. */
  class Conversation {
    readonly channelId: string
    readonly threads: Thread[] = []
    readonly messages: ChannelMessage[] = []
    readonly deliveries: Delivery[] = []
    readonly history: Snapshot[] = []
    /** When the test let the pause of a bot's member lookups run out. */
    readonly pauseEnds: Array<{ bot: OurBot; at: number }> = []

    constructor(
      readonly reader: Reader,
      readonly apps: Record<OurBot, TeamsApp>,
      readonly people: People
    ) {
      conversationCounter += 1
      this.channelId = `19:model-${conversationCounter}@thread.tacv2`
    }

    /** A first post that exists before the run: a bot's own post is never delivered. */
    thread(author: OurBot | null): Thread {
      const thread = { root: nextMessageId(), author }
      microsoft.setAuthor(thread.root, author ? this.apps[author].appId : null)
      this.threads.push(thread)
      return thread
    }

    /** Somebody writes a message: a reply in `thread`, or a post that opens its own. */
    write(
      thread: Thread | 'new',
      mentions: readonly Mentionable[],
      body: string,
      author: Author = 'allowed'
    ): ChannelMessage {
      const id = nextMessageId()
      if (thread === 'new') {
        this.threads.push({ root: id, author: null })
        microsoft.setAuthor(id, null)
      }
      const rootId = thread === 'new' ? id : thread.root
      const message = { id, author, channelId: this.channelId, rootId, mentions, body }
      this.messages.push(message)
      return message
    }

    /** Teams delivers a message to one bot; the call returns at once. */
    deliver(message: ChannelMessage, bot: OurBot, replica: Replica, reader = this.reader) {
      const delivery: Delivery = {
        id: `d${String(deliveries.size + 1).padStart(7, '0')}`,
        app: this.apps[bot],
        message,
        replica,
        routeCalls: [],
        status: null,
        start: driver.tick(),
        end: null,
      }
      deliveries.set(delivery.id, delivery)
      this.deliveries.push(delivery)
      postActivity({
        driver,
        microsoft,
        reader,
        delivery,
        activity: activityFor(message, this.apps[bot], this.apps, this.people),
      })
      return delivery
    }

    async endLookupPause(bot: OurBot): Promise<void> {
      await endLookupPause(pool, this.apps[bot].ref)
      this.pauseEnds.push({ bot, at: driver.tick() })
    }

    /**
     * Each author as the access check of a call met them, by the rules of the member
     * lookup: a failed lookup pauses the lookups of that bot's channel, and during the
     * pause nobody who needs a lookup can be decided. A linked person needs none, and
     * neither does one whom an earlier lookup of that channel found without a user.
     */
    authorsAtCheck(): Map<RouteCall, Author> {
      const met = new Map<RouteCall, Author>()
      const paused = new Set<OurBot>()
      const decided = new Set<string>(['allowed A', 'allowed B'])
      const checks = this.deliveries
        .flatMap(delivery => delivery.routeCalls)
        .filter(routeCall => routeCall.accessAt !== null)
        .map(routeCall => ({ routeCall, bot: routeCall.delivery.app.bot, at: routeCall.accessAt! }))
      const ends = this.pauseEnds.map(end => ({ routeCall: null, ...end }))
      for (const { routeCall, bot } of [...checks, ...ends].sort((a, b) => a.at - b.at)) {
        if (routeCall === null) {
          paused.delete(bot)
          continue
        }
        const { author } = routeCall.delivery.message
        const undecided =
          author === 'undecided' || (paused.has(bot) && !decided.has(`${author} ${bot}`))
        met.set(routeCall, undecided ? 'undecided' : author)
        if (undecided) paused.add(bot)
        else if (author === 'first') decided.add('first A').add('first B')
        else decided.add(`${author} ${bot}`)
      }
      return met
    }

    async snapshot(): Promise<Row[]> {
      const { rows } = await pool.query<Row>(
        `SELECT communication_channel_ref AS ref, thread_root_id AS root,
                shared_since IS NOT NULL AS shared
           FROM communication_channel_thread_participation
          WHERE conversation_id = $1
          ORDER BY 1, 2`,
        [this.channelId]
      )
      this.history.push({ tick: driver.tick(), rows })
      return rows
    }

    async release(delivery: Delivery, verdict: Verdict = 'run'): Promise<Gate> {
      const gate = await driver.release(delivery, verdict)
      await this.snapshot()
      return gate
    }

    /** Releases the delivery's steps until it is held at `gate`, before that step runs. */
    async until(delivery: Delivery, gate: Gate): Promise<void> {
      await driver.quiet()
      while (driver.heldGate(delivery) !== gate) {
        if (driver.heldGate(delivery) === null) {
          throw new Error(
            `${delivery.id} ended (${delivery.status}) before ${gate}: ${JSON.stringify(
              delivery.routeCalls.map(item => [item.statements, item.answer])
            )}`
          )
        }
        await this.release(delivery)
      }
    }

    /** Runs the delivery through `gate`, which commits or fails. */
    async through(delivery: Delivery, gate: Gate, verdict: Verdict = 'run'): Promise<void> {
      await this.until(delivery, gate)
      await this.release(delivery, verdict)
    }

    /** Runs the delivery to its end. */
    async finish(delivery: Delivery): Promise<Delivery> {
      await driver.quiet()
      while (driver.heldGate(delivery) !== null) await this.release(delivery)
      await microsoft.sendsSettled()
      return delivery
    }

    /** A delivery with nothing else running. */
    async alone(message: ChannelMessage, bot: OurBot, replica: Replica, reader = this.reader) {
      return this.finish(this.deliver(message, bot, replica, reader))
    }

    /** Everything channel-reader received for a message and a bot. */
    acts(message: ChannelMessage, bot: OurBot): Array<{ act: Act; named: unknown }> {
      return channelReader.handoffs
        .filter(
          handoff =>
            handoff.host === this.apps[bot].host && handoff.body.providerMessageId === message.id
        )
        .map(({ body }) => ({
          act: body.kind === 'teams.enrollment' ? ('enrollment' as const) : ('message' as const),
          named: body.mentionedTargetBot,
        }))
    }

    async record(thread: Thread, bot: OurBot): Promise<OwnRecord> {
      return this.recordIn(await this.snapshot(), thread.root, bot)
    }

    recordIn(rows: readonly Row[], root: string, bot: OurBot): OwnRecord {
      const row = rows.find(item => item.ref === this.apps[bot].ref && item.root === root)
      if (!row) return 'absent'
      return row.shared ? 'shared' : 'alone'
    }

    callsOf(thread: Thread, bot: OurBot): RouteCall[] {
      return this.deliveries
        .filter(d => d.app.bot === bot && d.message.rootId === thread.root)
        .flatMap(d => d.routeCalls)
    }
  }

  const otherBot = (bot: OurBot): OurBot => (bot === 'A' ? 'B' : 'A')
  const answerOf = (delivery: Delivery) => delivery.routeCalls[0]?.answer?.threadState
  const label = (delivery: Delivery) =>
    `${delivery.id} to ${delivery.app.bot} on replica ${delivery.replica.id}: ${JSON.stringify(
      delivery.message
    )} ${delivery.status} ${JSON.stringify(
      delivery.routeCalls.map(item => [
        item.statements,
        item.accessChecks,
        item.authorRead,
        item.status,
        item.answer,
      ])
    )}`

  /** How often each conditional rule really applied; a rule that never applied proves nothing. */
  const applied = new Map<string, number>()
  const count = (name: string) => applied.set(name, (applied.get(name) ?? 0) + 1)

  /** Checks everything that must hold at rest for a conversation. */
  async function checkAtRest(conversation: Conversation): Promise<void> {
    await microsoft.sendsSettled()
    const rows = await conversation.snapshot()

    // A shared row stays shared, and no row disappears.
    conversation.history.forEach((snapshot, index) => {
      for (const row of snapshot.rows) {
        const later = conversation.history[index + 1]?.rows ?? rows
        const next = later.find(item => item.ref === row.ref && item.root === row.root)
        expect(next, `a row disappeared: ${JSON.stringify(row)}`).toBeDefined()
        if (row.shared) {
          expect(next!.shared, `a shared row was cleared: ${JSON.stringify(row)}`).toBe(true)
          count('shared stays shared')
        }
      }
    })

    for (const delivery of conversation.deliveries) checkDelivery(conversation, delivery)
    for (const message of conversation.messages) {
      for (const bot of ['A', 'B'] as const) checkActs(conversation, message, bot)
    }
    for (const bot of ['A', 'B'] as const) checkPosts(conversation, bot)
    for (const thread of conversation.threads) {
      for (const bot of ['A', 'B'] as const) checkThread(conversation, thread, bot, rows)
    }
  }

  /** A mention that opens the thread and names no other bot. */
  const startsFollowUp = ({ body }: RouteCall) => body.opensThread && !body.namesAnotherBot

  /** One delivery and its route call: the request, its cost, its answer and its failure. */
  function checkDelivery(conversation: Conversation, delivery: Delivery): void {
    const { message, app, routeCalls, status } = delivery
    const { bot } = app
    const text = label(delivery)
    expect(routeCalls.length, `route calls of ${text}`).toBe(needsThreadState(message, bot) ? 1 : 0)
    if (routeCalls.length === 0) {
      expect(status, text).toBe(200)
      count('no route call')
      return
    }
    const routeCall = routeCalls[0]!
    const author = conversation.people[message.author]
    expect(routeCall.body, text).toEqual({
      channelId: message.channelId,
      rootId: message.rootId,
      teamGroupId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      namesThisBot: namesBot(message, bot),
      namesAnotherBot: namesAnotherBot(message, bot),
      opensThread: namesBot(message, bot) && !isCommand(message),
      sender: {
        providerUserId: author.sender.providerUserId,
        providerDirectoryUserId: author.directoryUserId,
        providerChannelId: message.channelId,
        serviceUrl: TEAMS_ACTIVITY.serviceUrl,
      },
    })

    const { statements } = routeCall
    expect(
      statements.length + routeCall.failedStatements.length,
      `statements of ${text}`
    ).toBeLessThanOrEqual(3)
    expect(routeCall.graphReads, `Graph reads of ${text}`).toBeLessThanOrEqual(1)
    if (statements.includes('UPDATE')) {
      expect(statements.slice(0, -1), `a mark before the state read: ${text}`).toContain('SELECT')
    }
    if (namesBot(message, bot) && namesAnotherBot(message, bot)) {
      expect(statements, `one statement writes the shared row: ${text}`).not.toContain('UPDATE')
    }

    // The sender's access is checked at most once, and only for a mention that would
    // start the follow-up. Without access nothing more runs on the table.
    const { accessChecks } = routeCall
    const met = conversation.authorsAtCheck().get(routeCall)
    expect(accessChecks, `access checks of ${text}`).toBeLessThanOrEqual(
      startsFollowUp(routeCall) ? 1 : 0
    )
    if (accessChecks > 0) {
      if (!hasAccess(met!)) expect(statements, text).toEqual(['SELECT'])
      count(`access checked: ${met}`)
      if (met !== message.author) count('access undecided by the pause')
    }

    // A failed read or statement and an undecided access check are failures, never a
    // state; nothing else fails.
    const undecided = met === 'undecided'
    const failed =
      routeCall.authorRead === 'failed' || routeCall.failedStatements.length > 0 || undecided
    expect(routeCall.status, text).toBe(failed ? 502 : 200)
    if (undecided) expect(routeCall.answer?.error, text).toBe('teams_sender_access_failed')
    if (failed) {
      expect(routeCall.answer?.threadState, text).toBeUndefined()
      const served = namesBot(message, bot) && !namesAnotherBot(message, bot)
      expect(status, text).toBe(served ? 200 : 502)
      count('failure')
      return
    }
    expect(status, text).toBe(200)
    expect(['none', 'sole', 'shared'], text).toContain(routeCall.answer?.threadState)
    if (namesAnotherBot(message, bot)) {
      expect(routeCall.answer?.threadState, `names another bot: ${text}`).not.toBe('sole')
      count('names another bot')
    }
  }

  /**
   * What a bot posted in the channel: the first message that holds only its mention is
   * answered with a request for the text, and the next ones within a minute are not.
   */
  function checkPosts(conversation: Conversation, bot: OurBot): void {
    const app = conversation.apps[bot]
    const bare = conversation.deliveries.filter(
      ({ app: receiver, message, status }) =>
        receiver.bot === bot &&
        status === 200 &&
        message.body === BARE &&
        namesBot(message, bot) &&
        actOfMention(message, bot) === null
    )
    const posts = microsoft.posts.filter(
      post => post.appId === app.appId && post.channelId === conversation.channelId
    )
    const text = `posts after ${bare.map(label).join(' | ')}`
    expect(
      posts.map(post => post.text),
      text
    ).toEqual(bare.length > 0 ? ['Tell me what you need in the same message as the mention.'] : [])
    // The apps reply in threads, so the post is in the thread of one of those messages.
    for (const post of posts) {
      expect(
        bare.map(({ message }) => message.rootId),
        text
      ).toContain(post.rootId)
    }
    if (bare.length > 0) count('asked for the text')
  }

  /** What reached channel-reader for one message and one bot, over all its deliveries. */
  function checkActs(conversation: Conversation, message: ChannelMessage, bot: OurBot): void {
    const mine = conversation.deliveries.filter(d => d.message === message && d.app.bot === bot)
    const answered = mine.filter(d => d.status === 200)
    const acts = conversation.acts(message, bot)
    const text = `acts of ${mine.map(label).join(' | ')}`
    if (answered.length === 0) {
      expect(acts, text).toEqual([])
      return
    }
    if (answered.length > 1) count('answered twice')
    if (namesBot(message, bot)) {
      const act = actOfMention(message, bot)
      expect(
        acts.map(item => item.act),
        text
      ).toEqual(act === null ? [] : [act])
      if (act === 'message') expect(acts[0]!.named, text).toBe(true)
      count(`mention: ${act}`)
      return
    }
    if (isUnnamedApproval(message)) {
      expect(acts, text).toEqual([{ act: 'message', named: false }])
      count('unnamed approval command')
      return
    }
    const followed =
      message.body !== VERIFY &&
      message.body !== BARE &&
      answered.some(delivery => answerOf(delivery) === 'sole')
    expect(acts, text).toEqual(followed ? [{ act: 'message', named: false }] : [])
    count(followed ? 'reply followed' : 'reply ignored')
  }

  /** The stored row and the answers of one thread and one bot, against the reference model. */
  function checkThread(
    conversation: Conversation,
    thread: Thread,
    bot: OurBot,
    rows: readonly Row[]
  ): void {
    const calls = conversation.callsOf(thread, bot)
    const met = conversation.authorsAtCheck()
    const authorOf = (item: RouteCall) => met.get(item) ?? item.delivery.message.author
    const rootIsOurs = thread.author === bot
    const own = conversation.recordIn(rows, thread.root, bot)
    const anotherAtRest = conversation.recordIn(rows, thread.root, otherBot(bot)) !== 'absent'
    const text = `thread ${thread.root} by ${thread.author ?? 'a person'} for ${bot}: ${calls
      .map(item => `${item.start}-${item.end} ${label(item.delivery)}`)
      .join(' | ')}`

    const reference = reachableRecords(
      calls.map((item, index) => ({
        id: String(index),
        start: item.start,
        end: item.end!,
        namesThisBot: item.body.namesThisBot,
        namesAnotherBot: item.body.namesAnotherBot,
        opensThread: item.body.opensThread,
        author: authorOf(item),
        authorRead: item.authorRead,
      })),
      rootIsOurs
    )
    // Once another of our bots takes part, a mark on this bot's row changes nothing and
    // may be missing: the records are compared by the state they give.
    const states = new Set([...reference.final].map(item => threadStateOf(item, anotherAtRest)))
    expect(states, `stored ${own}; ${text}`).toContain(threadStateOf(own, anotherAtRest))
    if (states.size === 1) count('one outcome')
    // Rare here, because most threads end shared; the cases below walk every such order.
    else count('order decides')
    if (calls.some(a => calls.some(b => a !== b && a.start < b.start && b.start < a.end!))) {
      count('calls overlap')
    }

    /** The first moment a row was seen, and the last moment before it. */
    const appeared = (of: OurBot) => {
      const index = conversation.history.findIndex(
        item => conversation.recordIn(item.rows, thread.root, of) !== 'absent'
      )
      if (index < 0) return { from: Infinity, seen: Infinity }
      return {
        from: index === 0 ? 0 : conversation.history[index - 1]!.tick,
        seen: conversation.history[index]!.tick,
      }
    }
    const ownRow = appeared(bot)
    const anotherRow = appeared(otherBot(bot))

    // The bot takes part only through somebody with access, through its own post, or, with
    // the thread already shared, through a message that names it and another bot.
    if (own !== 'absent') {
      const why = calls.filter(
        item =>
          (startsFollowUp(item) && hasAccess(authorOf(item))) ||
          (rootIsOurs && !item.body.namesThisBot && item.authorRead === 'answered') ||
          (own === 'shared' && item.body.namesThisBot && item.body.namesAnotherBot)
      )
      expect(why.length, `nothing made the bot take part: ${text}`).toBeGreaterThan(0)
      count('the bot takes part')
    }

    // The access check runs exactly when the bot has no row.
    for (const item of calls.filter(startsFollowUp)) {
      if (item.failedStatements.length > 0) continue
      const where = `access checks at ${item.start}-${item.end}; ${text}`
      if (ownRow.seen < item.start) {
        expect(item.accessChecks, where).toBe(0)
        count('no access check with a row')
      } else if (ownRow.from > item.end! || item.statements.includes('INSERT')) {
        expect(item.accessChecks, where).toBe(1)
      }
    }

    calls.forEach((item, index) => {
      if (item.status !== 200) return
      const state = item.answer!.threadState!
      const after = reference.after.get(String(index))!
      const where = `answer ${state} at ${item.start}-${item.end}; ${text}`
      if (state === 'none') expect(after, where).toContain('absent')
      if (state === 'sole') {
        expect(after, where).toContain('alone')
        expect(anotherRow.seen, `our other bot took part before: ${where}`).toBeGreaterThan(
          item.start
        )
      }
      // `shared` is for good, whatever made the thread shared.
      if (state === 'shared') {
        expect(threadStateOf(own, anotherAtRest), where).toBe('shared')
        count('answered shared')
      }
      if (item.body.namesAnotherBot && item.statements.includes('INSERT')) {
        expect(threadStateOf(own, anotherAtRest), where).toBe('shared')
      }

      // A plain reply is followed after a mention by somebody with access that opened the
      // thread, and under the bot's own post, unless another bot came in.
      const plainReply = !item.body.namesThisBot && !item.body.namesAnotherBot
      if (!plainReply || anotherRow.from < item.end!) return
      const namings = calls.filter(other => other.body.namesAnotherBot && other.start < item.end!)
      const opened = calls.some(
        other =>
          other.status === 200 &&
          startsFollowUp(other) &&
          hasAccess(authorOf(other)) &&
          other.end! < item.start
      )
      if (opened && namings.every(other => other.end! < ownRow.from)) {
        expect(state, `follows a mention: ${where}`).toBe('sole')
        count('followed after a mention')
      }
      if (rootIsOurs && item.authorRead !== 'refused' && namings.length === 0) {
        expect(state, `follows our own post: ${where}`).toBe('sole')
        count('followed under our post')
      }
    })

    // One Graph read per thread and replica for replies that do not overlap, unless the
    // earlier read gave nothing to remember.
    const reads = calls.filter(item => item.graphReads > 0)
    for (const later of reads) {
      const wasted = reads.find(
        earlier =>
          earlier.replica === later.replica &&
          earlier.end! < later.start &&
          earlier.authorRead === 'answered' &&
          earlier.failedStatements.length === 0
      )
      expect(wasted, `a second Graph read; ${text}`).toBeUndefined()
      count('Graph read')
    }
  }

  /**
   * After the run: a message no delivery served is delivered again and is processed as
   * new, and a plain reply in every thread gets the state the stored rows give.
   */
  async function checkAfterwards(conversation: Conversation, replica: Replica): Promise<void> {
    for (const message of [...conversation.messages]) {
      for (const bot of ['A', 'B'] as const) {
        const mine = conversation.deliveries.filter(d => d.message === message && d.app.bot === bot)
        if (mine.length === 0 || mine.some(delivery => delivery.status === 200)) continue
        const again = await conversation.alone(message, bot, replica)
        expect(again.status, label(again)).toBe(200)
        checkDelivery(conversation, again)
        checkActs(conversation, message, bot)
        count('delivered again after a failure')
      }
    }
    for (const thread of [...conversation.threads]) {
      for (const bot of ['A', 'B'] as const) {
        const rows = await conversation.snapshot()
        const own = conversation.recordIn(rows, thread.root, bot)
        const probe = await conversation.alone(
          conversation.write(thread, [], 'any news?'),
          bot,
          replica
        )
        const expected = threadStateOf(
          own === 'absent' && thread.author === bot ? 'alone' : own,
          conversation.recordIn(rows, thread.root, otherBot(bot)) !== 'absent'
        )
        expect(answerOf(probe), `stored ${own}; ${label(probe)}`).toBe(expected)
        checkDelivery(conversation, probe)
        checkActs(conversation, probe.message, bot)
      }
    }
  }

  // ── The model ──

  type Model = { messages: number }
  type Real = {
    conversation: Conversation
    scheduler: fc.Scheduler
    replicas: Replica[]
    /** Steps the scheduler already knows. */
    offered: Set<Delivery>
    /** The release the scheduler picked last, which may have been offered long before. */
    released: Promise<Gate> | null
  }

  /** Lets the scheduler release up to `steps` held steps, one at a time. */
  async function advance(real: Real, steps: number): Promise<void> {
    await driver.quiet()
    for (let step = 0; step < steps; step += 1) {
      const held = driver.heldSteps()
      if (held.length === 0) return
      real.released = null
      for (const { delivery, gate } of held) {
        if (real.offered.has(delivery)) continue
        real.offered.add(delivery)
        void real.scheduler
          .schedule(Promise.resolve(), `${delivery.id} ${delivery.app.bot} ${gate}`)
          .then(() => {
            real.offered.delete(delivery)
            real.released = real.conversation.release(delivery)
          })
      }
      await real.scheduler.waitOne()
      await new Promise(resolve => setImmediate(resolve))
      if (!real.released) throw new Error('the scheduler released no step')
      await real.released
    }
  }

  const executed = new Map<string, number>()
  type Audience = readonly OurBot[]

  abstract class ModelCommand implements fc.AsyncCommand<Model, Real> {
    abstract readonly kind: string
    constructor(readonly steps: number) {}
    check(_model: Readonly<Model>): boolean {
      return true
    }
    protected abstract act(model: Model, real: Real): Promise<void>
    async run(model: Model, real: Real): Promise<void> {
      executed.set(this.kind, (executed.get(this.kind) ?? 0) + 1)
      await this.act(model, real)
      await advance(real, this.steps)
    }
    protected describe(): string {
      return ''
    }
    toString(): string {
      return `${this.kind}(${[this.describe(), `steps ${this.steps}`].filter(Boolean).join(', ')})`
    }
  }

  /** Somebody writes a message, and Teams delivers it to one of our bots or to both. */
  class Write extends ModelCommand {
    constructor(
      readonly kind: string,
      readonly place: number | 'new',
      readonly mentions: readonly Mentionable[],
      readonly body: string,
      readonly author: Author,
      readonly audience: Audience,
      readonly replica: number,
      steps: number
    ) {
      super(steps)
    }
    protected async act(model: Model, real: Real): Promise<void> {
      const { conversation } = real
      const thread =
        this.place === 'new'
          ? 'new'
          : conversation.threads[this.place % conversation.threads.length]!
      const message = conversation.write(thread, this.mentions, this.body, this.author)
      model.messages += 1
      executed.set(this.author, (executed.get(this.author) ?? 0) + 1)
      for (const bot of this.audience) {
        conversation.deliver(message, bot, real.replicas[this.replica]!)
      }
    }
    protected describe(): string {
      return `in ${this.place}, [${this.mentions.join(' ')}] ${JSON.stringify(
        this.body
      )} by ${this.author} to ${this.audience.join('+')} by replica ${this.replica}`
    }
  }

  class DeliverAgain extends ModelCommand {
    readonly kind = 'duplicate delivery'
    constructor(
      readonly index: number,
      readonly replica: number,
      steps: number
    ) {
      super(steps)
    }
    check(model: Readonly<Model>): boolean {
      return model.messages > 0
    }
    protected async act(_model: Model, real: Real): Promise<void> {
      const { conversation } = real
      const again = conversation.deliveries[this.index % conversation.deliveries.length]!
      conversation.deliver(again.message, again.app.bot, real.replicas[this.replica]!)
    }
    protected describe(): string {
      return `delivery ${this.index} by replica ${this.replica}`
    }
  }

  class FailGraph extends ModelCommand {
    readonly kind = 'Graph failure'
    constructor(
      readonly fault: GraphFault,
      steps: number
    ) {
      super(steps)
    }
    protected async act(): Promise<void> {
      microsoft.graphFaults.push(this.fault)
    }
    protected describe(): string {
      return String(this.fault)
    }
  }

  class RestartControlApi extends ModelCommand {
    readonly kind = 'control-api restart'
    constructor(
      readonly replica: number,
      steps: number
    ) {
      super(steps)
    }
    protected async act(_model: Model, real: Real): Promise<void> {
      // Calls the old process already took are finished by it.
      real.replicas[this.replica] = await newReplica()
    }
    protected describe(): string {
      return `replica ${this.replica}`
    }
  }

  const steps = fc.oneof(
    { weight: 4, arbitrary: fc.nat(2) },
    { weight: 1, arbitrary: fc.nat(12) },
    // Everything held ends: what follows meets a stored mention.
    { weight: 2, arbitrary: fc.constant(1000) }
  )
  const replicaIndex = fc.nat(1)
  // Most messages meet in the first thread: calls of different threads never interact.
  const inThread = fc.oneof(
    { weight: 4, arbitrary: fc.constant(0) },
    { weight: 1, arbitrary: fc.nat(5) }
  )
  const anywhere = fc.oneof(
    { weight: 6, arbitrary: inThread },
    { weight: 1, arbitrary: fc.constant('new' as const) }
  )
  const both = fc.constantFrom<Audience>(['A'], ['A'], ['A', 'B'])
  const anyAuthor = fc.oneof(
    { weight: 2, arbitrary: fc.constant<Author>('allowed') },
    { weight: 1, arbitrary: fc.constantFrom<Author>('denied', 'first', 'undecided') }
  )

  const write = (
    kind: string,
    place: fc.Arbitrary<number | 'new'>,
    mentions: ReadonlyArray<readonly Mentionable[]>,
    bodies: readonly string[],
    audience: fc.Arbitrary<Audience> = both
  ) =>
    fc
      .tuple(
        place,
        fc.constantFrom(...mentions),
        fc.constantFrom(...bodies),
        anyAuthor,
        audience,
        replicaIndex,
        steps
      )
      .map(args => new Write(kind, ...args))

  const TEXT = 'please check the totals'
  /** Every kind of command, and how the generator makes it. */
  const commandKinds: Record<string, fc.Arbitrary<ModelCommand>> = {
    'own mention': write('own mention', anywhere, [['A'], ['A', 'P']], [TEXT, TEXT, BARE]),
    'own mention with another bot': write(
      'own mention with another bot',
      anywhere,
      [
        ['A', 'C'],
        ['C', 'A'],
        ['A', 'B'],
      ],
      [TEXT]
    ),
    reply: write('reply', inThread, [[], [], ['P']], [TEXT, TEXT, TEXT, VERIFY, APPROVE]),
    'reply naming another bot': write('reply naming another bot', inThread, [['C']], [TEXT]),
    'own mention with a command': write(
      'own mention with a command',
      anywhere,
      [['A'], ['A'], ['A', 'C']],
      COMMANDS
    ),
    "our second bot's mention": write(
      "our second bot's mention",
      anywhere,
      [['B']],
      [TEXT],
      fc.constant<Audience>(['A', 'B'])
    ),
    'duplicate delivery': fc
      .tuple(fc.nat(30), replicaIndex, steps)
      .map(args => new DeliverAgain(...args)),
    'Graph failure': fc
      .tuple(
        fc.constantFrom<GraphFault>(500, 429, 401, 403, 'network_error', 'unreadable_body'),
        steps
      )
      .map(args => new FailGraph(...args)),
    'control-api restart': fc
      .tuple(replicaIndex, steps)
      .map(args => new RestartControlApi(...args)),
  }

  /** Generated more often: a thread is followed, or not, through these three. */
  const conversationKinds = [
    'own mention',
    'own mention',
    'own mention',
    'reply',
    'reply',
    'reply',
    'reply naming another bot',
  ].map(kind => commandKinds[kind]!)

  it('keeps every rule at rest, whatever the messages and the order of the steps', async () => {
    const numRuns = 240
    applied.clear()
    executed.clear()
    let runs = 0
    const authors = fc.constantFrom<OurBot | null>(null, null, 'A', 'A', 'B')
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(authors, { minLength: 1, maxLength: 2 }),
        fc.commands([...Object.values(commandKinds), ...conversationKinds], {
          maxCommands: 10,
          size: 'max',
        }),
        async (scheduler, threadAuthors, commands) => {
          runs += 1
          microsoft.graphFaults.length = 0
          const conversation = await newConversation()
          const real: Real = {
            conversation,
            scheduler,
            replicas: [await newReplica(), await newReplica()],
            offered: new Set(),
            released: null,
          }
          for (const author of threadAuthors) conversation.thread(author)
          await conversation.snapshot()
          try {
            await fc.asyncModelRun(() => ({ model: { messages: 0 }, real }), commands)
            await advance(real, Infinity)
            microsoft.graphFaults.length = 0
            await checkAtRest(conversation)
            await checkAfterwards(conversation, real.replicas[0]!)
          } finally {
            // A failed run leaves nothing held for the next one, or for shrinking.
            for (;;) {
              const held = driver.heldSteps()
              if (held.length === 0) break
              await driver.release(held[0]!.delivery)
            }
          }
        }
      ),
      fcParameters(numRuns)
    )
    console.info(`commands executed ${JSON.stringify(Object.fromEntries(executed))}`)
    console.info(`rules applied ${JSON.stringify(Object.fromEntries(applied))}`)
    expect(runs).toBe(numRuns)
    for (const kind of [...Object.keys(commandKinds), ...AUTHORS]) {
      expect(executed.get(kind) ?? 0, `commands executed: ${kind}`).toBeGreaterThan(0)
    }
    for (const rule of [
      'shared stays shared',
      'no route call',
      'failure',
      'names another bot',
      'answered twice',
      'mention: message',
      'mention: enrollment',
      'mention: null',
      'asked for the text',
      'unnamed approval command',
      'reply followed',
      'reply ignored',
      'one outcome',
      'calls overlap',
      'answered shared',
      'followed after a mention',
      'followed under our post',
      'Graph read',
      'delivered again after a failure',
      ...AUTHORS.map(author => `access checked: ${author}`),
      'the bot takes part',
      'no access check with a row',
    ]) {
      expect(applied.get(rule) ?? 0, `rule applied: ${rule}`).toBeGreaterThan(0)
    }
  }, 300_000)

  // ── One case per ordering ──

  const PLAIN = 'thanks, go on'

  async function scenario(author: OurBot | null) {
    // A token is needed once per replica; only the Graph read itself is ordered here.
    driver.open.add('TOKEN')
    microsoft.graphFaults.length = 0
    const conversation = await newConversation()
    const thread = conversation.thread(author)
    await conversation.snapshot()
    const replica = await newReplica()
    return {
      conversation,
      thread,
      replica,
      mention: (by?: Author) => conversation.write(thread, ['A'], TEXT, by),
      mentionOfB: (by?: Author) => conversation.write(thread, ['B'], TEXT, by),
      mentionWithAnotherBot: () => conversation.write(thread, ['A', 'C'], TEXT),
      reply: () => conversation.write(thread, [], PLAIN),
      naming: (by?: Author) => conversation.write(thread, ['C'], TEXT, by),
      start: (message: ChannelMessage) => conversation.deliver(message, 'A', replica),
      alone: (message: ChannelMessage) => conversation.alone(message, 'A', replica),
      record: () => conversation.record(thread, 'A'),
      acts: (message: ChannelMessage) => conversation.acts(message, 'A'),
    }
  }

  const HANDED = [{ act: 'message', named: false }]
  const HANDED_AS_NAMED = [{ act: 'message', named: true }]

  it.each(['first', 'second'] as const)(
    'one event delivered twice at once: the %s delivery to resume hands it over, the other does nothing',
    async order => {
      const s = await scenario(null)
      const message = s.mention()
      const pair = [s.start(message), s.start(message)] as const
      const [winner, loser] = order === 'first' ? pair : [pair[1], pair[0]]
      await s.conversation.until(pair[0], 'ANSWER')
      await s.conversation.until(pair[1], 'ANSWER')
      expect(s.acts(message)).toEqual([])
      await s.conversation.finish(winner)
      expect(s.acts(message)).toEqual(HANDED_AS_NAMED)
      await s.conversation.finish(loser)
      expect(s.acts(message)).toEqual(HANDED_AS_NAMED)
      expect([winner.status, loser.status]).toEqual([200, 200])
      expect([answerOf(winner), answerOf(loser)]).toEqual(['sole', 'sole'])
      expect(await s.record()).toBe('alone')
      await checkAtRest(s.conversation)
    }
  )

  it('two messages that hold only the mention in a row: the text is asked for once', async () => {
    const s = await scenario(null)
    for (let sent = 1; sent <= 2; sent += 1) {
      const bare = await s.alone(s.conversation.write(s.thread, ['A'], BARE))
      expect(bare.status).toBe(200)
      expect(s.acts(bare.message)).toEqual([])
      await checkAtRest(s.conversation)
    }
  })

  it('the reader stops waiting while the route still runs: a mention is served, and the row is stored later', async () => {
    const s = await scenario(null)
    const impatient = await newReader(200)
    const message = s.mention()
    const delivery = s.conversation.deliver(message, 'A', s.replica, impatient)
    await s.conversation.until(delivery, 'INSERT')
    await vi.waitFor(() => expect(delivery.status).toBe(200), { timeout: 3000 })
    await microsoft.sendsSettled()
    expect(s.acts(message)).toEqual(HANDED_AS_NAMED)
    expect(await s.record()).toBe('absent')
    await s.conversation.finish(delivery)
    expect(await s.record()).toBe('alone')
    const later = await s.alone(s.reply())
    expect(answerOf(later)).toBe('sole')
    expect(s.acts(later.message)).toEqual(HANDED)
  })

  it('the reader stops waiting while the route still runs: a message that names another bot fails, and the thread is shared later', async () => {
    const s = await scenario(null)
    await s.alone(s.mention())
    const impatient = await newReader(200)
    const message = s.naming()
    const delivery = s.conversation.deliver(message, 'A', s.replica, impatient)
    await s.conversation.until(delivery, 'UPDATE')
    await vi.waitFor(() => expect(delivery.status).toBe(502), { timeout: 3000 })
    expect(await s.record()).toBe('alone')
    await s.conversation.finish(delivery)
    expect(await s.record()).toBe('shared')
    const later = await s.alone(s.reply())
    expect(answerOf(later)).toBe('shared')
    expect(s.acts(message)).toEqual([])
    expect(s.acts(later.message)).toEqual([])
  })

  it('another bot is named and its state is read before the mention is stored: it does not count', async () => {
    const s = await scenario(null)
    const mention = s.start(s.mention())
    const naming = s.start(s.naming())
    await s.conversation.until(mention, 'INSERT')
    await s.conversation.through(naming, 'SELECT')
    await s.conversation.finish(mention)
    await s.conversation.finish(naming)
    expect([answerOf(mention), answerOf(naming)]).toEqual(['sole', 'none'])
    expect(s.acts(mention.message)).toEqual(HANDED_AS_NAMED)
    expect(s.acts(naming.message)).toEqual([])
    expect(await s.record()).toBe('alone')
    const later = await s.alone(s.reply())
    expect(s.acts(later.message)).toEqual(HANDED)
    await checkAtRest(s.conversation)
  })

  it('the mention is stored before the state read of a message that names another bot: the thread is shared', async () => {
    const s = await scenario(null)
    const naming = s.start(s.naming())
    await s.conversation.until(naming, 'SELECT')
    const mention = s.start(s.mention())
    await s.conversation.through(mention, 'INSERT')
    await s.conversation.finish(naming)
    await s.conversation.finish(mention)
    expect(answerOf(naming)).toBe('shared')
    expect(s.acts(naming.message)).toEqual([])
    expect(s.acts(mention.message)).toEqual(HANDED_AS_NAMED)
    expect(await s.record()).toBe('shared')
    const later = await s.alone(s.reply())
    expect(answerOf(later)).toBe('shared')
    expect(s.acts(later.message)).toEqual([])
    await checkAtRest(s.conversation)
  })

  it('a reply under our post is stored before the state read of a message that names another bot: the thread is shared', async () => {
    const s = await scenario('A')
    const naming = s.start(s.naming())
    await s.conversation.until(naming, 'SELECT')
    const reply = s.start(s.reply())
    await s.conversation.through(reply, 'INSERT')
    await s.conversation.finish(naming)
    await s.conversation.finish(reply)
    expect(answerOf(naming)).toBe('shared')
    expect(naming.routeCalls[0]!.graphReads).toBe(0)
    expect(s.acts(naming.message)).toEqual([])
    expect(await s.record()).toBe('shared')
    const later = await s.alone(s.reply())
    expect(s.acts(later.message)).toEqual([])
    await checkAtRest(s.conversation)
  })

  it('a mention with another bot is stored while a reply reads who started the thread: the reply finds it shared', async () => {
    const s = await scenario('A')
    const reply = s.start(s.reply())
    await s.conversation.until(reply, 'GRAPH')
    const mention = s.start(s.mentionWithAnotherBot())
    await s.conversation.through(mention, 'INSERT')
    // The mention's next step waits: the reply must not see an unshared row meanwhile.
    await s.conversation.finish(reply)
    expect(reply.routeCalls[0]!.statements).toEqual(['SELECT', 'INSERT', 'SELECT'])
    expect(answerOf(reply)).toBe('shared')
    expect(s.acts(reply.message)).toEqual([])
    await s.conversation.finish(mention)
    expect(s.acts(mention.message)).toEqual(HANDED_AS_NAMED)
    expect(await s.record()).toBe('shared')
    await checkAtRest(s.conversation)
  })

  it('a reply under our post is stored before the insert of a mention with another bot: the insert shares it', async () => {
    const s = await scenario('A')
    const mention = s.start(s.mentionWithAnotherBot())
    await s.conversation.until(mention, 'INSERT')
    const reply = await s.alone(s.reply())
    expect(answerOf(reply)).toBe('sole')
    expect(s.acts(reply.message)).toEqual(HANDED)
    await s.conversation.finish(mention)
    expect(answerOf(mention)).toBe('shared')
    expect(await s.record()).toBe('shared')
    await checkAtRest(s.conversation)
  })

  it.each([
    ['the plain reply is stored first', 'plain'],
    ['the reply that names another bot is stored first', 'naming'],
  ] as const)(
    'two replies under our post both read who started the thread, and %s: the thread is shared',
    async (_name, first) => {
      const s = await scenario('A')
      const plain = s.start(s.reply())
      const naming = s.start(s.naming())
      await s.conversation.until(plain, 'GRAPH')
      await s.conversation.until(naming, 'GRAPH')
      const [one, two] = first === 'plain' ? [plain, naming] : [naming, plain]
      await s.conversation.through(one, 'INSERT')
      await s.conversation.through(two, 'INSERT')
      await s.conversation.finish(one)
      await s.conversation.finish(two)
      const reads = [plain, naming].map(item => item.routeCalls[0]!.graphReads)
      expect(reads).toEqual([1, 1])
      expect([answerOf(plain), answerOf(naming)]).toEqual(['shared', 'shared'])
      expect(s.acts(plain.message)).toEqual([])
      expect(s.acts(naming.message)).toEqual([])
      expect(await s.record()).toBe('shared')
      await checkAtRest(s.conversation)
    }
  )

  it('of two replies under our post, the plain one is stored alone before the other reads the state: that one shares it', async () => {
    const s = await scenario('A')
    const naming = s.start(s.naming())
    await s.conversation.until(naming, 'SELECT')
    const plain = await s.alone(s.reply())
    expect(answerOf(plain)).toBe('sole')
    expect(s.acts(plain.message)).toEqual(HANDED)
    await s.conversation.finish(naming)
    expect(naming.routeCalls[0]!.statements).toEqual(['SELECT', 'UPDATE'])
    expect(answerOf(naming)).toBe('shared')
    expect(await s.record()).toBe('shared')
    await checkAtRest(s.conversation)
  })

  /**
   * Runs a set of messages once per possible order of their steps. Each run replays a
   * prefix of choices and takes the first held step after it; the choices not taken are
   * the next prefixes.
   */
  async function everyOrder(
    author: OurBot | null,
    messages: (s: Awaited<ReturnType<typeof scenario>>) => ChannelMessage[],
    check: (
      s: Awaited<ReturnType<typeof scenario>>,
      started: Delivery[],
      order: string[]
    ) => Promise<void>
  ): Promise<number> {
    const prefixes: number[][] = [[]]
    let orders = 0
    while (prefixes.length > 0) {
      const prefix = prefixes.pop()!
      const s = await scenario(author)
      driver.open.add('ANSWER')
      const started = messages(s).map(s.start)
      await driver.quiet()
      const taken: number[] = []
      const order: string[] = []
      for (;;) {
        const held = driver.heldSteps()
        if (held.length === 0) break
        const choice = prefix[taken.length] ?? 0
        if (taken.length >= prefix.length) {
          for (let other = 1; other < held.length; other += 1) prefixes.push([...taken, other])
        }
        taken.push(choice)
        const { delivery, gate } = held[choice]!
        order.push(`${started.indexOf(delivery)} ${gate}`)
        await s.conversation.release(delivery)
      }
      driver.open.delete('ANSWER')
      orders += 1
      await checkAtRest(s.conversation)
      await check(s, started, order)
    }
    return orders
  }

  it('a mention and a message that names another bot, in every order: shared exactly when the mention was stored before the other read', async () => {
    const seen = new Set<string>()
    const orders = await everyOrder(
      null,
      s => [s.mention(), s.naming()],
      async (s, _started, order) => {
        const storedFirst = order.indexOf('0 INSERT') < order.indexOf('1 SELECT')
        const record = await s.record()
        expect(record, order.join(', ')).toBe(storedFirst ? 'shared' : 'alone')
        seen.add(record)
      }
    )
    expect(orders).toBeGreaterThan(5)
    expect([...seen].sort()).toEqual(['alone', 'shared'])
  }, 120_000)

  it('a reply under our post and a mention with another bot, in every order: the thread ends shared', async () => {
    const orders = await everyOrder(
      'A',
      s => [s.reply(), s.mentionWithAnotherBot()],
      async (s, started, order) => {
        expect(await s.record(), order.join(', ')).toBe('shared')
        expect(started[0]!.routeCalls[0]!.graphReads).toBeLessThanOrEqual(1)
      }
    )
    expect(orders).toBeGreaterThan(5)
  }, 120_000)

  it('two replies under our post, one naming another bot, in every order: at most two Graph reads, and the thread ends shared', async () => {
    const readCounts = new Set<number>()
    const orders = await everyOrder(
      'A',
      s => [s.reply(), s.naming()],
      async (s, started, order) => {
        expect(await s.record(), order.join(', ')).toBe('shared')
        readCounts.add(
          started.reduce((sum, delivery) => sum + delivery.routeCalls[0]!.graphReads, 0)
        )
      }
    )
    expect(orders).toBeGreaterThan(20)
    expect([...readCounts].sort()).toEqual([1, 2])
  }, 120_000)

  it('a mention without access and one with access, in every order: the thread is followed, and the refused one stores nothing', async () => {
    const seen = new Set<string>()
    const orders = await everyOrder(
      null,
      s => [s.mention('denied'), s.mention()],
      async (s, [refused, served], order) => {
        const storedFirst = order.indexOf('1 INSERT') < order.indexOf('0 SELECT')
        expect(await s.record(), order.join(', ')).toBe('alone')
        expect(answerOf(served!), order.join(', ')).toBe('sole')
        expect(answerOf(refused!), order.join(', ')).toBe(storedFirst ? 'sole' : 'none')
        seen.add(answerOf(refused!)!)
      }
    )
    expect(orders).toBeGreaterThan(10)
    expect([...seen].sort()).toEqual(['none', 'sole'])
  }, 120_000)

  it.each(['refused', 'served'] as const)(
    'a mention without access and one with access are checked at once, and the %s one ends first: the thread is followed',
    async order => {
      const s = await scenario(null)
      const refused = s.start(s.mention('denied'))
      const served = s.start(s.mention())
      await s.conversation.until(refused, 'ACCESS')
      await s.conversation.until(served, 'ACCESS')
      const [one, two] = order === 'refused' ? [refused, served] : [served, refused]
      await s.conversation.finish(one)
      expect(await s.record()).toBe(order === 'refused' ? 'absent' : 'alone')
      await s.conversation.finish(two)
      expect([answerOf(refused), answerOf(served)]).toEqual(['none', 'sole'])
      expect(await s.record()).toBe('alone')
      // Whether the person may talk to the bot is decided after the hand-off.
      expect(s.acts(refused.message)).toEqual(HANDED_AS_NAMED)
      const later = await s.alone(s.reply())
      expect(s.acts(later.message)).toEqual(HANDED)
      await checkAtRest(s.conversation)
    }
  )

  it.each(['denied', 'undecided'] as const)(
    'a mention by a person whose access is %s does not start the follow-up, and a later one by a new person with access does',
    async author => {
      const s = await scenario(null)
      const mention = await s.alone(s.mention(author))
      expect(mention.routeCalls[0]!.accessChecks).toBe(1)
      expect(mention.routeCalls[0]!.status).toBe(author === 'denied' ? 200 : 502)
      expect(mention.status).toBe(200)
      expect(s.acts(mention.message)).toEqual(HANDED_AS_NAMED)
      expect(await s.record()).toBe('absent')
      const ignored = await s.alone(s.reply())
      expect(answerOf(ignored)).toBe('none')
      expect(s.acts(ignored.message)).toEqual([])
      if (author === 'undecided') {
        // The failed lookup paused the lookups: a new person is undecided until it ends.
        const paused = await s.alone(s.mention('first'))
        expect(paused.routeCalls[0]!.answer?.error).toBe('teams_sender_access_failed')
        expect(s.acts(paused.message)).toEqual(HANDED_AS_NAMED)
        expect(await s.record()).toBe('absent')
        await s.conversation.endLookupPause('A')
      }
      expect(answerOf(await s.alone(s.mention('first')))).toBe('sole')
      const followed = await s.alone(s.reply())
      expect(s.acts(followed.message)).toEqual(HANDED)
      applied.clear()
      await checkAtRest(s.conversation)
      // Too rare in the generated runs to be required there.
      expect(applied.get('access undecided by the pause') ?? 0).toBe(author === 'undecided' ? 1 : 0)
    }
  )

  it('accepted gap: another bot is named while the access of a mention is checked: it does not count until it is named again', async () => {
    const s = await scenario(null)
    const mention = s.start(s.mention())
    await s.conversation.until(mention, 'ACCESS')
    const naming = await s.alone(s.naming())
    expect(answerOf(naming)).toBe('none')
    expect(s.acts(naming.message)).toEqual([])
    await s.conversation.finish(mention)
    expect(answerOf(mention)).toBe('sole')
    expect(await s.record()).toBe('alone')
    const later = await s.alone(s.reply())
    expect(s.acts(later.message)).toEqual(HANDED)
    expect(answerOf(await s.alone(s.naming()))).toBe('shared')
    await checkAtRest(s.conversation)
  })

  it.each(['denied', 'undecided'] as const)(
    'our bot A is mentioned by a person whose access is %s, then our bot B by one with access: only B follows',
    async author => {
      const s = await scenario(null)
      const toBoth = async (message: ChannelMessage) => ({
        a: await s.conversation.alone(message, 'A', s.replica),
        b: await s.conversation.alone(message, 'B', s.replica),
      })
      const first = await s.alone(s.mention(author))
      expect(first.routeCalls[0]!.accessChecks).toBe(1)
      const second = await toBoth(s.mentionOfB())
      expect([answerOf(second.a), answerOf(second.b)]).toEqual(['none', 'sole'])
      const reply = s.reply()
      await toBoth(reply)
      expect(s.conversation.acts(reply, 'A')).toEqual([])
      expect(s.conversation.acts(reply, 'B')).toEqual(HANDED)
      expect(await s.record()).toBe('absent')
      expect(await s.conversation.record(s.thread, 'B')).toBe('alone')
      await checkAtRest(s.conversation)
    }
  )

  it('our bot B follows a thread and a person without access mentions our bot A there: B stops, and A does not start', async () => {
    const s = await scenario(null)
    await s.conversation.alone(s.mentionOfB(), 'B', s.replica)
    const message = s.mention('denied')
    const toA = await s.alone(message)
    const toB = await s.conversation.alone(message, 'B', s.replica)
    expect([answerOf(toA), answerOf(toB)]).toEqual(['none', 'shared'])
    expect(toA.routeCalls[0]!.accessChecks).toBe(1)
    expect(await s.record()).toBe('absent')
    expect(await s.conversation.record(s.thread, 'B')).toBe('shared')
    const reply = s.reply()
    await s.conversation.alone(reply, 'B', s.replica)
    expect(s.conversation.acts(reply, 'B')).toEqual([])
    await checkAtRest(s.conversation)
  })

  it.each(AUTHORS)(
    'another bot named by a person whose access is %s stops the follow-up, without an access check',
    async author => {
      const s = await scenario(null)
      expect(answerOf(await s.alone(s.mention()))).toBe('sole')
      const naming = await s.alone(s.naming(author))
      expect(answerOf(naming)).toBe('shared')
      expect(naming.routeCalls[0]!.accessChecks).toBe(0)
      expect(await s.record()).toBe('shared')
      const later = await s.alone(s.reply())
      expect(s.acts(later.message)).toEqual([])
      await checkAtRest(s.conversation)
    }
  )

  it('several replies at once in a thread a person started each read who started it, and the next one does not', async () => {
    const s = await scenario(null)
    const replies = [s.start(s.reply()), s.start(s.reply()), s.start(s.reply())]
    for (const reply of replies) await s.conversation.until(reply, 'GRAPH')
    for (const reply of replies) await s.conversation.finish(reply)
    expect(replies.map(reply => reply.routeCalls[0]!.graphReads)).toEqual([1, 1, 1])
    expect(replies.map(answerOf)).toEqual(['none', 'none', 'none'])
    const later = await s.alone(s.reply())
    expect(later.routeCalls[0]!.graphReads).toBe(0)
    expect(answerOf(later)).toBe('none')
    expect(await s.record()).toBe('absent')
    await checkAtRest(s.conversation)
  })

  it('accepted gap: a reply processed before the mention is stored is ignored', async () => {
    const s = await scenario(null)
    const mention = s.start(s.mention())
    await s.conversation.until(mention, 'INSERT')
    const reply = await s.alone(s.reply())
    expect(answerOf(reply)).toBe('none')
    expect(s.acts(reply.message)).toEqual([])
    await s.conversation.finish(mention)
    expect(s.acts(mention.message)).toEqual(HANDED_AS_NAMED)
    const later = await s.alone(s.reply())
    expect(s.acts(later.message)).toEqual(HANDED)
    await checkAtRest(s.conversation)
  })

  it('the row is stored and the state read after it fails: the reply fails, and a later one is followed', async () => {
    const s = await scenario('A')
    const reply = s.start(s.reply())
    await s.conversation.through(reply, 'INSERT')
    await s.conversation.through(reply, 'SELECT', 'fail')
    await s.conversation.finish(reply)
    expect(reply.routeCalls[0]!.statements).toEqual(['SELECT', 'INSERT'])
    expect(reply.status).toBe(502)
    expect(s.acts(reply.message)).toEqual([])
    expect(await s.record()).toBe('alone')
    const later = await s.alone(s.reply())
    expect(answerOf(later)).toBe('sole')
    expect(later.routeCalls[0]!.graphReads).toBe(0)
    expect(s.acts(later.message)).toEqual(HANDED)
    const again = await s.alone(reply.message)
    expect(again.status).toBe(200)
    expect(s.acts(reply.message)).toEqual(HANDED)
  })

  it('two replicas share the row, and each reads once who started a thread of a person', async () => {
    const s = await scenario(null)
    const second = await newReplica()
    const on = (replica: Replica) => s.conversation.alone(s.reply(), 'A', replica)
    const replies = [await on(s.replica), await on(second), await on(s.replica), await on(second)]
    expect(replies.map(reply => reply.routeCalls[0]!.graphReads)).toEqual([1, 1, 0, 0])
    expect(replies.map(answerOf)).toEqual(['none', 'none', 'none', 'none'])
    await s.alone(s.mention())
    const followed = await on(second)
    expect(answerOf(followed)).toBe('sole')
    expect(s.acts(followed.message)).toEqual(HANDED)
    await checkAtRest(s.conversation)
  })

  it('a control-api restart forgets who started a thread, and keeps the row', async () => {
    const s = await scenario(null)
    expect((await s.alone(s.reply())).routeCalls[0]!.graphReads).toBe(1)
    expect((await s.alone(s.reply())).routeCalls[0]!.graphReads).toBe(0)
    const restarted = await newReplica()
    const afterRestart = await s.conversation.alone(s.reply(), 'A', restarted)
    expect(afterRestart.routeCalls[0]!.graphReads).toBe(1)
    await s.conversation.alone(s.mention(), 'A', restarted)
    const another = await newReplica()
    const followed = await s.conversation.alone(s.reply(), 'A', another)
    expect(answerOf(followed)).toBe('sole')
    expect(followed.routeCalls[0]!.graphReads).toBe(0)
    expect(s.acts(followed.message)).toEqual(HANDED)
    await checkAtRest(s.conversation)
  })

  it('a reader restart forgets the events it saw: the same event is handed over again', async () => {
    const s = await scenario(null)
    const message = s.mention()
    await s.alone(message)
    await s.alone(message)
    expect(s.acts(message)).toEqual(HANDED_AS_NAMED)
    const restarted = await newReader()
    await s.conversation.alone(message, 'A', s.replica, restarted)
    expect(s.acts(message)).toEqual([...HANDED_AS_NAMED, ...HANDED_AS_NAMED])
    expect(await s.record()).toBe('alone')
  })

  it('accepted gap: when the share mark fails and the message is not delivered again, the thread is still followed until another bot is named again', async () => {
    const s = await scenario(null)
    await s.alone(s.mention())
    const naming = s.start(s.naming())
    await s.conversation.through(naming, 'UPDATE', 'fail')
    await s.conversation.finish(naming)
    expect(naming.status).toBe(502)
    expect(s.acts(naming.message)).toEqual([])
    expect(await s.record()).toBe('alone')
    const later = await s.alone(s.reply())
    expect(answerOf(later)).toBe('sole')
    expect(s.acts(later.message)).toEqual(HANDED)
    expect(answerOf(await s.alone(s.naming()))).toBe('shared')
    const last = await s.alone(s.reply())
    expect(answerOf(last)).toBe('shared')
    expect(s.acts(last.message)).toEqual([])
  })

  it('accepted gap: under our post, a reply that names another bot fails to read who started the thread, and the next reply is followed until another bot is named again', async () => {
    const s = await scenario('A')
    microsoft.graphFaults.push(500)
    const naming = await s.alone(s.naming())
    expect(naming.routeCalls[0]!.graphReads).toBe(1)
    expect(naming.status).toBe(502)
    expect(await s.record()).toBe('absent')
    const later = await s.alone(s.reply())
    expect(answerOf(later)).toBe('sole')
    expect(s.acts(later.message)).toEqual(HANDED)
    expect(answerOf(await s.alone(s.naming()))).toBe('shared')
    const last = await s.alone(s.reply())
    expect(s.acts(last.message)).toEqual([])
    expect(await s.record()).toBe('shared')
    await checkAtRest(s.conversation)
  })

  // ── The reader's own request, and the identity it hands off for the same activity ──

  it.each(['allowed', 'first'] as const)(
    'the question the reader asks starts the follow-up, and the identity it hands off is the same user (%s)',
    async author => {
      const { planTeamsActivity } =
        await import('../../workflow-approval-request-reader/src/teamsAddressing.js')
      const { recordTeamsThreadParticipation } =
        await import('../../workflow-approval-request-reader/src/controlApiClient.js')
      const { normalizeTeamsMessage } =
        await import('../../workflow-approval-request-reader/src/decisionHandler.js')
      const { handoffTeamsMessageToChannelReader } =
        await import('../../workflow-approval-request-reader/src/channelReaderClient.js')
      const conversation = await newConversation()
      const app = conversation.apps.A
      const message = conversation.write(conversation.thread(null), ['A'], TEXT, author)
      const activity = activityFor(message, app, conversation.apps, conversation.people)
      const person = conversation.people[author]
      const controlApi = await startControlApi(gateway)
      letCallsRun()
      try {
        const cfg = readerConfig({
          controlApiBaseUrl: controlApi.baseUrl,
          channelReaderUrlTemplate: channelReader.urlTemplate,
          controlApiTimeoutMs: 20_000,
        })
        const plan = planTeamsActivity(activity)
        if (plan.kind !== 'message' || !plan.thread) throw new Error(`no question: ${plan.kind}`)
        const answer = await recordTeamsThreadParticipation(cfg, {
          targetId: app.targetId,
          ...plan.thread,
          waitMs: 20_000,
        })
        expect(answer).toEqual({ ok: true, threadState: 'sole' })
        expect(await conversation.snapshot()).toEqual([
          { ref: app.ref, root: message.rootId, shared: false },
        ])

        const handed = await handoffTeamsMessageToChannelReader(
          cfg,
          {
            targetId: app.targetId,
            hostRef: app.host,
            communicationChannelRef: app.ref,
            providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
          },
          normalizeTeamsMessage(activity)!,
          true
        )
        expect(handed).toEqual({ ok: true })
        const handoffs = channelReader.handoffs.filter(
          item => item.body.providerMessageId === message.id
        )
        expect(handoffs).toHaveLength(1)
        const { body } = handoffs[0]!
        // channel-reader and mcp-host copy these fields of the hand-off as they are.
        const providerIdentity = {
          medium: 'teams',
          providerUserId: body.providerUserId,
          providerDirectoryUserId: body.providerDirectoryUserId,
          providerWorkspaceId: body.providerWorkspaceId,
          providerChannelId: body.providerChannelId,
          providerChannelType: body.providerChannelType,
          serviceUrl: body.serviceUrl,
          providerTarget: body.providerTarget,
        }
        const { token } = issueMcpHostControlJwt('sandbox-recipes', 'teams-thread', [app.host], {
          scopes: ['workflow:approval:resolve'],
        })
        const resolved = await microsoft.realFetch(
          `${controlApi.baseUrl}/api/v1/workflow-approval-mediums/resolve`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ providerIdentity }),
          }
        )
        expect([resolved.status, await resolved.json()]).toEqual([200, { userId: person.userId }])
        // The question linked a new person, so the hand-off needs no lookup of its own.
        expect(microsoft.memberReads.filter(id => id === person.directoryUserId)).toHaveLength(
          author === 'first' ? 1 : 0
        )
      } finally {
        holdRouteCalls()
        await controlApi.close()
      }
    }
  )
})
