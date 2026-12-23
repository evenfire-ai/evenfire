import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type http from 'node:http'
import { createServer as createHttpServer } from 'node:http'
import { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import {
  BOT_A_USER_ID,
  BOT_B_USER_ID,
  HUMAN_USER_ID,
  SLACK_CHANNEL_ID,
  SLACK_DM_CHANNEL_ID,
  SLACK_TEAM_ID,
  type SlackEventType,
  mention,
  slackBotPostEvent,
  slackHumanEvent,
} from './fixtures/slackCapture.js'
import {
  CAPTURE_A_ORIGINAL,
  CAPTURE_A_SHARE_COMMENT_MESSAGE,
  SHARE_CAPTURE_BOT_A_USER_ID,
  SHARE_CAPTURE_TEAM_ID,
} from './fixtures/slackShareCapture.js'
import { TEAMS_ACTIVITY, teamsMention } from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeSlackTarget,
  type FakeTeamsTarget,
  type RecordedHandoff,
  type RecordedSend,
  type RecordedSlackVerify,
  slackVerifySuccessBody,
  startFakeChannelReader,
  startFakeControlApi,
  waitForHandoffs,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/mcpHostClient.js', () => ({
  submitMcpHostDecision: vi.fn().mockResolvedValue({ ok: true }),
  submitMcpHostEnrollment: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('../src/channelReaderClient.js', () => ({
  handoffSlackEnrollmentToChannelReader: vi.fn().mockResolvedValue({ ok: true }),
  handoffSlackMessageToChannelReader: vi.fn().mockResolvedValue({ ok: true }),
  handoffTeamsEnrollmentToChannelReader: vi.fn().mockResolvedValue({ ok: true }),
  handoffTeamsFileConsentToChannelReader: vi.fn().mockResolvedValue({ ok: true }),
  handoffTeamsMessageToChannelReader: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('../src/controlApiClient.js', () => ({
  recordTeamsThreadParticipation: vi.fn(),
  resolveTeamsTarget: vi.fn().mockResolvedValue({
    ok: true,
    hostRef: 'sandbox-recipes/figure-d-recipe',
    communicationChannelRef: 'channels/teams-bot',
    providerWorkspaceId: 'tenant-1',
    replyOnlyWhenMentioned: true,
    appId: 'teams-app-1',
    appName: 'evenfire',
  }),
  resolveCommunicationChannelRef: vi.fn(),
  sendSlackTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  sendTeamsTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  updateSlackTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  updateTeamsTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  verifySlackTargetSignature: vi.fn(),
}))

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

const APPROVAL_ID = '99999999-8888-7777-6666-555555555555'
const SLACK_TARGET_ID = 'slack:test-target'

/**
 * The mocked verify-signature answer for a target, as the real client returns it: the bot
 * user id ('UAPP') only when the reader asks for it with `botIdentity: 'required'`, and
 * the thread state (the target's `threadState`, `none` when it names none) only for a
 * request that sent `opensThread`.
 */
function slackTargetAnswer(target: Record<string, unknown>) {
  const { threadState = 'none', ...answer } = target
  return async (_cfg: unknown, params: { botIdentity: string; opensThread?: boolean }) => ({
    ...answer,
    botUserId: params.botIdentity === 'required' ? 'UAPP' : null,
    threadState: params.opensThread === undefined ? null : threadState,
  })
}
const TEAMS_TARGET_ID = 'teams:test-target'
const WORKFLOW_RUN_ID = '11111111-2222-3333-4444-555555555555'

let createServer: (cfg: ReaderConfig) => http.Server
let handoffSlackEnrollmentToChannelReader: ReturnType<typeof vi.fn>
let handoffSlackMessageToChannelReader: ReturnType<typeof vi.fn>
let handoffTeamsMessageToChannelReader: ReturnType<typeof vi.fn>
let handoffTeamsFileConsentToChannelReader: ReturnType<typeof vi.fn>
let recordTeamsThreadParticipation: ReturnType<typeof vi.fn>
let resolveCommunicationChannelRef: ReturnType<typeof vi.fn>
let resolveTeamsTarget: ReturnType<typeof vi.fn>
let sendSlackTargetMessage: ReturnType<typeof vi.fn>
let sendTeamsTargetMessage: ReturnType<typeof vi.fn>
let submitMcpHostDecision: ReturnType<typeof vi.fn>
let submitMcpHostEnrollment: ReturnType<typeof vi.fn>
let updateSlackTargetMessage: ReturnType<typeof vi.fn>
let updateTeamsTargetMessage: ReturnType<typeof vi.fn>
let verifySlackTargetSignature: ReturnType<typeof vi.fn>
let verifyTeamsAuthorization: ReturnType<typeof vi.fn>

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
  enabledMedia: new Set(['telegram', 'slack']),
  mcpHostTimeoutMs: 5000,
  mcpHostMessageTimeoutMs: 120_000,
  rateLimitWindowMs: 60_000,
  rateLimitMaxRequests: 120,
  controlApiBaseUrl: '',
  controlApiToken: '',
  controlApiTimeoutMs: 4000,
  channelReaderUrlTemplate: 'http://channel-reader-{host}:8099',
  channelReaderHandoffToken: 'handoff-token',
  channelReaderHandoffTimeoutMs: 5000,
}

async function postWebhook(
  cfg: ReaderConfig,
  medium: string,
  body: string,
  headers: Record<string, string> = {},
  targetId?: string
): Promise<{ status: number; body: unknown }> {
  const server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const path = targetId
    ? `/webhooks/${medium}/${encodeURIComponent(targetId)}`
    : `/webhooks/${medium}`

  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body,
    })
    return { status: response.status, body: await response.json() }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

async function waitForMockCall(mock: ReturnType<typeof vi.fn>, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (mock.mock.calls.length >= count) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for mock to be called ${count} time(s)`)
}

describe('workflow approval request reader server', () => {
  let sharedCreateServer: typeof createServer

  // The rate limiter keeps its buckets and its sweep clock in module variables. A test that
  // checks a budget or moves the clock takes its own module instance, so it sees no request
  // of another test and leaves none behind. The `vi.mock` instances survive the reset.
  async function useOwnServerModule(): Promise<void> {
    vi.resetModules()
    ;({ createServer } = await import('../src/server.js'))
  }

  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    sharedCreateServer = createServer
    ;({ submitMcpHostDecision, submitMcpHostEnrollment } = await import('../src/mcpHostClient.js'))
    ;({
      handoffSlackMessageToChannelReader,
      handoffTeamsFileConsentToChannelReader,
      handoffTeamsMessageToChannelReader,
    } = await import('../src/channelReaderClient.js'))
    ;({
      recordTeamsThreadParticipation,
      resolveCommunicationChannelRef,
      resolveTeamsTarget,
      sendSlackTargetMessage,
      sendTeamsTargetMessage,
      updateSlackTargetMessage,
      updateTeamsTargetMessage,
      verifySlackTargetSignature,
    } = await import('../src/controlApiClient.js'))
    ;({ verifyTeamsAuthorization } = await import('../src/teamsAuth.js'))
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(handoffSlackMessageToChannelReader).mockResolvedValue({ ok: true })
    vi.mocked(handoffTeamsMessageToChannelReader).mockResolvedValue({ ok: true })
    vi.mocked(handoffTeamsFileConsentToChannelReader).mockResolvedValue({ ok: true })
    vi.mocked(recordTeamsThreadParticipation).mockResolvedValue({ ok: true, threadState: 'none' })
    vi.mocked(resolveTeamsTarget).mockResolvedValue({
      ok: true,
      hostRef: 'sandbox-recipes/figure-d-recipe',
      communicationChannelRef: 'channels/teams-bot',
      providerWorkspaceId: 'tenant-1',
      replyOnlyWhenMentioned: true,
      appId: 'teams-app-1',
      appName: 'evenfire',
    })
    vi.mocked(sendSlackTargetMessage).mockResolvedValue({ ok: true })
    vi.mocked(sendTeamsTargetMessage).mockResolvedValue({ ok: true })
    vi.mocked(updateSlackTargetMessage).mockResolvedValue({ ok: true })
    vi.mocked(updateTeamsTargetMessage).mockResolvedValue({ ok: true })
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    vi.mocked(verifyTeamsAuthorization).mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    createServer = sharedCreateServer
  })

  it('rejects enabled Telegram callbacks when the webhook secret is not configured', async () => {
    const body = JSON.stringify({
      approvalRequestId: APPROVAL_ID,
      providerUserId: '123',
      providerEventId: 'tg-event',
      decision: 'approve',
    })

    const response = await postWebhook(baseConfig, 'telegram', body)

    expect(response).toEqual({
      status: 401,
      body: { error: 'invalid_provider_signature' },
    })
    expect(submitMcpHostDecision).not.toHaveBeenCalled()
  })

  it('accepts Telegram callbacks only with the configured webhook secret', async () => {
    const body = JSON.stringify({
      callback_query: {
        id: 'tg-event',
        data: `approve:${APPROVAL_ID}`,
        from: { id: 123 },
        message: { chat: { id: 456 } },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, telegramWebhookSecret: 'telegram-secret' },
      'telegram',
      body,
      { 'x-telegram-bot-api-secret-token': 'telegram-secret' }
    )

    expect(response.status).toBe(200)
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'telegram',
        approvalRequestId: APPROVAL_ID,
        providerUserId: '123',
        providerChannelId: '456',
        providerEventId: 'telegram:456:tg-event',
        decision: 'approve',
      })
    )
  })

  it('preserves mcp-host rejection status for valid provider callbacks', async () => {
    vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    const body = JSON.stringify({
      callback_query: {
        id: 'tg-event',
        data: `approve:${APPROVAL_ID}`,
        from: { id: 123 },
        message: { chat: { id: 456 } },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, telegramWebhookSecret: 'telegram-secret' },
      'telegram',
      body,
      { 'x-telegram-bot-api-secret-token': 'telegram-secret' }
    )

    expect(response).toEqual({
      status: 403,
      body: { ok: false, error: 'medium_identity_not_verified' },
    })
  })

  it('rejects oversized webhook bodies before provider auth or mcp-host calls', async () => {
    const response = await postWebhook(
      { ...baseConfig, telegramWebhookSecret: 'telegram-secret' },
      'telegram',
      'x'.repeat(1024 * 1024 + 1),
      { 'x-telegram-bot-api-secret-token': 'telegram-secret' }
    )

    expect(response).toEqual({
      status: 413,
      body: { error: 'payload_too_large' },
    })
    expect(submitMcpHostDecision).not.toHaveBeenCalled()
  })

  it('returns generic 500 errors without leaking internal exception messages', async () => {
    vi.mocked(submitMcpHostDecision).mockRejectedValueOnce(
      new Error('database password leaked in stack')
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const body = JSON.stringify({
      callback_query: {
        id: 'tg-event',
        data: `approve:${APPROVAL_ID}`,
        from: { id: 123 },
        message: { chat: { id: 456 } },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, telegramWebhookSecret: 'telegram-secret' },
      'telegram',
      body,
      { 'x-telegram-bot-api-secret-token': 'telegram-secret' }
    )

    expect(response).toEqual({
      status: 500,
      body: { error: 'internal_error' },
    })
    expect(consoleError).toHaveBeenCalledTimes(1)
    const logEntry = JSON.parse(String(consoleError.mock.calls[0][0]))
    expect(logEntry).toMatchObject({
      level: 'error',
      svc: 'workflow-approval-request-reader',
      module: 'server',
      msg: 'unhandled error',
      stage: 'mcp_host',
      medium: 'telegram',
      error: 'Error',
    })
    expect(String(consoleError.mock.calls[0][0])).not.toContain('database password')
  })

  it('returns 400 for malformed JSON instead of silently dropping provider actions', async () => {
    const response = await postWebhook(
      { ...baseConfig, telegramWebhookSecret: 'telegram-secret' },
      'telegram',
      '{"callback_query":',
      { 'x-telegram-bot-api-secret-token': 'telegram-secret' }
    )

    expect(response).toEqual({
      status: 400,
      body: { error: 'invalid_json' },
    })
    expect(submitMcpHostDecision).not.toHaveBeenCalled()
  })

  it('rejects enabled Slack callbacks without a target id', async () => {
    const body = JSON.stringify({
      approvalRequestId: APPROVAL_ID,
      providerUserId: 'U123',
      providerEventId: 'slack-event',
      decision: 'deny',
    })

    const response = await postWebhook(baseConfig, 'slack', body)

    expect(response).toEqual({
      status: 400,
      body: { error: 'slack_target_required' },
    })
    expect(submitMcpHostDecision).not.toHaveBeenCalled()
  })

  it('accepts Slack callbacks when control-api verifies the target signature', async () => {
    const body = JSON.stringify({
      actions: [{ value: `deny:${APPROVAL_ID}` }],
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'C123' },
      trigger_id: 'slack-event',
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    expect(verifySlackTargetSignature).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        targetId: SLACK_TARGET_ID,
        timestamp,
        signature: 'v0=signature',
      })
    )
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'slack',
        approvalRequestId: APPROVAL_ID,
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:slack-event',
        decision: 'deny',
      })
    )
  })

  it('accepts Slack form-encoded interactive callbacks with a verified target signature', async () => {
    const payload = JSON.stringify({
      type: 'block_actions',
      actions: [{ value: `approve:${APPROVAL_ID}` }],
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'C123' },
      trigger_id: 'slack-form-event',
    })
    const body = new URLSearchParams({ payload }).toString()
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'slack',
        approvalRequestId: APPROVAL_ID,
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:slack-form-event',
        decision: 'approve',
      })
    )
  })

  it('acknowledges Slack block actions before the mcp-host decision completes', async () => {
    let resolveDecision: ((value: { ok: true }) => void) | undefined
    vi.mocked(submitMcpHostDecision).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDecision = resolve
        })
    )
    const body = JSON.stringify({
      type: 'block_actions',
      actions: [{ value: `approve:${APPROVAL_ID}` }],
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'C123' },
      container: { message_ts: '1710000000.000001' },
      trigger_id: 'slack-slow-event',
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`
    const timeout = Symbol('timeout')

    const response = await Promise.race([
      postWebhook(
        baseConfig,
        'slack',
        body,
        {
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': 'v0=signature',
        },
        SLACK_TARGET_ID
      ),
      new Promise<typeof timeout>(resolve => setTimeout(() => resolve(timeout), 250)),
    ])

    if (response === timeout) {
      resolveDecision?.({ ok: true })
      throw new Error('Slack block action response waited for mcp-host decision completion')
    }
    expect(response).toEqual({ status: 200, body: { ok: true } })
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'slack',
        approvalRequestId: APPROVAL_ID,
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:slack-slow-event',
        decision: 'approve',
      })
    )
    resolveDecision?.({ ok: true })
    await waitForMockCall(updateSlackTargetMessage)
    expect(updateSlackTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
      targetId: SLACK_TARGET_ID,
      channelId: 'C123',
      messageTs: '1710000000.000001',
      text: 'Approved. Workflow approval recorded.',
      blocks: [],
    })
  })

  it('acknowledges Teams approval actions before the mcp-host decision completes', async () => {
    let resolveDecision: ((value: { ok: true }) => void) | undefined
    vi.mocked(submitMcpHostDecision).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDecision = resolve
        })
    )
    const channelAlias = '0123456789abcdef'
    const conversationId = '19:channel-1@thread.tacv2;messageid=root-post-1'
    const body = JSON.stringify({
      type: 'message',
      id: 'teams-approval-action-1',
      text: 'Approve',
      value: {
        action: `approve:${APPROVAL_ID}:sandbox-recipes/research-summary-workflow:` + channelAlias,
      },
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: conversationId,
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })
    const timeout = Symbol('timeout')

    const response = await Promise.race([
      postWebhook(
        { ...baseConfig, enabledMedia: new Set(['teams']) },
        'teams',
        body,
        { authorization: 'Bearer teams-token' },
        TEAMS_TARGET_ID
      ),
      new Promise<typeof timeout>(resolve => setTimeout(() => resolve(timeout), 250)),
    ])

    if (response === timeout) {
      resolveDecision?.({ ok: true })
      throw new Error('Teams approval action response waited for mcp-host decision completion')
    }
    expect(response).toEqual({ status: 200, body: { ok: true } })
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'teams',
        approvalRequestId: APPROVAL_ID,
        mcpHostRef: 'sandbox-recipes/figure-d-recipe',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        decision: 'approve',
      })
    )
    resolveDecision?.({ ok: true })
    await waitForMockCall(updateTeamsTargetMessage)
    expect(updateTeamsTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
      targetId: TEAMS_TARGET_ID,
      conversationId: '19:channel-1@thread.tacv2',
      messageId: 'root-post-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      text: 'Approved. Workflow approval recorded.',
    })
    expect(handoffTeamsMessageToChannelReader).not.toHaveBeenCalled()
  })

  it('marks stale Teams approval messages after a fast acknowledgement', async () => {
    vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: 'approval_not_pending',
    })
    const body = JSON.stringify({
      type: 'message',
      id: 'teams-stale-action-1',
      text: 'Deny',
      value: {
        action: `deny:${APPROVAL_ID}`,
      },
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      replyToId: 'approval-card-1',
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      body,
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )

    expect(response).toEqual({ status: 200, body: { ok: true } })
    await waitForMockCall(updateTeamsTargetMessage)
    expect(updateTeamsTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
      targetId: TEAMS_TARGET_ID,
      conversationId: '19:channel-1@thread.tacv2',
      messageId: 'approval-card-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      text: 'This workflow approval is no longer pending.',
    })
  })

  it('does not treat malformed Teams approval-like values as mention bypasses', async () => {
    const body = JSON.stringify({
      type: 'message',
      id: 'teams-malformed-action-1',
      text: 'Approve',
      value: {
        action: `approve:${APPROVAL_ID}:unexpected-extra`,
      },
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      body,
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )

    expect(response).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(submitMcpHostDecision).not.toHaveBeenCalled()
    expect(handoffTeamsMessageToChannelReader).not.toHaveBeenCalled()
  })

  it('marks stale Slack approval messages after a fast acknowledgement', async () => {
    vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: 'approval_not_pending',
    })
    const body = JSON.stringify({
      type: 'block_actions',
      actions: [{ value: `deny:${APPROVAL_ID}` }],
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'C123' },
      container: { message_ts: '1710000000.000003' },
      trigger_id: 'slack-stale-event',
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response).toEqual({ status: 200, body: { ok: true } })
    await waitForMockCall(updateSlackTargetMessage)
    expect(updateSlackTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
      targetId: SLACK_TARGET_ID,
      channelId: 'C123',
      messageTs: '1710000000.000003',
      text: 'This workflow approval is no longer pending.',
      blocks: [],
    })
    expect(sendSlackTargetMessage).not.toHaveBeenCalled()
  })

  it('routes Slack block action decisions through the verified channel target host', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'llm',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const channelAlias = '0123456789abcdef'
    const body = JSON.stringify({
      type: 'block_actions',
      actions: [
        {
          value: `approve:${APPROVAL_ID}:sandbox-recipes/research-summary-workflow:${channelAlias}`,
        },
      ],
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'C123' },
      trigger_id: 'slack-route-event',
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response).toEqual({ status: 200, body: { ok: true } })
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'slack',
        approvalRequestId: APPROVAL_ID,
        mcpHostRef: 'llm',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:slack-route-event',
        decision: 'approve',
        channelAlias,
      })
    )
  })

  it('rate limits authenticated Telegram callbacks on one budget for the medium, after the secret check', async () => {
    await useOwnServerModule()
    const body = JSON.stringify({
      callback_query: {
        id: 'tg-event',
        data: `approve:${APPROVAL_ID}`,
        from: { id: 123 },
        message: { chat: { id: 456 } },
      },
    })
    const cfg = {
      ...baseConfig,
      telegramWebhookSecret: 'telegram-secret',
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 1,
    }
    // A wrong secret is refused by the authentication and consumes no bucket.
    const unauthenticated = await postWebhook(cfg, 'telegram', body, {
      'x-telegram-bot-api-secret-token': 'wrong-telegram-secret',
      'x-forwarded-for': '203.0.113.44',
    })
    const first = await postWebhook(cfg, 'telegram', body, {
      'x-telegram-bot-api-secret-token': 'telegram-secret',
      'x-forwarded-for': '203.0.113.44',
    })
    // Another forwarded address has no budget of its own.
    const second = await postWebhook(cfg, 'telegram', body, {
      'x-telegram-bot-api-secret-token': 'telegram-secret',
      'x-forwarded-for': '203.0.113.45',
    })

    expect(unauthenticated).toEqual({
      status: 401,
      body: { error: 'invalid_provider_signature' },
    })
    expect(first.status).toBe(200)
    expect(second).toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    })
    expect(submitMcpHostDecision).toHaveBeenCalledTimes(1)
  })

  // Expired buckets are removed at most once per window. Each target id resolves to its
  // own channel, so each callback writes its own bucket, `slack:<channel ref>`.
  it('removes expired rate limit buckets from memory and keeps current ones', async () => {
    await useOwnServerModule()
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      async (cfg: unknown, params: { targetId: string; botIdentity: string }) =>
        slackTargetAnswer({
          ok: true,
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: `channels/sweep-${params.targetId.slice('slack:sweep-'.length)}`,
          providerWorkspaceId: 'T123',
          channelName: 'slack-app',
          channelNamespace: 'channels',
        })(cfg, params)
    )
    const slackBody = (triggerId: string) =>
      JSON.stringify({
        actions: [{ value: `approve:${APPROVAL_ID}` }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        trigger_id: triggerId,
      })
    const cfg = { ...baseConfig, rateLimitWindowMs: 60_000 }
    const headers = {
      'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
      'x-slack-signature': 'v0=signature',
    }
    const click = (n: number) =>
      postWebhook(cfg, 'slack', slackBody(`slack-sweep-event-${n}`), headers, `slack:sweep-${n}`)
    const deleted = vi.spyOn(Map.prototype, 'delete')
    const set = vi.spyOn(Map.prototype, 'set')
    const keysOf = (spy: typeof deleted | typeof set) =>
      spy.mock.calls
        .map(([key]) => key)
        .filter(key => typeof key === 'string' && key.startsWith('slack:channels/sweep-'))
    const start = Date.now()
    const now = vi.spyOn(Date, 'now')
    let setKeys: unknown[] = []
    let deletedKeys: unknown[] = []
    try {
      now.mockReturnValue(start)
      expect((await click(1)).status).toBe(200)
      now.mockReturnValue(start + 30_000)
      expect((await click(2)).status).toBe(200)
      now.mockReturnValue(start + 61_000)
      expect((await click(3)).status).toBe(200)
      expect(keysOf(deleted)).toEqual(['slack:channels/sweep-1'])

      // The sweep at start + 61s set the next one for start + 121s. At start + 95s the
      // bucket of channel 2 has expired, and it stays until that next sweep.
      now.mockReturnValue(start + 95_000)
      expect((await click(4)).status).toBe(200)
      expect(keysOf(deleted)).toEqual(['slack:channels/sweep-1'])
      now.mockReturnValue(start + 121_000)
      expect((await click(5)).status).toBe(200)
      setKeys = keysOf(set)
      deletedKeys = keysOf(deleted)
    } finally {
      now.mockRestore()
      deleted.mockRestore()
      set.mockRestore()
    }

    expect(setKeys).toEqual([
      'slack:channels/sweep-1',
      'slack:channels/sweep-2',
      'slack:channels/sweep-3',
      'slack:channels/sweep-4',
      'slack:channels/sweep-5',
    ])
    expect(deletedKeys).toEqual([
      'slack:channels/sweep-1',
      'slack:channels/sweep-2',
      'slack:channels/sweep-3',
    ])
    // Liveness: every click was verified, so each one reached the limiter.
    expect(verifySlackTargetSignature).toHaveBeenCalledTimes(5)
  })

  // A bucket whose window has ended starts a new window even before the sweep removes it.
  it('starts a new window for an expired bucket that the sweep has not removed yet', async () => {
    await useOwnServerModule()
    const telegramBody = (eventId: string) =>
      JSON.stringify({
        callback_query: {
          id: eventId,
          data: `approve:${APPROVAL_ID}`,
          from: { id: 123 },
          message: { chat: { id: 456 } },
        },
      })
    const cfg = {
      ...baseConfig,
      telegramWebhookSecret: 'telegram-secret',
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 1,
    }
    const telegram = { 'x-telegram-bot-api-secret-token': 'telegram-secret' }
    // Slack callbacks only move the sweep clock: each target id has its own channel.
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      async (cfgArg: unknown, params: { targetId: string; botIdentity: string }) =>
        slackTargetAnswer({
          ok: true,
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: `channels/window-${params.targetId.slice('slack:window-'.length)}`,
          providerWorkspaceId: 'T123',
          channelName: 'slack-app',
          channelNamespace: 'channels',
        })(cfgArg, params)
    )
    const slack = {
      'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
      'x-slack-signature': 'v0=signature',
    }
    const slackClick = (n: number) =>
      postWebhook(
        cfg,
        'slack',
        JSON.stringify({
          actions: [{ value: `approve:${APPROVAL_ID}` }],
          user: { id: 'U123' },
          team: { id: 'T123' },
          channel: { id: 'C123' },
          trigger_id: `slack-window-event-${n}`,
        }),
        slack,
        `slack:window-${n}`
      )
    const start = Date.now()
    const now = vi.spyOn(Date, 'now')
    try {
      // A sweep runs at start; the next one is due at start + 60s.
      now.mockReturnValue(start)
      expect((await slackClick(1)).status).toBe(200)
      // The Telegram bucket opens at start + 10s and is spent.
      now.mockReturnValue(start + 10_000)
      expect(
        (await postWebhook(cfg, 'telegram', telegramBody('tg-window-1'), telegram)).status
      ).toBe(200)
      now.mockReturnValue(start + 11_000)
      expect(await postWebhook(cfg, 'telegram', telegramBody('tg-window-2'), telegram)).toEqual({
        status: 429,
        body: { error: 'rate_limited' },
      })
      // The sweep at start + 60s keeps the Telegram bucket (its window ends at start + 70s)
      // and sets the next sweep for start + 120s.
      now.mockReturnValue(start + 60_000)
      expect((await slackClick(2)).status).toBe(200)
      // At start + 75s the Telegram window has ended and no sweep is due: the request
      // opens a new window instead of counting against the old one.
      now.mockReturnValue(start + 75_000)
      expect(
        (await postWebhook(cfg, 'telegram', telegramBody('tg-window-3'), telegram)).status
      ).toBe(200)
      // The new window has its own budget, and that request spent it.
      now.mockReturnValue(start + 76_000)
      expect(await postWebhook(cfg, 'telegram', telegramBody('tg-window-4'), telegram)).toEqual({
        status: 429,
        body: { error: 'rate_limited' },
      })
    } finally {
      now.mockRestore()
    }
    // Liveness: both Slack clicks and both allowed Telegram decisions were submitted.
    expect(submitMcpHostDecision).toHaveBeenCalledTimes(4)
  })

  // pr01-slack-accept-mark X8 (R21, R25): the Slack bucket is keyed by the channel
  // control-api resolved, so two target ids of one channel share it, and a target id of
  // another channel has its own.
  it('rate limits Slack callbacks per verified channel, after verification', async () => {
    await useOwnServerModule()
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      async (cfg: unknown, params: { targetId: string; botIdentity: string }) =>
        slackTargetAnswer({
          ok: true,
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef:
            params.targetId === 'slack:rate-target-c'
              ? 'channels/slack-other'
              : 'channels/slack-app',
          providerWorkspaceId: 'T123',
          channelName: 'slack-app',
          channelNamespace: 'channels',
        })(cfg, params)
    )
    const slackBody = (triggerId: string) =>
      JSON.stringify({
        actions: [{ value: `approve:${APPROVAL_ID}` }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        trigger_id: triggerId,
      })
    const cfg = {
      ...baseConfig,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 1,
    }
    const headers = {
      'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
      'x-slack-signature': 'v0=signature',
      'x-forwarded-for': '203.0.113.55',
    }

    const first = await postWebhook(
      cfg,
      'slack',
      slackBody('slack-rate-event-a-1'),
      headers,
      'slack:rate-target-a'
    )
    const second = await postWebhook(
      cfg,
      'slack',
      slackBody('slack-rate-event-b-1'),
      headers,
      'slack:rate-target-b'
    )
    const third = await postWebhook(
      cfg,
      'slack',
      slackBody('slack-rate-event-c-1'),
      headers,
      'slack:rate-target-c'
    )

    expect(first.status).toBe(200)
    // Target b resolves to target a's channel: the bucket is already spent.
    expect(second).toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    })
    // Target c resolves to another channel, whose bucket is untouched.
    expect(third.status).toBe(200)
    // PR01 X1: the Slack bucket is consumed after verification, so the refused callback
    // was verified, and only the two allowed ones were submitted.
    expect(verifySlackTargetSignature).toHaveBeenCalledTimes(3)
    expect(submitMcpHostDecision).toHaveBeenCalledTimes(2)
  })

  it('hands Slack threaded messages to channel-reader when configured', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: true,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-message-1',
      event: {
        type: 'message',
        user: 'U123',
        channel: 'C123',
        text: '<@UAPP> hello',
        ts: '1710000000.000001',
      },
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: 'channels/slack-app',
          providerWorkspaceId: 'T123',
          replyInThreads: true,
        }),
        expect.objectContaining({
          content: 'hello',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'C123',
          providerEventId: 'slack:T123:C123:1710000000.000001',
          providerMessageTs: '1710000000.000001',
        }),
        true,
        expect.any(Number)
      )
    })
  })

  it('hands Teams workflow result button actions to channel-reader without a mention', async () => {
    const body = JSON.stringify({
      type: 'message',
      id: 'button-activity-1',
      text: `workflow_result_run:${WORKFLOW_RUN_ID}`,
      value: {
        action: `workflow_result_run:${WORKFLOW_RUN_ID}`,
      },
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2;messageid=root-post-1',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      body,
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffTeamsMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: 'channels/teams-bot',
          providerWorkspaceId: 'tenant-1',
        }),
        expect.objectContaining({
          content: 'Download the completed workflow result',
          workflowRunId: WORKFLOW_RUN_ID,
          providerUserId: 'teams-user-1',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: '19:channel-1@thread.tacv2',
          providerConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
          providerReplyToMessageId: 'root-post-1',
          providerMessageTs: 'button-activity-1',
        }),
        false
      )
    })
  })

  it('hands accepted Teams file consent invokes to channel-reader', async () => {
    const body = JSON.stringify({
      type: 'invoke',
      name: 'fileConsent/invoke',
      id: 'consent-activity-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: 'personal-conversation-1',
        conversationType: 'personal',
        tenantId: 'tenant-1',
      },
      channelData: { tenant: { id: 'tenant-1' } },
      value: {
        action: 'accept',
        context: { workflowRunId: WORKFLOW_RUN_ID, artifactName: 'result.pdf' },
        uploadInfo: {
          contentUrl: 'https://tenant.sharepoint.com/result.pdf',
          uploadUrl: 'https://tenant.sharepoint.com/upload-session',
          uniqueId: 'file-1',
          name: 'result.pdf',
          fileType: 'pdf',
        },
      },
    })

    const response = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      body,
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffTeamsFileConsentToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ hostRef: 'sandbox-recipes/figure-d-recipe' }),
        expect.objectContaining({
          action: 'accept',
          workflowRunId: WORKFLOW_RUN_ID,
          artifactName: 'result.pdf',
          providerConversationId: 'personal-conversation-1',
        })
      )
    })
  })

  it.each([
    {
      conversationType: 'channel',
      conversationId: '19:channel-1@thread.tacv2',
      providerChannelId: '19:channel-1@thread.tacv2',
      channel: { id: '19:channel-1@thread.tacv2' },
    },
    {
      conversationType: 'groupChat',
      conversationId: '19:group-chat-1@thread.v2',
      providerChannelId: '19:group-chat-1@thread.v2',
      channel: undefined,
    },
    {
      conversationType: 'personal',
      conversationId: 'personal-conversation-1',
      providerChannelId: 'personal-conversation-1',
      channel: undefined,
    },
  ])(
    'hands Teams tool actions from $conversationType chats through without a mention',
    async ({ conversationType, conversationId, providerChannelId, channel }) => {
      const body = JSON.stringify({
        type: 'message',
        id: 'button-activity-tool-1',
        text: 'Approve',
        value: { action: 'tool:a:abcdefghijklmnop' },
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: conversationId,
          conversationType,
          tenantId: 'tenant-1',
        },
        replyToId: 'root-post-1',
        channelData: {
          tenant: { id: 'tenant-1' },
          ...(channel ? { channel } : {}),
        },
      })

      const response = await postWebhook(
        { ...baseConfig, enabledMedia: new Set(['teams']) },
        'teams',
        body,
        { authorization: 'Bearer teams-token' },
        TEAMS_TARGET_ID
      )

      expect(response.status).toBe(200)
      await vi.waitFor(() => {
        expect(handoffTeamsMessageToChannelReader).toHaveBeenCalledWith(
          expect.any(Object),
          // The stored option is not carried to channel-reader (X14).
          expect.not.objectContaining({ replyOnlyWhenMentioned: expect.anything() }),
          expect.objectContaining({
            content: 'tool:a:abcdefghijklmnop',
            providerUserId: 'teams-user-1',
            providerChannelId,
            providerConversationId: conversationId,
            providerReplyToMessageId: 'root-post-1',
          }),
          false
        )
      })
    }
  )

  it('carries the verified Teams directory object id on valid handoffs and refuses a non-GUID one', async () => {
    const mixedCaseDirectoryId = 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d'
    const activityBody = (activityId: string, from: Record<string, unknown>) =>
      JSON.stringify({
        type: 'message',
        id: activityId,
        text: '<at>evenfire</at> hello',
        recipient: { id: TEAMS_ACTIVITY.botId },
        entities: [teamsMention(TEAMS_ACTIVITY.botId, 'evenfire')],
        value: { aadObjectId: '00000000-0000-4000-8000-0000000000c1' },
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from,
        conversation: {
          id: '19:channel-1@thread.tacv2',
          conversationType: 'channel',
          tenantId: 'tenant-1',
        },
        channelData: {
          tenant: { id: 'tenant-1' },
          channel: { id: '19:channel-1@thread.tacv2' },
        },
      })

    const validResponse = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      activityBody('teams-directory-id-activity-1', {
        id: 'teams-user-1',
        aadObjectId: mixedCaseDirectoryId,
      }),
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )
    expect(validResponse).toEqual({ status: 200, body: { ok: true } })
    await waitForMockCall(handoffTeamsMessageToChannelReader)
    expect(handoffTeamsMessageToChannelReader).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ hostRef: 'sandbox-recipes/figure-d-recipe' }),
      expect.objectContaining({
        content: 'hello',
        providerUserId: 'teams-user-1',
        providerDirectoryUserId: mixedCaseDirectoryId,
      }),
      true
    )

    const absentResponse = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      activityBody('teams-directory-id-activity-2', { id: 'teams-user-1' }),
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )
    expect(absentResponse).toEqual({ status: 200, body: { ok: true } })
    await waitForMockCall(handoffTeamsMessageToChannelReader, 2)
    const absentCommand = handoffTeamsMessageToChannelReader.mock.calls[1]?.[2] as Record<
      string,
      unknown
    >
    expect(absentCommand.providerUserId).toBe('teams-user-1')
    expect(Object.prototype.hasOwnProperty.call(absentCommand, 'providerDirectoryUserId')).toBe(
      false
    )

    const invalidResponse = await postWebhook(
      { ...baseConfig, enabledMedia: new Set(['teams']) },
      'teams',
      activityBody('teams-directory-id-activity-3', {
        id: 'teams-user-1',
        aadObjectId: 'not-a-guid-fixture',
      }),
      { authorization: 'Bearer teams-token' },
      TEAMS_TARGET_ID
    )
    expect(invalidResponse).toEqual({ status: 400, body: { error: 'invalid_decision_payload' } })
    expect(handoffTeamsMessageToChannelReader).toHaveBeenCalledTimes(2)
  })

  it('hands Slack tool approval actions to channel-reader without a required mention', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: true,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const payload = {
      type: 'block_actions',
      trigger_id: 'trigger-tool-1',
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'C123' },
      message: { ts: '1710000000.000002', thread_ts: '1710000000.000001' },
      actions: [{ value: 'tool:d:abcdefghijklmnop' }],
    }
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        // The stored option is not carried to channel-reader (X14).
        expect.not.objectContaining({ replyOnlyWhenMentioned: expect.anything() }),
        expect.objectContaining({
          content: 'tool:d:abcdefghijklmnop',
          providerUserId: 'U123',
          providerChannelId: 'C123',
          providerMessageTs: '1710000000.000002',
          threadTs: '1710000000.000001',
        }),
        false,
        expect.any(Number)
      )
    })
  })

  // R14: in a thread the bot follows alone, a reply that names a person is handed off
  // with the person's leading mention kept.
  it('preserves leading user mentions in Slack message events', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: false,
        channelName: 'slack-app',
        channelNamespace: 'channels',
        threadState: 'sole',
      })
    )
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-message-human-mention',
      event: {
        type: 'message',
        user: 'U123',
        channel: 'C123',
        text: '<@U456> can you check this ticket?',
        ts: '1710000000.000004',
        thread_ts: '1710000000.000001',
      },
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          communicationChannelRef: 'channels/slack-app',
        }),
        expect.objectContaining({
          content: '<@U456> can you check this ticket?',
          providerUserId: 'U123',
          providerChannelId: 'C123',
          providerEventId: 'slack:T123:C123:1710000000.000004',
        }),
        false,
        expect.any(Number)
      )
    })
  })

  it('hands Slack inline approval commands to channel-reader without requiring app mentions', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: true,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-message-approval-command',
      event: {
        type: 'message',
        user: 'U123',
        channel: 'C123',
        text: '\\approve research-summary-workflow',
        ts: '1710000000.000003',
      },
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          communicationChannelRef: 'channels/slack-app',
        }),
        expect.objectContaining({
          content: '\\approve research-summary-workflow',
          providerChannelId: 'C123',
          providerEventId: 'slack:T123:C123:1710000000.000003',
        }),
        false,
        expect.any(Number)
      )
    })
  })

  // R41: the stored option is not read. At the base a target whose option was false
  // refused every app_mention; the bot's own mention is now handed off (R4).
  it('hands a Slack app_mention to channel-reader whatever the stored option', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: false,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-app-mention-no-mention-mode',
      event: {
        type: 'app_mention',
        user: 'U123',
        channel: 'C123',
        text: '<@UAPP> hello',
        ts: '1710000998.000001',
      },
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response).toEqual({ status: 200, body: { ok: true } })
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.not.objectContaining({ replyOnlyWhenMentioned: expect.anything() }),
        expect.objectContaining({
          content: 'hello',
          providerEventId: 'slack:T123:C123:1710000998.000001',
        }),
        true,
        expect.any(Number)
      )
    })
  })

  // The bot post and the edit keep the fields of deliveries captured from real Slack,
  // trimmed to what the reader reads: a bot's own post comes back to every app with
  // `bot_id` and no `subtype`, and an edit arrives as a hidden `message_changed`.
  // `app_home_opened` was not captured; it follows Slack's event reference.
  it.each([
    [
      'a bot post',
      {
        type: 'message',
        bot_id: 'B123',
        user: 'UAPP',
        team: 'T123',
        channel: 'C123',
        text: 'Workflow finished.',
        ts: '1710001000.000001',
      },
    ],
    [
      'an edit',
      {
        type: 'message',
        subtype: 'message_changed',
        hidden: true,
        channel: 'C123',
        ts: '1710001000.000002',
        message: { type: 'message', user: 'U123', text: 'hola again', ts: '1710001000.000003' },
      },
    ],
    [
      'app_home_opened',
      {
        type: 'app_home_opened',
        user: 'U123',
        channel: 'D123',
        tab: 'messages',
        event_ts: '1710001000.000004',
      },
    ],
  ])(
    'acknowledges a Slack event it does not handle (%s) instead of answering 400',
    async (_name, event) => {
      vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
        slackTargetAnswer({
          ok: true,
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: 'channels/slack-app',
          providerWorkspaceId: 'T123',
          replyInThreads: false,
          replyOnlyWhenMentioned: true,
          channelName: 'slack-app',
          channelNamespace: 'channels',
        })
      )
      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-unhandled-event',
        event,
      })
      const timestamp = `${Math.floor(Date.now() / 1000)}`

      const response = await postWebhook(
        baseConfig,
        'slack',
        body,
        {
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': 'v0=signature',
        },
        SLACK_TARGET_ID
      )

      expect(response).toEqual({ status: 200, body: { ok: true, ignored: true } })
      expect(verifySlackTargetSignature).toHaveBeenCalledTimes(1)
      expect(handoffSlackMessageToChannelReader).not.toHaveBeenCalled()
      expect(submitMcpHostDecision).not.toHaveBeenCalled()
    }
  )

  // pr01-slack-accept-mark R11 (X5): the reader keeps no Slack dedupe state. Both envelopes
  // of one message are handed off with one provider event id, and channel-reader's accept
  // mark runs one job for it.
  it('hands off both Slack message and app_mention envelopes of one message, with one provider event id', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const slackBody = (eventType: 'app_mention' | 'message', eventId: string) =>
      JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: eventId,
        event: {
          type: eventType,
          user: 'U123',
          channel: 'C123',
          text: '<@UAPP> hello',
          ts: '1710000999.000001',
        },
      })
    const headers = {
      'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
      'x-slack-signature': 'v0=signature',
    }

    const first = await postWebhook(
      baseConfig,
      'slack',
      slackBody('app_mention', 'Ev-app-mention-dedupe'),
      headers,
      SLACK_TARGET_ID
    )
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledTimes(1)
    })
    const second = await postWebhook(
      baseConfig,
      'slack',
      slackBody('message', 'Ev-message-dedupe'),
      headers,
      SLACK_TARGET_ID
    )

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(second).toEqual({ status: 200, body: { ok: true } })
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledTimes(2)
    })
    const commands = vi
      .mocked(handoffSlackMessageToChannelReader)
      .mock.calls.map(call => call[2].providerEventId)
    expect(commands).toEqual([
      'slack:T123:C123:1710000999.000001',
      'slack:T123:C123:1710000999.000001',
    ])
  })

  it('strips Slack mentions from a message envelope; its app_mention twin is handed off with the same provider event id', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const slackBody = (eventType: 'app_mention' | 'message', eventId: string) =>
      JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: eventId,
        event: {
          type: eventType,
          user: 'U123',
          channel: 'C123',
          text: '<@UAPP> hello',
          ts: '1710000999.000002',
        },
      })
    const headers = {
      'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
      'x-slack-signature': 'v0=signature',
    }

    const first = await postWebhook(
      baseConfig,
      'slack',
      slackBody('message', 'Ev-message-dedupe-first'),
      headers,
      SLACK_TARGET_ID
    )
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(Object),
        expect.objectContaining({
          content: 'hello',
          providerEventId: 'slack:T123:C123:1710000999.000002',
        }),
        true,
        expect.any(Number)
      )
    })
    const second = await postWebhook(
      baseConfig,
      'slack',
      slackBody('app_mention', 'Ev-app-mention-dedupe-second'),
      headers,
      SLACK_TARGET_ID
    )

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(second).toEqual({ status: 200, body: { ok: true } })
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledTimes(2)
    })
    expect(vi.mocked(handoffSlackMessageToChannelReader).mock.calls[1]![2]).toMatchObject({
      providerEventId: 'slack:T123:C123:1710000999.000002',
    })
  })

  it('passes Slack thread context to channel-reader for app mentions', async () => {
    vi.mocked(verifySlackTargetSignature).mockImplementationOnce(
      slackTargetAnswer({
        ok: true,
        hostRef: 'sandbox-recipes/figure-d-recipe',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: true,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-message-2',
      event: {
        type: 'app_mention',
        user: 'U123',
        channel: 'C123',
        text: '<@UAPP> hello again',
        ts: '1710000001.000001',
      },
    })
    const timestamp = `${Math.floor(Date.now() / 1000)}`

    const response = await postWebhook(
      baseConfig,
      'slack',
      body,
      {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': 'v0=signature',
      },
      SLACK_TARGET_ID
    )

    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(handoffSlackMessageToChannelReader).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: 'channels/slack-app',
          replyInThreads: true,
        }),
        expect.objectContaining({
          content: 'hello again',
          providerChannelId: 'C123',
          providerEventId: 'slack:T123:C123:1710000001.000001',
          providerMessageTs: '1710000001.000001',
          threadTs: null,
        }),
        true,
        expect.any(Number)
      )
    })
  })

  describe('Slack and Teams decision feedback', () => {
    const SLACK_APPROVAL_TS = '1710000000.000001'

    function slackAction(options: {
      decision?: 'approve' | 'deny'
      user?: string
      eventId: string
      feedback?: boolean
      approvalId?: string
      /** The approval message is itself a reply in this Slack thread. */
      threadTs?: string
    }): string {
      return JSON.stringify({
        type: 'block_actions',
        actions: [
          { value: `${options.decision ?? 'approve'}:${options.approvalId ?? APPROVAL_ID}` },
        ],
        user: { id: options.user ?? 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        ...(options.feedback === false ? {} : { container: { message_ts: SLACK_APPROVAL_TS } }),
        ...(options.threadTs
          ? { message: { ts: SLACK_APPROVAL_TS, thread_ts: options.threadTs } }
          : {}),
        trigger_id: options.eventId,
      })
    }

    /** The Slack target verification answer, with or without `replyInThreads`. */
    function slackTargetReplies(replyInThreads: boolean | undefined): void {
      vi.mocked(verifySlackTargetSignature).mockImplementation(
        slackTargetAnswer({
          ok: true,
          hostRef: 'sandbox-recipes/figure-d-recipe',
          communicationChannelRef: 'channels/slack-app',
          providerWorkspaceId: 'T123',
          channelName: 'slack-app',
          channelNamespace: 'channels',
          ...(replyInThreads === undefined ? {} : { replyInThreads }),
        })
      )
    }

    function slackSendThreads(): Array<string | null | undefined> {
      return vi
        .mocked(sendSlackTargetMessage)
        .mock.calls.map(call => (call[1] as { threadTs?: string | null }).threadTs)
    }

    async function postSlack(body: string): Promise<{ status: number; body: unknown }> {
      return postWebhook(
        baseConfig,
        'slack',
        body,
        {
          'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
          'x-slack-signature': 'v0=signature',
        },
        SLACK_TARGET_ID
      )
    }

    function teamsAction(
      eventId: string,
      options: { decision?: 'approve' | 'deny'; user?: string } = {}
    ): string {
      const decision = options.decision ?? 'approve'
      return JSON.stringify({
        type: 'message',
        id: eventId,
        text: decision === 'deny' ? 'Deny' : 'Approve',
        value: {
          action:
            `${decision}:${APPROVAL_ID}:sandbox-recipes/research-summary-workflow:` +
            '0123456789abcdef',
        },
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: options.user ?? 'teams-user-1' },
        conversation: {
          id: '19:channel-1@thread.tacv2;messageid=root-post-1',
          conversationType: 'channel',
          tenantId: 'tenant-1',
        },
        channelData: {
          tenant: { id: 'tenant-1' },
          channel: { id: '19:channel-1@thread.tacv2' },
        },
      })
    }

    /** Lets the background promise chains settle without moving fake time. */
    async function settle(): Promise<void> {
      for (let round = 0; round < 3; round += 1) {
        await new Promise(resolve => setImmediate(resolve))
      }
    }

    function threadTexts(): string[] {
      return vi
        .mocked(sendSlackTargetMessage)
        .mock.calls.map(call => (call[1] as { text: string }).text)
    }

    function slackUpdateTexts(): string[] {
      return vi
        .mocked(updateSlackTargetMessage)
        .mock.calls.map(call => (call[1] as { text: string }).text)
    }

    function teamsUpdateTexts(): string[] {
      return vi
        .mocked(updateTeamsTargetMessage)
        .mock.calls.map(call => (call[1] as { text: string }).text)
    }

    /**
     * The texts of the Teams notices. Every call is checked for its exact
     * arguments: the ids from the webhook payload and no threading flag
     * (control-api decides the placement). The press names no card in `replyToId`,
     * so its source id is empty.
     */
    function teamsSendTexts(): string[] {
      return vi.mocked(sendTeamsTargetMessage).mock.calls.map(call => {
        const params = call[1] as { text: string }
        expect(params).toEqual({
          targetId: TEAMS_TARGET_ID,
          conversationId: '19:channel-1@thread.tacv2',
          threadConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
          replyToId: 'root-post-1',
          sourceMessageId: '',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          text: params.text,
        })
        return params.text
      })
    }

    async function postTeams(body: string): Promise<{ status: number; body: unknown }> {
      return postWebhook(
        { ...baseConfig, enabledMedia: new Set(['teams']) },
        'teams',
        body,
        { authorization: 'Bearer teams-token' },
        TEAMS_TARGET_ID
      )
    }

    const media = [{ medium: 'slack' as const }, { medium: 'teams' as const }]

    beforeEach(() => {
      // Each scenario queues its own Host answers; none leaks into the next.
      // Any submit beyond the queued answers is answered as recorded, so a
      // decision sent again would rewrite the approval message.
      vi.mocked(submitMcpHostDecision).mockReset().mockResolvedValue({ ok: true })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('answers the webhook while fake timers are installed', async () => {
      const response = await postSlack(slackAction({ eventId: 'slack-fake-timer-probe' }))

      expect(response).toEqual({ status: 200, body: { ok: true } })
      await settle()
      expect(submitMcpHostDecision).toHaveBeenCalledOnce()
    })

    it.each([
      { medium: 'slack' as const, eventId: 'slack-first-403-stale' },
      { medium: 'teams' as const, eventId: 'teams-first-403-stale' },
    ])(
      'marks the approval stale when the consult answers approval_not_pending ($medium)',
      async ({ medium, eventId }) => {
        vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
          ok: false,
          status: 403,
          error: 'approval_not_pending',
        })

        if (medium === 'slack') await postSlack(slackAction({ eventId }))
        else await postTeams(teamsAction(eventId))
        await settle()

        expect(submitMcpHostDecision).toHaveBeenCalledOnce()
        if (medium === 'slack') {
          expect(slackUpdateTexts()).toEqual(['This workflow approval is no longer pending.'])
          expect(sendSlackTargetMessage).not.toHaveBeenCalled()
        } else {
          expect(teamsUpdateTexts()).toEqual(['This workflow approval is no longer pending.'])
          expect(sendTeamsTargetMessage).not.toHaveBeenCalled()
        }
      }
    )

    it('logs a refused Teams notice and leaves the card alone', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.mocked(sendTeamsTargetMessage).mockResolvedValue({
        ok: false,
        status: 404,
        error: 'not_found',
      })
      vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
        ok: false,
        status: 500,
        error: 'mcp_host_decision_failed_500',
      })

      const response = await postTeams(teamsAction('teams-send-refused'))
      await settle()

      expect(response).toEqual({ status: 200, body: { ok: true } })
      expect(teamsSendTexts()).toEqual([
        'I could not approve this workflow approval. Try again in a moment.',
      ])
      expect(teamsUpdateTexts()).toEqual([])
      const warnings = consoleWarn.mock.calls.map(call => JSON.parse(String(call[0])))
      expect(warnings).toContainEqual(
        expect.objectContaining({
          msg: 'teams decision feedback failed',
          action: 'send_failure',
          status: 404,
          error: 'not_found',
        })
      )
    })

    it.each([
      {
        name: 'a control-api refusal',
        result: { ok: false, status: 409, error: 'approval_requester_mismatch' },
        text: 'I could not approve this workflow approval. Try again in a moment.',
      },
      {
        name: 'a can-approve denial',
        result: { ok: false, status: 403, error: 'cross_bot_mismatch' },
        text: 'You are not allowed to decide this workflow approval from this Teams conversation.',
      },
    ])('keeps the Teams card when the decision gets $name', async ({ result, text }) => {
      vi.mocked(submitMcpHostDecision).mockResolvedValueOnce(result)

      await postTeams(teamsAction(`teams-first-${result.error}`))
      await settle()

      expect(submitMcpHostDecision).toHaveBeenCalledOnce()
      expect(teamsSendTexts()).toEqual([text])
      expect(updateTeamsTargetMessage).not.toHaveBeenCalled()
    })

    const denyClicks = [
      { medium: 'slack' as const, user: 'U123' },
      { medium: 'teams' as const, user: 'teams-user-1' },
    ]

    async function clickDeny(medium: 'slack' | 'teams', eventId: string): Promise<void> {
      if (medium === 'slack') await postSlack(slackAction({ eventId, decision: 'deny' }))
      else await postTeams(teamsAction(eventId, { decision: 'deny' }))
      await settle()
    }

    it.each(denyClicks)(
      'rewrites the approval message as denied when the Host records a Deny ($medium)',
      async ({ medium, user }) => {
        await clickDeny(medium, `${medium}-deny-recorded`)

        expect(submitMcpHostDecision).toHaveBeenCalledOnce()
        expect(vi.mocked(submitMcpHostDecision).mock.calls[0][1]).toMatchObject({
          providerUserId: user,
          decision: 'deny',
        })
        if (medium === 'slack') {
          expect(slackUpdateTexts()).toEqual(['Denied. Workflow approval recorded.'])
          expect(sendSlackTargetMessage).not.toHaveBeenCalled()
        } else {
          expect(teamsUpdateTexts()).toEqual(['Denied. Workflow approval recorded.'])
          expect(sendTeamsTargetMessage).not.toHaveBeenCalled()
        }
      }
    )

    it.each(denyClicks)(
      'reports a refused Deny with the deny wording and keeps the approval message ($medium)',
      async ({ medium, user }) => {
        vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
          ok: false,
          status: 409,
          error: 'approval_requester_mismatch',
        })

        await clickDeny(medium, `${medium}-deny-refused`)

        expect(submitMcpHostDecision).toHaveBeenCalledOnce()
        expect(vi.mocked(submitMcpHostDecision).mock.calls[0][1]).toMatchObject({
          providerUserId: user,
          decision: 'deny',
        })
        if (medium === 'slack') {
          expect(threadTexts()).toEqual([
            '<@U123> I could not deny this workflow approval. Try again in a moment.',
          ])
          expect(slackUpdateTexts()).toEqual([])
        } else {
          expect(teamsSendTexts()).toEqual([
            'I could not deny this workflow approval. Try again in a moment.',
          ])
          expect(teamsUpdateTexts()).toEqual([])
        }
      }
    )

    describe('Slack notice placement follows the thread and the reply-in-threads setting', () => {
      const placements = [
        { name: 'on', replyInThreads: true, threadTs: undefined, expected: SLACK_APPROVAL_TS },
        { name: 'off', replyInThreads: false, threadTs: undefined, expected: undefined },
        { name: 'unset', replyInThreads: undefined, threadTs: undefined, expected: undefined },
        {
          name: 'on, approval message in a thread',
          replyInThreads: true,
          threadTs: '1709999999.000009',
          expected: '1709999999.000009',
        },
        {
          name: 'off, approval message in a thread',
          replyInThreads: false,
          threadTs: '1709999999.000009',
          expected: '1709999999.000009',
        },
      ]

      it.each(placements)(
        'places the failure notice with the setting $name',
        async ({ name, replyInThreads, threadTs, expected }) => {
          slackTargetReplies(replyInThreads)
          vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
            ok: false,
            status: 504,
            error: 'mcp_host_unavailable',
          })

          await postSlack(slackAction({ eventId: `slack-placement-failure-${name}`, threadTs }))
          await settle()

          expect(threadTexts()).toEqual([
            '<@U123> I could not approve this workflow approval. Try again in a moment.',
          ])
          expect(slackSendThreads()).toEqual([expected])
        }
      )
    })

    it('sends no message for a refused Slack decision without feedback context', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.mocked(submitMcpHostDecision).mockResolvedValueOnce({
        ok: false,
        status: 500,
        error: 'mcp_host_decision_failed_500',
      })

      await postSlack(slackAction({ eventId: 'slack-no-feedback', feedback: false }))
      await settle()
      await vi.advanceTimersByTimeAsync(120_000)
      await settle()

      // Witness: the decision was submitted once and its refusal was logged.
      expect(submitMcpHostDecision).toHaveBeenCalledOnce()
      const warnings = consoleWarn.mock.calls.map(call => JSON.parse(String(call[0])))
      expect(warnings).toContainEqual(
        expect.objectContaining({
          msg: 'provider decision submission failed after acknowledgement',
          medium: 'slack',
          status: 500,
          error: 'mcp_host_decision_failed_500',
        })
      )
      expect(sendSlackTargetMessage).not.toHaveBeenCalled()
      expect(updateSlackTargetMessage).not.toHaveBeenCalled()
      expect(sendTeamsTargetMessage).not.toHaveBeenCalled()
      expect(updateTeamsTargetMessage).not.toHaveBeenCalled()
    })

    describe('synchronous answers to an older Host admission refusal', () => {
      const HOST_REF = 'sandbox-recipes/figure-d-recipe'

      /**
       * A Host stub that answers every request with the admission refusal an
       * older MCP Host sent: status 429, its error code, and a wait in the body
       * and in Retry-After. The real client reads it; the reader relays it as
       * a generic failure.
       */
      async function startRefusingHost(): Promise<{
        baseUrl: string
        requests: string[]
        close: () => Promise<void>
      }> {
        const requests: string[] = []
        const host = createHttpServer((req, res) => {
          requests.push(`${req.method} ${req.url}`)
          req.resume()
          req.on('end', () => {
            res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' })
            res.end(
              JSON.stringify({ error: 'runtime_service_admission_limited', retryAfterSeconds: 7 })
            )
          })
        })
        await new Promise<void>(resolve => host.listen(0, '127.0.0.1', resolve))
        const { port } = host.address() as AddressInfo
        return {
          baseUrl: `http://127.0.0.1:${port}`,
          requests,
          close: () => new Promise<void>(resolve => host.close(() => resolve())),
        }
      }

      async function postTelegram(cfg: ReaderConfig, payload: unknown): Promise<Response> {
        const server = createServer({ ...cfg, telegramWebhookSecret: 'telegram-secret' })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as AddressInfo
        try {
          const response = await fetch(`http://127.0.0.1:${port}/webhooks/telegram`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-telegram-bot-api-secret-token': 'telegram-secret',
            },
            body: JSON.stringify(payload),
          })
          await response.clone().arrayBuffer()
          return response
        } finally {
          await new Promise<void>(resolve => server.close(() => resolve()))
        }
      }

      async function actualMcpHostClient() {
        return vi.importActual<typeof import('../src/mcpHostClient.js')>('../src/mcpHostClient.js')
      }

      it('relays a synchronous decision refused with 429 without Retry-After', async () => {
        const host = await startRefusingHost()
        const actual = await actualMcpHostClient()
        vi.mocked(submitMcpHostDecision).mockImplementationOnce(actual.submitMcpHostDecision)
        try {
          const response = await postTelegram(
            { ...baseConfig, mcpHostTargets: [{ hostRef: HOST_REF, baseUrl: host.baseUrl }] },
            {
              callback_query: {
                id: 'tg-host-429',
                data: `approve:${APPROVAL_ID}:${HOST_REF}`,
                from: { id: 123 },
                message: { chat: { id: 456 } },
              },
            }
          )

          expect(response.status).toBe(429)
          expect(response.headers.get('retry-after')).toBeNull()
          expect(await response.json()).toEqual({
            ok: false,
            error: 'runtime_service_admission_limited',
          })
        } finally {
          await host.close()
        }
        // Witness: the reader asked the Host stub exactly once.
        expect(host.requests).toEqual(['POST /v1/runtime/workflow-approvals/decide'])
      })

      it('relays a synchronous enrollment refused with 429 without Retry-After', async () => {
        const host = await startRefusingHost()
        const actual = await actualMcpHostClient()
        vi.mocked(submitMcpHostEnrollment).mockImplementationOnce(actual.submitMcpHostEnrollment)
        // The Telegram enrollment carries no channel ref; the client asks
        // control-api for it before it calls the Host.
        vi.mocked(resolveCommunicationChannelRef).mockResolvedValueOnce({
          ok: true,
          communicationChannelRef: 'channels/telegram-bot',
        })
        try {
          const response = await postTelegram(
            { ...baseConfig, mcpHostRef: HOST_REF, mcpHostBaseUrl: host.baseUrl },
            {
              message: {
                text: '/start nonce_1234567890123456',
                from: { id: 123 },
                chat: { id: 456 },
              },
            }
          )

          expect(response.status).toBe(429)
          expect(response.headers.get('retry-after')).toBeNull()
          expect(await response.json()).toEqual({
            ok: false,
            error: 'runtime_service_admission_limited',
          })
        } finally {
          await host.close()
        }
        // Witness: the reader asked the Host stub exactly once.
        expect(resolveCommunicationChannelRef).toHaveBeenCalledOnce()
        expect(host.requests).toEqual([
          'POST /v1/runtime/workflow-approval-mediums/link-sessions/confirm',
        ])
      })
    })
  })
})

