import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminRouter } from '../src/routes/admin/index.js'

const directorySvc = vi.hoisted(() => ({
  adminDeleteTeam: vi.fn(),
  createInvitation: vi.fn(),
  createTeamForUser: vi.fn(),
  findMembership: vi.fn(),
  getAdminUserContext: vi.fn(),
  getTeamAgents: vi.fn(),
  getTeamById: vi.fn(),
  getTeamContexts: vi.fn(),
  getUserAgents: vi.fn(),
  getUserContexts: vi.fn(),
  listTeamsByAgent: vi.fn(),
  listTeamsByContext: vi.fn(),
  listUsersByAgent: vi.fn(),
  listUsersByContext: vi.fn(),
  listUsers: vi.fn(),
  listMembers: vi.fn(),
  listPendingInvitationsForTeam: vi.fn(),
  listTeams: vi.fn(),
  renameTeam: vi.fn(),
  resendInvitation: vi.fn(),
  revokePendingInvitation: vi.fn(),
  setTeamAgents: vi.fn(),
  setTeamContexts: vi.fn(),
  setUserAgents: vi.fn(),
  setUserContexts: vi.fn(),
  softDeleteMember: vi.fn(),
  updateAdminUserContext: vi.fn(),
  updateMemberRole: vi.fn(),
}))
const mediumSvc = vi.hoisted(() => ({
  disableVerifiedMediumAccount: vi.fn(),
  listVerifiedMediumAccountsWithPreference: vi.fn(),
  preferVerifiedMediumAccount: vi.fn(),
}))

