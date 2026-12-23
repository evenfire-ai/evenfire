/**
 * Model-based test of the Teams conversation read. Two bots of one process read four
 * conversations with the real TeamsAdapter and the real `readTeamsContext`. HTTP and the
 * sender check are replaced, and time is a fake clock.
 *
 * fast-check drives the events: a question, a reconnection with the same or with other
 * credentials, a disconnection, a change of what Microsoft answers, and time. Its
 * scheduler decides which open request is answered next, so every await of a read can
 * meet every other event. Some properties are checked at each request and at the end of
 * each read; the rest once no read is open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { TeamsAdapter } from '../channels/teams'
import { type TeamsContextReadResult, readTeamsContext } from '../teamsContextRead'
import type { TeamsContextSenders, TeamsReadTarget } from '../teamsContextTypes'
import {
  type GraphJson,
  TEAMS_GRAPH,
  graphApp,
  graphError,
  graphMessage,
  graphPage,
  graphUser,
} from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const MAX_MESSAGES = 60
const READ_LIMIT_MS = 30_000
/** Timers run in whole milliseconds. */
const TIMER_SLACK_MS = 5

const LINKED = TEAMS_GRAPH.personId
const COLLEAGUE = TEAMS_GRAPH.senderId
const GUEST = TEAMS_GRAPH.guestId
const BOT_APPS = [TEAMS_GRAPH.appId, TEAMS_GRAPH.otherAppId] as const
type BotIndex = 0 | 1

/** Who writes the messages of a conversation, in turns, from the oldest. */
const AUTHORS = [
  { id: LINKED, from: graphUser(LINKED, 'Ana') },
  { id: COLLEAGUE, from: graphUser(COLLEAGUE, 'Fixture Colleague') },
  { id: GUEST, from: graphUser(GUEST, 'Fixture Guest') },
  { id: BOT_APPS[0], from: graphApp(BOT_APPS[0], 'Fixture Bot') },
  { id: BOT_APPS[1], from: graphApp(BOT_APPS[1], 'Fixture Other Bot') },
] as const

interface Entry {
  id: string
  authorId: string
  text: string
  json: GraphJson
}

interface Conversation {
  key: string
  target: TeamsReadTarget
  root: Entry | null
  newestFirst: Entry[]
  /** The most requests one read makes for its messages. */
  maxRequests: number
}

let worlds = 0

function conversation(kind: 'short chat' | 'long chat' | 'channel' | 'thread'): Conversation {
  worlds += 1
  const size = kind === 'long chat' ? 170 : 7
  const entry = (index: number): Entry => {
    const { id: authorId, from } = AUTHORS[index % AUTHORS.length]!
    const id = String(1_700_000_000_000 + index)
    const text = `conversation ${worlds} message ${index} by ${authorId};`
    return { id, authorId, text, json: graphMessage(id, from, `<p>${text}</p>`) }
  }
  const newestFirst = Array.from({ length: size }, (_, index) => entry(size - index))
  const isThread = kind === 'thread'
  const inTeam = isThread || kind === 'channel'
  const key = `19:model-${worlds}@thread.${inTeam ? 'tacv2' : 'v2'}`
  const root = isThread ? entry(0) : null
  const team = { teamGroupId: TEAMS_GRAPH.teamGroupId, channelId: key }
  return {
    key,
    target: root
      ? { scope: 'thread', ...team, rootId: root.id }
      : inTeam
        ? { scope: 'channel', ...team }
        : { scope: 'chat', chatId: key },
    root,
    newestFirst,
    // 60 messages other than the question are in the second page of 50.
    maxRequests: kind === 'long chat' ? 2 : isThread ? 2 : 1,
  }
}

interface Token {
  bot: BotIndex
  generation: number
}

interface Read {
  bot: BotIndex
  conversation: Conversation
  unmentioned: boolean
  generation: number
  startMs: number
  endMs: number | null
  result: TeamsContextReadResult | null
}

type Mode = 'good' | 403 | 429 | 503

/** Everything outside the code under test, and what it saw. */
class World {
  readonly conversations = [
    conversation('short chat'),
    conversation('long chat'),
    conversation('channel'),
    conversation('thread'),
  ]
  readonly bots = BOT_APPS.map(() => ({
    adapter: new TeamsAdapter(),
    generation: 0,
    connected: false,
  }))
  readonly reads: Read[] = []
  graphMode: Mode = 'good'
  memberMode: Mode = 'good'
  private readonly tokens = new Map<string, Token>()
  private readonly graphStarts = new Map<string, number[]>()
  private readonly memberStarts = new Map<string, number[]>()
  /** `bot generation conversation` where Microsoft said that COLLEAGUE is a member. */
  private readonly confirmed = new Set<string>()

