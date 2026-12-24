/**
 * S25 (PR11, R48-R52): a model-based test of the Slack context read.
 *
 * `fc.commands` drives the C2 events: mentions by members and a non-member in
 * two channels (thread or top level) and a DM, the same without a mention, Slack
 * retries, edits, allowlist changes in the Host fake, adapter rebuilds and
 * shutdowns, Slack page failures, pages with a missing field (R71), a thread
 * root repeated on later pages (R72) and classification failures. Posts
 * without a hand-off add every other sender kind to the windows (C-UI1): an
 * unlinked full member, a single-channel guest, a Slack Connect user, a
 * deleted user, an unlisted bot user, an allowlisted bot posting with and
 * without `bot_id`, a sender `users.info` does not find, and a crowd of more
 * than 50 unknown full members, so the reference applies the kind rules and
 * the per-read cap of 50 `users.info` calls.
 * `fc.scheduler()` releases every Slack page, every classification answer and
 * every forward, which walks the awaits of the read.
 *
 * The real ChannelReader (`handleSlackHandoff`, the per-conversation queue,
 * `handleMessages`), the real SlackAdapter read methods, the real X1 and the
 * real `RPCClient.contextSenders` run. Fakes sit only at the Slack Web API
 * (`@slack/web-api`) and the Host HTTP boundary (`fetch` for the
 * classification route, the rpc stub for the other Host calls).
 *
 * `readSlackContext` is wrapped by an observer that runs the real function
 * unchanged inside an AsyncLocalStorage context, so every Slack request and
 * every classification call is attributed to the read (and hand-off) that
 * made it. At rest the C4 predicates L1, L2, S-a, S-c, S-e, C-a, C-b, C-c and
 * C-d are checked against a reference model: every hand-off maps to
 * `forward(context)` or `reply(reason)`, computed from what the fakes served.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { SlackAdapter } from '../channels/slack'
import type { SlackHandoffResponse, SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { RPCClient } from '../rpcClient'
import {
  SLACK_CONTEXT_HISTORY_MAX_PAGES,
  type SlackChannelContextMessageV1,
  type SlackChannelContextV1,
  type SlackContextRawMessage,
  type SlackContextReadFailureReason,
  type SlackContextReadInput,
  type SlackContextReadResult,
  type SlackContextReadSources,
  slackContextFailureReplyText,
} from '../slackContextRead'
import type { SlackNameLookup } from '../slackNames'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import {
  ALLOWLISTED_BOT_ID,
  MEMBER_IDS,
  NON_MEMBER_ID,
  UNLISTED_BOT_ID,
  contextSendersAnswer,
} from './fixtures/contextSendersAnswers'

/** A message of the body without its name: names have a model of their own. */
type UnnamedMessage = Omit<SlackChannelContextMessageV1, 'authorName'>

function withoutNames(body: SlackChannelContextV1 | undefined) {
  return (
    body && {
      ...body,
      messages: body.messages.map(({ authorName, ...message }): UnnamedMessage => {
        if (!authorName) throw new Error(`message ${message.ts} has no authorName`)
        return message
      }),
    }
  )
}

type RealReadSlackContext = (
  input: SlackContextReadInput,
  sources: SlackContextReadSources,
  lookUpNames: SlackNameLookup
) => Promise<SlackContextReadResult>

const observer = vi.hoisted(() => ({
  wrap: null as
    | null
    | ((
        input: unknown,
        sources: unknown,
        lookUpNames: unknown,
        real: (i: unknown, s: unknown, l: unknown) => unknown
      ) => unknown),
}))

vi.mock('../slackContextRead', async importOriginal => {
  const actual = await importOriginal<typeof import('../slackContextRead')>()
  return {
    ...actual,
    // Observer only: the real read runs with its own arguments.
    readSlackContext: (input: unknown, sources: unknown, lookUpNames: unknown) => {
      if (!observer.wrap) throw new Error('S25 observer is not installed')
      return observer.wrap(input, sources, lookUpNames, actual.readSlackContext as never)
    },
  }
})

const slack = vi.hoisted(() => ({
  nextInstanceId: 0,
  handler: null as
    | null
    | ((
        instanceId: number,
        method: 'history' | 'replies' | 'usersInfo',
        args: unknown
      ) => Promise<unknown>),
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const instanceId = slack.nextInstanceId
    slack.nextInstanceId += 1
    const read = (method: 'history' | 'replies' | 'usersInfo') => (args: unknown) => {
      if (!slack.handler) throw new Error('S25 Slack fake is not installed')
      return slack.handler(instanceId, method, args)
    }
    return {
      instanceId,
      auth: {
        test: vi.fn().mockResolvedValue({
          ok: true,
          user: 'clerum_bot',
          user_id: 'U_BOT',
          team_id: 'T123',
        }),
      },
      conversations: {
        history: vi.fn(read('history')),
        replies: vi.fn(read('replies')),
        info: vi.fn().mockResolvedValue({ ok: true, channel: { id: 'C0MODELX', name: 'x' } }),
      },
      // The fifth client of a connection asks for names, which this model is not
      // about: its answers have none.
      users: {
        info:
          instanceId % 5 === 4 ? async () => ({ ok: true, user: {} }) : vi.fn(read('usersInfo')),
      },
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ok: true, ts: '1700000000.000100' }),
        update: vi.fn().mockResolvedValue({ ok: true }),
        postEphemeral: vi.fn().mockResolvedValue({ ok: true }),
      },
      files: {
        info: vi.fn().mockResolvedValue({ ok: true, file: {} }),
        uploadV2: vi.fn().mockResolvedValue({ ok: true }),
      },
    }
  }),
}))

