import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  APPROVAL_BUTTONS_ONLY_SENTENCE,
  parseApprovalTextCommand,
  telegramGroupApprovalCommands,
  telegramGroupPromptForReceivingBot,
  telegramGroupToolApprovalSentence,
  telegramGroupWorkflowApprovalSentence,
} from '../approvalTextCommand'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse, ShellCardDescriptor } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  Message,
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
const SUPERGROUP: TelegramChat = { id: -1009000, type: 'supergroup', title: 'Fixture supergroup' }
const FORUM: TelegramChat = {
  id: -1009001,
  type: 'supergroup',
  title: 'Fixture forum',
  is_forum: true,
}
/** The thread id of a reply in a chat that is not a forum (hypothesis H1). */
const REPLY_THREAD_ID = 4242
const TOPIC_T = 11
const TOPIC_U = 22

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

let nextMessageId = 500

type UpdateOptions = {
  /** A reply to a message of this user. */
  replyTo?: TelegramUser
  /**
   * The id of the message replied to; by default the message before this
   * one, which is never a prompt (the adapter's ids start at 90001).
   */
  replyToMessageId?: number
  /** `message_thread_id` with no topic flag: the thread of a reply. */
  replyThreadId?: number
  /** A forum topic: `message_thread_id` with `is_topic_message`. */
  topic?: number | string
  /** `is_topic_message` with no `message_thread_id`. */
  topicFlagOnly?: true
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
  if (options.topicFlagOnly) message.is_topic_message = true
  if (options.replyTo) {
    message.reply_to_message = {
      message_id: options.replyToMessageId ?? nextMessageId - 1,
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
/** A bot whose getMe gave the adapter no username. */
const BOT_NO_USERNAME: TelegramBot = {
  channelName: 'telegram-no-username',
  botId: 1003,
  username: '',
}

function botUser(bot: TelegramBot): TelegramUser {
  return {
    id: bot.botId,
    is_bot: true,
    first_name: 'Fixture bot',
    ...(bot.username ? { username: bot.username } : {}),
  }
}

/**
 * The producer call the Telegram adapter makes for a text message, with the
 * field mapping of the `message:text` handler in channels/telegram.ts,
 * thread id and topic flag included.
 */
function buildThrough(bot: TelegramBot, message: TelegramUpdateMessage): Message | null {
  return buildTelegramOperationalMessage({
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
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: bot.channelName,
    },
  })
}

// ── mcp-host's progress stream ──────────────────────────────────────────────

/**
 * A task as mcp-host reports it. `serverText` null: getTaskResult has no
 * notification yet, so channel-reader writes its fallback prompt.
 */
type McpHostTask = {
  requestId: string
  userId: string
  serverText: string | null
  shellCard?: ShellCardDescriptor
}

const PROGRESS_STREAM_URL_RE =
  /^http:\/\/mcp-host\.test\/v1\/runtime\/tasks\/([^/]+)\/progress\/stream$/

/**
 * The progress stream mcp-host serves for a task that suspends on a tool
 * approval, each frame as `writeSseEvent` writes it
 * (mcp-host/src/server/routes.ts:589-592): `waiting`, `open`, then the
 * `suspended` event of SseProgressReporter
 * (mcp-host/src/progress/sseProgressReporter.ts:178-194), which carries the
 * shell card when the card has one.
 */
function suspendedProgressFrames(taskId: string, task: McpHostTask): string[] {
  const ts = '2026-12-01T10:00:00.000Z'
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  return [
    frame('waiting', { taskId, ts }),
    frame('open', { taskId, ts }),
    frame('suspended', {
      taskId,
      requestId: task.requestId,
      displayName: 'Shell',
      reason: 'approval_required',
      ...(task.shellCard ? { shellCard: task.shellCard } : {}),
    }),
  ]
}

let tasks: Map<string, McpHostTask>
let streamControllers: ReadableStreamDefaultController<Uint8Array>[]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  tasks = new Map()
  streamControllers = []
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async input => {
      const url = input instanceof Request ? input.url : String(input)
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
    // text while the task waits and has one, otherwise still pending
    // (mcp-host/src/main.ts:2471-2512).
    getTaskResult: vi.fn(async (taskId: string) => {
      const task = tasks.get(taskId)
      if (!task?.serverText) return { success: true, status: 'pending' } as MessageResponse
      return {
        success: true,
        status: 'waiting_approval',
        approval: {
          taskId,
          requestId: task.requestId,
          userId: task.userId,
          notification: task.serverText,
          ...(task.shellCard ? { shellCard: task.shellCard } : {}),
        },
      } as MessageResponse
    }),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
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
      // Telegram message ids are integers; a typed reply to a prompt carries
      // its id as reply_to_message.message_id.
      return channelType === 'telegram' ? String(90000 + posts) : `${channelType}-message-${posts}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
}

type Reply = {
  bot: string
  content: string
  options?: SendMessageOptions
  /** The id the adapter gave the message. */
  messageId?: string
}
type ReaderInternals = {
  sendReply: (
    msg: Message,
    content: string,
    attachments?: unknown,
    options?: SendMessageOptions
  ) => Promise<string | undefined>
}

/**
 * One channel-reader serving the CommunicationChannels of both bots, and a
 * Slack and a Teams channel. The RPC client and the adapters are the only
 * replaced boundaries; replies are recorded through a call-through wrapper of
 * sendReply.
 */
async function harness() {
  const rpc = rpcClient()
  const adapters = {
    telegram: fakeAdapter('telegram'),
    slack: fakeAdapter('slack'),
    teams: fakeAdapter('teams'),
  }
  // The Telegram channels share one bot token, so one adapter serves them all;
  // it is bound under the key of the first of them by name.
  const telegramChannels = [BOT_A, BOT_B, BOT_NO_USERNAME].map(bot =>
    adapterTestChannel('telegram', bot.channelName)
  )
  const [firstTelegramChannel] = [...telegramChannels].sort((a, b) =>
    a.name.localeCompare(b.name, 'en')
  )
  const slackChannel = adapterTestChannel('slack', 'slack-a', {
    spec: { slackSettings: { workspaceId: 'T0FIXTURE' } },
  })
  const teamsChannel = adapterTestChannel('teams', 'teams-a')
  const channels = [...telegramChannels, slackChannel, teamsChannel]
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([
      [channelAdapterKey('telegram', firstTelegramChannel!), adapters.telegram],
      [channelAdapterKey('slack', slackChannel), adapters.slack],
      [channelAdapterKey('teams', teamsChannel), adapters.teams],
    ]),
    channels,
  })
  // Bind each channel to its injected adapter, as the production adapter pass does.
  await reader.initializeAdapters(channelCredentials(channels, { sharedToken: true }))
  awaitQueuedHandoffs(reader)
  const internals = reader as unknown as ReaderInternals
  const replies: Reply[] = []
  const sendReply = internals.sendReply.bind(reader)
  internals.sendReply = async (msg, content, attachments, options) => {
    const reply: Reply = {
      bot: msg.providerIdentity?.providerTarget?.communicationChannelName ?? '',
      content,
      ...(options ? { options } : {}),
    }
    replies.push(reply)
    const messageId = await sendReply(msg, content, attachments, options)
    if (messageId !== undefined) reply.messageId = messageId
    return messageId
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

type Prompt = { content: string; options?: SendMessageOptions; messageId?: string }

/**
 * Deliver a trigger through `bot`; mcp-host answers the synchronous send with
 * a waiting approval that carries `notification`. Returns the prompt the
 * reader sent.
 */
async function trigger(
  h: Harness,
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  requestId: string,
  notification = 'The agent wants to run a tool.',
  shellCard?: ShellCardDescriptor
): Promise<Prompt> {
  const msg = buildThrough(bot, message)
  if (!msg) throw new Error('the trigger was dropped by the producer')
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce({
    success: true,
    status: 'waiting_approval',
    approval: {
      taskId: `task-${requestId}`,
      requestId,
      userId: 'telegram-user-fixture',
      notification,
      ...(shellCard ? { shellCard } : {}),
    },
  })
  const before = h.replies.length
  await h.reader.handleMessages([msg])
  const prompt = h.replies.slice(before).find(reply => reply.bot === bot.channelName)
  if (!prompt) throw new Error('the trigger produced no prompt')
  return prompt
}

/**
 * Deliver a trigger that mcp-host accepts asynchronously; its progress stream
 * suspends with `task`, so deliverApprovalPrompt edits the status message
 * with the prompt. Returns that edit and the number of edits of the status
 * message.
 */
async function triggerThroughStream(
  h: Harness,
  channelType: keyof Harness['adapters'],
  deliver: () => Promise<unknown>,
  task: McpHostTask
): Promise<Prompt & { edits: () => number }> {
  const taskId = `task-${task.requestId}`
  tasks.set(taskId, task)
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce({ success: true, taskId, status: 'pending' })
  const adapter = h.adapters[channelType]
  const postsBefore = vi.mocked(adapter.sendMessage).mock.results.length
  await deliver()
  const posts = vi.mocked(adapter.sendMessage).mock.results
  expect(posts).toHaveLength(postsBefore + 1)
  const statusMessageId = await posts.at(-1)?.value
  const editsOfStatus = () =>
    vi.mocked(adapter.editMessage).mock.calls.filter(call => call[1] === statusMessageId)
  // Liveness witness: deliverApprovalPrompt edited the status message.
  await vi.waitFor(() => expect(editsOfStatus().length).toBeGreaterThan(0))
  const [, , content, options] = editsOfStatus()[0]
  return {
    content,
    ...(options ? { options } : {}),
    messageId: statusMessageId,
    edits: () => editsOfStatus().length,
  }
}

/** Deliver one chat message through each listed bot; returns the copies the producer kept. */
async function type(h: Harness, bots: TelegramBot[], message: TelegramUpdateMessage) {
  const kept: Array<{ bot: TelegramBot; msg: Message }> = []
  const dropped: TelegramBot[] = []
  for (const bot of bots) {
    const msg = buildThrough(bot, message)
    if (msg) kept.push({ bot, msg })
    else dropped.push(bot)
  }
  if (kept.length > 0) await h.reader.handleMessages(kept.map(copy => copy.msg))
  return { kept: kept.map(copy => copy.bot), dropped }
}

/** The approve and deny commands a prompt teaches. */
function taughtCommands(prompt: string): string[] {
  return [...prompt.matchAll(/\/(?:approve|deny)(?:@[A-Za-z0-9_]+)?/g)].map(match => match[0])
}

function slackHandoff(
  eventSuffix: string,
  content: string,
  channelId = 'C0FIXTURE'
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: channelId,
    providerEventId: `slack:T0FIXTURE:${channelId}:${eventSuffix}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: '1764500000.000001',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-a',
    },
    mentionedTargetBot: true,
  }
}

