import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

const completedResponse: MessageResponse = { success: true, status: 'completed', response: 'ok' }

function rpcClient(
  sendMessage: (message: Message) => Promise<MessageResponse>
): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(sendMessage),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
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

function stubSlackAdapter(): ChannelAdapter {
  return {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent-1'),
    editMessage: vi.fn(async () => undefined),
  }
}

function slackHandoff(content: string, seq: number): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'D0FIXTURE',
    providerEventId: `slack:T0FIXTURE:D0FIXTURE:client-msg-fixture-${seq}`,
    providerMessageTs: `${1764500000 + seq}.000100`,
    responseThreadTs: null,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-a',
    },
    mentionedTargetBot: false,
  }
}

describe('per-conversation FIFO queue', () => {
  it('runs messages queued behind a running one in arrival order', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let releaseFirst!: () => void
    const firstReleased = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const forwarded: string[] = []
    const rpc = rpcClient(async message => {
      forwarded.push(message.content)
      if (forwarded.length === 1) await firstReleased
      return completedResponse
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', stubSlackAdapter()]]),
    })
    // A10: a Slack hand-off is accepted only for a CommunicationChannel with a Slack adapter of
    // its own. The reader is built without initialize(), so bind slack-a to the `slack` key.
    ;(
      reader as unknown as { adapterKeysByCommunicationChannel: Map<string, string> }
    ).adapterKeysByCommunicationChannel.set('slack:channels/slack-a', 'slack')

    // Every hand-off returns once queued; the first runs and blocks in mcp-host,
    // so the next two wait behind it on the same conversation key.
    for (const [seq, content] of ['first', 'second', 'third'].entries()) {
      await expect(reader.handleSlackHandoff(slackHandoff(content, seq))).resolves.toEqual({
        ok: true,
      })
    }
    await vi.waitFor(() => expect(forwarded).toEqual(['first']))

    releaseFirst()
    await reader.flushConversationQueues()

    expect(forwarded).toEqual(['first', 'second', 'third'])
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
  })
})
