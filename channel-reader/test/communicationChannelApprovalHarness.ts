import { beforeAll, vi } from 'vitest'
import type { ResolvedCredentials } from '../src/credentials'
import type { ChannelAdapter, CommunicationChannelCRD, Message } from '../src/types'

export let ChannelReader: typeof import('../src/main').ChannelReader

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
})

export function makeMessage(content: string): Message {
  return {
    channelType: 'telegram',
    channelId: 'telegram-chat-1',
    sender: '123456',
    content,
    timestamp: new Date('2026-05-04T00:00:00.000Z'),
    messageId: `msg-${content.replace(/\W+/g, '-')}`,
  }
}

export function makeChannel(): CommunicationChannelCRD {
  return {
    name: 'shared-telegram',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      telegram: [{ channelId: 'telegram-chat-1', userIds: ['123456'] }],
    },
  }
}

export function makeRpcClient(overrides: Record<string, unknown> = {}) {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(),
    getBaseUrl: vi.fn(() => 'http://shared-mcp-host.test'),
    getTaskResult: vi.fn(),
    sendApproval: vi.fn(),
    sendDenial: vi.fn(),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true, duplicate: false })),
    resolveWorkflowApproval: vi.fn(async () => null),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(),
    ...overrides,
  }
}

/**
 * A Slack adapter stub reporting `teamId` as its auth.test workspace, the way
 * SlackAdapter.connectedTeamId does after connect. `null` stands for an
 * adapter whose auth.test failed or that is not connected.
 */
export function makeSlackAdapter(teamId: string | null): ChannelAdapter & {
  connectedTeamId: () => string | null
} {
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

/**
 * Binds `adapterKey` to a CommunicationChannel, as initializeAdapters does for
 * each channel it starts an adapter for, so message-time lookups (replies,
 * handoffs) resolve the channel to its own adapter. It builds no workflow
 * approval poll target: a test that polls deliveries runs initializeAdapters
 * through `readerWithCredentials`.
 */
export function bindChannelAdapter(
  reader: unknown,
  medium: 'telegram' | 'slack' | 'teams',
  channel: { namespace: string; name: string },
  adapterKey: string
): void {
  ;(
    reader as { adapterKeysByCommunicationChannel: Map<string, string> }
  ).adapterKeysByCommunicationChannel.set(
    `${medium}:${channel.namespace}/${channel.name}`,
    adapterKey
  )
}

/** The structured lines logCaughtError wrote through `spy` with message `msg`. */
export function structuredLogLines(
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

/** The adapter key initializeAdapters uses for the channel it starts an adapter from. */
export function adapterKeyFor(
  medium: 'telegram' | 'slack' | 'teams',
  channel: { namespace: string; name: string }
): string {
  return `${medium}:${channel.namespace}/${channel.name}`
}

/**
 * A ChannelReader whose initializeAdapters reads `credentials` by channel name,
 * the way the production credentials resolver reads each channel's Secret.
 * Adapters are injected under their real keys (`adapterKeyFor`), so
 * initializeAdapters connects and binds them instead of building real ones.
 * The caller runs initializeAdapters, which builds the workflow approval poll
 * targets.
 */
export function readerWithCredentials(
  options: Omit<
    NonNullable<ConstructorParameters<typeof import('../src/main').ChannelReader>[0]>,
    'credentialsResolver'
  >,
  credentials: Record<string, ResolvedCredentials>
): InstanceType<typeof import('../src/main').ChannelReader> {
  return new ChannelReader({
    sleep: async () => undefined,
    ...options,
    credentialsResolver: {
      resolve: async (channel: CommunicationChannelCRD) => credentials[channel.name] ?? {},
    },
  })
}
