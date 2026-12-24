import { describe, expect, it, vi } from 'vitest'
import type {
  ApprovalRequestedNotificationDelivery,
  NotificationDelivery,
} from '../notificationDeliveryClient'
import type {
  WorkflowApprovalDecisionPayload,
  WorkflowApprovalDecisionResponse,
  WorkflowApprovalResolvePayload,
} from '../rpcClient'
import type { ChannelAdapter, CommunicationChannelCRD, Message, ProviderIdentity } from '../types'
import { WorkflowApprovalCoordinator } from '../workflowApprovalCoordinator'
import type { WorkflowApprovalDecisionCommand } from '../workflowApprovalDecision'
import { WorkflowApprovalPendingApprovals } from '../workflowApprovalPendingApprovals'
import { buildNotificationPollTargets } from '../workflowApprovalProviderChannels'

const DIRECTORY_USER_ID = 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const CHANNEL_ID = '19:channel-fixture@thread.tacv2'
const TENANT_ID = 'tenant-fixture'
const TEAMS_BOT_USER_ID = '29:1fixture-teams-user'
const TEAMS_APPROVAL_REQUEST_ID = 'approval-fixture-1'
const SLACK_APPROVAL_REQUEST_ID = 'approval-slack-fixture-1'
const SLACK_USER_ID = 'U0FIXTUREUSER'
const SLACK_WORKSPACE_ID = 'T123'
const SLACK_CHANNEL_ID = 'C1'

const WORKFLOW_DECISION_FAILED_TEXT =
  "I couldn't record your workflow decision. Please try again. If it keeps happening, contact your admin."

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

function adapter(channelType: 'slack' | 'teams') {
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
    ...(channelType === 'slack' ? { connectedTeamId: () => SLACK_WORKSPACE_ID } : {}),
  } satisfies ChannelAdapter
}

function coordinatorFor(params: {
  deliveries: NotificationDelivery[]
  medium: 'slack' | 'teams'
  adapter: ChannelAdapter
}) {
  const notificationDeliveryClient = {
    fetchDeliveries: vi.fn(async (): Promise<NotificationDelivery[]> => params.deliveries),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
  }
  const channels: CommunicationChannelCRD[] = [
    {
      name: 'test-channel',
      namespace: 'channels',
      spec: {
        hostRef: 'agent-a',
        ...(params.medium === 'slack'
          ? { slackSettings: { workspaceId: SLACK_WORKSPACE_ID } }
          : {}),
        slack:
          params.medium === 'slack'
            ? [{ channelId: SLACK_CHANNEL_ID, workspaceId: SLACK_WORKSPACE_ID }]
            : [],
        teams: params.medium === 'teams' ? [{ channelId: CHANNEL_ID, tenantId: TENANT_ID }] : [],
        ...(params.medium === 'teams' ? { teamsSettings: { tenantId: TENANT_ID } } : {}),
      },
    },
  ]
  const targets = buildNotificationPollTargets(channels, () => params.adapter)
  const resolveWorkflowApproval = vi.fn(
    async (
      _payload: WorkflowApprovalResolvePayload
    ): Promise<{ approvalRequestId: string } | null> => null
  )
  const sendWorkflowApprovalDecision = vi.fn(
    async (
      _payload: WorkflowApprovalDecisionPayload
    ): Promise<WorkflowApprovalDecisionResponse> => ({
      success: true,
    })
  )
  const sendReply = vi.fn(async (_message: Message, _content: string) => undefined)
  const coordinator = new WorkflowApprovalCoordinator({
    rpcClient: { resolveWorkflowApproval, sendWorkflowApprovalDecision },
    notificationDeliveryClient,
    getNotificationPollTargets: () => targets,
    getChannels: () => channels,
    sendReply,
  })
  return {
    coordinator,
    notificationDeliveryClient,
    resolveWorkflowApproval,
    sendWorkflowApprovalDecision,
    sendReply,
  }
}

function teamsApprovalDelivery(params: {
  id?: string
  approvalRequestId?: string
}): ApprovalRequestedNotificationDelivery {
  return {
    id: params.id ?? 'delivery-fixture-1',
    eventType: 'approval.requested',
    medium: 'teams',
    providerUserId: DIRECTORY_USER_ID.toLowerCase(),
    providerWorkspaceId: TENANT_ID,
    providerChannelId: CHANNEL_ID,
    serviceUrl: SERVICE_URL,
    attempts: 1,
    payload: {
      approvalRequestId: params.approvalRequestId ?? TEAMS_APPROVAL_REQUEST_ID,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence',
      title: 'Approval requested',
      body: 'Approval requested for sandbox-recipes/due-diligence.',
      actions: [
        { id: 'approve', label: 'Approve' },
        { id: 'deny', label: 'Deny' },
      ],
    },
  }
}

