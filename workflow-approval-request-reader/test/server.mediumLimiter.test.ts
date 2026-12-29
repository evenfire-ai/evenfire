// X206: no request consumes a rate-limit bucket before it authenticates. A Telegram
// request consumes the medium's one bucket, once, right after provider authentication. A
// Teams request consumes its target's bucket, once, only where the reader acts on it: a
// file consent, an enrollment, a message or a decision. These tests run the real reader and clients
// against fake control-api, channel-reader and mcp-host servers on loopback ports chosen
// at run time. The Bot Framework token check is mocked at the module, as
// `server.test.ts` does; `providerAuthorized` still runs and calls the mock.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import { verifyTeamsAuthorization } from '../src/teamsAuth.js'
import {
  TEAMS_ACTIVITY,
  teamsCardPress,
  teamsChannelPost,
  teamsMessageEdit,
  teamsOtherBotMention,
  teamsOwnMention,
  teamsPersonalMessage,
  teamsThreadReply,
} from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeTeamsTarget,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn(),
}))

type WebhookAnswer = { status: number; body: unknown }

const MAX = 3
const WINDOW_MS = 60_000
const TENANT_ID = 'fixture-tenant-1'
const MCP_HOST_REF = 'sandbox-recipes/figure-d-recipe'
const APPROVAL_ID = '99999999-8888-7777-6666-555555555555'
// The Bot Framework token the mocked check accepts; any other header is refused.
const AUTHENTICATED_TEAMS_HEADER = 'Bearer fixture-teams-ok'
const UNAUTHENTICATED_TEAMS_HEADER = 'Bearer fixture-teams-forged'
const TELEGRAM_SECRET = 'fixture-telegram-secret'
const WRONG_TELEGRAM_SECRET = 'fixture-wrong-telegram-secret'

const ACCEPTED: WebhookAnswer = { status: 200, body: { ok: true } }
const IGNORED: WebhookAnswer = { status: 200, body: { ok: true, ignored: true } }
const RATE_LIMITED: WebhookAnswer = { status: 429, body: { error: 'rate_limited' } }
const TEAMS_REFUSED: WebhookAnswer = { status: 401, body: { error: 'invalid_provider_signature' } }
const TELEGRAM_REFUSED: WebhookAnswer = {
  status: 401,
  body: { error: 'invalid_provider_signature' },
}
const TELEGRAM_DECIDED: WebhookAnswer = { status: 200, body: { ok: true, duplicate: false } }

// One target per case, so no case spends another case's budget.
function teamsTarget(name: string): FakeTeamsTarget {
  return {
    targetId: `teams:limiter-${name}`,
    hostRef: `host-limiter-${name}`,
    namespace: 'channels',
    name: `teams-limiter-${name}`,
    providerWorkspaceId: TENANT_ID,
    replyOnlyWhenMentioned: false,
    appId: `fixture-app-${name}`,
  }
}

const TARGET_UNAUTHENTICATED = teamsTarget('unauthenticated')
const TARGET_SPENT = teamsTarget('spent')
const TARGET_OVERSIZE = teamsTarget('oversize')
const TARGET_DUPLICATE = teamsTarget('duplicate')
const TARGET_A = teamsTarget('a')
const TARGET_B = teamsTarget('b')
const TARGET_DISABLED = teamsTarget('disabled')

const CAPTURED_HOST_REF = 'host-limiter-captured'

/** A target for the captured activities, whose decisions reach the fake mcp-host. */
function capturedTarget(name: string): FakeTeamsTarget {
  return {
    ...teamsTarget(name),
    hostRef: CAPTURED_HOST_REF,
    providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
  }
}

type ActSite = {
  name: string
  target: FakeTeamsTarget
  build: (id: string) => Record<string, unknown>
  /** What the act is handed off as; null for a decision, which goes to mcp-host. */
  kind: string | null
}