  constructor(private readonly scheduler: fc.Scheduler) {}

  async connect(bot: BotIndex, password: string): Promise<void> {
    const state = this.bots[bot]!
    state.generation += 1
    state.connected = true
    await state.adapter.connect({
      teamsAppId: BOT_APPS[bot],
      teamsAppPassword: password,
      teamsTenantId: TEAMS_GRAPH.tenantId,
    })
  }

  async disconnect(bot: BotIndex): Promise<void> {
    const state = this.bots[bot]!
    state.generation += 1
    state.connected = false
    await state.adapter.disconnect()
  }

  ask(bot: BotIndex, index: number, unmentioned = false): Read {
    const { adapter, generation } = this.bots[bot]!
    const asked = this.conversations[index]!
    const read: Read = {
      bot,
      conversation: asked,
      unmentioned,
      generation,
      startMs: performance.now(),
      endMs: null,
      result: null,
    }
    this.reads.push(read)
    const reader = adapter.beginConversationRead({
      conversationKey: asked.key,
      serviceUrl: SERVICE_URL,
    })
    void readTeamsContext(
      {
        target: asked.target,
        messageId: asked.newestFirst[0]!.id,
        maxMessages: MAX_MESSAGES,
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-cc',
        },
        providerWorkspaceId: TEAMS_GRAPH.tenantId,
        unmentioned,
        quotes: [],
        senderDirectoryId: null,
      },
      reader,
      this.contextSenders(bot)
    ).then(result => {
      read.endMs = performance.now()
      read.result = result
      this.checkEnd(read, result)
    })
    return read
  }

  /** Waits until the scheduler releases the answer, or the request is given up. */
  private async answered<T>(
    label: string,
    signal: AbortSignal | null,
    answer: () => T
  ): Promise<T> {
    const released = this.scheduler.schedule(Promise.resolve(), label).then(answer)
    if (!signal) return released
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    })
    return Promise.race([released, aborted])
  }

  private contextSenders(bot: BotIndex): TeamsContextSenders {
    return (request, timeoutMs) => {
      const signal = new AbortController()
      const timer = setTimeout(() => signal.abort(new Error('timeout')), timeoutMs)
      return this.answered('sender check', signal.signal, () => ({
        ok: true as const,
        answer: {
          members: request.userIds.filter(id => id === LINKED),
          thisBot: request.applicationIds.includes(BOT_APPS[bot]) ? BOT_APPS[bot] : null,
          evenfireBots: request.applicationIds.filter(id => id !== BOT_APPS[bot]),
        },
      }))
        .catch((error: unknown) => ({
          ok: false as const,
          reason: 'sender_check_unavailable' as const,
          error,
        }))
        .finally(() => clearTimeout(timer))
    }
  }

  readonly fetch = async (input: string | URL, init: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const signal = init.signal ?? null
    if (url.hostname === 'login.microsoftonline.com') {
      const bot = BOT_APPS.indexOf(
        (init.body as URLSearchParams).get('client_id') as (typeof BOT_APPS)[number]
      ) as BotIndex
      const { generation } = this.bots[bot]!
      return this.answered('token', signal, () => {
        const token = `fixture-${this.tokens.size}`
        this.tokens.set(token, { bot, generation })
        return Response.json({ access_token: token, expires_in: 3600 })
      })
    }
    const token = this.tokens.get(
      new Headers(init.headers).get('authorization')!.replace('Bearer ', '')
    )!
    // A token asked for on another connection is never used (N4).
    expect(token.generation).toBe(this.bots[token.bot]!.generation)
    return url.hostname === 'graph.microsoft.com'
      ? this.graph(url, signal)
      : this.member(url, signal, token)
  }

  private conversationIn(path: string): Conversation {
    const found = this.conversations.find(({ key }) => path.includes(key))
    if (!found) throw new Error(`no conversation in ${path}`)
    return found
  }

  private graph(url: URL, signal: AbortSignal | null): Promise<Response> {
    const path = decodeURIComponent(url.pathname)
    const asked = this.conversationIn(path)
    this.recordStart(this.graphStarts, asked, 1200)
    const mode = this.graphMode
    return this.answered('graph', signal, () => {
      if (mode !== 'good') return Response.json(graphError('fixture'), { status: mode })
      if (asked.root && path.endsWith(asked.root.id)) return Response.json(asked.root.json)
      const offset = Number(url.searchParams.get('$skiptoken') ?? 0)
      const page = asked.newestFirst.slice(offset, offset + 50).map(({ json }) => json)
      const next = `https://graph.microsoft.com${url.pathname}?$skiptoken=${offset + 50}`
      return Response.json(
        graphPage(page, offset + 50 < asked.newestFirst.length ? next : undefined)
      )
    })
  }

  private member(url: URL, signal: AbortSignal | null, token: Token): Promise<Response> {
    const [path, userId] = decodeURIComponent(url.pathname).split('/members/')
    const asked = this.conversationIn(path!)
    this.recordStart(this.memberStarts, asked, 100)
    const mode = this.memberMode
    return this.answered('member', signal, () => {
      if (mode !== 'good') return Response.json(graphError('fixture'), { status: mode })
      if (userId !== COLLEAGUE) {
        return Response.json(graphError('MemberNotFoundInConversation'), { status: 404 })
      }
      this.confirmed.add(`${token.bot} ${token.generation} ${asked.key}`)
      return Response.json({
        id: '29:fixture',
        aadObjectId: userId,
        tenantId: TEAMS_GRAPH.tenantId,
        userRole: 'user',
        userPrincipalName: 'colleague@example.test',
      })
    })
  }

  /** Two requests of one conversation keep their distance, whichever bot makes them (K2). */
  private recordStart(starts: Map<string, number[]>, asked: Conversation, leastMs: number): void {
    const list = starts.get(asked.key) ?? []
    const now = performance.now()
    const last = list.at(-1)
    if (last !== undefined) expect(now - last).toBeGreaterThanOrEqual(leastMs)
    list.push(now)
    starts.set(asked.key, list)
  }

  private checkEnd(read: Read, result: TeamsContextReadResult): void {
    // K3.
    expect(read.endMs! - read.startMs).toBeLessThanOrEqual(READ_LIMIT_MS + TIMER_SLACK_MS)
    if (!result.ok) return

    // A read never outlives its connection.
    expect(this.bots[read.bot]!.generation).toBe(read.generation)
    const { root, newestFirst } = read.conversation
    const window = [...(root ? [root] : []), ...newestFirst.slice(1, MAX_MESSAGES + 1).reverse()]
    const colleagueShown = result.channelContext.messages.some(m => m.authorId === COLLEAGUE)
    const expected = window.filter(
      ({ authorId }) => authorId !== GUEST && (authorId !== COLLEAGUE || colleagueShown)
    )
    expect(result.channelContext.unmentioned === true).toBe(read.unmentioned)
    // Exactly the included messages of this conversation, in order, and the rest counted (N1-N3).
    expect(result.channelContext.messages.map(({ ts, text }) => [ts, text])).toEqual(
      expected.map(({ id, text }) => [id, text])
    )
    expect(result.channelContext.omittedOutside).toBe(window.length - expected.length)
    expect(result.channelContext.omittedEarlier > 0).toBe(newestFirst.length > MAX_MESSAGES + 1)
    if (colleagueShown) {
      const { bot, generation, conversation: asked } = read
      expect(this.confirmed).toContain(`${bot} ${generation} ${asked.key}`)
    }
  }

  get openReads(): number {
    return this.reads.filter(({ result }) => result === null).length
  }

  async releaseOne(): Promise<void> {
    if (this.scheduler.count() > 0) await this.scheduler.waitOne()
    await vi.advanceTimersByTimeAsync(0)
  }

  /** Answers everything and moves the clock until no read is open. */
  async rest(): Promise<void> {
    for (let step = 0; this.openReads > 0; step += 1) {
      if (step > 2000) throw new Error(`${this.openReads} reads did not end`)
      while (this.scheduler.count() > 0) await this.releaseOne()
      await vi.advanceTimersByTimeAsync(100)
    }
  }

  /** How many requests the conversation got: what K1 limits. */
  requestsOf(asked: Conversation): { graph: number; member: number } {
    return {
      graph: this.graphStarts.get(asked.key)?.length ?? 0,
      member: this.memberStarts.get(asked.key)?.length ?? 0,
    }
  }
}

