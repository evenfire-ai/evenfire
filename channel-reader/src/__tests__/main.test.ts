import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { EmailAdapter } from '../channels/email'
import { SlackAdapter } from '../channels/slack'
import { TeamsAdapter } from '../channels/teams'
import { TelegramAdapter } from '../channels/telegram'
import type { ResolvedCredentials } from '../credentials'
import {
  type SlackMessageHandoff,
  type TeamsMessageHandoff,
  createChannelReaderHandoffServer,
} from '../handoffServer'
import {
  ChannelReader,
  type ChannelReaderOptions,
  RESTART_QUEUE_DRAIN_TIMEOUT_MS,
  profileSocialChannelUrl,
} from '../main'
import { createProgressStream } from '../progressClient'
import type { MessageResponse } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
  initializeFromResolver,
} from '../testSupport/channelAdapterBinding'
import { createEndedProgressStream } from '../testSupport/endedProgressStream'
import type { ChannelAdapter, CommunicationChannelCRD, Message } from '../types'

vi.mock('../progressClient', () => ({
  createProgressStream: vi.fn(),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(createProgressStream).mockReset()
})

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
  }
}

/**
 * Binds an adapter key to a CommunicationChannel the way initializeAdapters
 * does, so the reader resolves that channel to its own adapter. Production
 * always binds; a reader built with an `adapters` map binds nothing. It builds
 * no workflow approval poll target: initializeAdapters builds those.
 */
function bindCommunicationChannelAdapter(
  reader: ChannelReader,
  medium: 'telegram' | 'slack' | 'teams' | 'email',
  channelRef: string,
  adapterKey: string
): void {
  ;(
    reader as unknown as {
      adapterKeysByCommunicationChannel: Map<string, string>
    }
  ).adapterKeysByCommunicationChannel.set(`${medium}:${channelRef}`, adapterKey)
}

/**
 * Binds an adapter key to a runtime channel id the way
 * bindAdapterToCommunicationChannel does for each `spec.<medium>[].channelId`
 * (key `${medium}:${channelId}`; the last channel that lists an id wins).
 */
function bindRuntimeChannelAdapter(
  reader: ChannelReader,
  medium: 'telegram' | 'slack' | 'teams' | 'email',
  channelId: string,
  adapterKey: string
): void {
  ;(
    reader as unknown as {
      adapterKeysByRuntimeChannel: Map<string, string>
    }
  ).adapterKeysByRuntimeChannel.set(`${medium}:${channelId}`, adapterKey)
}

/** A stub adapter of `channelType` whose calls the tests can read. */
function stubAdapter(channelType: ChannelAdapter['channelType']): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    fetchMessages: vi.fn<ChannelAdapter['fetchMessages']>(async () => []),
    sendMessage: vi.fn(async () => undefined),
    editMessage: vi.fn(async () => undefined),
  }
}

/**
 * Resolved credentials for `channels` through the reader's own credentials
 * resolver, as the production adapter pass resolves them before it calls
 * `initializeAdapters`.
 */
async function resolveThroughReader(
  reader: ChannelReader,
  channels: CommunicationChannelCRD[]
): Promise<Map<string, ResolvedCredentials>> {
  const prepared = await (
    reader as unknown as {
      prepareCredentials: (
        view: CommunicationChannelCRD[]
      ) => Promise<{ resolved: Map<string, ResolvedCredentials> }>
    }
  ).prepareCredentials(channels)
  return prepared.resolved
}

/** Email-only resolved credentials for `channelName`: no other medium gets a token. */
function emailOnlyCredentials(channelName: string): Map<string, ResolvedCredentials> {
  return new Map([
    [channelName, { emailUsername: 'fixture-email-user', emailPassword: 'fixture-email-password' }],
  ])
}

function telegramMessage(overrides: Partial<Message> = {}): Message {
  return {
    channelType: 'telegram',
    channelId: '424242',
    sender: '123456',
    content: 'list workflows',
    timestamp: new Date('2026-05-28T10:00:00.000Z'),
    messageId: '9001',
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: '424242',
      providerEventId: 'telegram:424242:9001',
    },
    ...overrides,
  }
}

describe('ChannelReader provider event idempotency', () => {
  /** The CommunicationChannel the Telegram messages' providerTarget names. */
  const EVENT_CC = adapterTestChannel('telegram', 'events-telegram')

  /** A reader whose EVENT_CC is bound to a stub adapter, as initializeAdapters binds it. */
  async function boundReader(rpc: NonNullable<ChannelReaderOptions['rpcClient']>) {
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('telegram', EVENT_CC), stubAdapter('telegram')]]),
      channels: [EVENT_CC],
    })
    await reader.initializeAdapters(channelCredentials([EVENT_CC]))
    return reader
  }

  /** A delivery of the Telegram event `eventId` to EVENT_CC's bot, as TelegramAdapter builds it. */
  function eventMessage(eventId: string, messageId: string): Message {
    return telegramMessage({
      messageId,
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: eventId,
        providerTarget: {
          hostRef: EVENT_CC.spec.hostRef,
          communicationChannelNamespace: EVENT_CC.namespace,
          communicationChannelName: EVENT_CC.name,
        },
      },
    })
  }

  it('does not forward a provider message when current access is denied', async () => {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: false }))
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    await reader.handleMessages([telegramMessage()])

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })

  it('drops a Telegram event refused with a transient authorization error without caching dedupe so retries succeed', async () => {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi
      .fn()
      .mockResolvedValueOnce({ authorized: false, reason: 'error' })
      .mockResolvedValueOnce({ authorized: true })
    const reader = await boundReader(rpc)
    const message = eventMessage('telegram:424242:9001', '9001')

    await reader.handleMessages([message])
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledOnce()
    expect(rpc.sendMessage).not.toHaveBeenCalled()

    await reader.handleMessages([message])

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledOnce()
  })

  it('records unresolved provider events so duplicate redelivery does not reauthorize', async () => {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi
      .fn()
      .mockResolvedValueOnce({ authorized: false, reason: 'unresolved' })
      .mockResolvedValueOnce({ authorized: true })
    const reader = await boundReader(rpc)

    const denied = eventMessage('telegram:424242:9001', '9001')
    const deniedDuplicate = eventMessage('telegram:424242:9001', '9001-redelivered')
    const allowed = eventMessage('telegram:424242:9002', '9002')

    await reader.handleMessages([denied, deniedDuplicate, allowed])

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(rpc.authorizeProviderMessage).toHaveBeenNthCalledWith(1, denied.providerIdentity)
    expect(rpc.authorizeProviderMessage).toHaveBeenNthCalledWith(2, allowed.providerIdentity)
    expect(rpc.sendMessage).toHaveBeenCalledOnce()
    expect(rpc.sendMessage).toHaveBeenCalledWith(
      allowed,
      expect.objectContaining({
        traceContext: expect.objectContaining({ origin: 'channel_event' }),
      })
    )
  })

  it('forwards a redelivered provider event to mcp-host only once', async () => {
    const rpc = rpcClient()
    const reader = await boundReader(rpc)

    const first = eventMessage('telegram:424242:9001', '9001')
    const duplicate = eventMessage('telegram:424242:9001', '9001-redelivered')

    await reader.handleMessages([first, duplicate])

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledWith(
      first,
      expect.objectContaining({
        traceContext: expect.objectContaining({ origin: 'channel_event' }),
      })
    )
  })

  it('falls back to channel message identity when provider event id is absent', async () => {
    const rpc = rpcClient()
    // Email is the medium whose adapter sends no provider identity.
    const emailChannel = adapterTestChannel('email', 'events-email')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('email', emailChannel), stubAdapter('email')]]),
      channels: [emailChannel],
    })
    await reader.initializeAdapters(channelCredentials([emailChannel]))
    const first: Message = {
      channelType: 'email',
      channelId: 'INBOX',
      sender: 'sender-events-email@example.com',
      content: 'list workflows',
      timestamp: new Date('2026-05-28T10:00:00.000Z'),
      messageId: 'fixture-message-1@example.com',
    }
    const duplicate: Message = { ...first }

    await reader.handleMessages([first, duplicate])

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
  })
})

describe('ChannelReader bot mention normalization', () => {
  /** The CommunicationChannel the messages' providerTarget names. */
  const MENTION_CC = adapterTestChannel('telegram', 'agent-a-telegram', { hostRef: 'agent-a' })

  /** A reader whose MENTION_CC is bound to a stub adapter, as initializeAdapters binds it. */
  async function boundReader(rpc: NonNullable<ChannelReaderOptions['rpcClient']>) {
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('telegram', MENTION_CC), stubAdapter('telegram')]]),
      channels: [MENTION_CC],
    })
    await reader.initializeAdapters(channelCredentials([MENTION_CC]))
    return reader
  }

  it('strips an addressed Telegram bot mention before forwarding to mcp-host', async () => {
    const rpc = rpcClient()
    const reader = await boundReader(rpc)

    await reader.handleMessages([
      telegramMessage({
        content: '@evenfire_test_bot download result',
        providerIdentity: {
          medium: 'telegram',
          providerUserId: '123456',
          providerChannelId: '424242',
          providerEventId: 'telegram:424242:9002',
          providerTarget: {
            hostRef: 'agent-a',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'agent-a-telegram',
            providerBotUsername: 'evenfire_test_bot',
          },
        },
      }),
    ])

    expect(rpc.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'download result' }),
      expect.objectContaining({
        traceContext: expect.objectContaining({ origin: 'channel_event' }),
      })
    )
  })

  it('keeps a leading Telegram mention for a different bot', async () => {
    const rpc = rpcClient()
    const reader = await boundReader(rpc)

    await reader.handleMessages([
      telegramMessage({
        content: '@other_bot download result',
        providerIdentity: {
          medium: 'telegram',
          providerUserId: '123456',
          providerChannelId: '424242',
          providerEventId: 'telegram:424242:9003',
          providerTarget: {
            hostRef: 'agent-a',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'agent-a-telegram',
            providerBotUsername: 'evenfire_test_bot',
          },
        },
      }),
    ])

    expect(rpc.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: '@other_bot download result' }),
      expect.objectContaining({
        traceContext: expect.objectContaining({ origin: 'channel_event' }),
      })
    )
  })
})

