import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { type SlackMessageHandoff, createChannelReaderHandoffServer } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter, Message } from '../types'
import { noSlackNames } from './fixtures/noSlackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The run of every created task ends at once (see the helper).
vi.mock('../progressClient', async () => ({
  createProgressStream: (await import('../testSupport/endedProgressStream'))
    .createEndedProgressStream,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/**
 * PR07 X15 (C6 S7, channel-reader part; rows R27, R33, R79; SP-12, SP-13).
 *
 * The reader hands an edited Slack message over with the edit identity as its
 * provider event id and `providerMessageEditTs` = `edited.ts`; the original
 * message's ts stays in `providerMessageTs`. channel-reader sends the Host
 * `messageId` = `<ts>:edited:<edited.ts>`, so the edit runs as a new message,
 * while the thread and the reply anchor stay the original's.
 */

const createdResponse: MessageResponse = {
  success: true,
  taskId: 'task-fixture-1',
  status: 'pending',
}

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

const HANDOFF_TOKEN = 'handoff-fixture-token-edit-0001'

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => createdResponse),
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
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    downloadWorkflowResultByRun: vi.fn(async () => ({
      success: true,
      response: 'workflow result fixture',
    })),
  }
}

function slackAdapter(): ChannelAdapter {
  const adapter = {
    channelType: 'slack' as const,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: () => true,
    lookUpNames: noSlackNames,
    fetchMessages: vi.fn(async () => []),
    // The Slack context read (PR11) of a mention finds an empty conversation.
    readHistory: vi.fn(async () => []),
    readThread: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => 'sent'),
    editMessage: vi.fn(async () => undefined),
  }
  return adapter
}

type ReaderInternals = {
  processedProviderEvents: Map<string, { seenAt: number }>
  slackMessageFromHandoff: (handoff: SlackMessageHandoff) => Message | null
}

function internals(reader: ChannelReader): ReaderInternals {
  return reader as unknown as ReaderInternals
}

const SLACK_CHANNELS = [adapterTestChannel('slack', 'bot-a')]
const SLACK_ADAPTER_KEY = channelAdapterKey('slack', SLACK_CHANNELS[0])

async function harness() {
  const rpc = rpcClient()
  const adapters = new Map<string, ChannelAdapter>([[SLACK_ADAPTER_KEY, slackAdapter()]])
  const reader = new ChannelReader({
    rpcClient: rpc,
    notificationDeliveryClient: null,
    adapters,
    channels: SLACK_CHANNELS,
  })
  await reader.initializeAdapters(channelCredentials(SLACK_CHANNELS))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  return { rpc, reader, warn }
}

const TEAM = 'T0WORKSPACE1'
const CHANNEL = 'C0CHANNEL01'
const DM = 'D0DIRECT001'
const ORIGINAL_TS = '1764500000.000100'
const EDITED_TS = '1764500100.000200'
const THREAD_TS = '1764499000.000050'
const EDIT_IDENTITY = `${ORIGINAL_TS}:edited:${EDITED_TS}`

/**
 * The body the reader posts for a Slack message
 * (workflow-approval-request-reader/src/channelReaderClient.ts
 * `handoffSlackMessageToChannelReader`), with the provider event id the reader
 * normalizer builds (`slack:<team>:<channel>:<event id>`, decisionHandler.ts).
 */
function readerBody(
  options: {
    channelId?: string
    threadTs?: string | null
    responseThreadTs?: string | null
  } = {}
): SlackMessageHandoff {
  const channelId = options.channelId ?? CHANNEL
  return {
    kind: 'slack.message',
    content: 'please summarize the report',
    providerUserId: 'U0PERSON001',
    providerWorkspaceId: TEAM,
    providerChannelId: channelId,
    providerEventId: `slack:${TEAM}:${channelId}:${ORIGINAL_TS}`,
    providerMessageTs: ORIGINAL_TS,
    threadTs: options.threadTs ?? null,
    responseThreadTs: options.responseThreadTs ?? null,
    slackEventKind: 'event_callback',
    mentionedTargetBot: true,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'bot-a',
    },
  }
}

/** The reader's body for an edit of `original`: edit identity and `edited.ts`. */
function editOf(original: SlackMessageHandoff, editedTs = EDITED_TS): SlackMessageHandoff {
  return {
    ...original,
    content: 'please summarize the final report',
    providerEventId: `slack:${TEAM}:${original.providerChannelId}:${ORIGINAL_TS}:edited:${editedTs}`,
    providerMessageEditTs: editedTs,
  }
}

function hostMessages(rpc: ReturnType<typeof rpcClient>): Message[] {
  return vi.mocked(rpc.sendMessage).mock.calls.map(call => call[0] as Message)
}

function acceptKey(providerEventId: string): string {
  return `accepted:channels/bot-a:${providerEventId}`
}

function acceptMarks(reader: ChannelReader): string[] {
  return [...internals(reader).processedProviderEvents.keys()].filter(key =>
    key.startsWith('accepted:')
  )
}

