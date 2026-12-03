import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { createApp } from '../../../src/app.js'
import { config } from '../../../src/config.js'
import { encodeSlackTargetId } from '../../../src/utils/slackTargetId.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import { MockGateway } from '../../mockGateway.js'

vi.mock('../../../src/db.js', () => ({
  pool: { query: vi.fn() },
}))

const READER_TOKEN = 'dev-wa-reader-token'
const BOT_TOKEN = `xoxb-fixture-${randomUUID()}`
const SIGNING_SECRET = `fixture-signing-${randomUUID()}`
const WORKSPACE_ID = 'T0FIXTURE1'
const BOT_USER_ID = 'U0FIXTUREA'
const SUCCESS_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body.json',
  import.meta.url
)
const NO_IDENTITY_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body-no-identity.json',
  import.meta.url
)
// The request bodies the reader's contract test shows the reader sends.
const REQUIRED_REQUEST_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-request-body-required.json',
  import.meta.url
)
const NOT_REQUIRED_REQUEST_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-request-body-not-required.json',
  import.meta.url
)

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string

beforeAll(async () => {
  fake = await startFakeSlackAuthTest()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fake.baseUrl
})

afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fake.close()
})

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

function slackSignature(secret: string, timestamp: string, body: Buffer): string {
  return `v0=${createHmac('sha256', secret)
    .update(`v0:${timestamp}:${body.toString('utf8')}`)
    .digest('hex')}`
}

async function seedSlackTarget(
  gateway: MockGateway,
  options: { workspaceId?: string; secretData?: Record<string, string> } = {}
): Promise<string> {
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name: 'slack-app' },
      spec: {
        credentialsSecretRef: { name: 'slack-app-credentials' },
        hostRef: 'sandbox-recipes/agent-a',
        slackSettings: {
          replyInThreads: true,
          replyOnlyWhenMentioned: true,
          workspaceId: options.workspaceId ?? WORKSPACE_ID,
        },
      },
    },
    'channels'
  )
  gateway.seedSecret('slack-app-credentials', 'channels', {
    data: options.secretData ?? {
      'slack-bot-token': b64(BOT_TOKEN),
      'slack-signing-secret': b64(SIGNING_SECRET),
    },
  })
  return encodeSlackTargetId('channels', 'slack-app')
}

