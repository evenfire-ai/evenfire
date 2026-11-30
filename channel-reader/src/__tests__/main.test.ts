import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../channels/teams'
import type { TeamsMessageHandoff } from '../handoffServer'
import {
  ChannelReader,
  type ChannelReaderOptions,
  RESTART_QUEUE_DRAIN_TIMEOUT_MS,
  profileSocialChannelUrl,
} from '../main'
import { type ProgressStreamOptions, createProgressStream } from '../progressClient'
import { formatProgressUpdate } from '../progressFormatter'
import { type MessageResponse, TaskResultHttpError } from '../rpcClient'
import type { ChannelAdapter, Message, ProgressStep } from '../types'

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
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const message = telegramMessage()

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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    const denied = telegramMessage()
    const deniedDuplicate = telegramMessage({
      messageId: '9001-redelivered',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9001',
      },
    })
    const allowed = telegramMessage({
      messageId: '9002',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9002',
      },
    })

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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    const first = telegramMessage()
    const duplicate = telegramMessage({
      messageId: '9001-redelivered',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9001',
      },
    })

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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const first = telegramMessage({ providerIdentity: undefined })
    const duplicate = telegramMessage({ providerIdentity: undefined })

    await reader.handleMessages([first, duplicate])

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
  })
})

describe('ChannelReader bot mention normalization', () => {
  it('strips an addressed Telegram bot mention before forwarding to mcp-host', async () => {
    const rpc = rpcClient()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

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
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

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
      fetchMessages: vi.fn<ChannelAdapter['fetchMessages']>(async () => []),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    return adapter
  }

  it('polls duplicate Telegram group rows as one operational conversation', async () => {
    const rpc = rpcClient()
    const adapter = telegramAdapter()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['telegram', adapter as never]]),
      channels: [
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
      ],
    })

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
  function slackAdapter() {
    const adapter: ChannelAdapter = {
      channelType: 'slack' as const,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn<ChannelAdapter['fetchMessages']>(async () => []),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    return adapter
  }

  it('does not poll Slack CRDs because Slack app messages arrive through webhooks', async () => {
    const rpc = rpcClient()
    const adapter = slackAdapter()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter as never]]),
      channels: [
        {
          name: 'agent-a-slack',
          namespace: 'channels',
          spec: {
            hostRef: 'agent-a',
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

    expect(adapter.fetchMessages).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })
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
      fetchMessages: vi.fn(async () => []),
      sendMessage,
      editMessage: vi.fn(async () => undefined),
    }
    const reader = new ChannelReader({
      rpcClient: rpcClient(),
      notificationDeliveryClient: null,
      adapters: new Map([['teams', adapter]]),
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
    const message: Message = {
      channelType: 'teams',
      channelId: '19:channel-1@thread.tacv2;messageid=post-1',
      sender: 'teams-user-1',
      content: 'hello',
      timestamp: new Date(),
      messageId: 'activity-1',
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
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [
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
        ],
        credentialsResolver: {
          resolve: vi.fn(async () => ({ teamsAppPassword: 'client-secret' })),
        },
      })
      await reader.initializeAdapters()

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
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        channels: [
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
        ],
        credentialsResolver: {
          resolve: vi.fn(async () => ({ teamsAppPassword: 'invalid-client-secret' })),
        },
      })
      await reader.initializeAdapters()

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
        messageId: 'activity-1',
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
      undefined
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
      expect(editMessage).toHaveBeenCalledTimes(1)
      expect(editMessage).toHaveBeenLastCalledWith(
        'conversation-1',
        'teams-status-message',
        'Final answer',
        undefined
      )
      expect(sendMessage).toHaveBeenLastCalledWith('conversation-1', 'Final answer', 'activity-1')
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
        json: vi.fn().mockResolvedValue({ id: 'bot-reply-1' }),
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

      await adapter.sendMessage('conversation-1', '', 'root-activity-1', [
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

      expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
        'https://smba.trafficmanager.net/amer/v3/conversations/conversation-1/activities/root-activity-1'
      )
      const body = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))
      expect(body.replyToId).toBe('root-activity-1')
      expect(body.text).toContain('Generated file: result.txt')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('ChannelReader cron result delivery', () => {
  function cronResult(overrides: Record<string, unknown> = {}) {
    return {
      id: 'cron-result-1',
      origin: { channelType: 'telegram' as const, channelId: '424242', sender: '123456' },
      response: 'cron output',
      cronJobId: 'job-1',
      cronJobName: 'HN News',
      timestamp: new Date('2026-05-28T10:00:00.000Z').toISOString(),
      status: 'completed' as const,
      ...overrides,
    }
  }

  function telegramAdapter() {
    return {
      channelType: 'telegram' as const,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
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
    expect(adapter.sendMessage).toHaveBeenCalledWith('424242', 'cron output', undefined, undefined)
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledWith('cron-result-1', result.origin)
  })

  it('skips delivery when no adapter is registered for the origin channel', async () => {
    const rpc = rpcClient()
    rpc.getCronResults = vi.fn(async () => [cronResult()])

    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map(),
    })

    await (reader as unknown as { pollCronResults: () => Promise<void> }).pollCronResults()

    expect(rpc.acknowledgeCronResult).not.toHaveBeenCalled()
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
    rpc.sendApproval = vi.fn(async () => ({ success: true }))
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

// After the Host accepted the async POST, a failed status message falls back to
// one synchronous re-submit on every channel, as on dev (owner decision of
// 2026-11-18, which overturns A16 X3).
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

  it('falls back to one synchronous re-submit for Telegram', async () => {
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
    expect(
      errorLog.mock.calls.some(([line]) => String(line).includes('Progress flow failed'))
    ).toBe(true)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(vi.mocked(rpc.sendMessage).mock.calls[0]?.[1]).toMatchObject({ async: true })
    expect(vi.mocked(rpc.sendMessage).mock.calls[1]?.[1]).not.toMatchObject({ async: true })
    errorLog.mockRestore()
  })

  it('still falls back to one synchronous re-submit for Slack', async () => {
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

    expect(statusSend).toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(vi.mocked(rpc.sendMessage).mock.calls[0]?.[1]).toMatchObject({ async: true })
    expect(vi.mocked(rpc.sendMessage).mock.calls[1]?.[1]).not.toMatchObject({ async: true })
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
      sendMessage: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    }
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['teams', teamsAdapter as unknown as ChannelAdapter]]),
    })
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

