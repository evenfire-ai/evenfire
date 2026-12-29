import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { config } from '../config'
import {
  type SlackEnrollmentHandoff,
  type SlackMessageHandoff,
  createChannelReaderHandoffServer,
} from '../handoffServer'
import { CONVERSATION_QUEUE_FULL_NOTICE, ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'
import type { ChannelAdapter } from '../types'
import conversationQueueSaturatedAnswer from './fixtures/slack-handoff-response-conversation-queue-saturated.json'
import enrollmentAdapterUnavailableAnswer from './fixtures/slack-handoff-response-enrollment-adapter-unavailable.json'
import handlerThrewAnswer from './fixtures/slack-handoff-response-handler-threw.json'
import messageAdapterUnavailableAnswer from './fixtures/slack-handoff-response-message-adapter-unavailable.json'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The hand-off answers the reader's tests replay are produced here, by the real
// hand-off server in front of a real ChannelReader and RPCClient. The fakes are
// the mcp-host HTTP boundary (global fetch) and, where a case needs one, the
// Slack provider adapter. The reader's test/server.slackAck.test.ts reads the
// same files, so a change to any of these answers fails one side or the other.

type HandoffAnswer = { status: number; body: unknown }

const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`
const AUTHORIZE_PATH = '/v1/runtime/provider-messages/authorize'

const providerTarget = {
  hostRef: 'test-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-a',
}

function messageHandoff(eventId: string): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content: 'hello bot',
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: `slack:T0FIXTURE:C0FIXTURE:${eventId}`,
    providerMessageTs: '1764500000.000100',
    responseThreadTs: null,
    providerTarget,
    mentionedTargetBot: true,
  }
}

function enrollmentHandoff(eventId: string): SlackEnrollmentHandoff {
  return {
    kind: 'slack.enrollment',
    nonce: '135791',
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'D0FIXTURE',
    providerChannelType: 'im',
    providerChannelTitle: null,
    providerEventId: `slack:T0FIXTURE:D0FIXTURE:${eventId}`,
    responseThreadTs: null,
    providerTarget,
  }
}

function postHandoff(port: number, bearer: string, body: unknown): Promise<HandoffAnswer> {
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function slackAdapter(canDeliver: boolean): ChannelAdapter {
  return {
    channelType: 'slack',
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    canDeliver: vi.fn(() => canDeliver),
    fetchMessages: vi.fn(async () => []),
    sendMessage: vi.fn(async () => 'sent'),
    editMessage: vi.fn(async () => undefined),
  }
}

/** A reader whose Slack channel `slack-a` is bound to `adapter`. */
async function readerBoundTo(adapter: ChannelAdapter): Promise<ChannelReader> {
  const channel = adapterTestChannel('slack', providerTarget.communicationChannelName)
  const reader = new ChannelReader({
    rpcClient: new RPCClient(MCP_HOST_BASE_URL),
    notificationDeliveryClient: null,
    adapters: new Map([[channelAdapterKey('slack', channel), adapter]]),
    channels: [channel],
  })
  await reader.initializeAdapters(channelCredentials([channel]))
  return reader
}

async function withHandoffServer(
  reader: ChannelReader,
  run: (post: (body: unknown) => Promise<HandoffAnswer>) => Promise<void>
): Promise<number> {
  const bearer = ['fixture', 'handoff', randomUUID()].join('-')
  const server = createChannelReaderHandoffServer(reader, bearer)
  let requests = 0
  server.on('request', () => {
    requests += 1
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    await run(body => postHandoff(port, bearer, body))
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  return requests
}

function silenceConsole(): void {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
}

describe('shared Slack hand-off response fixtures', () => {
  it('the hand-off server emits the shared adapter-unavailable fixtures', async () => {
    silenceConsole()
    // mcp-host: no path is expected; every request is recorded and refused.
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      throw new Error(`unexpected mcp-host request ${new URL(String(input)).pathname}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    // message-adapter-unavailable, producer 1 (X205, R227): no adapter resolves.
    // enrollment-adapter-unavailable (R131): the receiving channel has no adapter.
    const withoutAdapter = new ChannelReader({
      rpcClient: new RPCClient(MCP_HOST_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const answers: HandoffAnswer[] = []
    const requestsWithout = await withHandoffServer(withoutAdapter, async post => {
      answers.push(await post(messageHandoff('ev-fixture-no-adapter')))
      answers.push(await post(enrollmentHandoff('ev-fixture-enroll')))
    })

    // message-adapter-unavailable, producer 2 (X205, R229): the adapter that
    // resolves cannot deliver.
    const undeliverable = slackAdapter(false)
    const withUndeliverable = await readerBoundTo(undeliverable)
    const requestsUndeliverable = await withHandoffServer(withUndeliverable, async post => {
      answers.push(await post(messageHandoff('ev-fixture-undeliverable')))
    })

    // Witnesses: the server answered every hand-off, and the resolved adapter
    // was asked whether it can deliver, once.
    expect(requestsWithout).toBe(2)
    expect(requestsUndeliverable).toBe(1)
    expect(undeliverable.canDeliver).toHaveBeenCalledTimes(1)
    expect(answers).toEqual([
      messageAdapterUnavailableAnswer,
      enrollmentAdapterUnavailableAnswer,
      messageAdapterUnavailableAnswer,
    ])
    // Refused before the enqueue: no job reached mcp-host's authorize.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('the same message hand-off with a deliverable adapter is accepted and its job authorizes', async () => {
    silenceConsole()
    // Positive control for the fixture above: only the adapter differs. The
    // authorize answers 403, so the job ends there (R204) and creates nothing.
    const paths: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path !== AUTHORIZE_PATH) throw new Error(`unexpected mcp-host request ${path}`)
      return jsonResponse(403, { error: 'forbidden' })
    })
    vi.stubGlobal('fetch', fetchMock)

    const deliverable = slackAdapter(true)
    const reader = await readerBoundTo(deliverable)
    let answer: HandoffAnswer | undefined
    const requests = await withHandoffServer(reader, async post => {
      answer = await post(messageHandoff('ev-fixture-deliverable'))
    })
    await reader.flushConversationQueues()

    expect(requests).toBe(1)
    expect(deliverable.canDeliver).toHaveBeenCalledTimes(1)
    expect(answer).toEqual({ status: 200, body: { ok: true } })
    expect(answer).not.toEqual(messageAdapterUnavailableAnswer)
    expect(paths).toEqual([AUTHORIZE_PATH])
  })

  it('the hand-off server emits the shared handler-threw fixture, and the repeat is accepted', async () => {
    silenceConsole()
    const paths: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      paths.push(new URL(String(input)).pathname)
      return jsonResponse(403, { error: 'forbidden' })
    })
    vi.stubGlobal('fetch', fetchMock)

    // The handler throws before it accepts the event: its check that the adapter
    // can deliver fails once.
    const adapter = slackAdapter(true)
    vi.mocked(adapter.canDeliver!).mockImplementationOnce(() => {
      throw new Error('fixture adapter failure')
    })
    const reader = await readerBoundTo(adapter)
    const answers: HandoffAnswer[] = []
    const requests = await withHandoffServer(reader, async post => {
      answers.push(await post(messageHandoff('ev-fixture-threw')))
      // Nothing of the first delivery reached mcp-host.
      expect(paths).toEqual([])
      answers.push(await post(messageHandoff('ev-fixture-threw')))
    })
    await reader.flushConversationQueues()

    expect(requests).toBe(2)
    expect(adapter.canDeliver).toHaveBeenCalledTimes(2)
    expect(answers).toEqual([handlerThrewAnswer, { status: 200, body: { ok: true } }])
    // The throw left no accept mark: the repeat of the same event ran, once.
    expect(paths).toEqual([AUTHORIZE_PATH])
  })

  it('the hand-off server emits the shared queue-saturated fixture for a full conversation queue', async () => {
    silenceConsole()
    const warn = vi.mocked(console.warn)
    // mcp-host: every authorize is held until released, so the first job keeps
    // running and the queue of its key stays full while the third hand-off
    // arrives. Released with 403, each job then ends at authorize (R204).
    const authorizations: Array<(response: Response) => void> = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      if (path !== AUTHORIZE_PATH) throw new Error(`unexpected mcp-host request ${path}`)
      return new Promise<Response>(resolve => authorizations.push(resolve))
    })
    vi.stubGlobal('fetch', fetchMock)

    // The per-key bound is read from CLERUM_CONVERSATION_QUEUE_MAX_DEPTH at load
    // (vitest.config.ts: 64); lower it for this test and restore it, as
    // inboundConcurrency.test.ts does.
    const savedMaxDepth = config.perConversationQueueMaxDepth
    config.perConversationQueueMaxDepth = 2
    const adapter = slackAdapter(true)
    const reader = await readerBoundTo(adapter)
    const answers: HandoffAnswer[] = []
    try {
      const requests = await withHandoffServer(reader, async post => {
        // One sender, one conversation key: the first job runs (held at
        // authorize), the second waits behind it, and the third finds the key
        // at its bound of 2.
        answers.push(await post(messageHandoff('ev-fixture-queue-1')))
        await vi.waitFor(() => expect(authorizations).toHaveLength(1))
        answers.push(await post(messageHandoff('ev-fixture-queue-2')))
        answers.push(await post(messageHandoff('ev-fixture-queue-3')))
      })

      expect(requests).toBe(3)
      expect(answers).toEqual([
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true } },
        conversationQueueSaturatedAnswer,
      ])
      // Witnesses: the queue was full, not refused for another reason. Only
      // the first job had reached authorize, the saturation was logged at 2/2,
      // and the one notice of the episode went to the conversation.
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).startsWith('[Main] Per-conversation FIFO queue saturated for slack:')
        )
      ).toHaveLength(1)
      expect(
        String(warn.mock.calls.find(call => String(call[0]).includes('saturated'))?.[0])
      ).toMatch(/\(2\/2\)$/)
      await vi.waitFor(() =>
        expect(
          vi
            .mocked(adapter.sendMessage)
            .mock.calls.filter(call => call[1] === CONVERSATION_QUEUE_FULL_NOTICE)
        ).toHaveLength(1)
      )
    } finally {
      // Drain: answer every authorize as it arrives until the queue is empty.
      const drained = reader.flushConversationQueues()
      let settled = false
      void drained.then(() => {
        settled = true
      })
      let released = 0
      while (!settled) {
        while (released < authorizations.length) {
          authorizations[released]!(jsonResponse(403, { error: 'forbidden' }))
          released += 1
        }
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      config.perConversationQueueMaxDepth = savedMaxDepth
    }
    // The two accepted jobs both ran to authorize once the queue drained.
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
