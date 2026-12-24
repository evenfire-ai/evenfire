/**
 * Issue #1640 D16, X707 (D16-T1; C3 rows R134, R135, R738, R740, R742): Teams
 * personal and group chats have no session thread, so channel-reader sends their
 * reply target to mcp-host as `replyThreadId` (`replyThreadIdField`). A Teams
 * channel message is answered in its session thread, or at the top level when it
 * has none, and sends no key. Each case runs
 * the real `teamsMessageFromHandoff` and the real `RPCClient` against a fetch
 * stub, and asserts the body mcp-host receives.
 *
 * The personal-chat and channel bodies asserted here are copied into
 * `mcp-host/src/workflow/__tests__/fixtures/channelReaderReplyThreadPayloads.ts`,
 * which D16-T2 and S116 feed to the mcp-host consumer. Copy any change there.
 *
 * The two Teams channel "Download result" request bodies asserted below
 * (`TEAMS_CHANNEL_PRESS_IN_THREAD_RESULT_REQUEST`,
 * `TEAMS_CHANNEL_PRESS_ON_ROOT_CARD_RESULT_REQUEST`) are copied into the same
 * mcp-host fixture file, where the route test of
 * `mcp-host/src/__tests__/server.interface.contract.test.ts` sends them. Copy any
 * change there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../channels/teams'
import type { TeamsEnrollmentHandoff, TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { ProgressStreamOptions } from '../progressClient'
import { RPCClient, replyThreadIdField } from '../rpcClient'
import type { Attachment, CommunicationChannelCRD, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const streams = vi.hoisted(() => [] as ProgressStreamOptions[])
vi.mock('../progressClient', () => ({
  createProgressStream: (options: ProgressStreamOptions) => {
    streams.push(options)
    return { close: vi.fn(), steps: [] }
  },
}))

const NOW = new Date('2026-11-30T10:00:00.000Z')
const WORKFLOW_RUN_ID = '11111111-2222-4333-8444-555555555555'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'teams-cc',
}

function teamsMessage(
  handoff: TeamsMessageHandoff,
  channels: CommunicationChannelCRD[] = []
): Message {
  const reader = new ChannelReader({
    rpcClient: {} as NonNullable<ChannelReaderOptions['rpcClient']>,
    notificationDeliveryClient: null,
    adapters: new Map(),
    channels,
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
    providerThreadRootId: 'activity-1',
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
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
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
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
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
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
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
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
}

/** A top-level post of the channel, answered at the top level: neither thread field. */
const TEAMS_CHANNEL_TOP_LEVEL_MESSAGE: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'teams',
  channelId: '19:channel-1@thread.tacv2',
  sender: 'teams-user-1',
  timestamp: '2026-11-30T10:00:00.000Z',
  messageId: 'activity-3',
  hostRef: 'test-host',
  metadata: { serviceUrl: 'https://smba.trafficmanager.net/amer/' },
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:channel-1@thread.tacv2',
    providerChannelType: 'channel',
    providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:activity-3',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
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
      expect(body.providerIdentity).toEqual(expected.providerIdentity)
      const source = body.source as Record<string, unknown>
      const headers = (fetchStub.mock.calls[0] as unknown as [string, RequestInit])[1].headers
      expect(headers).toEqual({
        'Content-Type': 'application/json',
        'x-clerum-edge-caller': 'channel-reader',
        'x-clerum-edge-host-ref': 'test-host',
        'x-clerum-edge-channel-type': source.channelType,
        'x-clerum-edge-channel-id': source.channelId,
        'x-clerum-edge-sender': source.sender,
      })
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

  it('a top-level channel post with threads off sends the channel and no thread', async () => {
    const fetchStub = stubFetch({ success: true, status: 'completed', response: 'ok' })
    const threadsOff: CommunicationChannelCRD = {
      name: PROVIDER_TARGET.communicationChannelName,
      namespace: PROVIDER_TARGET.communicationChannelNamespace,
      spec: { hostRef: PROVIDER_TARGET.hostRef, teamsSettings: { replyInThreads: false } },
    }

    await new RPCClient('http://mcp-host.test').sendMessage(
      teamsMessage(
        {
          ...CHANNEL_HANDOFF,
          providerConversationId: '19:channel-1@thread.tacv2;messageid=activity-3',
          providerThreadRootId: 'activity-3',
          providerReplyToMessageId: 'activity-3',
          providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:activity-3',
          providerMessageId: 'activity-3',
        },
        [threadsOff]
      )
    )

    expect(onlyRequest(fetchStub)[1]).toEqual(TEAMS_CHANNEL_TOP_LEVEL_MESSAGE)
  })

  it('D16-T1 (R740): a Teams chat without a reply id sends replyThreadId null', () => {
    const message = teamsMessage(chatHandoff('personal-conversation-1', 'personal'))
    message.replyToMessageId = null

    expect(replyThreadIdField(message)).toEqual({ replyThreadId: null })
  })
})

