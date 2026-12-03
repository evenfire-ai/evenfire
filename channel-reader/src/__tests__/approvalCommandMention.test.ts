import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { type MessageResponse, RPCClient } from '../rpcClient'
import type { ChannelAdapter, Message, ProviderTargetIdentity } from '../types'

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
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async (_channelId, content, _replyTo, _attachments, options) => {
      sent.push({ content, options })
      return `sent-${sent.length}`
    }),
    editMessage: vi.fn(async () => undefined),
  }
  return { adapter, sent }
}

function slackReader(rpc = rpcClient()) {
  const { adapter, sent } = fakeAdapter('slack')
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([['slack', adapter]]),
  })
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
      const { reader, rpc, sent } = slackReader()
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
      const { reader, rpc, sent } = slackReader()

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
    const { reader, rpc, sent } = slackReader()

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
    rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: false }))
    const { reader, sent } = slackReader(rpc)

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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    await reader.handleSlackHandoff(slackHandoff('unresolved', '/approve', false))

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
    expect(sendEphemeral).toHaveBeenCalledOnce()
    expect(sendEphemeral).toHaveBeenCalledWith(
      'C0FIXTURE',
      'U0FIXTUREUSER',
      expect.stringContaining("I can't accept messages from this Slack account.")
    )
    expect(notices(sent)).toEqual([])
    expect(rpc.sendApproval).not.toHaveBeenCalled()
  })

  it('a hand-off without the field counts as unmentioned', async () => {
    const { reader, rpc, sent } = slackReader()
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
    const { reader, rpc, sent } = slackReader()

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
      const { reader, rpc, sent } = slackReader()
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
      const { reader, rpc, sent } = slackReader()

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
    const { reader, rpc, sent } = slackReader()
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
    const { reader, rpc, sent } = slackReader()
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
})

describe('Teams and Telegram text approval commands', () => {
  it('Teams and Telegram bare commands are unchanged', async () => {
    const cases: Array<{
      channelType: 'telegram' | 'teams'
      message: (id: string, content: string) => Message
    }> = [
      {
        channelType: 'telegram',
        message: (id, content) => ({
          channelType: 'telegram',
          channelId: '424242',
          sender: '123456',
          content,
          timestamp: new Date('2026-11-30T10:00:00.000Z'),
          messageId: id,
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerChannelId: '424242',
            providerEventId: `telegram:424242:${id}`,
          },
        }),
      },
      {
        channelType: 'teams',
        message: (id, content) => ({
          channelType: 'teams',
          channelId: 'a:teams-personal-chat',
          sender: 'teams-user-1',
          content,
          timestamp: new Date('2026-11-30T10:00:00.000Z'),
          messageId: id,
          providerIdentity: {
            medium: 'teams',
            providerUserId: 'teams-user-1',
            providerWorkspaceId: 'tenant-fixture',
            providerChannelId: 'a:teams-personal-chat',
            providerChannelType: 'personal',
            providerEventId: `teams:tenant-fixture:a:teams-personal-chat:${id}`,
          },
        }),
      },
    ]
    let casesRun = 0
    for (const { channelType, message } of cases) {
      const rpc = rpcClient()
      const { adapter, sent } = fakeAdapter(channelType)
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([[channelType, adapter]]),
      })
      vi.mocked(rpc.sendMessage).mockResolvedValueOnce(waitingApproval)
      await reader.handleMessages([message('prime', 'run the tool')], 'await')

      await reader.handleMessages([message('bare', '/approve')], 'await')

      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(rpc.sendApproval).toHaveBeenCalledOnce()
      expect(notices(sent)).toEqual([])
      casesRun += 1
    }
    expect(casesRun).toBe(cases.length)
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
    const { reader, rpc, sent } = slackReader()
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
