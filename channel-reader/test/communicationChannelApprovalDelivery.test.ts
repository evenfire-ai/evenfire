import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedCredentials } from '../src/credentials'
import type { NotificationDelivery } from '../src/notificationDeliveryClient'
import { telegramWorkflowApprovalCallbackData } from '../src/telegramCallbackData'
import {
  channelAdapterKey,
  channelCredentials,
  initializeFromResolver,
} from '../src/testSupport/channelAdapterBinding'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'
import {
  ChannelReader,
  adapterKeyFor,
  makeChannel,
  makeMessage,
  makeRpcClient,
  makeSlackAdapter,
  readerWithCredentials,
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

    const channel = makeChannel()
    const reader = new ChannelReader({
      rpcClient,
      notificationDeliveryClient,
      adapters: new Map([[channelAdapterKey('telegram', channel), adapter]]),
      channels: [channel],
      sleep: async () => undefined,
    })
    // Bind the channel to the injected adapter, as the production adapter pass does.
    await reader.initializeAdapters(channelCredentials([channel]))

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

    const channel = makeChannel()
    const reader = new ChannelReader({
      rpcClient,
      notificationDeliveryClient,
      // The channel's deliveries go through the adapter bound to it; the
      // command message names no CommunicationChannel, so its medium key
      // serves its reply.
      adapters: new Map([
        [channelAdapterKey('telegram', channel), adapter],
        ['telegram', adapter],
      ]),
      channels: [channel],
      sleep: async () => undefined,
    })
    await reader.initializeAdapters(channelCredentials([channel]))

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

  it('does not poll, and logs, a Slack channel whose adapter has no auth.test team_id', async () => {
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
        slackSettings: { botHandle: 'evenfire-legacy' },
        slack: [{ channelId: '#general', userNames: ['alice'] }],
      },
    }

    try {
      const reader = readerWithCredentials(
        {
          rpcClient: makeRpcClient(),
          notificationDeliveryClient,
          adapters: new Map([[adapterKeyFor('slack', legacySlackChannel), adapter]]),
          channels: [legacySlackChannel],
        },
        { 'legacy-slack': { slackBotToken: 'fixture-slack-token' } }
      )
      await initializeFromResolver(reader)

      await reader.pollCycle()

      // Witness: building the poll targets reached this channel's group and
      // logged its exclusion through the service logger (logCaughtError's
      // structured line).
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

// The channel-reader half of the claim: one claim group per Slack
// CommunicationChannel, scoped by the channel's ref and the workspace its own
// adapter's auth.test returned; Teams groups keep their conversation lists.
describe('workflow approval claim groups', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const slackA: CommunicationChannelCRD = {
    name: 'slack-a',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      slackSettings: { botHandle: 'evenfire-a' },
      // A stale stored workspace: the claim must not use it.
      slack: [{ channelId: 'C123', workspaceId: 'TSTALE0', userIds: ['U123'] }],
    },
  }
  const slackB: CommunicationChannelCRD = {
    name: 'slack-b',
    namespace: 'channels',
    // No spec.slack[] entries at all (email-linked approvers only).
    spec: { hostRef: 'chatllm', slackSettings: { botHandle: 'evenfire-b' } },
  }
  const teams: CommunicationChannelCRD = {
    name: 'teams-a',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teamsSettings: { appId: 'app-1', tenantId: 'tenant-1' },
      teams: [{ channelId: '19:room-1@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }

  /**
   * A reader whose initializeAdapters starts the injected adapters for the
   * channels that have credentials; the caller runs initializeAdapters.
   */
  function readerFor(params: {
    channels: CommunicationChannelCRD[]
    adapters: Array<[string, ChannelAdapter]>
    credentials: Record<string, ResolvedCredentials>
  }) {
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => []),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const reader = readerWithCredentials(
      {
        rpcClient: makeRpcClient(),
        notificationDeliveryClient,
        adapters: new Map(params.adapters),
        channels: params.channels,
      },
      params.credentials
    )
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
        [adapterKeyFor('slack', slackA), adapterA],
        [adapterKeyFor('slack', slackB), adapterB],
        [adapterKeyFor('teams', teams), teamsAdapter],
      ],
      credentials: {
        'slack-a': { slackBotToken: 'fixture-slack-token-a' },
        'slack-b': { slackBotToken: 'fixture-slack-token-b' },
        'teams-a': { teamsAppPassword: 'fixture-teams-password' },
      },
    })
    await initializeFromResolver(reader)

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
      providerChannelIds: [],
      providerWorkspaceId: 'tenant-1',
      communicationChannelRef: 'channels/teams-a',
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
        [adapterKeyFor('slack', slackA), adapterA],
        [adapterKeyFor('slack', slackB), adapterB],
      ],
      credentials: {
        'slack-a': { slackBotToken: 'fixture-slack-token-a' },
        'slack-b': { slackBotToken: 'fixture-slack-token-b' },
      },
    })
    await initializeFromResolver(reader)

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

  it('claims for a channel with Slack settings and not for one with only a stored list', async () => {
    const listOnly: CommunicationChannelCRD = {
      name: 'slack-list-only',
      namespace: 'channels',
      spec: { hostRef: 'chatllm', slack: slackA.spec.slack },
    }
    const { reader, notificationDeliveryClient } = readerFor({
      channels: [listOnly, slackA],
      adapters: [
        [adapterKeyFor('slack', listOnly), makeSlackAdapter('T999')],
        [adapterKeyFor('slack', slackA), makeSlackAdapter('T123')],
      ],
      credentials: {
        'slack-list-only': { slackBotToken: 'fixture-slack-token-list-only' },
        'slack-a': { slackBotToken: 'fixture-slack-token-a' },
      },
    })
    await initializeFromResolver(reader)

    await reader.pollCycle()

    expect(notificationDeliveryClient.fetchDeliveries.mock.calls).toEqual([
      [
        expect.objectContaining({
          medium: 'slack',
          providerWorkspaceId: 'T123',
          communicationChannelRef: 'channels/slack-a',
        }),
      ],
    ])
  })

  // Security finding (automated review) and a review finding: a CC without an initialized
  // adapter of its own is not polled with the medium's default adapter, which
  // belongs to another CC: for Slack it would claim with another workspace, for
  // Telegram and Teams it would claim the CC's deliveries and send them with
  // another CC's bot. CC B has no adapter key when it has no credentials; it
  // has a key without an initialized adapter when its adapter's connect throws
  // (the bind comes before the connect): its adapter is built by
  // initializeAdapters, as in production, and never stored. After
  // initializeAdapters, CC A's adapter is also the medium's default.
  it.each([
    ['no adapter key', false],
    ['an adapter key that is not initialized', true],
  ] as const)(
    'does not poll a Slack CC with %s under the default adapter workspace',
    async (_label, bindKeyB) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const adapterA = makeSlackAdapter('T123')
      // Loaded after the harness has set the reader's configuration.
      const { SlackAdapter } = await import('../src/channels')
      const connectB = vi
        .spyOn(SlackAdapter.prototype, 'connect')
        .mockRejectedValue(new Error('connect failed'))
      const defaultAdapter = makeSlackAdapter('T-DEFAULT')
      const { reader, notificationDeliveryClient } = readerFor({
        channels: [slackA, slackB],
        adapters: [
          [adapterKeyFor('slack', slackA), adapterA],
          ['slack', defaultAdapter],
        ],
        credentials: {
          'slack-a': { slackBotToken: 'fixture-slack-token-a' },
          ...(bindKeyB ? { 'slack-b': { slackBotToken: 'fixture-slack-token-b' } } : {}),
        },
      })
      if (bindKeyB) {
        await expect(initializeFromResolver(reader)).rejects.toThrow('connect failed')
      } else {
        await initializeFromResolver(reader)
      }
      expect(connectB).toHaveBeenCalledTimes(bindKeyB ? 1 : 0)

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

  // The same rule for Telegram and Teams, through the real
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
      teamsSettings: { appId: 'app-a', tenantId: 'tenant-1' },
      teams: [{ channelId: '19:room-a@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }
  const teamsB: CommunicationChannelCRD = {
    name: 'teams-b',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teamsSettings: { appId: 'app-b', tenantId: 'tenant-1' },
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
    'does not poll a $medium CC with $label through the default adapter',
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
      // Loaded after the harness has set the reader's configuration.
      const { TeamsAdapter, TelegramAdapter } = await import('../src/channels')
      const connectB = vi
        .spyOn(
          (medium === 'telegram' ? TelegramAdapter : TeamsAdapter).prototype as ChannelAdapter,
          'connect'
        )
        .mockRejectedValue(new Error('connect failed'))
      const defaultAdapter = plainAdapter(medium)
      const credentialFor = (suffix: string): ResolvedCredentials =>
        medium === 'telegram'
          ? { telegramBotToken: `fixture-telegram-token-${suffix}` }
          : { teamsAppPassword: `fixture-teams-password-${suffix}` }
      const { reader, notificationDeliveryClient } = readerFor({
        channels: [channelA, channelB],
        adapters: [
          [adapterKeyFor(medium, channelA), adapterA],
          [medium, defaultAdapter],
        ],
        credentials: {
          [channelA.name]: credentialFor('a'),
          ...(bindKeyB ? { [channelB.name]: credentialFor('b') } : {}),
        },
      })
      if (bindKeyB) {
        await expect(initializeFromResolver(reader)).rejects.toThrow('connect failed')
      } else {
        await initializeFromResolver(reader)
      }
      expect(connectB).toHaveBeenCalledTimes(bindKeyB ? 1 : 0)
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
        medium: string
        providerChannelIds: string[]
        communicationChannelRef?: string
      }) =>
        medium === 'teams'
          ? claim.communicationChannelRef === `channels/${channelB.name}`
            ? [deliveryB]
            : []
          : claim.providerChannelIds.includes(providerChannelB)
            ? [deliveryB]
            : []) as never)

      await reader.pollCycle()

      // Witness: CC A was polled once, with its own group.
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(1)
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith(
        medium === 'teams'
          ? {
              medium,
              providerChannelIds: [],
              providerWorkspaceId,
              communicationChannelRef: `channels/${channelA.name}`,
              hostRef: 'chatllm',
              limit: expect.any(Number),
            }
          : {
              medium,
              providerChannelIds: [providerChannelA],
              providerWorkspaceId,
              hostRef: 'chatllm',
              limit: expect.any(Number),
            }
      )
      expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
        expect.objectContaining({
          medium,
          communicationChannel: `channels/${channelB.name}`,
          message: 'CommunicationChannel has no initialized adapter of its own',
        }),
      ])
      expect(notificationDeliveryClient.fetchDeliveries).not.toHaveBeenCalledWith(
        medium === 'teams'
          ? expect.objectContaining({ communicationChannelRef: `channels/${channelB.name}` })
          : expect.objectContaining({ providerChannelIds: [providerChannelB] })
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

describe('workflow approval poll targets', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function slackChannel(name: string): CommunicationChannelCRD {
    return {
      name,
      namespace: 'channels',
      spec: { hostRef: 'chatllm', slackSettings: { botHandle: `bot-${name}` } },
    }
  }
  const telegramNoToken: CommunicationChannelCRD = {
    name: 'telegram-no-token',
    namespace: 'channels',
    spec: { hostRef: 'chatllm', telegram: [{ channelId: 'chat-x', userIds: ['123456'] }] },
  }
  const teamsNoPassword: CommunicationChannelCRD = {
    name: 'teams-no-password',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teamsSettings: { appId: 'app-x', tenantId: 'tenant-1' },
      teams: [{ channelId: '19:room-x@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }

  function deliveryClient() {
    return {
      fetchDeliveries: vi.fn(async (_claim: unknown): Promise<NotificationDelivery[]> => []),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
  }

  function slackClaim(name: string, team: string) {
    return {
      medium: 'slack',
      providerChannelIds: [],
      providerWorkspaceId: team,
      communicationChannelRef: `channels/${name}`,
      hostRef: 'chatllm',
      limit: expect.any(Number),
    }
  }

  it('a channel without credentials is logged once and never polled', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const slackOk = slackChannel('slack-ok')
    const slackNoToken = slackChannel('slack-no-token')
    const client = deliveryClient()
    const reader = readerWithCredentials(
      {
        rpcClient: makeRpcClient(),
        notificationDeliveryClient: client,
        adapters: new Map([[adapterKeyFor('slack', slackOk), makeSlackAdapter('T123')]]),
        channels: [slackOk, slackNoToken, telegramNoToken, teamsNoPassword],
      },
      { 'slack-ok': { slackBotToken: 'fixture-slack-token' } }
    )

    await initializeFromResolver(reader)
    await reader.pollCycle()
    await reader.pollCycle()

    // Witness: the sibling channel with credentials is claimed in each cycle.
    expect(client.fetchDeliveries).toHaveBeenCalledTimes(2)
    expect(client.fetchDeliveries).toHaveBeenNthCalledWith(1, slackClaim('slack-ok', 'T123'))
    expect(client.fetchDeliveries).toHaveBeenNthCalledWith(2, slackClaim('slack-ok', 'T123'))
    expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
      expect.objectContaining({
        medium: 'telegram',
        communicationChannel: 'channels/telegram-no-token',
        message: 'CommunicationChannel has no initialized adapter of its own',
      }),
      expect.objectContaining({
        medium: 'slack',
        communicationChannel: 'channels/slack-no-token',
        message: 'CommunicationChannel has no initialized adapter of its own',
      }),
      expect.objectContaining({
        medium: 'teams',
        communicationChannel: 'channels/teams-no-password',
        message: 'CommunicationChannel has no initialized adapter of its own',
      }),
    ])

    // No channel connected at all: initializeAdapters returns at its "no
    // adapter connected" check and still logs each excluded channel once.
    warnSpy.mockClear()
    const unconnectedClient = deliveryClient()
    const unconnected = readerWithCredentials(
      {
        rpcClient: makeRpcClient(),
        notificationDeliveryClient: unconnectedClient,
        channels: [slackNoToken, telegramNoToken],
      },
      {}
    )

    await initializeFromResolver(unconnected)
    await unconnected.pollCycle()
    await unconnected.pollCycle()

    // Witness: the run reached the "no adapter connected" return.
    expect(
      warnSpy.mock.calls.filter(call =>
        String(call[0]).startsWith('[Main] No channel adapters connected')
      )
    ).toHaveLength(1)
    expect(unconnectedClient.fetchDeliveries).toHaveBeenCalledTimes(0)
    expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
      expect.objectContaining({
        medium: 'telegram',
        communicationChannel: 'channels/telegram-no-token',
        message: 'CommunicationChannel has no initialized adapter of its own',
      }),
      expect.objectContaining({
        medium: 'slack',
        communicationChannel: 'channels/slack-no-token',
        message: 'CommunicationChannel has no initialized adapter of its own',
      }),
    ])
  })

  it('a Slack channel whose auth.test failed is logged once and never polled', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const slackOk = slackChannel('slack-ok')
    const slackFailed = slackChannel('slack-failed')
    const slackBlankTeam = slackChannel('slack-blank-team')
    const failedAdapter = makeSlackAdapter(null)
    const blankTeamAdapter = makeSlackAdapter('')
    const client = deliveryClient()
    const reader = readerWithCredentials(
      {
        rpcClient: makeRpcClient(),
        notificationDeliveryClient: client,
        adapters: new Map<string, ChannelAdapter>([
          [adapterKeyFor('slack', slackOk), makeSlackAdapter('T123')],
          [adapterKeyFor('slack', slackFailed), failedAdapter],
          [adapterKeyFor('slack', slackBlankTeam), blankTeamAdapter],
        ]),
        channels: [slackOk, slackFailed, slackBlankTeam],
      },
      {
        'slack-ok': { slackBotToken: 'fixture-slack-token-ok' },
        'slack-failed': { slackBotToken: 'fixture-slack-token-failed' },
        'slack-blank-team': { slackBotToken: 'fixture-slack-token-blank' },
      }
    )

    await initializeFromResolver(reader)
    await reader.pollCycle()
    await reader.pollCycle()

    // Witness: the sibling channel is claimed in both cycles, and the excluded
    // channels' adapters were connected and asked for their team once.
    expect(client.fetchDeliveries).toHaveBeenCalledTimes(2)
    expect(client.fetchDeliveries).toHaveBeenNthCalledWith(1, slackClaim('slack-ok', 'T123'))
    expect(client.fetchDeliveries).toHaveBeenNthCalledWith(2, slackClaim('slack-ok', 'T123'))
    expect(failedAdapter.connect).toHaveBeenCalledTimes(1)
    expect(blankTeamAdapter.connect).toHaveBeenCalledTimes(1)
    expect(failedAdapter.connectedTeamId).toHaveBeenCalledTimes(1)
    expect(blankTeamAdapter.connectedTeamId).toHaveBeenCalledTimes(1)
    expect(structuredLogLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
      expect.objectContaining({
        medium: 'slack',
        communicationChannel: 'channels/slack-failed',
        message: 'Slack adapter has no auth.test team_id',
      }),
      expect.objectContaining({
        medium: 'slack',
        communicationChannel: 'channels/slack-blank-team',
        message: 'Slack adapter has no auth.test team_id',
      }),
    ])
  })

  it('a shutdown during a poll stops the poll before the next channel', async () => {
    const slackFirst = slackChannel('slack-first')
    const slackSecond = slackChannel('slack-second')
    const client = deliveryClient()
    let releaseFirstFetch: (deliveries: NotificationDelivery[]) => void = () => {
      throw new Error('the first fetch was not started')
    }
    let markFirstFetchStarted: () => void = () => undefined
    const firstFetchStarted = new Promise<void>(resolve => {
      markFirstFetchStarted = resolve
    })
    client.fetchDeliveries.mockImplementationOnce(
      () =>
        new Promise<NotificationDelivery[]>(resolve => {
          releaseFirstFetch = resolve
          markFirstFetchStarted()
        })
    )
    const reader = readerWithCredentials(
      {
        rpcClient: makeRpcClient(),
        notificationDeliveryClient: client,
        adapters: new Map([
          [adapterKeyFor('slack', slackFirst), makeSlackAdapter('T123')],
          [adapterKeyFor('slack', slackSecond), makeSlackAdapter('T456')],
        ]),
        channels: [slackFirst, slackSecond],
      },
      {
        'slack-first': { slackBotToken: 'fixture-slack-token-first' },
        'slack-second': { slackBotToken: 'fixture-slack-token-second' },
      }
    )
    await initializeFromResolver(reader)

    const poll = reader.pollCycle()
    await firstFetchStarted
    // Witness: the first channel's claim is in flight when the shutdown starts.
    expect(client.fetchDeliveries).toHaveBeenCalledTimes(1)
    expect(client.fetchDeliveries).toHaveBeenCalledWith(slackClaim('slack-first', 'T123'))

    const shutdown = reader.shutdownAdapters()
    releaseFirstFetch([])
    await poll
    await shutdown

    expect(client.fetchDeliveries).toHaveBeenCalledTimes(1)
    expect(client.fetchDeliveries).not.toHaveBeenCalledWith(
      expect.objectContaining({ communicationChannelRef: 'channels/slack-second' })
    )
  })
})