describe('ChannelReader Telegram polling', () => {
  function telegramAdapter() {
    const adapter: ChannelAdapter = {
      channelType: 'telegram' as const,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn<ChannelAdapter['fetchMessages']>(async () => []),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    return adapter
  }

  it('polls duplicate Telegram group rows as one operational conversation', async () => {
    const rpc = rpcClient()
    const adapter = telegramAdapter()
    const channels: CommunicationChannelCRD[] = [
      {
        name: 'agent-a-telegram',
        namespace: 'channels',
        spec: {
          hostRef: 'agent-a',
          telegramSettings: { replyOnlyWhenMentioned: true },
          telegram: [
            {
              channelId: 'group-777',
              chatType: 'group',
              confirmedByUserId: 'user-1',
            },
            {
              channelId: 'group-777',
              chatType: 'group',
              userIds: ['telegram-user-2'],
            },
          ],
        },
      },
    ]
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('telegram', channels[0]!), adapter as never]]),
      channels,
    })
    await reader.initializeAdapters(channelCredentials(channels))

    await reader.pollCycle()

    expect(adapter.fetchMessages).toHaveBeenCalledTimes(1)
    const fetchMessages = vi.mocked(adapter.fetchMessages)
    const [channelId, allowedSenders, options] = fetchMessages.mock.calls[0]!
    expect(channelId).toBe('group-777')
    expect([...allowedSenders]).toEqual(['telegram-user-2'])
    expect(options).toMatchObject({
      allowUnlistedSender: true,
      replyOnlyWhenMentioned: true,
      telegramChatType: 'group',
      providerTarget: {
        hostRef: 'agent-a',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'agent-a-telegram',
      },
    })
  })
})

describe('ChannelReader Slack polling', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function slackAdapter() {
    const adapter: ChannelAdapter = {
      channelType: 'slack' as const,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn<ChannelAdapter['fetchMessages']>(async () => []),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    return adapter
  }

  it('does not poll Slack CRDs because Slack app messages arrive through webhooks', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const adapter = slackAdapter()
    const emailAdapter = stubAdapter('email')
    const channel = adapterTestChannel('slack', 'agent-a-slack', {
      namespace: 'channels',
      hostRef: 'agent-a',
      spec: {
        slackSettings: {
          workspaceId: 'T123',
          replyOnlyWhenMentioned: false,
          replyInThreads: false,
        },
        slack: [{ channelId: 'C123', workspaceId: 'T123', userIds: ['U123'] }],
        // Liveness witness: the same cycle polls the email group of this CRD.
        email: [{ channelId: 'inbox-1', emails: ['someone@example.com'] }],
      },
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([
        [channelAdapterKey('slack', channel), adapter],
        [channelAdapterKey('email', channel), emailAdapter],
      ]),
      channels: [channel],
    })
    await reader.initializeAdapters(channelCredentials([channel]))

    await reader.pollCycle()

    expect(emailAdapter.fetchMessages).toHaveBeenCalledOnce()
    // Liveness witnesses: the channel loop reached the Slack branch for this
    // channel (only that branch logs this line), and the cycle ran past the
    // channel loop to the cron poll.
    expect(
      log.mock.calls.filter(
        ([line]) =>
          line ===
          '[Main] Skipping Slack polling for CommunicationChannel channels/agent-a-slack; Slack app messages are handled by workflow-approval-request-reader webhooks'
      )
    ).toHaveLength(1)
    expect(rpc.getCronResults).toHaveBeenCalledTimes(1)
    expect(adapter.fetchMessages).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })

  it("warns once and keeps polling the channel's other providers when the email adapter is missing", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
      channels: [
        {
          name: 'agent-a',
          namespace: 'channels',
          spec: {
            hostRef: 'agent-a',
            email: [{ channelId: 'inbox', emails: ['a@b.c'] }],
            slackSettings: {
              workspaceId: 'T123',
              replyOnlyWhenMentioned: false,
              replyInThreads: false,
            },
            slack: [
              {
                channelId: 'C123',
                workspaceId: 'T123',
                userIds: ['U123'],
              },
            ],
          },
        },
      ],
    })

    await reader.pollCycle()

    expect(
      warn.mock.calls.filter(
        ([line]) =>
          line ===
          '[Main] Skipping Email groups for channels/agent-a: no email adapter; other providers on this channel still poll'
      )
    ).toHaveLength(1)
    // Witness: the loop went past the email block, in the same channel, to the
    // next provider.
    expect(
      log.mock.calls.filter(
        ([line]) =>
          line ===
          '[Main] Skipping Slack polling for CommunicationChannel channels/agent-a; Slack app messages are handled by workflow-approval-request-reader webhooks'
      )
    ).toHaveLength(1)
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })
})

describe('ChannelReader Slack handoff', () => {
  function slackHandoff(overrides: Partial<SlackMessageHandoff>): SlackMessageHandoff {
    return {
      kind: 'slack.message',
      content: 'read my mail',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D123',
      providerEventId: 'slack:T123:D123:1710000000.000001',
      providerMessageTs: '1710000000.000001',
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'chatllm',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-main',
      },
      mentionedTargetBot: false,
      ...overrides,
    }
  }

  it.each([
    { providerChannelId: 'D123', providerChannelType: 'im', expected: 'im' },
    { providerChannelId: 'C123', providerChannelType: 'im', expected: undefined },
    { providerChannelId: 'D123', providerChannelType: undefined, expected: undefined },
    { providerChannelId: 'C123', providerChannelType: 'channel', expected: 'channel' },
  ])(
    'channel $providerChannelId with type $providerChannelType reaches the runtime as $expected',
    async ({ providerChannelId, providerChannelType, expected }) => {
      const rpc = rpcClient()
      // Deny at the authorization gate so the identity is captured without
      // running the message.
      rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: false }))
      // A deliverable Slack adapter on the channel the handoff names: without
      // one the hand-off is refused with 503 before the enqueue (X205).
      const adapter: ChannelAdapter = {
        channelType: 'slack',
        connect: vi.fn(async () => undefined),
        disconnect: vi.fn(async () => undefined),
        canDeliver: () => true,
        fetchMessages: vi.fn(async () => []),
        sendMessage: vi.fn(async () => 'status-message'),
        editMessage: vi.fn(async () => undefined),
      }
      const channel = adapterTestChannel('slack', 'slack-main', {
        namespace: 'channels',
        hostRef: 'chatllm',
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([[channelAdapterKey('slack', channel), adapter]]),
        channels: [channel],
      })
      await reader.initializeAdapters(channelCredentials([channel]))

      const response = await reader.handleSlackHandoff(
        slackHandoff({
          providerChannelId,
          providerEventId: `slack:T123:${providerChannelId}:1710000000.000001`,
          ...(providerChannelType ? { providerChannelType } : {}),
        })
      )

      expect(response).toEqual({ ok: true })
      // The answer is given at enqueue; the job runs on the queue.
      await reader.flushConversationQueues()
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
      const identity = vi.mocked(rpc.authorizeProviderMessage).mock.calls[0]![0]
      expect(identity).toMatchObject({ medium: 'slack', providerChannelId })
      if (expected === undefined) {
        expect(identity).not.toHaveProperty('providerChannelType')
      } else {
        expect(identity.providerChannelType).toBe(expected)
      }
      expect(rpc.sendMessage).not.toHaveBeenCalled()
    }
  )
})

