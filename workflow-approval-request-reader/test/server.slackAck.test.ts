// PR01 X2-X4: the reader answers a Slack delivery once its channel-reader handoff has
// ended. The reader keeps no Slack dedupe state: every usable delivery is handed off,
// and channel-reader decides whether its event was already accepted. These tests run the real
// reader, the real control-api and channel-reader clients, and fake control-api and
// channel-reader servers on loopback ports chosen at run time.
import {
  type MockInstance,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { type ReaderConfig, SLACK_ACK_BUDGET_MS, SLACK_HANDOFF_RESERVE_MS } from '../src/config.js'
import { createServer } from '../src/server.js'
import {
  BOT_A_USER_ID,
  HUMAN_USER_ID,
  SLACK_CHANNEL_ID,
  SLACK_TEAM_ID,
  mention,
  slackHumanEvent,
} from './fixtures/slackCapture.js'
import {
  CAPTURE_A_SHARE_COMMENT_APP_MENTION,
  CAPTURE_A_SHARE_COMMENT_MESSAGE,
  SHARE_CAPTURE_BOT_A_USER_ID,
  SHARE_CAPTURE_TEAM_ID,
} from './fixtures/slackShareCapture.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeResponse,
  type FakeSlackTarget,
  type RecordedHandoff,
  slackVerifySuccessBody,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

type WebhookAnswer = { status: number; body: unknown }

// Bot A's app on a channel whose stored option is off; the reader does not read it, so
// the messages below mention bot A.
const TARGET_OPEN: FakeSlackTarget = {
  targetId: 'slack:ack-open',
  hostRef: 'host-ack-open',
  namespace: 'channels',
  name: 'slack-ack-open',
  botUserId: BOT_A_USER_ID,
  providerWorkspaceId: SLACK_TEAM_ID,
  replyOnlyWhenMentioned: false,
}
// A target whose host ref is not a valid channel-reader host name.
const TARGET_BAD_HOST: FakeSlackTarget = {
  ...TARGET_OPEN,
  targetId: 'slack:ack-bad-host',
  hostRef: 'Host_Not_A_Dns_Label',
  name: 'slack-ack-bad-host',
}
// Bot A of the BUG-344 share fixtures, on a channel that answers only its
// mentions. Both envelopes of capture #4 are handed off there: the app_mention and the
// message whose text starts with the mention.
const TARGET_CAPTURE_MENTION: FakeSlackTarget = {
  targetId: 'slack:ack-capture-mention',
  hostRef: 'host-ack-capture-mention',
  namespace: 'channels',
  name: 'slack-ack-capture-mention',
  botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
  providerWorkspaceId: SHARE_CAPTURE_TEAM_ID,
  replyOnlyWhenMentioned: true,
}
// Another channel of the same bot, so the twin test has its own hand-offs.
const TARGET_CAPTURE_TWINS: FakeSlackTarget = {
  ...TARGET_CAPTURE_MENTION,
  targetId: 'slack:ack-capture-twins',
  hostRef: 'host-ack-capture-twins',
  name: 'slack-ack-capture-twins',
}

// channel-reader's own hand-off answers, produced by its real hand-off server in
// channel-reader/src/__tests__/handoffResponseFixtures.test.ts; the reader keeps no copy.
function channelReaderAnswer(fixture: URL): FakeResponse {
  return JSON.parse(readFileSync(fixture, 'utf8')) as FakeResponse
}

// The only 503 channel-reader gives a message or a click hand-off before accepting it:
// no Slack adapter that can deliver and no rebuild in progress (X205).
const MESSAGE_ADAPTER_UNAVAILABLE = channelReaderAnswer(
  new URL(
    '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-message-adapter-unavailable.json',
    import.meta.url
  )
)
const ENROLLMENT_ADAPTER_UNAVAILABLE = channelReaderAnswer(
  new URL(
    '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-enrollment-adapter-unavailable.json',
    import.meta.url
  )
)
// A full conversation queue (R202): the 429 channel-reader answers a sender whose
// per-key queue is full.
const QUEUE_SATURATED = channelReaderAnswer(
  new URL(
    '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-conversation-queue-saturated.json',
    import.meta.url
  )
)
// channel-reader's hand-off handler threw before it accepted the event.
const HANDLER_THREW = channelReaderAnswer(
  new URL(
    '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-handler-threw.json',
    import.meta.url
  )
)
const OK: FakeResponse = { status: 200, body: { ok: true } }
const RETRY_ANSWER: WebhookAnswer = { status: 503, body: { error: 'channel_reader_retry' } }
const ACCEPTED: WebhookAnswer = { status: 200, body: { ok: true } }

const baseConfig: ReaderConfig = {
  port: 0,
  mcpHostBaseUrl: 'http://wf-figure-d-recipe-mcp-host.sandbox-recipes.svc.cluster.local:8080',
  mcpHostRef: 'sandbox-recipes/figure-d-recipe',
  mcpHostTargets: [
    {
      hostRef: 'sandbox-recipes/figure-d-recipe',
      baseUrl: 'http://wf-figure-d-recipe-mcp-host.sandbox-recipes.svc.cluster.local:8080',
    },
  ],
  enabledMedia: new Set(['slack']),
  mcpHostTimeoutMs: 5000,
  mcpHostMessageTimeoutMs: 120_000,
  rateLimitWindowMs: 60_000,
  rateLimitMaxRequests: 120,
  controlApiBaseUrl: '',
  controlApiToken: '',
  controlApiTimeoutMs: 4000,
  channelReaderUrlTemplate: '',
  channelReaderHandoffToken: '',
  channelReaderHandoffTimeoutMs: 5000,
}

function loopbackUrl(port: number, path: string): string {
  const url = new URL('http://127.0.0.1')
  url.port = String(port)
  url.pathname = path
  return url.toString()
}

async function listenReader(cfg: ReaderConfig): Promise<{ server: http.Server; port: number }> {
  const server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: (server.address() as AddressInfo).port }
}

async function closeReader(server: http.Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
}

function slackHeaders(retryNum?: string): Record<string, string> {
  return {
    'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
    'x-slack-signature': 'v0=fake-signature',
    ...(retryNum === undefined ? {} : { 'x-slack-retry-num': retryNum }),
  }
}

async function postSlack(
  cfg: ReaderConfig,
  target: FakeSlackTarget,
  body: string,
  headers: Record<string, string>
): Promise<WebhookAnswer> {
  const { server, port } = await listenReader(cfg)
  try {
    const response = await fetch(
      loopbackUrl(port, `/webhooks/slack/${encodeURIComponent(target.targetId)}`),
      { method: 'POST', headers, body }
    )
    return { status: response.status, body: await response.json() }
  } finally {
    await closeReader(server)
  }
}

/** The JSON records with `msg === message` a console spy received. */
function loggedRecords(
  spy: { mock: { calls: unknown[][] } },
  message: string
): Record<string, unknown>[] {
  return spy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.msg === message)
}

/** Tracks a pending answer, so a test can tell whether it was written yet. */
function track<T>(promise: Promise<T>): { settled: () => boolean; done: Promise<T> } {
  let settled = false
  const done = promise.then(value => {
    settled = true
    return value
  })
  return { settled: () => settled, done }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(next => {
    resolve = next
  })
  return { promise, resolve }
}

