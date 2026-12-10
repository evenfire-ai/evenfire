// PR01 X1: a Slack request consumes its target's rate-limit bucket after authentication,
// once, and only where the reader acts on it. These tests run the real reader and clients
// against fake control-api and channel-reader servers on loopback ports chosen at run time.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import {
  BOT_A_USER_ID,
  SLACK_TEAM_ID,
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

// Bot A's app on a channel that answers every message.
const TARGET: FakeSlackTarget = {
  targetId: 'slack:limiter-open',
  hostRef: 'host-limiter-open',
  namespace: 'channels',
  name: 'slack-limiter-open',
  botUserId: BOT_A_USER_ID,
  providerWorkspaceId: SLACK_TEAM_ID,
  replyOnlyWhenMentioned: false,
}
// Another target id that control-api resolves to TARGET's channel: it has its own bucket.
const TARGET_ALIAS: FakeSlackTarget = { ...TARGET, targetId: 'slack:limiter-open-alias' }

const ACCEPTED: WebhookAnswer = { status: 200, body: { ok: true } }
const IGNORED: WebhookAnswer = { status: 200, body: { ok: true, ignored: true } }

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

describe('Slack rate limit after authentication', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let cfg: ReaderConfig
  let consoleWarn: ReturnType<typeof vi.spyOn>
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
    const server: http.Server = createServer(cfg)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const response = await fetch(
        loopbackUrl(port, `/webhooks/slack/${encodeURIComponent(targetId)}`),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
            'x-slack-signature': 'v0=fake-signature',
            ...(retryNum === undefined ? {} : { 'x-slack-retry-num': retryNum }),
          },
          body: JSON.stringify(payload),
        }
      )
      return { status: response.status, body: await response.json() }
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  function humanMessage(): Record<string, unknown> {
    return slackHumanEvent({ eventType: 'message', text: 'status of the deploy', ts: nextTs() })
  }

  function verifyCallsFor(targetId: string): number {
    return controlApi.slackVerifyCalls.filter(id => id === targetId).length
  }

  beforeAll(async () => {
    controlApi = await startFakeControlApi({ slackTargets: [TARGET, TARGET_ALIAS] })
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
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleWarn.mockRestore()
  })

  // S7 (R11, R19, R20, R22, R23, R36, R73, K-3).
  it('only acted-on Slack requests consume the target bucket; a repeated delivery is acted on', async () => {
    // An event handed off through the alias, so TARGET can receive it again.
    const handedOff = humanMessage()
    expect(await deliver(TARGET_ALIAS.targetId, handedOff)).toEqual(ACCEPTED)
    const [first] = await waitForHandoffs(channelReader, 1)
    channelReader.handoffs.length = 0

    const rounds = 10
    for (let round = 0; round < rounds; round += 1) {
      // The bot's own post.
      const botPost = slackBotPostEvent({ ts: nextTs(), botUserId: BOT_A_USER_ID })
      expect(await deliver(TARGET.targetId, botPost)).toEqual(IGNORED)
      // A malformed retry header.
      expect(await deliver(TARGET.targetId, humanMessage(), 'abc')).toEqual({
        status: 400,
        body: { error: 'invalid_slack_retry_num' },
      })
      // Slack's URL verification.
      const challenge = `limiter-challenge-${round}`
      expect(
        await deliver(TARGET.targetId, { type: 'url_verification', challenge })
      ).toEqual({ status: 200, body: { challenge } })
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
    expect(verifyCallsFor(TARGET.targetId)).toBe(4 * rounds)
    expect(channelReader.handoffs).toHaveLength(0)

    // The bucket is untouched: a repeated delivery of the handed-off event and a new
    // message are handed off and spend it, so the third request is refused.
    expect(await deliver(TARGET.targetId, handedOff)).toEqual(ACCEPTED)
    expect(await deliver(TARGET.targetId, humanMessage())).toEqual(ACCEPTED)
    const refused = humanMessage()
    expect(await deliver(TARGET.targetId, refused)).toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    })
    expect(verifyCallsFor(TARGET.targetId)).toBe(4 * rounds + 3)
    const spent = await waitForHandoffs(channelReader, 2)
    expect(spent).toHaveLength(2)
    expect(spent[0]!.body.providerEventId).toBe(first!.body.providerEventId)
    expect(spent[1]!.body.providerEventId).not.toBe(first!.body.providerEventId)

    // The refused request was not handed off: the alias, with its own bucket, hands the
    // same event off.
    expect(await deliver(TARGET_ALIAS.targetId, refused)).toEqual(ACCEPTED)
    const handoffs = await waitForHandoffs(channelReader, 3)
    expect(handoffs).toHaveLength(3)
    expect(handoffs[2]!.body.content).toBe('status of the deploy')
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
