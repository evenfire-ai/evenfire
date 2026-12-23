import { afterEach, describe, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../channels/slack'
import { config } from '../config'
import type {
  SlackEnrollmentHandoff,
  SlackMessageHandoff,
  TeamsMessageHandoff,
} from '../handoffServer'
import { AUTHORIZATION_UNAVAILABLE_NOTICE, ChannelReader } from '../main'
import type { ProgressStreamOptions } from '../progressClient'
import { RPCClient } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/** One progress stream the reader opened for an async task. */
type ProgressRun = { options: ProgressStreamOptions; closed: boolean }
const progressRuns = vi.hoisted((): ProgressRun[] => [])

// mcp-host's task progress stream (SSE) is the third boundary. As in
// test/asyncProgressApprovalFlow.test.ts, each stream the reader opens is
// recorded, and the test fires its events.
vi.mock('../progressClient', () => ({
  createProgressStream: (options: ProgressStreamOptions) => {
    const run: ProgressRun = { options, closed: false }
    progressRuns.push(run)
    return {
      close: () => {
        run.closed = true
      },
      get steps() {
        return []
      },
    }
  },
}))

// The fakes are the mcp-host HTTP boundary (global fetch, answered by
// FakeMcpHost), its progress stream (above) and the provider adapter.
// ChannelReader and RPCClient are real.
const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`
const TARGET = 'slack-a'
/** The CommunicationChannel the Slack hand-offs name, and the key of its adapter. */
const SLACK_CC = adapterTestChannel('slack', TARGET)
const SLACK_ADAPTER_KEY = channelAdapterKey('slack', SLACK_CC)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  // Every task a test started is finished by the test, so no result poll of
  // a run outlives it.
  const open = progressRuns.filter(run => !run.closed).map(run => run.options.taskId)
  progressRuns.length = 0
  if (open.length > 0) throw new Error(`progress streams left open: ${open.join(', ')}`)
})

/**
 * Fires the mcp-host `terminal` event (status completed) on every open
 * stream, in the order they were opened, and waits for each run to deliver.
 * Returns the task ids it finished.
 */
async function completeRuns(): Promise<string[]> {
  const finished: string[] = []
  for (const run of progressRuns.filter(candidate => !candidate.closed)) {
    await run.options.onTerminal({ taskId: run.options.taskId, status: 'completed' })
    finished.push(run.options.taskId)
  }
  expect(progressRuns.filter(run => !run.closed)).toEqual([])
  return finished
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type McpHostRequest = { path: string; async: boolean; body: unknown }

const TASK_RESPONSE = 'done'

class FakeMcpHost {
  readonly requests: McpHostRequest[] = []
  private tasksCreated = 0
  authorize: () => Promise<Response> = async () => json(200, { authorized: true })
  // The reader sends every chat message with ?async=true. mcp-host acks it with
  // a task id: `{ success: true, taskId, status: 'pending' }`
  // (mcp-host/src/messageHandler.ts:368-372), sent with HTTP 200
  // (mcp-host/src/server/routes.ts:737-740). The answer is then read from the
  // task result route below.
  create: () => Promise<Response> = async () => {
    this.tasksCreated += 1
    return json(200, {
      success: true,
      taskId: `task-fixture-${this.tasksCreated}`,
      status: 'pending',
    })
  }
  // GET /v1/runtime/tasks/:taskId/result for a completed task:
  // `{ success: !result.error, status: 'completed', response, attachments, error, model }`
  // (mcp-host/src/main.ts:2767-2774), sent with HTTP 200 (routes.ts:1737);
  // the undefined fields are dropped by JSON.
  taskResult: (taskId: string) => Promise<Response> = async () =>
    json(200, { success: true, status: 'completed', response: TASK_RESPONSE })
  workflowResult: () => Promise<Response> = async () =>
    json(200, { success: true, response: 'Workflow result fixture' })
  confirm: () => Promise<Response> = async () => json(200, { ok: true })
  approve: () => Promise<Response> = async () => json(200, { success: true })
  deny: () => Promise<Response> = async () => json(200, { success: true })

  readonly fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    this.requests.push({
      path: url.pathname,
      async: url.searchParams.get('async') === 'true',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    switch (url.pathname) {
      case '/v1/runtime/provider-messages/authorize':
        return this.authorize()
      case '/v1/runtime/messages':
        return this.create()
      case '/v1/runtime/workflow-results/latest':
        return this.workflowResult()
      case '/v1/runtime/workflow-approval-mediums/link-sessions/confirm':
        return this.confirm()
      case '/v1/runtime/approvals/approve':
        return this.approve()
      case '/v1/runtime/approvals/deny':
        return this.deny()
    }
    const taskResult = /^\/v1\/runtime\/tasks\/([^/]+)\/result$/.exec(url.pathname)
    if (taskResult) return this.taskResult(decodeURIComponent(taskResult[1]!))
    throw new Error(`unexpected mcp-host request ${url.pathname}`)
  })

  count(path: string): number {
    return this.requests.filter(request => request.path === path).length
  }

  get authorizeCount(): number {
    return this.count('/v1/runtime/provider-messages/authorize')
  }

  get createCount(): number {
    return this.count('/v1/runtime/messages')
  }

  get taskResultCount(): number {
    return this.requests.filter(request =>
      /^\/v1\/runtime\/tasks\/[^/]+\/result$/.test(request.path)
    ).length
  }

  get approveCount(): number {
    return this.count('/v1/runtime/approvals/approve')
  }

  get denyCount(): number {
    return this.count('/v1/runtime/approvals/deny')
  }
}

type Sent = { channelId: string; content: string; replyTo: string | undefined }
type Ephemeral = { channelId: string; userId: string; content: string }

async function harness(options: { withAdapter?: boolean } = {}) {
  const host = new FakeMcpHost()
  vi.stubGlobal('fetch', host.fetch)
  const sent: Sent[] = []
  const ephemeral: Ephemeral[] = []
  const edits: Array<{ messageId: string; content: string }> = []
  const adapter: ChannelAdapter = {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: noSlackNames,
    fetchMessages: vi.fn(async () => []),
    // The Slack context read (PR11) of a mention finds an empty conversation.
    readHistory: vi.fn(async () => []),
    readThread: vi.fn(async () => undefined),
    sendMessage: vi.fn(async (channelId: string, content: string, replyTo?: string) => {
      sent.push({ channelId, content, replyTo })
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async (_channelId: string, messageId: string, content: string) => {
      edits.push({ messageId, content })
    }),
    sendEphemeral: vi.fn(async (channelId: string, userId: string, content: string) => {
      ephemeral.push({ channelId, userId, content })
    }),
  }
  /**
   * What the user sees: every posted message with its last edit applied. An
   * async task's answer replaces its "Processing" status message.
   */
  const shown = (): string[] =>
    sent.map((reply, index) => {
      const messageId = `sent-${index + 1}`
      return edits.filter(edit => edit.messageId === messageId).at(-1)?.content ?? reply.content
    })
  const reader = new ChannelReader({
    rpcClient: new RPCClient(MCP_HOST_BASE_URL),
    notificationDeliveryClient: null,
    adapters: options.withAdapter === false ? new Map() : new Map([[SLACK_ADAPTER_KEY, adapter]]),
    channels: [SLACK_CC],
  })
  // Without this pass the channel has no adapter of its own (withAdapter: false).
  if (options.withAdapter !== false) {
    await reader.initializeAdapters(channelCredentials([SLACK_CC]))
  }
  return { host, sent, edits, shown, ephemeral, adapter, reader, entries: processedEntries(reader) }
}

/** The reader's provider-event marks: one `{seenAt}` per processed event. */
function processedEntries(reader: ChannelReader): Map<string, { seenAt: number }> {
  return (reader as unknown as { processedProviderEvents: Map<string, { seenAt: number }> })
    .processedProviderEvents
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
}

/**
 * Resolves to the promise's value when it settles within a few event-loop
 * turns, else to 'pending'. A hand-off that answers before its job runs
 * settles; one that waits for the job does not.
 */
async function settledSoon<T>(promise: Promise<T>): Promise<T | 'pending'> {
  return Promise.race([promise, flush().then(() => 'pending' as const)])
}

function teamsHandoff(eventId = 'activity-1', content = 'hello'): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerConversationId: '19:channel-1@thread.tacv2;messageid=post-1',
    providerReplyToMessageId: 'post-1',
    providerChannelType: 'channel',
    providerEventId: `teams:tenant-1:post-1:${eventId}`,
    providerMessageId: eventId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
  }
}

function telegramMessage(messageId = '9001', content = 'list workflows'): Message {
  return {
    channelType: 'telegram',
    channelId: '424242',
    sender: '123456',
    content,
    timestamp: new Date('2026-05-28T10:00:00.000Z'),
    messageId,
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: '424242',
      providerEventId: `telegram:424242:${messageId}`,
      // The adapter stamps the target `pollCycle` passes to `fetchMessages`.
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'telegram-a',
      },
    },
  }
}

function fakeAdapter(channelType: 'teams' | 'telegram'): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => `${channelType}-sent`),
    // As the real adapters: Teams can post a message one person sees, Telegram cannot.
    ...(channelType === 'teams' ? { sendEphemeral: vi.fn(async () => undefined) } : {}),
    editMessage: vi.fn(async () => undefined),
  }
}

/** A reader whose only adapter is a Teams fake, on the given mcp-host fake. */
async function teamsReader(host: FakeMcpHost) {
  vi.stubGlobal('fetch', host.fetch)
  const adapter = fakeAdapter('teams')
  const teamsCc = adapterTestChannel('teams', 'teams-a')
  const reader = new ChannelReader({
    rpcClient: new RPCClient(MCP_HOST_BASE_URL),
    notificationDeliveryClient: null,
    adapters: new Map([[channelAdapterKey('teams', teamsCc), adapter]]),
    channels: [teamsCc],
  })
  await reader.initializeAdapters(channelCredentials([teamsCc]))
  return { adapter, reader, entries: processedEntries(reader) }
}

/**
 * A reader that reads Telegram messages through `pollCycle` from a Telegram
 * adapter fake whose `fetchMessages` returns `polled()` on every cycle.
 */
async function telegramPollReader(host: FakeMcpHost, polled: () => Message[]) {
  vi.stubGlobal('fetch', host.fetch)
  const adapter = fakeAdapter('telegram')
  adapter.fetchMessages = vi.fn(async () => polled())
  const telegramCc = adapterTestChannel('telegram', 'telegram-a', {
    spec: { telegram: [{ channelId: '424242', chatType: 'private', userIds: ['123456'] }] },
  })
  const reader = new ChannelReader({
    rpcClient: new RPCClient(MCP_HOST_BASE_URL),
    notificationDeliveryClient: null,
    adapters: new Map([[channelAdapterKey('telegram', telegramCc), adapter]]),
    channels: [telegramCc],
  })
  await reader.initializeAdapters(channelCredentials([telegramCc]))
  const pollOnce = async (): Promise<void> => {
    await reader.pollCycle()
    await reader.flushConversationQueues()
  }
  return { adapter, reader, entries: processedEntries(reader), pollOnce }
}

function slackHandoff(eventId: string, content = 'hello bot'): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventId}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: null,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: TARGET,
    },
    mentionedTargetBot: true,
  }
}

function entryKey(eventId: string): string {
  return `provider:channels/${TARGET}:slack:T0FIXTURE:C0FIXTURE:${eventId}`
}

/** The accept mark `handleSlackHandoff` writes when it accepts a hand-off. */
function acceptKey(eventId: string): string {
  return `accepted:channels/${TARGET}:slack:T0FIXTURE:C0FIXTURE:${eventId}`
}

/** Duplicate lines logged so far (needs `quietLogs()`, which spies on console.warn). */
function duplicateLines(): string[] {
  return vi
    .mocked(console.warn)
    .mock.calls.map(call => String(call[0]))
    .filter(line => line.includes('Duplicate provider message ignored'))
}

const ENROLLMENT_FAILED = 'Slack verification failed. Check that the code is active and try again.'
const ENROLLMENT_UNCONFIRMED =
  'I could not confirm whether this Slack account was linked. On the profile UI, open ' +
  'Social channels > Slack to check. If it is not linked there, request a new code and ' +
  'send it again.'

async function withProfileUiUrl(
  value: string | undefined,
  run: () => Promise<void>
): Promise<void> {
  const previous = config.profileUiUrl
  config.profileUiUrl = value
  try {
    await run()
  } finally {
    config.profileUiUrl = previous
  }
}

function errorLines(error: { mock: { calls: unknown[][] } }, msg: string): string[] {
  return error.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes(`"msg":"${msg}"`))
}

function quietLogs(): void {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
}

const START_UNCONFIRMED =
  "I couldn't confirm that this request started. Please wait a few minutes before sending it again."
const NOT_PROCESSED = "I couldn't process this message. If it keeps happening, contact your admin."
const NO_PENDING_APPROVAL =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'
const DECISION_NOT_RECORDED =
  "I couldn't record your decision. Please try again. If it keeps happening, contact your admin."
const APPROVED = 'Approved. Processing...'
/** The status message an async task posts first (main.ts handleMessageWithProgress). */
const PROCESSING = '⏳ Processing your request...'
const CLICK_TOKEN = 'clickfixturetok1'
const TOOL_APPROVAL_UNCONFIRMED =
  'I could not confirm whether your choice was applied. If this task continues or ' +
  'finishes here, it was applied. If it is still waiting for approval, choose again.'

type ReaderInternals = {
  pendingApprovals: Map<string, Record<string, unknown>>
  slackMessageFromHandoff: (handoff: SlackMessageHandoff) => Message | null
  teamsMessageFromHandoff: (handoff: TeamsMessageHandoff) => Message | null
  pendingApprovalKey: (msg: Message) => string
}

/**
 * Stores the pending approval a tool prompt in `original`'s conversation
 * leaves behind, under the key the reader itself derives for it.
 */
function storePendingApprovalFor(
  reader: ChannelReader,
  original: Message,
  overrides: Record<string, unknown> = {}
): void {
  const internals = reader as unknown as ReaderInternals
  internals.pendingApprovals.set(internals.pendingApprovalKey(original), {
    taskId: 'task-fixture',
    requestId: 'request-fixture',
    userId: original.sender,
    channelType: original.channelType,
    channelId: original.channelId,
    originalMessage: original,
    createdAt: new Date(),
    actionToken: CLICK_TOKEN,
    ...overrides,
  })
}

/** Stores the pending approval of a Slack tool prompt in the fixture conversation. */
function storePendingApproval(reader: ChannelReader, overrides: Record<string, unknown> = {}) {
  const original = (reader as unknown as ReaderInternals).slackMessageFromHandoff(
    slackHandoff('ev-prompt', 'run the tool')
  )
  if (!original) throw new Error('fixture prompt is not a valid Slack hand-off')
  storePendingApprovalFor(reader, original, overrides)
}

function pendingCount(reader: ChannelReader): number {
  return (reader as unknown as ReaderInternals).pendingApprovals.size
}

const unreachable = async (): Promise<Response> => {
  throw new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
  })
}

describe('Slack hand-offs are answered at enqueue', () => {
  // S201 (R201): the answer is written when the message is queued, before its
  // job authorizes or creates anything.
  it.each([
    ['slack.message', 'slack.attachment-message.v1'],
    ['slack.attachment-message.v1', 'slack.message'],
  ] as const)(
    'a Slack message hand-off is answered at enqueue, before its job (%s, then %s)',
    async (firstKind, secondKind) => {
      quietLogs()
      const { host, reader, shown } = await harness()
      const gate = deferred<void>()
      host.authorize = async () => {
        await gate.promise
        return json(200, { authorized: true })
      }

      // Case 1: an idle conversation key. The hand-off answers while its
      // authorize call is still pending.
      const first = await settledSoon(
        reader.handleSlackHandoff({ ...slackHandoff('ev-enqueue-1'), kind: firstKind })
      )
      expect(first).toEqual({ ok: true })
      expect(host.authorizeCount).toBe(1)
      expect(host.createCount).toBe(0)

      // Case 2: a second message of the same sender while the first job holds
      // the key. It answers at once and its job has not started.
      const second = await settledSoon(
        reader.handleSlackHandoff({ ...slackHandoff('ev-enqueue-2'), kind: secondKind })
      )
      expect(second).toEqual({ ok: true })
      expect(host.authorizeCount).toBe(1)
      expect(host.createCount).toBe(0)

      gate.resolve()
      await reader.flushConversationQueues()
      // Liveness witness: both jobs ran, one after the other, and each created once.
      expect(host.authorizeCount).toBe(2)
      expect(host.createCount).toBe(2)
      // Each create was acked with a task id; finishing both tasks shows both answers.
      expect(await completeRuns()).toEqual(['task-fixture-1', 'task-fixture-2'])
      expect(shown()).toEqual([TASK_RESPONSE, TASK_RESPONSE])
    }
  )
})

describe('authorization outcomes inside the job', () => {
  type Column = {
    handOff: () => Promise<unknown>
    /** Replies and notices sent, by every send path the column uses. */
    replies: () => string[]
    /** The text an unresolved sender gets on this medium, without a profile UI URL. */
    unresolvedNotice: string
    /** Every entry of processedProviderEvents: job marks and accept marks. */
    marks: () => number
    /**
     * Accept marks the first hand-off writes. A Slack hand-off is marked when
     * it is accepted (X3), so a repeat of its Key is refused before the queue.
     * Teams hand-offs and Telegram polls have no accept mark.
     */
    acceptMarks: 0 | 1
    /** Repeats refused by an accept mark, each logged as a duplicate. */
    acceptRefusals: () => number
  }

  function acceptDuplicateLines(): string[] {
    return vi
      .mocked(console.warn)
      .mock.calls.map(call => String(call[0]))
      .filter(line => line.startsWith('[Main] Duplicate provider message ignored: accepted:'))
  }

  async function slackColumn(host: FakeMcpHost): Promise<Column> {
    const h = await harness()
    vi.stubGlobal('fetch', host.fetch)
    return {
      handOff: async () => {
        const answer = await h.reader.handleSlackHandoff(slackHandoff('ev-authorize'))
        await h.reader.flushConversationQueues()
        return answer
      },
      replies: () => [...h.sent.map(s => s.content), ...h.ephemeral.map(e => e.content)],
      unresolvedNotice:
        "I can't accept messages from this Slack account. Contact your organization's admin. " +
        'If you have an Evenfire account, link this Slack account from your Evenfire ' +
        'profile: Social channels > Slack.',
      marks: () => h.entries.size,
      acceptMarks: 1,
      acceptRefusals: () => acceptDuplicateLines().length,
    }
  }

  async function teamsColumn(host: FakeMcpHost): Promise<Column> {
    const t = await teamsReader(host)
    return {
      handOff: async () => {
        const answer = await t.reader.handleTeamsHandoff(teamsHandoff('activity-authorize'))
        await t.reader.flushConversationQueues()
        return answer
      },
      replies: () => [
        ...vi.mocked(t.adapter.sendMessage).mock.calls.map(call => String(call[1])),
        ...vi.mocked(t.adapter.sendEphemeral!).mock.calls.map(call => String(call[2])),
      ],
      unresolvedNotice:
        "I can't accept messages from this Teams account. Teams can recognize an already linked " +
        'organization account automatically; if it is not linked, open the profile UI, go to ' +
        'Social channels > Teams and choose Connect Teams. ' +
        'If you think you should already have access, contact your admin.',
      marks: () => t.entries.size,
      acceptMarks: 0,
      acceptRefusals: () => acceptDuplicateLines().length,
    }
  }

  async function telegramColumn(host: FakeMcpHost): Promise<Column> {
    const t = await telegramPollReader(host, () => [telegramMessage('9001')])
    return {
      handOff: async () => {
        await t.pollOnce()
        return { ok: true }
      },
      replies: () => vi.mocked(t.adapter.sendMessage).mock.calls.map(call => String(call[1])),
      unresolvedNotice:
        "I can't accept messages from this account. If you think that is wrong, contact your administrator.",
      marks: () => t.entries.size,
      acceptMarks: 0,
      acceptRefusals: () => acceptDuplicateLines().length,
    }
  }

  const columns: Array<[string, (host: FakeMcpHost) => Promise<Column>]> = [
    ['Slack hand-off', slackColumn],
    ['Teams hand-off', teamsColumn],
    ['Telegram poll', telegramColumn],
  ]

  const undecided: Array<[string, () => Promise<Response>]> = [
    // R203: authorize did not decide.
    [
      'fetch rejects',
      async () => {
        throw new TypeError('fetch failed')
      },
    ],
    [
      'the 15 s bound',
      async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      },
    ],
    ['an unparsable body', async () => new Response('not json', { status: 200 })],
    ['200 reason error', async () => json(200, { authorized: false, reason: 'error' })],
    ...[429, 502, 503, 504].map(
      status =>
        [`${status}`, async () => json(status, { error: 'unavailable' })] as [
          string,
          () => Promise<Response>,
        ]
    ),
    // R204: a refusal status is no decision either.
    ...[400, 401, 403, 500, 501].map(
      status =>
        [`${status}`, async () => json(status, { error: 'refused' })] as [
          string,
          () => Promise<Response>,
        ]
    ),
    ['a 200 body with no recognized field', async () => json(200, {})],
  ]

  const rows = columns.flatMap(([column, build]) =>
    undecided.map(([row, answer]) => [column, row, build, answer] as const)
  )

  // S202 (R203, R204): no job mark, and one authorization-unavailable notice. A
  // Teams or Telegram repeat is authorized again, and the notice limiter holds
  // its second notice. A Slack repeat is refused by the accept mark the first
  // hand-off wrote, before the queue, so it gets no second notice either.
  it.each(rows)(
    'an undecided or refused authorization ends the job with no job mark and one notice (%s, %s)',
    async (_column, _row, build, answer) => {
      quietLogs()
      const host = new FakeMcpHost()
      host.authorize = answer
      const column = await build(host)

      await expect(column.handOff()).resolves.toEqual({ ok: true })
      expect(host.authorizeCount).toBe(1)
      expect(host.createCount).toBe(0)
      expect(column.replies()).toEqual([AUTHORIZATION_UNAVAILABLE_NOTICE])
      expect(column.marks()).toBe(column.acceptMarks)

      await expect(column.handOff()).resolves.toEqual({ ok: true })
      // Liveness witness: the repeat was either authorized again or refused at accept.
      expect(host.authorizeCount).toBe(column.acceptMarks === 1 ? 1 : 2)
      expect(column.acceptRefusals()).toBe(column.acceptMarks)
      expect(host.createCount).toBe(0)
      expect(column.replies()).toEqual([AUTHORIZATION_UNAVAILABLE_NOTICE])
    }
  )

  // S202 (R110), the table's last row: an unresolved sender is a decision. The
  // event gets a job mark and the notice is sent once (Slack and a Teams channel
  // show it to the sender alone, Telegram sends it with sendMessage). A Slack event
  // also holds its accept mark, so its repeat is refused before the queue.
  it.each(columns)(
    'an unresolved sender ends the job with a job mark and one unresolved-sender notice (%s)',
    async (_column, build) => {
      await withProfileUiUrl(undefined, async () => {
        quietLogs()
        const host = new FakeMcpHost()
        host.authorize = async () => json(200, { authorized: false, reason: 'unresolved' })
        const column = await build(host)

        await expect(column.handOff()).resolves.toEqual({ ok: true })
        expect(host.authorizeCount).toBe(1)
        expect(column.replies()).toEqual([column.unresolvedNotice])
        expect(column.marks()).toBe(1 + column.acceptMarks)

        await expect(column.handOff()).resolves.toEqual({ ok: true })
        expect(host.authorizeCount).toBe(1)
        expect(host.createCount).toBe(0)
        expect(column.replies()).toEqual([column.unresolvedNotice])
        expect(column.acceptRefusals()).toBe(column.acceptMarks)
      })
    }
  )
})

describe('create outcomes inside the job', () => {
  type CreateRow = {
    name: string
    create: () => Promise<Response>
    reply: string
    marked: boolean
  }

  const httpRows: CreateRow[] = [429, 502, 503, 504, 400, 401, 404, 500].map(status => ({
    name: `${status}`,
    create: async () => json(status, { error: 'unavailable' }),
    reply: START_UNCONFIRMED,
    marked: false,
  }))

  const rows: CreateRow[] = [
    // R205: every failed create is retryable.
    ...httpRows,
    {
      name: 'a fetch throw',
      create: async () => {
        throw new TypeError('fetch failed')
      },
      reply: START_UNCONFIRMED,
      marked: false,
    },
    {
      name: 'the 15 s bound',
      create: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      },
      reply: START_UNCONFIRMED,
      marked: false,
    },
    {
      name: 'a structured 503 body',
      create: async () =>
        json(503, {
          success: false,
          error: { code: 'LLM_API_CALL_FAILED', message: 'model overloaded', retryable: true },
        }),
      reply: START_UNCONFIRMED,
      marked: false,
    },
    {
      name: 'a 200 success:false body with retryable:true',
      create: async () =>
        json(200, {
          success: false,
          error: { code: 'LLM_API_CALL_FAILED', message: 'model overloaded', retryable: true },
        }),
      reply: START_UNCONFIRMED,
      marked: false,
    },
    // R205c: a body that says it is not retryable ends the event.
    {
      name: 'a 200 success:false body with retryable:false',
      create: async () =>
        json(200, {
          success: false,
          error: { code: 'INVALID_REQUEST', message: 'message refused', retryable: false },
        }),
      reply: NOT_PROCESSED,
      marked: true,
    },
  ]

  // S204 (R205, R205c)
  it.each(rows.map(row => [row.name, row] as const))(
    'a failed create gets one reply and leaves no job mark unless the body says it is not retryable (%s)',
    async (_name, row) => {
      quietLogs()
      const { host, sent, reader, entries } = await harness()
      host.create = row.create

      await expect(reader.handleSlackHandoff(slackHandoff('ev-create'))).resolves.toEqual({
        ok: true,
      })
      await reader.flushConversationQueues()
      expect(host.createCount).toBe(1)
      expect(sent.map(reply => reply.content)).toEqual([row.reply])
      expect(entries.has(entryKey('ev-create'))).toBe(row.marked)
      expect(entries.has(acceptKey('ev-create'))).toBe(true)

      // The same event again, retryable or not: the hand-off is refused by the
      // accept mark, so no second job runs (R12, MS-6).
      await expect(reader.handleSlackHandoff(slackHandoff('ev-create'))).resolves.toEqual({
        ok: true,
      })
      await reader.flushConversationQueues()
      expect(host.createCount).toBe(1)
      expect(sent).toHaveLength(1)
      // Liveness witness: the repeat reached the hand-off and met the mark.
      expect(duplicateLines()).toEqual([
        `[Main] Duplicate provider message ignored: ${acceptKey('ev-create')}`,
      ])
    }
  )

  // S204 (R205b): mcp-host draining until the retry loop gives up.
  it('a failed create gets one reply and leaves no job mark unless the body says it is not retryable (503 host_draining until the loop gives up)', async () => {
    quietLogs()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { host, sent, reader, entries } = await harness()
      host.create = async () =>
        json(503, {
          ok: false,
          error: { code: 'host_draining', message: 'Host is draining', retryable: true },
        })

      await expect(reader.handleSlackHandoff(slackHandoff('ev-draining'))).resolves.toEqual({
        ok: true,
      })
      const drained = reader.flushConversationQueues()
      await vi.advanceTimersByTimeAsync(30_000)
      await drained
      // Liveness witness: the loop retried before it gave up.
      expect(host.createCount).toBeGreaterThan(1)
      expect(sent.map(reply => reply.content)).toEqual([START_UNCONFIRMED])
      expect(entries.has(entryKey('ev-draining'))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('jobs of one sender run in order', () => {
  // S205 (R207): a repeated event is refused by the accept mark, before the
  // queue; a second click with a new trigger waits behind the first job.
  it('a repeated event is refused at accept and a second click queues behind the first job of its sender', async () => {
    quietLogs()

    // R207: both deliveries answer ok; the repeat meets the first's accept mark
    // and takes no queue slot.
    const repeated = await harness()
    const gate = deferred<void>()
    repeated.host.authorize = async () => {
      await gate.promise
      return json(200, { authorized: true })
    }
    await expect(repeated.reader.handleSlackHandoff(slackHandoff('ev-repeat'))).resolves.toEqual({
      ok: true,
    })
    await expect(repeated.reader.handleSlackHandoff(slackHandoff('ev-repeat'))).resolves.toEqual({
      ok: true,
    })
    gate.resolve()
    await repeated.reader.flushConversationQueues()
    expect(repeated.host.authorizeCount).toBe(1)
    expect(repeated.host.createCount).toBe(1)
    expect(await completeRuns()).toEqual(['task-fixture-1'])
    expect(repeated.shown()).toEqual([TASK_RESPONSE])
    expect(duplicateLines()).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('ev-repeat')}`,
    ])

    // Variant (R203): the first authorize answers 503, so the first job leaves
    // no job mark and no answer, only the authorization-unavailable notice. The
    // repeat is still refused by the accept mark: no second job runs, and the
    // user gets no second notice.
    const variant = await harness()
    const answers = [json(503, { error: 'unavailable' }), json(200, { authorized: true })]
    variant.host.authorize = async () => answers.shift() ?? json(500, { error: 'unexpected' })
    await variant.reader.handleSlackHandoff(slackHandoff('ev-repeat'))
    await variant.reader.handleSlackHandoff(slackHandoff('ev-repeat'))
    await variant.reader.flushConversationQueues()
    // Liveness witness: the first job ran and asked for its authorization once.
    expect(variant.host.authorizeCount).toBe(1)
    expect(variant.host.createCount).toBe(0)
    expect(variant.entries.has(entryKey('ev-repeat'))).toBe(false)
    expect(variant.shown()).toEqual([])
    expect(variant.ephemeral.map(e => e.content)).toEqual([AUTHORIZATION_UNAVAILABLE_NOTICE])
    expect(duplicateLines()).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('ev-repeat')}`,
      `[Main] Duplicate provider message ignored: ${acceptKey('ev-repeat')}`,
    ])

    // R213: a click is answered while authorize is pending; it is marked
    // before its command runs, and the command is awaited inside the job.
    const clicks = await harness()
    storePendingApproval(clicks.reader)
    const authorizeGate = deferred<void>()
    clicks.host.authorize = async () => {
      await authorizeGate.promise
      return json(200, { authorized: true })
    }
    const approval = deferred<Response>()
    clicks.host.approve = () => approval.promise
    const firstClick = await settledSoon(
      clicks.reader.handleSlackHandoff(slackHandoff('ev-click-1', `tool:a:${CLICK_TOKEN}`))
    )
    expect(firstClick).toEqual({ ok: true })
    expect(clicks.host.authorizeCount).toBe(1)
    expect(clicks.host.approveCount).toBe(0)
    authorizeGate.resolve()
    await flush()
    expect(clicks.host.approveCount).toBe(1)
    expect(clicks.entries.has(entryKey('ev-click-1'))).toBe(true)

    // R218: a second click of the same sender, with a new trigger, while the
    // first approve is pending: it answers ok and waits behind the first job.
    await expect(
      clicks.reader.handleSlackHandoff(slackHandoff('ev-click-2', `tool:a:${CLICK_TOKEN}`))
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(clicks.host.authorizeCount).toBe(1)
    expect(clicks.host.approveCount).toBe(1)

    approval.resolve(json(200, { success: true }))
    await clicks.reader.flushConversationQueues()
    // The first approve succeeded and removed the entry: the second click
    // finds none and makes no approve call.
    expect(clicks.host.authorizeCount).toBe(2)
    expect(clicks.host.approveCount).toBe(1)
    expect(clicks.sent.map(reply => reply.content)).toEqual([APPROVED, NO_PENDING_APPROVAL])
  })

  // S209 (R206)
  it('a throw inside a job is logged and the queue moves on', async () => {
    quietLogs()
    const { host, sent, shown, reader } = await harness()
    const updateStatusAfterDecision = vi.fn(async (_content: string) => {
      throw new Error('chat.update failed')
    })
    storePendingApproval(reader, { updateStatusAfterDecision })
    const click = slackHandoff('ev-click-throws', `tool:a:${CLICK_TOKEN}`)

    // The click answers before its job throws.
    expect(await settledSoon(reader.handleSlackHandoff(click))).toEqual({ ok: true })
    await reader.handleSlackHandoff(slackHandoff('ev-chat-1'))
    await reader.handleSlackHandoff(click)
    // The repeated click is refused by its accept mark during its own hand-off,
    // before it could take a queue slot.
    expect(duplicateLines()).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey('ev-click-throws')}`,
    ])
    await reader.handleSlackHandoff(slackHandoff('ev-chat-2'))
    await reader.flushConversationQueues()

    expect(host.approveCount).toBe(1)
    expect(updateStatusAfterDecision).toHaveBeenCalledWith(APPROVED)
    // No reply after the approve; the two chat messages were answered. Each
    // create was acked with a task id, so each chat message got one status
    // message, which the task's answer replaces.
    expect(host.createCount).toBe(2)
    expect(sent.map(reply => reply.content)).toEqual([PROCESSING, PROCESSING])
    expect(await completeRuns()).toEqual(['task-fixture-1', 'task-fixture-2'])
    expect(shown()).toEqual([TASK_RESPONSE, TASK_RESPONSE])
    expect(host.taskResultCount).toBe(2)
    const error = vi.mocked(console.error)
    // T-LOG-2: one structured worker line, with the job's error message.
    const workerLines = error.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(line => line.msg === 'conversation_worker_failed')
    expect(workerLines).toHaveLength(1)
    expect(workerLines[0]).toMatchObject({
      level: 'error',
      msg: 'conversation_worker_failed',
      message: 'chat.update failed',
    })

    // The repeated click was refused at accept, before the second chat
    // message's job ran, and no job logged it as a duplicate.
    const warn = vi.mocked(console.warn)
    const duplicateIndex = warn.mock.calls.findIndex(call =>
      String(call[0]).includes(
        `Duplicate provider message ignored: ${acceptKey('ev-click-throws')}`
      )
    )
    expect(duplicateIndex).toBeGreaterThanOrEqual(0)
    const duplicateOrder = warn.mock.invocationCallOrder[duplicateIndex]!
    const createOrders = host.fetch.mock.calls
      .map((call, index) => [String(call[0]), host.fetch.mock.invocationCallOrder[index]!] as const)
      .filter(([url]) => new URL(url).pathname === '/v1/runtime/messages')
      .map(([, order]) => order)
    expect(createOrders).toHaveLength(2)
    expect(duplicateOrder).toBeLessThan(createOrders[1]!)
    expect(duplicateLines()).toHaveLength(1)
  })
})
describe('Slack hand-offs that report their own failures', () => {
  function enrollmentHandoff(
    overrides: Partial<SlackEnrollmentHandoff> = {}
  ): SlackEnrollmentHandoff {
    return {
      kind: 'slack.enrollment',
      nonce: 'fixture-nonce-1',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'D0FIXTURE',
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: TARGET,
      },
      ...overrides,
    } as SlackEnrollmentHandoff
  }

  it('a workflow-result handoff answers before the delivery runs', async () => {
    quietLogs()
    const { host, sent, reader } = await harness()
    const download = deferred<Response>()
    host.workflowResult = () => download.promise

    // R124 (r3 R34): the hand-off answers while the download is still pending.
    const answer = await settledSoon(
      reader.handleSlackHandoff({
        ...slackHandoff('ev-download'),
        workflowRunId: '11111111-2222-4333-8444-555555555555',
      })
    )
    expect(answer).toEqual({ ok: true })
    expect(host.count('/v1/runtime/workflow-results/latest')).toBe(1)
    expect(sent).toHaveLength(0)

    // The detached delivery posts the result once the download resolves.
    download.resolve(json(200, { success: true, response: 'Workflow result fixture' }))
    await flush()
    expect(sent.map(reply => reply.content)).toEqual(['Workflow result fixture'])
    expect(host.authorizeCount).toBe(0)
    expect(host.createCount).toBe(0)
  })

  it('a failed workflow-result delivery posts its own text or logs, and keeps the accept mark', async () => {
    quietLogs()
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    const downloadPath = '/v1/runtime/workflow-results/latest'

    // A failed download posts a fixed text; the Host's error goes to the log.
    const failedDownload = await harness()
    failedDownload.host.workflowResult = async () => json(404, { error: 'run fixture not found' })
    await expect(
      failedDownload.reader.handleSlackHandoff({
        ...slackHandoff('ev-download-404'),
        workflowRunId,
      })
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(failedDownload.host.count(downloadPath)).toBe(1)
    expect(failedDownload.sent.map(reply => reply.content)).toEqual([
      'Workflow result could not be downloaded.',
    ])
    // The click was accepted before its delivery ran, so it keeps its accept
    // mark whatever the delivery's outcome; a user's new click is a new Key.
    expect([...failedDownload.entries.keys()]).toEqual([acceptKey('ev-download-404')])

    // R126: a delivery that throws is logged once; the branch is not enqueued
    // and writes no job mark, only the accept mark.
    const throwing = await harness()
    const error = vi.mocked(console.error)
    error.mockClear()
    vi.mocked(throwing.adapter.sendMessage).mockRejectedValueOnce(new Error('slack post fixture'))
    await expect(
      throwing.reader.handleSlackHandoff({
        ...slackHandoff('ev-download-post-throws'),
        workflowRunId,
      })
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(throwing.host.count(downloadPath)).toBe(1)
    expect(throwing.adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(errorLines(error, 'slack_workflow_result_delivery_failed')).toHaveLength(1)
    expect([...throwing.entries.keys()]).toEqual([acceptKey('ev-download-post-throws')])
    expect(throwing.host.authorizeCount).toBe(0)
    expect(throwing.host.createCount).toBe(0)
  })

  it('a workflow-result hand-off without an adapter is refused', async () => {
    quietLogs()
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    const downloadPath = '/v1/runtime/workflow-results/latest'

    // Witness: with an adapter the same hand-off downloads the result once.
    const withAdapter = await harness()
    await expect(
      withAdapter.reader.handleSlackHandoff({
        ...slackHandoff('ev-download-adapter'),
        workflowRunId,
      })
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(withAdapter.host.count(downloadPath)).toBe(1)

    // R125: without the Slack adapter the hand-off is refused as retryable,
    // so Slack delivers the event again; nothing is fetched and no accept mark
    // is written.
    const noAdapter = await harness({ withAdapter: false })
    await expect(
      noAdapter.reader.handleSlackHandoff({
        ...slackHandoff('ev-download-no-adapter'),
        workflowRunId,
      })
    ).resolves.toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
    await flush()
    expect(noAdapter.host.count(downloadPath)).toBe(0)
    expect(noAdapter.host.requests).toHaveLength(0)
    expect(noAdapter.sent).toHaveLength(0)
    expect(noAdapter.entries.size).toBe(0)

    // A Teams workflow-result hand-off whose channel has no adapter of its own
    // is refused too (the harness binds only a Slack channel).
    const teams = await harness()
    await expect(
      teams.reader.handleTeamsHandoff({
        kind: 'teams.message',
        content: `workflow_result_run:${workflowRunId}`,
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'a:personal-chat-1',
        providerConversationId: 'a:personal-chat-1',
        providerReplyToMessageId: 'activity-run',
        providerChannelType: 'personal',
        providerEventId: 'teams:tenant-1:a:personal-chat-1:activity-run',
        providerMessageId: 'activity-run',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-a',
        },
        workflowRunId,
      })
    ).resolves.toEqual({ ok: false, status: 503, error: 'teams_adapter_unavailable' })
    expect(teams.host.count(downloadPath)).toBe(0)
    expect(teams.sent).toHaveLength(0)
  })

  it('the enrollment handoff answers after validation and confirms once', async () => {
    quietLogs()
    const { host, sent, reader } = await harness()
    const confirmation = deferred<Response>()
    host.confirm = () => confirmation.promise
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'

    // R37: the answer comes while the confirm is still pending.
    await expect(reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({ ok: true })
    expect(host.count(confirmPath)).toBe(1)
    expect(sent).toHaveLength(0)
    confirmation.resolve(json(200, { ok: true }))
    await flush()
    expect(host.count(confirmPath)).toBe(1)
    expect(sent.map(reply => reply.content)).toEqual(['Slack identity confirmed.'])

    // R38: a missing nonce answers 400 before any confirm.
    const invalid = await harness()
    await expect(
      invalid.reader.handleSlackHandoff(enrollmentHandoff({ nonce: '' }))
    ).resolves.toEqual({ ok: false, status: 400, error: 'invalid_slack_enrollment_handoff' })
    // R38: a missing adapter answers 503 before any confirm.
    const noAdapter = await harness({ withAdapter: false })
    await expect(noAdapter.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'slack_adapter_unavailable',
    })
    await flush()
    expect(invalid.host.count(confirmPath)).toBe(0)
    expect(noAdapter.host.count(confirmPath)).toBe(0)
    expect(invalid.sent).toHaveLength(0)
    expect(noAdapter.sent).toHaveLength(0)

    // R39 (a): a refused confirm (mcp-host's 409 with a refusal code) still
    // gets its failure reply.
    const refused = await harness()
    refused.host.confirm = async () => json(409, { ok: false, error: 'link_session_expired' })
    await expect(refused.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
      ok: true,
    })
    await flush()
    expect(refused.host.count(confirmPath)).toBe(1)
    expect(refused.sent.map(reply => reply.content)).toEqual([ENROLLMENT_FAILED])

    // R39 (b), superseded by R134: control-api unreachable. The detached step
    // logs and posts the neutral reply.
    await withProfileUiUrl(undefined, async () => {
      const unreachable = await harness()
      const error = vi.mocked(console.error)
      error.mockClear()
      unreachable.host.confirm = async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        })
      }
      await expect(unreachable.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
        ok: true,
      })
      await flush()
      expect(unreachable.host.count(confirmPath)).toBe(1)
      expect(errorLines(error, 'slack_enrollment_confirm_unanswered')).toHaveLength(1)
      expect(errorLines(error, 'slack_enrollment_handoff_failed')).toHaveLength(0)
      expect(unreachable.sent.map(reply => reply.content)).toEqual([ENROLLMENT_UNCONFIRMED])
    })
  })

  it('an enrollment reply that cannot be sent is only logged', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    const { host, adapter, reader } = await harness()
    const error = vi.mocked(console.error)
    error.mockClear()
    vi.mocked(adapter.sendMessage).mockRejectedValueOnce(new Error('slack post fixture'))

    // R137: the confirm succeeds, the reply send throws; the detached step
    // logs once and the hand-off answer is unchanged.
    await expect(reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({ ok: true })
    await flush()
    expect(host.count(confirmPath)).toBe(1)
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(adapter.sendMessage).mock.calls[0]?.[1]).toBe('Slack identity confirmed.')
    expect(errorLines(error, 'slack_enrollment_handoff_failed')).toHaveLength(1)
    expect(errorLines(error, 'slack_enrollment_confirm_unanswered')).toHaveLength(0)
  })

  it('an unanswered enrollment confirm gets the neutral reply', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    const unreachable = async (): Promise<Response> => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      })
    }

    // R134 and R142 (unset): the confirm throws; one reply, the copy alone,
    // in the hand-off's channel and thread.
    await withProfileUiUrl(undefined, async () => {
      const thrown = await harness()
      thrown.host.confirm = unreachable
      await expect(
        thrown.reader.handleSlackHandoff(
          enrollmentHandoff({ responseThreadTs: '1764500000.000200' })
        )
      ).resolves.toEqual({ ok: true })
      await flush()
      expect(thrown.host.count(confirmPath)).toBe(1)
      // Liveness witness: exactly one message was sent, and it is not the failure copy.
      expect(thrown.adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(thrown.sent).toEqual([
        { channelId: 'D0FIXTURE', content: ENROLLMENT_UNCONFIRMED, replyTo: '1764500000.000200' },
      ])
      expect(thrown.sent.map(reply => reply.content)).not.toContain(ENROLLMENT_FAILED)
    })

    // R142 (set): the copy, a space and the Slack Social channels URL.
    await withProfileUiUrl('https://profile.example.com/', async () => {
      const withUrl = await harness()
      withUrl.host.confirm = unreachable
      await withUrl.reader.handleSlackHandoff(enrollmentHandoff())
      await flush()
      expect(withUrl.adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(withUrl.sent.map(reply => reply.content)).toEqual([
        `${ENROLLMENT_UNCONFIRMED} https://profile.example.com/channels/slack`,
      ])
    })
  })

  it('a non-refusal confirm answer gets the neutral reply', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    // R135, R148, R149: bodies as mcp-host answers them (producer trace in
    // rpcClient.test.ts). R147: a route-level refusal code keeps the failure copy.
    const rows: Array<[number, unknown, string]> = [
      [
        500,
        { ok: false, error: 'Workflow approval medium enrollment unavailable' },
        ENROLLMENT_UNCONFIRMED,
      ],
      [409, { ok: false, error: 'Internal Server Error' }, ENROLLMENT_UNCONFIRMED],
      [
        409,
        { ok: false, error: 'communicationchannels/slack-a not found in namespace channels' },
        ENROLLMENT_UNCONFIRMED,
      ],
      [409, { ok: false, error: 'invalid_response' }, ENROLLMENT_UNCONFIRMED],
      [403, { error: 'Runtime edge source mismatch' }, ENROLLMENT_UNCONFIRMED],
      [409, { ok: false, error: 'slack_target_not_ready' }, ENROLLMENT_FAILED],
      [409, { ok: false, error: 'medium_identity_already_bound' }, ENROLLMENT_FAILED],
    ]
    await withProfileUiUrl(undefined, async () => {
      for (const [status, body, reply] of rows) {
        const answered = await harness()
        answered.host.confirm = async () => json(status, body)
        await expect(answered.reader.handleSlackHandoff(enrollmentHandoff())).resolves.toEqual({
          ok: true,
        })
        await flush()
        // Liveness witness: the confirm ran once and its answer was replied to.
        expect(answered.host.count(confirmPath)).toBe(1)
        expect(
          answered.sent.map(sent => sent.content),
          `${status} ${JSON.stringify(body)}`
        ).toEqual([reply])
      }
    })
  })

  it('an enrollment confirms without asking Slack about the conversation or the person', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    // The hand-off of a reader that still sends the two values, of one that sends
    // them as null, and of one that does not send them.
    const rows: Array<[string, Record<string, unknown>]> = [
      ['values', { providerChannelType: 'im', providerChannelTitle: '@fixture-user' }],
      ['null', { providerChannelType: null, providerChannelTitle: null }],
      ['absent', {}],
    ]
    for (const [name, extra] of rows) {
      const { reader, host } = await harness()
      const conversationsInfo = vi.fn(async () => ({
        ok: true,
        channel: { id: 'D0FIXTURE', is_im: true, user: 'U0FIXTUREUSER' },
      }))
      const usersInfo = vi.fn(async () => ({ ok: true, user: { name: 'fixture-user' } }))
      const postMessage = vi.fn(async (_message: { channel: string; text?: string }) => ({
        ok: true,
        ts: '1764500000.000900',
      }))
      // A real adapter; every Slack client it holds is this one.
      const client = {
        conversations: { info: conversationsInfo },
        users: { info: usersInfo },
        chat: { postMessage },
      }
      const slackAdapter = Object.assign(new SlackAdapter(), {
        client,
        fileInfoClient: client,
        statusClient: client,
        readClient: client,
        nameClient: client,
      })
      ;(reader as unknown as { adapters: Map<string, ChannelAdapter> }).adapters.set(
        SLACK_ADAPTER_KEY,
        slackAdapter
      )
      const handoff = {
        ...enrollmentHandoff({ providerEventId: `slack:T0FIXTURE:D0FIXTURE:enroll-${name}` }),
        ...extra,
      }
      await expect(reader.handleSlackHandoff(handoff), name).resolves.toEqual({ ok: true })
      await flush()

      // Liveness witness: the confirm arrived with the person, workspace and
      // channel, and its answer was posted.
      const confirms = host.requests.filter(request => request.path === confirmPath)
      expect(
        confirms.map(request => request.body),
        name
      ).toEqual([
        {
          nonce: 'fixture-nonce-1',
          medium: 'slack',
          providerUserId: 'U0FIXTUREUSER',
          providerWorkspaceId: 'T0FIXTURE',
          providerChannelId: 'D0FIXTURE',
          providerChannelType: null,
          providerChannelTitle: null,
          communicationChannelRef: `channels/${TARGET}`,
        },
      ])
      expect(postMessage, name).toHaveBeenCalledTimes(1)
      expect(postMessage.mock.calls[0]?.[0], name).toMatchObject({
        channel: 'D0FIXTURE',
        text: 'Slack identity confirmed.',
      })
      expect(conversationsInfo, name).not.toHaveBeenCalled()
      expect(usersInfo, name).not.toHaveBeenCalled()
    }
  })

  it('one enrollment event is confirmed once', async () => {
    quietLogs()
    const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    const confirmed = 'Slack identity confirmed.'
    const eventId = 'slack:T0FIXTURE:D0FIXTURE:enroll-1'
    const duplicateLines = (): string[] =>
      vi
        .mocked(console.warn)
        .mock.calls.map(call => String(call[0]))
        .filter(line => line.includes('"msg":"slack_enrollment_duplicate_ignored"'))

    // R132: the same event handed off again after the first confirm started is
    // answered ok and starts nothing.
    const late = await harness()
    const confirmation = deferred<Response>()
    late.host.confirm = () => confirmation.promise
    // R130: the first hand-off answers while its confirm is still pending.
    const firstAnswer = await settledSoon(
      late.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    )
    expect(firstAnswer).toEqual({ ok: true })
    expect(late.host.count(confirmPath)).toBe(1)
    await expect(
      late.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    confirmation.resolve(json(200, { ok: true }))
    await flush()
    expect(late.host.count(confirmPath)).toBe(1)
    expect(late.sent.map(reply => reply.content)).toEqual([confirmed])
    expect(duplicateLines()).toHaveLength(1)

    // Two hand-offs of one event in the same tick: the first one writes the mark
    // before it waits for anything, so the second one is the duplicate.
    const sameTick = await harness()
    vi.mocked(console.warn).mockClear()
    const answers = [
      sameTick.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId })),
      sameTick.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId })),
    ]
    await expect(Promise.all(answers)).resolves.toEqual([{ ok: true }, { ok: true }])
    await flush()
    expect(sameTick.host.count(confirmPath)).toBe(1)
    expect(sameTick.sent.map(reply => reply.content)).toEqual([confirmed])
    expect(duplicateLines()).toHaveLength(1)

    // R131: a 503 before accept writes no mark, so the retry confirms.
    const retried = await harness({ withAdapter: false })
    await expect(
      retried.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
    expect(retried.entries.size).toBe(0)
    ;(retried.reader as unknown as { adapters: Map<string, ChannelAdapter> }).adapters.set(
      SLACK_ADAPTER_KEY,
      retried.adapter
    )
    await retried.reader.initializeAdapters(channelCredentials([SLACK_CC]))
    await expect(
      retried.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    ).resolves.toEqual({ ok: true })
    await flush()
    expect(retried.host.count(confirmPath)).toBe(1)
    expect(retried.sent.map(reply => reply.content)).toEqual([confirmed])

    // R139: hand-offs without an event id have no mark and confirm every time.
    const noEventId = await harness()
    await noEventId.reader.handleSlackHandoff(enrollmentHandoff())
    await noEventId.reader.handleSlackHandoff(enrollmentHandoff())
    await flush()
    expect(noEventId.host.count(confirmPath)).toBe(2)
    expect(noEventId.entries.size).toBe(0)

    // R138: the code sent again is a new event id: the confirm runs again.
    const resent = await harness()
    await resent.reader.handleSlackHandoff(enrollmentHandoff({ providerEventId: eventId }))
    await flush()
    await resent.reader.handleSlackHandoff(
      enrollmentHandoff({ providerEventId: 'slack:T0FIXTURE:D0FIXTURE:enroll-2' })
    )
    await flush()
    expect(resent.host.count(confirmPath)).toBe(2)

    // R146: one event handed off by two CommunicationChannels of one Host
    // confirms once per channel; a repeat on one of them adds none.
    const two = await harness()
    const sentBy: Record<string, string[]> = { a: [], b: [] }
    const channelAdapter = (name: 'a' | 'b'): ChannelAdapter => ({
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      readHistory: vi.fn(async () => []),
      readThread: vi.fn(async () => undefined),
      sendMessage: vi.fn(async (_channelId: string, content: string) => {
        sentBy[name]!.push(content)
        return 'sent'
      }),
      editMessage: vi.fn(async () => undefined),
    })
    const internals = two.reader as unknown as {
      adapters: Map<string, ChannelAdapter>
      adapterKeysByCommunicationChannel: Map<string, string>
    }
    internals.adapters.set('slack:a', channelAdapter('a'))
    internals.adapters.set('slack:b', channelAdapter('b'))
    internals.adapterKeysByCommunicationChannel.set('slack:channels/slack-a', 'slack:a')
    internals.adapterKeysByCommunicationChannel.set('slack:channels/slack-b', 'slack:b')
    const onChannel = (name: string): SlackEnrollmentHandoff =>
      enrollmentHandoff({
        providerEventId: eventId,
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: name,
        },
      })
    await two.reader.handleSlackHandoff(onChannel('slack-a'))
    await two.reader.handleSlackHandoff(onChannel('slack-b'))
    await flush()
    const confirmRefs = (): unknown[] =>
      two.host.requests
        .filter(request => request.path === confirmPath)
        .map(
          request => (request.body as { communicationChannelRef: string }).communicationChannelRef
        )
    expect(confirmRefs()).toEqual(['channels/slack-a', 'channels/slack-b'])
    expect(sentBy).toEqual({ a: [confirmed], b: [confirmed] })
    await expect(two.reader.handleSlackHandoff(onChannel('slack-a'))).resolves.toEqual({
      ok: true,
    })
    await flush()
    expect(confirmRefs()).toHaveLength(2)
    expect(sentBy).toEqual({ a: [confirmed], b: [confirmed] })
    // The repeat on slack-a was refused at accept.
    expect(duplicateLines()).toHaveLength(2)

    // The marks are {seenAt} entries keyed by the receiving channel and event id.
    expect(late.entries.get(`enrollment:channels/${TARGET}:${eventId}`)).toEqual({
      seenAt: expect.any(Number),
    })
    expect([...two.entries.entries()]).toEqual([
      [`enrollment:channels/slack-a:${eventId}`, { seenAt: expect.any(Number) }],
      [`enrollment:channels/slack-b:${eventId}`, { seenAt: expect.any(Number) }],
    ])
  })
})