describe('ChannelReader Teams handoff', () => {
  it('uses the thread for replies and the stable Teams channel for authorization', () => {
    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const handoff: TeamsMessageHandoff = {
      kind: 'teams.message',
      content: 'hello',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerConversationId: '19:channel-1@thread.tacv2;messageid=post-1',
      providerReplyToMessageId: 'post-1',
      providerChannelType: 'channel',
      providerEventId: 'teams:tenant-1:post-1:activity-1',
      providerMessageId: 'activity-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'chatllm',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-channel',
      },
    }
    const message = (
      reader as unknown as {
        teamsMessageFromHandoff: (input: TeamsMessageHandoff) => Message | null
      }
    ).teamsMessageFromHandoff(handoff)

    expect(message?.channelId).toBe('19:channel-1@thread.tacv2;messageid=post-1')
    expect(message?.threadId).toBe('post-1')
    expect(message?.providerIdentity?.providerChannelId).toBe('19:channel-1@thread.tacv2')
  })

  it('turns an exact-run Teams download action into a personal-chat file consent card', async () => {
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    const rpc = rpcClient()
    rpc.downloadWorkflowResultByRun = vi.fn(
      async (): Promise<MessageResponse> => ({
        success: true,
        status: 'completed',
        response: 'Result ready.',
        attachments: [
          {
            id: 'artifact-1',
            kind: 'file',
            mimeType: 'application/pdf',
            encoding: 'base64',
            dataBase64: Buffer.from('pdf bytes').toString('base64'),
            filename: 'result.pdf',
            sourceTool: 'workflow_result',
          },
        ],
      })
    )
    const adapter = new TeamsAdapter()
    const sendFileConsent = vi.spyOn(adapter, 'sendFileConsent').mockResolvedValue('consent-1')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['teams:test', adapter]]),
    })
    ;(
      reader as unknown as {
        adapterKeysByCommunicationChannel: Map<string, string>
      }
    ).adapterKeysByCommunicationChannel.set('teams:channels/teams-channel', 'teams:test')

    const response = await reader.handleTeamsHandoff({
      kind: 'teams.message',
      content: 'Download the completed workflow result',
      workflowRunId,
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'personal-conversation-1',
      providerConversationId: 'personal-conversation-1',
      providerReplyToMessageId: 'completion-card-1',
      providerChannelType: 'personal',
      providerEventId: 'teams:tenant-1:personal-conversation-1:activity-1',
      providerMessageId: 'activity-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'chatllm',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-channel',
      },
    })

    expect(response).toEqual({ ok: true })
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledWith(
      expect.objectContaining({ channelType: 'teams', channelId: 'personal-conversation-1' }),
      workflowRunId
    )
    expect(sendFileConsent).toHaveBeenCalledWith(
      'personal-conversation-1',
      expect.objectContaining({ filename: 'result.pdf' }),
      { workflowRunId, artifactName: 'result.pdf' },
      'completion-card-1'
    )
  })

  it('uploads the exact artifact after Teams file consent is accepted', async () => {
    const workflowRunId = '11111111-2222-4333-8444-555555555555'
    const rpc = rpcClient()
    rpc.downloadWorkflowResultByRun = vi.fn(
      async (): Promise<MessageResponse> => ({
        success: true,
        status: 'completed',
        response: 'Result ready.',
        attachments: [
          {
            id: 'artifact-1',
            kind: 'file',
            mimeType: 'application/pdf',
            encoding: 'base64',
            dataBase64: Buffer.from('pdf bytes').toString('base64'),
            filename: 'result.pdf',
            sourceTool: 'workflow_result',
          },
        ],
      })
    )
    const adapter = new TeamsAdapter()
    const uploadConsentedFile = vi
      .spyOn(adapter, 'uploadConsentedFile')
      .mockResolvedValue('file-card-1')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['teams:test', adapter]]),
    })
    ;(
      reader as unknown as {
        adapterKeysByCommunicationChannel: Map<string, string>
      }
    ).adapterKeysByCommunicationChannel.set('teams:channels/teams-channel', 'teams:test')

    const response = await reader.handleTeamsHandoff({
      kind: 'teams.file-consent',
      action: 'accept',
      workflowRunId,
      artifactName: 'result.pdf',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'personal-conversation-1',
      providerConversationId: 'personal-conversation-1',
      providerReplyToMessageId: 'completion-card-1',
      providerChannelType: 'personal',
      providerEventId: 'teams:tenant-1:personal-conversation-1:consent-1',
      providerMessageId: 'consent-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      uploadInfo: {
        contentUrl: 'https://tenant.sharepoint.com/result.pdf',
        uploadUrl: 'https://tenant.sharepoint.com/upload/session',
        uniqueId: 'file-1',
        name: 'result.pdf',
        fileType: 'pdf',
      },
      providerTarget: {
        hostRef: 'chatllm',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-channel',
      },
    })

    expect(response).toEqual({ ok: true })
    expect(rpc.downloadWorkflowResultByRun).toHaveBeenCalledWith(
      expect.any(Object),
      workflowRunId,
      'result.pdf'
    )
    expect(uploadConsentedFile).toHaveBeenCalledWith(
      'personal-conversation-1',
      expect.objectContaining({ filename: 'result.pdf' }),
      expect.objectContaining({ uniqueId: 'file-1' }),
      'completion-card-1'
    )
  })

  it('posts Teams replies at the conversation root when thread replies are disabled', async () => {
    const sendMessage = vi.fn(async () => 'teams-reply-1')
    const adapter: ChannelAdapter = {
      channelType: 'teams',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage,
      editMessage: vi.fn(async () => undefined),
    }
    const channels: CommunicationChannelCRD[] = [
      {
        name: 'teams-channel',
        namespace: 'channels',
        spec: {
          hostRef: 'chatllm',
          // The Teams app identity initializeAdapters needs to bind the channel.
          teamsSettings: { appId: 'fixture-teams-app', tenantId: 'tenant-1' },
          teams: [
            {
              channelId: '19:channel-1@thread.tacv2',
              tenantId: 'tenant-1',
              replyInThreads: false,
            },
          ],
        },
      },
    ]
    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('teams', channels[0]!), adapter]]),
      channels,
    })
    await reader.initializeAdapters(channelCredentials(channels))
    const message: Message = {
      channelType: 'teams',
      channelId: '19:channel-1@thread.tacv2;messageid=post-1',
      sender: 'teams-user-1',
      content: 'hello',
      timestamp: new Date(),
      messageId: 'post-1',
      threadId: 'post-1',
      providerIdentity: {
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        providerEventId: 'teams:tenant-1:conversation-1:activity-1',
        providerTarget: {
          hostRef: 'chatllm',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-channel',
        },
      },
    }

    await reader.sendReply(message, 'Root response')

    expect(sendMessage).toHaveBeenCalledWith(
      '19:channel-1@thread.tacv2',
      'Root response',
      undefined,
      undefined,
      undefined
    )
  })

  it('remembers the Teams service URL again after confirmation before sending a reply', async () => {
    const rpc = rpcClient()
    rpc.confirmTeamsLinkSession = vi.fn(async () => ({
      ok: true as const,
      account: {
        userId: 'user-1',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        providerChannelId: 'teams-channel-1',
      },
    }))
    const rememberConversation = vi.spyOn(TeamsAdapter.prototype, 'rememberConversation')
    const verifyCredentials = vi
      .spyOn(TeamsAdapter.prototype, 'verifyCredentials')
      .mockResolvedValue(undefined)
    const sendMessage = vi.spyOn(TeamsAdapter.prototype, 'sendMessage').mockResolvedValue(undefined)

    try {
      const channels: CommunicationChannelCRD[] = [
        {
          name: 'teams-channel',
          namespace: 'channels',
          spec: {
            hostRef: 'chatllm',
            credentialsSecretRef: { name: 'cc-teams-channel-credentials' },
            teams: [],
            teamsSettings: {
              appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
              tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
              appName: 'evenfire',
              replyOnlyWhenMentioned: true,
            },
          },
        },
      ]
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels,
        credentialsResolver: {
          resolve: vi.fn(async () => ({ teamsAppPassword: 'client-secret' })),
        },
      })
      await reader.initializeAdapters(await resolveThroughReader(reader, channels))

      const response = await reader.handleTeamsHandoff({
        kind: 'teams.enrollment',
        nonce: '400479',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        providerChannelId: 'teams-channel-1',
        providerConversationId: 'conversation-1',
        providerReplyToMessageId: 'root-message-1',
        providerChannelType: 'personal',
        providerEventId: 'teams:tenant:conversation-1:activity-1',
        providerMessageId: 'activity-1',
        serviceUrl: 'https://smba.trafficmanager.net/amer/21e08d37-8d53-4144-87cb-557b8298aed3/',
        providerTarget: {
          hostRef: 'chatllm',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-channel',
        },
      })

      expect(response).toEqual({ ok: true })
      expect(verifyCredentials).toHaveBeenCalledOnce()
      expect(rpc.confirmTeamsLinkSession).toHaveBeenCalledOnce()
      expect(rpc.confirmTeamsLinkSession).toHaveBeenCalledWith(
        expect.objectContaining({
          providerChannelId: 'teams-channel-1',
        })
      )
      expect(rememberConversation).toHaveBeenCalledTimes(2)
      expect(rememberConversation).toHaveBeenLastCalledWith(
        'conversation-1',
        'https://smba.trafficmanager.net/amer/21e08d37-8d53-4144-87cb-557b8298aed3/'
      )
      expect(sendMessage).toHaveBeenCalledWith(
        'conversation-1',
        'Teams identity confirmed.',
        'root-message-1'
      )
    } finally {
      rememberConversation.mockRestore()
      verifyCredentials.mockRestore()
      sendMessage.mockRestore()
    }
  })

  it('does not confirm the Teams identity when bot authentication fails', async () => {
    const rpc = rpcClient()
    rpc.confirmTeamsLinkSession = vi.fn()
    const verifyCredentials = vi
      .spyOn(TeamsAdapter.prototype, 'verifyCredentials')
      .mockRejectedValue(new Error('teams_token_failed:invalid_client:AADSTS7000215'))

    try {
      const channels: CommunicationChannelCRD[] = [
        {
          name: 'teams-channel',
          namespace: 'channels',
          spec: {
            hostRef: 'chatllm',
            credentialsSecretRef: { name: 'cc-teams-channel-credentials' },
            teams: [],
            teamsSettings: {
              appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
              tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            },
          },
        },
      ]
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels,
        credentialsResolver: {
          resolve: vi.fn(async () => ({ teamsAppPassword: 'invalid-client-secret' })),
        },
      })
      await reader.initializeAdapters(await resolveThroughReader(reader, channels))

      await expect(
        reader.handleTeamsHandoff({
          kind: 'teams.enrollment',
          nonce: '400479',
          providerUserId: 'teams-user-1',
          providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
          providerChannelId: 'teams-channel-1',
          providerConversationId: 'conversation-1',
          providerReplyToMessageId: 'root-message-1',
          providerChannelType: 'personal',
          providerEventId: 'teams:tenant:conversation-1:activity-1',
          providerMessageId: 'activity-1',
          serviceUrl: 'https://smba.trafficmanager.net/amer/21e08d37-8d53-4144-87cb-557b8298aed3/',
          providerTarget: {
            hostRef: 'chatllm',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'teams-channel',
          },
        })
      ).rejects.toThrow('teams_token_failed:invalid_client:AADSTS7000215')

      expect(rpc.confirmTeamsLinkSession).not.toHaveBeenCalled()
    } finally {
      verifyCredentials.mockRestore()
    }
  })
})

describe('ChannelReader Teams final delivery', () => {
  it('posts the Teams async status at the conversation root when thread replies are disabled', async () => {
    vi.mocked(createProgressStream).mockReturnValue({
      close: vi.fn(),
      get steps() {
        return []
      },
    })
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'teams-task-1',
    }))
    const sendMessage = vi.fn(async () => 'teams-status-message')
    const adapter: ChannelAdapter = {
      channelType: 'teams',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage,
      editMessage: vi.fn(async () => undefined),
    }
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      channels: [
        {
          name: 'teams-channel',
          namespace: 'channels',
          spec: {
            hostRef: 'chatllm',
            teams: [
              {
                channelId: '19:channel-1@thread.tacv2',
                tenantId: 'tenant-1',
                replyInThreads: false,
              },
            ],
          },
        },
      ],
    })
    const handleMessageWithProgress = reader as unknown as {
      handleMessageWithProgress(message: Message, channelAdapter: ChannelAdapter): Promise<void>
    }

    await handleMessageWithProgress.handleMessageWithProgress(
      {
        channelType: 'teams',
        channelId: '19:channel-1@thread.tacv2;messageid=post-1',
        sender: 'teams-user-1',
        content: 'Hello',
        timestamp: new Date('2026-07-10T17:09:33.539Z'),
        messageId: 'post-1',
        threadId: 'post-1',
        providerIdentity: {
          medium: 'teams',
          providerUserId: 'teams-user-1',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: '19:channel-1@thread.tacv2',
          providerEventId: 'teams:tenant-1:conversation-1:activity-1',
          providerTarget: {
            hostRef: 'chatllm',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'teams-channel',
          },
        },
      },
      adapter
    )

    expect(sendMessage).toHaveBeenCalledWith(
      '19:channel-1@thread.tacv2',
      '\u23f3 Processing your request...',
      undefined,
      undefined,
      { runId: 'teams-task-1' }
    )
  })

  it('posts a threaded fallback when a completed Teams result cannot edit the status', async () => {
    vi.useFakeTimers()
    const closeStream = vi.fn()
    vi.mocked(createProgressStream).mockReturnValue({
      close: closeStream,
      get steps() {
        return []
      },
    })
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'teams-task-1',
    }))
    rpc.getTaskResult = vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'Final answer',
    }))
    const editMessage = vi
      .fn<ChannelAdapter['editMessage']>()
      .mockRejectedValueOnce(new Error('teams_activity_edit_failed_503'))
      .mockResolvedValue(undefined)
    const sendMessage = vi.fn(async () => 'teams-status-message')
    const adapter: ChannelAdapter = {
      channelType: 'teams',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage,
      editMessage,
    }
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const handleMessageWithProgress = reader as unknown as {
      handleMessageWithProgress(message: Message, channelAdapter: ChannelAdapter): Promise<void>
    }
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      await handleMessageWithProgress.handleMessageWithProgress(
        {
          channelType: 'teams',
          channelId: 'conversation-1',
          sender: 'teams-user-1',
          content: 'Hello',
          timestamp: new Date('2026-07-10T17:09:33.539Z'),
          messageId: 'activity-1',
        },
        adapter
      )

      await vi.advanceTimersByTimeAsync(2_000)
      expect(editMessage.mock.calls).toEqual([
        ['conversation-1', 'teams-status-message', 'Final answer', { runId: 'teams-task-1' }],
        [
          'conversation-1',
          'teams-status-message',
          'The answer is in the following message.',
          { runId: 'teams-task-1' },
        ],
      ])
      expect(sendMessage).toHaveBeenLastCalledWith(
        'conversation-1',
        'Final answer',
        'activity-1',
        undefined,
        { runId: 'teams-task-1' }
      )
      expect(closeStream).toHaveBeenCalledOnce()
    } finally {
      consoleError.mockRestore()
    }
  })
})

