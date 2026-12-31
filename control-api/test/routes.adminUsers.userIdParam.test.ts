import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'

const directorySvc = vi.hoisted(() => ({
  createAdminUser: vi.fn(),
  createPasswordSetupInvitationForUser: vi.fn(),
  findMembership: vi.fn(),
  getAdminUserContext: vi.fn(),
  getUserAgents: vi.fn(),
  getUserContexts: vi.fn(),
  listTeams: vi.fn(),
  listUsers: vi.fn(),
  retireDesktopUser: vi.fn(),
  setUserAgents: vi.fn(),
  setUserContexts: vi.fn(),
  updateAdminUserContext: vi.fn(),
}))
const serviceErrors = vi.hoisted(() => ({
  AgentGrantPreconditionError: class AgentGrantPreconditionError extends Error {},
  DesktopUserRetirementError: class DesktopUserRetirementError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  },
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

const designationSvc = vi.hoisted(() => ({
  demoteUser: vi.fn(),
  promoteUser: vi.fn(),
  retireUser: vi.fn(),
}))
const addressSvc = vi.hoisted(() => ({ changeEmail: vi.fn(), newAddressOf: vi.fn() }))
const exclusionSvc = vi.hoisted(() => ({
  excludeMember: vi.fn(),
  listExclusions: vi.fn(),
  parseExclusionScope: vi.fn(),
  revertExclusion: vi.fn(),
}))

vi.mock('../src/services/directory/index.js', () => ({
  ...directorySvc,
  AgentGrantPreconditionError: serviceErrors.AgentGrantPreconditionError,
  DesktopUserRetirementError: serviceErrors.DesktopUserRetirementError,
}))
vi.mock('../src/services/externalChannelExclusionService.js', () => exclusionSvc)
vi.mock('../src/services/identity/designation.js', () => designationSvc)
vi.mock('../src/services/identity/accountEmail.js', () => addressSvc)
vi.mock('../src/services/externalChannelIdentityRevocationService.js', () => revocationSvc)
vi.mock('../src/services/workflowApprovalMediumIdentityService.js', () => ({
  disableVerifiedMediumAccount: mediumSvc.disableVerifiedMediumAccount,
}))
vi.mock('../src/services/workflowApprovalMediumPreferenceService.js', () => ({
  listVerifiedMediumAccountsWithPreference: mediumSvc.listVerifiedMediumAccountsWithPreference,
  preferVerifiedMediumAccount: mediumSvc.preferVerifiedMediumAccount,
}))

const TEST_ADMIN_SUB = '77777777-7777-4777-8777-777777777700'
const USER_1 = '77777777-7777-4777-8777-777777777701'
const TEAM_1 = '77777777-7777-4777-8777-777777777702'
const ACCOUNT_1 = '77777777-7777-4777-8777-777777777703'
const IDENTITY_1 = '77777777-7777-4777-8777-777777777704'
const EXCLUSION_1 = '77777777-7777-4777-8777-777777777705'
const MALFORMED = 'not-a-uuid'

const gatewayStub = { listResource: vi.fn(async () => []) }

// The router under test: the admin users router (which also registers the user access and
// agent-grant routes) behind an admin authentication stub, as the admin app mounts it.
function createApp() {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = { sub: TEST_ADMIN_SUB }
    next()
  })
  app.use(createAdminUsersRouter(gatewayStub as unknown as K8sGateway))
  return app
}

type Row = {
  method: 'get' | 'put' | 'post' | 'delete'
  path: (userId: string) => string
  body?: Record<string, unknown>
  // The mock each route reaches with its user id; never called for a malformed id.
  reached: () => ReturnType<typeof vi.fn>
  // What the route answers with a well-formed id, proving the request reached its handler.
  witness: (userId: string, response: request.Response) => void
}