function teamsHandoff(activityId: string, content: string): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
    providerReplyToMessageId: 'root-post-1',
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

function telegramKeyboardSize(options: SendMessageOptions | undefined): number {
  return (options?.telegramInlineKeyboard ?? []).flat().length
}

// ── S4: the fallback prompt, per conversation kind ───────────────────────────

describe('S4: the fallback prompt names the commands for its conversation', () => {
  type Row = {
    name: string
    channelType: keyof Harness['adapters']
    deliver: (h: Harness) => Promise<unknown>
    sentence: string | null
  }
  const telegram = (bot: TelegramBot, message: TelegramUpdateMessage) => (h: Harness) => {
    const msg = buildThrough(bot, message)
    if (!msg) throw new Error('the trigger was dropped by the producer')
    return h.reader.handleMessages([msg])
  }
  const rows: Row[] = [
    {
      name: 'Telegram group, username known',
      channelType: 'telegram',
      deliver: telegram(BOT_A, update(BASIC_GROUP, 'run the tool', { replyTo: botUser(BOT_A) })),
      sentence: 'Send /approve@bot_a or /deny@bot_a, or use the buttons.',
    },
    {
      name: 'Telegram supergroup, username known',
      channelType: 'telegram',
      deliver: telegram(BOT_A, update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) })),
      sentence: 'Send /approve@bot_a or /deny@bot_a, or use the buttons.',
    },
    {
      name: 'Telegram group, username unknown',
      channelType: 'telegram',
      deliver: telegram(
        BOT_NO_USERNAME,
        update(BASIC_GROUP, 'run the tool', { replyTo: botUser(BOT_NO_USERNAME) })
      ),
      sentence: 'Use the approval buttons to continue or cancel.',
    },
    {
      name: 'Telegram private chat',
      channelType: 'telegram',
      deliver: telegram(BOT_A, update(PRIVATE_CHAT, 'run the tool')),
      sentence: 'Reply /approve or /deny to this message.',
    },
    {
      name: 'Slack channel',
      channelType: 'slack',
      deliver: h => h.reader.handleSlackHandoff(slackHandoff('prime', 'run the tool')),
      sentence: 'Use the approval buttons to continue or cancel.',
    },
    {
      name: 'Slack 1:1 direct message',
      channelType: 'slack',
      deliver: h => h.reader.handleSlackHandoff(slackHandoff('prime', 'run the tool', 'D0FIXTURE')),
      sentence: 'Reply \\approve or \\deny to this message.',
    },
    {
      name: 'Teams channel',
      channelType: 'teams',
      deliver: h => h.reader.handleTeamsHandoff(teamsHandoff('prime', 'run the tool')),
      sentence: 'Use the approval buttons to continue or cancel.',
    },
  ]
  for (const row of rows) {
    it(row.name, async () => {
      const h = await harness()
      const prompt = await triggerThroughStream(h, row.channelType, () => row.deliver(h), {
        requestId: 'req-fallback',
        userId: 'user-fixture',
        serverText: null,
      })
      expect(prompt.content.endsWith(` requires approval. ${row.sentence}`)).toBe(true)
    })
  }

  it('Telegram group, username unknown: no command is taught and the buttons are delivered', async () => {
    const h = await harness()
    const prompt = await triggerThroughStream(
      h,
      'telegram',
      () =>
        telegram(
          BOT_NO_USERNAME,
          update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_NO_USERNAME) })
        )(h),
      { requestId: 'req-fallback', userId: 'user-fixture', serverText: null }
    )
    expect(taughtCommands(prompt.content)).toEqual([])
    // Witness: the prompt was delivered once, with its keyboard.
    expect(prompt.edits()).toBe(1)
    expect(telegramKeyboardSize(prompt.options)).toBeGreaterThan(0)
  })
})

