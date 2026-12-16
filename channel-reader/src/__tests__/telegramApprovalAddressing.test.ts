import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalTextCommand } from '../approvalTextCommand'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message, TelegramProviderChatType } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** The reply of the receiving bot to a group approval command that names no bot. */
function telegramNotice(username: string): string {
  return `In a group, approval commands must name this bot: send /approve@${username} or /deny@${username}, with no space before the @, or use the buttons on the approval message.`
}
const WORKFLOW_APPROVAL_REQUEST_ID = '0b9d2f1e-4c3a-4b8e-9f00-5a1c2d3e4f50'

const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }

function waitingApproval(requestId: string): MessageResponse {
  return {
    success: true,
    status: 'waiting_approval',
    approval: {
      taskId: `task-${requestId}`,
      requestId,
      userId: 'telegram-user-fixture',
      notification: 'The agent wants to run a tool.',
    },
  }
}

type TelegramBot = { channelName: string; botId: number | null; username: string }

const BOT_A: TelegramBot = { channelName: 'telegram-a', botId: 1001, username: 'bot_a' }
const BOT_B: TelegramBot = { channelName: 'telegram-b', botId: 1002, username: 'bot_b' }

const SUPERGROUP_CHAT = { id: -1009000, type: 'supergroup' as const, title: 'Fixture group' }
const PRIVATE_CHAT = { id: 123456, type: 'private' as const, first_name: 'Fixture' }
const SENDER = { id: 123456, is_bot: false, first_name: 'Fixture', username: 'fixture_user' }

type TelegramUser = { id: number; is_bot: boolean; first_name: string; username?: string }
type TelegramChat = { id: number; type: 'private' | 'group' | 'supergroup' }
type TelegramEntity = { type: 'bot_command' | 'mention'; offset: number; length: number }

/**
 * A Telegram Bot API `Message` as grammy hands it to the message:text handler.
 * Built from the documented Bot API shape (Message, MessageEntity types
 * `bot_command` and `mention`), not from a captured update: a command word,
 * with its `@username` suffix when present, is one `bot_command` entity, and a
 * standalone `@username` is a `mention` entity.
 */
type TelegramUpdateMessage = {
  message_id: number
  from: TelegramUser
  chat: TelegramChat
  date: number
  text: string
  entities?: TelegramEntity[]
  /** The forum topic, or the thread of a reply. */
  message_thread_id?: number | string
  /** True only for a message sent to a forum topic. */
  is_topic_message?: true
  reply_to_message?: {
    message_id: number
    from: TelegramUser
    chat: TelegramChat
    date: number
    text: string
  }
}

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

const BOT_A_USER: TelegramUser = { id: 1001, is_bot: true, first_name: 'Bot A', username: 'bot_a' }
const BOT_B_USER: TelegramUser = { id: 1002, is_bot: true, first_name: 'Bot B', username: 'bot_b' }
const PERSON_USER: TelegramUser = { id: 777001, is_bot: false, first_name: 'Someone' }
/** A bot outside the platform that shares the group. */
const THIRD_PARTY_BOT_USER: TelegramUser = {
  id: 999,
  is_bot: true,
  first_name: 'Outside bot',
  username: 'outside_bot',
}

function update(
  messageId: number,
  text: string,
  options: { chat?: TelegramChat; replyTo?: TelegramUser } = {}
): TelegramUpdateMessage {
  const chat = options.chat ?? SUPERGROUP_CHAT
  const message: TelegramUpdateMessage = {
    message_id: messageId,
    from: SENDER,
    chat,
    date: 1764500000,
    text,
  }
  const entities = documentedEntities(text)
  if (entities.length > 0) message.entities = entities
  if (options.replyTo) {
    message.reply_to_message = {
      message_id: messageId - 1,
      from: options.replyTo,
      chat,
      date: 1764499990,
      text: 'The agent wants to run a tool. Reply /approve or /deny to this message.',
    }
  }
  return message
}

