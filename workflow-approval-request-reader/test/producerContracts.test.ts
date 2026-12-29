import { readFileSync } from 'node:fs'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
// channel-reader's real hand-off server; the module imports only Node built-ins and
// channel-reader's own logger.
import { createChannelReaderHandoffServer } from '../../channel-reader/src/handoffServer.js'
import type { ReaderConfig } from '../src/config.js'
import { resolveTeamsTarget, verifySlackTargetSignature } from '../src/controlApiClient.js'
import {
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

// The 200 body control-api's verify-signature route returns for a `required` request
// that does not send `opensThread`, as a control-api older than the reader answers every
// `required` request: no `threadState`. Its route tests assert the route output equals
// this file. This package reads it only for the row "new reader, old control-api",
// which the reader refuses with 502 `slack_thread_state_missing`.
const CONTROL_API_VERIFY_SIGNATURE_BODY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body.json',
  import.meta.url
)
// The 200 body control-api's verify-signature route returns for the required request
// fixture, which carries `opensThread`; its route test asserts the route output equals it.
const CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body-thread-state.json',
  import.meta.url
)
// The 200 bodies control-api's verify-signature route returns for a `required` request
// whose thread state is `sole` or `shared`; its route tests assert the route output equals
// each file.
const CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE_SOLE = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body-thread-state-sole.json',
  import.meta.url
)
const CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE_SHARED = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body-thread-state-shared.json',
  import.meta.url
)
// The 200 body control-api's verify-signature route returns for a `not_required` request.
const CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body-no-identity.json',
  import.meta.url
)
// The verify-signature request bodies this package sends, one per identity request;
// control-api's route test re-signs each one and posts it to the real route. The
// required one is the request the server sends for its raw body, captured below.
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

/**
 * The verify result the reader builds from a control-api body: every field but the
 * stored `replyOnlyWhenMentioned`, which the reader no longer reads.
 */
