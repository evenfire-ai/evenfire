/**
 * PR11 X4: the Slack context read inside handleMessages, run through a real
 * SlackAdapter whose WebClient is a stub (the Slack boundary) and an rpc stub
 * (the Host boundary). Outside a 1:1 DM, a message in a thread reads the thread
 * and a mention outside a thread reads the channel, before the forward; a failed
 * read ends the message with one M-11 reply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
import { SlackAdapter } from '../channels/slack'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { RPCClient } from '../rpcClient'
import {
  SLACK_CONTEXT_READ_FAILURE_REASONS,
  type SlackContextSendersRequest,
  slackContextFailureReplyText,
} from '../slackContextRead'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import { validateChannelContext as olderHostValidates } from './fixtures/channelContextValidationWithoutNames'
import {
  MEMBER_IDS,
  NON_MEMBER_ID,
  THIS_BOT_ID,
  contextSendersAnswer,
} from './fixtures/contextSendersAnswers'

type StubClient = {
  auth: { test: ReturnType<typeof vi.fn> }
  conversations: {
    history: ReturnType<typeof vi.fn>
    replies: ReturnType<typeof vi.fn>
    info: ReturnType<typeof vi.fn>
  }
  users: { info: ReturnType<typeof vi.fn> }
  chat: {
    postMessage: ReturnType<typeof vi.fn>
    update: ReturnType<typeof vi.fn>
    postEphemeral: ReturnType<typeof vi.fn>
  }
  files: { info: ReturnType<typeof vi.fn>; uploadV2: ReturnType<typeof vi.fn> }
}

const slackState = vi.hoisted(() => ({ instances: [] as unknown[] }))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const instance = {
      auth: {
        test: vi
          .fn()
          .mockResolvedValue({ ok: true, user: 'clerum_bot', user_id: 'U_BOT', team_id: 'T123' }),
      },
      conversations: {
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        info: vi.fn().mockResolvedValue({ ok: true, channel: { id: 'C123', name: 'general' } }),
      },
      users: { info: vi.fn().mockResolvedValue({ ok: true, user: { name: 'alice' } }) },
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ok: true, ts: '1700000000.000100' }),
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

vi.mock('../progressClient', () => ({
  createProgressStream: vi.fn(() => ({ close: vi.fn(), steps: [] })),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-cc',
  providerBotUsername: 'clerum_bot',
}
const SLACK_CC = adapterTestChannel('slack', PROVIDER_TARGET.communicationChannelName, {
  namespace: PROVIDER_TARGET.communicationChannelNamespace,
  hostRef: PROVIDER_TARGET.hostRef,
  spec: { slackSettings: { workspaceId: 'T123' } },
})
const ROOT_TS = '1764500000.000000'
const N = 1000

function ts(index: number): string {
  return `${1764500000 + index}.000000`
}

function slackHandoff(
  overrides: Partial<SlackMessageHandoff> & { providerEventId: string }
): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content: 'what did we decide?',
    providerUserId: MEMBER_IDS[0],
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerMessageTs: ts(5000),
    threadTs: null,
    responseThreadTs: null,
    providerTarget: PROVIDER_TARGET,
    mentionedTargetBot: true,
    ...overrides,
  }
}

function makeRpc(overrides: Partial<NonNullable<ChannelReaderOptions['rpcClient']>> = {}) {
  const classified: SlackContextSendersRequest[] = []
  const rpc = {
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
    ingestChannelAttachment: vi.fn(
      async (meta: { providerAttachmentId: string; filename?: string | null }) => ({
        ok: true as const,
        attachmentId: `att-${meta.providerAttachmentId}`,
        fileReference: { name: meta.filename ?? 'file.bin' },
        expiresAt: '2026-12-01T00:00:00.000Z',
      })
    ),
    // The Host classification route, answering as control-api does.
    contextSenders: vi.fn(async (request: SlackContextSendersRequest) => {
      classified.push(request)
      return { ok: true as const, answer: contextSendersAnswer(request.senderIds) }
    }),
    ...overrides,
  }
  return { rpc, classified }
}

async function slackReader(
  overrides: Partial<NonNullable<ChannelReaderOptions['rpcClient']>> = {}
) {
  const adapter = new SlackAdapter()
  const { rpc, classified } = makeRpc(overrides)
  const reader = new ChannelReader({
    rpcClient: rpc as NonNullable<ChannelReaderOptions['rpcClient']>,
    notificationDeliveryClient: null,
    adapters: new Map<string, ChannelAdapter>([[channelAdapterKey('slack', SLACK_CC), adapter]]),
    channels: [SLACK_CC],
  })
  await reader.initializeAdapters(channelCredentials([SLACK_CC]))
  awaitQueuedHandoffs(reader)
  expect(slackState.instances).toHaveLength(5)
  const [shared, , , readClient] = slackState.instances as StubClient[]
  const sendReply = vi.spyOn(reader, 'sendReply')
  const sent = () =>
    (vi.mocked(rpc.sendMessage).mock.calls as unknown as Array<[Message]>).map(call => call[0])
  const processed = () =>
    (reader as unknown as { processedProviderEvents: Map<string, unknown> }).processedProviderEvents
  return {
    adapter,
    reader,
    rpc,
    classified,
    shared: shared!,
    readClient: readClient!,
    sendReply,
    sent,
    processed,
  }
}

function providerEventKey(eventId: string): string {
  return `provider:${PROVIDER_TARGET.communicationChannelNamespace}/${PROVIDER_TARGET.communicationChannelName}:${eventId}`
}

/** Serves `messagesNewestFirst` from a history stub in pages of the call's own `limit`, with cursors. */
function serveHistory(
  history: ReturnType<typeof vi.fn>,
  messagesNewestFirst: Record<string, unknown>[]
) {
  history.mockImplementation(async (args: { cursor?: string; limit: number }) => {
    const start = args.cursor ? Number(args.cursor) : 0
    const end = start + args.limit
    return {
      ok: true,
      messages: messagesNewestFirst.slice(start, end),
      ...(end < messagesNewestFirst.length
        ? { response_metadata: { next_cursor: String(end) } }
        : {}),
    }
  })
}

