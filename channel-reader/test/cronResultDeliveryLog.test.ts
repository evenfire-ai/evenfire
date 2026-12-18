import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedCredentials } from '../src/credentials'
import { ChannelReader } from '../src/main'
import { adapterTestChannel, channelAdapterKey } from '../src/testSupport/channelAdapterBinding'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const JOB_ID = 'cron-job-fixture-1'
const JOB_NAME = 'ops-alerts-fixture@example.invalid'

function teamsChannel(): CommunicationChannelCRD {
  return adapterTestChannel('teams', 'teams-a', {
    spec: { teamsSettings: { appId: 'fixture-app-id', tenantId: 'fixture-tenant-id' } },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('X27 channel-reader cron result delivery log names the job id, never the job name', () => {
  it('logs the job id once for a delivered result whose job name holds a synthetic email address', async () => {
    const captured: string[] = []
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        captured.push(args.map(String).join(' '))
      })
    }
    const channel = teamsChannel()
    const sendMessage = vi.fn(async () => 'sent-fixture')
    const adapter: ChannelAdapter = {
      channelType: 'teams',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage,
      editMessage: vi.fn(async () => undefined),
    }
    const result = {
      id: 'cron-result-fixture-1',
      origin: {
        channelType: 'teams' as const,
        channelId: '19:cron-conversation@thread.tacv2',
        sender: 'teams-user-fixture',
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-a',
        },
      },
      response: 'fixture scheduled result',
      cronJobId: JOB_ID,
      cronJobName: JOB_NAME,
      timestamp: new Date().toISOString(),
      status: 'completed' as const,
    }
    const acknowledgeCronResult = vi.fn(async () => undefined)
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
        getCronResults: vi.fn(async () => [result]),
        acknowledgeCronResult,
      } as never,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('teams', channel), adapter]]),
      channels: [channel],
      sleep: async () => undefined,
    })
    const resolved = new Map<string, ResolvedCredentials>([
      [channel.name, { teamsAppPassword: 'fixture-teams-password' }],
    ])
    await reader.initializeAdapters(resolved)

    await reader.pollCycle()

    const deliveryLines = captured.filter(line => line.includes('[Main] Delivering cron result:'))
    // Positive witness: the result was delivered and its delivery line emitted once.
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(deliveryLines).toEqual([
      '[Main] Delivering cron result: cron-job-fixture-1 \u2192 teams:19:cron-conversation@thread.tacv2',
    ])
    expect(deliveryLines[0]).toContain(JOB_ID)
    expect(captured.join('\n')).not.toContain(JOB_NAME)
    expect(captured.join('\n')).not.toContain('ops-alerts-fixture')
    expect(result.cronJobName).toBe(JOB_NAME)
  })
})
