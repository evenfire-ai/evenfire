import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message, TelegramProviderChatType } from '../types'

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
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: bot.channelName,
    },
  })
}

// ── The reader ───────────────────────────────────────────────────────────────

const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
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

type Reply = { bot: string; content: string }
type ReaderInternals = {
  sendReply: (msg: Message, content: string, ...rest: unknown[]) => Promise<void>
}

/**
 * One channel-reader serving the CommunicationChannels of both bots. The RPC
 * client and the adapter are the only replaced boundaries; replies are
 * recorded through a call-through wrapper of sendReply.
 */
function harness() {
  const rpc = rpcClient()
  const adapter: ChannelAdapter = {
    channelType: 'telegram',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent'),
    editMessage: vi.fn(async () => undefined),
  }
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([['telegram', adapter]]),
  })
  const internals = reader as unknown as ReaderInternals
  const replies: Reply[] = []
  const sendReply = internals.sendReply.bind(reader)
  internals.sendReply = async (msg, content, ...rest) => {
    replies.push({
      bot: msg.providerIdentity?.providerTarget?.communicationChannelName ?? '',
      content,
    })
    return sendReply(msg, content, ...rest)
  }
  return { reader, rpc, adapter, replies }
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

/**
 * Deliver a trigger through `bot`; mcp-host answers the synchronous send with
 * a waiting approval that carries `notification`. Returns the prompt text the
 * reader sent.
 */
async function trigger(
  h: Harness,
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  requestId: string,
  notification = 'The agent wants to run a tool.'
): Promise<string> {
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
    },
  })
  const before = h.replies.length
  await h.reader.handleMessages([msg])
  const prompt = h.replies.slice(before).find(reply => reply.bot === bot.channelName)
  if (!prompt) throw new Error('the trigger produced no prompt')
  return prompt.content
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

type TypeBackForm = {
  name: string
  trigger: () => TelegramUpdateMessage
  command: (text: string) => TelegramUpdateMessage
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
    command: text => update(SUPERGROUP, text, { replyTo: botUser(BOT_A) }),
  },
  {
    name: `a reply with thread id ${REPLY_THREAD_ID} and no topic flag`,
    trigger: () => update(SUPERGROUP, 'run the tool', { replyTo: botUser(BOT_A) }),
    command: text =>
      update(SUPERGROUP, text, { replyTo: botUser(BOT_A), replyThreadId: REPLY_THREAD_ID }),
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
  for (const source of SERVER_TEXTS) {
    for (const form of TYPE_BACK_FORMS) {
      it(`server text (${source.name}), each command typed as ${form.name}`, async () => {
        // The prompt a trigger of this form receives; its commands are typed back below.
        const probe = harness()
        const prompt = await trigger(
          probe,
          BOT_A,
          form.trigger(),
          'req-probe',
          source.text(BOT_A.username)
        )
        const taught = taughtCommands(prompt)
        // The extraction is not empty: two commands, approve then deny.
        expect(taught).toHaveLength(2)
        for (const command of taught) expect(command.endsWith(`@${BOT_A.username}`)).toBe(true)

        for (const command of taught) {
          const h = harness()
          // Only bot A has a pending: one mcp-host session cannot hold two waiting requests.
          await trigger(h, BOT_A, form.trigger(), 'req-a', source.text(BOT_A.username))
          const delivery = await type(h, [BOT_A, BOT_B], form.command(command))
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
  const forms: Array<{ name: string; options: UpdateOptions }> = [
    { name: 'a new message', options: {} },
    { name: 'a reply with no thread id', options: { replyTo: botUser(BOT_A) } },
    {
      name: `a reply with thread id ${REPLY_THREAD_ID}`,
      options: { replyTo: botUser(BOT_A), replyThreadId: REPLY_THREAD_ID },
    },
  ]
  for (const form of forms) {
    for (const command of ['/approve', '/deny'] as const) {
      it(`${command} sent as ${form.name}`, async () => {
        const h = harness()
        await trigger(h, BOT_A, update(PRIVATE_CHAT, 'run the tool'), 'req-private')
        await type(h, [BOT_A], update(PRIVATE_CHAT, command, form.options))
        expect(decisions(h)).toEqual([[command === '/approve' ? 'approve' : 'deny', 'req-private']])
      })
    }
  }
})

// ── S9: forum topics ─────────────────────────────────────────────────────────

describe('S9: a typed command decides only in the forum topic of its prompt', () => {
  const approveA = `/approve@${BOT_A.username}`

  it('a command in another topic gets the miss reply; the same pending is decided from its topic', async () => {
    const h = harness()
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
    const h = harness()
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
    const h = harness()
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
    const h = harness()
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
    const h = harness()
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