const ACT_SITES: ActSite[] = [
  {
    name: 'a file consent',
    target: capturedTarget('site-consent'),
    build: id =>
      teamsPersonalMessage({
        id,
        overrides: {
          type: 'invoke',
          name: 'fileConsent/invoke',
          value: {
            action: 'decline',
            context: { workflowRunId: APPROVAL_ID, artifactName: 'result.pdf' },
          },
        },
      }),
    kind: 'teams.file-consent',
  },
  {
    name: 'an enrollment',
    target: capturedTarget('site-enrollment'),
    build: id => teamsPersonalMessage({ id, text: 'verify 123456' }),
    kind: 'teams.enrollment',
  },
  {
    name: 'a message',
    target: capturedTarget('site-message'),
    build: id => teamsChannelPost({ id }),
    kind: 'teams.message',
  },
  {
    name: 'a decision',
    target: capturedTarget('site-decision'),
    build: id => teamsCardPress(`approve:${APPROVAL_ID}`, { id }),
    kind: null,
  },
]
const TARGET_IGNORED = capturedTarget('ignored')
const TARGET_THREAD_REPLIES = capturedTarget('thread-replies')
const TARGET_OPENING_MENTION = capturedTarget('opening-mention')
const TARGET_OPENING_EMPTY = capturedTarget('opening-empty')
const TARGET_OPENING_FAILED = capturedTarget('opening-failed')
const TARGET_FAILED_THREAD = capturedTarget('failed-thread')
const TARGET_DECISION_TWICE = capturedTarget('decision-twice')

type FakeMcpHost = {
  baseUrl: string
  decisions: Record<string, unknown>[]
  close(): Promise<void>
}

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

function loopbackUrl(port: number, path: string): string {
  const url = new URL('http://127.0.0.1')
  url.port = String(port)
  url.pathname = path
  return url.toString()
}

async function post(
  cfg: ReaderConfig,
  path: string,
  body: string,
  headers: Record<string, string>
): Promise<WebhookAnswer> {
  const server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    const response = await fetch(loopbackUrl(port, path), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    })
    return { status: response.status, body: await response.json() }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/**
 * A Teams channel message that mentions the bot, as Bot Framework posts it: outside a
 * personal chat the reader acts only on a mention.
 */
function teamsMessage(activityId: string): Record<string, unknown> {
  return {
    type: 'message',
    id: activityId,
    text: `<at>Fixture Bot</at> status of the deploy ${activityId}`,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    from: { id: 'teams-user-1' },
    recipient: { id: TEAMS_ACTIVITY.botId },
    entities: [teamsOwnMention()],
    conversation: {
      id: '19:limiter-channel@thread.tacv2;messageid=root-post-1',
      conversationType: 'channel',
      tenantId: TENANT_ID,
    },
    channelData: {
      tenant: { id: TENANT_ID },
      channel: { id: '19:limiter-channel@thread.tacv2' },
    },
  }
}

/** A Telegram approval button click that names its mcp-host. */
function telegramDecision(callbackId: string): Record<string, unknown> {
  return {
    callback_query: {
      id: callbackId,
      data: `approve:${APPROVAL_ID}:${MCP_HOST_REF}`,
      from: { id: 123 },
      message: { chat: { id: 456 } },
    },
  }
}