/**
 * The producer call the Telegram adapter makes for a text message, with the
 * field mapping of channels/telegram.ts (handler for `message:text`), thread
 * id and topic flag included.
 */
function buildThrough(
  bot: TelegramBot,
  message: TelegramUpdateMessage,
  replyOnlyWhenMentioned: boolean
): Message | null {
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
    expectedChatType: message.chat.type as TelegramProviderChatType,
    requireMention: replyOnlyWhenMentioned,
    botId: bot.botId,
    botUsernameLower: bot.username,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: bot.channelName,
    },
  })
}

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => ({
      approvalRequestId: WORKFLOW_APPROVAL_REQUEST_ID,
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
  workflowApprovalCoordinator: {
    handleDecisionCommand: (msg: Message, ...rest: unknown[]) => Promise<void>
  }
}

/**
 * One channel-reader serving the CommunicationChannels of both bots. Replies
 * are recorded per receiving channel through a call-through wrapper of
 * sendReply; the adapter's sendMessage is the only replaced boundary.
 */
async function harness() {
  const rpc = rpcClient()
  const telegramAdapter = (): ChannelAdapter => ({
    channelType: 'telegram',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent'),
    editMessage: vi.fn(async () => undefined),
  })
  // Two distinct bots: each channel holds its own token and gets its own adapter.
  const channels = [BOT_A, BOT_B].map(bot => adapterTestChannel('telegram', bot.channelName))
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map(
      channels.map(channel => [channelAdapterKey('telegram', channel), telegramAdapter()])
    ),
    channels,
  })
  // Bind each channel to its injected adapter, as the production adapter pass does.
  await reader.initializeAdapters(channelCredentials(channels))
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
  const handleDecisionCommand = vi.spyOn(
    internals.workflowApprovalCoordinator,
    'handleDecisionCommand'
  )
  return { reader, rpc, replies, handleDecisionCommand }
}

type Harness = Awaited<ReturnType<typeof harness>>

let nextMessageId = 100

function botUser(bot: TelegramBot): TelegramUser {
  if (bot.botId === null) throw new Error(`${bot.channelName} has no bot id to reply to`)
  return {
    id: bot.botId,
    is_bot: true,
    first_name: 'Fixture bot',
    ...(bot.username ? { username: bot.username } : {}),
  }
}

/**
 * Raise a pending tool approval on `bot` through a message that addresses it:
 * in a group, a reply to one of the bot's messages, which passes the mention
 * filter whether or not the bot has a username.
 */
async function prime(
  h: Harness,
  bot: TelegramBot,
  requestId: string,
  options: { chat?: TelegramChat; replyOnlyWhenMentioned?: boolean } = {}
): Promise<void> {
  nextMessageId += 2
  const isPrivate = options.chat?.type === 'private'
  const msg = buildThrough(
    bot,
    update(nextMessageId, 'run the tool', {
      chat: options.chat,
      ...(isPrivate ? {} : { replyTo: botUser(bot) }),
    }),
    options.replyOnlyWhenMentioned ?? false
  )
  expect(msg).not.toBeNull()
  vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce(waitingApproval(requestId))
  await h.reader.handleMessages([msg!])
}

/**
 * Raise one pending tool approval through each bot from one chat message
 * that mentions both, so it passes each bot's mention filter. mcp-host's
 * delivery key names the receiving channel
 * (mcp-host/src/queue/messageQueue.ts:223-233), so each bot's delivery is
 * admitted as its own task, which waits on its own request: one task and one
 * request per bot.
 */
async function primeBothBots(
  h: Harness,
  requestIds: { a: string; b: string },
  options: { replyOnlyWhenMentioned?: boolean } = {}
): Promise<void> {
  nextMessageId += 2
  const message = update(nextMessageId, '@bot_a @bot_b run the tool')
  const copies = [BOT_A, BOT_B].map(bot =>
    buildThrough(bot, message, options.replyOnlyWhenMentioned ?? false)
  )
  expect(copies.every(copy => copy !== null)).toBe(true)
  vi.mocked(h.rpc.sendMessage)
    .mockResolvedValueOnce(waitingApproval(requestIds.a))
    .mockResolvedValueOnce(waitingApproval(requestIds.b))
  await h.reader.handleMessages(copies as Message[])
  expect(h.replies.slice(-2)).toEqual([
    { bot: 'telegram-a', content: 'The agent wants to run a tool.' },
    { bot: 'telegram-b', content: 'The agent wants to run a tool.' },
  ])
}

