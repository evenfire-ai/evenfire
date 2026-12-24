import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { encodeSlackTargetId } from '../src/utils/slackTargetId.js'
import { encodeTeamsTargetId } from '../src/utils/teamsTargetId.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from './helpers/fakeSlackAuthTest.js'
import { MockGateway } from './mockGateway.js'

const routeLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../src/observability/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/observability/logger.js')>()
  const rootLogger = new Proxy(actual.rootLogger, {
    get(target, prop, receiver) {
      if (prop !== 'child') return Reflect.get(target, prop, receiver)
      return (bindings: Record<string, unknown>, options?: object) =>
        bindings?.module === 'workflow-approval-reader-routes'
          ? routeLog
          : target.child(bindings, options)
    },
  })
  return { ...actual, rootLogger }
})

const READER_TOKEN = 'dev-wa-reader-token'
// The 200 body the Teams target resolve route returns for `seedTeamsTarget`'s
// defaults. workflow-approval-request-reader's `producerContracts.test.ts` reads
// the same file, so it must stay the body the route really returns.
const TEAMS_RESOLVE_BODY_FIXTURE = new URL(
  './fixtures/teams-resolve-success-body.json',
  import.meta.url
)

const mockPoolQuery = vi.fn()
vi.mock('../src/db.js', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

function authedGet(
  app: ReturnType<typeof createApp>,
  path: string,
  token = READER_TOKEN,
  service = 'workflow-approval-reader'
) {
  return request(app)
    .get(path)
    .set('authorization', `Bearer ${token}`)
    .set('x-service-token', service)
}

function authedPost(
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  token = READER_TOKEN,
  service = 'workflow-approval-reader'
) {
  return request(app)
    .post(path)
    .set('authorization', `Bearer ${token}`)
    .set('x-service-token', service)
    .send(body)
}

const UUID = '00000000-0000-4000-8000-000000000001'

function canApproveUrl(channelAlias: string) {
  return `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=telegram&providerUserId=12345&channelAlias=${channelAlias}`
}

function slackCanApproveUrl(channelAlias: string) {
  return `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=slack&providerUserId=U123&providerWorkspaceId=T123&providerChannelId=D123&channelAlias=${channelAlias}`
}

const REF_A = 'channels/cc-a'
// 16 hex / 64-bit channelAlias (matches CHANNEL_ALIAS_LEN).
const ALIAS_A = createHash('sha256').update(REF_A).digest('hex').slice(0, 16)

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
  overrides: {
    workspaceId?: string | null
    name?: string
    slack?: Array<{ workspaceId: string; channelId: string; userIds: string[] }>
  } = {}
): Promise<string> {
  const name = overrides.name ?? 'slack-app'
  const workspaceId = overrides.workspaceId === undefined ? 'T123' : overrides.workspaceId
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        credentialsSecretRef: { name: 'slack-app-credentials' },
        hostRef: 'agent-a',
        slackSettings: {
          replyInThreads: true,
          replyOnlyWhenMentioned: true,
          ...(workspaceId ? { workspaceId } : {}),
        },
        ...(overrides.slack ? { slack: overrides.slack } : {}),
      },
    },
    'channels'
  )
  gateway.seedSecret('slack-app-credentials', 'channels', {
    data: {
      'slack-bot-token': b64('xoxb-test-token'),
      'slack-signing-secret': b64('signing-secret'),
    },
  })
  return encodeSlackTargetId('channels', name)
}

async function seedTeamsTarget(
  gateway: MockGateway,
  overrides: {
    tenantId?: string | null
    name?: string
    appId?: string | null
    appPassword?: string | null
    teams?: Array<{ channelId?: string; tenantId?: string; replyInThreads?: boolean }>
  } = {}
): Promise<string> {
  const name = overrides.name ?? 'teams-bot'
  const tenantId = overrides.tenantId === undefined ? 'tenant-1' : overrides.tenantId
  const appId = overrides.appId === undefined ? 'teams-app-1' : overrides.appId
  const appPassword =
    overrides.appPassword === undefined ? 'teams-app-secret' : overrides.appPassword
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        credentialsSecretRef: { name: 'teams-app-credentials' },
        hostRef: 'agent-a',
        ...(overrides.teams ? { teams: overrides.teams } : {}),
        teamsSettings: {
          ...(appId ? { appId } : {}),
          appName: 'evenfire',
          replyOnlyWhenMentioned: true,
          ...(tenantId ? { tenantId } : {}),
        },
      },
    },
    'channels'
  )
  gateway.seedSecret('teams-app-credentials', 'channels', {
    data: appPassword ? { 'teams-app-password': b64(appPassword) } : {},
  })
  return encodeTeamsTargetId('channels', name)
}

