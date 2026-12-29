// PR01 X1: a Slack request consumes its channel's rate-limit bucket after authentication,
// once, and only where the reader acts on it (pr01-slack-accept-mark X8 keys the bucket by
// the channel control-api resolved). These tests run the real reader and clients against
// fake control-api, channel-reader and mcp-host servers on loopback ports chosen at run time.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import {
  BOT_A_USER_ID,
  HUMAN_USER_ID,
  SLACK_CHANNEL_ID,
  SLACK_TEAM_ID,
  mention,
  slackBotPostEvent,
  slackHumanEvent,
} from './fixtures/slackCapture.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeSlackTarget,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

type WebhookAnswer = { status: number; body: unknown }

// Bot A's app on a channel that answers messages that mention it, so a message and its
// app_mention copy (twins) are both acted on.
const TARGET: FakeSlackTarget = {
  targetId: 'slack:limiter-open',
  hostRef: 'host-limiter-open',
  namespace: 'channels',
  name: 'slack-limiter-open',
  botUserId: BOT_A_USER_ID,
  providerWorkspaceId: SLACK_TEAM_ID,
  replyOnlyWhenMentioned: true,
}
// Another target id that control-api resolves to TARGET's channel: it spends TARGET's
// bucket (X8).
const TARGET_ALIAS: FakeSlackTarget = { ...TARGET, targetId: 'slack:limiter-open-alias' }

const ACCEPTED: WebhookAnswer = { status: 200, body: { ok: true } }
const IGNORED: WebhookAnswer = { status: 200, body: { ok: true, ignored: true } }
const RATE_LIMITED: WebhookAnswer = { status: 429, body: { error: 'rate_limited' } }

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
  rateLimitMaxRequests: 2,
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

type FakeMcpHost = {
  baseUrl: string
  decisions: Record<string, unknown>[]
  close(): Promise<void>
}