describe('TeamsAdapter authentication', () => {
  it('reports the Microsoft AADSTS code without exposing the full error description', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: vi.fn().mockResolvedValue({
        error: 'invalid_client',
        error_description:
          'AADSTS7000215: Invalid client secret provided. Trace ID: private-trace-id',
      }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new TeamsAdapter()

    try {
      await adapter.connect({
        teamsAppId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        teamsAppPassword: 'invalid-client-secret',
        teamsTenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      })

      await expect(adapter.verifyCredentials()).rejects.toThrow(
        'teams_token_failed:invalid_client:AADSTS7000215'
      )
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects a failed Bot Connector edit so final delivery can retry', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          access_token: 'bot-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
      })
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new TeamsAdapter()

    try {
      await adapter.connect({
        teamsAppId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        teamsAppPassword: 'client-secret',
        teamsTenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      })
      adapter.rememberConversation('conversation-1', 'https://smba.trafficmanager.net/amer/')

      await expect(
        adapter.editMessage('conversation-1', 'activity-1', 'Final answer')
      ).rejects.toThrow('teams_activity_edit_failed_503')
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[1]?.[1]).toEqual(
        expect.objectContaining({
          method: 'PUT',
          signal: expect.any(AbortSignal),
        })
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sends adaptive card actions as replies to the source Teams thread', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          access_token: 'bot-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ id: 'bot-reply-1' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new TeamsAdapter()

    try {
      await adapter.connect({
        teamsAppId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        teamsAppPassword: 'client-secret',
        teamsTenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      })
      adapter.rememberConversation('conversation-1', 'https://smba.trafficmanager.net/amer/')

      const messageId = await adapter.sendMessage(
        'conversation-1',
        'Approval needed',
        'root-activity-1',
        undefined,
        {
          teamsActions: [
            { title: 'Approve', value: 'approve:approval-1', style: 'positive' },
            { title: 'Deny', value: 'deny:approval-1', style: 'destructive' },
          ],
        }
      )

      expect(messageId).toBe('bot-reply-1')
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        'https://smba.trafficmanager.net/amer/v3/conversations/conversation-1/activities/root-activity-1'
      )
      const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
      expect(body.replyToId).toBe('root-activity-1')
      expect(body.attachments[0].content.actions).toEqual([
        expect.objectContaining({
          title: 'Approve',
          data: expect.objectContaining({ action: 'approve:approval-1' }),
          style: 'positive',
        }),
        expect.objectContaining({
          title: 'Deny',
          data: expect.objectContaining({ action: 'deny:approval-1' }),
          style: 'destructive',
        }),
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses the root Teams conversation serviceUrl for thread conversation replies', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          access_token: 'bot-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ id: 'bot-reply-1' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new TeamsAdapter()

    try {
      await adapter.connect({
        teamsAppId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        teamsAppPassword: 'client-secret',
        teamsTenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      })
      adapter.rememberConversation(
        '19:channel-1@thread.tacv2',
        'https://smba.trafficmanager.net/amer/'
      )

      await adapter.sendMessage(
        '19:channel-1@thread.tacv2;messageid=root-post-1',
        'Workflow completed',
        'root-post-1'
      )

      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        'https://smba.trafficmanager.net/amer/v3/conversations/19%3Achannel-1%40thread.tacv2%3Bmessageid%3Droot-post-1/activities/root-post-1'
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('updates a Teams progress activity with tool actions and then clears them', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ access_token: 'bot-token', expires_in: 3600 }),
      })
      .mockResolvedValue({ ok: true, status: 200, json: vi.fn().mockResolvedValue({}) })
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new TeamsAdapter()

    try {
      await adapter.connect({
        teamsAppId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        teamsAppPassword: 'client-secret',
        teamsTenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      })
      adapter.rememberConversation('conversation-1', 'https://smba.trafficmanager.net/amer/')

      await adapter.editMessage('conversation-1', 'status-activity-1', 'Approval needed', {
        teamsActions: [
          { title: 'Approve', value: 'tool:a:abcdefghijklmnop', style: 'positive' },
          { title: 'Deny', value: 'tool:d:abcdefghijklmnop', style: 'destructive' },
        ],
      })
      await adapter.editMessage('conversation-1', 'status-activity-1', 'Approved. Processing...')

      const approvalBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
      expect(approvalBody.attachments[0].content.actions).toEqual([
        expect.objectContaining({ title: 'Approve', style: 'positive' }),
        expect.objectContaining({ title: 'Deny', style: 'destructive' }),
      ])
      const clearedBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))
      expect(clearedBody).toMatchObject({
        type: 'message',
        text: 'Approved. Processing...',
        attachments: [],
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps Teams file attachment follow-ups in the source thread', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          access_token: 'bot-token',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ id: 'bot-file-1' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new TeamsAdapter()

    try {
      await adapter.connect({
        teamsAppId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        teamsAppPassword: 'client-secret',
        teamsTenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      })
      adapter.rememberConversation('conversation-1', 'https://smba.trafficmanager.net/amer/')

      const messageId = await adapter.sendMessage('conversation-1', '', 'root-activity-1', [
        {
          id: 'result-1',
          kind: 'file',
          mimeType: 'text/plain',
          encoding: 'base64',
          dataBase64: Buffer.from('file contents').toString('base64'),
          filename: 'result.txt',
          sourceTool: 'workflow_result',
        },
      ])

      // The token request and the attachment: no blank message goes before it.
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        'https://smba.trafficmanager.net/amer/v3/conversations/conversation-1/activities/root-activity-1'
      )
      const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
      expect(body.replyToId).toBe('root-activity-1')
      expect(body.text).toContain('Generated file: result.txt')
      expect(messageId).toBe('bot-file-1')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('ChannelReader cron result delivery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function cronResult(overrides: Record<string, unknown> = {}) {
    return {
      id: 'cron-result-1',
      origin: { channelType: 'telegram' as const, channelId: '424242', sender: '123456' },
      response: 'cron output',
      cronJobId: 'job-1',
      cronJobName: 'HN News',
      // A result as mcp-host stores it: its age decides whether a failed Slack post is told.
      timestamp: new Date().toISOString(),
      status: 'completed' as const,
      ...overrides,
    }
  }

  function telegramAdapter() {
    return {
      channelType: 'telegram' as const,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => undefined),
    }
  }

  it('delivers a completed cron result and acknowledges it', async () => {
    const rpc = rpcClient()
    const result = cronResult()
    rpc.getCronResults = vi.fn(async () => [result])

    const adapter = telegramAdapter()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', adapter as never]]),
    })

    await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).toHaveBeenCalledWith(
      '424242',
      'cron output',
      undefined,
      undefined,
      {
        runId: 'cron-result-1',
      }
    )
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledWith('cron-result-1', result.origin)
  })

  it('skips delivery when no adapter is registered for the origin channel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = rpcClient()
    rpc.getCronResults = vi.fn(async () => [cronResult()])

    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

    // Liveness witness: the result was read and the no-adapter branch was
    // entered for it. Only that branch emits this exact line;
    // adapterForRuntimeSource warns first with a different line.
    expect(rpc.getCronResults).toHaveBeenCalledTimes(1)
    expect(
      warn.mock.calls.filter(
        ([line]) =>
          line === '[Main] No adapter for telegram, cannot deliver cron result cron-result-1'
      )
    ).toHaveLength(1)
    // The branch stops there: nothing reached the outer catch of the poll.
    expect(error).not.toHaveBeenCalled()
    expect(rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })

  // The origin shape of mcp-host's CronManageTool.handleCreate, with the
  // producer's CommunicationChannel target (mcp-host cronSessionKey test CC_A).
  function originWithTarget(communicationChannelName: string) {
    return {
      channelType: 'telegram' as const,
      channelId: '424242',
      sender: '123456',
      providerTarget: {
        hostRef: 'ns/host-a',
        communicationChannelNamespace: 'channels',
        communicationChannelName,
      },
    }
  }

  it.each([
    {
      route: 'default',
      setup: (rpc: ReturnType<typeof rpcClient>) => {
        const a = telegramAdapter()
        const b = telegramAdapter()
        const reader = new ChannelReader({
          rpcClient: rpc,
          notificationDeliveryClient: null,
          adapters: new Map([
            ['telegram', b as never],
            ['telegram:cc-a', a as never],
          ]),
        })
        bindCommunicationChannelAdapter(reader, 'telegram', 'channels/cc-a', 'telegram:cc-a')
        return { reader, a, b }
      },
    },
    {
      route: 'runtime',
      setup: (rpc: ReturnType<typeof rpcClient>) => {
        const a = telegramAdapter()
        const b = telegramAdapter()
        const reader = new ChannelReader({
          rpcClient: rpc,
          notificationDeliveryClient: null,
          adapters: new Map([
            ['telegram:cc-a', a as never],
            ['telegram:cc-b', b as never],
          ]),
        })
        bindCommunicationChannelAdapter(reader, 'telegram', 'channels/cc-a', 'telegram:cc-a')
        bindCommunicationChannelAdapter(reader, 'telegram', 'channels/cc-b', 'telegram:cc-b')
        // cc-b listed the conversation id last, so the runtime map points at it.
        bindRuntimeChannelAdapter(reader, 'telegram', '424242', 'telegram:cc-b')
        return { reader, a, b }
      },
    },
  ])(
    "delivers a result whose origin names its channel through that channel's adapter, not the $route adapter",
    async ({ setup }) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const rpc = rpcClient()
      const { reader, a, b } = setup(rpc)
      const origin = originWithTarget('cc-a')
      rpc.getCronResults = vi.fn(async () => [cronResult({ origin })])

      await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

      expect(a.sendMessage).toHaveBeenCalledTimes(1)
      expect(a.sendMessage).toHaveBeenCalledWith('424242', 'cron output', undefined, undefined, {
        runId: 'cron-result-1',
      })
      expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
      expect(rpc.acknowledgeCronResult).toHaveBeenCalledWith('cron-result-1', origin)
      expect(b.sendMessage).not.toHaveBeenCalled()
    }
  )

  it.each([
    {
      miss: 'has no binding',
      channelName: 'cc-missing',
      bind: () => undefined,
    },
    {
      miss: 'is bound to an adapter that is not initialized',
      channelName: 'cc-x',
      bind: (reader: ChannelReader) =>
        bindCommunicationChannelAdapter(reader, 'telegram', 'channels/cc-x', 'telegram:cc-x'),
    },
  ])(
    'does not send or acknowledge a result whose origin channel $miss, and still delivers the next result',
    async ({ channelName, bind }) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const rpc = rpcClient()
      const a = telegramAdapter()
      const b = telegramAdapter()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([
          ['telegram', b as never],
          ['telegram:cc-a', a as never],
        ]),
      })
      bindCommunicationChannelAdapter(reader, 'telegram', 'channels/cc-a', 'telegram:cc-a')
      bind(reader)
      rpc.getCronResults = vi.fn(async () => [
        cronResult({ origin: originWithTarget(channelName) }),
        cronResult({ id: 'cron-result-2', response: 'cron output 2' }),
      ])

      await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

      expect(a.sendMessage).not.toHaveBeenCalled()
      // Witness that the loop went past the miss and B is live: one send, with
      // result-2's text. The exact counts rule out a send or ack of result-1.
      expect(b.sendMessage).toHaveBeenCalledTimes(1)
      expect(b.sendMessage).toHaveBeenCalledWith('424242', 'cron output 2', undefined, undefined, {
        runId: 'cron-result-2',
      })
      expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
      expect(vi.mocked(rpc.acknowledgeCronResult).mock.calls[0]?.[0]).toBe('cron-result-2')
      expect(
        warn.mock.calls.filter(
          ([line]) =>
            line === '[Main] No adapter for telegram, cannot deliver cron result cron-result-1'
        )
      ).toHaveLength(1)
      expect(error).not.toHaveBeenCalled()
    }
  )

  const emailOrigin = {
    channelType: 'email' as const,
    channelId: 'INBOX',
    sender: 'sender@allowed.com',
  }

  /** A real EmailAdapter with an SMTP transporter set and no connect(). */
  function emailAdapterWithTransporter() {
    const adapter = new EmailAdapter()
    const sendMail = vi.fn(async () => ({ messageId: 'sent-1' }))
    ;(adapter as unknown as { transporter: { sendMail: typeof sendMail } }).transporter = {
      sendMail,
    }
    return { adapter, sendMail }
  }

  /** The structured (logCaughtError) lines among the console.error calls. */
  function jsonErrorLines(error: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
    return error.mock.calls
      .map(([line]) => line)
      .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
  }

  it.each([
    {
      state: 'a Telegram adapter with no bot',
      medium: 'telegram' as const,
      origin: { channelType: 'telegram' as const, channelId: '424242', sender: '123456' },
      build: () => new TelegramAdapter(null),
      warnLine: '[Telegram] Bot not connected, cannot send message',
      attempts: 1,
      errorName: 'telegram_not_connected',
    },
    {
      state: 'a Slack adapter that is not connected',
      medium: 'slack' as const,
      origin: { channelType: 'slack' as const, channelId: 'C0CRONTEST', sender: 'U0CRONTEST' },
      build: () => new SlackAdapter(),
      warnLine: '[Slack] Not connected, cannot send message',
      // Only the result: no error text for a result under 10 minutes old (R1-H1).
      attempts: 1,
      errorName: 'slack_cron_result_unposted',
    },
  ])(
    'does not acknowledge a result that $state cannot send',
    async ({ medium, origin, build, warnLine, attempts, errorName }) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const rpc = rpcClient()
      rpc.getCronResults = vi.fn(async () => [cronResult({ origin })])
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([[medium, build() as never]]),
      })

      await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

      expect(rpc.acknowledgeCronResult).not.toHaveBeenCalled()
      // Witness 1: the send was attempted on the chosen adapter.
      expect(warn.mock.calls.filter(([line]) => line === warnLine)).toHaveLength(attempts)
      // Witness 2: the per-result catch logged the failed send.
      expect(
        jsonErrorLines(error).filter(line => line.msg === 'cron_result_deliver_failed')
      ).toEqual([
        expect.objectContaining({
          cronResultId: 'cron-result-1',
          channelType: medium,
          message: errorName,
        }),
      ])
    }
  )

  it.each([
    {
      state: 'no known recipient',
      build: () => emailAdapterWithTransporter(),
      warnLine: '[Email] Cannot determine recipient email, cannot send reply',
    },
    {
      state: 'no SMTP transporter',
      build: () => ({ adapter: new EmailAdapter(), sendMail: undefined }),
      warnLine: '[Email] SMTP transporter not configured, cannot send message',
    },
  ])(
    'acknowledges an email-origin result the email adapter cannot send, as on dev: $state',
    async ({ build, warnLine }) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const rpc = rpcClient()
      rpc.getCronResults = vi.fn(async () => [cronResult({ origin: emailOrigin })])
      const { adapter, sendMail } = build()
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['email', adapter as never]]),
      })

      await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

      expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
      expect(rpc.acknowledgeCronResult).toHaveBeenCalledWith('cron-result-1', emailOrigin)
      // Witness that the send was attempted on the email adapter.
      expect(warn.mock.calls.filter(([line]) => line === warnLine)).toHaveLength(1)
      expect(
        jsonErrorLines(error).filter(line => line.msg === 'cron_result_deliver_failed')
      ).toEqual([])
      if (sendMail) expect(sendMail).not.toHaveBeenCalled()
    }
  )

  it('still delivers the later results of a poll when one result cannot be sent', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = rpcClient()
    const origin2 = { channelType: 'telegram' as const, channelId: '424242', sender: '123456' }
    rpc.getCronResults = vi.fn(async () => [
      cronResult({ origin: originWithTarget('cc-a') }),
      cronResult({ id: 'cron-result-2', origin: origin2, response: 'cron output 2' }),
    ])
    const telegram = telegramAdapter()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([
        ['telegram:cc-a', new TelegramAdapter(null) as never],
        ['telegram', telegram as never],
      ]),
    })
    bindCommunicationChannelAdapter(reader, 'telegram', 'channels/cc-a', 'telegram:cc-a')

    await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

    // Witnesses that the loop passed the failed result: result-2 was sent and
    // acknowledged; the exact ack count rules out an ack of result-1.
    expect(telegram.sendMessage).toHaveBeenCalledTimes(1)
    expect(telegram.sendMessage).toHaveBeenCalledWith(
      '424242',
      'cron output 2',
      undefined,
      undefined,
      { runId: 'cron-result-2' }
    )
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledWith('cron-result-2', origin2)
    expect(
      warn.mock.calls.filter(
        ([line]) => line === '[Telegram] Bot not connected, cannot send message'
      )
    ).toHaveLength(1)
    expect(jsonErrorLines(error).filter(line => line.msg === 'cron_result_deliver_failed')).toEqual(
      [
        expect.objectContaining({
          cronResultId: 'cron-result-1',
          channelType: 'telegram',
          message: 'telegram_not_connected',
        }),
      ]
    )
  })

  it('goes on with the next result when an acknowledgement fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = rpcClient()
    rpc.getCronResults = vi.fn(async () => [
      cronResult(),
      cronResult({ id: 'cron-result-2', response: 'cron output 2' }),
    ])
    rpc.acknowledgeCronResult = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to acknowledge cron result: 503'))
    const telegram = telegramAdapter()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', telegram as never]]),
    })

    await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

    expect(vi.mocked(telegram.sendMessage).mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['424242', 'cron output'],
      ['424242', 'cron output 2'],
    ])
    expect(vi.mocked(rpc.acknowledgeCronResult).mock.calls.map(([id]) => id)).toEqual([
      'cron-result-1',
      'cron-result-2',
    ])
    const lines = jsonErrorLines(error)
    expect(lines.filter(line => line.msg === 'cron_result_ack_failed')).toEqual([
      expect.objectContaining({ cronResultId: 'cron-result-1' }),
    ])
    expect(lines.filter(line => line.msg === 'cron_result_deliver_failed')).toEqual([])
  })
})

