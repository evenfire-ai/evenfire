import { readFileSync } from 'node:fs'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReaderConfig } from '../src/config.js'
import { resolveTeamsTarget, verifySlackTargetSignature } from '../src/controlApiClient.js'
import {
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

// The 200 bodies control-api's verify-signature route returns, for a request with
// `botIdentity: 'required'` and for one with `not_required`; its own route tests
// assert the route output equals these files.
const CONTROL_API_VERIFY_SIGNATURE_BODY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body.json',
  import.meta.url
)
const CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body-no-identity.json',
  import.meta.url
)
// The verify-signature request bodies this package sends, one per identity request;
// control-api's route test re-signs each one and posts it to the real route.
const VERIFY_SIGNATURE_REQUEST_BODY_REQUIRED = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-request-body-required.json',
  import.meta.url
)
const VERIFY_SIGNATURE_REQUEST_BODY_NOT_REQUIRED = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-request-body-not-required.json',
  import.meta.url
)
// The 200 body control-api's Teams target resolve route returns; its own route test
// asserts the route output equals this file.
const CONTROL_API_TEAMS_RESOLVE_BODY = new URL(
  '../../control-api/test/fixtures/teams-resolve-success-body.json',
  import.meta.url
)

function readBody(file: URL): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

const verifyRequest = {
  targetId: 'slack:target-a',
  timestamp: '1764500000',
  signature: 'v0=fake-signature',
  rawBody: Buffer.from('{"type":"event_callback"}'),
  waitMs: 1500,
}
// The slack.message hand-off body this package posts; channel-reader's tests feed
// this file to its hand-off handler.
const SLACK_MESSAGE_HANDOFF_BODY = new URL(
  './fixtures/slack-message-handoff-body.json',
  import.meta.url
)