// ── S5: the shell-card sentence, per conversation kind ───────────────────────

const SHELL_CARD: ShellCardDescriptor = {
  channelCommandOffered: true,
  desktopCommandOffered: false,
}
const SHELL_SERVER_TEXT = 'The agent wants to run Shell.'

function shellSentenceCount(text: string): number {
  return text.split('allows this command once.').length - 1
}

/** The labels of a Telegram keyboard, row by row flattened. */
function telegramButtonLabels(options: SendMessageOptions | undefined): string[] {
  return (options?.telegramInlineKeyboard ?? []).flat().map(button => button.text)
}

describe('S5: the shell-card sentence names the command for its conversation', () => {
  type Row = {
    name: string
    bot: TelegramBot
    message: () => TelegramUpdateMessage
    serverText: string
    /** The one sentence the prompt must hold, or null for none. */
    sentence: string | null
  }
  const rows: Row[] = [
    {
      name: 'Telegram group, username known',
      bot: BOT_A,
      message: () => update(BASIC_GROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
      serverText: SHELL_SERVER_TEXT,
      sentence: '/approve@bot_a allows this command once.',
    },
    {
      name: 'Telegram supergroup, username known',
      bot: BOT_A,
      message: () => update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
      serverText: SHELL_SERVER_TEXT,
      sentence: '/approve@bot_a allows this command once.',
    },
    {
      name: 'Telegram supergroup, the server text already holds the sentence',
      bot: BOT_A,
      message: () => update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
      serverText: `${SHELL_SERVER_TEXT} /approve@bot_a allows this command once.`,
      sentence: '/approve@bot_a allows this command once.',
    },
    {
      name: 'Telegram group, username unknown',
      bot: BOT_NO_USERNAME,
      message: () => update(BASIC_GROUP, 'run the tool', { replyTo: botUser(BOT_NO_USERNAME) }),
      serverText: SHELL_SERVER_TEXT,
      sentence: null,
    },
    {
      name: 'Telegram private chat',
      bot: BOT_A,
      message: () => update(PRIVATE_CHAT, 'run the tool'),
      serverText: SHELL_SERVER_TEXT,
      sentence: '/approve allows this command once.',
    },
    {
      name: 'Telegram private chat, the server text already holds the sentence',
      bot: BOT_A,
      message: () => update(PRIVATE_CHAT, 'run the tool'),
      serverText: `${SHELL_SERVER_TEXT} /approve allows this command once.`,
      sentence: '/approve allows this command once.',
    },
  ]

  function expectSentence(prompt: Prompt, row: Pick<Row, 'sentence'>) {
    if (row.sentence === null) {
      expect(shellSentenceCount(prompt.content)).toBe(0)
      // Witness: the prompt was delivered with the shell-card keyboard.
      expect(telegramButtonLabels(prompt.options)).toContain('Allow once')
      return
    }
    expect(shellSentenceCount(prompt.content)).toBe(1)
    expect(prompt.content.split(row.sentence)).toHaveLength(2)
  }

  for (const row of rows) {
    it(`${row.name}: the synchronous prompt`, async () => {
      const h = await harness()
      const prompt = await trigger(
        h,
        row.bot,
        row.message(),
        'req-shell',
        row.serverText,
        SHELL_CARD
      )
      expectSentence(prompt, row)
    })

    it(`${row.name}: the prompt of the progress stream`, async () => {
      const h = await harness()
      const msg = buildThrough(row.bot, row.message())
      if (!msg) throw new Error('the trigger was dropped by the producer')
      const prompt = await triggerThroughStream(
        h,
        'telegram',
        () => h.reader.handleMessages([msg]),
        {
          requestId: 'req-shell',
          userId: 'user-fixture',
          serverText: row.serverText,
          shellCard: SHELL_CARD,
        }
      )
      expectSentence(prompt, row)
    })
  }

  it('Telegram group, username unknown: the fallback prompt of a shell card gets no sentence', async () => {
    const h = await harness()
    const msg = buildThrough(
      BOT_NO_USERNAME,
      update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_NO_USERNAME) })
    )
    if (!msg) throw new Error('the trigger was dropped by the producer')
    const prompt = await triggerThroughStream(h, 'telegram', () => h.reader.handleMessages([msg]), {
      requestId: 'req-shell',
      userId: 'user-fixture',
      serverText: null,
      shellCard: SHELL_CARD,
    })
    expectSentence(prompt, { sentence: null })
  })

  const otherChannels: Array<{
    name: string
    channelType: 'slack' | 'teams'
    deliver: (h: Harness) => Promise<unknown>
    /** False where the prompt keeps the server text and teaches the buttons only. */
    teachesCommand: boolean
  }> = [
    {
      name: 'Slack channel',
      channelType: 'slack',
      deliver: h => h.reader.handleSlackHandoff(slackHandoff('prime', 'run the tool')),
      teachesCommand: false,
    },
    {
      name: 'Slack 1:1 direct message',
      channelType: 'slack',
      deliver: h => h.reader.handleSlackHandoff(slackHandoff('prime', 'run the tool', 'D0FIXTURE')),
      teachesCommand: true,
    },
    {
      name: 'Teams channel',
      channelType: 'teams',
      deliver: h => h.reader.handleTeamsHandoff(teamsHandoff('prime', 'run the tool')),
      teachesCommand: false,
    },
  ]
  for (const channel of otherChannels) {
    for (const serverText of [
      SHELL_SERVER_TEXT,
      `${SHELL_SERVER_TEXT} /approve allows this command once.`,
    ]) {
      it(`${channel.name}: "${serverText}"`, async () => {
        const h = await harness()
        const prompt = await triggerThroughStream(
          h,
          channel.channelType,
          () => channel.deliver(h),
          {
            requestId: 'req-shell',
            userId: 'user-fixture',
            serverText,
            shellCard: SHELL_CARD,
          }
        )
        if (!channel.teachesCommand) {
          expect(prompt.content).toBe(serverText)
          // Witness: the buttons it leaves as the only way are there.
          const buttons = prompt.options?.slackBlocks ?? prompt.options?.teamsActions
          expect(buttons?.length).toBeGreaterThan(0)
          return
        }
        expect(shellSentenceCount(prompt.content)).toBe(1)
        expect(prompt.content.endsWith(' /approve allows this command once.')).toBe(true)
      })
    }
  }
})

