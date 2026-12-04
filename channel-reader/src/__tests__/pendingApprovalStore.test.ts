import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { type ApprovalDecisionResult, type MessageResponse, RPCClient } from '../rpcClient'
import type {
  ChannelAdapter,
  Message,
  SendMessageOptions,
  TelegramProviderChatType,
} from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

const NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'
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
      message_id: nextMessageId - 1,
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
  return buildTelegramOperationalMessage({
    text: message.text,
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    senderId: String(message.from.id),
    senderUsername: message.from.username ?? 'no-username',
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
  })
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
    senderUsername: SENDER.username ?? 'no-username',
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
type McpHostTask = { requestId: string; userId: string; serverText: string }

const PROGRESS_STREAM_URL_RE =
  /^http:\/\/mcp-host\.test\/v1\/runtime\/tasks\/([^/]+)\/progress\/stream$/

/**
 * The progress stream mcp-host serves for a task that suspends on a tool
 * approval, each frame as `writeSseEvent` writes it
 * (mcp-host/src/server/routes.ts:589-592): `waiting`, `open`, then the
 * `suspended` event of SseProgressReporter
 * (mcp-host/src/progress/sseProgressReporter.ts:178-194).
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
    }),
  ]
}

let tasks: Map<string, McpHostTask>
let streamControllers: ReadableStreamDefaultController<Uint8Array>[]
/**
 * mcp-host's answers to the approve route, in order, for the tests that send
 * decisions through the real RPCClient. The route answers a refused decision
 * with HTTP 200 and the handler's result as JSON (mcp-host/src/server/routes.ts:919-920);
 * an Error stands for a fetch that throws.
 */
