/**
 * Issue #1640 R1-M3, X110 (S113, S113-b..e, S114; C3 rows R130, R131, R132) and
 * R1-M3 (b): channel-reader sends the Slack reply thread to mcp-host as
 * `replyThreadId`, apart from the session partition `threadId`. In a channel with
 * `replyInThreads:false`, a message sent inside a thread is answered in that
 * thread. Each case runs the real `slackMessageFromHandoff` and, where it asserts
 * a body, the real `RPCClient.sendMessage` against a fetch stub.
 *
 * The bodies asserted here are copied into
 * `mcp-host/src/workflow/__tests__/fixtures/channelReaderReplyThreadPayloads.ts`,
 * which S115 and S116 feed to the mcp-host consumer. Copy any change there.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SlackMessageHandoff } from '../handoffServer'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import { RPCClient } from '../rpcClient'
import type { CommunicationChannelCRD, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const PROVIDER_TARGET = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-cc',
}

function readerWith(replyInThreads: boolean): ChannelReader {
  const channels: CommunicationChannelCRD[] = [
    {
      name: 'slack-cc',
      namespace: 'channels',
      spec: {
        hostRef: 'test-host',
        slack: [
          { channelId: 'C123', workspaceId: 'T123' },
          { channelId: 'D123', workspaceId: 'T123' },
        ],
        slackSettings: { replyInThreads },
      },
    },
  ]
  return new ChannelReader({
    rpcClient: {} as NonNullable<ChannelReaderOptions['rpcClient']>,
    notificationDeliveryClient: null,
    adapters: new Map(),
    channels,
  })
}

function slackMessage(reader: ChannelReader, handoff: SlackMessageHandoff): Message {
  const message = (
    reader as unknown as {
      slackMessageFromHandoff: (input: SlackMessageHandoff) => Message | null
    }
  ).slackMessageFromHandoff(handoff)
  if (!message) throw new Error('slackMessageFromHandoff refused the handoff')
  return message
}

function handoff(overrides: Partial<SlackMessageHandoff>): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    mentionedTargetBot: false,
    content: 'run the report',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerEventId: 'slack:T123:C123:1700000000.000200',
    providerMessageTs: '1700000000.000200',
    providerTarget: PROVIDER_TARGET,
    ...overrides,
  }
}

/** Sends through the real payload builder and returns the one body the stub received. */
async function sentBody(message: Message): Promise<Record<string, unknown>> {
  const fetchStub = vi.fn(
    async () =>
      new Response(JSON.stringify({ success: true, status: 'completed', response: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
  )
  vi.stubGlobal('fetch', fetchStub)
  const response = await new RPCClient('http://mcp-host.test').sendMessage(message)
  expect(response.success).toBe(true)
  // Witness: the RPC stub received exactly one message.
  expect(fetchStub).toHaveBeenCalledTimes(1)
  const [url, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('http://mcp-host.test/v1/runtime/messages')
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

/** S113: Slack channel, `replyInThreads:false`, message inside a thread. */
const SLACK_CHANNEL_THREAD_IN_THREAD_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'C123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  threadId: '1700000000.000100',
  replyThreadId: '1700000000.000100',
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerEventId: 'slack:T123:C123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}

/** S113-b: Slack channel, `replyInThreads:false`, top-level message. */
const SLACK_CHANNEL_TOP_LEVEL_MESSAGE: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'C123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  replyThreadId: null,
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerEventId: 'slack:T123:C123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}

/** S114: Slack DM, `replyInThreads:true`. */
const SLACK_DM_THREADED_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'D123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  replyThreadId: '1700000000.000200',
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'D123',
    providerEventId: 'slack:T123:D123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}

/** S114: Slack channel, `replyInThreads:true`, message inside a thread. */
const SLACK_CHANNEL_THREADED_REPLY: Record<string, unknown> = {
  content: 'run the report',
  channelType: 'slack',
  channelId: 'C123',
  sender: 'U123',
  timestamp: '2023-11-14T22:13:20.000Z',
  messageId: '1700000000.000200',
  hostRef: 'test-host',
  threadId: '1700000000.000100',
  replyThreadId: '1700000000.000100',
  metadata: {},
  providerIdentity: {
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    providerEventId: 'slack:T123:C123:1700000000.000200',
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'slack-cc',
    },
  },
}

describe('Slack reply thread on the mcp-host payload (X110)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('S113: a channel thread message with replyInThreads:false keeps the thread session and replies in that thread', async () => {
    const body = await sentBody(
      slackMessage(readerWith(false), handoff({ threadTs: '1700000000.000100' }))
    )

    expect(body).toEqual(SLACK_CHANNEL_THREAD_IN_THREAD_REPLY)
    expect(body.threadId).toBe('1700000000.000100')
    expect(body).toHaveProperty('replyThreadId', '1700000000.000100')
  })

  it('S113-b: a top-level channel message with replyInThreads:false has no session thread and replies at the top level', async () => {
    const body = await sentBody(slackMessage(readerWith(false), handoff({})))

    expect(body).toEqual(SLACK_CHANNEL_TOP_LEVEL_MESSAGE)
    expect(body).not.toHaveProperty('threadId')
    expect(body).toHaveProperty('replyThreadId', null)
  })

  it('S113-c: a DM thread message with replyInThreads:false has no session thread and replies in that thread', async () => {
    const body = await sentBody(
      slackMessage(
        readerWith(false),
        handoff({
          providerChannelId: 'D123',
          providerEventId: 'slack:T123:D123:1700000000.000200',
          threadTs: '1700000000.000100',
        })
      )
    )

    expect(body.channelId).toBe('D123')
    expect(body).not.toHaveProperty('threadId')
    expect(body).toHaveProperty('replyThreadId', '1700000000.000100')
  })

  it('a top-level DM message with replyInThreads:false replies at the top level', async () => {
    const body = await sentBody(
      slackMessage(
        readerWith(false),
        handoff({
          providerChannelId: 'D123',
          providerEventId: 'slack:T123:D123:1700000000.000200',
        })
      )
    )

    expect(body.channelId).toBe('D123')
    expect(body).not.toHaveProperty('threadId')
    expect(body).toHaveProperty('replyThreadId', null)
  })

  it('S113-d: a button click inside a channel thread with replyInThreads:false replies in that thread', async () => {
    const message = slackMessage(
      readerWith(false),
      handoff({ threadTs: '1700000000.000100', slackEventKind: 'block_actions' })
    )
    // Witness: the handoff ran as a button click.
    expect(message.slackEventKind).toBe('block_actions')

    const body = await sentBody(message)

    expect(body.threadId).toBe('1700000000.000100')
    expect(body).toHaveProperty('replyThreadId', '1700000000.000100')
  })

  it('S113-e: the reply target of a channel thread message with replyInThreads:false is the thread', () => {
    const reader = readerWith(false)
    const message = slackMessage(reader, handoff({ threadTs: '1700000000.000100' }))
    const replyTarget = (
      reader as unknown as { replyTargetMessageId: (input: Message) => string | undefined }
    ).replyTargetMessageId(message)

    expect(message.replyToMessageId).toBe('1700000000.000100')
    expect(replyTarget).toBe('1700000000.000100')
  })

  it('S114: a DM with replyInThreads:true has no session thread and replies in the response thread', async () => {
    const body = await sentBody(
      slackMessage(
        readerWith(true),
        handoff({
          providerChannelId: 'D123',
          providerEventId: 'slack:T123:D123:1700000000.000200',
          responseThreadTs: '1700000000.000200',
        })
      )
    )

    expect(body).toEqual(SLACK_DM_THREADED_REPLY)
    expect(body).not.toHaveProperty('threadId')
    expect(body.replyThreadId).toBe('1700000000.000200')
  })

  it('S114: a channel thread message with replyInThreads:true uses the thread for both', async () => {
    const body = await sentBody(
      slackMessage(
        readerWith(true),
        handoff({ threadTs: '1700000000.000100', responseThreadTs: '1700000000.000100' })
      )
    )

    expect(body).toEqual(SLACK_CHANNEL_THREADED_REPLY)
    expect(body.threadId).toBe('1700000000.000100')
    expect(body.replyThreadId).toBe('1700000000.000100')
  })

  // RUN-02, X20 (R160, R196): a press on a root card that has replies carries
  // the card's own ts as its thread. In a DM with replyInThreads:false that is
  // not a thread the user wrote in, so the answer stays at the top level. A
  // channel keeps the inbound thread as before.
  it('T-S18-1: a button press on a DM root card with replyInThreads:false replies at the top level', async () => {
    const message = slackMessage(
      readerWith(false),
      handoff({
        providerChannelId: 'D123',
        providerEventId: 'slack:T123:D123:1700000000.000200',
        threadTs: '1700000000.000200',
        slackEventKind: 'block_actions',
      })
    )
    // Witness: the handoff ran as a button click.
    expect(message.slackEventKind).toBe('block_actions')

    const body = await sentBody(message)

    expect(body.channelId).toBe('D123')
    expect(body).not.toHaveProperty('threadId')
    expect(body).toHaveProperty('replyThreadId', null)
  })

  it('T-S18-2: a button press on a channel root card with replyInThreads:false replies in the card thread', async () => {
    const message = slackMessage(
      readerWith(false),
      handoff({ threadTs: '1700000000.000200', slackEventKind: 'block_actions' })
    )
    // Witness: the handoff ran as a button click.
    expect(message.slackEventKind).toBe('block_actions')

    const body = await sentBody(message)

    expect(body.channelId).toBe('C123')
    expect(body.threadId).toBe('1700000000.000200')
    expect(body).toHaveProperty('replyThreadId', '1700000000.000200')
  })

  it('T-S18-3: a typed DM message whose thread is its own ts, with replyInThreads:false, replies at the top level', async () => {
    const body = await sentBody(
      slackMessage(
        readerWith(false),
        handoff({
          providerChannelId: 'D123',
          providerEventId: 'slack:T123:D123:1700000000.000200',
          threadTs: '1700000000.000200',
        })
      )
    )

    expect(body.channelId).toBe('D123')
    expect(body).not.toHaveProperty('threadId')
    expect(body).toHaveProperty('replyThreadId', null)
  })
})