describe('ChannelReader pollCycle provider guards', () => {
  // control-ui's create page writes every provider array on every channel, so a
  // Teams or Slack channel arrives carrying `telegram: []`. An empty array is
  // truthy, so the telegram branch used to run for those channels, find no
  // telegram adapter, and `continue` -- skipping every remaining provider on the
  // same channel. The empty array means "no telegram groups to poll", not "this
  // is a telegram channel".
  it('still polls other providers on a channel that carries an empty telegram array', async () => {
    const emailAdapter = {
      fetchMessages: vi.fn(async () => [
        {
          channelType: 'email' as const,
          channelId: 'inbox-1',
          sender: 'someone@example.com',
          content: 'hello',
          timestamp: new Date('2026-08-17T12:00:00.000Z'),
          messageId: 'email-1',
        },
      ]),
      sendMessage: vi.fn(async () => undefined),
      connect: vi.fn(async () => undefined),
    }

    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: null,
      adapters: new Map([['email', emailAdapter as unknown as ChannelAdapter]]),
    })
    ;(reader as unknown as { channels: unknown[] }).channels = [
      {
        name: 'evenfire-teams-jose',
        namespace: 'channels',
        spec: {
          hostRef: 'agentjose',
          telegram: [],
          email: [{ channelId: 'inbox-1', emails: ['someone@example.com'] }],
          teamsSettings: {
            appId: 'a2dad48d-1b07-4b53-b177-35820f4306d3',
            tenantId: '18517e81-9d09-4c73-88f3-e84a6c90c3d9',
            appName: 'evenfire-teams-jose',
          },
        },
      },
    ]
    // Bind the channel's email to the injected adapter. Only email has
    // credentials, so no Teams adapter is built.
    await reader.initializeAdapters(emailOnlyCredentials('evenfire-teams-jose'))

    const messages = await reader.pollCycle()

    expect(emailAdapter.fetchMessages).toHaveBeenCalledOnce()
    expect(messages).toHaveLength(1)
  })

  // The empty-array guard above is only half the problem. `continue` inside the
  // telegram branch aborts the whole CHANNEL, so a channel that legitimately has
  // telegram groups but no telegram adapter (credentials absent) also loses every
  // provider declared after telegram. charts/clerum-crds/examples/channels.yaml
  // ships exactly this shape: one CommunicationChannel with telegram + email +
  // slack. The inbox stops being polled, silently.
  it('still polls email when a real telegram group has no adapter', async () => {
    const emailAdapter = {
      fetchMessages: vi.fn(async () => [
        {
          channelType: 'email' as const,
          channelId: 'INBOX',
          sender: 'someone@example.com',
          content: 'hello',
          timestamp: new Date('2026-08-18T12:00:00.000Z'),
          messageId: 'email-2',
        },
      ]),
      sendMessage: vi.fn(async () => undefined),
      connect: vi.fn(async () => undefined),
    }

    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: null,
      // Email adapter only: telegram credentials are absent, which is the whole point.
      adapters: new Map([['email', emailAdapter as unknown as ChannelAdapter]]),
    })
    ;(reader as unknown as { channels: unknown[] }).channels = [
      {
        name: 'all-channels',
        namespace: 'channels',
        spec: {
          hostRef: 'agentjose',
          telegram: [{ channelId: 'telegram1', chatType: 'private', userIds: ['123'] }],
          email: [{ channelId: 'INBOX', emails: ['someone@example.com'] }],
        },
      },
    ]
    // Bind the channel's email to the injected adapter. Telegram gets no
    // credentials, so the telegram groups keep no adapter.
    await reader.initializeAdapters(emailOnlyCredentials('all-channels'))

    const messages = await reader.pollCycle()

    expect(emailAdapter.fetchMessages).toHaveBeenCalledOnce()
    expect(messages).toHaveLength(1)
  })
})