// The ids and bodies below are those that `workflow-approval-request-reader/test/server.test.ts`
// asserts for the hand-off the approval reader produces from a Teams activity
// ("hands a Teams message off with …"). Copy any change there.
const PLACEMENT_CHANNEL = '19:placement@thread.tacv2'
const ROOT_ID = '1764500000100'
const CARD_ID = '1764500000200'

function producedHandoff(activity: {
  id: string
  root: string
  replyTo: string
  source?: string
  press?: boolean
}): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    ...(activity.press
      ? { content: 'Download the completed workflow result', workflowRunId: WORKFLOW_RUN_ID }
      : { content: 'status please' }),
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: PLACEMENT_CHANNEL,
    providerConversationId: `${PLACEMENT_CHANNEL};messageid=${activity.root}`,
    providerThreadRootId: activity.root,
    providerReplyToMessageId: activity.replyTo,
    ...(activity.source === undefined ? {} : { providerSourceMessageId: activity.source }),
    providerChannelType: 'channel',
    providerEventId: `teams:tenant-1:${PLACEMENT_CHANNEL}:${activity.id}`,
    providerMessageId: activity.id,
    serviceUrl: SERVICE_URL,
    providerTarget: PROVIDER_TARGET,
  }
}

const TYPED_TOP_LEVEL = producedHandoff({
  id: '1764500001001',
  root: '1764500001001',
  replyTo: '1764500001001',
  source: '1764500001001',
})
const TYPED_IN_THREAD = producedHandoff({
  id: '1764500001002',
  root: ROOT_ID,
  replyTo: ROOT_ID,
  source: '1764500001002',
})
const PRESS_ON_ROOT_CARD = producedHandoff({
  id: 'f:placement-press-root',
  root: CARD_ID,
  replyTo: CARD_ID,
  source: CARD_ID,
  press: true,
})
const PRESS_IN_THREAD = producedHandoff({
  id: 'f:placement-press-thread',
  root: ROOT_ID,
  replyTo: CARD_ID,
  source: CARD_ID,
  press: true,
})

/**
 * The request channel-reader sends to mcp-host for a "Download result" press
 * on a card inside the triggering thread (`PRESS_IN_THREAD`). The identity names
 * the channel; the source names the thread. Copied into the mcp-host fixture
 * `TEAMS_CHANNEL_PRESS_IN_THREAD_RESULT_REQUEST`.
 */
const TEAMS_CHANNEL_PRESS_IN_THREAD_RESULT_REQUEST: Record<string, unknown> = {
  workflowRunId: '11111111-2222-4333-8444-555555555555',
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:placement@thread.tacv2',
    providerChannelType: 'channel',
    providerEventId: 'teams:tenant-1:19:placement@thread.tacv2:f:placement-press-thread',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
  source: {
    channelType: 'teams',
    channelId: '19:placement@thread.tacv2;messageid=1764500000100',
    sender: 'teams-user-1',
    messageId: 'f:placement-press-thread',
    timestamp: '2026-11-30T10:00:00.000Z',
    threadId: '1764500000100',
  },
}

/**
 * The same request for a press on a card that is a root post
 * (`PRESS_ON_ROOT_CARD`). Copied into the mcp-host fixture
 * `TEAMS_CHANNEL_PRESS_ON_ROOT_CARD_RESULT_REQUEST`.
 */
const TEAMS_CHANNEL_PRESS_ON_ROOT_CARD_RESULT_REQUEST: Record<string, unknown> = {
  workflowRunId: '11111111-2222-4333-8444-555555555555',
  providerIdentity: {
    medium: 'teams',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: '19:placement@thread.tacv2',
    providerChannelType: 'channel',
    providerEventId: 'teams:tenant-1:19:placement@thread.tacv2:f:placement-press-root',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-cc',
    },
  },
  source: {
    channelType: 'teams',
    channelId: '19:placement@thread.tacv2;messageid=1764500000200',
    sender: 'teams-user-1',
    messageId: 'f:placement-press-root',
    timestamp: '2026-11-30T10:00:00.000Z',
    threadId: '1764500000200',
  },
}

/** The headers `RPCClient.runtimeHeaders` sets for a request whose source is `body.source`. */
function expectedResultRequestHeaders(body: Record<string, unknown>): Record<string, string> {
  const source = body.source as { channelType: string; channelId: string; sender: string }
  return {
    'Content-Type': 'application/json',
    'x-clerum-edge-caller': 'channel-reader',
    'x-clerum-edge-host-ref': 'test-host',
    'x-clerum-edge-channel-type': source.channelType,
    'x-clerum-edge-channel-id': source.channelId,
    'x-clerum-edge-sender': source.sender,
  }
}

