import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runErrorText } from '../channels/slackText'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { type ApprovalDecisionResult, type MessageResponse, RPCClient } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  CommunicationChannelCRD,
  Message,
  ProviderTargetIdentity,
  SendMessageOptions,
  TelegramProviderChatType,
} from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

const NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'
const AMBIGUOUS_REPLY_TELEGRAM =
  'More than one approval is waiting here. Use the buttons on the approval message you mean, ' +
  'or reply to that message with the command.'
const AMBIGUOUS_REPLY =
  'More than one approval is waiting here. Use the buttons on the approval message you mean.'
const NOT_WAITING_PROMPT_REPLY_TELEGRAM =
  'The message you replied to has no approval waiting. Use the buttons on a current ' +
  'approval message, or reply to that message with the command.'
const SERVER_TEXT = 'The agent wants to run a tool.'

// ── Bot API updates ──────────────────────────────────────────────────────────

type TelegramUser = { id: number; is_bot: boolean; first_name: string; username?: string }
type TelegramChat = {
  id: number
  type: Exclude<TelegramProviderChatType, 'channel'>
  title?: string
  first_name?: string
  is_forum?: true
}
type TelegramEntity = { type: 'bot_command' | 'mention'; offset: number; length: number }

/**
 * A Telegram Bot API `Message`, as grammy hands it to the `message:text`
 * handler. Built from the documented shape (`@grammyjs/types` 3.25.0,
 * message.d.ts), not from a captured update. `message_thread_id` is the forum
 * topic or the thread of a reply; `is_topic_message` is true only for a
 * message sent to a forum topic.
 */
type TelegramUpdateMessage = {
  message_id: number
  from: TelegramUser
  chat: TelegramChat
  date: number
  text: string
  entities?: TelegramEntity[]
  message_thread_id?: number | string
  is_topic_message?: true
  reply_to_message?: {
    message_id: number
    from: TelegramUser
    chat: TelegramChat
    date: number
    text: string
  }
}

const SENDER: TelegramUser = {
  id: 123456,
  is_bot: false,
  first_name: 'Fixture',
  username: 'fixture_user',
}
const PRIVATE_CHAT: TelegramChat = { id: 123456, type: 'private', first_name: 'Fixture' }
const BASIC_GROUP: TelegramChat = { id: -4242001, type: 'group', title: 'Fixture group' }
const SUPERGROUP: TelegramChat = { id: -1009002, type: 'supergroup', title: 'Fixture supergroup' }
const FORUM: TelegramChat = {
  id: -1009001,
  type: 'supergroup',
  title: 'Fixture forum',
  is_forum: true,
}
const TOPIC_T = 11
/** Two reply-chain thread ids of a chat that is not a forum (hypothesis H1). */
const REPLY_THREAD_ID = 4242
const OTHER_REPLY_THREAD_ID = 4343

function documentedEntities(text: string): TelegramEntity[] {
  const entities: TelegramEntity[] = []
  for (const match of text.matchAll(/(^|\s)(\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]{3,64})?)/g)) {
    entities.push({
      type: 'bot_command',
      offset: match.index + match[1].length,
      length: match[2].length,
    })
  }
  for (const match of text.matchAll(/(^|\s)(@[A-Za-z0-9_]{3,64})/g)) {
    entities.push({
      type: 'mention',
      offset: match.index + match[1].length,
      length: match[2].length,
    })
  }
  return entities.sort((a, b) => a.offset - b.offset)
}

let nextMessageId = 700

type UpdateOptions = {
  /** A reply to a message of this user. */
  replyTo?: TelegramUser
  /** `message_thread_id` with no topic flag: the thread of a reply. */
  replyThreadId?: number
  /** A forum topic: `message_thread_id` with `is_topic_message`. */
  topic?: number
  /**
   * The `message_id` of the message `replyTo` sent; by default the previous
   * update. A reply to a prompt passes the prompt's message id.
   */
  replyToMessageId?: string
}

function update(
  chat: TelegramChat,
  text: string,
  options: UpdateOptions = {}
): TelegramUpdateMessage {
  nextMessageId += 1
  const message: TelegramUpdateMessage = {
    message_id: nextMessageId,
    from: SENDER,
    chat,
    date: 1764500000,
    text,
  }
  const entities = documentedEntities(text)
  if (entities.length > 0) message.entities = entities
  if (options.topic !== undefined) {
    message.message_thread_id = options.topic
    message.is_topic_message = true
  } else if (options.replyThreadId !== undefined) {
    message.message_thread_id = options.replyThreadId
  }
  if (options.replyTo) {
    message.reply_to_message = {
      message_id:
        options.replyToMessageId === undefined
          ? nextMessageId - 1
          : Number(options.replyToMessageId),
      from: options.replyTo,
      chat,
      date: 1764499990,
      text: 'An earlier message.',
    }
  }
  return message
}

// ── The producer ─────────────────────────────────────────────────────────────

type TelegramBot = { channelName: string; botId: number; username: string }
const BOT_A: TelegramBot = { channelName: 'telegram-a', botId: 1001, username: 'bot_a' }
const BOT_B: TelegramBot = { channelName: 'telegram-b', botId: 1002, username: 'bot_b' }

function botUser(bot: TelegramBot): TelegramUser {
  return { id: bot.botId, is_bot: true, first_name: 'Fixture bot', username: bot.username }
}

/**
 * The CommunicationChannels the messages of this file name in their provider
 * target: one per Telegram bot, plus the Slack and Teams channels.
 */
const TELEGRAM_A_CHANNEL = adapterTestChannel('telegram', BOT_A.channelName)
const TELEGRAM_B_CHANNEL = adapterTestChannel('telegram', BOT_B.channelName)
const SLACK_A_CHANNEL = adapterTestChannel('slack', 'slack-a')
const TEAMS_A_CHANNEL = adapterTestChannel('teams', 'teams-a')

function providerTarget(bot: TelegramBot) {
  return {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: bot.channelName,
  }
}

/**
 * The producer call the Telegram adapter makes for a text message, with the
 * field mapping of the `message:text` handler in channels/telegram.ts,
 * thread id and topic flag included.
 */
function buildThrough(bot: TelegramBot, message: TelegramUpdateMessage): Message | null {
  return buildTelegramOperationalMessage(producerParams(bot, message))
}

/** The producer parameters the Telegram text handler passes for `message` received by `bot`. */
function producerParams(
  bot: TelegramBot,
  message: TelegramUpdateMessage
): Parameters<typeof buildTelegramOperationalMessage>[0] {
  return {
    text: message.text,
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    senderId: String(message.from.id),
    senderIsBot: message.from.is_bot,
    hasSenderChat: false,
    messageId: message.message_id,
    date: message.date,
    threadId: message.message_thread_id,
    isTopicMessage: message.is_topic_message === true,
    rawMessage: message as unknown as Record<string, unknown>,
    allowedSenders: null,
    expectedChatType: message.chat.type,
    requireMention: false,
    botId: bot.botId,
    botUsernameLower: bot.username,
    providerTarget: providerTarget(bot),
  }
}

let nextCallbackId = 9000

/**
 * The producer call the Telegram adapter makes for a press of a tool-approval
 * button, with the field mapping of the callback handler in
 * channels/telegram.ts: the content is the button's callback data, and the
 * thread id and topic flag are those of the prompt message the button belongs
 * to (`message`, the update that triggered the prompt, carries the same ones).
 */
function buildButtonPressThrough(
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  callbackData: string
): Message {
  nextCallbackId += 1
  const built = buildTelegramOperationalMessage({
    text: callbackData,
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    senderId: String(SENDER.id),
    senderIsBot: false,
    hasSenderChat: false,
    messageId: nextCallbackId,
    date: message.date,
    threadId: message.message_thread_id,
    isTopicMessage: message.is_topic_message === true,
    rawMessage: { callback_data: callbackData },
    allowedSenders: null,
    expectedChatType: message.chat.type,
    requireMention: false,
    botId: bot.botId,
    botUsernameLower: bot.username,
    providerTarget: providerTarget(bot),
    providerEventId: `telegram:${message.chat.id}:callback:${nextCallbackId}`,
  })
  if (!built) throw new Error('the button press was dropped by the producer')
  return built
}

// ── mcp-host's progress stream ──────────────────────────────────────────────

/** A task as mcp-host reports it while it waits on a tool approval. */
type McpHostTask = {
  requestId: string
  userId: string
  serverText: string
  /** The result mcp-host has stored for the task, once it has one. */
  result?: MessageResponse
}

const PROGRESS_STREAM_URL_RE =
  /^http:\/\/mcp-host\.test\/v1\/runtime\/tasks\/([^/]+)\/progress\/stream$/

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * The progress stream mcp-host serves for a task that suspends on a tool
 * approval, each frame as `writeSseEvent` writes it
 * (mcp-host/src/server/routes.ts:589-592): `waiting`, `open`, then the
 * `suspended` event of SseProgressReporter
 * (mcp-host/src/progress/sseProgressReporter.ts:178-194).
 */
function suspendedProgressFrames(taskId: string, task: McpHostTask): string[] {
  const ts = '2026-12-01T10:00:00.000Z'
  return [
    sseFrame('waiting', { taskId, ts }),
    sseFrame('open', { taskId, ts }),
    sseFrame('suspended', {
      taskId,
      requestId: task.requestId,
      displayName: 'Shell',
      reason: 'approval_required',
    }),
  ]
}

/** The `terminal` event of SseProgressReporter (sseProgressReporter.ts:55-63). */
function terminalFrame(data: {
  taskId: string
  status: 'completed' | 'failed' | 'cancelled'
  reason?: string
  error?: { code: string; message: string; retryable: boolean; provider: string }
}): Uint8Array {
  return new TextEncoder().encode(sseFrame('terminal', data))
}

let tasks: Map<string, McpHostTask>
let streamControllers: ReadableStreamDefaultController<Uint8Array>[]
/**
 * mcp-host's answers to the approve route, in order, for the tests that send
 * decisions through the real RPCClient. The route answers a refused decision
 * with HTTP 200 and the handler's result as JSON (mcp-host/src/server/routes.ts:919-920);
 * an Error stands for a fetch that throws.
 */
type ApproveRouteBody = { success: boolean; error?: string; code?: string }
let approveRouteAnswers: Array<ApproveRouteBody | Error>

const APPROVE_ROUTE_URL = 'http://mcp-host.test/v1/runtime/approvals/approve'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  tasks = new Map()
  streamControllers = []
  approveRouteAnswers = []
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async input => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === APPROVE_ROUTE_URL) {
        const answer = approveRouteAnswers.shift()
        if (answer === undefined) throw new Error('the test has no answer for the approve route')
        if (answer instanceof Error) throw answer
        return new Response(JSON.stringify(answer), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const match = PROGRESS_STREAM_URL_RE.exec(url)
      const taskId = match ? decodeURIComponent(match[1]) : undefined
      const task = taskId ? tasks.get(taskId) : undefined
      if (!taskId || !task) return new Response('not found', { status: 404 })
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControllers.push(controller)
          for (const frame of suspendedProgressFrames(taskId, task)) {
            controller.enqueue(encoder.encode(frame))
          }
          // Left open, as mcp-host keeps it open after `suspended`.
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
  )
})