type Command = fc.AsyncCommand<object, World, false>

const command = (label: string, run: (world: World) => Promise<unknown>): Command => ({
  check: () => true,
  run: async (_model, world) => {
    await run(world)
  },
  toString: () => label,
})

const bot = fc.constantFrom<BotIndex>(0, 1)
const mode = fc.constantFrom<Mode>('good', 'good', 403, 429, 503)
/** One to three questions in the same conversation, before the first is answered. */
const ask = fc
  .tuple(bot, fc.nat({ max: 3 }), fc.integer({ min: 1, max: 3 }), fc.boolean())
  .map(([b, c, n, unmentioned]) =>
    command(`ask(bot ${b}, conversation ${c}, ${n} times, ${unmentioned})`, async world => {
      for (let i = 0; i < n; i += 1) world.ask(b, c, unmentioned)
      await vi.advanceTimersByTimeAsync(0)
    })
  )
const release = fc.integer({ min: 1, max: 4 }).map(times =>
  command(`release(${times})`, async world => {
    for (let i = 0; i < times; i += 1) await world.releaseOne()
  })
)
const wait = fc
  .constantFrom(50, 700, 1300, 5000, 16_000, 31_000)
  .map(ms => command(`wait(${ms})`, () => vi.advanceTimersByTimeAsync(ms)))