function duplicateLines(warn: { mock: { calls: unknown[][] } }): string[] {
  return warn.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('Duplicate provider message ignored'))
}

// Where a message sits: one-to-one DM, top level with and without "reply in
// thread" (replyInThreads unset in the channel spec follows responseThreadTs),
// and a reply in a thread.
const PLACES: Array<{ label: string; body: () => SlackMessageHandoff }> = [
  { label: 'one-to-one DM', body: () => readerBody({ channelId: DM }) },
  { label: 'top level, replies at top level', body: () => readerBody() },
  {
    label: 'top level, reply in thread',
    body: () => readerBody({ responseThreadTs: ORIGINAL_TS }),
  },
  {
    label: 'in a thread, reply in thread',
    body: () => readerBody({ threadTs: THREAD_TS, responseThreadTs: THREAD_TS }),
  },
  { label: 'in a thread, replies not threaded', body: () => readerBody({ threadTs: THREAD_TS }) },
]

describe('Slack edit identity in channel-reader (X15, S7)', () => {
  it.each(PLACES)(
    'SP-13: an edit keeps the reply place of the original ($label)',
    async ({ body }) => {
      const { reader } = await harness()
      const original = internals(reader).slackMessageFromHandoff(body())
      const edit = internals(reader).slackMessageFromHandoff(editOf(body()))
      if (!original || !edit) throw new Error('fixture hand-off refused')

      // Liveness witness of the negative assertion below: the edit carries the
      // edit identity, and the original carries its own ts instead.
      expect(edit.messageId).toBe(EDIT_IDENTITY)
      expect(original.messageId).toBe(ORIGINAL_TS)
      expect(original.messageId).not.toBe(EDIT_IDENTITY)

      expect({
        threadId: edit.threadId,
        replyToMessageId: edit.replyToMessageId,
        timestamp: edit.timestamp,
      }).toEqual({
        threadId: original.threadId,
        replyToMessageId: original.replyToMessageId,
        timestamp: original.timestamp,
      })
      // Neither anchor is the edit identity (SP-13: Slack replies never anchor on messageId).
      expect([edit.threadId, edit.replyToMessageId]).not.toContain(EDIT_IDENTITY)
    }
  )

  it('R27: the Host messageId of an edit is the edit identity; the original keeps its ts', async () => {
    const { rpc, reader } = await harness()
    awaitQueuedHandoffs(reader)
    const original = readerBody({ threadTs: THREAD_TS, responseThreadTs: THREAD_TS })

    await expect(reader.handleSlackHandoff(original)).resolves.toEqual({ ok: true })
    await expect(reader.handleSlackHandoff(editOf(original))).resolves.toEqual({ ok: true })

    expect(
      hostMessages(rpc).map(message => ({
        messageId: message.messageId,
        threadId: message.threadId,
        replyToMessageId: message.replyToMessageId,
      }))
    ).toEqual([
      { messageId: ORIGINAL_TS, threadId: THREAD_TS, replyToMessageId: THREAD_TS },
      { messageId: EDIT_IDENTITY, threadId: THREAD_TS, replyToMessageId: THREAD_TS },
    ])
  })

  it('a second, different edit gets its own edit identity', async () => {
    const { rpc, reader } = await harness()
    awaitQueuedHandoffs(reader)
    const original = readerBody()
    const secondEditTs = '1764500200.000300'

    await reader.handleSlackHandoff(editOf(original))
    await reader.handleSlackHandoff(editOf(original, secondEditTs))

    expect(hostMessages(rpc).map(message => message.messageId)).toEqual([
      EDIT_IDENTITY,
      `${ORIGINAL_TS}:edited:${secondEditTs}`,
    ])
  })

  it.each<{ label: string; value: unknown }>([
    { label: 'absent', value: undefined },
    { label: 'empty', value: '' },
    { label: 'blank', value: '   ' },
    { label: 'not a string', value: 1764500100.0002 },
    { label: 'null', value: null },
  ])('a providerMessageEditTs that is $label leaves messageId = ts', async ({ value }) => {
    const { reader } = await harness()
    const body = { ...readerBody(), providerMessageEditTs: value } as unknown as SlackMessageHandoff
    const message = internals(reader).slackMessageFromHandoff(body)
    // Witness: the body was accepted, so the messageId was computed.
    expect(message).not.toBeNull()
    expect(message?.messageId).toBe(ORIGINAL_TS)
  })

  it('R33: a retry of the same edit is suppressed by the accept mark; the original and the edit both run', async () => {
    const { rpc, reader, warn } = await harness()
    awaitQueuedHandoffs(reader)
    const original = readerBody()
    const edit = editOf(original)

    await expect(reader.handleSlackHandoff(original)).resolves.toEqual({ ok: true })
    await expect(reader.handleSlackHandoff(edit)).resolves.toEqual({ ok: true })
    // Liveness witness: both keys were marked, so the lookup of the retry below
    // reads a written mark.
    expect(acceptMarks(reader).sort()).toEqual(
      [acceptKey(original.providerEventId), acceptKey(edit.providerEventId)].sort()
    )

    await expect(reader.handleSlackHandoff({ ...edit })).resolves.toEqual({ ok: true })

    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey(edit.providerEventId)}`,
    ])
  })
})

describe('Slack edit hand-off over HTTP (SP-12, R79)', () => {
  async function post(
    reader: ChannelReader,
    body: unknown
  ): Promise<{ status: number; body: unknown }> {
    const server = createChannelReaderHandoffServer(reader, HANDOFF_TOKEN)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    try {
      const address = server.address() as AddressInfo
      const res = await fetch(`http://${address.address}:${address.port}/internal/slack/handoff`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${HANDOFF_TOKEN}`,
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.json() }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  // This test does not depend on X15: run against the base channel-reader it
  // must pass too (the body is parsed without validation of unknown fields,
  // handoffServer.ts), which is the rollout case of a new reader with an old
  // channel-reader.
  it('a reader body with providerMessageEditTs and an unknown field is accepted and forwarded once', async () => {
    const { rpc, reader } = await harness()
    awaitQueuedHandoffs(reader)
    const body = { ...editOf(readerBody()), providerFieldFromLaterReader: 'fixture-value' }

    await expect(post(reader, body)).resolves.toEqual({ status: 200, body: { ok: true } })
    await expect(post(reader, body)).resolves.toEqual({ status: 200, body: { ok: true } })

    expect(rpc.sendMessage).toHaveBeenCalledTimes(1)
    expect(hostMessages(rpc)[0]).toMatchObject({
      channelType: 'slack',
      channelId: CHANNEL,
      content: 'please summarize the final report',
    })
  })
})