afterEach(() => {
  for (const controller of streamControllers) controller.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── The reader ───────────────────────────────────────────────────────────────

const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    // As mcp-host answers for the tasks of the progress stream: the server
    // text while the task waits, the stored result once it has one
    // (mcp-host/src/main.ts:2463-2508).
    getTaskResult: vi.fn(async (taskId: string) => {
      const task = tasks.get(taskId)
      if (!task) return { success: true, status: 'pending' } as MessageResponse
      if (task.result) return task.result
      return {
        success: true,
        status: 'waiting_approval',
        approval: {
          taskId,
          requestId: task.requestId,
          userId: task.userId,
          notification: task.serverText,
        },
      } as MessageResponse
    }),
    sendApproval: vi.fn(async (): Promise<ApprovalDecisionResult> => ({ success: true })),
    sendDenial: vi.fn(async (): Promise<ApprovalDecisionResult> => ({ success: true })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => ({
      approvalRequestId: '0b9d2f1e-4c3a-4b8e-9f00-5a1c2d3e4f50',
    })),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
  }
}

function fakeAdapter(channelType: ChannelAdapter['channelType']): ChannelAdapter {
  let posts = 0
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: channelType === 'slack' ? noSlackNames : undefined,
    fetchMessages: vi.fn(async () => []),
    // The Slack context read (PR11) of a mention finds an empty conversation.
    readHistory: vi.fn(async () => []),
    readThread: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => {
      posts += 1
      // Telegram message ids are numbers, which the adapter returns as
      // strings (channels/telegramDelivery.ts); a reply carries the number.
      return channelType === 'telegram' ? String(90000 + posts) : `${channelType}-message-${posts}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
}

type Reply = { bot: string; content: string; options?: SendMessageOptions; messageId?: string }
type ReaderInternals = {
  sendReply: (
    msg: Message,
    content: string,
    attachments?: unknown,
    options?: SendMessageOptions
  ) => Promise<string | undefined>
  sendSlackAnswerReply: (
    msg: Message,
    adapter: ChannelAdapter,
    answer: string,
    attachments?: unknown
  ) => Promise<void>
}

/**
 * One channel-reader serving both Telegram bots, a Slack, a Teams and an
 * email channel. The RPC client and the adapters are the only replaced
 * boundaries; replies are recorded through call-through wrappers of
 * sendReply and sendSlackAnswerReply.
 */
async function harness(
  options: { telegramUnderMediumKey?: boolean; extraChannels?: CommunicationChannelCRD[] } = {}
) {
  const extraChannels = options.extraChannels ?? []
  const rpc = rpcClient()
  const adapters = {
    telegram: fakeAdapter('telegram'),
    slack: fakeAdapter('slack'),
    teams: fakeAdapter('teams'),
    email: fakeAdapter('email'),
  }
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([
      // Both Telegram bots' channels share one token, so they share the
      // adapter of the first of them by name.
      [channelAdapterKey('telegram', TELEGRAM_A_CHANNEL), adapters.telegram],
      [channelAdapterKey('slack', SLACK_A_CHANNEL), adapters.slack],
      [channelAdapterKey('teams', TEAMS_A_CHANNEL), adapters.teams],
      // Email messages carry no provider target: they get the adapter stored
      // under the medium key.
      ['email', adapters.email],
      // Each extra channel has its own token, and its replies go to the fake
      // adapter of its medium: Slack, Teams, or Telegram for any other channel.
      // initializeAdapters looks the adapter up under the channel's own medium
      // key, so a channel stored under another medium's key gets a real adapter.
      ...extraChannels.map((channel): [string, ChannelAdapter] => {
        const medium = channel.spec.slackSettings
          ? 'slack'
          : channel.spec.teamsSettings
            ? 'teams'
            : 'telegram'
        return [channelAdapterKey(medium, channel), adapters[medium]]
      }),
      // A message whose provider target is absent or names no channel gets the
      // adapter stored under its medium key; only hand-built messages are so.
      ...(options.telegramUnderMediumKey
        ? [['telegram', adapters.telegram] as [string, ChannelAdapter]]
        : []),
    ]),
    channels: [
      TELEGRAM_A_CHANNEL,
      TELEGRAM_B_CHANNEL,
      SLACK_A_CHANNEL,
      TEAMS_A_CHANNEL,
      ...extraChannels,
    ],
  })
  // Bind the channels to the injected adapters, as the production adapter pass does.
  await reader.initializeAdapters(
    new Map([
      ...channelCredentials([TELEGRAM_A_CHANNEL, TELEGRAM_B_CHANNEL], { sharedToken: true }),
      ...channelCredentials([SLACK_A_CHANNEL, TEAMS_A_CHANNEL, ...extraChannels]),
    ])
  )
  awaitQueuedHandoffs(reader)
  const internals = reader as unknown as ReaderInternals
  const replies: Reply[] = []
  const sendReply = internals.sendReply.bind(reader)
  internals.sendReply = async (msg, content, attachments, options) => {
    const reply: Reply = {
      bot: msg.providerIdentity?.providerTarget?.communicationChannelName ?? msg.channelType,
      content,
      ...(options ? { options } : {}),
    }
    replies.push(reply)
    const messageId = await sendReply(msg, content, attachments, options)
    if (messageId) reply.messageId = messageId
    return messageId
  }
  const sendSlackAnswerReply = internals.sendSlackAnswerReply.bind(reader)
  internals.sendSlackAnswerReply = async (msg, adapter, answer, attachments) => {
    replies.push({
      bot: msg.providerIdentity?.providerTarget?.communicationChannelName ?? msg.channelType,
      content: answer,
    })
    return sendSlackAnswerReply(msg, adapter, answer, attachments)
  }
  return { reader, rpc, adapters, replies }
}
type Harness = Awaited<ReturnType<typeof harness>>

/** Every decision RPC, approve and deny, as [kind, requestId]. */
function decisions(h: Harness): Array<[string, unknown]> {
  return [
    ...vi
      .mocked(h.rpc.sendApproval)
      .mock.calls.map(call => ['approve', call[1]] as [string, unknown]),
    ...vi.mocked(h.rpc.sendDenial).mock.calls.map(call => ['deny', call[1]] as [string, unknown]),
  ]
}

/** A prompt as the reader posted it; `messageId` is the provider id of the prompt message. */
type Prompt = { content: string; options?: SendMessageOptions; messageId?: string }

function waitingApproval(taskId: string, requestId: string, userId: string): MessageResponse {
  return {
    success: true,
    status: 'waiting_approval',
    approval: { taskId, requestId, userId, notification: SERVER_TEXT },
  }
}

/** The callback value of the approve button of a prompt (`tool:a:<token>`). */
function approveButton(prompt: Prompt): string {
  const match = /tool:a:[A-Za-z0-9_-]+/.exec(JSON.stringify(prompt.options ?? {}))
  if (!match) throw new Error('the prompt has no approve button')
  return match[0]
}

/**
 * Deliver `msg`; mcp-host answers the send with a waiting approval of
 * `taskId` and `requestId`. Returns the prompt the reader sent for it.
 */
async function triggerWaiting(
  h: Harness,
  deliver: () => Promise<unknown>,
  taskId: string,
  requestId: string,
  userId: string
): Promise<Prompt> {
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce(waitingApproval(taskId, requestId, userId))
  const before = h.replies.length
  await deliver()
  const prompts = h.replies.slice(before).filter(reply => reply.content === SERVER_TEXT)
  expect(prompts).toHaveLength(1)
  return prompts[0]
}

async function triggerTelegram(
  h: Harness,
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  taskId: string,
  requestId: string
): Promise<Prompt> {
  const msg = buildThrough(bot, message)
  if (!msg) throw new Error('the trigger was dropped by the producer')
  return triggerWaiting(h, () => h.reader.handleMessages([msg]), taskId, requestId, msg.sender)
}

/**
 * Deliver a Telegram trigger that mcp-host accepts asynchronously as
 * `taskId`; its progress stream suspends, and deliverApprovalPrompt edits the
 * status message with the prompt. Returns that edit.
 */
async function triggerTelegramThroughStream(
  h: Harness,
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  taskId: string
): Promise<Prompt> {
  const msg = buildThrough(bot, message)
  if (!msg) throw new Error('the trigger was dropped by the producer')
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce({ success: true, taskId, status: 'pending' })
  const adapter = h.adapters.telegram
  const postsBefore = vi.mocked(adapter.sendMessage).mock.results.length
  await h.reader.handleMessages([msg])
  const posts = vi.mocked(adapter.sendMessage).mock.results
  expect(posts).toHaveLength(postsBefore + 1)
  const statusMessageId = await posts.at(-1)?.value
  const editsOfStatus = () =>
    vi.mocked(adapter.editMessage).mock.calls.filter(call => call[1] === statusMessageId)
  // Liveness witness: deliverApprovalPrompt edited the status message.
  await vi.waitFor(() => expect(editsOfStatus().length).toBeGreaterThan(0))
  const [, , content, options] = editsOfStatus()[0]
  return { content, ...(options ? { options } : {}), messageId: statusMessageId }
}

/** Deliver `msg` and return the replies it produced. */
async function deliverAndCollect(h: Harness, deliver: () => Promise<unknown>): Promise<Reply[]> {
  const before = h.replies.length
  await deliver()
  return h.replies.slice(before)
}

async function telegramText(h: Harness, bot: TelegramBot, message: TelegramUpdateMessage) {
  const msg = buildThrough(bot, message)
  if (!msg) throw new Error('the message was dropped by the producer')
  return deliverAndCollect(h, () => h.reader.handleMessages([msg]))
}

async function telegramPress(
  h: Harness,
  bot: TelegramBot,
  promptTrigger: TelegramUpdateMessage,
  callbackData: string
) {
  const msg = buildButtonPressThrough(bot, promptTrigger, callbackData)
  return deliverAndCollect(h, () => h.reader.handleMessages([msg]))
}

/**
 * The body the approval reader hands off for a Teams personal chat, in the
 * shape approvalCommandMention.test.ts builds it: the producer falls back to
 * the activity's own id as the reply target, so every message of a personal
 * chat is its own thread, and its own mcp-host session.
 */
function teamsPersonalHandoff(activityId: string, content: string): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'a:teams-personal-chat',
    providerConversationId: 'a:teams-personal-chat',
    providerReplyToMessageId: activityId,
    providerChannelType: 'personal',
    providerEventId: `teams:tenant-1:a:teams-personal-chat:${activityId}`,
    providerMessageId: activityId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
  }
}

/** An email as the email adapter builds it (channels/email.ts:140-149). */
function email(messageId: string, content: string, inReplyTo?: string): Message {
  return {
    channelType: 'email',
    channelId: 'INBOX',
    sender: 'user@example.com',
    content,
    timestamp: new Date('2026-12-01T10:00:00.000Z'),
    messageId,
    threadId: inReplyTo,
    rawData: { subject: 'Fixture', body: content },
  }
}

/**
 * A Slack message in the thread `responseThreadTs` of channel C0FIXTURE, in
 * the shape pendingApprovalScope.test.ts builds for the Slack approval
 * reader's handoff.
 */
function slackThreadHandoff(
  eventSuffix: string,
  content: string,
  mentionedTargetBot: boolean,
  responseThreadTs = '1764500000.000001'
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventSuffix}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-a',
    },
    mentionedTargetBot,
  }
}

/** A Teams channel message in the thread of root post `root` (default `root-post-1`). */
function teamsChannelThreadHandoff(
  activityId: string,
  content: string,
  root = 'root-post-1'
): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerConversationId: `19:channel-1@thread.tacv2;messageid=${root}`,
    providerReplyToMessageId: root,
    providerChannelType: 'channel',
    providerEventId: `teams:tenant-1:19:channel-1@thread.tacv2:${activityId}`,
    providerMessageId: activityId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
  }
}

/**
 * A Teams channel root post whose conversation id has no `;messageid=` suffix,
 * and a reply to it whose conversation id has the suffix: the bodies the
 * approval reader hands off for those two activities, copied from
 * `workflow-approval-request-reader/test/inboundAttachments.test.ts`
 * (`hands_off_a_teams_channel_root_post_and_its_replies_with_and_without_the_messageid_suffix`),
 * which asserts them with `toEqual`. Not hand-written: copy any change from
 * that test. Only `content`, the reply's activity id and `providerTarget` (the
 * receiving CommunicationChannel) vary here.
 */
const TEAMS_A_TARGET: ProviderTargetIdentity = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'teams-a',
}

function teamsRootPostHandoff(
  content: string,
  providerTarget: ProviderTargetIdentity = TEAMS_A_TARGET
): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerConversationId: '19:channel-1@thread.tacv2',
    providerThreadRootId: 'root-post-1',
    providerReplyToMessageId: 'root-post-1',
    providerChannelType: 'channel',
    providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:root-post-1',
    providerMessageId: 'root-post-1',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget,
  }
}

function teamsSuffixedReplyHandoff(
  activityId: string,
  content: string,
  providerTarget: ProviderTargetIdentity = TEAMS_A_TARGET
): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
    providerThreadRootId: 'root-post-1',
    providerReplyToMessageId: 'root-post-1',
    providerChannelType: 'channel',
    providerEventId: `teams:tenant-1:19:channel-1@thread.tacv2:${activityId}`,
    providerMessageId: activityId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget,
  }
}

// ── S11: a new prompt retires the earlier entries of its session ─────────────

/**
 * One conversation where a sender raises two prompts in one mcp-host session:
 * the first task's request was resolved (the session lock let the second task
 * start), so only the second prompt is live.
 */
type SessionCase = {
  name: string
  trigger: (h: Harness, n: 1 | 2) => Promise<Prompt>
  typeCommand: (h: Harness) => Promise<unknown>
  press: (h: Harness, value: string) => Promise<unknown>
}

function telegramSessionCase(
  name: string,
  chat: TelegramChat,
  options: UpdateOptions,
  bots: { first: TelegramBot; second: TelegramBot },
  command: string
): SessionCase {
  const triggers: TelegramUpdateMessage[] = []
  return {
    name,
    trigger: async (h, n) => {
      const message = update(chat, `run tool ${n}`, options)
      triggers.push(message)
      const bot = n === 1 ? bots.first : bots.second
      return triggerTelegram(h, bot, message, `task-${n}`, `approval-${n}`)
    },
    typeCommand: h => telegramText(h, bots.second, update(chat, command, options)),
    press: (h, value) => telegramPress(h, bots.first, triggers[0], value),
  }
}

const SESSION_CASES: SessionCase[] = [
  telegramSessionCase(
    'Telegram private chat',
    PRIVATE_CHAT,
    {},
    { first: BOT_A, second: BOT_A },
    '/approve'
  ),
  telegramSessionCase(
    'Telegram forum topic',
    FORUM,
    { topic: TOPIC_T },
    { first: BOT_A, second: BOT_A },
    '/approve@bot_a'
  ),
  // Two bots in one Telegram group are two CommunicationChannels and so two
  // mcp-host sessions; the storePendingApproval describe below pins that B's prompt keeps A's entry.
  {
    name: 'Slack thread',
    trigger: (h, n) =>
      triggerWaiting(
        h,
        () =>
          h.reader.handleSlackHandoff(slackThreadHandoff(`trigger-${n}`, `run tool ${n}`, true)),
        `task-${n}`,
        `approval-${n}`,
        'U0FIXTUREUSER'
      ),
    typeCommand: h => h.reader.handleSlackHandoff(slackThreadHandoff('command', '/approve', true)),
    press: (h, value) => h.reader.handleSlackHandoff(slackThreadHandoff('press', value, false)),
  },
  {
    name: 'Teams channel thread',
    trigger: (h, n) =>
      triggerWaiting(
        h,
        () =>
          h.reader.handleTeamsHandoff(teamsChannelThreadHandoff(`trigger-${n}`, `run tool ${n}`)),
        `task-${n}`,
        `approval-${n}`,
        'teams-user-1'
      ),
    typeCommand: h =>
      h.reader.handleTeamsHandoff({
        ...teamsChannelThreadHandoff('command', '/approve'),
        mentionedTargetBot: true,
      }),
    press: (h, value) => h.reader.handleTeamsHandoff(teamsChannelThreadHandoff('press', value)),
  },
  {
    // The first prompt comes from the root post, whose conversation id is the
    // channel alone; the second prompt, the typed command and the press are
    // replies whose conversation id carries the suffix. mcp-host strips the
    // suffix, so it is one session.
    name: 'Teams channel thread: the root post without the ;messageid= suffix, replies with it',
    trigger: (h, n) =>
      triggerWaiting(
        h,
        () =>
          h.reader.handleTeamsHandoff(
            n === 1
              ? teamsRootPostHandoff(`run tool ${n}`)
              : teamsSuffixedReplyHandoff(`trigger-${n}`, `run tool ${n}`)
          ),
        `task-${n}`,
        `approval-${n}`,
        'teams-user-1'
      ),
    typeCommand: h =>
      h.reader.handleTeamsHandoff({
        ...teamsSuffixedReplyHandoff('command', '/approve'),
        mentionedTargetBot: true,
      }),
    press: (h, value) => h.reader.handleTeamsHandoff(teamsSuffixedReplyHandoff('press', value)),
  },
  {
    // A Teams personal chat is one mcp-host session: channel-reader sets no
    // thread id for personal and group chats (teamsMessageFromHandoff).
    name: 'Teams personal chat',
    trigger: (h, n) =>
      triggerWaiting(
        h,
        () => h.reader.handleTeamsHandoff(teamsPersonalHandoff(`trigger-${n}`, `run tool ${n}`)),
        `task-${n}`,
        `approval-${n}`,
        'teams-user-1'
      ),
    typeCommand: h => h.reader.handleTeamsHandoff(teamsPersonalHandoff('command', '/approve')),
    press: (h, value) => h.reader.handleTeamsHandoff(teamsPersonalHandoff('press', value)),
  },
]

describe('S11: a second prompt of another task in the same session', () => {
  it.each(SESSION_CASES.map(c => [c.name, c] as const))(
    '%s: a typed command decides request 2, and the button of prompt 1 gets the miss reply',
    async (_name, sessionCase) => {
      const h = await harness()
      const prompt1 = await sessionCase.trigger(h, 1)
      await sessionCase.trigger(h, 2)

      await sessionCase.typeCommand(h)
      expect(decisions(h)).toEqual([['approve', 'approval-2']])

      const before = h.replies.length
      await sessionCase.press(h, approveButton(prompt1))
      // Liveness witness: the press reached the handler, which answered it.
      expect(h.replies.slice(before).map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
      expect(decisions(h)).toEqual([['approve', 'approval-2']])
    }
  )

  it('the Teams root post and its suffixed reply, as the approval reader hands them off, name one channel', () => {
    const rootPost = teamsRootPostHandoff('run tool 1')
    const reply = teamsSuffixedReplyHandoff('trigger-2', 'run tool 2')
    expect(rootPost.providerChannelId).toBe('19:channel-1@thread.tacv2')
    expect(reply.providerChannelId).toBe(rootPost.providerChannelId)
    // The conversation ids differ: only the reply carries the suffix.
    expect(reply.providerConversationId).not.toBe(rootPost.providerConversationId)
  })
})

// ── S12: two sessions in one slot ────────────────────────────────────────────

describe('S12: two prompts of two sessions in one slot', () => {
  // A private chat with two reply-chain thread ids: one slot (the forum topic
  // part is empty), two mcp-host sessions (the thread ids differ).
  const firstTrigger = () =>
    update(PRIVATE_CHAT, 'run the first tool', {
      replyTo: SENDER,
      replyThreadId: REPLY_THREAD_ID,
    })
  const secondTrigger = () =>
    update(PRIVATE_CHAT, 'run the second tool', {
      replyTo: SENDER,
      replyThreadId: OTHER_REPLY_THREAD_ID,
    })

  it('Telegram: each button decides its own request', async () => {
    const h = await harness()
    const first = firstTrigger()
    const second = secondTrigger()
    const prompt1 = await triggerTelegram(h, BOT_A, first, 'task-1', 'approval-1')
    const prompt2 = await triggerTelegram(h, BOT_A, second, 'task-2', 'approval-2')

    const press1 = await telegramPress(h, BOT_A, first, approveButton(prompt1))
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
    expect(press1.map(reply => reply.content)).toEqual(['Approved. Processing...'])

    const press2 = await telegramPress(h, BOT_A, second, approveButton(prompt2))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['approve', 'approval-2'],
    ])
    expect(press2.map(reply => reply.content)).toEqual(['Approved. Processing...'])
  })

  it('Telegram: a typed command that replies to no prompt decides nothing, and both entries stay', async () => {
    const h = await harness()
    const first = firstTrigger()
    const prompt1 = await triggerTelegram(h, BOT_A, first, 'task-1', 'approval-1')
    await triggerTelegram(h, BOT_A, secondTrigger(), 'task-2', 'approval-2')

    const typed = await telegramText(h, BOT_A, update(PRIVATE_CHAT, '/approve'))
    expect(typed.map(reply => reply.content)).toEqual([AMBIGUOUS_REPLY_TELEGRAM])
    expect(decisions(h)).toEqual([])
    expect(storedEntries(h)).toBe(2)

    // Liveness witness: the entries are live, and the button decides its own.
    await telegramPress(h, BOT_A, first, approveButton(prompt1))
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  it('Telegram: a typed command sent as a reply to the older prompt decides that prompt', async () => {
    const h = await harness()
    const prompt1 = await triggerTelegram(h, BOT_A, firstTrigger(), 'task-1', 'approval-1')
    const prompt2 = await triggerTelegram(h, BOT_A, secondTrigger(), 'task-2', 'approval-2')
    expect(prompt1.messageId).toBeDefined()
    expect(prompt2.messageId).not.toBe(prompt1.messageId)

    const typed = await telegramText(
      h,
      BOT_A,
      update(PRIVATE_CHAT, '/approve', {
        replyTo: botUser(BOT_A),
        replyThreadId: REPLY_THREAD_ID,
        replyToMessageId: prompt1.messageId,
      })
    )
    expect(typed.map(reply => reply.content)).toEqual(['Approved. Processing...'])
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  it('Telegram: a reply to the prompt of an answer without a task id decides that prompt', async () => {
    const h = await harness()
    const first = buildThrough(BOT_A, firstTrigger())
    if (!first) throw new Error('the trigger was dropped by the producer')
    // mcp-host answers the send with the waiting approval itself, so the
    // prompt is a new message and not an edit of a status message.
    vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce(
      waitingApproval('task-1', 'approval-1', first.sender)
    )
    const answers = await deliverAndCollect(h, () => h.reader.handleMessages([first]))
    const prompt1 = answers.find(reply => reply.content === SERVER_TEXT)
    expect(prompt1?.messageId).toBeDefined()
    await triggerTelegram(h, BOT_A, secondTrigger(), 'task-2', 'approval-2')
    expect(storedEntries(h)).toBe(2)

    await telegramText(
      h,
      BOT_A,
      update(PRIVATE_CHAT, '/approve', {
        replyTo: botUser(BOT_A),
        replyThreadId: REPLY_THREAD_ID,
        replyToMessageId: prompt1?.messageId,
      })
    )
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  // No Teams row: a Teams personal or group chat is one mcp-host session per
  // sender, so its slot never holds two sessions (S11 has its row).
})

// ── S14: email keeps one entry per slot ──────────────────────────────────────

describe('S14: email, two prompts in one slot', () => {
  it('the first typed command decides the later request; the second gets the miss reply', async () => {
    const h = await harness()
    // Two email threads: two mcp-host sessions, one slot.
    await triggerWaiting(
      h,
      () => h.reader.handleMessages([email('email-1', 'run the first tool', 'thread-1')]),
      'task-1',
      'approval-1',
      'user@example.com'
    )
    await triggerWaiting(
      h,
      () => h.reader.handleMessages([email('email-2', 'run the second tool', 'thread-2')]),
      'task-2',
      'approval-2',
      'user@example.com'
    )

    await deliverAndCollect(h, () => h.reader.handleMessages([email('email-3', '/approve')]))
    expect(decisions(h)).toEqual([['approve', 'approval-2']])

    const second = await deliverAndCollect(h, () =>
      h.reader.handleMessages([email('email-4', '/approve')])
    )
    expect(second.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
    expect(decisions(h)).toEqual([['approve', 'approval-2']])
  })
})

// ── S33: one chat message forwarded by two bots ──────────────────────────────

describe('S33: one chat message through bots A and B', () => {
  it("each bot's prompt holds its own task and request, and each bot's button decides its own", async () => {
    const h = await harness()
    // mcp-host admits each bot's delivery of one chat message as its own task
    // (mcp-host/src/queue/messageQueue.ts:223-233); each task's progress
    // stream suspends on its own request.
    for (const [taskId, requestId] of [
      ['task-a', 'approval-a'],
      ['task-b', 'approval-b'],
    ]) {
      tasks.set(taskId, { requestId, userId: String(SENDER.id), serverText: SERVER_TEXT })
    }
    const chatMessage = update(BASIC_GROUP, 'run the tool')
    const promptA = await triggerTelegramThroughStream(h, BOT_A, chatMessage, 'task-a')
    const promptB = await triggerTelegramThroughStream(h, BOT_B, chatMessage, 'task-b')
    expect(approveButton(promptA)).not.toBe(approveButton(promptB))

    // The prompt of B did not replace the entry of A: A's button through B
    // reaches the handler, which finds no entry of B for it and makes no RPC.
    const crossPress = await telegramPress(h, BOT_B, chatMessage, approveButton(promptA))
    expect(crossPress.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
    expect(decisions(h)).toEqual([])

    const pressB = await telegramPress(h, BOT_B, chatMessage, approveButton(promptB))
    expect(decisions(h)).toEqual([['approve', 'approval-b']])
    expect(pressB.map(reply => reply.content)).toEqual(['Approved. Processing...'])

    // B's decision left A's entry in place: A's button decides A's own request.
    const pressA = await telegramPress(h, BOT_A, chatMessage, approveButton(promptA))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-b'],
      ['approve', 'approval-a'],
    ])
    expect(pressA.map(reply => reply.content)).toEqual(['Approved. Processing...'])

    // Each decision removed its own entry: a further press of each button
    // reaches the handler, which finds nothing and makes no RPC.
    const pressAAgain = await telegramPress(h, BOT_A, chatMessage, approveButton(promptA))
    const pressBAgain = await telegramPress(h, BOT_B, chatMessage, approveButton(promptB))
    expect([...pressAAgain, ...pressBAgain].map(reply => reply.content)).toEqual([
      NO_PENDING_REPLY,
      NO_PENDING_REPLY,
    ])
    expect(decisions(h)).toHaveLength(2)
  })

  it("B's prompt teaches /approve@bot_b although mcp-host wrote the sentence for bot_a (R4-L1)", async () => {
    const h = await harness()
    // mcp-host writes the prompt once, for the bot whose copy started the task
    // (stateMachine.ts:1135-1140), and returns the same text to B
    // (mcp-host/src/main.ts:2464-2478).
    const toolSentenceForBotA = (
      JSON.parse(
        readFileSync(
          resolve(__dirname, '../../../tests/contracts/telegram-group-approval-sentences.json'),
          'utf8'
        )
      ) as { botUsername: string; toolSentence: string }
    ).toolSentence
    const head = 'Tool `shell_exec` requires approval. Parameters: {"command":"ls"}. '
    tasks.set('task-shared', {
      requestId: 'approval-shared',
      userId: String(SENDER.id),
      serverText: `${head}${toolSentenceForBotA}`,
    })
    const chatMessage = update(BASIC_GROUP, 'run the tool')
    const promptA = await triggerTelegramThroughStream(h, BOT_A, chatMessage, 'task-shared')
    const promptB = await triggerTelegramThroughStream(h, BOT_B, chatMessage, 'task-shared')
    expect(promptA.content).toBe(`${head}${toolSentenceForBotA}`)
    expect(promptB.content).toBe(`${head}Send /approve@bot_b or /deny@bot_b, or use the buttons.`)

    // The command B's prompt teaches, typed as a new message, decides through B.
    const typed = await telegramText(h, BOT_B, update(BASIC_GROUP, '/approve@bot_b'))
    expect(decisions(h)).toEqual([['approve', 'approval-shared']])
    expect(typed.map(reply => reply.content)).toEqual(['Approved `Shell`. Processing...'])
  })
})

// ── S16: a refusal with the code removes the stale entry ─────────────────────

/** Send the reader's approvals through the real RPCClient and the approve route. */
function sendApprovalsThroughRpcClient(h: Harness): void {
  const client = new RPCClient('http://mcp-host.test')
  vi.mocked(h.rpc.sendApproval).mockImplementation((...args) => client.sendApproval(...args))
}

describe('S16: a decision refused as not pending removes its stale entry', () => {
  // A private chat with two reply-chain sessions in one slot (as in S12). The
  // older prompt is live; mcp-host can no longer decide the newer one. A
  // command that replies to the newer prompt decides its entry; once that
  // entry is gone, a new command decides the only entry left.
  async function staleNewerEntry(h: Harness): Promise<Prompt> {
    const live = update(PRIVATE_CHAT, 'run the first tool', {
      replyTo: SENDER,
      replyThreadId: REPLY_THREAD_ID,
    })
    const stale = update(PRIVATE_CHAT, 'run the second tool', {
      replyTo: SENDER,
      replyThreadId: OTHER_REPLY_THREAD_ID,
    })
    await triggerTelegram(h, BOT_A, live, 'task-1', 'approval-1')
    const stalePrompt = await triggerTelegram(h, BOT_A, stale, 'task-2', 'approval-2')
    sendApprovalsThroughRpcClient(h)
    return stalePrompt
  }
  const typeApprove = (h: Harness, replyTo?: Prompt) =>
    telegramText(
      h,
      BOT_A,
      update(
        PRIVATE_CHAT,
        '/approve',
        replyTo
          ? {
              replyTo: botUser(BOT_A),
              replyThreadId: OTHER_REPLY_THREAD_ID,
              replyToMessageId: replyTo.messageId,
            }
          : {}
      )
    )

  it.each([
    ['not pending', 'No pending approval for request approval-2'],
    ['expired', 'Approval request has expired'],
  ])(
    'refused as %s, with the code: the failure reply once, then the next command decides the live request',
    async (_name, error) => {
      const h = await harness()
      const stalePrompt = await staleNewerEntry(h)
      approveRouteAnswers.push({ success: false, error, code: 'approval_not_pending' })
      approveRouteAnswers.push({ success: true })

      const first = await typeApprove(h, stalePrompt)
      expect(first.map(reply => reply.content)).toEqual([
        'This approval request is no longer pending.',
      ])
      const second = await typeApprove(h)
      expect(second.map(reply => reply.content)).toEqual(['Approved. Processing...'])
      expect(decisions(h)).toEqual([
        ['approve', 'approval-2'],
        ['approve', 'approval-1'],
      ])
      expect(approveRouteAnswers).toEqual([])
    }
  )

  it('a denial refused with the code removes the stale entry the same way', async () => {
    const h = await harness()
    const stalePrompt = await staleNewerEntry(h)
    vi.mocked(h.rpc.sendDenial).mockResolvedValueOnce({
      success: false,
      error: 'No pending approval for request approval-2',
      code: 'approval_not_pending',
      outcomeUnknown: false,
    })
    approveRouteAnswers.push({ success: true })

    const denial = await telegramText(
      h,
      BOT_A,
      update(PRIVATE_CHAT, '/deny', {
        replyTo: botUser(BOT_A),
        replyThreadId: OTHER_REPLY_THREAD_ID,
        replyToMessageId: stalePrompt.messageId,
      })
    )
    expect(denial.map(reply => reply.content)).toEqual([
      'This approval request is no longer pending.',
    ])
    const approval = await typeApprove(h)
    expect(approval.map(reply => reply.content)).toEqual(['Approved. Processing...'])
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['deny', 'approval-2'],
    ])
  })

  it.each([
    [
      'an answer without the code',
      { success: false, error: 'No pending approval for request approval-2' },
    ],
    ['a thrown fetch', new Error('connect ECONNREFUSED')],
  ])('control, %s: the entry stays', async (_name, answer) => {
    const reply =
      "I couldn't record your decision. Please try again. If it keeps happening, contact your admin."
    const h = await harness()
    const stalePrompt = await staleNewerEntry(h)
    approveRouteAnswers.push(answer, answer)

    const first = await typeApprove(h, stalePrompt)
    expect(first.map(r => r.content)).toEqual([reply])
    const second = await typeApprove(h, stalePrompt)
    expect(second.map(r => r.content)).toEqual([reply])
    // The second command reached mcp-host with the same request: the entry stayed.
    expect(decisions(h)).toEqual([
      ['approve', 'approval-2'],
      ['approve', 'approval-2'],
    ])
    expect(approveRouteAnswers).toEqual([])
  })

  it('late refusal: the entry of request 2 stays, and its button decides', async () => {
    const h = await harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    const trigger = update(PRIVATE_CHAT, 'run the tool')
    const prompt1 = await triggerTelegramThroughStream(h, BOT_A, trigger, 'task-1')

    // Two decisions for request 1 are in flight.
    const answers: Array<(result: ApprovalDecisionResult) => void> = []
    vi.mocked(h.rpc.sendApproval).mockImplementation(
      () => new Promise(resolve => answers.push(resolve))
    )
    // The two presses overlap, so their replies are read from the shared log.
    const repliesBefore = h.replies.length
    const press1 = telegramPress(h, BOT_A, trigger, approveButton(prompt1))
    const press2 = telegramPress(h, BOT_A, trigger, approveButton(prompt1))
    await vi.waitFor(() => expect(answers).toHaveLength(2))

    answers[0]({ success: true })
    await press1
    expect(h.replies.slice(repliesBefore).map(reply => reply.content)).toEqual([
      'Approved. Processing...',
    ])

    // The task asks again and stores request 2 under the same key.
    tasks.set('task-1', {
      requestId: 'approval-2',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    streamControllers[0].enqueue(suspendedFrame('task-1', 'approval-2'))
    const promptEdits = () =>
      vi
        .mocked(h.adapters.telegram.editMessage)
        .mock.calls.filter(call => /tool:a:/.test(JSON.stringify(call[3] ?? {})))
    await vi.waitFor(() => expect(promptEdits()).toHaveLength(2))
    const [, , content2, options2] = promptEdits()[1]
    const prompt2: Prompt = { content: content2, ...(options2 ? { options: options2 } : {}) }

    // The second decision of request 1 is refused with the code.
    answers[1]({
      success: false,
      error: 'No pending approval for request approval-1',
      code: 'approval_not_pending',
      outcomeUnknown: false,
    })
    await press2
    expect(h.replies.slice(repliesBefore).map(reply => reply.content)).toEqual([
      'Approved. Processing...',
      'This approval request is no longer pending.',
    ])
    expect(storedEntries(h)).toBe(1)

    vi.mocked(h.rpc.sendApproval).mockImplementation(async () => ({ success: true }))
    const press3 = await telegramPress(h, BOT_A, trigger, approveButton(prompt2))
    expect(press3.map(reply => reply.content)).toEqual(['Approved. Processing...'])
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['approve', 'approval-1'],
      ['approve', 'approval-2'],
    ])
  })
})

// ── S13: the task asks again while its decision RPC is in flight ─────────────

/** The `suspended` frame mcp-host writes when a task asks for another approval. */
function suspendedFrame(taskId: string, requestId: string): Uint8Array {
  const data = { taskId, requestId, displayName: 'Shell', reason: 'approval_required' }
  return new TextEncoder().encode(`event: suspended\ndata: ${JSON.stringify(data)}\n\n`)
}

function storedEntries(h: Harness): number {
  return (h.reader as unknown as { pendingApprovals: Map<string, unknown> }).pendingApprovals.size
}

describe('S13: a decision RPC in flight while the same task asks again', () => {
  it('the delete after the RPC keeps the newer request, and its button decides it', async () => {
    const h = await harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    const trigger = update(PRIVATE_CHAT, 'run the tool')
    const prompt1 = await triggerTelegramThroughStream(h, BOT_A, trigger, 'task-1')

    let resolveFirstDecision: (result: ApprovalDecisionResult) => void = () => undefined
    vi.mocked(h.rpc.sendApproval).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirstDecision = resolve
        })
    )
    const press1 = telegramPress(h, BOT_A, trigger, approveButton(prompt1))
    await vi.waitFor(() => expect(h.rpc.sendApproval).toHaveBeenCalledTimes(1))

    // The approved tool ran, and the task asks again on its open stream while
    // the first decision RPC has not answered yet.
    tasks.set('task-1', {
      requestId: 'approval-2',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    expect(streamControllers).toHaveLength(1)
    streamControllers[0].enqueue(suspendedFrame('task-1', 'approval-2'))
    const promptEdits = () =>
      vi
        .mocked(h.adapters.telegram.editMessage)
        .mock.calls.filter(call => /tool:a:/.test(JSON.stringify(call[3] ?? {})))
    await vi.waitFor(() => expect(promptEdits()).toHaveLength(2))
    const [, , content2, options2] = promptEdits()[1]
    const prompt2: Prompt = { content: content2, ...(options2 ? { options: options2 } : {}) }
    expect(approveButton(prompt2)).not.toBe(approveButton(prompt1))

    resolveFirstDecision({ success: true })
    expect((await press1).map(reply => reply.content)).toEqual(['Approved. Processing...'])
    expect(storedEntries(h)).toBe(1)

    const press2 = await telegramPress(h, BOT_A, trigger, approveButton(prompt2))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['approve', 'approval-2'],
    ])
    expect(press2.map(reply => reply.content)).toEqual(['Approved. Processing...'])
  })
})

// ── S15: a typed command with no entry ───────────────────────────────────────

describe('S15: a typed command with no entry in its slot', () => {
  const rows: Array<[string, (h: Harness) => Promise<unknown>]> = [
    ['Telegram private chat', h => telegramText(h, BOT_A, update(PRIVATE_CHAT, '/approve'))],
    ['Telegram group', h => telegramText(h, BOT_A, update(BASIC_GROUP, '/approve@bot_a'))],
    [
      'Telegram forum topic',
      h => telegramText(h, BOT_A, update(FORUM, '/approve@bot_a', { topic: TOPIC_T })),
    ],
    ['Slack', h => h.reader.handleSlackHandoff(slackThreadHandoff('command', '/approve', true))],
    [
      'Teams',
      h =>
        h.reader.handleTeamsHandoff({
          ...teamsChannelThreadHandoff('command', '/approve'),
          mentionedTargetBot: true,
        }),
    ],
    ['email', h => h.reader.handleMessages([email('email-1', '/approve')])],
  ]

  it.each(rows)('%s: the miss reply and no decision RPC', async (_name, typeCommand) => {
    const h = await harness()
    const replies = await deliverAndCollect(h, () => typeCommand(h))
    // Liveness witness: the command reached the approval handler, which answered it.
    expect(replies.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
    expect(decisions(h)).toEqual([])
    expect(h.rpc.sendMessage).not.toHaveBeenCalled()
  })
})

// ── S17: the task's own events keep the store of the slot right ─────────────

/** The edits of the status message the trigger of `taskId` posted on `adapter`. */
async function statusEdits(
  adapter: ChannelAdapter,
  statusMessageId: Promise<string | undefined> | string | undefined
): Promise<Array<[string, SendMessageOptions | undefined]>> {
  const id = await statusMessageId
  return vi
    .mocked(adapter.editMessage)
    .mock.calls.filter(call => call[1] === id)
    .map(call => [call[2], call[3]])
}

describe('S17: after the task asks again, ends or is cancelled, a prompt of another session', () => {
  // The task streams in one reply-chain session of a private chat; the
  // other prompt comes from another session of the same slot.
  const streamTrigger = () =>
    update(PRIVATE_CHAT, 'run the streamed tool', {
      replyTo: SENDER,
      replyThreadId: REPLY_THREAD_ID,
    })
  const otherSessionTrigger = () =>
    update(PRIVATE_CHAT, 'run the other tool', {
      replyTo: SENDER,
      replyThreadId: OTHER_REPLY_THREAD_ID,
    })

  type TaskEvent = {
    name: string
    /** Makes the event happen and waits for its witness on the status message. */
    happen: (h: Harness, statusMessageId: Promise<string | undefined>) => Promise<void>
    /** What a second typed command decides afterwards: the task's new request, or nothing. */
    afterwards: 'approval-1b' | 'miss'
  }

  const waitForEdit = async (
    h: Harness,
    statusMessageId: Promise<string | undefined>,
    matches: (content: string) => boolean
  ) => {
    await vi.waitFor(async () => {
      const edits = await statusEdits(h.adapters.telegram, statusMessageId)
      expect(edits.some(([content]) => matches(content))).toBe(true)
    })
  }

  const events: TaskEvent[] = [
    {
      name: 'the task asks again',
      happen: async (h, statusMessageId) => {
        tasks.set('task-1', {
          requestId: 'approval-1b',
          userId: String(SENDER.id),
          serverText: 'The agent wants to run another tool.',
        })
        streamControllers[0].enqueue(suspendedFrame('task-1', 'approval-1b'))
        await waitForEdit(h, statusMessageId, content =>
          content.startsWith('The agent wants to run another tool.')
        )
      },
      afterwards: 'approval-1b',
    },
    {
      name: 'the terminal is cancelled',
      happen: async (h, statusMessageId) => {
        streamControllers[0].enqueue(
          terminalFrame({ taskId: 'task-1', status: 'cancelled', reason: 'user_requested' })
        )
        await waitForEdit(h, statusMessageId, content => content === 'Request cancelled.')
      },
      afterwards: 'miss',
    },
    {
      name: 'the terminal is failed',
      happen: async (h, statusMessageId) => {
        streamControllers[0].enqueue(
          terminalFrame({
            taskId: 'task-1',
            status: 'failed',
            error: { code: 'llm_error', message: 'boom', retryable: false, provider: 'fixture' },
          })
        )
        await waitForEdit(h, statusMessageId, content => content === runErrorText(false))
      },
      afterwards: 'miss',
    },
    {
      name: 'the terminal is completed',
      happen: async (h, statusMessageId) => {
        const task = tasks.get('task-1')
        if (!task) throw new Error('task-1 is not set')
        task.result = { success: true, status: 'completed', response: 'All done.' }
        streamControllers[0].enqueue(terminalFrame({ taskId: 'task-1', status: 'completed' }))
        await waitForEdit(h, statusMessageId, content => content === 'All done.')
      },
      afterwards: 'miss',
    },
    {
      name: 'the final result comes from the poll',
      happen: async (h, statusMessageId) => {
        // The terminal arrives before the result is stored, so the reader
        // falls back to polling (main.ts onTerminal, completed branch).
        const task = tasks.get('task-1')
        if (!task) throw new Error('task-1 is not set')
        task.result = { success: true, status: 'pending' }
        streamControllers[0].enqueue(terminalFrame({ taskId: 'task-1', status: 'completed' }))
        await waitForEdit(h, statusMessageId, content =>
          content.includes('Final response is still syncing.')
        )
        task.result = { success: true, status: 'completed', response: 'All done.' }
        await vi.advanceTimersByTimeAsync(2_000)
        await waitForEdit(h, statusMessageId, content => content === 'All done.')
      },
      afterwards: 'miss',
    },
  ]

  it.each(events.map(event => [event.name, event] as const))(
    '%s: a typed command that replies to the prompt of the other session decides it',
    async (_name, event) => {
      const h = await harness()
      tasks.set('task-1', {
        requestId: 'approval-1',
        userId: String(SENDER.id),
        serverText: SERVER_TEXT,
      })
      const postsBefore = vi.mocked(h.adapters.telegram.sendMessage).mock.results.length
      await triggerTelegramThroughStream(h, BOT_A, streamTrigger(), 'task-1')
      const statusMessageId = vi.mocked(h.adapters.telegram.sendMessage).mock.results[postsBefore]
        .value as Promise<string | undefined>

      await event.happen(h, statusMessageId)
      const otherPrompt = await triggerTelegram(
        h,
        BOT_A,
        otherSessionTrigger(),
        'task-2',
        'approval-2'
      )

      await telegramText(
        h,
        BOT_A,
        update(PRIVATE_CHAT, '/approve', {
          replyTo: botUser(BOT_A),
          replyThreadId: OTHER_REPLY_THREAD_ID,
          replyToMessageId: otherPrompt.messageId,
        })
      )
      expect(decisions(h)).toEqual([['approve', 'approval-2']])

      const second = await telegramText(h, BOT_A, update(PRIVATE_CHAT, '/approve'))
      if (event.afterwards === 'miss') {
        expect(second.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
        expect(decisions(h)).toEqual([['approve', 'approval-2']])
      } else {
        expect(decisions(h)).toEqual([
          ['approve', 'approval-2'],
          ['approve', 'approval-1b'],
        ])
      }
    }
  )
})

// ── S18: messages that are not approval commands pass through ───────────────

describe('S18: with two entries stored, other messages reach mcp-host unchanged', () => {
  const MODE_TEXT = 'approval-mode allow-all'
  const ORDINARY_TEXT = 'what is the weather'

  type Row = {
    name: string
    primeTwoEntries: (h: Harness) => Promise<void>
    send: (h: Harness, suffix: string, content: string) => Promise<unknown>
  }

  const rows: Row[] = [
    {
      name: 'Telegram group',
      // One chat message through bots A and B: mcp-host admits each bot's
      // delivery as its own task (mcp-host/src/queue/messageQueue.ts:223-233),
      // so one task, one request and one entry per bot.
      primeTwoEntries: async h => {
        const chatMessage = update(BASIC_GROUP, 'run the tool')
        await triggerTelegram(h, BOT_A, chatMessage, 'task-1', 'approval-1')
        await triggerTelegram(h, BOT_B, chatMessage, 'task-2', 'approval-2')
      },
      send: (h, _suffix, content) => telegramText(h, BOT_A, update(BASIC_GROUP, content)),
    },
    {
      name: 'Slack',
      // Two threads of one channel: two sessions.
      primeTwoEntries: async h => {
        for (const n of [1, 2]) {
          await triggerWaiting(
            h,
            () =>
              h.reader.handleSlackHandoff(
                slackThreadHandoff(`trigger-${n}`, `run tool ${n}`, true, `1764500000.00000${n}`)
              ),
            `task-${n}`,
            `approval-${n}`,
            'U0FIXTUREUSER'
          )
        }
      },
      send: (h, suffix, content) =>
        h.reader.handleSlackHandoff(slackThreadHandoff(suffix, content, true)),
    },
    {
      name: 'Teams',
      // Two threads of one channel: two sessions.
      primeTwoEntries: async h => {
        for (const n of [1, 2]) {
          await triggerWaiting(
            h,
            () =>
              h.reader.handleTeamsHandoff(
                teamsChannelThreadHandoff(`activity-${n}`, `run ${n}`, `root-post-${n}`)
              ),
            `task-${n}`,
            `approval-${n}`,
            'teams-user-1'
          )
        }
      },
      send: (h, suffix, content) =>
        h.reader.handleTeamsHandoff(teamsChannelThreadHandoff(suffix, content)),
    },
  ]

  it.each(rows.map(row => [row.name, row] as const))(
    '%s: the mode text and an ordinary message are forwarded',
    async (_name, row) => {
      const h = await harness()
      await row.primeTwoEntries(h)
      expect(storedEntries(h)).toBe(2)
      const forwardedBefore = vi.mocked(h.rpc.sendMessage).mock.calls.length

      const replies = await deliverAndCollect(h, async () => {
        await row.send(h, 'mode', MODE_TEXT)
        await row.send(h, 'ordinary', ORDINARY_TEXT)
      })

      expect(
        vi
          .mocked(h.rpc.sendMessage)
          .mock.calls.slice(forwardedBefore)
          .map(call => call[0].content)
      ).toEqual([MODE_TEXT, ORDINARY_TEXT])
      // The only replies are mcp-host's answers to the two messages.
      expect(replies.map(reply => reply.content)).toEqual(['ok', 'ok'])
      expect(decisions(h)).toEqual([])
      expect(storedEntries(h)).toBe(2)
    }
  )
})

// ── S19: which prompt a typed command decides in a shared slot ─────────────

describe('S19: a typed command in a group slot that holds the prompts of two sessions', () => {
  // A supergroup without topics: replies open reply-chain threads, which
  // mcp-host keys its sessions on, while the slot has no topic part. Both
  // tasks stream, so each prompt is an edit of its own status message.
  const chainTrigger = (text: string, replyThreadId: number) =>
    update(SUPERGROUP, text, { replyTo: SENDER, replyThreadId })

  async function twoStreamedPrompts(h: Harness) {
    for (const [taskId, requestId] of [
      ['task-1', 'approval-1'],
      ['task-2', 'approval-2'],
    ] as const) {
      tasks.set(taskId, { requestId, userId: String(SENDER.id), serverText: SERVER_TEXT })
    }
    const trigger1 = chainTrigger('run the first tool', REPLY_THREAD_ID)
    const trigger2 = chainTrigger('run the second tool', OTHER_REPLY_THREAD_ID)
    const prompt1 = await triggerTelegramThroughStream(h, BOT_A, trigger1, 'task-1')
    const prompt2 = await triggerTelegramThroughStream(h, BOT_A, trigger2, 'task-2')
    expect(prompt1.messageId).toBeDefined()
    expect(prompt2.messageId).not.toBe(prompt1.messageId)
    expect(storedEntries(h)).toBe(2)
    return { trigger1, trigger2, prompt1, prompt2 }
  }

  const replyTo = (prompt: Prompt, replyThreadId: number, text = '/approve@bot_a') =>
    update(SUPERGROUP, text, {
      replyTo: botUser(BOT_A),
      replyThreadId,
      replyToMessageId: prompt.messageId,
    })

  it('a reply to prompt 1 decides request 1, and a reply to prompt 2 decides request 2', async () => {
    const h = await harness()
    const { prompt1, prompt2 } = await twoStreamedPrompts(h)

    const first = await telegramText(h, BOT_A, replyTo(prompt1, REPLY_THREAD_ID))
    expect(first.map(reply => reply.content)).toEqual(['Approved `Shell`. Processing...'])
    expect(decisions(h)).toEqual([['approve', 'approval-1']])

    const second = await telegramText(
      h,
      BOT_A,
      replyTo(prompt2, OTHER_REPLY_THREAD_ID, '/deny@bot_a')
    )
    expect(second.map(reply => reply.content)).toEqual([
      'Denied `Shell`. The tool will not be executed.',
    ])
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['deny', 'approval-2'],
    ])
  })

  it.each([
    ['a new message', () => update(SUPERGROUP, '/approve@bot_a')],
    [
      'a reply to a message the bot did not send',
      () => update(SUPERGROUP, '/approve@bot_a', { replyTo: SENDER }),
    ],
  ])(
    '%s decides nothing and points to the buttons; each button then decides its own request',
    async (_name, command) => {
      const h = await harness()
      const { trigger1, trigger2, prompt1, prompt2 } = await twoStreamedPrompts(h)

      const typed = await telegramText(h, BOT_A, command())
      expect(typed.map(reply => reply.content)).toEqual([AMBIGUOUS_REPLY_TELEGRAM])
      expect(decisions(h)).toEqual([])
      expect(storedEntries(h)).toBe(2)
      expect(h.rpc.sendMessage).toHaveBeenCalledTimes(2)

      // Liveness witness: both entries are live, and each button decides its own.
      await telegramPress(h, BOT_A, trigger1, approveButton(prompt1))
      await telegramPress(h, BOT_A, trigger2, approveButton(prompt2))
      expect(decisions(h)).toEqual([
        ['approve', 'approval-1'],
        ['approve', 'approval-2'],
      ])
    }
  )

  it('with one entry, a new message decides it and the confirmation names the tool', async () => {
    const h = await harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    await triggerTelegramThroughStream(h, BOT_A, update(SUPERGROUP, 'run the tool'), 'task-1')

    const typed = await telegramText(h, BOT_A, update(SUPERGROUP, '/approve@bot_a'))
    expect(typed.map(reply => reply.content)).toEqual(['Approved `Shell`. Processing...'])
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  it('a reply to a prompt already decided decides nothing while another entry waits, and says so', async () => {
    const h = await harness()
    const { prompt1, prompt2 } = await twoStreamedPrompts(h)
    await telegramText(h, BOT_A, replyTo(prompt1, REPLY_THREAD_ID))
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
    expect(storedEntries(h)).toBe(1)

    const again = await telegramText(h, BOT_A, replyTo(prompt1, REPLY_THREAD_ID))
    expect(again.map(reply => reply.content)).toEqual([NOT_WAITING_PROMPT_REPLY_TELEGRAM])
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
    expect(storedEntries(h)).toBe(1)

    // Liveness witness: the entry that stayed is decided by a reply to its own prompt.
    await telegramText(h, BOT_A, replyTo(prompt2, OTHER_REPLY_THREAD_ID, '/deny@bot_a'))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['deny', 'approval-2'],
    ])
    expect(storedEntries(h)).toBe(0)

    // With nothing waiting, the same reply gets the miss reply.
    const none = await telegramText(h, BOT_A, replyTo(prompt1, REPLY_THREAD_ID))
    expect(none.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
  })

  it('with two entries, a reply to a message of the bot that is no prompt decides nothing and says so', async () => {
    const h = await harness()
    const { trigger1, trigger2, prompt1, prompt2 } = await twoStreamedPrompts(h)

    // The replied message is the bot's, and not one of its prompts.
    const typed = await telegramText(
      h,
      BOT_A,
      update(SUPERGROUP, '/approve@bot_a', { replyTo: botUser(BOT_A) })
    )
    expect(typed.map(reply => reply.content)).toEqual([NOT_WAITING_PROMPT_REPLY_TELEGRAM])
    expect(decisions(h)).toEqual([])
    expect(storedEntries(h)).toBe(2)

    // Liveness witness: both entries are live, and each button decides its own.
    await telegramPress(h, BOT_A, trigger1, approveButton(prompt1))
    await telegramPress(h, BOT_A, trigger2, approveButton(prompt2))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['approve', 'approval-2'],
    ])
  })

  it('in a forum, a reply to a message of the bot in another topic than the waiting entry says so and decides nothing', async () => {
    const h = await harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    await triggerTelegramThroughStream(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { topic: TOPIC_T }),
      'task-1'
    )

    // The entry waits in topic T; the command replies to a message of the bot
    // in another topic (not that topic's root). The scope is the chat and the
    // bot, so the notice points to the current approval message.
    const typed = await telegramText(
      h,
      BOT_A,
      update(FORUM, '/approve@bot_a', { topic: TOPIC_T + 1, replyTo: botUser(BOT_A) })
    )
    expect(typed.map(reply => reply.content)).toEqual([NOT_WAITING_PROMPT_REPLY_TELEGRAM])
    expect(decisions(h)).toEqual([])
    expect(storedEntries(h)).toBe(1)

    // Liveness witness: a command in the entry's own topic decides it.
    await telegramText(h, BOT_A, update(FORUM, '/approve@bot_a', { topic: TOPIC_T }))
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  it('with one entry, a reply to a message of a user follows the count rule and decides it', async () => {
    const h = await harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    await triggerTelegramThroughStream(h, BOT_A, update(SUPERGROUP, 'run the tool'), 'task-1')

    const typed = await telegramText(
      h,
      BOT_A,
      update(SUPERGROUP, '/approve@bot_a', { replyTo: SENDER })
    )
    expect(typed.map(reply => reply.content)).toEqual(['Approved `Shell`. Processing...'])
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  it('with one entry, a command whose reply is the forum topic root follows the count rule and decides it', async () => {
    const h = await harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    await triggerTelegramThroughStream(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { topic: TOPIC_T }),
      'task-1'
    )

    // A message in a topic that replies to nothing carries the topic root,
    // here one the bot sent, as its reply.
    const typed = await telegramText(
      h,
      BOT_A,
      update(FORUM, '/approve@bot_a', {
        topic: TOPIC_T,
        replyTo: botUser(BOT_A),
        replyToMessageId: String(TOPIC_T),
      })
    )
    expect(typed.map(reply => reply.content)).toEqual(['Approved `Shell`. Processing...'])
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
  })

  it.each([
    {
      name: 'from this bot, by id',
      botId: BOT_A.botId,
      from: botUser(BOT_A),
      topic: false,
      want: true,
    },
    {
      name: 'from this bot, by username when the id is not known',
      botId: null,
      from: botUser(BOT_A),
      topic: false,
      want: true,
    },
    {
      name: 'from another bot',
      botId: BOT_A.botId,
      from: botUser(BOT_B),
      topic: false,
      want: false,
    },
    {
      name: 'from another bot, by username',
      botId: null,
      from: botUser(BOT_B),
      topic: false,
      want: false,
    },
    { name: 'from a user', botId: BOT_A.botId, from: SENDER, topic: false, want: false },
    {
      name: 'the forum topic root from this bot',
      botId: BOT_A.botId,
      from: botUser(BOT_A),
      topic: true,
      want: false,
    },
  ])('the producer marks a reply $name: $want', ({ botId, from, topic, want }) => {
    const message = topic
      ? update(FORUM, '/approve@bot_a', {
          topic: TOPIC_T,
          replyTo: from,
          replyToMessageId: String(TOPIC_T),
        })
      : update(SUPERGROUP, '/approve@bot_a', { replyTo: from })
    const msg = buildTelegramOperationalMessage({
      ...producerParams(BOT_A, message),
      botId,
    })
    if (!msg) throw new Error('the producer dropped the command')
    // Liveness witness: the producer read the reply.
    expect(msg.telegramReplyToMessageId).toBe(String(message.reply_to_message?.message_id))
    expect(msg.telegramReplyToOwnBot === true).toBe(want)
  })
})

// ── The mcp-host session grouping, against the shared vectors ────────────────

/**
 * The Message fields that place one message in an mcp-host session: sender,
 * channel type, channel id, thread id and, for slack, teams and telegram, the
 * receiving CommunicationChannel's providerTarget.
 */
type SessionFields = {
  sender: string
  channelType: Message['channelType']
  channelId: string
  threadId?: string
  providerTarget?: ProviderTargetIdentity
}

type SessionKeyVectors = {
  pairs: Array<{
    label: string
    a: SessionFields
    b: SessionFields
    sameSession: boolean
    contractOnly?: string
  }>
}

// mcp-host's own test reads the same file against serializeSessionKey.
const SESSION_KEY_VECTORS = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../tests/contracts/mcp-host-session-key-vectors.json'),
    'utf8'
  )
) as SessionKeyVectors

/**
 * A message built by hand from the vector's fields. The thread id is set
 * exactly as the vector gives it (an omitted key stays absent), which no
 * adapter does for an empty string; that row is contract-only. A vector's
 * providerTarget is carried where the adapters put it, in providerIdentity.
 */
function vectorMessage(fields: SessionFields, content: string, messageId: string): Message {
  const target = fields.providerTarget
  let providerIdentity: Message['providerIdentity']
  if (target) {
    const medium = fields.channelType
    if (medium !== 'slack' && medium !== 'teams' && medium !== 'telegram') {
      throw new Error(`a vector with a providerTarget has channel type ${medium}`)
    }
    providerIdentity = {
      medium,
      providerUserId: fields.sender,
      providerChannelId: fields.channelId,
      providerEventId: messageId,
      providerTarget: target,
    }
  }
  return {
    ...(providerIdentity ? { providerIdentity } : {}),
    channelType: fields.channelType,
    channelId: fields.channelId,
    sender: fields.sender,
    content,
    timestamp: new Date('2026-12-01T10:00:00.000Z'),
    messageId,
    ...('threadId' in fields ? { threadId: fields.threadId } : {}),
    rawData: {},
  }
}

/** The CommunicationChannels the two messages of a vector pair name, each once. */
function vectorChannels(pair: SessionKeyVectors['pairs'][number]): CommunicationChannelCRD[] {
  const channels = new Map<string, CommunicationChannelCRD>()
  for (const fields of [pair.a, pair.b]) {
    const name = fields.providerTarget?.communicationChannelName
    if (!name) continue
    if (
      fields.channelType !== 'slack' &&
      fields.channelType !== 'teams' &&
      fields.channelType !== 'telegram'
    ) {
      throw new Error(`no fake channel for a vector of type ${fields.channelType}`)
    }
    channels.set(name, adapterTestChannel(fields.channelType, name))
  }
  return [...channels.values()]
}

/** The session fields of a message mcp-host received; the target is projected to the three fields mcp-host reads. */
function sessionFieldsOf(msg: Message): SessionFields {
  const target = msg.providerIdentity?.providerTarget
  return {
    sender: msg.sender,
    channelType: msg.channelType,
    channelId: msg.channelId,
    ...(msg.threadId === undefined ? {} : { threadId: msg.threadId }),
    ...(target
      ? {
          providerTarget: {
            hostRef: target.hostRef,
            communicationChannelNamespace: target.communicationChannelNamespace,
            communicationChannelName: target.communicationChannelName,
          },
        }
      : {}),
  }
}

/** The Teams pair of one thread in the shared vectors; fails loud unless there is exactly one. */
function theTeamsPair(): SessionKeyVectors['pairs'][number] {
  const teamsPairs = SESSION_KEY_VECTORS.pairs.filter(
    pair => pair.a.channelType === 'teams' && pair.a.threadId && pair.b.threadId
  )
  if (teamsPairs.length !== 1) {
    throw new Error(`expected one Teams thread pair in the vectors, found ${teamsPairs.length}`)
  }
  return teamsPairs[0]
}

describe('a new prompt retires the entries of its mcp-host session, as the shared vectors group them', () => {
  it('has the pairs to check', () => {
    expect(SESSION_KEY_VECTORS.pairs.length).toBeGreaterThanOrEqual(6)
    expect(SESSION_KEY_VECTORS.pairs.filter(pair => pair.a.channelType === 'teams').length).toBe(3)
    expect(SESSION_KEY_VECTORS.pairs.some(pair => pair.sameSession)).toBe(true)
    expect(SESSION_KEY_VECTORS.pairs.some(pair => !pair.sameSession)).toBe(true)
  })

  it.each(SESSION_KEY_VECTORS.pairs.map(pair => [pair.label, pair] as const))(
    '%s: the first button is refused as not found exactly when the two share a session',
    async (_label, pair) => {
      const h = await harness({
        telegramUnderMediumKey: true,
        extraChannels: vectorChannels(pair),
      })
      const promptA = await triggerWaiting(
        h,
        () => h.reader.handleMessages([vectorMessage(pair.a, 'run tool 1', 'vector-trigger-a')]),
        'task-1',
        'approval-1',
        pair.a.sender
      )
      const promptB = await triggerWaiting(
        h,
        () => h.reader.handleMessages([vectorMessage(pair.b, 'run tool 2', 'vector-trigger-b')]),
        'task-2',
        'approval-2',
        pair.b.sender
      )

      const pressA = await deliverAndCollect(h, () =>
        h.reader.handleMessages([vectorMessage(pair.a, approveButton(promptA), 'vector-press-a')])
      )
      if (pair.sameSession) {
        // Liveness witness: the press reached the handler, which answered it.
        expect(pressA.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
        expect(decisions(h)).toEqual([])
      } else {
        expect(decisions(h)).toEqual([['approve', 'approval-1']])
      }

      await deliverAndCollect(h, () =>
        h.reader.handleMessages([vectorMessage(pair.b, approveButton(promptB), 'vector-press-b')])
      )
      expect(decisions(h)).toEqual(
        pair.sameSession
          ? [['approve', 'approval-2']]
          : [
              ['approve', 'approval-1'],
              ['approve', 'approval-2'],
            ]
      )
    }
  )

  it("the Teams pair's prompts go out through the Teams fake", async () => {
    const pair = theTeamsPair()
    const errors = vi.spyOn(console, 'error')
    const h = await harness({
      telegramUnderMediumKey: true,
      extraChannels: vectorChannels(pair),
    })
    // The Teams pair, run as the vectors case above runs it.
    const promptA = await triggerWaiting(
      h,
      () => h.reader.handleMessages([vectorMessage(pair.a, 'run tool 1', 'vector-trigger-a')]),
      'task-1',
      'approval-1',
      pair.a.sender
    )
    const promptB = await triggerWaiting(
      h,
      () => h.reader.handleMessages([vectorMessage(pair.b, 'run tool 2', 'vector-trigger-b')]),
      'task-2',
      'approval-2',
      pair.b.sender
    )
    await deliverAndCollect(h, () =>
      h.reader.handleMessages([vectorMessage(pair.a, approveButton(promptA), 'vector-press-a')])
    )
    await deliverAndCollect(h, () =>
      h.reader.handleMessages([vectorMessage(pair.b, approveButton(promptB), 'vector-press-b')])
    )

    // No reply failed to go out: a real TeamsAdapter would fail its sends
    // and log reply_send_failed (logCaughtError writes it to console.error).
    const errorLines = errors.mock.calls.map(call => call.map(String).join(' '))
    expect(errorLines.filter(line => line.includes('"msg":"reply_send_failed"'))).toEqual([])
    // Liveness witness: every reply went through the Teams fake, in order:
    // both prompts, the miss reply to the press of prompt A (one session),
    // and the answer to the press of prompt B.
    expect(vi.mocked(h.adapters.teams.sendMessage).mock.calls.map(call => call[1])).toEqual([
      SERVER_TEXT,
      SERVER_TEXT,
      NO_PENDING_REPLY,
      'Approved. Processing...',
    ])
  })

  it("the Teams pair built from the approval reader's handoff bodies has the vector's session fields and grouping", async () => {
    const pair = theTeamsPair()
    const target = pair.a.providerTarget
    if (!target) throw new Error('the Teams pair has no providerTarget')
    const errors = vi.spyOn(console, 'error')
    const h = await harness({ extraChannels: vectorChannels(pair) })

    // The root post raises prompt 1, its suffixed reply prompt 2.
    const prompt1 = await triggerWaiting(
      h,
      () => h.reader.handleTeamsHandoff(teamsRootPostHandoff('run tool 1', target)),
      'task-1',
      'approval-1',
      'teams-user-1'
    )
    await triggerWaiting(
      h,
      () => h.reader.handleTeamsHandoff(teamsSuffixedReplyHandoff('reply-1', 'run tool 2', target)),
      'task-2',
      'approval-2',
      'teams-user-1'
    )
    const received = (messageId: string) => {
      const messages = vi
        .mocked(h.rpc.sendMessage)
        .mock.calls.map(call => call[0] as Message)
        .filter(msg => msg.messageId === messageId)
      expect(messages).toHaveLength(1)
      return messages[0]
    }
    // The root post is the vector's side b, the suffixed reply its side a.
    expect(sessionFieldsOf(received('root-post-1'))).toStrictEqual(pair.b)
    expect(sessionFieldsOf(received('reply-1'))).toStrictEqual(pair.a)

    // The grouping: the vector puts the two in one session, so prompt 2
    // retired prompt 1 and its button gets the miss reply.
    expect(pair.sameSession).toBe(true)
    const press1 = await deliverAndCollect(h, () =>
      h.reader.handleTeamsHandoff(
        teamsSuffixedReplyHandoff('press-1', approveButton(prompt1), target)
      )
    )
    // Liveness witness: the press reached the handler, which answered it.
    expect(press1.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
    expect(decisions(h)).toEqual([])

    // No reply failed to go out, and every reply went through the Teams fake.
    const errorLines = errors.mock.calls.map(call => call.map(String).join(' '))
    expect(errorLines.filter(line => line.includes('"msg":"reply_send_failed"'))).toEqual([])
    expect(vi.mocked(h.adapters.teams.sendMessage).mock.calls.map(call => call[1])).toEqual([
      SERVER_TEXT,
      SERVER_TEXT,
      NO_PENDING_REPLY,
    ])
  })

  it("the Teams pairs of top-level posts built from the approval reader's handoff bodies have the vectors' session fields", async () => {
    const pairs = SESSION_KEY_VECTORS.pairs.filter(
      pair => pair.a.channelType === 'teams' && !pair.a.threadId
    )
    expect(pairs.map(pair => pair.sameSession)).toEqual([true, false])
    const target = pairs[0].a.providerTarget
    if (!target) throw new Error('the Teams pair has no providerTarget')
    const channels = vectorChannels(pairs[0]).map(channel => ({
      ...channel,
      spec: {
        ...channel.spec,
        teamsSettings: { ...channel.spec.teamsSettings, replyInThreads: false },
      },
    }))
    const h = await harness({ extraChannels: channels })
    const post = (activityId: string): TeamsMessageHandoff => ({
      ...teamsRootPostHandoff('run a tool', target),
      providerThreadRootId: activityId,
      providerReplyToMessageId: activityId,
      providerEventId: `teams:tenant-1:19:channel-1@thread.tacv2:${activityId}`,
      providerMessageId: activityId,
    })
    const sent = async (handoff: TeamsMessageHandoff): Promise<SessionFields> => {
      vi.mocked(h.rpc.sendMessage).mockClear()
      await h.reader.handleTeamsHandoff(handoff)
      const calls = vi.mocked(h.rpc.sendMessage).mock.calls
      expect(calls).toHaveLength(1)
      return sessionFieldsOf(calls[0][0] as Message)
    }

    const first = await sent(post('post-1'))
    const second = await sent(post('post-2'))
    const inThread = await sent(teamsSuffixedReplyHandoff('reply-1', 'run a tool', target))

    expect({ a: first, b: second }).toStrictEqual({ a: pairs[0].a, b: pairs[0].b })
    expect({ a: first, b: inThread }).toStrictEqual({ a: pairs[1].a, b: pairs[1].b })
  })
})

// ── One mcp-host session per CommunicationChannel ──────────

/** A Telegram trigger through `bot` whose providerTarget name is replaced by `name`. */
async function triggerTelegramWithTargetName(
  h: Harness,
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  name: string,
  taskId: string,
  requestId: string
): Promise<Prompt> {
  const built = buildThrough(bot, message)
  const identity = built?.providerIdentity
  if (!built || !identity?.providerTarget) throw new Error('the producer set no target')
  const msg: Message = {
    ...built,
    providerIdentity: {
      ...identity,
      providerTarget: { ...identity.providerTarget, communicationChannelName: name },
    },
  }
  return triggerWaiting(h, () => h.reader.handleMessages([msg]), taskId, requestId, msg.sender)
}

describe('storePendingApproval retires only the entries of the same CommunicationChannel', () => {
  it("bot B's prompt keeps bot A's entry; A's second prompt retires only A's first", async () => {
    const h = await harness()
    const triggerA1 = update(BASIC_GROUP, 'run tool 1')
    const promptA1 = await triggerTelegram(h, BOT_A, triggerA1, 'task-a1', 'approval-a1')
    expect(storedEntries(h)).toBe(1)

    const triggerB1 = update(BASIC_GROUP, 'run tool 2')
    const promptB1 = await triggerTelegram(h, BOT_B, triggerB1, 'task-b1', 'approval-b1')
    // Same sender, chat and thread, another CommunicationChannel: A's entry stays.
    expect(storedEntries(h)).toBe(2)

    const triggerA2 = update(BASIC_GROUP, 'run tool 3')
    const promptA2 = await triggerTelegram(h, BOT_A, triggerA2, 'task-a2', 'approval-a2')
    expect(storedEntries(h)).toBe(2)

    // A's first entry is gone: its button reaches the handler and gets the miss reply.
    const pressA1 = await telegramPress(h, BOT_A, triggerA1, approveButton(promptA1))
    expect(pressA1.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
    expect(decisions(h)).toEqual([])

    // B's entry was kept, and A's second is present.
    await telegramPress(h, BOT_B, triggerB1, approveButton(promptB1))
    expect(decisions(h)).toEqual([['approve', 'approval-b1']])
    await telegramPress(h, BOT_A, triggerA2, approveButton(promptA2))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-b1'],
      ['approve', 'approval-a2'],
    ])
  })

  it.each([
    ['one CommunicationChannel twice', 'telegram-a', 'telegram-a', true],
    ['two CommunicationChannels', 'telegram-a', 'telegram-b', false],
    ['two targets with a blank name (no CommunicationChannel part)', ' ', '', true],
  ] as const)(
    '%s: the second prompt retires the first exactly when both share a session',
    async (_label, firstName, secondName, sameSession) => {
      const h = await harness({
        telegramUnderMediumKey: true,
        extraChannels: [adapterTestChannel('telegram', ' ')],
      })
      const trigger1 = update(BASIC_GROUP, 'run tool 1')
      const prompt1 = await triggerTelegramWithTargetName(
        h,
        BOT_A,
        trigger1,
        firstName,
        'task-1',
        'approval-1'
      )
      await triggerTelegramWithTargetName(
        h,
        BOT_A,
        update(BASIC_GROUP, 'run tool 2'),
        secondName,
        'task-2',
        'approval-2'
      )
      expect(storedEntries(h)).toBe(sameSession ? 1 : 2)

      const press = await telegramPress(h, BOT_A, trigger1, approveButton(prompt1))
      if (sameSession) {
        // Liveness witness: the press reached the handler, which answered it.
        expect(press.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
        expect(decisions(h)).toEqual([])
      } else {
        expect(decisions(h)).toEqual([['approve', 'approval-1']])
      }
    }
  )

  it.each([
    ['one Slack CommunicationChannel twice', 'slack-a', true],
    ['two Slack CommunicationChannels', 'slack-b', false],
  ] as const)(
    '%s in one thread: the second prompt retires the first exactly when both share a session',
    async (_label, secondName, sameSession) => {
      const h = await harness({ extraChannels: [adapterTestChannel('slack', 'slack-b')] })
      const prompt1 = await triggerWaiting(
        h,
        () => h.reader.handleSlackHandoff(slackThreadHandoff('trigger-1', 'run tool 1', true)),
        'task-1',
        'approval-1',
        'U0FIXTUREUSER'
      )
      const second = slackThreadHandoff('trigger-2', 'run tool 2', true)
      await triggerWaiting(
        h,
        () =>
          h.reader.handleSlackHandoff({
            ...second,
            providerTarget: { ...second.providerTarget, communicationChannelName: secondName },
          }),
        'task-2',
        'approval-2',
        'U0FIXTUREUSER'
      )
      expect(storedEntries(h)).toBe(sameSession ? 1 : 2)

      const press = await deliverAndCollect(h, () =>
        h.reader.handleSlackHandoff(slackThreadHandoff('press-1', approveButton(prompt1), false))
      )
      if (sameSession) {
        // Liveness witness: the press reached the handler, which answered it.
        expect(press.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
        expect(decisions(h)).toEqual([])
      } else {
        expect(decisions(h)).toEqual([['approve', 'approval-1']])
      }
    }
  )
})
