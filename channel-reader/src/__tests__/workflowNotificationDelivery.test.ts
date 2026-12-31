import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { TelegramAdapter } from '../channels/telegram'
import type {
  ApprovalRequestedNotificationDelivery,
  NotificationDelivery,
  PluginWorkloadSdkNotificationDelivery,
  WorkflowRunCompletedNotificationDelivery,
} from '../notificationDeliveryClient'
import { telegramWorkflowResultCallbackData } from '../telegramCallbackData'
import type { ChannelAdapter, CommunicationChannelCRD } from '../types'
import { WorkflowApprovalCoordinator } from '../workflowApprovalCoordinator'
import { buildNotificationPollTargets } from '../workflowApprovalProviderChannels'

const WORKFLOW_RUN_ID = '11111111-2222-3333-4444-555555555555'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

function adapter(channelType: 'telegram' | 'slack' | 'teams') {
  const sendMessage = vi.fn(
    async (
      _channelId: string,
      _content: string,
      _replyToMessageId?: string,
      _attachments?: Parameters<ChannelAdapter['sendMessage']>[3],
      _options?: Parameters<ChannelAdapter['sendMessage']>[4]
    ) => 'sent-1'
  )
  return {
    channelType,
    connect: vi.fn(),
    disconnect: vi.fn(),
    fetchMessages: vi.fn(),
    sendMessage,
    editMessage: vi.fn(),
    ...(channelType === 'slack' ? { connectedTeamId: () => 'T123' } : {}),
  } satisfies ChannelAdapter
}

function coordinatorFor(params: {
  delivery: NotificationDelivery
  medium: 'telegram' | 'slack' | 'teams'
  adapter: ChannelAdapter
  /** The setting of the channel. The linked conversation stores the opposite. */
  teamsReplyInThreads?: boolean
}) {
  const notificationDeliveryClient = {
    fetchDeliveries: vi.fn(async () => [params.delivery]),
    acknowledge: vi.fn(),
    fail: vi.fn(),
  }
  const channels: CommunicationChannelCRD[] = [
    {
      name: 'test-channel',
      namespace: 'channels',
      spec: {
        hostRef: 'agent-a',
        telegram:
          params.medium === 'telegram'
            ? [{ channelId: params.delivery.providerChannelId, chatType: 'group' }]
            : [],
        slack:
          params.medium === 'slack'
            ? [
                {
                  channelId: params.delivery.providerChannelId,
                  workspaceId: params.delivery.providerWorkspaceId || 'T123',
                },
              ]
            : [],
        teams:
          params.medium === 'teams'
            ? [
                {
                  channelId: params.delivery.providerChannelId,
                  tenantId: params.delivery.providerWorkspaceId || 'tenant-1',
                  ...(params.teamsReplyInThreads === undefined
                    ? {}
                    : { replyInThreads: !params.teamsReplyInThreads }),
                },
              ]
            : [],
        ...(params.medium === 'teams'
          ? {
              teamsSettings: {
                tenantId: params.delivery.providerWorkspaceId || 'tenant-1',
                ...(params.teamsReplyInThreads === undefined
                  ? {}
                  : { replyInThreads: params.teamsReplyInThreads }),
              },
            }
          : {}),
      },
    },
  ]
  const targets = buildNotificationPollTargets(channels, () => params.adapter)
  const coordinator = new WorkflowApprovalCoordinator({
    rpcClient: { sendWorkflowApprovalDecision: vi.fn(), resolveWorkflowApproval: vi.fn() },
    notificationDeliveryClient,
    getNotificationPollTargets: () => targets,
    getChannels: () => channels,
    sendReply: vi.fn(),
  })
  return { coordinator, notificationDeliveryClient }
}

function completedDelivery(
  overrides: Partial<Omit<WorkflowRunCompletedNotificationDelivery, 'payload'>> & {
    payload?: Partial<WorkflowRunCompletedNotificationDelivery['payload']>
  } = {}
): WorkflowRunCompletedNotificationDelivery {
  const base: WorkflowRunCompletedNotificationDelivery = {
    id: 'delivery-1',
    medium: 'telegram',
    providerUserId: '123456',
    providerChannelId: '-100987',
    attempts: 0,
    eventType: 'workflow.run.completed',
    payload: {
      workflowRunId: WORKFLOW_RUN_ID,
      approvalRequestId: 'approval-1',
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence-package',
      phase: 'Succeeded',
      providerMedium: 'telegram',
      providerChannelId: '-100987',
      hasDownloadableItems: true,
      message: 'legacy artifact copy should not win',
    },
  }
  return {
    ...base,
    ...overrides,
    payload: {
      ...base.payload,
      ...overrides.payload,
    },
  }
}