const revocationSvc = vi.hoisted(() => ({
  disableIdentityByIdForUser: vi.fn(),
  listActiveIdentitiesWithoutAccount: vi.fn(),
  listEndedIdentities: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => directorySvc)
vi.mock('../src/services/externalChannelIdentityRevocationService.js', () => revocationSvc)
vi.mock('../src/services/workflowApprovalMediumIdentityService.js', () => ({
  disableVerifiedMediumAccount: mediumSvc.disableVerifiedMediumAccount,
}))
vi.mock('../src/services/workflowApprovalMediumPreferenceService.js', () => ({
  listVerifiedMediumAccountsWithPreference: mediumSvc.listVerifiedMediumAccountsWithPreference,
  preferVerifiedMediumAccount: mediumSvc.preferVerifiedMediumAccount,
}))

const USER_1 = '55555555-5555-4555-8555-555555555501'
const USER_2 = '55555555-5555-4555-8555-555555555502'
const ADMIN = '55555555-5555-4555-8555-555555555503'

describe('routes/admin user workflow approval media', () => {
  const gatewayStub = {
    listResource: vi.fn(async () => []),
    getResource: vi.fn(async () => ({}) as never),
    createResource: vi.fn(async () => ({}) as never),
    updateResource: vi.fn(async () => ({}) as never),
    deleteResource: vi.fn(async () => ({}) as never),
    listSecrets: vi.fn(async () => []),
    createSecret: vi.fn(async () => ({}) as never),
    updateSecret: vi.fn(async () => ({}) as never),
    deleteSecret: vi.fn(async () => ({}) as never),
    getHostOverview: vi.fn(async () => ({}) as never),
  }

  function app() {
    const instance = express()
    instance.use(express.json())
    instance.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = { sub: ADMIN }
      next()
    })
    instance.use(createAdminRouter(gatewayStub as unknown as K8sGateway))
    return instance
  }

  beforeEach(() => {
    Object.values(directorySvc).forEach(fn => fn.mockReset())
    Object.values(mediumSvc).forEach(fn => fn.mockReset())
    Object.values(revocationSvc).forEach(fn => fn.mockReset())
    revocationSvc.listActiveIdentitiesWithoutAccount.mockResolvedValue([])
    revocationSvc.listEndedIdentities.mockResolvedValue([])
  })

  it('lists identities without an account row and ended identities next to the account rows', async () => {
    const identityId = '22222222-2222-4222-8222-222222222222'
    directorySvc.getAdminUserContext.mockResolvedValue({ id: USER_1 })
    mediumSvc.listVerifiedMediumAccountsWithPreference.mockResolvedValue([])
    const identity = {
      id: identityId,
      medium: 'slack',
      providerWorkspaceId: 'T0FIXTURE1',
      createdAt: '2026-12-01T10:00:00.000Z',
    }
    revocationSvc.listActiveIdentitiesWithoutAccount.mockResolvedValue([identity])
    const ended = {
      id: '44444444-4444-4444-8444-444444444444',
      medium: 'teams',
      reason: 'email_revalidation',
      endedAt: '2026-12-02T10:00:00.000Z',
    }
    revocationSvc.listEndedIdentities.mockResolvedValue([ended])

    const listed = await request(app())
      .get(`/admin/users/${USER_1}/workflow-approval-mediums`)
      .expect(200)

    expect(listed.body).toEqual({ items: [], identities: [identity], endedIdentities: [ended] })
    expect(revocationSvc.listActiveIdentitiesWithoutAccount).toHaveBeenCalledWith(USER_1)
    expect(revocationSvc.listEndedIdentities).toHaveBeenCalledWith(USER_1)
  })

  it('ends an identity of the user in the path by its id as an administrator removal', async () => {
    const identityId = '22222222-2222-4222-8222-222222222222'
    revocationSvc.disableIdentityByIdForUser.mockResolvedValueOnce(true)

    await request(app())
      .delete(`/admin/users/${USER_1}/workflow-approval-mediums/identities/${identityId}`)
      .expect(204)
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledWith({
      userId: USER_1,
      identityId,
      reason: 'admin_removal',
      removedBy: ADMIN,
    })
    // The account-row delete is a different route and is not reached.
    expect(mediumSvc.disableVerifiedMediumAccount).not.toHaveBeenCalled()

    revocationSvc.disableIdentityByIdForUser.mockResolvedValueOnce(false)
    await request(app())
      .delete(`/admin/users/${USER_2}/workflow-approval-mediums/identities/${identityId}`)
      .expect(404)
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenLastCalledWith({
      userId: USER_2,
      identityId,
      reason: 'admin_removal',
      removedBy: ADMIN,
    })
  })

  it('answers 409 identity_has_account when an active account row of the key refuses the delete', async () => {
    const identityId = '22222222-2222-4222-8222-222222222222'
    const userId = USER_1
    revocationSvc.disableIdentityByIdForUser.mockRejectedValueOnce(
      new Error('identity_has_account')
    )

    const response = await request(app())
      .delete(`/admin/users/${userId}/workflow-approval-mediums/identities/${identityId}`)
      .expect(409)

    expect(response.body).toEqual({ error: 'identity_has_account' })
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledTimes(1)
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledWith({
      userId,
      identityId,
      reason: 'admin_removal',
      removedBy: ADMIN,
    })
  })

  it('refuses an identity id that is not a UUID before reaching the service', async () => {
    await request(app())
      .delete(`/admin/users/${USER_1}/workflow-approval-mediums/identities/not-a-uuid`)
      .expect(400, { error: 'Invalid identity id format' })
    expect(revocationSvc.disableIdentityByIdForUser).not.toHaveBeenCalled()

    // Witness: the same route with a UUID reaches the service.
    revocationSvc.disableIdentityByIdForUser.mockResolvedValueOnce(true)
    await request(app())
      .delete(
        `/admin/users/${USER_1}/workflow-approval-mediums/identities/33333333-3333-4333-8333-333333333333`
      )
      .expect(204)
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledTimes(1)
  })

  it('refuses a user id that is not a UUID before reaching the service', async () => {
    const identityId = '33333333-3333-4333-8333-333333333333'
    await request(app())
      .delete(`/admin/users/not-a-uuid/workflow-approval-mediums/identities/${identityId}`)
      .expect(400, { error: 'Invalid user id format' })
    // The user id is checked first, also when the identity id is malformed too.
    await request(app())
      .delete('/admin/users/not-a-uuid/workflow-approval-mediums/identities/not-a-uuid')
      .expect(400, { error: 'Invalid user id format' })
    expect(revocationSvc.disableIdentityByIdForUser).not.toHaveBeenCalled()

    // Witness: the same request with a UUID user id reaches the service once.
    revocationSvc.disableIdentityByIdForUser.mockResolvedValueOnce(true)
    await request(app())
      .delete(`/admin/users/${USER_1}/workflow-approval-mediums/identities/${identityId}`)
      .expect(204)
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledTimes(1)
    expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledWith({
      userId: USER_1,
      identityId,
      reason: 'admin_removal',
      removedBy: ADMIN,
    })
  })

  it('manages verified media without mutating profile contact channels', async () => {
    const accountId = '11111111-1111-4111-8111-111111111111'
    directorySvc.getAdminUserContext.mockResolvedValue({
      id: USER_1,
      email: 'user@example.com',
      channels: { emails: [], slackUserNames: [], telegramIds: [] },
    })
    mediumSvc.listVerifiedMediumAccountsWithPreference.mockResolvedValue([
      {
        id: accountId,
        userId: USER_1,
        medium: 'telegram',
        providerUserId: '9001',
        providerWorkspaceId: null,
        providerChannelId: '9001',
        isPreferred: true,
      },
    ])
    mediumSvc.preferVerifiedMediumAccount.mockResolvedValue({
      id: accountId,
      userId: USER_1,
      medium: 'telegram',
      providerUserId: '9001',
      providerWorkspaceId: null,
      providerChannelId: '9001',
      isPreferred: true,
    })
    mediumSvc.disableVerifiedMediumAccount.mockResolvedValue(true)

    const listed = await request(app())
      .get(`/admin/users/${USER_1}/workflow-approval-mediums`)
      .expect(200)
    expect(listed.body.items).toHaveLength(1)
    expect(mediumSvc.listVerifiedMediumAccountsWithPreference).toHaveBeenCalledWith(USER_1)

    await request(app())
      .put(`/admin/users/${USER_1}/workflow-approval-mediums/${accountId}/preference`)
      .expect(200)
    expect(mediumSvc.preferVerifiedMediumAccount).toHaveBeenCalledWith({
      userId: USER_1,
      accountId,
    })

    await request(app())
      .delete(`/admin/users/${USER_1}/workflow-approval-mediums/${accountId}`)
      .expect(204)
    expect(mediumSvc.disableVerifiedMediumAccount).toHaveBeenCalledWith({
      userId: USER_1,
      accountId,
      removedBy: ADMIN,
    })
    expect(directorySvc.updateAdminUserContext).not.toHaveBeenCalled()
  })

  it('no longer creates link sessions', async () => {
    directorySvc.getAdminUserContext.mockResolvedValue({ id: USER_1 })
    mediumSvc.listVerifiedMediumAccountsWithPreference.mockResolvedValue([])
    const instance = app()

    await request(instance)
      .post(`/admin/users/${USER_1}/workflow-approval-mediums/link-sessions`)
      .send({ medium: 'slack', providerWorkspaceId: 'T123' })
      .expect(404)
    expect(directorySvc.getAdminUserContext).not.toHaveBeenCalled()

    // Witness: the same router looks the user up and answers on the list route.
    await request(instance).get(`/admin/users/${USER_1}/workflow-approval-mediums`).expect(200)
    expect(directorySvc.getAdminUserContext).toHaveBeenCalledWith(USER_1)
    expect(mediumSvc.listVerifiedMediumAccountsWithPreference).toHaveBeenCalledTimes(1)
  })
})
