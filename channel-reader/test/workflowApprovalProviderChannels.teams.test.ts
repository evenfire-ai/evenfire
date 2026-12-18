import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NotificationDelivery } from '../src/notificationDeliveryClient'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'
import { WorkflowApprovalCoordinator } from '../src/workflowApprovalCoordinator'
import {
  buildNotificationPollTargets,
  getConfiguredProviderChannelGroups,
} from '../src/workflowApprovalProviderChannels'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const HOST_REF = 'test-host'

function teamsChannel(
  name: string,
  tenantId: string | undefined,
  conversationIds: string[] = ['19:room-fixture@thread.tacv2']
): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: HOST_REF,
      teamsSettings: {
        appId: 'fixture-teams-app',
        appName: 'fixture-teams-bot',
        ...(tenantId ? { tenantId } : {}),
      },
      teams: conversationIds.map(channelId => ({
        channelId,
        tenantId: 'stale-conversation-tenant',
      })),
    },
  }
}

function teamsAdapter(): ChannelAdapter {
  return {
    channelType: 'teams',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent-fixture'),
    editMessage: vi.fn(async () => undefined),
  }
}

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

afterEach(() => {
  vi.restoreAllMocks()
})

describe('X15 Teams poll groups by channel ref and tenant', () => {
  it('builds one group per Teams channel from spec.teamsSettings.tenantId, with no conversation ids, and ignores the per-conversation tenant', () => {
    const teamsA = teamsChannel('teams-a', 'tenant-a')
    const teamsB = teamsChannel('teams-b', 'tenant-b', [
      '19:one@thread.tacv2',
      '19:two@thread.tacv2',
    ])

    const groups = getConfiguredProviderChannelGroups('teams', [teamsA, teamsB])

    expect(groups).toEqual([
      {
        hostRef: HOST_REF,
        providerChannelIds: [],
        providerWorkspaceId: 'tenant-a',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-a',
        communicationChannelRef: 'channels/teams-a',
      },
      {
        hostRef: HOST_REF,
        providerChannelIds: [],
        providerWorkspaceId: 'tenant-b',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-b',
        communicationChannelRef: 'channels/teams-b',
      },
    ])
  })

  it('gives a Teams channel whose spec.teamsSettings.tenantId is upper case a group with the tenant trimmed and in lower case', () => {
    const upperCase = teamsChannel('teams-upper', '  AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE  ')

    const groups = getConfiguredProviderChannelGroups('teams', [upperCase])

    expect(groups).toEqual([
      {
        hostRef: HOST_REF,
        providerChannelIds: [],
        providerWorkspaceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-upper',
        communicationChannelRef: 'channels/teams-upper',
      },
    ])
  })

  it('gives a Teams channel without spec.teamsSettings.tenantId no group and exactly one log line, whatever its conversation list holds', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const withoutTenant = teamsChannel('teams-no-tenant', undefined, [
      '19:first@thread.tacv2',
      '19:second@thread.tacv2',
    ])
    const withTenant = teamsChannel('teams-with-tenant', 'tenant-fixture')

    const groups = getConfiguredProviderChannelGroups('teams', [withoutTenant, withTenant])

    expect(groups.map(group => group.communicationChannelRef)).toEqual([
      'channels/teams-with-tenant',
    ])
    expect(structuredLines(warnSpy, 'workflow_notification_group_skipped')).toEqual([
      expect.objectContaining({
        level: 'warn',
        medium: 'teams',
        communicationChannel: 'channels/teams-no-tenant',
        message: 'tenant id is required for workflow approval delivery',
      }),
    ])
  })

  it('builds Teams poll targets whose claim carries the channel ref and tenant and no conversation id', () => {
    const teamsA = teamsChannel('teams-a', 'tenant-a')
    const teamsB = teamsChannel('teams-b', 'tenant-b')
    const adapterA = teamsAdapter()
    const adapterB = teamsAdapter()

    const targets = buildNotificationPollTargets([teamsA, teamsB], (_medium, channelRef) =>
      channelRef.name === teamsA.name
        ? adapterA
        : channelRef.name === teamsB.name
          ? adapterB
          : undefined
    )

    expect(targets).toHaveLength(2)
    expect(targets.map(target => target.claim)).toEqual([
      {
        medium: 'teams',
        providerChannelIds: [],
        providerWorkspaceId: 'tenant-a',
        communicationChannelRef: 'channels/teams-a',
        hostRef: HOST_REF,
      },
      {
        medium: 'teams',
        providerChannelIds: [],
        providerWorkspaceId: 'tenant-b',
        communicationChannelRef: 'channels/teams-b',
        hostRef: HOST_REF,
      },
    ])
    // No conversation id travels in the claim of any Team poll target.
    expect(JSON.stringify(targets.map(target => target.claim))).not.toContain('19:')
  })

  it('sends one claim per Teams channel per poll cycle and posts through that channel adapter', async () => {
    const teamsA = teamsChannel('teams-a', 'tenant-a')
    const teamsB = teamsChannel('teams-b', 'tenant-b')
    const adapterA = teamsAdapter()
    const adapterB = teamsAdapter()
    const targets = buildNotificationPollTargets([teamsA, teamsB], (_medium, channelRef) =>
      channelRef.name === teamsA.name
        ? adapterA
        : channelRef.name === teamsB.name
          ? adapterB
          : undefined
    )
    const delivery: NotificationDelivery = {
      id: 'delivery-fixture-1',
      eventType: 'approval.requested',
      medium: 'teams',
      providerUserId: 'teams-user-fixture',
      providerWorkspaceId: 'tenant-a',
      providerChannelId: '19:room-fixture@thread.tacv2',
      attempts: 1,
      payload: {
        approvalRequestId: '11111111-2222-4333-8444-555555555555',
        recipeNamespace: 'sandbox-recipes',
        recipeName: 'fixture-recipe',
        title: 'Approve workflow trigger',
        body: 'Approval requested for sandbox-recipes/fixture-recipe',
      },
    }
    const notificationDeliveryClient = {
      fetchDeliveries: vi.fn(async (claim: { communicationChannelRef?: string }) =>
        claim.communicationChannelRef === 'channels/teams-a' ? [delivery] : []
      ),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: { sendWorkflowApprovalDecision: vi.fn(), resolveWorkflowApproval: vi.fn() },
      notificationDeliveryClient,
      getNotificationPollTargets: () => targets,
      getChannels: () => [teamsA, teamsB],
      sendReply: vi.fn(),
    })

    await coordinator.pollNotifications()

    expect(notificationDeliveryClient.fetchDeliveries).toHaveBeenCalledTimes(2)
    expect(notificationDeliveryClient.fetchDeliveries.mock.calls).toEqual([
      [
        {
          medium: 'teams',
          providerChannelIds: [],
          providerWorkspaceId: 'tenant-a',
          communicationChannelRef: 'channels/teams-a',
          hostRef: HOST_REF,
          limit: expect.any(Number),
        },
      ],
      [
        {
          medium: 'teams',
          providerChannelIds: [],
          providerWorkspaceId: 'tenant-b',
          communicationChannelRef: 'channels/teams-b',
          hostRef: HOST_REF,
          limit: expect.any(Number),
        },
      ],
    ])
    expect(adapterA.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapterA.sendMessage).toHaveBeenCalledWith(
      delivery.providerChannelId,
      'Approve workflow fixture-recipe?',
      undefined,
      undefined,
      expect.objectContaining({ runId: delivery.id })
    )
    expect(adapterB.sendMessage).not.toHaveBeenCalled()
    expect(notificationDeliveryClient.acknowledge).toHaveBeenCalledTimes(1)
  })
})