function verifySignature(
  app: ReturnType<typeof createApp>,
  targetId: string,
  options: {
    signingSecret?: string
    signature?: string
    payload?: unknown
    /** `'omit'` sends no field, as the reader at `origin/dev` does. */
    botIdentity?: unknown
  } = {}
) {
  const rawBody = Buffer.from(
    JSON.stringify(options.payload ?? { type: 'event_callback', team_id: WORKSPACE_ID })
  )
  const timestamp = `${Math.floor(Date.now() / 1000)}`
  const botIdentity = 'botIdentity' in options ? options.botIdentity : 'required'
  return request(app)
    .post(
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        targetId
      )}/verify-signature`
    )
    .set('authorization', `Bearer ${READER_TOKEN}`)
    .set('x-service-token', 'workflow-approval-reader')
    .send({
      rawBodyBase64: rawBody.toString('base64'),
      signature:
        options.signature ??
        slackSignature(options.signingSecret ?? SIGNING_SECRET, timestamp, rawBody),
      timestamp,
      ...(botIdentity === 'omit' ? {} : { botIdentity }),
    })
}

function noIdentityFixture(): unknown {
  return JSON.parse(readFileSync(NO_IDENTITY_BODY_FIXTURE, 'utf8'))
}

function authTestRequests(): Array<{ path: string; token: string }> {
  return fake.requests.filter(entry => entry.path.endsWith('/auth.test'))
}

describe('verify-signature reads the target bot identity with auth.test when required', () => {
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>

  beforeEach(() => {
    fake.reset()
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
  })

  it('an unsigned request never reaches Slack', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const unsigned = await verifySignature(app, targetId, {
      signingSecret: `fixture-other-signing-${randomUUID()}`,
    })
    expect(unsigned.status).toBe(401)
    expect(unsigned.body).toEqual({ error: 'invalid_provider_signature' })
    expect(authTestRequests()).toHaveLength(0)

    const signed = await verifySignature(app, targetId)
    expect(signed.status).toBe(200)
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token: BOT_TOKEN }])
  })

  it('a missing bot token answers 409 slack_bot_token_missing', async () => {
    const targetId = await seedSlackTarget(gateway, {
      secretData: { 'slack-signing-secret': b64(SIGNING_SECRET) },
    })

    const res = await verifySignature(app, targetId)

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'slack_bot_token_missing' })
    expect(authTestRequests()).toHaveLength(0)
  })

  const failures = [
    {
      name: 'ok:false invalid_auth',
      status: 200,
      body: { ok: false, error: 'invalid_auth' },
      providerError: 'invalid_auth',
    },
    {
      name: 'HTTP 429',
      status: 429,
      body: { ok: false, error: 'ratelimited' },
      providerError: 'http_429',
    },
    { name: 'HTTP 500', status: 500, body: {}, providerError: 'http_500' },
    {
      name: '200 without user_id',
      status: 200,
      body: { ok: true, team_id: WORKSPACE_ID },
      providerError: 'missing_user_id',
    },
  ]

  it('auth.test failures answer 502 slack_auth_test_failed after exactly one call', async () => {
    let ran = 0
    for (const failure of failures) {
      fake.reset()
      gateway = new MockGateway('channels')
      app = createApp(gateway as never)
      const targetId = await seedSlackTarget(gateway)
      fake.answer(BOT_TOKEN, { kind: 'json', status: failure.status, body: failure.body })

      const res = await verifySignature(app, targetId)

      expect(res.status, failure.name).toBe(502)
      expect(res.body, failure.name).toEqual({
        error: 'slack_auth_test_failed',
        providerError: failure.providerError,
      })
      expect(authTestRequests(), failure.name).toHaveLength(1)
      ran += 1
    }
    expect(failures.length).toBeGreaterThan(0)
    expect(ran).toBe(failures.length)
  })

  it('auth.test that hangs answers 502 with providerError timeout', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.answer(BOT_TOKEN, { kind: 'hang' })

    const started = Date.now()
    const res = await verifySignature(app, targetId)

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'slack_auth_test_failed', providerError: 'timeout' })
    expect(authTestRequests()).toHaveLength(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900)
  })

  it('the success body carries botUserId and keeps every base field', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const res = await verifySignature(app, targetId)

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.botUserId).toBe(BOT_USER_ID)
    expect(res.body.hostRef).toBe('sandbox-recipes/agent-a')
    expect(res.body.communicationChannelRef).toBe('channels/slack-app')
    expect(res.body.providerWorkspaceId).toBe(WORKSPACE_ID)
    expect(res.body.replyOnlyWhenMentioned).toBe(true)
    expect(res.body.replyInThreads).toBe(true)
    expect(res.body.channelName).toBe('slack-app')
    expect(res.body.channelNamespace).toBe('channels')
    // The reader's contract test reads this file, so it must stay the body
    // the route really returns.
    expect(res.body).toEqual(JSON.parse(readFileSync(SUCCESS_BODY_FIXTURE, 'utf8')))
    expect(authTestRequests()).toHaveLength(1)
  })

  it('a stored workspace that differs from the payload answers 403 before auth.test', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const res = await verifySignature(app, targetId, {
      payload: { type: 'event_callback', team_id: 'T0FIXTURE2' },
    })

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'slack_workspace_mismatch' })
    expect(authTestRequests()).toHaveLength(0)

    const matching = await verifySignature(app, targetId)
    expect(matching.status).toBe(200)
    expect(authTestRequests()).toHaveLength(1)
  })

  it('not_required answers without reading the identity', async () => {
    // (a) A Secret without a bot token: not_required still answers 200.
    const noTokenTarget = await seedSlackTarget(gateway, {
      secretData: { 'slack-signing-secret': b64(SIGNING_SECRET) },
    })
    const noToken = await verifySignature(app, noTokenTarget, { botIdentity: 'not_required' })
    expect(noToken.status).toBe(200)
    expect(noToken.body).toEqual(noIdentityFixture())
    expect(authTestRequests()).toHaveLength(0)
    const noTokenRequired = await verifySignature(app, noTokenTarget)
    expect(noTokenRequired.status).toBe(409)
    expect(noTokenRequired.body).toEqual({ error: 'slack_bot_token_missing' })

    // (b) A bot token whose auth.test fails: not_required makes no call.
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
    const failingTarget = await seedSlackTarget(gateway)
    fake.answer(BOT_TOKEN, {
      kind: 'json',
      status: 200,
      body: { ok: false, error: 'invalid_auth' },
    })
    const failing = await verifySignature(app, failingTarget, { botIdentity: 'not_required' })
    expect(failing.status).toBe(200)
    expect(failing.body).toEqual(noIdentityFixture())
    expect(authTestRequests()).toHaveLength(0)
    const failingRequired = await verifySignature(app, failingTarget)
    expect(failingRequired.status).toBe(502)
    expect(failingRequired.body).toEqual({
      error: 'slack_auth_test_failed',
      providerError: 'invalid_auth',
    })
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token: BOT_TOKEN }])
  })

  it('a request without a signature, and one with a wrong signature, never reach Slack', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    let ran = 0
    for (const botIdentity of ['required', 'not_required']) {
      const missing = await verifySignature(app, targetId, { botIdentity, signature: '' })
      expect(missing.status, botIdentity).toBe(400)
      expect(missing.body, botIdentity).toEqual({ error: 'invalid_signature_payload' })

      const wrong = await verifySignature(app, targetId, {
        botIdentity,
        signingSecret: `fixture-other-signing-${randomUUID()}`,
      })
      expect(wrong.status, botIdentity).toBe(401)
      expect(wrong.body, botIdentity).toEqual({ error: 'invalid_provider_signature' })
      ran += 1
    }
    expect(ran).toBe(2)
    expect(authTestRequests()).toHaveLength(0)

    const signed = await verifySignature(app, targetId, { botIdentity: 'required' })
    expect(signed.status).toBe(200)
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token: BOT_TOKEN }])
  })

  it.each([
    ['required', REQUIRED_REQUEST_FIXTURE, SUCCESS_BODY_FIXTURE, 1],
    ['not_required', NOT_REQUIRED_REQUEST_FIXTURE, NO_IDENTITY_BODY_FIXTURE, 0],
  ] as const)(
    'the %s request body the reader sends is answered with its success body',
    async (botIdentity, requestFile, responseFile, authTestCalls) => {
      const targetId = await seedSlackTarget(gateway)
      fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
      const fixture = JSON.parse(readFileSync(requestFile, 'utf8')) as Record<string, unknown>
      expect(Object.keys(fixture).sort()).toEqual(
        ['botIdentity', 'rawBodyBase64', 'signature', 'timestamp'].sort()
      )
      expect(fixture.botIdentity).toBe(botIdentity)
      // Only the timestamp and the signature are replaced, to fall inside the
      // route's five-minute window; the signed bytes are the fixture's.
      const rawBody = Buffer.from(String(fixture.rawBodyBase64), 'base64')
      const timestamp = `${Math.floor(Date.now() / 1000)}`
      const body = {
        ...fixture,
        timestamp,
        signature: slackSignature(SIGNING_SECRET, timestamp, rawBody),
      }

      const res = await request(app)
        .post(
          `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
            targetId
          )}/verify-signature`
        )
        .set('authorization', `Bearer ${READER_TOKEN}`)
        .set('x-service-token', 'workflow-approval-reader')
        .send(body)

      expect(res.status).toBe(200)
      expect(res.body).toEqual(JSON.parse(readFileSync(responseFile, 'utf8')))
      expect(authTestRequests()).toHaveLength(authTestCalls)
    }
  )

  it("a request without botIdentity is the dev reader's", async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const res = await verifySignature(app, targetId, { botIdentity: 'omit' })

    expect(res.status).toBe(200)
    expect(res.body.communicationChannelRef).toBe('channels/slack-app')
    expect(res.body).toEqual(noIdentityFixture())
    expect(authTestRequests()).toHaveLength(0)
  })

  it('an unknown botIdentity is refused', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    let ran = 0
    for (const botIdentity of ['optional', '', null, true]) {
      const res = await verifySignature(app, targetId, { botIdentity })
      expect(res.status, String(botIdentity)).toBe(400)
      expect(res.body, String(botIdentity)).toEqual({ error: 'invalid_signature_payload' })
      ran += 1
    }
    expect(ran).toBe(4)
    expect(authTestRequests()).toHaveLength(0)

    const required = await verifySignature(app, targetId, { botIdentity: 'required' })
    expect(required.status).toBe(200)
    expect(required.body.botUserId).toBe(BOT_USER_ID)
  })
})

describe('the verify route reads a bot identity once per token and TTL', () => {
  // The route keeps a bot's user id per token for five minutes and at most
  // 256 tokens (src/services/slackBotIdentityCache.ts). The values are written
  // here as the spec states them, not imported, so a missing cache shows up as
  // an auth.test count rather than an import error.
  const TTL_MS = 5 * 60 * 1000
  const MAX_ENTRIES = 256
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>

  beforeEach(() => {
    fake.reset()
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
  })

  function useBotToken(token: string): void {
    gateway.seedSecret('slack-app-credentials', 'channels', {
      data: { 'slack-bot-token': b64(token), 'slack-signing-secret': b64(SIGNING_SECRET) },
    })
  }

  it('R160, R161: a cold request calls auth.test once and a warm one reuses the id', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const cold = await verifySignature(app, targetId)
    expect(cold.status).toBe(200)
    expect(cold.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token: BOT_TOKEN }])

    const warm = await verifySignature(app, targetId)
    expect(warm.status).toBe(200)
    expect(warm.body).toEqual(cold.body)
    expect(authTestRequests()).toHaveLength(1)
  })

  it('a new app starts with an empty cache', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    expect((await verifySignature(app, targetId)).status).toBe(200)
    expect(authTestRequests()).toHaveLength(1)

    const otherApp = createApp(gateway as never)
    const res = await verifySignature(otherApp, targetId)
    expect(res.status).toBe(200)
    expect(res.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toHaveLength(2)
  })

  it('R162: a failed or empty identity read is never cached', async () => {
    const cases = [
      {
        name: 'ok:false invalid_auth',
        answer: { kind: 'json', status: 200, body: { ok: false, error: 'invalid_auth' } },
        providerError: 'invalid_auth',
      },
      {
        name: 'HTTP 500',
        answer: { kind: 'json', status: 500, body: {} },
        providerError: 'http_500',
      },
      {
        name: '200 without user_id',
        answer: { kind: 'json', status: 200, body: { ok: true, team_id: WORKSPACE_ID } },
        providerError: 'missing_user_id',
      },
      { name: 'timeout', answer: { kind: 'hang' }, providerError: 'timeout' },
    ] as const
    let ran = 0
    for (const failure of cases) {
      fake.reset()
      gateway = new MockGateway('channels')
      app = createApp(gateway as never)
      const targetId = await seedSlackTarget(gateway)
      fake.answer(BOT_TOKEN, failure.answer)

      const failed = await verifySignature(app, targetId)
      expect(failed.status, failure.name).toBe(502)
      expect(failed.body, failure.name).toEqual({
        error: 'slack_auth_test_failed',
        providerError: failure.providerError,
      })
      expect(authTestRequests(), failure.name).toHaveLength(1)

      fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
      const next = await verifySignature(app, targetId)
      expect(next.status, failure.name).toBe(200)
      expect(next.body.botUserId, failure.name).toBe(BOT_USER_ID)
      expect(authTestRequests(), failure.name).toHaveLength(2)
      ran += 1
    }
    expect(ran).toBe(cases.length)
  })

  it('R163: a network failure reaches the error handler and is not cached', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    const closed = await startFakeSlackAuthTest()
    const closedBaseUrl = closed.baseUrl
    await closed.close()
    config.workflowApprovalSlackApiRoot = closedBaseUrl
    try {
      const failed = await verifySignature(app, targetId)
      expect(failed.status).toBe(500)
    } finally {
      config.workflowApprovalSlackApiRoot = fake.baseUrl
    }
    expect(authTestRequests()).toHaveLength(0)

    const next = await verifySignature(app, targetId)
    expect(next.status).toBe(200)
    expect(next.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token: BOT_TOKEN }])
  })

  it('R164: a bot token changed in the Secret is read again', async () => {
    const targetId = await seedSlackTarget(gateway)
    const rotatedToken = `xoxb-fixture-rotated-${randomUUID()}`
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    fake.identity(rotatedToken, WORKSPACE_ID, 'U0FIXTUREB')
    expect((await verifySignature(app, targetId)).body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toHaveLength(1)

    useBotToken(rotatedToken)
    const rotated = await verifySignature(app, targetId)
    expect(rotated.status).toBe(200)
    expect(rotated.body.botUserId).toBe('U0FIXTUREB')
    expect(authTestRequests()).toEqual([
      { path: '/api/auth.test', token: BOT_TOKEN },
      { path: '/api/auth.test', token: rotatedToken },
    ])
  })

  it('R165, R166: a cached id answers until expiry, then the token is read again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const start = new Date('2026-12-03T12:00:00.000Z').getTime()
      vi.setSystemTime(start)
      const targetId = await seedSlackTarget(gateway)
      fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
      expect((await verifySignature(app, targetId)).status).toBe(200)
      expect(authTestRequests()).toHaveLength(1)

      // Slack now refuses the token; the cached id still answers (R165).
      fake.answer(BOT_TOKEN, {
        kind: 'json',
        status: 200,
        body: { ok: false, error: 'invalid_auth' },
      })
      vi.setSystemTime(start + TTL_MS - 1)
      const cached = await verifySignature(app, targetId)
      expect(cached.status).toBe(200)
      expect(cached.body.botUserId).toBe(BOT_USER_ID)
      expect(authTestRequests()).toHaveLength(1)

      // Past the TTL the token is read again (R166).
      vi.setSystemTime(start + TTL_MS)
      const expired = await verifySignature(app, targetId)
      expect(expired.status).toBe(502)
      expect(expired.body).toEqual({
        error: 'slack_auth_test_failed',
        providerError: 'invalid_auth',
      })
      expect(authTestRequests()).toHaveLength(2)

      fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
      const reread = await verifySignature(app, targetId)
      expect(reread.status).toBe(200)
      expect(reread.body.botUserId).toBe(BOT_USER_ID)
      expect(authTestRequests()).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('R167: past 256 tokens the oldest entry is evicted', async () => {
    const targetId = await seedSlackTarget(gateway)
    const tokens = Array.from(
      { length: MAX_ENTRIES + 1 },
      (_, index) => `xoxb-fixture-${index}-${randomUUID()}`
    )
    for (const [index, token] of tokens.entries()) {
      fake.identity(token, WORKSPACE_ID, `U0FIXTURE${index}`)
    }
    for (const token of tokens) {
      useBotToken(token)
      expect((await verifySignature(app, targetId)).status).toBe(200)
    }
    expect(authTestRequests()).toHaveLength(tokens.length)

    // The newest and the second oldest are still cached.
    for (const index of [MAX_ENTRIES, 1]) {
      useBotToken(tokens[index]!)
      const res = await verifySignature(app, targetId)
      expect(res.body.botUserId).toBe(`U0FIXTURE${index}`)
    }
    expect(authTestRequests()).toHaveLength(tokens.length)

    // The oldest was evicted by the 257th insert.
    useBotToken(tokens[0]!)
    const evicted = await verifySignature(app, targetId)
    expect(evicted.status).toBe(200)
    expect(evicted.body.botUserId).toBe('U0FIXTURE0')
    expect(authTestRequests()).toHaveLength(tokens.length + 1)
    expect(authTestRequests().at(-1)).toEqual({ path: '/api/auth.test', token: tokens[0] })
  })

  it('R168: not_required neither reads nor fills nor clears the cache', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const notRequired = await verifySignature(app, targetId, { botIdentity: 'not_required' })
    expect(notRequired.status).toBe(200)
    expect(notRequired.body).toEqual(noIdentityFixture())
    expect(authTestRequests()).toHaveLength(0)

    const required = await verifySignature(app, targetId)
    expect(required.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toHaveLength(1)

    const again = await verifySignature(app, targetId, { botIdentity: 'not_required' })
    expect(again.body).toEqual(noIdentityFixture())
    const warm = await verifySignature(app, targetId)
    expect(warm.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toHaveLength(1)
  })
})