// ── S7: every command a group prompt teaches decides when typed back ─────────

/**
 * The group sentences of mcp-host's approvalNotificationBody for a bot with
 * username `u` (C1-C5 revision 4, C0 X1), copied from TH. channel-reader
 * displays the server text as it arrives.
 */
const SERVER_TEXTS: Array<{ name: string; text: (u: string) => string }> = [
  {
    name: 'workflow',
    text: u =>
      `The workflow wants to run a tool. Send /approve@${u} to continue or /deny@${u} to cancel, or use the buttons.`,
  },
  {
    name: 'cron',
    text: u =>
      `A scheduled task wants to run a tool. Send /approve@${u} or /deny@${u}, or use the buttons.`,
  },
  {
    name: 'generic',
    text: u =>
      `The agent wants to run a tool. Send /approve@${u} or /deny@${u}, or use the buttons.`,
  },
]

/** A way the prompt of bot A reaches the chat: returns the prompt. */
type PromptSource = {
  name: string
  prompt: (h: Harness, triggerMessage: TelegramUpdateMessage, requestId: string) => Promise<Prompt>
}

const PROMPT_SOURCES: PromptSource[] = [
  ...SERVER_TEXTS.map(
    (source): PromptSource => ({
      name: `server text (${source.name})`,
      prompt: async (h, triggerMessage, requestId) =>
        trigger(h, BOT_A, triggerMessage, requestId, source.text(BOT_A.username)),
    })
  ),
  {
    name: 'fallback prompt',
    prompt: async (h, triggerMessage, requestId) =>
      triggerThroughStream(h, 'telegram', () => type(h, [BOT_A], triggerMessage), {
        requestId,
        userId: 'telegram-user-fixture',
        serverText: null,
      }),
  },
  {
    name: 'shell card on the server text',
    prompt: async (h, triggerMessage, requestId) =>
      trigger(
        h,
        BOT_A,
        triggerMessage,
        requestId,
        SERVER_TEXTS[2].text(BOT_A.username),
        SHELL_CARD
      ),
  },
  {
    name: 'shell card on the fallback prompt',
    prompt: async (h, triggerMessage, requestId) =>
      triggerThroughStream(h, 'telegram', () => type(h, [BOT_A], triggerMessage), {
        requestId,
        userId: 'telegram-user-fixture',
        serverText: null,
        shellCard: SHELL_CARD,
      }),
  },
]