describe('profileSocialChannelUrl', () => {
  it('appends the provider tab path', () => {
    expect(profileSocialChannelUrl('https://profile.example.com', 'teams')).toBe(
      'https://profile.example.com/channels/teams'
    )
    expect(profileSocialChannelUrl('https://profile.example.com', 'slack')).toBe(
      'https://profile.example.com/channels/slack'
    )
  })

  it('falls back to the bare base URL for a provider with no tab', () => {
    // Better than guessing a segment: profile-ui 404s on an unknown network.
    expect(profileSocialChannelUrl('https://profile.example.com', 'telegram')).toBe(
      'https://profile.example.com'
    )
  })

  // Regression guard for the /\/+$/ -> index-walk rewrite (CodeQL
  // js/polynomial-redos). This asserts the rewrite preserved behaviour; it does
  // NOT prove the ReDoS is gone, since the old regex produced the same string,
  // only slowly. The linearity lives in the implementation, not in this test.
  it('strips a run of trailing slashes, however long', () => {
    expect(profileSocialChannelUrl('https://profile.example.com' + '/'.repeat(500), 'teams')).toBe(
      'https://profile.example.com/channels/teams'
    )
    expect(profileSocialChannelUrl('  https://profile.example.com//  ', 'teams')).toBe(
      'https://profile.example.com/channels/teams'
    )
  })

  it('leaves a URL with no trailing slash untouched', () => {
    expect(profileSocialChannelUrl('https://p.example.com/base', 'teams')).toBe(
      'https://p.example.com/base/channels/teams'
    )
  })
})

describe('ChannelReader shell card choices', () => {
  const shellNotification =
    'Tool `shell_exec` requires approval. Parameters: {"command":"ls"}. Reply /approve or /deny to this message.'

  function buttonValues(options: Parameters<ChannelAdapter['sendMessage']>[4]): string[] {
    const values: string[] = []
    for (const row of options?.telegramInlineKeyboard ?? []) {
      for (const button of row) values.push(button.callbackData)
    }
    for (const block of options?.slackBlocks ?? []) {
      if (block.type !== 'actions') continue
      for (const element of block.elements) values.push(element.value)
    }
    for (const action of options?.teamsActions ?? []) values.push(action.value)
    return values
  }

  function adapterFor(channelType: ChannelAdapter['channelType']) {
    const sent: Array<{ content: string; options?: Parameters<ChannelAdapter['sendMessage']>[4] }> =
      []
    const adapter: ChannelAdapter = {
      channelType,
      connect: vi.fn(),
      disconnect: vi.fn(),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async (_channelId, content, _replyTo, _attachments, options) => {
        sent.push({ content, options })
        return `sent-${sent.length}`
      }),
      editMessage: vi.fn(),
    }
    return { adapter, sent }
  }

  function waitingApproval(shellCard?: {
    channelCommandOffered: boolean
    desktopCommandOffered: boolean
  }) {
    return {
      success: true as const,
      status: 'waiting_approval' as const,
      approval: {
        taskId: 'task-shell',
        requestId: 'approval-shell',
        userId: '123456',
        notification: shellNotification,
        ...(shellCard ? { shellCard } : {}),
      },
    }
  }

  it('offers command only when the channel flag is true and keeps every callback within 64 bytes', async () => {
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () =>
      waitingApproval({ channelCommandOffered: true, desktopCommandOffered: false })
    )
    const { adapter, sent } = adapterFor('telegram')
    const reader = new ChannelReader({
      rpcClient: rpc,
      adapters: new Map([['telegram', adapter]]),
    })

    await reader.handleMessages([telegramMessage({ content: 'ls', messageId: 'shell-offer' })])

    const prompt = sent.find(message => message.content.includes('shell_exec'))
    const values = buttonValues(prompt?.options)
    expect(prompt?.content).toContain('/approve allows this command once.')
    expect(values.some(value => value.startsWith('tool:c:'))).toBe(true)
    expect(values.some(value => value.startsWith('tool:s:'))).toBe(true)
    expect(values.some(value => value.startsWith('tool:l:'))).toBe(false)
    for (const value of values) expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(64)
  })

  it('omits c when channelCommandOffered is false', async () => {
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () =>
      waitingApproval({ channelCommandOffered: false, desktopCommandOffered: true })
    )
    const { adapter, sent } = adapterFor('telegram')
    const reader = new ChannelReader({
      rpcClient: rpc,
      adapters: new Map([['telegram', adapter]]),
    })

    await reader.handleMessages([telegramMessage({ content: 'ls', messageId: 'shell-no-c' })])

    const prompt = sent.find(message => message.content.includes('shell_exec'))
    const values = buttonValues(prompt?.options)
    expect(values.some(value => value.startsWith('tool:c:'))).toBe(false)
    expect(values.some(value => value.startsWith('tool:s:'))).toBe(true)
    expect(values.some(value => value.startsWith('tool:a:'))).toBe(true)
    expect(values.some(value => value.startsWith('tool:d:'))).toBe(true)
  })

  it('shows email no buttons on a shell card', async () => {
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () =>
      waitingApproval({ channelCommandOffered: true, desktopCommandOffered: false })
    )
    const { adapter, sent } = adapterFor('email')
    const reader = new ChannelReader({
      rpcClient: rpc,
      adapters: new Map([['email', adapter]]),
    })

    await reader.handleMessages([
      telegramMessage({
        channelType: 'email',
        channelId: 'inbox@example.com',
        sender: 'person@example.com',
        content: 'ls',
        messageId: 'email-shell',
        providerIdentity: undefined,
      }),
    ])

    const prompt = sent.find(message => message.content.includes('shell_exec'))
    expect(prompt?.content).toContain('/approve allows this command once.')
    expect(prompt?.options).toBeUndefined()
    expect(buttonValues(prompt?.options)).toEqual([])
  })

  it.each([
    ['c', 'command'],
    ['s', 'shell'],
  ] as const)('sends Telegram tool:%s as shellAction %s', async (code, shellAction) => {
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () =>
      waitingApproval({ channelCommandOffered: true, desktopCommandOffered: false })
    )
    rpc.sendApproval = vi.fn(async () => ({ success: true as const }))
    const { adapter, sent } = adapterFor('telegram')
    const reader = new ChannelReader({
      rpcClient: rpc,
      adapters: new Map([['telegram', adapter]]),
    })
    const source = telegramMessage({ content: 'ls', messageId: `shell-${code}` })

    await reader.handleMessages([source])
    const action = buttonValues(sent.at(-1)?.options).find(value =>
      value.startsWith(`tool:${code}:`)
    )
    expect(action).toBeDefined()

    await reader.handleMessages([
      telegramMessage({
        content: action!,
        messageId: `choice-${code}`,
        providerIdentity: {
          medium: 'telegram',
          providerUserId: '123456',
          providerChannelId: '424242',
          providerEventId: `telegram:424242:choice-${code}`,
        },
      }),
    ])

    expect(rpc.sendApproval).toHaveBeenCalledWith(
      '123456',
      'approval-shell',
      false,
      'telegram',
      '424242',
      { shellAction }
    )
    expect(rpc.sendDenial).not.toHaveBeenCalled()
  })

  it('rejects an unknown tool code without sendDenial', async () => {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: true }))
    const { adapter, sent } = adapterFor('telegram')
    const reader = new ChannelReader({
      rpcClient: rpc,
      adapters: new Map([['telegram', adapter]]),
    })
    const source = telegramMessage({
      content: 'tool:q:abcdefghijklmnop',
      messageId: 'unknown-tool-code',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:unknown-tool-code',
      },
    })

    await reader.handleMessages([source])

    // Liveness: the message reached the provider gate, upstream of the code parse.
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledWith(source.providerIdentity)
    expect(sent.map(message => message.content)).toEqual(['That approval choice is not supported.'])
    expect(rpc.sendDenial).not.toHaveBeenCalled()
    expect(rpc.sendApproval).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })
})

// After the Host accepted the async POST, a failed status message is logged and
// the message is not submitted again: the Host already runs it.
describe('ChannelReader progress-flow failure after an accepted POST', () => {
  function rejectingAdapter(channelType: 'telegram' | 'slack'): {
    adapter: ChannelAdapter
    statusSend: ReturnType<typeof vi.fn>
  } {
    const statusSend = vi.fn(async () => {
      throw new Error('status message failed')
    })
    const adapter: ChannelAdapter = {
      channelType,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage: statusSend,
      editMessage: vi.fn(async () => undefined),
    }
    return { adapter, statusSend }
  }

  function acceptingRpc() {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: true }))
    rpc.sendMessage = vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'accepted-task-1',
    }))
    return rpc
  }

  it('submits the message once for Telegram', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = acceptingRpc()
    const { adapter, statusSend } = rejectingAdapter('telegram')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', adapter]]),
    })

    await reader.handleMessages([telegramMessage()])

    // The progress flow ran and its status send was rejected.
    expect(statusSend).toHaveBeenCalledOnce()
    await expect(statusSend.mock.results[0]?.value).rejects.toThrow('status message failed')
    expect(errorLog.mock.calls.some(([line]) => String(line).includes('run_start_failed'))).toBe(
      true
    )
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(rpc.sendMessage).mock.calls[0]?.[1]).toMatchObject({ async: true })
    errorLog.mockRestore()
  })

  it('submits the message once for Slack', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpc = acceptingRpc()
    const { adapter, statusSend } = rejectingAdapter('slack')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    await reader.handleMessages([
      telegramMessage({ channelType: 'slack', providerIdentity: undefined }),
    ])

    expect(statusSend).toHaveBeenCalledOnce()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(rpc.sendMessage).mock.calls[0]?.[1]).toMatchObject({ async: true })
    errorLog.mockRestore()
  })
})