vi.mock('../progressClient', () => ({
  createProgressStream: vi.fn(() => ({ close: vi.fn(), steps: [] })),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-cc',
  providerBotUsername: 'clerum_bot',
}
const SLACK_CC = adapterTestChannel('slack', PROVIDER_TARGET.communicationChannelName, {
  namespace: PROVIDER_TARGET.communicationChannelNamespace,
  hostRef: PROVIDER_TARGET.hostRef,
  spec: { slackSettings: { workspaceId: 'T123' } },
})
const HOST = 'http://mcp-host.test'
const CONTEXT_SENDERS_URL = `${HOST}/v1/runtime/provider-messages/context-senders`

/** A always a member, B a member while the Host allowlist says so (R52), C never. */
const SENDERS = { A: MEMBER_IDS[0], B: MEMBER_IDS[1], C: NON_MEMBER_ID } as const
/**
 * C-UI1: senders that only post, never mention. `allowlisted` is in the Host
 * allowlist of external bots, so it is classified (never looked up) and kept
 * only on a post with `bot_id`; every other one is unclassified and looked up.
 */
const POSTERS = {
  fullMember: 'U0FULLMEM01',
  ultraGuest: 'U0ULTRA0001',
  connect: 'U0CONNECT01',
  deleted: 'U0DELETED01',
  bot: UNLISTED_BOT_ID,
  notFound: 'U0NOTFOUND1',
  allowlisted: ALLOWLISTED_BOT_ID,
} as const
type PosterKind = keyof typeof POSTERS
/** C-UI1: one crowd posts more distinct unknown full members than one read may look up. */
const CROWD_IDS = Array.from(
  { length: 60 },
  (_, index) => `U0CROWD${String(index).padStart(3, '0')}`
)
/** The `users.info` calls one read may make (C-UI1); the owner's decision, not imported. */
const LOOKUP_CAP = 50

interface SlackUserFlags {
  team_id: string
  is_restricted?: boolean
  is_ultra_restricted?: boolean
  deleted?: boolean
  is_bot?: boolean
}
/**
 * X-M12: what Slack's `users.info` says of each sender. B is a full member of
 * the workspace, so while unlinked it is read as `workspace_member`; C is a
 * guest and stays excluded. A is linked and never looked up. A string is the
 * Slack error `users.info` answers with.
 */
const ACCOUNTS: Record<string, SlackUserFlags | 'user_not_found'> = {
  [SENDERS.A]: { team_id: 'T123', is_restricted: false },
  [SENDERS.B]: { team_id: 'T123', is_restricted: false },
  [SENDERS.C]: { team_id: 'T123', is_restricted: true },
  [POSTERS.fullMember]: { team_id: 'T123' },
  [POSTERS.ultraGuest]: { team_id: 'T123', is_ultra_restricted: true },
  [POSTERS.connect]: { team_id: 'T0CONNECTED' },
  [POSTERS.deleted]: { team_id: 'T123', deleted: true },
  [POSTERS.bot]: { team_id: 'T123', is_bot: true },
  [POSTERS.notFound]: 'user_not_found',
  ...Object.fromEntries(CROWD_IDS.map(id => [id, { team_id: 'T123' }])),
}

/** The reference rule for a full member of T123 (the X-M12 kind rules). */
function fullMemberOfT123(id: string): boolean {
  const account = ACCOUNTS[id]
  return (
    account !== undefined &&
    account !== 'user_not_found' &&
    account.team_id === 'T123' &&
    account.is_restricted !== true &&
    account.is_ultra_restricted !== true &&
    account.deleted !== true &&
    account.is_bot !== true
  )
}
type SenderName = keyof typeof SENDERS
/** Z starts empty, so a top-level mention there reads no candidate (C-c: no classification call). */
const CHANNELS = { X: 'C0MODELX', Y: 'C0MODELY', Z: 'C0MODELZ', D: 'D0MODELD' } as const
type ChannelName = keyof typeof CHANNELS
type Mode = 'top' | 'thread'
const FAULTS = [
  'none',
  'none',
  'none',
  'none',
  'pageRateLimited',
  'pageNotInChannel',
  'textMissing',
  'textMissing',
  'messagesMissing',
  'tsMissing',
  'classify404',
  'classify500',
] as const
type Fault = (typeof FAULTS)[number]
const M11_PREFIX = 'I could not read this conversation ('
/** Bound on the steps to rest; a crowd read pages up to 60 messages and makes 50 lookups. */
const REST_ITERATIONS = 20_000
const RUNS = 150
/** Set S25_SEED to replay one recorded fast-check seed. */
const SEED = process.env.S25_SEED === undefined ? undefined : Number(process.env.S25_SEED)

function tsOf(seq: number): string {
  return `${1765000000 + seq}.000100`
}

// ---------------------------------------------------------------- the model

interface Handoff {
  seq: number
  eventId: string
  channel: ChannelName
  sender: SenderName
  ts: string
  editTs: string | null
  threadTs: string | null
  mentioned: boolean
  fault: Fault
  /** A thread outside a DM, or a channel with a mention: the hand-off reads (L1); otherwise L2. */
  reads: boolean
  messageId: string
  response?: SlackHandoffResponse
  deliveredAt: number
}

interface WorldMessage {
  ts: string
  user: string
  text: string
  bot_id?: string
}

interface Model {
  handoffs: Handoff[]
  retries: number
  rebuilds: number
  down: boolean
  allowB: boolean
  allowlistVersion: number
  rootRepeat: boolean
  /** C-UI1: crowds posted in this run (at most two, to bound the run's cost). */
  crowds: number
}

// ------------------------------------------------------------ the fakes' log

interface SlackRequest {
  method: 'history' | 'replies'
  args: { channel?: string; ts?: string; cursor?: string; limit?: number }
  instanceId: number
  session: Session
  page: number
  resolved: boolean
  served?: unknown[]
  rejected?: SlackContextReadFailureReason
  retiredAtResolve?: boolean
  /** R71 (b) or (c): the page has no `messages` array, or a message without `ts`. */
  malformed?: boolean
}

interface Session {
  id: number
  pages: unknown[][]
}

interface Classification {
  senderIds: string[]
  members: string[]
  allowlistVersion: number
  status: number
  resolved: boolean
}

/** One `users.info` call of a context read (X-M12). */
interface UserLookup {
  userId: string
  instanceId: number
  resolved: boolean
  resolvedAt?: number
  retiredAtResolve?: boolean
}

interface ReadRecord {
  id: number
  input: SlackContextReadInput
  handoff: Handoff | undefined
  requests: SlackRequest[]
  classifications: Classification[]
  /** The `readUserAccounts` call: the ids asked and the read client it found. */
  lookupStart: { at: number; ids: string[]; instanceId: number | null } | null
  lookups: UserLookup[]
  adapterRetiredAtStart: boolean | null
  allowlistVersionAtStart: number
  startedAt: number
  endedAt?: number
  result?: SlackContextReadResult
}

type Expected =
  | { kind: 'reply'; reason: SlackContextReadFailureReason }
  | {
      kind: 'forward'
      body: Omit<SlackChannelContextV1, 'messages'> & { messages: UnnamedMessage[] }
    }

class Real {
  readonly als = new AsyncLocalStorage<ReadRecord>()
  readonly reads: ReadRecord[] = []
  readonly violations: string[] = []
  readonly responses: Promise<unknown>[] = []
  /** The message ids of the queue job that is running (`handleMessages`). */
  readonly job = new AsyncLocalStorage<string[]>()
  readonly retiredInstances = new Set<number>()
  readonly retiredAdapters = new Set<unknown>()
  readonly world = new Map<
    string,
    { top: WorldMessage[]; rootTs: string; replies: WorldMessage[] }
  >()
  reader!: ChannelReader
  rpc!: ReturnType<typeof makeRpc>
  sendReply!: ReturnType<typeof vi.spyOn>
  clock = 0
  seq = 10
  sessions = new Map<number, Session>()
  nextSessionId = 0
  nextReadId = 0

  constructor(
    readonly s: fc.Scheduler,
    readonly model: Model,
    /** Messages per `conversations.replies` page. */
    readonly pageSize: number,
    /** Messages per `conversations.history` page. */
    readonly historyPageSize: number
  ) {
    this.world.set(CHANNELS.X, {
      top: [{ ts: tsOf(1), user: SENDERS.A, text: 'root x' }],
      rootTs: tsOf(1),
      replies: [],
    })
    // The Y thread root is a non-member's post (R10: an excluded root).
    this.world.set(CHANNELS.Y, {
      top: [{ ts: tsOf(2), user: SENDERS.C, text: 'root y' }],
      rootTs: tsOf(2),
      replies: [],
    })
    this.world.set(CHANNELS.Z, { top: [], rootTs: '', replies: [] })
  }

  tick(): number {
    this.clock += 1
    return this.clock
  }

  async initialize(): Promise<void> {
    this.rpc = makeRpc(this)
    const host = new RPCClient(HOST)
    this.reader = new ChannelReader({
      rpcClient: {
        ...this.rpc,
        contextSenders: host.contextSenders.bind(host),
      } as NonNullable<ChannelReaderOptions['rpcClient']>,
      notificationDeliveryClient: null,
      adapters: new Map<string, ChannelAdapter>([
        [channelAdapterKey('slack', SLACK_CC), new SlackAdapter()],
      ]),
      channels: [SLACK_CC],
    })
    await this.reader.initializeAdapters(channelCredentials([SLACK_CC]))
    this.sendReply = vi.spyOn(this.reader, 'sendReply')
    // A job that starts while the channel has no adapter is skipped before the
    // read, as at the base (`provider_event_skipped_no_adapter`); record it.
    const lookup = this.reader as unknown as {
      adapterForMessage: (message: Message) => ChannelAdapter | undefined
    }
    const original = lookup.adapterForMessage.bind(this.reader)
    lookup.adapterForMessage = (message: Message) => {
      const adapter = original(message)
      if (!adapter) this.withoutAdapter.add(message.messageId)
      return adapter
    }
    // Each queue job runs `handleMessages`; its message ids attribute the
    // read the job makes to its hand-off (an edit shares the original ts).
    const jobs = this.reader as unknown as {
      handleMessages: (messages: Message[]) => Promise<void>
    }
    const handleMessages = jobs.handleMessages.bind(this.reader)
    jobs.handleMessages = (messages: Message[]) =>
      this.job.run(
        messages.map(message => message.messageId),
        () => handleMessages(messages)
      )
  }

  readonly withoutAdapter = new Set<string>()

  get internals(): {
    adapters: Map<string, ChannelAdapter>
    conversationQueues: Map<string, unknown>
    processedProviderEvents: Map<string, unknown>
  } {
    return this.reader as unknown as Real['internals']
  }

  liveSlackAdapter(): SlackAdapter | null {
    for (const adapter of this.internals.adapters.values()) {
      if (adapter instanceof SlackAdapter) return adapter
    }
    return null
  }

  /** Retires the current connection: its WebClients and its adapter. */
  retireConnection(): void {
    for (let id = 0; id < slack.nextInstanceId; id += 1) this.retiredInstances.add(id)
    const adapter = this.liveSlackAdapter()
    if (adapter) this.retiredAdapters.add(adapter)
  }

  deliver(handoff: Handoff): void {
    const body: SlackMessageHandoff = {
      kind: 'slack.message',
      content: `q${handoff.seq}${handoff.editTs ? ' edited' : ''}`,
      providerUserId: SENDERS[handoff.sender],
      providerWorkspaceId: 'T123',
      providerChannelId: CHANNELS[handoff.channel],
      providerEventId: handoff.eventId,
      providerMessageTs: handoff.ts,
      ...(handoff.editTs ? { providerMessageEditTs: handoff.editTs } : {}),
      threadTs: handoff.threadTs,
      responseThreadTs: null,
      providerTarget: PROVIDER_TARGET,
      mentionedTargetBot: handoff.mentioned,
    }
    this.responses.push(
      this.reader.handleSlackHandoff(body).then(response => {
        handoff.response = response
      })
    )
  }

  /** The observer around the real `readSlackContext`. */
  async observe(
    input: SlackContextReadInput,
    sources: SlackContextReadSources,
    lookUpNames: SlackNameLookup,
    realRead: RealReadSlackContext
  ): Promise<SlackContextReadResult> {
    const jobMessageIds = this.job.getStore() ?? []
    if (jobMessageIds.length !== 1) {
      this.violations.push(`read in a job of ${jobMessageIds.length} messages`)
    }
    // A Slack retry carries the messageId of the hand-off it repeats.
    const handoff = this.model.handoffs.find(entry => entry.messageId === jobMessageIds[0])
    if (!handoff) {
      this.violations.push(`read for an unknown message ${String(jobMessageIds[0])}`)
    } else if (
      input.channelId !== CHANNELS[handoff.channel] ||
      input.messageTs !== handoff.ts ||
      input.inboundThreadTs !== handoff.threadTs
    ) {
      // S-e: the read input is the hand-off's own conversation and message.
      this.violations.push(
        `S-e read of ${input.channelId} ${input.messageTs} for hand-off ${handoff.messageId}`
      )
    }
    const read: ReadRecord = {
      id: this.nextReadId++,
      input,
      handoff,
      requests: [],
      classifications: [],
      lookupStart: null,
      lookups: [],
      adapterRetiredAtStart: null,
      allowlistVersionAtStart: this.model.allowlistVersion,
      startedAt: this.tick(),
    }
    this.reads.push(read)
    const result = await this.als.run(read, () => realRead(input, sources, lookUpNames))
    read.result = result
    read.endedAt = this.tick()
    return result
  }

  /** Records which adapter a read uses (the job holds it, R51). */
  noteAdapter(adapter: unknown): void {
    const read = this.als.getStore()
    if (!read) {
      this.violations.push('adapter read method called outside a context read')
      return
    }
    if (read.adapterRetiredAtStart === null) {
      read.adapterRetiredAtStart = this.retiredAdapters.has(adapter)
    }
  }

  pagesFor(read: ReadRecord, method: 'history' | 'replies'): unknown[][] {
    const channel = this.world.get(read.input.channelId)
    if (!channel) throw new Error(`S25 world has no channel ${read.input.channelId}`)
    const chunks = <T>(list: T[], size: number): T[][] => {
      const out: T[][] = []
      for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
      return out.length > 0 ? out : [[]]
    }
    const copy = (message: WorldMessage) => ({ ...message })
    if (method === 'history') {
      return chunks([...channel.top].reverse().map(copy), this.historyPageSize)
    }
    const root = channel.top.find(message => message.ts === channel.rootTs)!
    return chunks(channel.replies.map(copy), this.pageSize).map((chunk, index) =>
      index === 0 || this.model.rootRepeat ? [copy(root), ...chunk] : chunk
    )
  }

  /** The Slack Web API fake (conversations.history / conversations.replies). */
  slackRead(instanceId: number, method: 'history' | 'replies', rawArgs: unknown): Promise<unknown> {
    const args = rawArgs as SlackRequest['args']
    const read = this.als.getStore()
    if (!read) {
      this.violations.push(`Slack ${method} outside a context read`)
      return Promise.reject(new Error('S25: Slack read outside a context read'))
    }
    let session: Session
    let page: number
    if (!args.cursor) {
      session = { id: this.nextSessionId++, pages: this.pagesFor(read, method) }
      this.sessions.set(session.id, session)
      page = 0
    } else {
      const [sessionId, pageText] = args.cursor.split(':')
      const found = this.sessions.get(Number(sessionId))
      if (!found) throw new Error(`S25 unknown cursor ${args.cursor}`)
      if (!read.requests.some(request => request.session === found)) {
        this.violations.push(`read ${read.id} used the cursor of another read`)
      }
      session = found
      page = Number(pageText)
    }
    const request: SlackRequest = {
      method,
      args,
      instanceId,
      session,
      page,
      resolved: false,
    }
    read.requests.push(request)
    const fault = read.handoff?.fault ?? 'none'
    return this.s.schedule(Promise.resolve(), `slack ${method} r${read.id} p${page}`).then(() => {
      request.resolved = true
      request.retiredAtResolve = this.retiredInstances.has(instanceId)
      if (page === 0 && fault === 'pageRateLimited') {
        request.rejected = 'rate_limited'
        throw Object.assign(new Error('rate limited'), {
          code: 'slack_webapi_rate_limited_error',
        })
      }
      if (page === 0 && fault === 'pageNotInChannel') {
        request.rejected = 'not_in_channel'
        throw Object.assign(new Error('An API error occurred: not_in_channel'), {
          code: 'slack_webapi_platform_error',
          data: { ok: false, error: 'not_in_channel' },
        })
      }
      const messages = [...session.pages[page]!]
      const next = page + 1 < session.pages.length ? `${session.id}:${page + 1}` : null
      const cursor = next ? { response_metadata: { next_cursor: next } } : {}
      if (page === 0 && fault === 'messagesMissing') {
        // R71 (b): `ok: true` without a `messages` array.
        request.malformed = true
        request.served = []
        return { ok: true, ...cursor }
      }
      if (page === 0 && fault === 'tsMissing') {
        // R71 (c): a message without a string `ts`.
        request.malformed = true
        messages.push({ user: SENDERS[read.handoff!.sender], text: 'a message without ts' })
      }
      if (page === 0 && fault === 'textMissing') {
        // R71 (a): a file-only message without `text`, read with empty text.
        messages.push({ ts: `1764000000.${String(read.id).padStart(6, '0')}`, user: SENDERS.A })
      }
      request.served = messages
      return { ok: true, messages, ...cursor }
    })
  }

  /** Records a `readUserAccounts` call and the read client it starts on. */
  noteLookup(adapter: SlackAdapter, ids: readonly string[]): void {
    const read = this.als.getStore()
    if (!read) {
      this.violations.push('user lookup outside a context read')
      return
    }
    if (read.lookupStart) this.violations.push(`read ${read.id}: two user lookups`)
    const client = (adapter as unknown as { readClient: { instanceId: number } | null }).readClient
    read.lookupStart = { at: this.tick(), ids: [...ids], instanceId: client?.instanceId ?? null }
  }

  /** The Slack Web API fake of `users.info` (X-M12). */
  slackUser(instanceId: number, rawArgs: unknown): Promise<unknown> {
    const userId = (rawArgs as { user: string }).user
    const read = this.als.getStore()
    if (!read) {
      this.violations.push('users.info outside a context read')
      return Promise.reject(new Error('S25: users.info outside a context read'))
    }
    const lookup: UserLookup = { userId, instanceId, resolved: false }
    read.lookups.push(lookup)
    return this.s.schedule(Promise.resolve(), `users.info r${read.id} ${userId}`).then(() => {
      lookup.resolved = true
      lookup.resolvedAt = this.tick()
      lookup.retiredAtResolve = this.retiredInstances.has(instanceId)
      const account = ACCOUNTS[userId]
      if (!account) throw new Error(`S25 users.info of an unknown sender ${userId}`)
      if (account === 'user_not_found') {
        throw Object.assign(new Error('An API error occurred: user_not_found'), {
          code: 'slack_webapi_platform_error',
          data: { ok: false, error: 'user_not_found' },
        })
      }
      return {
        ok: true,
        user: { id: userId, name: 'someone', deleted: false, is_bot: false, ...account },
      }
    })
  }

  /** The Host HTTP fake of the classification route (X11/X12). */
  async hostFetch(url: string, init: RequestInit): Promise<Response> {
    if (url !== CONTEXT_SENDERS_URL) throw new Error(`S25 unexpected fetch ${url}`)
    const read = this.als.getStore()
    const body = JSON.parse(String(init.body)) as { senderIds: string[] }
    if (!read) {
      this.violations.push('classification outside a context read')
      return new Response('{}', { status: 500 })
    }
    const members = [SENDERS.A, ...(this.model.allowB ? [SENDERS.B] : [])]
    const fault = read.handoff?.fault ?? 'none'
    const status = fault === 'classify404' ? 404 : fault === 'classify500' ? 500 : 200
    const classification: Classification = {
      senderIds: body.senderIds,
      // R52: the answer is the allowlist at this call.
      members,
      allowlistVersion: this.model.allowlistVersion,
      status,
      resolved: false,
    }
    read.classifications.push(classification)
    const answer = contextSendersAnswer(body.senderIds, {
      members,
      thisBot: 'U0THISBOT01',
      evenfireBots: [],
      readableExternalBots: [POSTERS.allowlisted],
    })
    await this.s.schedule(Promise.resolve(), `classify r${read.id}`)
    classification.resolved = true
    return new Response(status === 200 ? JSON.stringify(answer) : '{}', { status })
  }
}

function makeRpc(real: Real) {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async (message: Message) =>
      real.s.schedule(Promise.resolve(), `forward ${message.messageId}`).then(() => ({
        success: true,
        status: 'completed' as const,
        response: 'ok',
      }))
    ),
    getBaseUrl: vi.fn(() => HOST),
    getTaskResult: vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'ok',
    })),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({ ok: true as const, accountId: 'a1' })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    ingestChannelAttachment: vi.fn(async () => {
      throw new Error('S25 sends no attachments')
    }),
  }
}

