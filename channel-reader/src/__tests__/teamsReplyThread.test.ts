/**
 * Issue #1640 D16, X707 (D16-T1; C3 rows R134, R135, R738, R740, R742): Teams
 * personal and group chats have no session thread, so channel-reader sends their
 * reply target to mcp-host as `replyThreadId` (`replyThreadIdField`). A Teams
 * channel keeps replying in its session thread and sends no key. Each case runs
 * the real `teamsMessageFromHandoff` and the real `RPCClient` against a fetch
 * stub, and asserts the body mcp-host receives.
 *
 * The personal-chat and channel bodies asserted here are copied into
 * `mcp-host/src/workflow/__tests__/fixtures/channelReaderReplyThreadPayloads.ts`,
 * which D16-T2 and S116 feed to the mcp-host consumer. Copy any change there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { RPCClient, replyThreadIdField } from '../rpcClient'
import type { Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const NOW = new Date('2026-11-30T10:00:00.000Z')
const WORKFLOW_RUN_ID = '11111111-2222-4333-8444-555555555555'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'teams-cc',
}

function teamsMessage(handoff: TeamsMessageHandoff): Message {
  const reader = new ChannelReader({
    rpcClient: {} as NonNullable<ChannelReaderOptions['rpcClient']>,
    notificationDeliveryClient: null,
    adapters: new Map(),
  })
  const message = (
    reader as unknown as {
      teamsMessageFromHandoff: (input: TeamsMessageHandoff) => Message | null
    }
  ).teamsMessageFromHandoff(handoff)
  if (!message) throw new Error('teamsMessageFromHandoff refused the handoff')
  return message
}

function chatHandoff(
  conversationId: string,
  providerChannelType: string | undefined
): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content: 'run the report',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: conversationId,
    providerConversationId: conversationId,
    providerReplyToMessageId: 'chat-reply-1',
    ...(providerChannelType === undefined ? {} : { providerChannelType }),
    providerEventId: `teams:tenant-1:${conversationId}:activity-1`,
    providerMessageId: 'activity-1',
    serviceUrl: SERVICE_URL,
    providerTarget: PROVIDER_TARGET,
  }
}

const CHANNEL_HANDOFF: TeamsMessageHandoff = {
  kind: 'teams.message',
  content: 'run the report',
  providerUserId: 'teams-user-1',
  providerWorkspaceId: 'tenant-1',
  providerChannelId: '19:channel-1@thread.tacv2',
  providerConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
  providerThreadRootId: 'root-post-1',
  providerReplyToMessageId: 'root-post-1',
  providerChannelType: 'channel',
  providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:activity-2',
  providerMessageId: 'activity-2',
  serviceUrl: SERVICE_URL,
  providerTarget: PROVIDER_TARGET,
}

/** D16-T1: Teams personal chat. */
const TEAMS_PERSONAL_CHAT_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: 'personal-conversation-1',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-1',
  hostRef: 'test-host',
  replyThreadId: 'chat-reply-1',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'personal-conversation-1',
    providerChannelType: 'personal',
    providerEventId: 'teams:tenant-1:personal-conversation-1:activity-1',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}

/** D16-T1: Teams group chat. */
const TEAMS_GROUP_CHAT_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: '19:group-chat-1@thread.v2',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-1',
  hostRef: 'test-host',
  replyThreadId: 'chat-reply-1',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:group-chat-1@thread.v2',
    providerChannelType: 'groupChat',
    providerEventId: 'teams:tenant-1:19:group-chat-1@thread.v2:activity-1',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}

/** D16-T1 (R738): Teams message whose handoff has no `providerChannelType`. */
const TEAMS_UNTYPED_CHAT_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: 'personal-conversation-2',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-1',
  hostRef: 'test-host',
  replyThreadId: 'chat-reply-1',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'personal-conversation-2',
    providerChannelType: null,
    providerEventId: 'teams:tenant-1:personal-conversation-2:activity-1',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}