describe('download request for a Teams channel press', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('sends the channel identity and the thread source for a press in the triggering thread', async () => {
    const fetchStub = stubFetch({ success: true, status: 'completed', response: 'ready' })

    const response = await new RPCClient('http://mcp-host.test').downloadWorkflowResultByRun(
      teamsMessage(PRESS_IN_THREAD),
      WORKFLOW_RUN_ID
    )

    expect(response.success).toBe(true)
    const [url, body] = onlyRequest(fetchStub)
    expect(url).toBe('http://mcp-host.test/v1/runtime/workflow-results/latest')
    expect(body).toEqual(TEAMS_CHANNEL_PRESS_IN_THREAD_RESULT_REQUEST)
    const init = (fetchStub.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.headers).toEqual(
      expectedResultRequestHeaders(TEAMS_CHANNEL_PRESS_IN_THREAD_RESULT_REQUEST)
    )
  })

  it('sends the channel identity and the card source for a press on a root-post card', async () => {
    const fetchStub = stubFetch({ success: true, status: 'completed', response: 'ready' })

    const response = await new RPCClient('http://mcp-host.test').downloadWorkflowResultByRun(
      teamsMessage(PRESS_ON_ROOT_CARD),
      WORKFLOW_RUN_ID
    )

    expect(response.success).toBe(true)
    const [url, body] = onlyRequest(fetchStub)
    expect(url).toBe('http://mcp-host.test/v1/runtime/workflow-results/latest')
    expect(body).toEqual(TEAMS_CHANNEL_PRESS_ON_ROOT_CARD_RESULT_REQUEST)
    const init = (fetchStub.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.headers).toEqual(
      expectedResultRequestHeaders(TEAMS_CHANNEL_PRESS_ON_ROOT_CARD_RESULT_REQUEST)
    )
  })
})

/** Where one Teams request went: the conversation and the message it replies to or edits. */
type TeamsCall = {
  method: string
  conversation: string
  message?: string
  text?: string
  /** The values of the buttons of a card. */
  buttons?: string[]
}

/**
 * A reader over a real TeamsAdapter. `replyInThreads` is the setting of the
 * CommunicationChannel; undefined leaves it out. Every linked conversation stores
 * the opposite in the per-conversation field, which nothing reads.
 */
async function placementReader(options: {
  replyInThreads?: boolean
  conversationId?: string
  rpc?: Record<string, unknown>
}) {
  const calls: TeamsCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: { method?: string; body?: unknown }) => {
      const path = String(url)
      if (!path.startsWith(SERVICE_URL)) {
        return Response.json({ access_token: 'fake-test-token', expires_in: 3600 })
      }
      const [, conversation, message] = /conversations\/([^/]+)\/activities(?:\/(.+))?$/.exec(path)!
      const activity = JSON.parse(String(init?.body)) as {
        text?: string
        attachments?: Array<{ content?: { actions?: Array<{ data: { action: string } }> } }>
      }
      const actions = activity.attachments?.[0]?.content?.actions
      calls.push({
        method: String(init?.method),
        conversation: decodeURIComponent(conversation!),
        ...(message ? { message: decodeURIComponent(message) } : {}),
        text: activity.text,
        ...(actions ? { buttons: actions.map(action => action.data.action) } : {}),
      })
      return Response.json({ id: `posted-${calls.length}` })
    })
  )
  const linkedConversation = {
    channelId: options.conversationId ?? PLACEMENT_CHANNEL,
    tenantId: 'tenant-1',
    replyInThreads: options.replyInThreads === false,
  }
  const channel: CommunicationChannelCRD = {
    name: PROVIDER_TARGET.communicationChannelName,
    namespace: PROVIDER_TARGET.communicationChannelNamespace,
    spec: {
      hostRef: PROVIDER_TARGET.hostRef,
      credentialsSecretRef: { name: 'cc-teams-cc-credentials' },
      teamsSettings: {
        appId: 'fixture-teams-app',
        tenantId: 'tenant-1',
        ...(options.replyInThreads === undefined ? {} : { replyInThreads: options.replyInThreads }),
      },
      teams: [linkedConversation],
    },
  }
  const rpc = {
    getBaseUrl: () => 'http://mcp-host.test',
    sendMessage: vi.fn(async () => ({ success: true, status: 'pending', taskId: 'task-1' })),
    getTaskResult: vi.fn(async () => ({
      success: true,
      status: 'completed',
      response: 'The answer.',
    })),
    ...options.rpc,
  }
  const reader = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: null,
    channels: [channel],
  })
  await reader.initializeAdapters(
    new Map([[channel.name, { teamsAppPassword: 'fixture-password' }]])
  )
  return { reader, calls, rpc, channel }
}