function approvalDelivery(
  overrides: Partial<Omit<ApprovalRequestedNotificationDelivery, 'payload'>> & {
    payload?: Partial<ApprovalRequestedNotificationDelivery['payload']>
  } = {}
): ApprovalRequestedNotificationDelivery {
  const base: ApprovalRequestedNotificationDelivery = {
    id: 'approval-delivery-1',
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    attempts: 0,
    eventType: 'approval.requested',
    payload: {
      approvalRequestId: '99999999-8888-7777-6666-555555555555',
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence-package',
      title: 'Approve workflow trigger for due-diligence-package',
      body: 'Approval requested for workflow due-diligence-package.',
    },
  }
  return {
    ...base,
    ...overrides,
    payload: { ...base.payload, ...overrides.payload },
  }
}

function sdkDelivery(
  overrides: Partial<Omit<PluginWorkloadSdkNotificationDelivery, 'payload'>> & {
    payload?: Partial<PluginWorkloadSdkNotificationDelivery['payload']>
  } = {}
): PluginWorkloadSdkNotificationDelivery {
  const base: PluginWorkloadSdkNotificationDelivery = {
    id: 'sdk-delivery-1',
    medium: 'telegram',
    providerUserId: '424242',
    providerChannelId: '424242',
    providerWorkspaceId: null,
    attempts: 1,
    eventType: 'plugin_workload_sdk.notification',
    payload: {
      notificationId: 'invocation-1',
      origin: 'plugin_workload_sdk',
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'sdk-recipe',
      callerRef: 'sdk-caller',
      eventType: 'lead.followup.due',
      title: 'Follow up',
      body: 'Lead is due today',
    },
  }
  return {
    ...base,
    ...overrides,
    payload: { ...base.payload, ...overrides.payload },
  }
}

describe('WorkflowApprovalCoordinator — plugin_workload_sdk.notification poll→send→ack (S6)', () => {
  it("formats, sends, and acknowledges an SDK notification through the channel's bound adapter", async () => {
    const telegram = adapter('telegram')
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: sdkDelivery(),
      medium: 'telegram',
      adapter: telegram,
    })

    await coordinator.pollNotifications()

    // Verbatim title/body (formatter contract) — no approval/Desktop copy.
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '424242',
      'Follow up\nLead is due today',
      undefined,
      undefined,
      { runId: 'sdk-delivery-1' }
    )
    // The ack that the terminal-service fix now actually matches in the DB.
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith(
      'sdk-delivery-1',
      expect.objectContaining({
        medium: 'telegram',
        providerUserId: '424242',
        providerChannelId: '424242',
        hostRef: 'agent-a',
      })
    )
    expect(notificationDeliveryClient.fail).not.toHaveBeenCalled()
  })

  it('sends Slack markup in an SDK notification as escaped text', async () => {
    const slack = adapter('slack')
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: sdkDelivery({
        medium: 'slack',
        providerUserId: 'U424242',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C424242',
        payload: {
          title: '<!channel> deploy',
          body: 'see <https://example.invalid|docs> & ping <@U123>',
        },
      }),
      medium: 'slack',
      adapter: slack,
    })

    await coordinator.pollNotifications()

    expect(slack.sendMessage).toHaveBeenCalledTimes(1)
    expect(slack.sendMessage.mock.calls[0]?.[0]).toBe('C424242')
    expect(slack.sendMessage.mock.calls[0]?.[1]).toBe(
      '&lt;!channel&gt; deploy\nsee &lt;https://example.invalid|docs&gt; &amp; ping &lt;@U123&gt;'
    )
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith(
      'sdk-delivery-1',
      expect.objectContaining({ medium: 'slack', providerChannelId: 'C424242' })
    )
  })

  it('PB-R2-TEAMS: sends a Teams SDK notification as a plain-text card and acknowledges it', async () => {
    const teams = adapter('teams')
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: sdkDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
      }),
      medium: 'teams',
      adapter: teams,
    })

    await coordinator.pollNotifications()

    expect(teams.sendMessage).toHaveBeenCalledTimes(1)
    expect(teams.sendMessage).toHaveBeenCalledWith(
      '19:channel-1@thread.tacv2',
      'Follow up\nLead is due today',
      undefined,
      undefined,
      { teamsPlainText: true, runId: 'sdk-delivery-1' }
    )
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith(
      'sdk-delivery-1',
      expect.objectContaining({
        medium: 'teams',
        providerChannelId: '19:channel-1@thread.tacv2',
      })
    )
  })

  it('records a delivery failure (not an ack) when the channel send throws', async () => {
    const telegram = adapter('telegram')
    telegram.sendMessage = vi.fn(async () => {
      throw new Error('telegram send failed')
    })
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: sdkDelivery(),
      medium: 'telegram',
      adapter: telegram,
    })

    await coordinator.pollNotifications()

    expect(notificationDeliveryClient.fail).toHaveBeenCalledWith(
      'sdk-delivery-1',
      expect.objectContaining({ medium: 'telegram', hostRef: 'agent-a' })
    )
    expect(notificationDeliveryClient.acknowledge).not.toHaveBeenCalled()
  })

  it('records a failure, not an ack, when the Telegram bot is not connected', async () => {
    // A real adapter that was never connected: its bot is null, as after the
    // long-poll stops. Without a runId it would return quietly.
    const telegram = new TelegramAdapter()
    const sendMessage = vi.spyOn(telegram, 'sendMessage')
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: sdkDelivery(),
      medium: 'telegram',
      adapter: telegram,
    })

    await coordinator.pollNotifications()

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(
      '424242',
      'Follow up\nLead is due today',
      undefined,
      undefined,
      expect.objectContaining({ runId: 'sdk-delivery-1' })
    )
    expect(notificationDeliveryClient.fail).toHaveBeenCalledWith(
      'sdk-delivery-1',
      expect.objectContaining({ medium: 'telegram', hostRef: 'agent-a' })
    )
    expect(notificationDeliveryClient.acknowledge).not.toHaveBeenCalled()
  })
})

