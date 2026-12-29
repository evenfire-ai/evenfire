import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { CHALLENGE_CODE_UNAVAILABLE } from '../src/services/workflowApprovalMediumTelegramVerificationService.js'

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
  CHALLENGE_CODE_UNAVAILABLE: 'challenge_code_unavailable',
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
const identityRevocationMock = vi.hoisted(() => ({
  disableIdentityByIdForUser: vi.fn(),
  listActiveIdentitiesWithoutAccount: vi.fn(),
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
vi.mock('../src/services/externalChannelIdentityRevocationService.js', () => identityRevocationMock)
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

describe('external workflow approval medium routes', () => {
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
    slackTargetMock.attachSlackTargetsToAccounts.mockImplementation(
      async (_gateway: unknown, _userId: string, accounts: unknown[]) => accounts
    )
    teamsTargetMock.attachTeamsTargetsToAccounts.mockImplementation(
      async (_gateway: unknown, _userId: string, accounts: unknown[]) => accounts
    )
    identityRevocationMock.listActiveIdentitiesWithoutAccount.mockResolvedValue([])
  })

  it('rejects Telegram manual provider identity challenges', async () => {
    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({ medium: 'telegram', providerUserId: '123', providerChannelId: '123' })
      .expect(400, { error: 'telegram_target_required' })

    expect(identityServiceMock.createMediumChallenge).not.toHaveBeenCalled()
    expect(telegramTargetMock.createTelegramProviderEventChallenge).not.toHaveBeenCalled()
  })

  it('rejects Telegram target challenges that include manual provider identity', async () => {
    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({
        medium: 'telegram',
        providerUserId: '123',
        targetId: 'telegram:target',
      })
      .expect(400, { error: 'telegram_provider_identity_not_allowed' })

    expect(identityServiceMock.createMediumChallenge).not.toHaveBeenCalled()
    expect(telegramTargetMock.createTelegramProviderEventChallenge).not.toHaveBeenCalled()
  })

  it('keeps non-Telegram and non-Slack legacy challenges available', async () => {
    identityServiceMock.createMediumChallenge.mockResolvedValueOnce({
      id: 'challenge-1',
      expiresAt: '2026-06-02T12:00:00.000Z',
    })

    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({
        medium: 'discord',
        providerUserId: 'D123',
        providerWorkspaceId: 'guild-1',
      })
      .expect(202)

    expect(identityServiceMock.createMediumChallenge).toHaveBeenCalledWith({
      userId: 'user-1',
      identity: {
        medium: 'discord',
        providerUserId: 'D123',
        providerWorkspaceId: 'guild-1',
        providerChannelId: null,
      },
    })
  })

  it('creates Telegram target-scoped provider-event challenges', async () => {
    telegramTargetMock.createTelegramProviderEventChallenge.mockResolvedValueOnce({
      challengeId: 'challenge-1',
      code: '123456',
      expiresAt: '2026-06-02T12:00:00.000Z',
      target: { id: 'telegram:target', medium: 'telegram' },
    })

    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({ medium: 'telegram', targetId: 'telegram:target' })
      .expect(202)

    expect(telegramTargetMock.createTelegramProviderEventChallenge).toHaveBeenCalledWith({
      gateway: {},
      userId: 'user-1',
      targetId: 'telegram:target',
    })
  })

  it('answers 503 challenge_code_unavailable when no code can be issued', async () => {
    telegramTargetMock.createTelegramProviderEventChallenge.mockRejectedValueOnce(
      new Error(CHALLENGE_CODE_UNAVAILABLE)
    )

    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({ medium: 'telegram', targetId: 'telegram:target' })
      .expect(503, { error: 'challenge_code_unavailable' })

    expect(telegramTargetMock.createTelegramProviderEventChallenge).toHaveBeenCalledTimes(1)
  })

  it('rejects Telegram link sessions because Telegram verification must be target-scoped', async () => {
    await request(makeApp())
      .post('/external/workflow-approval-mediums/link-sessions')
      .send({ medium: 'telegram', targetId: 'telegram:target' })
      .expect(400, { error: 'telegram_target_required' })

    expect(linkSessionMock.createMediumLinkSession).not.toHaveBeenCalled()
  })

  it('rejects Slack generic challenges because Slack verification must be target-scoped', async () => {
    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'D123',
      })
      .expect(400, { error: 'slack_target_required' })
  })

  it('creates Teams link sessions without a thread reply choice', async () => {
    teamsTargetMock.resolveTeamsProviderEventTarget.mockResolvedValueOnce({
      id: 'teams:target',
      medium: 'teams',
      providerWorkspaceId: 'tenant-1',
      channelNamespace: 'channels',
      channelName: 'teams-a',
    })
    linkSessionMock.createMediumLinkSession.mockResolvedValueOnce({
      id: 'link-session-1',
      nonce: '123456',
      expiresAt: '2026-06-16T12:00:00.000Z',
      deepLinkUrl: null,
    })

    await request(makeApp())
      .post('/external/workflow-approval-mediums/link-sessions')
      .send({ medium: 'teams', targetId: 'teams:target', replyInThreads: false })
      .expect(202)

    // A thread reply choice in the body is not part of the session.
    expect(linkSessionMock.createMediumLinkSession).toHaveBeenCalledWith({
      userId: 'user-1',
      medium: 'teams',
      providerWorkspaceId: 'tenant-1',
      communicationChannelRef: 'channels/teams-a',
    })
  })

  it('lists disabled medium accounts only when requested', async () => {
    preferenceServiceMock.listVerifiedMediumAccountsWithPreference.mockResolvedValueOnce([
      {
        id: 'account-1',
        medium: 'telegram',
        providerUserId: '777',
        providerChannelId: '777',
        disabledAt: '2026-06-05T18:00:00.000Z',
      },
    ])
    providerEventMock.attachTelegramTargetsToAccounts.mockResolvedValueOnce([
      {
        id: 'account-1',
        medium: 'telegram',
        providerUserId: '777',
        providerChannelId: '777',
        disabledAt: '2026-06-05T18:00:00.000Z',
        targets: [],
      },
    ])

    await request(makeApp())
      .get('/external/workflow-approval-mediums?includeDisabled=true')
      .expect(200)

    expect(preferenceServiceMock.listVerifiedMediumAccountsWithPreference).toHaveBeenCalledWith(
      'user-1',
      { includeDisabled: true }
    )
    expect(providerEventMock.attachTelegramTargetsToAccounts).toHaveBeenCalledWith(
      {},
      'user-1',
      expect.arrayContaining([expect.objectContaining({ id: 'account-1' })])
    )
    expect(slackTargetMock.attachSlackTargetsToAccounts).toHaveBeenCalledWith(
      {},
      'user-1',
      expect.arrayContaining([expect.objectContaining({ id: 'account-1' })])
    )
    expect(teamsTargetMock.attachTeamsTargetsToAccounts).toHaveBeenCalledWith(
      {},
      'user-1',
      expect.arrayContaining([expect.objectContaining({ id: 'account-1' })])
    )
  })

  it('lists medium accounts without an added user quota', async () => {
    preferenceServiceMock.listVerifiedMediumAccountsWithPreference.mockResolvedValue([])
    await request(makeApp()).get('/external/workflow-approval-mediums').expect(200)
    expect(preferenceServiceMock.listVerifiedMediumAccountsWithPreference).toHaveBeenCalled()
    expect(rateLimitMock.checkAndIncrement).not.toHaveBeenCalled()
  })

  it('creates medium challenges without an added user quota', async () => {
    identityServiceMock.createMediumChallenge.mockResolvedValue({
      id: 'challenge-parity',
      nonce: '123456',
    })
    await request(makeApp())
      .post('/external/workflow-approval-mediums/challenges')
      .send({ medium: 'email', providerUserId: 'user@example.test' })
      .expect(202)
    expect(identityServiceMock.createMediumChallenge).toHaveBeenCalled()
    expect(rateLimitMock.checkAndIncrement).not.toHaveBeenCalled()
  })

  it('deletes workflow approval medium records through the Telegram association service', async () => {
    providerEventMock.disableVerifiedMediumAccountWithTelegramAssociations.mockResolvedValueOnce(
      true
    )

    await request(makeApp())
      .delete('/external/workflow-approval-mediums/99999999-8888-7777-6666-555555555555')
      .expect(204)

    expect(
      providerEventMock.disableVerifiedMediumAccountWithTelegramAssociations
    ).toHaveBeenCalledWith({
      gateway: {},
      userId: 'user-1',
      accountId: '99999999-8888-7777-6666-555555555555',
    })
  })

  it("lists the person's identities without an account row next to the account items", async () => {
    const account = {
      id: 'account-1',
      medium: 'slack',
      providerUserId: 'U0SENDER1',
      providerChannelId: 'D0CONV1',
      disabledAt: null,
    }
    preferenceServiceMock.listVerifiedMediumAccountsWithPreference.mockResolvedValueOnce([account])
    providerEventMock.attachTelegramTargetsToAccounts.mockResolvedValueOnce([account])
    const identity = {
      id: '11111111-2222-4333-8444-555555555555',
      medium: 'slack',
      providerWorkspaceId: 'T0FIXTURE1',
      createdAt: '2026-06-05T18:00:00.000Z',
    }
    identityRevocationMock.listActiveIdentitiesWithoutAccount.mockResolvedValueOnce([identity])

    const response = await request(makeApp()).get('/external/workflow-approval-mediums').expect(200)

    expect(response.body).toEqual({ items: [account], identities: [identity] })
    expect(identityRevocationMock.listActiveIdentitiesWithoutAccount).toHaveBeenCalledWith('user-1')
  })

  it("ends one of the person's identities by its id with user_unlink", async () => {
    identityRevocationMock.disableIdentityByIdForUser.mockResolvedValueOnce(true)

    await request(makeApp())
      .delete('/external/workflow-approval-mediums/identities/11111111-2222-4333-8444-555555555555')
      .expect(204)

    expect(identityRevocationMock.disableIdentityByIdForUser).toHaveBeenCalledWith({
      userId: 'user-1',
      identityId: '11111111-2222-4333-8444-555555555555',
      reason: 'user_unlink',
    })
    // The identity path is not taken by the account delete.
    expect(
      providerEventMock.disableVerifiedMediumAccountWithTelegramAssociations
    ).not.toHaveBeenCalled()
  })

  it('answers 404 identity_not_found when no active identity of the person has that id', async () => {
    identityRevocationMock.disableIdentityByIdForUser.mockResolvedValueOnce(false)

    const response = await request(makeApp())
      .delete('/external/workflow-approval-mediums/identities/11111111-2222-4333-8444-555555555555')
      .expect(404)

    expect(response.body).toEqual({ error: 'identity_not_found' })
    expect(identityRevocationMock.disableIdentityByIdForUser).toHaveBeenCalledTimes(1)
  })

  it('answers 409 identity_has_account when an active account row of the key refuses the delete', async () => {
    identityRevocationMock.disableIdentityByIdForUser.mockRejectedValueOnce(
      new Error('identity_has_account')
    )

    const response = await request(makeApp())
      .delete('/external/workflow-approval-mediums/identities/11111111-2222-4333-8444-555555555555')
      .expect(409)

    expect(response.body).toEqual({ error: 'identity_has_account' })
    expect(identityRevocationMock.disableIdentityByIdForUser).toHaveBeenCalledTimes(1)
  })

  it('answers 400 invalid_identity_id for an identity id that is not a UUID and reads nothing', async () => {
    const response = await request(makeApp())
      .delete('/external/workflow-approval-mediums/identities/not-a-uuid')
      .expect(400)

    expect(response.body).toEqual({ error: 'invalid_identity_id' })
    expect(identityRevocationMock.disableIdentityByIdForUser).not.toHaveBeenCalled()

    // Witness: the same request with a UUID reaches the service.
    identityRevocationMock.disableIdentityByIdForUser.mockResolvedValueOnce(true)
    await request(makeApp())
      .delete('/external/workflow-approval-mediums/identities/11111111-2222-4333-8444-555555555555')
      .expect(204)
    expect(identityRevocationMock.disableIdentityByIdForUser).toHaveBeenCalledTimes(1)
  })

  it('updates workflow approval medium display names for the authenticated user', async () => {
    preferenceServiceMock.updateVerifiedMediumAccountDisplayName.mockResolvedValueOnce({
      id: '99999999-8888-7777-6666-555555555555',
      displayName: 'Leadership',
    })

    await request(makeApp())
      .patch(
        '/external/workflow-approval-mediums/99999999-8888-7777-6666-555555555555/display-name'
      )
      .send({ displayName: '  Leadership  ' })
      .expect(200, {
        ok: true,
        account: {
          id: '99999999-8888-7777-6666-555555555555',
          displayName: 'Leadership',
        },
      })

    expect(preferenceServiceMock.updateVerifiedMediumAccountDisplayName).toHaveBeenCalledWith({
      userId: 'user-1',
      accountId: '99999999-8888-7777-6666-555555555555',
      displayName: 'Leadership',
    })
  })

  it('rejects invalid workflow approval medium display names', async () => {
    await request(makeApp())
      .patch(
        '/external/workflow-approval-mediums/99999999-8888-7777-6666-555555555555/display-name'
      )
      .send({})
      .expect(400, { error: 'display_name_required' })

    await request(makeApp())
      .patch(
        '/external/workflow-approval-mediums/99999999-8888-7777-6666-555555555555/display-name'
      )
      .send({ displayName: 123 })
      .expect(400, { error: 'display_name_must_be_string' })

    expect(preferenceServiceMock.updateVerifiedMediumAccountDisplayName).not.toHaveBeenCalled()
  })
})