// ------------------------------------------------------------ the reference

/** What the reference saw of one read's user lookup (C-UI1 coverage). */
interface LookupFacts {
  unresolved: number
  uncached: number
}

/** What one reference evaluation saw, for the coverage counts. */
interface ReadFacts {
  lookup: LookupFacts | null
  /** The channel had more history pages than a read requests (R3-L1). */
  historyCapped: boolean
}

/** R3-L1: a channel read whose channel has more pages than one read requests. */
function pastHistoryCap(read: ReadRecord): boolean {
  const session = read.requests[0]?.session
  return (
    read.input.kind === 'channel' &&
    session !== undefined &&
    session.pages.length > SLACK_CONTEXT_HISTORY_MAX_PAGES
  )
}

function reference(
  real: Real,
  read: ReadRecord,
  violations: string[],
  facts: ReadFacts = { lookup: null, historyCapped: false }
): Expected {
  const tag = `read ${read.id} (${read.input.channelId} ${read.input.messageTs})`
  for (const [index, request] of read.requests.entries()) {
    if (!request.resolved) {
      violations.push(`${tag}: request ${index} unresolved at rest`)
      return { kind: 'reply', reason: 'slack_unavailable' }
    }
    // S-e: a read reads only the channel (and thread) of its hand-off.
    if (request.args.channel !== read.input.channelId) {
      violations.push(`S-e ${tag}: request to ${request.args.channel}`)
    }
    if (request.method === 'replies') {
      if (read.input.kind !== 'thread' || request.args.ts !== read.input.inboundThreadTs) {
        violations.push(`S-e ${tag}: replies of ${request.args.ts} for a ${read.input.kind} read`)
      }
    } else if (read.input.kind !== 'channel') {
      violations.push(`S-e ${tag}: history for a thread read`)
    }
    if (request.page !== index)
      violations.push(`C-a/C-b ${tag}: request ${index} asked page ${request.page}`)
    const failed: SlackContextReadFailureReason | null =
      request.rejected ??
      (request.retiredAtResolve ? 'slack_unavailable' : null) ??
      (request.malformed ? 'slack_unavailable' : null)
    if (failed) {
      // C-a/C-b: no call after a failed page.
      if (read.requests.length !== index + 1) {
        violations.push(`C-a/C-b ${tag}: ${read.requests.length} calls after a failure at ${index}`)
      }
      if (read.classifications.length !== 0) violations.push(`C-c ${tag}: classified a failed read`)
      return { kind: 'reply', reason: failed }
    }
  }
  if (read.requests.length === 0) {
    // R51: a job whose adapter was dropped before its first page.
    if (read.adapterRetiredAtStart !== true) {
      violations.push(`${tag}: no Slack call on a live adapter`)
    }
    return { kind: 'reply', reason: 'slack_unavailable' }
  }
  // C-a/C-b: one call per page Slack returns, to the page without a cursor
  // (no world here reaches N + 1 = 1001 messages).
  const session = read.requests[0]!.session
  // R3-L1: a channel read stops at the page cap and fails as a whole.
  const capped = pastHistoryCap(read)
  const pages = capped ? SLACK_CONTEXT_HISTORY_MAX_PAGES : session.pages.length
  if (read.requests.length !== pages) {
    violations.push(
      `C-a/C-b ${tag}: ${read.requests.length} calls for ${session.pages.length} pages`
    )
  }
  if (capped) {
    if (read.classifications.length !== 0) violations.push(`C-c ${tag}: classified a capped read`)
    facts.historyCapped = true
    return { kind: 'reply', reason: 'slack_unavailable' }
  }

  const served = read.requests.flatMap(request => request.served as SlackContextRawMessage[])
  const seen = new Set<string>()
  let root: SlackContextRawMessage | null = null
  const others: SlackContextRawMessage[] = []
  if (read.input.kind === 'thread') {
    for (const message of served) {
      if (message.ts === read.input.messageTs || seen.has(message.ts)) continue
      seen.add(message.ts)
      if (message.ts === read.input.inboundThreadTs) root = message
      else others.push(message)
    }
  } else {
    for (const message of served) {
      if (message.ts !== read.input.messageTs) others.push(message)
    }
    others.reverse()
  }
  const candidates = [
    ...new Set([...(root ? [root] : []), ...others].map(message => message.user as string)),
  ]
  // C-c: one classification call when there is a candidate, none otherwise.
  if (read.classifications.length !== (candidates.length > 0 ? 1 : 0)) {
    violations.push(
      `C-c ${tag}: ${read.classifications.length} classification calls for ${candidates.length} candidates`
    )
  }
  let members = new Set<string>()
  const classification = read.classifications[0]
  if (classification) {
    if (!classification.resolved) violations.push(`${tag}: classification unresolved at rest`)
    if ([...classification.senderIds].sort().join(',') !== [...candidates].sort().join(',')) {
      violations.push(`${tag}: classification sent ${classification.senderIds.join(',')}`)
    }
    if (classification.status === 404) return { kind: 'reply', reason: 'host_upgrading' }
    if (classification.status !== 200) {
      if (read.lookupStart)
        violations.push(`${tag}: looked up users after a refused classification`)
      return { kind: 'reply', reason: 'sender_check_unavailable' }
    }
    members = new Set(classification.members)
  }
  // The Host allowlist of external bots in this fake: classified, never looked up.
  const allowlisted = new Set<string>(classification ? [POSTERS.allowlisted] : [])
  // X-M12: one lookup for the senders control-api left unclassified, none
  // when there is none; each id is asked unless an earlier answer on the
  // same read client was kept (the adapter's cache). C-UI1: the ids are given
  // with the root's sender first, then newest first (by each sender's newest
  // message), and at most LOOKUP_CAP uncached ones are asked, in that order.
  const rootFirst = new Set<string>()
  if (root) rootFirst.add(root.user as string)
  for (let index = others.length - 1; index >= 0; index -= 1) {
    rootFirst.add(others[index]!.user as string)
  }
  const unresolved = [...rootFirst].filter(id => !members.has(id) && !allowlisted.has(id))
  const workspaceMembers = new Set<string>()
  if (unresolved.length === 0) {
    if (read.lookupStart || read.lookups.length > 0) {
      violations.push(`${tag}: looked up users with every sender classified`)
    }
  } else {
    const start = read.lookupStart
    if (!start || start.ids.join(',') !== unresolved.join(',')) {
      violations.push(`${tag}: user lookup of ${start?.ids.join(',')} for ${unresolved.join(',')}`)
      return { kind: 'reply', reason: 'slack_unavailable' }
    }
    if (start.instanceId === null) {
      // R51: the adapter was dropped before the lookup.
      if (read.lookups.length !== 0) violations.push(`${tag}: users.info on a dropped adapter`)
      return { kind: 'reply', reason: 'slack_unavailable' }
    }
    const kept = (id: string) =>
      real.reads.some(
        other =>
          other !== read &&
          other.lookups.some(
            lookup =>
              lookup.userId === id &&
              lookup.instanceId === start.instanceId &&
              lookup.resolved &&
              !lookup.retiredAtResolve &&
              lookup.resolvedAt! < start.at
          )
      )
    const uncached = unresolved.filter(id => !kept(id))
    const misses = uncached.slice(0, LOOKUP_CAP)
    facts.lookup = { unresolved: unresolved.length, uncached: uncached.length }
    // Calls go out in the order given. A failed lookup stops new calls, so a
    // read whose lookup failed asked a prefix of the misses; any other asked
    // them all.
    const asked = read.lookups.map(lookup => lookup.userId)
    const lookupFailed = read.lookups.some(lookup => lookup.retiredAtResolve)
    const prefix = misses.slice(0, asked.length)
    if (asked.join(',') !== prefix.join(',') || (!lookupFailed && asked.length !== misses.length)) {
      violations.push(`${tag}: users.info for ${asked.join(',')}, expected ${misses.join(',')}`)
    }
    for (const lookup of read.lookups) {
      if (!lookup.resolved) {
        violations.push(`${tag}: users.info unresolved at rest`)
        return { kind: 'reply', reason: 'slack_unavailable' }
      }
      if (lookup.instanceId !== start.instanceId) {
        violations.push(`${tag}: users.info on client ${lookup.instanceId}`)
      }
    }
    if (read.lookups.some(lookup => lookup.retiredAtResolve)) {
      return { kind: 'reply', reason: 'slack_unavailable' }
    }
    // A sender is answered when it was cached or asked; one past the cap is
    // not, and is excluded on this read.
    const answered = new Set([...unresolved.filter(id => kept(id)), ...misses])
    for (const id of answered) {
      if (fullMemberOfT123(id)) workspaceMembers.add(id)
    }
  }
  const authorOf = (
    message: SlackContextRawMessage
  ): 'member' | 'workspace_member' | 'external_bot' | null => {
    const user = message.user as string
    if (members.has(user)) return 'member'
    if (allowlisted.has(user)) {
      return typeof message.bot_id === 'string' && message.bot_id.length > 0 ? 'external_bot' : null
    }
    return workspaceMembers.has(user) ? 'workspace_member' : null
  }
  const entry = (message: SlackContextRawMessage, isRoot: boolean): UnnamedMessage => ({
    ts: message.ts,
    author: authorOf(message)!,
    authorId: message.user as string,
    text: typeof message.text === 'string' ? message.text : '',
    ...(isRoot ? { root: true as const } : {}),
  })
  const kept: UnnamedMessage[] = []
  let omittedOutside = 0
  const included = (message: SlackContextRawMessage) => authorOf(message) !== null
  if (root) {
    if (included(root)) kept.push(entry(root, true))
    else omittedOutside += 1
  }
  for (const message of others) {
    if (included(message)) kept.push(entry(message, false))
    else omittedOutside += 1
  }
  return {
    kind: 'forward',
    body: {
      kind: 'slack.context.v1',
      scope: read.input.kind,
      messages: kept,
      omittedOutside,
      omittedEarlier: 0,
    },
  }
}

