import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { ChannelAdapter, Message, ProviderTargetIdentity } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
})

const NO_PENDING_REPLY =
  'No pending approval found. Send a message first that triggers a tool requiring approval.'

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

function waitingApproval(requestId: string, taskId: string): MessageResponse {
  return {
    success: true,
    status: 'waiting_approval',
    approval: {
      taskId,
      requestId,
      userId: 'U0FIXTUREUSER',
      notification: 'The agent wants to run a tool.',
    },
  }
}

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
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

type SentReply = { content: string; options?: Parameters<ChannelAdapter['sendMessage']>[4] }

function fakeAdapter(channelType: ChannelAdapter['channelType']) {
  const sent: SentReply[] = []
  const adapter: ChannelAdapter = {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async (_channelId, content, _replyTo, _attachments, options) => {
      sent.push({ content, options })
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
  return { adapter, sent }
}

function readerFor(channelType: ChannelAdapter['channelType']) {
  const rpc = rpcClient()
  const { adapter, sent } = fakeAdapter(channelType)
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([[channelType, adapter]]),
  })
  return { reader, rpc, sent }
}

function target(name: string): ProviderTargetIdentity {
  return {
    hostRef: 'test-host',
    communicationChannelNamespace: 'channels',
    communicationChannelName: name,
  }
}

const SLACK_BOT_A = target('slack-a')
const SLACK_BOT_B = target('slack-b')

/**
 * A Slack hand-off received through the given bot. Both bots sit in the same
 * Slack conversation and thread, and the same user writes to both.
 */
function slackHandoff(
  providerTarget: ProviderTargetIdentity,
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
    providerTarget,
    mentionedTargetBot,
  }
}

function approveButtonValue(reply: SentReply | undefined): string {
  const values: string[] = []
  for (const block of reply?.options?.slackBlocks ?? []) {
    if (block.type !== 'actions') continue
    for (const element of block.elements) values.push(element.value)
  }
  const approve = values.find(value => value.startsWith('tool:a:'))
  expect(approve).toBeDefined()
  return approve!
}

async function primeSlackApproval(
  reader: ChannelReader,
  rpc: ReturnType<typeof rpcClient>,
  providerTarget: ProviderTargetIdentity,
  requestId: string
): Promise<void> {
  vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval(requestId, `task-${requestId}`))
  await expect(
    reader.handleSlackHandoff(
      slackHandoff(providerTarget, `prime-${requestId}`, 'run the tool', true)
    )
  ).resolves.toEqual({ ok: true })
}

function approvedRequestIds(rpc: ReturnType<typeof rpcClient>): unknown[] {
  return vi.mocked(rpc.sendApproval).mock.calls.map(call => call[1])
}

describe('pending tool approvals are scoped to the receiving CommunicationChannel', () => {
  it("a mentioned /approve to bot A decides A's approval and leaves B's pending", async () => {
    const { reader, rpc } = readerFor('slack')
    await primeSlackApproval(reader, rpc, SLACK_BOT_A, 'approval-a')
    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'approve-b', '/approve', true))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a', 'approval-b'])
  })

  it("bot B's pending approval does not replace bot A's", async () => {
    const { reader, rpc } = readerFor('slack')
    await primeSlackApproval(reader, rpc, SLACK_BOT_A, 'approval-a')
    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'deny-b', '/deny', true))
    expect(vi.mocked(rpc.sendDenial).mock.calls.map(call => call[1])).toEqual(['approval-b'])

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))
    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])
  })

  it("a mentioned /approve to bot A decides nothing when only bot B's approval is pending", async () => {
    const { reader, rpc, sent } = readerFor('slack')
    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'approve-a', '/approve', true))

    // The command reached the approval handler, which found nothing for bot A.
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(sent.at(-1)?.content).toBe(NO_PENDING_REPLY)
    expect(rpc.sendApproval).not.toHaveBeenCalled()

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'approve-b', '/approve', true))

    expect(approvedRequestIds(rpc)).toEqual(['approval-b'])
  })

  it("a button press picks the receiving channel's pending approval", async () => {
    const { reader, rpc, sent } = readerFor('slack')
    await primeSlackApproval(reader, rpc, SLACK_BOT_A, 'approval-a')
    const approveA = approveButtonValue(sent.at(-1))
    await primeSlackApproval(reader, rpc, SLACK_BOT_B, 'approval-b')
    const approveB = approveButtonValue(sent.at(-1))
    expect(approveA).not.toBe(approveB)

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_A, 'button-a', approveA, false))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])

    await reader.handleSlackHandoff(slackHandoff(SLACK_BOT_B, 'button-b', approveB, false))

    expect(approvedRequestIds(rpc)).toEqual(['approval-a', 'approval-b'])
  })

  it('two bots in one Telegram group each decide their own pending approval', async () => {
    const { reader, rpc } = readerFor('telegram')
    const telegramGroupMessage = (
      channelName: string,
      botId: string,
      messageId: string,
      content: string
    ): Message => ({
      channelType: 'telegram',
      channelId: '-1009000',
      sender: '123456',
      content,
      timestamp: new Date('2026-11-30T10:00:00.000Z'),
      messageId,
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: '-1009000',
        providerChannelType: 'supergroup',
        providerEventId: `telegram:-1009000:${messageId}`,
        providerTarget: { ...target(channelName), providerBotId: botId },
      },
    })

    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval('approval-a', 'task-a'))
    await reader.handleMessages([telegramGroupMessage('telegram-a', '1001', '71', 'run the tool')])
    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval('approval-b', 'task-b'))
    await reader.handleMessages([telegramGroupMessage('telegram-b', '1002', '72', 'run the tool')])
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)

    await reader.handleMessages([telegramGroupMessage('telegram-a', '1001', '73', '/approve')])

    expect(approvedRequestIds(rpc)).toEqual(['approval-a'])

    await reader.handleMessages([telegramGroupMessage('telegram-b', '1002', '74', '/approve')])

    expect(approvedRequestIds(rpc)).toEqual(['approval-a', 'approval-b'])
  })

  it('a pending approval and a command without a provider target still match', async () => {
    // Email messages carry no provider identity, so neither the pending entry
    // nor the command has a receiving channel in its scope.
    const { reader, rpc } = readerFor('email')
    const emailMessage = (messageId: string, content: string): Message => ({
      channelType: 'email',
      channelId: 'agent@example.com',
      sender: 'user@example.com',
      content,
      timestamp: new Date('2026-11-30T10:00:00.000Z'),
      messageId,
    })

    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(
      waitingApproval('approval-email', 'task-email')
    )
    await reader.handleMessages([emailMessage('email-1', 'run the tool')])
    expect(rpc.sendMessage).toHaveBeenCalledOnce()

    await reader.handleMessages([emailMessage('email-2', '/approve')])

    expect(approvedRequestIds(rpc)).toEqual(['approval-email'])
  })
})
