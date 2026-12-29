import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TelegramAdapter } from '../channels/telegram'

/**
 * S10': the callback mapping of the real TelegramAdapter
 * (channels/telegram.ts, handler for `callback_query:data`) carries the forum
 * topic of the prompt message into the Message it builds, so a button press
 * lands in the slot of the topic its prompt was sent in. Only grammy's Bot and
 * the config are replaced.
 */

const grammy = vi.hoisted(() => ({
  instances: [] as Array<{ on: ReturnType<typeof vi.fn> }>,
}))

vi.mock('grammy', () => ({
  // A constructor, so `new Bot()` works; start() calls onStart so the adapter connects.
  Bot: vi.fn().mockImplementation(function () {
    const instance = {
      on: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(function (opts?: {
        onStart?: (info: { username: string; id: number }) => void
      }) {
        opts?.onStart?.({ username: 'bot_a', id: 1001 })
        return Promise.resolve()
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      api: {
        sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
        sendDocument: vi.fn().mockResolvedValue({ message_id: 2 }),
      },
    }
    grammy.instances.push(instance)
    return instance
  }),
  InputFile: vi.fn(function (data: unknown, filename?: string) {
    return { _data: data, filename }
  }),
}))

vi.mock('../config', () => ({
  config: {
    enableResponseAttachments: false,
    attachmentMaxCount: 3,
    attachmentMaxBytes: 52_428_800,
    telegramApiRoot: undefined,
    telegramStartupStabilityMs: 0,
    telegramShutdownGraceMs: 0,
  },
}))

beforeEach(() => {
  grammy.instances.length = 0
})

const FORUM_CHAT_ID = '-1009001'
const SENDER_ID = '123456'
const TOPIC_T = 11
const CHANNEL_OPTIONS = {
  telegramChatType: 'supergroup' as const,
  providerTarget: {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'telegram-a',
  },
}

/**
 * A `callback_query` update for the approve button of a prompt, in the shape
 * grammy hands it to the handler: the button's message is the prompt, with
 * the documented `message_thread_id` and `is_topic_message` fields
 * (`@grammyjs/types` message.d.ts).
 */
function approveButtonPress(promptMessage: {
  message_thread_id?: number
  is_topic_message?: true
}) {
  return {
    from: { id: Number(SENDER_ID), is_bot: false, first_name: 'Fixture', username: 'fixture_user' },
    callbackQuery: {
      id: `callback-${Math.random().toString(36).slice(2)}`,
      data: 'tool:a:abcdefghijklmnop',
      message: {
        message_id: 77,
        date: 1764500000,
        chat: {
          id: Number(FORUM_CHAT_ID),
          type: 'supergroup',
          title: 'Fixture forum',
          is_forum: true,
        },
        ...promptMessage,
      },
    },
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
  }
}

async function pressThroughAdapter(promptMessage: {
  message_thread_id?: number
  is_topic_message?: true
}) {
  const adapter = new TelegramAdapter()
  await adapter.connect({ telegramBotToken: '123456:AAFtest' })
  const bot = grammy.instances[0]
  const call = bot.on.mock.calls.find((c: unknown[]) => c[0] === 'callback_query:data')
  if (!call) throw new Error('callback_query:data handler not registered on bot')
  const handler = call[1] as (ctx: unknown) => Promise<void>
  // The first fetch registers the chat's sender list, type and provider target.
  await adapter.fetchMessages(FORUM_CHAT_ID, new Set([SENDER_ID]), CHANNEL_OPTIONS)
  const ctx = approveButtonPress(promptMessage)
  await handler(ctx)
  const messages = await adapter.fetchMessages(FORUM_CHAT_ID, new Set([SENDER_ID]), CHANNEL_OPTIONS)
  // Liveness witness: the press was mapped to one Message and acknowledged.
  expect(messages).toHaveLength(1)
  expect(messages[0].content).toBe('tool:a:abcdefghijklmnop')
  expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
    text: 'Recording decision...',
    show_alert: false,
  })
  return messages[0]
}

describe("S10': a button press on a prompt in forum topic T carries topic T", () => {
  it('a prompt message in topic T (message_thread_id T, is_topic_message true)', async () => {
    const message = await pressThroughAdapter({
      message_thread_id: TOPIC_T,
      is_topic_message: true,
    })
    expect(message.telegramForumTopicId).toBe(String(TOPIC_T))
  })

  it('a prompt message with a thread id and no is_topic_message is not in a topic', async () => {
    const message = await pressThroughAdapter({ message_thread_id: TOPIC_T })
    expect(message.telegramForumTopicId).toBeUndefined()
  })
})

const TYPED_TEXT = 'please list the open invoices'

/**
 * A `message:text` update from the sender in the forum supergroup, in the
 * shape grammy hands it to the handler: `ctx.message` carries the documented
 * `message_thread_id` and `is_topic_message` fields (`@grammyjs/types`
 * message.d.ts), and the handler also reads `ctx.from` and `ctx.chat`.
 */
function typedTextUpdate(thread: { message_thread_id?: number; is_topic_message?: true }) {
  const from = {
    id: Number(SENDER_ID),
    is_bot: false,
    first_name: 'Fixture',
    username: 'fixture_user',
  }
  const chat = {
    id: Number(FORUM_CHAT_ID),
    type: 'supergroup' as const,
    title: 'Fixture forum',
    is_forum: true as const,
  }
  return {
    from,
    chat,
    message: {
      message_id: 78,
      date: 1764500001,
      chat,
      from,
      text: TYPED_TEXT,
      ...thread,
    },
  }
}

async function typeThroughAdapter(thread: { message_thread_id?: number; is_topic_message?: true }) {
  const adapter = new TelegramAdapter()
  await adapter.connect({ telegramBotToken: '123456:AAFtest' })
  const bot = grammy.instances[0]
  // The adapter takes every message update (text, photos and documents) in one
  // 'message' handler.
  const call = bot.on.mock.calls.find((c: unknown[]) => c[0] === 'message')
  if (!call) throw new Error('message handler not registered on bot')
  const handler = call[1] as (ctx: unknown) => void
  // The first fetch registers the chat's sender list, type and provider target.
  await adapter.fetchMessages(FORUM_CHAT_ID, new Set([SENDER_ID]), CHANNEL_OPTIONS)
  handler(typedTextUpdate(thread))
  const messages = await adapter.fetchMessages(FORUM_CHAT_ID, new Set([SENDER_ID]), CHANNEL_OPTIONS)
  // Liveness witness: the typed update was mapped to exactly one Message with its text.
  expect(messages).toHaveLength(1)
  expect(messages[0].content).toBe(TYPED_TEXT)
  return messages[0]
}

describe('a typed message in a forum supergroup keeps its topic and its raw thread id', () => {
  it('a message in topic T (message_thread_id T, is_topic_message true) is in topic T', async () => {
    const message = await typeThroughAdapter({
      message_thread_id: TOPIC_T,
      is_topic_message: true,
    })
    expect(message.telegramForumTopicId).toBe(String(TOPIC_T))
    expect(message.threadId).toBe(String(TOPIC_T))
  })

  it('a message with a thread id and no is_topic_message keeps the thread id but is not in a topic', async () => {
    const message = await typeThroughAdapter({ message_thread_id: TOPIC_T })
    expect(message.telegramForumTopicId).toBeUndefined()
    expect(message.threadId).toBe(String(TOPIC_T))
  })
})