describe('WorkflowApprovalCoordinator notification delivery', () => {
  it('renders Slack approve and deny buttons with workflow route and channel alias', async () => {
    const slack = adapter('slack')
    const { coordinator } = coordinatorFor({
      delivery: approvalDelivery(),
      medium: 'slack',
      adapter: slack,
    })
    const channelAlias = createHash('sha256')
      .update('channels/test-channel')
      .digest('hex')
      .slice(0, 16)

    await coordinator.pollNotifications()

    const sendOptions = slack.sendMessage.mock.calls[0]?.[4]
    expect(slack.sendMessage).toHaveBeenCalledWith(
      'C123',
      'Approve workflow due-diligence-package?',
      undefined,
      undefined,
      expect.any(Object)
    )
    expect(sendOptions?.slackBlocks).toEqual([
      {
        type: 'section',
        block_id: 'evenfire_notice:approval_requested',
        text: {
          type: 'mrkdwn',
          text: 'Approve workflow due-diligence-package?',
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'workflow_approval_approve',
            text: { type: 'plain_text', text: 'Approve' },
            value:
              'approve:99999999-8888-7777-6666-555555555555:' +
              `sandbox-recipes/due-diligence-package:${channelAlias}`,
            style: 'primary',
          },
          {
            type: 'button',
            action_id: 'workflow_approval_deny',
            text: { type: 'plain_text', text: 'Deny' },
            value:
              'deny:99999999-8888-7777-6666-555555555555:' +
              `sandbox-recipes/due-diligence-package:${channelAlias}`,
            style: 'danger',
          },
        ],
      },
    ])
  })

  it('renders Teams approve and deny buttons with workflow route and channel alias', async () => {
    const teams = adapter('teams')
    const { coordinator } = coordinatorFor({
      delivery: approvalDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        payload: {
          ...approvalDelivery().payload,
        },
      }),
      medium: 'teams',
      adapter: teams,
    })
    const channelAlias = createHash('sha256')
      .update('channels/test-channel')
      .digest('hex')
      .slice(0, 16)

    await coordinator.pollNotifications()

    const sendOptions = teams.sendMessage.mock.calls[0]?.[4]
    expect(teams.sendMessage).toHaveBeenCalledWith(
      '19:channel-1@thread.tacv2',
      'Approve workflow due-diligence-package?',
      undefined,
      undefined,
      expect.any(Object)
    )
    expect(sendOptions?.teamsActions).toEqual([
      {
        title: 'Approve',
        value:
          'approve:99999999-8888-7777-6666-555555555555:' +
          `sandbox-recipes/due-diligence-package:${channelAlias}`,
        style: 'positive',
      },
      {
        title: 'Deny',
        value:
          'deny:99999999-8888-7777-6666-555555555555:' +
          `sandbox-recipes/due-diligence-package:${channelAlias}`,
        style: 'destructive',
      },
    ])
  })

  it('delivers Teams workflow approvals in the source thread by default', async () => {
    const teams = adapter('teams')
    const conversationId = '19:channel-1@thread.tacv2;messageid=root-post-1'
    const { coordinator } = coordinatorFor({
      delivery: approvalDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        payload: {
          metadata: {
            workflowTrigger: {
              conversationId,
              providerBinding: {
                medium: 'teams',
                providerChannelId: '19:channel-1@thread.tacv2',
                providerWorkspaceId: 'tenant-1',
                providerThreadId: 'root-post-1',
              },
            },
          },
        },
      }),
      medium: 'teams',
      adapter: teams,
    })

    await coordinator.pollNotifications()

    expect(teams.sendMessage).toHaveBeenCalledWith(
      conversationId,
      expect.any(String),
      'root-post-1',
      undefined,
      expect.any(Object)
    )
  })

  /**
   * D16-T3 (X707; R135, R741): the `workflowTrigger` that mcp-host's trigger tool
   * emits for a Teams personal chat, copied from the D16-T2 run of
   * `mcp-host/src/workflow/__tests__/callerContextReplyThread.test.ts`.
   */
  const TEAMS_PERSONAL_CHAT_WORKFLOW_TRIGGER = {
    namespace: 'sandbox-recipes',
    name: 'due-diligence',
    caller: 'sandbox-recipes/source-recipe',
    requesterUserId: '00000000-0000-4000-8000-000000000001',
    conversationId: 'personal-conversation-1',
    providerBinding: {
      medium: 'teams',
      providerChannelId: 'personal-conversation-1',
      providerWorkspaceId: 'tenant-1',
      providerThreadId: 'chat-reply-1',
    },
  } as const

  it('D16-T3: replies to the source message of a Teams personal chat approval', async () => {
    const teams = adapter('teams')
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: approvalDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'personal-conversation-1',
        payload: { metadata: { workflowTrigger: TEAMS_PERSONAL_CHAT_WORKFLOW_TRIGGER } },
      }),
      medium: 'teams',
      adapter: teams,
    })

    await coordinator.pollNotifications()

    expect(teams.sendMessage).toHaveBeenCalledTimes(1)
    expect(teams.sendMessage).toHaveBeenCalledWith(
      'personal-conversation-1',
      'Approve workflow due-diligence-package?',
      'chat-reply-1',
      undefined,
      expect.any(Object)
    )
    // Witness: the delivery completed.
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledTimes(1)
  })

  it('D16-T3: replies to the source message of a Teams personal chat completion', async () => {
    const teams = adapter('teams')
    const workflowTrigger = TEAMS_PERSONAL_CHAT_WORKFLOW_TRIGGER
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: completedDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'personal-conversation-1',
        // Built as control-api/src/db.ts builds it from the approval's workflowTrigger.
        payload: {
          providerMedium: workflowTrigger.providerBinding.medium,
          providerChannelId: workflowTrigger.providerBinding.providerChannelId,
          providerWorkspaceId: workflowTrigger.providerBinding.providerWorkspaceId,
          providerConversationId: workflowTrigger.conversationId,
          providerThreadId: workflowTrigger.providerBinding.providerThreadId,
        },
      }),
      medium: 'teams',
      adapter: teams,
    })

    await coordinator.pollNotifications()

    expect(teams.sendMessage).toHaveBeenCalledTimes(1)
    expect(teams.sendMessage).toHaveBeenCalledWith(
      'personal-conversation-1',
      expect.any(String),
      'chat-reply-1',
      undefined,
      expect.any(Object)
    )
    // Witness: the delivery completed.
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledTimes(1)
  })

  // The `workflowTrigger` of the approval request that mcp-host's trigger tool emits
  // for a Teams channel message, pinned by
  // `mcp-host/src/workflow/__tests__/callerContextReplyThread.test.ts`: a message
  // answered at the top level carries no `providerThreadId`.
  const TEAMS_CHANNEL_ID = '19:channel-1@thread.tacv2'
  const teamsChannelTrigger = (root?: string) => ({
    namespace: 'sandbox-recipes',
    name: 'due-diligence',
    caller: 'sandbox-recipes/source-recipe',
    requesterUserId: '00000000-0000-4000-8000-000000000001',
    conversationId: root ? `${TEAMS_CHANNEL_ID};messageid=${root}` : TEAMS_CHANNEL_ID,
    providerBinding: {
      medium: 'teams' as const,
      providerChannelId: TEAMS_CHANNEL_ID,
      providerWorkspaceId: 'tenant-1',
      ...(root ? { providerThreadId: root } : {}),
      communicationChannelRef: 'channels/test-channel',
    },
  })

  describe.each([
    ['a thread', 'root-post-1', `${TEAMS_CHANNEL_ID};messageid=root-post-1`, 'root-post-1'],
    ['the top level', undefined, TEAMS_CHANNEL_ID, undefined],
  ])('teams place: a run answered in %s', (_place, root, conversation, replyTo) => {
    const identity = {
      medium: 'teams' as const,
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: TEAMS_CHANNEL_ID,
    }
    const trigger = teamsChannelTrigger(root)
    const deliveries: Array<[string, NotificationDelivery]> = [
      [
        'approval request',
        approvalDelivery({ ...identity, payload: { metadata: { workflowTrigger: trigger } } }),
      ],
      [
        'result',
        completedDelivery({
          ...identity,
          // Built as control-api/src/db.ts builds it from the approval's workflowTrigger.
          payload: {
            providerMedium: 'teams',
            providerChannelId: TEAMS_CHANNEL_ID,
            providerWorkspaceId: 'tenant-1',
            providerConversationId: trigger.conversationId,
            ...(root ? { providerThreadId: root } : {}),
          },
        }),
      ],
    ]

    it.each(
      deliveries.flatMap(([name, delivery]) =>
        [true, false, undefined].map(setting => [name, setting, delivery] as const)
      )
    )('gets its %s there with the setting at %s', async (_name, setting, delivery) => {
      const teams = adapter('teams')
      const { coordinator, notificationDeliveryClient } = coordinatorFor({
        delivery,
        medium: 'teams',
        adapter: teams,
        ...(setting === undefined ? {} : { teamsReplyInThreads: setting }),
      })

      await coordinator.pollNotifications()

      expect(teams.sendMessage.mock.calls.map(call => [call[0], call[2]])).toEqual([
        [conversation, replyTo],
      ])
      expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledTimes(1)
    })
  })

  it('routes notifications through the adapter for the owning CommunicationChannel', async () => {
    const first = adapter('telegram')
    const second = adapter('telegram')
    const delivery = sdkDelivery({ providerChannelId: 'chat-b' })
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async (params: { providerChannelIds: string[] }) =>
        params.providerChannelIds.includes('chat-b') ? [delivery] : []
      ),
      acknowledge: vi.fn(),
      fail: vi.fn(),
    }
    const channels: CommunicationChannelCRD[] = [
      {
        name: 'cc-first',
        namespace: 'channels',
        spec: {
          hostRef: 'agent-a',
          telegram: [{ channelId: 'chat-a', chatType: 'private' }],
        },
      },
      {
        name: 'cc-second',
        namespace: 'channels',
        spec: {
          hostRef: 'agent-a',
          telegram: [{ channelId: 'chat-b', chatType: 'private' }],
        },
      },
    ]
    const targets = buildNotificationPollTargets(channels, (_medium, channelRef) =>
      channelRef.name === 'cc-first' ? first : channelRef.name === 'cc-second' ? second : undefined
    )
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: { sendWorkflowApprovalDecision: vi.fn(), resolveWorkflowApproval: vi.fn() },
      notificationDeliveryClient,
      getNotificationPollTargets: () => targets,
      getChannels: () => channels,
      sendReply: vi.fn(),
    })

    await coordinator.pollNotifications()

    expect(second.sendMessage).toHaveBeenCalledWith(
      'chat-b',
      'Follow up\nLead is due today',
      undefined,
      undefined,
      { runId: 'sdk-delivery-1' }
    )
    expect(first.sendMessage).not.toHaveBeenCalled()
  })

  it('a CC with no adapter of its own gets no deliveries fetched', async () => {
    const boundAdapter = adapter('telegram')
    const deliveryA = sdkDelivery({ id: 'delivery-a', providerChannelId: 'chat-a' })
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async (params: { providerChannelIds: string[] }) =>
        params.providerChannelIds.includes('chat-a') ? [deliveryA] : []
      ),
      acknowledge: vi.fn(),
      fail: vi.fn(),
    }
    const channels: CommunicationChannelCRD[] = [
      {
        name: 'c-a',
        namespace: 'channels',
        spec: { hostRef: 'agent-a', telegram: [{ channelId: 'chat-a', chatType: 'group' }] },
      },
      {
        name: 'c-b',
        namespace: 'channels',
        spec: { hostRef: 'agent-a', telegram: [{ channelId: 'chat-b', chatType: 'group' }] },
      },
    ]
    const getBoundAdapterForChannel = vi.fn(
      (_medium: 'telegram' | 'slack' | 'teams', channelRef: { namespace: string; name: string }) =>
        channelRef.name === 'c-a' ? boundAdapter : undefined
    )
    const targets = buildNotificationPollTargets(channels, getBoundAdapterForChannel)
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: { sendWorkflowApprovalDecision: vi.fn(), resolveWorkflowApproval: vi.fn() },
      notificationDeliveryClient,
      getNotificationPollTargets: () => targets,
      getChannels: () => channels,
      sendReply: vi.fn(),
    })
    await coordinator.pollNotifications()
    await coordinator.pollNotifications()

    const fetchedChannelIds = notificationDeliveryClient.fetchDeliveries.mock.calls.map(
      ([params]) => params.providerChannelIds
    )
    expect(fetchedChannelIds).toEqual([['chat-a'], ['chat-a']])
    expect(fetchedChannelIds.flat()).not.toContain('chat-b')
    expect(boundAdapter.sendMessage).toHaveBeenCalledTimes(2)
    for (const call of boundAdapter.sendMessage.mock.calls) {
      expect(call[0]).toBe('chat-a')
    }
    for (const name of ['c-a', 'c-b']) {
      expect(getBoundAdapterForChannel).toHaveBeenCalledWith('telegram', {
        namespace: 'channels',
        name,
      })
    }
  })

  it('mentions the verified Telegram actor in shared chats with safe HTML', async () => {
    const telegram = adapter('telegram')
    const { coordinator, notificationDeliveryClient } = coordinatorFor({
      delivery: completedDelivery(),
      medium: 'telegram',
      adapter: telegram,
    })

    await coordinator.pollNotifications()

    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '-100987',
      '<a href="tg://user?id=123456">User</a> Workflow due-diligence-package completed. Results are ready for the verified user.',
      undefined,
      undefined,
      {
        parseMode: 'telegram-html',
        telegramInlineKeyboard: [
          [
            {
              text: 'Download result',
              callbackData: telegramWorkflowResultCallbackData(WORKFLOW_RUN_ID),
            },
          ],
        ],
        runId: 'delivery-1',
      }
    )
    expect(String(telegram.sendMessage.mock.calls[0]?.[1] || '')).not.toContain('Desktop')
    expect(String(telegram.sendMessage.mock.calls[0]?.[1] || '')).not.toContain(
      'receive the artifact'
    )
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith(
      'delivery-1',
      expect.objectContaining({
        providerUserId: '123456',
        providerChannelId: '-100987',
        hostRef: 'agent-a',
      })
    )
    expect(notificationDeliveryClient.fail).not.toHaveBeenCalled()
  })

  it('does not mention Telegram private chats', async () => {
    const telegram = adapter('telegram')
    const { coordinator } = coordinatorFor({
      delivery: completedDelivery({
        providerUserId: '123456',
        providerChannelId: '123456',
        payload: {
          ...completedDelivery().payload,
          providerChannelId: '123456',
        },
      }),
      medium: 'telegram',
      adapter: telegram,
    })

    await coordinator.pollNotifications()

    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '123456',
      'Workflow due-diligence-package completed. Results are ready.',
      undefined,
      undefined,
      {
        telegramInlineKeyboard: [
          [
            {
              text: 'Download result',
              callbackData: telegramWorkflowResultCallbackData(WORKFLOW_RUN_ID),
            },
          ],
        ],
        runId: 'delivery-1',
      }
    )
  })

  it('keeps Telegram result buttons independent of recipe-name length', async () => {
    const telegram = adapter('telegram')
    const longRecipeName = 'due-diligence-' + 'x'.repeat(60)
    const { coordinator } = coordinatorFor({
      delivery: completedDelivery({
        payload: {
          ...completedDelivery().payload,
          recipeName: longRecipeName,
        },
      }),
      medium: 'telegram',
      adapter: telegram,
    })

    await coordinator.pollNotifications()

    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '-100987',
      '<a href="tg://user?id=123456">User</a> Workflow ' +
        longRecipeName +
        ' completed. Results are ready for the verified user.',
      undefined,
      undefined,
      {
        parseMode: 'telegram-html',
        telegramInlineKeyboard: [
          [
            {
              text: 'Download result',
              callbackData: telegramWorkflowResultCallbackData(WORKFLOW_RUN_ID),
            },
          ],
        ],
        runId: 'delivery-1',
      }
    )
  })

  it('mentions Slack users in shared channels without Desktop copy', async () => {
    const slack = adapter('slack')
    const { coordinator } = coordinatorFor({
      delivery: completedDelivery({
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        payload: {
          ...completedDelivery().payload,
          providerMedium: 'slack',
          providerWorkspaceId: 'T123',
          providerChannelId: 'C123',
        },
      }),
      medium: 'slack',
      adapter: slack,
    })

    await coordinator.pollNotifications()

    expect(slack.sendMessage).toHaveBeenCalledWith(
      'C123',
      '<@U123> Workflow due-diligence-package completed. Results are ready for the verified user.',
      undefined,
      undefined,
      {
        slackBlocks: [
          {
            type: 'section',
            block_id: 'evenfire_notice:workflow_run_completed',
            text: {
              type: 'mrkdwn',
              text: '<@U123> Workflow due-diligence-package completed. Results are ready for the verified user.',
            },
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                action_id: 'workflow_result_download',
                text: { type: 'plain_text', text: 'Download result' },
                value: `workflow_result_run:${WORKFLOW_RUN_ID}`,
              },
            ],
          },
        ],
        runId: 'delivery-1',
      }
    )
  })

  it('renders Teams workflow result download buttons', async () => {
    const teams = adapter('teams')
    const conversationId = '19:channel-1@thread.tacv2;messageid=root-post-1'
    const { coordinator } = coordinatorFor({
      delivery: completedDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        payload: {
          ...completedDelivery().payload,
          providerMedium: 'teams',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: '19:channel-1@thread.tacv2',
          providerConversationId: conversationId,
          providerThreadId: 'root-post-1',
        },
      }),
      medium: 'teams',
      adapter: teams,
    })

    await coordinator.pollNotifications()

    expect(teams.sendMessage).toHaveBeenCalledWith(
      conversationId,
      'Verified user Workflow due-diligence-package completed. Results are ready for the verified user.',
      'root-post-1',
      undefined,
      {
        teamsActions: [
          { title: 'Download result', value: `workflow_result_run:${WORKFLOW_RUN_ID}` },
        ],
        runId: 'delivery-1',
      }
    )
  })

  it('omits Teams workflow result download buttons when completion has no downloadable items', async () => {
    const teams = adapter('teams')
    const conversationId = '19:channel-1@thread.tacv2;messageid=root-post-1'
    const { coordinator } = coordinatorFor({
      delivery: completedDelivery({
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        payload: {
          ...completedDelivery().payload,
          providerMedium: 'teams',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: '19:channel-1@thread.tacv2',
          providerConversationId: conversationId,
          providerThreadId: 'root-post-1',
          hasDownloadableItems: false,
        },
      }),
      medium: 'teams',
      adapter: teams,
    })

    await coordinator.pollNotifications()

    expect(teams.sendMessage).toHaveBeenCalledWith(
      conversationId,
      'Verified user Workflow due-diligence-package completed.',
      'root-post-1',
      undefined,
      { runId: 'delivery-1' }
    )
  })

  it('does not render malformed Slack provider user ids as mentions', async () => {
    const slack = adapter('slack')
    const { coordinator } = coordinatorFor({
      delivery: completedDelivery({
        medium: 'slack',
        providerUserId: '<!channel>',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        payload: {
          ...completedDelivery().payload,
          providerMedium: 'slack',
          providerWorkspaceId: 'T123',
          providerChannelId: 'C123',
        },
      }),
      medium: 'slack',
      adapter: slack,
    })

    await coordinator.pollNotifications()

    const content = String(slack.sendMessage.mock.calls[0]?.[1] || '')
    expect(content).toContain(
      'Verified user Workflow due-diligence-package completed. Results are ready for the verified user.'
    )
    expect(content).not.toContain('<!channel>')
    expect(content).not.toContain('<@')
  })
})

