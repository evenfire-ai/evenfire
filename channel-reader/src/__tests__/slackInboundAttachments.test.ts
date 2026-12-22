import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { SlackAdapter } from '../channels/slack'
import { type SlackMessageHandoff, createChannelReaderHandoffServer } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message, ProviderAttachmentDescriptorV1 } from '../types'

const slackState = vi.hoisted(() => ({
  instances: [] as Array<{
    auth: { test: ReturnType<typeof vi.fn> }
    conversations: {
      history: ReturnType<typeof vi.fn>
      replies: ReturnType<typeof vi.fn>
      info: ReturnType<typeof vi.fn>
      list: ReturnType<typeof vi.fn>
    }
    users: { info: ReturnType<typeof vi.fn> }
    chat: {
      postMessage: ReturnType<typeof vi.fn>
      update: ReturnType<typeof vi.fn>
      postEphemeral: ReturnType<typeof vi.fn>
    }
    files: {
      info: ReturnType<typeof vi.fn>
      uploadV2: ReturnType<typeof vi.fn>
    }
  }>,
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const instance = {
      auth: {
        test: vi.fn().mockResolvedValue({
          user: 'clerum_bot',
          user_id: 'U_BOT',
          team_id: 'T123',
          ok: true,
        }),
      },
      conversations: {
        history: vi.fn().mockResolvedValue({ messages: [], ok: true }),
        replies: vi.fn().mockResolvedValue({ messages: [], ok: true }),
        info: vi.fn().mockResolvedValue({ channel: { id: 'C123', name: 'general' }, ok: true }),
        list: vi.fn().mockResolvedValue({ channels: [], ok: true }),
      },
      users: {
        info: vi.fn().mockResolvedValue({ user: { name: 'alice' }, ok: true }),
      },
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ts: '1700000000.000100', ok: true }),
        update: vi.fn().mockResolvedValue({ ok: true }),
        postEphemeral: vi.fn().mockResolvedValue({ ok: true }),
      },
      files: {
        info: vi.fn().mockResolvedValue({ ok: true, file: {} }),
        uploadV2: vi.fn().mockResolvedValue({ ok: true }),
      },
    }
    slackState.instances.push(instance)
    return instance
  }),
}))

const slackStreamControl = vi.hoisted(() => ({
  calls: [] as Array<{
    taskId: string
    close: ReturnType<typeof vi.fn>
    onSuspended: (data: {
      taskId: string
      requestId: string
      toolName: string
      displayName: string
      reason: string
    }) => Promise<void> | void
  }>,
}))

vi.mock('../progressClient', () => ({
  createProgressStream: vi.fn(
    (options: {
      taskId: string
      onSuspended: (data: {
        taskId: string
        requestId: string
        toolName: string
        displayName: string
        reason: string
      }) => Promise<void> | void
    }) => {
      const close = vi.fn()
      slackStreamControl.calls.push({
        taskId: options.taskId,
        close,
        onSuspended: options.onSuspended,
      })
      return {
        close,
        get steps() {
          return []
        },
      }
    }
  ),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const SLACK_TOKEN = 'xoxb-slack-secret-token'
const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-cc',
}

/** The CommunicationChannel PROVIDER_TARGET names, in the handoffs' workspace. */
const SLACK_CC = adapterTestChannel('slack', PROVIDER_TARGET.communicationChannelName, {
  namespace: PROVIDER_TARGET.communicationChannelNamespace,
  hostRef: PROVIDER_TARGET.hostRef,
  spec: { slackSettings: { workspaceId: 'T123' } },
})
/** The per-channel adapter key initializeAdapters binds SLACK_CC to. */
const SLACK_CC_ADAPTER_KEY = channelAdapterKey('slack', SLACK_CC)

/**
 * A reader with SLACK_CC bound to `adapter`, as the production adapter pass
 * binds it. `initializeAdapters` connects the adapter, so the test does not.
 */
async function slackCcReader(
  adapter: ChannelAdapter,
  rpc: NonNullable<ChannelReaderOptions['rpcClient']>
): Promise<ChannelReader> {
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
    channels: [SLACK_CC],
  })
  await reader.initializeAdapters(channelCredentials([SLACK_CC]))
  return reader
}

function makeRpc(overrides: Partial<NonNullable<ChannelReaderOptions['rpcClient']>> = {}) {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'ok',
    })),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'ok',
    })),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({ ok: true as const, accountId: 'a1' })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    ingestChannelAttachment: vi.fn(async meta => ({
      ok: true as const,
      attachmentId: `att-${meta.providerAttachmentId}`,
      fileReference: { name: meta.filename ?? 'file.bin' },
      expiresAt: '2026-12-01T00:00:00.000Z',
    })),
    ...overrides,
  }
}