/**
 * PR07 S7, channel-reader half (R27, R33). The vectors are the bodies the real
 * reader posts for a Slack message and for its edit: the reader's own test
 * (workflow-approval-request-reader/test/slackEditHandoff.producer.test.ts)
 * asserts its captured hand-offs equal them. Here they go through the real
 * hand-off server to the real ChannelReader, twice for the edit (a retry).
 */
const EDIT_VECTORS_PATH = path.join(
  __dirname,
  '../../../tests/contracts/slack-edit-handoff-vectors.json'
)

describe('Slack edit hand-off from the reader vectors (S7, channel-reader half)', () => {
  it('the Host gets the edit identity as messageId, the original ts as reply anchor, and one run per body', async () => {
    const vectors = JSON.parse(readFileSync(EDIT_VECTORS_PATH, 'utf8')) as {
      originalMessage: SlackMessageHandoff
      editedMessage: SlackMessageHandoff
    }
    const original = vectors.originalMessage
    const edit = vectors.editedMessage
    const originalTs = original.providerMessageTs
    const editTs = String(edit.providerMessageEditTs)
    expect(edit.providerMessageTs).toBe(originalTs)

    const { rpc, reader, warn } = await harness()
    awaitQueuedHandoffs(reader)
    const has = vi.spyOn(internals(reader).processedProviderEvents, 'has')
    const acceptLookups = (key: string) => has.mock.calls.filter(call => call[0] === key).length

    const server = createChannelReaderHandoffServer(reader, HANDOFF_TOKEN)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const post = async (body: unknown) => {
      const address = server.address() as AddressInfo
      const res = await fetch(`http://${address.address}:${address.port}/internal/slack/handoff`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${HANDOFF_TOKEN}`,
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.json() }
    }
    try {
      const ok = { status: 200, body: { ok: true } }
      expect(await post(original)).toEqual(ok)
      expect(await post(edit)).toEqual(ok)
      expect(await post(edit)).toEqual(ok)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }

    // Witnesses: the edit's accept key was looked up for the first delivery and
    // for the retry, and the retry was the one refused as a duplicate.
    expect(acceptLookups(acceptKey(edit.providerEventId))).toBe(2)
    expect(acceptLookups(acceptKey(original.providerEventId))).toBe(1)
    expect(duplicateLines(warn)).toEqual([
      `[Main] Duplicate provider message ignored: ${acceptKey(edit.providerEventId)}`,
    ])
    // The retry made no second run: the Host got the original and the edit once each.
    expect(rpc.sendMessage).toHaveBeenCalledTimes(2)
    expect(
      hostMessages(rpc).map(message => ({
        messageId: message.messageId,
        replyToMessageId: message.replyToMessageId,
        threadId: message.threadId,
        content: message.content,
      }))
    ).toEqual([
      {
        messageId: originalTs,
        replyToMessageId: originalTs,
        threadId: originalTs,
        content: original.content,
      },
      {
        messageId: `${originalTs}:edited:${editTs}`,
        replyToMessageId: originalTs,
        threadId: originalTs,
        content: edit.content,
      },
    ])
  })
})
