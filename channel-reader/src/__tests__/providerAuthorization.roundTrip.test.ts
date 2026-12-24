/**
 * channel-reader's half of the resolve answer round trip.
 *
 * Each case names a control-api resolve answer recorded in
 * tests/contracts/control-api-resolve-response-bodies.json and the authorize
 * answer mcp-host builds from it. mcp-host's
 * src/__tests__/providerMessageAuthorization.roundTrip.test.ts serves the same
 * recorded answers to its real resolve client and asserts exactly these
 * authorize answers. Here a local HTTP server plays mcp-host's authorize route,
 * the real RPCClient parses its answer, and the real ChannelReader decides
 * whether to send the unresolved-sender notice and cache the provider event.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { AUTHORIZATION_UNAVAILABLE_NOTICE, ChannelReader, type ChannelReaderOptions } from '../main'
import { RPCClient } from '../rpcClient'
import type { ChannelAdapter, Message } from '../types'

const mockCfg = vi.hoisted(() => ({
  devMode: true,
  hostRef: 'round-trip-host',
  mcpHostUrl: 'http://mcp-host.test',
  namespace: '',
  pollIntervalSeconds: 1,
  devChannelConfig: undefined,
  profileUiUrl: undefined as string | undefined,
}))

vi.mock('../config', () => ({
  get config() {
    return mockCfg
  },
}))

interface RecordedResolveAnswer {
  case: string
  status: number
  body: Record<string, unknown>
}

const RECORDED_ANSWERS = (
  JSON.parse(
    readFileSync(
      resolve(__dirname, '../../../tests/contracts/control-api-resolve-response-bodies.json'),
      'utf8'
    )
  ) as { cases: RecordedResolveAnswer[] }
).cases

function recordedAnswer(name: string): RecordedResolveAnswer {
  const found = RECORDED_ANSWERS.find(entry => entry.case === name)
  if (!found) throw new Error(`No recorded resolve answer named "${name}"`)
  return found
}

const AUTHORIZE_PATH = '/v1/runtime/provider-messages/authorize'

describe('unresolved-sender notice over the authorize answers of the recorded resolve answers', () => {
  let server: http.Server
  let baseUrl = ''
  let authorizeAnswer: Record<string, unknown> | null = null
  const authorizeRequests: Array<{ headers: http.IncomingHttpHeaders; body: unknown }> = []
  const unexpectedPaths: string[] = []

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        if (req.method !== 'POST' || req.url !== AUTHORIZE_PATH || !authorizeAnswer) {
          unexpectedPaths.push(`${req.method} ${req.url}`)
          res.writeHead(599, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unexpected_request_in_round_trip_test' }))
          return
        }
        authorizeRequests.push({
          headers: req.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(authorizeAnswer))
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()))
  })

  afterEach(() => {
    authorizeRequests.length = 0
    unexpectedPaths.length = 0
    authorizeAnswer = null
  })

  function buildReader() {
    const sendEphemeral = vi.fn(
      async (_channelId: string, _userId: string, _content: string, _threadTs: string | null) => {}
    )
    const adapter: ChannelAdapter = {
      channelType: 'slack',
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => undefined),
      editMessage: vi.fn(async () => undefined),
      sendEphemeral,
    }
    const reader = new ChannelReader({
      rpcClient: new RPCClient(baseUrl) as unknown as NonNullable<
        ChannelReaderOptions['rpcClient']
      >,
      adapters: new Map([['slack', adapter]]),
      sleep: async () => undefined,
    })
    const processedProviderEvents = (
      reader as unknown as { processedProviderEvents: Map<string, unknown> }
    ).processedProviderEvents
    return { reader, adapter, sendEphemeral, processedProviderEvents }
  }

  const message = (eventId: string): Message => ({
    channelType: 'slack',
    channelId: 'C_ROUND_TRIP',
    sender: 'U_ROUND_TRIP',
    content: 'hello',
    timestamp: new Date(),
    messageId: `msg-${eventId}`,
    providerIdentity: {
      medium: 'slack',
      providerUserId: 'U_ROUND_TRIP',
      providerWorkspaceId: 'T_ROUND_TRIP',
      providerChannelId: 'C_ROUND_TRIP',
      providerEventId: eventId,
    },
  })

  function expectOneAuthorizeRequest(eventId: string): void {
    expect(unexpectedPaths).toEqual([])
    expect(authorizeRequests).toHaveLength(1)
    expect(authorizeRequests[0]!.headers['x-clerum-edge-caller']).toBe('channel-reader')
    expect(authorizeRequests[0]!.body).toEqual({
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U_ROUND_TRIP',
        providerWorkspaceId: 'T_ROUND_TRIP',
        providerChannelId: 'C_ROUND_TRIP',
        providerEventId: eventId,
      },
      message: { id: `msg-${eventId}`, text: 'hello' },
    })
  }

  // The status of each recorded answer is checked here too, so a renamed case
  // or a changed status in the recording fails this file instead of silently
  // pairing a stale authorize answer with it.
  it.each([
    ['bot token without the email lookup scope', 403],
    ['slack lookup provider failure', 502],
  ] as const)(
    'a %s answer sends only the authorization-unavailable notice, caches nothing, and the redelivered event is authorized again',
    async (caseName, recordedStatus) => {
      expect(recordedAnswer(caseName).status).toBe(recordedStatus)
      // mcp-host's authorize answer for this recorded resolve answer.
      authorizeAnswer = { authorized: false, reason: 'error' }
      const { reader, sendEphemeral, processedProviderEvents } = buildReader()

      await reader.handleMessages([message('evt-error')])

      expectOneAuthorizeRequest('evt-error')
      // Not the unresolved-sender notice: the authorization was not decided.
      expect(sendEphemeral.mock.calls).toEqual([
        ['C_ROUND_TRIP', 'U_ROUND_TRIP', AUTHORIZATION_UNAVAILABLE_NOTICE, null],
      ])
      expect(processedProviderEvents.size).toBe(0)

      // Nothing cached: the same provider event reaches authorization again.
      await reader.handleMessages([message('evt-error')])
      expect(authorizeRequests).toHaveLength(2)
      // One notice per sender and conversation per minute.
      expect(sendEphemeral).toHaveBeenCalledTimes(1)
    }
  )

  it.each([
    ['sender whose email matches no user', 404],
    ['matched user without access to the receiving channel', 403],
    ['key disabled by an admin removal', 403],
  ] as const)(
    'a %s answer sends one notice, caches the event, and drops its redelivery',
    async (caseName, recordedStatus) => {
      expect(recordedAnswer(caseName).status).toBe(recordedStatus)
      // mcp-host's authorize answer for this recorded resolve answer.
      authorizeAnswer = { authorized: false, reason: 'unresolved' }
      const { reader, sendEphemeral, processedProviderEvents } = buildReader()

      await reader.handleMessages([message('evt-unresolved')])

      expectOneAuthorizeRequest('evt-unresolved')
      expect(sendEphemeral).toHaveBeenCalledTimes(1)
      const [channelId, userId, content] = sendEphemeral.mock.calls[0]!
      expect(channelId).toBe('C_ROUND_TRIP')
      expect(userId).toBe('U_ROUND_TRIP')
      expect(content).not.toContain('@')
      expect([...processedProviderEvents.keys()]).toEqual(['provider:evt-unresolved'])

      // Cached: the redelivered event never reaches authorization.
      await reader.handleMessages([message('evt-unresolved')])
      expect(authorizeRequests).toHaveLength(1)
      expect(sendEphemeral).toHaveBeenCalledTimes(1)
    }
  )
})
