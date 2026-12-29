import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildTelegramOperationalMessage } from '../channels/telegramOperationalMessage'
import type { SlackMessageHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { type MessageResponse, RPCClient } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  type BindableMedium,
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  CommunicationChannelCRD,
  Message,
  ProviderTargetIdentity,
} from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const MENTION_NOTICE =
  'Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve'

const BASE_PROVIDER_IDENTITY_KEYS = [
  'medium',
  'providerChannelId',
  'providerEventId',
  'providerTarget',
  'providerUserId',
  'providerWorkspaceId',
]

const WORKFLOW_APPROVAL_REQUEST_ID = '0b9d2f1e-4c3a-4b8e-9f00-5a1c2d3e4f50'

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

const waitingApproval: MessageResponse = {
  success: true,
  status: 'waiting_approval',
  approval: {
    taskId: 'task-fixture',
    requestId: 'approval-fixture',
    userId: 'U0FIXTUREUSER',
    notification: 'The agent wants to run a tool.',
  },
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

type SentReply = { content: string; options?: Parameters<ChannelAdapter['sendMessage']>[4] }

function fakeAdapter(channelType: ChannelAdapter['channelType']) {
  const sent: SentReply[] = []
  const adapter: ChannelAdapter = {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: channelType === 'slack' ? noSlackNames : undefined,
    fetchMessages: vi.fn(async () => []),
    // The Slack context read (PR11) of a mention finds an empty conversation.
    readHistory: vi.fn(async () => []),
    readThread: vi.fn(async () => undefined),
    sendMessage: vi.fn(async (_channelId, content, _replyTo, _attachments, options) => {
      sent.push({ content, options })
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
  return { adapter, sent }
}

/** The Slack CommunicationChannel SLACK_TARGET names, in the hand-offs' workspace. */
const SLACK_CHANNEL = adapterTestChannel('slack', 'slack-a', {
  spec: { slackSettings: { workspaceId: 'T0FIXTURE' } },
})

/**
 * A reader with `channel` in its channels and `adapter` bound to it the way
 * the production adapter pass binds it.
 */
async function boundReader(
  rpc: NonNullable<ChannelReaderOptions['rpcClient']>,
  medium: BindableMedium,
  channel: CommunicationChannelCRD,
  adapter: ChannelAdapter
): Promise<ChannelReader> {
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([[channelAdapterKey(medium, channel), adapter]]),
    channels: [channel],
  })
  await reader.initializeAdapters(channelCredentials([channel]))
  return reader
}

async function slackReader(rpc = rpcClient(), channel = SLACK_CHANNEL) {
  const { adapter, sent } = fakeAdapter('slack')
  const reader = await boundReader(rpc, 'slack', channel, adapter)
  awaitQueuedHandoffs(reader)
  return { reader, rpc, sent }
}

const SLACK_TARGET: ProviderTargetIdentity = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-a',
}

/** The body shape the approval reader posts to /internal/slack/handoff. */
function slackHandoff(
  eventSuffix: string,
  content: string,
  mentionedTargetBot: boolean,
  providerChannelId = 'C0FIXTURE'
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content,
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId,
    providerEventId: `slack:T0FIXTURE:${providerChannelId}:${eventSuffix}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: '1764500000.000001',
    providerTarget: SLACK_TARGET,
    mentionedTargetBot,
  }
}

function notices(sent: SentReply[]): SentReply[] {
  return sent.filter(reply => reply.content === MENTION_NOTICE)
}

function buttonValues(options: SentReply['options']): string[] {
  const values: string[] = []
  for (const block of options?.slackBlocks ?? []) {
    if (block.type !== 'actions') continue
    for (const element of block.elements) values.push(element.value)
  }
  return values
}

async function primePendingToolApproval(
  reader: ChannelReader,
  rpc: ReturnType<typeof rpcClient>,
  eventSuffix: string,
  providerChannelId = 'C0FIXTURE'
): Promise<void> {
  vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval)
  await expect(
    reader.handleSlackHandoff(
      slackHandoff(eventSuffix, '<@U0OTHERUSER> run the tool', true, providerChannelId)
    )
  ).resolves.toEqual({ ok: true })
}

describe('Slack text approval commands need a mention of the receiving bot', () => {
  const toolCommands = [
    { content: '/approve', decision: 'approve' },
    { content: '/approve always', decision: 'approve' },
    { content: '/deny', decision: 'deny' },
    { content: '\\approve', decision: 'approve' },
    { content: '\\approve always', decision: 'approve' },
    { content: '\\deny', decision: 'deny' },
    { content: '/APPROVE', decision: 'approve' },
    { content: '  \\Deny  ', decision: 'deny' },
  ] as const

  it('a bare command gets the notice and no approval call', async () => {
    let casesRun = 0
    for (const [index, { content, decision }] of toolCommands.entries()) {
      const { reader, rpc, sent } = await slackReader()
      await primePendingToolApproval(reader, rpc, `prime-${index}`)

      await reader.handleSlackHandoff(slackHandoff(`bare-${index}`, content, false))

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(notices(sent)).toHaveLength(1)
      expect(rpc.sendApproval).not.toHaveBeenCalled()
      expect(rpc.sendDenial).not.toHaveBeenCalled()

      await reader.handleSlackHandoff(slackHandoff(`mentioned-${index}`, content, true))

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
      expect(notices(sent)).toHaveLength(1)
      if (decision === 'approve') {
        expect(rpc.sendApproval).toHaveBeenCalledOnce()
        expect(rpc.sendDenial).not.toHaveBeenCalled()
      } else {
        expect(rpc.sendDenial).toHaveBeenCalledOnce()
        expect(rpc.sendApproval).not.toHaveBeenCalled()
      }
      casesRun += 1
    }
    expect(casesRun).toBe(toolCommands.length)
    expect(casesRun).toBeGreaterThan(0)
  })

  it('a bare workflow command gets the notice; a mentioned one decides', async () => {
    const workflowCommands = [
      { content: '/approve my-workflow', decision: 'approve' },
      { content: '/deny my-workflow', decision: 'deny' },
      { content: '\\approve my-workflow', decision: 'approve' },
    ] as const
    let casesRun = 0
    for (const [index, { content, decision }] of workflowCommands.entries()) {
      const { reader, rpc, sent } = await slackReader()

      await reader.handleSlackHandoff(slackHandoff(`bare-wf-${index}`, content, false))

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
      expect(notices(sent)).toHaveLength(1)
      expect(rpc.resolveWorkflowApproval).not.toHaveBeenCalled()
      expect(rpc.sendWorkflowApprovalDecision).not.toHaveBeenCalled()
      expect(rpc.sendMessage).not.toHaveBeenCalled()

      await reader.handleSlackHandoff(slackHandoff(`mentioned-wf-${index}`, content, true))

      expect(notices(sent)).toHaveLength(1)
      expect(rpc.resolveWorkflowApproval).toHaveBeenCalledWith(
        expect.objectContaining({ recipeName: 'my-workflow' })
      )
      expect(rpc.sendWorkflowApprovalDecision).toHaveBeenCalledOnce()
      expect(rpc.sendWorkflowApprovalDecision).toHaveBeenCalledWith(
        expect.objectContaining({ approvalRequestId: WORKFLOW_APPROVAL_REQUEST_ID, decision })
      )
      casesRun += 1
    }
    expect(casesRun).toBe(workflowCommands.length)
    expect(casesRun).toBeGreaterThan(0)
  })

  it('a button hand-off acts whatever the field says', async () => {
    const { reader, rpc, sent } = await slackReader()

    await primePendingToolApproval(reader, rpc, 'prime-false')
    const approveFalse = buttonValues(sent.at(-1)?.options).find(value =>
      value.startsWith('tool:a:')
    )
    expect(approveFalse).toBeDefined()
    await reader.handleSlackHandoff(slackHandoff('button-false', approveFalse!, false))
    expect(rpc.sendApproval).toHaveBeenCalledTimes(1)

    await primePendingToolApproval(reader, rpc, 'prime-absent')
    const approveAbsent = buttonValues(sent.at(-1)?.options).find(value =>
      value.startsWith('tool:a:')
    )
    expect(approveAbsent).toBeDefined()
    const { mentionedTargetBot: _omitted, ...withoutField } = slackHandoff(
      'button-absent',
      approveAbsent!,
      false
    )
    await reader.handleSlackHandoff(withoutField as unknown as SlackMessageHandoff)

    expect(rpc.sendApproval).toHaveBeenCalledTimes(2)
    expect(notices(sent)).toEqual([])
  })

  it('an unauthorized sender gets no command notice', async () => {
    const warn = vi.spyOn(console, 'warn')
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({
      authorized: false,
      reason: 'unresolved' as const,
    }))
    const { reader, sent } = await slackReader(rpc)

    await reader.handleSlackHandoff(slackHandoff('unauthorized', '/approve', false))

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
    expect(
      warn.mock.calls.some(call =>
        String(call[0]).includes('Ignoring unauthorized slack message from U0FIXTUREUSER')
      )
    ).toBe(true)
    expect(notices(sent)).toEqual([])
    expect(rpc.sendApproval).not.toHaveBeenCalled()
  })

  it('an unresolved sender gets the unresolved-sender notice, not the command notice', async () => {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({
      authorized: false,
      reason: 'unresolved' as const,
    }))
    const { adapter, sent } = fakeAdapter('slack')
    const sendEphemeral = vi.fn(async () => undefined)
    adapter.sendEphemeral = sendEphemeral
    const reader = await boundReader(rpc, 'slack', SLACK_CHANNEL, adapter)
    awaitQueuedHandoffs(reader)

    await reader.handleSlackHandoff(slackHandoff('unresolved', '/approve', false))

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
    expect(sendEphemeral).toHaveBeenCalledOnce()
    expect(sendEphemeral).toHaveBeenCalledWith(
      'C0FIXTURE',
      'U0FIXTUREUSER',
      expect.stringContaining("I can't accept messages from this Slack account."),
      null
    )
    expect(notices(sent)).toEqual([])
    expect(rpc.sendApproval).not.toHaveBeenCalled()
  })

  it('a hand-off without the field counts as unmentioned', async () => {
    const { reader, rpc, sent } = await slackReader()
    await primePendingToolApproval(reader, rpc, 'prime-old-reader')
    // A reader that predates the field posts the body without it.
    const { mentionedTargetBot: _omitted, ...oldReaderBody } = slackHandoff(
      'old-reader',
      '/approve',
      true
    )

    await reader.handleSlackHandoff(oldReaderBody as unknown as SlackMessageHandoff)

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(notices(sent)).toHaveLength(1)
    expect(rpc.sendApproval).not.toHaveBeenCalled()
  })

  it('the mention field stays off the provider identity', async () => {
    const { reader, rpc, sent } = await slackReader()

    await reader.handleSlackHandoff(slackHandoff('chat', 'hello bot', true))

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
    expect(rpc.sendMessage).toHaveBeenCalledOnce()
    const authorizedIdentity = vi.mocked(rpc.authorizeProviderMessage!).mock.calls[0]![0]
    expect(Object.keys(authorizedIdentity).sort()).toEqual(BASE_PROVIDER_IDENTITY_KEYS)
    const forwarded = vi.mocked(rpc.sendMessage).mock.calls[0]![0] as Message
    expect(forwarded.mentionedTargetBot).toBe(true)
    expect(Object.keys(forwarded.providerIdentity!).sort()).toEqual(BASE_PROVIDER_IDENTITY_KEYS)

    // The wire body mcp-host receives, built by the real RPC client.
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        ({
          ok: true,
          json: async () => completedResponse,
        }) as Response
    )
    vi.stubGlobal('fetch', fetchMock)
    await new RPCClient('http://mcp-host.test').sendMessage(forwarded)
    expect(fetchMock).toHaveBeenCalledOnce()
    const wireBody = String(fetchMock.mock.calls[0]![1]?.body)
    expect(wireBody).not.toContain('mentionedTargetBot')
    const parsed = JSON.parse(wireBody) as { providerIdentity: Record<string, unknown> }
    expect(Object.keys(parsed.providerIdentity).sort()).toEqual(BASE_PROVIDER_IDENTITY_KEYS)

    await reader.handleSlackHandoff(slackHandoff('bare-after-chat', '/deny', false))
    expect(notices(sent)).toHaveLength(1)
  })

  it("a mentioned channel command with another bot's suffix is chat", async () => {
    // The approval reader delivers this with mentionedTargetBot=true when the
    // text mentions this bot; it removes that mention before it matches the
    // command (workflow-approval-request-reader/src/server.ts, slackCanUseEvent
    // and slackEventIsInlineApprovalCommand).
    const commands = ['\\approve@other_bot', '\\approve@other_bot always', '\\deny@other_bot']
    let casesRun = 0
    for (const [index, content] of commands.entries()) {
      const { reader, rpc, sent } = await slackReader()
      await primePendingToolApproval(reader, rpc, `ch-other-prime-${index}`)

      await reader.handleSlackHandoff(slackHandoff(`ch-other-${index}`, content, true))

      expect(rpc.authorizeProviderMessage, content).toHaveBeenCalledTimes(2)
      expect(rpc.sendMessage, content).toHaveBeenCalledTimes(2)
      expect(vi.mocked(rpc.sendMessage).mock.calls[1]![0].content, content).toBe(content)
      expect(rpc.sendApproval, content).not.toHaveBeenCalled()
      expect(rpc.sendDenial, content).not.toHaveBeenCalled()
      expect(notices(sent), content).toEqual([])

      // Control: the pending approval is still live for a command without a suffix.
      await reader.handleSlackHandoff(slackHandoff(`ch-other-ctl-${index}`, '\\approve', true))
      expect(rpc.sendApproval, content).toHaveBeenCalledOnce()
      casesRun += 1
    }
    expect(casesRun).toBe(commands.length)
    expect(casesRun).toBeGreaterThan(0)
  })
})

describe('Slack text approval commands in a 1:1 DM need no mention', () => {
  const DM_CHANNEL = 'D0FIXTURE'
  const GROUP_DM_CHANNEL = 'G0FIXTURE'

  const toolCommands = [
    { content: '/approve', decision: 'approve' },
    { content: '/approve always', decision: 'approve' },
    { content: '/deny', decision: 'deny' },
    { content: '\\approve', decision: 'approve' },
    { content: '\\approve always', decision: 'approve' },
    { content: '\\deny', decision: 'deny' },
    { content: '/APPROVE', decision: 'approve' },
    { content: '  \\Deny  ', decision: 'deny' },
  ] as const

  it('a bare command in a 1:1 DM decides without a mention', async () => {
    let casesRun = 0
    for (const [index, { content, decision }] of toolCommands.entries()) {
      const { reader, rpc, sent } = await slackReader()
      await primePendingToolApproval(reader, rpc, `dm-prime-${index}`, DM_CHANNEL)

      await reader.handleSlackHandoff(slackHandoff(`dm-bare-${index}`, content, false, DM_CHANNEL))

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(notices(sent)).toEqual([])
      if (decision === 'approve') {
        expect(rpc.sendApproval).toHaveBeenCalledOnce()
        expect(rpc.sendDenial).not.toHaveBeenCalled()
      } else {
        expect(rpc.sendDenial).toHaveBeenCalledOnce()
        expect(rpc.sendApproval).not.toHaveBeenCalled()
      }
      casesRun += 1
    }
    expect(casesRun).toBe(toolCommands.length)
    expect(casesRun).toBeGreaterThan(0)
  })

  it('a bare workflow command in a 1:1 DM decides without a mention', async () => {
    const workflowCommands = [
      { content: '\\approve my-workflow', decision: 'approve' },
      { content: '/deny my-workflow', decision: 'deny' },
      { content: '\\deny my-workflow', decision: 'deny' },
    ] as const
    let casesRun = 0
    for (const [index, { content, decision }] of workflowCommands.entries()) {
      const { reader, rpc, sent } = await slackReader()

      await reader.handleSlackHandoff(
        slackHandoff(`dm-bare-wf-${index}`, content, false, DM_CHANNEL)
      )

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
      expect(notices(sent)).toEqual([])
      expect(rpc.resolveWorkflowApproval).toHaveBeenCalledWith(
        expect.objectContaining({ recipeName: 'my-workflow' })
      )
      expect(rpc.sendWorkflowApprovalDecision).toHaveBeenCalledOnce()
      expect(rpc.sendWorkflowApprovalDecision).toHaveBeenCalledWith(
        expect.objectContaining({ approvalRequestId: WORKFLOW_APPROVAL_REQUEST_ID, decision })
      )
      casesRun += 1
    }
    expect(casesRun).toBe(workflowCommands.length)
    expect(casesRun).toBeGreaterThan(0)
  })

  it('a group DM still needs the mention', async () => {
    const { reader, rpc, sent } = await slackReader()
    await primePendingToolApproval(reader, rpc, 'group-dm-prime', GROUP_DM_CHANNEL)

    await reader.handleSlackHandoff(
      slackHandoff('group-dm-bare', '\\approve', false, GROUP_DM_CHANNEL)
    )

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(notices(sent)).toHaveLength(1)
    expect(rpc.sendApproval).not.toHaveBeenCalled()
    expect(rpc.sendDenial).not.toHaveBeenCalled()

    await reader.handleSlackHandoff(
      slackHandoff('group-dm-mentioned', '\\approve', true, GROUP_DM_CHANNEL)
    )

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
    expect(notices(sent)).toHaveLength(1)
    expect(rpc.sendApproval).toHaveBeenCalledOnce()
  })

  it("an old reader's DM hand-off without the field decides", async () => {
    const { reader, rpc, sent } = await slackReader()
    await primePendingToolApproval(reader, rpc, 'dm-prime-old-reader', DM_CHANNEL)
    // A reader that predates the field posts the body without it.
    const { mentionedTargetBot: _omitted, ...oldReaderBody } = slackHandoff(
      'dm-old-reader',
      '/approve',
      true,
      DM_CHANNEL
    )

    await reader.handleSlackHandoff(oldReaderBody as unknown as SlackMessageHandoff)

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(notices(sent)).toEqual([])
    expect(rpc.sendApproval).toHaveBeenCalledOnce()
    expect(rpc.sendDenial).not.toHaveBeenCalled()
  })

  it("a DM command with another bot's suffix is chat", async () => {
    const commands = ['\\approve@other_bot', '\\approve@other_bot always', '\\deny@other_bot']
    let casesRun = 0
    for (const [index, content] of commands.entries()) {
      const { reader, rpc, sent } = await slackReader()
      await primePendingToolApproval(reader, rpc, `dm-other-prime-${index}`, DM_CHANNEL)

      await reader.handleSlackHandoff(slackHandoff(`dm-other-${index}`, content, false, DM_CHANNEL))

      expect(rpc.authorizeProviderMessage, content).toHaveBeenCalledTimes(2)
      expect(rpc.sendMessage, content).toHaveBeenCalledTimes(2)
      expect(vi.mocked(rpc.sendMessage).mock.calls[1]![0].content, content).toBe(content)
      expect(rpc.sendApproval, content).not.toHaveBeenCalled()
      expect(rpc.sendDenial, content).not.toHaveBeenCalled()
      expect(notices(sent), content).toEqual([])

      // Control: the pending approval is still live for a command without a suffix.
      await reader.handleSlackHandoff(
        slackHandoff(`dm-other-ctl-${index}`, '\\approve', false, DM_CHANNEL)
      )
      expect(rpc.sendApproval, content).toHaveBeenCalledOnce()
      casesRun += 1
    }
    expect(casesRun).toBe(commands.length)
    expect(casesRun).toBeGreaterThan(0)
  })
})

/**
 * A Telegram private-chat message built by the adapter's producer from a Bot
 * API update, as `telegram.ts` does. A leading command word carries the
 * `bot_command` entity Telegram sends with it.
 */
function telegramPrivateChatMessage(messageId: number, text: string): Message {
  const chat = { id: 123456, type: 'private', first_name: 'Fixture' }
  const from = { id: 123456, is_bot: false, first_name: 'Fixture', username: 'fixture_user' }
  const command = /^\/[a-z]+/i.exec(text)
  const rawMessage = {
    message_id: messageId,
    date: 1764496800,
    chat,
    from,
    text,
    ...(command
      ? { entities: [{ type: 'bot_command', offset: 0, length: command[0].length }] }
      : {}),
  }
  const message = buildTelegramOperationalMessage({
    text,
    chatId: String(chat.id),
    chatType: 'private',
    senderId: String(from.id),
    senderIsBot: false,
    hasSenderChat: false,
    messageId,
    date: rawMessage.date,
    // The update carries no is_topic_message: not a forum topic message.
    isTopicMessage: false,
    rawMessage,
    allowedSenders: null,
    expectedChatType: 'private',
    requireMention: false,
    botId: 1001,
    botUsernameLower: 'bot_a',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'telegram-a',
    },
  })
  if (message === null) throw new Error(`the producer dropped "${text}"`)
  return message
}

/**
 * The body the approval reader hands off for a Teams personal chat, in the
 * shape of handoffTeamsMessageToChannelReader as pendingApprovalScope.test.ts
 * builds it, delivered through ChannelReader.handleTeamsHandoff.
 */
function teamsPersonalChatHandoff(activityId: string, content: string): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content,
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'a:teams-personal-chat',
    providerConversationId: 'a:teams-personal-chat',
    // The producer falls back to the activity's own id when it replies to nothing.
    providerReplyToMessageId: activityId,
    providerChannelType: 'personal',
    providerEventId: `teams:tenant-1:a:teams-personal-chat:${activityId}`,
    providerMessageId: activityId,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
  }
}

describe('Teams and Telegram text approval commands outside the group gate', () => {
  it('a Teams personal-chat command and a Telegram private-chat command decide without a mention', async () => {
    const cases: Array<{
      channelType: 'telegram' | 'teams'
      deliver: (reader: ChannelReader, id: number, content: string) => Promise<unknown>
    }> = [
      {
        channelType: 'telegram',
        deliver: (reader, id, content) =>
          reader.handleMessages([telegramPrivateChatMessage(id, content)]),
      },
      {
        channelType: 'teams',
        deliver: (reader, id, content) =>
          reader.handleTeamsHandoff(teamsPersonalChatHandoff(`activity-${id}`, content)),
      },
    ]
    let casesRun = 0
    for (const { channelType, deliver } of cases) {
      const rpc = rpcClient()
      const { adapter, sent } = fakeAdapter(channelType)
      // The channel the delivered message names: telegram-a or teams-a.
      const reader = await boundReader(
        rpc,
        channelType,
        adapterTestChannel(channelType, `${channelType}-a`),
        adapter
      )
      awaitQueuedHandoffs(reader)
      vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval)
      await deliver(reader, 101, 'run the tool')

      await deliver(reader, 102, '/approve')

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(rpc.sendApproval).toHaveBeenCalledOnce()
      expect(notices(sent)).toEqual([])
      casesRun += 1
    }
    expect(casesRun).toBe(cases.length)
    expect(casesRun).toBeGreaterThan(0)
  })

  it("a Teams personal-chat command with another bot's suffix is chat", async () => {
    const commands = ['/approve@other_bot', '/approve@other_bot always', '/deny@other_bot']
    let casesRun = 0
    for (const command of commands) {
      const rpc = rpcClient()
      const { adapter, sent } = fakeAdapter('teams')
      const reader = await boundReader(
        rpc,
        'teams',
        adapterTestChannel('teams', 'teams-a'),
        adapter
      )
      awaitQueuedHandoffs(reader)
      // Distinct activity ids: the dedupe key embeds the provider event id.
      vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval)
      await reader.handleTeamsHandoff(teamsPersonalChatHandoff('activity-201', 'run the tool'))

      await reader.handleTeamsHandoff(teamsPersonalChatHandoff('activity-202', command))

      expect(rpc.authorizeProviderMessage, command).toHaveBeenCalledTimes(2)
      expect(rpc.sendMessage, command).toHaveBeenCalledTimes(2)
      expect(vi.mocked(rpc.sendMessage).mock.calls[1]![0].content, command).toBe(command)
      expect(rpc.sendApproval, command).not.toHaveBeenCalled()
      expect(rpc.sendDenial, command).not.toHaveBeenCalled()
      expect(notices(sent), command).toEqual([])

      // Control: the pending approval is still live for a command without a suffix.
      await reader.handleTeamsHandoff(teamsPersonalChatHandoff('activity-203', '/approve'))
      expect(rpc.authorizeProviderMessage, command).toHaveBeenCalledTimes(3)
      expect(rpc.sendApproval, command).toHaveBeenCalledOnce()
      casesRun += 1
    }
    expect(casesRun).toBe(commands.length)
    expect(casesRun).toBeGreaterThan(0)
  })
})

// The slack.message body the approval reader posts; the reader's own test asserts
// that its hand-off client produces exactly this file.
const READER_SLACK_MESSAGE_HANDOFF_BODY = resolve(
  __dirname,
  '../../../workflow-approval-request-reader/test/fixtures/slack-message-handoff-body.json'
)

describe('the hand-off body the approval reader produces', () => {
  it('a mentioned approval command from the reader decides the pending approval', async () => {
    const body = JSON.parse(
      readFileSync(READER_SLACK_MESSAGE_HANDOFF_BODY, 'utf8')
    ) as SlackMessageHandoff
    expect(body.mentionedTargetBot).toBe(true)
    // The channel the reader's body names.
    const { reader, rpc, sent } = await slackReader(
      rpcClient(),
      adapterTestChannel('slack', body.providerTarget.communicationChannelName, {
        namespace: body.providerTarget.communicationChannelNamespace,
        hostRef: body.providerTarget.hostRef,
        spec: { slackSettings: { workspaceId: body.providerWorkspaceId } },
      })
    )
    vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval)
    await expect(
      reader.handleSlackHandoff({
        ...body,
        content: '<@U0OTHERUSER> run the tool',
        providerEventId: `${body.providerEventId}-prime`,
        providerMessageTs: '1764500000.000050',
      })
    ).resolves.toEqual({ ok: true })

    await expect(reader.handleSlackHandoff(body)).resolves.toEqual({ ok: true })

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendApproval).toHaveBeenCalledOnce()
    expect(notices(sent)).toEqual([])
  })
})