/** Send `handoff` as a chat message and wait for its bubble and its answer. */
async function chat(h: Awaited<ReturnType<typeof placementReader>>, handoff: TeamsMessageHandoff) {
  expect(await h.reader.handleTeamsHandoff(handoff)).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(streams).toHaveLength(1))
  streams[0]!.onTerminal({ taskId: 'task-1', status: 'completed' })
  await vi.waitFor(() => expect(h.calls.some(call => call.text === 'The answer.')).toBe(true))
  const [bubble, ...later] = h.calls
  const answer = later.at(-1)!
  expect(bubble!.method).toBe('POST')
  return {
    bubble: { conversation: bubble!.conversation, replyTo: bubble!.message },
    answer: { conversation: answer.conversation, text: answer.text },
    session: (h.rpc.sendMessage.mock.calls[0] as unknown as [Message])[0],
  }
}

describe('Teams placement of a chat answer', () => {
  beforeEach(() => {
    streams.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(console.log).mockRestore()
  })

  const inThread = (root: string) => `${PLACEMENT_CHANNEL};messageid=${root}`

  it.each([
    {
      name: 'a message typed inside a thread with threads off goes to the thread',
      handoff: TYPED_IN_THREAD,
      replyInThreads: false,
      target: { conversation: inThread(ROOT_ID), replyTo: ROOT_ID },
    },
    {
      name: 'a message typed at the top level with threads off goes to the top level',
      handoff: TYPED_TOP_LEVEL,
      replyInThreads: false,
      target: { conversation: PLACEMENT_CHANNEL, replyTo: undefined },
    },
    {
      name: 'a message typed inside a thread with threads on goes to the thread',
      handoff: TYPED_IN_THREAD,
      replyInThreads: true,
      target: { conversation: inThread(ROOT_ID), replyTo: ROOT_ID },
    },
    {
      name: 'a message typed at the top level with threads on goes under it',
      handoff: TYPED_TOP_LEVEL,
      replyInThreads: true,
      target: { conversation: inThread('1764500001001'), replyTo: '1764500001001' },
    },
    {
      name: 'a message typed at the top level with no setting goes under it',
      handoff: TYPED_TOP_LEVEL,
      replyInThreads: undefined,
      target: { conversation: inThread('1764500001001'), replyTo: '1764500001001' },
    },
    {
      name: 'a message whose root is null with threads off goes to the top level',
      handoff: { ...TYPED_TOP_LEVEL, providerThreadRootId: null },
      replyInThreads: false,
      target: { conversation: PLACEMENT_CHANNEL, replyTo: undefined },
    },
  ])('$name', async ({ handoff, replyInThreads, target }) => {
    const h = await placementReader({ replyInThreads })
    const run = await chat(h, handoff)

    expect(run.bubble).toEqual(target)
    expect(run.answer).toEqual({ conversation: target.conversation, text: 'The answer.' })
    // The session follows the place: the thread, or the channel without one.
    expect(run.session.channelId).toBe(target.conversation)
    expect(run.session.threadId).toBe(
      target.replyTo === undefined ? undefined : handoff.providerThreadRootId
    )
  })

  it('a CommunicationChannel that is not loaded counts as threads on', () => {
    // `teamsMessage` runs a reader with no channels.
    expect(teamsMessage(TYPED_TOP_LEVEL)).toMatchObject({
      channelId: inThread('1764500001001'),
      threadId: '1764500001001',
      replyToMessageId: '1764500001001',
    })
  })

  it.each(['personal', 'groupChat'])(
    'a %s chat with threads off keeps its conversation and its reply id',
    async providerChannelType => {
      const conversationId = 'chat-conversation-1'
      const h = await placementReader({ replyInThreads: false, conversationId })
      const run = await chat(h, {
        ...chatHandoff(conversationId, providerChannelType),
        providerSourceMessageId: 'activity-1',
      })

      expect(run.bubble).toEqual({ conversation: conversationId, replyTo: 'chat-reply-1' })
      expect(run.answer.conversation).toBe(conversationId)
      expect(run.session.threadId).toBeUndefined()
    }
  )

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['blank', '  '],
    ['not a string', 17 as unknown as string],
  ])('a source id that is %s counts as the id of the message', async (_name, source) => {
    const withSource = (handoff: TeamsMessageHandoff) => {
      const { providerSourceMessageId: _dropped, ...rest } = handoff
      return source === undefined ? rest : { ...rest, providerSourceMessageId: source }
    }
    const top = await placementReader({ replyInThreads: false })
    expect((await chat(top, withSource(TYPED_TOP_LEVEL))).bubble).toEqual({
      conversation: PLACEMENT_CHANNEL,
      replyTo: undefined,
    })
    streams.length = 0
    const inside = await placementReader({ replyInThreads: false })
    expect((await chat(inside, withSource(TYPED_IN_THREAD))).bubble).toEqual({
      conversation: inThread(ROOT_ID),
      replyTo: ROOT_ID,
    })
  })

  it('the source id is not sent to mcp-host', async () => {
    const fetchStub = stubFetch({ success: true, status: 'completed', response: 'ok' })
    const message = teamsMessage(PRESS_IN_THREAD)
    expect(message.sourceMessageId).toBe(CARD_ID)

    await new RPCClient('http://mcp-host.test').sendMessage(message)

    expect(JSON.stringify(onlyRequest(fetchStub)[1])).not.toContain(CARD_ID)
  })
})

