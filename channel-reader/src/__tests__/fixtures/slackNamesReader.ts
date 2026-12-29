/**
 * The real SlackAdapter, context read and ChannelReader against the Slack Web
 * API of `slackNamesWorkspace.ts` and a stub of mcp-host.
 */
import { expect, vi } from 'vitest'
import { SlackAdapter } from '../../channels/slack'
import type { SlackMessageHandoff } from '../../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../../main'
import type { SlackContextSendersAnswer, SlackContextSendersRequest } from '../../slackContextRead'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../../types'
import { contextSendersAnswer } from './contextSendersAnswers'
import {
  CHANNEL_ID,
  CLIENTS_PER_CONNECTION,
  ROOT_TS,
  WORKSPACE_ID,
  slackWorkspace,
  ts,
} from './slackNamesWorkspace'

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-names',
}
const SLACK_CHANNEL = adapterTestChannel('slack', PROVIDER_TARGET.communicationChannelName, {
  namespace: PROVIDER_TARGET.communicationChannelNamespace,
  hostRef: PROVIDER_TARGET.hostRef,
  spec: { slackSettings: { workspaceId: WORKSPACE_ID } },
})

/** A connected reader; `deliver` hands it one Slack message and returns what mcp-host got, or null. */
export async function namesReader(
  classify: (ids: readonly string[]) => SlackContextSendersAnswer = contextSendersAnswer
) {
  const forwarded: Message[] = []
  const contextSenders = vi.fn(async (request: SlackContextSendersRequest) => ({
    ok: true as const,
    answer: classify(request.senderIds),
  }))
  const completed = { success: true, status: 'completed' as const, response: 'ok' }
  const rpc = {
    healthCheck: async () => true,
    getBaseUrl: () => 'http://mcp-host.test',
    getTaskResult: async () => completed,
    sendMessage: async (message: Message) => {
      forwarded.push(message)
      return completed
    },
    authorizeProviderMessage: async () => ({ authorized: true }),
    contextSenders,
    fetchDeliveries: async () => [],
    getCronResults: async () => [],
  } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>
  const adapter = new SlackAdapter()
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([
      [channelAdapterKey('slack', SLACK_CHANNEL), adapter],
    ]),
    channels: [SLACK_CHANNEL],
  })
  await reader.initializeAdapters(channelCredentials([SLACK_CHANNEL]))
  expect(slackWorkspace.built).toBe(CLIENTS_PER_CONNECTION)
  let events = 0
  const handOff = (overrides: Partial<SlackMessageHandoff> = {}) => {
    events += 1
    return reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'hello',
      providerUserId: 'U0MEMBER001',
      providerWorkspaceId: WORKSPACE_ID,
      providerChannelId: CHANNEL_ID,
      providerEventId: `slack:${WORKSPACE_ID}:${CHANNEL_ID}:event-${events}`,
      providerMessageTs: ts(9000 + events),
      threadTs: ROOT_TS,
      responseThreadTs: null,
      providerTarget: PROVIDER_TARGET,
      mentionedTargetBot: true,
      ...overrides,
    })
  }
  return {
    adapter,
    reader,
    forwarded,
    contextSenders,
    handOff,
    async deliver(overrides: Partial<SlackMessageHandoff> = {}): Promise<Message | null> {
      const before = forwarded.length
      await handOff(overrides)
      await reader.flushConversationQueues()
      expect(forwarded.length - before).toBeLessThanOrEqual(1)
      return forwarded[before] ?? null
    },
  }
}
