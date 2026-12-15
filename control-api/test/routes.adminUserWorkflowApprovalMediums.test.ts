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

vi.mock('../src/services/directory/index.js', () => directorySvc)
vi.mock('../src/services/workflowApprovalMediumIdentityService.js', () => ({
  disableVerifiedMediumAccount: mediumSvc.disableVerifiedMediumAccount,
}))
vi.mock('../src/services/workflowApprovalMediumPreferenceService.js', () => ({
  listVerifiedMediumAccountsWithPreference: mediumSvc.listVerifiedMediumAccountsWithPreference,
  preferVerifiedMediumAccount: mediumSvc.preferVerifiedMediumAccount,
}))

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
    instance.use(createAdminRouter(gatewayStub as unknown as K8sGateway))
    return instance
  }

  beforeEach(() => {
    Object.values(directorySvc).forEach(fn => fn.mockReset())
    Object.values(mediumSvc).forEach(fn => fn.mockReset())
  })

  it('manages verified media without mutating profile contact channels', async () => {
    const accountId = '11111111-1111-4111-8111-111111111111'
    directorySvc.getAdminUserContext.mockResolvedValue({
      id: 'u1',
      email: 'user@example.com',
      channels: { emails: [], slackUserNames: [], telegramIds: [] },
    })
    mediumSvc.listVerifiedMediumAccountsWithPreference.mockResolvedValue([
      {
        id: accountId,
        userId: 'u1',
        medium: 'telegram',
        providerUserId: '9001',
        providerWorkspaceId: null,
        providerChannelId: '9001',
        isPreferred: true,
      },
    ])
    mediumSvc.preferVerifiedMediumAccount.mockResolvedValue({
      id: accountId,
      userId: 'u1',
      medium: 'telegram',
      providerUserId: '9001',
      providerWorkspaceId: null,
      providerChannelId: '9001',
      isPreferred: true,
    })
    mediumSvc.disableVerifiedMediumAccount.mockResolvedValue(true)

    const listed = await request(app()).get('/admin/users/u1/workflow-approval-mediums').expect(200)
    expect(listed.body.items).toHaveLength(1)
    expect(mediumSvc.listVerifiedMediumAccountsWithPreference).toHaveBeenCalledWith('u1')

    await request(app())
      .put(`/admin/users/u1/workflow-approval-mediums/${accountId}/preference`)
      .expect(200)
    expect(mediumSvc.preferVerifiedMediumAccount).toHaveBeenCalledWith({
      userId: 'u1',
      accountId,
    })

    await request(app())
      .delete(`/admin/users/u1/workflow-approval-mediums/${accountId}`)
      .expect(204)
    expect(mediumSvc.disableVerifiedMediumAccount).toHaveBeenCalledWith({ userId: 'u1', accountId })
    expect(directorySvc.updateAdminUserContext).not.toHaveBeenCalled()
  })

  it('no longer creates link sessions', async () => {
    directorySvc.getAdminUserContext.mockResolvedValue({ id: 'u1' })
    mediumSvc.listVerifiedMediumAccountsWithPreference.mockResolvedValue([])
    const instance = app()

    await request(instance)
      .post('/admin/users/u1/workflow-approval-mediums/link-sessions')
      .send({ medium: 'slack', providerWorkspaceId: 'T123' })
      .expect(404)
    expect(directorySvc.getAdminUserContext).not.toHaveBeenCalled()

    // Witness: the same router looks the user up and answers on the list route.
    await request(instance).get('/admin/users/u1/workflow-approval-mediums').expect(200)
    expect(directorySvc.getAdminUserContext).toHaveBeenCalledWith('u1')
    expect(mediumSvc.listVerifiedMediumAccountsWithPreference).toHaveBeenCalledTimes(1)
  })
})