describe('ChannelReader stop with a stuck queue job', () => {
  it('T-M4-b · stop() bounds the queue drain, warns timed_out and still shuts the adapters down (R1-M4)', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    // The queue job enters authorization and never comes back.
    const authorize = vi.fn(() => new Promise<{ authorized: boolean }>(() => undefined))
    rpc.authorizeProviderMessage = authorize as NonNullable<typeof rpc.authorizeProviderMessage>
    const teamsAdapter = {
      connect: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
    }
    /** The CommunicationChannel the handoff's providerTarget names. */
    const teamsChannel = adapterTestChannel('teams', 'teams-channel', { hostRef: 'chatllm' })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([
        [channelAdapterKey('teams', teamsChannel), teamsAdapter as unknown as ChannelAdapter],
      ]),
      channels: [teamsChannel],
    })
    // Bind teamsChannel to the injected adapter, as the production adapter pass does.
    await reader.initializeAdapters(channelCredentials([teamsChannel]))
    const shutdownAdapters = vi.spyOn(reader, 'shutdownAdapters')

    const handoff: TeamsMessageHandoff = {
      kind: 'teams.message',
      content: 'stuck work',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerConversationId: '19:channel-1@thread.tacv2;messageid=post-9',
      providerReplyToMessageId: 'post-9',
      providerChannelType: 'channel',
      providerEventId: 'teams:tenant-1:post-9:activity-9',
      providerMessageId: 'activity-9',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'chatllm',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-channel',
      },
    }
    expect(await reader.handleTeamsHandoff(handoff)).toEqual({ ok: true })
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(1))

    let stopped = false
    const stopPromise = reader.stop().then(() => {
      stopped = true
    })

    await vi.advanceTimersByTimeAsync(RESTART_QUEUE_DRAIN_TIMEOUT_MS - 100)
    expect(stopped).toBe(false)
    expect(shutdownAdapters).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(100)
    // Assert before awaiting, so an unbounded drain fails here instead of hanging.
    expect(stopped).toBe(true)
    await stopPromise
    expect(shutdownAdapters).toHaveBeenCalledTimes(1)
    expect(teamsAdapter.disconnect).toHaveBeenCalledTimes(1)
    expect(
      warn.mock.calls.some(
        call =>
          typeof call[0] === 'string' &&
          call[0].includes('timed_out') &&
          call[0].includes('1 queue(s)')
      )
    ).toBe(true)
    warn.mockRestore()
  })
})

// A handoff for a CommunicationChannel with no initialized adapter of its
// own is refused at entry; the medium's default adapter belongs to another CC.
describe('ChannelReader handoff for a CC with no adapter of its own', () => {
  function stubAdapter(channelType: 'slack' | 'teams'): ChannelAdapter {
    return {
      channelType,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn<ChannelAdapter['fetchMessages']>(async () => []),
      sendMessage: vi.fn(async () => 'sent-1'),
      editMessage: vi.fn(async () => undefined),
      canDeliver: vi.fn(() => true),
    }
  }

  // Adapter A is bound to CC A only; the default adapter is keyed by the
  // medium name, which is where adapterForChannelType looks.
  function readerWithBoundAndDefault(medium: 'slack' | 'teams') {
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: true }))
    rpc.confirmSlackLinkSession = vi.fn(async () => ({ ok: true as const }))
    const adapterA = stubAdapter(medium)
    const defaultAdapter = stubAdapter(medium)
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([
        [`${medium}:a`, adapterA],
        [medium, defaultAdapter],
      ]),
    })
    bindCommunicationChannelAdapter(reader, medium, `channels/${medium}-a`, `${medium}:a`)
    return { reader, rpc, adapterA, defaultAdapter }
  }

  function target(name: string) {
    return {
      hostRef: 'chatllm',
      communicationChannelNamespace: 'channels',
      communicationChannelName: name,
    }
  }

  it('Slack enrollment for a CC with no adapter of its own returns 503 and confirms nothing', async () => {
    const { reader, rpc, adapterA, defaultAdapter } = readerWithBoundAndDefault('slack')
    const enrollment = (name: string, nonce: string) => ({
      kind: 'slack.enrollment' as const,
      nonce,
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D123',
      providerTarget: target(name),
    })

    expect(await reader.handleSlackHandoff(enrollment('slack-a', 'nonce-a'))).toEqual({
      ok: true,
    })
    // Witness: CC A's enrollment confirmed the code and posted through adapter A.
    expect(rpc.confirmSlackLinkSession).toHaveBeenCalledTimes(1)
    expect(adapterA.sendMessage).toHaveBeenCalledTimes(1)

    expect(await reader.handleSlackHandoff(enrollment('slack-b', 'nonce-b'))).toEqual({
      ok: false,
      status: 503,
      error: 'slack_adapter_unavailable',
    })
    expect(rpc.confirmSlackLinkSession).toHaveBeenCalledTimes(1)
    expect(defaultAdapter.sendMessage).not.toHaveBeenCalled()
  })

  it('a slack.message handoff for a CC with no adapter of its own returns 503', async () => {
    const { reader, rpc, defaultAdapter } = readerWithBoundAndDefault('slack')
    const message = (name: string, ts: string) => ({
      kind: 'slack.message' as const,
      content: 'list workflows',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D123',
      providerEventId: `slack:T123:${ts}`,
      providerMessageTs: ts,
      mentionedTargetBot: false,
      providerTarget: target(name),
    })

    expect(await reader.handleSlackHandoff(message('slack-a', '1700000000.000100'))).toEqual({
      ok: true,
    })
    // Witness: CC A's turn ran and reached mcp-host.
    await vi.waitFor(() => expect(rpc.sendMessage).toHaveBeenCalledTimes(1))

    expect(await reader.handleSlackHandoff(message('slack-b', '1700000000.000200'))).toEqual({
      ok: false,
      status: 503,
      error: 'slack_adapter_unavailable',
    })
    await reader.flushConversationQueues()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(defaultAdapter.sendMessage).not.toHaveBeenCalled()
  })

  it('a teams.message handoff for a CC with no adapter of its own returns 503', async () => {
    const { reader, rpc, defaultAdapter } = readerWithBoundAndDefault('teams')
    const message = (name: string, id: string): TeamsMessageHandoff => ({
      kind: 'teams.message',
      content: 'list workflows',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: 'a:personal-chat-1',
      providerConversationId: 'a:personal-chat-1',
      providerChannelType: 'personal',
      providerEventId: `teams:tenant-1:${id}`,
      providerMessageId: id,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: target(name),
    })

    expect(await reader.handleTeamsHandoff(message('teams-a', 'activity-1'))).toEqual({
      ok: true,
    })
    // Witness: CC A's turn ran and reached mcp-host.
    await vi.waitFor(() => expect(rpc.sendMessage).toHaveBeenCalledTimes(1))

    expect(await reader.handleTeamsHandoff(message('teams-b', 'activity-2'))).toEqual({
      ok: false,
      status: 503,
      error: 'teams_adapter_unavailable',
    })
    await reader.flushConversationQueues()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(defaultAdapter.sendMessage).not.toHaveBeenCalled()
  })
})