function providerEventKey(eventId: string): string {
  return `provider:${PROVIDER_TARGET.communicationChannelNamespace}/${PROVIDER_TARGET.communicationChannelName}:${eventId}`
}

function violationsAtRest(real: Real, coverage: Coverage): string[] {
  const violations = [...real.violations]
  const forwards = (real.rpc.sendMessage.mock.calls as unknown as Array<[Message]>).map(
    call => call[0]
  )
  const m11 = (real.sendReply.mock.calls as unknown as Array<[Message, string]>).filter(call =>
    String(call[1]).startsWith(M11_PREFIX)
  )
  const processed = real.internals.processedProviderEvents
  for (const handoff of real.model.handoffs) {
    const tag = `hand-off ${handoff.eventId} (${handoff.messageId})`
    const ownForwards = forwards.filter(message => message.messageId === handoff.messageId)
    const ownReplies = m11.filter(([message]) => message.messageId === handoff.messageId)
    const ownReads = real.reads.filter(read => read.handoff === handoff)
    if (!handoff.response) {
      violations.push(`${tag}: no hand-off response at rest`)
      continue
    }
    if (!handoff.response.ok) {
      if (ownReads.length + ownForwards.length + ownReplies.length !== 0) {
        violations.push(`${tag}: refused but processed`)
      }
      continue
    }
    if (
      ownReads.length === 0 &&
      ownForwards.length === 0 &&
      real.withoutAdapter.has(handoff.messageId)
    ) {
      // The job started while the channel had no adapter (a Shutdown before
      // it ran) and was skipped before any read, as at the base
      // (`provider_event_skipped_no_adapter`): no M-11 reply either.
      if (ownReplies.length !== 0) violations.push(`${tag}: skipped without an adapter but replied`)
      coverage.skipped += 1
      continue
    }
    if (!handoff.reads) {
      // L2: forwarded as at the base, never read.
      if (ownReads.length !== 0) violations.push(`L2 ${tag}: read ${ownReads.length} times`)
      if (ownForwards.length !== 1 || ownForwards[0]!.channelContext !== undefined) {
        violations.push(
          `L2 ${tag}: ${ownForwards.length} forwards, context ${String(ownForwards[0]?.channelContext !== undefined)}`
        )
      }
      if (ownReplies.length !== 0) violations.push(`L2 ${tag}: M-11 reply`)
      coverage.l2 += 1
      if (!handoff.mentioned && handoff.channel !== 'D') coverage.l2Channel += 1
      continue
    }
    if (ownReads.length !== 1) {
      violations.push(`L1 ${tag}: ${ownReads.length} reads`)
      continue
    }
    const read = ownReads[0]!
    const expectedKind = handoff.threadTs && handoff.threadTs !== handoff.ts ? 'thread' : 'channel'
    if (read.input.kind !== expectedKind || read.input.channelId !== CHANNELS[handoff.channel]) {
      violations.push(`${tag}: read ${read.input.kind} of ${read.input.channelId}`)
    }
    if (read.endedAt === undefined) violations.push(`${tag}: read still running at rest`)
    const facts: ReadFacts = { lookup: null, historyCapped: false }
    const expected = reference(real, read, violations, facts)
    if (facts.historyCapped) coverage.historyCapped += 1
    if (expected.kind === 'forward') {
      // L1 forward half; S-a through the exact body.
      if (ownReplies.length !== 0) violations.push(`L1 ${tag}: M-11 reply on a good read`)
      if (ownForwards.length !== 1) {
        violations.push(`L1 ${tag}: ${ownForwards.length} forwards`)
      } else {
        const body = handoff.mentioned ? expected.body : { ...expected.body, unmentioned: true }
        if (!isDeepStrictEqual(withoutNames(ownForwards[0]!.channelContext), body)) {
          violations.push(
            `S-a ${tag}: body ${JSON.stringify(ownForwards[0]!.channelContext)} != ${JSON.stringify(body)}`
          )
        }
        // B, unlinked, is a full workspace member (X-M12); these never are.
        const excluded = new Set<string>([
          SENDERS.C,
          POSTERS.ultraGuest,
          POSTERS.connect,
          POSTERS.deleted,
          POSTERS.bot,
          POSTERS.notFound,
        ])
        const forwarded = ownForwards[0]!.channelContext?.messages ?? []
        if (forwarded.some(m => excluded.has(m.authorId))) {
          violations.push(`S-a ${tag}: an excluded sender's text was forwarded`)
        }
        if (
          forwarded.some(m => m.authorId === POSTERS.allowlisted && m.author !== 'external_bot')
        ) {
          violations.push(`S-a ${tag}: an allowlisted id's post without bot_id was forwarded`)
        }
      }
      coverage.forwards += 1
      if (!handoff.mentioned) coverage.unmentionedForwards += 1
      if (read.classifications.length === 0) coverage.noCandidates += 1
      if (expected.body.messages.some(message => message.author === 'workspace_member')) {
        coverage.workspaceMember += 1
      }
      if (expected.body.messages.some(message => message.author === 'external_bot')) {
        coverage.externalBotKept += 1
      }
      const lookup = facts.lookup
      if (lookup && lookup.uncached < lookup.unresolved) coverage.lookupCacheHits += 1
      if (lookup && lookup.uncached > LOOKUP_CAP) coverage.capReached += 1
      if (lookup && lookup.uncached > LOOKUP_CAP && lookup.uncached < lookup.unresolved) {
        coverage.capReachedWithCache += 1
      }
      const servedMessages = read.requests.flatMap(
        request => request.served as SlackContextRawMessage[]
      )
      for (const kind of Object.keys(POSTERS) as PosterKind[]) {
        if (servedMessages.some(message => message.user === POSTERS[kind])) {
          coverage.posterKinds.add(kind)
        }
      }
      if (
        servedMessages.some(
          message => message.user === POSTERS.allowlisted && message.bot_id === undefined
        )
      ) {
        coverage.posterKinds.add('allowlistedWithoutBotId')
      }
      if (
        read.requests.some(request =>
          (request.served as SlackContextRawMessage[]).some(message => message.text === undefined)
        )
      ) {
        coverage.r71 += 1
      }
      if (
        read.input.kind === 'thread' &&
        read.requests.some(
          request =>
            request.page > 0 &&
            (request.served as SlackContextRawMessage[]).some(
              message => message.ts === read.input.inboundThreadTs
            )
        )
      ) {
        coverage.r72 += 1
      }
      if (
        read.classifications[0] &&
        read.classifications[0].allowlistVersion !== read.allowlistVersionAtStart
      ) {
        coverage.r52 += 1
      }
    } else {
      // L1 reply half, S-c, C-d.
      if (ownForwards.length !== 0) violations.push(`S-c ${tag}: forwarded after a failed read`)
      if (ownReplies.length !== 1) {
        violations.push(`C-d ${tag}: ${ownReplies.length} M-11 replies`)
      } else if (
        ownReplies[0]![1] !== slackContextFailureReplyText(expected.reason, handoff.mentioned)
      ) {
        violations.push(`L1 ${tag}: reply ${ownReplies[0]![1]} for ${expected.reason}`)
      }
      if (!processed.has(providerEventKey(handoff.eventId))) {
        violations.push(`L1 ${tag}: event not marked processed`)
      }
      if (read.result?.ok !== false || read.result.reason !== expected.reason) {
        violations.push(
          `${tag}: read result ${JSON.stringify(read.result && { ok: read.result.ok })}`
        )
      }
      coverage.replies.add(expected.reason)
      if (!handoff.mentioned) coverage.unmentionedReplies += 1
      if (
        read.requests.some(request => request.retiredAtResolve && !request.rejected) ||
        (read.requests.length === 0 && read.adapterRetiredAtStart) ||
        // X-M12: the connection was dropped before or during the user lookup.
        read.lookupStart?.instanceId === null ||
        read.lookups.some(lookup => lookup.retiredAtResolve)
      ) {
        coverage.r51 += 1
      }
    }
  }

  // R48: the reads of one conversation key (channel, sender) never overlap.
  const byKey = new Map<string, ReadRecord[]>()
  for (const read of real.reads) {
    if (!read.handoff) continue
    const key = `${read.input.channelId}|${read.handoff.sender}`
    byKey.set(key, [...(byKey.get(key) ?? []), read])
  }
  for (const [key, reads] of byKey) {
    for (let i = 1; i < reads.length; i += 1) {
      const before = reads[i - 1]!
      const after = reads[i]!
      if (before.endedAt === undefined || after.startedAt < before.endedAt) {
        violations.push(`R48 ${key}: read ${after.id} started before read ${before.id} ended`)
      }
      if (after.handoff!.deliveredAt < before.endedAt!) coverage.r48 += 1
    }
  }
  // R48/R73: a read whose Slack pages all arrived holds every message of its
  // conversation that was posted before it started, except its own. A read that
  // stopped at the history page cap forwards nothing, so it holds nothing here.
  for (const read of real.reads) {
    if (!read.handoff || read.requests.length === 0 || pastHistoryCap(read)) continue
    if (read.requests.some(r => r.rejected || r.retiredAtResolve || r.malformed || !r.resolved))
      continue
    const served = new Set(
      read.requests.flatMap(request => (request.served as SlackContextRawMessage[]).map(m => m.ts))
    )
    for (const other of real.model.handoffs) {
      if (
        other.editTs ||
        other.channel !== read.handoff.channel ||
        other.ts === read.input.messageTs ||
        other.deliveredAt > read.startedAt ||
        CHANNELS[other.channel].startsWith('D')
      ) {
        continue
      }
      const sameScope =
        read.input.kind === 'thread'
          ? other.threadTs === read.input.inboundThreadTs
          : other.threadTs === null
      if (sameScope && !served.has(other.ts)) {
        violations.push(`R48 read ${read.id}: message ${other.ts} posted before it is missing`)
      }
    }
  }
  // R49: reads of different senders in one channel ran at the same time.
  for (const a of real.reads) {
    for (const b of real.reads) {
      if (
        a.id < b.id &&
        a.handoff &&
        b.handoff &&
        a.input.channelId === b.input.channelId &&
        a.handoff.sender !== b.handoff.sender &&
        b.startedAt < (a.endedAt ?? Infinity)
      ) {
        coverage.r49 += 1
      }
    }
  }
  // R52: one sender set classified both before and after an allowlist change,
  // so a classification answer reused across reads would be seen.
  const membersBySenderSet = new Map<string, Set<string>>()
  for (const read of real.reads) {
    for (const classification of read.classifications) {
      if (!classification.resolved || classification.status !== 200) continue
      const senderSet = [...classification.senderIds].sort().join(',')
      const members = classification.members
        .filter(id => classification.senderIds.includes(id))
        .sort()
        .join(',')
      membersBySenderSet.set(
        senderSet,
        (membersBySenderSet.get(senderSet) ?? new Set<string>()).add(members)
      )
    }
  }
  for (const answers of membersBySenderSet.values()) {
    if (answers.size > 1) coverage.r52AcrossReads += 1
  }
  coverage.reads += real.reads.length
  return violations
}