describe('GET /api/v1/internal/workflow-approval-reader/approvals/:id/can-approve', () => {
  let app: ReturnType<typeof createApp>

  beforeEach(() => {
    mockPoolQuery.mockReset()
    const gateway = new MockGateway('sandbox-recipes')
    app = createApp(gateway as never)
  })

  it('returns 401 without service auth', async () => {
    await request(app).get(canApproveUrl(ALIAS_A)).expect(401)
  })

  it('returns 401 when the service identity is wrong (rpc-proxy token)', async () => {
    await authedGet(app, canApproveUrl(ALIAS_A), 'dev-rpc-proxy-token', 'rpc-proxy').expect(401)
  })

  it('returns 400 for an invalid approval id', async () => {
    const res = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/not-a-uuid/can-approve?medium=telegram&providerUserId=1&channelAlias=${ALIAS_A}`
    )
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_approval_id')
  })

  it('returns 400 for an invalid channelAlias (wrong length)', async () => {
    const res = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=telegram&providerUserId=1&channelAlias=tooshort`
    )
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_channel_alias')
  })

  it('returns 400 unsupported_medium for an unknown medium', async () => {
    const res = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=discord&providerUserId=12345&channelAlias=${ALIAS_A}`
    )
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('unsupported_medium')
  })

  it('rejects a non-GUID providerDirectoryUserId with 400 before reading the approval, and accepts an absent field', async () => {
    const invalid = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=teams&providerUserId=U123&providerDirectoryUserId=not-a-guid&providerWorkspaceId=T123&providerChannelId=D123&channelAlias=${ALIAS_A}`
    )
    expect(invalid.status).toBe(400)
    expect(invalid.body).toEqual({ error: 'invalid_provider_directory_user_id' })
    expect(mockPoolQuery).not.toHaveBeenCalled()

    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const absent = await authedGet(app, slackCanApproveUrl(ALIAS_A))
    expect(absent.status).toBe(200)
    expect(absent.body).toEqual({ canApprove: false, reason: 'approval_not_found' })
  })

  it('returns 400 when Slack workspace or channel is missing', async () => {
    const missingWorkspace = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=slack&providerUserId=U123&providerChannelId=D123&channelAlias=${ALIAS_A}`
    )
    expect(missingWorkspace.status).toBe(400)
    expect(missingWorkspace.body.error).toBe('slack_workspace_id_required')

    const missingChannel = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=slack&providerUserId=U123&providerWorkspaceId=T123&channelAlias=${ALIAS_A}`
    )
    expect(missingChannel.status).toBe(400)
    expect(missingChannel.body.error).toBe('provider_channel_id_required')
  })

  it('returns 400 provider_user_id_required when providerUserId is empty', async () => {
    const res = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/approvals/${UUID}/can-approve?medium=telegram&providerUserId=&channelAlias=${ALIAS_A}`
    )
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('provider_user_id_required')
  })

  it('returns canApprove=false reason=approval_not_found when the request does not exist', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const res = await authedGet(app, canApproveUrl(ALIAS_A))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ canApprove: false, reason: 'approval_not_found' })
  })

  it('returns canApprove=false reason=approval_not_pending when already decided', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ status: 'approved', isExpired: false }] })
    const res = await authedGet(app, canApproveUrl(ALIAS_A))
    expect(res.body).toEqual({ canApprove: false, reason: 'approval_not_pending' })
  })

  it('returns canApprove=false reason=approval_expired', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ status: 'pending', isExpired: true }] })
    const res = await authedGet(app, canApproveUrl(ALIAS_A))
    expect(res.body).toEqual({ canApprove: false, reason: 'approval_expired' })
  })

  it('returns canApprove=false reason=account_not_verified when no wama row exists', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ status: 'pending', isExpired: false }] })
    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const res = await authedGet(app, canApproveUrl(ALIAS_A))
    expect(res.body).toEqual({ canApprove: false, reason: 'account_not_verified' })
  })

  it('returns canApprove=false reason=cross_bot_mismatch when alias does not match the account ref', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ status: 'pending', isExpired: false }] })
    // Account verified on cc-a, but the alias is from cc-b
    const aliasB = createHash('sha256').update('channels/cc-b').digest('hex').slice(0, 16)
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ communicationChannelRef: REF_A }] })
    const res = await authedGet(app, canApproveUrl(aliasB))
    expect(res.body).toEqual({ canApprove: false, reason: 'cross_bot_mismatch' })
  })

  it('returns canApprove=true when the approval is pending, the account is verified, and the alias matches', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ status: 'pending', isExpired: false }] })
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ communicationChannelRef: REF_A }] })
    const res = await authedGet(app, canApproveUrl(ALIAS_A))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ canApprove: true })
  })

  it('returns canApprove=true for Slack only when workspace, channel, and alias match', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ status: 'pending', isExpired: false }] })
    // Binding read: a request whose binding has no ref keeps the row check.
    mockPoolQuery.mockResolvedValueOnce({ rows: [] })
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ communicationChannelRef: REF_A }] })
    const res = await authedGet(app, slackCanApproveUrl(ALIAS_A))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ canApprove: true })
    const [, bindingParams] = mockPoolQuery.mock.calls[1]!
    expect(bindingParams).toEqual([UUID, 'slack'])
    const [, params] = mockPoolQuery.mock.calls[2]!
    expect(params).toEqual(['slack', 'U123', 'T123', 'D123'])
  })
})

describe('GET /api/v1/internal/workflow-approval-reader/channel-ref', () => {
  let app: ReturnType<typeof createApp>
  let gateway: MockGateway

  beforeEach(async () => {
    mockPoolQuery.mockReset()
    gateway = new MockGateway('channels')
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name: 'channel-a' },
        spec: {
          slack: [{ workspaceId: 'T123', channelId: 'D123', userIds: ['U123'] }],
          telegram: [{ channelId: '456', chatType: 'private', userIds: ['123'] }],
        },
      },
      'channels'
    )
    app = createApp(gateway as never)
  })

  it('does not resolve a Slack conversation, not even one in a stored Slack list', async () => {
    const res = await authedGet(
      app,
      '/api/v1/internal/workflow-approval-reader/channel-ref?medium=slack&providerWorkspaceId=T123&providerChannelId=D123'
    )
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'unsupported_medium' })
  })

  it('resolves Telegram provider channel to the CommunicationChannel ref', async () => {
    const res = await authedGet(
      app,
      '/api/v1/internal/workflow-approval-reader/channel-ref?medium=telegram&providerChannelId=456'
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ communicationChannelRef: 'channels/channel-a' })
  })

  it('fails closed when Telegram channel resolution is ambiguous', async () => {
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name: 'channel-b' },
        spec: {
          telegram: [{ channelId: '456', chatType: 'private', userIds: ['456'] }],
        },
      },
      'channels'
    )

    const res = await authedGet(
      app,
      '/api/v1/internal/workflow-approval-reader/channel-ref?medium=telegram&providerChannelId=456'
    )
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'communication_channel_ambiguous' })
  })
})

describe('Slack target proxy routes', () => {
  let app: ReturnType<typeof createApp>
  let gateway: MockGateway
  let targetId: string
  // verify-signature with `botIdentity: 'required'` reads the target bot's
  // identity from Slack auth.test. Tests that stub `fetch` never reach this fake.
  let slackApi: FakeSlackAuthTest
  let previousSlackApiRoot: string

  beforeAll(async () => {
    slackApi = await startFakeSlackAuthTest()
    previousSlackApiRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = slackApi.baseUrl
  })

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousSlackApiRoot
    await slackApi.close()
  })

  beforeEach(async () => {
    mockPoolQuery.mockReset()
    slackApi.reset()
    slackApi.identity('xoxb-test-token', 'T123', 'U0BOTFIXTURE')
    gateway = new MockGateway('channels')
    targetId = await seedSlackTarget(gateway)
    app = createApp(gateway as never)
  })

  it('returns Slack response settings after verifying the target signature', async () => {
    const rawBody = Buffer.from(JSON.stringify({ type: 'event_callback', team_id: 'T123' }))
    const timestamp = `${Math.floor(Date.now() / 1000)}`
    const res = await authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        targetId
      )}/verify-signature`,
      {
        rawBodyBase64: rawBody.toString('base64'),
        signature: slackSignature('signing-secret', timestamp, rawBody),
        timestamp,
        botIdentity: 'required',
      }
    )

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      communicationChannelRef: 'channels/slack-app',
      hostRef: 'agent-a',
      providerWorkspaceId: 'T123',
      replyInThreads: true,
      replyOnlyWhenMentioned: true,
      botUserId: 'U0BOTFIXTURE',
    })
    expect(slackApi.requests).toEqual([{ path: '/api/auth.test', token: 'xoxb-test-token' }])
  })

  /** Sends an event of `teamId`, signed with the signing secret of every target of this file. */
  function verifyEventOf(target: string, teamId: string) {
    const rawBody = Buffer.from(JSON.stringify({ type: 'event_callback', team_id: teamId }))
    const timestamp = `${Math.floor(Date.now() / 1000)}`
    return authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        target
      )}/verify-signature`,
      {
        rawBodyBase64: rawBody.toString('base64'),
        signature: slackSignature('signing-secret', timestamp, rawBody),
        timestamp,
      }
    )
  }

  it.each([
    { stored: 'only settings', slack: undefined },
    {
      stored: 'settings and an old Slack list of another workspace',
      slack: [{ workspaceId: 'T-OLD', channelId: 'D123', userIds: ['U123'] }],
    },
  ])(
    'refuses a signed event of another workspace than the one in the settings: $stored',
    async ({ slack }) => {
      const target = await seedSlackTarget(gateway, { name: 'slack-app-bound', slack })

      const refused = await verifyEventOf(target, 'T-OLD')
      expect(refused.status).toBe(403)
      expect(refused.body).toEqual({ error: 'slack_workspace_mismatch' })

      // Witness: the same channel answers its own workspace.
      const own = await verifyEventOf(target, 'T123')
      expect(own.status).toBe(200)
      expect(own.body).toMatchObject({
        communicationChannelRef: 'channels/slack-app-bound',
        providerWorkspaceId: 'T123',
      })
    }
  )

  it('takes no workspace from an old Slack list: a signed event of any workspace passes, a wrong signature does not', async () => {
    const target = await seedSlackTarget(gateway, {
      name: 'slack-app-list-only',
      workspaceId: null,
      slack: [{ workspaceId: 'T-OLD', channelId: 'D123', userIds: ['U123'] }],
    })

    const other = await verifyEventOf(target, 'T-EVENT')
    expect(other.status).toBe(200)
    expect(other.body).toMatchObject({
      communicationChannelRef: 'channels/slack-app-list-only',
      providerWorkspaceId: 'T-EVENT',
    })

    const rawBody = Buffer.from(JSON.stringify({ type: 'event_callback', team_id: 'T-EVENT' }))
    const timestamp = `${Math.floor(Date.now() / 1000)}`
    const unsigned = await authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        target
      )}/verify-signature`,
      {
        rawBodyBase64: rawBody.toString('base64'),
        signature: slackSignature('another-secret', timestamp, rawBody),
        timestamp,
      }
    )
    expect(unsigned.status).toBe(401)
    expect(unsigned.body).toEqual({ error: 'invalid_provider_signature' })
  })

  it('infers the Slack workspace from a signed event when the target has none configured', async () => {
    const inferredTargetId = await seedSlackTarget(gateway, {
      name: 'slack-app-unbound',
      workspaceId: null,
    })
    const rawBody = Buffer.from(
      JSON.stringify({ type: 'event_callback', event: { team: 'T-INFERRED' } })
    )
    const timestamp = `${Math.floor(Date.now() / 1000)}`
    const res = await authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        inferredTargetId
      )}/verify-signature`,
      {
        rawBodyBase64: rawBody.toString('base64'),
        signature: slackSignature('signing-secret', timestamp, rawBody),
        timestamp,
        botIdentity: 'required',
      }
    )

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      communicationChannelRef: 'channels/slack-app-unbound',
      providerWorkspaceId: 'T-INFERRED',
      botUserId: 'U0BOTFIXTURE',
    })
    expect(slackApi.requests).toEqual([{ path: '/api/auth.test', token: 'xoxb-test-token' }])
  })

  it('updates Slack messages through the stored bot token', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, ts: '1710000000.000002' }),
    } as Response)
    vi.stubGlobal('fetch', fetchMock)

    const res = await authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        targetId
      )}/update-message`,
      {
        channelId: 'C123',
        messageTs: '1710000000.000002',
        text: 'agent reply',
        blocks: [],
      }
    )

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, ts: '1710000000.000002' })
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/chat.update'),
      expect.objectContaining({ method: 'POST' })
    )
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Headers
    expect(headers.get('Authorization')).toBe('Bearer xoxb-test-token')
    // X15: the replaced message keeps the notice marker block.
    expect(JSON.parse(String(init.body))).toEqual({
      blocks: [
        {
          type: 'section',
          block_id: 'evenfire_notice:approval_decision',
          text: { type: 'mrkdwn', text: 'agent reply' },
        },
      ],
      channel: 'C123',
      text: 'agent reply',
      ts: '1710000000.000002',
    })
  })

  const slackProxyRoutes = [
    {
      route: 'send-message',
      slackMethod: '/chat.postMessage',
      error: 'slack_send_failed',
      body: { channelId: 'C123', text: 'agent reply' },
    },
    {
      route: 'update-message',
      slackMethod: '/chat.update',
      error: 'slack_update_failed',
      body: { channelId: 'C123', messageTs: '1710000000.000002', text: 'agent reply' },
    },
  ]
  const nonObjectBodies = [
    { kind: 'HTML', contentType: 'text/html', text: '<html><body>Bad gateway</body></html>' },
    { kind: 'empty', contentType: 'application/json', text: '' },
    { kind: 'null', contentType: 'application/json', text: 'null' },
  ]

  function postSlackProxy(route: string, body: unknown) {
    return authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        targetId
      )}/${route}`,
      body
    )
  }

  it.each(
    slackProxyRoutes.flatMap(proxy => nonObjectBodies.map(answer => ({ ...proxy, ...answer })))
  )(
    'a 2xx $kind body that is not a JSON object answers 502 $error with http_200 ($route)',
    async ({ route, slackMethod, error, body, contentType, text }) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(text, { status: 200, headers: { 'content-type': contentType } })
        )
      vi.stubGlobal('fetch', fetchMock)

      const res = await postSlackProxy(route, body)

      expect(res.status).toBe(502)
      expect(res.body).toEqual({ error, providerError: 'http_200' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toContain(slackMethod)
    }
  )

  it.each(slackProxyRoutes)(
    'a non-2xx HTML answer and a Slack ok:false answer still answer 502 ($route)',
    async ({ route, slackMethod, error, body }) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('<html><body>Service Unavailable</body></html>', {
            status: 503,
            headers: { 'content-type': 'text/html' },
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      vi.stubGlobal('fetch', fetchMock)

      const unavailable = await postSlackProxy(route, body)
      expect(unavailable.status).toBe(502)
      expect(unavailable.body).toEqual({ error, providerError: 'http_503' })

      const refused = await postSlackProxy(route, body)
      expect(refused.status).toBe(502)
      expect(refused.body).toEqual({ error, providerError: 'channel_not_found' })

      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[1]?.[0]).toContain(slackMethod)
    }
  )

  it.each(slackProxyRoutes)(
    'a 2xx answer whose body stream fails answers 500 through the error handler ($route)',
    async ({ route, slackMethod, body }) => {
      // A 2xx whose body cannot be read is not a provider verdict: the read
      // error is not a SyntaxError, so slackWebApiAnswer rethrows it and the
      // route hands it to the error handler instead of answering 502.
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('socket reset'))
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      vi.stubGlobal('fetch', fetchMock)

      const res = await postSlackProxy(route, body)

      expect(res.status).toBe(500)
      expect(res.body.error).toBe('Internal Server Error')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toContain(slackMethod)
    }
  )

  it('sends a Slack message through chat.postMessage and answers its ts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, ts: '1710000000.000003' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await postSlackProxy('send-message', { channelId: 'C123', text: 'agent reply' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, ts: '1710000000.000003' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/chat.postMessage')
  })

  it('send-message and update-message answer 502 invalid_token_format for a header-refused token and log no token', async () => {
    const tokenMarker = 'fixture-reader-route-marker'
    const refusedToken = `${['xoxb', 'fixture', tokenMarker].join('-')}\n${'more'}`
    const goodToken = ['xoxb', 'fixture', 'good-token'].join('-')
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, ts: '1710000000.000003' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetchMock)
    const routes = [
      {
        route: 'send-message',
        error: 'slack_send_failed',
        slackMethod: '/chat.postMessage',
        body: { channelId: 'C123', text: 'agent reply' },
      },
      {
        route: 'update-message',
        error: 'slack_update_failed',
        slackMethod: '/chat.update',
        body: { channelId: 'C123', messageTs: '1710000000.000002', text: 'agent reply' },
      },
    ] as const

    for (const row of routes) {
      for (const fn of Object.values(routeLog)) fn.mockClear()
      fetchMock.mockClear()
      gateway.seedSecret('slack-app-credentials', 'channels', {
        data: {
          'slack-bot-token': b64(refusedToken),
          'slack-signing-secret': b64('signing-secret'),
        },
      })

      const refused = await postSlackProxy(row.route, row.body)

      expect(refused.status, row.route).toBe(502)
      expect(refused.body, row.route).toEqual({
        error: row.error,
        providerError: 'invalid_token_format',
      })
      expect(fetchMock, row.route).not.toHaveBeenCalled()
      // Witness: the warning line is captured with the route name.
      expect(routeLog.warn, row.route).toHaveBeenCalledOnce()
      expect(routeLog.warn.mock.calls[0]![0]).toEqual({
        event: 'slack_bot_token_invalid_format',
        route: row.route,
      })
      // Negative: no captured log line holds any part of the token.
      const logged = JSON.stringify([
        routeLog.warn.mock.calls,
        routeLog.error.mock.calls,
        routeLog.info.mock.calls,
        routeLog.debug.mock.calls,
      ])
      expect(logged, row.route).not.toContain(refusedToken)
      expect(logged, row.route).not.toContain(tokenMarker)

      // Witness: a well-formed stored token calls fetch once for the same route.
      for (const fn of Object.values(routeLog)) fn.mockClear()
      fetchMock.mockClear()
      gateway.seedSecret('slack-app-credentials', 'channels', {
        data: {
          'slack-bot-token': b64(goodToken),
          'slack-signing-secret': b64('signing-secret'),
        },
      })
      const accepted = await postSlackProxy(row.route, row.body)
      expect(accepted.status, row.route).toBe(200)
      expect(fetchMock, row.route).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0]![0]), row.route).toContain(row.slackMethod)
    }
  })
})

describe('Teams target proxy routes', () => {
  let app: ReturnType<typeof createApp>
  let gateway: MockGateway
  let targetId: string

  beforeEach(async () => {
    mockPoolQuery.mockReset()
    gateway = new MockGateway('channels')
    targetId = await seedTeamsTarget(gateway)
    app = createApp(gateway as never)
  })

  it('updates Teams messages through the stored app credentials', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'teams-access-token' }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 'activity-1' }),
      } as Response)
    vi.stubGlobal('fetch', fetchMock)

    const res = await authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
        targetId
      )}/update-message`,
      {
        conversationId: '19:channel-1@thread.tacv2',
        messageId: 'activity-1',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        text: 'Approved. Workflow approval recorded.',
      }
    )

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 'activity-1' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[0]).toContain(
      'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token'
    )
    const tokenInit = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(String(tokenInit.body)).toContain('client_id=teams-app-1')
    expect(String(tokenInit.body)).toContain('client_secret=teams-app-secret')

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://smba.trafficmanager.net/amer/v3/conversations/19%3Achannel-1%40thread.tacv2/activities/activity-1'
    )
    const updateInit = fetchMock.mock.calls[1]?.[1] as RequestInit
    const headers = updateInit.headers as Headers
    expect(headers.get('Authorization')).toBe('Bearer teams-access-token')
    expect(JSON.parse(String(updateInit.body))).toEqual({
      type: 'message',
      text: 'Approved. Workflow approval recorded.',
      attachments: [],
    })
  })

  it('rejects Teams message updates with unsupported service URLs', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const res = await authedPost(
      app,
      `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
        targetId
      )}/update-message`,
      {
        conversationId: '19:channel-1@thread.tacv2',
        messageId: 'activity-1',
        serviceUrl: 'http://attacker.example.com',
        text: 'Approved. Workflow approval recorded.',
      }
    )

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'invalid_teams_service_url' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

function teamsTokenAnswer(): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ access_token: 'teams-access-token' }),
  } as Response
}

