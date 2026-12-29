import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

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

/**
 * A Slack adapter that can deliver: a hand-off whose resolved adapter cannot
 * deliver, or that resolves none, is refused with 503 before the enqueue (X205, R227).
 */
function deliverableSlackAdapter(): ChannelAdapter {
  return {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: noSlackNames,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'status-msg-1'),
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: vi.fn(async () => undefined),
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
    // The hand-offs name slack-a; a hand-off is accepted only for a channel
    // with an adapter of its own, so slack-a is bound to a stub adapter.
    const slackCc = adapterTestChannel('slack', 'slack-a', {
      spec: { slackSettings: { workspaceId: 'T0FIXTURE' } },
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('slack', slackCc), deliverableSlackAdapter()]]),
      channels: [slackCc],
    })
    await reader.initializeAdapters(channelCredentials([slackCc]))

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
