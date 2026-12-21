/**
 * Slack delivery claim round trip, channel-reader hop: the request the real
 * WorkflowApprovalCoordinator sends through the real RPCClient for a Slack
 * CommunicationChannel equals the captured request in
 * tests/contracts/workflow-approval-claim-requests.json. mcp-host replays that
 * body through its claim route and client, and control-api replays the
 * resulting request against its claim route, so a change to this request must
 * show up here first.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { initializeFromResolver } from '../src/testSupport/channelAdapterBinding'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'
import {
  adapterKeyFor,
  makeRpcClient,
  makeSlackAdapter,
  readerWithCredentials,
} from './communicationChannelApprovalHarness'

let RPCClient: typeof import('../src/rpcClient').RPCClient
let WorkflowApprovalCoordinator: typeof import('../src/workflowApprovalCoordinator').WorkflowApprovalCoordinator
let buildNotificationPollTargets: typeof import('../src/workflowApprovalProviderChannels').buildNotificationPollTargets

beforeAll(async () => {
  // Load the real config the way a dev-mode process does, so the claim limit
  // is the production default rather than a test value.
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ RPCClient } = await import('../src/rpcClient'))
  ;({ WorkflowApprovalCoordinator } = await import('../src/workflowApprovalCoordinator'))
  ;({ buildNotificationPollTargets } = await import('../src/workflowApprovalProviderChannels'))
})

type CapturedRequest = {
  method: string
  path: string
  body: Record<string, unknown>
}

type ClaimContract = {
  slackChannelPoll: {
    scenario: {
      communicationChannel: { namespace: string; name: string; hostRef: string }
      connectedTeamId: string
    }
    channelReaderClaim: CapturedRequest
  }
}

const contract = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../tests/contracts/workflow-approval-claim-requests.json'),
    'utf8'
  )
) as ClaimContract

const MCP_HOST_BASE = 'http://mcp-host.test'

function slackChannel(): CommunicationChannelCRD {
  const { communicationChannel } = contract.slackChannelPoll.scenario
  return {
    namespace: communicationChannel.namespace,
    name: communicationChannel.name,
    spec: {
      hostRef: communicationChannel.hostRef,
      slackSettings: { workspaceId: contract.slackChannelPoll.scenario.connectedTeamId },
    },
  }
}

/** A connected Slack adapter whose auth.test answered `teamId`. */
function slackAdapter(teamId: string): ChannelAdapter & { connectedTeamId: () => string } {
  return {
    channelType: 'slack',
    connect: vi.fn(),
    disconnect: vi.fn(),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent-1'),
    editMessage: vi.fn(),
    connectedTeamId: vi.fn(() => teamId),
  }
}

