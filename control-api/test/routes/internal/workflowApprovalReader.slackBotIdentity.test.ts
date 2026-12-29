import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { createApp } from '../../../src/app.js'
import { config } from '../../../src/config.js'
import { pool } from '../../../src/db.js'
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
// The body for a required request that sends no `opensThread`, as control-api
// answered every required request before it read the thread state: the reader's
// producer contract test reads it for the row "new reader, old control-api".
const SUCCESS_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body.json',
  import.meta.url
)
// The body for the required request fixture, which sends `opensThread`: the
// reader's producer contract test reads it as control-api's answer.
const THREAD_STATE_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body-thread-state.json',
  import.meta.url
)
const THREAD_STATE_SOLE_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body-thread-state-sole.json',
  import.meta.url
)
const THREAD_STATE_SHARED_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body-thread-state-shared.json',
  import.meta.url
)
const NO_IDENTITY_BODY_FIXTURE = new URL(
  '../../fixtures/verify-signature-slack-success-body-no-identity.json',
  import.meta.url
)
// The request bodies the reader sends. The required one is captured from the
// reader's server by its producer contract test; the not_required one is the
// body its client test shows it posts.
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
        hostRef: 'agent-a',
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

/**
 * Points the Slack API root at a listener that answers every request with a
 * 200 and the given raw body, for bodies the JSON fake cannot produce. The
 * listener's URL is built from the port it was given; the root is restored
 * afterwards.
 */