describe('WorkflowApprovalCoordinator poll targets', () => {
  /** The structured lines logCaughtError wrote through `spy` with message `msg`. */
  function structuredLines(
    spy: { mock: { calls: unknown[][] } },
    msg: string
  ): Array<Record<string, unknown>> {
    return spy.mock.calls
      .map(call => {
        try {
          return JSON.parse(String(call[0])) as Record<string, unknown>
        } catch {
          return null
        }
      })
      .filter((line): line is Record<string, unknown> => line !== null && line.msg === msg)
  }

  it('claims Telegram by chat list and Teams by channel ref and tenant, and a failed fetch does not stop the next channel', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const telegram = adapter('telegram')
      const teams = adapter('teams')
      const channels: CommunicationChannelCRD[] = [
        {
          name: 'cc-teams',
          namespace: 'channels',
          spec: {
            hostRef: 'agent-a',
            teamsSettings: { tenantId: 'tenant-1' },
            teams: [{ channelId: '19:room-1@thread.tacv2', tenantId: 'tenant-9' }],
          },
        },
        {
          name: 'cc-telegram',
          namespace: 'channels',
          spec: {
            hostRef: 'agent-a',
            telegram: [
              { channelId: 'chat-a', chatType: 'private' },
              { channelId: 'chat-b', chatType: 'group' },
            ],
          },
        },
      ]
      let fetchFailures = 0
      const notificationDeliveryClient = {
        fetchDeliveries: vi.fn(async (params: { medium: string }) => {
          if (params.medium === 'telegram') {
            fetchFailures += 1
            throw new Error('claim failed')
          }
          return []
        }),
        acknowledge: vi.fn(),
        fail: vi.fn(),
      }
      const targets = buildNotificationPollTargets(channels, medium =>
        medium === 'telegram' ? telegram : medium === 'teams' ? teams : undefined
      )
      const coordinator = new WorkflowApprovalCoordinator({
        rpcClient: { sendWorkflowApprovalDecision: vi.fn(), resolveWorkflowApproval: vi.fn() },
        notificationDeliveryClient,
        getNotificationPollTargets: () => targets,
        getChannels: () => channels,
        sendReply: vi.fn(),
      })

      await coordinator.pollNotifications()

      // Witness: the Telegram claim threw once and the error was logged.
      expect(fetchFailures).toBe(1)
      expect(structuredLines(errorSpy, 'workflow_notification_fetch_failed')).toEqual([
        expect.objectContaining({ medium: 'telegram' }),
      ])
      expect(notificationDeliveryClient.fetchDeliveries.mock.calls).toEqual([
        [
          {
            medium: 'telegram',
            providerChannelIds: ['chat-a', 'chat-b'],
            providerWorkspaceId: null,
            hostRef: 'agent-a',
            limit: expect.any(Number),
          },
        ],
        [
          {
            medium: 'teams',
            providerChannelIds: [],
            providerWorkspaceId: 'tenant-1',
            communicationChannelRef: 'channels/cc-teams',
            hostRef: 'agent-a',
            limit: expect.any(Number),
          },
        ],
      ])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('a Teams channel without spec.teamsSettings.tenantId gets no group and one log line', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const teams = adapter('teams')
      const channels: CommunicationChannelCRD[] = [
        {
          name: 'cc-teams',
          namespace: 'channels',
          spec: {
            hostRef: 'agent-a',
            teamsSettings: { tenantId: 'tenant-1' },
            teams: [{ channelId: '19:room-1@thread.tacv2', tenantId: 'tenant-9' }],
          },
        },
        {
          name: 'cc-no-tenant',
          namespace: 'channels',
          spec: {
            hostRef: 'agent-a',
            teams: [{ channelId: '19:no-tenant@thread.tacv2', tenantId: 'tenant-2' }],
          },
        },
      ]
      const notificationDeliveryClient = {
        fetchDeliveries: vi.fn(async () => []),
        acknowledge: vi.fn(),
        fail: vi.fn(),
      }
      // One adapter initialization builds the targets once; two cycles poll them.
      const targets = buildNotificationPollTargets(channels, () => teams)
      const coordinator = new WorkflowApprovalCoordinator({
        rpcClient: { sendWorkflowApprovalDecision: vi.fn(), resolveWorkflowApproval: vi.fn() },
        notificationDeliveryClient,
        getNotificationPollTargets: () => targets,
        getChannels: () => channels,
        sendReply: vi.fn(),
      })

      await coordinator.pollNotifications()
      await coordinator.pollNotifications()

      // Witness: the Teams channel with a tenant is claimed in both cycles.
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(2)
      expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenNthCalledWith(2, {
        medium: 'teams',
        providerChannelIds: [],
        providerWorkspaceId: 'tenant-1',
        communicationChannelRef: 'channels/cc-teams',
        hostRef: 'agent-a',
        limit: expect.any(Number),
      })
      expect(structuredLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
        expect.objectContaining({
          medium: 'teams',
          communicationChannel: 'channels/cc-no-tenant',
          message: 'tenant id is required for workflow approval delivery',
        }),
      ])
    } finally {
      warnSpy.mockRestore()
    }
  })
})