function slackApprovalDelivery(approvalRequestId: string): ApprovalRequestedNotificationDelivery {
  return {
    id: 'delivery-slack-fixture-1',
    eventType: 'approval.requested',
    medium: 'slack',
    providerUserId: SLACK_USER_ID,
    providerWorkspaceId: SLACK_WORKSPACE_ID,
    providerChannelId: SLACK_CHANNEL_ID,
    attempts: 1,
    payload: {
      approvalRequestId,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence',
      title: 'Approval requested',
      body: 'Approval requested for sandbox-recipes/due-diligence.',
      actions: [
        { id: 'approve', label: 'Approve' },
        { id: 'deny', label: 'Deny' },
      ],
    },
  }
}

const INBOUND_TEAMS_IDENTITY: ProviderIdentity = {
  medium: 'teams',
  providerUserId: TEAMS_BOT_USER_ID,
  providerWorkspaceId: TENANT_ID,
  providerDirectoryUserId: DIRECTORY_USER_ID,
  providerChannelId: CHANNEL_ID,
  providerChannelType: 'channel',
  providerEventId: `teams:${TENANT_ID}:${CHANNEL_ID}:activity-1`,
  serviceUrl: SERVICE_URL,
  providerTarget: {
    hostRef: 'agent-a',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'test-channel',
  },
}

function teamsInboundIdentityWithoutDirectoryId(eventId: string): ProviderIdentity {
  return {
    medium: 'teams',
    providerUserId: TEAMS_BOT_USER_ID,
    providerWorkspaceId: TENANT_ID,
    providerChannelId: CHANNEL_ID,
    providerChannelType: 'channel',
    providerEventId: eventId,
    serviceUrl: SERVICE_URL,
    providerTarget: {
      hostRef: 'agent-a',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'test-channel',
    },
  }
}

function teamsMessage(): Message {
  return {
    channelType: 'teams',
    channelId: CHANNEL_ID,
    sender: TEAMS_BOT_USER_ID,
    content: '/approve due-diligence',
    timestamp: new Date('2026-06-01T00:00:00.000Z'),
    messageId: 'message-fixture-1',
  }
}

function slackMessage(): Message {
  return {
    channelType: 'slack',
    channelId: SLACK_CHANNEL_ID,
    sender: SLACK_USER_ID,
    content: '/approve due-diligence',
    timestamp: new Date('2026-06-01T00:00:00.000Z'),
    messageId: 'message-slack-fixture-1',
  }
}

