import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { Message, ProviderTargetIdentity } from '../types'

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

const SLACK_EVENT_ID = 'slack:T0FIXTURE:C0FIXTURE:client-msg-fixture-1'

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

describe('ChannelReader provider event dedupe across CommunicationChannels', () => {
  it('same event id from two targets is processed twice, from one target once (Slack)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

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
    expect(duplicateWarnings(warn)).toEqual([
      `[Main] Duplicate provider message ignored: provider:channels/slack-a:${SLACK_EVENT_ID}`,
    ])
    // Liveness witness: every hand-off, including the dropped repeat, entered handleMessages.
    expect(providerEventLines(log)).toHaveLength(3)
  })

  it('same event id from two targets is processed twice, from one target once (Telegram group)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    await reader.handleMessages(
      [telegramGroupMessage('telegram-a', '1001'), telegramGroupMessage('telegram-b', '1002')],
      'await'
    )

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateWarnings(warn)).toEqual([])

    await reader.handleMessages([telegramGroupMessage('telegram-b', '1002')], 'await')

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateWarnings(warn)).toEqual([
      '[Main] Duplicate provider message ignored: provider:channels/telegram-b:telegram:-1009000:77',
    ])
    expect(providerEventLines(log)).toHaveLength(3)
  })

  it('the sweep keeps an in-flight entry and still evicts done ones', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const ttlMs = 10 * 60 * 1000
    let now = Date.parse('2026-12-03T10:00:00.000Z')
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const rpc = rpcClient()
    let releaseAuthorization!: (value: { authorized: boolean }) => void
    vi.mocked(rpc.authorizeProviderMessage!).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseAuthorization = resolve
        })
    )
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    // R107: the attempt still waits on its authorization when the TTL has
    // passed and a poll cycle sweeps; its entry stays, so the same event is
    // refused in flight instead of starting a second attempt.
    const first = reader.handleSlackHandoff(slackHandoff('slack-a'))
    now += ttlMs + 1
    await reader.pollCycle()
    await expect(reader.handleSlackHandoff(slackHandoff('slack-a'))).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'provider_event_in_flight',
    })
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)

    // The attempt settles done; once the TTL has passed again, the sweep evicts
    // the done entry and a new delivery of the event runs.
    releaseAuthorization({ authorized: true })
    await expect(first).resolves.toEqual({ ok: true })
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    now += ttlMs + 1
    await reader.pollCycle()
    await expect(reader.handleSlackHandoff(slackHandoff('slack-a'))).resolves.toEqual({ ok: true })
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
  })

  it('keeps the target-free key for a provider message without a target', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const message = telegramGroupMessage('unused', '1001')
    const { providerTarget: _omitted, ...identityWithoutTarget } = message.providerIdentity!
    const untargeted: Message = { ...message, providerIdentity: identityWithoutTarget }

    await reader.handleMessages([untargeted, untargeted], 'await')

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(duplicateWarnings(warn)).toEqual([
      '[Main] Duplicate provider message ignored: provider:telegram:-1009000:77',
    ])
    expect(providerEventLines(log)).toHaveLength(2)
  })
})