/** Every `conversations.*` call of every client the adapter built. */
function conversationCalls(): number {
  return (slackState.instances as StubClient[]).reduce(
    (sum, client) =>
      sum +
      client.conversations.history.mock.calls.length +
      client.conversations.replies.mock.calls.length,
    0
  )
}

beforeEach(() => {
  slackState.instances.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Slack context read in handleMessages (X4)', () => {
  it('thread mention reads the thread', async () => {
    const { reader, rpc, classified, readClient, shared, sent } = await slackReader()
    // Two pages, each headed by the root, as Slack returns them (R72).
    const root = { ts: ROOT_TS, user: MEMBER_IDS[1], text: 'shall we ship B?' }
    readClient.conversations.replies
      .mockResolvedValueOnce({
        ok: true,
        messages: [root, { ts: ts(1), user: MEMBER_IDS[2], text: 'yes, B' }],
        response_metadata: { next_cursor: 'page-2' },
      })
      .mockResolvedValueOnce({
        ok: true,
        messages: [root, { ts: ts(2), user: MEMBER_IDS[0], text: '<@U_BOT> what did we decide?' }],
      })

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: 'thread-1', providerMessageTs: ts(2), threadTs: ROOT_TS })
    )

    expect(readClient.conversations.replies).toHaveBeenCalledTimes(2)
    expect(readClient.conversations.replies.mock.calls[0]![0]).toEqual({
      channel: 'C123',
      ts: ROOT_TS,
      limit: 1000,
    })
    expect(readClient.conversations.replies.mock.calls[1]![0]).toEqual({
      channel: 'C123',
      ts: ROOT_TS,
      limit: 1000,
      cursor: 'page-2',
    })
    expect(readClient.conversations.history).not.toHaveBeenCalled()
    expect(shared.conversations.replies).not.toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(readClient.conversations.replies.mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(rpc.sendMessage).mock.invocationCallOrder[0]!
    )
    expect(classified[0]!.senderIds.sort()).toEqual([MEMBER_IDS[1], MEMBER_IDS[2]].sort())
    expect(classified[0]!.providerWorkspaceId).toBe('T123')
    expect(sent()[0]!.channelContext).toEqual({
      kind: 'slack.context.v1',
      scope: 'thread',
      messages: [
        {
          ts: ROOT_TS,
          author: 'member',
          authorId: MEMBER_IDS[1],
          authorName: 'unnamed account (2)',
          text: 'shall we ship B?',
          root: true,
        },
        {
          ts: ts(1),
          author: 'member',
          authorId: MEMBER_IDS[2],
          authorName: 'unnamed account (3)',
          text: 'yes, B',
        },
      ],
      omittedOutside: 0,
      omittedEarlier: 0,
    })
  })

  it.each([
    { name: 'no inbound thread ts', threadTs: null },
    { name: 'inbound thread ts equal to its own ts (reply threads on)', threadTs: ts(5000) },
  ])('top-level mention reads history from the inbound thread ts ($name)', async ({ threadTs }) => {
    const { reader, rpc, readClient, sent } = await slackReader()
    const mention = { ts: ts(5000), user: MEMBER_IDS[0], text: 'the mention' }
    const posts = Array.from({ length: 1300 }, (_, index) => ({
      ts: ts(4000 - index),
      user: MEMBER_IDS[index % 3],
      text: `post ${index}`,
    }))
    serveHistory(readClient.conversations.history, [mention, ...posts])

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: `top-${String(threadTs)}`, threadTs })
    )

    // ⌈(N+1)/999⌉ = 2 calls of 999 (Z-M6, R4-L1).
    expect(readClient.conversations.history).toHaveBeenCalledTimes(Math.ceil((N + 1) / 999))
    expect(readClient.conversations.replies).not.toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    const body = sent()[0]!.channelContext!
    expect(body.scope).toBe('channel')
    expect(body.messages).toHaveLength(N)
    expect(body.messages.some(message => message.ts === mention.ts)).toBe(false)
  })

  it('responseThreadTs without inbound thread ts reads the channel', async () => {
    const { reader, rpc, readClient, sent } = await slackReader()
    readClient.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        { ts: ts(5000), user: MEMBER_IDS[0] },
        { ts: ts(1), user: MEMBER_IDS[1], text: 'earlier' },
      ],
    })

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: 'response-thread', responseThreadTs: ROOT_TS })
    )

    expect(readClient.conversations.history).toHaveBeenCalledTimes(1)
    expect(readClient.conversations.replies).not.toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(sent()[0]!.channelContext?.scope).toBe('channel')
  })

  it.each([
    { name: 'a top-level DM mention', threadTs: null },
    { name: 'a mention inside a DM thread', threadTs: ROOT_TS },
  ])('DM makes no conversations call ($name)', async ({ threadTs }) => {
    const { reader, rpc, sent } = await slackReader()

    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: `dm-${String(threadTs)}`,
        providerChannelId: 'D0FIXTURE',
        threadTs,
      })
    )

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(sent()[0]!.channelContext).toBeUndefined()
    expect(conversationCalls()).toBe(0)
    expect(rpc.contextSenders).not.toHaveBeenCalled()
  })

  it('a thread reply reads the thread with or without a mention; only the flag differs', async () => {
    const bodies: Array<Message['channelContext']> = []
    for (const mentionedTargetBot of [false, true]) {
      slackState.instances.length = 0
      const { reader, rpc, readClient, sent, sendReply } = await slackReader()
      // Ana asks the app and the app answers; then Luis replies.
      readClient.conversations.replies.mockResolvedValueOnce({
        ok: true,
        messages: [
          { ts: ROOT_TS, user: MEMBER_IDS[1], text: 'which plan is cheaper?' },
          { ts: ts(1), user: THIS_BOT_ID, bot_id: 'B0THISBOT1', text: 'plan B' },
          { ts: ts(3), user: MEMBER_IDS[0], text: 'what did we decide?' },
        ],
      })

      await reader.handleSlackHandoff(
        slackHandoff({
          providerEventId: `reply-${String(mentionedTargetBot)}`,
          providerMessageTs: ts(3),
          threadTs: ROOT_TS,
          mentionedTargetBot,
        })
      )

      expect(readClient.conversations.replies).toHaveBeenCalledTimes(1)
      expect(conversationCalls()).toBe(1)
      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(sendReply).not.toHaveBeenCalled()
      bodies.push(sent()[0]!.channelContext)
    }
    const [unmentioned, mentioned] = bodies
    expect(mentioned!.messages.map(({ author, text }) => [author, text])).toEqual([
      ['member', 'which plan is cheaper?'],
      ['this_bot', 'plan B'],
    ])
    expect(mentioned).not.toHaveProperty('unmentioned')
    expect(unmentioned).toEqual({ ...mentioned, unmentioned: true })
  })

  it('mcp-host accepts the wire body of a reply without a mention, and so does one that does not know the flag', async () => {
    // The real RPCClient call, with the Host answer stubbed at fetch.
    const fetchMock = vi.fn(async () =>
      Response.json({ success: true, status: 'completed', response: 'ok' })
    )
    const host = new RPCClient('http://mcp-host.test')
    const { reader, readClient } = await slackReader({ sendMessage: host.sendMessage.bind(host) })
    readClient.conversations.replies.mockResolvedValueOnce({
      ok: true,
      messages: [{ ts: ROOT_TS, user: MEMBER_IDS[1], text: 'shall we ship B?' }],
    })
    vi.stubGlobal('fetch', fetchMock)

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: 'wire', threadTs: ROOT_TS, mentionedTargetBot: false })
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://mcp-host.test/v1/runtime/messages?async=true')
    const { channelContext } = JSON.parse(String(init.body)) as { channelContext: object }
    expect(channelContext).toMatchObject({ scope: 'thread', unmentioned: true })
    // A variable path keeps mcp-host's source out of this package's build.
    const source = path.join(__dirname, '../../../mcp-host/src/server/channelContextValidation.ts')
    const current = (await import(source)) as { validateChannelContext: typeof olderHostValidates }
    const accepted = { ok: true, value: channelContext }
    expect(current.validateChannelContext(channelContext)).toEqual(accepted)
    expect(olderHostValidates(channelContext)).toEqual(accepted)
    // Witness: the first validator is the one that knows the flag.
    expect(current.validateChannelContext({ ...channelContext, unmentioned: false }).ok).toBe(false)
  })

  it.each([
    { name: 'at the top level', threadTs: null },
    { name: 'whose thread ts is its own ts', threadTs: ts(5000) },
    { name: 'in a DM', threadTs: null, providerChannelId: 'D0FIXTURE' },
    { name: 'in a DM thread', threadTs: ROOT_TS, providerChannelId: 'D0FIXTURE' },
  ])(
    'a message without a mention $name is forwarded without a read',
    async ({ name, ...where }) => {
      const { reader, rpc, sent } = await slackReader()

      await reader.handleSlackHandoff(
        slackHandoff({ providerEventId: `plain ${name}`, mentionedTargetBot: false, ...where })
      )

      expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
      expect(sent()[0]!.channelContext).toBeUndefined()
      expect(conversationCalls()).toBe(0)
    }
  )

  it('an approval command without a mention in a thread gets its notice and no read', async () => {
    const { reader, rpc, sendReply } = await slackReader()

    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'approve-plain',
        threadTs: ROOT_TS,
        content: '/approve',
        mentionedTargetBot: false,
      })
    )

    // Witness: the command branch answered.
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls[0]![1]).toContain('Approval commands must mention this bot.')
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(conversationCalls()).toBe(0)
  })

  it('a tool-approval click in a thread is decided without a read', async () => {
    const { reader, rpc, sendReply } = await slackReader()

    // As workflow-approval-request-reader hands a click off: never a mention,
    // with the thread of the prompt.
    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'click-in-thread',
        slackEventKind: 'block_actions',
        content: 'tool:a:abcdefghijklmnop',
        threadTs: ROOT_TS,
        mentionedTargetBot: false,
      })
    )

    // Witness: the click branch answered; no approval waits in this reader.
    expect(sendReply.mock.calls.map(call => call[1])).toEqual([
      'No pending approval found. Send a message first that triggers a tool requiring approval.',
    ])
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(conversationCalls()).toBe(0)
  })

  it('a thread reply of a person without a linked account reads nothing', async () => {
    const authorizeProviderMessage = vi.fn(async () => ({
      authorized: false as const,
      reason: 'unresolved' as const,
    }))
    const { reader, rpc, processed } = await slackReader({ authorizeProviderMessage })

    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'reply-unlinked',
        threadTs: ROOT_TS,
        mentionedTargetBot: false,
      })
    )

    // Witness: the sender was checked and the message ended there.
    expect(authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(processed().has(providerEventKey('reply-unlinked'))).toBe(true)
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(conversationCalls()).toBe(0)
  })

  it('a failed read of a reply without a mention stops the message and asks to send it again', async () => {
    const { reader, rpc, readClient, sendReply, processed } = await slackReader()
    readClient.conversations.replies.mockRejectedValueOnce(
      Object.assign(new Error('rate limited'), { code: 'slack_webapi_rate_limited_error' })
    )

    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'reply-failed',
        threadTs: ROOT_TS,
        mentionedTargetBot: false,
      })
    )

    expect(readClient.conversations.replies).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls[0]![1]).toBe(
      'I could not read this conversation (rate_limited). Send your message again.'
    )
    expect(processed().has(providerEventKey('reply-failed'))).toBe(true)
  })

  it('bare mention and approval command end before the read', async () => {
    const { reader, rpc, processed } = await slackReader()
    const internals = reader as unknown as {
      handleApprovalCommand: (...args: unknown[]) => Promise<void>
    }
    const handleApprovalCommand = vi.spyOn(internals, 'handleApprovalCommand')

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: 'bare', content: '@clerum_bot' })
    )
    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: 'approve', providerMessageTs: ts(5001), content: '/approve' })
    )

    // Witnesses: both were authorized; the bare mention was dropped as empty
    // (its event marked processed) and the command reached its handler.
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(processed().has(providerEventKey('bare'))).toBe(true)
    expect(handleApprovalCommand).toHaveBeenCalledTimes(1)
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(conversationCalls()).toBe(0)
  })

  it('edit reads again without the original', async () => {
    const { reader, rpc, readClient, sent } = await slackReader()
    const thread = {
      ok: true,
      messages: [
        { ts: ROOT_TS, user: MEMBER_IDS[1], text: 'root' },
        { ts: ts(1), user: MEMBER_IDS[2], text: 'before' },
        { ts: ts(2), user: MEMBER_IDS[0], text: 'what did we decide? (edited)' },
        { ts: ts(3), user: MEMBER_IDS[1], text: 'after' },
      ],
    }
    readClient.conversations.replies.mockResolvedValue(thread)

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: 'orig', providerMessageTs: ts(2), threadTs: ROOT_TS })
    )
    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'edit',
        providerMessageTs: ts(2),
        providerMessageEditTs: ts(10),
        threadTs: ROOT_TS,
        content: 'what did we decide? (edited)',
      })
    )

    expect(readClient.conversations.replies).toHaveBeenCalledTimes(2)
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    const edit = sent()[1]!
    expect(edit.messageId).toBe(`${ts(2)}:edited:${ts(10)}`)
    expect(edit.channelContext!.scope).toBe('thread')
    expect(edit.channelContext!.messages.map(message => message.ts)).toEqual([
      ROOT_TS,
      ts(1),
      ts(3),
    ])
  })

  it('read failure, one case per reason', async () => {
    const platform = (error: string) =>
      Object.assign(new Error(`An API error occurred: ${error}`), {
        code: 'slack_webapi_platform_error',
        data: { ok: false, error },
      })
    const cases: Array<{ name: string; reason: string; fail: (client: StubClient) => void }> = [
      {
        name: 'Slack 429',
        reason: 'rate_limited',
        fail: client =>
          client.conversations.history.mockRejectedValueOnce(
            Object.assign(new Error('rate limited'), { code: 'slack_webapi_rate_limited_error' })
          ),
      },
      {
        name: 'missing_scope',
        reason: 'missing_scope',
        fail: client =>
          client.conversations.history.mockRejectedValueOnce(platform('missing_scope')),
      },
      {
        name: 'not_in_channel',
        reason: 'not_in_channel',
        fail: client =>
          client.conversations.history.mockRejectedValueOnce(platform('not_in_channel')),
      },
      {
        name: 'channel_not_found',
        reason: 'channel_not_found',
        fail: client =>
          client.conversations.history.mockRejectedValueOnce(platform('channel_not_found')),
      },
      {
        name: 'another Slack error',
        reason: 'slack_unavailable',
        fail: client =>
          client.conversations.history.mockRejectedValueOnce(platform('internal_error')),
      },
      {
        name: 'a timeout',
        reason: 'slack_unavailable',
        fail: client =>
          client.conversations.history.mockRejectedValueOnce(
            Object.assign(new Error('timeout of 15000ms exceeded'), {
              code: 'slack_webapi_request_error',
            })
          ),
      },
      {
        name: 'page 2 fails after page 1 (R16)',
        reason: 'rate_limited',
        fail: client =>
          client.conversations.history
            .mockResolvedValueOnce({
              ok: true,
              messages: [{ ts: ts(4), user: MEMBER_IDS[1], text: 'page 1' }],
              response_metadata: { next_cursor: 'page-2' },
            })
            .mockRejectedValueOnce(
              Object.assign(new Error('rate limited'), { code: 'slack_webapi_rate_limited_error' })
            ),
      },
      {
        name: 'a page without messages (R71 b)',
        reason: 'slack_unavailable',
        fail: client => client.conversations.history.mockResolvedValueOnce({ ok: true }),
      },
      {
        name: 'a message without ts (R71 c)',
        reason: 'slack_unavailable',
        fail: client =>
          client.conversations.history.mockResolvedValueOnce({
            ok: true,
            messages: [{ user: MEMBER_IDS[1] }],
          }),
      },
    ]
    const reasonsSeen = new Set<string>()
    for (const [index, { name, reason, fail }] of cases.entries()) {
      slackState.instances.length = 0
      const { reader, rpc, readClient, sendReply, processed } = await slackReader()
      fail(readClient)
      const eventId = `fail-${index}`

      await reader.handleSlackHandoff(slackHandoff({ providerEventId: eventId }))

      expect(readClient.conversations.history, name).toHaveBeenCalled()
      expect(rpc.sendMessage, name).not.toHaveBeenCalled()
      expect(rpc.contextSenders, name).not.toHaveBeenCalled()
      expect(sendReply, name).toHaveBeenCalledTimes(1)
      expect(sendReply.mock.calls[0]![1], name).toBe(
        slackContextFailureReplyText(
          reason as (typeof SLACK_CONTEXT_READ_FAILURE_REASONS)[number],
          true
        )
      )
      expect(processed().has(providerEventKey(eventId)), name).toBe(true)
      reasonsSeen.add(reason)
    }
    expect(reasonsSeen).toEqual(
      new Set([
        'rate_limited',
        'missing_scope',
        'not_in_channel',
        'channel_not_found',
        'slack_unavailable',
      ])
    )

    // R71(a): a message without text is read with empty text; the read succeeds.
    slackState.instances.length = 0
    const ok = await slackReader()
    ok.readClient.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        { ts: ts(5000), user: MEMBER_IDS[0] },
        { ts: ts(1), user: MEMBER_IDS[1], files: [{ id: 'F1' }] },
      ],
    })
    await ok.reader.handleSlackHandoff(slackHandoff({ providerEventId: 'textless' }))
    expect(ok.rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(ok.sent()[0]!.channelContext!.messages).toEqual([
      {
        ts: ts(1),
        author: 'member',
        authorId: MEMBER_IDS[1],
        authorName: 'unnamed account (2)',
        text: '',
      },
    ])
  })

  it('classification failure', async () => {
    const hostAnswers = [
      { name: 'a Host without the route (404)', status: 404, reason: 'host_upgrading' },
      { name: 'a Host error (500)', status: 500, reason: 'sender_check_unavailable' },
      {
        name: "control-api's rate limit (429, R18)",
        status: 429,
        reason: 'sender_check_unavailable',
      },
    ] as const
    for (const [index, { name, status, reason }] of hostAnswers.entries()) {
      slackState.instances.length = 0
      // The real RPCClient call, with the Host answer stubbed at fetch.
      const fetchMock = vi.fn(async () => new Response('{}', { status }))
      vi.stubGlobal('fetch', fetchMock)
      const host = new RPCClient('http://mcp-host.test')
      const { reader, rpc, readClient, sendReply, processed } = await slackReader({
        contextSenders: host.contextSenders.bind(host),
      })
      readClient.conversations.history.mockResolvedValueOnce({
        ok: true,
        messages: [
          { ts: ts(5000), user: MEMBER_IDS[0] },
          { ts: ts(1), user: MEMBER_IDS[1], text: 'earlier' },
        ],
      })
      const eventId = `classify-${index}`

      await reader.handleSlackHandoff(slackHandoff({ providerEventId: eventId }))

      expect(fetchMock, name).toHaveBeenCalledTimes(1)
      expect(String((fetchMock.mock.calls[0] as unknown as [string])[0]), name).toBe(
        'http://mcp-host.test/v1/runtime/provider-messages/context-senders'
      )
      expect(rpc.sendMessage, name).not.toHaveBeenCalled()
      expect(sendReply, name).toHaveBeenCalledTimes(1)
      expect(sendReply.mock.calls[0]![1], name).toBe(slackContextFailureReplyText(reason, true))
      expect(processed().has(providerEventKey(eventId)), name).toBe(true)
      vi.unstubAllGlobals()
    }

    // R19 (B-02): a root plus N replies from N + 1 distinct senders, at the
    // default and highest N, is classified in one call with N + 1 ids.
    slackState.instances.length = 0
    const over = await slackReader()
    over.readClient.conversations.replies.mockResolvedValueOnce({
      ok: true,
      messages: [
        { ts: ROOT_TS, user: 'U0ROOTONLY1' },
        ...Array.from({ length: 1000 }, (_, index) => ({
          ts: ts(index + 1),
          user: `U0S${String(index).padStart(6, '0')}`,
        })),
      ],
    })
    await over.reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'over-bound',
        providerMessageTs: ts(4000),
        threadTs: ROOT_TS,
      })
    )
    expect(over.readClient.conversations.replies).toHaveBeenCalledTimes(1)
    expect(over.rpc.contextSenders).toHaveBeenCalledTimes(1)
    expect(over.classified[0]!.senderIds).toHaveLength(N + 1)
    expect(over.rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(over.sendReply).not.toHaveBeenCalled()
  })

  it('user lookup: a users.info without an answer is forwarded with the sender counted; missing_scope is replied to', async () => {
    const UNLINKED_FULL_ID = 'U0FULLMEM01'
    const thread = [
      { ts: ts(5000), user: MEMBER_IDS[0] },
      { ts: ts(1), user: UNLINKED_FULL_ID, text: 'the deploy finished' },
    ]
    // S5 (D-R2-1): a call Slack did not answer leaves the sender unchecked on
    // this read; it is counted and the message is forwarded.
    const unanswered = [
      {
        name: 'rate limited',
        error: Object.assign(new Error('rate limited'), {
          code: 'slack_webapi_rate_limited_error',
        }),
      },
      {
        name: 'timeout',
        error: Object.assign(new Error('A request error occurred: timeout'), {
          code: 'slack_webapi_request_error',
          original: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
        }),
      },
    ] as const
    for (const [index, { name, error }] of unanswered.entries()) {
      slackState.instances.length = 0
      const { reader, rpc, readClient, sendReply, sent } = await slackReader()
      readClient.conversations.history.mockResolvedValueOnce({ ok: true, messages: thread })
      readClient.users.info.mockRejectedValue(error)

      await reader.handleSlackHandoff(slackHandoff({ providerEventId: `lookup-${index}` }))

      // Witness: the lookup ran.
      expect(readClient.users.info, name).toHaveBeenCalledWith({ user: UNLINKED_FULL_ID })
      expect(rpc.sendMessage, name).toHaveBeenCalledTimes(1)
      expect(sent()[0]!.channelContext, name).toMatchObject({ messages: [], omittedOutside: 1 })
      expect(JSON.stringify(sent()[0]!.channelContext), name).not.toContain('the deploy finished')
      expect(sendReply, name).not.toHaveBeenCalled()
    }

    // T-M12-3: a failure with an answer (missing_scope) is replied to and not forwarded.
    slackState.instances.length = 0
    const scope = await slackReader()
    scope.readClient.conversations.history.mockResolvedValueOnce({ ok: true, messages: thread })
    scope.readClient.users.info.mockRejectedValue(
      Object.assign(new Error('An API error occurred: missing_scope'), {
        code: 'slack_webapi_platform_error',
        data: { ok: false, error: 'missing_scope' },
      })
    )
    await scope.reader.handleSlackHandoff(slackHandoff({ providerEventId: 'lookup-scope' }))
    expect(scope.rpc.sendMessage).not.toHaveBeenCalled()
    // Witnesses: the lookup ran and the failure was replied to.
    expect(scope.readClient.users.info).toHaveBeenCalledWith({ user: UNLINKED_FULL_ID })
    expect(scope.sendReply).toHaveBeenCalledTimes(1)
    expect(scope.sendReply.mock.calls[0]![1]).toBe(
      slackContextFailureReplyText('missing_scope', true)
    )
    expect(scope.processed().has(providerEventKey('lookup-scope'))).toBe(true)

    slackState.instances.length = 0
    const good = await slackReader()
    good.readClient.conversations.history.mockResolvedValueOnce({ ok: true, messages: thread })
    good.readClient.users.info.mockResolvedValue({
      ok: true,
      user: {
        id: UNLINKED_FULL_ID,
        team_id: 'T123',
        deleted: false,
        is_bot: false,
        is_restricted: false,
        is_ultra_restricted: false,
      },
    })
    await good.reader.handleSlackHandoff(slackHandoff({ providerEventId: 'lookup-good' }))
    expect(good.sendReply).not.toHaveBeenCalled()
    expect(good.rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(good.sent()[0]!.channelContext?.messages).toEqual([
      {
        ts: ts(1),
        author: 'workspace_member',
        authorId: UNLINKED_FULL_ID,
        authorName: 'unnamed account (2)',
        text: 'the deploy finished',
      },
    ])
  })

  it('T-UI1-6: a users.info answer without a user object is replied to as slack_unavailable and not forwarded', async () => {
    const UNLINKED_ID = 'U0SHAPELESS'
    const { reader, rpc, readClient, sendReply, processed } = await slackReader()
    readClient.conversations.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        { ts: ts(5000), user: MEMBER_IDS[0] },
        { ts: ts(1), user: UNLINKED_ID, text: 'shapeless says' },
      ],
    })
    readClient.users.info.mockResolvedValue({ ok: true })

    await reader.handleSlackHandoff(slackHandoff({ providerEventId: 'lookup-shapeless' }))

    expect(rpc.sendMessage).not.toHaveBeenCalled()
    // Witnesses: the lookup ran and its failure was replied to.
    expect(readClient.users.info).toHaveBeenCalledWith({ user: UNLINKED_ID })
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls[0]![1]).toBe(
      slackContextFailureReplyText('slack_unavailable', true)
    )
    expect(processed().has(providerEventKey('lookup-shapeless'))).toBe(true)
  })

  it('read failure after ingest', async () => {
    const vectors = structuredClone(
      createRequire(__filename)(
        path.join(__dirname, '../../../tests/contracts/slack-message-handoff-vectors.json')
      )
    ) as { messageWithFilesStrippedMention: SlackMessageHandoff }
    const handoff = {
      ...vectors.messageWithFilesStrippedMention,
      providerTarget: PROVIDER_TARGET,
      providerWorkspaceId: 'T123',
    }
    const descriptors = handoff.attachments ?? []
    expect(descriptors.length).toBeGreaterThan(0)
    const bodies = new Map(
      descriptors.map(descriptor => {
        if (descriptor.downloadRef.provider !== 'slack') throw new Error('unexpected provider')
        return [
          String(descriptor.downloadRef.urlPrivateDownload),
          Buffer.alloc(descriptor.reportedSizeBytes ?? 0, 0x61),
        ]
      })
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const body = bodies.get(String(input))
        if (!body) throw new Error(`Unexpected URL: ${String(input)}`)
        return new Response(new Uint8Array(body), { status: 200 })
      })
    )
    const { reader, rpc, readClient, sendReply } = await slackReader()
    readClient.conversations.history.mockRejectedValueOnce(
      Object.assign(new Error('An API error occurred: not_in_channel'), {
        code: 'slack_webapi_platform_error',
        data: { ok: false, error: 'not_in_channel' },
      })
    )

    await reader.handleSlackHandoff(handoff)

    expect(rpc.ingestChannelAttachment).toHaveBeenCalledTimes(descriptors.length)
    expect(readClient.conversations.history).toHaveBeenCalledTimes(1)
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls[0]![1]).toBe(slackContextFailureReplyText('not_in_channel', true))
    expect(rpc.sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'the adapter is rebuilt during a history page', during: 'rebuild', thread: false },
    { name: 'the adapter is shut down during a history page', during: 'shutdown', thread: false },
    { name: 'the adapter is rebuilt during a thread page', during: 'rebuild', thread: true },
  ] as const)('read on a dropped connection fails when $name (R51)', async ({ during, thread }) => {
    const connect = vi.spyOn(SlackAdapter.prototype, 'connect')
    const { adapter, reader, rpc, readClient, sendReply, processed } = await slackReader()
    const credentials = connect.mock.calls[0]![0]
    const page = thread ? readClient.conversations.replies : readClient.conversations.history
    page.mockImplementationOnce(async () => {
      if (during === 'rebuild') await adapter.connect(credentials)
      else await adapter.disconnect()
      return { ok: true, messages: [{ ts: ts(1), user: MEMBER_IDS[1], text: 'earlier' }] }
    })
    const eventId = `dropped-${during}-${thread ? 'thread' : 'history'}`

    await reader.handleSlackHandoff(
      slackHandoff({ providerEventId: eventId, ...(thread ? { threadTs: ROOT_TS } : {}) })
    )

    expect(page).toHaveBeenCalledTimes(1)
    expect(slackState.instances).toHaveLength(during === 'rebuild' ? 10 : 5)
    expect(rpc.contextSenders).not.toHaveBeenCalled()
    expect(rpc.sendMessage).not.toHaveBeenCalled()
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls[0]![1]).toBe(
      slackContextFailureReplyText('slack_unavailable', true)
    )
    expect(processed().has(providerEventKey(eventId))).toBe(true)
  })

  it('read with no candidate', async () => {
    const { reader, rpc, readClient, sent } = await slackReader()
    readClient.conversations.replies.mockResolvedValueOnce({
      ok: true,
      messages: [
        { ts: ROOT_TS, bot_id: 'B0WEBHOOK01', text: 'deploy started' },
        { ts: ts(1), bot_id: 'B0WEBHOOK01', text: 'deploy done' },
        { ts: ts(2), user: NON_MEMBER_ID, text: 'the mention' },
      ],
    })

    await reader.handleSlackHandoff(
      slackHandoff({
        providerEventId: 'no-candidate',
        providerUserId: NON_MEMBER_ID,
        providerMessageTs: ts(2),
        threadTs: ROOT_TS,
      })
    )

    expect(readClient.conversations.replies).toHaveBeenCalledTimes(1)
    expect(rpc.contextSenders).not.toHaveBeenCalled()
    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(sent()[0]!.channelContext).toEqual({
      kind: 'slack.context.v1',
      scope: 'thread',
      messages: [],
      omittedOutside: 2,
      omittedEarlier: 0,
    })
  })
})
