import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../src/channels/teams'
import type { ResolvedCredentials } from '../src/credentials'
import { ChannelReader } from '../src/main'
import type { NotificationDelivery } from '../src/notificationDeliveryClient'
import { adapterTestChannel, channelAdapterKey } from '../src/testSupport/channelAdapterBinding'
import type { CommunicationChannelCRD } from '../src/types'

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const CONVERSATION_ID = '19:fixture-conversation@thread.tacv2'
const APPROVAL_REQUEST_ID = '11111111-2222-4333-8444-555555555555'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

function stubTeamsFetch() {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.startsWith('https://login.microsoftonline.com/')) {
      return new Response(
        JSON.stringify({ access_token: 'fixture-access-token', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/v3/conversations/')) {
      return new Response(JSON.stringify({ id: 'activity-fixture-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

function teamsChannel(): CommunicationChannelCRD {
  return adapterTestChannel('teams', 'teams-a', {
    spec: { teamsSettings: { appId: 'fixture-app-id', tenantId: 'fixture-tenant-id' } },
  })
}

/**
 * A reader whose Teams adapter was connected with an empty address map, as
 * after a channel-reader restart (P15). It keeps no stored service URLs.
 */
async function readerAfterRestart(options: {
  cronResults?: unknown[]
  deliveries?: NotificationDelivery[]
}) {
  const channel = teamsChannel()
  const adapter = new TeamsAdapter()
  const reader = new ChannelReader({
    rpcClient: {
      healthCheck: vi.fn(async () => true),
      sendMessage: vi.fn(),
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getTaskResult: vi.fn(),
      sendApproval: vi.fn(),
      sendDenial: vi.fn(),
      sendWorkflowApprovalDecision: vi.fn(),
      resolveWorkflowApproval: vi.fn(async () => null),
      getCronResults: vi.fn(async () => options.cronResults ?? []),
      acknowledgeCronResult: vi.fn(async () => undefined),
    } as never,
    notificationDeliveryClient: {
      fetchDeliveries: vi.fn(async () => options.deliveries ?? []),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    } as never,
    adapters: new Map([[channelAdapterKey('teams', channel), adapter]]),
    channels: [channel],
    sleep: async () => undefined,
  })
  const resolved = new Map<string, ResolvedCredentials>([
    [channel.name, { teamsAppPassword: 'fixture-teams-password' }],
  ])
  await reader.initializeAdapters(resolved)
  return { reader, adapter, channel }
}

function activityPosts(calls: Array<{ url: string; init?: RequestInit }>) {
  return calls.filter(call => call.url.includes('/v3/conversations/'))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('X14 Teams address on claims and scheduled results after a restart', () => {
  it('a claimed approval delivery carrying serviceUrl posts to that address after rememberConversation, even with an empty address map', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { calls } = stubTeamsFetch()
    const delivery: NotificationDelivery = {
      id: 'delivery-claim-fixture-1',
      eventType: 'approval.requested',
      medium: 'teams',
      providerUserId: 'teams-user-fixture',
      providerWorkspaceId: 'fixture-tenant-id',
      providerChannelId: CONVERSATION_ID,
      serviceUrl: SERVICE_URL,
      attempts: 1,
      payload: {
        approvalRequestId: APPROVAL_REQUEST_ID,
        recipeNamespace: 'sandbox-recipes',
        recipeName: 'fixture-recipe',
        title: 'Approve workflow trigger',
        body: 'Approval requested for sandbox-recipes/fixture-recipe',
      },
    }
    const { reader } = await readerAfterRestart({ deliveries: [delivery] })

    await reader.pollCycle()

    const posts = activityPosts(calls)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.url).toBe(
      `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`
    )
    const headers = posts[0]!.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer fixture-access-token')
    expect(String(posts[0]!.init?.body)).toContain('Approve workflow fixture-recipe?')
    const notificationClient = (
      reader as unknown as {
        notificationDeliveryClient: {
          acknowledge: ReturnType<typeof vi.fn>
          fail: ReturnType<typeof vi.fn>
        }
      }
    ).notificationDeliveryClient
    expect(notificationClient.acknowledge).toHaveBeenCalledWith(
      delivery.id,
      expect.objectContaining({
        medium: 'teams',
        providerUserId: 'teams-user-fixture',
        providerChannelId: CONVERSATION_ID,
        hostRef: 'test-host',
      })
    )
    expect(notificationClient.fail).not.toHaveBeenCalled()
  })

  it('a claimed run-completed delivery whose payload carries serviceUrl posts to that address after rememberConversation', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { calls } = stubTeamsFetch()
    const delivery: NotificationDelivery = {
      id: 'delivery-completed-fixture-1',
      eventType: 'workflow.run.completed',
      medium: 'teams',
      providerUserId: 'teams-user-fixture',
      providerWorkspaceId: 'fixture-tenant-id',
      providerChannelId: CONVERSATION_ID,
      attempts: 1,
      payload: {
        workflowRunId: '22222222-3333-4444-8555-666666666666',
        approvalRequestId: APPROVAL_REQUEST_ID,
        recipeNamespace: 'sandbox-recipes',
        recipeName: 'fixture-recipe',
        phase: 'Succeeded',
        providerMedium: 'teams',
        providerChannelId: CONVERSATION_ID,
        providerWorkspaceId: 'fixture-tenant-id',
        serviceUrl: SERVICE_URL,
        hasDownloadableItems: false,
      },
    }
    const { reader } = await readerAfterRestart({ deliveries: [delivery] })

    await reader.pollCycle()

    const posts = activityPosts(calls)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.url).toBe(
      `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`
    )
    expect(String(posts[0]!.init?.body)).toContain('Workflow fixture-recipe completed.')
  })

  it('a scheduled result whose origin carries serviceUrl posts to that address after rememberConversation, and the delivery log carries the job id', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { calls } = stubTeamsFetch()
    const result = {
      id: 'cron-result-fixture-1',
      origin: {
        channelType: 'teams' as const,
        channelId: CONVERSATION_ID,
        sender: 'teams-user-fixture',
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-a',
        },
        serviceUrl: SERVICE_URL,
      },
      response: 'fixture scheduled response',
      cronJobId: 'cron-job-fixture-1',
      cronJobName: 'fixture-cron-name@example.invalid',
      timestamp: new Date().toISOString(),
      status: 'completed' as const,
    }
    const { reader } = await readerAfterRestart({ cronResults: [result], deliveries: [] })

    await reader.pollCycle()

    const posts = activityPosts(calls)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.url).toBe(
      `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`
    )
    expect(String(posts[0]!.init?.body)).toContain('fixture scheduled response')
    const rpc = (
      reader as unknown as { rpcClient: { acknowledgeCronResult: ReturnType<typeof vi.fn> } }
    ).rpcClient
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledWith(result.id, result.origin)
    const deliveryLines = logSpy.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.includes('[Main] Delivering cron result:'))
    expect(deliveryLines).toEqual([expect.stringContaining('cron-job-fixture-1')])
    expect(deliveryLines.join('\n')).not.toContain(result.cronJobName)
  })

  it('a scheduled result whose origin has no address is not posted and not acknowledged after a restart', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { calls } = stubTeamsFetch()
    const result = {
      id: 'cron-result-fixture-2',
      origin: {
        channelType: 'teams' as const,
        channelId: CONVERSATION_ID,
        sender: 'teams-user-fixture',
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-a',
        },
      },
      response: 'fixture scheduled response',
      cronJobId: 'cron-job-fixture-2',
      cronJobName: 'fixture-cron-name@example.invalid',
      timestamp: new Date().toISOString(),
      status: 'completed' as const,
    }
    const { reader } = await readerAfterRestart({ cronResults: [result], deliveries: [] })

    await reader.pollCycle()

    // Witness: the delivery was attempted and its failure was logged; no post
    // request left to any conversation and the result stays unacknowledged.
    expect(
      errorSpy.mock.calls.some(call =>
        String(call[0]).includes('"msg":"cron_result_deliver_failed"')
      )
    ).toBe(true)
    expect(activityPosts(calls)).toEqual([])
    const rpc = (
      reader as unknown as { rpcClient: { acknowledgeCronResult: ReturnType<typeof vi.fn> } }
    ).rpcClient
    expect(rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })
})