const cfg = (): ReaderConfig =>
  ({
    controlApiBaseUrl: 'http://control-api:8090',
    controlApiToken: 'test-token',
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate: 'http://channel-reader-{host}:8099',
    channelReaderHandoffToken: 'test-token',
    channelReaderHandoffTimeoutMs: 4000,
  }) as ReaderConfig

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('bodies exchanged with the real producers and consumers', () => {
  it('the result follows the identity request: required reads the id control-api produces', async () => {
    const body = readBody(CONTROL_API_VERIFY_SIGNATURE_BODY)
    expect(body.botUserId).toBe('U0FIXTUREA')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'required' })
    ).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({ botIdentity: 'required' })
  })

  it('the result follows the identity request: required refuses the body without an identity', async () => {
    const body = readBody(CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY)
    expect(body).not.toHaveProperty('botUserId')
    expect(body.ok).toBe(true)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'required' })
    ).resolves.toEqual({ ok: false, status: 502, error: 'slack_bot_user_id_missing' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    ['without an identity', CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY],
    ['with an identity', CONTROL_API_VERIFY_SIGNATURE_BODY],
  ])(
    'the result follows the identity request: not_required gives no bot user id from the body %s',
    async (_name, file) => {
      const body = readBody(file)
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
      vi.stubGlobal('fetch', fetchMock)

      const { botUserId: _ignored, ...target } = body
      await expect(
        verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'not_required' })
      ).resolves.toEqual({ ...target, botUserId: null })
      expect(fetchMock).toHaveBeenCalledOnce()
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toMatchObject({ botIdentity: 'not_required' })
    }
  )

  it.each([
    ['required', VERIFY_SIGNATURE_REQUEST_BODY_REQUIRED, CONTROL_API_VERIFY_SIGNATURE_BODY],
    [
      'not_required',
      VERIFY_SIGNATURE_REQUEST_BODY_NOT_REQUIRED,
      CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY,
    ],
  ] as const)(
    'posts the %s verify-signature request body control-api consumes',
    async (botIdentity, requestFile, responseFile) => {
      const fixture = readBody(requestFile)
      expect(fixture.botIdentity).toBe(botIdentity)
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => readBody(responseFile),
      })
      vi.stubGlobal('fetch', fetchMock)
      const request = {
        targetId: 'slack:target-a',
        timestamp: String(fixture.timestamp),
        signature: String(fixture.signature),
        rawBody: Buffer.from(String(fixture.rawBodyBase64), 'base64'),
      }

      const result =
        botIdentity === 'required'
          ? await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
          : await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'not_required' })

      expect(result.ok).toBe(true)
      expect(fetchMock).toHaveBeenCalledOnce()
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toEqual(fixture)
    }
  )

  it("resolveTeamsTarget accepts the 200 body control-api's resolve route produces", async () => {
    const body = readBody(CONTROL_API_TEAMS_RESOLVE_BODY)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(resolveTeamsTarget(cfg(), { targetId: 'teams:target-a' })).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(String(url)).toBe(
      `http://control-api:8090/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
        'teams:target-a'
      )}/resolve`
    )
    expect(init.method).toBe('GET')
  })

  // The hand-off is composed by the real server: control-api's verify-signature body
  // and the Slack request bytes go in over HTTP, and the body channel-reader receives
  // comes out. Row 1 is the shared request fixture, whose mention leads the text. Row 2
  // moves the mention to the end, so a server that only counted or stripped a leading
  // mention would hand off a different body for it.
  it.each([
    ['the shared request fixture (leading mention)', '<@U0FIXTUREA> /approve', false],
    ['the fixture with the mention after the command', '/approve <@U0FIXTUREA>', true],
  ] as const)(
    'the server hands off the slack.message body channel-reader consumes, for %s',
    async (_name, eventText, rewriteText) => {
      const fixture = readBody(VERIFY_SIGNATURE_REQUEST_BODY_REQUIRED)
      const fixturePayload = JSON.parse(
        Buffer.from(String(fixture.rawBodyBase64), 'base64').toString('utf8')
      ) as { event: { text: string } }
      let rawBody = Buffer.from(String(fixture.rawBodyBase64), 'base64')
      if (rewriteText) {
        fixturePayload.event.text = eventText
        rawBody = Buffer.from(JSON.stringify(fixturePayload))
      }
      expect(fixturePayload.event.text).toBe(eventText)

      // Each row gets its own server module: both rows carry the same event id, and the
      // module-level dedupe would otherwise ignore the second delivery.
      vi.resetModules()
      const { createServer } = await import('../src/server.js')
      const controlApi = await startFakeControlApi({
        slackTargets: [
          {
            targetId: 'slack:target-a',
            hostRef: 'agent-a',
            namespace: 'channels',
            name: 'slack-app',
            botUserId: 'U0FIXTUREA',
            providerWorkspaceId: 'T0FIXTURE1',
            replyOnlyWhenMentioned: true,
            replyInThreads: true,
          },
        ],
      })
      controlApi.setSlackVerifyResponse('slack:target-a', {
        status: 200,
        body: readBody(CONTROL_API_VERIFY_SIGNATURE_BODY),
      })
      const channelReader = await startFakeChannelReader()
      const readerConfig: ReaderConfig = {
        port: 0,
        mcpHostBaseUrl: '',
        mcpHostRef: '',
        mcpHostTargets: [],
        enabledMedia: new Set(['slack']),
        mcpHostTimeoutMs: 5000,
        mcpHostMessageTimeoutMs: 120_000,
        rateLimitWindowMs: 60_000,
        rateLimitMaxRequests: 120,
        controlApiBaseUrl: controlApi.baseUrl,
        controlApiToken: 'test-token',
        controlApiTimeoutMs: 4000,
        channelReaderUrlTemplate: channelReader.urlTemplate,
        channelReaderHandoffToken: 'test-token',
        channelReaderHandoffTimeoutMs: 4000,
      }
      const reader: http.Server = createServer(readerConfig)
      try {
        await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
        const readerUrl = new URL('http://127.0.0.1')
        readerUrl.port = String((reader.address() as AddressInfo).port)
        readerUrl.pathname = `/webhooks/slack/${encodeURIComponent('slack:target-a')}`

        // The fixture is signed at a fixed time, and control-api (and its fake) refuses a
        // timestamp more than 300 s from now before any other work. Put the clock at the
        // fixture's signing time so the shared request stays byte-for-byte unchanged.
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(Number(fixture.timestamp) * 1000)
        const response = await fetch(readerUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-slack-request-timestamp': String(fixture.timestamp),
            'x-slack-signature': String(fixture.signature),
          },
          body: rawBody,
        })
        const responseBody = (await response.json()) as Record<string, unknown>
        expect(response.status).toBe(200)
        expect(responseBody).toEqual({ ok: true })
        expect(responseBody).not.toHaveProperty('ignored')

        const handoffs = await waitForHandoffs(channelReader, 1)
        expect(handoffs).toHaveLength(1)
        expect(handoffs[0]!.host).toBe('agent-a')
        expect(handoffs[0]!.path).toBe('/internal/slack/handoff')
        expect(handoffs[0]!.body).toEqual(
          JSON.parse(readFileSync(SLACK_MESSAGE_HANDOFF_BODY, 'utf8'))
        )
        expect(controlApi.slackVerifyRequests).toEqual([
          {
            targetId: 'slack:target-a',
            botIdentity: 'required',
            timestamp: fixture.timestamp,
            signature: fixture.signature,
          },
        ])
      } finally {
        vi.useRealTimers()
        reader.closeAllConnections()
        await new Promise<void>(resolve => reader.close(() => resolve()))
        await controlApi.close()
        await channelReader.close()
      }
    }
  )
})