beforeEach(() => {
  slackState.instances.length = 0
  slackStreamControl.calls.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Slack inbound attachments (X7)', () => {
  it('S9 · two message handoffs of one post run once', async () => {
    const adapter = new SlackAdapter()
    const rpc = makeRpc()
    const reader = await slackCcReader(adapter, rpc)

    const pdfBytes = Buffer.from('%PDF-1.7 quarterly report')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )
    const warn = vi.spyOn(console, 'warn')

    // One post with a file, delivered by one webhook replica.
    const withFile: SlackMessageHandoff = {
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: 'analyze this',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:Ev1',
      providerMessageTs: '1700001001.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      attachments: [
        {
          providerAttachmentId: 'F_REPORT',
          filename: 'report.pdf',
          declaredMediaType: 'application/pdf',
          reportedSizeBytes: pdfBytes.byteLength,
          downloadRef: {
            provider: 'slack',
            fileId: 'F_REPORT',
            urlPrivateDownload:
              'https://files.slack.com/files-pri/T123-F_REPORT/download/report.pdf',
          },
        },
      ],
      providerTarget: PROVIDER_TARGET,
    }
    // A second handoff of the same post, without the file. The approval reader
    // builds one event id per post (client_msg_id, else ts: normalizeSlackMessage
    // in workflow-approval-request-reader/src/decisionHandler.ts), so both copies
    // carry it.
    const sameTs: SlackMessageHandoff = {
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'analyze this',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:Ev1',
      providerMessageTs: '1700001001.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
    }

    expect(await reader.handleSlackHandoff(withFile)).toEqual({ ok: true })
    expect(await reader.handleSlackHandoff(sameTs)).toEqual({ ok: true })
    await reader.flushConversationQueues()

    // The second copy is refused by the accept mark, before the queue.
    expect(warn).toHaveBeenCalledWith(
      '[Main] Duplicate provider message ignored: accepted:channels/slack-cc:slack:T123:C123:Ev1'
    )
    // Witness: the first handoff ingested its file and was forwarded once.
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(sentMsg.messageId).toBe('1700001001.000100')
    expect(sentMsg.channelAttachmentIds).toEqual(['att-F_REPORT'])
  })

  it('S10 · resolves_slack_connect_check_file_info', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    // The second client is the bounded files.info client (R2-L1).
    const client = slackState.instances[1]!

    const content = Buffer.from('slack-connect-doc-bytes')
    client.files.info.mockResolvedValueOnce({
      ok: true,
      file: {
        id: 'F_CONNECT',
        name: 'shared.txt',
        mimetype: 'text/plain',
        size: content.byteLength,
        url_private_download:
          'https://files.slack.com/files-pri/T123-F_CONNECT/download/shared.txt',
      },
    })

    const fetchMock = vi.fn(async () => new Response(new Uint8Array(content), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await adapter.downloadAttachment({
      providerAttachmentId: 'F_CONNECT',
      filename: null,
      declaredMediaType: null,
      reportedSizeBytes: null,
      downloadRef: {
        provider: 'slack',
        fileId: 'F_CONNECT',
        fileAccess: 'check_file_info',
      },
    })

    expect(client.files.info).toHaveBeenCalledTimes(1)
    expect(client.files.info).toHaveBeenCalledWith({ file: 'F_CONNECT' })
    expect(result).toEqual({
      ok: true,
      bytes: content,
      filename: 'shared.txt',
      declaredMediaType: 'text/plain',
    })
  })

  it('S11 · detects_missing_files_read_scope_and_signin_html', async () => {
    const adapter = new SlackAdapter()
    const rpc = makeRpc()
    const reader = await slackCcReader(adapter, rpc)
    // The second client is the bounded files.info client (R2-L1).
    const client = slackState.instances[1]!

    // Case 1: files.info returns missing_scope
    client.files.info.mockRejectedValueOnce(
      Object.assign(new Error('An API error occurred: missing_scope'), {
        data: { error: 'missing_scope' },
      })
    )

    // Case 2: 302 redirect to /signin
    // Case 3: 200 text/html login page
    // Case 4 (liveness witness): valid non-HTML file succeeds
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('F_SIGNIN')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://myteam.slack.com/signin?redir=/files-pri/F_SIGNIN' },
        })
      }
      if (url.includes('F_HTML')) {
        return new Response('<html><body>Sign in to your workspace</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      if (url.includes('F_GOOD')) {
        return new Response('%PDF-1.7 ok', {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const descriptors: ProviderAttachmentDescriptorV1[] = [
      {
        providerAttachmentId: 'F_SCOPE',
        filename: 'scope.pdf',
        declaredMediaType: 'application/pdf',
        reportedSizeBytes: 100,
        downloadRef: { provider: 'slack', fileId: 'F_SCOPE', fileAccess: 'check_file_info' },
      },
      {
        providerAttachmentId: 'F_SIGNIN',
        filename: 'signin.pdf',
        declaredMediaType: 'application/pdf',
        reportedSizeBytes: 100,
        downloadRef: {
          provider: 'slack',
          fileId: 'F_SIGNIN',
          urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_SIGNIN/signin.pdf',
        },
      },
      {
        providerAttachmentId: 'F_HTML',
        filename: 'html.pdf',
        declaredMediaType: 'application/pdf',
        reportedSizeBytes: 100,
        downloadRef: {
          provider: 'slack',
          fileId: 'F_HTML',
          urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_HTML/html.pdf',
        },
      },
      {
        providerAttachmentId: 'F_GOOD',
        filename: 'good.pdf',
        declaredMediaType: 'application/pdf',
        reportedSizeBytes: 11,
        downloadRef: {
          provider: 'slack',
          fileId: 'F_GOOD',
          urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_GOOD/good.pdf',
        },
      },
    ]

    await reader.handleSlackHandoff({
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: 'read these',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvScope',
      providerMessageTs: '1700001100.000100',
      slackEventKind: 'event_callback',
      attachments: descriptors,
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    // Only the 1 valid non-HTML PDF reached /ingest
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    const sentMsg = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(sentMsg.channelAttachmentIds).toEqual(['att-F_GOOD'])
    expect(sentMsg.attachmentIngestErrors?.map(e => e.code)).toEqual([
      'slack_files_read_scope_missing',
      'slack_files_read_scope_missing',
      'slack_files_read_scope_missing',
    ])
  })

  it('S12 · blocks_bearer_token_on_external_or_redirected_slack_files', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })

    let externalAuthHeadersSeen = 0
    let externalRequestCount = 0

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const parsedUrl = new URL(url)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (parsedUrl.origin === 'https://evil.example') {
        externalRequestCount += 1
        if (headers.authorization || headers.Authorization) {
          externalAuthHeadersSeen += 1
        }
        return new Response('evil', { status: 200 })
      }
      if (url.includes('F_REDIRECT')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/file' },
        })
      }
      if (url.includes('F_OK')) {
        expect(headers.authorization).toBe(`Bearer ${SLACK_TOKEN}`)
        return new Response('ok-bytes', { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const extRes = await adapter.downloadAttachment({
      providerAttachmentId: 'F_EXT',
      filename: 'gdoc.link',
      declaredMediaType: null,
      reportedSizeBytes: null,
      downloadRef: {
        provider: 'slack',
        fileId: 'F_EXT',
        urlPrivateDownload: 'https://evil.example/gdoc',
        isExternal: true,
      },
    })
    const redirRes = await adapter.downloadAttachment({
      providerAttachmentId: 'F_REDIRECT',
      filename: 'redir.pdf',
      declaredMediaType: 'application/pdf',
      reportedSizeBytes: 10,
      downloadRef: {
        provider: 'slack',
        fileId: 'F_REDIRECT',
        urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_REDIRECT/redir.pdf',
      },
    })
    const okRes = await adapter.downloadAttachment({
      providerAttachmentId: 'F_OK',
      filename: 'ok.txt',
      declaredMediaType: 'text/plain',
      reportedSizeBytes: 8,
      downloadRef: {
        provider: 'slack',
        fileId: 'F_OK',
        urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_OK/ok.txt',
      },
    })

    expect(extRes).toMatchObject({ ok: false, code: 'provider_remote_file_unsupported' })
    expect(redirRes).toMatchObject({ ok: false, code: 'provider_remote_file_unsupported' })
    expect(externalRequestCount).toBe(0)
    expect(externalAuthHeadersSeen).toBe(0)
    // Liveness witness: valid files.slack.com download succeeds with token
    expect(okRes).toEqual({
      ok: true,
      bytes: Buffer.from('ok-bytes'),
      filename: 'ok.txt',
      declaredMediaType: 'text/plain',
    })
  })

  it('S55 · handles_slack_replyInThreads_dm_and_channel_thread_continuity', async () => {
    const adapter = new SlackAdapter()

    const callOrder: string[] = []
    let resolveSlowDownload!: () => void
    const slowDownloadGate = new Promise<void>(resolve => {
      resolveSlowDownload = resolve
    })

    vi.spyOn(adapter, 'downloadAttachment').mockImplementation(async d => {
      await slowDownloadGate
      return {
        ok: true,
        bytes: Buffer.from(`bytes-${d.providerAttachmentId}`),
        filename: d.filename,
        declaredMediaType: d.declaredMediaType,
      }
    })

    const sentMsgs: Message[] = []
    const rpc = makeRpc({
      ingestChannelAttachment: vi.fn(async meta => {
        callOrder.push(`ingest:${meta.messageId}`)
        return {
          ok: true as const,
          attachmentId: `att-${meta.messageId}`,
          fileReference: { name: 'doc.pdf' },
          expiresAt: '2026-12-01T00:00:00.000Z',
        }
      }),
      sendMessage: vi.fn(async msg => {
        callOrder.push(`message:${msg.messageId}`)
        sentMsgs.push(msg)
        return { success: true, status: 'completed' as const, response: 'ok' }
      }),
    })

    const channels = [
      {
        name: 'slack-cc',
        namespace: 'channels',
        spec: {
          hostRef: 'test-host',
          slackSettings: { workspaceId: 'T123', replyInThreads: true },
          // initializeAdapters validates each group: it names its senders.
          slack: [
            { channelId: 'C123', workspaceId: 'T123', userIds: ['U1'] },
            { channelId: 'D999', workspaceId: 'T123', userIds: ['U1'] },
          ],
        },
      },
    ]
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
      channels,
    })
    // Bind slack-cc to the injected adapter, as the production adapter pass does.
    await reader.initializeAdapters(channelCredentials(channels))

    // (a) Slack DM (`D999`) with replyInThreads: true -> m1 (PDF, slow) + m2 (fast follow-up)
    await reader.handleSlackHandoff({
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: '',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D999',
      providerEventId: 'slack:T123:D999:EvM1',
      providerMessageTs: '1001',
      threadTs: null,
      responseThreadTs: '1001',
      slackEventKind: 'event_callback',
      attachments: [
        {
          providerAttachmentId: 'F1',
          filename: 'doc.pdf',
          declaredMediaType: 'application/pdf',
          reportedSizeBytes: 100,
          downloadRef: {
            provider: 'slack',
            fileId: 'F1',
            urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F1/doc.pdf',
          },
        },
      ],
      providerTarget: PROVIDER_TARGET,
    })
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'summarize it',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D999',
      providerEventId: 'slack:T123:D999:EvM2',
      providerMessageTs: '1002',
      threadTs: null,
      responseThreadTs: '1002',
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
    })

    resolveSlowDownload()
    await reader.flushConversationQueues()

    expect(callOrder).toEqual(['ingest:1001', 'message:1001', 'message:1002'])
    // Both DM messages MUST have sessionThreadId === undefined (:default), while replyToMessageId keeps responseThreadTs!
    expect(sentMsgs[0]!.threadId).toBeUndefined()
    expect(sentMsgs[0]!.replyToMessageId).toBe('1001')
    expect(sentMsgs[1]!.threadId).toBeUndefined()
    expect(sentMsgs[1]!.replyToMessageId).toBe('1002')

    // (b) Slack channel (`C123`) with replyInThreads: true -> top-level m1 (ts=2001) + thread reply m3 (thread_ts=2001)
    await reader.handleSlackHandoff({
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: 'upload',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvC1',
      providerMessageTs: '2001',
      threadTs: null,
      responseThreadTs: '2001',
      slackEventKind: 'event_callback',
      attachments: [
        {
          providerAttachmentId: 'F2',
          filename: 'c.pdf',
          declaredMediaType: 'application/pdf',
          reportedSizeBytes: 50,
          downloadRef: {
            provider: 'slack',
            fileId: 'F2',
            urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F2/c.pdf',
          },
        },
      ],
      providerTarget: PROVIDER_TARGET,
    })
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'follow up in thread',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvC3',
      providerMessageTs: '2003',
      threadTs: '2001',
      responseThreadTs: '2001',
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    expect(sentMsgs[2]!.threadId).toBe('2001')
    expect(sentMsgs[3]!.threadId).toBe('2001')
  })

  it('S56 · ingests_thread_message_files_when_replyInThreads_false', async () => {
    const adapter = new SlackAdapter()

    const reportBytes = Buffer.from('%PDF-1.7 thread report')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(reportBytes), { status: 200 }))
    )

    const sentMsgs: Message[] = []
    const rpc = makeRpc({
      sendMessage: vi.fn(async msg => {
        sentMsgs.push(msg)
        return { success: true, status: 'completed' as const, response: 'ok' }
      }),
    })

    const channels = [
      {
        name: 'slack-cc',
        namespace: 'channels',
        spec: {
          hostRef: 'test-host',
          slackSettings: { workspaceId: 'T123', replyInThreads: false },
          // initializeAdapters validates each group: it names its senders.
          slack: [{ channelId: 'C123', workspaceId: 'T123', userIds: ['U1'] }],
        },
      },
    ]
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
      channels,
    })
    // Bind slack-cc to the injected adapter, as the production adapter pass does.
    await reader.initializeAdapters(channelCredentials(channels))

    await reader.handleSlackHandoff({
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: 'analyze thread file',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvThreadMessage',
      providerMessageTs: '1700005002.000100',
      threadTs: 'T1',
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      attachments: [
        {
          providerAttachmentId: 'F_THREAD_PDF',
          filename: 'report.pdf',
          declaredMediaType: 'application/pdf',
          reportedSizeBytes: reportBytes.byteLength,
          downloadRef: {
            provider: 'slack',
            fileId: 'F_THREAD_PDF',
            urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_THREAD_PDF/report.pdf',
          },
        },
      ],
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(sentMsgs).toHaveLength(1)
    expect(sentMsgs[0]!.threadId).toBe('T1')
    // R1-M3 (b): with replyInThreads:false the reply goes to the inbound thread.
    expect(sentMsgs[0]!.replyToMessageId).toBe('T1')
    expect(sentMsgs[0]!.channelAttachmentIds).toEqual(['att-F_THREAD_PDF'])
  })

  it('S59 · allows consecutive block_actions approvals, each on its own prompt message', async () => {
    const adapter = new SlackAdapter()

    let resultFetchCount = 0
    const rpc = makeRpc({
      sendMessage: vi.fn(async () => ({
        success: true,
        status: 'pending' as const,
        taskId: 'task-multi',
      })),
      getTaskResult: vi.fn(async () => {
        resultFetchCount += 1
        return {
          success: true,
          status: 'waiting_approval' as const,
          approval: {
            taskId: 'task-multi',
            requestId: `req-${resultFetchCount}`,
            userId: 'U1',
            notification: `Approve tool #${resultFetchCount}`,
          },
        }
      }),
    })

    const reader = await slackCcReader(adapter, rpc)
    const client = slackState.instances[0]!

    type PromptBlocks = Array<{
      type: string
      elements?: Array<{ action_id: string; value: string }>
    }>
    const promptPosts = () =>
      client.chat.postMessage.mock.calls
        .map(call => call[0] as { blocks?: PromptBlocks })
        .filter(post => post.blocks?.some(block => block.type === 'actions'))
    const extractApproveValue = (promptIndex: number): string => {
      const actionsBlock = promptPosts()[promptIndex]?.blocks?.find(
        block => block.type === 'actions'
      )
      const approveBtn = actionsBlock?.elements?.find(
        el => el.action_id === 'tool_approval_approve'
      )
      if (!approveBtn?.value) {
        throw new Error(`Expected approve button value in prompt post #${promptIndex}`)
      }
      return approveBtn.value
    }

    // Register first pending approval via real onSuspended progress stream flow
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'run two tools',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvInit',
      providerMessageTs: '1700009000.000100',
      threadTs: null,
      responseThreadTs: '1700009000.000100',
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    const stream = slackStreamControl.calls[0]!
    await stream.onSuspended({
      taskId: 'task-multi',
      requestId: 'req-1',
      toolName: 'tool_one',
      displayName: 'Tool One',
      reason: 'approval_required',
    })
    const firstApproveAction = extractApproveValue(0)

    // Click #1 on the first prompt
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: firstApproveAction,
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:trigger-click-1',
      providerMessageTs: 'T_prompt_1',
      threadTs: null,
      responseThreadTs: '1700009000.000100',
      slackEventKind: 'block_actions',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    // Register second pending approval via real onSuspended on the same stream
    await stream.onSuspended({
      taskId: 'task-multi',
      requestId: 'req-2',
      toolName: 'tool_two',
      displayName: 'Tool Two',
      reason: 'approval_required',
    })
    const secondApproveAction = extractApproveValue(1)
    expect(secondApproveAction).not.toBe(firstApproveAction)

    // Click #2 on the second prompt
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: secondApproveAction,
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:trigger-click-2',
      providerMessageTs: 'T_prompt_2',
      threadTs: null,
      responseThreadTs: '1700009000.000100',
      slackEventKind: 'block_actions',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    expect(rpc.sendApproval).toHaveBeenCalledTimes(2)
    expect(vi.mocked(rpc.sendApproval).mock.calls[0]?.[1]).toBe('req-1')
    expect(vi.mocked(rpc.sendApproval).mock.calls[1]?.[1]).toBe('req-2')
    expect(client.conversations.history).toHaveBeenCalledTimes(0)
    // One post per prompt, and no message is edited into one.
    expect(promptPosts()).toHaveLength(2)
    expect(client.chat.update).not.toHaveBeenCalled()
  })

  it('T-BR22 · allows legitimate HTML files mentioning Slack while still rejecting Slack signin HTML', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })

    const legitHtml =
      '<html><body><h1>Slack Metrics Q4</h1><p>Active channels: 42</p></body></html>'
    const signinHtml =
      '<html><body><form action="https://acme.slack.com/signin">Sign in to your workspace</form></body></html>'
    const signinTokenHtml = '<html><body class="slack_signin">Please log in</body></html>'

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('F_LEGIT_HTML')) {
          return new Response(legitHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        }
        if (url.includes('F_SIGNIN_HTML')) {
          return new Response(signinHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        }
        if (url.includes('F_SIGNIN_TOKEN')) {
          return new Response(signinTokenHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        }
        throw new Error(`Unexpected URL: ${url}`)
      })
    )

    const legitRes = await adapter.downloadAttachment({
      providerAttachmentId: 'F_LEGIT_HTML',
      filename: 'metrics.html',
      declaredMediaType: 'text/html',
      reportedSizeBytes: Buffer.byteLength(legitHtml),
      downloadRef: {
        provider: 'slack',
        fileId: 'F_LEGIT_HTML',
        urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_LEGIT_HTML/metrics.html',
      },
    })
    expect(legitRes).toEqual({
      ok: true,
      bytes: Buffer.from(legitHtml),
      filename: 'metrics.html',
      declaredMediaType: 'text/html',
    })

    const signinRes = await adapter.downloadAttachment({
      providerAttachmentId: 'F_SIGNIN_HTML',
      filename: 'page.html',
      declaredMediaType: 'text/html',
      reportedSizeBytes: Buffer.byteLength(signinHtml),
      downloadRef: {
        provider: 'slack',
        fileId: 'F_SIGNIN_HTML',
        urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_SIGNIN_HTML/page.html',
      },
    })
    expect(signinRes).toMatchObject({ ok: false, code: 'slack_files_read_scope_missing' })

    const signinTokenRes = await adapter.downloadAttachment({
      providerAttachmentId: 'F_SIGNIN_TOKEN',
      filename: 'login.html',
      declaredMediaType: 'text/html',
      reportedSizeBytes: Buffer.byteLength(signinTokenHtml),
      downloadRef: {
        provider: 'slack',
        fileId: 'F_SIGNIN_TOKEN',
        urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_SIGNIN_TOKEN/login.html',
      },
    })
    expect(signinTokenRes).toMatchObject({ ok: false, code: 'slack_files_read_scope_missing' })
  })
})