let approveRouteAnswers: Array<ApprovalDecisionResult | Error>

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
    // text while the task waits (mcp-host/src/main.ts:2471-2512).
    getTaskResult: vi.fn(async (taskId: string) => {
      const task = tasks.get(taskId)
      if (!task) return { success: true, status: 'pending' } as MessageResponse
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
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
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
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => {
      posts += 1
      return `${channelType}-message-${posts}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
}

type Reply = { bot: string; content: string; options?: SendMessageOptions }
type ReaderInternals = {
  sendReply: (
    msg: Message,
    content: string,
    attachments?: unknown,
    options?: SendMessageOptions
  ) => Promise<void>
}

/**
 * One channel-reader serving both Telegram bots, a Slack, a Teams and an
 * email channel. The RPC client and the adapters are the only replaced
 * boundaries; replies are recorded through a call-through wrapper of
 * sendReply.
 */
function harness() {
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
    adapters: new Map<string, ChannelAdapter>(Object.entries(adapters)),
  })
  const internals = reader as unknown as ReaderInternals
  const replies: Reply[] = []
  const sendReply = internals.sendReply.bind(reader)
  internals.sendReply = async (msg, content, attachments, options) => {
    replies.push({
      bot: msg.providerIdentity?.providerTarget?.communicationChannelName ?? msg.channelType,
      content,
      ...(options ? { options } : {}),
    })
    return sendReply(msg, content, attachments, options)
  }
  return { reader, rpc, adapters, replies }
}
type Harness = ReturnType<typeof harness>

/** Every decision RPC, approve and deny, as [kind, requestId]. */
function decisions(h: Harness): Array<[string, unknown]> {
  return [
    ...vi
      .mocked(h.rpc.sendApproval)
      .mock.calls.map(call => ['approve', call[1]] as [string, unknown]),
    ...vi.mocked(h.rpc.sendDenial).mock.calls.map(call => ['deny', call[1]] as [string, unknown]),
  ]
}

type Prompt = { content: string; options?: SendMessageOptions }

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
  return { content, ...(options ? { options } : {}) }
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
  mentionedTargetBot: boolean
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventSuffix}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: '1764500000.000001',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-a',
    },
    mentionedTargetBot,
  }
}

/** A Teams channel message in the thread of root post `root-post-1`. */
function teamsChannelThreadHandoff(activityId: string, content: string): TeamsMessageHandoff {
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
  telegramSessionCase(
    'two bots in one Telegram group, no thread',
    BASIC_GROUP,
    {},
    { first: BOT_A, second: BOT_B },
    '/approve@bot_b'
  ),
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
    typeCommand: h => h.reader.handleTeamsHandoff(teamsChannelThreadHandoff('command', '/approve')),
    press: (h, value) => h.reader.handleTeamsHandoff(teamsChannelThreadHandoff('press', value)),
  },
]

describe('S11: a second prompt of another task in the same session', () => {
  it.each(SESSION_CASES.map(c => [c.name, c] as const))(
    '%s: a typed command decides request 2, and the button of prompt 1 gets the miss reply',
    async (_name, sessionCase) => {
      const h = harness()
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
    const h = harness()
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

  it('Telegram: a typed command decides the most recent prompt', async () => {
    const h = harness()
    await triggerTelegram(h, BOT_A, firstTrigger(), 'task-1', 'approval-1')
    await triggerTelegram(h, BOT_A, secondTrigger(), 'task-2', 'approval-2')

    await telegramText(h, BOT_A, update(PRIVATE_CHAT, '/approve'))
    expect(decisions(h)).toEqual([['approve', 'approval-2']])
  })

  it('Telegram: a typed command sent as a reply to the older prompt decides the most recent', async () => {
    const h = harness()
    await triggerTelegram(h, BOT_A, firstTrigger(), 'task-1', 'approval-1')
    await triggerTelegram(h, BOT_A, secondTrigger(), 'task-2', 'approval-2')

    await telegramText(
      h,
      BOT_A,
      update(PRIVATE_CHAT, '/approve', { replyTo: botUser(BOT_A), replyThreadId: REPLY_THREAD_ID })
    )
    expect(decisions(h)).toEqual([['approve', 'approval-2']])
  })

  it('Teams personal chat: each button decides its own request, and a typed command the most recent', async () => {
    const h = harness()
    const prompt1 = await triggerWaiting(
      h,
      () => h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-1', 'run the first tool')),
      'task-1',
      'approval-1',
      'teams-user-1'
    )
    const prompt2 = await triggerWaiting(
      h,
      () => h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-2', 'run the second tool')),
      'task-2',
      'approval-2',
      'teams-user-1'
    )

    await h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-3', approveButton(prompt1)))
    expect(decisions(h)).toEqual([['approve', 'approval-1']])
    await h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-4', approveButton(prompt2)))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-1'],
      ['approve', 'approval-2'],
    ])
  })

  it('Teams personal chat: with both stored, a typed command decides the most recent', async () => {
    const h = harness()
    await triggerWaiting(
      h,
      () => h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-1', 'run the first tool')),
      'task-1',
      'approval-1',
      'teams-user-1'
    )
    await triggerWaiting(
      h,
      () => h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-2', 'run the second tool')),
      'task-2',
      'approval-2',
      'teams-user-1'
    )

    await h.reader.handleTeamsHandoff(teamsPersonalHandoff('activity-3', '/approve'))
    expect(decisions(h)).toEqual([['approve', 'approval-2']])
  })
})

// ── S14: email keeps one entry per slot ──────────────────────────────────────

describe('S14: email, two prompts in one slot', () => {
  it('the first typed command decides the later request; the second gets the miss reply', async () => {
    const h = harness()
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

describe('S33: one chat message through bots A and B, one task id', () => {
  it("the prompt of B does not replace the entry of A; A's button decides and B's is refused", async () => {
    const h = harness()
    // mcp-host answers the second delivery of one chat message with the task
    // id of the first (mcp-host/src/messageHandler.ts:414-421); both progress
    // streams suspend on the same request.
    tasks.set('task-shared', {
      requestId: 'approval-shared',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    const chatMessage = update(BASIC_GROUP, 'run the tool')
    const promptA = await triggerTelegramThroughStream(h, BOT_A, chatMessage, 'task-shared')
    const promptB = await triggerTelegramThroughStream(h, BOT_B, chatMessage, 'task-shared')

    const pressA = await telegramPress(h, BOT_A, chatMessage, approveButton(promptA))
    expect(decisions(h)).toEqual([['approve', 'approval-shared']])
    expect(pressA.map(reply => reply.content)).toEqual(['Approved. Processing...'])

    // mcp-host already decided the request, so it refuses B's decision with
    // the code of X13.
    vi.mocked(h.rpc.sendApproval).mockResolvedValueOnce({
      success: false,
      error: 'No pending approval for request approval-shared',
      code: 'approval_not_pending',
    })
    const pressB = await telegramPress(h, BOT_B, chatMessage, approveButton(promptB))
    expect(decisions(h)).toEqual([
      ['approve', 'approval-shared'],
      ['approve', 'approval-shared'],
    ])
    expect(pressB.map(reply => reply.content)).toEqual([
      'Failed to send approval: No pending approval for request approval-shared',
    ])

    // B's entry was removed: its button now reaches the handler, which finds
    // nothing and makes no RPC.
    const pressBAgain = await telegramPress(h, BOT_B, chatMessage, approveButton(promptB))
    expect(pressBAgain.map(reply => reply.content)).toEqual([NO_PENDING_REPLY])
    expect(decisions(h)).toHaveLength(2)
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
  // older prompt is live; mcp-host can no longer decide the most recent one.
  async function staleMostRecentEntry(h: Harness): Promise<void> {
    const live = update(PRIVATE_CHAT, 'run the first tool', {
      replyTo: SENDER,
      replyThreadId: REPLY_THREAD_ID,
    })
    const stale = update(PRIVATE_CHAT, 'run the second tool', {
      replyTo: SENDER,
      replyThreadId: OTHER_REPLY_THREAD_ID,
    })
    await triggerTelegram(h, BOT_A, live, 'task-1', 'approval-1')
    await triggerTelegram(h, BOT_A, stale, 'task-2', 'approval-2')
    sendApprovalsThroughRpcClient(h)
  }
  const typeApprove = (h: Harness) => telegramText(h, BOT_A, update(PRIVATE_CHAT, '/approve'))

  it.each([
    ['not pending', 'No pending approval for request approval-2'],
    ['expired', 'Approval request has expired'],
  ])(
    'refused as %s, with the code: the failure reply once, then the next command decides the live request',
    async (_name, error) => {
      const h = harness()
      await staleMostRecentEntry(h)
      approveRouteAnswers.push({ success: false, error, code: 'approval_not_pending' })
      approveRouteAnswers.push({ success: true })

      const first = await typeApprove(h)
      expect(first.map(reply => reply.content)).toEqual([`Failed to send approval: ${error}`])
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
    const h = harness()
    await staleMostRecentEntry(h)
    vi.mocked(h.rpc.sendDenial).mockResolvedValueOnce({
      success: false,
      error: 'No pending approval for request approval-2',
      code: 'approval_not_pending',
    })
    approveRouteAnswers.push({ success: true })

    const denial = await telegramText(h, BOT_A, update(PRIVATE_CHAT, '/deny'))
    expect(denial.map(reply => reply.content)).toEqual([
      'Failed to send denial: No pending approval for request approval-2',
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
      'Failed to send approval: No pending approval for request approval-2',
    ],
    [
      'a thrown fetch',
      new Error('connect ECONNREFUSED'),
      'Failed to send approval: connect ECONNREFUSED',
    ],
  ])('control, %s: the entry stays', async (_name, answer, reply) => {
    const h = harness()
    await staleMostRecentEntry(h)
    approveRouteAnswers.push(answer, answer)

    const first = await typeApprove(h)
    expect(first.map(r => r.content)).toEqual([reply])
    const second = await typeApprove(h)
    expect(second.map(r => r.content)).toEqual([reply])
    // The second command reached mcp-host with the same request: the entry stayed.
    expect(decisions(h)).toEqual([
      ['approve', 'approval-2'],
      ['approve', 'approval-2'],
    ])
    expect(approveRouteAnswers).toEqual([])
  })

  it('late refusal: the entry of request 2 stays, and its button decides', async () => {
    const h = harness()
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
    })
    await press2
    expect(h.replies.slice(repliesBefore).map(reply => reply.content)).toEqual([
      'Approved. Processing...',
      'Failed to send approval: No pending approval for request approval-1',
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
    const h = harness()
    tasks.set('task-1', {
      requestId: 'approval-1',
      userId: String(SENDER.id),
      serverText: SERVER_TEXT,
    })
    const trigger = update(PRIVATE_CHAT, 'run the tool')
    const prompt1 = await triggerTelegramThroughStream(h, BOT_A, trigger, 'task-1')

    let resolveFirstDecision: (result: { success: boolean }) => void = () => undefined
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