type TypeBackForm = {
  name: string
  trigger: () => TelegramUpdateMessage
  /** The command, typed after `prompt` reached the chat; a reply answers that prompt. */
  command: (text: string, prompt: Prompt) => TelegramUpdateMessage
}

/** The id of a Telegram prompt, as reply_to_message.message_id carries it. */
function promptId(prompt: Prompt): number {
  const id = Number(prompt.messageId)
  if (!Number.isInteger(id))
    throw new Error(`the prompt has no Telegram message id: ${prompt.messageId}`)
  return id
}

const TYPE_BACK_FORMS: TypeBackForm[] = [
  {
    name: 'a new message',
    trigger: () => update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
    command: text => update(SUPERGROUP, text),
  },
  {
    name: 'a reply with no thread id',
    trigger: () => update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
    command: (text, prompt) =>
      update(SUPERGROUP, text, { replyTo: botUser(BOT_A), replyToMessageId: promptId(prompt) }),
  },
  {
    name: `a reply with thread id ${REPLY_THREAD_ID} and no topic flag`,
    trigger: () => update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
    command: (text, prompt) =>
      update(SUPERGROUP, text, {
        replyTo: botUser(BOT_A),
        replyToMessageId: promptId(prompt),
        replyThreadId: REPLY_THREAD_ID,
      }),
  },
  {
    name: `a new message after a trigger sent as a reply with thread id ${REPLY_THREAD_ID}`,
    trigger: () =>
      update(SUPERGROUP, 'run the tool', {
        replyTo: botUser(BOT_A),
        replyThreadId: REPLY_THREAD_ID,
      }),
    command: text => update(SUPERGROUP, text),
  },
]

describe('S7: a command taught by a Telegram group prompt decides when typed back', () => {
  for (const source of PROMPT_SOURCES) {
    for (const form of TYPE_BACK_FORMS) {
      it(`${source.name}, each command typed as ${form.name}`, async () => {
        // The prompt a trigger of this form receives; its commands are typed back below.
        const taught = taughtCommands(
          (await source.prompt(await harness(), form.trigger(), 'req-probe')).content
        )
        // The test fails when the extraction is empty.
        expect(taught.length).toBeGreaterThan(0)
        for (const command of taught) expect(command.endsWith(`@${BOT_A.username}`)).toBe(true)

        for (const command of taught) {
          const h = await harness()
          // Only bot A has a pending: one mcp-host session cannot hold two waiting requests.
          const prompt = await source.prompt(h, form.trigger(), 'req-a')
          const delivery = await type(h, [BOT_A, BOT_B], form.command(command, prompt))
          expect(delivery.dropped).toEqual([BOT_B])
          expect(decisions(h)).toEqual([
            [command.startsWith('/approve') ? 'approve' : 'deny', 'req-a'],
          ])
          expect(h.replies.filter(reply => reply.content === NO_PENDING_REPLY)).toEqual([])
        }
      })
    }
  }
})