/** The canonical handoff bodies shared with workflow-approval-request-reader. */
const CONTRACT_VECTORS_PATH = path.join(
  __dirname,
  '../../../tests/contracts/slack-message-handoff-vectors.json'
)

function contractVectors(): {
  plainMessage: SlackMessageHandoff
  messageWithFilesStrippedMention: SlackMessageHandoff
} {
  // require caches the parsed JSON: clone it so each caller gets its own copy, as a
  // fresh parse did.
  return structuredClone(createRequire(__filename)(CONTRACT_VECTORS_PATH))
}

/** `PROVIDER_EVENT_DEDUPE_TTL_MS` in `main.ts`. */
const PROVIDER_EVENT_DEDUPE_TTL_MS = 10 * 60 * 1000

async function connectedSlackReader() {
  const adapter = new SlackAdapter()
  const rpc = makeRpc()
  const reader = await slackCcReader(adapter, rpc)
  const sent = () =>
    (vi.mocked(rpc.sendMessage).mock.calls as unknown as Array<[Message]>).map(call => call[0])
  return { adapter, rpc, reader, sent }
}

/**
 * Stubs `fetch` so each descriptor's `urlPrivateDownload` serves exactly the
 * size the descriptor reports. Returns the stub.
 */
function serveSlackFiles(descriptors: ProviderAttachmentDescriptorV1[]) {
  const bodies = new Map(
    descriptors.map(descriptor => {
      if (descriptor.downloadRef.provider !== 'slack') {
        throw new Error(`Unexpected provider ${descriptor.downloadRef.provider}`)
      }
      return [
        String(descriptor.downloadRef.urlPrivateDownload),
        Buffer.alloc(descriptor.reportedSizeBytes ?? 0, 0x61),
      ] as const
    })
  )
  const fetchMock = vi.fn(async (input: string | URL) => {
    const body = bodies.get(String(input))
    if (!body) throw new Error(`Unexpected URL: ${String(input)}`)
    return new Response(new Uint8Array(body), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, urls: [...bodies.keys()] }
}

describe('Slack message handoff intake', () => {
  it('a message handoff with files and a stripped mention ingests its files', async () => {
    const { messageWithFilesStrippedMention: handoff } = contractVectors()
    expect(handoff.attachments ?? []).toHaveLength(2)
    serveSlackFiles(handoff.attachments ?? [])
    const { adapter, rpc, reader, sent } = await connectedSlackReader()
    const download = vi.spyOn(adapter, 'downloadAttachment')

    expect(await reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
    await reader.flushConversationQueues()

    expect(download.mock.calls.map(call => call[0].providerAttachmentId)).toEqual([
      'F0FIXTURE01',
      'F0FIXTURE02',
    ])
    expect(
      vi.mocked(rpc.ingestChannelAttachment).mock.calls.map(call => call[0].providerAttachmentId)
    ).toEqual(['F0FIXTURE01', 'F0FIXTURE02'])
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(sent()[0]!.channelAttachmentIds).toEqual(['att-F0FIXTURE01', 'att-F0FIXTURE02'])
    expect(sent()[0]!.messageId).toBe(handoff.providerMessageTs)
  })

  it('handling a file mention reads the channel once, on the context-read client only', async () => {
    const { messageWithFilesStrippedMention: handoff } = contractVectors()
    const { fetchMock, urls } = serveSlackFiles(handoff.attachments ?? [])
    expect(urls).toHaveLength(2)
    const { rpc, reader } = await connectedSlackReader()

    expect(await reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
    await reader.flushConversationQueues()

    // Witness: both files were downloaded and the message was forwarded.
    expect(fetchMock.mock.calls.map(call => String(call[0]))).toEqual(urls)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    // The adapter has its shared Slack client, the files.info client (R2-L1),
    // the thread status client, the context-read client (PR11 X2) and the client
    // that asks for names. The
    // top-level mention reads its channel on the context-read client; the
    // shared one never reads the conversation.
    expect(slackState.instances).toHaveLength(5)
    const [shared, , , contextRead] = slackState.instances
    expect(contextRead!.conversations.history).toHaveBeenCalledTimes(1)
    expect(contextRead!.conversations.replies).not.toHaveBeenCalled()
    expect(shared!.conversations.history).not.toHaveBeenCalled()
    expect(shared!.conversations.replies).not.toHaveBeenCalled()
  })

  it('an untagged handoff from a WARR without the field runs as a message', async () => {
    const { plainMessage } = contractVectors()
    const { rpc, reader, sent } = await connectedSlackReader()
    // The body a workflow-approval-request-reader that predates the event kind
    // sends: no `slackEventKind`, no `slackEventType`.
    const olderReaderBody: SlackMessageHandoff = {
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'hello from an older reader',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvOlderReader',
      providerMessageTs: '1710009100.000001',
      responseThreadTs: null,
      providerTarget: plainMessage.providerTarget,
    }
    expect(plainMessage).not.toHaveProperty('slackEventType')

    expect(await reader.handleSlackHandoff(olderReaderBody)).toEqual({ ok: true })
    expect(await reader.handleSlackHandoff(plainMessage)).toEqual({ ok: true })
    await reader.flushConversationQueues()

    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(sent().map(message => [message.messageId, message.content])).toEqual([
      ['1710009100.000001', 'hello from an older reader'],
      [plainMessage.providerMessageTs, 'hello'],
    ])
  })

  it('an empty message after mention strip records its key', async () => {
    const rpc = makeRpc()
    // The CommunicationChannel the message names, bound to a stub Telegram
    // adapter, as the production adapter pass binds it.
    const telegramCc = adapterTestChannel('telegram', 'telegram-cc')
    const telegramAdapter: ChannelAdapter = {
      channelType: 'telegram',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
    }
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('telegram', telegramCc), telegramAdapter]]),
      channels: [telegramCc],
    })
    await reader.initializeAdapters(channelCredentials([telegramCc]))
    const warn = vi.spyOn(console, 'warn')
    const mentionOnly: Message = {
      channelType: 'telegram',
      channelId: '424242',
      sender: '123456',
      content: '@evenfire_test_bot',
      timestamp: new Date('2026-05-28T10:00:00.000Z'),
      messageId: '9101',
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: '424242',
        providerEventId: 'telegram:424242:9101',
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'telegram-cc',
          providerBotUsername: 'evenfire_test_bot',
        },
      },
    }

    await reader.handleMessages([mentionOnly])
    await reader.handleMessages([{ ...mentionOnly }])

    // Witness: the first delivery passed authorization, the second was a duplicate.
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      '[Main] Duplicate provider message ignored: provider:channels/telegram-cc:telegram:424242:9101'
    )
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })

  it('a handoff gets the same answer with and without a slackEventType key', async () => {
    const { plainMessage } = contractVectors()
    const { rpc, reader, sent } = await connectedSlackReader()
    const handoffFixtureToken = 'handoff-fixture-token'
    const server = createChannelReaderHandoffServer(reader, handoffFixtureToken)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const { address, port } = server.address() as AddressInfo
    const handoffUrl = new URL('/internal/slack/handoff', `http://${address}:${port}`)
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(handoffUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${handoffFixtureToken}`,
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: (await res.json()) as unknown }
    }
    // Untyped bodies: the handoff type no longer declares the key.
    const vector = plainMessage as unknown as Record<string, unknown>
    const untagged = (content: string, eventSuffix: string, ts: string) => ({
      ...vector,
      content,
      providerEventId: `slack:T123:C123:${eventSuffix}`,
      providerMessageTs: ts,
    })
    const tagged = (content: string, eventSuffix: string, ts: string) => ({
      ...untagged(content, eventSuffix, ts),
      slackEventType: 'app_mention',
    })

    try {
      expect(await post(untagged('x', 'EvTextUntagged', '1710009200.000001'))).toEqual({
        status: 200,
        body: { ok: true },
      })
      expect(await post(tagged('x', 'EvTextTagged', '1710009200.000002'))).toEqual({
        status: 200,
        body: { ok: true },
      })
      await reader.flushConversationQueues()
      // Witness: each text handoff was forwarded once.
      expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
      expect(sent().map(message => message.messageId)).toEqual([
        '1710009200.000001',
        '1710009200.000002',
      ])

      const refused = { status: 400, body: { ok: false, error: 'invalid_slack_message_handoff' } }
      expect(await post(untagged('', 'EvEmptyUntagged', '1710009200.000003'))).toEqual(refused)
      expect(await post(tagged('', 'EvEmptyTagged', '1710009200.000004'))).toEqual(refused)
      await reader.flushConversationQueues()
      expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('a second handoff of one post is dropped while the record is live and runs after it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
      const { plainMessage } = contractVectors()
      const { rpc, reader, sent } = await connectedSlackReader()
      const warn = vi.spyOn(console, 'warn')
      const ts = plainMessage.providerMessageTs
      // Redeliveries of the same post carry its event id.
      const second: SlackMessageHandoff = { ...plainMessage, content: 'hello again' }
      const third: SlackMessageHandoff = { ...plainMessage, content: 'hello later' }

      expect(await reader.handleSlackHandoff(plainMessage)).toEqual({ ok: true })
      await reader.flushConversationQueues()
      expect(await reader.handleSlackHandoff(second)).toEqual({ ok: true })
      await reader.flushConversationQueues()
      expect(warn).toHaveBeenCalledWith(
        `[Main] Duplicate provider message ignored: accepted:channels/slack-cc:${plainMessage.providerEventId}`
      )
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

      // Past the record's lifetime, the poll cycle's cleanup removes it.
      vi.setSystemTime(new Date(Date.now() + PROVIDER_EVENT_DEDUPE_TTL_MS + 1))
      await reader.pollCycle()
      expect(await reader.handleSlackHandoff(third)).toEqual({ ok: true })
      await reader.flushConversationQueues()

      // Witnesses: the first and the third handoff were forwarded, each with the post's `ts`.
      expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
      expect(sent().map(message => [message.messageId, message.content])).toEqual([
        [ts, 'hello'],
        [ts, 'hello later'],
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('S206 · R211 (a) · a file message hand-off on the merged reader', () => {
  it('a file message hand-off is queued and its files are read after authorize', async () => {
    let releaseAuthorize!: () => void
    const authorizeHeld = new Promise<{ authorized: true }>(resolve => {
      releaseAuthorize = () => resolve({ authorized: true })
    })
    // The hand-off body is the reader's canonical file message vector, kept to
    // its first descriptor: one file, one download.
    const { messageWithFilesStrippedMention: vector } = contractVectors()
    expect(vector.kind).toBe('slack.attachment-message.v1')
    const [descriptor] = vector.attachments ?? []
    if (!descriptor) throw new Error('the file message vector has no descriptor')
    const handoff: SlackMessageHandoff = { ...vector, attachments: [descriptor] }

    const adapter = new SlackAdapter()
    // The provider download is faked at the adapter boundary.
    const download = vi
      .spyOn(adapter, 'downloadAttachment')
      .mockImplementation(async requested => ({
        ok: true as const,
        bytes: Buffer.alloc(requested.reportedSizeBytes ?? 0, 0x61),
        filename: requested.filename,
        declaredMediaType: requested.declaredMediaType,
      }))
    const rpc = makeRpc({ authorizeProviderMessage: vi.fn(() => authorizeHeld) })
    const reader = await slackCcReader(adapter, rpc)

    // The file kind is accepted at enqueue (not 400 unsupported_handoff_kind),
    // while its job has not passed authorize.
    expect(await reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
    // Liveness: the queued job started and is held in authorize.
    await vi.waitFor(() => expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1))
    expect(download).toHaveBeenCalledTimes(0)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(0)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(0)

    releaseAuthorize()
    await reader.flushConversationQueues()

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)
    expect(download.mock.calls[0]?.[0].providerAttachmentId).toBe(descriptor.providerAttachmentId)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(sentMsg.messageId).toBe(vector.providerMessageTs)
    expect(sentMsg.channelAttachmentIds).toEqual([`att-${descriptor.providerAttachmentId}`])
  })
})

describe('R1-L7 · an invalid handoff descriptor becomes a per-file error', () => {
  const validDescriptor = (bytes: number): ProviderAttachmentDescriptorV1 => ({
    providerAttachmentId: 'F_L7_VALID',
    filename: 'valid.pdf',
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: bytes,
    downloadRef: {
      provider: 'slack',
      fileId: 'F_L7_VALID',
      urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_L7_VALID/valid.pdf',
    },
  })

  function handoffWith(invalidEntry: unknown, bytes: number): SlackMessageHandoff {
    return {
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: 'read these',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvL7',
      providerMessageTs: '1700040001.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      // The handoff body is JSON from WARR, so an entry can break the declared type.
      attachments: [validDescriptor(bytes), invalidEntry as ProviderAttachmentDescriptorV1],
      providerTarget: PROVIDER_TARGET,
    }
  }

  async function runHandoff(invalidEntry: unknown) {
    const adapter = new SlackAdapter()
    const rpc = makeRpc()
    const reader = await slackCcReader(adapter, rpc)
    const pdfBytes = Buffer.from('%PDF-1.7 valid sibling')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )
    expect(await reader.handleSlackHandoff(handoffWith(invalidEntry, pdfBytes.byteLength))).toEqual(
      { ok: true }
    )
    await reader.flushConversationQueues()
    return rpc
  }

  it('T-L7-a · a descriptor without downloadRef is reported and the valid file and text still go through', async () => {
    const rpc = await runHandoff({
      providerAttachmentId: 'F_L7_BROKEN',
      filename: 'broken.pdf',
      declaredMediaType: 'application/pdf',
      reportedSizeBytes: 10,
    })

    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(vi.mocked(rpc.ingestChannelAttachment).mock.calls[0]?.[0].providerAttachmentId).toBe(
      'F_L7_VALID'
    )
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(sentMsg.content).toBe('read these')
    expect(sentMsg.channelAttachmentIds).toEqual(['att-F_L7_VALID'])
    expect(sentMsg.attachmentIngestErrors).toEqual([
      {
        filename: 'broken.pdf',
        code: 'invalid_attachment_descriptor',
        message: 'The attachment could not be read from the provider event.',
      },
    ])
  })

  it('T-L7-b · a descriptor whose downloadRef names another provider is rejected at the boundary', async () => {
    const rpc = await runHandoff({
      providerAttachmentId: 'F_L7_TEAMS',
      filename: 'other.pdf',
      declaredMediaType: 'application/pdf',
      reportedSizeBytes: 10,
      downloadRef: {
        provider: 'teams',
        mode: 'inline_content',
        contentUrl: 'https://example.com/other.pdf',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
      },
    })

    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(sentMsg.channelAttachmentIds).toEqual(['att-F_L7_VALID'])
    expect(sentMsg.attachmentIngestErrors).toEqual([
      {
        filename: 'other.pdf',
        code: 'invalid_attachment_descriptor',
        message: 'The attachment could not be read from the provider event.',
      },
    ])
  })
})

describe('R1-L4 · the missing files:read text addresses the end user', () => {
  const SCOPE_MISSING_MESSAGE =
    'Slack app is missing the files:read scope. Ask your Slack workspace admin to add the files:read scope to this Slack app.'

  const scopeDescriptor = (fileId: string): ProviderAttachmentDescriptorV1 => ({
    providerAttachmentId: fileId,
    filename: 'scope.pdf',
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 100,
    downloadRef: { provider: 'slack', fileId, fileAccess: 'check_file_info' },
  })

  it('T-L4-a · both files.info paths give the user-facing text and never ask for a reinstall', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    // The second client is the bounded files.info client (R2-L1).
    const client = slackState.instances[1]!
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    // Path 1: files.info answers with error 'missing_scope'.
    client.files.info.mockResolvedValueOnce({ ok: false, error: 'missing_scope' })
    // Path 2: files.info throws the SDK's missing_scope platform error.
    client.files.info.mockRejectedValueOnce(
      Object.assign(new Error('An API error occurred: missing_scope'), {
        data: { error: 'missing_scope' },
      })
    )

    const answered = await adapter.downloadAttachment(scopeDescriptor('F_L4_ANSWERED'))
    const thrown = await adapter.downloadAttachment(scopeDescriptor('F_L4_THROWN'))

    // Liveness: both lookups ran, and each result is the exact missing-scope error.
    expect(client.files.info).toHaveBeenCalledTimes(2)
    for (const result of [answered, thrown]) {
      expect(result).toEqual({
        ok: false,
        code: 'slack_files_read_scope_missing',
        message: SCOPE_MISSING_MESSAGE,
        retryable: false,
      })
      expect(result.ok === false ? result.message : '').not.toContain('Reinstall')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('D17 · the Slack handoff field slackEventKind', () => {
  function plainTextHandoff(
    providerEventId: string,
    slackEventKind?: 'event_callback' | 'block_actions'
  ): SlackMessageHandoff {
    return {
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'plain text, not a tool approval action',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId,
      providerMessageTs: '1700007001.000100',
      threadTs: null,
      responseThreadTs: null,
      ...(slackEventKind ? { slackEventKind } : {}),
      providerTarget: PROVIDER_TARGET,
    }
  }

  it('D17-T3 · Message.slackEventKind comes from the handoff key, and from the fallback without it', async () => {
    const reader = await slackCcReader(new SlackAdapter(), makeRpc())
    const enqueue = vi
      .spyOn(
        reader as unknown as { enqueueConversationMessage(msg: Message): { ok: true } },
        'enqueueConversationMessage'
      )
      .mockReturnValue({ ok: true })

    expect(
      await reader.handleSlackHandoff(
        plainTextHandoff('slack:T123:C123:d17-keyed', 'block_actions')
      )
    ).toEqual({ ok: true })
    expect(
      await reader.handleSlackHandoff(plainTextHandoff('slack:T123:C123:d17-unkeyed'))
    ).toEqual({ ok: true })

    expect(enqueue).toHaveBeenCalledTimes(2)
    const [keyed, unkeyed] = enqueue.mock.calls.map(call => call[0])
    expect(keyed?.providerIdentity?.providerEventId).toBe('slack:T123:C123:d17-keyed')
    expect(keyed?.slackEventKind).toBe('block_actions')
    expect(unkeyed?.providerIdentity?.providerEventId).toBe('slack:T123:C123:d17-unkeyed')
    expect(unkeyed?.slackEventKind).toBe('event_callback')
  })
})

describe('R2-L1 · Slack files.info runs on a bounded client', () => {
  it('L1-T1 · connect builds a second client with the bounded options, and files.info runs only on it', async () => {
    const { WebClient } = await import('@slack/web-api')
    vi.mocked(WebClient).mockClear()
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })

    expect(vi.mocked(WebClient).mock.calls).toEqual([
      [SLACK_TOKEN, { attachOriginalToWebAPIRequestError: false }],
      [
        SLACK_TOKEN,
        {
          attachOriginalToWebAPIRequestError: false,
          timeout: 15000,
          retryConfig: { retries: 0 },
          rejectRateLimitedCalls: true,
        },
      ],
      // The third client sends the thread status.
      [
        SLACK_TOKEN,
        {
          attachOriginalToWebAPIRequestError: false,
          timeout: 5000,
          retryConfig: { retries: 0 },
          rejectRateLimitedCalls: true,
        },
      ],
      // The fourth client reads a mention's thread or channel (PR11 X2), with
      // the files.info options.
      [
        SLACK_TOKEN,
        {
          attachOriginalToWebAPIRequestError: false,
          timeout: 15000,
          retryConfig: { retries: 0 },
          rejectRateLimitedCalls: true,
        },
      ],
      // The fifth client asks for the names of people and channels.
      [
        SLACK_TOKEN,
        {
          attachOriginalToWebAPIRequestError: false,
          timeout: 3000,
          retryConfig: { retries: 0 },
          rejectRateLimitedCalls: true,
        },
      ],
    ])
    expect(slackState.instances).toHaveLength(5)
    const [shared, fileInfo] = slackState.instances as [
      (typeof slackState.instances)[number],
      (typeof slackState.instances)[number],
    ]
    fileInfo.files.info.mockResolvedValueOnce({ ok: false, error: 'file_not_found' })

    const result = await adapter.downloadAttachment({
      providerAttachmentId: 'F_L1',
      filename: null,
      declaredMediaType: null,
      reportedSizeBytes: null,
      downloadRef: { provider: 'slack', fileId: 'F_L1', fileAccess: 'check_file_info' },
    })

    expect(fileInfo.files.info).toHaveBeenCalledTimes(1)
    expect(fileInfo.files.info).toHaveBeenCalledWith({ file: 'F_L1' })
    expect(result).toMatchObject({ ok: false, code: 'provider_file_unavailable', retryable: false })
    // Witness: the first instance is the live shared client (connect ran auth.test on it),
    // and the download never used it.
    expect(shared.auth.test).toHaveBeenCalledTimes(1)
    expect(shared.files.info).not.toHaveBeenCalled()
  })
})

describe('RD7 · a failed Slack files.info lookup logs its reason', () => {
  const RD7_FILE_URL = 'https://files.slack.com/files-pri/T123-F_RD7/rd7-report.pdf'

  const rd7Descriptor = (fileId: string): ProviderAttachmentDescriptorV1 => ({
    providerAttachmentId: fileId,
    filename: 'rd7-report.pdf',
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 100,
    downloadRef: {
      provider: 'slack',
      fileId,
      fileAccess: 'check_file_info',
      urlPrivateDownload: RD7_FILE_URL,
    },
  })

  it('RD7-T1 · a non-scope failure keeps its result and warns once with only the error codes', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    // The second client is the bounded files.info client (R2-L1).
    const client = slackState.instances[1]!
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    // The raw error carries fixture values that the checks below must not find in the
    // log, so logging the error object or its message would fail them.
    client.files.info.mockRejectedValueOnce(
      Object.assign(
        new Error(`An API error occurred: file_not_found (${SLACK_TOKEN} ${RD7_FILE_URL})`),
        {
          code: 'slack_webapi_platform_error',
          data: {
            ok: false,
            error: 'file_not_found',
            token: SLACK_TOKEN,
            url: RD7_FILE_URL,
            file: 'F_RD7_GONE',
            name: 'rd7-report.pdf',
          },
        }
      )
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await adapter.downloadAttachment(rd7Descriptor('F_RD7_GONE'))

    expect(client.files.info).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      ok: false,
      code: 'provider_file_unavailable',
      message: 'Slack files.info lookup failed for this attachment.',
      retryable: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    const args = warn.mock.calls[0]!
    for (const arg of args) expect(typeof arg).toBe('string')
    const logged = args.join(' ')
    expect(logged).toContain('[Slack]')
    expect(logged).toContain('file_not_found')
    expect(logged).toContain('slack_webapi_platform_error')
    for (const secret of [SLACK_TOKEN, RD7_FILE_URL, 'F_RD7_GONE', 'rd7-report.pdf']) {
      expect(logged).not.toContain(secret)
    }
  })

  it('RD7-T2 · a missing-scope failure returns the scope result and logs no lookup warning', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    // The second client is the bounded files.info client (R2-L1).
    const client = slackState.instances[1]!
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    client.files.info.mockRejectedValueOnce(
      Object.assign(new Error('An API error occurred: missing_scope'), {
        code: 'slack_webapi_platform_error',
        data: { ok: false, error: 'missing_scope' },
      })
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await adapter.downloadAttachment(rd7Descriptor('F_RD7_SCOPE'))

    // Liveness: the lookup ran and the catch returned the missing-scope result.
    expect(client.files.info).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      ok: false,
      code: 'slack_files_read_scope_missing',
      message:
        'Slack app is missing the files:read scope. Ask your Slack workspace admin to add the files:read scope to this Slack app.',
      retryable: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('CR-02 · a failed Slack file download logs its reason', () => {
  const CR02_FILE_URL = 'https://files.slack.com/files-pri/T123-F_CR02/cr02-report.pdf'

  // A direct private URL with no files.info step, so the download hop is the first call.
  const cr02Descriptor: ProviderAttachmentDescriptorV1 = {
    providerAttachmentId: 'F_CR02',
    filename: 'cr02-report.pdf',
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 100,
    downloadRef: {
      provider: 'slack',
      fileId: 'F_CR02',
      fileAccess: 'visible',
      urlPrivateDownload: CR02_FILE_URL,
    },
  }

  function listenLocal(server: net.Server): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        const { address, port } = server.address() as AddressInfo
        resolve(`http://${address}:${port}/f`)
      })
    })
  }

  function closeLocal(server: net.Server): Promise<void> {
    return new Promise<void>(resolve => server.close(() => resolve()))
  }

  // Real undici rejections, taken before fetch is stubbed.
  async function refusedRejection(realFetch: typeof fetch): Promise<unknown> {
    const server = net.createServer()
    const url = await listenLocal(server)
    await closeLocal(server)
    return realFetch(url).catch((e: unknown) => e)
  }

  async function timeoutRejection(realFetch: typeof fetch): Promise<unknown> {
    const sockets: net.Socket[] = []
    const server = net.createServer(socket => {
      sockets.push(socket)
    })
    const url = await listenLocal(server)
    try {
      return await realFetch(url, { signal: AbortSignal.timeout(50) }).catch((e: unknown) => e)
    } finally {
      for (const socket of sockets) socket.destroy()
      await closeLocal(server)
    }
  }

  async function downloadWithRejectedFetch(rejection: unknown) {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const fetchMock = vi.fn().mockRejectedValueOnce(rejection)
    vi.stubGlobal('fetch', fetchMock)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await adapter.downloadAttachment(cr02Descriptor)

    expect(result).toEqual({
      ok: false,
      code: 'provider_download_failed',
      message: 'Network error while downloading Slack file.',
      retryable: true,
    })
    // Liveness: the download hop ran once against the Slack URL with its header.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      CR02_FILE_URL,
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: expect.any(String) }),
      })
    )
    expect(warn).toHaveBeenCalledTimes(1)
    const args = warn.mock.calls[0]!
    for (const arg of args) expect(typeof arg).toBe('string')
    const logged = args.join(' ')
    for (const value of [SLACK_TOKEN, 'Bearer', CR02_FILE_URL, 'F_CR02', 'cr02-report.pdf']) {
      expect(logged).not.toContain(value)
    }
    return logged
  }

  it('CR02-T1 · a refused connection keeps its result and warns once with the error name and code', async () => {
    const rejection = await refusedRejection(globalThis.fetch)
    expect(rejection).toBeInstanceOf(TypeError)

    const logged = await downloadWithRejectedFetch(rejection)

    expect(logged).toContain('[Slack]')
    expect(logged).toContain('TypeError')
    expect(logged).toContain('ECONNREFUSED')
  })

  it('CR02-T2 · a timed-out download keeps its result and warns once with the error name', async () => {
    const rejection = await timeoutRejection(globalThis.fetch)
    expect((rejection as Error).name).toBe('TimeoutError')

    const logged = await downloadWithRejectedFetch(rejection)

    expect(logged).toContain('[Slack]')
    expect(logged).toContain('TimeoutError')
  })
})
