// pr01-slack-accept-mark C6 S2, S3, S5, S6, S8 and S9: the reader and channel-reader joined
// over HTTP in one process. The real reader handler (`createServer`), channel-reader's real
// hand-off server (`createChannelReaderHandoffServer`) and its real
// `ChannelReader.handleSlackHandoff` with a real `SlackAdapter`. Stubs sit only at the
// boundaries: Slack's Web API (`@slack/web-api`), control-api (the fake verify-signature
// server) and the mcp-host RPC client channel-reader is given. Every server listens on a
// loopback port chosen at run time.
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { SlackAdapter } from '../../channel-reader/src/channels/slack.js'
import {
  type SlackHandoffRequest,
  type SlackHandoffResponse,
  createChannelReaderHandoffServer,
} from '../../channel-reader/src/handoffServer.js'
import { ChannelReader, type ChannelReaderOptions } from '../../channel-reader/src/main.js'
import type { MessageResponse } from '../../channel-reader/src/rpcClient.js'
import {
  adapterTestChannel,
  channelAdapterKey,
} from '../../channel-reader/src/testSupport/channelAdapterBinding.js'
import type { ReaderConfig } from '../src/config.js'
import {
  BOT_A_USER_ID,
  HUMAN_USER_ID,
  SLACK_CHANNEL_ID,
  SLACK_TEAM_ID,
  mention,
  slackHumanEvent,
} from './fixtures/slackCapture.js'
import {
  type FakeControlApi,
  type FakeSlackTarget,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

const slackApi = vi.hoisted(() => {
  // channel-reader's config reads these at import (channel-reader/src/config.ts). The
  // queue bounds are the ones channel-reader's vitest.config.ts sets; the host ref is the
  // one its own tests set (for example src/__tests__/conversationQueueOrder.test.ts).
  process.env.CLERUM_HOST_REF ??= 'test-host'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_DEPTH ??= '64'
  process.env.CLERUM_CONVERSATION_QUEUE_MAX_TOTAL ??= '256'
  return {
    clients: 0,
    authTest: vi.fn(),
    postMessage: vi.fn(),
    update: vi.fn(),
    postEphemeral: vi.fn(),
    conversationsInfo: vi.fn(),
    conversationsList: vi.fn(),
    conversationsHistory: vi.fn(),
    conversationsReplies: vi.fn(),
    usersInfo: vi.fn(),
    filesInfo: vi.fn(),
    filesUploadV2: vi.fn(),
  }
})

// The Slack Web API client channel-reader's adapter builds. The path names the copy
// channel-reader/src/channels/slack.ts resolves, so the stub replaces that module.
vi.mock('../../channel-reader/node_modules/@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    slackApi.clients += 1
    return {
      auth: { test: slackApi.authTest },
      chat: {
        postMessage: slackApi.postMessage,
        update: slackApi.update,
        postEphemeral: slackApi.postEphemeral,
      },
      conversations: {
        info: slackApi.conversationsInfo,
        list: slackApi.conversationsList,
        history: slackApi.conversationsHistory,
        replies: slackApi.conversationsReplies,
      },
      users: { info: slackApi.usersInfo },
      files: { info: slackApi.filesInfo, uploadV2: slackApi.filesUploadV2 },
    }
  }),
}))

// The run of every task mcp-host creates ends at once (see the helper).
vi.mock('../../channel-reader/src/progressClient.js', async () => ({
  createProgressStream: (
    await import('../../channel-reader/src/testSupport/endedProgressStream.js')
  ).createEndedProgressStream,
}))

type WebhookAnswer = { status: number; body: unknown }
type ChannelReaderRpc = NonNullable<ChannelReaderOptions['rpcClient']>

const SLACK_BOT_TOKEN = 'xoxb-fixture-token'
const HANDOFF_TOKEN = 'handoff-fixture-token'
const CONTROL_API_TOKEN = 'control-api-fixture-token'
const HOST_REF = 'test-host'
const NAMESPACE = 'channels'

const ACCEPTED: WebhookAnswer = { status: 200, body: { ok: true } }
const IGNORED: WebhookAnswer = { status: 200, body: { ok: true, ignored: true } }
const RETRY_ANSWER: WebhookAnswer = { status: 503, body: { error: 'channel_reader_retry' } }
const RATE_LIMITED: WebhookAnswer = { status: 429, body: { error: 'rate_limited' } }
const CR_OK: SlackHandoffResponse = { ok: true }
const CR_ADAPTER_UNAVAILABLE: SlackHandoffResponse = {
  ok: false,
  status: 503,
  error: 'slack_adapter_unavailable',
}
// The reply channel-reader posts when mcp-host refuses a message retryable
// (channel-reader/src/main.ts `CREATE_UNCONFIRMED_TEXT`).
const RETRYABLE_NOTICE_PREFIX = "I couldn't confirm that this request started."
const MCP_HOST_BUSY: MessageResponse = {
  success: false,
  error: { code: 'host_busy', message: 'host busy', retryable: true, provider: 'fixture' },
}
/** mcp-host's answer to an async create (mcp-host/src/messageHandler.ts). */
const CREATED: MessageResponse = { success: true, taskId: 'task-fixture-1', status: 'pending' }
const COMPLETED: MessageResponse = { success: true, status: 'completed', response: 'done' }