describe('Slack delivery claim round trip: channel-reader request', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the captured claim request for a Slack CommunicationChannel', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ deliveries: [] }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const channel = slackChannel()
    const adapter = slackAdapter(contract.slackChannelPoll.scenario.connectedTeamId)
    const boundAdapter = vi.fn((medium: string, ref: { namespace: string; name: string }) =>
      medium === 'slack' && ref.namespace === channel.namespace && ref.name === channel.name
        ? adapter
        : undefined
    )
    const targets = buildNotificationPollTargets([channel], boundAdapter)
    const coordinator = new WorkflowApprovalCoordinator({
      rpcClient: {
        sendWorkflowApprovalDecision: vi.fn(),
        resolveWorkflowApproval: vi.fn(),
      },
      notificationDeliveryClient: new RPCClient(MCP_HOST_BASE),
      getNotificationPollTargets: () => targets,
      getChannels: () => [channel],
      sendReply: vi.fn(),
    })

    await coordinator.pollNotifications()

    // Witness: the Slack group was polled through its own adapter's workspace.
    expect(boundAdapter).toHaveBeenCalledWith('slack', {
      namespace: channel.namespace,
      name: channel.name,
    })
    expect(adapter.connectedTeamId).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const parsed = new URL(url)
    expect(parsed.origin).toBe(MCP_HOST_BASE)
    expect(parsed.search).toBe('')
    const headers = init.headers as Record<string, string>
    expect(headers['x-clerum-edge-caller']).toBe('channel-reader')
    expect(headers['Content-Type']).toBe('application/json')

    const captured: CapturedRequest = {
      method: String(init.method),
      path: parsed.pathname,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    }
    expect(captured).toEqual(contract.slackChannelPoll.channelReaderClaim)
  })

  it('the claim built at adapter initialization equals the contract request', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ deliveries: [] }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const { communicationChannel, connectedTeamId } = contract.slackChannelPoll.scenario
    const hostRef = communicationChannel.hostRef
    const telegram: CommunicationChannelCRD = {
      namespace: communicationChannel.namespace,
      name: 'telegram-cc',
      spec: { hostRef, telegram: [{ channelId: 'chat-1', userIds: ['123456'] }] },
    }
    const slack = slackChannel()
    // A second Slack channel on the same bot token shares the first one's adapter.
    const slackSecond: CommunicationChannelCRD = {
      namespace: communicationChannel.namespace,
      name: `${communicationChannel.name}-second`,
      spec: { hostRef, slackSettings: { workspaceId: connectedTeamId } },
    }
    const teams: CommunicationChannelCRD = {
      namespace: communicationChannel.namespace,
      name: 'teams-cc',
      spec: {
        hostRef,
        teamsSettings: { appId: 'app-1', tenantId: 'tenant-1' },
        teams: [{ channelId: '19:room-1@thread.tacv2', tenantId: 'tenant-1' }],
      },
    }
    const plainAdapter = (channelType: 'telegram' | 'teams'): ChannelAdapter => ({
      channelType,
      connect: vi.fn(),
      disconnect: vi.fn(),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => 'sent-1'),
      editMessage: vi.fn(),
    })
    const slackShared = makeSlackAdapter(connectedTeamId)
    const reader = readerWithCredentials(
      {
        rpcClient: makeRpcClient(),
        notificationDeliveryClient: new RPCClient(MCP_HOST_BASE),
        adapters: new Map<string, ChannelAdapter>([
          [adapterKeyFor('telegram', telegram), plainAdapter('telegram')],
          [adapterKeyFor('slack', slack), slackShared],
          [adapterKeyFor('teams', teams), plainAdapter('teams')],
        ]),
        channels: [teams, slackSecond, slack, telegram],
      },
      {
        'telegram-cc': { telegramBotToken: 'fixture-telegram-token' },
        [slack.name]: { slackBotToken: 'fixture-slack-token' },
        [slackSecond.name]: { slackBotToken: 'fixture-slack-token' },
        'teams-cc': { teamsAppPassword: 'fixture-teams-password' },
      }
    )

    await initializeFromResolver(reader)
    await reader.pollCycle()

    const claims = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
      .filter(
        ([url]) => new URL(url).pathname === contract.slackChannelPoll.channelReaderClaim.path
      )
      .map(([url, init]) => ({
        method: String(init.method),
        path: new URL(url).pathname,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      }))
    // Witness: one claim request per channel, in poll order: by medium
    // (telegram, slack, teams), then in the configured channel order.
    expect(claims).toHaveLength(4)
    expect(claims[2]).toEqual(contract.slackChannelPoll.channelReaderClaim)
    expect(claims.map(claim => claim.body)).toEqual([
      {
        medium: 'telegram',
        providerChannelIds: ['chat-1'],
        providerWorkspaceId: null,
        hostRef: 'test-host',
        limit: 10,
      },
      {
        medium: 'slack',
        providerChannelIds: [],
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-cc-second',
        hostRef: 'test-host',
        limit: 10,
      },
      {
        medium: 'slack',
        providerChannelIds: [],
        providerWorkspaceId: 'T123',
        communicationChannelRef: 'channels/slack-cc',
        hostRef: 'test-host',
        limit: 10,
      },
      {
        medium: 'teams',
        providerChannelIds: [],
        providerWorkspaceId: 'tenant-1',
        communicationChannelRef: 'channels/teams-cc',
        hostRef: 'test-host',
        limit: 10,
      },
    ])
    expect(slackShared.connect).toHaveBeenCalledTimes(1)
  })
})
