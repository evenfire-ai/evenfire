/**
 * Names of Slack deliveries, model-based.
 *
 * The real SlackAdapter, context read and ChannelReader run. Fakes sit only at
 * the Slack Web API and at the mcp-host client. fast-check drives the events
 * (deliveries, reconnects, the clock, what Slack answers next), and its
 * scheduler orders every Slack answer and every `auth.test`; the 3 s timer
 * fires when a clock command passes it.
 *
 * Observers around `lookUpNames` and `readUserAccounts` run the real methods
 * unchanged inside an AsyncLocalStorage context, so each Slack call is charged
 * to the lookup, and to the delivery's budget, that made it. Every name Slack
 * tells holds the number of the connection it was told on. A conversation read
 * whose connection is replaced during its pages or its account checks fails.
 * At rest:
 * - each accepted delivery was forwarded once, or got one notice when its read
 *   failed;
 * - the included messages are those of a plain filter on the account answers;
 * - labels are unique, of 1 to 80 code points, without removed characters;
 * - a lookup gives only names and account kinds told on the connection it
 *   started on, and none when the adapter had no connection;
 * - the adapter's own user id of a lookup is the one `auth.test` gave on that
 *   connection, or null;
 * - a forwarded message lists 1 to 50 mentions, each one shown in its text;
 * - calls per delivery, calls in flight and time stay within their limits.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SlackAdapter } from '../channels/slack'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import {
  type SlackContextSendersRequest,
  type SlackContextUserAccount,
  isFullWorkspaceMember,
} from '../slackContextRead'
import { type SlackUserLookupBudget, newSlackUserLookupBudget } from '../slackNames'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import { MEMBER_IDS, THIS_BOT_ID, contextSendersAnswer } from './fixtures/contextSendersAnswers'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

type SlackMethod = 'auth.test' | 'conversations.replies' | 'users.info' | 'conversations.info'

const slack = vi.hoisted(() => ({
  built: 0,
  handler: null as null | ((client: number, method: string, id: string) => Promise<unknown>),
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const client = slack.built
    slack.built += 1
    const call = (method: string, id: string) => slack.handler!(client, method, id)
    return {
      auth: { test: () => call('auth.test', '') },
      users: { info: ({ user }: { user: string }) => call('users.info', user) },
      conversations: {
        info: ({ channel }: { channel: string }) => call('conversations.info', channel),
        replies: ({ channel }: { channel: string }) => call('conversations.replies', channel),
      },
    }
  }),
}))

const RUNS = Number(process.env.SLACK_NAMES_MODEL_RUNS ?? 400)
const SEED = process.env.SLACK_NAMES_MODEL_SEED
  ? Number(process.env.SLACK_NAMES_MODEL_SEED)
  : undefined

const CLIENTS_PER_CONNECTION = 5
const WORKSPACES = ['T0FIXTURE', 'T0OTHERTEAM'] as const
const CONVERSATIONS = ['C0MODEL0001', 'C0MODEL0002'] as const
const ROOT_TS = '1764500000.000000'
/** Two unlinked people per conversation, so an account check names its conversation. */
const UNLINKED = [
  ['U0UNLINKA01', 'U0UNLINKA02'],
  ['U0UNLINKB01', 'U0UNLINKB02'],
] as const
const GUEST_ID = 'U0GUEST0001'
const MENTIONED_ID = 'U0MENTION01'
const OTHER_CHANNEL_ID = 'C0MENTION01'
const CROWD_IDS = Array.from({ length: 55 }, (_, index) => `U0CROWD${100 + index}`)
const CROWD_CHANNEL_IDS = Array.from({ length: 12 }, (_, index) => `C0CROWD${100 + index}`)
const REMOVED = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>]/u
const DEADLINE_MS = 3_000

const ANSWERS = ['name', 'no name', 'user_not_found', '429', '5xx', 'bad shape'] as const
type Answer = (typeof ANSWERS)[number]

/** The account the adapter posts as: another one on each connection. */
const selfUserIdOn = (connection: number) => `U0SELF${connection}`
/** One mentioned account is a bot on every other connection. It wrote no message. */
const isBotOn = (connection: number, id: string) => id === MENTIONED_ID && connection % 2 === 1

