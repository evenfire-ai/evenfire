/**
 * A Slack adapter without `lookUpNames` fails the Slack message before any turn
 * runs. Production has no such adapter: `SlackAdapter` always has the method.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChannelReader } from '../main'
import type { ChannelAdapter, Message } from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const PERSON = 'U0PERSON001'

function setup(channelType: 'slack' | 'telegram') {
  const adapter: ChannelAdapter = {
    channelType,
    connect: async () => undefined,
    disconnect: async () => undefined,
    canDeliver: () => true,
    fetchMessages: async () => [],
    sendMessage: vi.fn(async () => 'sent-1'),
    editMessage: vi.fn(async () => undefined),
    readHistory: vi.fn(async () => []),
  }
  const rpc = {
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    sendMessage: vi.fn(async (_message: Message) => ({
      success: true,
      status: 'completed' as const,
      response: 'ok',
    })),
  }
  const reader = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: null,
    adapters: new Map([[channelType, adapter]]),
  })
  const internals = reader as unknown as {
    adapterKeysByCommunicationChannel: Map<string, string>
    enqueueConversationMessage(message: Message): { ok: boolean }
  }
  // What bindAdapterToCommunicationChannel does for the channel the messages name.
  internals.adapterKeysByCommunicationChannel.set(`${channelType}:channels/names-cc`, channelType)
  const enqueue = (message: Message) => internals.enqueueConversationMessage(message)
  return { adapter, rpc, reader, enqueue }
}

function message(
  channelType: 'slack' | 'telegram',
  id: string,
  channelId = 'D0DIRECT001'
): Message {
  return {
    channelType,
    channelId,
    sender: PERSON,
    content: `question ${id}`,
    timestamp: new Date(),
    messageId: id,
    providerIdentity: {
      medium: channelType,
      providerUserId: PERSON,
      providerWorkspaceId: 'T0WORKSPACE',
      providerChannelId: channelId,
      providerEventId: `${channelType}:${id}`,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'names-cc',
      },
    },
  }
}

const logged = (level: 'error' | 'warn', msg: string) =>
  vi
    .mocked(console[level])
    .mock.calls.map(call => String(call[0]))
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.msg === msg)

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
})

it('a Slack message is logged and not forwarded, and the next one of the conversation runs', async () => {
  const { adapter, rpc, reader, enqueue } = setup('slack')
  expect(enqueue(message('slack', 'm1'))).toEqual({ ok: true })
  await reader.flushConversationQueues()
  // Witness: the message got as far as the authorization, then failed.
  expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
  expect(logged('error', 'conversation_worker_failed')).toHaveLength(1)
  expect(JSON.stringify(logged('error', 'conversation_worker_failed'))).toContain(
    'the Slack adapter cannot look up names'
  )
  expect(rpc.sendMessage).not.toHaveBeenCalled()

  adapter.lookUpNames = noSlackNames
  expect(enqueue(message('slack', 'm2'))).toEqual({ ok: true })
  await reader.flushConversationQueues()
  expect(rpc.sendMessage.mock.calls.map(([sent]) => sent.content)).toEqual(['question m2'])
  expect(logged('error', 'conversation_worker_failed')).toHaveLength(1)
})

it('a mention that reads its channel gets the failed-read reply and no turn', async () => {
  const { adapter, rpc, reader } = setup('slack')
  await reader.handleMessages([
    {
      ...message('slack', 'm1', 'C0PUBLIC001'),
      mentionedTargetBot: true,
      slackMessageTs: '1700000000.000100',
    },
  ])
  expect(adapter.readHistory).toHaveBeenCalledTimes(1)
  expect(logged('warn', 'slack_context_read_failed')).toHaveLength(1)
  expect(JSON.stringify(logged('warn', 'slack_context_read_failed'))).toContain(
    'the Slack adapter cannot look up names'
  )
  expect(vi.mocked(adapter.sendMessage).mock.calls.map(call => call[1])).toEqual([
    'I could not read this conversation (slack_unavailable). Mention me again.',
  ])
  expect(rpc.sendMessage).not.toHaveBeenCalled()
})

it('a Telegram message needs no name lookup', async () => {
  const { rpc, reader } = setup('telegram')
  await reader.handleMessages([message('telegram', 'm1')])
  expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
})