describe('Teams placement of a workflow result', () => {
  const TEXT_FILE: Attachment = {
    id: 'result-1',
    kind: 'file',
    mimeType: 'text/plain',
    encoding: 'base64',
    dataBase64: Buffer.from('file contents').toString('base64'),
    filename: 'result.txt',
    sourceTool: 'workflow_result',
  }
  const download = (result: Record<string, unknown>) => ({
    downloadWorkflowResultByRun: vi.fn(async () => ({ success: true, ...result })),
  })
  const SENDS: Array<[string, Record<string, unknown>]> = [
    ['no download available', {}],
    ['a failed download', download({ success: false, error: 'not_found' })],
    [
      'a file for a direct chat only',
      download({ attachments: [{ ...TEXT_FILE, mimeType: 'application/pdf' }] }),
    ],
    ['a text file', download({ attachments: [TEXT_FILE] })],
    ['a text answer', download({ response: 'Done.' })],
  ]

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(console.warn).mockRestore()
    vi.mocked(console.log).mockRestore()
  })

  it.each(SENDS)(
    'a press on a root card with threads off is answered at the top level: %s',
    async (_name, rpc) => {
      const h = await placementReader({ replyInThreads: false, rpc })
      expect(await h.reader.handleTeamsHandoff(PRESS_ON_ROOT_CARD)).toEqual({ ok: true })

      // The post arrived, so the id without the suffix had its service URL.
      expect(h.calls).toEqual([
        { method: 'POST', conversation: PLACEMENT_CHANNEL, text: expect.any(String) },
      ])
    }
  )

  it.each(SENDS)(
    'a press on a card inside a thread with threads off is answered in it: %s',
    async (_name, rpc) => {
      const h = await placementReader({ replyInThreads: false, rpc })
      expect(await h.reader.handleTeamsHandoff(PRESS_IN_THREAD)).toEqual({ ok: true })

      expect(h.calls).toEqual([
        {
          method: 'POST',
          conversation: PRESS_IN_THREAD.providerConversationId,
          message: CARD_ID,
          text: expect.any(String),
        },
      ])
    }
  )

  it.each([
    ['a root card', PRESS_ON_ROOT_CARD],
    ['a card inside a thread', PRESS_IN_THREAD],
  ])('a press on %s with threads on is answered under the card', async (_name, handoff) => {
    const h = await placementReader({ replyInThreads: true, rpc: download({ response: 'Done.' }) })
    await h.reader.handleTeamsHandoff(handoff)

    expect(h.calls).toEqual([
      {
        method: 'POST',
        conversation: handoff.providerConversationId,
        message: CARD_ID,
        text: 'Done.',
      },
    ])
  })

  it('a press on a root card from a reader without the source id is answered under the card', async () => {
    const { providerSourceMessageId: _dropped, ...older } = PRESS_ON_ROOT_CARD
    const h = await placementReader({ replyInThreads: false, rpc: download({ response: 'Done.' }) })
    await h.reader.handleTeamsHandoff(older)

    expect(h.calls).toMatchObject([
      { conversation: older.providerConversationId, message: CARD_ID, text: 'Done.' },
    ])
  })

  it('a personal chat gets the file consent in its own conversation', async () => {
    const conversationId = 'personal-conversation-1'
    const sendFileConsent = vi.spyOn(TeamsAdapter.prototype, 'sendFileConsent')
    try {
      const h = await placementReader({
        replyInThreads: false,
        conversationId,
        rpc: download({ attachments: [TEXT_FILE] }),
      })
      await h.reader.handleTeamsHandoff({
        ...chatHandoff(conversationId, 'personal'),
        workflowRunId: WORKFLOW_RUN_ID,
      })

      expect(sendFileConsent).toHaveBeenCalledTimes(1)
      expect(h.calls).toMatchObject([
        { method: 'POST', conversation: conversationId, message: 'chat-reply-1' },
      ])
    } finally {
      sendFileConsent.mockRestore()
    }
  })
})