type Delivery = { conversation: number; read: boolean; eventId: string; accepted: boolean }
type Lookup = {
  kind: 'accounts' | 'names'
  budget: SlackUserLookupBudget
  startedAt: number
  returnedAt: number | null
  inFlight: Record<string, number>
}
type Coverage = Record<string, number>

class Real {
  readonly violations: string[] = []
  readonly deliveries: Delivery[] = []
  readonly forwards: Message[] = []
  readonly notices: string[] = []
  readonly nextAnswers: Answer[] = []
  /** `users.info` calls charged to each delivery's budget. */
  readonly userCalls = new Map<SlackUserLookupBudget, number>()
  /** Account answers of the finished checks, by conversation, in read order. */
  readonly accounts: Array<Array<ReadonlyMap<string, SlackContextUserAccount | null>>> = [[], []]
  readonly lookups = new AsyncLocalStorage<Lookup>()
  readonly workspaceOfConnection: string[] = []
  authFails = false
  connecting = false
  reader!: ChannelReader
  adapter!: SlackAdapter

  constructor(
    readonly scheduler: fc.Scheduler,
    readonly coverage: Coverage
  ) {}

  count(key: string): void {
    this.coverage[key] = (this.coverage[key] ?? 0) + 1
  }

  /** The number of the newest connection. */
  connection(): number {
    return Math.floor((slack.built - 1) / CLIENTS_PER_CONNECTION)
  }

  async slackCall(client: number, method: SlackMethod, id: string): Promise<unknown> {
    const connection = Math.floor(client / CLIENTS_PER_CONNECTION)
    if (method === 'auth.test') {
      const fails = this.authFails
      await this.scheduler.schedule(Promise.resolve(), 'auth.test')
      if (fails) throw new Error('invalid_auth')
      return {
        ok: true,
        user: 'bot',
        user_id: selfUserIdOn(connection),
        team_id: this.workspaceOfConnection[connection],
      }
    }
    if (method === 'conversations.replies') {
      await this.scheduler.schedule(Promise.resolve(), method)
      return { ok: true, messages: this.thread(CONVERSATIONS.indexOf(id as never)) }
    }
    const lookup = this.lookups.getStore()
    if (!lookup) {
      this.violations.push(`${method} outside a lookup`)
      return { ok: false }
    }
    if (method === 'users.info') {
      this.userCalls.set(lookup.budget, (this.userCalls.get(lookup.budget) ?? 0) + 1)
    }
    if (lookup.kind === 'names') {
      if (lookup.returnedAt !== null) this.violations.push('a name call after the lookup returned')
      if (Date.now() - lookup.startedAt > DEADLINE_MS) {
        this.violations.push('a name call after the deadline')
      }
    }
    lookup.inFlight[method] = (lookup.inFlight[method] ?? 0) + 1
    if (lookup.inFlight[method]! > 8) this.violations.push(`9 ${method} calls in flight`)
    const answer = this.nextAnswers.shift() ?? 'name'
    await this.scheduler.schedule(Promise.resolve(), `${method} ${id}: ${answer}`)
    lookup.inFlight[method]! -= 1
    if (lookup.returnedAt !== null) this.count('late answer')
    if (connection !== this.connection()) this.count('answer of an old connection')
    return this.settle(connection, method, id, answer)
  }

  private settle(connection: number, method: SlackMethod, id: string, answer: Answer): unknown {
    const isUser = method === 'users.info'
    switch (answer) {
      case 'user_not_found': {
        const error = isUser ? 'user_not_found' : 'channel_not_found'
        throw Object.assign(new Error(error), { data: { ok: false, error } })
      }
      case '429':
        throw Object.assign(new Error('rate limited'), { code: 'slack_webapi_rate_limited_error' })
      case '5xx':
        throw Object.assign(new Error('statusCode = 503'), {
          code: 'slack_webapi_http_error',
          statusCode: 503,
        })
      case 'bad shape':
        return { ok: true }
      default: {
        // Everybody has the same name, so the labels need their numbers.
        const name = answer === 'name' ? `on ${connection}` : ''
        return isUser
          ? {
              ok: true,
              user: {
                id,
                team_id: this.workspaceOfConnection[connection],
                deleted: false,
                is_bot: isBotOn(connection, id),
                is_restricted: id === GUEST_ID,
                is_ultra_restricted: false,
                profile: { display_name: name },
              },
            }
          : { ok: true, channel: { id, name, is_private: false } }
      }
    }
  }