describe('X206 consumes no limiter bucket before provider authentication', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let mcpHost: FakeMcpHost
  let cfg: ReaderConfig
  let consoleWarn: ReturnType<typeof vi.spyOn>
  let consoleError: ReturnType<typeof vi.spyOn>
  // The limiter map and its `telegram` key are module state: every test runs on its own
  // clock, ten windows after the previous test's, so no bucket outlives its test.
  let clock = 0
  let activitySequence = 0

  function nextActivityId(): string {
    activitySequence += 1
    return `limiter-activity-${activitySequence}`
  }

  function deliverTeams(
    target: FakeTeamsTarget,
    activity: Record<string, unknown>,
    authenticated: boolean,
    readerCfg: ReaderConfig = cfg
  ): Promise<WebhookAnswer> {
    return post(
      readerCfg,
      `/webhooks/teams/${encodeURIComponent(target.targetId)}`,
      JSON.stringify(activity),
      {
        authorization: authenticated ? AUTHENTICATED_TEAMS_HEADER : UNAUTHENTICATED_TEAMS_HEADER,
      }
    )
  }

  function deliverTelegram(
    callbackId: string,
    secret: string,
    forwardedFor: string
  ): Promise<WebhookAnswer> {
    return post(cfg, '/webhooks/telegram', JSON.stringify(telegramDecision(callbackId)), {
      'x-telegram-bot-api-secret-token': secret,
      'x-forwarded-for': forwardedFor,
    })
  }

  /** Sends `remaining` authenticated messages, all accepted, then one more, refused 429. */
  async function spendRemainingTeamsBudget(
    target: FakeTeamsTarget,
    remaining: number
  ): Promise<void> {
    for (let request = 0; request < remaining; request += 1) {
      expect(await deliverTeams(target, teamsMessage(nextActivityId()), true)).toEqual(ACCEPTED)
    }
    expect(await deliverTeams(target, teamsMessage(nextActivityId()), true)).toEqual(RATE_LIMITED)
  }

  function resolveCallsFor(target: FakeTeamsTarget): number {
    return controlApi.teamsResolveCalls.filter(id => id === target.targetId).length
  }

  function handoffsTo(target: FakeTeamsTarget): Record<string, unknown>[] {
    return channelReader.handoffs
      .filter(handoff => handoff.host === target.hostRef)
      .map(handoff => handoff.body)
  }

  beforeAll(async () => {
    controlApi = await startFakeControlApi({
      slackTargets: [],
      teamsTargets: [
        TARGET_UNAUTHENTICATED,
        TARGET_SPENT,
        TARGET_OVERSIZE,
        TARGET_DUPLICATE,
        TARGET_A,
        TARGET_B,
        TARGET_DISABLED,
        ...ACT_SITES.map(site => site.target),
        TARGET_IGNORED,
        TARGET_THREAD_REPLIES,
        TARGET_OPENING_MENTION,
        TARGET_OPENING_EMPTY,
        TARGET_OPENING_FAILED,
        TARGET_FAILED_THREAD,
        TARGET_DECISION_TWICE,
      ],
    })
    channelReader = await startFakeChannelReader()
    mcpHost = await startFakeMcpHost()
    cfg = {
      port: 0,
      mcpHostBaseUrl: mcpHost.baseUrl,
      mcpHostRef: MCP_HOST_REF,
      mcpHostTargets: [
        { hostRef: MCP_HOST_REF, baseUrl: mcpHost.baseUrl },
        { hostRef: CAPTURED_HOST_REF, baseUrl: mcpHost.baseUrl },
      ],
      enabledMedia: new Set(['teams', 'telegram']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 120_000,
      rateLimitWindowMs: WINDOW_MS,
      rateLimitMaxRequests: MAX,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      controlApiTimeoutMs: 4000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
      channelReaderHandoffTimeoutMs: 5000,
      telegramWebhookSecret: TELEGRAM_SECRET,
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    clock = Date.now()
  })

  afterAll(async () => {
    vi.useRealTimers()
    await controlApi.close()
    await channelReader.close()
    await mcpHost.close()
  })

  beforeEach(() => {
    clock += 10 * WINDOW_MS
    vi.setSystemTime(clock)
    controlApi.teamsResolveCalls.length = 0
    controlApi.teamsThreadRequests.length = 0
    channelReader.handoffs.length = 0
    channelReader.endings.length = 0
    mcpHost.decisions.length = 0
    vi.mocked(verifyTeamsAuthorization).mockImplementation(async params =>
      params.authorizationHeader === AUTHENTICATED_TEAMS_HEADER
        ? { ok: true }
        : { ok: false, error: 'invalid_provider_signature' }
    )
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleWarn.mockRestore()
    consoleError.mockRestore()
  })

  // (1) R238, L-204.
  it('Teams: unauthenticated requests on a valid target spend no bucket', async () => {
    for (let request = 0; request < MAX + 2; request += 1) {
      expect(
        await deliverTeams(TARGET_UNAUTHENTICATED, teamsMessage(nextActivityId()), false)
      ).toEqual(TEAMS_REFUSED)
    }
    expect(resolveCallsFor(TARGET_UNAUTHENTICATED)).toBe(MAX + 2)

    const authenticated = teamsMessage(nextActivityId())
    expect(await deliverTeams(TARGET_UNAUTHENTICATED, authenticated, true)).toEqual(ACCEPTED)
    expect(resolveCallsFor(TARGET_UNAUTHENTICATED)).toBe(MAX + 3)
    await waitForHandoffs(channelReader, 1)
    expect(handoffsTo(TARGET_UNAUTHENTICATED)).toHaveLength(1)

    // The limiter is live for this target: the whole budget was left, and no more.
    await spendRemainingTeamsBudget(TARGET_UNAUTHENTICATED, MAX - 1)
  })

  // (2) R238, R240 (a fixed forwarded address).
  it('Telegram: wrong-secret requests under one forwarded address spend no bucket', async () => {
    for (let request = 0; request < MAX + 2; request += 1) {
      expect(
        await deliverTelegram(`tg-forged-${request}`, WRONG_TELEGRAM_SECRET, '198.51.100.7')
      ).toEqual(TELEGRAM_REFUSED)
    }
    expect(mcpHost.decisions).toHaveLength(0)

    // The authenticated request under that address still has the whole budget.
    for (let request = 0; request < MAX; request += 1) {
      expect(await deliverTelegram(`tg-real-${request}`, TELEGRAM_SECRET, '198.51.100.7')).toEqual(
        TELEGRAM_DECIDED
      )
    }
    expect(mcpHost.decisions).toHaveLength(MAX)
    // The limiter is live: the request past the budget is refused.
    expect(await deliverTelegram('tg-real-past', TELEGRAM_SECRET, '198.51.100.7')).toEqual(
      RATE_LIMITED
    )
    expect(mcpHost.decisions).toHaveLength(MAX)
  })

  // (3) R237, S-205.
  it('Teams: a spent target answers 429 after authentication and writes no dedupe entry', async () => {
    const activities = Array.from({ length: MAX + 1 }, () => teamsMessage(nextActivityId()))
    for (const activity of activities.slice(0, MAX)) {
      expect(await deliverTeams(TARGET_SPENT, activity, true)).toEqual(ACCEPTED)
    }
    await waitForHandoffs(channelReader, MAX)
    const refused = activities[MAX]!
    expect(await deliverTeams(TARGET_SPENT, refused, true)).toEqual(RATE_LIMITED)
    // control-api resolved the refused request: the 429 follows the authentication.
    expect(resolveCallsFor(TARGET_SPENT)).toBe(MAX + 1)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(handoffsTo(TARGET_SPENT)).toHaveLength(MAX)

    // Once the window has passed, the refused activity is handed off: the 429 left no
    // dedupe entry, which would have answered it 200 ignored (the TTL is ten minutes).
    vi.setSystemTime(clock + WINDOW_MS)
    expect(await deliverTeams(TARGET_SPENT, refused, true)).toEqual(ACCEPTED)
    await waitForHandoffs(channelReader, MAX + 1)
    const handoffs = handoffsTo(TARGET_SPENT)
    expect(handoffs).toHaveLength(MAX + 1)
    expect(handoffs[MAX]!.providerMessageId).toBe(refused.id)
  })

  // (4) R237, D-X206-telegram-key, S-205.
  it('Telegram: every forwarded address shares the one budget of the medium', async () => {
    const addresses = ['198.51.100.21', '198.51.100.22']
    const answers: WebhookAnswer[] = []
    for (let request = 0; request < MAX + 2; request += 1) {
      answers.push(
        await deliverTelegram(`tg-shared-${request}`, TELEGRAM_SECRET, addresses[request % 2]!)
      )
    }
    expect(answers.slice(0, MAX)).toEqual(Array.from({ length: MAX }, () => TELEGRAM_DECIDED))
    // The first request past MAX is refused whichever address it carries.
    expect(answers.slice(MAX)).toEqual([RATE_LIMITED, RATE_LIMITED])
    // One mcp-host submission per allowed request; the refused ones add none.
    expect(mcpHost.decisions).toHaveLength(MAX)
  })

  // (5) R242.
  it('Teams: oversize bodies spend no bucket', async () => {
    const oversize = 'x'.repeat(1024 * 1024 + 1)
    for (let request = 0; request < MAX; request += 1) {
      expect(
        await post(
          cfg,
          `/webhooks/teams/${encodeURIComponent(TARGET_OVERSIZE.targetId)}`,
          oversize,
          {
            authorization: AUTHENTICATED_TEAMS_HEADER,
          }
        )
      ).toEqual({ status: 413, body: { error: 'payload_too_large' } })
    }
    expect(resolveCallsFor(TARGET_OVERSIZE)).toBe(0)

    expect(await deliverTeams(TARGET_OVERSIZE, teamsMessage(nextActivityId()), true)).toEqual(
      ACCEPTED
    )
    expect(resolveCallsFor(TARGET_OVERSIZE)).toBe(1)
    await waitForHandoffs(channelReader, 1)
    expect(handoffsTo(TARGET_OVERSIZE)).toHaveLength(1)

    // The limiter is live for this target: the whole budget was left, and no more.
    await spendRemainingTeamsBudget(TARGET_OVERSIZE, MAX - 1)
  })

  // (6) R241, R236: regression, unchanged from D.
  it('Teams: an authenticated duplicate consumes once and a request within budget is handed off', async () => {
    const first = teamsMessage(nextActivityId())
    expect(await deliverTeams(TARGET_DUPLICATE, first, true)).toEqual(ACCEPTED)
    await waitForHandoffs(channelReader, 1)
    expect(await deliverTeams(TARGET_DUPLICATE, first, true)).toEqual(IGNORED)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(handoffsTo(TARGET_DUPLICATE)).toHaveLength(1)

    expect(await deliverTeams(TARGET_DUPLICATE, teamsMessage(nextActivityId()), true)).toEqual(
      ACCEPTED
    )
    await waitForHandoffs(channelReader, 2)
    expect(handoffsTo(TARGET_DUPLICATE)).toHaveLength(2)

    // The duplicate spent one of the MAX requests: the next one is refused.
    expect(await deliverTeams(TARGET_DUPLICATE, teamsMessage(nextActivityId()), true)).toEqual(
      RATE_LIMITED
    )
    expect(resolveCallsFor(TARGET_DUPLICATE)).toBe(MAX + 1)
  })

  // (7) R236: the per-target Teams key.
  it("Teams: one target's spent budget does not refuse another target", async () => {
    for (let request = 0; request < MAX; request += 1) {
      expect(await deliverTeams(TARGET_A, teamsMessage(nextActivityId()), true)).toEqual(ACCEPTED)
    }
    expect(await deliverTeams(TARGET_A, teamsMessage(nextActivityId()), true)).toEqual(RATE_LIMITED)
    expect(await deliverTeams(TARGET_B, teamsMessage(nextActivityId()), true)).toEqual(ACCEPTED)
    await waitForHandoffs(channelReader, MAX + 1)
    expect(handoffsTo(TARGET_A)).toHaveLength(MAX)
    expect(handoffsTo(TARGET_B)).toHaveLength(1)
  })

  // (8) R242, r3 R23.
  it('Teams: a disabled medium answers 404 before any bucket', async () => {
    const telegramOnly: ReaderConfig = { ...cfg, enabledMedia: new Set(['telegram']) }
    for (let request = 0; request < MAX + 2; request += 1) {
      expect(
        await deliverTeams(TARGET_DISABLED, teamsMessage(nextActivityId()), true, telegramOnly)
      ).toEqual({ status: 404, body: { error: 'medium_disabled' } })
    }
    expect(resolveCallsFor(TARGET_DISABLED)).toBe(0)
  })

  /** Hand-offs of one kind, or decisions, that the acts of one case produced. */
  function actsDone(kind: string | null): number {
    return kind === null
      ? mcpHost.decisions.length
      : channelReader.handoffs.filter(handoff => handoff.body.kind === kind).length
  }

  it('Teams: ignored activities spend no budget, however many they are', async () => {
    for (let round = 0; round < 50; round += 1) {
      for (const ignored of [
        teamsChannelPost({ id: nextActivityId(), text: 'hello all', entities: [] }),
        teamsThreadReply({ id: nextActivityId() }),
        teamsMessageEdit({ id: nextActivityId() }),
      ]) {
        expect(await deliverTeams(TARGET_IGNORED, ignored, true)).toEqual(IGNORED)
      }
    }
    expect(resolveCallsFor(TARGET_IGNORED)).toBe(150)

    const mention = teamsChannelPost({ id: nextActivityId() })
    expect(await deliverTeams(TARGET_IGNORED, mention, true)).toEqual(ACCEPTED)
    const press = teamsCardPress(`approve:${APPROVAL_ID}`, { id: nextActivityId() })
    expect(await deliverTeams(TARGET_IGNORED, press, true)).toEqual(ACCEPTED)
    await vi.waitFor(() => expect(mcpHost.decisions).toHaveLength(1))
    await waitForHandoffs(channelReader, 1)
    expect(channelReader.handoffs.map(handoff => handoff.body.providerMessageId)).toEqual([
      mention.id,
    ])

    // The limiter is live for this target: those two were the only charges.
    for (let act = 2; act < MAX; act += 1) {
      const next = teamsChannelPost({ id: nextActivityId() })
      expect(await deliverTeams(TARGET_IGNORED, next, true)).toEqual(ACCEPTED)
    }
    const past = teamsChannelPost({ id: nextActivityId() })
    expect(await deliverTeams(TARGET_IGNORED, past, true)).toEqual(RATE_LIMITED)
  })

  it.each(ACT_SITES)(
    'Teams: $name past the budget is refused and leaves no seen mark',
    async ({ target, build, kind }) => {
      for (let act = 0; act < MAX; act += 1) {
        expect(await deliverTeams(target, build(nextActivityId()), true)).toEqual(ACCEPTED)
      }
      await vi.waitFor(() => expect(actsDone(kind)).toBe(MAX))
      const refused = build(nextActivityId())
      expect(await deliverTeams(target, refused, true)).toEqual(RATE_LIMITED)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(actsDone(kind)).toBe(MAX)

      // The same activity is handled once the window has passed.
      vi.setSystemTime(clock + WINDOW_MS)
      expect(await deliverTeams(target, refused, true)).toEqual(ACCEPTED)
      await vi.waitFor(() => expect(actsDone(kind)).toBe(MAX + 1))
    }
  )

  it('Teams: a decision delivered twice is charged and submitted twice', async () => {
    const press = teamsCardPress(`approve:${APPROVAL_ID}`, { id: nextActivityId() })
    expect(await deliverTeams(TARGET_DECISION_TWICE, press, true)).toEqual(ACCEPTED)
    expect(await deliverTeams(TARGET_DECISION_TWICE, press, true)).toEqual(ACCEPTED)
    await vi.waitFor(() => expect(mcpHost.decisions).toHaveLength(2))
    for (let act = 2; act < MAX; act += 1) {
      const next = teamsChannelPost({ id: nextActivityId() })
      expect(await deliverTeams(TARGET_DECISION_TWICE, next, true)).toEqual(ACCEPTED)
    }
    expect(await deliverTeams(TARGET_DECISION_TWICE, press, true)).toEqual(RATE_LIMITED)
    expect(mcpHost.decisions).toHaveLength(2)
  })

  it('Teams: an ignored thread reply costs its checks and one thread question, no budget', async () => {
    const authenticationsBefore = vi.mocked(verifyTeamsAuthorization).mock.calls.length
    for (let reply = 0; reply < MAX + 2; reply += 1) {
      expect(
        await deliverTeams(TARGET_THREAD_REPLIES, teamsThreadReply({ id: nextActivityId() }), true)
      ).toEqual(IGNORED)
    }
    expect(resolveCallsFor(TARGET_THREAD_REPLIES)).toBe(MAX + 2)
    expect(vi.mocked(verifyTeamsAuthorization).mock.calls.length - authenticationsBefore).toBe(
      MAX + 2
    )
    expect(controlApi.teamsThreadRequests).toHaveLength(MAX + 2)

    for (let act = 0; act < MAX; act += 1) {
      const next = teamsChannelPost({ id: nextActivityId() })
      expect(await deliverTeams(TARGET_THREAD_REPLIES, next, true)).toEqual(ACCEPTED)
    }
    const past = teamsChannelPost({ id: nextActivityId() })
    expect(await deliverTeams(TARGET_THREAD_REPLIES, past, true)).toEqual(RATE_LIMITED)
  })

  it('Teams: a mention that opens a thread spends once, and past the budget starts no follow-up', async () => {
    const opening = () => teamsChannelPost({ id: nextActivityId() })
    for (let act = 0; act < MAX; act += 1) {
      expect(await deliverTeams(TARGET_OPENING_MENTION, opening(), true)).toEqual(ACCEPTED)
    }
    // Witness: each accepted mention asked control-api to open its thread.
    const asked = () => controlApi.teamsThreadRequests.map(request => request.body.opensThread)
    expect(asked()).toEqual(Array(MAX).fill(true))

    expect(await deliverTeams(TARGET_OPENING_MENTION, opening(), true)).toEqual(RATE_LIMITED)
    expect(asked()).toHaveLength(MAX)
  })

  it('Teams: a mention with no other text that opens a thread spends', async () => {
    const opening = () =>
      teamsChannelPost({ id: nextActivityId(), text: `<at>${TEAMS_ACTIVITY.botName}</at>` })
    for (let act = 0; act < MAX; act += 1) {
      expect(await deliverTeams(TARGET_OPENING_EMPTY, opening(), true)).toEqual(IGNORED)
    }
    expect(controlApi.teamsThreadRequests).toHaveLength(MAX)

    expect(await deliverTeams(TARGET_OPENING_EMPTY, opening(), true)).toEqual(RATE_LIMITED)
    expect(controlApi.teamsThreadRequests).toHaveLength(MAX)
  })

  it('Teams: a mention that opens a thread spends when the thread call fails', async () => {
    controlApi.setTeamsThreadResponse(TARGET_OPENING_FAILED.targetId, {
      status: 502,
      body: { error: 'fixture_refusal' },
    })
    const opening = () =>
      teamsChannelPost({
        id: nextActivityId(),
        text: `<at>${TEAMS_ACTIVITY.botName}</at> <at>${TEAMS_ACTIVITY.otherBotName}</at> hello`,
        entities: [teamsOwnMention(), teamsOtherBotMention()],
      })
    for (let act = 0; act < MAX; act += 1) {
      expect(await deliverTeams(TARGET_OPENING_FAILED, opening(), true)).toEqual({
        status: 502,
        body: { error: 'teams_thread_participation_failed' },
      })
    }
    expect(controlApi.teamsThreadRequests).toHaveLength(MAX)

    expect(await deliverTeams(TARGET_OPENING_FAILED, opening(), true)).toEqual(RATE_LIMITED)
    expect(controlApi.teamsThreadRequests).toHaveLength(MAX)
  })

  it('Teams: a reply whose thread state is unknown spends no budget', async () => {
    controlApi.setTeamsThreadResponse(TARGET_FAILED_THREAD.targetId, {
      status: 502,
      body: { error: 'fixture_refusal' },
    })
    for (let reply = 0; reply < MAX + 2; reply += 1) {
      expect(
        await deliverTeams(TARGET_FAILED_THREAD, teamsThreadReply({ id: nextActivityId() }), true)
      ).toEqual({ status: 502, body: { error: 'teams_thread_participation_failed' } })
    }
    controlApi.setTeamsThreadResponse(TARGET_FAILED_THREAD.targetId, null)
    for (let act = 0; act < MAX; act += 1) {
      const next = teamsChannelPost({ id: nextActivityId() })
      expect(await deliverTeams(TARGET_FAILED_THREAD, next, true)).toEqual(ACCEPTED)
    }
    const past = teamsChannelPost({ id: nextActivityId() })
    expect(await deliverTeams(TARGET_FAILED_THREAD, past, true)).toEqual(RATE_LIMITED)
  })
})