/** mcp-host's decision route, which records every decision and accepts it. */
async function startFakeMcpHost(): Promise<FakeMcpHost> {
  const decisions: Record<string, unknown>[] = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const path = new URL(req.url || '/', 'http://mcp-host.local').pathname
    res.setHeader('content-type', 'application/json')
    if (req.method === 'POST' && path === '/v1/runtime/workflow-approvals/decide') {
      decisions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      res.statusCode = 200
      res.end(JSON.stringify({ success: true }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  return {
    baseUrl: url.toString().replace(/\/+$/, ''),
    decisions,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

describe('Slack rate limit after authentication', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let mcpHost: FakeMcpHost
  let cfg: ReaderConfig
  let consoleWarn: ReturnType<typeof vi.spyOn>
  let consoleError: ReturnType<typeof vi.spyOn>
  let tsSequence = 0

  function nextTs(): string {
    tsSequence += 1
    return `1820000${String(tsSequence).padStart(3, '0')}.000300`
  }

  async function deliver(
    targetId: string,
    payload: Record<string, unknown>,
    retryNum?: string
  ): Promise<WebhookAnswer> {
    return deliverBody(targetId, 'application/json', JSON.stringify(payload), retryNum)
  }

  /** A Slack interactivity delivery: the payload form-encoded, as Slack posts a click. */
  async function deliverClick(
    targetId: string,
    payload: Record<string, unknown>
  ): Promise<WebhookAnswer> {
    return deliverBody(
      targetId,
      'application/x-www-form-urlencoded',
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    )
  }

  async function deliverBody(
    targetId: string,
    contentType: string,
    body: string,
    retryNum?: string
  ): Promise<WebhookAnswer> {
    const server: http.Server = createServer(cfg)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const response = await fetch(
        loopbackUrl(port, `/webhooks/slack/${encodeURIComponent(targetId)}`),
        {
          method: 'POST',
          headers: {
            'content-type': contentType,
            'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
            'x-slack-signature': 'v0=fake-signature',
            ...(retryNum === undefined ? {} : { 'x-slack-retry-num': retryNum }),
          },
          body,
        }
      )
      return { status: response.status, body: await response.json() }
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  function humanMessage(): Record<string, unknown> {
    return slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} status of the deploy`,
      ts: nextTs(),
    })
  }

  /** The reader's structured log entries with this message, in order. */
  function logEntries(spy: typeof consoleWarn, msg: string): Record<string, unknown>[] {
    return spy.mock.calls
      .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter(entry => entry.msg === msg)
  }

  function verifyCallsFor(targetId: string): number {
    return controlApi.slackVerifyCalls.filter(id => id === targetId).length
  }

  beforeAll(async () => {
    controlApi = await startFakeControlApi({ slackTargets: [TARGET, TARGET_ALIAS] })
    channelReader = await startFakeChannelReader()
    mcpHost = await startFakeMcpHost()
    cfg = {
      ...baseConfig,
      mcpHostTargets: [{ hostRef: TARGET.hostRef, baseUrl: mcpHost.baseUrl }],
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
    }
  })

  afterAll(async () => {
    await controlApi.close()
    await channelReader.close()
    await mcpHost.close()
  })

  beforeEach(() => {
    controlApi.slackVerifyCalls.length = 0
    controlApi.slackVerifyRequests.length = 0
    channelReader.handoffs.length = 0
    channelReader.endings.length = 0
    mcpHost.decisions.length = 0
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleWarn.mockRestore()
    consoleError.mockRestore()
  })

  // S7 (R11, R19, R20, R22, R23, R36, R73, K-3); S10 (pr01-slack-accept-mark R8, R21, R25).
  it("every acted-on Slack request spends the channel's bucket", async () => {
    const spellings = [TARGET.targetId, TARGET_ALIAS.targetId]
    const rounds = 10
    for (let round = 0; round < rounds; round += 1) {
      const targetId = spellings[round % 2]!
      // The bot's own post.
      const botPost = slackBotPostEvent({ ts: nextTs(), botUserId: BOT_A_USER_ID })
      expect(await deliver(targetId, botPost)).toEqual(IGNORED)
      // A malformed retry header.
      expect(await deliver(targetId, humanMessage(), 'abc')).toEqual({
        status: 400,
        body: { error: 'invalid_slack_retry_num' },
      })
      // Slack's URL verification.
      const challenge = `limiter-challenge-${round}`
      expect(await deliver(targetId, { type: 'url_verification', challenge })).toEqual({
        status: 200,
        body: { challenge },
      })
    }
    // A signature control-api refuses.
    controlApi.setSlackVerifyResponse(TARGET.targetId, {
      status: 401,
      body: { error: 'invalid_provider_signature' },
    })
    for (let round = 0; round < rounds; round += 1) {
      expect(await deliver(TARGET.targetId, humanMessage())).toEqual({
        status: 401,
        body: { error: 'invalid_provider_signature' },
      })
    }
    controlApi.setSlackVerifyResponse(TARGET.targetId, null)
    // Every request was verified: none was refused before authentication.
    expect(verifyCallsFor(TARGET.targetId)).toBe(2.5 * rounds)
    expect(verifyCallsFor(TARGET_ALIAS.targetId)).toBe(1.5 * rounds)
    expect(channelReader.handoffs).toHaveLength(0)
    expect(mcpHost.decisions).toHaveLength(0)

    // Six acted-on requests across both spellings spend the channel's bucket of six: a
    // message, its app_mention twin, a Slack retry of it, a decision click, a synchronous
    // decision and an enrollment click.
    const limitedCfg = cfg
    cfg = { ...cfg, rateLimitMaxRequests: 6 }
    try {
      const ts = nextTs()
      const text = `${mention(BOT_A_USER_ID)} status of the deploy`
      const message = slackHumanEvent({ eventType: 'message', text, ts })
      const twin = slackHumanEvent({ eventType: 'app_mention', text, ts })
      expect(await deliver(TARGET.targetId, message)).toEqual(ACCEPTED)
      expect(await deliver(TARGET_ALIAS.targetId, twin)).toEqual(ACCEPTED)
      expect(await deliver(TARGET.targetId, message, '1')).toEqual(ACCEPTED)
      const decision = (verb: string, id: string) => ({
        actions: [{ value: `${verb}:00000000-0000-4000-8000-0000000000${id}` }],
        user: { id: HUMAN_USER_ID },
        team: { id: SLACK_TEAM_ID },
        channel: { id: SLACK_CHANNEL_ID },
      })
      expect(
        await deliverClick(TARGET_ALIAS.targetId, {
          ...decision('approve', 'd1'),
          type: 'block_actions',
          trigger_id: 'limiter-click-1',
          message: { ts },
        })
      ).toEqual(ACCEPTED)
      const synchronous = await deliver(TARGET.targetId, {
        ...decision('deny', 'd2'),
        trigger_id: 'limiter-decision-2',
      })
      expect(synchronous.status).toBe(200)
      const enrollmentClick = {
        type: 'block_actions',
        actions: [{ value: 'workflow_approval_link:123456' }],
        user: { id: HUMAN_USER_ID },
        team: { id: SLACK_TEAM_ID },
        channel: { id: SLACK_CHANNEL_ID },
        trigger_id: 'limiter-click-enrollment',
      }
      expect(await deliverClick(TARGET.targetId, enrollmentClick)).toEqual(ACCEPTED)
      expect(logEntries(consoleWarn, 'slack_rate_limited')).toHaveLength(0)

      // The bucket is spent for both spellings; the bot's own post still spends nothing.
      expect(await deliver(TARGET_ALIAS.targetId, humanMessage())).toEqual(RATE_LIMITED)
      expect(await deliver(TARGET.targetId, humanMessage())).toEqual(RATE_LIMITED)
      expect(
        await deliver(TARGET.targetId, slackBotPostEvent({ ts: nextTs(), botUserId: BOT_A_USER_ID }))
      ).toEqual(IGNORED)

      // Each refusal is logged (SEC-A1), and the ignored bot post logs nothing.
      const communicationChannelRef = `${TARGET.namespace}/${TARGET.name}`
      const refusedMessages = [
        { level: 'warn', communicationChannelRef, targetId: TARGET_ALIAS.targetId, retryNum: 0 },
        { level: 'warn', communicationChannelRef, targetId: TARGET.targetId, retryNum: 0 },
      ].map(entry => expect.objectContaining(entry))
      expect(logEntries(consoleWarn, 'slack_rate_limited')).toEqual(refusedMessages)
      expect(logEntries(consoleError, 'slack_rate_limited')).toHaveLength(0)

      // Slack's last retry: no delivery follows, so the refusal is an error. A click, which
      // Slack never retries, is a warning without a retry number.
      expect(await deliver(TARGET.targetId, humanMessage(), '3')).toEqual(RATE_LIMITED)
      expect(await deliverClick(TARGET.targetId, enrollmentClick)).toEqual(RATE_LIMITED)
      expect(logEntries(consoleError, 'slack_rate_limited')).toEqual([
        expect.objectContaining({
          level: 'error',
          communicationChannelRef,
          targetId: TARGET.targetId,
          retryNum: 3,
        }),
      ])
      expect(logEntries(consoleWarn, 'slack_rate_limited')).toEqual([
        ...refusedMessages,
        expect.objectContaining({
          level: 'warn',
          communicationChannelRef,
          targetId: TARGET.targetId,
          retryNum: null,
        }),
      ])
      expect(logEntries(consoleError, 'slack_handoff_dropped')).toHaveLength(0)
    } finally {
      cfg = limitedCfg
    }

    // Witnesses: the three message deliveries were handed off with one event id, the
    // enrollment click was handed off as an enrollment, and both decisions reached mcp-host;
    // the refused requests reached neither.
    const handoffs = await waitForHandoffs(channelReader, 4)
    expect(handoffs).toHaveLength(4)
    const isEnrollment = (handoff: (typeof handoffs)[number]) =>
      handoff.body.kind === 'slack.enrollment'
    const messageHandoffs = handoffs.filter(handoff => !isEnrollment(handoff))
    expect(messageHandoffs).toHaveLength(3)
    expect(new Set(messageHandoffs.map(handoff => handoff.body.providerEventId)).size).toBe(1)
    expect(handoffs.filter(isEnrollment)).toHaveLength(1)
    await vi.waitFor(() => expect(mcpHost.decisions).toHaveLength(2))
    expect(verifyCallsFor(TARGET.targetId)).toBe(2.5 * rounds + 8)
    expect(verifyCallsFor(TARGET_ALIAS.targetId)).toBe(1.5 * rounds + 3)
  })

  it('an unknown target id is verified on every request, with no bucket of its own', async () => {
    const unknownTargetId = 'slack:limiter-unknown-target'
    for (let round = 0; round < 10; round += 1) {
      expect(await deliver(unknownTargetId, humanMessage())).toEqual({
        status: 404,
        body: { error: 'slack_target_not_found' },
      })
    }
    // With a limit of 2, a bucket consumed before authentication would have answered
    // 429 from the third request on, without asking control-api.
    expect(verifyCallsFor(unknownTargetId)).toBe(10)
    expect(channelReader.handoffs).toHaveLength(0)
  })
})
