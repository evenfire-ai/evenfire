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
  options: { signingSecret?: string; payload?: unknown } = {}
) {
  const rawBody = Buffer.from(
    JSON.stringify(options.payload ?? { type: 'event_callback', team_id: WORKSPACE_ID })
  )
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
      signature: slackSignature(options.signingSecret ?? SIGNING_SECRET, timestamp, rawBody),
      timestamp,
    })
}

function authTestRequests(): Array<{ path: string; token: string }> {
  return fake.requests.filter(entry => entry.path.endsWith('/auth.test'))
}

describe('verify-signature reads the target bot identity with auth.test', () => {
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
})