// ── S8: private chat ─────────────────────────────────────────────────────────

describe('S8: a bare command in a private chat decides', () => {
  // A reply answers the prompt itself.
  const forms: Array<{ name: string; options: (prompt: Prompt) => UpdateOptions }> = [
    { name: 'a new message', options: () => ({}) },
    {
      name: 'a reply with no thread id',
      options: prompt => ({ replyTo: botUser(BOT_A), replyToMessageId: promptId(prompt) }),
    },
    {
      name: `a reply with thread id ${REPLY_THREAD_ID}`,
      options: prompt => ({
        replyTo: botUser(BOT_A),
        replyToMessageId: promptId(prompt),
        replyThreadId: REPLY_THREAD_ID,
      }),
    },
  ]
  for (const form of forms) {
    for (const command of ['/approve', '/deny'] as const) {
      it(`${command} sent as ${form.name}`, async () => {
        const h = await harness()
        const prompt = await trigger(h, BOT_A, update(PRIVATE_CHAT, 'run the tool'), 'req-private')
        await type(h, [BOT_A], update(PRIVATE_CHAT, command, form.options(prompt)))
        expect(decisions(h)).toEqual([[command === '/approve' ? 'approve' : 'deny', 'req-private']])
      })
    }
  }
})

// ── S9: forum topics ─────────────────────────────────────────────────────────

describe('S9: a typed command decides only in the forum topic of its prompt', () => {
  const approveA = `/approve@${BOT_A.username}`

  it('a command in another topic gets the miss reply; the same pending is decided from its topic', async () => {
    const h = await harness()
    await trigger(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { topic: TOPIC_T, replyTo: botUser(BOT_A) }),
      'req-t'
    )

    await type(h, [BOT_A], update(FORUM, approveA, { topic: TOPIC_U }))
    // The command in U reached the handler: it produced the miss reply.
    expect(h.replies.map(reply => reply.content)).toContain(NO_PENDING_REPLY)
    expect(decisions(h)).toEqual([])

    await type(h, [BOT_A], update(FORUM, approveA, { topic: TOPIC_T }))
    expect(decisions(h)).toEqual([['approve', 'req-t']])
  })

  it('a command in the General topic does not decide a pending of topic T', async () => {
    const h = await harness()
    await trigger(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { topic: TOPIC_T, replyTo: botUser(BOT_A) }),
      'req-t'
    )

    // The General topic carries no message_thread_id and no topic flag.
    await type(h, [BOT_A], update(FORUM, approveA))
    expect(h.replies.map(reply => reply.content)).toContain(NO_PENDING_REPLY)
    expect(decisions(h)).toEqual([])

    await type(h, [BOT_A], update(FORUM, approveA, { topic: TOPIC_T }))
    expect(decisions(h)).toEqual([['approve', 'req-t']])
  })

  it('a pending of the General topic is decided from the General topic and not from topic T', async () => {
    const h = await harness()
    await trigger(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { replyTo: botUser(BOT_A) }),
      'req-general'
    )

    await type(h, [BOT_A], update(FORUM, approveA, { topic: TOPIC_T }))
    expect(h.replies.map(reply => reply.content)).toContain(NO_PENDING_REPLY)
    expect(decisions(h)).toEqual([])

    await type(h, [BOT_A], update(FORUM, approveA))
    expect(decisions(h)).toEqual([['approve', 'req-general']])
  })

  it('a topic flag with no thread id is the General topic', async () => {
    const h = await harness()
    await trigger(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { topicFlagOnly: true, replyTo: botUser(BOT_A) }),
      'req-flag-only'
    )
    await type(h, [BOT_A], update(FORUM, approveA))
    expect(decisions(h)).toEqual([['approve', 'req-flag-only']])
  })

  it('a topic id given as a number and as a string is one topic', async () => {
    const h = await harness()
    await trigger(
      h,
      BOT_A,
      update(FORUM, 'run the tool', { topic: TOPIC_T, replyTo: botUser(BOT_A) }),
      'req-t'
    )
    await type(h, [BOT_A], update(FORUM, approveA, { topic: String(TOPIC_T) }))
    expect(decisions(h)).toEqual([['approve', 'req-t']])
  })
})

// ── The group sentences, against the fixture mcp-host's test also reads ─────

type GroupApprovalSentences = {
  botUsername: string
  commands: { approve: string; deny: string }
  toolSentence: string
  workflowSentence: string
  buttonsOnlySentence: string
}

const GROUP_APPROVAL_SENTENCES = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../tests/contracts/telegram-group-approval-sentences.json'),
    'utf8'
  )
) as GroupApprovalSentences

/** Every command in `sentence` that names a bot (`/approve@<bot>`, `/deny@<bot>`). */
function addressedCommandTokens(sentence: string): string[] {
  return [...sentence.matchAll(/\/(?:approve|deny)@[A-Za-z0-9_]+/g)].map(match => match[0])
}