async function withRawSlackAnswer(
  contentType: string,
  body: string,
  run: (requestPaths: string[]) => Promise<void>
): Promise<void> {
  const requestPaths: string[] = []
  const server = createServer((req, res) => {
    requestPaths.push(req.url ?? '')
    req.resume()
    res.writeHead(200, { 'content-type': contentType }).end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const previous = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
  try {
    await run(requestPaths)
  } finally {
    config.workflowApprovalSlackApiRoot = previous
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/**
 * Points the Slack API root at a port that was just listened on and closed,
 * so a request to it fails before Slack answers. The URL is built from the
 * port the closed listener was given; the root is restored afterwards.
 */
async function withClosedSlackPort(run: (root: string) => Promise<void>): Promise<void> {
  const closed = createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const { port } = closed.address() as AddressInfo
  await new Promise<void>(resolve => closed.close(() => resolve()))
  const root = `http://127.0.0.1:${port}/api`
  const previous = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = root
  try {
    await run(root)
  } finally {
    config.workflowApprovalSlackApiRoot = previous
  }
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

  it('auth.test that sends a 200 and then never ends the body answers 502 with providerError timeout', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.answer(BOT_TOKEN, { kind: 'hangBody', status: 200 })

    const started = Date.now()
    const res = await verifySignature(app, targetId)

    // A timeout while the body is read stays a timeout: it is not a body
    // that failed to parse.
    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'slack_auth_test_failed', providerError: 'timeout' })
    expect(authTestRequests()).toHaveLength(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900)
  })

  it.each([
    ['an HTML page', 'text/html', '<html><body>Bad gateway</body></html>'],
    ['JSON null', 'application/json', 'null'],
  ])(
    'a non-JSON 2xx auth.test body (%s) answers 502 slack_auth_test_failed with http_200',
    async (_label, contentType, body) => {
      const targetId = await seedSlackTarget(gateway)

      await withRawSlackAnswer(contentType, body, async requestPaths => {
        const res = await verifySignature(app, targetId)

        expect(res.status).toBe(502)
        expect(res.body).toEqual({ error: 'slack_auth_test_failed', providerError: 'http_200' })
        // Witness: the answer came from Slack's auth.test, called once.
        expect(requestPaths).toEqual(['/api/auth.test'])
      })
    }
  )

  it('a network failure before Slack answers auth.test answers 500', async () => {
    const targetId = await seedSlackTarget(gateway)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      await withClosedSlackPort(async root => {
        const res = await verifySignature(app, targetId)

        // A connection that never reached Slack is not a Slack verdict on
        // the token: it is thrown and answered by the error handler.
        expect(res.status).toBe(500)
        // Witness: the one request went to auth.test on the closed port.
        expect(fetchSpy).toHaveBeenCalledTimes(1)
        expect(fetchSpy.mock.calls[0]![0]).toBe(`${root}/auth.test`)
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('the success body carries botUserId and keeps every base field', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)

    const res = await verifySignature(app, targetId)

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.botUserId).toBe(BOT_USER_ID)
    expect(res.body.hostRef).toBe('agent-a')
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

  // `slackAuthTest` also returns the `x-oauth-scopes` header as `scopes`; the
  // cache keeps `userId` only, so the verify-signature body is the same with and
  // without the header.
  it('an auth.test answer that carries x-oauth-scopes leaves the success body unchanged', async () => {
    const targetId = await seedSlackTarget(gateway)
    const requestPaths: string[] = []
    const server = createServer((req, res) => {
      requestPaths.push(req.url ?? '')
      req.resume()
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'x-oauth-scopes': 'chat:write,users:read,users:read.email',
        })
        .end(
          JSON.stringify({
            ok: true,
            team_id: WORKSPACE_ID,
            user_id: BOT_USER_ID,
            bot_id: 'BFIXTURE01',
          })
        )
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const previous = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
    try {
      const res = await verifySignature(app, targetId)

      expect(res.status).toBe(200)
      expect(res.body).toEqual(JSON.parse(readFileSync(SUCCESS_BODY_FIXTURE, 'utf8')))
      expect(res.body).not.toHaveProperty('scopes')
      // Witness: the route reached Slack once, through the header-carrying answer.
      expect(requestPaths).toEqual(['/api/auth.test'])
    } finally {
      config.workflowApprovalSlackApiRoot = previous
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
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

  it('the not_required request body the reader sends is answered with its success body', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    const fixture = JSON.parse(readFileSync(NOT_REQUIRED_REQUEST_FIXTURE, 'utf8')) as Record<
      string,
      unknown
    >
    expect(Object.keys(fixture).sort()).toEqual(
      ['botIdentity', 'rawBodyBase64', 'signature', 'timestamp'].sort()
    )
    expect(fixture.botIdentity).toBe('not_required')
    // Only the timestamp and the signature are replaced, to fall inside the
    // route's five-minute window; the signed bytes are the fixture's.
    const rawBody = Buffer.from(String(fixture.rawBodyBase64), 'base64')
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const res = await request(app)
      .post(
        `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
          targetId
        )}/verify-signature`
      )
      .set('authorization', `Bearer ${READER_TOKEN}`)
      .set('x-service-token', 'workflow-approval-reader')
      .send({
        ...fixture,
        timestamp,
        signature: slackSignature(SIGNING_SECRET, timestamp, rawBody),
      })

    expect(res.status).toBe(200)
    expect(res.body).toEqual(JSON.parse(readFileSync(NO_IDENTITY_BODY_FIXTURE, 'utf8')))
    expect(authTestRequests()).toHaveLength(0)
  })

  // S11 (X8): the reader's server sends the required request fixture as it is,
  // `opensThread: false` included (a text approval command never opens a
  // thread; the reader's producer contract test captures that request). The
  // route reads the thread state and answers it: the reader's contract test
  // reads this file as control-api's answer.
  it('the required request body the reader sends is answered with its thread-state success body', async () => {
    const targetId = await seedSlackTarget(gateway)
    fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
    const query = vi.mocked(pool.query)
    query.mockReset()
    // No participation row for this thread: the state is `none`.
    query.mockResolvedValue({ rows: [] } as never)
    const fixture = JSON.parse(readFileSync(REQUIRED_REQUEST_FIXTURE, 'utf8')) as Record<
      string,
      unknown
    >
    expect(Object.keys(fixture).sort()).toEqual(
      ['botIdentity', 'opensThread', 'rawBodyBase64', 'signature', 'timestamp'].sort()
    )
    expect(fixture.botIdentity).toBe('required')
    expect(fixture.opensThread).toBe(false)
    // Only the timestamp and the signature are replaced, to fall inside the
    // route's five-minute window; the signed bytes and `opensThread` are the
    // fixture's.
    const rawBody = Buffer.from(String(fixture.rawBodyBase64), 'base64')
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const res = await request(app)
      .post(
        `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
          targetId
        )}/verify-signature`
      )
      .set('authorization', `Bearer ${READER_TOKEN}`)
      .set('x-service-token', 'workflow-approval-reader')
      .send({
        ...fixture,
        timestamp,
        signature: slackSignature(SIGNING_SECRET, timestamp, rawBody),
      })

    expect(res.status).toBe(200)
    expect(res.body).toEqual(JSON.parse(readFileSync(THREAD_STATE_BODY_FIXTURE, 'utf8')))
    // Witness: the state came from one read of the participation table, and a
    // command that mentions only this bot inserts no row (K-1).
    expect(query).toHaveBeenCalledTimes(1)
    expect(String(query.mock.calls[0]![0])).toMatch(
      /SELECT communication_channel_ref[\s\S]*FROM communication_channel_thread_participation/
    )
    expect(authTestRequests()).toHaveLength(1)
  })

  it.each([
    {
      state: 'sole',
      rows: [{ communication_channel_ref: 'channels/slack-app', shared: false }],
      fixture: THREAD_STATE_SOLE_BODY_FIXTURE,
    },
    {
      state: 'shared',
      rows: [{ communication_channel_ref: 'channels/slack-app', shared: true }],
      fixture: THREAD_STATE_SHARED_BODY_FIXTURE,
    },
  ])(
    'the required request body is answered with the $state thread-state body',
    async ({ rows, fixture }) => {
      const targetId = await seedSlackTarget(gateway)
      fake.identity(BOT_TOKEN, WORKSPACE_ID, BOT_USER_ID)
      const query = vi.mocked(pool.query)
      query.mockReset()
      query.mockResolvedValue({ rows } as never)
      const requestFixture = JSON.parse(readFileSync(REQUIRED_REQUEST_FIXTURE, 'utf8')) as Record<
        string,
        unknown
      >
      const rawBody = Buffer.from(String(requestFixture.rawBodyBase64), 'base64')
      const timestamp = `${Math.floor(Date.now() / 1000)}`

      const res = await request(app)
        .post(
          `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
            targetId
          )}/verify-signature`
        )
        .set('authorization', `Bearer ${READER_TOKEN}`)
        .set('x-service-token', 'workflow-approval-reader')
        .send({
          ...requestFixture,
          timestamp,
          signature: slackSignature(SIGNING_SECRET, timestamp, rawBody),
        })

      expect(res.status).toBe(200)
      expect(res.body).toEqual(JSON.parse(readFileSync(fixture, 'utf8')))
      // Witness: the route read the participation table once and the bot identity once.
      expect(query).toHaveBeenCalledTimes(1)
      expect(authTestRequests()).toHaveLength(1)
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
