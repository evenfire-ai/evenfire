import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type SlackEnrollmentHandoff,
  type SlackMessageHandoff,
  createChannelReaderHandoffServer,
} from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import enrollmentAdapterUnavailableAnswer from './fixtures/slack-handoff-response-enrollment-adapter-unavailable.json'
import inFlightAnswer from './fixtures/slack-handoff-response-in-flight.json'
import transientAnswer from './fixtures/slack-handoff-response-transient.json'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// The hand-off answers the reader's tests replay are produced here, by the real
// hand-off server in front of a real ChannelReader and RPCClient. The only fake
// is the mcp-host HTTP boundary (global fetch). The reader's
// test/server.slackAck.test.ts reads the same files, so a change to any of these
// answers fails one side or the other.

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

describe('shared Slack hand-off response fixtures', () => {
  it('the hand-off server emits the shared response fixtures', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    // mcp-host: the first authorize of each event is held until released and
    // then answered 503 (undecided); every other path is unexpected here.
    const authorizations: Array<(response: Response) => void> = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      if (path !== AUTHORIZE_PATH) throw new Error(`unexpected mcp-host request ${path}`)
      return new Promise<Response>(resolve => authorizations.push(resolve))
    })
    vi.stubGlobal('fetch', fetchMock)

    // No adapters: the enrollment hand-off has no Slack adapter to read with.
    const reader = new ChannelReader({
      rpcClient: new RPCClient(MCP_HOST_BASE_URL),
      notificationDeliveryClient: null,
      adapters: new Map(),
    })
    const bearer = ['fixture', 'handoff', randomUUID()].join('-')
    const server = createChannelReaderHandoffServer(reader, bearer)
    let requests = 0
    server.on('request', () => {
      requests += 1
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo

      // in-flight: a second hand-off of an event whose attempt still runs.
      const first = postHandoff(port, bearer, messageHandoff('ev-fixture-in-flight'))
      await vi.waitFor(() => expect(authorizations).toHaveLength(1))
      const inFlight = await postHandoff(port, bearer, messageHandoff('ev-fixture-in-flight'))
      expect(requests).toBe(2)

      // transient: the held attempt's authorization comes back undecided.
      authorizations[0]!(jsonResponse(503, { authorized: false }))
      const transient = await first

      // enrollment-adapter-unavailable: the receiving channel has no adapter.
      const enrollment = await postHandoff(port, bearer, enrollmentHandoff('ev-fixture-enroll'))
      expect(requests).toBe(3)

      // Witness: the message event reached mcp-host's authorize once; the
      // in-flight hand-off and the enrollment hand-off called nothing.
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(transient).toEqual(transientAnswer)
      expect(inFlight).toEqual(inFlightAnswer)
      expect(enrollment).toEqual(enrollmentAdapterUnavailableAnswer)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
