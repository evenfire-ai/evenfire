import { describe, expect, it } from 'vitest'
import { classifyTelegramAuthorizationSignal } from '../e2e-playwright/third-party-authn-first-party-mcphost/telegramAuthorizationSignal'

const chat = '424242'
const user = '1001'
const params = { providerUserId: user, providerChannelId: chat, messageId: 7 }

// The allow-list refusal exactly as channel-reader writes it
// (channel-reader/src/channels/telegramOperationalMessage.ts, the
// `telegram_sender_refused` console.log of a JSON.stringify object).
const senderRefused = (chatId: string, senderId: string): string =>
  JSON.stringify({ level: 'info', msg: 'telegram_sender_refused', chatId, senderId })

describe('classifyTelegramAuthorizationSignal', () => {
  it('reports an allow-list refusal of this sender in this chat as an adapter denial', () => {
    const logs = ['[Telegram] Connected as @bot', senderRefused(chat, user)].join('\n')
    expect(classifyTelegramAuthorizationSignal(logs, params)).toBe(`adapter-denied:${chat}:${user}`)
  })

  it('keeps waiting when the refusal names another sender or another chat', () => {
    const logs = [senderRefused(chat, '2002'), senderRefused('999', user)].join('\n')
    expect(classifyTelegramAuthorizationSignal(logs, params)).toBe('pending')
  })

  it('still reports the text refusals that name the chat', () => {
    const logs = `[Telegram] Ignoring message from chat ${chat}: explicit chatType is required`
    expect(classifyTelegramAuthorizationSignal(logs, params)).toBe(`adapter-denied:${chat}:${user}`)
  })

  it('classifies a message that reached the control plane by the denial after its event', () => {
    const event = `[Main]   Provider Event: telegram:${chat}:7`
    const denial = `[Main] Ignoring unauthorized telegram message from ${user} in ${chat}`
    expect(classifyTelegramAuthorizationSignal(`${event}\n${denial}`, params)).toBe(
      `control-plane-denied:telegram:${chat}:7`
    )
    expect(classifyTelegramAuthorizationSignal(event, params)).toBe(
      `control-plane-pending:telegram:${chat}:7`
    )
  })

  it('keeps waiting when the logs say nothing about the message', () => {
    expect(classifyTelegramAuthorizationSignal('[Telegram] Connected as @bot', params)).toBe(
      'pending'
    )
  })
})
