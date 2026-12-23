import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  type BindableMedium,
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message, ProviderTargetIdentity } from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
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
    resolveWorkflowApproval: vi.fn(async () => null),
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

function target(name: string): ProviderTargetIdentity {
  return {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: name,
  }
}

/** A stub adapter; these tests read the RPC calls and the logs, not the replies. */
function stubAdapter(channelType: ChannelAdapter['channelType']): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: channelType === 'slack' ? noSlackNames : undefined,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent-1'),
    editMessage: vi.fn(async () => undefined),
  }
}

/**
 * A reader serving one CommunicationChannel of `medium` per entry of
 * `adaptersByChannelName`, each bound to its own injected adapter by
 * initializeAdapters, as the production adapter pass binds them.
 */
async function readerBoundTo(
  rpc: NonNullable<ChannelReaderOptions['rpcClient']>,
  medium: BindableMedium,
  adaptersByChannelName: Record<string, ChannelAdapter>
): Promise<ChannelReader> {
  const channels = Object.keys(adaptersByChannelName).map(name => adapterTestChannel(medium, name))
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map(
      channels.map(channel => [
        channelAdapterKey(medium, channel),
        adaptersByChannelName[channel.name]!,
      ])
    ),
    channels,
  })
  await reader.initializeAdapters(channelCredentials(channels))
  return reader
}

const SLACK_EVENT_ID = 'slack:T0FIXTURE:C0FIXTURE:client-msg-fixture-1'
/** The notice main.ts sends for an approval command that does not mention the bot. */
const SLACK_MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'

function slackHandoff(channelName: string): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content: 'hello team',
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: SLACK_EVENT_ID,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: null,
    providerTarget: target(channelName),
    mentionedTargetBot: false,
  }
}

function telegramGroupMessage(channelName: string, botId: string): Message {
  return {
    channelType: 'telegram',
    channelId: '-1009000',
    sender: '123456',
    content: 'hello group',
    timestamp: new Date('2026-11-30T10:00:00.000Z'),
    messageId: '77',
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerWorkspaceId: null,
      providerChannelId: '-1009000',
      providerChannelType: 'supergroup',
      providerEventId: 'telegram:-1009000:77',
      providerTarget: { ...target(channelName), providerBotId: botId },
    },
  }
}

function providerEventLines(log: { mock: { calls: unknown[][] } }): string[] {
  return log.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('Provider Event:'))
}

function duplicateWarnings(warn: { mock: { calls: unknown[][] } }): string[] {
  return warn.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('Duplicate provider message ignored'))
}

const EMAIL_SENDER = 'sender-email-a@example.com'
const EMAIL_MESSAGE_ID = 'fixture-message-77@example.com'

function emailMessage(): Message {
  return {
    channelType: 'email',
    channelId: 'INBOX',
    sender: EMAIL_SENDER,
    content: 'hello host',
    timestamp: new Date('2026-11-30T10:00:00.000Z'),
    messageId: EMAIL_MESSAGE_ID,
  }
}

/** Every logged line, across all spied console methods, that names the email sender or Message-ID. */
function emailIdentityLines(...spies: { mock: { calls: unknown[][] } }[]): string[] {
  return spies
    .flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' ')))
    .filter(line => line.includes(EMAIL_SENDER) || line.includes(EMAIL_MESSAGE_ID))
}