const rows: Array<[string, Row]> = [
  [
    'GET /admin/users/:userId/teams',
    {
      method: 'get',
      path: id => `/admin/users/${id}/teams`,
      reached: () => directorySvc.listTeams,
      witness: id => expect(directorySvc.listTeams).toHaveBeenCalledWith(id, ''),
    },
  ],
  [
    'GET /admin/users/:userId/workflow-approval-mediums',
    {
      method: 'get',
      path: id => `/admin/users/${id}/workflow-approval-mediums`,
      reached: () => directorySvc.getAdminUserContext,
      witness: id => expect(directorySvc.getAdminUserContext).toHaveBeenCalledWith(id),
    },
  ],
  [
    'DELETE /admin/users/:userId/workflow-approval-mediums/identities/:identityId',
    {
      method: 'delete',
      path: id => `/admin/users/${id}/workflow-approval-mediums/identities/${IDENTITY_1}`,
      reached: () => revocationSvc.disableIdentityByIdForUser,
      witness: id =>
        expect(revocationSvc.disableIdentityByIdForUser).toHaveBeenCalledWith({
          userId: id,
          identityId: IDENTITY_1,
          reason: 'admin_removal',
          removedBy: TEST_ADMIN_SUB,
        }),
    },
  ],
  [
    'PUT /admin/users/:userId/workflow-approval-mediums/:accountId/preference',
    {
      method: 'put',
      path: id => `/admin/users/${id}/workflow-approval-mediums/${ACCOUNT_1}/preference`,
      reached: () => mediumSvc.preferVerifiedMediumAccount,
      witness: id =>
        expect(mediumSvc.preferVerifiedMediumAccount).toHaveBeenCalledWith({
          userId: id,
          accountId: ACCOUNT_1,
        }),
    },
  ],
  [
    'DELETE /admin/users/:userId/workflow-approval-mediums/:accountId',
    {
      method: 'delete',
      path: id => `/admin/users/${id}/workflow-approval-mediums/${ACCOUNT_1}`,
      reached: () => mediumSvc.disableVerifiedMediumAccount,
      witness: id =>
        expect(mediumSvc.disableVerifiedMediumAccount).toHaveBeenCalledWith({
          userId: id,
          accountId: ACCOUNT_1,
          removedBy: TEST_ADMIN_SUB,
        }),
    },
  ],
  [
    'GET /admin/users/:userId/external-channel-exclusions',
    {
      method: 'get',
      path: id => `/admin/users/${id}/external-channel-exclusions`,
      reached: () => exclusionSvc.listExclusions,
      witness: id => expect(exclusionSvc.listExclusions).toHaveBeenCalledWith(id),
    },
  ],
  [
    'POST /admin/users/:userId/external-channel-exclusions',
    {
      method: 'post',
      path: id => `/admin/users/${id}/external-channel-exclusions`,
      body: { scope: { kind: 'telegram' } },
      reached: () => exclusionSvc.excludeMember,
      witness: id =>
        expect(exclusionSvc.excludeMember).toHaveBeenCalledWith({
          userId: id,
          scope: { kind: 'telegram' },
          createdBy: TEST_ADMIN_SUB,
        }),
    },
  ],
  [
    'DELETE /admin/users/:userId/external-channel-exclusions/:exclusionId',
    {
      method: 'delete',
      path: id => `/admin/users/${id}/external-channel-exclusions/${EXCLUSION_1}`,
      reached: () => exclusionSvc.revertExclusion,
      witness: id =>
        expect(exclusionSvc.revertExclusion).toHaveBeenCalledWith({
          userId: id,
          exclusionId: EXCLUSION_1,
          revertedBy: TEST_ADMIN_SUB,
        }),
    },
  ],
  [
    'POST /admin/users/:userId/invitations/password-setup/resend',
    {
      method: 'post',
      path: id => `/admin/users/${id}/invitations/password-setup/resend`,
      reached: () => directorySvc.createPasswordSetupInvitationForUser,
      witness: id =>
        expect(directorySvc.createPasswordSetupInvitationForUser).toHaveBeenCalledWith(id),
    },
  ],
  [
    'GET /admin/users/:userId/context',
    {
      method: 'get',
      path: id => `/admin/users/${id}/context`,
      reached: () => directorySvc.getAdminUserContext,
      witness: id => expect(directorySvc.getAdminUserContext).toHaveBeenCalledWith(id),
    },
  ],
  [
    'PUT /admin/users/:userId/context',
    {
      method: 'put',
      path: id => `/admin/users/${id}/context`,
      body: { email: 'member@example.test' },
      reached: () => directorySvc.updateAdminUserContext,
      witness: id =>
        expect(directorySvc.updateAdminUserContext).toHaveBeenCalledWith(
          id,
          'member@example.test',
          undefined,
          undefined
        ),
    },
  ],
  [
    'GET /admin/users/:userId/memberships/:teamId',
    {
      method: 'get',
      path: id => `/admin/users/${id}/memberships/${TEAM_1}`,
      reached: () => directorySvc.findMembership,
      witness: id => expect(directorySvc.findMembership).toHaveBeenCalledWith(id, TEAM_1),
    },
  ],
  [
    'GET /admin/users/:userId/contexts',
    {
      method: 'get',
      path: id => `/admin/users/${id}/contexts`,
      reached: () => directorySvc.getUserContexts,
      witness: id => expect(directorySvc.getUserContexts).toHaveBeenCalledWith(id),
    },
  ],
  [
    'PUT /admin/users/:userId/contexts',
    {
      method: 'put',
      path: id => `/admin/users/${id}/contexts`,
      body: { contextIds: [] },
      reached: () => directorySvc.getUserContexts,
      witness: id => expect(directorySvc.getUserContexts).toHaveBeenCalledWith(id),
    },
  ],
  [
    'GET /admin/users/:userId/agents',
    {
      method: 'get',
      path: id => `/admin/users/${id}/agents`,
      reached: () => directorySvc.getUserAgents,
      witness: id => expect(directorySvc.getUserAgents).toHaveBeenCalledWith(id),
    },
  ],
  [
    'PUT /admin/users/:userId/agents',
    {
      method: 'put',
      path: id => `/admin/users/${id}/agents`,
      body: {},
      reached: () => directorySvc.getUserAgents,
      // The handler refuses a body without a grant request before any service call.
      witness: (_id, response) => {
        expect(response.status).toBe(428)
        expect(response.body).toEqual({ error: 'agent_grant_precondition_required' })
      },
    },
  ],
  ...(['promote', 'demote'] as const).map((action): [string, Row] => [
    `POST /admin/users/:userId/${action}`,
    {
      method: 'post',
      path: id => `/admin/users/${id}/${action}`,
      reached: () => designationSvc[`${action}User`],
      // The administrator of this suite is an old account, which the handler refuses.
      witness: (_id, response) => {
        expect(response.status).toBe(409)
        expect(response.body).toEqual({ error: 'unified_accounts_required' })
      },
    },
  ]),
  [
    'POST /admin/users/:userId/email',
    {
      method: 'post',
      path: id => `/admin/users/${id}/email`,
      reached: () => addressSvc.changeEmail,
      witness: (_id, response) => {
        expect(response.status).toBe(409)
        expect(response.body).toEqual({ error: 'unified_accounts_required' })
      },
    },
  ],
  [
    'DELETE /admin/users/:userId',
    {
      method: 'delete',
      path: id => `/admin/users/${id}`,
      body: {},
      reached: () => directorySvc.retireDesktopUser,
      // The handler refuses a request without a reason before the retirement service.
      witness: (_id, response) => {
        expect(response.status).toBe(400)
        expect(response.body).toEqual({ error: 'reason_required' })
      },
    },
  ],
]