describe('the Telegram group sentences equal the shared fixture', () => {
  const fixture = GROUP_APPROVAL_SENTENCES

  it('the fixture is written for the username of BOT_A', () => {
    expect(fixture.botUsername).toBe(BOT_A.username)
  })

  it('telegramGroupApprovalCommands builds the fixture commands', () => {
    expect(telegramGroupApprovalCommands(fixture.botUsername)).toEqual(fixture.commands)
  })

  it('the fallback prompt in a supergroup ends with the fixture tool sentence', async () => {
    const h = await harness()
    const prompt = await triggerThroughStream(
      h,
      'telegram',
      () => {
        const msg = buildThrough(
          BOT_A,
          update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) })
        )
        if (!msg) throw new Error('the trigger was dropped by the producer')
        return h.reader.handleMessages([msg])
      },
      { requestId: 'req-fallback', userId: 'user-fixture', serverText: null }
    )
    expect(prompt.content.endsWith(` requires approval. ${fixture.toolSentence}`)).toBe(true)
  })

  it('the fallback prompt in a supergroup with no bot username ends with the fixture buttons sentence', async () => {
    const h = await harness()
    const prompt = await triggerThroughStream(
      h,
      'telegram',
      () => {
        const msg = buildThrough(
          BOT_NO_USERNAME,
          update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_NO_USERNAME) })
        )
        if (!msg) throw new Error('the trigger was dropped by the producer')
        return h.reader.handleMessages([msg])
      },
      { requestId: 'req-fallback', userId: 'user-fixture', serverText: null }
    )
    expect(prompt.content.endsWith(` requires approval. ${fixture.buttonsOnlySentence}`)).toBe(true)
  })

  it('every command the fixture sentences teach parses as a tool command for the bot', () => {
    const toolTokens = addressedCommandTokens(fixture.toolSentence)
    const workflowTokens = addressedCommandTokens(fixture.workflowSentence)
    // Count witness before the parse loop: each command sentence teaches approve and deny.
    expect(toolTokens).toHaveLength(2)
    expect(workflowTokens).toHaveLength(2)
    expect(addressedCommandTokens(fixture.buttonsOnlySentence)).toHaveLength(0)
    expect(toolTokens).toEqual([fixture.commands.approve, fixture.commands.deny])
    expect(workflowTokens).toEqual([fixture.commands.approve, fixture.commands.deny])
    for (const token of [...toolTokens, ...workflowTokens]) {
      expect(parseApprovalTextCommand(token, fixture.botUsername)).toMatchObject({
        kind: 'tool',
        addressedUsername: fixture.botUsername,
      })
    }
  })
})

// ── R4-L1: a prompt mcp-host wrote for another bot of the same group ─────────

/**
 * The prompts mcp-host writes in a group for the fixture bot (bot_a), in the
 * shapes mcp-host's own test expects
 * (mcp-host/src/agent/__tests__/telegramGroupApprovalNotification.test.ts).
 * mcp-host writes one prompt per task and returns the same text to every bot
 * of the group that attaches to the task (mcp-host/src/main.ts:2464-2478).
 */
const TOOL_HEAD = 'Tool `shell_exec` requires approval. Parameters: {"command":"ls"}. '
const WORKFLOW_HEAD = 'Approval needed to run workflow nightly-report. '
const TOOL_TEXT_FOR_BOT_A = `${TOOL_HEAD}${GROUP_APPROVAL_SENTENCES.toolSentence}`
const WORKFLOW_TEXT_FOR_BOT_A = `${WORKFLOW_HEAD}${GROUP_APPROVAL_SENTENCES.workflowSentence}`