// These tests run the real control-api and channel-reader clients against fake
// servers, so they see the verify-signature answer and the hand-off body on the wire.
describe('Slack bot identity, mentions and per-channel admission', () => {
  const TARGET_A: FakeSlackTarget = {
    targetId: 'slack:bot-a',
    hostRef: 'host-a',
    namespace: 'channels',
    name: 'slack-a',
    botUserId: BOT_A_USER_ID,
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned: true,
  }
  const TARGET_B: FakeSlackTarget = {
    targetId: 'slack:bot-b',
    hostRef: 'host-b',
    namespace: 'channels',
    name: 'slack-b',
    botUserId: BOT_B_USER_ID,
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned: true,
  }
  // Bot A's app on a channel whose stored option is false (not read, R41), answered as a
  // thread bot A follows alone: it answers every reply in that thread (R13).
  const TARGET_A_OPEN: FakeSlackTarget = {
    targetId: 'slack:bot-a-open',
    hostRef: 'host-a-open',
    namespace: 'channels',
    name: 'slack-a-open',
    botUserId: BOT_A_USER_ID,
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned: false,
    threadState: 'sole',
  }
  // A second target id that control-api resolves to TARGET_A_OPEN's channel: another URL
  // spelling of the same channel.
  const TARGET_A_OPEN_ALIAS: FakeSlackTarget = {
    ...TARGET_A_OPEN,
    targetId: 'slack:bot-a-open-alias',
  }
  // Bot B's app, answered as a thread bot B follows alone (R13).
  const TARGET_B_OPEN: FakeSlackTarget = {
    targetId: 'slack:bot-b-open',
    hostRef: 'host-b-open',
    namespace: 'channels',
    name: 'slack-b-open',
    botUserId: BOT_B_USER_ID,
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned: false,
    threadState: 'sole',
  }
  // A control-api older than the reader: it answers without the thread state (R78).
  const TARGET_A_OLD_CONTROL_API: FakeSlackTarget = {
    ...TARGET_A,
    targetId: 'slack:bot-a-old-control-api',
    hostRef: 'host-a-old-control-api',
    name: 'slack-a-old-control-api',
    threadState: 'omitted',
  }
  // The root of the thread the "open" targets follow alone.
  const OPEN_THREAD_TS = '1799999999.000100'
  // A target whose control-api answers without a bot user id (an older control-api).
  const TARGET_NO_ID: FakeSlackTarget = {
    targetId: 'slack:bot-no-id',
    hostRef: 'host-no-id',
    namespace: 'channels',
    name: 'slack-no-id',
    botUserId: 'UNUSED',
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned: true,
  }
  // Bot A's app on a target whose bot token is missing: control-api answers 409 to a
  // request that asks for the bot identity, and 200 to one that does not.
  const TARGET_A_NO_TOKEN: FakeSlackTarget = {
    ...TARGET_A,
    targetId: 'slack:bot-a-no-token',
    hostRef: 'host-a-no-token',
    name: 'slack-a-no-token',
  }
  // Bot A's app on a target whose bot identity check fails, then passes: the test sets
  // its identity answer per delivery.
  const TARGET_A_RETRY: FakeSlackTarget = {
    ...TARGET_A,
    targetId: 'slack:bot-a-retry',
    hostRef: 'host-a-retry',
    name: 'slack-a-retry',
  }
  // A target whose signing secret does not match: control-api answers 401.
  const TARGET_A_BAD_SIGNATURE: FakeSlackTarget = {
    ...TARGET_A,
    targetId: 'slack:bot-a-bad-signature',
    hostRef: 'host-a-bad-signature',
    name: 'slack-a-bad-signature',
  }
  const TEAMS_ONE: FakeTeamsTarget = {
    targetId: 'teams:bot-one',
    hostRef: 'host-teams-one',
    namespace: 'channels',
    name: 'teams-one',
    providerWorkspaceId: 'tenant-1',
    replyOnlyWhenMentioned: true,
    appId: 'teams-app-one',
  }
  // A second target id that control-api resolves to TEAMS_ONE's channel.
  const TEAMS_ONE_ALIAS: FakeTeamsTarget = {
    ...TEAMS_ONE,
    targetId: 'teams:bot-one-alias',
  }
  const TEAMS_TWO: FakeTeamsTarget = {
    ...TEAMS_ONE,
    targetId: 'teams:bot-two',
    hostRef: 'host-teams-two',
    name: 'teams-two',
    appId: 'teams-app-two',
  }
  // Bot A of the BUG-344 share fixtures, answered as a thread it follows alone. The
  // captures are top-level posts without a mention, which no target admits (R3); a test
  // delivers them as replies in that thread (`inOpenThread`).
  const TARGET_CAPTURE_A_OPEN: FakeSlackTarget = {
    targetId: 'slack:capture-a-open',
    hostRef: 'host-capture-a-open',
    namespace: 'channels',
    name: 'slack-capture-a-open',
    botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
    providerWorkspaceId: SHARE_CAPTURE_TEAM_ID,
    replyOnlyWhenMentioned: false,
    threadState: 'sole',
  }

  /** A captured delivery, unchanged but for a `thread_ts`: a reply in the open thread. */
  function inOpenThread(payload: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return {
      ...payload,
      event: { ...(payload.event as Record<string, unknown>), thread_ts: OPEN_THREAD_TS },
    }
  }
  // The target of the shared verify-signature request fixtures (control-api's
  // `verify-signature-slack-request-body-*.json`): their bot, team and signature.
  const TARGET_FIXTURE_A: FakeSlackTarget = {
    targetId: 'slack:target-a',
    hostRef: 'agent-a',
    namespace: 'channels',
    name: 'slack-app',
    botUserId: 'U0FIXTUREA',
    providerWorkspaceId: 'T0FIXTURE1',
  }
  // A target whose control-api answers 200 without a host ref.
  const TARGET_NO_HOST_REF: FakeSlackTarget = {
    ...TARGET_A,
    targetId: 'slack:bot-a-no-host-ref',
    hostRef: 'host-a-no-host-ref',
    name: 'slack-a-no-host-ref',
  }
  // A Teams target whose control-api answers 200 without the ref and the app id.
  const TEAMS_NO_REF: FakeTeamsTarget = {
    ...TEAMS_ONE,
    targetId: 'teams:bot-no-ref',
    hostRef: 'host-teams-no-ref',
    name: 'teams-no-ref',
  }

  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let cfg: ReaderConfig
  let tsSequence = 0

  function nextTs(): string {
    tsSequence += 1
    return `1800000${String(tsSequence).padStart(3, '0')}.000100`
  }

  async function deliverSlack(
    target: FakeSlackTarget,
    payload: Record<string, unknown>
  ): Promise<{ status: number; body: unknown }> {
    return postWebhook(
      cfg,
      'slack',
      JSON.stringify(payload),
      {
        'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
        'x-slack-signature': 'v0=fake-signature',
      },
      target.targetId
    )
  }

  async function deliverHuman(
    target: FakeSlackTarget,
    eventType: SlackEventType,
    text: string,
    ts: string,
    channel?: string
  ): Promise<{ status: number; body: unknown }> {
    return deliverSlack(target, slackHumanEvent({ eventType, text, ts, channel }))
  }

  function handoffsTo(target: { hostRef: string }): RecordedHandoff[] {
    return channelReader.handoffs.filter(handoff => handoff.host === target.hostRef)
  }

  function verifyCallsFor(target: { targetId: string }): number {
    return controlApi.slackVerifyCalls.filter(targetId => targetId === target.targetId).length
  }

  function verifyRequestsFor(target: { targetId: string }): RecordedSlackVerify[] {
    return controlApi.slackVerifyRequests.filter(request => request.targetId === target.targetId)
  }

  /** A signed interactive callback, form-encoded as Slack sends it. */
  async function postSlackForm(
    target: FakeSlackTarget,
    payload: Record<string, unknown>
  ): Promise<{ status: number; body: unknown }> {
    return postWebhook(
      cfg,
      'slack',
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
      {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
        'x-slack-signature': 'v0=fake-signature',
      },
      target.targetId
    )
  }

  beforeAll(async () => {
    // The module cache still holds the instance of the last test that took its own.
    vi.resetModules()
    ;({ createServer } = await import('../src/server.js'))
    ;({
      handoffSlackEnrollmentToChannelReader,
      handoffSlackMessageToChannelReader,
      handoffTeamsMessageToChannelReader,
    } = await import('../src/channelReaderClient.js'))
    ;({
      recordTeamsThreadParticipation,
      resolveTeamsTarget,
      sendSlackTargetMessage,
      updateSlackTargetMessage,
      verifySlackTargetSignature,
    } = await import('../src/controlApiClient.js'))
    ;({ submitMcpHostDecision } = await import('../src/mcpHostClient.js'))
    ;({ verifyTeamsAuthorization } = await import('../src/teamsAuth.js'))
    controlApi = await startFakeControlApi({
      slackTargets: [
        TARGET_A,
        TARGET_B,
        TARGET_A_OPEN,
        TARGET_B_OPEN,
        TARGET_NO_ID,
        TARGET_A_NO_TOKEN,
        TARGET_A_RETRY,
        TARGET_A_BAD_SIGNATURE,
        TARGET_A_OPEN_ALIAS,
        TARGET_NO_HOST_REF,
        TARGET_A_OLD_CONTROL_API,
        TARGET_CAPTURE_A_OPEN,
        TARGET_FIXTURE_A,
      ],
      teamsTargets: [TEAMS_ONE, TEAMS_TWO, TEAMS_ONE_ALIAS, TEAMS_NO_REF],
    })
    controlApi.setSlackVerifyResponse(TARGET_NO_HOST_REF.targetId, {
      status: 200,
      body: { ...slackVerifySuccessBody(TARGET_NO_HOST_REF, 'required'), hostRef: '' },
    })
    controlApi.setTeamsResolveResponse(TEAMS_NO_REF.targetId, {
      status: 200,
      body: {
        ok: true,
        hostRef: TEAMS_NO_REF.hostRef,
        providerWorkspaceId: TEAMS_NO_REF.providerWorkspaceId,
        tenantId: TEAMS_NO_REF.providerWorkspaceId,
        replyOnlyWhenMentioned: TEAMS_NO_REF.replyOnlyWhenMentioned,
        channelName: TEAMS_NO_REF.name,
        channelNamespace: TEAMS_NO_REF.namespace,
      },
    })
    controlApi.setSlackIdentityResponse(TARGET_A_NO_TOKEN.targetId, {
      status: 409,
      body: { error: 'slack_bot_token_missing' },
    })
    controlApi.setSlackVerifyResponse(TARGET_A_BAD_SIGNATURE.targetId, {
      status: 401,
      body: { error: 'invalid_provider_signature' },
    })
    channelReader = await startFakeChannelReader()
    cfg = {
      ...baseConfig,
      enabledMedia: new Set(['slack', 'teams']),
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

  beforeEach(async () => {
    vi.clearAllMocks()
    const actualControlApi = await vi.importActual<typeof import('../src/controlApiClient.js')>(
      '../src/controlApiClient.js'
    )
    const actualChannelReader = await vi.importActual<
      typeof import('../src/channelReaderClient.js')
    >('../src/channelReaderClient.js')
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      actualControlApi.verifySlackTargetSignature
    )
    vi.mocked(resolveTeamsTarget).mockImplementation(actualControlApi.resolveTeamsTarget)
    vi.mocked(recordTeamsThreadParticipation).mockImplementation(
      actualControlApi.recordTeamsThreadParticipation
    )
    vi.mocked(handoffSlackMessageToChannelReader).mockImplementation(
      actualChannelReader.handoffSlackMessageToChannelReader
    )
    vi.mocked(handoffSlackEnrollmentToChannelReader).mockImplementation(
      actualChannelReader.handoffSlackEnrollmentToChannelReader
    )
    vi.mocked(handoffTeamsMessageToChannelReader).mockImplementation(
      actualChannelReader.handoffTeamsMessageToChannelReader
    )
    vi.mocked(verifyTeamsAuthorization).mockResolvedValue({ ok: true })
    controlApi.slackVerifyCalls.length = 0
    controlApi.slackVerifyRequests.length = 0
    controlApi.teamsResolveCalls.length = 0
    channelReader.handoffs.length = 0
    controlApi.setSlackVerifyResponse(TARGET_NO_ID.targetId, {
      status: 200,
      body: (({ botUserId: _omitted, ...rest }) => rest)({
        ok: true,
        hostRef: TARGET_NO_ID.hostRef,
        communicationChannelRef: `${TARGET_NO_ID.namespace}/${TARGET_NO_ID.name}`,
        providerWorkspaceId: SLACK_TEAM_ID,
        replyOnlyWhenMentioned: true,
        replyInThreads: false,
        channelName: TARGET_NO_ID.name,
        channelNamespace: TARGET_NO_ID.namespace,
        botUserId: '',
      }),
    })
  })

  it('a verify-signature answer without botUserId is a 502 to Slack and nothing is handed off', async () => {
    const ts = nextTs()
    const refused = await deliverHuman(TARGET_NO_ID, 'message', `${mention(BOT_A_USER_ID)} hi`, ts)
    expect(refused).toEqual({ status: 502, body: { error: 'slack_bot_user_id_missing' } })
    expect(verifyCallsFor(TARGET_NO_ID)).toBe(1)

    // Positive control: the same message at a target whose answer carries the id.
    const accepted = await deliverHuman(TARGET_A, 'message', `${mention(BOT_A_USER_ID)} hi`, ts)
    expect(accepted).toEqual({ status: 200, body: { ok: true } })
    await waitForHandoffs(channelReader, 1)
    expect(channelReader.handoffs).toHaveLength(1)
    expect(channelReader.handoffs[0]!.host).toBe(TARGET_A.hostRef)
  })

  it('a verify-signature 200 without a host ref is a 502 to Slack and nothing is handed off', async () => {
    const ts = nextTs()
    const refused = await deliverHuman(
      TARGET_NO_HOST_REF,
      'message',
      `${mention(BOT_A_USER_ID)} hi`,
      ts
    )
    expect(refused).toEqual({ status: 502, body: { error: 'control_api_target_incomplete' } })
    expect(verifyCallsFor(TARGET_NO_HOST_REF)).toBe(1)

    // Positive control: the same message at a target whose answer is complete.
    const accepted = await deliverHuman(TARGET_A, 'message', `${mention(BOT_A_USER_ID)} hi`, ts)
    expect(accepted).toEqual({ status: 200, body: { ok: true } })
    await waitForHandoffs(channelReader, 1)
    expect(channelReader.handoffs).toHaveLength(1)
    expect(channelReader.handoffs[0]!.host).toBe(TARGET_A.hostRef)
  })

  it('a Teams resolve 200 without the ref and the app id is a 502 channel_ref_missing', async () => {
    const body = JSON.stringify({
      type: 'message',
      id: 'teams-activity-no-ref-1',
      text: '<at>one</at> status please',
      recipient: { id: TEAMS_ACTIVITY.botId },
      entities: [teamsMention(TEAMS_ACTIVITY.botId, 'one')],
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      replyToId: 'root-post-1',
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })
    const headers = { authorization: 'Bearer teams-fake-token' }

    const refused = await postWebhook(cfg, 'teams', body, headers, TEAMS_NO_REF.targetId)
    expect(refused).toEqual({ status: 502, body: { error: 'channel_ref_missing' } })
    expect(controlApi.teamsResolveCalls).toEqual([TEAMS_NO_REF.targetId])
    expect(verifyTeamsAuthorization).not.toHaveBeenCalled()

    // Positive control: the same activity at a target whose answer is complete.
    const accepted = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE.targetId)
    expect(accepted).toEqual({ status: 200, body: { ok: true } })
    expect(verifyTeamsAuthorization).toHaveBeenCalledOnce()
    await waitForHandoffs(channelReader, 1)
    expect(channelReader.handoffs).toHaveLength(1)
    expect(channelReader.handoffs[0]!.host).toBe(TEAMS_ONE.hostRef)
  })

  it('two Teams targets receive one activity id', async () => {
    const botOne = `${TEAMS_ACTIVITY.botId}-one`
    const botTwo = `${TEAMS_ACTIVITY.botId}-two`
    // Teams sends each mentioned bot its own copy, with that bot as the recipient.
    const activityFor = (recipientId: string) =>
      JSON.stringify({
        type: 'message',
        id: 'teams-activity-shared-1',
        text: '<at>one</at> <at>two</at> status please',
        recipient: { id: recipientId },
        entities: [teamsMention(botOne, 'one'), teamsMention(botTwo, 'two')],
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: '19:channel-1@thread.tacv2',
          conversationType: 'channel',
          tenantId: 'tenant-1',
        },
        replyToId: 'root-post-1',
        channelData: {
          tenant: { id: 'tenant-1' },
          channel: { id: '19:channel-1@thread.tacv2' },
        },
      })
    const bodyOne = activityFor(botOne)
    const headers = { authorization: 'Bearer teams-fake-token' }

    const first = await postWebhook(cfg, 'teams', bodyOne, headers, TEAMS_ONE.targetId)
    const second = await postWebhook(
      cfg,
      'teams',
      activityFor(botTwo),
      headers,
      TEAMS_TWO.targetId
    )
    // A retry to the first target is still dropped as a duplicate.
    const retry = await postWebhook(cfg, 'teams', bodyOne, headers, TEAMS_ONE.targetId)

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(second).toEqual({ status: 200, body: { ok: true } })
    expect(retry).toEqual({ status: 200, body: { ok: true, ignored: true } })
    const handoffs = await waitForHandoffs(channelReader, 2)
    expect(handoffs).toHaveLength(2)
    expect(handoffs.map(handoff => handoff.body.providerTarget)).toEqual([
      {
        hostRef: TEAMS_ONE.hostRef,
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-one',
      },
      {
        hostRef: TEAMS_TWO.hostRef,
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-two',
      },
    ])
    expect(handoffs.map(handoff => handoff.body.providerEventId)).toEqual([
      'teams:tenant-1:19:channel-1@thread.tacv2:teams-activity-shared-1',
      'teams:tenant-1:19:channel-1@thread.tacv2:teams-activity-shared-1',
    ])
    expect(controlApi.teamsResolveCalls).toEqual([
      TEAMS_ONE.targetId,
      TEAMS_TWO.targetId,
      TEAMS_ONE.targetId,
    ])
  })

  // S19 (pr01-slack-accept-mark R6, R34; S-b): the reader keeps no Slack dedupe state, so
  // an event delivered again through another URL of the same channel is handed off, and
  // channel-reader's accept mark (keyed by the channel) decides it. A delivery to another
  // channel is never blocked by the first.
  it('an event delivered again through another URL of the same channel is handed off', async () => {
    const payload = slackHumanEvent({
      eventType: 'message',
      text: 'status of the alias build please',
      ts: nextTs(),
      threadTs: OPEN_THREAD_TS,
    })

    const first = await deliverSlack(TARGET_A_OPEN, payload)
    const alias = await deliverSlack(TARGET_A_OPEN_ALIAS, payload)
    const otherChannel = await deliverSlack(TARGET_B_OPEN, payload)

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(alias).toEqual({ status: 200, body: { ok: true } })
    expect(otherChannel).toEqual({ status: 200, body: { ok: true } })
    expect(verifyCallsFor(TARGET_A_OPEN_ALIAS)).toBe(1)
    await waitForHandoffs(channelReader, 3)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(channelReader.handoffs.map(handoff => handoff.host)).toEqual([
      TARGET_A_OPEN.hostRef,
      TARGET_A_OPEN_ALIAS.hostRef,
      TARGET_B_OPEN.hostRef,
    ])
    expect(channelReader.handoffs.map(handoff => handoff.body.providerTarget)).toEqual([
      expect.objectContaining({ communicationChannelName: TARGET_A_OPEN.name }),
      expect.objectContaining({ communicationChannelName: TARGET_A_OPEN.name }),
      expect.objectContaining({ communicationChannelName: TARGET_B_OPEN.name }),
    ])
  })

  // S19b: the same rule for a Teams activity.
  it('a Teams activity delivered again through another URL of the same channel is ignored', async () => {
    const body = JSON.stringify({
      type: 'message',
      id: 'teams-activity-alias-1',
      text: '<at>one</at> status please',
      recipient: { id: TEAMS_ACTIVITY.botId },
      entities: [teamsMention(TEAMS_ACTIVITY.botId, 'one')],
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      replyToId: 'root-post-1',
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })
    const headers = { authorization: 'Bearer teams-fake-token' }

    const first = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE.targetId)
    const alias = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE_ALIAS.targetId)

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(alias).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(controlApi.teamsResolveCalls).toEqual([TEAMS_ONE.targetId, TEAMS_ONE_ALIAS.targetId])
    await waitForHandoffs(channelReader, 1)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(channelReader.handoffs).toHaveLength(1)
    expect(channelReader.handoffs[0]!.host).toBe(TEAMS_ONE.hostRef)
  })

  // S19c: each test delivers one event through the canonical and the alias URL of one
  // channel; the alias delivery reaches auth. A Teams site drops it by its dedupe; a Slack
  // site hands it off (pr01-slack-accept-mark X5), and channel-reader decides.
  async function calledOnce(mock: ReturnType<typeof vi.fn>): Promise<void> {
    await vi.waitFor(() => expect(mock).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(mock).toHaveBeenCalledTimes(1)
  }

  it('a Slack verify enrolment delivered again through another URL of the same channel is handed off', async () => {
    const payload = slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} verify 654321`,
      ts: nextTs(),
    })

    const first = await deliverSlack(TARGET_A_OPEN, payload)
    const alias = await deliverSlack(TARGET_A_OPEN_ALIAS, payload)

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(alias).toEqual({ status: 200, body: { ok: true } })
    expect(verifyCallsFor(TARGET_A_OPEN_ALIAS)).toBe(1)
    await vi.waitFor(() => expect(handoffSlackEnrollmentToChannelReader).toHaveBeenCalledTimes(2))
    expect(channelReader.handoffs.map(handoff => handoff.body.kind)).toEqual([
      'slack.enrollment',
      'slack.enrollment',
    ])
  })

  it('a Slack tool approval action delivered again through another URL of the same channel is handed off', async () => {
    const payload = {
      type: 'block_actions',
      trigger_id: 'trigger-alias-tool-1',
      user: { id: HUMAN_USER_ID },
      team: { id: SLACK_TEAM_ID },
      channel: { id: SLACK_CHANNEL_ID },
      message: { ts: '1800000999.000002', thread_ts: '1800000999.000001' },
      actions: [{ value: 'tool:d:aliasDedupeAct01' }],
    }

    const first = await postSlackForm(TARGET_A_OPEN, payload)
    const alias = await postSlackForm(TARGET_A_OPEN_ALIAS, payload)

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(alias).toEqual({ status: 200, body: { ok: true } })
    expect(verifyCallsFor(TARGET_A_OPEN_ALIAS)).toBe(1)
    await vi.waitFor(() => expect(handoffSlackMessageToChannelReader).toHaveBeenCalledTimes(2))
    const clicks = vi.mocked(handoffSlackMessageToChannelReader).mock.calls.map(call => call[2])
    expect(clicks).toEqual([
      expect.objectContaining({ content: 'tool:d:aliasDedupeAct01' }),
      expect.objectContaining({ content: 'tool:d:aliasDedupeAct01' }),
    ])
    expect(clicks[1]!.providerEventId).toBe(clicks[0]!.providerEventId)
  })

  it('a Teams file consent delivered again through another URL of the same channel is ignored', async () => {
    const { handoffTeamsFileConsentToChannelReader: fileConsentHandoff } =
      await import('../src/channelReaderClient.js')
    vi.mocked(fileConsentHandoff).mockResolvedValue({ ok: true })
    const body = JSON.stringify({
      type: 'invoke',
      name: 'fileConsent/invoke',
      id: 'consent-activity-alias-1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: 'personal-conversation-alias-1',
        conversationType: 'personal',
        tenantId: 'tenant-1',
      },
      channelData: { tenant: { id: 'tenant-1' } },
      value: {
        action: 'accept',
        context: { workflowRunId: WORKFLOW_RUN_ID, artifactName: 'result.pdf' },
        uploadInfo: {
          contentUrl: 'https://tenant.sharepoint.com/result.pdf',
          uploadUrl: 'https://tenant.sharepoint.com/upload-session',
          uniqueId: 'file-alias-1',
          name: 'result.pdf',
          fileType: 'pdf',
        },
      },
    })
    const headers = { authorization: 'Bearer teams-fake-token' }

    const first = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE.targetId)
    const alias = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE_ALIAS.targetId)

    expect(first.status).toBe(200)
    expect(alias).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(controlApi.teamsResolveCalls).toEqual([TEAMS_ONE.targetId, TEAMS_ONE_ALIAS.targetId])
    await calledOnce(vi.mocked(fileConsentHandoff))
    expect(vi.mocked(fileConsentHandoff).mock.calls[0]![2]).toMatchObject({
      action: 'accept',
      providerConversationId: 'personal-conversation-alias-1',
    })
  })

  it('a Teams verify enrolment delivered again through another URL of the same channel is ignored', async () => {
    const { handoffTeamsEnrollmentToChannelReader: enrollmentHandoff } =
      await import('../src/channelReaderClient.js')
    vi.mocked(enrollmentHandoff).mockResolvedValue({ ok: true })
    const body = JSON.stringify({
      type: 'message',
      id: 'teams-activity-alias-verify-1',
      text: '<at>one</at> verify 654321',
      recipient: { id: TEAMS_ACTIVITY.botId },
      entities: [teamsMention(TEAMS_ACTIVITY.botId, 'one')],
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      replyToId: 'root-post-1',
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })
    const headers = { authorization: 'Bearer teams-fake-token' }

    const first = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE.targetId)
    const alias = await postWebhook(cfg, 'teams', body, headers, TEAMS_ONE_ALIAS.targetId)

    expect(first.status).toBe(200)
    expect(alias).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(controlApi.teamsResolveCalls).toEqual([TEAMS_ONE.targetId, TEAMS_ONE_ALIAS.targetId])
    await calledOnce(vi.mocked(enrollmentHandoff))
    expect(vi.mocked(enrollmentHandoff).mock.calls[0]![2]).toMatchObject({ nonce: '654321' })
  })

  it.each([
    ['A first', 'A', 'B'],
    ['B first', 'B', 'A'],
  ])('two targets receive one message that mentions A (%s)', async (_name, first, second) => {
    const ts = nextTs()
    const text = `${mention(BOT_A_USER_ID)} hi`
    const targets: Record<string, FakeSlackTarget> = { A: TARGET_A, B: TARGET_B }
    const responses: Record<string, { status: number; body: unknown }> = {}
    responses[first] = await deliverHuman(targets[first]!, 'message', text, ts)
    responses[second] = await deliverHuman(targets[second]!, 'message', text, ts)

    expect(responses.A).toEqual({ status: 200, body: { ok: true } })
    expect(responses.B).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(controlApi.slackVerifyCalls).toHaveLength(2)
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'hi',
      mentionedTargetBot: true,
      providerTarget: {
        hostRef: TARGET_A.hostRef,
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'slack-a',
      },
    })
  })

  it.each([
    ['A first', 'A', 'B'],
    ['B first', 'B', 'A'],
  ])(
    'two targets that both admit one message each hand it off (%s)',
    async (_name, first, second) => {
      const ts = nextTs()
      const text = `${mention(BOT_A_USER_ID)} hi`
      // A reply in a thread B follows alone that mentions A: A admits it by its own
      // mention, B by its thread state, so the same event passes both gates.
      const targets: Record<string, FakeSlackTarget> = { A: TARGET_A, B: TARGET_B_OPEN }
      const payload = slackHumanEvent({ eventType: 'message', text, ts, threadTs: OPEN_THREAD_TS })
      const responses: Record<string, { status: number; body: unknown }> = {}
      responses[first] = await deliverSlack(targets[first]!, payload)
      responses[second] = await deliverSlack(targets[second]!, payload)

      expect(responses.A).toEqual({ status: 200, body: { ok: true } })
      expect(responses.B).toEqual({ status: 200, body: { ok: true } })
      expect(verifyCallsFor(TARGET_A)).toBe(1)
      expect(verifyCallsFor(TARGET_B_OPEN)).toBe(1)
      expect(controlApi.slackVerifyCalls).toHaveLength(2)
      const handoffs = await waitForHandoffs(channelReader, 2)
      expect(handoffs).toHaveLength(2)
      expect(handoffsTo(TARGET_A).map(handoff => handoff.body)).toEqual([
        expect.objectContaining({
          kind: 'slack.message',
          content: 'hi',
          mentionedTargetBot: true,
          providerTarget: {
            hostRef: TARGET_A.hostRef,
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'slack-a',
          },
        }),
      ])
      expect(handoffsTo(TARGET_B_OPEN).map(handoff => handoff.body)).toEqual([
        expect.objectContaining({
          kind: 'slack.message',
          content: text,
          mentionedTargetBot: false,
          providerTarget: {
            hostRef: TARGET_B_OPEN.hostRef,
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'slack-b-open',
          },
        }),
      ])
    }
  )

  it('a mention of another bot is ignored', async () => {
    const ignored = await deliverHuman(
      TARGET_B,
      'message',
      `${mention(BOT_A_USER_ID)} hi`,
      nextTs()
    )
    expect(ignored).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(verifyCallsFor(TARGET_B)).toBe(1)

    // Positive control: B's own mention is handed off by the same target.
    const control = await deliverHuman(
      TARGET_B,
      'message',
      `${mention(BOT_B_USER_ID)} hi`,
      nextTs()
    )
    expect(control).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TARGET_B.hostRef)
    expect(handoffs[0]!.body.content).toBe('hi')
  })

  // PR01 S19 (R69-R73, R77); pr01-slack-accept-mark X7: no Slack hand-off carries the
  // retry number (a message with or without the header, a click, an enrollment), and a
  // malformed header is still refused after verification, with no handoff.
  it('no Slack handoff carries the retry number', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const deliverCapture = (payload: Record<string, unknown>, retryNum?: string) =>
      postWebhook(
        cfg,
        'slack',
        JSON.stringify(payload),
        {
          'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
          'x-slack-signature': 'v0=fake-signature',
          ...(retryNum === undefined ? {} : { 'x-slack-retry-num': retryNum }),
        },
        TARGET_CAPTURE_A_OPEN.targetId
      )
    try {
      // R73: a sign, letters and a repeated header (Node joins it with ", ").
      const malformed = ['abc', '-1', '1, 2']
      for (const header of malformed) {
        expect(await deliverCapture(inOpenThread(CAPTURE_A_ORIGINAL), header)).toEqual({
          status: 400,
          body: { error: 'invalid_slack_retry_num' },
        })
      }
      // R69: the same event without the header is handed off.
      expect(await deliverCapture(inOpenThread(CAPTURE_A_ORIGINAL))).toEqual({
        status: 200,
        body: { ok: true },
      })
      // R70: a Slack retry number of 2.
      expect(await deliverCapture(inOpenThread(CAPTURE_A_SHARE_COMMENT_MESSAGE), '2')).toEqual({
        status: 200,
        body: { ok: true },
      })
      // R71: a click, which Slack never retries.
      const click = await postSlackForm(TARGET_A_OPEN, {
        type: 'block_actions',
        trigger_id: 'trigger-retry-num-1',
        user: { id: HUMAN_USER_ID },
        team: { id: SLACK_TEAM_ID },
        channel: { id: SLACK_CHANNEL_ID },
        message: { ts: '1800000998.000001' },
        actions: [{ value: 'tool:a:retryNumClick001' }],
      })
      expect(click).toEqual({ status: 200, body: { ok: true } })
      // R72: an enrollment, delivered with a retry number.
      const enrollmentTs = nextTs()
      const enrollment = await postWebhook(
        cfg,
        'slack',
        JSON.stringify(
          slackHumanEvent({
            eventType: 'message',
            text: `${mention(BOT_A_USER_ID)} verify 246810`,
            ts: enrollmentTs,
          })
        ),
        {
          'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
          'x-slack-signature': 'v0=fake-signature',
          'x-slack-retry-num': '1',
        },
        TARGET_A_OPEN.targetId
      )
      expect(enrollment).toEqual({ status: 200, body: { ok: true } })

      const handoffs = await waitForHandoffs(channelReader, 4)
      expect(handoffs).toHaveLength(4)
      // Every request was verified, so the 400s were answered after verification.
      expect(controlApi.slackVerifyCalls).toHaveLength(7)
      const captureEventId = (payload: Record<string, unknown>) =>
        handoffs.find(handoff =>
          String(handoff.body.providerEventId).endsWith(
            String((payload.event as Record<string, unknown>).client_msg_id)
          )
        )
      const originalBody = captureEventId(CAPTURE_A_ORIGINAL)?.body
      expect(originalBody).toMatchObject({ kind: 'slack.message', content: 'BUG-344 original' })
      expect(originalBody).not.toHaveProperty('slackRetryNum')
      const retriedBody = captureEventId(CAPTURE_A_SHARE_COMMENT_MESSAGE)?.body
      expect(retriedBody).toMatchObject({ kind: 'slack.message' })
      expect(retriedBody).not.toHaveProperty('slackRetryNum')
      const clickBody = handoffs.find(
        handoff => handoff.body.content === 'tool:a:retryNumClick001'
      )?.body
      expect(clickBody).toMatchObject({ kind: 'slack.message', mentionedTargetBot: false })
      expect(clickBody).not.toHaveProperty('slackRetryNum')
      const enrollmentBody = handoffs.find(
        handoff => handoff.body.kind === 'slack.enrollment'
      )?.body
      expect(enrollmentBody).toMatchObject({ nonce: '246810', providerMessageTs: enrollmentTs })
      expect(Object.keys(enrollmentBody ?? {}).sort()).toEqual(
        [
          'kind',
          'nonce',
          'providerUserId',
          'providerWorkspaceId',
          'providerChannelId',
          'providerChannelType',
          'providerChannelTitle',
          'providerEventId',
          'providerMessageTs',
          'responseThreadTs',
          'providerTarget',
        ].sort()
      )

      // One log line per malformed header, without the header value.
      const invalid = consoleWarn.mock.calls
        .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
        .filter(entry => entry.msg === 'slack_retry_num_invalid')
      expect(invalid).toHaveLength(malformed.length)
      for (const [index, entry] of invalid.entries()) {
        expect(Object.values(entry)).not.toContain(malformed[index])
        expect(entry.targetId).toBe(TARGET_CAPTURE_A_OPEN.targetId)
      }
    } finally {
      consoleWarn.mockRestore()
    }
  })

  // PR01 S9 (R24, R25): outside a DM a target takes an app_mention only when the text
  // mentions its own bot.
  it('app_mention without the target bot mention is ignored in a channel', async () => {
    const foreign = await deliverHuman(
      TARGET_A,
      'app_mention',
      `${mention(BOT_B_USER_ID)} status please`,
      nextTs()
    )
    expect(foreign).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(verifyCallsFor(TARGET_A)).toBe(1)

    const own = await deliverHuman(
      TARGET_A,
      'app_mention',
      `${mention(BOT_B_USER_ID)} ${mention(BOT_A_USER_ID)} status please`,
      nextTs()
    )
    const dm = await deliverHuman(
      TARGET_A,
      'app_mention',
      'status please',
      nextTs(),
      SLACK_DM_CHANNEL_ID
    )
    expect(own).toEqual({ status: 200, body: { ok: true } })
    expect(dm).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 2)
    // Liveness witness: the two accepted app_mentions of the same test were handed off,
    // and the foreign one was not.
    expect(handoffs).toHaveLength(2)
    expect(handoffs.map(handoff => handoff.body.providerChannelId)).toEqual([
      SLACK_CHANNEL_ID,
      SLACK_DM_CHANNEL_ID,
    ])
    expect(verifyCallsFor(TARGET_A)).toBe(3)
  })

  // R5: the bot's mention after a person's is the bot's own mention in any position;
  // both copies are handed off with one provider event id, and only a leading own mention
  // would be stripped, so the text is kept.
  it('a leading human mention is kept and the later bot mention admits both copies', async () => {
    const ts = nextTs()
    const text = `${mention(HUMAN_USER_ID)} ${mention(BOT_A_USER_ID)} hi`
    const message = await deliverHuman(TARGET_A, 'message', text, ts)
    expect(message).toEqual({ status: 200, body: { ok: true } })
    const appMention = await deliverHuman(TARGET_A, 'app_mention', text, ts)
    expect(appMention).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 2)
    expect(handoffs).toHaveLength(2)
    expect(handoffs.map(handoff => handoff.body.content)).toEqual([text, text])
    expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
    expect(verifyCallsFor(TARGET_A)).toBe(2)
  })

  it.each([
    ['message first', 'message', 'app_mention'],
    ['app_mention first', 'app_mention', 'message'],
  ] as const)(
    'message and app_mention of one event at one target (%s)',
    async (_name, firstType, secondType) => {
      const ts = nextTs()
      const text = `${mention(BOT_A_USER_ID)} hi`
      const first = await deliverHuman(TARGET_A, firstType, text, ts)
      const second = await deliverHuman(TARGET_A, secondType, text, ts)

      // pr01-slack-accept-mark R11 (X5): both envelopes are handed off with one provider
      // event id; channel-reader's accept mark runs one job.
      expect(first).toEqual({ status: 200, body: { ok: true } })
      expect(second).toEqual({ status: 200, body: { ok: true } })
      const handoffs = await waitForHandoffs(channelReader, 2)
      expect(handoffs).toHaveLength(2)
      expect(handoffs.map(handoff => handoff.body.content)).toEqual(['hi', 'hi'])
      expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
      expect(verifyCallsFor(TARGET_A)).toBe(2)
    }
  )

  it('a message that mentions two bots', async () => {
    const ts = nextTs()
    const text = `${mention(BOT_A_USER_ID)} ${mention(BOT_B_USER_ID)} hi`
    const results = [
      await deliverHuman(TARGET_A, 'message', text, ts),
      await deliverHuman(TARGET_B, 'message', text, ts),
      await deliverHuman(TARGET_A, 'app_mention', text, ts),
      await deliverHuman(TARGET_B, 'app_mention', text, ts),
    ]

    // R7: each bot admits both copies by its own mention, in any position; the app_mention
    // twins are handed off too (pr01-slack-accept-mark R11, X5). Only a leading own
    // mention is stripped.
    expect(results).toEqual([
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true } },
    ])
    await waitForHandoffs(channelReader, 4)
    expect(channelReader.handoffs).toHaveLength(4)
    expect(handoffsTo(TARGET_A).map(handoff => handoff.body.content)).toEqual([
      `${mention(BOT_B_USER_ID)} hi`,
      `${mention(BOT_B_USER_ID)} hi`,
    ])
    expect(handoffsTo(TARGET_B).map(handoff => handoff.body.content)).toEqual([text, text])
  })

  // R6, SF-10: the base answered this message at a target whose option was false. The
  // option is not read, and a top-level post is never admitted by the thread state.
  describe('opensThread per text class', () => {
    const BOT = mention(BOT_A_USER_ID)
    const OTHER = mention(BOT_B_USER_ID)
    const PERSON = mention('U0PERSON001')

    function human(text: string, eventType: SlackEventType = 'message'): Record<string, unknown> {
      return slackHumanEvent({ eventType, text, ts: nextTs() })
    }

    const ROWS: ReadonlyArray<readonly [string, () => Record<string, unknown>, boolean]> = [
      ['no id', () => human('hello there'), true],
      ['one id, a command', () => human(`${PERSON} /deny`), false],
      ['one id, a verify command', () => human(`${PERSON} verify 123456`), false],
      ['one id, other text', () => human(`${PERSON} hello`), true],
      ['two ids', () => human(`${BOT} ${OTHER} hi`), true],
      ['two ids around a command', () => human(`${BOT} ${OTHER} /approve`), true],
      ['the bot twice (R9)', () => human(`${BOT} ${BOT}`), true],
      ['a divergence-class command (R8)', () => human(`<@${BOT_B_USER_ID}|${BOT} /approve`), true],
      [
        'a divergence-class verify text (R8)',
        () => human(`<@${BOT_B_USER_ID}|${BOT} verify 123456`),
        true,
      ],
      ['a bare mention, message copy (R40)', () => human(BOT), true],
      ['a bare mention, app_mention copy (R40)', () => human(BOT, 'app_mention'), true],
      [
        'a bare mention as a thread reply (R41)',
        () =>
          slackHumanEvent({
            eventType: 'message',
            text: BOT,
            ts: nextTs(),
            threadTs: OPEN_THREAD_TS,
          }),
        true,
      ],
      ['a labelled bare mention (R42)', () => human(`<@${BOT_A_USER_ID}|bot-a>`), true],
      ['a bare mention with whitespace around it (R42)', () => human(`  ${BOT}  `), true],
      [
        'an edit to a bare mention (R48)',
        () => {
          const messageTs = nextTs()
          const editedTs = nextTs()
          return {
            type: 'event_callback',
            team_id: SLACK_TEAM_ID,
            event_id: `Ev-opens-thread-edit-${editedTs}`,
            event: {
              type: 'message',
              subtype: 'message_changed',
              hidden: true,
              channel: SLACK_CHANNEL_ID,
              ts: editedTs,
              event_ts: editedTs,
              // A person's edit: it carries `edited` and its text changed.
              message: {
                type: 'message',
                user: HUMAN_USER_ID,
                text: BOT,
                ts: messageTs,
                edited: { user: HUMAN_USER_ID, ts: editedTs },
              },
              previous_message: {
                type: 'message',
                user: HUMAN_USER_ID,
                text: `${BOT} before the edit`,
                ts: messageTs,
              },
            },
          }
        },
        true,
      ],
      ['another bot alone (R43)', () => human(OTHER), true],
      [
        'a mention and a file (R46)',
        () => ({
          type: 'event_callback',
          team_id: SLACK_TEAM_ID,
          event_id: `Ev-opens-thread-file-${nextTs()}`,
          event: {
            type: 'message',
            subtype: 'file_share',
            user: HUMAN_USER_ID,
            channel: SLACK_CHANNEL_ID,
            text: BOT,
            ts: nextTs(),
            files: [
              { id: 'F_OPENS_THREAD', name: 'doc.pdf', mimetype: 'application/pdf', size: 100 },
            ],
          },
        }),
        true,
      ],
      ['/approve (R44)', () => human('/approve'), false],
      ['the bot and /approve (R44)', () => human(`${BOT} /approve`), false],
      ['verify 123456 (R44)', () => human('verify 123456'), false],
      ['another id and verify 123456 (R44)', () => human(`${PERSON} verify 123456`), false],
    ]

    it.each(ROWS)('%s', async (_name, build, expected) => {
      const before = verifyRequestsFor(TARGET_A).length
      await deliverSlack(TARGET_A, build())
      const sent = verifyRequestsFor(TARGET_A).slice(before)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ botIdentity: 'required', opensThread: expected })
    })

    // The two bare-mention requests are the shared fixtures control-api reads (S15): the
    // body the reader sends to the verify route is deep-equal to each one. The fixtures
    // were captured once from this server; the test only reads them.
    it.each([
      ['verify-signature-slack-request-body-bare-mention.json', undefined],
      ['verify-signature-slack-request-body-bare-mention-reply.json', '1764500000.000100'],
    ] as const)('the bare-mention verify request equals %s', async (file, threadTs) => {
      const fixture = JSON.parse(
        readFileSync(new URL(`../../control-api/test/fixtures/${file}`, import.meta.url), 'utf8')
      ) as Record<string, unknown>
      const payload = {
        type: 'event_callback',
        team_id: 'T0FIXTURE1',
        event_id: threadTs ? 'Ev0FIXTUREBM2' : 'Ev0FIXTUREBM1',
        event: {
          type: 'app_mention',
          user: 'U0FIXTUREUSER',
          channel: 'C0FIXTURE1',
          text: '<@U0FIXTUREA>',
          ts: threadTs ? '1764500000.000300' : '1764500000.000200',
          ...(threadTs ? { thread_ts: threadTs } : {}),
        },
      }
      const verifyBodies: unknown[] = []
      const realFetch = globalThis.fetch
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).endsWith('/verify-signature'))
          verifyBodies.push(JSON.parse(String(init?.body)))
        return realFetch(input, init)
      })
      // The fixtures are signed at a fixed time, and the fake control-api refuses a
      // timestamp more than 300 s from now.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(1764500000 * 1000)
      try {
        await postWebhook(
          cfg,
          'slack',
          JSON.stringify(payload),
          {
            'x-slack-request-timestamp': '1764500000',
            'x-slack-signature': 'v0=fake-fixture-signature',
          },
          TARGET_FIXTURE_A.targetId
        )
      } finally {
        vi.useRealTimers()
        spy.mockRestore()
      }
      expect(verifyRequestsFor(TARGET_FIXTURE_A).at(-1)).toMatchObject({ opensThread: true })
      expect(verifyBodies).toEqual([fixture])
    })
  })

  it('a top-level message that names only another bot is refused at a sole target', async () => {
    const text = `${mention(BOT_B_USER_ID)} hi`
    const response = await deliverHuman(TARGET_A_OPEN, 'message', text, nextTs())
    expect(response).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(verifyRequestsFor(TARGET_A_OPEN).map(request => request.opensThread)).toEqual([true])

    // Positive control: the same target admits a reply in its thread.
    const reply = await deliverSlack(
      TARGET_A_OPEN,
      slackHumanEvent({ eventType: 'message', text: 'hi', ts: nextTs(), threadTs: OPEN_THREAD_TS })
    )
    expect(reply).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TARGET_A_OPEN.hostRef)
    expect(handoffs[0]!.body.content).toBe('hi')
  })

  // S11 (R78): a control-api older than the reader answers without the thread state; the
  // reader refuses the delivery with a 502 and hands nothing off.
  it('a verify-signature answer without threadState is a 502 to Slack and nothing is handed off', async () => {
    const ts = nextTs()
    const refused = await deliverHuman(
      TARGET_A_OLD_CONTROL_API,
      'message',
      `${mention(BOT_A_USER_ID)} hi`,
      ts
    )
    expect(refused).toEqual({ status: 502, body: { error: 'slack_thread_state_missing' } })
    // Witness: the request went out with opensThread.
    expect(verifyRequestsFor(TARGET_A_OLD_CONTROL_API)).toEqual([
      expect.objectContaining({ botIdentity: 'required', opensThread: true }),
    ])

    // Positive control: the same message at a target whose answer carries the state.
    const accepted = await deliverHuman(TARGET_A, 'message', `${mention(BOT_A_USER_ID)} hi`, ts)
    expect(accepted).toEqual({ status: 200, body: { ok: true } })
    await waitForHandoffs(channelReader, 1)
    expect(channelReader.handoffs).toHaveLength(1)
    expect(channelReader.handoffs[0]!.host).toBe(TARGET_A.hostRef)
  })

  it("verify with another bot's mention is not an enrolment", async () => {
    const ignored = await deliverHuman(
      TARGET_A,
      'message',
      `${mention(BOT_B_USER_ID)} verify 123456`,
      nextTs()
    )
    expect(ignored).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(verifyCallsFor(TARGET_A)).toBe(1)

    const enrolled = await deliverHuman(
      TARGET_A,
      'message',
      `${mention(BOT_A_USER_ID)} verify 123456`,
      nextTs()
    )
    expect(enrolled).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'slack.enrollment',
      nonce: '123456',
      providerChannelId: SLACK_CHANNEL_ID,
    })
  })

  // S24: at a target whose stored option is false (not read, R41), another bot's verify
  // command does not enrol at this target.
  it("verify with another bot's mention is not an enrolment at a target whose stored option is false", async () => {
    const ignored = await deliverHuman(
      TARGET_A_OPEN,
      'message',
      `${mention(BOT_B_USER_ID)} verify 123456`,
      nextTs()
    )
    expect(ignored).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(verifyCallsFor(TARGET_A_OPEN)).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(channelReader.handoffs).toHaveLength(0)

    const enrolled = await deliverHuman(
      TARGET_A_OPEN,
      'message',
      `${mention(BOT_A_USER_ID)} verify 123456`,
      nextTs()
    )
    expect(enrolled).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TARGET_A_OPEN.hostRef)
    expect(handoffs[0]!.body).toMatchObject({ kind: 'slack.enrollment', nonce: '123456' })
  })

  // pr01-slack-accept-mark R6 (X5): a retry is handed off; channel-reader decides.
  it('a retry to the same target is handed off', async () => {
    const payload = slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} hi`,
      ts: nextTs(),
    })
    const first = await deliverSlack(TARGET_A, payload)
    const retry = await deliverSlack(TARGET_A, payload)

    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(retry).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 2)
    expect(handoffs).toHaveLength(2)
    expect(handoffs[1]!.body.providerEventId).toBe(handoffs[0]!.body.providerEventId)
    expect(verifyCallsFor(TARGET_A)).toBe(2)
  })

  // A delivery refused at the bot identity check is not handed off, so Slack's retry of it
  // is processed. The reader keeps no Slack dedupe state (pr01-slack-accept-mark X5): a
  // later delivery is handed off too, and channel-reader decides.
  it('a retry after a failed bot identity check is processed', async () => {
    const payload = slackHumanEvent({
      eventType: 'message',
      text: `${mention(BOT_A_USER_ID)} hi`,
      ts: nextTs(),
    })
    controlApi.setSlackIdentityResponse(TARGET_A_RETRY.targetId, {
      status: 502,
      body: { error: 'slack_auth_test_failed', providerError: 'invalid_auth' },
    })
    const refused = await deliverSlack(TARGET_A_RETRY, payload)
    expect(refused).toEqual({ status: 502, body: { error: 'slack_auth_test_failed' } })
    expect(verifyRequestsFor(TARGET_A_RETRY).map(request => request.botIdentity)).toEqual([
      'required',
    ])
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(channelReader.handoffs).toHaveLength(0)

    controlApi.setSlackIdentityResponse(TARGET_A_RETRY.targetId, {
      status: 200,
      body: slackVerifySuccessBody(TARGET_A_RETRY, 'required', true),
    })
    const processed = await deliverSlack(TARGET_A_RETRY, payload)
    expect(processed).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TARGET_A_RETRY.hostRef)
    expect(handoffs[0]!.body).toMatchObject({ kind: 'slack.message', content: 'hi' })

    const again = await deliverSlack(TARGET_A_RETRY, payload)
    expect(again).toEqual({ status: 200, body: { ok: true } })
    expect(verifyCallsFor(TARGET_A_RETRY)).toBe(3)
    expect(await waitForHandoffs(channelReader, 2)).toHaveLength(2)
  })

  it('a button click is not treated as an unhandled event', async () => {
    const payload = {
      type: 'block_actions',
      trigger_id: 'trigger-tool-wire-1',
      user: { id: HUMAN_USER_ID },
      team: { id: SLACK_TEAM_ID },
      channel: { id: SLACK_CHANNEL_ID },
      message: { ts: '1800000000.000200' },
      actions: [{ value: 'tool:a:abcdefghijklmnop' }],
    }
    const response = await postWebhook(
      cfg,
      'slack',
      new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
      {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
        'x-slack-signature': 'v0=fake-signature',
      },
      TARGET_A.targetId
    )

    expect(response).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'tool:a:abcdefghijklmnop',
      mentionedTargetBot: false,
    })
  })

  // S5: a challenge does not read the bot identity, so a target whose bot token is
  // missing still answers it.
  it('a url_verification challenge is answered at a target whose bot identity cannot be read', async () => {
    const response = await deliverSlack(TARGET_A_NO_TOKEN, {
      type: 'url_verification',
      challenge: 'challenge-fixture',
    })

    expect(response).toEqual({ status: 200, body: { challenge: 'challenge-fixture' } })
    expect(verifyRequestsFor(TARGET_A_NO_TOKEN).map(request => request.botIdentity)).toEqual([
      'not_required',
    ])
  })

  // S6: a decision click, a tool click and a link click never read the bot identity, so
  // each one is processed at a target whose bot token is missing.
  it('decision, tool and link clicks are processed at a target whose bot identity cannot be read', async () => {
    vi.mocked(submitMcpHostDecision).mockResolvedValue({ ok: true })
    vi.mocked(updateSlackTargetMessage).mockResolvedValue({ ok: true })
    vi.mocked(sendSlackTargetMessage).mockResolvedValue({ ok: true })
    const click = (triggerId: string, value: string, channel: string) =>
      postSlackForm(TARGET_A_NO_TOKEN, {
        type: 'block_actions',
        trigger_id: triggerId,
        user: { id: HUMAN_USER_ID },
        team: { id: SLACK_TEAM_ID },
        channel: { id: channel },
        message: { ts: '1800000000.000300' },
        actions: [{ value }],
      })

    const decision = await click(
      'trigger-no-token-decision',
      `approve:${APPROVAL_ID}`,
      SLACK_CHANNEL_ID
    )
    expect(decision).toEqual({ status: 200, body: { ok: true } })
    await waitForMockCall(submitMcpHostDecision)
    expect(submitMcpHostDecision).toHaveBeenCalledTimes(1)
    expect(submitMcpHostDecision).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        medium: 'slack',
        approvalRequestId: APPROVAL_ID,
        mcpHostRef: TARGET_A_NO_TOKEN.hostRef,
        decision: 'approve',
      })
    )

    const tool = await click('trigger-no-token-tool', 'tool:a:abcdefghijklmnop', SLACK_CHANNEL_ID)
    expect(tool).toEqual({ status: 200, body: { ok: true } })
    await waitForHandoffs(channelReader, 1)
    expect(handoffsTo(TARGET_A_NO_TOKEN)[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'tool:a:abcdefghijklmnop',
      mentionedTargetBot: false,
    })

    const link = await click(
      'trigger-no-token-link',
      'workflow_approval_link:123456',
      SLACK_DM_CHANNEL_ID
    )
    expect(link).toEqual({ status: 200, body: { ok: true } })
    await waitForHandoffs(channelReader, 2)
    expect(handoffsTo(TARGET_A_NO_TOKEN)[1]!.body).toMatchObject({ kind: 'slack.enrollment' })
    expect(handoffsTo(TARGET_A_NO_TOKEN)).toHaveLength(2)

    expect(verifyRequestsFor(TARGET_A_NO_TOKEN).map(request => request.botIdentity)).toEqual([
      'not_required',
      'not_required',
      'not_required',
    ])
  })

  // S7: events that carry no human message are acknowledged without reading the bot
  // identity. The human message to the same target is the witness that this target
  // refuses a delivery that needs the identity.
  it.each([
    [
      'app_home_opened',
      {
        type: 'event_callback',
        team_id: SLACK_TEAM_ID,
        event_id: 'Ev-no-token-home',
        event: {
          type: 'app_home_opened',
          user: HUMAN_USER_ID,
          channel: SLACK_DM_CHANNEL_ID,
          tab: 'messages',
          event_ts: '1800000000.000400',
        },
      },
    ],
    ['a bot post', slackBotPostEvent({ ts: '1800000000.000500', botUserId: BOT_A_USER_ID })],
    [
      'an edit',
      {
        type: 'event_callback',
        team_id: SLACK_TEAM_ID,
        event_id: 'Ev-no-token-edit',
        event: {
          type: 'message',
          subtype: 'message_changed',
          hidden: true,
          channel: SLACK_CHANNEL_ID,
          ts: '1800000000.000600',
          message: {
            type: 'message',
            user: HUMAN_USER_ID,
            text: 'edited',
            ts: '1800000000.000601',
          },
        },
      },
    ],
    [
      'an event_callback with top-level actions',
      {
        type: 'event_callback',
        team_id: SLACK_TEAM_ID,
        event_id: 'Ev-no-token-actions',
        user: { id: HUMAN_USER_ID },
        team: { id: SLACK_TEAM_ID },
        channel: { id: SLACK_CHANNEL_ID },
        actions: [{ value: 'tool:a:abcdefghijklmnop' }],
        event: { type: 'app_home_opened', user: HUMAN_USER_ID, event_ts: '1800000000.000700' },
      },
    ],
  ] as const)(
    'an event with no human message is acknowledged at a target whose bot identity cannot be read (%s)',
    async (_name, payload) => {
      const response = await deliverSlack(TARGET_A_NO_TOKEN, payload)

      expect(response).toEqual({ status: 200, body: { ok: true, ignored: true } })
      expect(verifyRequestsFor(TARGET_A_NO_TOKEN).map(request => request.botIdentity)).toEqual([
        'not_required',
      ])

      const human = await deliverHuman(
        TARGET_A_NO_TOKEN,
        'message',
        `${mention(BOT_A_USER_ID)} hi`,
        nextTs()
      )
      expect(human).toEqual({ status: 409, body: { error: 'slack_bot_token_missing' } })
      expect(verifyRequestsFor(TARGET_A_NO_TOKEN).map(request => request.botIdentity)).toEqual([
        'not_required',
        'required',
      ])
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(channelReader.handoffs).toHaveLength(0)
    }
  )

  // S8: a human message is the delivery that reads the bot identity.
  it('a human message asks control-api for the bot identity', async () => {
    const response = await deliverHuman(
      TARGET_A,
      'message',
      `${mention(BOT_A_USER_ID)} hi`,
      nextTs()
    )

    expect(response).toEqual({ status: 200, body: { ok: true } })
    expect(verifyRequestsFor(TARGET_A).map(request => request.botIdentity)).toEqual(['required'])
    await waitForHandoffs(channelReader, 1)
    expect(handoffsTo(TARGET_A)).toHaveLength(1)
  })

  // S12: a body that does not parse is authenticated first, without the bot identity,
  // and only a signed one is answered invalid_json.
  it('a body that does not parse is answered after the signature check', async () => {
    const badJson = '{"type":"event_callback",'
    const slackHeaders = {
      'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
      'x-slack-signature': 'v0=fake-signature',
    }

    const unsigned = await postWebhook(cfg, 'slack', badJson, {}, TARGET_A_NO_TOKEN.targetId)
    expect(unsigned).toEqual({ status: 400, body: { error: 'invalid_signature_payload' } })
    expect(verifyRequestsFor(TARGET_A_NO_TOKEN)).toEqual([
      {
        targetId: TARGET_A_NO_TOKEN.targetId,
        botIdentity: 'not_required',
        timestamp: '',
        signature: '',
      },
    ])

    const forged = await postWebhook(
      cfg,
      'slack',
      badJson,
      slackHeaders,
      TARGET_A_BAD_SIGNATURE.targetId
    )
    expect(forged).toEqual({ status: 401, body: { error: 'invalid_provider_signature' } })
    expect(verifyRequestsFor(TARGET_A_BAD_SIGNATURE).map(request => request.botIdentity)).toEqual([
      'not_required',
    ])

    const signed = await postWebhook(
      cfg,
      'slack',
      badJson,
      slackHeaders,
      TARGET_A_NO_TOKEN.targetId
    )
    expect(signed).toEqual({ status: 400, body: { error: 'invalid_json' } })
    expect(verifyRequestsFor(TARGET_A_NO_TOKEN).map(request => request.botIdentity)).toEqual([
      'not_required',
      'not_required',
    ])
    expect(channelReader.handoffs).toHaveLength(0)
  })

  // S37: a signed payload that is neither an event nor a click is still refused as a
  // decision payload, after a check that does not read the bot identity.
  it('a signed app_rate_limited payload is refused as an invalid decision payload', async () => {
    const response = await deliverSlack(TARGET_A_NO_TOKEN, {
      type: 'app_rate_limited',
      team_id: SLACK_TEAM_ID,
      minute_rate_limited: 1800000000,
      api_app_id: 'A123',
    })

    expect(response).toEqual({ status: 400, body: { error: 'invalid_decision_payload' } })
    expect(verifyRequestsFor(TARGET_A_NO_TOKEN).map(request => request.botIdentity)).toEqual([
      'not_required',
    ])
  })

  it('a mentioned command is handed off stripped in a channel, whatever the stored option, and in a DM', async () => {
    const contexts: Array<{ name: string; target: FakeSlackTarget; channel: string }> = [
      { name: 'channel, stored option true', target: TARGET_A, channel: SLACK_CHANNEL_ID },
      { name: 'channel, stored option false', target: TARGET_A_OPEN, channel: SLACK_CHANNEL_ID },
      { name: 'DM', target: TARGET_A, channel: SLACK_DM_CHANNEL_ID },
    ]
    let ran = 0
    for (const context of contexts) {
      const response = await deliverHuman(
        context.target,
        'message',
        `${mention(BOT_A_USER_ID)} /approve`,
        nextTs(),
        context.channel
      )
      expect(response, context.name).toEqual({ status: 200, body: { ok: true } })
      ran += 1
    }
    expect(ran).toBe(contexts.length)
    const handoffs = await waitForHandoffs(channelReader, contexts.length)
    expect(handoffs).toHaveLength(contexts.length)
    for (const [index, context] of contexts.entries()) {
      expect(handoffs[index]!.host, context.name).toBe(context.target.hostRef)
      expect(handoffs[index]!.body, context.name).toMatchObject({
        kind: 'slack.message',
        content: '/approve',
        mentionedTargetBot: true,
        providerChannelId: context.channel,
      })
    }
  })

  it('a bare command is handed off unmentioned at every target', async () => {
    const commands: Array<{ text: string; content: string }> = [
      { text: '/approve', content: '/approve' },
      { text: '/approve always', content: '/approve always' },
      { text: '/deny', content: '/deny' },
      { text: '\\approve', content: '\\approve' },
      { text: '\\approve always', content: '\\approve always' },
      { text: '\\deny', content: '\\deny' },
      { text: '/APPROVE', content: '/APPROVE' },
      { text: '  /deny  ', content: '/deny' },
      { text: '/approve   always', content: '/approve always' },
      { text: '/approve my-workflow', content: '/approve my-workflow' },
    ]
    let ran = 0
    for (const command of commands) {
      const ts = nextTs()
      expect(await deliverHuman(TARGET_A, 'message', command.text, ts), command.text).toEqual({
        status: 200,
        body: { ok: true },
      })
      expect(await deliverHuman(TARGET_B, 'message', command.text, ts), command.text).toEqual({
        status: 200,
        body: { ok: true },
      })
      ran += 1
    }
    expect(ran).toBe(commands.length)
    await waitForHandoffs(channelReader, commands.length * 2)
    expect(channelReader.handoffs).toHaveLength(commands.length * 2)
    for (const target of [TARGET_A, TARGET_B]) {
      expect(
        handoffsTo(target).map(handoff => [handoff.body.content, handoff.body.mentionedTargetBot])
      ).toEqual(commands.map(command => [command.content, false]))
    }
  })

  // R37: a command that names bot B decides nothing at bot A, whatever the stored option
  // (R41); in a one-to-one DM it is handed off as chat.
  it("another bot's mention before a command", async () => {
    const text = `${mention(BOT_B_USER_ID)} /approve`
    const ignored = await deliverHuman(TARGET_A, 'message', text, nextTs())
    expect(ignored).toEqual({ status: 200, body: { ok: true, ignored: true } })
    const optionFalse = await deliverHuman(TARGET_A_OPEN, 'message', text, nextTs())
    expect(optionFalse).toEqual({ status: 200, body: { ok: true, ignored: true } })
    expect(verifyCallsFor(TARGET_A)).toBe(1)
    expect(verifyCallsFor(TARGET_A_OPEN)).toBe(1)

    const dm = await deliverHuman(TARGET_A, 'message', text, nextTs(), SLACK_DM_CHANNEL_ID)
    expect(dm).toEqual({ status: 200, body: { ok: true } })
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(
      handoffs.map(handoff => [handoff.host, handoff.body.content, handoff.body.mentionedTargetBot])
    ).toEqual([[TARGET_A.hostRef, text, false]])
  })

  it('the own mention counts in any position', async () => {
    const rows: Array<{
      name: string
      text: string
      deliveries: Array<{
        target: FakeSlackTarget
        eventType: SlackEventType
        channel?: string
        accepted: boolean
      }>
      expected: Array<{ host: string; content: string; mentionedTargetBot: boolean }>
    }> = [
      {
        name: 'own mention after the command',
        text: `/approve ${mention(BOT_A_USER_ID)}`,
        deliveries: [
          { target: TARGET_A, eventType: 'message', accepted: true },
          // The app_mention twin is handed off too (pr01-slack-accept-mark X5).
          { target: TARGET_A, eventType: 'app_mention', accepted: true },
          { target: TARGET_B, eventType: 'message', accepted: false },
        ],
        expected: [
          { host: TARGET_A.hostRef, content: '/approve', mentionedTargetBot: true },
          { host: TARGET_A.hostRef, content: '/approve', mentionedTargetBot: true },
        ],
      },
      {
        name: 'own mention between the command words',
        text: `/approve ${mention(BOT_A_USER_ID)} always`,
        deliveries: [{ target: TARGET_A, eventType: 'app_mention', accepted: true }],
        expected: [
          { host: TARGET_A.hostRef, content: '/approve always', mentionedTargetBot: true },
        ],
      },
      {
        name: 'own mention before a workflow name',
        text: `/approve ${mention(BOT_A_USER_ID)} my-workflow`,
        deliveries: [{ target: TARGET_A, eventType: 'message', accepted: true }],
        expected: [
          { host: TARGET_A.hostRef, content: '/approve my-workflow', mentionedTargetBot: true },
        ],
      },
      {
        name: 'own mention with extra whitespace',
        text: `${mention(BOT_A_USER_ID)}  /deny `,
        deliveries: [{ target: TARGET_A, eventType: 'message', accepted: true }],
        expected: [{ host: TARGET_A.hostRef, content: '/deny', mentionedTargetBot: true }],
      },
      {
        name: 'a command that mentions both bots',
        text: `${mention(BOT_A_USER_ID)} ${mention(BOT_B_USER_ID)} /approve`,
        // Not a command for either bot (the other bot's mention stays); each admits its
        // copies by its own mention (R7).
        deliveries: [
          { target: TARGET_A, eventType: 'message', accepted: true },
          { target: TARGET_B, eventType: 'message', accepted: true },
          { target: TARGET_B, eventType: 'app_mention', accepted: true },
        ],
        expected: [
          {
            host: TARGET_A.hostRef,
            content: `${mention(BOT_B_USER_ID)} /approve`,
            mentionedTargetBot: true,
          },
          {
            host: TARGET_B.hostRef,
            content: `${mention(BOT_A_USER_ID)} ${mention(BOT_B_USER_ID)} /approve`,
            mentionedTargetBot: true,
          },
          {
            host: TARGET_B.hostRef,
            content: `${mention(BOT_A_USER_ID)} ${mention(BOT_B_USER_ID)} /approve`,
            mentionedTargetBot: true,
          },
        ],
      },
      {
        name: 'the other bot mentioned after the command',
        text: `/approve ${mention(BOT_B_USER_ID)}`,
        deliveries: [
          { target: TARGET_A, eventType: 'message', accepted: false },
          { target: TARGET_B, eventType: 'message', accepted: true },
        ],
        expected: [{ host: TARGET_B.hostRef, content: '/approve', mentionedTargetBot: true }],
      },
      {
        name: 'own mention after the command in a DM',
        text: `/approve ${mention(BOT_A_USER_ID)}`,
        deliveries: [
          { target: TARGET_A, eventType: 'message', channel: SLACK_DM_CHANNEL_ID, accepted: true },
        ],
        expected: [{ host: TARGET_A.hostRef, content: '/approve', mentionedTargetBot: true }],
      },
    ]
    let ran = 0
    for (const row of rows) {
      channelReader.handoffs.length = 0
      controlApi.slackVerifyCalls.length = 0
      const ts = nextTs()
      for (const delivery of row.deliveries) {
        const response = await deliverHuman(
          delivery.target,
          delivery.eventType,
          row.text,
          ts,
          delivery.channel
        )
        expect(response, `${row.name}: ${delivery.target.targetId} ${delivery.eventType}`).toEqual(
          delivery.accepted
            ? { status: 200, body: { ok: true } }
            : { status: 200, body: { ok: true, ignored: true } }
        )
      }
      expect(controlApi.slackVerifyCalls, row.name).toHaveLength(row.deliveries.length)
      await waitForHandoffs(channelReader, row.expected.length)
      expect(
        channelReader.handoffs.map(handoff => ({
          host: handoff.host,
          content: handoff.body.content,
          mentionedTargetBot: handoff.body.mentionedTargetBot,
        })),
        row.name
      ).toEqual(row.expected)
      ran += 1
    }
    expect(ran).toBe(rows.length)
  })

  it('commands channel-reader does not act on are not approval commands', async () => {
    const bare = ['/deny always', '\\deny always', '/approve 123e4567-e89b-12d3-a456-426614174000']
    let bareRan = 0
    for (const text of bare) {
      const ts = nextTs()
      for (const target of [TARGET_A, TARGET_B]) {
        expect(
          await deliverHuman(target, 'message', text, ts),
          `${text} at ${target.targetId}`
        ).toEqual({
          status: 200,
          body: { ok: true, ignored: true },
        })
      }
      bareRan += 1
    }
    expect(bareRan).toBe(bare.length)
    expect(controlApi.slackVerifyCalls).toHaveLength(bare.length * 2)

    // Mentioned, they are chat wherever the gate accepts the message. The content
    // loses the own leading mention in every message outside a one-to-one DM, whatever
    // the stored option (SP-7, X11).
    const mentioned = `${mention(BOT_A_USER_ID)} /deny always`
    const contexts: Array<{
      name: string
      target: FakeSlackTarget
      channel: string
      content: string
    }> = [
      {
        name: 'channel, stored option true',
        target: TARGET_A,
        channel: SLACK_CHANNEL_ID,
        content: '/deny always',
      },
      {
        name: 'channel, stored option false',
        target: TARGET_A_OPEN,
        channel: SLACK_CHANNEL_ID,
        content: '/deny always',
      },
      { name: 'DM', target: TARGET_A, channel: SLACK_DM_CHANNEL_ID, content: mentioned },
    ]
    for (const context of contexts) {
      expect(
        await deliverHuman(context.target, 'message', mentioned, nextTs(), context.channel),
        context.name
      ).toEqual({ status: 200, body: { ok: true } })
    }
    const handoffs = await waitForHandoffs(channelReader, contexts.length)
    expect(handoffs).toHaveLength(contexts.length)
    expect(
      handoffs.map(handoff => [handoff.host, handoff.body.content, handoff.body.mentionedTargetBot])
    ).toEqual(contexts.map(context => [context.target.hostRef, context.content, true]))
  })

  // Slack also writes a mention as `<@ID|label>`. It is the same user as `<@ID>`.
  describe('labelled own mention', () => {
    const OWN_LABELLED = `<@${BOT_A_USER_ID}|bot-a>`
    const commandHandoff = { kind: 'slack.message', content: '/approve', mentionedTargetBot: true }
    const chatHandoff = { kind: 'slack.message', content: 'hi', mentionedTargetBot: true }
    const enrollmentHandoff = { kind: 'slack.enrollment', nonce: '123456' }

    it('counts as the own mention wherever the exact form counts', async () => {
      const rows: Array<{
        name: string
        deliveries: Array<{
          target: FakeSlackTarget
          eventType: SlackEventType
          text: string
          channel?: string
          accepted: boolean
        }>
        expected: Array<{ host: string; body: Record<string, unknown> }>
      }> = [
        {
          name: 'exact-form control',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'message',
              text: `${mention(BOT_A_USER_ID)} /approve`,
              accepted: true,
            },
          ],
          expected: [{ host: TARGET_A.hostRef, body: commandHandoff }],
        },
        {
          name: 'leading command mention in a channel',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'message',
              text: `${OWN_LABELLED} /approve`,
              accepted: true,
            },
          ],
          expected: [{ host: TARGET_A.hostRef, body: commandHandoff }],
        },
        {
          name: 'command mention after the command',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'message',
              text: `/approve ${OWN_LABELLED}`,
              accepted: true,
            },
          ],
          expected: [{ host: TARGET_A.hostRef, body: commandHandoff }],
        },
        {
          name: 'leading command mention in a DM',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'message',
              text: `${OWN_LABELLED} /approve`,
              channel: SLACK_DM_CHANNEL_ID,
              accepted: true,
            },
          ],
          expected: [
            {
              host: TARGET_A.hostRef,
              body: { ...commandHandoff, providerChannelId: SLACK_DM_CHANNEL_ID },
            },
          ],
        },
        {
          name: 'leading chat mention, message',
          deliveries: [
            { target: TARGET_A, eventType: 'message', text: `${OWN_LABELLED} hi`, accepted: true },
          ],
          expected: [{ host: TARGET_A.hostRef, body: chatHandoff }],
        },
        {
          name: 'leading chat mention, app_mention',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'app_mention',
              text: `${OWN_LABELLED} hi`,
              accepted: true,
            },
          ],
          expected: [{ host: TARGET_A.hostRef, body: chatHandoff }],
        },
        {
          name: 'verify in a channel, stored option true',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'message',
              text: `${OWN_LABELLED} verify 123456`,
              accepted: true,
            },
          ],
          expected: [{ host: TARGET_A.hostRef, body: enrollmentHandoff }],
        },
        {
          name: 'verify in a channel, stored option false',
          deliveries: [
            {
              target: TARGET_A_OPEN,
              eventType: 'message',
              text: `${OWN_LABELLED} verify 123456`,
              accepted: true,
            },
          ],
          expected: [{ host: TARGET_A_OPEN.hostRef, body: enrollmentHandoff }],
        },
        {
          name: 'a longer id is another user',
          deliveries: [
            {
              target: TARGET_A,
              eventType: 'message',
              text: `<@${BOT_A_USER_ID}X> hi`,
              accepted: false,
            },
            {
              target: TARGET_A,
              eventType: 'message',
              text: `<@${BOT_A_USER_ID}X|bot-x> hi`,
              accepted: false,
            },
            // Witness: the own id is accepted by the same target.
            { target: TARGET_A, eventType: 'message', text: `${OWN_LABELLED} hi`, accepted: true },
          ],
          expected: [{ host: TARGET_A.hostRef, body: chatHandoff }],
        },
      ]
      let ran = 0
      for (const row of rows) {
        channelReader.handoffs.length = 0
        controlApi.slackVerifyCalls.length = 0
        for (const delivery of row.deliveries) {
          const response = await deliverHuman(
            delivery.target,
            delivery.eventType,
            delivery.text,
            nextTs(),
            delivery.channel
          )
          expect(response, `${row.name}: ${delivery.text}`).toEqual(
            delivery.accepted
              ? { status: 200, body: { ok: true } }
              : { status: 200, body: { ok: true, ignored: true } }
          )
        }
        expect(controlApi.slackVerifyCalls, row.name).toHaveLength(row.deliveries.length)
        await waitForHandoffs(channelReader, row.expected.length)
        // Exactly the expected hand-offs: an enrolment is never also handed off as a message.
        expect(channelReader.handoffs, row.name).toHaveLength(row.expected.length)
        for (const [index, expected] of row.expected.entries()) {
          expect(channelReader.handoffs[index]!.host, row.name).toBe(expected.host)
          expect(channelReader.handoffs[index]!.body, row.name).toMatchObject(expected.body)
        }
        ran += 1
      }
      expect(ran).toBe(rows.length)
    })

    it('a labelled mention of another bot before verify is not handed off', async () => {
      const ignored = await deliverHuman(
        TARGET_A_OPEN,
        'message',
        '<@UOTHER|x> verify 123456',
        nextTs()
      )
      expect(ignored).toEqual({ status: 200, body: { ok: true, ignored: true } })

      // Witness: the same text with the own id is handed off by the same target.
      const enrolled = await deliverHuman(
        TARGET_A_OPEN,
        'message',
        `${OWN_LABELLED} verify 123456`,
        nextTs()
      )
      expect(enrolled).toEqual({ status: 200, body: { ok: true } })
      expect(verifyCallsFor(TARGET_A_OPEN)).toBe(2)
      const handoffs = await waitForHandoffs(channelReader, 1)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0]!.host).toBe(TARGET_A_OPEN.hostRef)
      expect(handoffs[0]!.body).toMatchObject(enrollmentHandoff)
    })
  })
})