  /**
   * A step of a conversation read must fail when its connection is replaced
   * meanwhile: with `slack_connection_replaced`, or with the malformed account
   * answer that settled before the change.
   */
  private async readStep<T>(step: string, run: () => Promise<T>): Promise<T> {
    const connection = this.connection()
    let failure = 'none'
    try {
      return await run()
    } catch (error) {
      failure = (error as Error).message
      throw error
    } finally {
      if (connection !== this.connection()) {
        if (failure === 'slack_connection_replaced')
          this.count(`connection replaced during ${step}`)
        else if (failure !== 'users.info answer has no user object') {
          this.violations.push(`${step} on a replaced connection, failure: ${failure}`)
        }
      }
    }
  }

  /** Runs the real method in the context of one lookup. */
  private observed<T>(
    kind: Lookup['kind'],
    budget: SlackUserLookupBudget,
    run: () => Promise<T>
  ): Promise<T> {
    const lookup: Lookup = {
      kind,
      budget,
      startedAt: Date.now(),
      returnedAt: null,
      inFlight: {},
    }
    if (!this.userCalls.has(budget)) this.userCalls.set(budget, 0)
    return this.lookups.run(lookup, run).finally(() => {
      lookup.returnedAt = Date.now()
      if (kind === 'names' && lookup.returnedAt - lookup.startedAt > DEADLINE_MS) {
        this.violations.push(`names took ${lookup.returnedAt - lookup.startedAt} ms`)
      }
    })
  }

  async initialize(): Promise<void> {
    const target = {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-names',
    }
    const slackChannel = adapterTestChannel('slack', target.communicationChannelName, {
      namespace: target.communicationChannelNamespace,
      hostRef: target.hostRef,
      spec: { slackSettings: { workspaceId: WORKSPACES[0] } },
    })
    const adapter = new SlackAdapter()
    this.adapter = adapter
    const realAccounts = adapter.readUserAccounts.bind(adapter)
    const realNames = adapter.lookUpNames.bind(adapter)
    const realThread = adapter.readThread.bind(adapter)
    adapter.readUserAccounts = async (ids, budget) => {
      const accounts = await this.readStep('account checks', () =>
        this.observed('accounts', budget, () => realAccounts(ids, budget))
      )
      const conversation = UNLINKED.findIndex(people => ids.includes(people[0]))
      this.accounts[conversation]!.push(accounts)
      return accounts
    }
    adapter.readThread = (channelId, threadTs, onPage) =>
      this.readStep('page reads', () => realThread(channelId, threadTs, onPage))
    adapter.lookUpNames = async (request, budget) => {
      const connected = adapter.canDeliver()
      const connection = this.connection()
      const facts = await this.observed('names', budget, () => realNames(request, budget))
      this.count('name lookup')
      if (connection !== this.connection()) this.count('reconnect during a name lookup')
      const known = [
        ...facts.users.values(),
        ...[...facts.channels.values()].map(channel => channel.name),
      ]
      if (!connected) {
        this.count('lookup without a connection')
        if (known.length > 0) this.violations.push('a name without a connection')
        if (facts.userKinds.size > 0) this.violations.push('a kind without a connection')
      }
      for (const [id, kind] of facts.userKinds) {
        this.count(`${kind} told`)
        if (!facts.users.has(id) || kind !== (isBotOn(connection, id) ? 'bot' : 'person')) {
          this.violations.push(`a lookup on connection ${connection} gave ${id} the kind ${kind}`)
        }
      }
      if (facts.selfUserId !== null) {
        this.count('own user id known')
        if (facts.selfUserId !== selfUserIdOn(connection)) {
          this.violations.push(
            `a lookup on connection ${connection} gave the own id ${facts.selfUserId}`
          )
        }
      }
      for (const name of known) {
        if (name === null) continue
        this.count('name shown')
        if (name !== `on ${connection}`) {
          this.violations.push(`a lookup on connection ${connection} gave the name "${name}"`)
        }
      }
      return facts
    }
    // Replies are not under test; a send on a dropped connection would retry.
    adapter.sendMessage = async () => 'sent'
    adapter.editMessage = async () => undefined
    const completed = { success: true, status: 'completed' as const, response: 'ok' }
    this.reader = new ChannelReader({
      rpcClient: {
        healthCheck: async () => true,
        getBaseUrl: () => 'http://mcp-host.test',
        getTaskResult: async () => completed,
        sendMessage: async (message: Message) => {
          this.forwards.push(message)
          return completed
        },
        authorizeProviderMessage: async () => ({ authorized: true }),
        contextSenders: async (request: SlackContextSendersRequest) => ({
          ok: true as const,
          answer: contextSendersAnswer(request.senderIds),
        }),
        fetchDeliveries: async () => [],
        getCronResults: async () => [],
      } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>,
      notificationDeliveryClient: null,
      adapters: new Map<string, ChannelAdapter>([
        [channelAdapterKey('slack', slackChannel), adapter],
      ]),
      channels: [slackChannel],
    })
    this.reader.sendReply = async message => {
      this.notices.push(message.messageId)
      return undefined as never
    }
    this.workspaceOfConnection.push(WORKSPACES[0])
    const connected = this.reader.initializeAdapters(channelCredentials([slackChannel]))
    await rest(this.scheduler)
    await connected
  }