/** D16-T1 (R134): Teams channel thread; no `replyThreadId` key. */
const TEAMS_CHANNEL_THREAD: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: '19:channel-1@thread.tacv2;messageid=root-post-1',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-2',
  hostRef: 'test-host',
  threadId: 'root-post-1',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerChannelType: 'channel',
    providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:activity-2',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}

const CASES: Array<[string, TeamsMessageHandoff, Record<string, unknown>]> = [
  [
    'a personal chat',
    chatHandoff('personal-conversation-1', 'personal'),
    TEAMS_PERSONAL_CHAT_REPLY,
  ],
  ['a group chat', chatHandoff('19:group-chat-1@thread.v2', 'groupChat'), TEAMS_GROUP_CHAT_REPLY],
  [
    'a message without providerChannelType',
    chatHandoff('personal-conversation-2', undefined),
    TEAMS_UNTYPED_CHAT_REPLY,
  ],
  ['a channel thread', CHANNEL_HANDOFF, TEAMS_CHANNEL_THREAD],
]

function stubFetch(responseBody: Record<string, unknown>) {
  const fetchStub = vi.fn(
    async () =>
      new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
  )
  vi.stubGlobal('fetch', fetchStub)
  return fetchStub
}

/** The one request the fetch stub received: its URL and parsed body. */
function onlyRequest(fetchStub: ReturnType<typeof stubFetch>): [string, Record<string, unknown>] {
  // Witness: the stub received exactly one request.
  expect(fetchStub).toHaveBeenCalledTimes(1)
  const [url, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit]
  return [url, JSON.parse(String(init.body)) as Record<string, unknown>]
}

describe('Teams reply target on the mcp-host payloads (X707)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each(CASES)('D16-T1: sendMessage for %s', async (_label, handoff, expected) => {
    const fetchStub = stubFetch({ success: true, status: 'completed', response: 'ok' })

    const response = await new RPCClient('http://mcp-host.test').sendMessage(teamsMessage(handoff))

    expect(response.success).toBe(true)
    const [url, body] = onlyRequest(fetchStub)
    expect(url).toBe('http://mcp-host.test/v1/runtime/messages')
    expect(body).toEqual(expected)
    if (handoff.providerChannelType === 'channel') {
      expect(body).not.toHaveProperty('replyThreadId')
      expect(body.threadId).toBe('root-post-1')
    } else {
      // R742: the session partition stays absent for chats.
      expect(body).not.toHaveProperty('threadId')
      expect(body.replyThreadId).toBe(handoff.providerReplyToMessageId)
    }
  })

  it.each(CASES)(
    'D16-T1: downloadWorkflowResultByRun source for %s',
    async (_label, handoff, expected) => {
      const fetchStub = stubFetch({ success: true, status: 'completed', response: 'ready' })

      const response = await new RPCClient('http://mcp-host.test').downloadWorkflowResultByRun(
        teamsMessage(handoff),
        WORKFLOW_RUN_ID
      )

      expect(response.success).toBe(true)
      const [url, body] = onlyRequest(fetchStub)
      expect(url).toBe('http://mcp-host.test/v1/runtime/workflow-results/latest')
      expect(body.workflowRunId).toBe(WORKFLOW_RUN_ID)
      expect(body.source).toEqual({
        channelType: expected.channelType,
        channelId: expected.channelId,
        sender: expected.sender,
        messageId: expected.messageId,
        timestamp: expected.timestamp,
        ...('threadId' in expected ? { threadId: expected.threadId } : {}),
        ...('replyThreadId' in expected ? { replyThreadId: expected.replyThreadId } : {}),
      })
    }
  )

  it('D16-T1 (R740): a Teams chat without a reply id sends replyThreadId null', () => {
    const message = teamsMessage(chatHandoff('personal-conversation-1', 'personal'))
    message.replyToMessageId = null

    expect(replyThreadIdField(message)).toEqual({ replyThreadId: null })
  })
})