describe('WorkflowApprovalCoordinator typed workflow approval commands', () => {
  it('decides a typed Teams command against the approval delivered to that person without asking mcp-host', async () => {
    const teams = adapter('teams')
    const tracked = TEAMS_APPROVAL_REQUEST_ID
    const { coordinator, resolveWorkflowApproval, sendWorkflowApprovalDecision, sendReply } =
      coordinatorFor({
        deliveries: [teamsApprovalDelivery({ approvalRequestId: tracked })],
        medium: 'teams',
        adapter: teams,
      })
    resolveWorkflowApproval.mockResolvedValue(null)
    const message = teamsMessage()

    await coordinator.pollNotifications()
    expect(teams.sendMessage).toHaveBeenCalledTimes(1)

    await coordinator.handleDecisionCommand(message, {
      recipeName: 'due-diligence',
      decision: 'approve',
      providerIdentity: INBOUND_TEAMS_IDENTITY,
    })

    expect(resolveWorkflowApproval).not.toHaveBeenCalled()
    expect(sendWorkflowApprovalDecision).toHaveBeenCalledWith({
      approvalRequestId: tracked,
      decision: 'approve',
      providerIdentity: INBOUND_TEAMS_IDENTITY,
    })
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply).toHaveBeenCalledWith(message, 'Approved. Workflow approval recorded.')
  })

  it('names the ambiguity when two approvals for the same workflow were delivered to a Teams person', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const teams = adapter('teams')
      const { coordinator, resolveWorkflowApproval, sendWorkflowApprovalDecision, sendReply } =
        coordinatorFor({
          deliveries: [
            teamsApprovalDelivery({
              id: 'delivery-fixture-1',
              approvalRequestId: 'approval-fixture-a',
            }),
            teamsApprovalDelivery({
              id: 'delivery-fixture-2',
              approvalRequestId: 'approval-fixture-b',
            }),
          ],
          medium: 'teams',
          adapter: teams,
        })
      resolveWorkflowApproval.mockRejectedValue(new Error('pending_workflow_approval_ambiguous'))
      const message = teamsMessage()

      await coordinator.pollNotifications()
      expect(teams.sendMessage).toHaveBeenCalledTimes(2)

      await coordinator.handleDecisionCommand(message, {
        recipeName: 'due-diligence',
        decision: 'approve',
        providerIdentity: INBOUND_TEAMS_IDENTITY,
      })

      expect(resolveWorkflowApproval).toHaveBeenCalledTimes(1)
      expect(resolveWorkflowApproval).toHaveBeenCalledWith({
        recipeName: 'due-diligence',
        providerIdentity: INBOUND_TEAMS_IDENTITY,
      })
      expect(sendReply).toHaveBeenCalledTimes(1)
      expect(sendReply).toHaveBeenCalledWith(
        message,
        'More than one pending workflow approval was found for due-diligence. Use the approval button on the specific request.'
      )
      expect(sendWorkflowApprovalDecision).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('retries a refused Teams decision against the approval mcp-host picked without asking again', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const teams = adapter('teams')
      const picked = 'approval-fixture-b'
      const { coordinator, resolveWorkflowApproval, sendWorkflowApprovalDecision, sendReply } =
        coordinatorFor({
          deliveries: [
            teamsApprovalDelivery({
              id: 'delivery-fixture-1',
              approvalRequestId: 'approval-fixture-a',
            }),
            teamsApprovalDelivery({ id: 'delivery-fixture-2', approvalRequestId: picked }),
          ],
          medium: 'teams',
          adapter: teams,
        })
      resolveWorkflowApproval.mockResolvedValue({ approvalRequestId: picked })
      sendWorkflowApprovalDecision
        .mockResolvedValueOnce({ success: false, error: 'fixture refusal' })
        .mockResolvedValueOnce({ success: true })
      const message = teamsMessage()
      const firstCommand: WorkflowApprovalDecisionCommand = {
        recipeName: 'due-diligence',
        decision: 'approve',
        providerIdentity: {
          ...INBOUND_TEAMS_IDENTITY,
          providerEventId: `teams:${TENANT_ID}:${CHANNEL_ID}:activity-2`,
        },
      }
      const secondCommand: WorkflowApprovalDecisionCommand = {
        recipeName: 'due-diligence',
        decision: 'approve',
        providerIdentity: {
          ...INBOUND_TEAMS_IDENTITY,
          providerEventId: `teams:${TENANT_ID}:${CHANNEL_ID}:activity-3`,
        },
      }

      await coordinator.pollNotifications()
      expect(teams.sendMessage).toHaveBeenCalledTimes(2)

      await coordinator.handleDecisionCommand(message, firstCommand)
      await coordinator.handleDecisionCommand(message, secondCommand)

      expect(resolveWorkflowApproval).toHaveBeenCalledTimes(1)
      expect(sendWorkflowApprovalDecision.mock.calls).toEqual([
        [
          {
            approvalRequestId: picked,
            decision: 'approve',
            providerIdentity: firstCommand.providerIdentity,
          },
        ],
        [
          {
            approvalRequestId: picked,
            decision: 'approve',
            providerIdentity: secondCommand.providerIdentity,
          },
        ],
      ])
      expect(sendReply.mock.calls.map(([, content]) => content)).toEqual([
        WORKFLOW_DECISION_FAILED_TEXT,
        'Approved. Workflow approval recorded.',
      ])
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('resolves a typed Teams command through mcp-host when the sender has no directory id', async () => {
    const teams = adapter('teams')
    const tracked = TEAMS_APPROVAL_REQUEST_ID
    const { coordinator, resolveWorkflowApproval, sendWorkflowApprovalDecision, sendReply } =
      coordinatorFor({
        deliveries: [teamsApprovalDelivery({ approvalRequestId: tracked })],
        medium: 'teams',
        adapter: teams,
      })
    const inbound = teamsInboundIdentityWithoutDirectoryId(
      `teams:${TENANT_ID}:${CHANNEL_ID}:activity-no-directory`
    )
    resolveWorkflowApproval.mockResolvedValue({ approvalRequestId: tracked })
    const message = teamsMessage()

    await coordinator.pollNotifications()
    expect(teams.sendMessage).toHaveBeenCalledTimes(1)

    await coordinator.handleDecisionCommand(message, {
      recipeName: 'due-diligence',
      decision: 'approve',
      providerIdentity: inbound,
    })

    expect(resolveWorkflowApproval).toHaveBeenCalledTimes(1)
    expect(resolveWorkflowApproval).toHaveBeenCalledWith({
      recipeName: 'due-diligence',
      providerIdentity: inbound,
    })
    expect(sendWorkflowApprovalDecision).toHaveBeenCalledWith({
      approvalRequestId: tracked,
      decision: 'approve',
      providerIdentity: inbound,
    })
    expect(sendReply).toHaveBeenCalledWith(message, 'Approved. Workflow approval recorded.')
  })

  it('decides a typed Slack command against the delivered approval without asking mcp-host', async () => {
    const slack = adapter('slack')
    const tracked = SLACK_APPROVAL_REQUEST_ID
    const { coordinator, resolveWorkflowApproval, sendWorkflowApprovalDecision, sendReply } =
      coordinatorFor({
        deliveries: [slackApprovalDelivery(tracked)],
        medium: 'slack',
        adapter: slack,
      })
    const inbound: ProviderIdentity = {
      medium: 'slack',
      providerUserId: SLACK_USER_ID,
      providerWorkspaceId: SLACK_WORKSPACE_ID,
      providerChannelId: SLACK_CHANNEL_ID,
      providerEventId: `slack:${SLACK_WORKSPACE_ID}:${SLACK_CHANNEL_ID}:event-fixture-1`,
    }
    resolveWorkflowApproval.mockResolvedValue(null)
    const message = slackMessage()

    await coordinator.pollNotifications()
    expect(slack.sendMessage).toHaveBeenCalledTimes(1)

    await coordinator.handleDecisionCommand(message, {
      recipeName: 'due-diligence',
      decision: 'approve',
      providerIdentity: inbound,
    })

    expect(resolveWorkflowApproval).not.toHaveBeenCalled()
    expect(sendWorkflowApprovalDecision).toHaveBeenCalledWith({
      approvalRequestId: tracked,
      decision: 'approve',
      providerIdentity: inbound,
    })
    expect(sendReply).toHaveBeenCalledWith(message, 'Approved. Workflow approval recorded.')
  })
})

describe('WorkflowApprovalPendingApprovals Teams sender keys', () => {
  it('lists no approval for a Teams sender without a directory id', () => {
    const pending = new WorkflowApprovalPendingApprovals()
    pending.track(teamsApprovalDelivery({}))
    pending.track({
      ...teamsApprovalDelivery({
        id: 'delivery-fixture-2',
        approvalRequestId: 'approval-fixture-2',
      }),
      providerUserId: TEAMS_BOT_USER_ID,
    })
    const inbound = teamsInboundIdentityWithoutDirectoryId(
      `teams:${TENANT_ID}:${CHANNEL_ID}:activity-no-directory`
    )

    expect(
      pending
        .list(INBOUND_TEAMS_IDENTITY, 'due-diligence')
        .map(approval => approval.approvalRequestId)
    ).toEqual([TEAMS_APPROVAL_REQUEST_ID])
    expect(pending.list(inbound, 'due-diligence')).toEqual([])
  })

  it('refuses to replace or clear for a Teams sender without a directory id', () => {
    const pending = new WorkflowApprovalPendingApprovals()
    const inbound = teamsInboundIdentityWithoutDirectoryId(
      `teams:${TENANT_ID}:${CHANNEL_ID}:activity-no-directory`
    )

    expect(() => pending.replace(inbound, 'due-diligence', TEAMS_APPROVAL_REQUEST_ID)).toThrow(
      'workflow_approval_sender_key_missing'
    )
    expect(() => pending.clear(inbound, 'due-diligence')).toThrow(
      'workflow_approval_sender_key_missing'
    )
    expect(pending.list(inbound, 'due-diligence')).toEqual([])
  })
})