  thread(conversation: number): Record<string, unknown>[] {
    const [first, second] = UNLINKED[conversation]!
    const at = (index: number) => `${1764500000 + index}.000000`
    return [
      { ts: ROOT_TS, user: MEMBER_IDS[1], text: `root <@${first}>` },
      { ts: at(1), user: first, text: 'one' },
      { ts: at(2), user: GUEST_ID, text: 'from a guest' },
      { ts: at(3), user: THIS_BOT_ID, bot_id: 'B0T', text: `two <@${MENTIONED_ID}>` },
      { ts: at(4), user: second, text: 'three' },
    ]
  }

  async deliver(conversation: number, read: boolean, crowd: boolean): Promise<void> {
    const delivery: Delivery = {
      conversation,
      read,
      eventId: `event-${this.deliveries.length}`,
      accepted: false,
    }
    this.deliveries.push(delivery)
    const mentions = crowd
      ? [...CROWD_IDS.map(id => `<@${id}>`), ...CROWD_CHANNEL_IDS.map(id => `<#${id}>`)]
      : [`<@${MENTIONED_ID}>`, `<#${OTHER_CHANNEL_ID}>`]
    const handoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: [delivery.eventId, ...mentions].join(' '),
      providerUserId: MEMBER_IDS[0],
      providerWorkspaceId: WORKSPACES[0],
      providerChannelId: CONVERSATIONS[conversation]!,
      providerEventId: delivery.eventId,
      providerMessageTs: `${1764600000 + this.deliveries.length}.000000`,
      threadTs: read ? ROOT_TS : null,
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-names',
      },
      mentionedTargetBot: read,
    }
    delivery.accepted = (await this.reader.handleSlackHandoff(handoff)).ok
    this.count(delivery.accepted ? 'accepted' : 'refused')
    await flush()
  }

  async reconnect(workspace: string, fails: boolean): Promise<void> {
    this.connecting = true
    this.authFails = fails
    this.workspaceOfConnection.push(workspace)
    void this.adapter.connect({ slackBotToken: 'xoxb-fixture-token' }).then(() => {
      this.connecting = false
    })
    await flush()
  }
}

/** Lets every settled promise run its reactions; the timers and the clock stay. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise(resolve => setImmediate(resolve))
}

async function rest(s: fc.Scheduler): Promise<void> {
  await flush()
  while (s.count() > 0) {
    await s.waitOne()
    await flush()
  }
}

/** The model only counts events: what must hold is checked at rest. */
type Model = Record<string, never>
type Command = fc.AsyncCommand<Model, Real>

function command(name: string, run: (real: Real) => Promise<void>): Command {
  return {
    check: () => true,
    run: async (_model, real) => {
      real.count(name)
      await run(real)
    },
    toString: () => name,
  }
}