describe('ChannelReader result poll while an approval waits on the user (R1-M7)', () => {
  const waitingApproval: MessageResponse = {
    success: true,
    status: 'waiting_approval',
    approval: {
      taskId: 'slack-task-1',
      requestId: 'req-1',
      userId: 'U1',
      notification: 'Tool `send_email` requires approval.',
    },
  }

  function slackMessage(): Message {
    return {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      content: 'send the report',
      timestamp: new Date('2026-11-30T10:00:00.000Z'),
      messageId: '1764496800.000100',
      threadId: '1764496800.000100',
    }
  }

  /**
   * Starts a Slack task whose SSE stream delivers the approval prompt through
   * `onSuspended`, then stays silent (no terminal event), as when the stream is
   * lost. Returns once the prompt is showing. With `suspendAtSetup: false` the
   * stream does not fire `onSuspended`; the test drives the prompt itself.
   */
  async function slackTaskWaitingOnUser(
    opts: { suspendAtSetup: boolean } = { suspendAtSetup: true }
  ) {
    vi.useFakeTimers()
    let streamOptions: ProgressStreamOptions | undefined
    vi.mocked(createProgressStream).mockImplementation(options => {
      streamOptions = options
      return {
        close: vi.fn(),
        get steps() {
          return []
        },
      }
    })
    const rpc = rpcClient()
    rpc.sendMessage = vi.fn(async () => ({
      success: true,
      status: 'pending' as const,
      taskId: 'slack-task-1',
    }))
    const getTaskResult = vi.fn<NonNullable<ChannelReaderOptions['rpcClient']>['getTaskResult']>(
      async () => waitingApproval
    )
    rpc.getTaskResult = getTaskResult
    const editMessage = vi.fn<ChannelAdapter['editMessage']>(async () => undefined)
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => 'slack-status-ts'),
      editMessage,
    }
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })
    const internals = reader as unknown as {
      handleMessageWithProgress(message: Message, channelAdapter: ChannelAdapter): Promise<unknown>
      handleApprovalCommand(message: Message, command: '/approve' | '/deny'): Promise<void>
    }
    const msg = slackMessage()
    await internals.handleMessageWithProgress(msg, adapter)
    if (!streamOptions) throw new Error('progress stream was not opened')
    if (opts.suspendAtSetup) {
      await streamOptions.onSuspended({
        taskId: 'slack-task-1',
        requestId: 'req-1',
        toolName: 'send_email',
        displayName: 'Send email',
      })
      // Liveness witness for the setup: the prompt is showing.
      expect(editMessage).toHaveBeenCalledWith(
        'C1',
        'slack-status-ts',
        expect.stringContaining('requires approval'),
        expect.anything()
      )
    }
    expect(streamOptions).not.toBeNull()
    return { rpc, getTaskResult, editMessage, internals, msg, reader, streamOptions }
  }

  function finalEdits(editMessage: ReturnType<typeof vi.fn<ChannelAdapter['editMessage']>>) {
    return editMessage.mock.calls.map(call => call[2])
  }

  it('T-M7-a · polls at most twice a minute while the prompt waits on the user', async () => {
    const { getTaskResult } = await slackTaskWaitingOnUser()
    const callsAtPrompt = getTaskResult.mock.calls.length

    await vi.advanceTimersByTimeAsync(60_000)

    const pollsAfterPrompt = getTaskResult.mock.calls.length - callsAtPrompt
    // Liveness: the poll is still running.
    expect(pollsAfterPrompt).toBeGreaterThanOrEqual(1)
    // At 2 s this would be about 30 calls, each one an identity resolve on the host.
    expect(pollsAfterPrompt).toBeLessThanOrEqual(2)
  })

  it('T-M7-b · /approve wakes the poll, so the result arrives within 2 s of the decision', async () => {
    const { getTaskResult, editMessage, internals, msg } = await slackTaskWaitingOnUser()
    // Let the first 2 s poll pass, so the loop is inside its 30 s wait.
    await vi.advanceTimersByTimeAsync(3_000)
    getTaskResult.mockResolvedValue({ success: true, status: 'completed', response: 'Report sent' })
    const callsBeforeDecision = getTaskResult.mock.calls.length

    await internals.handleApprovalCommand(msg, '/approve')
    await vi.advanceTimersByTimeAsync(2_000)

    expect(getTaskResult.mock.calls.length).toBeGreaterThan(callsBeforeDecision)
    expect(finalEdits(editMessage)).toContain('Report sent')
  })

  it('T-M7-b2 · /deny wakes the poll, so the denial result arrives within 2 s of the decision', async () => {
    const { rpc, getTaskResult, editMessage, internals, msg } = await slackTaskWaitingOnUser()
    await vi.advanceTimersByTimeAsync(3_000)
    const denial = 'Tool `send_email` was denied by the user. The operation was not performed.'
    getTaskResult.mockResolvedValue({ success: true, status: 'completed', response: denial })
    const callsBeforeDecision = getTaskResult.mock.calls.length

    await internals.handleApprovalCommand(msg, '/deny')
    await vi.advanceTimersByTimeAsync(2_000)

    expect(rpc.sendDenial).toHaveBeenCalledTimes(1)
    expect(getTaskResult.mock.calls.length).toBeGreaterThan(callsBeforeDecision)
    expect(finalEdits(editMessage)).toContain(denial)
  })

  it('T-M7-c · a host-side expiry with the stream lost is delivered within 30 s', async () => {
    const { getTaskResult, editMessage } = await slackTaskWaitingOnUser()
    await vi.advanceTimersByTimeAsync(3_000)
    // On approval timeout mcp-host auto-denies the executor and the task completes
    // with the denial text (mcp-host/src/agent/stateMachine.ts handleApprovalTimeout,
    // mcp-host/src/agent/taskExecutor.ts denialMessage).
    const denial = 'Tool `send_email` was denied by the user. The operation was not performed.'
    getTaskResult.mockResolvedValue({ success: true, status: 'completed', response: denial })

    await vi.advanceTimersByTimeAsync(30_000)

    expect(finalEdits(editMessage)).toContain(denial)
  })

  // R855 / X724: a result read in flight across an approval decision must not
  // re-show the prompt, and a read issued after the decision still renders.
  type EditMessageMock = ReturnType<typeof vi.fn<ChannelAdapter['editMessage']>>
  type GetTaskResultMock = ReturnType<
    typeof vi.fn<NonNullable<ChannelReaderOptions['rpcClient']>['getTaskResult']>
  >

  const DROP_LOG = 'Ignoring an approval prompt read before the decision'
  const PENDING: MessageResponse = { success: true, status: 'pending' }

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  function dropLogCalls(dropLog: { mock: { calls: unknown[][] } }): number {
    return dropLog.mock.calls.filter(call => String(call[0]).includes(DROP_LOG)).length
  }

  function promptEdits(editMessage: EditMessageMock): number {
    return editMessage.mock.calls.filter(call => call[2].includes('requires approval')).length
  }

  function entriesFor(reader: ChannelReader, task: string) {
    const pending = (
      reader as unknown as {
        pendingApprovals: Map<string, { taskId: string; requestId: string; actionToken: string }>
      }
    ).pendingApprovals
    return [...pending.values()].filter(entry => entry.taskId === task)
  }

  function rePause(requestId: string): MessageResponse {
    return { ...waitingApproval, approval: { ...waitingApproval.approval!, requestId } }
  }

  /** Leaves the poll's next read in flight, issued inside the 30 s wait. */
  async function armStalePollRead(getTaskResult: GetTaskResultMock) {
    await vi.advanceTimersByTimeAsync(3_000)
    const stale = deferred<MessageResponse>()
    getTaskResult.mockImplementationOnce(() => stale.promise)
    const callsBefore = getTaskResult.mock.calls.length
    await vi.advanceTimersByTimeAsync(29_000)
    // Witness: the poll issued the read, and it is in flight.
    expect(getTaskResult.mock.calls.length).toBe(callsBefore + 1)
    return stale
  }

  /** Three 2 s poll steps, each issuing one read, ending with `last`. */
  async function pollsAtTwoSeconds(getTaskResult: GetTaskResultMock, last: MessageResponse) {
    getTaskResult
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(last)
    for (let step = 0; step < 3; step++) {
      const calls = getTaskResult.mock.calls.length
      await vi.advanceTimersByTimeAsync(2_000)
      expect(getTaskResult.mock.calls.length).toBe(calls + 1)
    }
  }

  it('T-X724-a · /approve with a poll read in flight does not re-show the prompt (R855 a)', async () => {
    const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const { getTaskResult, editMessage, internals, msg, reader, streamOptions } =
        await slackTaskWaitingOnUser()
      const stale = await armStalePollRead(getTaskResult)
      // Witness for the entry assertions below.
      expect(entriesFor(reader, 'slack-task-1')).toHaveLength(1)

      await internals.handleApprovalCommand(msg, '/approve')
      expect(finalEdits(editMessage)).toContain('Approved. Processing...')
      stale.resolve(waitingApproval)
      await vi.advanceTimersByTimeAsync(0)

      expect(promptEdits(editMessage)).toBe(1)
      expect(entriesFor(reader, 'slack-task-1')).toHaveLength(0)
      expect(dropLogCalls(dropLog)).toBe(1)

      // Progress is not frozen by the dropped read (V1-01).
      const steps: ProgressStep[] = [
        {
          toolCallId: 'call-1',
          toolName: 'send_email',
          displayName: 'Send email',
          intentSummary: 'Sending the report',
          iteration: 1,
          stepIndex: 1,
          totalSteps: 1,
          state: 'running',
        },
      ]
      streamOptions.onProgress(steps)
      await vi.advanceTimersByTimeAsync(0)
      expect(finalEdits(editMessage)).toContain(formatProgressUpdate(steps))

      // The poll is back on 2 s; the first of these reads also shows the stale flight returned.
      await pollsAtTwoSeconds(getTaskResult, {
        success: true,
        status: 'completed',
        response: 'Report sent',
      })
      expect(finalEdits(editMessage)).toContain('Report sent')
    } finally {
      dropLog.mockRestore()
    }
  })

  it('T-X724-b · /deny with a poll read in flight does not re-show the prompt (R855 b)', async () => {
    const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const { rpc, getTaskResult, editMessage, internals, msg, reader } =
        await slackTaskWaitingOnUser()
      const stale = await armStalePollRead(getTaskResult)
      expect(entriesFor(reader, 'slack-task-1')).toHaveLength(1)

      await internals.handleApprovalCommand(msg, '/deny')
      expect(rpc.sendDenial).toHaveBeenCalledTimes(1)
      stale.resolve(waitingApproval)
      await vi.advanceTimersByTimeAsync(0)

      expect(promptEdits(editMessage)).toBe(1)
      expect(entriesFor(reader, 'slack-task-1')).toHaveLength(0)
      expect(dropLogCalls(dropLog)).toBe(1)

      const denial = 'Tool `send_email` was denied by the user. The operation was not performed.'
      await pollsAtTwoSeconds(getTaskResult, {
        success: true,
        status: 'completed',
        response: denial,
      })
      const edits = finalEdits(editMessage)
      expect(edits[edits.length - 1]).toBe(denial)
    } finally {
      dropLog.mockRestore()
    }
  })

  it.each([
    ['c1', 'req-1'],
    ['c2', 'req-2'],
  ])(
    'T-X724-%s · a re-pause read issued after /approve shows the prompt (R855 c, %s)',
    async (_id, requestId) => {
      const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      try {
        const { getTaskResult, editMessage, internals, msg, reader } =
          await slackTaskWaitingOnUser()
        await vi.advanceTimersByTimeAsync(3_000)
        const before = entriesFor(reader, 'slack-task-1')
        expect(before).toHaveLength(1)
        getTaskResult.mockResolvedValue(rePause(requestId))
        const calls = getTaskResult.mock.calls.length

        await internals.handleApprovalCommand(msg, '/approve')
        await vi.advanceTimersByTimeAsync(2_000)

        expect(getTaskResult.mock.calls.length).toBe(calls + 1)
        // Witness for the negative assertion below: the re-pause was rendered.
        expect(promptEdits(editMessage)).toBe(2)
        const after = entriesFor(reader, 'slack-task-1')
        expect(after).toHaveLength(1)
        expect(after[0]!.requestId).toBe(requestId)
        expect(after[0]!.actionToken).not.toBe(before[0]!.actionToken)
        expect(dropLogCalls(dropLog)).toBe(0)
      } finally {
        dropLog.mockRestore()
      }
    }
  )

  it('T-X724-d · a poll read in flight that answers a real re-pause is shown by the next read (R855 d)', async () => {
    const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const { getTaskResult, editMessage, internals, msg, reader } = await slackTaskWaitingOnUser()
      const stale = await armStalePollRead(getTaskResult)
      expect(entriesFor(reader, 'slack-task-1')).toHaveLength(1)

      await internals.handleApprovalCommand(msg, '/approve')
      // The Host re-paused on the same id (mcp-host taskExecutor.ts:1293-1301),
      // so the next read answers it too.
      getTaskResult.mockResolvedValue(rePause('req-1'))
      stale.resolve(rePause('req-1'))
      await vi.advanceTimersByTimeAsync(0)
      expect(dropLogCalls(dropLog)).toBe(1)

      const calls = getTaskResult.mock.calls.length
      await vi.advanceTimersByTimeAsync(2_000)

      expect(getTaskResult.mock.calls.length).toBe(calls + 1)
      expect(promptEdits(editMessage)).toBe(2)
      const entries = entriesFor(reader, 'slack-task-1')
      expect(entries).toHaveLength(1)
      expect(entries[0]!.requestId).toBe('req-1')
    } finally {
      dropLog.mockRestore()
    }
  })

  it("T-X724-d′ · onSuspended's read of a new id across /approve is shown by the next poll (R855 e3)", async () => {
    const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const { getTaskResult, editMessage, internals, msg, reader, streamOptions } =
        await slackTaskWaitingOnUser({ suspendAtSetup: false })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(promptEdits(editMessage)).toBe(1)
      expect(entriesFor(reader, 'slack-task-1')[0]?.requestId).toBe('req-1')

      const stale = deferred<MessageResponse>()
      getTaskResult.mockImplementationOnce(() => stale.promise)
      const callsBefore = getTaskResult.mock.calls.length
      const suspended = streamOptions.onSuspended({
        taskId: 'slack-task-1',
        requestId: 'req-2',
        toolName: 'send_email',
        displayName: 'Send email',
      })
      expect(getTaskResult.mock.calls.length).toBe(callsBefore + 1)

      await internals.handleApprovalCommand(msg, '/approve')
      getTaskResult.mockResolvedValue(rePause('req-2'))
      stale.resolve(rePause('req-2'))
      await suspended
      expect(dropLogCalls(dropLog)).toBe(1)

      await vi.advanceTimersByTimeAsync(2_000)

      expect(promptEdits(editMessage)).toBe(2)
      const entries = entriesFor(reader, 'slack-task-1')
      expect(entries).toHaveLength(1)
      expect(entries[0]!.requestId).toBe('req-2')
    } finally {
      dropLog.mockRestore()
    }
  })

  it.each([
    ['/approve', 'Approved. Processing...'],
    ['/deny', 'Denied. The tool will not be executed.'],
  ] as const)(
    'T-X724-e · %s records the decision before its first await after the RPC',
    async (command, ack) => {
      const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      try {
        const { getTaskResult, editMessage, internals, msg, reader } =
          await slackTaskWaitingOnUser()
        const stale = await armStalePollRead(getTaskResult)
        expect(entriesFor(reader, 'slack-task-1')).toHaveLength(1)

        const ackGate = deferred<void>()
        editMessage.mockImplementationOnce(() => ackGate.promise)
        const decision = internals.handleApprovalCommand(msg, command)
        await vi.advanceTimersByTimeAsync(0)
        // Witness: the acknowledgement edit has started and is held open.
        expect(finalEdits(editMessage)).toContain(ack)

        getTaskResult.mockResolvedValue(PENDING)
        stale.resolve(waitingApproval)
        await vi.advanceTimersByTimeAsync(0)
        ackGate.resolve()
        await decision

        expect(promptEdits(editMessage)).toBe(1)
        expect(entriesFor(reader, 'slack-task-1')).toHaveLength(0)
        expect(dropLogCalls(dropLog)).toBe(1)
        // The loop cannot issue a read while the flight is open: this one shows it returned.
        const calls = getTaskResult.mock.calls.length
        await vi.advanceTimersByTimeAsync(2_000)
        expect(getTaskResult.mock.calls.length).toBe(calls + 1)
      } finally {
        dropLog.mockRestore()
      }
    }
  )

  type StaleRead = ReturnType<typeof deferred<MessageResponse>>

  it.each([
    ['f', (stale: StaleRead) => stale.resolve(waitingApproval)],
    ['f′1', (stale: StaleRead) => stale.resolve(PENDING)],
    ['f′2', (stale: StaleRead) => stale.reject(new TaskResultHttpError(500, 'Host unavailable'))],
  ])(
    "T-X724-%s · onSuspended's read across /approve does not re-show the decided prompt (R855 e)",
    async (_id, settle) => {
      const dropLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const { getTaskResult, editMessage, internals, msg, reader, streamOptions } =
          await slackTaskWaitingOnUser({ suspendAtSetup: false })
        await vi.advanceTimersByTimeAsync(2_000)
        expect(promptEdits(editMessage)).toBe(1)
        expect(entriesFor(reader, 'slack-task-1')).toHaveLength(1)

        const stale = deferred<MessageResponse>()
        getTaskResult.mockImplementationOnce(() => stale.promise)
        const callsBefore = getTaskResult.mock.calls.length
        const suspended = streamOptions.onSuspended({
          taskId: 'slack-task-1',
          requestId: 'req-1',
          toolName: 'send_email',
          displayName: 'Send email',
        })
        expect(getTaskResult.mock.calls.length).toBe(callsBefore + 1)

        await internals.handleApprovalCommand(msg, '/approve')
        getTaskResult.mockResolvedValue({
          success: true,
          status: 'completed',
          response: 'Report sent',
        })
        settle(stale)
        await suspended

        expect(promptEdits(editMessage)).toBe(1)
        expect(entriesFor(reader, 'slack-task-1')).toHaveLength(0)
        expect(dropLogCalls(dropLog)).toBe(1)

        await vi.advanceTimersByTimeAsync(2_000)
        expect(finalEdits(editMessage)).toContain('Report sent')
      } finally {
        errorLog.mockRestore()
        dropLog.mockRestore()
      }
    }
  )
})