describe('Teams placement of an enrollment reply', () => {
  const enrollment = (
    ids: { message: string; root?: string },
    providerChannelType = 'channel'
  ): TeamsEnrollmentHandoff => ({
    kind: 'teams.enrollment',
    nonce: '400479',
    providerUserId: 'teams-user-1',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: PLACEMENT_CHANNEL,
    providerConversationId: ids.root
      ? `${PLACEMENT_CHANNEL};messageid=${ids.root}`
      : PLACEMENT_CHANNEL,
    providerReplyToMessageId: ids.root ?? ids.message,
    providerChannelType,
    providerEventId: `teams:tenant-1:${PLACEMENT_CHANNEL}:${ids.message}`,
    providerMessageId: ids.message,
    serviceUrl: SERVICE_URL,
    providerTarget: PROVIDER_TARGET,
  })
  const TOP_LEVEL = enrollment({ message: '1764500001001', root: '1764500001001' })
  const IN_THREAD = enrollment({ message: '1764500001002', root: ROOT_ID })

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(console.log).mockRestore()
  })

  const confirmed = {
    confirmTeamsLinkSession: vi.fn(async () => ({ ok: true, account: {} })),
  }
  const refused = {
    confirmTeamsLinkSession: vi.fn(async () => ({
      ok: false,
      error: 'link_session_expired',
      refused: true,
    })),
  }
  const topLevel = { conversation: PLACEMENT_CHANNEL, message: undefined }
  const under = (handoff: TeamsEnrollmentHandoff) => ({
    conversation: handoff.providerConversationId,
    message: handoff.providerReplyToMessageId,
  })

  // The confirm answer carries no reply setting: both outcomes read the channel's.
  it.each([
    ['confirmed, threads off, top level', confirmed, false, TOP_LEVEL, topLevel],
    ['confirmed, threads off, in a thread', confirmed, false, IN_THREAD, under(IN_THREAD)],
    ['confirmed, threads on, top level', confirmed, true, TOP_LEVEL, under(TOP_LEVEL)],
    ['confirmed, no setting, top level', confirmed, undefined, TOP_LEVEL, under(TOP_LEVEL)],
    ['refused, threads off, top level', refused, false, TOP_LEVEL, topLevel],
    ['refused, threads off, in a thread', refused, false, IN_THREAD, under(IN_THREAD)],
    ['refused, threads on, top level', refused, true, TOP_LEVEL, under(TOP_LEVEL)],
    ['refused, no setting, top level', refused, undefined, TOP_LEVEL, under(TOP_LEVEL)],
  ])('%s', async (name, rpc, replyInThreads, handoff, target) => {
    const h = await placementReader({ replyInThreads, rpc })
    expect(await h.reader.handleTeamsHandoff(handoff)).toEqual({ ok: true })

    expect(h.calls).toHaveLength(1)
    expect({ conversation: h.calls[0]!.conversation, message: h.calls[0]!.message }).toEqual(target)
    expect(h.calls[0]!.text).toContain(
      name.startsWith('confirmed') ? 'identity confirmed' : 'verification failed'
    )
  })

  it.each(['personal', 'groupChat'])('a %s chat keeps its conversation', async type => {
    const handoff = enrollment({ message: 'activity-1' }, type)
    const ok = await placementReader({ replyInThreads: false, rpc: confirmed })
    await ok.reader.handleTeamsHandoff(handoff)
    const failed = await placementReader({ replyInThreads: false, rpc: refused })
    await failed.reader.handleTeamsHandoff(handoff)

    expect(ok.calls).toMatchObject([
      { conversation: handoff.providerConversationId, message: 'activity-1' },
    ])
    expect(failed.calls).toMatchObject([
      { conversation: handoff.providerConversationId, message: 'activity-1' },
    ])
  })
})

/** A typed top-level post of the placement channel, as the approval reader hands it off. */
function typedAtTopLevel(
  id: string,
  content = 'status please',
  extra: Partial<TeamsMessageHandoff> = {}
): TeamsMessageHandoff {
  return { ...producedHandoff({ id, root: id, replyTo: id, source: id }), content, ...extra }
}

