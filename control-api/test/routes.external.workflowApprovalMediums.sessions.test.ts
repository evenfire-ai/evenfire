import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { LINK_SESSION_CODE_UNAVAILABLE } from '../src/services/workflowApprovalMediumLinkSessionService.js'

const identityServiceMock = vi.hoisted(() => ({
  confirmMediumChallenge: vi.fn(),
  createMediumChallenge: vi.fn(),
}))

const preferenceServiceMock = vi.hoisted(() => ({
  listVerifiedMediumAccountsWithPreference: vi.fn(),
  preferVerifiedMediumAccount: vi.fn(),
  updateVerifiedMediumAccountDisplayName: vi.fn(),
}))

const providerEventMock = vi.hoisted(() => ({
  attachTelegramTargetsToAccounts: vi.fn(),
  disableVerifiedMediumAccountWithTelegramAssociations: vi.fn(),
  isTelegramProviderEventChallengeForUser: vi.fn(),
}))

const telegramTargetMock = vi.hoisted(() => ({
  createTelegramProviderEventChallenge: vi.fn(),
  listTelegramApprovalTargets: vi.fn(),
}))

const slackTargetMock = vi.hoisted(() => ({
  attachSlackTargetsToAccounts: vi.fn(),
  listSlackApprovalTargets: vi.fn(),
  resolveSlackProviderEventTarget: vi.fn(),
}))

const teamsTargetMock = vi.hoisted(() => ({
  attachTeamsTargetsToAccounts: vi.fn(),
  listTeamsApprovalTargets: vi.fn(),
  resolveTeamsProviderEventTarget: vi.fn(),
}))

const linkSessionMock = vi.hoisted(() => ({
  LINK_SESSION_CODE_UNAVAILABLE: 'link_session_code_unavailable',
  createMediumLinkSession: vi.fn(),
}))
const rateLimitMock = vi.hoisted(() => ({ checkAndIncrement: vi.fn() }))

vi.mock('../src/middleware/externalSessionAuth.js', () => ({
  requireValidExternalSessionToken: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => {
    ;(req as express.Request & { externalAuth?: { userId: string } }).externalAuth = {
      userId: 'user-1',
    }
    next()
  },
}))

vi.mock('../src/middleware/mcpHostHttpMetrics.js', () => ({
  mcpHostHttpMetrics:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
}))

vi.mock('../src/services/workflowApprovalMediumIdentityService.js', () => identityServiceMock)
vi.mock('../src/services/workflowApprovalMediumPreferenceService.js', () => preferenceServiceMock)
vi.mock(
  '../src/services/workflowApprovalMediumTelegramProviderEventService.js',
  () => providerEventMock
)
vi.mock(
  '../src/services/workflowApprovalMediumTelegramVerificationService.js',
  () => telegramTargetMock
)
vi.mock('../src/services/workflowApprovalMediumSlackVerificationService.js', () => slackTargetMock)
vi.mock('../src/services/workflowApprovalMediumTeamsVerificationService.js', () => teamsTargetMock)
vi.mock('../src/services/workflowApprovalMediumLinkSessionService.js', () => linkSessionMock)
vi.mock('../src/services/rateLimiterService.js', () => rateLimitMock)

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use(createExternalWorkflowApprovalMediumsRouter({} as never))
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
    }
  )
  return app
}

const slackTarget = {
  id: 'slack:target',
  medium: 'slack',
  providerWorkspaceId: 'T123',
  channelNamespace: 'channels',
  channelName: 'slack-a',
}

const teamsTarget = {
  id: 'teams:target',
  medium: 'teams',
  providerWorkspaceId: 'tenant-1',
  channelNamespace: 'channels',
  channelName: 'teams-a',
}

const createdSession = {
  id: 'link-session-1',
  nonce: '123456',
  expiresAt: '2026-06-16T12:00:00.000Z',
  deepLinkUrl: null,
}