// ------------------------------------------------------------- the commands

async function quiesce(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

async function rest(real: Real): Promise<void> {
  for (let i = 0; i < REST_ITERATIONS; i += 1) {
    await quiesce()
    if (real.s.count() > 0) {
      await real.s.waitOne()
      continue
    }
    if (real.internals.conversationQueues.size === 0) {
      await Promise.all(real.responses)
      await quiesce()
      if (real.s.count() === 0 && real.internals.conversationQueues.size === 0) return
    }
  }
  throw new Error(
    `S25 rest not reached: queues=${[...real.internals.conversationQueues.keys()].join(',')} scheduled=${real.s.count()}`
  )
}

type Cmd = fc.AsyncCommand<Model, Real>

class MentionCommand implements Cmd {
  constructor(
    readonly sender: SenderName,
    readonly channel: ChannelName,
    readonly mode: Mode,
    readonly fault: Fault,
    readonly mentioned: boolean
  ) {}

  check(model: Readonly<Model>): boolean {
    return !model.down
  }

  async run(model: Model, real: Real): Promise<void> {
    const seq = real.seq++
    const ts = tsOf(seq)
    const isDm = this.channel === 'D'
    // Z has no thread root: every message there is top level.
    const mode = this.channel === 'Z' ? 'top' : this.mode
    // The approval reader hands off no top-level channel message without a
    // mention; one is sent here to show that it would not start a read.
    const mentioned = this.mentioned
    const reads = !isDm && (mode === 'thread' || mentioned)
    let threadTs: string | null = null
    if (!isDm) {
      const world = real.world.get(CHANNELS[this.channel])!
      const message = { ts, user: SENDERS[this.sender], text: `q${seq}` }
      if (mode === 'thread') {
        threadTs = world.rootTs
        world.replies.push(message)
      } else {
        world.top.push(message)
      }
    } else if (this.mode === 'thread') {
      threadTs = tsOf(3)
    }
    const handoff: Handoff = {
      seq,
      eventId: `ev${seq}`,
      channel: this.channel,
      sender: this.sender,
      ts,
      editTs: null,
      threadTs,
      mentioned,
      fault: reads ? this.fault : 'none',
      reads,
      messageId: ts,
      deliveredAt: real.tick(),
    }
    model.handoffs.push(handoff)
    real.deliver(handoff)
    await quiesce()
  }

  toString(): string {
    return `Mention(${this.sender},${this.channel},${this.mode},${this.fault},${this.mentioned})`
  }
}

/**
 * C-UI1: a top-level message without a hand-off, from a sender that never
 * mentions the bot. Posts and crowds stay at the top level: a thread of more
 * than SLACK_CONTEXT_THREAD_MAX_PAGES pages fails as `thread_too_long`, which
 * this reference does not model (one-message pages would reach it).
 */
class PostCommand implements Cmd {
  constructor(
    readonly kind: PosterKind,
    readonly channel: Exclude<ChannelName, 'D'>,
    readonly withBotId: boolean
  ) {}

  check(): boolean {
    return true
  }

  async run(_model: Model, real: Real): Promise<void> {
    const seq = real.seq++
    const world = real.world.get(CHANNELS[this.channel])!
    const message: WorldMessage = { ts: tsOf(seq), user: POSTERS[this.kind], text: `p${seq}` }
    // Only a bot posts with `bot_id`; the allowlisted id also posts without one.
    if (this.kind === 'allowlisted' && this.withBotId) message.bot_id = 'B0EXTBOT001'
    world.top.push(message)
  }

  toString(): string {
    return `Post(${this.kind},${this.channel},${this.withBotId})`
  }
}

/** C-UI1: `count` (51-60) distinct unknown full members post once each at the top level, oldest first. */
class CrowdCommand implements Cmd {
  constructor(
    readonly channel: Exclude<ChannelName, 'D'>,
    readonly count: number
  ) {}

  check(model: Readonly<Model>): boolean {
    return model.crowds < 2
  }

  async run(model: Model, real: Real): Promise<void> {
    model.crowds += 1
    const world = real.world.get(CHANNELS[this.channel])!
    for (const id of CROWD_IDS.slice(0, this.count)) {
      const seq = real.seq++
      world.top.push({ ts: tsOf(seq), user: id, text: `c${seq}` })
    }
  }

  toString(): string {
    return `Crowd(${this.channel},${this.count})`
  }
}

class EditCommand implements Cmd {
  constructor(readonly pick: number) {}

  check(model: Readonly<Model>): boolean {
    return !model.down && model.handoffs.some(h => h.reads && !h.editTs)
  }

  async run(model: Model, real: Real): Promise<void> {
    const originals = model.handoffs.filter(h => h.reads && !h.editTs)
    const original = originals[this.pick % originals.length]!
    const seq = real.seq++
    const editTs = tsOf(seq)
    const world = real.world.get(CHANNELS[original.channel])!
    for (const message of [...world.top, ...world.replies]) {
      if (message.ts === original.ts) message.text = `q${original.seq} edited`
    }
    const handoff: Handoff = {
      ...original,
      seq: original.seq,
      eventId: `ev${seq}`,
      editTs,
      fault: 'none',
      messageId: `${original.ts}:edited:${editTs}`,
      response: undefined,
      deliveredAt: real.tick(),
    }
    model.handoffs.push(handoff)
    real.deliver(handoff)
    await quiesce()
  }

  toString(): string {
    return `Edit(${this.pick})`
  }
}

class RetryCommand implements Cmd {
  constructor(readonly pick: number) {}

  check(model: Readonly<Model>): boolean {
    return !model.down && model.handoffs.length > 0
  }

  async run(model: Model, real: Real): Promise<void> {
    // R50: Slack sends the same event again; it is not a new hand-off.
    const original = model.handoffs[this.pick % model.handoffs.length]!
    model.retries += 1
    // A second read or outcome for the event fails the per-hand-off counts at rest.
    real.deliver({ ...original, response: undefined })
    await quiesce()
  }

  toString(): string {
    return `Retry(${this.pick})`
  }
}

class AllowlistCommand implements Cmd {
  check(): boolean {
    return true
  }

  async run(model: Model): Promise<void> {
    model.allowB = !model.allowB
    model.allowlistVersion += 1
  }

  toString(): string {
    return 'AllowlistToggle'
  }
}

class RootRepeatCommand implements Cmd {
  check(): boolean {
    return true
  }

  async run(model: Model): Promise<void> {
    model.rootRepeat = !model.rootRepeat
  }

  toString(): string {
    return 'RootRepeatToggle'
  }
}

class RebuildCommand implements Cmd {
  check(model: Readonly<Model>): boolean {
    return !model.down
  }

  async run(model: Model, real: Real): Promise<void> {
    // The rebuild restart() performs once its drain bound expires
    // (main.ts restart: shutdownAdapters, then initializeAdapters), with
    // reads in flight.
    model.rebuilds += 1
    real.retireConnection()
    await real.reader.shutdownAdapters()
    await real.reader.initializeAdapters(channelCredentials([SLACK_CC]))
    await quiesce()
  }

  toString(): string {
    return 'Rebuild'
  }
}

class ShutdownCommand implements Cmd {
  check(model: Readonly<Model>): boolean {
    return !model.down
  }

  async run(model: Model, real: Real): Promise<void> {
    model.down = true
    real.retireConnection()
    await real.reader.shutdownAdapters()
    await quiesce()
  }

  toString(): string {
    return 'Shutdown'
  }
}

class ReconnectCommand implements Cmd {
  check(model: Readonly<Model>): boolean {
    return model.down
  }

  async run(model: Model, real: Real): Promise<void> {
    await real.reader.initializeAdapters(channelCredentials([SLACK_CC]))
    model.down = false
    await quiesce()
  }

  toString(): string {
    return 'Reconnect'
  }
}

class ResolveCommand implements Cmd {
  constructor(readonly steps: number) {}

  check(): boolean {
    return true
  }

  async run(_model: Model, real: Real): Promise<void> {
    for (let i = 0; i < this.steps; i += 1) {
      if (real.s.count() === 0) break
      await real.s.waitOne()
      await quiesce()
    }
  }

  toString(): string {
    return `Resolve(${this.steps})`
  }
}

interface Coverage {
  runs: number
  reads: number
  forwards: number
  replies: Set<string>
  l2: number
  /** Of those, top-level channel messages without a mention. */
  l2Channel: number
  /** Forwarded and failed reads of thread replies without a mention. */
  unmentionedForwards: number
  unmentionedReplies: number
  skipped: number
  r48: number
  r49: number
  r50: number
  r51: number
  r52: number
  r72: number
  r71: number
  r52AcrossReads: number
  noCandidates: number
  workspaceMember: number
  lookupCacheHits: number
  externalBotKept: number
  /** Forwarded reads with more than LOOKUP_CAP uncached unresolved senders (C-UI1). */
  capReached: number
  /** Of those, reads where cached answers covered part of the senders. */
  capReachedWithCache: number
  /** Channel reads that stopped at SLACK_CONTEXT_HISTORY_MAX_PAGES (R3-L1). */
  historyCapped: number
  /** The poster kinds forwarded reads saw in their windows. */
  posterKinds: Set<string>
}

const senderArb = fc.constantFrom<SenderName>('A', 'B', 'C')
const mentionArb = fc
  .tuple(
    senderArb,
    fc.constantFrom<ChannelName>('X', 'X', 'Y', 'Z', 'D'),
    fc.constantFrom<Mode>('top', 'thread'),
    fc.constantFrom(...FAULTS),
    fc.boolean()
  )
  .map(args => new MentionCommand(...args) as Cmd)
/**
 * A member mentions the bot again in the X thread the run starts with: the
 * same sender set is classified again, before and after allowlist changes.
 */
const threadFollowUpArb = fc
  .tuple(fc.constantFrom<SenderName>('A', 'B'), fc.constantFrom(...FAULTS))
  .map(([sender, fault]) => new MentionCommand(sender, 'X', 'thread', fault, true) as Cmd)

const postArb = fc
  .tuple(
    fc.constantFrom<PosterKind>(...(Object.keys(POSTERS) as PosterKind[])),
    fc.constantFrom<Exclude<ChannelName, 'D'>>('X', 'Y', 'Z'),
    fc.boolean()
  )
  .map(args => new PostCommand(...args) as Cmd)
const crowdArb = fc
  .tuple(
    fc.constantFrom<Exclude<ChannelName, 'D'>>('X', 'Y', 'Z'),
    fc.integer({ min: LOOKUP_CAP + 1, max: CROWD_IDS.length })
  )
  .map(args => new CrowdCommand(...args) as Cmd)

const commandArbs = [
  threadFollowUpArb,
  mentionArb,
  mentionArb,
  mentionArb,
  postArb,
  postArb,
  crowdArb,
  fc.nat(20).map(pick => new EditCommand(pick) as Cmd),
  fc.nat(20).map(pick => new RetryCommand(pick) as Cmd),
  fc.constant(new AllowlistCommand() as Cmd),
  fc.constant(new AllowlistCommand() as Cmd),
  fc.constant(new RootRepeatCommand() as Cmd),
  fc.constant(new RebuildCommand() as Cmd),
  fc.constant(new ShutdownCommand() as Cmd),
  fc.constant(new ReconnectCommand() as Cmd),
  // Releases outnumber rebuilds and shutdowns, so most reads finish and
  // several reads of one run reach their classification call.
  fc.integer({ min: 1, max: 8 }).map(steps => new ResolveCommand(steps) as Cmd),
  fc.integer({ min: 1, max: 8 }).map(steps => new ResolveCommand(steps) as Cmd),
  fc.integer({ min: 1, max: 8 }).map(steps => new ResolveCommand(steps) as Cmd),
  fc.integer({ min: 1, max: 8 }).map(steps => new ResolveCommand(steps) as Cmd),
]

beforeEach(() => {
  slack.nextInstanceId = 0
})

afterEach(() => {
  observer.wrap = null
  slack.handler = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('S25 · Slack context read, model-based (R48-R52)', () => {
  it('C4 holds at rest for every sequence of C2 events and every promise order', async () => {
    const coverage: Coverage = {
      runs: 0,
      reads: 0,
      forwards: 0,
      replies: new Set(),
      l2: 0,
      l2Channel: 0,
      unmentionedForwards: 0,
      unmentionedReplies: 0,
      skipped: 0,
      r48: 0,
      r49: 0,
      r50: 0,
      r51: 0,
      r52: 0,
      r72: 0,
      r71: 0,
      r52AcrossReads: 0,
      noCandidates: 0,
      workspaceMember: 0,
      lookupCacheHits: 0,
      externalBotKept: 0,
      capReached: 0,
      capReachedWithCache: 0,
      historyCapped: 0,
      posterKinds: new Set(),
    }
    const originalReadHistory = SlackAdapter.prototype.readHistory
    const originalReadThread = SlackAdapter.prototype.readThread
    const originalReadUserAccounts = SlackAdapter.prototype.readUserAccounts
    let current: Real | null = null
    vi.spyOn(SlackAdapter.prototype, 'readUserAccounts').mockImplementation(function (
      this: SlackAdapter,
      ...args: Parameters<SlackAdapter['readUserAccounts']>
    ) {
      current!.noteLookup(this, args[0])
      return originalReadUserAccounts.apply(this, args)
    })
    vi.spyOn(SlackAdapter.prototype, 'readHistory').mockImplementation(function (
      this: SlackAdapter,
      ...args: Parameters<SlackAdapter['readHistory']>
    ) {
      current!.noteAdapter(this)
      return originalReadHistory.apply(this, args)
    })
    vi.spyOn(SlackAdapter.prototype, 'readThread').mockImplementation(function (
      this: SlackAdapter,
      ...args: Parameters<SlackAdapter['readThread']>
    ) {
      current!.noteAdapter(this)
      return originalReadThread.apply(this, args)
    })

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.integer({ min: 1, max: 3 }),
        // The fixed crowd read of Y passes SLACK_CONTEXT_HISTORY_MAX_PAGES with
        // pages of 2 messages and fits in it with pages of 4 or 8.
        fc.constantFrom(2, 4, 8),
        fc.boolean(),
        fc.boolean(),
        fc.commands(commandArbs, { maxCommands: 24, size: 'large' }),
        async (s, pageSize, historyPageSize, rootRepeat, readsEmptyChannel, commands) => {
          const model: Model = {
            handoffs: [],
            retries: 0,
            rebuilds: 0,
            down: false,
            allowB: true,
            allowlistVersion: 0,
            rootRepeat,
            crowds: 0,
          }
          slack.nextInstanceId = 0
          const real = new Real(s, model, pageSize, historyPageSize)
          current = real
          slack.handler = (instanceId, method, args) =>
            method === 'usersInfo'
              ? real.slackUser(instanceId, args)
              : real.slackRead(instanceId, method, args)
          observer.wrap = (input, sources, lookUpNames, realRead) =>
            real.observe(
              input as SlackContextReadInput,
              sources as SlackContextReadSources,
              lookUpNames as SlackNameLookup,
              realRead as RealReadSlackContext
            )
          vi.stubGlobal('fetch', (url: string, init: RequestInit) => real.hostFetch(url, init))
          await real.initialize()
          // Every run reads at least once (the witness of S25): a channel read,
          // and a thread read over two replies, so a run with one-message pages
          // and the root repeated reaches R72. B's reply puts B in every later
          // read of that thread, so an allowlist change between two of them
          // shows which answer each read used (R52).
          await new MentionCommand('A', 'X', 'top', 'none', true).run(model, real)
          await new MentionCommand('B', 'X', 'thread', 'none', false).run(model, real)
          await new MentionCommand('A', 'X', 'thread', 'none', true).run(model, real)
          // Only Z starts empty, so only its first message reads a channel with
          // nobody to classify. The random commands do not always send one.
          if (readsEmptyChannel) {
            await new MentionCommand('A', 'Z', 'top', 'none', true).run(model, real)
          }
          // C-UI1: every poster kind posts in Y and a read caches their
          // answers; then a crowd of more than 50 unknown full members posts
          // and Y is read again, so that read mixes cached and uncached
          // senders past the cap (cached answers do not count against it).
          for (const kind of Object.keys(POSTERS) as PosterKind[]) {
            await new PostCommand(kind, 'Y', true).run(model, real)
          }
          await new PostCommand('allowlisted', 'Y', false).run(model, real)
          await new MentionCommand('A', 'Y', 'top', 'none', true).run(model, real)
          await rest(real)
          await new CrowdCommand('Y', LOOKUP_CAP + 5).run(model, real)
          await new MentionCommand('A', 'Y', 'top', 'none', true).run(model, real)
          await fc.asyncModelRun(() => ({ model, real }), commands)
          await rest(real)
          const violations = violationsAtRest(real, coverage)
          expect(violations).toEqual([])
          expect(real.reads.length).toBeGreaterThanOrEqual(1)
          coverage.r50 += model.retries
          coverage.runs += 1
        }
      ),
      { numRuns: RUNS, ...(SEED === undefined ? {} : { seed: SEED }) }
    )

    // Liveness of the conditional checks across the runs.
    expect(coverage.runs).toBe(RUNS)
    expect(coverage.forwards).toBeGreaterThan(0)
    expect(coverage.l2).toBeGreaterThan(0)
    expect(coverage.l2Channel).toBeGreaterThan(0)
    expect(coverage.unmentionedForwards).toBeGreaterThan(0)
    expect(coverage.unmentionedReplies).toBeGreaterThan(0)
    expect(coverage.r48).toBeGreaterThan(0)
    expect(coverage.r49).toBeGreaterThan(0)
    expect(coverage.r50).toBeGreaterThan(0)
    expect(coverage.r51).toBeGreaterThan(0)
    expect(coverage.r52).toBeGreaterThan(0)
    expect(coverage.r72).toBeGreaterThan(0)
    expect(coverage.r71).toBeGreaterThan(0)
    expect(coverage.r52AcrossReads).toBeGreaterThan(0)
    expect(coverage.noCandidates).toBeGreaterThan(0)
    expect(coverage.workspaceMember).toBeGreaterThan(0)
    expect(coverage.lookupCacheHits).toBeGreaterThan(0)
    // C-UI1: the kind rules and the cap were exercised.
    expect(coverage.externalBotKept).toBeGreaterThan(0)
    expect(coverage.capReached).toBeGreaterThan(0)
    expect(coverage.capReachedWithCache).toBeGreaterThan(0)
    expect(coverage.historyCapped).toBeGreaterThan(0)
    expect([...coverage.posterKinds].sort()).toEqual(
      [...Object.keys(POSTERS), 'allowlistedWithoutBotId'].sort()
    )
    expect([...coverage.replies].sort()).toEqual(
      [
        'host_upgrading',
        'not_in_channel',
        'rate_limited',
        'sender_check_unavailable',
        'slack_unavailable',
      ].sort()
    )
  }, 300_000)
})