const readDelivery = (conversation: number) =>
  command(`read delivery ${conversation}`, real => real.deliver(conversation, true, false))
const plainDelivery = (conversation: number) =>
  command(`plain delivery ${conversation}`, real => real.deliver(conversation, false, false))
const crowdDelivery = () => command('crowd delivery', real => real.deliver(0, false, true))
// Production connects an adapter once at a time.
const reconnect = (name: string, workspace: string, fails: boolean): Command => ({
  ...command(name, real => real.reconnect(workspace, fails)),
  run: async (_model, real) => {
    if (real.connecting) return
    real.count(name)
    await real.reconnect(workspace, fails)
  },
})
const sameToken = () => reconnect('reconnect', WORKSPACES[0], false)
const otherWorkspace = () => reconnect('reconnect to another workspace', WORKSPACES[1], false)
const failedReconnect = () => reconnect('failed reconnect', WORKSPACES[0], true)
const advance = (name: string, ms: number) =>
  command(`advance ${name}`, async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await flush()
  })
const nextAnswers = (answer: Answer, times: number) =>
  command(`next answer: ${answer}`, async real => {
    for (let index = 0; index < times; index += 1) real.nextAnswers.push(answer)
  })
const letAnswersArrive = (count: number) =>
  command('answers arrive', async real => {
    for (let index = 0; index < count && real.scheduler.count() > 0; index += 1) {
      await real.scheduler.waitOne()
      await flush()
    }
  })

const commandArbs = [
  fc.constantFrom(0, 1).map(readDelivery),
  fc.constantFrom(0, 1).map(plainDelivery),
  fc.constant(null).map(crowdDelivery),
  fc.constant(null).map(sameToken),
  fc.constant(null).map(otherWorkspace),
  fc.constant(null).map(failedReconnect),
  fc
    .constantFrom<
      [string, number]
    >(['past the deadline', DEADLINE_MS + 1], ['past 10 min', 10 * 60_000 + 1], ['past 24 h', 24 * 60 * 60_000 + 1])
    .map(([name, ms]) => advance(name, ms)),
  fc
    .tuple(fc.constantFrom(...ANSWERS), fc.integer({ min: 1, max: 4 }))
    .map(([answer, times]) => nextAnswers(answer, times)),
  fc.integer({ min: 1, max: 12 }).map(letAnswersArrive),
  fc.integer({ min: 1, max: 12 }).map(letAnswersArrive),
]

function checkLabels(real: Real, tag: string, labels: Map<string, string>): void {
  if (new Set(labels.values()).size !== labels.size) {
    real.violations.push(`${tag}: two people share a label`)
  }
  for (const label of labels.values()) {
    const length = [...label].length
    if (length < 1 || length > 80 || REMOVED.test(label)) {
      real.violations.push(`${tag}: label ${JSON.stringify(label)}`)
    }
  }
}