describe('Slack acknowledgement after the channel-reader handoff', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let cfg: ReaderConfig
  let consoleWarn: ReturnType<typeof vi.spyOn>
  let consoleError: ReturnType<typeof vi.spyOn>
  let tsSequence = 0

  function nextTs(): string {
    tsSequence += 1
    return `1810000${String(tsSequence).padStart(3, '0')}.000200`
  }

  function deliver(
    target: FakeSlackTarget,
    payload: Record<string, unknown>,
    retryNum?: string,
    readerCfg: ReaderConfig = cfg
  ): Promise<WebhookAnswer> {
    return postSlack(readerCfg, target, JSON.stringify(payload), {
      'content-type': 'application/json',
      ...slackHeaders(retryNum),
    })
  }

  /**
   * A signed `block_actions` click, form-encoded as Slack sends it. Slack never sends
   * `x-slack-retry-num` with one; `retryNum` forges it.
   */
  function click(
    target: FakeSlackTarget,
    triggerId: string,
    value: string,
    retryNum?: string
  ): Promise<WebhookAnswer> {
    const payload = {
      type: 'block_actions',
      trigger_id: triggerId,
      user: { id: HUMAN_USER_ID },
      team: { id: SLACK_TEAM_ID },
      channel: { id: SLACK_CHANNEL_ID },
      message: { ts: '1810000999.000001' },
      actions: [{ value }],
    }
    const form = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    return postSlack(cfg, target, form, {
      'content-type': 'application/x-www-form-urlencoded',
      ...slackHeaders(retryNum),
    })
  }

  function enrollmentEvent(code: string): Record<string, unknown> {
    return slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} verify ${code}`,
      ts: nextTs(),
    })
  }

  function errorEntries(message: string): Record<string, unknown>[] {
    return consoleError.mock.calls
      .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter(entry => entry.msg === message)
  }

  /** A record's own keys: the logger's envelope (`logger.ts` `emit`) is left out. */
  function recordKeys(entry: Record<string, unknown>): string[] {
    const envelope = new Set(['ts', 'level', 'svc', 'module', 'msg'])
    return Object.keys(entry)
      .filter(key => !envelope.has(key))
      .sort()
  }

  /**
   * A person's top-level channel message addressed to bot A: its leading mention admits
   * it, and the reader strips the mention, so the hand-off content is `text`.
   */
  function humanMessage(text = 'please summarise the thread'): Record<string, unknown> {
    return slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} ${text}`,
      ts: nextTs(),
    })
  }

  function handoffsTo(target: FakeSlackTarget): RecordedHandoff[] {
    return channelReader.handoffs.filter(handoff => handoff.host === target.hostRef)
  }

  function warnEntries(message: string): Record<string, unknown>[] {
    return consoleWarn.mock.calls
      .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter(entry => entry.msg === message)
  }

  /** Waits until the fake channel-reader holds `count` hand-offs, then returns them. */
  async function handoffCount(count: number): Promise<RecordedHandoff[]> {
    return waitForHandoffs(channelReader, count)
  }

  beforeAll(async () => {
    controlApi = await startFakeControlApi({
      slackTargets: [TARGET_OPEN, TARGET_BAD_HOST, TARGET_CAPTURE_MENTION, TARGET_CAPTURE_TWINS],
    })
    channelReader = await startFakeChannelReader()
    cfg = {
      ...baseConfig,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
    }
  })

  afterAll(async () => {
    await controlApi.close()
    await channelReader.close()
  })

  beforeEach(() => {
    controlApi.slackVerifyCalls.length = 0
    controlApi.slackVerifyRequests.length = 0
    channelReader.handoffs.length = 0
    channelReader.endings.length = 0
    channelReader.setResponder(null)
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleWarn.mockRestore()
    consoleError.mockRestore()
    vi.useRealTimers()
  })

  // S1 (R1, R15, R54).
  it('answers 200 only after the handoff resolves', async () => {
    const release = deferred<FakeResponse>()
    channelReader.setResponder((_handoff, index) => (index === 0 ? release.promise : OK))
    const event = humanMessage()

    const first = track(deliver(TARGET_OPEN, event))
    await handoffCount(1)
    await new Promise(resolve => setTimeout(resolve, 100))
    // The handoff is pending, so the answer is not written yet.
    expect(first.settled()).toBe(false)
    release.resolve(OK)
    expect(await first.done).toEqual(ACCEPTED)
    const answeredAt = Date.now()
    expect(channelReader.endings[0]).toMatchObject({ index: 0, ending: 200 })
    expect(answeredAt).toBeGreaterThanOrEqual(channelReader.endings[0]!.at)

    // R6 (pr01-slack-accept-mark X5): a second delivery of the same envelope without the
    // retry header is handed off too; channel-reader's accept mark decides the duplicate.
    expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
    expect(await handoffCount(2)).toHaveLength(2)

    // A Slack retry of it is handed off like any delivery, and answered 200.
    expect(await deliver(TARGET_OPEN, event, '1')).toEqual(ACCEPTED)
    const handoffs = await handoffCount(3)
    expect(handoffs).toHaveLength(3)
    expect(handoffs.map(handoff => handoff.body.providerEventId)).toEqual([
      handoffs[0]!.body.providerEventId,
      handoffs[0]!.body.providerEventId,
      handoffs[0]!.body.providerEventId,
    ])
    // X7: no hand-off carries the retry number.
    expect(handoffs.every(handoff => !('slackRetryNum' in handoff.body))).toBe(true)
  })

  // S2 (R2, R3), reader half.
  it('definitive handoff failures acknowledge 200', async () => {
    const statuses = [400, 401, 404, 413, 501]
    channelReader.setResponder((_handoff, index) =>
      index < statuses.length
        ? { status: statuses[index]!, body: { ok: false, error: 'definitive_refusal' } }
        : OK
    )
    const events = statuses.map(() => humanMessage())
    for (const event of events) {
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
    }
    expect(channelReader.endings.map(ending => ending.ending)).toEqual(statuses)
    // R9 (X5): the reader keeps no entry, so a duplicate of every event is handed off
    // again and channel-reader answers it.
    for (const event of events) {
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
    }
    expect(channelReader.handoffs).toHaveLength(2 * statuses.length)
    expect(channelReader.endings.map(ending => ending.ending)).toEqual([
      ...statuses,
      ...statuses.map(() => 200),
    ])

    // Reader-local refusals: no handoff token, and a host ref that is not a host name.
    const notConfigured = humanMessage()
    expect(
      await deliver(TARGET_OPEN, notConfigured, undefined, {
        ...cfg,
        channelReaderHandoffToken: '',
      })
    ).toEqual(ACCEPTED)
    // The same event with the token configured again is handed off.
    expect(await deliver(TARGET_OPEN, notConfigured)).toEqual(ACCEPTED)
    expect(channelReader.handoffs).toHaveLength(2 * statuses.length + 1)
    const badHost = humanMessage()
    expect(await deliver(TARGET_BAD_HOST, badHost)).toEqual(ACCEPTED)
    // The duplicate meets the same reader-local refusal: no hand-off request.
    expect(await deliver(TARGET_BAD_HOST, badHost)).toEqual(ACCEPTED)
    expect(channelReader.handoffs).toHaveLength(2 * statuses.length + 1)

    const failed = warnEntries('slack message handoff failed')
    expect(failed.map(entry => entry.status)).toEqual([...statuses, 503, 400, 400])
    expect(failed.map(entry => entry.error).slice(-3)).toEqual([
      'channel_reader_handoff_not_configured',
      'invalid_channel_reader_host_ref',
      'invalid_channel_reader_host_ref',
    ])
    expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
  })

  // S203 reader half (R202; pr01-slack-accept-mark R7, R9). A refusal by a full
  // conversation queue is not retryable at the reader: Slack gets 200. The reader keeps no
  // entry, so a later delivery of the event, with or without a retry header, is handed
  // off, and channel-reader answers it from its queue state at that moment: still full
  // (429 again) or with room (an enqueue). Slack gets 200 either way.
  it.each([
    ['still full', QUEUE_SATURATED],
    ['with room again', OK],
  ])(
    'a full conversation queue acknowledges 200; a re-delivery and the Slack retry are handed off (queue %s)',
    async (_queueState, retryAnswer) => {
      channelReader.setResponder((_handoff, index) => (index === 0 ? QUEUE_SATURATED : retryAnswer))
      const event = humanMessage()
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
      expect(await handoffCount(1)).toHaveLength(1)
      expect(channelReader.endings[0]).toMatchObject({ index: 0, ending: 429 })
      expect(warnEntries('slack message handoff failed')).toEqual([
        expect.objectContaining({ status: 429, error: 'conversation_queue_saturated' }),
      ])

      // The re-delivery is handed off and answered 200.
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
      expect(await handoffCount(2)).toHaveLength(2)
      expect(channelReader.endings[1]).toMatchObject({ index: 1, ending: retryAnswer.status })

      // Slack's retry of the envelope is handed off, without its retry number (X7).
      expect(await deliver(TARGET_OPEN, event, '1')).toEqual(ACCEPTED)
      const handoffs = await handoffCount(3)
      expect(handoffs).toHaveLength(3)
      expect(handoffs[2]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
      expect(handoffs[2]!.body).not.toHaveProperty('slackRetryNum')
      expect(channelReader.endings[2]).toMatchObject({ index: 2, ending: retryAnswer.status })
      expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
    }
  )

  // r3 S3 reader half (r8 C6:65; R6, R38, L-1, L-2, L-203). channel-reader answers a
  // message 503 only before acceptance, when it has no Slack adapter that can deliver.
  it('a 503 before acceptance answers 503 and the retry is handed off', async () => {
    // L-203: channel-reader refuses the message with 503 `slack_adapter_unavailable`.
    channelReader.setResponder((_handoff, index) =>
      index === 0 ? MESSAGE_ADAPTER_UNAVAILABLE : OK
    )
    const event = humanMessage()
    expect(await deliver(TARGET_OPEN, event)).toEqual(RETRY_ANSWER)
    expect(await deliver(TARGET_OPEN, event, '1')).toEqual(ACCEPTED)
    const handoffs = await handoffCount(2)
    expect(handoffs).toHaveLength(2)
    // X7: neither hand-off carries the retry number.
    expect(handoffs.every(handoff => !('slackRetryNum' in handoff.body))).toBe(true)
    expect(warnEntries('slack_handoff_transient')).toEqual([
      expect.objectContaining({ status: 503, error: 'slack_adapter_unavailable' }),
    ])

    // R6: channel-reader drops the connection. The reader keeps no entry, so the next
    // delivery of the event is handed off.
    channelReader.handoffs.length = 0
    channelReader.endings.length = 0
    channelReader.setResponder((_handoff, index) => (index === 0 ? 'destroy' : OK))
    const dropped = humanMessage()
    expect(await deliver(TARGET_OPEN, dropped)).toEqual(RETRY_ANSWER)
    expect(channelReader.endings[0]).toMatchObject({ index: 0, ending: 'destroyed' })
    expect(await deliver(TARGET_OPEN, dropped)).toEqual(ACCEPTED)
    expect(await handoffCount(2)).toHaveLength(2)
    expect(warnEntries('slack_handoff_transient')[1]).toMatchObject({
      status: 504,
      error: 'channel_reader_unavailable',
    })

    // R38: a transient enrollment handoff answers 503, and its retry is handed off.
    // The answer is the one channel-reader gives an enrollment whose channel has
    // no Slack adapter.
    channelReader.handoffs.length = 0
    channelReader.endings.length = 0
    channelReader.setResponder((_handoff, index) =>
      index === 0 ? ENROLLMENT_ADAPTER_UNAVAILABLE : OK
    )
    const enrollment = slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} verify 135791`,
      ts: nextTs(),
    })
    expect(await deliver(TARGET_OPEN, enrollment)).toEqual(RETRY_ANSWER)
    expect(await deliver(TARGET_OPEN, enrollment, '1')).toEqual(ACCEPTED)
    const enrollments = await handoffCount(2)
    expect(enrollments.map(handoff => handoff.body.kind)).toEqual([
      'slack.enrollment',
      'slack.enrollment',
    ])
    expect(warnEntries('slack_handoff_transient')[2]).toMatchObject({
      status: 503,
      error: 'slack_adapter_unavailable',
    })
  })

  // channel-reader answers 500 when its hand-off handler threw
  // (channel-reader/src/handoffServer.ts). A later delivery can succeed, so Slack is asked
  // for one, up to its last retry.
  it('a 500 from channel-reader answers 503, and the retry is handed off', async () => {
    channelReader.setResponder((_handoff, index) => (index === 0 ? HANDLER_THREW : OK))
    const event = humanMessage()
    expect(await deliver(TARGET_OPEN, event)).toEqual(RETRY_ANSWER)
    expect(await deliver(TARGET_OPEN, event, '1')).toEqual(ACCEPTED)
    const handoffs = await handoffCount(2)
    expect(handoffs).toHaveLength(2)
    expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
    expect(warnEntries('slack_handoff_transient')).toEqual([
      expect.objectContaining({ status: 500, error: 'internal_error' }),
    ])

    // An enrollment is retried the same way.
    channelReader.handoffs.length = 0
    channelReader.endings.length = 0
    channelReader.setResponder((_handoff, index) => (index === 0 ? HANDLER_THREW : OK))
    const enrollment = enrollmentEvent('135792')
    expect(await deliver(TARGET_OPEN, enrollment)).toEqual(RETRY_ANSWER)
    expect(await deliver(TARGET_OPEN, enrollment, '1')).toEqual(ACCEPTED)
    expect((await handoffCount(2)).map(handoff => handoff.body.kind)).toEqual([
      'slack.enrollment',
      'slack.enrollment',
    ])

    // At Slack's last retry the event is dropped with an error record.
    channelReader.setResponder(() => HANDLER_THREW)
    expect(await deliver(TARGET_OPEN, humanMessage(), '3')).toEqual(ACCEPTED)
    expect(errorEntries('slack_handoff_dropped')).toEqual([
      expect.objectContaining({ status: 500, error: 'internal_error' }),
    ])
  })

  // The Slack hand-offs are awaited before the answer, so a throw after one is logged with
  // the stage that names it, not as background work. The throw comes from the log call of a
  // refused hand-off.
  it.each([
    ['message', () => humanMessage()],
    ['enrollment', () => enrollmentEvent('135793')],
  ])(
    'a throw after the %s hand-off is logged with the stage slack_handoff',
    async (kind, event) => {
      channelReader.setResponder(() => ({ status: 400, body: { error: 'definitive_refusal' } }))
      consoleWarn.mockImplementation((line: unknown) => {
        if (String(line).includes(`slack ${kind} handoff failed`)) throw new RangeError('log sink')
      })
      expect(await deliver(TARGET_OPEN, event())).toEqual({
        status: 500,
        body: { error: 'internal_error' },
      })
      expect(await handoffCount(1)).toHaveLength(1)
      expect(errorEntries('unhandled error')).toEqual([
        expect.objectContaining({ stage: 'slack_handoff', medium: 'slack', error: 'RangeError' }),
      ])
    }
  )

  // S4 reader half (R12 reader half, R79; r8 R207; pr01-slack-accept-mark R2, R6). A retry
  // of an event whose first hand-off is still pending is handed off and answered from
  // channel-reader's answer; channel-reader's accept mark decides the duplicate.
  it('a retry of an in-flight event is handed off and answers 200', async () => {
    // R12: the retry arrives while the first handoff is pending.
    const release = deferred<FakeResponse>()
    channelReader.setResponder((_handoff, index) => (index === 0 ? release.promise : OK))
    const event = humanMessage()
    const first = track(deliver(TARGET_OPEN, event))
    await handoffCount(1)
    expect(await deliver(TARGET_OPEN, event, '1')).toEqual(ACCEPTED)
    const handoffs = await handoffCount(2)
    expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
    expect(handoffs[1]!.body).not.toHaveProperty('slackRetryNum')
    expect(first.settled()).toBe(false)
    release.resolve(OK)
    expect(await first.done).toEqual(ACCEPTED)
    // A later delivery of the event is handed off again: the reader keeps no entry.
    expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
    expect(await handoffCount(3)).toHaveLength(3)

    // R79: the retry meets a refused connection and answers 503; a later delivery of
    // the event is still handed off.
    channelReader.handoffs.length = 0
    const pending = deferred<FakeResponse>()
    channelReader.setResponder((_handoff, index) => (index === 0 ? pending.promise : OK))
    const closed = http.createServer()
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise<void>(resolve => closed.close(() => resolve()))
    const refusedCfg: ReaderConfig = {
      ...cfg,
      channelReaderUrlTemplate: `${loopbackUrl(closedPort, '/').replace(/\/+$/, '')}/{host}`,
    }
    const refused = humanMessage()
    const holder = track(deliver(TARGET_OPEN, refused))
    await handoffCount(1)
    expect(await deliver(TARGET_OPEN, refused, '1', refusedCfg)).toEqual(RETRY_ANSWER)
    expect(await deliver(TARGET_OPEN, refused)).toEqual(ACCEPTED)
    expect(await handoffCount(2)).toHaveLength(2)
    pending.resolve(OK)
    expect(await holder.done).toEqual(ACCEPTED)
    expect(warnEntries('slack_handoff_transient').at(-1)).toMatchObject({
      status: 504,
      error: 'channel_reader_unavailable',
    })
  })

  // S5 (R7, K-1), reader half.
  it('the reader answers 503 at the pre-ack deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    channelReader.setResponder(() => new Promise<FakeResponse>(() => undefined))
    const event = humanMessage()
    const arrival = Date.now()
    const answer = track(deliver(TARGET_OPEN, event))
    for (let spin = 0; channelReader.handoffs.length < 1; spin += 1) {
      if (spin > 20_000) throw new Error('the handoff never reached the fake channel-reader')
      await new Promise(resolve => setImmediate(resolve))
    }
    await vi.advanceTimersByTimeAsync(SLACK_ACK_BUDGET_MS - 51)
    for (let spin = 0; spin < 200; spin += 1) await new Promise(resolve => setImmediate(resolve))
    expect(answer.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(51)
    for (let spin = 0; !answer.settled(); spin += 1) {
      if (spin > 20_000) throw new Error('the reader did not answer at the deadline')
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(Date.now() - arrival).toBe(SLACK_ACK_BUDGET_MS)
    expect(await answer.done).toEqual(RETRY_ANSWER)
    // The handoff's abort signal fired: the reader closed the request unanswered.
    for (let spin = 0; channelReader.endings.length < 1; spin += 1) {
      if (spin > 20_000) throw new Error('the fake channel-reader never saw the abort')
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(channelReader.endings[0]).toMatchObject({ index: 0, ending: 'aborted' })
    vi.useRealTimers()

    // The reader keeps no entry: the next delivery is handed off.
    channelReader.setResponder(null)
    expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
    expect(await handoffCount(2)).toHaveLength(2)
  })

  // K-1 (R8 as restated by G1R1-05): a body read that spends the budget gets 504 before
  // any verify request or handoff.
  it('a body read that spends the budget answers 504 without a verify request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { server, port } = await listenReader(cfg)
    // The reader takes its deadline when its handler starts, before this listener runs.
    let arrived = 0
    server.on('request', () => {
      arrived += 1
    })
    try {
      const body = Buffer.from(JSON.stringify(humanMessage()))
      let req!: http.ClientRequest
      const answer = new Promise<WebhookAnswer>((resolve, reject) => {
        req = http.request(
          loopbackUrl(port, `/webhooks/slack/${encodeURIComponent(TARGET_OPEN.targetId)}`),
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': String(body.length),
              ...slackHeaders(),
            },
          },
          res => {
            const chunks: Buffer[] = []
            res.on('data', chunk => chunks.push(chunk as Buffer))
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              })
            )
          }
        )
        req.on('error', reject)
        req.write(body.subarray(0, 10))
      })
      for (let spin = 0; arrived < 1; spin += 1) {
        if (spin > 20_000) throw new Error('the request never reached the reader')
        await new Promise(resolve => setImmediate(resolve))
      }
      // The rest of the body arrives once the whole budget is spent.
      await vi.advanceTimersByTimeAsync(SLACK_ACK_BUDGET_MS)
      req.end(body.subarray(10))
      expect(await answer).toEqual({ status: 504, body: { error: 'slack_target_verify_error' } })
      expect(arrived).toBe(1)
    } finally {
      vi.useRealTimers()
      await closeReader(server)
    }
    // Liveness witness: verify ran and refused its spent wait before any request.
    const spent = consoleError.mock.calls
      .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter(entry => entry.error === 'slack_ack_deadline')
    expect(spent).toEqual([expect.objectContaining({ targetId: TARGET_OPEN.targetId })])
    expect(controlApi.slackVerifyCalls).toHaveLength(0)
    expect(channelReader.handoffs).toHaveLength(0)
  })

  // S5 (R8): the verification answers after the budget is spent, so the handoff has no
  // wait left. The reader answers 503 without a handoff request.
  it('a verification that spends the budget answers 503 without a handoff', async () => {
    // Only the clock is fake: the verification's own timer runs in real time, and the
    // fake control-api moves the clock past the deadline before it answers.
    vi.useFakeTimers({ toFake: ['Date'] })
    controlApi.setSlackVerifyGate(async () => {
      vi.setSystemTime(Date.now() + SLACK_ACK_BUDGET_MS)
    })
    const event = humanMessage()
    try {
      expect(await deliver(TARGET_OPEN, event)).toEqual(RETRY_ANSWER)
    } finally {
      controlApi.setSlackVerifyGate(null)
      vi.useRealTimers()
    }
    // Liveness witness: the request was verified, once.
    expect(controlApi.slackVerifyCalls).toEqual([TARGET_OPEN.targetId])
    expect(channelReader.handoffs).toHaveLength(0)
    // The next delivery of the event is handed off, and it is the only handoff the fake
    // channel-reader received.
    expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
    const handoffs = await handoffCount(1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.body.content).toBe('please summarise the thread')
  })

  // S12 (pr01-jozer-r2-fix X3; C3 R22-R24): verification may use the pre-ack budget minus
  // the hand-off reserve. A control-api answer inside that wait is handed off; a later one
  // is cut off when the wait ends, before the budget, and nothing is handed off.
  it.each([
    { answersAt: 1200, handedOff: true },
    { answersAt: 1600, handedOff: false },
    { answersAt: 2400, handedOff: false },
  ])(
    'verification may use the budget minus the hand-off reserve (control-api answers at $answersAt ms)',
    async ({ answersAt, handedOff }) => {
      const verifyWaitMs = SLACK_ACK_BUDGET_MS - SLACK_HANDOFF_RESERVE_MS
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      let gateEntered = false
      controlApi.setSlackVerifyGate(() => {
        gateEntered = true
        return new Promise(resolve => setTimeout(resolve, answersAt))
      })
      const arrival = Date.now()
      const answer = track(deliver(TARGET_OPEN, humanMessage()))
      try {
        for (let spin = 0; !gateEntered; spin += 1) {
          if (spin > 20_000)
            throw new Error('the verify request never reached the fake control-api')
          await new Promise(resolve => setImmediate(resolve))
        }
        if (handedOff) {
          await vi.advanceTimersByTimeAsync(answersAt)
          for (let spin = 0; !answer.settled(); spin += 1) {
            if (spin > 20_000) throw new Error('the reader did not answer after the hand-off')
            await new Promise(resolve => setImmediate(resolve))
          }
          expect(Date.now() - arrival).toBe(answersAt)
          expect(await answer.done).toEqual(ACCEPTED)
        } else {
          await vi.advanceTimersByTimeAsync(verifyWaitMs - 1)
          for (let spin = 0; spin < 200; spin += 1)
            await new Promise(resolve => setImmediate(resolve))
          expect(answer.settled()).toBe(false)
          await vi.advanceTimersByTimeAsync(1)
          for (let spin = 0; !answer.settled(); spin += 1) {
            if (spin > 20_000)
              throw new Error('the reader did not answer when the verify wait ended')
            await new Promise(resolve => setImmediate(resolve))
          }
          expect(Date.now() - arrival).toBe(verifyWaitMs)
          expect(await answer.done).toEqual({
            status: 504,
            body: { error: 'slack_target_verify_error' },
          })
          // The late control-api answer is let through, so the fake closes its request.
          await vi.advanceTimersByTimeAsync(answersAt - verifyWaitMs)
        }
      } finally {
        controlApi.setSlackVerifyGate(null)
        vi.useRealTimers()
      }
      // Liveness witness: the request was verified, once.
      expect(controlApi.slackVerifyCalls).toEqual([TARGET_OPEN.targetId])
      if (handedOff) {
        expect(channelReader.handoffs).toHaveLength(1)
      } else {
        // The verify wait ended with the abort, and the same path handed nothing off.
        expect(errorEntries('control-api slack target signature verify error')).toEqual([
          expect.objectContaining({ error: 'AbortError', targetId: TARGET_OPEN.targetId }),
        ])
        expect(channelReader.handoffs).toHaveLength(0)
      }
    }
  )

  // S8 (R13, R14, R74), reader half.
  it('twin envelopes never answer non-2xx', async () => {
    // Capture #4: Slack sent an app_mention and a message for one post, each with its
    // own event_id and the same client_msg_id.
    channelReader.setResponder((_handoff, index) =>
      index === 0 ? MESSAGE_ADAPTER_UNAVAILABLE : OK
    )
    expect(await deliver(TARGET_CAPTURE_TWINS, CAPTURE_A_SHARE_COMMENT_APP_MENTION)).toEqual(
      RETRY_ANSWER
    )
    // The twin is handed off.
    const twin = await deliver(TARGET_CAPTURE_TWINS, CAPTURE_A_SHARE_COMMENT_MESSAGE)
    expect(twin).toEqual(ACCEPTED)
    // R11 (X5): the first's Slack retry is handed off too; channel-reader's accept mark
    // decides that it is the twin of an accepted post.
    expect(await deliver(TARGET_CAPTURE_TWINS, CAPTURE_A_SHARE_COMMENT_APP_MENTION, '1')).toEqual(
      ACCEPTED
    )
    const handoffs = await handoffCount(3)
    expect(handoffsTo(TARGET_CAPTURE_TWINS)).toHaveLength(3)
    expect(channelReader.endings.map(ending => ending.ending)).toEqual([503, 200, 200])
    expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
    expect(handoffs[2]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)

    // R22 (X5): a Slack retry of an enrollment event is handed off; channel-reader's
    // enrollment mark stops a second confirm.
    const enrollment = slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} verify 975310`,
      ts: nextTs(),
    })
    expect(await deliver(TARGET_OPEN, enrollment)).toEqual(ACCEPTED)
    expect(await deliver(TARGET_OPEN, enrollment, '1')).toEqual(ACCEPTED)
    await handoffCount(5)
    const enrollments = handoffsTo(TARGET_OPEN)
    expect(enrollments.map(handoff => handoff.body.kind)).toEqual([
      'slack.enrollment',
      'slack.enrollment',
    ])
  })

  // r3 S10 reader half (r8 C6:65; L-1, L-203). A click is a message hand-off, so
  // channel-reader refuses it with the same 503 before acceptance.
  it('a click answers 503 when refused before acceptance and a second click is handed off', async () => {
    channelReader.setResponder((_handoff, index) =>
      index === 0 ? MESSAGE_ADAPTER_UNAVAILABLE : OK
    )
    const action = 'tool:a:ackClickTransnt1'
    expect(await click(TARGET_OPEN, 'trigger-ack-1', action)).toEqual(RETRY_ANSWER)
    expect(await click(TARGET_OPEN, 'trigger-ack-2', action)).toEqual(ACCEPTED)
    const handoffs = await handoffCount(2)
    expect(handoffs).toHaveLength(2)
    expect(handoffs.map(handoff => handoff.body.content)).toEqual([action, action])
    expect(handoffs.every(handoff => !('slackRetryNum' in handoff.body))).toBe(true)
  })

  // S13 (R30, R65-R67), server half.
  // pr01-slack-accept-mark R11 (X5): the twin message envelope is handed off too, with the
  // same provider event id; channel-reader's accept mark runs one job for the post.
  it('a mention share and its twin are handed off with the forwarded block', async () => {
    expect(await deliver(TARGET_CAPTURE_MENTION, CAPTURE_A_SHARE_COMMENT_APP_MENTION)).toEqual(
      ACCEPTED
    )
    expect(await deliver(TARGET_CAPTURE_MENTION, CAPTURE_A_SHARE_COMMENT_MESSAGE)).toEqual(ACCEPTED)
    await handoffCount(2)
    const handoffs = handoffsTo(TARGET_CAPTURE_MENTION)
    expect(handoffs).toHaveLength(2)
    expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: `revisa esto\n\nForwarded message from Fixture Person:\nBUG-344 original`,
      mentionedTargetBot: true,
    })
  })

  // Retry cap (pr01-jozer-r2-fix X1). Slack sends an Events API delivery at most three
  // more times (`x-slack-retry-num` 1 to 3); after retry 3 it sends nothing, so a
  // retryable hand-off failure there is acknowledged 200 and logged as dropped.
  describe('the last Slack retry', () => {
    // S1 (C3 R4, R11, R16).
    it('the last Slack retry of a message is acknowledged and dropped', async () => {
      channelReader.setResponder((_handoff, index) =>
        index === 0 ? MESSAGE_ADAPTER_UNAVAILABLE : OK
      )
      const event = humanMessage()
      expect(await deliver(TARGET_OPEN, event, '3')).toEqual(ACCEPTED)
      const handoffs = await handoffCount(1)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0]!.body).not.toHaveProperty('slackRetryNum')
      const dropped = errorEntries('slack_handoff_dropped')
      expect(dropped).toEqual([
        expect.objectContaining({
          level: 'error',
          status: 503,
          error: 'slack_adapter_unavailable',
          providerEventId: handoffs[0]!.body.providerEventId,
        }),
      ])
      // X6: the record has no `ownedEntry` field.
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerEventId', 'status'])
      expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
      // The reader keeps no entry: the event delivered again is handed off.
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
      expect(await handoffCount(2)).toHaveLength(2)
    })

    // S2 (C3 R3): the boundary below the cap.
    it('retry 2 still answers 503', async () => {
      channelReader.setResponder(() => MESSAGE_ADAPTER_UNAVAILABLE)
      expect(await deliver(TARGET_OPEN, humanMessage(), '2')).toEqual(RETRY_ANSWER)
      expect(await handoffCount(1)).toHaveLength(1)
      expect(warnEntries('slack_handoff_transient')).toEqual([
        expect.objectContaining({ status: 503, error: 'slack_adapter_unavailable' }),
      ])
      expect(errorEntries('slack_handoff_dropped')).toHaveLength(0)
    })

    // S3 (C3 R5).
    it('the last retry of an enrollment event is dropped', async () => {
      channelReader.setResponder((_handoff, index) =>
        index === 0 ? ENROLLMENT_ADAPTER_UNAVAILABLE : OK
      )
      const event = enrollmentEvent('246801')
      expect(await deliver(TARGET_OPEN, event, '3')).toEqual(ACCEPTED)
      const handoffs = await handoffCount(1)
      expect(handoffs[0]!.body.kind).toBe('slack.enrollment')
      const dropped = errorEntries('slack_handoff_dropped')
      expect(dropped).toEqual([
        expect.objectContaining({
          status: 503,
          error: 'slack_adapter_unavailable',
          providerChannelId: SLACK_CHANNEL_ID,
        }),
      ])
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerChannelId', 'status'])
      expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
      const both = await handoffCount(2)
      expect(both.map(handoff => handoff.body.kind)).toEqual([
        'slack.enrollment',
        'slack.enrollment',
      ])
    })

    // S4 (C3 R7): Slack never retries `block_actions`, so a forged retry header on a
    // click or an action enrollment changes nothing.
    it('a click and an action enrollment are never capped', async () => {
      channelReader.setResponder(handoff =>
        handoff.body.kind === 'slack.enrollment'
          ? ENROLLMENT_ADAPTER_UNAVAILABLE
          : MESSAGE_ADAPTER_UNAVAILABLE
      )
      expect(await click(TARGET_OPEN, 'trigger-cap-1', 'tool:a:ackClickCapped01', '3')).toEqual(
        RETRY_ANSWER
      )
      expect(await handoffCount(1)).toHaveLength(1)
      expect(
        await click(TARGET_OPEN, 'trigger-cap-2', 'workflow_approval_link:864202', '3')
      ).toEqual(RETRY_ANSWER)
      const handoffs = await handoffCount(2)
      expect(handoffs.map(handoff => handoff.body.kind)).toEqual([
        'slack.message',
        'slack.enrollment',
      ])
      expect(warnEntries('slack_handoff_transient')).toHaveLength(2)
      expect(errorEntries('slack_handoff_dropped')).toHaveLength(0)
    })

    // S5 (C3 R4): channel-reader unreachable at the last retry.
    it('an unreachable channel-reader at the last retry is dropped', async () => {
      channelReader.setResponder(() => 'destroy')
      expect(await deliver(TARGET_OPEN, humanMessage(), '3')).toEqual(ACCEPTED)
      expect(channelReader.endings[0]).toMatchObject({ index: 0, ending: 'destroyed' })
      const dropped = errorEntries('slack_handoff_dropped')
      expect(dropped).toEqual([expect.objectContaining({ error: 'channel_reader_unavailable' })])
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerEventId', 'status'])
      expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
    })

    // S6 (C3 R6, R14; pr01-slack-accept-mark R4, R6): the last retry of an event whose
    // first delivery is still in flight is handed off; its drop leaves no state at the
    // reader, so a later delivery of the event is handed off too.
    it('a last retry of an in-flight event is handed off and dropped; the reader keeps no entry', async () => {
      const release = deferred<FakeResponse>()
      channelReader.setResponder((_handoff, index) =>
        index === 0 ? release.promise : index === 1 ? MESSAGE_ADAPTER_UNAVAILABLE : OK
      )
      const event = humanMessage()
      const owner = track(deliver(TARGET_OPEN, event))
      await handoffCount(1)
      expect(await deliver(TARGET_OPEN, event, '3')).toEqual(ACCEPTED)
      expect(await handoffCount(2)).toHaveLength(2)
      const dropped = errorEntries('slack_handoff_dropped')
      expect(dropped).toEqual([expect.objectContaining({ status: 503 })])
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerEventId', 'status'])
      release.resolve(OK)
      expect(await owner.done).toEqual(ACCEPTED)
      // A probe of the event is handed off: channel-reader decides.
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
      expect(await handoffCount(3)).toHaveLength(3)
    })

    // S7 (C3 R2): a definitive failure keeps its answer and its log at the last retry.
    it('a definitive failure at the last retry keeps its answer', async () => {
      channelReader.setResponder(() => ({
        status: 400,
        body: { ok: false, error: 'definitive_refusal' },
      }))
      expect(await deliver(TARGET_OPEN, humanMessage(), '3')).toEqual(ACCEPTED)
      expect(await handoffCount(1)).toHaveLength(1)
      expect(warnEntries('slack message handoff failed')).toEqual([
        expect.objectContaining({ status: 400, error: 'definitive_refusal' }),
      ])
      expect(errorEntries('slack_handoff_dropped')).toHaveLength(0)
    })

    // S8 (C3 R4): a retry number above Slack's last is capped like 3.
    it('a retry number above 3 is capped', async () => {
      channelReader.setResponder((_handoff, index) =>
        index === 0 ? MESSAGE_ADAPTER_UNAVAILABLE : OK
      )
      const event = humanMessage()
      expect(await deliver(TARGET_OPEN, event, '7')).toEqual(ACCEPTED)
      expect(await handoffCount(1)).toHaveLength(1)
      const dropped = errorEntries('slack_handoff_dropped')
      expect(dropped).toEqual([expect.objectContaining({ status: 503 })])
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerEventId', 'status'])
      expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
      expect(await deliver(TARGET_OPEN, event)).toEqual(ACCEPTED)
      expect(await handoffCount(2)).toHaveLength(2)
    })

    // S9 (C3 R1).
    it('an accepted last retry logs nothing', async () => {
      expect(await deliver(TARGET_OPEN, humanMessage(), '3')).toEqual(ACCEPTED)
      expect(await handoffCount(1)).toHaveLength(1)
      expect(channelReader.endings[0]).toMatchObject({ index: 0, ending: 200 })
      expect(errorEntries('slack_handoff_dropped')).toHaveLength(0)
      expect(warnEntries('slack_handoff_transient')).toHaveLength(0)
      expect(warnEntries('slack message handoff failed')).toHaveLength(0)
    })

    // S10 (C3 R8): verification spends the budget, so the hand-off is refused before any
    // request; at the last retry that end is dropped too, and its result has no status.
    it('a spent budget at the last retry is dropped without a hand-off', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      controlApi.setSlackVerifyGate(async () => {
        vi.setSystemTime(Date.now() + SLACK_ACK_BUDGET_MS)
      })
      try {
        expect(await deliver(TARGET_OPEN, humanMessage(), '3')).toEqual(ACCEPTED)
      } finally {
        controlApi.setSlackVerifyGate(null)
        vi.useRealTimers()
      }
      // Liveness witness: the request was verified, once.
      expect(controlApi.slackVerifyCalls).toEqual([TARGET_OPEN.targetId])
      expect(channelReader.handoffs).toHaveLength(0)
      const dropped = errorEntries('slack_handoff_dropped')
      expect(dropped).toEqual([expect.objectContaining({ error: 'slack_ack_deadline' })])
      expect(recordKeys(dropped[0]!)).toEqual(['error', 'providerEventId'])
    })
  })

  // S13 (pr01-jozer-r2-fix X4; C3 R25-R30, R37, R38): every verify call that passes the
  // configured check emits one `slack_verify_duration` record, whatever its end.
  describe('each verify outcome emits one duration record', () => {
    const VERIFY_KEYS = ['botIdentity', 'durationMs', 'outcome', 'targetId', 'waitMs']
    let consoleLog: MockInstance<typeof console.log>

    beforeEach(() => {
      consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    })

    afterEach(() => {
      consoleLog.mockRestore()
      controlApi.setSlackVerifyResponse(TARGET_OPEN.targetId, null)
    })

    /** Exactly one verify record, with `expected` fields and exactly `keys`. */
    function oneVerifyRecord(
      expected: Record<string, unknown>,
      keys: string[]
    ): Record<string, unknown> {
      const records = loggedRecords(consoleLog, 'slack_verify_duration')
      expect(records).toHaveLength(1)
      const record = records[0]!
      expect(record).toMatchObject({ level: 'info', targetId: TARGET_OPEN.targetId, ...expected })
      expect(recordKeys(record)).toEqual([...keys].sort())
      const durationMs = record.durationMs as number
      const waitMs = record.waitMs as number
      expect(durationMs).toBeGreaterThanOrEqual(0)
      if (waitMs > 0) expect(durationMs).toBeLessThanOrEqual(waitMs)
      return record
    }

    it('ok, for a request that reads the bot identity', async () => {
      expect(await deliver(TARGET_OPEN, humanMessage())).toEqual(ACCEPTED)
      oneVerifyRecord({ outcome: 'ok', botIdentity: 'required' }, VERIFY_KEYS)
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('ok, for a request that does not read it', async () => {
      expect(await click(TARGET_OPEN, 'trigger-verify-ok', 'tool:a:verifyRecordOk01')).toEqual(
        ACCEPTED
      )
      oneVerifyRecord({ outcome: 'ok', botIdentity: 'not_required' }, VERIFY_KEYS)
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('refused', async () => {
      controlApi.setSlackVerifyResponse(TARGET_OPEN.targetId, {
        status: 401,
        body: { error: 'invalid_provider_signature' },
      })
      expect(await deliver(TARGET_OPEN, humanMessage())).toEqual({
        status: 401,
        body: { error: 'invalid_provider_signature' },
      })
      oneVerifyRecord({ outcome: 'refused', status: 401 }, [...VERIFY_KEYS, 'status'])
      expect(channelReader.handoffs).toHaveLength(0)
    })

    it('refused_target, when the target has no host ref', async () => {
      controlApi.setSlackVerifyResponse(TARGET_OPEN.targetId, {
        status: 200,
        body: { ...slackVerifySuccessBody(TARGET_OPEN, 'required'), hostRef: '' },
      })
      expect(await deliver(TARGET_OPEN, humanMessage())).toEqual({
        status: 502,
        body: { error: 'control_api_target_incomplete' },
      })
      oneVerifyRecord(
        { outcome: 'refused_target', status: 502, error: 'control_api_target_incomplete' },
        [...VERIFY_KEYS, 'error', 'status']
      )
      expect(channelReader.handoffs).toHaveLength(0)
    })

    it('refused_target, when the bot identity is required and missing', async () => {
      controlApi.setSlackVerifyResponse(TARGET_OPEN.targetId, {
        status: 200,
        body: slackVerifySuccessBody(TARGET_OPEN, 'not_required'),
      })
      expect(await deliver(TARGET_OPEN, humanMessage())).toEqual({
        status: 502,
        body: { error: 'slack_bot_user_id_missing' },
      })
      oneVerifyRecord(
        { outcome: 'refused_target', status: 502, error: 'slack_bot_user_id_missing' },
        [...VERIFY_KEYS, 'error', 'status']
      )
      expect(channelReader.handoffs).toHaveLength(0)
    })

    it('deadline, with no time spent', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const { server, port } = await listenReader(cfg)
      let arrived = 0
      server.on('request', () => {
        arrived += 1
      })
      try {
        const body = Buffer.from(JSON.stringify(humanMessage()))
        let req!: http.ClientRequest
        const answer = new Promise<WebhookAnswer>((resolve, reject) => {
          req = http.request(
            loopbackUrl(port, `/webhooks/slack/${encodeURIComponent(TARGET_OPEN.targetId)}`),
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': String(body.length),
                ...slackHeaders(),
              },
            },
            res => {
              const chunks: Buffer[] = []
              res.on('data', chunk => chunks.push(chunk as Buffer))
              res.on('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
                })
              )
            }
          )
          req.on('error', reject)
          req.write(body.subarray(0, 10))
        })
        for (let spin = 0; arrived < 1; spin += 1) {
          if (spin > 20_000) throw new Error('the request never reached the reader')
          await new Promise(resolve => setImmediate(resolve))
        }
        // The rest of the body arrives once the whole budget is spent.
        await vi.advanceTimersByTimeAsync(SLACK_ACK_BUDGET_MS)
        req.end(body.subarray(10))
        expect(await answer).toEqual({ status: 504, body: { error: 'slack_target_verify_error' } })
      } finally {
        vi.useRealTimers()
        await closeReader(server)
      }
      oneVerifyRecord({ outcome: 'deadline', durationMs: 0 }, VERIFY_KEYS)
      // Liveness witness: verify refused its spent wait before any request.
      expect(
        errorEntries('control-api slack target signature verify error').map(entry => entry.error)
      ).toEqual(['slack_ack_deadline'])
      expect(controlApi.slackVerifyCalls).toHaveLength(0)
    })

    it('timeout, when control-api answers after the verify wait', async () => {
      const verifyWaitMs = SLACK_ACK_BUDGET_MS - SLACK_HANDOFF_RESERVE_MS
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      let gateEntered = false
      controlApi.setSlackVerifyGate(() => {
        gateEntered = true
        return new Promise(resolve => setTimeout(resolve, SLACK_ACK_BUDGET_MS))
      })
      const answer = track(deliver(TARGET_OPEN, humanMessage()))
      try {
        for (let spin = 0; !gateEntered; spin += 1) {
          if (spin > 20_000)
            throw new Error('the verify request never reached the fake control-api')
          await new Promise(resolve => setImmediate(resolve))
        }
        await vi.advanceTimersByTimeAsync(verifyWaitMs)
        for (let spin = 0; !answer.settled(); spin += 1) {
          if (spin > 20_000) throw new Error('the reader did not answer when the verify wait ended')
          await new Promise(resolve => setImmediate(resolve))
        }
        expect(await answer.done).toEqual({
          status: 504,
          body: { error: 'slack_target_verify_error' },
        })
        await vi.advanceTimersByTimeAsync(SLACK_ACK_BUDGET_MS - verifyWaitMs)
      } finally {
        controlApi.setSlackVerifyGate(null)
        vi.useRealTimers()
      }
      oneVerifyRecord(
        { outcome: 'timeout', durationMs: verifyWaitMs, waitMs: verifyWaitMs },
        VERIFY_KEYS
      )
      expect(
        errorEntries('control-api slack target signature verify error').map(entry => entry.error)
      ).toEqual(['AbortError'])
    })

    it('error, when control-api refuses the connection', async () => {
      // A port that was listening and is closed again, built at runtime.
      const probe = http.createServer()
      await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
      const closedPort = (probe.address() as AddressInfo).port
      await new Promise<void>(resolve => probe.close(() => resolve()))
      const readerCfg = { ...cfg, controlApiBaseUrl: loopbackUrl(closedPort, '/') }
      expect(await deliver(TARGET_OPEN, humanMessage(), undefined, readerCfg)).toEqual({
        status: 504,
        body: { error: 'slack_target_verify_error' },
      })
      oneVerifyRecord({ outcome: 'error' }, VERIFY_KEYS)
      expect(
        errorEntries('control-api slack target signature verify error').map(entry => entry.error)
      ).toEqual(['TypeError'])
    })

    it('error, when the control-api URL cannot be built', async () => {
      const readerCfg = { ...cfg, controlApiBaseUrl: 'not a url' }
      expect(await deliver(TARGET_OPEN, humanMessage(), undefined, readerCfg)).toEqual({
        status: 500,
        body: { error: 'internal_error' },
      })
      oneVerifyRecord({ outcome: 'error' }, VERIFY_KEYS)
      // Liveness witness: the throw left verify and reached the server's catch.
      expect(errorEntries('unhandled error').map(entry => entry.error)).toEqual(['TypeError'])
      expect(controlApi.slackVerifyCalls).toHaveLength(0)
    })

    it('no record when control-api is not configured', async () => {
      const readerCfg = { ...cfg, controlApiToken: '' }
      // Liveness witness: the configured check ran and refused.
      expect(await deliver(TARGET_OPEN, humanMessage(), undefined, readerCfg)).toEqual({
        status: 503,
        body: { error: 'control_api_not_configured' },
      })
      expect(loggedRecords(consoleLog, 'slack_verify_duration')).toEqual([])
      expect(controlApi.slackVerifyCalls).toHaveLength(0)
    })
  })

  // S14 (pr01-jozer-r2-fix X4; C3 R31): every Slack hand-off call emits one
  // `slack_handoff_duration` record, including a result that sends no request.
  describe('each Slack hand-off emits one duration record', () => {
    const HANDOFF_KEYS = ['durationMs', 'hostRef', 'kind', 'outcome', 'targetId', 'waitMs']
    let consoleLog: MockInstance<typeof console.log>

    beforeEach(() => {
      consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    })

    afterEach(() => {
      consoleLog.mockRestore()
    })

    /** Exactly one hand-off record, with `expected` fields and exactly `keys`. */
    function oneHandoffRecord(
      expected: Record<string, unknown>,
      keys: string[]
    ): Record<string, unknown> {
      const records = loggedRecords(consoleLog, 'slack_handoff_duration')
      expect(records).toHaveLength(1)
      const record = records[0]!
      expect(record).toMatchObject({
        level: 'info',
        targetId: TARGET_OPEN.targetId,
        hostRef: TARGET_OPEN.hostRef,
        ...expected,
      })
      expect(recordKeys(record)).toEqual([...keys].sort())
      const durationMs = record.durationMs as number
      const waitMs = record.waitMs as number
      expect(durationMs).toBeGreaterThanOrEqual(0)
      if (waitMs > 0) expect(durationMs).toBeLessThanOrEqual(waitMs)
      return record
    }

    it('ok, for a message', async () => {
      expect(await deliver(TARGET_OPEN, humanMessage())).toEqual(ACCEPTED)
      oneHandoffRecord({ kind: 'message', outcome: 'ok' }, HANDOFF_KEYS)
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('ok, for an enrollment', async () => {
      expect(await deliver(TARGET_OPEN, enrollmentEvent('246803'))).toEqual(ACCEPTED)
      oneHandoffRecord({ kind: 'enrollment', outcome: 'ok' }, HANDOFF_KEYS)
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('ok, for a click', async () => {
      expect(await click(TARGET_OPEN, 'trigger-handoff-ok', 'tool:a:handoffRecord001')).toEqual(
        ACCEPTED
      )
      oneHandoffRecord({ kind: 'message', outcome: 'ok' }, HANDOFF_KEYS)
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('retryable, with the status and error of the answer', async () => {
      channelReader.setResponder(() => MESSAGE_ADAPTER_UNAVAILABLE)
      expect(await deliver(TARGET_OPEN, humanMessage())).toEqual(RETRY_ANSWER)
      oneHandoffRecord(
        {
          kind: 'message',
          outcome: 'retryable',
          status: MESSAGE_ADAPTER_UNAVAILABLE.status,
          error: (MESSAGE_ADAPTER_UNAVAILABLE.body as { error: string }).error,
        },
        [...HANDOFF_KEYS, 'error', 'status']
      )
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('definitive, with the status and error of the answer', async () => {
      channelReader.setResponder(() => ({
        status: 400,
        body: { error: 'invalid_handoff_payload' },
      }))
      expect(await deliver(TARGET_OPEN, enrollmentEvent('246804'))).toEqual(ACCEPTED)
      oneHandoffRecord(
        {
          kind: 'enrollment',
          outcome: 'definitive',
          status: 400,
          error: 'invalid_handoff_payload',
        },
        [...HANDOFF_KEYS, 'error', 'status']
      )
      expect(await handoffCount(1)).toHaveLength(1)
    })

    it('retryable without a status, when the budget is spent before the hand-off', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      controlApi.setSlackVerifyGate(async () => {
        vi.setSystemTime(Date.now() + SLACK_ACK_BUDGET_MS)
      })
      try {
        expect(await deliver(TARGET_OPEN, humanMessage())).toEqual(RETRY_ANSWER)
      } finally {
        controlApi.setSlackVerifyGate(null)
        vi.useRealTimers()
      }
      const record = oneHandoffRecord(
        { kind: 'message', outcome: 'retryable', error: 'slack_ack_deadline' },
        [...HANDOFF_KEYS, 'error']
      )
      expect(record.waitMs as number).toBeLessThanOrEqual(0)
      // Liveness witness: the request was verified; no hand-off request was sent.
      expect(controlApi.slackVerifyCalls).toEqual([TARGET_OPEN.targetId])
      expect(channelReader.handoffs).toHaveLength(0)
    })
  })
})