describe('R4-L1: each bot posts the group sentence for itself', () => {
  const fixture = GROUP_APPROVAL_SENTENCES

  it('the sentence builders write the fixture sentences', () => {
    expect(telegramGroupToolApprovalSentence(fixture.botUsername)).toBe(fixture.toolSentence)
    expect(telegramGroupWorkflowApprovalSentence(fixture.botUsername)).toBe(
      fixture.workflowSentence
    )
    expect(APPROVAL_BUTTONS_ONLY_SENTENCE).toBe(fixture.buttonsOnlySentence)
  })

  for (const form of [
    { name: 'tool', text: TOOL_TEXT_FOR_BOT_A, head: TOOL_HEAD },
    { name: 'workflow', text: WORKFLOW_TEXT_FOR_BOT_A, head: WORKFLOW_HEAD },
  ]) {
    it(`${form.name} prompt through the stream: A keeps its sentence, B gets its own`, async () => {
      const h = await harness()
      const task = { requestId: `req-${form.name}`, userId: 'user-fixture', serverText: form.text }
      const deliverThrough = (bot: TelegramBot) => () => {
        const msg = buildThrough(bot, update(SUPERGROUP, 'run the tool'))
        if (!msg) throw new Error('the trigger was dropped by the producer')
        return h.reader.handleMessages([msg])
      }
      const promptA = await triggerThroughStream(h, 'telegram', deliverThrough(BOT_A), task)
      const promptB = await triggerThroughStream(h, 'telegram', deliverThrough(BOT_B), task)
      // Liveness witness: A's prompt is mcp-host's text, unchanged.
      expect(promptA.content).toBe(form.text)
      expect(promptB.content).toBe(form.text.split('@bot_a').join('@bot_b'))
      expect(promptB.content.startsWith(form.head)).toBe(true)
      expect(taughtCommands(promptB.content)).toEqual(['/approve@bot_b', '/deny@bot_b'])
    })
  }

  it('the synchronous prompt of B names bot_b; A keeps the text', async () => {
    const h = await harness()
    const promptA = await trigger(
      h,
      BOT_A,
      update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
      'req-sync-a',
      TOOL_TEXT_FOR_BOT_A
    )
    const promptB = await trigger(
      h,
      BOT_B,
      update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_B) }),
      'req-sync-b',
      TOOL_TEXT_FOR_BOT_A
    )
    expect(promptA.content).toBe(TOOL_TEXT_FOR_BOT_A)
    expect(promptB.content).toBe(
      `${TOOL_HEAD}Send /approve@bot_b or /deny@bot_b, or use the buttons.`
    )
  })

  it('with a shell card, B gets its own group sentence and one shell sentence for bot_b', async () => {
    const h = await harness()
    const prompt = await triggerThroughStream(
      h,
      'telegram',
      () => {
        const msg = buildThrough(BOT_B, update(SUPERGROUP, 'run the tool'))
        if (!msg) throw new Error('the trigger was dropped by the producer')
        return h.reader.handleMessages([msg])
      },
      {
        requestId: 'req-shell-b',
        userId: 'user-fixture',
        serverText: TOOL_TEXT_FOR_BOT_A,
        shellCard: SHELL_CARD,
      }
    )
    expect(prompt.content).toBe(
      `${TOOL_HEAD}Send /approve@bot_b or /deny@bot_b, or use the buttons. ` +
        '/approve@bot_b allows this command once.'
    )
    expect(shellSentenceCount(prompt.content)).toBe(1)
  })

  it('a bot with no known username posts the buttons-only sentence', async () => {
    const h = await harness()
    const prompt = await triggerThroughStream(
      h,
      'telegram',
      () => {
        const msg = buildThrough(
          BOT_NO_USERNAME,
          update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_NO_USERNAME) })
        )
        if (!msg) throw new Error('the trigger was dropped by the producer')
        return h.reader.handleMessages([msg])
      },
      { requestId: 'req-no-username', userId: 'user-fixture', serverText: TOOL_TEXT_FOR_BOT_A }
    )
    expect(prompt.content).toBe(`${TOOL_HEAD}${fixture.buttonsOnlySentence}`)
  })

  it('a private chat prompt is posted as mcp-host wrote it', async () => {
    const h = await harness()
    const prompt = await trigger(
      h,
      BOT_B,
      update(PRIVATE_CHAT, 'run the tool'),
      'req-private',
      TOOL_TEXT_FOR_BOT_A
    )
    expect(prompt.content).toBe(TOOL_TEXT_FOR_BOT_A)
  })

  describe('telegramGroupPromptForReceivingBot changes only the trailing sentence', () => {
    const toolForB = 'Send /approve@bot_b or /deny@bot_b, or use the buttons.'
    const rows: Array<{ name: string; text: string; receiving: string | null; expected: string }> =
      [
        {
          name: 'the parameters hold the bot_a sentence; only the tail changes',
          text: `Tool \`x\` requires approval. Parameters: {"note":"${fixture.toolSentence}"}. ${fixture.toolSentence}`,
          receiving: 'bot_b',
          expected: `Tool \`x\` requires approval. Parameters: {"note":"${fixture.toolSentence}"}. ${toolForB}`,
        },
        {
          name: 'the sentence is the whole text',
          text: fixture.toolSentence,
          receiving: 'bot_b',
          expected: toolForB,
        },
        {
          name: 'the sentence names the receiving bot in another case',
          text: TOOL_TEXT_FOR_BOT_A,
          receiving: 'BOT_A',
          expected: TOOL_TEXT_FOR_BOT_A,
        },
        {
          name: 'text follows the sentence',
          text: `${TOOL_TEXT_FOR_BOT_A} More.`,
          receiving: 'bot_b',
          expected: `${TOOL_TEXT_FOR_BOT_A} More.`,
        },
        {
          name: 'no whitespace before the sentence',
          text: `Parameters: none.${fixture.toolSentence}`,
          receiving: 'bot_b',
          expected: `Parameters: none.${fixture.toolSentence}`,
        },
        {
          name: 'the commands name two different bots',
          text: `${TOOL_HEAD}Send /approve@bot_c or /deny@bot_a, or use the buttons.`,
          receiving: 'bot_b',
          expected: `${TOOL_HEAD}Send /approve@bot_c or /deny@bot_a, or use the buttons.`,
        },
        {
          name: 'the buttons-only sentence names no bot',
          text: `${TOOL_HEAD}${fixture.buttonsOnlySentence}`,
          receiving: 'bot_b',
          expected: `${TOOL_HEAD}${fixture.buttonsOnlySentence}`,
        },
        {
          name: 'a CLI-only prompt',
          text: `${TOOL_HEAD}Request ID: req-1. Please approve via CLI: POST /v1/runtime/approvals/approve`,
          receiving: 'bot_b',
          expected: `${TOOL_HEAD}Request ID: req-1. Please approve via CLI: POST /v1/runtime/approvals/approve`,
        },
      ]
    for (const row of rows) {
      it(row.name, () => {
        expect(telegramGroupPromptForReceivingBot(row.text, row.receiving)).toBe(row.expected)
      })
    }
  })
})