async function checkAtRest(real: Real): Promise<void> {
  const accepted = real.deliveries.filter(delivery => delivery.accepted)
  const readsDone = [0, 0]
  for (const delivery of accepted) {
    const forwards = real.forwards.filter(
      message => message.providerIdentity?.providerEventId === delivery.eventId
    )
    const tag = delivery.eventId
    if (forwards.length === 0 && delivery.read) {
      real.count('read ended with a notice')
      continue
    }
    if (forwards.length !== 1) {
      real.violations.push(`${tag}: ${forwards.length} forwards`)
      continue
    }
    const message = forwards[0]!
    if (!message.content.startsWith(`${tag} <@`)) real.violations.push(`${tag}: content changed`)
    const mentions = message.readableContent!.slice(tag.length + 1)
    if (/<[@#]/.test(mentions)) real.violations.push(`${tag}: a code is shown`)
    const listed = message.mentions ?? []
    if (
      listed.length < 1 ||
      listed.length > 50 ||
      !listed.every(entry => mentions.includes(entry.text))
    ) {
      real.violations.push(`${tag}: lists ${JSON.stringify(listed)}`)
    }
    const labels = new Map([[message.sender, message.senderName!]])
    if (!delivery.read) {
      checkLabels(real, tag, labels)
      if (message.channelContext) real.violations.push(`${tag}: a context without a read`)
      continue
    }
    real.count('read forwarded')
    const context = message.channelContext!
    for (const entry of context.messages) labels.set(entry.authorId, entry.authorName)
    checkLabels(real, tag, labels)
    // The inclusion rule: linked people, this bot, and full members by the
    // account answers of this read.
    const answers = real.accounts[delivery.conversation]![readsDone[delivery.conversation]!]!
    readsDone[delivery.conversation]! += 1
    const linked = new Set<string>([...MEMBER_IDS, THIS_BOT_ID])
    const expected = real
      .thread(delivery.conversation)
      .map(entry => entry.user as string)
      .filter(id => linked.has(id) || isFullWorkspaceMember(answers.get(id) ?? null, WORKSPACES[0]))
    const shown = context.messages.map(entry => entry.authorId)
    if (JSON.stringify(shown) !== JSON.stringify(expected) || context.omittedEarlier !== 0) {
      real.violations.push(`${tag}: included ${shown.join()} instead of ${expected.join()}`)
    }
    if (context.omittedOutside !== 5 - expected.length) {
      real.violations.push(`${tag}: ${context.omittedOutside} left out`)
    }
  }
  const accounted = real.forwards.length + real.notices.length
  if (accounted !== accepted.length) {
    real.violations.push(`${accepted.length} accepted, ${accounted} forwarded or answered`)
  }
  for (const [budget, calls] of real.userCalls) {
    if (calls > 50 || budget.remaining !== 50 - calls) {
      real.violations.push(`${calls} users.info calls with ${budget.remaining} left`)
    }
    if (calls === 50) real.count('budget used up')
  }
  if (!real.adapter.canDeliver()) {
    const facts = await real.adapter.lookUpNames(
      {
        userIds: [...MEMBER_IDS, ...UNLINKED.flat(), MENTIONED_ID, ...CROWD_IDS],
        channelIds: [OTHER_CHANNEL_ID],
      },
      newSlackUserLookupBudget()
    )
    real.count('lookup at rest without a connection')
    expect([facts.users.size, facts.channels.size]).toEqual([0, 0])
    expect([facts.userKinds.size, facts.selfUserId]).toEqual([0, null])
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined)
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  slack.handler = null
})

it('names hold their rules for every order of events and answers', async () => {
  const coverage: Coverage = {}
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(commandArbs, { maxCommands: 24, size: 'large' }),
      async (s, commands) => {
        vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
        slack.built = 0
        const real = new Real(s, coverage)
        slack.handler = (client, method, id) => real.slackCall(client, method as SlackMethod, id)
        await real.initialize()
        // Every run fills the cache of the first connection, so a later
        // reconnect has names it must not serve.
        await real.deliver(0, true, false)
        await rest(s)
        await fc.asyncModelRun(() => ({ model: {}, real }), commands)
        await rest(s)
        await checkAtRest(real)
        expect(real.violations).toEqual([])
        real.count('runs')
      }
    ),
    { numRuns: RUNS, ...(SEED === undefined ? {} : { seed: SEED }) }
  )

  process.stdout.write(`slack names model coverage ${JSON.stringify(coverage)}\n`)
  expect(coverage.runs).toBe(RUNS)
  for (const event of [
    'read delivery 0',
    'read delivery 1',
    'plain delivery 0',
    'plain delivery 1',
    'crowd delivery',
    'reconnect',
    'reconnect to another workspace',
    'failed reconnect',
    'advance past the deadline',
    'advance past 10 min',
    'advance past 24 h',
    ...ANSWERS.map(answer => `next answer: ${answer}`),
    'answers arrive',
    'read forwarded',
    'read ended with a notice',
    'name shown',
    'person told',
    'bot told',
    'own user id known',
    'late answer',
    'answer of an old connection',
    'reconnect during a name lookup',
    'connection replaced during page reads',
    'connection replaced during account checks',
    'lookup at rest without a connection',
    'budget used up',
  ]) {
    expect(coverage[event] ?? 0, event).toBeGreaterThan(0)
  }
}, 120_000)
