import { afterEach, describe, expect, it, vi } from 'vitest'
import { telegramWorkflowApprovalCallbackData } from '../src/telegramCallbackData'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'
import {
  ChannelReader,
  bindChannelAdapter,
  makeChannel,
  makeMessage,
  makeRpcClient,
  makeSlackAdapter,
  structuredLogLines,
} from './communicationChannelApprovalHarness'

describe('CommunicationChannel approval delivery path', () => {
  it('routes /approve through channel-reader to the shared mcp-host approval endpoint', async () => {
    const replies: string[] = []
    const adapter: ChannelAdapter = {
      channelType: 'telegram',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId, content) => {
        replies.push(content)
        return `reply-${replies.length}`
      }),
      editMessage: vi.fn(),
    }
    const rpcClient = makeRpcClient({
      sendMessage: vi.fn(async () => ({
        success: true,
        status: 'waiting_approval' as const,
        approval: {
          taskId: 'task-q3',
          requestId: 'approval-q3',
          userId: 'user-q3',
          notification: 'Approval needed',
        },
      })),
      sendApproval: vi.fn(async () => ({ success: true })),
      sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    })

    const reader = new ChannelReader({
      rpcClient,
      adapters: new Map([['telegram', adapter]]),
      channels: [makeChannel()],
      sleep: async () => undefined,
    })

    await reader.handleMessages([makeMessage('run the shared-host approval flow')])
    await reader.handleMessages([makeMessage('/approve')])

    expect(rpcClient.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channelType: 'telegram',
        channelId: 'telegram-chat-1',
        sender: '123456',
      }),
      expect.objectContaining({
        async: true,
        traceContext: expect.objectContaining({ origin: 'channel_event' }),
      })
    )
    expect(rpcClient.sendApproval).toHaveBeenCalledWith(
      'user-q3',
      'approval-q3',
      false,
      'telegram',
      'telegram-chat-1'
    )
    expect(replies).toEqual(['Approval needed', 'Approved. Processing...'])
  })

  it('delivers queued workflow approval notifications through the configured channel adapter', async () => {
    const replies: Array<{
      channelId: string
      content: string
      options?: Parameters<ChannelAdapter['sendMessage']>[4]
    }> = []
    const adapter: ChannelAdapter = {
      channelType: 'telegram',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (channelId, content, _replyTo, _attachments, options) => {
        replies.push({ channelId, content, options })
        return `reply-${replies.length}`
      }),
      editMessage: vi.fn(),
    }
    const rpcClient = makeRpcClient()
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => [
        {
          id: 'delivery-1',
          eventType: 'approval.requested' as const,
          medium: 'telegram' as const,
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'telegram-chat-1',
          attempts: 1,
          payload: {
            approvalRequestId: '00000000-0000-0000-0000-000000000222',
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'due-diligence',
            title: 'Approve workflow trigger',
            body: 'Approval requested for sandbox-recipes/due-diligence',
            actions: [
              { id: 'approve', label: 'Approve' },
              { id: 'deny', label: 'Deny' },
            ],
          },
        },
      ]),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }

    const reader = new ChannelReader({
      rpcClient,
      notificationDeliveryClient,
      adapters: new Map([['telegram', adapter]]),
      channels: [makeChannel()],
      sleep: async () => undefined,
    })
    bindChannelAdapter(reader, 'telegram', makeChannel(), 'telegram')

    await reader.pollCycle()

    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith({
      medium: 'telegram',
      providerChannelIds: ['telegram-chat-1'],
      providerWorkspaceId: null,
      hostRef: 'chatllm',
      limit: expect.any(Number),
    })
    expect(replies).toEqual([
      {
        channelId: 'telegram-chat-1',
        content: 'Approve workflow due-diligence?',
        options: {
          telegramInlineKeyboard: [
            [
              {
                text: 'Approve',
                callbackData: telegramWorkflowApprovalCallbackData(
                  'approve',
                  '00000000-0000-0000-0000-000000000222'
                ),
              },
              {
                text: 'Deny',
                callbackData: telegramWorkflowApprovalCallbackData(
                  'deny',
                  '00000000-0000-0000-0000-000000000222'
                ),
              },
            ],
          ],
          runId: 'delivery-1',
        },
      },
    ])
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith('delivery-1', {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: 'telegram-chat-1',
      providerWorkspaceId: null,
      hostRef: 'chatllm',
    })
    expect(notificationDeliveryClient.fail).not.toHaveBeenCalled()
    expect(rpcClient.sendMessage).not.toHaveBeenCalled()
    expect(rpcClient.sendApproval).not.toHaveBeenCalled()
  })

  it('uses approval.updated notifications to clear stale workflow approval cache entries', async () => {
    const replies: string[] = []
    const approvalRequestId = '00000000-0000-0000-0000-000000000222'
    const adapter: ChannelAdapter = {
      channelType: 'telegram',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId, content) => {
        replies.push(content)
        return `reply-${replies.length}`
      }),
      editMessage: vi.fn(),
    }
    const rpcClient = makeRpcClient()
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => [
        {
          id: 'delivery-1',
          eventType: 'approval.requested' as const,
          medium: 'telegram' as const,
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'telegram-chat-1',
          attempts: 1,
          payload: {
            approvalRequestId,
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'due-diligence',
            title: 'Approve workflow trigger',
            body: 'Approval requested for sandbox-recipes/due-diligence',
            actions: [
              { id: 'approve', label: 'Approve' },
              { id: 'deny', label: 'Deny' },
            ],
          },
        },
        {
          id: 'delivery-2',
          eventType: 'approval.updated' as const,
          medium: 'telegram' as const,
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'telegram-chat-1',
          attempts: 1,
          payload: {
            approvalRequestId,
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'due-diligence',
            status: 'cancelled' as const,
          },
        },
      ]),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }

    const reader = new ChannelReader({
      rpcClient,
      notificationDeliveryClient,
      adapters: new Map([['telegram', adapter]]),
      channels: [makeChannel()],
      sleep: async () => undefined,
    })
    bindChannelAdapter(reader, 'telegram', makeChannel(), 'telegram')

    await reader.pollCycle()
    await reader.handleMessages([makeMessage('/approve due-diligence')])

    expect(replies).toEqual([
      'Approve workflow due-diligence?',
      'No pending workflow approval found for due-diligence. Use the workflow name shown in the approval request.',
    ])
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith('delivery-2', {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: 'telegram-chat-1',
      providerWorkspaceId: null,
      hostRef: 'chatllm',
    })
    expect(rpcClient.resolveWorkflowApproval).toHaveBeenCalledWith({
      recipeName: 'due-diligence',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'telegram-chat-1',
        providerEventId: 'telegram:telegram-chat-1:msg--approve-due-diligence',
      },
    })
    expect(rpcClient.sendWorkflowApprovalDecision).not.toHaveBeenCalled()
  })

  it('does not poll, and logs, a Slack channel whose adapter has no auth.test team_id (R115)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(),
      editMessage: vi.fn(),
    }
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => []),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const legacySlackChannel: CommunicationChannelCRD = {
      name: 'legacy-slack',
      namespace: 'channels',
      spec: {
        hostRef: 'chatllm',
        slack: [{ channelId: '#general', userNames: ['alice'] }],
      },
    }

    try {
      const reader = new ChannelReader({
        rpcClient: makeRpcClient(),
        notificationDeliveryClient,
        adapters: new Map([['slack', adapter]]),
        channels: [legacySlackChannel],
        sleep: async () => undefined,
      })
      bindChannelAdapter(reader, 'slack', legacySlackChannel, 'slack')

      await reader.pollCycle()

      // Witness: the poll loop reached this channel's group and logged the skip
      // through the service logger (logCaughtError's structured line).
      expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
        expect.objectContaining({
          level: 'warn',
          medium: 'slack',
          communicationChannel: 'channels/legacy-slack',
          message: 'Slack adapter has no auth.test team_id',
        }),
      ])
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(0)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// T25, channel-reader half (R67-R69, R115, X23): one claim group per Slack
// CommunicationChannel, scoped by the channel's ref and the workspace its own
// adapter's auth.test returned; Teams groups keep their conversation lists.
describe('workflow approval claim groups (T25)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const slackA: CommunicationChannelCRD = {
    name: 'slack-a',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      // A stale stored workspace (R115): the claim must not use it.
      slack: [{ channelId: 'C123', workspaceId: 'T-STALE', userIds: ['U123'] }],
    },
  }
  const slackB: CommunicationChannelCRD = {
    name: 'slack-b',
    namespace: 'channels',
    // No spec.slack[] entries at all (R69: email-linked approvers only).
    spec: { hostRef: 'chatllm', slackSettings: { botHandle: 'evenfire-b' } },
  }
  const teams: CommunicationChannelCRD = {
    name: 'teams-a',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teams: [{ channelId: '19:room-1@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }

  function readerFor(params: {
    channels: CommunicationChannelCRD[]
    adapters: Array<[string, ChannelAdapter]>
    bindings: Array<['telegram' | 'slack' | 'teams', CommunicationChannelCRD, string]>
  }) {
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => []),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const reader = new ChannelReader({
      rpcClient: makeRpcClient(),
      notificationDeliveryClient,
      adapters: new Map(params.adapters),
      channels: params.channels,
      sleep: async () => undefined,
    })
    for (const [medium, channel, key] of params.bindings) {
      bindChannelAdapter(reader, medium, channel, key)
    }
    return { reader, notificationDeliveryClient }
  }

  it("polls each Slack CC by its ref and its adapter's team_id, with no conversation list", async () => {
    const adapterA = makeSlackAdapter('T123')
    const adapterB = makeSlackAdapter('T456')
    const teamsAdapter: ChannelAdapter = {
      channelType: 'teams',
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(),
      editMessage: vi.fn(),
    }
    const { reader, notificationDeliveryClient } = readerFor({
      channels: [slackA, slackB, teams],
      adapters: [
        ['slack:a', adapterA],
        ['slack:b', adapterB],
        ['teams', teamsAdapter],
      ],
      bindings: [
        ['slack', slackA, 'slack:a'],
        ['slack', slackB, 'slack:b'],
        ['teams', teams, 'teams'],
      ],
    })

    await reader.pollCycle()

    expect(adapterA.connectedTeamId).toHaveBeenCalled()
    expect(adapterB.connectedTeamId).toHaveBeenCalled()
    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(3)
    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith({
      medium: 'slack',
      providerChannelIds: [],
      providerWorkspaceId: 'T123',
      communicationChannelRef: 'channels/slack-a',
      hostRef: 'chatllm',
      limit: expect.any(Number),
    })
    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith({
      medium: 'slack',
      providerChannelIds: [],
      providerWorkspaceId: 'T456',
      communicationChannelRef: 'channels/slack-b',
      hostRef: 'chatllm',
      limit: expect.any(Number),
    })
    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith({
      medium: 'teams',
      providerChannelIds: ['19:room-1@thread.tacv2'],
      providerWorkspaceId: 'tenant-1',
      hostRef: 'chatllm',
      limit: expect.any(Number),
    })
  })

  it('skips only the Slack CC whose adapter reports no team_id, with one log line', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const adapterA = makeSlackAdapter('T123')
    const adapterB = makeSlackAdapter(null)
    const { reader, notificationDeliveryClient } = readerFor({
      channels: [slackA, slackB],
      adapters: [
        ['slack:a', adapterA],
        ['slack:b', adapterB],
      ],
      bindings: [
        ['slack', slackA, 'slack:a'],
        ['slack', slackB, 'slack:b'],
      ],
    })

    await reader.pollCycle()

    // Witness for the skipped group: its adapter was asked, and the skip logged.
    expect(adapterB.connectedTeamId).toHaveBeenCalled()
    expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
      expect.objectContaining({
        medium: 'slack',
        communicationChannel: 'channels/slack-b',
        message: 'Slack adapter has no auth.test team_id',
      }),
    ])
    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(1)
    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith(
      expect.objectContaining({ communicationChannelRef: 'channels/slack-a' })
    )
    expect(notificationDeliveryClient.fetchDeliveries).not.toHaveBeenCalledWith(
      expect.objectContaining({ communicationChannelRef: 'channels/slack-b' })
    )
  })

  // Security finding (automated review) and A10: a CC without an initialized
  // adapter of its own is not polled with the medium's default adapter, which
  // belongs to another CC: for Slack it would claim with another workspace, for
  // Telegram and Teams it would claim the CC's deliveries and send them with
  // another CC's bot.
  it.each([
    ['no adapter key', [] as Array<['slack', CommunicationChannelCRD, string]>],
    [
      'an adapter key that is not initialized',
      [['slack', slackB, 'slack:b']] as Array<['slack', CommunicationChannelCRD, string]>,
    ],
  ])(
    'does not poll a Slack CC with %s under the default adapter workspace',
    async (_label, bindingB) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const adapterA = makeSlackAdapter('T123')
      const defaultAdapter = makeSlackAdapter('T-DEFAULT')
      const { reader, notificationDeliveryClient } = readerFor({
        channels: [slackA, slackB],
        adapters: [
          ['slack:a', adapterA],
          ['slack', defaultAdapter],
        ],
        bindings: [['slack', slackA, 'slack:a'], ...bindingB],
      })

      await reader.pollCycle()

      // Witness: CC A was polled with its own adapter's workspace.
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(1)
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith({
        medium: 'slack',
        providerChannelIds: [],
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-a',
        hostRef: 'chatllm',
        limit: expect.any(Number),
      })
      expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
        expect.objectContaining({
          medium: 'slack',
          communicationChannel: 'channels/slack-b',
          message: 'CommunicationChannel has no initialized adapter of its own',
        }),
      ])
      expect(notificationDeliveryClient.fetchDeliveries).not.toHaveBeenCalledWith(
        expect.objectContaining({ communicationChannelRef: 'channels/slack-b' })
      )
      expect(notificationDeliveryClient.fetchDeliveries).not.toHaveBeenCalledWith(
        expect.objectContaining({ providerWorkspaceId: 'T-DEFAULT' })
      )
      expect(defaultAdapter.connectedTeamId).not.toHaveBeenCalled()
    }
  )

  // A10 (T-A10-1): the same rule for Telegram and Teams, through the real
  // ChannelReader resolver and coordinator. CC B's group has a queued delivery,
  // so a claim through the default adapter would also send it.
  const telegramA: CommunicationChannelCRD = {
    name: 'telegram-a',
    namespace: 'channels',
    spec: { hostRef: 'chatllm', telegram: [{ channelId: 'chat-a', userIds: ['123456'] }] },
  }
  const telegramB: CommunicationChannelCRD = {
    name: 'telegram-b',
    namespace: 'channels',
    spec: { hostRef: 'chatllm', telegram: [{ channelId: 'chat-b', userIds: ['123456'] }] },
  }
  const teamsA: CommunicationChannelCRD = {
    name: 'teams-a',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teams: [{ channelId: '19:room-a@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }
  const teamsB: CommunicationChannelCRD = {
    name: 'teams-b',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teams: [{ channelId: '19:room-b@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }
  function plainAdapter(channelType: 'telegram' | 'teams'): ChannelAdapter {
    return {
      channelType,
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => 'sent-1'),
      editMessage: vi.fn(),
    }
  }
  const mediumRows = [
    {
      medium: 'telegram' as const,
      channelA: telegramA,
      channelB: telegramB,
      providerChannelA: 'chat-a',
      providerChannelB: 'chat-b',
      providerWorkspaceId: null,
    },
    {
      medium: 'teams' as const,
      channelA: teamsA,
      channelB: teamsB,
      providerChannelA: '19:room-a@thread.tacv2',
      providerChannelB: '19:room-b@thread.tacv2',
      providerWorkspaceId: 'tenant-1',
    },
  ]
  it.each(
    mediumRows.flatMap(row => [
      { ...row, label: 'no adapter key', bindKeyB: false },
      { ...row, label: 'an adapter key that is not initialized', bindKeyB: true },
    ])
  )(
    'A10: does not poll a $medium CC with $label through the default adapter',
    async ({
      medium,
      channelA,
      channelB,
      providerChannelA,
      providerChannelB,
      providerWorkspaceId,
      bindKeyB,
    }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const adapterA = plainAdapter(medium)
      const defaultAdapter = plainAdapter(medium)
      const { reader, notificationDeliveryClient } = readerFor({
        channels: [channelA, channelB],
        adapters: [
          [`${medium}:a`, adapterA],
          [medium, defaultAdapter],
        ],
        bindings: [
          [medium, channelA, `${medium}:a`],
          ...(bindKeyB
            ? ([[medium, channelB, `${medium}:b`]] as Array<
                ['telegram' | 'teams', CommunicationChannelCRD, string]
              >)
            : []),
        ],
      })
      const deliveryB = {
        id: 'delivery-b',
        eventType: 'approval.requested' as const,
        medium,
        providerUserId: '123456',
        providerWorkspaceId,
        providerChannelId: providerChannelB,
        attempts: 1,
        payload: {
          approvalRequestId: '00000000-0000-0000-0000-000000000333',
          recipeNamespace: 'sandbox-recipes',
          recipeName: 'due-diligence',
          title: 'Approve workflow trigger',
          body: 'Approval requested for sandbox-recipes/due-diligence',
        },
      }
      notificationDeliveryClient.fetchDeliveries.mockImplementation((async (claim: {
        providerChannelIds: string[]
      }) => (claim.providerChannelIds.includes(providerChannelB) ? [deliveryB] : [])) as never)

      await reader.pollCycle()

      // Witness: CC A was polled once, with its own group.
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(1)
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith({
        medium,
        providerChannelIds: [providerChannelA],
        providerWorkspaceId,
        hostRef: 'chatllm',
        limit: expect.any(Number),
      })
      expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
        expect.objectContaining({
          medium,
          communicationChannel: `channels/${channelB.name}`,
          message: 'CommunicationChannel has no initialized adapter of its own',
        }),
      ])
      expect(notificationDeliveryClient.fetchDeliveries).not.toHaveBeenCalledWith(
        expect.objectContaining({ providerChannelIds: [providerChannelB] })
      )
      expect(defaultAdapter.sendMessage).not.toHaveBeenCalled()
      expect(notificationDeliveryClient.acknowledge).not.toHaveBeenCalled()
    }
  )

  it('posts the Slack claim to mcp-host with the ref and workspace (rpcClient body)', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ deliveries: [] }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      // Loaded after the harness's beforeAll sets dev mode, as main is.
      const { RPCClient } = await import('../src/rpcClient')
      const client = new RPCClient('http://mcp-host.test')
      await client.fetchDeliveries({
        medium: 'slack',
        providerChannelIds: [],
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-a',
        hostRef: 'chatllm',
        limit: 10,
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('http://mcp-host.test/v1/runtime/workflow-approval-notifications/claim')
      expect(JSON.parse(String(init.body))).toEqual({
        medium: 'slack',
        providerChannelIds: [],
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-a',
        hostRef: 'chatllm',
        limit: 10,
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