const USERNAME_BY_CHANNEL: Record<string, string> = {
  [BOT_A.channelName]: BOT_A.username,
  [BOT_B.channelName]: BOT_B.username,
}

/** The receiving channels of the replies that are the receiving bot's notice. */
function notices(replies: Reply[]): string[] {
  return replies
    .filter(reply => {
      const username = USERNAME_BY_CHANNEL[reply.bot]
      if (username === undefined) throw new Error(`no username for channel ${reply.bot}`)
      return reply.content === telegramNotice(username)
    })
    .map(reply => reply.bot)
}

function approvals(h: Harness): unknown[][] {
  return vi.mocked(h.rpc.sendApproval).mock.calls.map(call => [call[1], call[2]])
}

const RM_VALUES = [false, true] as const

describe('Telegram group approval commands must address the receiving bot', () => {
  it('one bare command through two bots decides nothing', async () => {
    const h = await harness()
    await primeBothBots(h, { a: 'approval-a', b: 'approval-b' })
    expect(h.rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)

    const command = update(80, '/approve always')
    const copyA = buildThrough(BOT_A, command, false)
    const copyB = buildThrough(BOT_B, command, false)
    // Witness: both builders returned a Message for the same update.
    expect(copyA?.mentionedTargetBot).toBe(false)
    expect(copyB?.mentionedTargetBot).toBe(false)
    expect(copyA?.messageId).toBe(copyB?.messageId)

    await h.reader.handleMessages([copyA!, copyB!])

    expect(h.rpc.authorizeProviderMessage).toHaveBeenCalledTimes(4)
    expect(notices(h.replies)).toEqual(['telegram-a', 'telegram-b'])
    // Each bot's notice names that bot, verbatim.
    expect(h.replies.slice(-2)).toEqual([
      { bot: 'telegram-a', content: telegramNotice('bot_a') },
      { bot: 'telegram-b', content: telegramNotice('bot_b') },
    ])
    expect(h.rpc.sendApproval).not.toHaveBeenCalled()
    expect(h.rpc.sendDenial).not.toHaveBeenCalled()
  })

  it("a command with this bot's suffix decides this bot only", async () => {
    let casesRun = 0
    for (const replyOnlyWhenMentioned of RM_VALUES) {
      const h = await harness()
      await primeBothBots(h, { a: 'approval-a', b: 'approval-b' }, { replyOnlyWhenMentioned })

      const command = update(81, '/Approve@Bot_A always')
      expect(command.entities).toEqual([{ type: 'bot_command', offset: 0, length: 14 }])
      const copyA = buildThrough(BOT_A, command, replyOnlyWhenMentioned)
      const copyB = buildThrough(BOT_B, command, replyOnlyWhenMentioned)
      expect(copyA?.mentionedTargetBot, `rM ${replyOnlyWhenMentioned}`).toBe(true)
      expect(copyB, `rM ${replyOnlyWhenMentioned}`).toBeNull()

      await h.reader.handleMessages([copyA!])

      expect(approvals(h)).toEqual([['approval-a', true]])
      expect(h.replies.at(-1)).toEqual({
        bot: 'telegram-a',
        content: 'Approved (always for this tool). Processing...',
      })
      expect(notices(h.replies)).toEqual([])
      casesRun += 1
    }
    expect(casesRun).toBe(RM_VALUES.length)
  })

  it('a command sent as a reply addresses nobody', async () => {
    const replyTargets: Array<[string, TelegramUser]> = [
      ['bot A', BOT_A_USER],
      ['bot B', BOT_B_USER],
      ['a bot outside the platform', THIRD_PARTY_BOT_USER],
      ['a person', PERSON_USER],
    ]
    let casesRun = 0
    for (const replyOnlyWhenMentioned of RM_VALUES) {
      for (const [targetName, replyTo] of replyTargets) {
        const label = `rM ${replyOnlyWhenMentioned}, reply to ${targetName}`
        const h = await harness()
        await primeBothBots(h, { a: 'approval-a', b: 'approval-b' }, { replyOnlyWhenMentioned })

        const command = update(82, '/approve', { replyTo })
        const copyA = buildThrough(BOT_A, command, replyOnlyWhenMentioned)
        const copyB = buildThrough(BOT_B, command, replyOnlyWhenMentioned)
        expect(copyA, label).not.toBeNull()
        expect(copyB, label).not.toBeNull()
        expect(copyA?.mentionedTargetBot, label).toBe(false)
        expect(copyB?.mentionedTargetBot, label).toBe(false)

        await h.reader.handleMessages([copyA!, copyB!])

        expect(h.rpc.authorizeProviderMessage, label).toHaveBeenCalledTimes(4)
        expect(notices(h.replies), label).toEqual(['telegram-a', 'telegram-b'])
        expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()

        // Control: `/approve@bot_a` sent as a reply to bot B's message decides
        // on A only, so A's pending approval was still live after the notices.
        const addressed = update(83, '/approve@bot_a', { replyTo: BOT_B_USER })
        const addressedA = buildThrough(BOT_A, addressed, replyOnlyWhenMentioned)
        const addressedB = buildThrough(BOT_B, addressed, replyOnlyWhenMentioned)
        expect(addressedA?.mentionedTargetBot, label).toBe(true)
        expect(addressedB, label).toBeNull()
        await h.reader.handleMessages([addressedA!])
        expect(approvals(h), label).toEqual([['approval-a', false]])
        casesRun += 1
      }
    }
    expect(casesRun).toBe(RM_VALUES.length * 4)
  })

  it('replyOnlyWhenMentioned does not drop a bare command', async () => {
    const h = await harness()
    await prime(h, BOT_A, 'approval-a', { replyOnlyWhenMentioned: true })

    const copyA = buildThrough(BOT_A, update(83, '/deny'), true)
    // Witness: the builder returned a Message instead of filtering it out.
    expect(copyA).not.toBeNull()
    expect(copyA?.mentionedTargetBot).toBe(false)

    await h.reader.handleMessages([copyA!])

    expect(h.rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(notices(h.replies)).toEqual(['telegram-a'])
    expect(h.rpc.sendDenial).not.toHaveBeenCalled()
  })

  it('workflow decisions follow the same rule', async () => {
    let casesRun = 0
    for (const replyOnlyWhenMentioned of RM_VALUES) {
      const h = await harness()

      const addressed = update(84, '/approve@bot_b wf-recipe')
      const addressedA = buildThrough(BOT_A, addressed, replyOnlyWhenMentioned)
      const addressedB = buildThrough(BOT_B, addressed, replyOnlyWhenMentioned)
      expect(addressedA, `rM ${replyOnlyWhenMentioned}`).toBeNull()
      expect(addressedB?.mentionedTargetBot, `rM ${replyOnlyWhenMentioned}`).toBe(true)

      await h.reader.handleMessages([addressedB!])

      expect(h.rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
      expect(h.handleDecisionCommand).toHaveBeenCalledTimes(1)
      expect(
        h.handleDecisionCommand.mock.calls[0]?.[0].providerIdentity?.providerTarget
          ?.communicationChannelName
      ).toBe('telegram-b')
      expect(h.rpc.sendWorkflowApprovalDecision).toHaveBeenCalledTimes(1)
      expect(h.replies).toEqual([
        { bot: 'telegram-b', content: 'Approved. Workflow approval recorded.' },
      ])

      const bare = update(85, '/approve wf-recipe')
      const bareA = buildThrough(BOT_A, bare, replyOnlyWhenMentioned)
      const bareB = buildThrough(BOT_B, bare, replyOnlyWhenMentioned)
      expect(bareA?.mentionedTargetBot).toBe(false)
      expect(bareB?.mentionedTargetBot).toBe(false)

      await h.reader.handleMessages([bareA!, bareB!])

      expect(h.rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
      expect(h.handleDecisionCommand).toHaveBeenCalledTimes(1)
      expect(h.rpc.sendWorkflowApprovalDecision).toHaveBeenCalledTimes(1)
      expect(notices(h.replies)).toEqual(['telegram-a', 'telegram-b'])
      casesRun += 1
    }
    expect(casesRun).toBe(RM_VALUES.length)
  })

  it('private chats need no addressing', async () => {
    const h = await harness()

    await prime(h, BOT_A, 'approval-1', { chat: PRIVATE_CHAT })
    const bare = buildThrough(BOT_A, update(86, '/approve', { chat: PRIVATE_CHAT }), true)
    expect(bare).not.toBeNull()
    expect(bare?.mentionedTargetBot).toBeUndefined()
    await h.reader.handleMessages([bare!])
    expect(approvals(h)).toEqual([['approval-1', false]])

    await prime(h, BOT_A, 'approval-2', { chat: PRIVATE_CHAT })
    const suffixed = buildThrough(BOT_A, update(87, '/approve@bot_a', { chat: PRIVATE_CHAT }), true)
    expect(suffixed).not.toBeNull()
    await h.reader.handleMessages([suffixed!])

    expect(h.rpc.sendApproval).toHaveBeenCalledTimes(2)
    expect(approvals(h)).toEqual([
      ['approval-1', false],
      ['approval-2', false],
    ])
    expect(notices(h.replies)).toEqual([])
  })

  it('a private-chat command addressed to another bot is chat', async () => {
    let casesRun = 0
    for (const replyOnlyWhenMentioned of RM_VALUES) {
      for (const text of ['/approve@bot_b', '/approve@bot_b always', '/deny@bot_b']) {
        const label = `rM ${replyOnlyWhenMentioned} ${text}`
        const h = await harness()
        await prime(h, BOT_A, 'approval-1', { chat: PRIVATE_CHAT, replyOnlyWhenMentioned })
        const sendsBefore = vi.mocked(h.rpc.sendMessage).mock.calls.length
        const repliesBefore = h.replies.length

        // Ids below 100 never collide with prime's ids, which start at 102.
        const msg = buildThrough(
          BOT_A,
          update(91, text, { chat: PRIVATE_CHAT }),
          replyOnlyWhenMentioned
        )
        // Witness: a private chat is not filtered, and the message names this bot.
        expect(msg, label).not.toBeNull()
        expect(msg?.mentionedTargetBot, label).toBeUndefined()
        expect(msg?.providerIdentity?.providerTarget?.providerBotUsername, label).toBe('bot_a')

        await h.reader.handleMessages([msg!])

        expect(h.rpc.authorizeProviderMessage, label).toHaveBeenCalledTimes(2)
        expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()
        expect(h.rpc.sendDenial, label).not.toHaveBeenCalled()
        const sends = vi.mocked(h.rpc.sendMessage).mock.calls
        expect(sends, label).toHaveLength(sendsBefore + 1)
        expect(sends.at(-1)?.[0].content, label).toBe(text)
        expect(h.replies.slice(repliesBefore), label).toEqual([
          { bot: 'telegram-a', content: 'ok' },
        ])

        // Control: the pending approval is still live for a command naming this bot.
        const control = buildThrough(
          BOT_A,
          update(92, '/approve@bot_a', { chat: PRIVATE_CHAT }),
          replyOnlyWhenMentioned
        )
        await h.reader.handleMessages([control!])
        expect(approvals(h), label).toEqual([['approval-1', false]])
        casesRun += 1
      }
    }
    expect(casesRun).toBe(6)
  })

  it('a group command is classified without the bot identity', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const botIdWarnings = () =>
      warn.mock.calls.filter(call => String(call[0]).includes('bot id not available yet'))
    const usernameErrors = () =>
      error.mock.calls.filter(call => String(call[0]).includes('username is not known'))
    // The adapter's state before onStart and after resetConnectionState: no bot
    // id and an empty own username.
    const botWithoutIdentity: TelegramBot = { ...BOT_A, botId: null, username: '' }
    let casesRun = 0
    for (const replyOnlyWhenMentioned of RM_VALUES) {
      const rm = `rM ${replyOnlyWhenMentioned}`

      // A pending approval on this channel, raised by a message that passes
      // the adapter with the mention filter off.
      const h = await harness()
      nextMessageId += 2
      const primeMsg = buildThrough(
        botWithoutIdentity,
        update(nextMessageId, 'run the tool'),
        false
      )
      expect(primeMsg, rm).not.toBeNull()
      vi.mocked(h.rpc.sendMessage).mockResolvedValueOnce(waitingApproval('approval-pending'))
      await h.reader.handleMessages([primeMsg!])
      const repliesAfterPrime = h.replies.length
      const forwardsAfterPrime = vi.mocked(h.rpc.sendMessage).mock.calls.length

      for (const [messageId, text] of [
        [93, '/approve'],
        [94, '/deny wf-recipe'],
      ] as const) {
        const label = `${rm} ${text}`
        warn.mockClear()
        error.mockClear()
        const copy = buildThrough(
          botWithoutIdentity,
          update(messageId, text),
          replyOnlyWhenMentioned
        )
        expect(copy, label).not.toBeNull()
        expect(copy?.mentionedTargetBot, label).toBe(false)
        expect(botIdWarnings(), label).toHaveLength(0)

        await h.reader.handleMessages([copy!])

        // Witness: the gate ran on the copy and refused to send a notice.
        expect(usernameErrors(), label).toHaveLength(1)
        expect(h.replies.slice(repliesAfterPrime), label).toEqual([])
        expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()
        expect(h.rpc.sendDenial, label).not.toHaveBeenCalled()
        expect(h.handleDecisionCommand, label).not.toHaveBeenCalled()
        casesRun += 1
      }

      for (const text of ['/approve@bot_a', '/approve@bot_b']) {
        const label = `${rm} ${text}`
        warn.mockClear()
        expect(
          buildThrough(botWithoutIdentity, update(95, text), replyOnlyWhenMentioned),
          label
        ).toBeNull()
        expect(botIdWarnings(), label).toHaveLength(0)
        casesRun += 1
      }

      // A leading mention of the real username is not a command for a bot
      // whose username is not known.
      warn.mockClear()
      const leading = buildThrough(
        botWithoutIdentity,
        update(96, '@bot_a /approve'),
        replyOnlyWhenMentioned
      )
      if (replyOnlyWhenMentioned) {
        expect(leading, rm).toBeNull()
        expect(botIdWarnings(), rm).toHaveLength(1)
      } else {
        expect(leading, rm).not.toBeNull()
        expect(leading?.mentionedTargetBot, rm).toBeUndefined()
        await h.reader.handleMessages([leading!])
        const forwards = vi.mocked(h.rpc.sendMessage).mock.calls
        expect(forwards, rm).toHaveLength(forwardsAfterPrime + 1)
        expect(forwards.at(-1)?.[0].content, rm).toBe('@bot_a /approve')
        expect(h.rpc.sendApproval, rm).not.toHaveBeenCalled()
      }
      casesRun += 1
    }
    expect(casesRun).toBe(RM_VALUES.length * 5)

    // The kept branch: an ordinary message with the mention filter on is still
    // dropped while the bot id is not known, with exactly one warning.
    warn.mockClear()
    expect(buildThrough(botWithoutIdentity, update(97, 'hello'), true)).toBeNull()
    expect(botIdWarnings()).toHaveLength(1)
  })

  it('addressee table', async () => {
    // Loaded here, so that the other cases of this file still run when the
    // module is absent.
    const { parseApprovalTextCommand } = await import('../approvalTextCommand')

    // 'silent': the copy reaches the gate, which logs an error and sends no
    // reply, because the notice needs the bot's own username.
    type Outcome = 'decides' | 'notice' | 'silent' | 'dropped' | 'chat' | 'unauthorized'
    type Row = {
      row: string
      text: string
      replyTo?: TelegramUser
      receiver: TelegramBot
      authorized?: boolean
      classifier: Partial<ApprovalTextCommand> | null
      mentionedTargetBot?: boolean
      outcome: { rmFalse: Outcome; rmTrue: Outcome }
    }
    const botAWithoutUsername: TelegramBot = { ...BOT_A, username: '' }
    const rows: Row[] = [
      {
        row: 'R4 leading mention of this bot',
        text: '@bot_a /approve',
        receiver: BOT_A,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: true },
        mentionedTargetBot: true,
        outcome: { rmFalse: 'decides', rmTrue: 'decides' },
      },
      {
        row: 'R7 bare command replying to a person',
        text: '/approve',
        replyTo: PERSON_USER,
        receiver: BOT_A,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'notice', rmTrue: 'notice' },
      },
      {
        row: 'R9 suffix names another bot, reply to this bot',
        text: '/approve@bot_b',
        replyTo: BOT_A_USER,
        receiver: BOT_A,
        classifier: { kind: 'tool', addressedUsername: 'bot_b', leadingOwnMention: false },
        outcome: { rmFalse: 'dropped', rmTrue: 'dropped' },
      },
      {
        row: 'R11 own username empty, suffix form',
        text: '/approve@bot_a',
        receiver: botAWithoutUsername,
        classifier: { kind: 'tool', addressedUsername: 'bot_a', leadingOwnMention: false },
        outcome: { rmFalse: 'dropped', rmTrue: 'dropped' },
      },
      {
        row: 'R11 own username empty, reply to this bot',
        text: '/approve',
        replyTo: BOT_A_USER,
        receiver: botAWithoutUsername,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'silent', rmTrue: 'silent' },
      },
      {
        row: 'R11 own username empty, bare command',
        text: '/approve',
        receiver: botAWithoutUsername,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'silent', rmTrue: 'silent' },
      },
      {
        row: 'bare command replying to this bot',
        text: '/approve',
        replyTo: BOT_A_USER,
        receiver: BOT_A,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'notice', rmTrue: 'notice' },
      },
      {
        row: 'bare command replying to a bot outside the platform',
        text: '/approve',
        replyTo: THIRD_PARTY_BOT_USER,
        receiver: BOT_A,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'notice', rmTrue: 'notice' },
      },
      {
        row: 'bare workflow decision replying to this bot',
        text: '/approve wf-recipe',
        replyTo: BOT_A_USER,
        receiver: BOT_A,
        classifier: { kind: 'workflow', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'notice', rmTrue: 'notice' },
      },
      {
        row: 'R12 leading mention of another username',
        text: '@someone /approve',
        receiver: BOT_A,
        classifier: null,
        outcome: { rmFalse: 'chat', rmTrue: 'dropped' },
      },
      {
        row: 'R23 unauthorized sender, bare command',
        text: '/approve',
        receiver: BOT_A,
        authorized: false,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'unauthorized', rmTrue: 'unauthorized' },
      },
      {
        row: 'R50 bare workflow decision',
        text: '/approve wf-recipe',
        receiver: BOT_A,
        classifier: { kind: 'workflow', addressedUsername: null, leadingOwnMention: false },
        mentionedTargetBot: false,
        outcome: { rmFalse: 'notice', rmTrue: 'notice' },
      },
      {
        row: "R57 leading mention of this bot, reply to the other bot's card",
        text: '@bot_a /approve',
        replyTo: BOT_B_USER,
        receiver: BOT_A,
        classifier: { kind: 'tool', addressedUsername: null, leadingOwnMention: true },
        mentionedTargetBot: true,
        outcome: { rmFalse: 'decides', rmTrue: 'decides' },
      },
      {
        row: "R57 seen by the other bot (as R12): a reply to that bot's card",
        text: '@bot_a /approve',
        replyTo: BOT_B_USER,
        receiver: BOT_B,
        classifier: null,
        outcome: { rmFalse: 'chat', rmTrue: 'chat' },
      },
    ]

    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let casesRun = 0
    for (const row of rows) {
      const classified = parseApprovalTextCommand(row.text, row.receiver.username || null)
      if (row.classifier === null) {
        expect(classified, row.row).toBeNull()
      } else {
        expect(classified, row.row).toMatchObject(row.classifier)
      }

      for (const replyOnlyWhenMentioned of RM_VALUES) {
        const label = `${row.row}, rM ${replyOnlyWhenMentioned}`
        const outcome = replyOnlyWhenMentioned ? row.outcome.rmTrue : row.outcome.rmFalse
        const h = await harness()
        await prime(h, row.receiver, 'approval-pending', { replyOnlyWhenMentioned })
        const authorizeCallsAfterPrime = vi.mocked(h.rpc.authorizeProviderMessage!).mock.calls
          .length
        const sendMessageCallsAfterPrime = vi.mocked(h.rpc.sendMessage).mock.calls.length
        const repliesAfterPrime = h.replies.length
        error.mockClear()
        const command = update(90, row.text, { replyTo: row.replyTo })
        const msg = buildThrough(row.receiver, command, replyOnlyWhenMentioned)

        if (outcome === 'dropped') {
          expect(msg, label).toBeNull()
          // Witness: the prime through the same builder and bot returned a
          // Message and reached the handler.
          expect(authorizeCallsAfterPrime, label).toBe(1)
          casesRun += 1
          continue
        }

        expect(msg, label).not.toBeNull()
        expect(msg?.mentionedTargetBot, label).toBe(row.mentionedTargetBot)
        if (row.authorized === false) {
          vi.mocked(h.rpc.authorizeProviderMessage!).mockResolvedValueOnce({ authorized: false })
        }
        await h.reader.handleMessages([msg!])
        expect(h.rpc.authorizeProviderMessage, label).toHaveBeenCalledTimes(
          authorizeCallsAfterPrime + 1
        )
        const newReplies = h.replies.slice(repliesAfterPrime)

        if (outcome === 'decides') {
          expect(approvals(h), label).toEqual([['approval-pending', false]])
          expect(newReplies, label).toEqual([
            { bot: row.receiver.channelName, content: 'Approved. Processing...' },
          ])
        } else if (outcome === 'notice') {
          expect(newReplies, label).toEqual([
            { bot: row.receiver.channelName, content: telegramNotice(row.receiver.username) },
          ])
          expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()
          expect(h.handleDecisionCommand, label).not.toHaveBeenCalled()
        } else if (outcome === 'silent') {
          // Witness: the gate ran on the copy and logged that it sent no notice.
          expect(
            error.mock.calls.filter(call => String(call[0]).includes('username is not known')),
            label
          ).toHaveLength(1)
          expect(newReplies, label).toEqual([])
          expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()
          expect(h.handleDecisionCommand, label).not.toHaveBeenCalled()
        } else if (outcome === 'chat') {
          expect(vi.mocked(h.rpc.sendMessage).mock.calls.length, label).toBe(
            sendMessageCallsAfterPrime + 1
          )
          expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()
          expect(notices(newReplies), label).toEqual([])
        } else {
          // Witness: the copy reached authorization (counted above), which
          // refused it before any command handling.
          expect(newReplies, label).toEqual([])
          expect(h.rpc.sendApproval, label).not.toHaveBeenCalled()
          expect(vi.mocked(h.rpc.sendMessage).mock.calls.length, label).toBe(
            sendMessageCallsAfterPrime
          )
        }
        casesRun += 1
      }
    }
    expect(casesRun).toBe(rows.length * RM_VALUES.length)
  })
})