describe('ChannelReader workflow approval poll targets', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function deliveryClient() {
    return {
      fetchDeliveries: vi.fn(async (_claim: unknown) => []),
      acknowledge: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    }
  }

  function plainAdapter(channelType: 'telegram' | 'slack' | 'email'): ChannelAdapter {
    return {
      channelType,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => 'sent-1'),
      editMessage: vi.fn(),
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

  function pollTargetsOf(reader: ChannelReader): readonly unknown[] {
    return (reader as unknown as { notificationPollTargets: readonly unknown[] })
      .notificationPollTargets
  }

  const telegramChannel: CommunicationChannelCRD = {
    name: 'telegram-cc',
    namespace: 'channels',
    spec: { hostRef: 'chatllm', telegram: [{ channelId: 'chat-1', userIds: ['123456'] }] },
  }
  const slackChannel: CommunicationChannelCRD = {
    name: 'slack-cc',
    namespace: 'channels',
    spec: { hostRef: 'chatllm', slackSettings: { botHandle: 'evenfire' } },
  }
  const teamsChannel: CommunicationChannelCRD = {
    name: 'teams-cc',
    namespace: 'channels',
    spec: {
      hostRef: 'chatllm',
      teamsSettings: { appId: 'app-1', tenantId: 'tenant-1' },
      teams: [{ channelId: '19:room-1@thread.tacv2', tenantId: 'tenant-1' }],
    },
  }
  const credentialsByChannel: Record<string, ResolvedCredentials> = {
    'telegram-cc': { telegramBotToken: 'fixture-telegram-token' },
    'slack-cc': { slackBotToken: 'fixture-slack-token' },
    'teams-cc': { teamsAppPassword: 'fixture-teams-password' },
  }
  const credentialsResolver = {
    resolve: async (channel: CommunicationChannelCRD) => credentialsByChannel[channel.name] ?? {},
  }

  it('no channel configuration builds no poll target', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const client = deliveryClient()
    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: client,
      channels: [{ name: 'idle-cc', namespace: 'channels', spec: { hostRef: 'chatllm' } }],
      credentialsResolver,
    })

    await initializeFromResolver(reader)
    await reader.pollCycle()

    // Witness: initializeAdapters returned at its "no channel adapters" check.
    expect(
      warn.mock.calls.filter(call =>
        String(call[0]).startsWith('[Main] No channel adapters to initialize yet')
      )
    ).toHaveLength(1)
    expect(pollTargetsOf(reader)).toEqual([])
    expect(client.fetchDeliveries).toHaveBeenCalledTimes(0)
  })

  it('a connect that throws keeps polling the channels connected before it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const slackConnect = vi
      .spyOn(SlackAdapter.prototype, 'connect')
      .mockRejectedValue(new Error('slack connect failed'))
    const client = deliveryClient()
    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: client,
      // Telegram connects before Slack; the Slack adapter is built by
      // initializeAdapters and its connect throws.
      adapters: new Map([['telegram:channels/telegram-cc', plainAdapter('telegram')]]),
      channels: [slackChannel, telegramChannel],
      credentialsResolver,
    })

    await expect(initializeFromResolver(reader)).rejects.toThrow('slack connect failed')
    // Witness: the Slack connect was attempted and rejected.
    expect(slackConnect).toHaveBeenCalledTimes(1)

    await reader.pollCycle()

    expect(client.fetchDeliveries).toHaveBeenCalledTimes(1)
    expect(client.fetchDeliveries).toHaveBeenCalledWith({
      medium: 'telegram',
      providerChannelIds: ['chat-1'],
      providerWorkspaceId: null,
      hostRef: 'chatllm',
      limit: expect.any(Number),
    })
    expect(client.fetchDeliveries).not.toHaveBeenCalledWith(
      expect.objectContaining({ medium: 'slack' })
    )
  })

  describe('a shutdown during adapter initialization installs no poll targets', () => {
    /**
     * Holds the Slack connect of the adapter initializeAdapters builds, and
     * keeps that adapter off the network.
     */
    function holdSlackConnect() {
      let releaseConnect: () => void = () => {
        throw new Error('the Slack connect was not started')
      }
      const connect = vi.spyOn(SlackAdapter.prototype, 'connect').mockImplementation(
        () =>
          new Promise<void>(resolve => {
            releaseConnect = resolve
          })
      )
      vi.spyOn(SlackAdapter.prototype, 'fetchMessages').mockResolvedValue([])
      vi.spyOn(SlackAdapter.prototype, 'disconnect').mockResolvedValue(undefined)
      return { connect, release: () => releaseConnect() }
    }

    function watcherFor(channels: CommunicationChannelCRD[]) {
      return {
        listChannels: vi.fn(async () => channels),
        startWatch: vi.fn(async () => undefined),
        stopWatch: vi.fn(),
        getChannels: vi.fn(() => channels),
      }
    }

    /**
     * Lands stop() in the held Slack connect of `run`, then releases the
     * connect so that Teams binds and connects after the shutdown cleared the
     * maps.
     */
    async function expectSupersededRun(params: {
      reader: ChannelReader
      client: ReturnType<typeof deliveryClient>
      slackConnect: ReturnType<typeof holdSlackConnect>
      run: Promise<void>
      log: { mock: { calls: unknown[][] } }
      warn: { mock: { calls: unknown[][] } }
    }) {
      const { reader, client, slackConnect, run, log, warn } = params
      // The run is held in the Slack connect, before Teams binds and connects.
      await vi.waitFor(() => expect(slackConnect.connect).toHaveBeenCalledTimes(1))
      const shutdownAdapters = vi.spyOn(reader, 'shutdownAdapters')

      const stop = reader.stop()
      await vi.waitFor(() => expect(shutdownAdapters).toHaveBeenCalledTimes(1))
      slackConnect.release()
      await run
      await stop

      // Witness: the held connect resolved and the run reached its last log
      // line, after Teams bound and connected.
      expect(
        log.mock.calls.filter(call => String(call[0]).startsWith('[Main] Initialized '))
      ).toEqual([['[Main] Initialized 2 channel adapter(s)']])
      expect(pollTargetsOf(reader)).toEqual([])
      expect(structuredLines(warn, 'workflow_notification_group_skipped')).toEqual([])

      await reader.pollCycle()

      expect(client.fetchDeliveries).toHaveBeenCalledTimes(0)
    }

    it('from restart()', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const client = deliveryClient()
      const slackConnect = holdSlackConnect()
      const channels = [slackChannel, teamsChannel]
      const reader = new ChannelReader({
        rpcClient: rpcClient(),
        notificationDeliveryClient: client,
        // restart() swaps the adapters only when the channel set changed.
        channels: [slackChannel],
        credentialsResolver,
      })
      ;(reader as unknown as { watcher: ReturnType<typeof watcherFor> }).watcher =
        watcherFor(channels)

      const run = reader.restart()

      await expectSupersededRun({ reader, client, slackConnect, run, log, warn })
    })

    it('from start()', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const client = deliveryClient()
      const slackConnect = holdSlackConnect()
      const channels = [slackChannel, teamsChannel]
      const reader = new ChannelReader({
        rpcClient: rpcClient(),
        notificationDeliveryClient: client,
        credentialsResolver,
      })
      // start() without the cluster: initialize() would build the CRD watcher
      // and the Secret-backed credentials resolver.
      vi.spyOn(reader, 'initialize').mockResolvedValue(undefined)
      ;(reader as unknown as { watcher: ReturnType<typeof watcherFor> }).watcher =
        watcherFor(channels)

      const run = reader.start()

      await expectSupersededRun({ reader, client, slackConnect, run, log, warn })
    })
  })

  it('a rejected disconnect leaves no poll target until the next initialization', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const client = deliveryClient()
    const email = plainAdapter('email')
    email.disconnect = vi.fn(async () => {
      throw new Error('logout failed')
    })
    const telegram = plainAdapter('telegram')
    const emailChannel: CommunicationChannelCRD = {
      name: 'email-cc',
      namespace: 'channels',
      spec: {
        hostRef: 'chatllm',
        email: [{ channelId: 'inbox', emails: ['approver@example.com'] }],
      },
    }
    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: client,
      adapters: new Map([
        ['telegram:channels/telegram-cc', telegram],
        ['email', email],
      ]),
      channels: [telegramChannel, emailChannel],
      credentialsResolver: {
        resolve: async (channel: CommunicationChannelCRD) =>
          channel.name === 'email-cc'
            ? { emailUsername: 'fixture-mailbox', emailPassword: 'fixture-email-password' }
            : (credentialsByChannel[channel.name] ?? {}),
      },
    })
    const telegramClaim = {
      medium: 'telegram',
      providerChannelIds: ['chat-1'],
      providerWorkspaceId: null,
      hostRef: 'chatllm',
      limit: expect.any(Number),
    }
    await initializeFromResolver(reader)
    await reader.pollCycle()
    expect(client.fetchDeliveries).toHaveBeenCalledTimes(1)

    await expect(reader.shutdownAdapters()).rejects.toThrow('logout failed')
    // Witness: the email adapter's disconnect rejected.
    expect(email.disconnect).toHaveBeenCalledTimes(1)
    await reader.pollCycle()

    expect(client.fetchDeliveries).toHaveBeenCalledTimes(1)

    await initializeFromResolver(reader)
    await reader.pollCycle()

    expect(client.fetchDeliveries).toHaveBeenCalledTimes(2)
    expect(client.fetchDeliveries).toHaveBeenNthCalledWith(1, telegramClaim)
    expect(client.fetchDeliveries).toHaveBeenNthCalledWith(2, telegramClaim)
  })
})

describe('ChannelReader Slack hand-off over HTTP', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function postHandoff(
    port: number,
    bearer: string,
    body: unknown
  ): Promise<{ status: number; body: unknown }> {
    const payload = JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/internal/slack/handoff',
          headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        response => {
          const chunks: Buffer[] = []
          response.on('data', chunk => chunks.push(Buffer.from(chunk)))
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            })
          )
          response.on('error', reject)
        }
      )
      request.on('error', reject)
      request.end(payload)
    })
  }

  function slackMessageHandoff(eventId: string): SlackMessageHandoff {
    return {
      kind: 'slack.message',
      content: 'hello bot',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'C0FIXTURE',
      providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventId}`,
      providerMessageTs: '1764500000.000100',
      responseThreadTs: null,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-a',
      },
      mentionedTargetBot: true,
    }
  }

  it('a slack.message handoff with a field the contract does not name (slackRetryNum) is accepted', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rpc = rpcClient()
    rpc.authorizeProviderMessage = vi.fn(async () => ({ authorized: true }))
    // mcp-host's answer to an async create (mcp-host/src/messageHandler.ts); the
    // final answer then comes from getTaskResult.
    let created = 0
    rpc.sendMessage = vi.fn(async () => {
      created += 1
      return { success: true, taskId: `task-fixture-${created}`, status: 'pending' as const }
    })
    vi.mocked(createProgressStream).mockImplementation(createEndedProgressStream)
    // A deliverable Slack adapter: without one the hand-off is refused with
    // 503 before the enqueue (X205).
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      canDeliver: () => true,
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => 'status-message'),
      editMessage: vi.fn(async () => undefined),
    }
    /** The CommunicationChannel the handoffs' providerTarget names. */
    const channel = adapterTestChannel('slack', 'slack-a', {
      namespace: 'channels',
      hostRef: 'test-host',
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('slack', channel), adapter]]),
      channels: [channel],
    })
    await reader.initializeAdapters(channelCredentials([channel]))
    const bearer = ['fixture', 'handoff', randomUUID()].join('-')
    const server = createChannelReaderHandoffServer(reader, bearer)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo

      // The base contract body, without the retry number.
      const plain = await postHandoff(port, bearer, slackMessageHandoff('ev-plain'))
      // The same body with a field the contract does not name; channel-reader
      // ignores it (R32, R77).
      const retried = await postHandoff(port, bearer, {
        ...slackMessageHandoff('ev-retried'),
        slackRetryNum: 2,
      })

      expect(plain).toEqual({ status: 200, body: { ok: true } })
      expect(retried).toEqual(plain)
      // The answer is given at enqueue; the jobs run on the queue.
      await reader.flushConversationQueues()
      // Both bodies were authorized and created the same way, apart from the
      // event id and the run id each message mints.
      expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
      const normalize = (value: unknown) =>
        JSON.parse(
          JSON.stringify(value)
            .replaceAll('ev-retried', 'ev-plain')
            .replace(/"runId":"[^"]*"/g, '"runId":"run"')
        )
      const authorizeCalls = vi.mocked(rpc.authorizeProviderMessage!).mock.calls
      expect(normalize(authorizeCalls[1])).toEqual(normalize(authorizeCalls[0]))
      const sendCalls = vi.mocked(rpc.sendMessage).mock.calls
      expect(normalize(sendCalls[1])).toEqual(normalize(sendCalls[0]))
      // Both runs posted the final answer over their status message.
      await vi.waitFor(() => expect(adapter.editMessage).toHaveBeenCalledTimes(2))
      expect(vi.mocked(adapter.editMessage).mock.calls.map(call => call[2])).toEqual([
        completedResponse.response,
        completedResponse.response,
      ])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  })
})

describe('ChannelReader synchronous answer log', () => {
  it('T-P05-3: logs the length of a synchronous answer, never its text', async () => {
    const marker = 'fixture-answer-marker example private reply'
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () => ({
      success: true as const,
      status: 'completed' as const,
      response: marker,
      model: 'fixture-model',
    }))
    const emailChannel = adapterTestChannel('email', 'sync-email')
    const emailAdapter = stubAdapter('email')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('email', emailChannel), emailAdapter]]),
      channels: [emailChannel],
    })
    await reader.initializeAdapters(channelCredentials([emailChannel]))
    const lines: string[] = []
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(arg => String(arg)).join(' '))
      })
    }

    try {
      await reader.handleMessages([
        {
          channelType: 'email',
          channelId: 'INBOX',
          sender: 'fixture-sender@example.com',
          content: 'list workflows',
          timestamp: new Date('2026-05-28T10:00:00.000Z'),
          messageId: 'fixture-sync-message-1@example.com',
        },
      ])

      // Witnesses: the synchronous flow ran and the answer was sent as the reply.
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(vi.mocked(emailAdapter.sendMessage).mock.calls.map(call => call[1])).toEqual([marker])
      const received = lines
        .filter(line => line.startsWith('{'))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(entry => entry.msg === 'sync_answer_received')
      expect(received).toEqual([
        { level: 'info', msg: 'sync_answer_received', responseLength: marker.length },
      ])
      expect(lines.filter(line => line.includes('fixture-answer-marker'))).toEqual([])
    } finally {
      vi.restoreAllMocks()
    }
  })
})