// These tests run the real control-api and channel-reader clients against fake servers, so
// they read where a text goes from the request that leaves the reader. A typed message
// mentions the bot, so it is admitted wherever it sits; the mention rule has its own tests.
describe('placement of the texts about a message or a press', () => {
  const SLACK_ROOT_TS = '1764500000.000100'
  const SLACK_MESSAGE_TS = '1764500000.000200'

  function slackTarget(replyInThreads: boolean): FakeSlackTarget {
    const setting = replyInThreads ? 'on' : 'off'
    return {
      targetId: `slack:threads-${setting}`,
      hostRef: `host-slack-threads-${setting}`,
      namespace: 'channels',
      name: `slack-threads-${setting}`,
      botUserId: BOT_A_USER_ID,
      providerWorkspaceId: SLACK_TEAM_ID,
      replyInThreads,
    }
  }

  const TEAMS_PLACEMENT_TARGET: FakeTeamsTarget = {
    targetId: 'teams:placement',
    hostRef: 'host-teams-placement',
    namespace: 'channels',
    name: 'teams-placement',
    providerWorkspaceId: 'tenant-1',
    appId: 'teams-app-placement',
  }

  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let cfg: ReaderConfig

  beforeAll(async () => {
    ;({ createServer } = await import('../src/server.js'))
    ;({
      handoffSlackEnrollmentToChannelReader,
      handoffSlackMessageToChannelReader,
      handoffTeamsMessageToChannelReader,
    } = await import('../src/channelReaderClient.js'))
    ;({
      recordTeamsThreadParticipation,
      resolveTeamsTarget,
      sendSlackTargetMessage,
      sendTeamsTargetMessage,
      verifySlackTargetSignature,
    } = await import('../src/controlApiClient.js'))
    ;({ submitMcpHostDecision } = await import('../src/mcpHostClient.js'))
    ;({ verifyTeamsAuthorization } = await import('../src/teamsAuth.js'))
    controlApi = await startFakeControlApi({
      slackTargets: [slackTarget(true), slackTarget(false)],
      teamsTargets: [TEAMS_PLACEMENT_TARGET],
    })
    channelReader = await startFakeChannelReader()
    cfg = {
      ...baseConfig,
      enabledMedia: new Set(['slack', 'teams']),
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

  beforeEach(async () => {
    vi.clearAllMocks()
    const actualControlApi = await vi.importActual<typeof import('../src/controlApiClient.js')>(
      '../src/controlApiClient.js'
    )
    const actualChannelReader = await vi.importActual<
      typeof import('../src/channelReaderClient.js')
    >('../src/channelReaderClient.js')
    vi.mocked(verifySlackTargetSignature).mockImplementation(
      actualControlApi.verifySlackTargetSignature
    )
    vi.mocked(sendSlackTargetMessage).mockImplementation(actualControlApi.sendSlackTargetMessage)
    vi.mocked(handoffSlackMessageToChannelReader).mockImplementation(
      actualChannelReader.handoffSlackMessageToChannelReader
    )
    vi.mocked(handoffSlackEnrollmentToChannelReader).mockImplementation(
      actualChannelReader.handoffSlackEnrollmentToChannelReader
    )
    vi.mocked(verifyTeamsAuthorization).mockResolvedValue({ ok: true })
    vi.mocked(resolveTeamsTarget).mockImplementation(actualControlApi.resolveTeamsTarget)
    vi.mocked(recordTeamsThreadParticipation).mockImplementation(
      actualControlApi.recordTeamsThreadParticipation
    )
    vi.mocked(sendTeamsTargetMessage).mockImplementation(actualControlApi.sendTeamsTargetMessage)
    vi.mocked(handoffTeamsMessageToChannelReader).mockImplementation(
      actualChannelReader.handoffTeamsMessageToChannelReader
    )
    // A refused decision is answered with a notice of its own, and the card keeps its buttons.
    vi.mocked(submitMcpHostDecision).mockReset().mockResolvedValue({
      ok: false,
      status: 504,
      error: 'mcp_host_unavailable',
    })
    channelReader.setResponder(null)
    channelReader.handoffs.length = 0
    controlApi.sends.length = 0
  })

  /** The one send-message request the reader made, after the background work settled. */
  async function onlySend(): Promise<RecordedSend> {
    await vi.waitFor(() => expect(controlApi.sends).not.toHaveLength(0))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(controlApi.sends).toHaveLength(1)
    return controlApi.sends[0]!
  }

  function refuseAttachmentHandoffs(): void {
    channelReader.setResponder(() => ({
      status: 400,
      body: { ok: false, error: 'unsupported_handoff_kind' },
    }))
  }

  async function postSlackTo(
    target: FakeSlackTarget,
    payload: Record<string, unknown>
  ): Promise<void> {
    const response = await postWebhook(
      cfg,
      'slack',
      JSON.stringify(payload),
      {
        'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
        'x-slack-signature': 'v0=fake-signature',
      },
      target.targetId
    )
    expect(response).toEqual({ status: 200, body: { ok: true } })
  }

  type SlackPlacement = {
    name: string
    replyInThreads: boolean
    /** The `thread_ts` of the message or the card. */
    threadTs?: string
    /** Where the answer goes; undefined is the top level. */
    expected: string | undefined
  }

  const slackCells: SlackPlacement[] = [
    {
      name: 'inside a thread, threads on',
      replyInThreads: true,
      threadTs: SLACK_ROOT_TS,
      expected: SLACK_ROOT_TS,
    },
    {
      name: 'inside a thread, threads off',
      replyInThreads: false,
      threadTs: SLACK_ROOT_TS,
      expected: SLACK_ROOT_TS,
    },
    { name: 'top level, threads on', replyInThreads: true, expected: SLACK_MESSAGE_TS },
    { name: 'top level, threads off', replyInThreads: false, expected: undefined },
  ]
  const slackRootWithReplies: SlackPlacement[] = [
    {
      name: 'a root that has replies, threads on',
      replyInThreads: true,
      threadTs: SLACK_MESSAGE_TS,
      expected: SLACK_MESSAGE_TS,
    },
    {
      name: 'a root that has replies, threads off',
      replyInThreads: false,
      threadTs: SLACK_MESSAGE_TS,
      expected: undefined,
    },
  ]

  function slackDecisionPress(
    message: Record<string, unknown>,
    container: Record<string, unknown>
  ) {
    return {
      type: 'block_actions',
      actions: [{ value: `approve:${APPROVAL_ID}` }],
      user: { id: HUMAN_USER_ID },
      team: { id: SLACK_TEAM_ID },
      channel: { id: SLACK_CHANNEL_ID },
      message: { ts: SLACK_MESSAGE_TS, ...message },
      container: { message_ts: SLACK_MESSAGE_TS, ...container },
      trigger_id: 'slack-placement-press',
    }
  }

  it.each([...slackCells, ...slackRootWithReplies])(
    'answers a Slack decision on a card $name',
    async ({ replyInThreads, threadTs, expected }) => {
      const target = slackTarget(replyInThreads)
      await postSlackTo(
        target,
        slackDecisionPress(threadTs ? { thread_ts: threadTs } : {}, {
          ...(threadTs ? { thread_ts: threadTs } : {}),
        })
      )

      expect(await onlySend()).toEqual({
        provider: 'slack',
        targetId: target.targetId,
        body: {
          channelId: SLACK_CHANNEL_ID,
          text: expect.stringContaining('I could not approve this workflow approval.'),
          ...(expected ? { threadTs: expected } : {}),
          noticeKind: 'approval_decision',
        },
      })
    }
  )

  it('answers a Slack decision in the thread that only the container names, threads off', async () => {
    await postSlackTo(slackTarget(false), slackDecisionPress({}, { thread_ts: SLACK_ROOT_TS }))

    expect((await onlySend()).body.threadTs).toBe(SLACK_ROOT_TS)
  })

  it.each(slackCells)(
    'asks for the Slack enrollment reply of a code typed $name',
    async ({ replyInThreads, threadTs, expected }) => {
      const event = slackHumanEvent({
        eventType: 'message',
        text: `${mention(BOT_A_USER_ID)} verify 123456`,
        ts: SLACK_MESSAGE_TS,
      })
      const target = slackTarget(replyInThreads)
      await postSlackTo(target, {
        ...event,
        event: {
          ...(event.event as Record<string, unknown>),
          ...(threadTs ? { thread_ts: threadTs } : {}),
        },
      })

      const handoffs = await waitForHandoffs(channelReader, 1)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0]!.host).toBe(target.hostRef)
      expect(handoffs[0]!.body).toMatchObject({
        kind: 'slack.enrollment',
        providerMessageTs: SLACK_MESSAGE_TS,
        responseThreadTs: expected ?? null,
      })
    }
  )

  it.each([...slackCells, ...slackRootWithReplies])(
    'sends the Slack attachment upgrade notice for a message $name',
    async ({ replyInThreads, threadTs, expected }) => {
      refuseAttachmentHandoffs()
      const target = slackTarget(replyInThreads)
      await postSlackTo(target, {
        type: 'event_callback',
        team_id: SLACK_TEAM_ID,
        event_id: 'Ev-placement-upgrade',
        event: {
          type: 'message',
          subtype: 'file_share',
          user: HUMAN_USER_ID,
          channel: SLACK_CHANNEL_ID,
          text: `${mention(BOT_A_USER_ID)} please check`,
          ts: SLACK_MESSAGE_TS,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          files: [{ id: 'F_PLACEMENT', name: 'doc.pdf', mimetype: 'application/pdf', size: 100 }],
        },
      })

      expect(await onlySend()).toEqual({
        provider: 'slack',
        targetId: target.targetId,
        body: {
          channelId: SLACK_CHANNEL_ID,
          text: expect.stringContaining('File attachments are temporarily unavailable'),
          ...(expected ? { threadTs: expected } : {}),
          noticeKind: 'sender_notice',
        },
      })
      expect(channelReader.handoffs).toHaveLength(1)
    }
  )

  const TEAMS_CHANNEL = '19:placement@thread.tacv2'
  const TEAMS_ROOT_ID = '1764500000100'
  const TEAMS_CARD_ID = '1764500000200'

  type TeamsActivity = {
    id: string
    /** The `;messageid=` root of the conversation id. */
    root: string
    replyToId?: string
    text?: string
    value?: Record<string, unknown>
    attachments?: unknown[]
  }

  function teamsActivity({ id, root, ...fields }: TeamsActivity): Record<string, unknown> {
    return {
      type: 'message',
      id,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: `${TEAMS_CHANNEL};messageid=${root}`,
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: { tenant: { id: 'tenant-1' }, channel: { id: TEAMS_CHANNEL } },
      // The bot is mentioned through an entity, which leaves the typed text as it is.
      recipient: { id: TEAMS_ACTIVITY.botId },
      entities: [{ type: 'mention', mentioned: { id: TEAMS_ACTIVITY.botId } }],
      ...fields,
    }
  }

  async function postTeamsActivity(activity: TeamsActivity): Promise<void> {
    const response = await postWebhook(
      cfg,
      'teams',
      JSON.stringify(teamsActivity(activity)),
      { authorization: 'Bearer teams-token' },
      TEAMS_PLACEMENT_TARGET.targetId
    )
    expect(response).toEqual({ status: 200, body: { ok: true } })
  }

  async function onlyTeamsHandoff(): Promise<Record<string, unknown>> {
    const handoffs = await waitForHandoffs(channelReader, 1)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.host).toBe(TEAMS_PLACEMENT_TARGET.hostRef)
    return handoffs[0]!.body
  }

  const DOWNLOAD_ACTION = `workflow_result_run:${WORKFLOW_RUN_ID}`

  it.each([
    {
      name: 'the own id of a message typed at top level',
      activity: { id: '1764500001001', root: '1764500001001', text: 'status please' },
      replyTo: '1764500001001',
      source: '1764500001001',
    },
    {
      name: 'the own id of a message typed inside a thread',
      activity: { id: '1764500001002', root: TEAMS_ROOT_ID, text: 'status please' },
      replyTo: TEAMS_ROOT_ID,
      source: '1764500001002',
    },
    {
      name: 'the own id of a typed message whose replyToId Teams filled',
      activity: {
        id: '1764500001003',
        root: TEAMS_ROOT_ID,
        replyToId: TEAMS_ROOT_ID,
        text: 'status please',
      },
      replyTo: TEAMS_ROOT_ID,
      source: '1764500001003',
    },
    {
      name: 'the card id of a press on a root card',
      activity: {
        id: 'f:placement-press-root',
        root: TEAMS_CARD_ID,
        replyToId: TEAMS_CARD_ID,
        value: { action: DOWNLOAD_ACTION },
      },
      replyTo: TEAMS_CARD_ID,
      source: TEAMS_CARD_ID,
    },
    {
      name: 'the card id of a press on a card inside a thread',
      activity: {
        id: 'f:placement-press-thread',
        root: TEAMS_ROOT_ID,
        replyToId: TEAMS_CARD_ID,
        value: { action: DOWNLOAD_ACTION },
      },
      replyTo: TEAMS_CARD_ID,
      source: TEAMS_CARD_ID,
    },
  ])('hands a Teams message off with $name', async ({ activity, replyTo, source }) => {
    await postTeamsActivity(activity)

    expect(await onlyTeamsHandoff()).toEqual({
      kind: 'teams.message',
      mentionedTargetBot: true,
      ...('value' in activity
        ? { content: 'Download the completed workflow result', workflowRunId: WORKFLOW_RUN_ID }
        : { content: 'status please' }),
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: TEAMS_CHANNEL,
      providerConversationId: `${TEAMS_CHANNEL};messageid=${activity.root}`,
      providerThreadRootId: activity.root,
      providerReplyToMessageId: replyTo,
      providerSourceMessageId: source,
      providerChannelType: 'channel',
      providerEventId: `teams:tenant-1:${TEAMS_CHANNEL}:${activity.id}`,
      providerMessageId: activity.id,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      providerTarget: {
        hostRef: TEAMS_PLACEMENT_TARGET.hostRef,
        communicationChannelNamespace: TEAMS_PLACEMENT_TARGET.namespace,
        communicationChannelName: TEAMS_PLACEMENT_TARGET.name,
      },
    })
  })

  it.each([
    { name: 'value.action', value: { action: DOWNLOAD_ACTION } },
    { name: 'value.value', value: { value: DOWNLOAD_ACTION } },
    {
      name: 'value.msteams.value.action',
      value: { msteams: { value: { action: DOWNLOAD_ACTION } } },
    },
    { name: 'value.msteams.text', value: { msteams: { text: DOWNLOAD_ACTION } } },
  ])('names the pressed card when Teams carries the action in $name', async ({ name, value }) => {
    await postTeamsActivity({
      id: `f:placement-shape-${name}`,
      root: TEAMS_ROOT_ID,
      replyToId: TEAMS_CARD_ID,
      value,
    })

    expect(await onlyTeamsHandoff()).toMatchObject({
      workflowRunId: WORKFLOW_RUN_ID,
      providerSourceMessageId: TEAMS_CARD_ID,
    })
  })

  it('leaves the source id out of the hand-off of a Teams press that names no card', async () => {
    await postTeamsActivity({
      id: 'f:placement-press-no-card',
      root: TEAMS_ROOT_ID,
      value: { action: DOWNLOAD_ACTION },
    })

    const body = await onlyTeamsHandoff()
    expect(body).toMatchObject({
      workflowRunId: WORKFLOW_RUN_ID,
      providerReplyToMessageId: TEAMS_ROOT_ID,
    })
    expect(body).not.toHaveProperty('providerSourceMessageId')
  })

  it.each([
    {
      name: 'a press on a root card',
      activity: {
        id: 'f:placement-decision-root',
        root: TEAMS_CARD_ID,
        replyToId: TEAMS_CARD_ID,
        text: 'Approve',
        value: { action: `approve:${APPROVAL_ID}` },
      },
      replyTo: TEAMS_CARD_ID,
      source: TEAMS_CARD_ID,
    },
    {
      name: 'a press on a card inside a thread',
      activity: {
        id: 'f:placement-decision-thread',
        root: TEAMS_ROOT_ID,
        replyToId: TEAMS_CARD_ID,
        text: 'Approve',
        value: { action: `approve:${APPROVAL_ID}` },
      },
      replyTo: TEAMS_CARD_ID,
      source: TEAMS_CARD_ID,
    },
    {
      name: 'a decision typed at top level',
      activity: {
        id: '1764500002001',
        root: '1764500002001',
        text: `approve:${APPROVAL_ID}`,
      },
      replyTo: '1764500002001',
      source: '1764500002001',
    },
    {
      name: 'a decision typed inside a thread',
      activity: {
        id: '1764500002002',
        root: TEAMS_ROOT_ID,
        replyToId: TEAMS_ROOT_ID,
        text: `approve:${APPROVAL_ID}`,
      },
      replyTo: TEAMS_ROOT_ID,
      source: '1764500002002',
    },
    {
      name: 'a press that names no card, without a source id',
      activity: {
        id: 'f:placement-decision-no-card',
        root: TEAMS_ROOT_ID,
        text: 'Approve',
        value: { action: `approve:${APPROVAL_ID}` },
      },
      replyTo: TEAMS_ROOT_ID,
      source: undefined,
    },
  ])(
    'answers $name with the ids that place the Teams notice',
    async ({ activity, replyTo, source }) => {
      await postTeamsActivity(activity)

      const sent = await onlySend()
      expect(sent).toEqual({
        provider: 'teams',
        targetId: TEAMS_PLACEMENT_TARGET.targetId,
        body: {
          conversationId: TEAMS_CHANNEL,
          threadConversationId: `${TEAMS_CHANNEL};messageid=${activity.root}`,
          replyToId: replyTo,
          ...(source ? { sourceMessageId: source } : {}),
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          text: expect.stringContaining('I could not approve this workflow approval.'),
        },
      })
      expect('sourceMessageId' in sent.body).toBe(source !== undefined)
    }
  )

  it.each([
    { name: 'at top level', id: '1764500003001', root: '1764500003001' },
    { name: 'inside a thread', id: '1764500003002', root: TEAMS_ROOT_ID },
  ])(
    'sends the Teams attachment upgrade notice with the id of a message typed $name',
    async ({ id, root }) => {
      refuseAttachmentHandoffs()
      await postTeamsActivity({
        id,
        root,
        text: 'please check',
        attachments: [
          {
            contentType: 'application/vnd.microsoft.teams.file.download.info',
            name: 'doc.pdf',
            content: {
              downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=p1',
              uniqueId: 'placement-1',
              fileType: 'pdf',
            },
          },
        ],
      })

      expect(await onlySend()).toEqual({
        provider: 'teams',
        targetId: TEAMS_PLACEMENT_TARGET.targetId,
        body: {
          conversationId: TEAMS_CHANNEL,
          threadConversationId: `${TEAMS_CHANNEL};messageid=${root}`,
          replyToId: root,
          sourceMessageId: id,
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          text: expect.stringContaining('File attachments are temporarily unavailable'),
        },
      })
      expect(channelReader.handoffs).toHaveLength(1)
    }
  )
})