function send(row: Row, userId: string) {
  const app = createApp()
  const pending = request(app)[row.method](row.path(userId))
  return row.body === undefined ? pending : pending.send(row.body)
}

describe('routes/admin users: user id and team id format', () => {
  beforeEach(() => {
    Object.values(directorySvc).forEach(fn => fn.mockReset())
    Object.values(mediumSvc).forEach(fn => fn.mockReset())
    Object.values(revocationSvc).forEach(fn => fn.mockReset())
    Object.values(exclusionSvc).forEach(fn => fn.mockReset())
    gatewayStub.listResource.mockReset()
    gatewayStub.listResource.mockResolvedValue([])
    directorySvc.listTeams.mockResolvedValue([])
    directorySvc.getAdminUserContext.mockResolvedValue({ id: USER_1 })
    directorySvc.getUserContexts.mockResolvedValue({ userId: USER_1, contextIds: [] })
    directorySvc.setUserContexts.mockResolvedValue({ userId: USER_1, contextIds: [] })
    directorySvc.getUserAgents.mockResolvedValue({ userId: USER_1, agentNames: [] })
    directorySvc.findMembership.mockResolvedValue({ userId: USER_1, teamId: TEAM_1 })
    directorySvc.updateAdminUserContext.mockResolvedValue({ id: USER_1 })
    directorySvc.createPasswordSetupInvitationForUser.mockResolvedValue({ ok: true })
    mediumSvc.listVerifiedMediumAccountsWithPreference.mockResolvedValue([])
    mediumSvc.preferVerifiedMediumAccount.mockResolvedValue({ id: ACCOUNT_1 })
    mediumSvc.disableVerifiedMediumAccount.mockResolvedValue(true)
    revocationSvc.listActiveIdentitiesWithoutAccount.mockResolvedValue([])
    revocationSvc.listEndedIdentities.mockResolvedValue([])
    revocationSvc.disableIdentityByIdForUser.mockResolvedValue(true)
    exclusionSvc.parseExclusionScope.mockReturnValue({ kind: 'telegram' })
    exclusionSvc.excludeMember.mockResolvedValue({ kind: 'excluded', exclusion: {}, created: true })
    exclusionSvc.listExclusions.mockResolvedValue({ items: [], truncated: false })
    exclusionSvc.revertExclusion.mockResolvedValue(true)
  })

  it('covers every route registration of the router that has a user id segment', () => {
    const router = createAdminUsersRouter(gatewayStub as unknown as K8sGateway) as unknown as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>
    }
    const registered = router.stack.flatMap(layer =>
      layer.route && layer.route.path.includes(':userId')
        ? Object.keys(layer.route.methods).map(
            method => `${method.toUpperCase()} ${layer.route!.path}`
          )
        : []
    )
    expect(registered).toHaveLength(20)
    expect([...registered].sort()).toEqual(rows.map(([label]) => label).sort())
  })

  it.each(rows)(
    'answers 400 Invalid user id format for a malformed user id on %s',
    async (_label, row) => {
      const refused = await send(row, MALFORMED)
      expect(refused.status).toBe(400)
      expect(refused.body).toEqual({ error: 'Invalid user id format' })
      expect(row.reached()).not.toHaveBeenCalled()

      // Witness: the same request with a well-formed user id reaches the route's handler.
      const accepted = await send(row, USER_1)
      row.witness(USER_1, accepted)
    }
  )

  it('answers 400 Invalid team id format for a malformed team id on the membership route', async () => {
    const app = createApp()
    const refused = await request(app).get(`/admin/users/${USER_1}/memberships/${MALFORMED}`)
    expect(refused.status).toBe(400)
    expect(refused.body).toEqual({ error: 'Invalid team id format' })
    expect(directorySvc.findMembership).not.toHaveBeenCalled()

    // Witness: a well-formed team id reaches the membership lookup.
    await request(app).get(`/admin/users/${USER_1}/memberships/${TEAM_1}`).expect(200)
    expect(directorySvc.findMembership).toHaveBeenCalledTimes(1)
    expect(directorySvc.findMembership).toHaveBeenCalledWith(USER_1, TEAM_1)
  })
})