describe('Teams session of a top-level post with threads off', () => {
  beforeEach(() => {
    streams.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const inThread = (root: string) => `${PLACEMENT_CHANNEL};messageid=${root}`

  /** Deliver `handoff` and return once its run opened its progress stream. */
  async function startRun(
    h: Awaited<ReturnType<typeof placementReader>>,
    handoff: TeamsMessageHandoff
  ): Promise<ProgressStreamOptions> {
    const before = streams.length
    expect(await h.reader.handleTeamsHandoff(handoff)).toEqual({ ok: true })
    await h.reader.flushConversationQueues()
    expect(streams).toHaveLength(before + 1)
    return streams[before]!
  }

  function approvingRpc() {
    let tasks = 0
    return {
      sendMessage: vi.fn(async (_message: Message) => ({
        success: true,
        status: 'pending',
        taskId: `task-${++tasks}`,
      })),
      getTaskResult: vi.fn(
        async (_taskId: string): Promise<Record<string, unknown>> => ({
          success: true,
          status: 'pending',
        })
      ),
      sendApproval: vi.fn(async (_userId: string, _requestId: string) => ({ success: true })),
    }
  }

  const sessionsSent = (rpc: ReturnType<typeof approvingRpc>) =>
    rpc.sendMessage.mock.calls.map(([message]) => [message.channelId, message.threadId])

  it('is that of the channel for every one of them, and a thread keeps its own', async () => {
    const rpc = approvingRpc()
    const h = await placementReader({ replyInThreads: false, rpc })
    await startRun(h, typedAtTopLevel('1764500002001'))
    await startRun(h, typedAtTopLevel('1764500002002'))
    // A reply in the thread of the bot's own top-level answer.
    await startRun(
      h,
      producedHandoff({
        id: '1764500002003',
        root: 'posted-1',
        replyTo: 'posted-1',
        source: '1764500002003',
      })
    )

    expect(sessionsSent(rpc)).toEqual([
      [PLACEMENT_CHANNEL, undefined],
      [PLACEMENT_CHANNEL, undefined],
      [inThread('posted-1'), 'posted-1'],
    ])
  })

  it('follows the setting at the time each post arrives', async () => {
    const rpc = approvingRpc()
    const h = await placementReader({ replyInThreads: false, rpc })
    await startRun(h, typedAtTopLevel('1764500002001'))
    h.channel.spec.teamsSettings!.replyInThreads = true
    await startRun(h, typedAtTopLevel('1764500002002'))
    h.channel.spec.teamsSettings!.replyInThreads = false
    await startRun(h, typedAtTopLevel('1764500002003'))

    expect(sessionsSent(rpc)).toEqual([
      [PLACEMENT_CHANNEL, undefined],
      [inThread('1764500002002'), '1764500002002'],
      [PLACEMENT_CHANNEL, undefined],
    ])
  })

  it('its attachments are ingested under the session its run uses', async () => {
    const download = vi.spyOn(TeamsAdapter.prototype, 'downloadAttachment').mockResolvedValue({
      ok: true,
      bytes: Buffer.from('file contents'),
      filename: 'notes.txt',
      declaredMediaType: 'text/plain',
    })
    const rpc = {
      ...approvingRpc(),
      ingestChannelAttachment: vi.fn(async (_meta: Record<string, unknown>) => ({
        ok: true,
        attachmentId: 'attachment-1',
      })),
    }
    const h = await placementReader({ replyInThreads: false, rpc })
    await startRun(
      h,
      typedAtTopLevel('1764500002001', 'read this', {
        kind: 'teams.attachment-message.v1',
        attachments: [
          {
            providerAttachmentId: 'file-1',
            filename: 'notes.txt',
            declaredMediaType: 'text/plain',
            reportedSizeBytes: 13,
            downloadRef: {
              provider: 'teams',
              mode: 'file_download_info',
              downloadUrl: 'https://contoso.sharepoint.com/sites/docs/notes.txt',
              uniqueId: 'file-1',
            },
          },
        ],
      })
    )

    expect(download).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    const meta = rpc.ingestChannelAttachment.mock.calls[0]![0]
    expect(meta.channelId).toBe(PLACEMENT_CHANNEL)
    expect(meta).not.toHaveProperty('sessionThreadId')
    expect(sessionsSent(rpc)).toEqual([[PLACEMENT_CHANNEL, undefined]])
  })

  const suspend = async (stream: ProgressStreamOptions, taskId: string): Promise<void> => {
    await stream.onSuspended({
      taskId,
      requestId: `approval-${taskId}`,
      displayName: 'Shell',
      reason: 'approval_required',
    })
  }

  it('a bare /approve typed at the top level decides the prompt of an earlier post', async () => {
    const rpc = approvingRpc()
    const h = await placementReader({ replyInThreads: false, rpc })
    await suspend(await startRun(h, typedAtTopLevel('1764500002001', 'run the tool')), 'task-1')
    await startRun(h, typedAtTopLevel('1764500002002', 'and the weather?'))

    await h.reader.handleTeamsHandoff(
      typedAtTopLevel('1764500002003', '/approve', { mentionedTargetBot: true })
    )
    await h.reader.flushConversationQueues()

    expect(rpc.sendApproval.mock.calls.map(call => call[1])).toEqual(['approval-task-1'])
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', conversation: PLACEMENT_CHANNEL })
    expect(h.calls.at(-1)).not.toHaveProperty('message')
  })

  it('a run keeps its place when threads are turned on, and a press on its card is answered under it', async () => {
    const rpc = approvingRpc()
    const h = await placementReader({ replyInThreads: false, rpc })
    const stream = await startRun(h, typedAtTopLevel('1764500002001', 'run the tool'))
    await suspend(stream, 'task-1')
    const prompt = h.calls.at(-1)!
    expect(prompt).toMatchObject({
      method: 'PUT',
      conversation: PLACEMENT_CHANNEL,
      message: 'posted-1',
    })
    const approve = prompt.buttons!.find(value => value.startsWith('tool:a:'))!

    h.channel.spec.teamsSettings!.replyInThreads = true
    await h.reader.handleTeamsHandoff({
      ...producedHandoff({
        id: 'f:press-approve',
        root: 'posted-1',
        replyTo: 'posted-1',
        source: 'posted-1',
      }),
      content: approve,
    })
    await h.reader.flushConversationQueues()
    expect(rpc.sendApproval.mock.calls.map(call => call[1])).toEqual(['approval-task-1'])
    expect(h.calls.at(-1)).toMatchObject({
      method: 'POST',
      conversation: inThread('posted-1'),
      message: 'posted-1',
    })

    rpc.getTaskResult.mockResolvedValue({
      success: true,
      status: 'completed',
      response: 'The answer.',
    })
    await stream.onTerminal({ taskId: 'task-1', status: 'completed' })
    expect(h.calls.at(-1)).toEqual({
      method: 'PUT',
      conversation: PLACEMENT_CHANNEL,
      message: 'posted-1',
      text: 'The answer.',
    })
  })

  it.each([
    [
      'at the top level is a new top-level message',
      typedAtTopLevel('1764500002001'),
      { conversation: PLACEMENT_CHANNEL },
    ],
    ['inside a thread is posted in it', TYPED_IN_THREAD, { conversation: inThread(ROOT_ID) }],
  ])('the result of a task scheduled %s', async (_name, handoff, target) => {
    const rpc = {
      ...approvingRpc(),
      getCronResults: vi.fn(async (): Promise<unknown[]> => []),
      acknowledgeCronResult: vi.fn(async (_id: string) => undefined),
    }
    const h = await placementReader({ replyInThreads: false, rpc })
    await startRun(h, handoff)
    const source = rpc.sendMessage.mock.calls[0]![0]
    // The origin mcp-host's cronManage stores, pinned by
    // `mcp-host/src/session/__tests__/cronSessionKey.test.ts`.
    rpc.getCronResults.mockResolvedValue([
      {
        id: 'result-1',
        origin: {
          channelType: source.channelType,
          channelId: source.channelId,
          sender: source.sender,
          providerTarget: source.providerIdentity!.providerTarget,
          serviceUrl: source.providerIdentity!.serviceUrl,
        },
        response: 'The nightly report.',
        cronJobId: 'job-1',
        cronJobName: 'Nightly report',
        timestamp: new Date().toISOString(),
      },
    ])
    const before = h.calls.length
    await (h.reader as unknown as { pollCronResults(): Promise<void> }).pollCronResults()

    expect(h.calls.slice(before)).toEqual([
      { method: 'POST', ...target, text: 'The nightly report.' },
    ])
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
  })

  // Known gap, the same as in Slack with threads off, in a chat and inside one
  // thread: a post that waits in the shared session longer than the result poll
  // never gets its answer. The change that fixes the poll turns this test around.
  it('known gap: a post that waits more than 30 minutes in the session gets no answer', async () => {
    vi.useFakeTimers()
    const rpc = approvingRpc()
    const h = await placementReader({ replyInThreads: false, rpc })
    await suspend(await startRun(h, typedAtTopLevel('1764500002001', 'run the tool')), 'task-1')
    const waiting = await startRun(h, typedAtTopLevel('1764500002002', 'and the weather?'))
    await waiting.onError('task_not_found_or_expired')
    expect(h.calls.at(-1)!.text).toBe('Still processing — taking longer than usual…')

    await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
    const deadlines = vi
      .mocked(console.warn)
      .mock.calls.map(call => String(call[0]))
      .filter(line => line.includes('"result_poll_deadline_reached"'))
    expect(deadlines.some(line => line.includes('"taskId":"task-2"'))).toBe(true)

    rpc.getTaskResult.mockResolvedValue({
      success: true,
      status: 'completed',
      response: 'The answer.',
    })
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(h.calls.filter(call => call.text === 'The answer.')).toEqual([])
  })
})