function readTarget(body: Record<string, unknown>): Record<string, unknown> {
  const { replyOnlyWhenMentioned: _notRead, ...target } = body
  return target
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
// The Slack hand-off bodies shared with channel-reader, whose tests feed them to its
// real hand-off handler.
const SLACK_MESSAGE_HANDOFF_VECTORS = new URL(
  '../../tests/contracts/slack-message-handoff-vectors.json',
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
  it('the result follows the identity request: required reads the id and the thread state control-api produces', async () => {
    const body = readBody(CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE)
    expect(body.botUserId).toBe('U0FIXTUREA')
    expect(body.threadState).toBe('none')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), {
        ...verifyRequest,
        botIdentity: 'required',
        opensThread: false,
      })
    ).resolves.toEqual(readTarget(body))
    expect(fetchMock).toHaveBeenCalledOnce()
    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      botIdentity: 'required',
      opensThread: false,
    })
  })

  it.each([
    ['sole', CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE_SOLE],
    ['shared', CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE_SHARED],
  ])(
    'the result follows the identity request: required reads the thread state %s control-api produces',
    async (expectedState, file) => {
      const body = readBody(file)
      expect(body.botUserId).toBe('U0FIXTUREA')
      expect(body.threadState).toBe(expectedState)
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
      vi.stubGlobal('fetch', fetchMock)

      await expect(
        verifySlackTargetSignature(cfg(), {
          ...verifyRequest,
          botIdentity: 'required',
          opensThread: false,
        })
      ).resolves.toEqual(readTarget(body))
      expect(fetchMock).toHaveBeenCalledOnce()
    }
  )

  // The one row that reads control-api's body without `threadState`: a reader that
  // sends `opensThread` to a control-api older than it gets the bot's id and no thread
  // state, and refuses rather than read the state as `none`.
  it('new reader, old control-api: a required answer without threadState is refused with 502 slack_thread_state_missing', async () => {
    const body = readBody(CONTROL_API_VERIFY_SIGNATURE_BODY)
    expect(body.botUserId).toBe('U0FIXTUREA')
    expect(body).not.toHaveProperty('threadState')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), {
        ...verifyRequest,
        botIdentity: 'required',
        opensThread: false,
      })
    ).resolves.toEqual({ ok: false, status: 502, error: 'slack_thread_state_missing' })
    // Witness: the request went out once and carried `opensThread`.
    expect(fetchMock).toHaveBeenCalledOnce()
    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      botIdentity: 'required',
      opensThread: false,
    })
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
    ['with an identity and a thread state', CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE],
  ])(
    'the result follows the identity request: not_required gives no bot user id and no thread state from the body %s',
    async (_name, file) => {
      const body = readBody(file)
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
      vi.stubGlobal('fetch', fetchMock)

      const { botUserId: _ignored, ...target } = readTarget(body)
      await expect(
        verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'not_required' })
      ).resolves.toEqual({ ...target, botUserId: null, threadState: null })
      expect(fetchMock).toHaveBeenCalledOnce()
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toMatchObject({ botIdentity: 'not_required' })
    }
  )

  it('posts the not_required verify-signature request body control-api consumes', async () => {
    const fixture = readBody(VERIFY_SIGNATURE_REQUEST_BODY_NOT_REQUIRED)
    expect(fixture.botIdentity).toBe('not_required')
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => readBody(CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await verifySlackTargetSignature(cfg(), {
      targetId: 'slack:target-a',
      timestamp: String(fixture.timestamp),
      signature: String(fixture.signature),
      rawBody: Buffer.from(String(fixture.rawBodyBase64), 'base64'),
      waitMs: 1500,
      botIdentity: 'not_required',
    })

    expect(result.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual(fixture)
  })

  // S11 (X8): the required request fixture is the request the real server sends for the
  // fixture's Slack bytes. The server computes `opensThread` itself (a text approval
  // command opens no thread), so the fixture is checked against the producer, not
  // written from the type. The request is captured at the fetch boundary, on its way to
  // control-api, whose answer is the thread-state body its route test pins for this
  // fixture.
  it('the server sends the required verify-signature fixture', async () => {
    const fixture = readBody(VERIFY_SIGNATURE_REQUEST_BODY_REQUIRED)
    expect(fixture.botIdentity).toBe('required')
    const realFetch = globalThis.fetch
    const verifyBodies: unknown[] = []
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.endsWith('/verify-signature')) verifyBodies.push(JSON.parse(String(init?.body)))
      return realFetch(input, init)
    })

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
      body: readBody(CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE),
    })
    const channelReader = await startFakeChannelReader()
    const reader: http.Server = createServer({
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
    })
    try {
      await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
      const readerUrl = new URL('http://127.0.0.1')
      readerUrl.port = String((reader.address() as AddressInfo).port)
      readerUrl.pathname = `/webhooks/slack/${encodeURIComponent('slack:target-a')}`

      // The fixture is signed at a fixed time, and control-api's fake refuses a timestamp
      // more than 300 s from now. Put the clock at the fixture's signing time so the
      // request the server sends carries the fixture's own timestamp.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Number(fixture.timestamp) * 1000)
      const response = await realFetch(readerUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': String(fixture.timestamp),
          'x-slack-signature': String(fixture.signature),
        },
        body: Buffer.from(String(fixture.rawBodyBase64), 'base64'),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })

      // Witness: exactly one verify request left the server.
      expect(verifyBodies).toHaveLength(1)
      expect(verifyBodies[0]).toEqual(fixture)
      expect(fixture.opensThread).toBe(false)
      // control-api's fake received that one request, with the same `opensThread`.
      expect(controlApi.slackVerifyRequests).toHaveLength(1)
      expect(controlApi.slackVerifyRequests[0]!.opensThread).toBe(false)
      await waitForHandoffs(channelReader, 1)
    } finally {
      vi.useRealTimers()
      reader.closeAllConnections()
      await new Promise<void>(resolve => reader.close(() => resolve()))
      await controlApi.close()
      await channelReader.close()
    }
  })

  it("resolveTeamsTarget accepts the 200 body control-api's resolve route produces", async () => {
    const body = readBody(CONTROL_API_TEAMS_RESOLVE_BODY)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(resolveTeamsTarget(cfg(), { targetId: 'teams:target-a' })).resolves.toEqual(
      readTarget(body)
    )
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

      // Each row gets its own server module, so no module-level state of one row reaches
      // the other.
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
      // The reader sends `opensThread` with every message, and control-api answers the
      // thread state for it: this is control-api's real answer to the required request
      // with `opensThread: false`, pinned by its route test.
      controlApi.setSlackVerifyResponse('slack:target-a', {
        status: 200,
        body: readBody(CONTROL_API_VERIFY_SIGNATURE_BODY_THREAD_STATE),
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
            // A text approval command never opens a thread.
            opensThread: false,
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

  // S12 (X7): the real reader posts each Slack message hand-off kind to channel-reader's
  // real hand-off server, which answers 200. The two message bodies equal the shared
  // vectors, which channel-reader's own tests feed to its real handler; the click bodies
  // carry the same keys as the plain message vector, and the download click adds its run
  // id. No body carries the retry number.
  it('the Slack hand-off bodies equal the shared vectors', async () => {
    const vectors = JSON.parse(readFileSync(SLACK_MESSAGE_HANDOFF_VECTORS, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    const plainVector = vectors.plainMessage!
    const fileVector = vectors.messageWithFilesStrippedMention!
    // The vector's other keys, asserted present on every captured body as the witness.
    const plainKeys = [
      'kind',
      'content',
      'providerUserId',
      'providerWorkspaceId',
      'providerChannelId',
      'providerEventId',
      'providerMessageTs',
      'threadTs',
      'responseThreadTs',
      'mentionedTargetBot',
      'slackEventKind',
      'providerTarget',
    ]
    expect(Object.keys(plainVector).sort()).toEqual([...plainKeys].sort())
    expect(Object.keys(fileVector).sort()).toEqual([...plainKeys, 'attachments'].sort())

    const received: Array<{ path: string; body: Record<string, unknown> }> = []
    const handoffServer = createChannelReaderHandoffServer(
      {
        handleSlackHandoff: async request => {
          received.push({ path: '/internal/slack/handoff', body: { ...request } })
          return { ok: true }
        },
      },
      'test-token'
    )
    await new Promise<void>(resolve => handoffServer.listen(0, '127.0.0.1', resolve))
    const handoffUrl = new URL('http://127.0.0.1')
    handoffUrl.port = String((handoffServer.address() as AddressInfo).port)

    vi.resetModules()
    const { createServer } = await import('../src/server.js')
    const target = {
      targetId: 'slack:vector-target',
      hostRef: 'test-host',
      namespace: 'channels',
      name: 'slack-cc',
      botUserId: 'U0BOT',
      providerWorkspaceId: 'T123',
      replyOnlyWhenMentioned: true,
      replyInThreads: false,
    }
    const controlApi = await startFakeControlApi({ slackTargets: [target] })
    const reader: http.Server = createServer({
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
      channelReaderUrlTemplate: handoffUrl.origin,
      channelReaderHandoffToken: 'test-token',
      channelReaderHandoffTimeoutMs: 4000,
    })
    try {
      await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
      const readerUrl = new URL('http://127.0.0.1')
      readerUrl.port = String((reader.address() as AddressInfo).port)
      readerUrl.pathname = `/webhooks/slack/${encodeURIComponent(target.targetId)}`
      const post = async (contentType: string, body: string) => {
        const response = await fetch(readerUrl, {
          method: 'POST',
          headers: {
            'content-type': contentType,
            'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
            'x-slack-signature': 'v0=fake-signature',
            // A retry number on every delivery: none of the bodies may carry it.
            'x-slack-retry-num': '1',
          },
          body,
        })
        return { status: response.status, body: await response.json() }
      }
      const postEvent = (event: Record<string, unknown>, eventId: string) =>
        post(
          'application/json',
          JSON.stringify({
            type: 'event_callback',
            team_id: 'T123',
            api_app_id: 'A0FIXTURE01',
            event_id: eventId,
            event_time: 1710005000,
            authorizations: [{ team_id: 'T123', user_id: target.botUserId, is_bot: true }],
            event,
          })
        )
      const postClick = (value: string, triggerId: string) =>
        post(
          'application/x-www-form-urlencoded',
          new URLSearchParams({
            payload: JSON.stringify({
              type: 'block_actions',
              trigger_id: triggerId,
              user: { id: 'U123' },
              team: { id: 'T123' },
              channel: { id: 'C123' },
              message: { ts: '1710009000.000003' },
              actions: [{ value }],
            }),
          }).toString()
        )
      const slackFile = (id: string, name: string, size: number) => ({
        id,
        name,
        title: name,
        mimetype: 'text/plain',
        size,
        file_access: 'visible',
        is_external: false,
        url_private: `https://files.slack.com/files-pri/T123-${id}/${name}`,
        url_private_download: `https://files.slack.com/files-pri/T123-${id}/download/${name}`,
      })
      const messageEvent = (text: string, ts: string, clientMsgId: string) => ({
        type: 'message',
        channel: 'C123',
        channel_type: 'channel',
        team: 'T123',
        user: 'U123',
        text,
        ts,
        event_ts: ts,
        client_msg_id: clientMsgId,
      })

      const ok = { status: 200, body: { ok: true } }
      expect(
        await postEvent(
          messageEvent(
            `<@${target.botUserId}> hello`,
            '1710009000.000001',
            '00000000-0000-4000-8000-0000000000a1'
          ),
          'Ev0VECTOR0001'
        )
      ).toEqual(ok)
      expect(
        await postEvent(
          {
            ...messageEvent(
              `<@${target.botUserId}>`,
              '1710009000.000002',
              '00000000-0000-4000-8000-0000000000a2'
            ),
            subtype: 'file_share',
            files: [
              slackFile('F0FIXTURE01', 'notes.txt', 12),
              slackFile('F0FIXTURE02', 'summary.txt', 18),
            ],
          },
          'Ev0VECTOR0002'
        )
      ).toEqual(ok)
      const toolValue = 'tool:a:vectorClick00001'
      const runId = '00000000-0000-4000-8000-0000000000c2'
      expect(await postClick(toolValue, 'trigger-vector-1')).toEqual(ok)
      expect(await postClick(`workflow_result_run:${runId}`, 'trigger-vector-2')).toEqual(ok)

      // Every hand-off reached channel-reader's server, which answered 200 to each: the
      // reader answers Slack `{ ok: true }` only for a 200.
      expect(received).toHaveLength(4)
      const [plainBody, fileBody, toolBody, downloadBody] = received.map(item => item.body)
      expect(plainBody).toEqual(plainVector)
      expect(fileBody).toEqual(fileVector)
      const clickBody = {
        kind: 'slack.message',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerMessageTs: '1710009000.000003',
        threadTs: null,
        responseThreadTs: null,
        mentionedTargetBot: false,
        slackEventKind: 'block_actions',
        providerTarget: plainVector.providerTarget,
      }
      expect(toolBody).toEqual({
        ...clickBody,
        content: toolValue,
        providerEventId: 'slack:T123:C123:trigger-vector-1',
      })
      expect(downloadBody).toEqual({
        ...clickBody,
        content: 'Download the completed workflow result',
        workflowRunId: runId,
        providerEventId: 'slack:T123:C123:trigger-vector-2',
      })
      for (const body of [plainBody, fileBody, toolBody, downloadBody]) {
        for (const key of plainKeys) expect(body).toHaveProperty(key)
        expect(body).not.toHaveProperty('slackRetryNum')
      }
    } finally {
      reader.closeAllConnections()
      await new Promise<void>(resolve => reader.close(() => resolve()))
      await controlApi.close()
      await new Promise<void>(resolve => handoffServer.close(() => resolve()))
    }
  })
})
