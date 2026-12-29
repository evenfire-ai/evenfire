import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { createApp } from '../../../src/app.js'
import { config } from '../../../src/config.js'
import { SLACK_BOT_USER_ID_TTL_MS } from '../../../src/services/slackAuthTest.js'
import { encodeSlackTargetId } from '../../../src/utils/slackTargetId.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import { MockGateway } from '../../mockGateway.js'

vi.mock('../../../src/db.js', () => ({
  pool: { query: vi.fn() },
}))

// verify-signature reads the bot user id through a cache per bot token, one
// cache per router: every test builds a fresh app, so it starts empty.

const READER_TOKEN = 'dev-wa-reader-token'
const SIGNING_SECRET = `fixture-signing-${randomUUID()}`
const WORKSPACE_ID = 'T0FIXTURE1'
const BOT_USER_ID = 'U0FIXTUREA'
const OTHER_BOT_USER_ID = 'U0FIXTUREB'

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

function newBotToken(): string {
  return `xoxb-fixture-${randomUUID()}`
}

function slackSignature(secret: string, timestamp: string, body: Buffer): string {
  return `v0=${createHmac('sha256', secret)
    .update(`v0:${timestamp}:${body.toString('utf8')}`)
    .digest('hex')}`
}

function seedSecret(gateway: MockGateway, botToken: string | null): void {
  gateway.seedSecret('slack-app-credentials', 'channels', {
    data: {
      ...(botToken === null ? {} : { 'slack-bot-token': b64(botToken) }),
      'slack-signing-secret': b64(SIGNING_SECRET),
    },
  })
}

async function seedSlackTarget(gateway: MockGateway, botToken: string): Promise<string> {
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
          workspaceId: WORKSPACE_ID,
        },
      },
    },
    'channels'
  )
  seedSecret(gateway, botToken)
  return encodeSlackTargetId('channels', 'slack-app')
}

function verifySignature(
  app: ReturnType<typeof createApp>,
  targetId: string,
  botIdentity: 'required' | 'not_required' = 'required'
) {
  const rawBody = Buffer.from(JSON.stringify({ type: 'event_callback', team_id: WORKSPACE_ID }))
  const timestamp = `${Math.floor(Date.now() / 1000)}`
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
      signature: slackSignature(SIGNING_SECRET, timestamp, rawBody),
      timestamp,
      botIdentity,
    })
}

function authTestRequests(): Array<{ path: string; token: string }> {
  return fake.requests.filter(entry => entry.path.endsWith('/auth.test'))
}

const VERIFIED_BODY = {
  ok: true,
  hostRef: 'agent-a',
  communicationChannelRef: 'channels/slack-app',
  providerWorkspaceId: WORKSPACE_ID,
  replyOnlyWhenMentioned: true,
  replyInThreads: true,
  channelName: 'slack-app',
  channelNamespace: 'channels',
}

/**
 * Points the Slack API root at a listener that answers every request with a
 * 200 and the given raw body, for bodies the JSON fake cannot produce. The
 * root is restored afterwards.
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
 * Points the Slack API root at a port that was just listened on and closed, so
 * a request to it fails before Slack answers. The root is restored afterwards.
 */
async function withClosedSlackPort(run: () => Promise<void>): Promise<void> {
  const closed = createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const { port } = closed.address() as AddressInfo
  await new Promise<void>(resolve => closed.close(() => resolve()))
  const previous = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
  try {
    await run()
  } finally {
    config.workflowApprovalSlackApiRoot = previous
  }
}