/**
 * Bot A's target. `replyOnlyWhenMentioned` is the stored option control-api still
 * sends; the reader does not read it, so every channel message here mentions bot A.
 */
function slackTarget(
  targetId: string,
  name: string,
  replyOnlyWhenMentioned: boolean
): FakeSlackTarget {
  return {
    targetId,
    hostRef: HOST_REF,
    namespace: NAMESPACE,
    name,
    botUserId: BOT_A_USER_ID,
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned,
  }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(next => {
    resolve = next
  })
  return { promise, resolve }
}

function rpcStub(): ChannelReaderRpc & {
  sendMessage: ReturnType<typeof vi.fn>
  confirmSlackLinkSession: ReturnType<typeof vi.fn>
} {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => CREATED),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => COMPLETED),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-fixture',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    confirmSlackLinkSession: vi.fn(async () => ({ ok: true as const })),
  }
}

/** One received hand-off: the body channel-reader's server parsed and its own answer. */
type ReceivedHandoff = { request: SlackHandoffRequest; answer: SlackHandoffResponse }

type Joint = {
  controlApi: FakeControlApi
  adapter: SlackAdapter
  channelReader: ChannelReader
  rpc: ReturnType<typeof rpcStub>
  received: ReceivedHandoff[]
  /** Runs after channel-reader answered hand-off `index`, before the answer is written. */
  setAnswerHold(hold: ((index: number) => Promise<void>) | null): void
  deliver(
    targetId: string,
    payload: Record<string, unknown>,
    retryNum?: string
  ): Promise<WebhookAnswer>
  click(targetId: string, triggerId: string, value: string): Promise<WebhookAnswer>
  /** POSTs a body to channel-reader's hand-off server directly. */
  postToChannelReader(body: Record<string, unknown>): Promise<WebhookAnswer>
  close(): Promise<void>
}

async function listenLoopback(server: http.Server): Promise<URL> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  return url
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
}