function teamsProviderAnswer(status: number, body: Record<string, unknown>): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response
}

async function teamsTargetApp(
  overrides: Parameters<typeof seedTeamsTarget>[1] = {}
): Promise<{ app: ReturnType<typeof createApp>; targetId: string }> {
  mockPoolQuery.mockReset()
  const gateway = new MockGateway('channels')
  const targetId = await seedTeamsTarget(gateway, overrides)
  return { app: createApp(gateway as never), targetId }
}

describe('Teams target resolve route', () => {
  it('answers 200 with the body the reader consumes', async () => {
    const { app, targetId } = await teamsTargetApp()

    const res = await authedGet(
      app,
      `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(targetId)}/resolve`
    )

    expect(res.status).toBe(200)
    expect(res.body).toEqual(JSON.parse(readFileSync(TEAMS_RESOLVE_BODY_FIXTURE, 'utf8')))
  })
})

describe('Teams update-message route refusals', () => {
  const updateBody = {
    conversationId: '19:channel-1@thread.tacv2',
    messageId: 'activity-1',
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    text: 'Approved. Workflow approval recorded.',
  }

  function updatePath(targetId: string): string {
    return `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
      targetId
    )}/update-message`
  }

  it('answers 401 without service auth and with another service token', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    const anonymous = await request(app).post(updatePath(targetId)).send(updateBody)
    const otherService = await authedPost(
      app,
      updatePath(targetId),
      updateBody,
      'dev-rpc-proxy-token',
      'rpc-proxy'
    )

    expect(anonymous.status).toBe(401)
    expect(otherService.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a target id that does not decode and 409 for a target without an app id', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app } = await teamsTargetApp({ appId: null })

    const badTarget = await authedPost(app, updatePath('teams:not-base64-json'), updateBody)
    const notReady = await authedPost(
      app,
      updatePath(encodeTeamsTargetId('channels', 'teams-bot')),
      updateBody
    )

    expect(badTarget.status).toBe(400)
    expect(badTarget.body).toEqual({ error: 'invalid_target_id' })
    expect(notReady.status).toBe(409)
    expect(notReady.body).toEqual({ error: 'teams_target_not_ready' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 400 when a required field is missing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    for (const field of ['conversationId', 'messageId', 'serviceUrl', 'text'] as const) {
      const body: Record<string, string> = { ...updateBody }
      delete body[field]
      const res = await authedPost(app, updatePath(targetId), body)
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_teams_message_update' })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 409 when the app password is missing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp({ appPassword: null })

    const res = await authedPost(app, updatePath(targetId), updateBody)

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'teams_app_password_missing' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 502 when the token exchange is refused', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(teamsProviderAnswer(400, { error: 'invalid_client' }))
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    const res = await authedPost(app, updatePath(targetId), updateBody)

    expect(res.status).toBe(502)
    expect(res.body).toEqual({
      error: 'teams_token_exchange_failed',
      providerError: 'invalid_client',
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    [{}, 'http_403'],
    [{ error: { code: 'BotNotInConversationRoster', message: 'x' } }, 'BotNotInConversationRoster'],
    [{ error: { message: 'x' } }, 'http_403'],
  ])('answers 502 when Bot Framework refuses the update with %j', async (answer, providerError) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(teamsTokenAnswer())
      .mockResolvedValueOnce(teamsProviderAnswer(403, answer))
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    const res = await authedPost(app, updatePath(targetId), updateBody)

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'teams_update_failed', providerError })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('Teams send-message route', () => {
  const CONVERSATION_ID = '19:channel-1@thread.tacv2'
  const THREAD_CONVERSATION_ID = '19:channel-1@thread.tacv2;messageid=1700000000000'
  const ENCODED_CONVERSATION_ID = '19%3Achannel-1%40thread.tacv2'
  const ENCODED_THREAD_CONVERSATION_ID = '19%3Achannel-1%40thread.tacv2%3Bmessageid%3D1700000000000'
  const REPLY_TO_ID = '1700000000000'
  const TEXT = 'The assistant is busy. Try again in 9 seconds.'
  const sendBody = {
    conversationId: CONVERSATION_ID,
    threadConversationId: THREAD_CONVERSATION_ID,
    replyToId: REPLY_TO_ID,
    serviceUrl: 'https://smba.trafficmanager.net/amer/',
    text: TEXT,
  }
  const threadedUrl = `https://smba.trafficmanager.net/amer/v3/conversations/${ENCODED_THREAD_CONVERSATION_ID}/activities/${REPLY_TO_ID}`
  const topLevelUrl = `https://smba.trafficmanager.net/amer/v3/conversations/${ENCODED_CONVERSATION_ID}/activities`

  function sendPath(targetId: string): string {
    return `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
      targetId
    )}/send-message`
  }

  function stubSuccessfulSend(): ReturnType<typeof vi.fn> {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(teamsTokenAnswer())
      .mockResolvedValueOnce(teamsProviderAnswer(201, { id: 'activity-2' }))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  function sentActivity(fetchMock: ReturnType<typeof vi.fn>): {
    url: string
    method: string
    authorization: string | null
    body: unknown
  } {
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit
    return {
      url: String(fetchMock.mock.calls[1]?.[0]),
      method: String(init.method),
      authorization: (init.headers as Headers).get('Authorization'),
      body: JSON.parse(String(init.body)),
    }
  }

  it('replies in the card thread when the group does not set reply-in-threads', async () => {
    const fetchMock = stubSuccessfulSend()
    const { app, targetId } = await teamsTargetApp()

    const res = await authedPost(app, sendPath(targetId), sendBody)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 'activity-2' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[0]).toContain(
      'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token'
    )
    expect(sentActivity(fetchMock)).toEqual({
      url: threadedUrl,
      method: 'POST',
      authorization: 'Bearer teams-access-token',
      body: { type: 'message', text: TEXT, replyToId: REPLY_TO_ID },
    })
  })

  it.each([
    {
      name: 'the group sets reply-in-threads',
      teams: [{ channelId: CONVERSATION_ID, tenantId: 'tenant-1', replyInThreads: true }],
    },
    {
      name: 'no group matches the conversation',
      teams: [{ channelId: '19:other@thread.tacv2', tenantId: 'tenant-1', replyInThreads: false }],
    },
    {
      name: 'the only matching channel belongs to another tenant',
      teams: [{ channelId: CONVERSATION_ID, tenantId: 'tenant-2', replyInThreads: false }],
    },
  ])('replies in the card thread when $name', async ({ teams }) => {
    const fetchMock = stubSuccessfulSend()
    const { app, targetId } = await teamsTargetApp({ teams })

    const res = await authedPost(app, sendPath(targetId), sendBody)

    expect(res.status).toBe(200)
    expect(sentActivity(fetchMock)).toMatchObject({
      url: threadedUrl,
      body: { type: 'message', text: TEXT, replyToId: REPLY_TO_ID },
    })
  })

  it('posts at the top level of the conversation when the group turns reply-in-threads off', async () => {
    const fetchMock = stubSuccessfulSend()
    const { app, targetId } = await teamsTargetApp({
      teams: [{ channelId: CONVERSATION_ID, tenantId: 'tenant-1', replyInThreads: false }],
    })

    const res = await authedPost(app, sendPath(targetId), sendBody)

    expect(res.status).toBe(200)
    expect(sentActivity(fetchMock)).toEqual({
      url: topLevelUrl,
      method: 'POST',
      authorization: 'Bearer teams-access-token',
      body: { type: 'message', text: TEXT },
    })
  })

  describe.each([
    { threads: 'on', replyInThreads: true },
    { threads: 'off', replyInThreads: false },
  ])('with reply-in-threads $threads', ({ replyInThreads }) => {
    const settingUrl = replyInThreads ? threadedUrl : topLevelUrl

    it.each([
      {
        name: 'a pressed card inside a thread',
        source: { sourceMessageId: '1700000005555' },
        url: threadedUrl,
      },
      {
        name: 'a pressed card that is the root of the thread',
        source: { sourceMessageId: REPLY_TO_ID },
        url: settingUrl,
      },
      {
        name: 'a root id that arrives percent-encoded',
        source: {
          sourceMessageId: '17000:1',
          threadConversationId: `${CONVERSATION_ID};messageid=17000%3A1`,
        },
        url: replyInThreads
          ? `https://smba.trafficmanager.net/amer/v3/conversations/${ENCODED_CONVERSATION_ID}%3Bmessageid%3D17000%253A1/activities/${REPLY_TO_ID}`
          : topLevelUrl,
      },
      {
        name: 'a conversation without a thread root',
        source: { sourceMessageId: '1700000005555', threadConversationId: CONVERSATION_ID },
        url: replyInThreads
          ? `https://smba.trafficmanager.net/amer/v3/conversations/${ENCODED_CONVERSATION_ID}/activities/${REPLY_TO_ID}`
          : topLevelUrl,
      },
      { name: 'a request without the source id', source: {}, url: settingUrl },
      { name: 'an empty source id', source: { sourceMessageId: '' }, url: settingUrl },
      { name: 'a blank source id', source: { sourceMessageId: '  ' }, url: settingUrl },
      {
        name: 'a number as the source id',
        source: { sourceMessageId: 1700000005555 },
        url: settingUrl,
      },
      {
        name: 'an object as the source id',
        source: { sourceMessageId: { id: '1' } },
        url: settingUrl,
      },
      { name: 'null as the source id', source: { sourceMessageId: null }, url: settingUrl },
    ])('places the notice for $name', async ({ source, url }) => {
      const fetchMock = stubSuccessfulSend()
      const { app, targetId } = await teamsTargetApp({
        teams: [{ channelId: CONVERSATION_ID, tenantId: 'tenant-1', replyInThreads }],
      })

      const res = await authedPost(app, sendPath(targetId), { ...sendBody, ...source })

      expect(res.status).toBe(200)
      expect(sentActivity(fetchMock)).toEqual({
        url,
        method: 'POST',
        authorization: 'Bearer teams-access-token',
        body:
          url === topLevelUrl
            ? { type: 'message', text: TEXT }
            : { type: 'message', text: TEXT, replyToId: REPLY_TO_ID },
      })
    })

    // A decision typed inside a thread carries the thread root as its reply id and its
    // own id as the source id.
    it.each([
      {
        name: 'inside a thread',
        typedId: '1700000007777',
        replyToId: REPLY_TO_ID,
        threaded: true,
      },
      {
        name: 'at the top level',
        typedId: REPLY_TO_ID,
        replyToId: REPLY_TO_ID,
        threaded: replyInThreads,
      },
    ])('places the notice for a decision typed $name', async ({ typedId, replyToId, threaded }) => {
      const fetchMock = stubSuccessfulSend()
      const { app, targetId } = await teamsTargetApp({
        teams: [{ channelId: CONVERSATION_ID, tenantId: 'tenant-1', replyInThreads }],
      })

      const res = await authedPost(app, sendPath(targetId), {
        ...sendBody,
        replyToId,
        sourceMessageId: typedId,
      })

      expect(res.status).toBe(200)
      expect(sentActivity(fetchMock)).toMatchObject({
        url: threaded
          ? `https://smba.trafficmanager.net/amer/v3/conversations/${ENCODED_THREAD_CONVERSATION_ID}/activities/${replyToId}`
          : topLevelUrl,
        body: threaded
          ? { type: 'message', text: TEXT, replyToId }
          : { type: 'message', text: TEXT },
      })
    })
  })

  it('posts at the top level when no card id is given', async () => {
    const fetchMock = stubSuccessfulSend()
    const { app, targetId } = await teamsTargetApp()
    const { replyToId: _replyToId, ...withoutReplyTo } = sendBody

    const res = await authedPost(app, sendPath(targetId), withoutReplyTo)

    expect(res.status).toBe(200)
    expect(sentActivity(fetchMock)).toMatchObject({
      url: topLevelUrl,
      body: { type: 'message', text: TEXT },
    })
  })

  it('builds the activity from the text and card id only', async () => {
    const fetchMock = stubSuccessfulSend()
    const { app, targetId } = await teamsTargetApp({
      teams: [{ channelId: CONVERSATION_ID, tenantId: 'tenant-1', replyInThreads: true }],
    })

    const res = await authedPost(app, sendPath(targetId), {
      ...sendBody,
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {} }],
      entities: [{ type: 'mention', text: '<at>Someone</at>' }],
      summary: 'injected',
      threaded: false,
    })

    expect(res.status).toBe(200)
    expect(sentActivity(fetchMock)).toEqual({
      url: threadedUrl,
      method: 'POST',
      authorization: 'Bearer teams-access-token',
      body: { type: 'message', text: TEXT, replyToId: REPLY_TO_ID },
    })
  })

  it('answers 401 without service auth and with another service token', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    const anonymous = await request(app).post(sendPath(targetId)).send(sendBody)
    const otherService = await authedPost(
      app,
      sendPath(targetId),
      sendBody,
      'dev-rpc-proxy-token',
      'rpc-proxy'
    )

    expect(anonymous.status).toBe(401)
    expect(otherService.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a target id that does not decode and 409 for a target without an app id', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app } = await teamsTargetApp({ appId: null })

    const badTarget = await authedPost(app, sendPath('teams:not-base64-json'), sendBody)
    const notReady = await authedPost(
      app,
      sendPath(encodeTeamsTargetId('channels', 'teams-bot')),
      sendBody
    )

    expect(badTarget.status).toBe(400)
    expect(badTarget.body).toEqual({ error: 'invalid_target_id' })
    expect(notReady.status).toBe(409)
    expect(notReady.body).toEqual({ error: 'teams_target_not_ready' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['http://attacker.example.com', 'https://smba.trafficmanager.net.evil.example'])(
    'answers 400 for the service URL %s before reading the credentials',
    async serviceUrl => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      const { app, targetId } = await teamsTargetApp()

      const res = await authedPost(app, sendPath(targetId), { ...sendBody, serviceUrl })

      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_teams_service_url' })
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('answers 400 when a required field is missing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    for (const field of ['conversationId', 'serviceUrl', 'text'] as const) {
      const body: Record<string, string> = { ...sendBody }
      delete body[field]
      const res = await authedPost(app, sendPath(targetId), body)
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_teams_message' })
    }
    const blank = await authedPost(app, sendPath(targetId), { ...sendBody, text: '   ' })
    expect(blank.status).toBe(400)
    expect(blank.body).toEqual({ error: 'invalid_teams_message' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 409 when the app password is missing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp({ appPassword: null })

    const res = await authedPost(app, sendPath(targetId), sendBody)

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'teams_app_password_missing' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 502 when the token exchange is refused', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(teamsProviderAnswer(400, { error: 'invalid_client' }))
    vi.stubGlobal('fetch', fetchMock)
    const { app, targetId } = await teamsTargetApp()

    const res = await authedPost(app, sendPath(targetId), sendBody)

    expect(res.status).toBe(502)
    expect(res.body).toEqual({
      error: 'teams_token_exchange_failed',
      providerError: 'invalid_client',
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([['BotNotInConversationRoster'], [{ code: 'BotNotInConversationRoster', message: 'x' }]])(
    'answers 502 when Bot Framework refuses the message with %j',
    async error => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(teamsTokenAnswer())
        .mockResolvedValueOnce(teamsProviderAnswer(403, { error }))
      vi.stubGlobal('fetch', fetchMock)
      const { app, targetId } = await teamsTargetApp()

      const res = await authedPost(app, sendPath(targetId), sendBody)

      expect(res.status).toBe(502)
      expect(res.body).toEqual({
        error: 'teams_send_failed',
        providerError: 'BotNotInConversationRoster',
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    }
  )
})

describe('Teams service URL check on the update and send routes', () => {
  const FIXTURE_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
  // Each route's request path after the base, for the bodies below. The send
  // route replies in the card thread: the seeded target has no Teams group.
  const ROUTES = [
    {
      route: 'update-message',
      body: {
        conversationId: '19:channel-1@thread.tacv2',
        messageId: 'activity-1',
        text: 'Approved. Workflow approval recorded.',
      },
      suffix: '/v3/conversations/19%3Achannel-1%40thread.tacv2/activities/activity-1',
      providerAnswer: () => teamsProviderAnswer(200, { id: 'activity-1' }),
    },
    {
      route: 'send-message',
      body: {
        conversationId: '19:channel-1@thread.tacv2',
        threadConversationId: '19:channel-1@thread.tacv2;messageid=1700000000000',
        replyToId: '1700000000000',
        text: 'The assistant is busy. Try again in 9 seconds.',
      },
      suffix:
        '/v3/conversations/19%3Achannel-1%40thread.tacv2%3Bmessageid%3D1700000000000/activities/1700000000000',
      providerAnswer: () => teamsProviderAnswer(201, { id: 'activity-2' }),
    },
  ] as const

  type Route = (typeof ROUTES)[number]

  function routePath(route: Route, targetId: string): string {
    return `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
      targetId
    )}/${route.route}`
  }

  function stubTokenThenProvider(route: Route): ReturnType<typeof vi.fn> {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(teamsTokenAnswer())
      .mockResolvedValueOnce(route.providerAnswer())
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  function forEachRoute<Row extends { label: string }>(
    rows: readonly Row[]
  ): Array<Row & { route: Route; name: string }> {
    return ROUTES.flatMap(route =>
      rows.map(row => ({ ...row, route, name: `${route.route}: ${row.label}` }))
    )
  }

  const ACCEPTED = [
    {
      label: 'fixture URL with a trailing slash',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      base: 'https://smba.trafficmanager.net/amer',
    },
    {
      label: 'fixture URL without a trailing slash',
      serviceUrl: 'https://smba.trafficmanager.net/amer',
      base: 'https://smba.trafficmanager.net/amer',
    },
    {
      label: 'host only',
      serviceUrl: 'https://smba.trafficmanager.net',
      base: 'https://smba.trafficmanager.net',
    },
    {
      label: 'documented /teams/ path',
      serviceUrl: 'https://smba.trafficmanager.net/teams/',
      base: 'https://smba.trafficmanager.net/teams',
    },
    {
      label: 'tenant GUID segment',
      serviceUrl: 'https://smba.trafficmanager.net/amer/3f2504e0-4f89-11d3-9a0c-0305e82c3301/',
      base: 'https://smba.trafficmanager.net/amer/3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    },
    {
      label: 'upper-case host',
      serviceUrl: 'https://SMBA.TrafficManager.NET/amer/',
      base: 'https://smba.trafficmanager.net/amer',
    },
    {
      label: 'explicit port 443',
      serviceUrl: 'https://smba.trafficmanager.net:443/amer/',
      base: 'https://smba.trafficmanager.net/amer',
    },
    {
      label: 'doubled slashes',
      serviceUrl: 'https://smba.trafficmanager.net//amer//',
      base: 'https://smba.trafficmanager.net/amer',
    },
    {
      label: 'backslashes',
      serviceUrl: 'https://smba.trafficmanager.net\\amer\\',
      base: 'https://smba.trafficmanager.net/amer',
    },
    {
      label: 'plain-segment prefix: the route suffix still ends the path',
      serviceUrl: 'https://smba.trafficmanager.net/amer/v3/conversations/OTHER/members',
      base: 'https://smba.trafficmanager.net/amer/v3/conversations/OTHER/members',
    },
  ] as const

  it.each(forEachRoute(ACCEPTED))(
    '$name: sends to the base rebuilt from the constant host',
    async ({ route, serviceUrl, base }) => {
      const fetchMock = stubTokenThenProvider(route)
      const { app, targetId } = await teamsTargetApp()

      const res = await authedPost(app, routePath(route, targetId), { ...route.body, serviceUrl })

      expect(res.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[0]?.[0]).toContain(
        'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token'
      )
      expect(fetchMock.mock.calls[1]?.[0]).toBe(`${base}${route.suffix}`)
    }
  )

  const REFUSED = [
    { label: 'subdomain of the Teams host', serviceUrl: 'https://x.smba.trafficmanager.net/amer/' },
    { label: 'botframework.com', serviceUrl: 'https://botframework.com/' },
    { label: 'subdomain of botframework.com', serviceUrl: 'https://api.botframework.com' },
    { label: 'port 8443', serviceUrl: 'https://smba.trafficmanager.net:8443/amer/' },
    { label: 'credentials', serviceUrl: 'https://user:pass@smba.trafficmanager.net/amer/' },
    { label: 'query', serviceUrl: 'https://smba.trafficmanager.net/amer/?x=1' },
    { label: 'fragment', serviceUrl: 'https://smba.trafficmanager.net/amer/#x' },
    { label: 'bare ?', serviceUrl: 'https://smba.trafficmanager.net/amer/?' },
    { label: 'bare #', serviceUrl: 'https://smba.trafficmanager.net/amer/#' },
    {
      label: 'retarget prefix ending in a bare ?',
      serviceUrl: 'https://smba.trafficmanager.net/amer/v3/conversations/OTHER/members?',
    },
    {
      label: 'dot segments ending in a bare ?',
      serviceUrl: 'https://smba.trafficmanager.net/amer/../../v3/attachments/X?',
    },
    { label: 'percent-encoded space', serviceUrl: 'https://smba.trafficmanager.net/amer/a%20b/' },
    { label: 'percent-encoded slash', serviceUrl: 'https://smba.trafficmanager.net/amer%2Fx/' },
    { label: 'reserved characters', serviceUrl: 'https://smba.trafficmanager.net/a;b@c/' },
    {
      label: 'query padded with 80,000 slashes',
      serviceUrl: `https://smba.trafficmanager.net/amer/?${'/'.repeat(80_000)}x`,
    },
    // Refused before this check was rebuilt, and still refused.
    { label: 'trailing-dot host', serviceUrl: 'https://smba.trafficmanager.net./amer/' },
    {
      label: 'sovereign-cloud host',
      serviceUrl: 'https://smba.infra.gcc.teams.microsoft.com/teams',
    },
  ] as const

  it.each(forEachRoute(REFUSED))(
    '$name: answers 400 before reading the credentials',
    async ({ route, serviceUrl }) => {
      const fetchMock = stubTokenThenProvider(route)
      const { app, targetId } = await teamsTargetApp()

      // Liveness witness: the same target and body reach the token exchange and
      // Bot Connector with the fixture URL.
      const fixture = await authedPost(app, routePath(route, targetId), {
        ...route.body,
        serviceUrl: FIXTURE_SERVICE_URL,
      })
      expect(fixture.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      // The same answers again, so only the service URL check can refuse.
      fetchMock
        .mockClear()
        .mockResolvedValueOnce(teamsTokenAnswer())
        .mockResolvedValueOnce(route.providerAnswer())

      const res = await authedPost(app, routePath(route, targetId), { ...route.body, serviceUrl })

      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'invalid_teams_service_url' })
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it.each(ROUTES.map(route => [route.route, route] as const))(
    '%s: a path of 100,000 slashes is rebuilt in linear time',
    async (_name, route) => {
      const fetchMock = stubTokenThenProvider(route)
      const { app, targetId } = await teamsTargetApp()

      const started = performance.now()
      const res = await authedPost(app, routePath(route, targetId), {
        ...route.body,
        serviceUrl: `https://smba.trafficmanager.net/${'/'.repeat(100_000)}x`,
      })
      const elapsedMs = performance.now() - started

      expect(res.status).toBe(200)
      expect(fetchMock.mock.calls[1]?.[0]).toBe(`https://smba.trafficmanager.net/x${route.suffix}`)
      expect(elapsedMs).toBeLessThan(1_000)
    }
  )
})
