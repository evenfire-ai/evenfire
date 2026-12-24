import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { readBoundedResponseBytes } from '../channels/downloadStream'
import { SlackAdapter } from '../channels/slack'
import { runErrorText } from '../channels/slackText'
import {
  DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES,
  clampChannelAttachmentMaxBytes,
  config,
} from '../config'
import {
  type SlackMessageHandoff,
  type TeamsMessageHandoff,
  createChannelReaderHandoffServer,
} from '../handoffServer'
import {
  CONVERSATION_QUEUE_FULL_NOTICE,
  ChannelReader,
  type ChannelReaderOptions,
  RESTART_QUEUE_DRAIN_TIMEOUT_MS,
} from '../main'
import { createProgressStream } from '../progressClient'
import { RPCClient } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type {
  ChannelAdapter,
  CommunicationChannelCRD,
  Message,
  ProviderAttachmentDescriptorV1,
} from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

const streamControl = vi.hoisted(() => ({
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
      streamControl.calls.push({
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

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    return {
      auth: {
        test: vi.fn().mockResolvedValue({ user: 'bot', user_id: 'U_BOT', team_id: 'T1', ok: true }),
      },
      conversations: { history: vi.fn(), replies: vi.fn(), info: vi.fn(), list: vi.fn() },
      users: { info: vi.fn() },
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ts: '1700.1', ok: true }),
        update: vi.fn().mockResolvedValue({ ok: true }),
        postEphemeral: vi.fn().mockResolvedValue({ ok: true }),
      },
      files: { info: vi.fn(), uploadV2: vi.fn() },
    }
  }),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-cc',
}

/** The CommunicationChannel PROVIDER_TARGET names, with a Slack workspace. */
const SLACK_CC: CommunicationChannelCRD = {
  name: PROVIDER_TARGET.communicationChannelName,
  namespace: PROVIDER_TARGET.communicationChannelNamespace,
  spec: { hostRef: PROVIDER_TARGET.hostRef, slackSettings: { workspaceId: 'T1' } },
}
/** The per-channel adapter key initializeAdapters binds SLACK_CC to. */
const SLACK_CC_ADAPTER_KEY = `slack:${SLACK_CC.namespace}/${SLACK_CC.name}`
const SLACK_CC_CREDENTIALS = { slackBotToken: 'fixture-slack-bot-token' }
/** Resolved credentials for SLACK_CC, as prepareCredentials returns them. */
function slackCcResolved() {
  return new Map([[SLACK_CC.name, SLACK_CC_CREDENTIALS]])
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

function makeStubAdapter(
  channelType: 'telegram' | 'slack' | 'teams',
  overrides: Partial<ChannelAdapter> = {}
): ChannelAdapter {
  return {
    channelType,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: channelType === 'slack' ? noSlackNames : undefined,
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'status-msg-1'),
    editMessage: vi.fn(async () => undefined),
    sendEphemeral: vi.fn(async () => undefined),
    downloadAttachment: vi.fn(async d => ({
      ok: true as const,
      bytes: Buffer.from(`bytes-${d.providerAttachmentId}`),
      filename: d.filename,
      declaredMediaType: d.declaredMediaType,
    })),
    ...overrides,
  }
}

function sampleDescriptor(id = 'att-1'): ProviderAttachmentDescriptorV1 {
  return {
    providerAttachmentId: id,
    filename: `${id}.pdf`,
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 16,
    downloadRef: {
      provider: 'slack',
      fileId: id,
      urlPrivateDownload: `https://files.slack.com/files-pri/T1-${id}/${id}.pdf`,
    },
  }
}

