import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'

afterEach(() => {
  vi.restoreAllMocks()
})

const GROUP_CHAT_ID = '-1009876543'
const REFUSED_SENDER_ID = '999'

describe('Telegram sender refusal log', () => {
  it('logs ids only when a registered group refuses a sender outside allowedSenders', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const message = buildTelegramOperationalMessage({
      text: 'hello',
      chatId: GROUP_CHAT_ID,
      chatType: 'group',
      senderId: REFUSED_SENDER_ID,
      senderIsBot: false,
      hasSenderChat: false,
      messageId: 7,
      date: 1764500000,
      isTopicMessage: false,
      rawMessage: {
        message_id: 7,
        chat: { id: Number(GROUP_CHAT_ID), type: 'group' },
        from: { id: Number(REFUSED_SENDER_ID), is_bot: false, username: 'refused_fixture' },
        text: 'hello',
      },
      allowedSenders: new Set(['111', '222']),
      expectedChatType: 'group',
      requireMention: false,
      botId: 4040,
      botUsernameLower: 'refusal_bot',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'telegram-refusal',
      },
    })

    expect(message).toBeNull()

    // The allow-list, the sender's @username and the message text are personal data:
    // no captured line names them.
    const captured = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map(arg => String(arg))
    const forbidden = ['111', '222', 'refused_fixture', 'hello']
    expect.soft(captured.some(line => forbidden.some(token => line.includes(token)))).toBe(false)

    // Liveness witness: the refusal branch ran and logged exactly one ids-only line.
    expect.soft(logSpy).toHaveBeenCalledTimes(1)
    expect.soft(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
      level: 'info',
      msg: 'telegram_sender_refused',
      chatId: GROUP_CHAT_ID,
      senderId: REFUSED_SENDER_ID,
    })
  })
})
