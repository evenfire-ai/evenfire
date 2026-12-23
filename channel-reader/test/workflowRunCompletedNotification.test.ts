import { beforeAll, describe, expect, it, vi } from 'vitest'
import { telegramWorkflowResultCallbackData } from '../src/telegramCallbackData'
import type { ChannelAdapter, CommunicationChannelCRD, Message } from '../src/types'
import type { WorkflowApprovalDecisionCommand } from '../src/workflowApprovalDecision'

let WorkflowApprovalCoordinator: typeof import('../src/workflowApprovalCoordinator').WorkflowApprovalCoordinator
let buildNotificationPollTargets: typeof import('../src/workflowApprovalProviderChannels').buildNotificationPollTargets

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ WorkflowApprovalCoordinator } = await import('../src/workflowApprovalCoordinator'))
  ;({ buildNotificationPollTargets } = await import('../src/workflowApprovalProviderChannels'))
})

function telegramChannel(): CommunicationChannelCRD {
  return {
    name: 'telegram',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      telegram: [{ channelId: 'telegram-chat-1', userIds: ['123456'] }],
    },
  }
}

function message(content: string): Message {
  return {
    channelType: 'telegram',
    channelId: 'telegram-chat-1',
    sender: '123456',
    content,
    timestamp: new Date('2026-06-01T00:00:00.000Z'),
    messageId: 'msg-1',
  }
}

/**
 * A bound-adapter lookup that returns `adapter` only for `medium` on `channel`,
 * the way the reader returns only the adapter initializeAdapters bound to a
 * CommunicationChannel.
 */
function boundAdapterFor(
  medium: 'telegram' | 'slack',
  channel: CommunicationChannelCRD,
  adapter: ChannelAdapter
) {
  return (requestedMedium: string, channelRef: { namespace: string; name: string }) =>
    requestedMedium === medium &&
    channelRef.namespace === channel.namespace &&
    channelRef.name === channel.name
      ? adapter
      : undefined
}

function adapter(channelType: 'telegram' | 'slack'): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(),
    disconnect: vi.fn(),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent-1'),
    editMessage: vi.fn(),
    ...(channelType === 'slack' ? { connectedTeamId: () => 'T123' } : {}),
  }
}