describe('verify-signature caches the Slack bot user id per bot token', () => {
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>

  beforeEach(() => {
    fake.reset()
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a second message of the same bot token is answered without a second auth.test', async () => {
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)
    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)

    const first = await verifySignature(app, targetId)
    const second = await verifySignature(app, targetId)

    expect(first.status).toBe(200)
    expect(first.body).toEqual({ ...VERIFIED_BODY, botUserId: BOT_USER_ID })
    expect(second.status).toBe(200)
    expect(second.body).toEqual({ ...VERIFIED_BODY, botUserId: BOT_USER_ID })
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token }])
  })

  it('a rotated bot token is read again and answers the new bot', async () => {
    const tokenA = newBotToken()
    const tokenB = newBotToken()
    const targetId = await seedSlackTarget(gateway, tokenA)
    fake.identity(tokenA, WORKSPACE_ID, BOT_USER_ID)
    fake.identity(tokenB, WORKSPACE_ID, OTHER_BOT_USER_ID)

    const first = await verifySignature(app, targetId)
    expect(first.status).toBe(200)
    expect(first.body.botUserId).toBe(BOT_USER_ID)

    seedSecret(gateway, tokenB)
    const second = await verifySignature(app, targetId)

    expect(second.status).toBe(200)
    expect(second.body).toEqual({ ...VERIFIED_BODY, botUserId: OTHER_BOT_USER_ID })
    expect(authTestRequests().map(entry => entry.token)).toEqual([tokenA, tokenB])
  })

  it.each([
    {
      name: 'ok:false invalid_auth',
      status: 200,
      body: { ok: false, error: 'invalid_auth' },
      providerError: 'invalid_auth',
    },
    { name: 'HTTP 500', status: 500, body: {}, providerError: 'http_500' },
    {
      name: '200 without user_id',
      status: 200,
      body: { ok: true, team_id: WORKSPACE_ID },
      providerError: 'missing_user_id',
    },
  ])('a failed auth.test is not kept: $name', async ({ status, body, providerError }) => {
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)
    fake.answer(token, { kind: 'json', status, body })

    const failed = await verifySignature(app, targetId)
    expect(failed.status).toBe(502)
    expect(failed.body).toEqual({ error: 'slack_auth_test_failed', providerError })

    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)
    const next = await verifySignature(app, targetId)

    expect(next.status).toBe(200)
    expect(next.body).toEqual({ ...VERIFIED_BODY, botUserId: BOT_USER_ID })
    expect(authTestRequests().map(entry => entry.token)).toEqual([token, token])
  })

  it('a failed auth.test is not kept: a 200 HTML body', async () => {
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)

    await withRawSlackAnswer('text/html', '<html><body>Bad gateway</body></html>', async paths => {
      const failed = await verifySignature(app, targetId)
      expect(failed.status).toBe(502)
      expect(failed.body).toEqual({ error: 'slack_auth_test_failed', providerError: 'http_200' })
      expect(paths).toEqual(['/api/auth.test'])
    })

    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)
    const next = await verifySignature(app, targetId)

    expect(next.status).toBe(200)
    expect(next.body).toEqual({ ...VERIFIED_BODY, botUserId: BOT_USER_ID })
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token }])
  })

  it('a thrown network failure is not kept', async () => {
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)
    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)

    await withClosedSlackPort(async () => {
      const failed = await verifySignature(app, targetId)
      expect(failed.status).toBe(500)
    })
    expect(authTestRequests()).toHaveLength(0)

    const next = await verifySignature(app, targetId)

    expect(next.status).toBe(200)
    expect(next.body).toEqual({ ...VERIFIED_BODY, botUserId: BOT_USER_ID })
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token }])
  })

  it('the id is read again after 10 minutes', async () => {
    // Date only: faking the other timers would stall supertest's sockets.
    vi.useFakeTimers({ toFake: ['Date'] })
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)
    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)

    const first = await verifySignature(app, targetId)
    expect(first.status).toBe(200)
    expect(authTestRequests()).toHaveLength(1)

    vi.setSystemTime(Date.now() + SLACK_BOT_USER_ID_TTL_MS - 1)
    const beforeExpiry = await verifySignature(app, targetId)
    expect(beforeExpiry.status).toBe(200)
    expect(beforeExpiry.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests()).toHaveLength(1)

    vi.setSystemTime(Date.now() + 1)
    const atExpiry = await verifySignature(app, targetId)
    expect(atExpiry.status).toBe(200)
    expect(atExpiry.body.botUserId).toBe(BOT_USER_ID)
    expect(authTestRequests().map(entry => entry.token)).toEqual([token, token])
  })

  it('within the 10 minutes a token that Slack now refuses still answers 200', async () => {
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)
    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)

    const first = await verifySignature(app, targetId)
    expect(first.status).toBe(200)
    expect(first.body.botUserId).toBe(BOT_USER_ID)

    fake.answer(token, { kind: 'json', status: 200, body: { ok: false, error: 'invalid_auth' } })
    const second = await verifySignature(app, targetId)

    expect(second.status).toBe(200)
    expect(second.body).toEqual({ ...VERIFIED_BODY, botUserId: BOT_USER_ID })
    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token }])
  })

  it('not_required and a missing token do not use the cache', async () => {
    const token = newBotToken()
    const targetId = await seedSlackTarget(gateway, token)
    fake.identity(token, WORKSPACE_ID, BOT_USER_ID)

    const cached = await verifySignature(app, targetId)
    expect(cached.status).toBe(200)
    expect(cached.body.botUserId).toBe(BOT_USER_ID)

    const notRequired = await verifySignature(app, targetId, 'not_required')
    expect(notRequired.status).toBe(200)
    expect(notRequired.body).toEqual(VERIFIED_BODY)

    seedSecret(gateway, null)
    const missing = await verifySignature(app, targetId)
    expect(missing.status).toBe(409)
    expect(missing.body).toEqual({ error: 'slack_bot_token_missing' })

    expect(authTestRequests()).toEqual([{ path: '/api/auth.test', token }])
  })
})