const events = fc.commands<object, World, false>(
  [
    ask,
    ask,
    release,
    release,
    release,
    wait,
    fc
      .tuple(bot, fc.constantFrom('same', 'other'))
      .map(([b, password]) =>
        command(`connect(bot ${b}, ${password})`, world => world.connect(b, `fixture-${password}`))
      ),
    bot.map(b => command(`disconnect(bot ${b})`, world => world.disconnect(b))),
    mode.map(m => command(`graph answers ${m}`, async world => void (world.graphMode = m))),
    mode.map(m => command(`members answer ${m}`, async world => void (world.memberMode = m))),
  ],
  { maxCommands: 40, size: '+1' }
)

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Teams conversation reads under any order of events', () => {
  it('end in time, one by one, with only what may be shown', async () => {
    const seen = { shown: 0, withColleague: 0, failures: new Set<string>() }

    await fc.assert(
      fc.asyncProperty(events, fc.scheduler(), async (commands, scheduler) => {
        const world = new World(scheduler)
        // An assertion inside `fetch` would only fail the read, so it is kept for the end.
        const broken: unknown[] = []
        vi.stubGlobal('fetch', (input: string | URL, init: RequestInit) =>
          world.fetch(input, init).catch((error: unknown) => {
            if (!init.signal?.aborted) broken.push(error)
            throw error
          })
        )
        const unhandled = (error: unknown): void => void broken.push(error)
        process.on('unhandledRejection', unhandled)
        try {
          await world.connect(0, 'fixture-same')
          await world.connect(1, 'fixture-same')
          await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
          await world.rest()

          // Every conversation still gives its turn, and its whole window (L1, L2).
          world.graphMode = 'good'
          world.memberMode = 'good'
          await world.connect(0, 'fixture-last')
          const last = world.conversations.map((_, index) => world.ask(0, index))
          await world.rest()
          await vi.advanceTimersByTimeAsync(0)
          // First, since a broken property inside `fetch` also fails its read.
          expect(broken).toEqual([])
          for (const read of last) {
            expect(read.result).toMatchObject({ ok: true })
            expect(read.endMs! - read.startMs).toBeLessThan(5000)
            const context = read.result!.ok ? read.result!.channelContext : null
            expect(context!.messages.some(({ authorId }) => authorId === COLLEAGUE)).toBe(true)
          }

          for (const asked of world.conversations) {
            const reads = world.reads.filter(({ conversation: c }) => c === asked).length
            const requests = world.requestsOf(asked)
            expect(requests.graph).toBeLessThanOrEqual(reads * asked.maxRequests)
            expect(requests.member).toBeLessThanOrEqual(reads * 2)
          }
          for (const { result } of world.reads.slice(0, -last.length)) {
            if (!result!.ok) seen.failures.add(`${result!.reason} ${result!.detail}`)
            else {
              seen.shown += 1
              if (result!.channelContext.messages.some(m => m.authorId === COLLEAGUE)) {
                seen.withColleague += 1
              }
            }
          }
        } finally {
          process.off('unhandledRejection', unhandled)
        }
      }),
      { numRuns: 500 }
    )

    // Witnesses: the runs reached reads that worked and each way to fail. The rarest of them
    // shows in about 6 % of the runs.
    expect(seen.shown).toBeGreaterThan(0)
    expect(seen.withColleague).toBeGreaterThan(0)
    expect([...seen.failures]).toEqual(
      expect.arrayContaining([
        'teams_unavailable connection_changed',
        'teams_unavailable credentials_missing',
        'teams_unavailable request_timeout',
        'rate_limited turn_time_over',
        'rate_limited graph_http_429',
        'permission_missing graph_http_403',
      ])
    )
  }, 60_000)
})