describe('workflow.run.completed notification delivery', () => {
  it('sends Telegram completion text without creating pending approval state', async () => {
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    const telegram = adapter('telegram')
    const sendReply = vi.fn(async () => undefined)
    const rpcClient = {
      sendWorkflowApprovalDecision: vi.fn(),
      resolveWorkflowApproval: vi.fn(async () => null),
    }
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => [
        {
          id: 'delivery-1',
          eventType: 'workflow.run.completed' as const,
          medium: 'telegram' as const,
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'telegram-chat-1',
          attempts: 1,
          payload: {
            workflowRunId,
            approvalRequestId: 'approval-1',
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'due-diligence',
            phase: 'Succeeded' as const,
            providerMedium: 'telegram' as const,
            providerChannelId: 'telegram-chat-1',
            providerWorkspaceId: null,
            hasDownloadableItems: true,
            message: 'Workflow due-diligence completed. Results are ready.',
          },
        },
      ]),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const targets = buildNotificationPollTargets(
      [telegramChannel()],
      boundAdapterFor('telegram', telegramChannel(), telegram)
    )
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient,
      notificationDeliveryClient,
      getNotificationPollTargets: () => targets,
      getChannels: () => [telegramChannel()],
      sendReply,
    })

    await coordinator.pollNotifications()

    expect(telegram.sendMessage).toHaveBeenCalledWith(
      'telegram-chat-1',
      '<a href="tg://user?id=123456">User</a> Workflow due-diligence completed. Results are ready for the verified user.',
      undefined,
      undefined,
      {
        parseMode: 'telegram-html',
        telegramInlineKeyboard: [
          [
            {
              text: 'Download result',
              callbackData: telegramWorkflowResultCallbackData(workflowRunId),
            },
          ],
        ],
        runId: 'delivery-1',
      }
    )
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith('delivery-1', {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: 'telegram-chat-1',
      providerWorkspaceId: null,
      hostRef: 'chatllm',
    })
    expect(notificationDeliveryClient.fail).not.toHaveBeenCalled()

    const command: WorkflowApprovalDecisionCommand = {
      recipeName: 'due-diligence',
      decision: 'approve',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'telegram-chat-1',
        providerEventId: 'telegram:telegram-chat-1:msg-1',
      },
    }
    await coordinator.handleDecisionCommand(message('/approve due-diligence'), command)
    expect(rpcClient.sendWorkflowApprovalDecision).not.toHaveBeenCalled()
    expect(sendReply).toHaveBeenCalledWith(
      expect.any(Object),
      expect.stringContaining('No pending workflow approval found')
    )
  })

  it('claims and acknowledges Slack completion through the workspace binding', async () => {
    const slack = adapter('slack')
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => [
        {
          id: 'delivery-2',
          eventType: 'workflow.run.completed' as const,
          medium: 'slack' as const,
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'C123',
          attempts: 1,
          payload: {
            workflowRunId: 'run-2',
            approvalRequestId: 'approval-2',
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'due-diligence',
            phase: 'Failed' as const,
            providerMedium: 'slack' as const,
            providerChannelId: 'C123',
            providerWorkspaceId: 'T123',
          },
        },
      ]),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const slackChannel: CommunicationChannelCRD = {
      name: 'slack',
      namespace: 'channels',
      spec: {
        hostRef: 'chatllm',
        slackSettings: { workspaceId: 'T123' },
        slack: [{ channelId: 'C123', workspaceId: 'T123', userIds: ['U123'] }],
      },
    }
    const targets = buildNotificationPollTargets(
      [slackChannel],
      boundAdapterFor('slack', slackChannel, slack)
    )
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: { sendWorkflowApprovalDecision: vi.fn() },
      notificationDeliveryClient,
      getNotificationPollTargets: () => targets,
      getChannels: () => [slackChannel],
      sendReply: vi.fn(),
    })

    await coordinator.pollNotifications()

    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledWith(
      expect.objectContaining({
        medium: 'slack',
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack',
        providerChannelIds: [],
      })
    )
    expect(slack.sendMessage).toHaveBeenCalledWith(
      'C123',
      '<@U123> Workflow due-diligence finished with status Failed.',
      undefined,
      undefined,
      {
        slackBlocks: [
          {
            type: 'section',
            block_id: 'evenfire_notice:workflow_run_completed',
            text: {
              type: 'mrkdwn',
              text: '<@U123> Workflow due-diligence finished with status Failed.',
            },
          },
        ],
        runId: 'delivery-2',
      }
    )
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledWith('delivery-2', {
      medium: 'slack',
      providerUserId: 'U123',
      providerChannelId: 'C123',
      providerWorkspaceId: 'T123',
      hostRef: 'chatllm',
    })
  })

  it('marks workflow.run.completed delivery failed when channel send fails', async () => {
    const telegram = adapter('telegram')
    vi.mocked(telegram.sendMessage).mockRejectedValueOnce(new Error('telegram unavailable'))
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async () => [
        {
          id: 'delivery-3',
          eventType: 'workflow.run.completed' as const,
          medium: 'telegram' as const,
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'telegram-chat-1',
          attempts: 1,
          payload: {
            workflowRunId: 'run-3',
            approvalRequestId: 'approval-3',
            recipeNamespace: 'sandbox-recipes',
            recipeName: 'due-diligence',
            phase: 'Canceled' as const,
            providerMedium: 'telegram' as const,
            providerChannelId: 'telegram-chat-1',
            providerWorkspaceId: null,
          },
        },
      ]),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const targets = buildNotificationPollTargets(
      [telegramChannel()],
      boundAdapterFor('telegram', telegramChannel(), telegram)
    )
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: { sendWorkflowApprovalDecision: vi.fn() },
      notificationDeliveryClient,
      getNotificationPollTargets: () => targets,
      getChannels: () => [telegramChannel()],
      sendReply: vi.fn(),
    })

    await coordinator.pollNotifications()

    expect(notificationDeliveryClient.acknowledge).not.toHaveBeenCalled()
    expect(notificationDeliveryClient.fail).toHaveBeenCalledWith('delivery-3', {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: 'telegram-chat-1',
      providerWorkspaceId: null,
      hostRef: 'chatllm',
    })
  })
})