describe('external workflow approval medium link sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rateLimitMock.checkAndIncrement.mockResolvedValue({
      allowed: true,
      count: 1,
      remaining: 29,
      resetMs: Date.now() + 60_000,
      windowStartMs: Date.now(),
      backendAvailable: true,
    })
    linkSessionMock.createMediumLinkSession.mockReset()
    slackTargetMock.resolveSlackProviderEventTarget.mockReset()
  })

  it('creates a Slack link session for the picked channel with its workspace', async () => {
    slackTargetMock.resolveSlackProviderEventTarget.mockResolvedValueOnce(slackTarget)
    linkSessionMock.createMediumLinkSession.mockResolvedValueOnce(createdSession)

    await request(makeApp())
      .post('/external/workflow-approval-mediums/link-sessions')
      .send({ medium: 'slack', targetId: 'slack:target' })
      .expect(202, {
        linkSessionId: 'link-session-1',
        nonce: '123456',
        expiresAt: '2026-06-16T12:00:00.000Z',
        deepLinkUrl: null,
        target: slackTarget,
      })

    expect(linkSessionMock.createMediumLinkSession).toHaveBeenCalledWith({
      userId: 'user-1',
      medium: 'slack',
      providerWorkspaceId: 'T123',
      communicationChannelRef: 'channels/slack-a',
    })
  })

  it.each([
    ['slack', { medium: 'slack', providerWorkspaceId: 'T123' }, 'slack_target_required'],
    ['teams', { medium: 'teams', providerWorkspaceId: 'tenant-1' }, 'teams_target_required'],
    ['an unsupported medium', { medium: 'email' }, 'unsupported_medium'],
  ] as const)('answers 400 to a %s request without a target', async (_label, body, error) => {
    const app = makeApp()
    await request(app)
      .post('/external/workflow-approval-mediums/link-sessions')
      .send(body)
      .expect(400, { error })

    // Witness: a request with a target creates a session on the same app.
    slackTargetMock.resolveSlackProviderEventTarget.mockResolvedValueOnce(slackTarget)
    linkSessionMock.createMediumLinkSession.mockResolvedValueOnce(createdSession)
    await request(app)
      .post('/external/workflow-approval-mediums/link-sessions')
      .send({ medium: 'slack', targetId: 'slack:target' })
      .expect(202)
    expect(linkSessionMock.createMediumLinkSession).toHaveBeenCalledTimes(1)
  })

  it('answers 409 when the Slack workspace of the channel cannot be read', async () => {
    slackTargetMock.resolveSlackProviderEventTarget.mockRejectedValueOnce(
      new Error('slack_workspace_unavailable')
    )

    await request(makeApp())
      .post('/external/workflow-approval-mediums/link-sessions')
      .send({ medium: 'slack', targetId: 'slack:target' })
      .expect(409, { error: 'slack_workspace_unavailable' })

    expect(slackTargetMock.resolveSlackProviderEventTarget).toHaveBeenCalledTimes(1)
    expect(linkSessionMock.createMediumLinkSession).not.toHaveBeenCalled()
  })

  it.each([
    ['slack', slackTarget, slackTargetMock.resolveSlackProviderEventTarget],
    ['teams', teamsTarget, teamsTargetMock.resolveTeamsProviderEventTarget],
  ] as const)(
    'answers 503 link_session_code_unavailable when no code can be issued for %s',
    async (medium, target, resolveTarget) => {
      resolveTarget.mockResolvedValueOnce(target)
      linkSessionMock.createMediumLinkSession.mockRejectedValueOnce(
        new Error(LINK_SESSION_CODE_UNAVAILABLE)
      )

      await request(makeApp())
        .post('/external/workflow-approval-mediums/link-sessions')
        .send({ medium, targetId: target.id })
        .expect(503, { error: 'link_session_code_unavailable' })

      expect(linkSessionMock.createMediumLinkSession).toHaveBeenCalledTimes(1)
      expect(linkSessionMock.createMediumLinkSession).toHaveBeenCalledWith({
        userId: 'user-1',
        medium,
        providerWorkspaceId: target.providerWorkspaceId,
        communicationChannelRef: `${target.channelNamespace}/${target.channelName}`,
      })
    }
  )
})