describe('Slack tool-approval clicks', () => {
  // S107 (R121, R122): rewrites H's "other callers await tool approvals and
  // keep their failure text"; every case goes through the queue.
  it('other callers keep the failure text when an approval call throws', async () => {
    quietLogs()
    const failure = DECISION_NOT_RECORDED

    // Case 1: a tool-approval action through the Teams hand-off.
    const teamsHost = new FakeMcpHost()
    teamsHost.approve = unreachable
    const teams = await teamsReader(teamsHost)
    const teamsPrompt = (teams.reader as unknown as ReaderInternals).teamsMessageFromHandoff(
      teamsHandoff('activity-prompt', 'run the tool')
    )
    if (!teamsPrompt) throw new Error('fixture prompt is not a valid Teams hand-off')
    storePendingApprovalFor(teams.reader, teamsPrompt)
    await expect(
      teams.reader.handleTeamsHandoff(teamsHandoff('activity-click', `tool:a:${CLICK_TOKEN}`))
    ).resolves.toEqual({ ok: true })
    await teams.reader.flushConversationQueues()
    expect(teamsHost.approveCount).toBe(1)
    const teamsReplies = vi.mocked(teams.adapter.sendMessage).mock.calls.map(call => call[1])
    expect(teamsReplies).toEqual([failure])
    expect(teamsReplies).not.toContain(TOOL_APPROVAL_UNCONFIRMED)

    // Case 2: a Telegram callback read by pollCycle.
    const telegramHost = new FakeMcpHost()
    telegramHost.approve = unreachable
    let polled: Message[] = []
    const telegram = await telegramPollReader(telegramHost, () => polled)
    storePendingApprovalFor(telegram.reader, telegramMessage('9000', 'run the tool'))
    polled = [telegramMessage('9002', `tool:a:${CLICK_TOKEN}`)]
    await telegram.pollOnce()
    expect(telegramHost.approveCount).toBe(1)
    const telegramReplies = vi.mocked(telegram.adapter.sendMessage).mock.calls.map(call => call[1])
    expect(telegramReplies).toEqual([failure])
    expect(telegramReplies).not.toContain(TOOL_APPROVAL_UNCONFIRMED)

    // Case 3: a typed /approve handed off from Slack.
    const typed = await harness()
    storePendingApproval(typed.reader)
    typed.host.approve = unreachable
    await expect(
      typed.reader.handleSlackHandoff(slackHandoff('ev-typed', '/approve'))
    ).resolves.toEqual({ ok: true })
    await typed.reader.flushConversationQueues()
    expect(typed.host.approveCount).toBe(1)
    expect(typed.sent.map(reply => reply.content)).toEqual([failure])
  })

  // S108 (R112, R214)
  it('a click whose approval call throws gets the neutral reply', async () => {
    quietLogs()
    const { host, sent, reader } = await harness()
    storePendingApproval(reader)
    host.approve = unreachable

    // R214: the neutral copy, and the pending approval is kept.
    await expect(
      reader.handleSlackHandoff(slackHandoff('ev-throw-1', `tool:a:${CLICK_TOKEN}`))
    ).resolves.toEqual({ ok: true })
    await reader.flushConversationQueues()
    expect(host.approveCount).toBe(1)
    expect(sent.map(reply => reply.content)).toEqual([TOOL_APPROVAL_UNCONFIRMED])
    expect(pendingCount(reader)).toBe(1)

    // A second click of the same card reaches the approve call again.
    host.approve = async () => json(200, { success: true })
    await reader.handleSlackHandoff(slackHandoff('ev-throw-2', `tool:a:${CLICK_TOKEN}`))
    await reader.flushConversationQueues()
    expect(host.approveCount).toBe(2)
    expect(sent.map(reply => reply.content)).toEqual([TOOL_APPROVAL_UNCONFIRMED, APPROVED])
    expect(pendingCount(reader)).toBe(0)

    // R112: mcp-host answering success:false with no code is a known failure.
    const answered = await harness()
    storePendingApproval(answered.reader)
    answered.host.approve = async () =>
      json(500, { success: false, error: 'Approval request not found' })
    await answered.reader.handleSlackHandoff(slackHandoff('ev-refused', `tool:a:${CLICK_TOKEN}`))
    await answered.reader.flushConversationQueues()
    expect(answered.host.approveCount).toBe(1)
    expect(answered.sent.map(reply => reply.content)).toEqual([DECISION_NOT_RECORDED])

    // The deny button: a throw gets the same neutral copy.
    const denied = await harness()
    storePendingApproval(denied.reader)
    denied.host.deny = unreachable
    await denied.reader.handleSlackHandoff(slackHandoff('ev-deny', `tool:d:${CLICK_TOKEN}`))
    await denied.reader.flushConversationQueues()
    expect(denied.host.denyCount).toBe(1)
    expect(denied.sent.map(reply => reply.content)).toEqual([TOOL_APPROVAL_UNCONFIRMED])
    expect(pendingCount(denied.reader)).toBe(1)
  })

  // S208 (R215, R219)
  it('a refusal code deletes the pending approval only when it is approval_not_pending', async () => {
    quietLogs()

    // Case 1: approve refused as not pending. The failure text, and the entry
    // is deleted, so a re-click finds no pending approval.
    const notPending = await harness()
    storePendingApproval(notPending.reader)
    notPending.host.approve = async () =>
      json(200, {
        success: false,
        error: 'No pending approval for request request-fixture',
        code: 'approval_not_pending',
      })
    await notPending.reader.handleSlackHandoff(
      slackHandoff('ev-not-pending-1', `tool:a:${CLICK_TOKEN}`)
    )
    await notPending.reader.flushConversationQueues()
    expect(notPending.host.approveCount).toBe(1)
    expect(pendingCount(notPending.reader)).toBe(0)
    await notPending.reader.handleSlackHandoff(
      slackHandoff('ev-not-pending-2', `tool:a:${CLICK_TOKEN}`)
    )
    await notPending.reader.flushConversationQueues()
    expect(notPending.host.approveCount).toBe(1)
    expect(notPending.sent.map(reply => reply.content)).toEqual([
      'This approval request is no longer pending.',
      NO_PENDING_APPROVAL,
    ])

    // Case 2: deny answered with another code (mcp-host's denial_not_saved).
    // The failure text, and the entry is kept, so a second deny click reaches
    // mcp-host again.
    const notSaved = await harness()
    storePendingApproval(notSaved.reader)
    notSaved.host.deny = async () =>
      json(200, {
        success: false,
        code: 'denial_not_saved',
        error: 'The tool call was cancelled, but the denial could not be saved.',
      })
    await notSaved.reader.handleSlackHandoff(
      slackHandoff('ev-not-saved-1', `tool:d:${CLICK_TOKEN}`)
    )
    await notSaved.reader.flushConversationQueues()
    expect(notSaved.host.denyCount).toBe(1)
    expect(pendingCount(notSaved.reader)).toBe(1)
    await notSaved.reader.handleSlackHandoff(
      slackHandoff('ev-not-saved-2', `tool:d:${CLICK_TOKEN}`)
    )
    await notSaved.reader.flushConversationQueues()
    expect(notSaved.host.denyCount).toBe(2)
    const deniedReply = "The tool will not be executed, but I couldn't save your denial."
    expect(notSaved.sent.map(reply => reply.content)).toEqual([deniedReply, deniedReply])
    // Neither case gets the neutral copy.
    expect([...notPending.sent, ...notSaved.sent].map(reply => reply.content)).not.toContain(
      TOOL_APPROVAL_UNCONFIRMED
    )
  })
})