afterEach(() => {
  streamControl.calls.length = 0
  vi.mocked(createProgressStream).mockClear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ChannelReader inbound concurrency, auth ordering, retries & revocation (X5)', () => {
  it('S17 · authorizes_before_any_provider_download', async () => {
    const adapter = makeStubAdapter('slack')
    const rpc = makeRpc({
      authorizeProviderMessage: vi
        .fn()
        .mockResolvedValueOnce({ authorized: false, reason: 'unresolved' })
        .mockResolvedValueOnce({ authorized: true }),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    const baseMsg = (sender: string, eventId: string): Message => ({
      channelType: 'slack',
      channelId: 'C1',
      sender,
      content: 'read this',
      timestamp: new Date(),
      messageId: eventId,
      attachments: [sampleDescriptor('F1')],
      providerIdentity: {
        medium: 'slack',
        providerUserId: sender,
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: `slack:T1:C1:${eventId}`,
      },
    })

    // Unlinked sender -> 0 downloads, 0 ingests, unresolved notice sent
    await reader.handleMessages([baseMsg('U_UNLINKED', 'm1')])
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(adapter.downloadAttachment).not.toHaveBeenCalled()
    expect(rpc.ingestChannelAttachment).not.toHaveBeenCalled()
    expect(adapter.sendEphemeral).toHaveBeenCalledTimes(1)

    // Liveness witness: authorized sender completes download + ingest + dispatch
    await reader.handleMessages([baseMsg('U_LINKED', 'm2')])
    expect(adapter.downloadAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('S18 · dedupes_concurrent_webhook_retry_across_authorize_await', async () => {
    const adapter = makeStubAdapter('slack')
    let releaseAuth!: () => void
    const authGate = new Promise<void>(resolve => {
      releaseAuth = resolve
    })

    const rpc = makeRpc({
      authorizeProviderMessage: vi.fn(async () => {
        await authGate
        return { authorized: true }
      }),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    const msg: Message = {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      content: 'hi',
      timestamp: new Date(),
      messageId: '1700.1',
      slackEventKind: 'event_callback',
      attachments: [sampleDescriptor('F1')],
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U1',
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: 'slack:T1:C1:Ev1',
      },
    }

    // Two concurrent handleMessages calls overlap while authorizeProviderMessage is suspended
    const p1 = reader.handleMessages([msg])
    const p2 = reader.handleMessages([msg])

    releaseAuth()
    await Promise.all([p1, p2])

    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(adapter.downloadAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('S19 · serializes_attachment_then_followup_per_conversation_fifo', async () => {
    const callOrder: string[] = []
    let releaseDownload!: () => void
    const downloadGate = new Promise<void>(resolve => {
      releaseDownload = resolve
    })

    const adapter = makeStubAdapter('slack', {
      downloadAttachment: vi.fn(async d => {
        await downloadGate
        return {
          ok: true as const,
          bytes: Buffer.from('pdf-bytes'),
          filename: d.filename,
          declaredMediaType: d.declaredMediaType,
        }
      }),
    })
    const rpc = makeRpc({
      ingestChannelAttachment: vi.fn(async meta => {
        callOrder.push(`ingest:${meta.messageId}`)
        return {
          ok: true as const,
          attachmentId: 'att-1',
          fileReference: { name: 'doc.pdf' },
          expiresAt: '2026-12-01T00:00:00.000Z',
        }
      }),
      sendMessage: vi.fn(async msg => {
        callOrder.push(`message:${msg.messageId}`)
        return { success: true, status: 'completed' as const, response: 'ok' }
      }),
    })

    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
      channels: [SLACK_CC],
    })
    // Bind SLACK_CC to the injected adapter, as the production adapter pass does.
    await reader.initializeAdapters(slackCcResolved())

    // Handoff 1 (slow PDF download) returns HTTP 200 immediately once enqueued
    const h1: SlackMessageHandoff = {
      kind: 'slack.attachment-message.v1',
      mentionedTargetBot: false,
      content: '',
      providerUserId: 'U1',
      providerWorkspaceId: 'T1',
      providerChannelId: 'C1',
      providerEventId: 'slack:T1:C1:Ev1',
      providerMessageTs: '1',
      slackEventKind: 'event_callback',
      attachments: [sampleDescriptor('F1')],
      providerTarget: PROVIDER_TARGET,
    }
    const h2: SlackMessageHandoff = {
      kind: 'slack.message',
      mentionedTargetBot: false,
      content: 'summarize it',
      providerUserId: 'U1',
      providerWorkspaceId: 'T1',
      providerChannelId: 'C1',
      providerEventId: 'slack:T1:C1:Ev2',
      providerMessageTs: '2',
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
    }

    expect(await reader.handleSlackHandoff(h1)).toEqual({ ok: true })
    expect(await reader.handleSlackHandoff(h2)).toEqual({ ok: true })

    releaseDownload()
    await reader.flushConversationQueues()

    expect(callOrder).toEqual(['ingest:1', 'message:1', 'message:2'])
  })

  it('S20 · survives_crd_restart_during_inflight_download', async () => {
    const adapter = new SlackAdapter()
    await adapter.connect({ slackBotToken: 'xoxb-initial-token' })

    let releaseFetch!: () => void
    const fetchGate = new Promise<void>(resolve => {
      releaseFetch = resolve
    })

    const seenTokens: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenTokens.push(headers.authorization ?? '')
        if (seenTokens.length === 1) {
          await fetchGate
          return new Response('downloaded-during-restart', { status: 200 })
        }
        return new Response('downloaded-after-rotate', { status: 200 })
      })
    )

    const downloadPromise = adapter.downloadAttachment(sampleDescriptor('F_RESTART'))

    // Simulate CRD restart tearing down the adapter while download is suspended at `await`
    await adapter.disconnect()

    releaseFetch()
    const result = await downloadPromise
    expect(result).toEqual({
      ok: true,
      bytes: Buffer.from('downloaded-during-restart'),
      filename: 'F_RESTART.pdf',
      declaredMediaType: 'application/pdf',
    })
    expect(seenTokens[0]).toBe('Bearer xoxb-initial-token')

    // Reconnecting adapter works cleanly with rotated token (BR-T9: real post-reconnect download)
    await adapter.connect({ slackBotToken: 'xoxb-rotated-token' })
    const rotatedResult = await adapter.downloadAttachment(sampleDescriptor('F_AFTER_ROTATE'))
    expect(rotatedResult).toEqual({
      ok: true,
      bytes: Buffer.from('downloaded-after-rotate'),
      filename: 'F_AFTER_ROTATE.pdf',
      declaredMediaType: 'application/pdf',
    })
    expect(seenTokens[1]).toBe('Bearer xoxb-rotated-token')
  })

  it('S21 · retries_ingest_after_host_draining_503', async () => {
    const sleepCalls: number[] = []
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        // shape from mcp-host/src/server/routes.ts handleChannelAttachmentIngestRoute
        new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: 'host_draining',
              message: 'Host is draining',
              retryable: true,
            },
          }),
          { status: 503 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            attachmentId: 'att-after-drain',
            fileReference: { name: 'a.pdf' },
            expiresAt: '2026-12-01T00:00:00.000Z',
          }),
          { status: 200 }
        )
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = new RPCClient('http://mcp-host.test', {
      sleep: async ms => {
        sleepCalls.push(ms)
      },
      drainRetryBaseDelayMs: 10,
      drainRetryMaxMs: 500,
    })

    const receipt = await client.ingestChannelAttachment(
      {
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U1',
        messageId: '1700.1',
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U1',
          providerWorkspaceId: 'T1',
          providerChannelId: 'C1',
          providerEventId: 'slack:T1:C1:1700.1',
        },
        providerAttachmentId: 'F1',
        filename: 'a.pdf',
        declaredMediaType: 'application/pdf',
      },
      Buffer.from('%PDF-1.7')
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sleepCalls).toEqual([10])
    expect(receipt).toMatchObject({ ok: true, attachmentId: 'att-after-drain' })
  })

  it('T-L19-a · metadata whose encoded header exceeds 8 KiB is refused before any request (R1-L19)', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const metadata = {
      channelType: 'slack' as const,
      channelId: 'C1',
      sender: 'U1',
      messageId: '1700.1',
      providerIdentity: {
        medium: 'slack' as const,
        providerUserId: 'U1',
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: 'slack:T1:C1:1700.1',
      },
      providerAttachmentId: 'F1',
      // A long provider filename brings the encoded header to about 9 KB.
      filename: `${'r'.repeat(6_400)}.pdf`,
      declaredMediaType: 'application/pdf',
    }
    const encodedBytes = Buffer.from(JSON.stringify(metadata), 'utf8').toString('base64url').length
    expect(encodedBytes).toBeGreaterThan(8 * 1024)
    expect(encodedBytes).toBeLessThan(10_000)

    const receipt = await new RPCClient('http://mcp-host.test').ingestChannelAttachment(
      metadata,
      Buffer.from('%PDF-1.7')
    )

    expect(receipt).toEqual({
      ok: false,
      error: {
        code: 'attachment_metadata_too_large',
        message: 'Attachment metadata header exceeded the 8 KiB limit.',
        retryable: false,
      },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('T-M4-a · ingest attempt that the host never answers returns ingest_timeout (R1-M4)', async () => {
    // The mock honours init.signal: without a signal the promise never settles, and
    // the race below turns that into an assertion failure instead of a hang.
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (!signal) return
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    const client = new RPCClient('http://mcp-host.test', { ingestAttemptTimeoutMs: 20 })
    const ingest = client.ingestChannelAttachment(
      {
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U1',
        messageId: '1700.9',
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U1',
          providerWorkspaceId: 'T1',
          providerChannelId: 'C1',
          providerEventId: 'slack:T1:C1:1700.9',
        },
        providerAttachmentId: 'F9',
        filename: 'stalled.pdf',
        declaredMediaType: 'application/pdf',
      },
      Buffer.from('%PDF-1.7')
    )
    let unboundedTimer: ReturnType<typeof setTimeout> | undefined
    const receipt = await Promise.race([
      ingest,
      new Promise<'still_pending_after_1s'>(resolve => {
        unboundedTimer = setTimeout(() => resolve('still_pending_after_1s'), 1_000)
      }),
    ])
    clearTimeout(unboundedTimer)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(receipt).toEqual({
      ok: false,
      error: {
        code: 'ingest_timeout',
        message: 'The assistant host did not accept the attachment in time.',
        retryable: true,
      },
    })
  })

  it('T-M4-a caller · an ingest_timeout is forwarded as a per-file error, not an abort (R1-M4, R312)', async () => {
    const adapter = makeStubAdapter('slack')
    const rpc = makeRpc({
      ingestChannelAttachment: vi.fn(async () => ({
        ok: false as const,
        error: {
          code: 'ingest_timeout',
          message: 'The assistant host did not accept the attachment in time.',
          retryable: true,
        },
      })),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    await reader.handleMessages([slackAttachmentMessage('U1', 'F1')])

    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    // The caption is dispatched with the per-file error.
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const dispatched = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(dispatched.attachmentIngestErrors).toEqual([
      {
        filename: 'F1.pdf',
        code: 'ingest_timeout',
        message: 'The assistant host did not accept the attachment in time.',
      },
    ])
    // Not handled like host_draining / host_attachment_ingest_unsupported.
    const replies = vi.mocked(adapter.sendMessage).mock.calls.map(call => String(call[1]))
    expect(replies.some(text => text.includes('restarting') || text.includes('upgrading'))).toBe(
      false
    )
  })

  function slackAttachmentMessage(sender: string, fileId: string): Message {
    return {
      channelType: 'slack',
      channelId: `C-${sender}`,
      sender,
      content: `file from ${sender}`,
      timestamp: new Date(),
      messageId: `m-${fileId}`,
      attachments: [sampleDescriptor(fileId)],
      providerIdentity: {
        medium: 'slack',
        providerUserId: sender,
        providerWorkspaceId: 'T1',
        providerChannelId: `C-${sender}`,
        providerEventId: `slack:T1:C-${sender}:m-${fileId}`,
      },
    }
  }

  it('T-M5-a · at most 2 attachment transfers run at once across conversations (R1-M5)', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const releases = new Map<string, () => void>()
    const adapter = makeStubAdapter('slack', {
      downloadAttachment: vi.fn(async d => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise<void>(resolve => {
          releases.set(d.providerAttachmentId, resolve)
        })
        inFlight -= 1
        return {
          ok: true as const,
          bytes: Buffer.from(`bytes-${d.providerAttachmentId}`),
          filename: d.filename,
          declaredMediaType: d.declaredMediaType,
        }
      }),
    })
    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    // Three conversations, as three queue workers would run them.
    const runs = [
      reader.handleMessages([slackAttachmentMessage('U1', 'F1')]),
      reader.handleMessages([slackAttachmentMessage('U2', 'F2')]),
      reader.handleMessages([slackAttachmentMessage('U3', 'F3')]),
    ]
    await vi.waitFor(() => expect(adapter.downloadAttachment).toHaveBeenCalledTimes(2))
    // Give the third conversation every chance to start a third transfer.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.downloadAttachment).toHaveBeenCalledTimes(2)
    expect(maxInFlight).toBe(2)

    releases.get('F1')!()
    await vi.waitFor(() => expect(adapter.downloadAttachment).toHaveBeenCalledTimes(3))
    releases.get('F2')!()
    await vi.waitFor(() => expect(releases.has('F3')).toBe(true))
    releases.get('F3')!()
    await Promise.all(runs)

    expect(maxInFlight).toBe(2)
    // Liveness: every transfer completed and was ingested.
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(3)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(3)
  })

  it('T-M5-b · host_draining and a failed download each give their transfer slot back (R1-M5)', async () => {
    const blocked = new Map<string, () => void>()
    const adapter = makeStubAdapter('slack', {
      downloadAttachment: vi.fn(async d => {
        if (d.providerAttachmentId === 'FX') {
          return {
            ok: false as const,
            code: 'provider_download_failed',
            message: 'Download timed out',
            retryable: true,
          }
        }
        if (d.providerAttachmentId.startsWith('FZ')) {
          await new Promise<void>(resolve => {
            blocked.set(d.providerAttachmentId, resolve)
          })
        }
        return {
          ok: true as const,
          bytes: Buffer.from(`bytes-${d.providerAttachmentId}`),
          filename: d.filename,
          declaredMediaType: d.declaredMediaType,
        }
      }),
    })
    const rpc = makeRpc({
      ingestChannelAttachment: vi.fn(async meta => {
        if (meta.providerAttachmentId === 'FY') {
          return {
            ok: false as const,
            error: {
              code: 'host_draining',
              message: 'The assistant host is restarting. Please resend your attachment shortly.',
              retryable: true,
            },
          }
        }
        return {
          ok: true as const,
          attachmentId: `att-${meta.providerAttachmentId}`,
          fileReference: { name: meta.filename ?? 'file.bin' },
          expiresAt: '2026-12-01T00:00:00.000Z',
        }
      }),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    // Download failure: per-file error, the caption is still dispatched.
    await reader.handleMessages([slackAttachmentMessage('UX', 'FX')])
    // host_draining: the user gets the restart notice and the turn is aborted.
    await reader.handleMessages([slackAttachmentMessage('UY', 'FY')])
    expect(adapter.sendMessage).toHaveBeenCalledWith(
      'C-UY',
      expect.stringContaining('The assistant host is restarting'),
      undefined,
      undefined,
      undefined
    )
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

    // Both slots must be free again: two more conversations start their downloads at once.
    const runs = [
      reader.handleMessages([slackAttachmentMessage('UZ1', 'FZ1')]),
      reader.handleMessages([slackAttachmentMessage('UZ2', 'FZ2')]),
    ]
    await vi.waitFor(() => expect(blocked.size).toBe(2))
    expect(adapter.downloadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ providerAttachmentId: 'FZ2' }),
      expect.anything()
    )
    for (const release of blocked.values()) release()
    await Promise.all(runs)
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(3)
  })

  it('T-M2-a · a slow Telegram download does not block another chat or cron delivery (R1-M2)', async () => {
    function telegramMessage(
      chatId: string,
      sender: string,
      messageId: string,
      attachments?: ProviderAttachmentDescriptorV1[]
    ): Message {
      return {
        channelType: 'telegram',
        channelId: chatId,
        sender,
        content: `message ${messageId}`,
        timestamp: new Date(),
        messageId,
        ...(attachments ? { attachments } : {}),
        providerIdentity: {
          medium: 'telegram',
          providerUserId: sender,
          providerChannelId: chatId,
          providerEventId: `telegram:${chatId}:${messageId}`,
          // The Telegram adapter stamps the polled channel's target on each message.
          providerTarget: {
            hostRef: telegramCc.spec.hostRef,
            communicationChannelNamespace: telegramCc.namespace,
            communicationChannelName: telegramCc.name,
          },
        },
      }
    }
    const telegramCc: CommunicationChannelCRD = {
      name: 'telegram-cc',
      namespace: 'channels',
      spec: {
        hostRef: 'test-host',
        telegram: [
          { channelId: 'chat-A', chatType: 'private', userIds: ['111'] },
          { channelId: 'chat-B', chatType: 'private', userIds: ['222'] },
        ],
      },
    }
    const albumDescriptor: ProviderAttachmentDescriptorV1 = {
      providerAttachmentId: 'TG-FILE-A',
      filename: 'scan.pdf',
      declaredMediaType: 'application/pdf',
      reportedSizeBytes: 16,
      downloadRef: { provider: 'telegram', fileId: 'TG-FILE-A', kindHint: 'document' },
    }
    const messageA = telegramMessage('chat-A', '111', '501', [albumDescriptor])
    const messageB = telegramMessage('chat-B', '222', '502')

    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => {
      releaseA = resolve
    })
    const adapter = makeStubAdapter('telegram', {
      fetchMessages: vi.fn(async (channelId: string) => {
        if (channelId === 'chat-A') return [messageA]
        if (channelId === 'chat-B') return [messageB]
        return []
      }),
      downloadAttachment: vi.fn(async d => {
        await gateA
        return {
          ok: true as const,
          bytes: Buffer.from(`bytes-${d.providerAttachmentId}`),
          filename: d.filename,
          declaredMediaType: d.declaredMediaType,
        }
      }),
    })
    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[channelAdapterKey('telegram', telegramCc), adapter]]),
      channels: [telegramCc],
    })
    // Bind telegram-cc to the injected adapter, as the production adapter pass does.
    await reader.initializeAdapters(channelCredentials([telegramCc]))

    let unboundedTimer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      reader.pollCycle().then(() => 'poll_resolved' as const),
      new Promise<'still_pending_after_1s'>(resolve => {
        unboundedTimer = setTimeout(() => resolve('still_pending_after_1s'), 1_000)
      }),
    ])
    clearTimeout(unboundedTimer)

    // The cycle finished while chat A's download is still held.
    expect(outcome).toBe('poll_resolved')
    expect(adapter.downloadAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.ingestChannelAttachment).not.toHaveBeenCalled()
    // Witness: cron delivery of the same cycle ran.
    expect(rpc.getCronResults).toHaveBeenCalledTimes(1)
    // Chat B was answered without waiting for chat A.
    await vi.waitFor(() => expect(rpc.sendMessage).toHaveBeenCalledTimes(1))
    expect((vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0].channelId).toBe(
      'chat-B'
    )

    releaseA()
    await reader.flushConversationQueues()
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect((vi.mocked(rpc.sendMessage).mock.calls[1] as unknown as [Message])[0].channelId).toBe(
      'chat-A'
    )
  })

  it('S33 · enforces_max_count_and_surfaces_partial_ingest_errors', async () => {
    const adapter = makeStubAdapter('slack', {
      downloadAttachment: vi.fn(async d => {
        if (d.providerAttachmentId === 'F4') {
          return {
            ok: false as const,
            code: 'provider_download_failed',
            message: 'Download timed out',
            retryable: true,
          }
        }
        return {
          ok: true as const,
          bytes: Buffer.from(`bytes-${d.providerAttachmentId}`),
          filename: d.filename,
          declaredMediaType: d.declaredMediaType,
        }
      }),
    })
    const rpc = makeRpc()
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    // Case A: > 10 attachments rejected explicitly with too_many_attachments (never silently truncated)
    const elevenDescriptors = Array.from({ length: 11 }, (_, i) => sampleDescriptor(`F${i + 1}`))
    await reader.handleMessages([
      {
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U1',
        content: 'too many',
        timestamp: new Date(),
        messageId: 'm-11',
        attachments: elevenDescriptors,
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U1',
          providerWorkspaceId: 'T1',
          providerChannelId: 'C1',
          providerEventId: 'slack:T1:C1:m-11',
        },
      },
    ])
    expect(rpc.ingestChannelAttachment).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(adapter.sendMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('too_many_attachments'),
      undefined,
      undefined,
      undefined
    )

    // Case B: 3 valid + 1 failed descriptor -> forwards 3 attachment IDs AND 1 typed error
    await reader.handleMessages([
      {
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U1',
        content: 'partial batch',
        timestamp: new Date(),
        messageId: 'm-4',
        attachments: ['F1', 'F2', 'F3', 'F4'].map(id => sampleDescriptor(id)),
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U1',
          providerWorkspaceId: 'T1',
          providerChannelId: 'C1',
          providerEventId: 'slack:T1:C1:m-4',
        },
      },
    ])
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(3)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const dispatched = (vi.mocked(rpc.sendMessage).mock.calls[0] as unknown as [Message])[0]
    expect(dispatched.channelAttachmentIds).toEqual(['att-F1', 'att-F2', 'att-F3'])
    expect(dispatched.attachmentIngestErrors).toEqual([
      { filename: 'F4.pdf', code: 'provider_download_failed', message: 'Download timed out' },
    ])
  })

  it('S65 · retries_sendMessage_after_host_draining_and_preserves_transient_auth_retries', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'host_draining' }), { status: 503 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'host_draining' }), { status: 503 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            status: 'completed',
            response: 'delivered on attempt 3',
          }),
          { status: 200 }
        )
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = new RPCClient('http://mcp-host.test', {
      sleep: async () => undefined,
      drainRetryBaseDelayMs: 5,
      drainRetryMaxMs: 500,
    })

    const msg: Message = {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      content: 'after ingest',
      timestamp: new Date(),
      messageId: 'm-drain',
      channelAttachmentIds: ['att-1'],
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U1',
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: 'slack:T1:C1:m-drain',
      },
    }

    const res = await client.sendMessage(msg)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(res).toMatchObject({ success: true, response: 'delivered on attempt 3' })

    // Exhausted 503 host_draining delivers user-visible error AND does NOT permanently cache dedupe
    const adapter = makeStubAdapter('slack')
    const rpc = makeRpc({
      sendMessage: vi
        .fn()
        .mockResolvedValueOnce({
          success: false,
          error: {
            code: 'host_draining',
            message: 'Host is restarting',
            retryable: true,
            provider: 'mcp-host',
          },
        })
        .mockResolvedValueOnce({
          success: true,
          status: 'completed' as const,
          response: 'recovered!',
        }),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    await reader.handleMessages([msg])
    expect(adapter.sendMessage).toHaveBeenCalledWith(
      'C1',
      "I couldn't confirm that this request started. Please wait a few minutes before sending it again.",
      undefined,
      undefined,
      undefined
    )

    // Replay of the exact same event succeeds because retryable failure was not cached in processedProviderEvents
    await reader.handleMessages([msg])
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(adapter.sendMessage).toHaveBeenCalledWith('C1', 'recovered!', undefined, undefined, {
      slackMarkdown: 'recovered!',
    })
  })

  it('S69 · fails_closed_on_404_ingest_during_rolling_upgrade', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 }))
    )

    const client = new RPCClient('http://mcp-host.test', { sleep: async () => undefined })
    const sendMessageSpy = vi.spyOn(client, 'sendMessage')
    vi.spyOn(client, 'authorizeProviderMessage').mockResolvedValue({ authorized: true })

    const adapter = makeStubAdapter('slack')
    const reader = new ChannelReader({
      rpcClient: client,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    await reader.handleMessages([
      {
        channelType: 'slack',
        channelId: 'C1',
        sender: 'U1',
        content: 'caption that must NOT be sent without files',
        timestamp: new Date(),
        messageId: 'm-upgrade',
        attachments: [sampleDescriptor('F1')],
        providerIdentity: {
          medium: 'slack',
          providerUserId: 'U1',
          providerWorkspaceId: 'T1',
          providerChannelId: 'C1',
          providerEventId: 'slack:T1:C1:m-upgrade',
        },
      },
    ])

    // ZERO /v1/runtime/messages calls; 1 explicit upgrade-in-progress notice delivered to user
    expect(sendMessageSpy).not.toHaveBeenCalled()
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('host_attachment_ingest_unsupported'),
      undefined,
      undefined,
      undefined
    )
  })

  it('S81 · returns_error_reason_on_authorize_http_5xx_and_allows_retry', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }))
      .mockRejectedValueOnce(new Error('read ECONNRESET'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ authorized: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ authorized: false, reason: 'unresolved' }), { status: 200 })
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = new RPCClient('http://mcp-host.test', { sleep: async () => undefined })
    const identity = {
      medium: 'slack' as const,
      providerUserId: 'U1',
      providerWorkspaceId: 'T1',
      providerChannelId: 'C1',
      providerEventId: 'slack:T1:C1:Ev503',
    }

    // Case A (HTTP 503) & Case B (ECONNRESET) both return explicit reason: 'error'
    expect(await client.authorizeProviderMessage(identity, null)).toEqual({
      authorized: false,
      reason: 'error',
    })
    expect(await client.authorizeProviderMessage(identity, null)).toEqual({
      authorized: false,
      reason: 'error',
    })

    // Full ChannelReader retry check: transient error does NOT cache processedProviderEvents,
    // so redelivery succeeds end-to-end; unresolved DOES cache processedProviderEvents.
    const adapter = makeStubAdapter('slack')
    const rpc = makeRpc({
      authorizeProviderMessage: vi
        .fn()
        .mockResolvedValueOnce({ authorized: false, reason: 'error' })
        .mockResolvedValueOnce({ authorized: true })
        .mockResolvedValueOnce({ authorized: false, reason: 'unresolved' }),
    })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([['slack', adapter]]),
    })

    const msg: Message = {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      content: 'retry me',
      timestamp: new Date(),
      messageId: 'm-503',
      attachments: [sampleDescriptor('F1')],
      providerIdentity: identity,
    }

    await reader.handleMessages([msg])
    expect(rpc.ingestChannelAttachment).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()

    // Redelivery succeeds after recovery
    await reader.handleMessages([msg])
    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)

    // Unresolved event IS cached so duplicate redelivery does not re-authorize
    const unresolvedMsg: Message = {
      ...msg,
      messageId: 'm-unres',
      providerIdentity: { ...identity, providerEventId: 'slack:T1:C1:EvUnres' },
    }
    await reader.handleMessages([unresolvedMsg, unresolvedMsg])
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(3)
  })

  it('S84 · renders_the_revoked_task_result_at_onSuspended_without_fallback_prompt', async () => {
    const runCase = async (
      taskId: string,
      taskResult: Awaited<
        ReturnType<NonNullable<ChannelReaderOptions['rpcClient']>['getTaskResult']>
      >
    ) => {
      streamControl.calls.length = 0
      const adapter = makeStubAdapter('telegram')
      const rpc = makeRpc({
        sendMessage: vi.fn(async () => ({
          success: true,
          status: 'pending' as const,
          taskId,
        })),
        getTaskResult: vi.fn(async () => taskResult),
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([['telegram', adapter]]),
      })

      await reader.handleMessages([
        {
          channelType: 'telegram',
          channelId: '111222',
          sender: '123456',
          content: 'save file',
          timestamp: new Date(),
          messageId: `msg-${taskId}`,
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerWorkspaceId: null,
            providerChannelId: '111222',
            providerEventId: `telegram:111222:${taskId}`,
          },
        },
      ])

      const stream = streamControl.calls[0]!
      await stream.onSuspended({
        taskId,
        requestId: `req-${taskId}`,
        toolName: 'clerum__gfs_save_attachment',
        displayName: 'Save Attachment',
        reason: 'approval_required',
      })

      const pendingApprovals = (reader as unknown as { pendingApprovals: Map<string, unknown> })
        .pendingApprovals

      return {
        editCalls: vi.mocked(adapter.editMessage).mock.calls,
        pendingSize: pendingApprovals.size,
        streamClosed: stream.close.mock.calls.length,
        fetches: vi.mocked(rpc.getTaskResult).mock.calls.length,
      }
    }

    // D22-T3 (a). Case A: approval_identity_revoked -> the run error text is rendered once,
    // the stream is closed, no prompt, 0 pendingApprovals. Witness: one read.
    const caseA = await runCase('t-revoked', {
      success: false,
      status: 'completed',
      error: {
        code: 'approval_identity_revoked',
        message: 'Revoked',
        retryable: false,
        provider: 'mcp-host',
      },
    })
    expect(caseA.fetches).toBe(1)
    expect(caseA.editCalls).toHaveLength(1)
    expect(caseA.editCalls[0]?.[2]).toBe(runErrorText(false))
    expect(caseA.pendingSize).toBe(0)
    expect(caseA.streamClosed).toBe(1)

    // Case B: approval_identity_mismatch -> the same.
    const caseB = await runCase('t-mismatch', {
      success: false,
      error: {
        code: 'approval_identity_mismatch',
        message: 'Mismatch',
        retryable: false,
        provider: 'mcp-host',
      },
    })
    expect(caseB.fetches).toBe(1)
    expect(caseB.editCalls).toHaveLength(1)
    expect(caseB.editCalls[0]?.[2]).toBe(runErrorText(false))
    expect(caseB.pendingSize).toBe(0)
    expect(caseB.streamClosed).toBe(1)

    // Liveness witness (Case C): `{ success: true, status: 'pending' }` micro-race still delivers fallback prompt
    const caseC = await runCase('t-pending', {
      success: true,
      status: 'pending',
    })
    expect(caseC.editCalls).toHaveLength(1)
    // The fallback prompt names the tool by the event's display name.
    expect(String(caseC.editCalls[0]?.[2])).toContain('Save Attachment')
    expect(caseC.pendingSize).toBe(1)
    expect(caseC.streamClosed).toBe(0)
  })

  it('T-BR16 · defaults channelAttachmentMaxBytes to 11 MiB and clamps to [1, 20 MiB]', () => {
    expect(DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES).toBe(11_534_336)
    if (!process.env.CLERUM_CHANNEL_ATTACHMENT_MAX_BYTES) {
      expect(config.channelAttachmentMaxBytes).toBe(11_534_336)
    }
    expect(clampChannelAttachmentMaxBytes(undefined)).toBe(11_534_336)
    expect(clampChannelAttachmentMaxBytes(50_000_000)).toBe(20_971_520)
    expect(clampChannelAttachmentMaxBytes(0)).toBe(1)
    expect(clampChannelAttachmentMaxBytes(-5)).toBe(1)
    expect(clampChannelAttachmentMaxBytes(4096)).toBe(4096)
  })

  it('T-BR24 · RPCClient.sendMessage preserves structured 503 MessageResponse while still throwing plain 503', async () => {
    const structured503 = {
      success: false,
      error: {
        code: 'CHANNEL_IDENTITY_CHECK_UNAVAILABLE',
        message: 'Identity service temporarily unavailable',
        retryable: true,
        provider: 'mcp-host',
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(structured503), { status: 503 }))
      .mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'host_draining' }), { status: 503 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, status: 'completed', response: 'after drain' }),
          { status: 200 }
        )
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = new RPCClient('http://mcp-host.test', {
      sleep: async () => undefined,
      drainRetryBaseDelayMs: 5,
      drainRetryMaxMs: 500,
    })

    const msg: Message = {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      content: 'hello',
      timestamp: new Date(),
      messageId: 'm-503-struct',
    }

    // 1. Structured 503 returned intact with CHANNEL_IDENTITY_CHECK_UNAVAILABLE
    const resStruct = await client.sendMessage(msg)
    expect(resStruct).toEqual(structured503)

    // 2. Liveness witness: plain-text 503 still maps to LLM_API_CALL_FAILED
    const resPlain = await client.sendMessage(msg)
    expect(resPlain.success).toBe(false)
    expect(resPlain.error?.code).toBe('LLM_API_CALL_FAILED')

    // 3. Liveness witness: host_draining 503 still retries
    const resDrain = await client.sendMessage(msg)
    expect(resDrain).toMatchObject({ success: true, response: 'after drain' })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('T-BR26 · ChannelReader.restart drains active conversation queues before shutdownAdapters and bounds wedged queues', async () => {
    const savedDevMode = config.devMode
    config.devMode = false
    try {
      // Part 1: active queue drains before adapter disconnect
      const events: string[] = []
      let releaseTask!: () => void
      const taskGate = new Promise<void>(resolve => {
        releaseTask = resolve
      })

      const adapter = makeStubAdapter('slack', {
        disconnect: vi.fn(async () => {
          events.push('adapter:disconnect')
        }),
      })
      const rpc = makeRpc({
        authorizeProviderMessage: vi.fn(async () => {
          events.push('queue:start')
          await taskGate
          events.push('queue:done')
          return { authorized: true }
        }),
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
        channels: [SLACK_CC],
        credentialsResolver: { resolve: vi.fn(async () => SLACK_CC_CREDENTIALS) },
      })
      ;(reader as unknown as { watcher: { getChannels: () => unknown[] } }).watcher = {
        getChannels: vi.fn(() => []),
      }
      // Bind SLACK_CC to the injected adapter, as the production adapter pass does.
      await reader.initializeAdapters(slackCcResolved())

      const handoff: SlackMessageHandoff = {
        kind: 'slack.message',
        mentionedTargetBot: false,
        content: 'in-flight work',
        providerUserId: 'U1',
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: 'slack:T1:C1:EvRestart1',
        providerMessageTs: '1700.1',
        slackEventKind: 'event_callback',
        providerTarget: PROVIDER_TARGET,
      }
      expect(await reader.handleSlackHandoff(handoff)).toEqual({ ok: true })
      // Wait for queue worker to enter authorizeProviderMessage
      await vi.waitFor(() => expect(events).toEqual(['queue:start']))

      const restartPromise = reader.restart()
      // Give microtasks a turn; disconnect MUST NOT have run while queue is active
      await Promise.resolve()
      await Promise.resolve()
      expect(adapter.disconnect).not.toHaveBeenCalled()

      // Release active task -> queue finishes, then disconnect runs, restart resolves
      releaseTask()
      await restartPromise
      expect(events).toEqual(['queue:start', 'queue:done', 'adapter:disconnect'])

      // Part 2: wedged queue bounds at RESTART_QUEUE_DRAIN_TIMEOUT_MS and proceeds to disconnect
      vi.useFakeTimers()
      const wedgedAdapter = makeStubAdapter('slack')
      const wedgedRpc = makeRpc({
        authorizeProviderMessage: vi.fn(
          () => new Promise<{ authorized: boolean }>(() => undefined)
        ),
      })
      const wedgedReader = new ChannelReader({
        rpcClient: wedgedRpc,
        notificationDeliveryClient: null,
        adapters: new Map([[SLACK_CC_ADAPTER_KEY, wedgedAdapter]]),
        channels: [SLACK_CC],
        credentialsResolver: { resolve: vi.fn(async () => SLACK_CC_CREDENTIALS) },
      })
      ;(wedgedReader as unknown as { watcher: { getChannels: () => unknown[] } }).watcher = {
        getChannels: vi.fn(() => []),
      }
      await wedgedReader.initializeAdapters(slackCcResolved())

      await wedgedReader.handleSlackHandoff({
        ...handoff,
        providerEventId: 'slack:T1:C1:EvRestartWedged',
        providerMessageTs: '1700.2',
      })

      let restarted = false
      const wedgedRestart = wedgedReader.restart().then(() => {
        restarted = true
      })

      await vi.advanceTimersByTimeAsync(RESTART_QUEUE_DRAIN_TIMEOUT_MS - 100)
      expect(restarted).toBe(false)
      expect(wedgedAdapter.disconnect).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(100)
      await wedgedRestart
      expect(restarted).toBe(true)
      expect(wedgedAdapter.disconnect).toHaveBeenCalledTimes(1)
      vi.useRealTimers()
    } finally {
      config.devMode = savedDevMode
    }
  })

  it('T-M4-b restart variant · restart() warns timed_out when a queue job is stuck (R1-M4, R314)', async () => {
    const savedDevMode = config.devMode
    config.devMode = false
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const adapter = makeStubAdapter('slack')
      const authorize = vi.fn(() => new Promise<{ authorized: boolean }>(() => undefined))
      const reader = new ChannelReader({
        rpcClient: makeRpc({ authorizeProviderMessage: authorize }),
        notificationDeliveryClient: null,
        adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
        channels: [SLACK_CC],
        credentialsResolver: { resolve: vi.fn(async () => SLACK_CC_CREDENTIALS) },
      })
      ;(reader as unknown as { watcher: { getChannels: () => unknown[] } }).watcher = {
        getChannels: vi.fn(() => []),
      }
      await reader.initializeAdapters(slackCcResolved())
      expect(
        await reader.handleSlackHandoff({
          kind: 'slack.message',
          mentionedTargetBot: false,
          content: 'stuck work',
          providerUserId: 'U1',
          providerWorkspaceId: 'T1',
          providerChannelId: 'C1',
          providerEventId: 'slack:T1:C1:EvRestartWarn',
          providerMessageTs: '1700.3',
          slackEventKind: 'event_callback',
          providerTarget: PROVIDER_TARGET,
        })
      ).toEqual({ ok: true })
      await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(1))

      const restart = reader.restart()
      await vi.advanceTimersByTimeAsync(RESTART_QUEUE_DRAIN_TIMEOUT_MS)
      await restart

      expect(adapter.disconnect).toHaveBeenCalledTimes(1)
      expect(
        warn.mock.calls.some(
          call =>
            typeof call[0] === 'string' &&
            call[0].includes('timed_out') &&
            call[0].includes('1 queue(s)')
        )
      ).toBe(true)
    } finally {
      vi.useRealTimers()
      config.devMode = savedDevMode
    }
  })

  it('BR-T7 · covers readBoundedResponseBytes, 429 queue saturation recovery, and loopback handoff server', async () => {
    // Part 1: readBoundedResponseBytes
    // 1a. Content-Length overflow cancels stream without reading chunks
    let clCancelled = false
    let clPulls = 0
    const clStream = new ReadableStream<Uint8Array>({
      pull() {
        clPulls += 1
      },
      cancel() {
        clCancelled = true
      },
    })
    const clRes = await readBoundedResponseBytes(
      new Response(clStream, { status: 200, headers: { 'content-length': '100' } }),
      32
    )
    expect(clRes).toMatchObject({ ok: false, code: 'file_too_large', retryable: false })
    expect(clCancelled).toBe(true)
    expect(clPulls).toBe(0)

    // 1b. Chunked stream overflow (no Content-Length) cancels reader
    let chunkedCancelled = false
    let chunkIndex = 0
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunkIndex += 1
        controller.enqueue(new Uint8Array(10).fill(65))
      },
      cancel() {
        chunkedCancelled = true
      },
    })
    const chunkedRes = await readBoundedResponseBytes(
      new Response(chunkedStream, { status: 200 }),
      16
    )
    expect(chunkedRes).toMatchObject({ ok: false, code: 'file_too_large', retryable: false })
    expect(chunkedCancelled).toBe(true)
    expect(chunkIndex).toBe(2)

    // 1c. Liveness witness: valid stream within limit returns exact bytes
    const validStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('hello '))
        controller.enqueue(Buffer.from('world'))
        controller.close()
      },
    })
    const validRes = await readBoundedResponseBytes(new Response(validStream, { status: 200 }), 16)
    expect(validRes).toEqual({ ok: true, bytes: Buffer.from('hello world') })

    // Part 2: 429 conversation_queue_saturated + drain recovery witness
    const savedMaxDepth = config.perConversationQueueMaxDepth
    config.perConversationQueueMaxDepth = 2
    try {
      let releaseFirst!: () => void
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve
      })
      const adapter = makeStubAdapter('slack')
      let authCalls = 0
      const rpc = makeRpc({
        authorizeProviderMessage: vi.fn(async () => {
          authCalls += 1
          if (authCalls === 1) await firstGate
          return { authorized: true }
        }),
      })
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
        channels: [SLACK_CC],
      })
      await reader.initializeAdapters(slackCcResolved())
      const makeHandoff = (idx: number): SlackMessageHandoff => ({
        kind: 'slack.message',
        mentionedTargetBot: false,
        content: `msg-${idx}`,
        providerUserId: 'U1',
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: `slack:T1:C1:EvSat${idx}`,
        providerMessageTs: `1700.${idx}`,
        slackEventKind: 'event_callback',
        providerTarget: PROVIDER_TARGET,
      })

      expect(await reader.handleSlackHandoff(makeHandoff(1))).toEqual({ ok: true })
      expect(await reader.handleSlackHandoff(makeHandoff(2))).toEqual({ ok: true })
      // 3rd exceeds maxDepth=2 -> 429 conversation_queue_saturated
      expect(await reader.handleSlackHandoff(makeHandoff(3))).toEqual({
        ok: false,
        status: 429,
        error: 'conversation_queue_saturated',
      })

      // Drain recovery witness: after draining, enqueueing succeeds again
      releaseFirst()
      await reader.flushConversationQueues()
      expect(await reader.handleSlackHandoff(makeHandoff(4))).toEqual({ ok: true })
      await reader.flushConversationQueues()
      expect(rpc.sendMessage).toHaveBeenCalledTimes(3)
    } finally {
      config.perConversationQueueMaxDepth = savedMaxDepth
    }

    // Part 3: Real HTTP loopback createChannelReaderHandoffServer
    const slackAdapter = makeStubAdapter('slack')
    const teamsAdapter = makeStubAdapter('teams')
    const rpc = makeRpc()
    const teamsCc = adapterTestChannel('teams', 'teams-cc')
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map<string, ChannelAdapter>([
        [SLACK_CC_ADAPTER_KEY, slackAdapter],
        [channelAdapterKey('teams', teamsCc), teamsAdapter],
      ]),
      channels: [SLACK_CC, teamsCc],
    })
    await reader.initializeAdapters(channelCredentials([SLACK_CC, teamsCc]))
    const server = createChannelReaderHandoffServer(reader, 'handoff-secret-token')
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const healthRes = await fetch(`${baseUrl}/health`)
      expect(healthRes.status).toBe(200)
      expect(await healthRes.json()).toEqual({ ok: true })

      // 401 on wrong/missing bearer token
      const unauthRes = await fetch(`${baseUrl}/internal/slack/handoff`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
        body: JSON.stringify({ kind: 'slack.message' }),
      })
      expect(unauthRes.status).toBe(401)

      // 400 unsupported_handoff_kind
      const unsupportedRes = await fetch(`${baseUrl}/internal/slack/handoff`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer handoff-secret-token',
        },
        body: JSON.stringify({ kind: 'slack.unknown.v99' }),
      })
      expect(unsupportedRes.status).toBe(400)
      expect(await unsupportedRes.json()).toEqual({ ok: false, error: 'unsupported_handoff_kind' })

      // 200 slack.attachment-message.v1
      const slackPayload: SlackMessageHandoff = {
        kind: 'slack.attachment-message.v1',
        mentionedTargetBot: false,
        content: 'slack file',
        providerUserId: 'U1',
        providerWorkspaceId: 'T1',
        providerChannelId: 'C1',
        providerEventId: 'slack:T1:C1:EvHttpSlack',
        providerMessageTs: '1700.100',
        slackEventKind: 'event_callback',
        attachments: [sampleDescriptor('F_HTTP_SLACK')],
        providerTarget: PROVIDER_TARGET,
      }
      const slackRes = await fetch(`${baseUrl}/internal/slack/handoff`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer handoff-secret-token',
        },
        body: JSON.stringify(slackPayload),
      })
      expect(slackRes.status).toBe(200)
      expect(await slackRes.json()).toEqual({ ok: true })

      // 200 teams.attachment-message.v1
      const teamsPayload: TeamsMessageHandoff = {
        kind: 'teams.attachment-message.v1',
        content: 'teams file',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'a:personal-http',
        providerConversationId: 'a:personal-http',
        providerReplyToMessageId: 'act-http-1',
        providerChannelType: 'personal',
        providerEventId: 'teams:tenant-1:a:personal-http:act-http-1',
        providerMessageId: 'act-http-1',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        attachments: [
          {
            providerAttachmentId: 'sp-http-1',
            filename: 'spec.pdf',
            declaredMediaType: 'application/pdf',
            reportedSizeBytes: 16,
            downloadRef: {
              provider: 'teams',
              mode: 'file_download_info',
              downloadUrl: 'https://contoso.sharepoint.com/spec.pdf',
            },
          },
        ],
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-cc',
        },
      }
      const teamsRes = await fetch(`${baseUrl}/internal/teams/handoff`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer handoff-secret-token',
        },
        body: JSON.stringify(teamsPayload),
      })
      expect(teamsRes.status).toBe(200)
      expect(await teamsRes.json()).toEqual({ ok: true })

      await reader.flushConversationQueues()
      expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(2)
      expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('ChannelReader conversation queue saturation: notice, total bound, one notice per episode (X720-X723)', () => {
  const SATURATED = { ok: false, status: 429, error: 'conversation_queue_saturated' }

  async function withQueueBounds(depth: number, total: number, run: () => Promise<void>) {
    const saved = {
      depth: config.perConversationQueueMaxDepth,
      total: config.conversationQueueMaxTotal,
    }
    config.perConversationQueueMaxDepth = depth
    config.conversationQueueMaxTotal = total
    try {
      await run()
    } finally {
      config.perConversationQueueMaxDepth = saved.depth
      config.conversationQueueMaxTotal = saved.total
    }
  }

  /**
   * authorizeProviderMessage that holds the events named in `hold` at a deferred
   * gate, so a held job sends no status bubble or reply until it is released.
   */
  function gatedAuthorization() {
    const held = new Set<string>()
    const gates = new Map<string, () => void>()
    const entered: string[] = []
    const authorizeProviderMessage = vi.fn(async (identity: { providerEventId?: string }) => {
      const eventId = identity.providerEventId ?? ''
      entered.push(eventId)
      if (held.has(eventId)) {
        await new Promise<void>(resolve => gates.set(eventId, resolve))
      }
      return { authorized: true }
    })
    return {
      authorizeProviderMessage,
      entered,
      hold(eventId: string) {
        held.add(eventId)
      },
      async waitEntered(eventId: string) {
        await vi.waitFor(() => expect(gates.has(eventId)).toBe(true))
      },
      release(eventId: string) {
        const resolve = gates.get(eventId)
        if (!resolve) throw new Error(`gate ${eventId} was never entered`)
        gates.delete(eventId)
        held.delete(eventId)
        resolve()
      },
      /** Open every gate, and stop holding events whose jobs are still queued. */
      releaseAll() {
        held.clear()
        for (const eventId of [...gates.keys()]) this.release(eventId)
      },
    }
  }

  function noticeCalls(adapter: ChannelAdapter) {
    return vi
      .mocked(adapter.sendMessage)
      .mock.calls.filter(call => call[1] === CONVERSATION_QUEUE_FULL_NOTICE)
  }

  function noticeChannels(adapter: ChannelAdapter): string[] {
    return noticeCalls(adapter).map(call => String(call[0]))
  }

  function queueInternals(reader: ChannelReader) {
    return reader as unknown as {
      conversationQueues: Map<string, { queue: unknown[]; running: boolean }>
      totalSaturationNotifiedKeys: Set<string>
    }
  }

  let slackSeq = 0
  /** A Slack message handoff; one conversation key per channel (same sender). */
  function slackHandoff(
    channel: string,
    overrides: Partial<SlackMessageHandoff> = {}
  ): SlackMessageHandoff {
    slackSeq += 1
    return {
      kind: 'slack.message',
      mentionedTargetBot: overrides.mentionedTargetBot ?? false,
      content: `message ${slackSeq} in ${channel}`,
      providerUserId: 'U1',
      providerWorkspaceId: 'T1',
      providerChannelId: channel,
      providerEventId: `slack:T1:${channel}:EvQs${slackSeq}`,
      providerMessageTs: `1700.${1000 + slackSeq}`,
      slackEventKind: 'event_callback',
      providerTarget: PROVIDER_TARGET,
      ...overrides,
    }
  }

  async function slackHarness(channels: CommunicationChannelCRD[] = [SLACK_CC]) {
    const gate = gatedAuthorization()
    const adapter = makeStubAdapter('slack')
    const rpc = makeRpc({ authorizeProviderMessage: gate.authorizeProviderMessage })
    const reader = new ChannelReader({
      rpcClient: rpc,
      notificationDeliveryClient: null,
      adapters: new Map([[SLACK_CC_ADAPTER_KEY, adapter]]),
      channels,
    })
    await reader.initializeAdapters(slackCcResolved())
    /** Enqueue a Slack handoff whose job is held at authorizeProviderMessage. */
    async function enqueueHeld(handoff: SlackMessageHandoff) {
      gate.hold(handoff.providerEventId)
      const result = await reader.handleSlackHandoff(handoff)
      return result
    }
    return { gate, adapter, rpc, reader, enqueueHeld }
  }

  async function finish(h: { gate: ReturnType<typeof gatedAuthorization>; reader: ChannelReader }) {
    h.gate.releaseAll()
    await h.reader.flushConversationQueues()
    expect(queueInternals(h.reader).conversationQueues.size).toBe(0)
  }

  async function waitQueueCount(reader: ChannelReader, count: number) {
    await vi.waitFor(() => expect(queueInternals(reader).conversationQueues.size).toBe(count))
  }

  function exhaustionWarns(warn: { mock: { calls: unknown[][] } }) {
    return warn.mock.calls.filter(call =>
      String(call[0]).includes('Conversation FIFO saturation notices exhausted for this episode')
    ).length
  }

  it('T-A2-a · a Slack message refused by a full conversation queue gets the notice in the channel', async () => {
    await withQueueBounds(1, 256, async () => {
      const h = await slackHarness()
      const first = slackHandoff('C1')
      expect(await h.enqueueHeld(first)).toEqual({ ok: true })
      await h.gate.waitEntered(first.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('C1'))).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toEqual([
        ['C1', CONVERSATION_QUEUE_FULL_NOTICE, undefined, undefined, undefined],
      ])
      // Witness: the held first job entered authorization and sent nothing else.
      expect(h.gate.entered).toEqual([first.providerEventId])
      expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1)
      await finish(h)
    })
  })

  it('T-A2-a · a Slack thread message refused by a full queue gets the notice in the thread', async () => {
    await withQueueBounds(1, 256, async () => {
      const h = await slackHarness([
        {
          name: PROVIDER_TARGET.communicationChannelName,
          namespace: PROVIDER_TARGET.communicationChannelNamespace,
          spec: {
            hostRef: 'test-host',
            slackSettings: { workspaceId: 'T1', replyInThreads: true },
          },
        },
      ])
      const thread = { threadTs: '1700.500', responseThreadTs: '1700.500' }
      const first = slackHandoff('C1', thread)
      expect(await h.enqueueHeld(first)).toEqual({ ok: true })
      await h.gate.waitEntered(first.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('C1', thread))).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toEqual([
        ['C1', CONVERSATION_QUEUE_FULL_NOTICE, '1700.500', undefined, undefined],
      ])
      expect(h.gate.entered).toEqual([first.providerEventId])
      await finish(h)
    })
  })

  it('T-A2-a · a Slack button click (block_actions) refused by a full queue gets the same notice', async () => {
    await withQueueBounds(1, 256, async () => {
      const h = await slackHarness()
      const first = slackHandoff('C1')
      expect(await h.enqueueHeld(first)).toEqual({ ok: true })
      await h.gate.waitEntered(first.providerEventId)
      const click = slackHandoff('C1', {
        content: 'tool:a:AAAAAAAAAAAAAAAA',
        slackEventKind: 'block_actions',
        responseThreadTs: '1700.600',
      })
      expect(await h.reader.handleSlackHandoff(click)).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toHaveLength(1)
      expect(noticeCalls(h.adapter)[0]?.[1]).toBe(CONVERSATION_QUEUE_FULL_NOTICE)
      expect(h.gate.entered).toEqual([first.providerEventId])
      await finish(h)
    })
  })

  function teamsHandoff(activity: string, content: string): TeamsMessageHandoff {
    return {
      kind: 'teams.message',
      content,
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: '19:chat-1@thread.v2',
      providerConversationId: '19:chat-1@thread.v2',
      providerChannelType: 'personal',
      providerEventId: `teams:tenant-1:chat-1:${activity}`,
      providerMessageId: activity,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-cc',
      },
    }
  }

  for (const [label, content] of [
    ['message', 'second message'],
    ['tool-approval action', 'tool:a:BBBBBBBBBBBBBBBB'],
  ] as const) {
    it(`T-A2-b · a Teams ${label} refused by a full conversation queue gets the notice`, async () => {
      await withQueueBounds(1, 256, async () => {
        const gate = gatedAuthorization()
        const adapter = makeStubAdapter('teams')
        const rpc = makeRpc({ authorizeProviderMessage: gate.authorizeProviderMessage })
        const teamsCc = adapterTestChannel('teams', 'teams-cc')
        const reader = new ChannelReader({
          rpcClient: rpc,
          notificationDeliveryClient: null,
          adapters: new Map([[channelAdapterKey('teams', teamsCc), adapter]]),
          channels: [teamsCc],
        })
        await reader.initializeAdapters(channelCredentials([teamsCc]))
        const first = teamsHandoff('activity-1', 'first message')
        gate.hold(first.providerEventId)
        expect(await reader.handleTeamsHandoff(first)).toEqual({ ok: true })
        await gate.waitEntered(first.providerEventId)
        expect(await reader.handleTeamsHandoff(teamsHandoff('activity-2', content))).toEqual(
          SATURATED
        )
        expect(noticeCalls(adapter)).toHaveLength(1)
        expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
        // Witness: the held first job entered authorization.
        expect(gate.entered).toEqual([first.providerEventId])
        await finish({ gate, reader })
      })
    })
  }

  it('T-A2-c · a message accepted below both bounds gets no notice', async () => {
    await withQueueBounds(2, 256, async () => {
      const h = await slackHarness()
      expect(await h.reader.handleSlackHandoff(slackHandoff('C1'))).toEqual({ ok: true })
      await h.reader.flushConversationQueues()
      // Witness: the job ran to mcp-host and replied.
      expect(h.rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(h.adapter.sendMessage).toHaveBeenCalled()
      expect(noticeCalls(h.adapter)).toHaveLength(0)
    })
  })

  it('T-M2-b · a Telegram message refused by a full queue gets the notice once and no pollCycle reply', async () => {
    await withQueueBounds(1, 256, async () => {
      const telegramMessage = (messageId: string): Message => ({
        channelType: 'telegram',
        channelId: 'chat-A',
        sender: '111',
        content: `message ${messageId}`,
        timestamp: new Date(),
        messageId,
        providerIdentity: {
          medium: 'telegram',
          providerUserId: '111',
          providerChannelId: 'chat-A',
          providerEventId: `telegram:chat-A:${messageId}`,
          // The Telegram adapter stamps the provider target pollCycle passes it.
          providerTarget: {
            hostRef: 'test-host',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'telegram-cc',
          },
        },
      })
      const first = telegramMessage('601')
      const second = telegramMessage('602')
      const gate = gatedAuthorization()
      gate.hold('telegram:chat-A:601')
      const adapter = makeStubAdapter('telegram', {
        fetchMessages: vi.fn(async (channelId: string) =>
          channelId === 'chat-A' ? [first, second] : []
        ),
      })
      const rpc = makeRpc({ authorizeProviderMessage: gate.authorizeProviderMessage })
      const telegramCc: CommunicationChannelCRD = {
        name: 'telegram-cc',
        namespace: 'channels',
        spec: {
          hostRef: 'test-host',
          telegram: [{ channelId: 'chat-A', chatType: 'private', userIds: ['111'] }],
        },
      }
      const reader = new ChannelReader({
        rpcClient: rpc,
        notificationDeliveryClient: null,
        adapters: new Map([[channelAdapterKey('telegram', telegramCc), adapter]]),
        channels: [telegramCc],
      })
      await reader.initializeAdapters(channelCredentials([telegramCc]))

      await reader.pollCycle()
      await gate.waitEntered('telegram:chat-A:601')

      expect(noticeCalls(adapter)).toHaveLength(1)
      expect(noticeCalls(adapter)[0]?.[0]).toBe('chat-A')
      // pollCycle sends no other reply for the refused message.
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      // Witness: the cycle ran its cron delivery and the first job entered.
      expect(rpc.getCronResults).toHaveBeenCalledTimes(1)
      expect(gate.entered).toEqual(['telegram:chat-A:601'])
      await finish({ gate, reader })
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    })
  })

  it('T-A4-a · one notice per conversation per episode; a new episode notifies again', async () => {
    await withQueueBounds(1, 256, async () => {
      const h = await slackHarness()
      const first = slackHandoff('C1')
      expect(await h.enqueueHeld(first)).toEqual({ ok: true })
      await h.gate.waitEntered(first.providerEventId)
      const post = slackHandoff('C1')
      const twin = slackHandoff('C1', { providerMessageTs: post.providerMessageTs })
      expect(await h.reader.handleSlackHandoff(post)).toEqual(SATURATED)
      expect(await h.reader.handleSlackHandoff(twin)).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toHaveLength(1)

      h.gate.release(first.providerEventId)
      await h.reader.flushConversationQueues()
      expect(queueInternals(h.reader).conversationQueues.size).toBe(0)

      const next = slackHandoff('C1')
      expect(await h.enqueueHeld(next)).toEqual({ ok: true })
      await h.gate.waitEntered(next.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('C1'))).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toHaveLength(2)
      // Witness: both held first jobs entered authorization.
      expect(h.gate.entered).toContain(first.providerEventId)
      expect(h.gate.entered).toContain(next.providerEventId)
      await finish(h)
    })
  })

  /** b1 setup: depth 1, total 2; A and B each hold a first job (sum 2). */
  async function totalSaturatedByAandB() {
    const h = await slackHarness()
    const a = slackHandoff('CA')
    const b = slackHandoff('CB')
    expect(await h.enqueueHeld(a)).toEqual({ ok: true })
    expect(await h.enqueueHeld(b)).toEqual({ ok: true })
    await h.gate.waitEntered(a.providerEventId)
    await h.gate.waitEntered(b.providerEventId)
    return { ...h, a, b }
  }

  /** b1 steps: C notified, C again silent, D notified, E silent with the exhaustion warn. */
  async function runB1(h: Awaited<ReturnType<typeof totalSaturatedByAandB>>) {
    const warn = vi.spyOn(console, 'warn')
    expect(await h.reader.handleSlackHandoff(slackHandoff('CC'))).toEqual(SATURATED)
    expect(noticeChannels(h.adapter)).toEqual(['CC'])
    expect(await h.reader.handleSlackHandoff(slackHandoff('CC'))).toEqual(SATURATED)
    expect(noticeChannels(h.adapter)).toEqual(['CC'])
    expect(await h.reader.handleSlackHandoff(slackHandoff('CD'))).toEqual(SATURATED)
    expect(noticeChannels(h.adapter)).toEqual(['CC', 'CD'])
    expect(exhaustionWarns(warn)).toBe(0)
    expect(await h.reader.handleSlackHandoff(slackHandoff('CE'))).toEqual(SATURATED)
    expect(noticeChannels(h.adapter)).toEqual(['CC', 'CD'])
    expect(exhaustionWarns(warn)).toBe(1)
    return warn
  }

  it('T-A4-b b1 · total refusals notify each conversation once, at most total keys', async () => {
    await withQueueBounds(1, 2, async () => {
      const h = await totalSaturatedByAandB()
      await runB1(h)
      // Witness: both held jobs entered authorization; nothing else was enqueued.
      expect(h.gate.entered).toEqual([h.a.providerEventId, h.b.providerEventId])
      expect(queueInternals(h.reader).totalSaturationNotifiedKeys.size).toBe(2)
      await finish(h)
    })
  })

  it('T-A4-b b2 · a freed slot keeps the total episode: a notified key gets no second notice', async () => {
    await withQueueBounds(1, 2, async () => {
      const h = await totalSaturatedByAandB()
      const warn = await runB1(h)
      h.gate.release(h.a.providerEventId)
      await waitQueueCount(h.reader, 1)
      const x = slackHandoff('CX')
      expect(await h.enqueueHeld(x)).toEqual({ ok: true })
      await h.gate.waitEntered(x.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('CC'))).toEqual(SATURATED)
      expect(noticeChannels(h.adapter)).toEqual(['CC', 'CD'])
      expect(exhaustionWarns(warn)).toBe(1)
      await finish(h)
    })
  })

  it('T-A4-b b3 · the total episode ends when every queue drains; a notified key is told again', async () => {
    await withQueueBounds(1, 2, async () => {
      const h = await totalSaturatedByAandB()
      await runB1(h)
      h.gate.releaseAll()
      await h.reader.flushConversationQueues()
      expect(queueInternals(h.reader).totalSaturationNotifiedKeys.size).toBe(0)
      const a2 = slackHandoff('CA')
      const b2 = slackHandoff('CB')
      expect(await h.enqueueHeld(a2)).toEqual({ ok: true })
      expect(await h.enqueueHeld(b2)).toEqual({ ok: true })
      await h.gate.waitEntered(a2.providerEventId)
      await h.gate.waitEntered(b2.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('CC'))).toEqual(SATURATED)
      expect(noticeChannels(h.adapter)).toEqual(['CC', 'CD', 'CC'])
      await finish(h)
    })
  })

  it('T-A4-b b4 · a depth-notified key refused by the total in the same per-key episode gets no notice', async () => {
    await withQueueBounds(2, 2, async () => {
      const h = await slackHarness()
      const a1 = slackHandoff('CA')
      const a2 = slackHandoff('CA')
      expect(await h.enqueueHeld(a1)).toEqual({ ok: true })
      expect(await h.enqueueHeld(a2)).toEqual({ ok: true })
      await h.gate.waitEntered(a1.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('CA'))).toEqual(SATURATED)
      // Witness: the depth notice was sent.
      expect(noticeChannels(h.adapter)).toEqual(['CA'])

      h.gate.release(a1.providerEventId)
      await h.gate.waitEntered(a2.providerEventId)
      const b = slackHandoff('CB')
      expect(await h.enqueueHeld(b)).toEqual({ ok: true })
      await h.gate.waitEntered(b.providerEventId)
      expect(queueInternals(h.reader).totalSaturationNotifiedKeys.size).toBe(0)

      expect(await h.reader.handleSlackHandoff(slackHandoff('CA'))).toEqual(SATURATED)
      expect(noticeChannels(h.adapter)).toEqual(['CA'])
      await finish(h)
    })
  })

  it('T-A4-b b5 · a total-notified key later accepted gets a depth notice in its new per-key episode', async () => {
    await withQueueBounds(1, 2, async () => {
      const h = await totalSaturatedByAandB()
      expect(await h.reader.handleSlackHandoff(slackHandoff('CC'))).toEqual(SATURATED)
      expect(noticeChannels(h.adapter)).toEqual(['CC'])

      h.gate.release(h.a.providerEventId)
      await waitQueueCount(h.reader, 1)
      const c = slackHandoff('CC')
      expect(await h.enqueueHeld(c)).toEqual({ ok: true })
      // Witness: C's job entered.
      await h.gate.waitEntered(c.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('CC'))).toEqual(SATURATED)
      expect(noticeChannels(h.adapter)).toEqual(['CC', 'CC'])
      expect(queueInternals(h.reader).totalSaturationNotifiedKeys.size).toBe(1)
      await finish(h)
    })
  })

  it('T-A4-b b6 · a key notified by the total while it had a state gets no depth notice in that episode', async () => {
    await withQueueBounds(2, 2, async () => {
      const h = await slackHarness()
      const a1 = slackHandoff('CA')
      const b = slackHandoff('CB')
      expect(await h.enqueueHeld(a1)).toEqual({ ok: true })
      expect(await h.enqueueHeld(b)).toEqual({ ok: true })
      await h.gate.waitEntered(a1.providerEventId)
      await h.gate.waitEntered(b.providerEventId)
      expect(await h.reader.handleSlackHandoff(slackHandoff('CA'))).toEqual(SATURATED)
      // Witness: the total notice was sent.
      expect(noticeChannels(h.adapter)).toEqual(['CA'])

      h.gate.release(b.providerEventId)
      await waitQueueCount(h.reader, 1)
      const a3 = slackHandoff('CA')
      expect(await h.enqueueHeld(a3)).toEqual({ ok: true })
      // Witness: A's second job is queued behind the held first one.
      const [stateA] = [...queueInternals(h.reader).conversationQueues.values()]
      expect(stateA?.running).toBe(true)
      expect(stateA?.queue).toHaveLength(1)

      expect(await h.reader.handleSlackHandoff(slackHandoff('CA'))).toEqual(SATURATED)
      expect(noticeChannels(h.adapter)).toEqual(['CA'])
      await finish(h)
    })
  })

  it('T-A4-e · the refused twin of an accepted Slack post gets the notice and the post runs once', async () => {
    await withQueueBounds(2, 256, async () => {
      const h = await slackHarness()
      const first = slackHandoff('C1')
      expect(await h.enqueueHeld(first)).toEqual({ ok: true })
      await h.gate.waitEntered(first.providerEventId)
      const post = slackHandoff('C1', { content: 'post P' })
      const twin = slackHandoff('C1', {
        content: 'post P',
        providerMessageTs: post.providerMessageTs,
      })
      expect(await h.reader.handleSlackHandoff(post)).toEqual({ ok: true })
      expect(await h.reader.handleSlackHandoff(twin)).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toHaveLength(1)
      expect(noticeCalls(h.adapter)[0]?.[1]).toBe(CONVERSATION_QUEUE_FULL_NOTICE)

      h.gate.release(first.providerEventId)
      await h.reader.flushConversationQueues()
      const authorizedEvents = h.gate.entered
      expect(authorizedEvents.filter(id => id === post.providerEventId)).toHaveLength(1)
      expect(authorizedEvents.filter(id => id === twin.providerEventId)).toHaveLength(0)
      // Witness: both accepted jobs reached mcp-host, P once.
      expect(h.rpc.sendMessage).toHaveBeenCalledTimes(2)
    })
  })

  // S14 (R13): production twins share the Key (Slack redelivers the same
  // event id), so the accept mark answers the twin before the queue.
  it('T-A4-e (same Key) · the twin of an accepted Slack post is answered ok with no notice and no queue slot', async () => {
    await withQueueBounds(2, 256, async () => {
      const h = await slackHarness()
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const first = slackHandoff('C1')
      expect(await h.enqueueHeld(first)).toEqual({ ok: true })
      await h.gate.waitEntered(first.providerEventId)
      const post = slackHandoff('C1', { content: 'post P' })
      const twin = slackHandoff('C1', {
        content: 'post P',
        providerEventId: post.providerEventId,
        providerMessageTs: post.providerMessageTs,
      })
      expect(await h.reader.handleSlackHandoff(post)).toEqual({ ok: true })
      expect(await h.reader.handleSlackHandoff(twin)).toEqual({ ok: true })
      expect(noticeCalls(h.adapter)).toHaveLength(0)
      const queued = [...queueInternals(h.reader).conversationQueues.values()].reduce(
        (sum, state) => sum + state.queue.length,
        0
      )
      expect(queued).toBe(1)
      // Witness: the queue was full when the twin came; a fresh Key is refused
      // with the notice.
      expect(await h.reader.handleSlackHandoff(slackHandoff('C1'))).toEqual(SATURATED)
      expect(noticeCalls(h.adapter)).toHaveLength(1)

      h.gate.release(first.providerEventId)
      await h.reader.flushConversationQueues()
      expect(h.gate.entered.filter(id => id === post.providerEventId)).toHaveLength(1)
      expect(h.rpc.sendMessage).toHaveBeenCalledTimes(2)
      // Witness: the accepted post ran its job once.
      expect(
        log.mock.calls
          .map(call => String(call[0]))
          .filter(line => line.includes('Provider Event:') && line.includes(post.providerEventId))
      ).toHaveLength(1)
    })
  })
})