async function startJoint(params: {
  targets: FakeSlackTarget[]
  rateLimitMaxRequests: number
}): Promise<Joint> {
  const controlApi = await startFakeControlApi({ slackTargets: params.targets })

  // Every target of one scenario names the same CommunicationChannel; channel-reader
  // delivers a hand-off only through the adapter bound to that channel.
  const channelNames = [...new Set(params.targets.map(target => target.name))]
  expect(channelNames).toHaveLength(1)
  const channel = adapterTestChannel('slack', channelNames[0]!, {
    namespace: NAMESPACE,
    hostRef: HOST_REF,
    spec: { slackSettings: { workspaceId: SLACK_TEAM_ID } },
  })

  const adapter = new SlackAdapter()
  const rpc = rpcStub()
  const channelReader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    channels: [channel],
    adapters: new Map([[channelAdapterKey('slack', channel), adapter]]),
  })
  const clientsBefore = slackApi.clients
  // Binds the channel to the injected adapter and connects it.
  await channelReader.initializeAdapters(
    new Map([[channel.name, { slackBotToken: SLACK_BOT_TOKEN }]])
  )
  // Witness that the Slack stub replaced the Web API client: the adapter built its
  // clients from it and passed `auth.test`.
  expect(slackApi.clients).toBeGreaterThan(clientsBefore)
  expect(adapter.canDeliver()).toBe(true)
  const received: ReceivedHandoff[] = []
  let answerHold: ((index: number) => Promise<void>) | null = null
  const handoffServer = createChannelReaderHandoffServer(
    {
      handleSlackHandoff: async request => {
        const index = received.length
        const entry: ReceivedHandoff = {
          request,
          answer: { ok: false, status: 0, error: 'pending' },
        }
        received.push(entry)
        entry.answer = await channelReader.handleSlackHandoff(request)
        if (answerHold) await answerHold(index)
        return entry.answer
      },
    },
    HANDOFF_TOKEN
  )
  const handoffUrl = await listenLoopback(handoffServer)

  // A fresh reader module per scenario: its rate-limit buckets are module state.
  vi.resetModules()
  const { createServer } = await import('../src/server.js')
  const readerConfig: ReaderConfig = {
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: '',
    mcpHostTargets: [],
    enabledMedia: new Set(['slack']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 120_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: params.rateLimitMaxRequests,
    controlApiBaseUrl: controlApi.baseUrl,
    controlApiToken: CONTROL_API_TOKEN,
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate: handoffUrl.origin,
    channelReaderHandoffToken: HANDOFF_TOKEN,
    channelReaderHandoffTimeoutMs: 4000,
  }
  const reader = createServer(readerConfig)
  const readerUrl = await listenLoopback(reader)

  const post = async (
    targetId: string,
    contentType: string,
    body: string,
    retryNum?: string
  ): Promise<WebhookAnswer> => {
    const url = new URL(readerUrl)
    url.pathname = `/webhooks/slack/${encodeURIComponent(targetId)}`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
        'x-slack-signature': 'v0=fake-signature',
        ...(retryNum === undefined ? {} : { 'x-slack-retry-num': retryNum }),
      },
      body,
    })
    return { status: response.status, body: await response.json() }
  }

  return {
    controlApi,
    adapter,
    channelReader,
    rpc,
    received,
    setAnswerHold(hold) {
      answerHold = hold
    },
    deliver: (targetId, payload, retryNum) =>
      post(targetId, 'application/json', JSON.stringify(payload), retryNum),
    click: (targetId, triggerId, value) =>
      post(
        targetId,
        'application/x-www-form-urlencoded',
        new URLSearchParams({
          payload: JSON.stringify({
            type: 'block_actions',
            trigger_id: triggerId,
            user: { id: HUMAN_USER_ID },
            team: { id: SLACK_TEAM_ID },
            channel: { id: SLACK_CHANNEL_ID },
            message: { ts: '1810000999.000001' },
            actions: [{ value }],
          }),
        }).toString()
      ),
    async postToChannelReader(body) {
      const url = new URL(handoffUrl)
      url.pathname = '/internal/slack/handoff'
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${HANDOFF_TOKEN}` },
        body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    },
    async close() {
      answerHold = null
      await closeServer(reader)
      await closeServer(handoffServer)
      await controlApi.close()
      await channelReader.flushConversationQueues()
    },
  }
}

let consoleLog: MockInstance<typeof console.log>
let consoleWarn: MockInstance<typeof console.warn>
let consoleError: MockInstance<typeof console.error>
let tsSequence = 0

function nextTs(): string {
  tsSequence += 1
  return `1810100${String(tsSequence).padStart(3, '0')}.000300`
}

function plainLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map(call => String(call[0]))
}

/** The reader's JSON log records with `msg === message`; channel-reader's plain lines are skipped. */
function readerRecords(
  spy: { mock: { calls: unknown[][] } },
  message: string
): Record<string, unknown>[] {
  return plainLines(spy)
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.msg === message)
}

/** A record's own keys: the reader logger's envelope (`src/logger.ts` `emit`) is left out. */
function recordKeys(entry: Record<string, unknown>): string[] {
  const envelope = new Set(['ts', 'level', 'svc', 'module', 'msg'])
  return Object.keys(entry)
    .filter(key => !envelope.has(key))
    .sort()
}

/** channel-reader's job lines: one per message `handleMessages` took from the queue. */
function providerEventLines(providerEventId: string): string[] {
  return plainLines(consoleLog).filter(
    line => line === `[Main]   Provider Event: ${providerEventId}`
  )
}

/** Every `Duplicate provider message ignored` line, whatever its key prefix. */
function duplicateLines(): string[] {
  return plainLines(consoleWarn).filter(line =>
    line.startsWith('[Main] Duplicate provider message ignored:')
  )
}

function acceptDuplicateLine(channelName: string, providerEventId: string): string {
  return `[Main] Duplicate provider message ignored: accepted:${NAMESPACE}/${channelName}:${providerEventId}`
}

/** Texts channel-reader posted to Slack that start with `prefix`. */
function postedTexts(prefix: string): string[] {
  return slackApi.postMessage.mock.calls
    .map(call => String((call[0] as { text?: unknown }).text ?? ''))
    .filter(text => text.startsWith(prefix))
}

/** The provider event id the reader built for a human message (client_msg_id based). */
function messageEventId(payload: Record<string, unknown>): string {
  const event = payload.event as { client_msg_id: string; channel: string }
  return `slack:${SLACK_TEAM_ID}:${event.channel}:${event.client_msg_id}`
}

/** The second envelope Slack sends for one post: same `ts` and `client_msg_id`, its own `event_id`. */
function twinEnvelope(
  payload: Record<string, unknown>,
  eventType: 'message' | 'app_mention'
): Record<string, unknown> {
  const event = payload.event as { ts: string; text: string }
  const twin = slackHumanEvent({ eventType, text: event.text, ts: event.ts })
  expect(messageEventId(twin)).toBe(messageEventId(payload))
  expect(twin.event_id).not.toBe(payload.event_id)
  return twin
}

beforeEach(() => {
  consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  slackApi.authTest.mockReset().mockResolvedValue({
    ok: true,
    user: 'clerum_bot',
    user_id: BOT_A_USER_ID,
    team_id: SLACK_TEAM_ID,
  })
  slackApi.postMessage.mockReset().mockResolvedValue({ ok: true, ts: '1810100999.000100' })
  slackApi.update.mockReset().mockResolvedValue({ ok: true })
  slackApi.postEphemeral.mockReset().mockResolvedValue({ ok: true })
  slackApi.conversationsInfo.mockReset().mockResolvedValue({
    ok: true,
    channel: { id: SLACK_CHANNEL_ID, name: 'general', is_private: true },
  })
  slackApi.conversationsList.mockReset().mockResolvedValue({ ok: true, channels: [] })
  slackApi.conversationsHistory.mockReset().mockResolvedValue({ ok: true, messages: [] })
  slackApi.conversationsReplies.mockReset().mockResolvedValue({ ok: true, messages: [] })
  slackApi.usersInfo.mockReset().mockResolvedValue({ ok: true, user: { name: 'alice' } })
  slackApi.filesInfo.mockReset().mockResolvedValue({ ok: true, file: {} })
  slackApi.filesUploadV2.mockReset().mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Slack inbound, reader and channel-reader joined over HTTP', () => {
  // S2 (R2, R6): channel-reader accepted delivery 0, but its answer reached the reader
  // after the reader's wait ended, so the reader answered Slack 503 and Slack retried.
  it('a retry after a lost answer takes no second slot', { timeout: 20_000 }, async () => {
    const target = slackTarget('slack:joint-lost-answer', 'slack-joint-lost-answer', false)
    const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
    try {
      const lostAnswer = deferred()
      joint.setAnswerHold(async index => {
        if (index === 0) await lostAnswer.promise
      })
      const event = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} summarise the thread`,
        ts: nextTs(),
      })
      const providerEventId = messageEventId(event)

      expect(await joint.deliver(target.targetId, event)).toEqual(RETRY_ANSWER)
      lostAnswer.resolve()
      expect(await joint.deliver(target.targetId, event, '1')).toEqual(ACCEPTED)
      await joint.channelReader.flushConversationQueues()

      // Liveness witness: both deliveries reached channel-reader, which accepted the
      // first (its answer was lost) and refused the retry with the accept mark.
      expect(joint.received).toHaveLength(2)
      expect(joint.received.map(item => item.request.providerEventId)).toEqual([
        providerEventId,
        providerEventId,
      ])
      expect(joint.received.map(item => item.answer)).toEqual([CR_OK, CR_OK])
      expect(duplicateLines()).toEqual([acceptDuplicateLine(target.name, providerEventId)])
      // One queue slot: one job, one mcp-host call.
      expect(providerEventLines(providerEventId)).toHaveLength(1)
      expect(joint.rpc.sendMessage).toHaveBeenCalledTimes(1)
      // One answer in the channel: the run's result replaces the progress message.
      await vi.waitFor(() => expect(slackApi.update).toHaveBeenCalledTimes(1))
      expect(slackApi.postMessage).toHaveBeenCalledTimes(1)
      expect(slackApi.update.mock.calls[0]?.[0]).toMatchObject({
        channel: SLACK_CHANNEL_ID,
        ts: '1810100999.000100',
        text: COMPLETED.response,
      })
    } finally {
      await joint.close()
    }
  })

  // R22.1 to R22.16: in a channel or a group DM, Slack sends a `message` and an
  // `app_mention` copy of one post that mentions the bot, and both hand off the same
  // content. A 1:1 DM gets only the `message` copy, whose content keeps the mention.
  it('both copies hand off the same content', { timeout: 30_000 }, async () => {
    const target = slackTarget('slack:joint-copies', 'slack-joint-copies', true)
    const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
    const bot = mention(BOT_A_USER_ID)
    const groupDm = 'G0GROUPDM01'
    const oneToOneDm = 'D0DIRECT001'
    const contentOf = (providerEventId: string): unknown[] =>
      joint.received
        .filter(item => item.request.providerEventId === providerEventId)
        .map(item => (item.request as { content?: unknown }).content)
    try {
      const bothCopies: ReadonlyArray<
        readonly [row: string, text: string, content: string, channel?: string, threadTs?: string]
      > = [
        ['R22.1', `${bot} hi`, 'hi'],
        ['R22.2', `${bot}, please check`, ', please check'],
        ['R22.3', `${bot}status`, 'status'],
        ['R22.4', `<@${BOT_A_USER_ID}|bot-a> hi`, 'hi'],
        ['R22.5', `hi ${bot}`, `hi ${bot}`],
        ['R22.6', `${mention('U0PERSON001')} ${bot} hi`, `${mention('U0PERSON001')} ${bot} hi`],
        ['R22.8', `${bot} /approve`, '/approve'],
        ['R22.11', `${bot}, please check`, ', please check', undefined, '1810100000.000100'],
        ['R22.14', `  ${bot} hi`, 'hi'],
        ['R22.2, group DM', `${bot}, please check`, ', please check', groupDm],
        ['R22.3, group DM', `${bot}status`, 'status', groupDm],
      ]
      const oneCopy: ReadonlyArray<readonly [row: string, text: string, content: string]> = [
        ['R22.9', `${bot} hi`, `${bot} hi`],
        ['R22.10', bot, bot],
        ['R22.16', `${bot} approval-mode manual`, `${bot} approval-mode manual`],
      ]

      const expected: Array<[string, string, unknown[]]> = []
      for (const [row, text, content, channel, threadTs] of bothCopies) {
        const ts = nextTs()
        const copy = (eventType: 'message' | 'app_mention') =>
          slackHumanEvent({ eventType, text, ts, channel, threadTs })
        const message = copy('message')
        const appMention = copy('app_mention')
        expect(messageEventId(appMention)).toBe(messageEventId(message))
        expect(await joint.deliver(target.targetId, message)).toEqual(ACCEPTED)
        expect(await joint.deliver(target.targetId, appMention)).toEqual(ACCEPTED)
        expect(appMention.event_id).not.toBe(message.event_id)
        expected.push([row, messageEventId(message), [content, content]])
      }
      for (const [row, text, content] of oneCopy) {
        const message = slackHumanEvent({
          eventType: 'message',
          text,
          ts: nextTs(),
          channel: oneToOneDm,
        })
        expect(await joint.deliver(target.targetId, message)).toEqual(ACCEPTED)
        expected.push([row, messageEventId(message), [content]])
      }

      // R22.12, R22.13, R22.15: an edit, a forward and a file, each as its `message` and
      // its `app_mention` copy in a channel.
      const share = {
        is_share: true,
        author_name: 'fixture-author',
        author_id: 'U0PERSON001',
        text: 'the forwarded text',
      }
      const file = { id: 'F0FIXTURE01', name: 'doc.pdf', mimetype: 'application/pdf', size: 100 }
      const builtCopies: ReadonlyArray<
        readonly [
          row: string,
          message: Record<string, unknown>,
          appMention: Record<string, unknown>,
          content: string,
        ]
      > = (() => {
        const edit = (() => {
          const ts = nextTs()
          const editedTs = nextTs()
          const message = slackHumanEvent({ eventType: 'message', text: `${bot}status`, ts })
          const original = message.event as Record<string, unknown>
          message.event = {
            type: 'message',
            subtype: 'message_changed',
            hidden: true,
            channel: original.channel,
            ts: editedTs,
            event_ts: editedTs,
            message: { ...original, edited: { user: original.user, ts: editedTs } },
            previous_message: { ...original, text: `${bot} before the edit` },
          }
          const appMention = slackHumanEvent({ eventType: 'app_mention', text: `${bot}status`, ts })
          ;(appMention.event as Record<string, unknown>).edited = {
            user: original.user,
            ts: editedTs,
          }
          return [message, appMention] as const
        })()
        const withEventFields = (extra: Record<string, unknown>, text: string) => {
          const ts = nextTs()
          return (['message', 'app_mention'] as const).map(eventType => {
            const event = slackHumanEvent({ eventType, text, ts })
            Object.assign(event.event as Record<string, unknown>, extra)
            return event
          })
        }
        const [shareMessage, shareAppMention] = withEventFields(
          { attachments: [share] },
          `${bot}, please check`
        )
        const [fileMessage, fileAppMention] = withEventFields(
          { subtype: 'file_share', files: [file] },
          bot
        )
        return [
          ['R22.12', edit[0], edit[1], 'status'],
          [
            'R22.13',
            shareMessage!,
            shareAppMention!,
            ', please check\n\nForwarded message from fixture-author (U0PERSON001):\nthe forwarded text',
          ],
          ['R22.15', fileMessage!, fileAppMention!, ''],
        ]
      })()
      for (const [row, message, appMention, content] of builtCopies) {
        expect(await joint.deliver(target.targetId, message)).toEqual(ACCEPTED)
        expect(await joint.deliver(target.targetId, appMention)).toEqual(ACCEPTED)
        const ids = joint.received.slice(-2).map(item => item.request.providerEventId)
        expect(ids[0]).toBe(ids[1])
        expected.push([row, ids[0]!, [content, content]])
      }
      await joint.channelReader.flushConversationQueues()

      // Liveness witness: two hand-offs per channel row and one per 1:1 DM row reached
      // channel-reader.
      expect(joint.received).toHaveLength(
        (bothCopies.length + builtCopies.length) * 2 + oneCopy.length
      )
      expect(expected.map(([row, id]) => [row, contentOf(id)])).toEqual(
        expected.map(([row, , contents]) => [row, contents])
      )
    } finally {
      await joint.close()
    }
  })

  // R22.7: a post that is only the mention, in a channel: both copies are refused, and the
  // same fake hands off R22.1, so the refusal is the reader's.
  it('a post that is only the mention is refused in both copies', { timeout: 20_000 }, async () => {
    const target = slackTarget('slack:joint-only-mention', 'slack-joint-only-mention', true)
    const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
    try {
      const only = slackHumanEvent({
        eventType: 'message',
        text: mention(BOT_A_USER_ID),
        ts: nextTs(),
      })
      const onlyCopy = twinEnvelope(only, 'app_mention')
      expect(await joint.deliver(target.targetId, only)).toEqual(IGNORED)
      expect(await joint.deliver(target.targetId, onlyCopy)).toEqual(IGNORED)
      const hi = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} hi`,
        ts: nextTs(),
      })
      expect(await joint.deliver(target.targetId, hi)).toEqual(ACCEPTED)
      await joint.channelReader.flushConversationQueues()
      expect(joint.received.map(item => item.request.providerEventId)).toEqual([messageEventId(hi)])
    } finally {
      await joint.close()
    }
  })

  // S15, reader half (R40, R41, LV-5): a post that is only the mention opens the thread
  // (`opensThread: true`) and is not handed off; once control-api answers that the bot
  // follows the thread alone, an unmentioned reply in it is handed off.
  it('a bare mention opens the thread and is not handed off', { timeout: 20_000 }, async () => {
    const target = slackTarget('slack:joint-bare-mention', 'slack-joint-bare-mention', true)
    const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
    try {
      const root = slackHumanEvent({
        eventType: 'app_mention',
        text: mention(BOT_A_USER_ID),
        ts: nextTs(),
      })
      const rootCopy = twinEnvelope(root, 'message')
      expect(await joint.deliver(target.targetId, root)).toEqual(IGNORED)
      expect(await joint.deliver(target.targetId, rootCopy)).toEqual(IGNORED)
      expect(joint.received).toHaveLength(0)
      // Witness: both copies reached control-api's verify route with `opensThread: true`.
      expect(
        joint.controlApi.slackVerifyRequests
          .filter(request => request.targetId === target.targetId)
          .map(request => [request.botIdentity, request.opensThread])
      ).toEqual([
        ['required', true],
        ['required', true],
      ])

      // Witness: the same channel-reader fake receives a mentioned post.
      const hi = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} hi`,
        ts: nextTs(),
      })
      expect(await joint.deliver(target.targetId, hi)).toEqual(ACCEPTED)

      joint.controlApi.setSlackThreadState(target.targetId, 'sole')
      const rootTs = (root.event as { ts: string }).ts
      const reply = slackHumanEvent({
        eventType: 'message',
        text: 'and the reply',
        ts: nextTs(),
        threadTs: rootTs,
      })
      expect(await joint.deliver(target.targetId, reply)).toEqual(ACCEPTED)
      await joint.channelReader.flushConversationQueues()
      expect(
        joint.received.map(item => [
          item.request.providerEventId,
          (item.request as { content?: unknown }).content,
        ])
      ).toEqual([
        [messageEventId(hi), 'hi'],
        [messageEventId(reply), 'and the reply'],
      ])
    } finally {
      await joint.close()
    }
  })

  // S3 (R11, R12): Slack sends an `app_mention` and a `message` envelope for one post that
  // mentions the bot; both carry the post's provider event id.
  it('twin envelopes run one job, also after a retryable end', { timeout: 20_000 }, async () => {
    const target = slackTarget('slack:joint-twins', 'slack-joint-twins', true)
    const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
    try {
      // mcp-host ends every message retryable: the job posts a notice and leaves no
      // `provider:` mark.
      joint.rpc.sendMessage.mockResolvedValue(MCP_HOST_BUSY)
      const text = `${mention(BOT_A_USER_ID)} summarise the thread`

      // R11: twins in flight together.
      const concurrent = slackHumanEvent({ eventType: 'app_mention', text, ts: nextTs() })
      const concurrentTwin = twinEnvelope(concurrent, 'message')
      expect(
        await Promise.all([
          joint.deliver(target.targetId, concurrent),
          joint.deliver(target.targetId, concurrentTwin),
        ])
      ).toEqual([ACCEPTED, ACCEPTED])
      await joint.channelReader.flushConversationQueues()

      // R12: the twin arrives after the first job ended retryable.
      const sequential = slackHumanEvent({ eventType: 'app_mention', text, ts: nextTs() })
      expect(await joint.deliver(target.targetId, sequential)).toEqual(ACCEPTED)
      await joint.channelReader.flushConversationQueues()
      expect(postedTexts(RETRYABLE_NOTICE_PREFIX)).toHaveLength(2)
      expect(await joint.deliver(target.targetId, twinEnvelope(sequential, 'message'))).toEqual(
        ACCEPTED
      )
      await joint.channelReader.flushConversationQueues()

      const concurrentId = messageEventId(concurrent)
      const sequentialId = messageEventId(sequential)
      // Liveness witness: every envelope was handed off, and each post's second one met
      // the accept mark.
      expect(joint.received.map(item => item.request.providerEventId)).toEqual([
        concurrentId,
        concurrentId,
        sequentialId,
        sequentialId,
      ])
      expect(duplicateLines()).toEqual([
        acceptDuplicateLine(target.name, concurrentId),
        acceptDuplicateLine(target.name, sequentialId),
      ])
      // One job and one notice per post.
      expect(providerEventLines(concurrentId)).toHaveLength(1)
      expect(providerEventLines(sequentialId)).toHaveLength(1)
      expect(joint.rpc.sendMessage).toHaveBeenCalledTimes(2)
      expect(postedTexts(RETRYABLE_NOTICE_PREFIX)).toHaveLength(2)
    } finally {
      await joint.close()
    }
  })

  // S5 (R3, R5): the adapter went down after channel-reader accepted an event; Slack's
  // last retry of that event is answered from the accept mark.
  it(
    'the last retry of an accepted event is not reported as dropped',
    { timeout: 20_000 },
    async () => {
      const target = slackTarget('slack:joint-last-retry', 'slack-joint-last-retry', false)
      const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
      try {
        const accepted = slackHumanEvent({
          eventType: 'message',
          text: `${mention(BOT_A_USER_ID)} first post`,
          ts: nextTs(),
        })
        expect(await joint.deliver(target.targetId, accepted)).toEqual(ACCEPTED)
        await joint.channelReader.flushConversationQueues()
        expect(providerEventLines(messageEventId(accepted))).toHaveLength(1)

        await joint.adapter.disconnect()
        expect(joint.adapter.canDeliver()).toBe(false)
        // At the same moment, the last retry of the accepted event and of a control event
        // that channel-reader never accepted.
        const control = slackHumanEvent({
          eventType: 'message',
          text: `${mention(BOT_A_USER_ID)} control post`,
          ts: nextTs(),
        })
        expect(
          await Promise.all([
            joint.deliver(target.targetId, accepted, '3'),
            joint.deliver(target.targetId, control, '3'),
          ])
        ).toEqual([ACCEPTED, ACCEPTED])

        const answers = new Map(
          joint.received.slice(1).map(item => [item.request.providerEventId, item.answer])
        )
        expect(answers.get(messageEventId(accepted))).toEqual(CR_OK)
        expect(answers.get(messageEventId(control))).toEqual(CR_ADAPTER_UNAVAILABLE)
        expect(duplicateLines()).toEqual([
          acceptDuplicateLine(target.name, messageEventId(accepted)),
        ])
        // Only the control event is reported as dropped. Liveness witness: the drop is
        // logged for the event that met the down adapter.
        const dropped = readerRecords(consoleError, 'slack_handoff_dropped')
        expect(dropped).toEqual([
          expect.objectContaining({
            status: 503,
            error: 'slack_adapter_unavailable',
            providerEventId: messageEventId(control),
          }),
        ])
      } finally {
        await joint.close()
      }
    }
  )

  // S6 (R22-R24): enrollment events and clicks are handed off on every delivery;
  // channel-reader's enrollment mark stops a second confirm of one event.
  it(
    'an enrollment event confirms once; its retry is handed off',
    { timeout: 20_000 },
    async () => {
      const target = slackTarget('slack:joint-enrollment', 'slack-joint-enrollment', true)
      const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
      const confirmsFor = (nonce: string) =>
        joint.rpc.confirmSlackLinkSession.mock.calls.filter(
          call => (call[0] as { nonce: string }).nonce === nonce
        )
      try {
        // R22: delivery 0 and Slack's retry of one enrollment event.
        const event = slackHumanEvent({
          eventType: 'message',
          text: `${mention(BOT_A_USER_ID)} verify 975310`,
          ts: nextTs(),
        })
        expect(await joint.deliver(target.targetId, event)).toEqual(ACCEPTED)
        await vi.waitFor(() => expect(confirmsFor('975310')).toHaveLength(1))
        expect(await joint.deliver(target.targetId, event, '1')).toEqual(ACCEPTED)
        expect(joint.received.map(item => item.request.kind)).toEqual([
          'slack.enrollment',
          'slack.enrollment',
        ])
        expect(joint.received.map(item => item.answer)).toEqual([CR_OK, CR_OK])
        // The retry met channel-reader's enrollment mark (channel-reader logs this record as JSON).
        expect(readerRecords(consoleWarn, 'slack_enrollment_duplicate_ignored')).toEqual([
          expect.objectContaining({ communicationChannelName: target.name }),
        ])
        expect(confirmsFor('975310')).toHaveLength(1)

        // R23: twin envelopes of one enrollment post, both in flight while the metadata is read.
        slackApi.conversationsInfo.mockClear()
        const metadataGate = deferred()
        slackApi.conversationsInfo.mockImplementation(async () => {
          await metadataGate.promise
          return { ok: true, channel: { id: SLACK_CHANNEL_ID, name: 'general', is_private: true } }
        })
        const twin = slackHumanEvent({
          eventType: 'app_mention',
          text: `${mention(BOT_A_USER_ID)} verify 864201`,
          ts: nextTs(),
        })
        expect(
          await Promise.all([
            joint.deliver(target.targetId, twin),
            joint.deliver(target.targetId, twinEnvelope(twin, 'message')),
          ])
        ).toEqual([ACCEPTED, ACCEPTED])
        // Liveness witness: both twins reached channel-reader and both read the metadata.
        await vi.waitFor(() => expect(slackApi.conversationsInfo).toHaveBeenCalledTimes(2))
        metadataGate.resolve()
        await vi.waitFor(() => expect(confirmsFor('864201')).toHaveLength(1))
        // Both detached blocks have ended once the confirm's reply was posted.
        await vi.waitFor(() => expect(slackApi.postMessage).toHaveBeenCalledTimes(2))
        expect(confirmsFor('864201')).toHaveLength(1)

        // R24: an enrollment click has no event id; each click confirms.
        expect(
          await joint.click(
            target.targetId,
            'trigger-joint-enroll',
            'workflow_approval_link:864202'
          )
        ).toEqual(ACCEPTED)
        expect(
          await joint.click(
            target.targetId,
            'trigger-joint-enroll',
            'workflow_approval_link:864202'
          )
        ).toEqual(ACCEPTED)
        await vi.waitFor(() => expect(confirmsFor('864202')).toHaveLength(2))

        expect(joint.received).toHaveLength(6)
        expect(joint.received.every(item => item.request.kind === 'slack.enrollment')).toBe(true)
        expect(slackApi.conversationsInfo).toHaveBeenCalledTimes(4)
      } finally {
        await joint.close()
      }
    }
  )

  // S8 (R3, R4, R29): no mark is written for a 503 or a 400; Slack's last retry is dropped
  // once, and the Key is accepted when it is sent again with the adapter back.
  it('503 and 400 write no mark; retry 3 is dropped once', { timeout: 20_000 }, async () => {
    const target = slackTarget('slack:joint-no-mark', 'slack-joint-no-mark', false)
    const joint = await startJoint({ targets: [target], rateLimitMaxRequests: 120 })
    try {
      await joint.adapter.disconnect()
      const event = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} post while down`,
        ts: nextTs(),
      })
      const providerEventId = messageEventId(event)

      expect(await joint.deliver(target.targetId, event, '1')).toEqual(RETRY_ANSWER)
      expect(await joint.deliver(target.targetId, event, '2')).toEqual(RETRY_ANSWER)
      expect(await joint.deliver(target.targetId, event, '3')).toEqual(ACCEPTED)
      expect(readerRecords(consoleWarn, 'slack_handoff_transient')).toHaveLength(2)
      const dropped = readerRecords(consoleError, 'slack_handoff_dropped')
      expect(dropped).toHaveLength(1)
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerEventId', 'status'])
      expect(dropped[0]).toMatchObject({
        level: 'error',
        status: 503,
        error: 'slack_adapter_unavailable',
        providerEventId,
      })

      // R29: channel-reader refuses an invalid body of the same Key with 400. The reader
      // only hands off bodies that pass its own normalizer, so this leg posts to
      // channel-reader's hand-off server directly.
      const invalid = { ...(joint.received[0]!.request as Record<string, unknown>), content: '' }
      expect(await joint.postToChannelReader(invalid)).toEqual({
        status: 400,
        body: { ok: false, error: 'invalid_slack_message_handoff' },
      })

      // The adapter is back; the event is sent again and accepted. Liveness witness: its job.
      await joint.adapter.connect({ slackBotToken: SLACK_BOT_TOKEN })
      expect(joint.adapter.canDeliver()).toBe(true)
      expect(await joint.deliver(target.targetId, event)).toEqual(ACCEPTED)
      await joint.channelReader.flushConversationQueues()
      expect(joint.received.map(item => item.answer)).toEqual([
        CR_ADAPTER_UNAVAILABLE,
        CR_ADAPTER_UNAVAILABLE,
        CR_ADAPTER_UNAVAILABLE,
        { ok: false, status: 400, error: 'invalid_slack_message_handoff' },
        CR_OK,
      ])
      expect(providerEventLines(providerEventId)).toHaveLength(1)
      expect(duplicateLines()).toEqual([])
      expect(readerRecords(consoleError, 'slack_handoff_dropped')).toHaveLength(1)
    } finally {
      await joint.close()
    }
  })

  // S9 (R17, MS-1): one signed event replayed within Slack's signature window, each copy
  // with a forged retry header and another spelling of the target id control-api resolves
  // to one channel.
  it('a replay with a forged retry header and several spellings', { timeout: 30_000 }, async () => {
    const spellings = (channelName: string) =>
      Array.from({ length: 11 }, (_unused, index) =>
        slackTarget(
          `slack:${channelName}-spelling-${String(index + 1).padStart(2, '0')}`,
          channelName,
          false
        )
      )
    const replay = async (
      joint: Joint,
      targets: FakeSlackTarget[],
      event: Record<string, unknown>
    ) => {
      const answers: WebhookAnswer[] = []
      for (const [index, target] of targets.entries()) {
        answers.push(await joint.deliver(target.targetId, event, String((index % 3) + 1)))
      }
      await joint.channelReader.flushConversationQueues()
      return answers
    }

    // A bucket larger than the replay: every copy is handed off and one is accepted.
    const wide = spellings('slack-joint-replay')
    const wideJoint = await startJoint({ targets: wide, rateLimitMaxRequests: 120 })
    try {
      const event = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} replayed post`,
        ts: nextTs(),
      })
      const providerEventId = messageEventId(event)
      expect(await replay(wideJoint, wide, event)).toEqual(Array(11).fill(ACCEPTED))
      // Liveness witness: the 11 copies were verified and reached channel-reader.
      expect(wideJoint.controlApi.slackVerifyCalls).toEqual(wide.map(target => target.targetId))
      expect(wideJoint.received).toHaveLength(11)
      expect(wideJoint.received.every(item => item.answer.ok)).toBe(true)
      expect(duplicateLines()).toEqual(
        Array(10).fill(acceptDuplicateLine('slack-joint-replay', providerEventId))
      )
      expect(providerEventLines(providerEventId)).toHaveLength(1)
      expect(wideJoint.rpc.sendMessage).toHaveBeenCalledTimes(1)
    } finally {
      await wideJoint.close()
    }

    // A bucket of 4: the spellings share the verified channel's bucket.
    consoleWarn.mockClear()
    consoleLog.mockClear()
    const narrow = spellings('slack-joint-replay-bucket')
    const narrowJoint = await startJoint({ targets: narrow, rateLimitMaxRequests: 4 })
    try {
      const event = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} replayed post`,
        ts: nextTs(),
      })
      const providerEventId = messageEventId(event)
      expect(await replay(narrowJoint, narrow, event)).toEqual([
        ...Array(4).fill(ACCEPTED),
        ...Array(7).fill(RATE_LIMITED),
      ])
      expect(narrowJoint.controlApi.slackVerifyCalls).toHaveLength(11)
      expect(narrowJoint.received).toHaveLength(4)
      expect(providerEventLines(providerEventId)).toHaveLength(1)
      expect(duplicateLines()).toEqual(
        Array(3).fill(acceptDuplicateLine('slack-joint-replay-bucket', providerEventId))
      )
    } finally {
      await narrowJoint.close()
    }
  })
})