describe('Teams enrollment refusal texts', () => {
  const enrollmentHandoff = {
    kind: 'teams.enrollment' as const,
    nonce: '123456',
    providerUserId: 'teams-user-1',
    providerDirectoryUserId: '11111111-2222-4333-8444-555555555555',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerConversationId: '19:channel-1@thread.tacv2;messageid=root-message-1',
    providerReplyToMessageId: 'root-message-1',
    providerChannelType: 'personal',
    providerEventId: 'teams:tenant-1:enrollment-activity-1',
    providerMessageId: 'activity-1',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
  }
  const confirmPath = '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'

  it('answers a 409 teams_directory_id_missing with the exact directory-id refusal text', async () => {
    quietLogs()
    const host = new FakeMcpHost()
    host.confirm = async () => json(409, { ok: false, error: 'teams_directory_id_missing' })
    const t = await teamsReader(host)

    await expect(t.reader.handleTeamsHandoff(enrollmentHandoff)).resolves.toEqual({ ok: true })

    expect(host.count(confirmPath)).toBe(1)
    expect(t.adapter.sendMessage).toHaveBeenCalledTimes(1)
    const text = String(vi.mocked(t.adapter.sendMessage).mock.calls[0]?.[1])
    expect(text).toBe(
      'Teams did not send a directory ID for your account, so this code cannot link it. ' +
        'Sign in to Teams with your organization account and send the code again.'
    )
    expect(text).not.toContain('Check that the code is active')
  })

  it('keeps the generic verification-failed text for another refusal (positive witness of the refusal path)', async () => {
    quietLogs()
    const host = new FakeMcpHost()
    host.confirm = async () => json(409, { ok: false, error: 'link_session_expired' })
    const t = await teamsReader(host)

    await expect(t.reader.handleTeamsHandoff(enrollmentHandoff)).resolves.toEqual({ ok: true })

    expect(host.count(confirmPath)).toBe(1)
    expect(t.adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(t.adapter.sendMessage).mock.calls[0]?.[1])).toBe(
      'Teams verification failed. Check that the code is active and try again.'
    )
  })
})