describe('ChannelReader provider event dedupe across CommunicationChannels', () => {
  it('same event id from two targets is processed twice, from one target once (Slack)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = await readerBoundTo(rpc, 'slack', {
      'slack-a': stubAdapter('slack'),
      'slack-b': stubAdapter('slack'),
    })
    awaitQueuedHandoffs(reader)

    await expect(reader.handleSlackHandoff(slackHandoff('slack-a'))).resolves.toEqual({ ok: true })
    await expect(reader.handleSlackHandoff(slackHandoff('slack-b'))).resolves.toEqual({ ok: true })

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(
      vi.mocked(rpc.authorizeProviderMessage!).mock.calls.map(call => call[0].providerTarget)
    ).toEqual([target('slack-a'), target('slack-b')])
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateWarnings(warn)).toEqual([])

    await expect(reader.handleSlackHandoff(slackHandoff('slack-a'))).resolves.toEqual({ ok: true })

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    // The repeat is refused by slack-a's accept mark, before the queue.
    expect(duplicateWarnings(warn)).toEqual([
      `[Main] Duplicate provider message ignored: accepted:channels/slack-a:${SLACK_EVENT_ID}`,
    ])
    // Liveness witness: the two accepted hand-offs entered handleMessages; the
    // refused repeat did not.
    expect(providerEventLines(log)).toHaveLength(2)
  })

  it('same event id from two targets is processed twice, from one target once (Telegram group)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = await readerBoundTo(rpc, 'telegram', {
      'telegram-a': stubAdapter('telegram'),
      'telegram-b': stubAdapter('telegram'),
    })
    awaitQueuedHandoffs(reader)

    await reader.handleMessages([
      telegramGroupMessage('telegram-a', '1001'),
      telegramGroupMessage('telegram-b', '1002'),
    ])

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateWarnings(warn)).toEqual([])

    await reader.handleMessages([telegramGroupMessage('telegram-b', '1002')])

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateWarnings(warn)).toEqual([
      '[Main] Duplicate provider message ignored: provider:channels/telegram-b:telegram:-1009000:77',
    ])
    expect(providerEventLines(log)).toHaveLength(3)
  })

  it('answers a bare approval command in a shared Slack channel once: a redelivery gets no second notice', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const sent: string[] = []
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      lookUpNames: noSlackNames,
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId: string, content: string) => {
        sent.push(content)
        return `sent-${sent.length}`
      }),
      editMessage: vi.fn(async () => undefined),
    }
    const reader = await readerBoundTo(rpc, 'slack', { 'slack-a': adapter })
    awaitQueuedHandoffs(reader)
    // C0FIXTURE is a channel, not a 1:1 DM: a command that does not mention the
    // bot decides nothing and is answered with the mention notice.
    const bare: SlackMessageHandoff = { ...slackHandoff('slack-a'), content: '/approve' }

    await expect(reader.handleSlackHandoff(bare)).resolves.toEqual({ ok: true })
    await expect(reader.handleSlackHandoff(bare)).resolves.toEqual({ ok: true })

    expect(sent).toEqual([SLACK_MENTION_NOTICE])
    expect(rpc.sendApproval).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(duplicateWarnings(warn)).toEqual([
      `[Main] Duplicate provider message ignored: accepted:channels/slack-a:${SLACK_EVENT_ID}`,
    ])
    // Liveness witness: the first delivery entered handleMessages and was
    // authorized before it got the notice; the redelivery was refused at accept.
    expect(providerEventLines(log)).toHaveLength(1)
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
  })

  it('keys an email, which has no provider identity, by its message identity', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = await readerBoundTo(rpc, 'email', { 'email-a': stubAdapter('email') })
    const message = emailMessage()

    await reader.handleMessages([message, message])

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    // The key keeps the sender and the Message-ID; the warning names only the
    // medium and the channel (F3).
    expect(duplicateWarnings(warn)).toEqual([
      '[Main] Duplicate provider message ignored: message:email:INBOX',
    ])
    expect(providerEventLines(log)).toEqual([])
    expect(emailIdentityLines(log, warn, error)).toEqual([])
  })

  it('logs an email without its sender or Message-ID', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = await readerBoundTo(rpc, 'email', { 'email-a': stubAdapter('email') })

    await reader.handleMessages([emailMessage()])

    // Liveness witness: the message entered handleMessages and was forwarded.
    expect(log.mock.calls.map(call => String(call[0]))).toContain('[Main] New message from email')
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(emailIdentityLines(log, warn, error)).toEqual([])
  })
})
