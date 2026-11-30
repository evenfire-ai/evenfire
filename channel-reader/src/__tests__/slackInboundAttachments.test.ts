import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../channels/slack'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import type { Message, ProviderAttachmentDescriptorV1 } from '../types'

const slackState = vi.hoisted(() => ({
  instances: [] as Array<{
    options: Record<string, unknown> | undefined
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

vi.mock('@slack/web-api', async importOriginal => ({
  // The adapter maps the SDK's real rate-limit error code (R1-M1).
  ErrorCode: (await importOriginal<typeof import('@slack/web-api')>()).ErrorCode,
  WebClient: vi.fn().mockImplementation(function (
    _token?: string,
    options?: Record<string, unknown>
  ) {
    const instance = {
      options,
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
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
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

/**
 * The adapter builds two clients in `connect()`: the reply client (default
 * options) and the fail-fast hydration client (R1-M1). Hydration stubs and
 * assertions go to the hydration client.
 */
function hydrationClientInstance() {
  const matches = slackState.instances.filter(
    instance => instance.options?.rejectRateLimitedCalls === true
  )
  if (matches.length !== 1) {
    throw new Error(
      `expected exactly one fail-fast Slack hydration client, found ${matches.length}`
    )
  }
  return matches[0]!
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
  it('S9 · dedupes_app_mention_and_file_share_across_replicas_and_hydrates_files', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = hydrationClientInstance()

    const pdfBytes = Buffer.from('%PDF-1.7 quarterly report')
    client.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          ts: '1700001001.000100',
          user: 'U123',
          text: '<@U_BOT> analyze this',
          files: [
            {
              id: 'F_REPORT',
              name: 'report.pdf',
              mimetype: 'application/pdf',
              size: pdfBytes.byteLength,
              url_private_download:
                'https://files.slack.com/files-pri/T123-F_REPORT/download/report.pdf',
            },
          ],
        },
      ],
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )

    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    // Replica 1 delivers `app_mention` (0 attachments, event_id Ev1) first
    const appMentionHandoff: SlackMessageHandoff = {
      kind: 'slack.message',
      content: 'analyze this',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:Ev1',
      providerMessageTs: '1700001001.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'app_mention',
      providerTarget: PROVIDER_TARGET,
    }
    // Replica 2 delivers `message(file_share)` (with attachments, distinct event_id Ev2)
    const fileShareHandoff: SlackMessageHandoff = {
      kind: 'slack.attachment-message.v1',
      content: 'analyze this',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:Ev2',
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

    expect(await reader.handleSlackHandoff(appMentionHandoff)).toEqual({ ok: true })
    expect(await reader.handleSlackHandoff(fileShareHandoff)).toEqual({ ok: true })
    await reader.flushConversationQueues()

    expect(client.conversations.history).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(sentMsg.channelAttachmentIds).toEqual(['att-F_REPORT'])
  })

  it('S10 · resolves_slack_connect_check_file_info', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = slackState.instances[0]!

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
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = slackState.instances[0]!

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

    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    await reader.handleSlackHandoff({
      kind: 'slack.attachment-message.v1',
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
    const adapter = new SlackAdapter(null)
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
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })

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

    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
      channels: [
        {
          name: 'slack-cc',
          namespace: 'channels',
          spec: {
            hostRef: 'test-host',
            slackSettings: { workspaceId: 'T123', replyInThreads: true },
            slack: [{ channelId: 'C123' }, { channelId: 'D999' }],
          },
        },
      ],
    })

    // (a) Slack DM (`D999`) with replyInThreads: true -> m1 (PDF, slow) + m2 (fast follow-up)
    await reader.handleSlackHandoff({
      kind: 'slack.attachment-message.v1',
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
      content: 'summarize it',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D999',
      providerEventId: 'slack:T123:D999:EvM2',
      providerMessageTs: '1002',
      threadTs: null,
      responseThreadTs: '1002',
      slackEventKind: 'event_callback',
      rawData: { eventType: 'message' },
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
      content: 'follow up in thread',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvC3',
      providerMessageTs: '2003',
      threadTs: '2001',
      responseThreadTs: '2001',
      slackEventKind: 'event_callback',
      rawData: { eventType: 'message' },
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    expect(sentMsgs[2]!.threadId).toBe('2001')
    expect(sentMsgs[3]!.threadId).toBe('2001')
  })

  it('S56 · hydrates_thread_files_via_conversations_replies_when_replyInThreads_false', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = hydrationClientInstance()

    const reportBytes = Buffer.from('%PDF-1.7 thread report')
    // Slack conversations.replies always returns thread parent at [0] and the target reply at [1]
    client.conversations.replies.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          ts: 'T1',
          user: 'U0',
          text: 'thread root',
          files: [{ id: 'F_PARENT', name: 'parent.txt' }],
        },
        {
          ts: '1700005002.000100',
          thread_ts: 'T1',
          user: 'U1',
          text: '<@U_BOT> analyze thread file',
          files: [
            {
              id: 'F_THREAD_PDF',
              name: 'report.pdf',
              mimetype: 'application/pdf',
              size: reportBytes.byteLength,
              url_private_download:
                'https://files.slack.com/files-pri/T123-F_THREAD_PDF/report.pdf',
            },
          ],
        },
      ],
    })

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

    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
      channels: [
        {
          name: 'slack-cc',
          namespace: 'channels',
          spec: {
            hostRef: 'test-host',
            slackSettings: { workspaceId: 'T123', replyInThreads: false },
            slack: [{ channelId: 'C123' }],
          },
        },
      ],
    })

    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'analyze thread file',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvThreadMention',
      providerMessageTs: '1700005002.000100',
      threadTs: 'T1',
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'app_mention',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    expect(client.conversations.replies).toHaveBeenCalledWith({
      channel: 'C123',
      ts: 'T1',
      latest: '1700005002.000100',
      oldest: '1700005002.000100',
      inclusive: true,
      limit: 10,
    })
    expect(client.conversations.history).not.toHaveBeenCalled()
    expect(sentMsgs).toHaveLength(1)
    expect(sentMsgs[0]!.threadId).toBe('T1')
    expect(sentMsgs[0]!.replyToMessageId).toBeNull()
    expect(sentMsgs[0]!.channelAttachmentIds).toEqual(['att-F_THREAD_PDF'])
  })

  it('S59 · allows_consecutive_block_actions_approvals_on_reused_status_bubble', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = slackState.instances[0]!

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

    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    const extractApproveValue = (callIndex: number): string => {
      const updateArg = client.chat.update.mock.calls[callIndex]?.[0] as
        | {
            blocks?: Array<{ type: string; elements?: Array<{ action_id: string; value: string }> }>
          }
        | undefined
      const actionsBlock = updateArg?.blocks?.find(block => block.type === 'actions')
      const approveBtn = actionsBlock?.elements?.find(
        el => el.action_id === 'tool_approval_approve'
      )
      if (!approveBtn?.value) {
        throw new Error(`Expected approve button value in chat.update call #${callIndex}`)
      }
      return approveBtn.value
    }

    // Register first pending approval via real onSuspended progress stream flow
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'run two tools',
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvInit',
      providerMessageTs: '1700009000.000100',
      threadTs: null,
      responseThreadTs: '1700009000.000100',
      slackEventKind: 'event_callback',
      slackEventType: 'message',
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

    // Click #1 on status bubble T_bubble
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: firstApproveAction,
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:trigger-click-1',
      providerMessageTs: 'T_bubble',
      threadTs: null,
      responseThreadTs: '1700009000.000100',
      slackEventKind: 'block_actions',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()

    // Register second pending approval via real onSuspended on the same stream & status bubble
    const updatesBeforeSecond = client.chat.update.mock.calls.length
    await stream.onSuspended({
      taskId: 'task-multi',
      requestId: 'req-2',
      toolName: 'tool_two',
      displayName: 'Tool Two',
      reason: 'approval_required',
    })
    const secondApproveAction = extractApproveValue(updatesBeforeSecond)
    expect(secondApproveAction).not.toBe(firstApproveAction)

    // Click #2 on the EXACT SAME status bubble `providerMessageTs: 'T_bubble'` with distinct trigger_id
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: secondApproveAction,
      providerUserId: 'U1',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:trigger-click-2',
      providerMessageTs: 'T_bubble',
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
  })

  it('T-BR02-b · gates Slack attachment hydration positively on slackEventType === app_mention', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = hydrationClientInstance()

    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    // 1. Plain-text `event.type: 'message'` handoff (no files) -> 0 hydration calls, sendMessage called
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'hello world',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvPlain',
      providerMessageTs: '1700010001.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'message',
      providerTarget: PROVIDER_TARGET,
    })

    // 2. Legacy handoff omitting `slackEventType` (no files) -> 0 hydration calls, sendMessage called
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'legacy plain text',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvLegacy',
      providerMessageTs: '1700010002.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
    })

    await reader.flushConversationQueues()
    expect(client.conversations.history).not.toHaveBeenCalled()
    expect(client.conversations.replies).not.toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect((vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0].content).toBe(
      'hello world'
    )
    expect((vi.mocked(rpc.sendMessage).mock.calls[1] as unknown as [Message])[0].content).toBe(
      'legacy plain text'
    )

    // 3. Liveness witness: `slackEventType: 'app_mention'` with no files -> hydrates once
    await reader.handleSlackHandoff({
      kind: 'slack.message',
      content: 'check this',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvMention',
      providerMessageTs: '1700010003.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'app_mention',
      providerTarget: PROVIDER_TARGET,
    })
    await reader.flushConversationQueues()
    expect(client.conversations.history).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(3)
  })

  it('T-BR14-b · accepts empty app_mention for hydration and does not poison processedProviderEvents on 0-file drop', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = hydrationClientInstance()

    const pdfBytes = Buffer.from('%PDF-1.7 mention-only')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )

    // Case 1: empty `app_mention` hydrates 1 file -> accepted & forwarded to mcp-host
    client.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          ts: '1700020001.000100',
          user: 'U123',
          text: '<@U_BOT>',
          files: [
            {
              id: 'F_MENTION_ONLY',
              name: 'invoice.pdf',
              mimetype: 'application/pdf',
              size: pdfBytes.byteLength,
              url_private_download:
                'https://files.slack.com/files-pri/T123-F_MENTION_ONLY/invoice.pdf',
            },
          ],
        },
      ],
    })

    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    expect(
      await reader.handleSlackHandoff({
        kind: 'slack.message',
        content: '',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:EvMentionEmpty1',
        providerMessageTs: '1700020001.000100',
        threadTs: null,
        responseThreadTs: null,
        slackEventKind: 'event_callback',
        slackEventType: 'app_mention',
        providerTarget: PROVIDER_TARGET,
      })
    ).toEqual({ ok: true })
    await reader.flushConversationQueues()
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(
      (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0].channelAttachmentIds
    ).toEqual(['att-F_MENTION_ONLY'])

    // Case 2: empty `app_mention` hydrates 0 files -> drops WITHOUT calling sendMessage,
    // and MUST NOT suppress sibling `message(file_share)` for the exact same `ts`
    client.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [{ ts: '1700020002.000100', user: 'U123', text: '<@U_BOT>' }],
    })

    expect(
      await reader.handleSlackHandoff({
        kind: 'slack.message',
        content: '',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:EvMentionEmpty2',
        providerMessageTs: '1700020002.000100',
        threadTs: null,
        responseThreadTs: null,
        slackEventKind: 'event_callback',
        slackEventType: 'app_mention',
        providerTarget: PROVIDER_TARGET,
      })
    ).toEqual({ ok: true })
    await reader.flushConversationQueues()
    // Hydrated (liveness witness) and dropped without forwarding
    expect(client.conversations.history).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

    // Sibling `message(file_share)` for the SAME ts `1700020002.000100` succeeds!
    expect(
      await reader.handleSlackHandoff({
        kind: 'slack.attachment-message.v1',
        content: '',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:EvFileShareSibling',
        providerMessageTs: '1700020002.000100',
        threadTs: null,
        responseThreadTs: null,
        slackEventKind: 'event_callback',
        slackEventType: 'message',
        attachments: [
          {
            providerAttachmentId: 'F_SIBLING',
            filename: 'sibling.pdf',
            declaredMediaType: 'application/pdf',
            reportedSizeBytes: pdfBytes.byteLength,
            downloadRef: {
              provider: 'slack',
              fileId: 'F_SIBLING',
              urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_SIBLING/sibling.pdf',
            },
          },
        ],
        providerTarget: PROVIDER_TARGET,
      })
    ).toEqual({ ok: true })
    await reader.flushConversationQueues()
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(
      (vi.mocked(rpc.sendMessage).mock.calls[1] as unknown as [Message])[0].channelAttachmentIds
    ).toEqual(['att-F_SIBLING'])
  })

  it('T-BR22 · allows legitimate HTML files mentioning Slack while still rejecting Slack signin HTML', async () => {
    const adapter = new SlackAdapter(null)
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

describe('R1-M1 · fail-fast Slack hydration keeps the sibling file_share', () => {
  const MENTION_TS = '1700030001.000100'

  function appMentionHandoff(eventId: string): SlackMessageHandoff {
    return {
      kind: 'slack.message',
      content: 'hi',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: eventId,
      providerMessageTs: MENTION_TS,
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'app_mention',
      providerTarget: PROVIDER_TARGET,
    }
  }

  function fileShareHandoff(byteLength: number): SlackMessageHandoff {
    return {
      kind: 'slack.attachment-message.v1',
      content: 'hi',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvM1FileShare',
      providerMessageTs: MENTION_TS,
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'message',
      attachments: [
        {
          providerAttachmentId: 'F_M1_SIBLING',
          filename: 'sibling.pdf',
          declaredMediaType: 'application/pdf',
          reportedSizeBytes: byteLength,
          downloadRef: {
            provider: 'slack',
            fileId: 'F_M1_SIBLING',
            urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_M1_SIBLING/sibling.pdf',
          },
        },
      ],
      providerTarget: PROVIDER_TARGET,
    }
  }

  it('T-M1-a · hydration failure does not suppress the sibling file_share', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const hydrate = vi.spyOn(adapter, 'hydrateMessageAttachments').mockResolvedValue({
      ok: false,
      code: 'slack_hydration_rate_limited',
      message: 'A rate-limit has been reached, you may retry this request in 30 seconds',
    })
    const pdfBytes = Buffer.from('%PDF-1.7 sibling after failed hydration')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )

    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    expect(
      await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvM1Mention'))
    ).toEqual({ ok: true })
    expect(await reader.handleSlackHandoff(fileShareHandoff(pdfBytes.byteLength))).toEqual({
      ok: true,
    })
    await reader.flushConversationQueues()

    // Liveness witness: the app_mention job ran its hydration once.
    expect(hydrate).toHaveBeenCalledTimes(1)
    // The text turn ran, then the sibling ran with its file (owner decision D7: two turns).
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    const sent = vi.mocked(rpc.sendMessage).mock.calls as unknown as Array<[Message]>
    expect(sent[0]![0].channelAttachmentIds).toBeUndefined()
    expect(sent[1]![0].channelAttachmentIds).toEqual(['att-F_M1_SIBLING'])
    // The sibling reaches the Host under its own delivery id (G1R7-01).
    expect(sent[1]![0].messageId).toBe(MENTION_TS + ':file_share')
  })

  function plainMessageHandoff(): SlackMessageHandoff {
    return {
      kind: 'slack.message',
      content: 'hi',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvM1Plain',
      providerMessageTs: MENTION_TS,
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'message',
      providerTarget: PROVIDER_TARGET,
    }
  }

  /**
   * Host fake for `sendMessage`, copied from the Host contract: the delivery key
   * is `channelType:channelId:sender:messageId` (mcp-host/src/queue/messageQueue.ts:217),
   * and a repeat of that key answers with the prior task while it lives
   * (mcp-host/src/messageHandler.ts:466-472). A new key becomes `task-<n>`.
   */
  function hostAdmission() {
    const admitted = new Map<string, string>()
    return (message: Message): MessageResponse => {
      const key = `${message.channelType}:${message.channelId}:${message.sender}:${message.messageId}`
      const prior = admitted.get(key)
      if (prior) return { success: true, status: 'pending', taskId: prior }
      const taskId = `task-${admitted.size + 1}`
      admitted.set(key, taskId)
      return { success: true, status: 'pending', taskId }
    }
  }

  async function failedHydrationReader(
    sendMessage: (message: Message) => Promise<MessageResponse>
  ) {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const hydrate = vi.spyOn(adapter, 'hydrateMessageAttachments').mockResolvedValue({
      ok: false,
      code: 'slack_hydration_rate_limited',
      message: 'A rate-limit has been reached, you may retry this request in 30 seconds',
    })
    const pdfBytes = Buffer.from('%PDF-1.7 sibling turn after failed hydration')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )
    const rpc = makeRpc({ sendMessage: vi.fn(sendMessage) })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })
    const sent = () =>
      (vi.mocked(rpc.sendMessage).mock.calls as unknown as Array<[Message]>).map(call => call[0])
    return { adapter, hydrate, rpc, reader, sent, byteLength: pdfBytes.byteLength }
  }

  it('T-X301b-1 · the sibling runs as its own task under the derived delivery id', async () => {
    const admit = hostAdmission()
    const { hydrate, rpc, reader, sent, byteLength } = await failedHydrationReader(async m =>
      admit(m)
    )

    await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvX301b1'))
    await reader.flushConversationQueues()
    await reader.handleSlackHandoff(fileShareHandoff(byteLength))
    await reader.flushConversationQueues()

    // Witnesses: the mention hydrated once, the sibling ingested its file, two sends.
    expect(hydrate).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(sent()[0]!.messageId).toBe(MENTION_TS)
    expect(sent()[0]!.channelAttachmentIds).toBeUndefined()
    expect(sent()[1]!.messageId).toBe(MENTION_TS + ':file_share')
    expect(sent()[1]!.channelAttachmentIds).toEqual(['att-F_M1_SIBLING'])
    // The ingested file keeps the Slack `ts` as its message id.
    const ingestMeta = vi.mocked(rpc.ingestChannelAttachment).mock.calls[0]![0]
    expect(ingestMeta.messageId).toBe(MENTION_TS)
    // Two tasks, each with its own bubble and progress stream.
    expect(slackStreamControl.calls.map(call => call.taskId)).toEqual(['task-1', 'task-2'])
  })

  it('T-X301b-2 · every other event for the key is dropped, and the sibling runs once', async () => {
    const admit = hostAdmission()
    const { hydrate, rpc, reader, sent, byteLength } = await failedHydrationReader(async m =>
      admit(m)
    )
    const warn = vi.spyOn(console, 'warn')
    const duplicateWarnings = () =>
      warn.mock.calls.filter(call => String(call[0]).includes('Duplicate provider message ignored'))
        .length

    await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvX301b2'))
    await reader.flushConversationQueues()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

    // (a) the same mention redelivered, (b) the plain `message` event for the same `ts`.
    await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvX301b2Again'))
    await reader.flushConversationQueues()
    await reader.handleSlackHandoff(plainMessageHandoff())
    await reader.flushConversationQueues()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(hydrate).toHaveBeenCalledTimes(1)
    expect(duplicateWarnings()).toBe(2)

    // (c) the file_share sibling runs under the derived id.
    await reader.handleSlackHandoff(fileShareHandoff(byteLength))
    await reader.flushConversationQueues()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(sent()[1]!.messageId).toBe(MENTION_TS + ':file_share')

    // (d) the sibling again, after its job ended on a non-retryable path.
    await reader.handleSlackHandoff(fileShareHandoff(byteLength))
    await reader.flushConversationQueues()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateWarnings()).toBe(3)
  })

  it('T-X301b-3 · the sync fallback after a status-post failure sends the derived id', async () => {
    const admit = hostAdmission()
    const { rpc, reader, sent, byteLength } = await failedHydrationReader(async m => admit(m))
    // The reply client: the first instance, built with default options.
    const replyClient = slackState.instances[0]!
    let processingPosts = 0
    let rejectedPosts = 0
    replyClient.chat.postMessage.mockImplementation(async (args: { text?: string }) => {
      if (String(args?.text).includes('Processing your request')) {
        processingPosts += 1
        // The sibling's status bubble (the second one) fails to post.
        if (processingPosts === 2) {
          rejectedPosts += 1
          throw new Error('slack chat.postMessage failed')
        }
      }
      return { ts: `1700000000.00010${processingPosts}`, ok: true }
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvX301b3'))
    await reader.flushConversationQueues()
    await reader.handleSlackHandoff(fileShareHandoff(byteLength))
    await reader.flushConversationQueues()

    // Witness: exactly the sibling's status post was rejected.
    expect(rejectedPosts).toBe(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(3)
    expect(sent()[1]!.messageId).toBe(MENTION_TS + ':file_share')
    expect(sent()[2]!.messageId).toBe(MENTION_TS + ':file_share')
    // The fallback reached the sibling's own task, not the text task.
    await expect(vi.mocked(rpc.sendMessage).mock.results[2]!.value).resolves.toEqual({
      success: true,
      status: 'pending',
      taskId: 'task-2',
    })
  })

  it('T-X301b-4 · a retryable ending of the sibling job keeps the state for one redelivery', async () => {
    const admit = hostAdmission()
    let calls = 0
    const { hydrate, rpc, reader, sent, byteLength } = await failedHydrationReader(async m => {
      calls += 1
      // The first sibling job (the second send) ends retryable, with no task.
      if (calls === 2) {
        return {
          success: false,
          error: {
            code: 'LLM_API_CALL_FAILED',
            message: 'x',
            retryable: true,
            provider: 'unknown',
          },
        }
      }
      return admit(m)
    })

    await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvX301b4'))
    await reader.flushConversationQueues()
    await reader.handleSlackHandoff(fileShareHandoff(byteLength))
    await reader.flushConversationQueues()
    await reader.handleSlackHandoff(fileShareHandoff(byteLength))
    await reader.flushConversationQueues()

    expect(hydrate).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(3)
    expect(sent()[1]!.messageId).toBe(MENTION_TS + ':file_share')
    expect(sent()[2]!.messageId).toBe(MENTION_TS + ':file_share')
  })

  it('T-M1-b · hydration uses the fail-fast client and returns ok:false on a rate limit', async () => {
    const { ErrorCode } = await vi.importActual<typeof import('@slack/web-api')>('@slack/web-api')
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })

    const hydrationClient = hydrationClientInstance()
    expect(hydrationClient.options).toEqual({
      rejectRateLimitedCalls: true,
      retryConfig: { retries: 0 },
    })
    // Replies keep the default client.
    const replyClient = slackState.instances[0]!
    expect(replyClient).not.toBe(hydrationClient)
    expect(replyClient.options).toBeUndefined()

    // The error shape the SDK throws under `rejectRateLimitedCalls`
    // (`rateLimitedErrorWithDelay` in @slack/web-api dist/errors.js).
    hydrationClient.conversations.history.mockRejectedValueOnce(
      Object.assign(
        new Error('A rate-limit has been reached, you may retry this request in 30 seconds'),
        { code: ErrorCode.RateLimitedError, retryAfter: 30 }
      )
    )
    const result = await adapter.hydrateMessageAttachments({
      channelId: 'C123',
      messageTs: MENTION_TS,
      threadTs: null,
    })

    expect(hydrationClient.conversations.history).toHaveBeenCalledTimes(1)
    expect(replyClient.conversations.history).not.toHaveBeenCalled()
    expect(result).toEqual({
      ok: false,
      code: 'slack_hydration_rate_limited',
      message: 'A rate-limit has been reached, you may retry this request in 30 seconds',
    })

    hydrationClient.conversations.history.mockRejectedValueOnce(
      Object.assign(new Error('An API error occurred: channel_not_found'), {
        code: ErrorCode.PlatformError,
      })
    )
    expect(
      await adapter.hydrateMessageAttachments({
        channelId: 'C123',
        messageTs: MENTION_TS,
        threadTs: null,
      })
    ).toEqual({
      ok: false,
      code: 'slack_hydration_failed',
      message: 'An API error occurred: channel_not_found',
    })
  })

  it('T-M1-c · successful hydration ingests the file and records the dedupe key', async () => {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = hydrationClientInstance()
    const pdfBytes = Buffer.from('%PDF-1.7 hydrated mention')
    client.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          ts: MENTION_TS,
          user: 'U123',
          text: '<@U_BOT> hi',
          files: [
            {
              id: 'F_M1_HYDRATED',
              name: 'hydrated.pdf',
              mimetype: 'application/pdf',
              size: pdfBytes.byteLength,
              url_private_download:
                'https://files.slack.com/files-pri/T123-F_M1_HYDRATED/hydrated.pdf',
            },
          ],
        },
      ],
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )
    const warn = vi.spyOn(console, 'warn')

    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    expect(await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvM1Ok1'))).toEqual({
      ok: true,
    })
    await reader.flushConversationQueues()
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

    // A redelivery of the same message is ignored: the dedupe key was recorded.
    expect(await reader.handleSlackHandoff(appMentionHandoff('slack:T123:C123:EvM1Ok2'))).toEqual({
      ok: true,
    })
    await reader.flushConversationQueues()
    expect(warn).toHaveBeenCalledWith(
      `[Main] Duplicate provider message ignored: provider:slack:T123:C123:${MENTION_TS}`
    )
    expect(client.conversations.history).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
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
      content: 'read these',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:EvL7',
      providerMessageTs: '1700040001.000100',
      threadTs: null,
      responseThreadTs: null,
      slackEventKind: 'event_callback',
      slackEventType: 'message',
      // The handoff body is JSON from WARR, so an entry can break the declared type.
      attachments: [validDescriptor(bytes), invalidEntry as ProviderAttachmentDescriptorV1],
      providerTarget: PROVIDER_TARGET,
    }
  }

  async function runHandoff(invalidEntry: unknown) {
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const pdfBytes = Buffer.from('%PDF-1.7 valid sibling')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(pdfBytes), { status: 200 }))
    )
    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })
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
    const adapter = new SlackAdapter(null)
    await adapter.connect({ slackBotToken: SLACK_TOKEN })
    const client = slackState.instances[0]!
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
    const reader = new ChannelReader({
      rpcClient: makeRpc(),
      notificationDeliveryClient: null,
      adapters: new Map([['slack', new SlackAdapter(null)]]),
    })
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
