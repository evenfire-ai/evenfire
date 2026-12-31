import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminRouter as createAuthenticatedAdminRouter } from '../src/routes/admin/index.js'
import { MemberRemovalBusyError } from '../src/services/directory/memberRemovalBusy.js'

const svc = vi.hoisted(() => ({
  adminDeleteTeam: vi.fn(),
  createInvitation: vi.fn(),
  createInvitationForTeams: vi.fn(),
  createPasswordSetupInvitationForUser: vi.fn(),
  createTeam: vi.fn(),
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
  listAllTeams: vi.fn(),
  listAllPendingInvitationsAdmin: vi.fn(),
  listTeamAgentsByTeam: vi.fn(),
  listTeamContextsByTeam: vi.fn(),
  listMembers: vi.fn(),
  listPendingInvitationsForTeam: vi.fn(),
  listTeams: vi.fn(),
  renameTeam: vi.fn(),
  retireDesktopUser: vi.fn(),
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

const serviceErrors = vi.hoisted(() => ({
  AgentGrantPreconditionError: class AgentGrantPreconditionError extends Error {},
  DesktopUserRetirementError: class DesktopUserRetirementError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  },
}))

vi.mock('../src/services/directory/index.js', async () => ({
  ...svc,
  invitationWithoutToken: (
    await vi.importActual<typeof import('../src/services/directory/membership.js')>(
      '../src/services/directory/membership.js'
    )
  ).invitationWithoutToken,
  AgentGrantPreconditionError: serviceErrors.AgentGrantPreconditionError,
  DesktopUserRetirementError: serviceErrors.DesktopUserRetirementError,
}))

vi.mock('../src/services/directory/agentAccess.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/agentAccess.js')>()),
  countActiveUsersWithoutAgent: async () => 0,
}))

const TEST_ADMIN_SUB = '11111111-1111-4111-8111-111111111111'
// User ids in the path are UUIDs: the admin users router refuses any other value.
const USER_1 = '66666666-6666-4666-8666-666666666601'
const USER_MISSING = '66666666-6666-4666-8666-666666666602'

function createAdminRouter(gateway: K8sGateway) {
  const router = express.Router()
  router.use((req, _res, next) => {
    ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = { sub: TEST_ADMIN_SUB }
    next()
  })
  router.use(createAuthenticatedAdminRouter(gateway))
  return router
}

describe('routes/profileAdmin', () => {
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

  beforeEach(() => {
    Object.values(svc).forEach(fn => fn.mockReset())
    ;(gatewayStub.listResource as any).mockReset()
    ;(gatewayStub.getResource as any).mockReset()
    ;(gatewayStub.createResource as any).mockReset()
    ;(gatewayStub.updateResource as any).mockReset()
    ;(gatewayStub.deleteResource as any).mockReset()
    ;(gatewayStub.listSecrets as any).mockReset()
    ;(gatewayStub.createSecret as any).mockReset()
    ;(gatewayStub.updateSecret as any).mockReset()
    ;(gatewayStub.deleteSecret as any).mockReset()
    ;(gatewayStub.getHostOverview as any).mockReset()
    ;(gatewayStub.listSecrets as any).mockResolvedValue([])
    ;(gatewayStub.listResource as any).mockResolvedValue([])
  })

  it('supports positive admin profile flow', async () => {
    ;(gatewayStub.listResource as any).mockImplementation(async (plural: string) => {
      if (plural === 'contexts') {
        return [{ metadata: { name: 'ctx-a' }, spec: { contextId: 'ctx-a' } }]
      }
      if (plural === 'hosts') {
        return [{ metadata: { name: 'agent-a' }, spec: { enabled: true } }]
      }
      return []
    })
    svc.listUsers.mockResolvedValue([{ id: 'u1' }])
    svc.setUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-a'] })
    svc.getUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-a'] })
    svc.setTeamContexts.mockResolvedValue({ teamId: 't1', contextIds: ['ctx-a'] })
    svc.getTeamContexts.mockResolvedValue({ teamId: 't1', contextIds: ['ctx-a'] })
    svc.createInvitation.mockResolvedValue({ id: 'inv1' })
    svc.createInvitationForTeams.mockResolvedValue({ id: 'inv1' })
    svc.listUsersByContext.mockResolvedValue([{ id: 'u1', email: 'u@example.com' }])
    svc.listTeamsByContext.mockResolvedValue([{ id: 't1', name: 'team-1' }])
    svc.listUsersByAgent.mockResolvedValue([{ id: 'u1', email: 'u@example.com' }])
    svc.listTeamsByAgent.mockResolvedValue([{ id: 't1', name: 'team-1' }])

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app).get('/admin/users?q=test').expect(200)
    // R5-3: the lookup list includes retired users, so a stored id still resolves to a name.
    expect(svc.listUsers).toHaveBeenCalledWith('test', { includeRetired: true })
    await request(app)
      .put(`/admin/users/${USER_1}/contexts`)
      .send({ contextIds: ['ctx-a'] })
      .expect(200)
    await request(app).get(`/admin/users/${USER_1}/contexts`).expect(200)
    await request(app)
      .put('/admin/teams/t1/contexts')
      .send({ contextIds: ['ctx-a'] })
      .expect(200)
    await request(app).get('/admin/teams/t1/contexts').expect(200)
    svc.getTeamById.mockResolvedValue({ id: 't1', name: 'team-1' })
    svc.listPendingInvitationsForTeam.mockResolvedValue([
      {
        id: 'inv-1',
        team_id: 't1',
        email: 'pending@example.com',
        role: 'member',
        status: 'pending',
        created_at: new Date('2026-01-01T00:00:00.000Z'),
      },
    ])
    const pendingRes = await request(app).get('/admin/teams/t1/invitations').expect(200)
    expect(pendingRes.body.items).toHaveLength(1)
    expect(svc.listPendingInvitationsForTeam).toHaveBeenCalledWith('t1')
    await request(app)
      .post('/admin/teams/t1/invitations')
      .send({ name: 'User Name', email: 'u@example.com', role: 'member' })
      .expect(200)
    expect(svc.createInvitation).toHaveBeenCalledWith('t1', 'User Name', 'u@example.com', 'member')
    await request(app)
      .post('/admin/invitations')
      .send({ name: 'Teamless User', email: 'teamless@example.com', role: 'member' })
      .expect(200)
    expect(svc.createInvitationForTeams).toHaveBeenCalledWith({
      inviteeName: 'Teamless User',
      email: 'teamless@example.com',
      purpose: 'member_invitation',
      teamAssignments: [],
      fallbackRole: 'member',
    })
    const byContext = await request(app).get('/admin/contexts/ctx-a/users').expect(200)
    expect(byContext.body.items).toHaveLength(1)
    const teamsByContext = await request(app).get('/admin/contexts/ctx-a/teams').expect(200)
    expect(teamsByContext.body.items).toHaveLength(1)
    const usersByAgent = await request(app).get('/admin/agents/agent-a/users').expect(200)
    expect(usersByAgent.body.items).toHaveLength(1)
    const teamsByAgent = await request(app).get('/admin/agents/agent-a/teams').expect(200)
    expect(teamsByAgent.body.items).toHaveLength(1)
  })

  it.each([
    { route: '/admin/invitations', create: 'createInvitationForTeams' },
    { route: '/admin/teams/t1/invitations', create: 'createInvitation' },
  ] as const)('answers $route without the token of the mail', async ({ route, create }) => {
    svc.listUsers.mockResolvedValue([])
    svc[create].mockResolvedValue({ id: 'inv1', token: 'fixture-token', teams: [{ id: 't1' }] })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    const response = await request(app)
      .post(route)
      .send({ name: 'User Name', email: 'u@example.com', role: 'member' })
      .expect(200)
    expect(response.body).toEqual({ id: 'inv1', teams: [{ id: 't1' }] })
  })

  it('rejects Control UI member invitations when an active member already uses the email', async () => {
    svc.listUsers.mockResolvedValue([
      { id: 'user-1', email: 'existing@example.com', lifecycleState: 'active' },
    ])

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    const res = await request(app)
      .post('/admin/invitations')
      .send({ name: 'Existing Member', email: 'existing@example.com', role: 'member' })
      .expect(409)

    expect(res.body).toEqual({
      error: 'member_email_exists',
      message:
        'A member with this email already exists. Open the existing member and add them to more teams instead.',
      memberId: 'user-1',
      email: 'existing@example.com',
    })
    // A retired row still holds its address, so the guard asks for it too.
    expect(svc.listUsers).toHaveBeenCalledWith('existing@example.com', { includeRetired: true })
    expect(svc.createInvitationForTeams).not.toHaveBeenCalled()
  })

  const INVITATION_ROUTES = [
    { route: '/admin/invitations', create: 'createInvitationForTeams' },
    { route: '/admin/teams/t1/invitations', create: 'createInvitation' },
  ] as const

  it.each(INVITATION_ROUTES)(
    'refuses $route for a removed member with member_email_retired and no member to open',
    async ({ route, create }) => {
      svc.listUsers.mockResolvedValue([
        { id: 'user-9', email: 'removed@example.com', lifecycleState: 'retired' },
      ])

      const app = express()
      app.use(express.json())
      app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

      const res = await request(app)
        .post(route)
        .send({ name: 'Removed Member', email: 'Removed@Example.com', role: 'member' })
        .expect(409)

      expect(res.body).toEqual({
        error: 'member_email_retired',
        message: "This email belongs to a removed member and can't be invited again.",
        email: 'removed@example.com',
      })
      expect(svc.listUsers).toHaveBeenCalledWith('removed@example.com', { includeRetired: true })
      expect(svc[create]).not.toHaveBeenCalled()
    }
  )

  it('rejects a team invitation when an active member already uses the email', async () => {
    svc.listUsers.mockResolvedValue([
      { id: 'user-1', email: 'existing@example.com', lifecycleState: 'active' },
    ])

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    const res = await request(app)
      .post('/admin/teams/t1/invitations')
      .send({ name: 'Existing Member', email: 'existing@example.com', role: 'member' })
      .expect(409)

    expect(res.body).toMatchObject({ error: 'member_email_exists', memberId: 'user-1' })
    expect(svc.createInvitation).not.toHaveBeenCalled()
  })

  it('refuses password setup resend for an OIDC-linked account with 409 oidc_linked', async () => {
    svc.createPasswordSetupInvitationForUser.mockResolvedValue({ error: 'oidc_linked' })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    const res = await request(app)
      .post(`/admin/users/${USER_1}/invitations/password-setup/resend`)
      .expect(409)

    expect(res.body).toEqual({ error: 'oidc_linked' })
    expect(svc.createPasswordSetupInvitationForUser).toHaveBeenCalledWith(USER_1)
  })

  it('returns deleted context history for admin user and team views', async () => {
    ;(gatewayStub.listResource as any).mockImplementation(async (plural: string) => {
      if (plural === 'contexts') {
        return [{ metadata: { name: 'ctx-live' }, spec: { contextId: 'ctx-alias' } }]
      }
      return []
    })
    svc.getUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-live', 'ctx-old'] })
    svc.getTeamContexts.mockResolvedValue({ teamId: 't1', contextIds: ['ctx-live', 'ctx-old'] })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app)
      .get(`/admin/users/${USER_1}/contexts`)
      .expect(200)
      .expect({ userId: 'u1', contextIds: ['ctx-live'], deletedContextIds: ['ctx-old'] })
    await request(app)
      .get('/admin/teams/t1/contexts')
      .expect(200)
      .expect({ teamId: 't1', contextIds: ['ctx-live'], deletedContextIds: ['ctx-old'] })
  })

  it('preserves deleted context history on admin updates', async () => {
    ;(gatewayStub.listResource as any).mockImplementation(async (plural: string) => {
      if (plural === 'contexts') {
        return [{ metadata: { name: 'ctx-live' }, spec: { contextId: 'ctx-alias' } }]
      }
      return []
    })
    svc.getUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-old'] })
    svc.setUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-live', 'ctx-old'] })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app)
      .put(`/admin/users/${USER_1}/contexts`)
      .send({ contextIds: ['ctx-live', 'ctx-stale-submit'] })
      .expect(200)
      .expect({ userId: 'u1', contextIds: ['ctx-live'], deletedContextIds: ['ctx-old'] })
    expect(svc.setUserContexts).toHaveBeenCalledWith(
      USER_1,
      ['ctx-live', 'ctx-old'],
      TEST_ADMIN_SUB
    )
  })

  it('returns a structured 503 when context reconciliation is unavailable', async () => {
    ;(gatewayStub.listResource as any).mockRejectedValue(new Error('k8s unavailable'))
    svc.getUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-live'] })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app)
      .get(`/admin/users/${USER_1}/contexts`)
      .expect(503)
      .expect({ error: 'context_reconciliation_unavailable' })
  })

  it('handles invalid payloads and not-found branches', async () => {
    svc.renameTeam.mockResolvedValue(null)
    svc.updateAdminUserContext.mockResolvedValue(null)

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app).post('/admin/teams').send({ userId: '', name: '' }).expect(400)
    await request(app)
      .post('/admin/teams/t1/invitations')
      .send({ name: '', email: '', role: 'bad-role' })
      .expect(400)
    await request(app)
      .patch('/admin/teams/t1/members/u1/role')
      .send({ role: 'bad-role' })
      .expect(400)
    await request(app).put('/admin/teams/t1/name').send({ name: ' ' }).expect(400)
    await request(app).put(`/admin/users/${USER_1}/context`).send({ email: 'a@b.com' }).expect(404)
    await request(app).put('/admin/teams/t1/name').send({ name: 'new' }).expect(404)
  })

  it('creates admin teams without seeding a membership', async () => {
    svc.createTeam.mockResolvedValue({ id: 't-new', name: 'New Team' })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    const res = await request(app)
      .post('/admin/teams')
      .send({ userId: 'legacy-user-id', name: 'New Team' })
      .expect(200)

    expect(res.body).toEqual({ id: 't-new', name: 'New Team' })
    expect(svc.createTeam).toHaveBeenCalledWith('New Team')
  })

  it('rejects malformed teamless invitation ids before database lookup', async () => {
    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app).post('/admin/invitations/not-a-uuid/resend').expect(400)
    await request(app).delete('/admin/invitations/not-a-uuid').expect(400)

    expect(svc.resendInvitation).not.toHaveBeenCalled()
    expect(svc.revokePendingInvitation).not.toHaveBeenCalled()
  })

  it('passes optional member name updates through user context route', async () => {
    svc.updateAdminUserContext.mockResolvedValue({
      id: 'u1',
      email: 'member@example.com',
      name: 'Member Name',
      picture: null,
      displayName: 'Member Name',
      channels: {
        emails: [],
        telegramHandles: [],
        slackUserNames: [],
        telegramIds: [],
        discordUserNames: [],
        whatsappNumbers: [],
      },
    })

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    await request(app)
      .put(`/admin/users/${USER_1}/context`)
      .send({
        email: 'member@example.com',
        name: 'Member Name',
        channels: {
          emails: [],
          telegramHandles: [],
          slackUserNames: [],
          telegramIds: [],
          discordUserNames: [],
          whatsappNumbers: [],
        },
      })
      .expect(200)

    expect(svc.updateAdminUserContext).toHaveBeenCalledWith(
      USER_1,
      'member@example.com',
      'Member Name',
      {
        emails: [],
        telegramHandles: [],
        slackUserNames: [],
        telegramIds: [],
        discordUserNames: [],
        whatsappNumbers: [],
      }
    )
  })

  it('DELETE /admin/teams/:teamId returns 200 or 404', async () => {
    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    svc.adminDeleteTeam.mockResolvedValueOnce({ ok: true, id: 't1' })
    const ok = await request(app).delete('/admin/teams/t1').expect(200)
    expect(ok.body).toEqual({ deleted: true, id: 't1' })

    svc.adminDeleteTeam.mockResolvedValueOnce({ error: 'not_found' })
    await request(app).delete('/admin/teams/missing').expect(404)
  })

  it('DELETE /admin/teams/:teamId returns 409 when the team still has members', async () => {
    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    svc.adminDeleteTeam.mockResolvedValueOnce({ error: 'team_not_empty' })

    const conflict = await request(app).delete('/admin/teams/t1').expect(409)
    expect(conflict.body).toEqual({ error: 'team_not_empty' })
  })

  it('DELETE /admin/teams/:teamId returns 409 when audit history retains the team', async () => {
    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    for (const constraint of [
      'workflow_recipe_allowed_teams_audit_target_team_id_fkey',
      'team_workflow_grants_audit_target_team_id_fkey',
    ]) {
      const fkError = Object.assign(new Error('foreign key violation'), {
        code: '23503',
        constraint,
      })
      svc.adminDeleteTeam.mockRejectedValueOnce(fkError)

      const conflict = await request(app).delete('/admin/teams/t1').expect(409)
      expect(conflict.body).toEqual({ error: 'team_has_audit_history' })
    }
  })

  it('DELETE /admin/users/:userId forwards the authenticated actor, reason, idempotency key, and correlation id', async () => {
    const unauthenticated = express()
    unauthenticated.use(express.json())
    unauthenticated.use(createAuthenticatedAdminRouter(gatewayStub as unknown as K8sGateway))
    await request(unauthenticated)
      .delete(`/admin/users/${USER_1}`)
      .set('Idempotency-Key', 'admin-delete-unauthenticated')
      .send({ reason: 'policy retirement' })
      .expect(401, { error: 'Unauthorized' })
    expect(svc.retireDesktopUser).not.toHaveBeenCalled()

    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string }; correlationId: string }).adminAuth = {
        sub: TEST_ADMIN_SUB,
      }
      ;(req as unknown as { correlationId: string }).correlationId = 'request-admin-route'
      next()
    })
    app.use(createAuthenticatedAdminRouter(gatewayStub as unknown as K8sGateway))

    svc.retireDesktopUser.mockResolvedValueOnce({ id: 'u1', outcome: 'retired' })
    const ok = await request(app)
      .delete(`/admin/users/${USER_1}`)
      .set('Idempotency-Key', 'admin-delete-1')
      .send({ reason: 'policy retirement' })
      .expect(200)
    expect(ok.body).toEqual({ deleted: true, id: 'u1' })
    expect(svc.retireDesktopUser).toHaveBeenCalledWith(
      { kind: 'control_admin', controlAdminId: TEST_ADMIN_SUB },
      USER_1,
      'policy retirement',
      'admin-delete-1',
      'request-admin-route'
    )

    const missingReason = await request(app).delete(`/admin/users/${USER_1}`).expect(400)
    expect(missingReason.body).toEqual({ error: 'reason_required' })

    const missingKey = await request(app)
      .delete(`/admin/users/${USER_1}`)
      .send({ reason: 'policy retirement' })
      .expect(400)
    expect(missingKey.body).toEqual({ error: 'idempotency_key_required' })

    svc.retireDesktopUser.mockRejectedValueOnce(
      new serviceErrors.DesktopUserRetirementError('not_found')
    )
    await request(app)
      .delete(`/admin/users/${USER_MISSING}`)
      .set('Idempotency-Key', 'admin-delete-not-found')
      .send({ reason: 'policy retirement' })
      .expect(404, { error: 'not_found' })

    svc.retireDesktopUser.mockRejectedValueOnce(
      new serviceErrors.DesktopUserRetirementError('idempotency_conflict')
    )
    await request(app)
      .delete(`/admin/users/${USER_1}`)
      .set('Idempotency-Key', 'admin-delete-conflict')
      .send({ reason: 'policy retirement' })
      .expect(409, { error: 'idempotency_conflict' })

    const busy = new MemberRemovalBusyError(new Error('fixture lock failure'))
    svc.retireDesktopUser.mockRejectedValueOnce(busy)
    const refused = await request(app.use(clerumErrorHandler))
      .delete(`/admin/users/${USER_1}`)
      .set('Idempotency-Key', 'admin-delete-busy')
      .send({ reason: 'policy retirement' })
      .expect(503)
    expect(refused.headers['retry-after']).toBe('5')
    expect(refused.body).toMatchObject({ error: 'removal_busy', message: busy.message })
  })

  it('keeps the Users page roster active-only: the overview lists users with the default filter', async () => {
    svc.listAllTeams.mockResolvedValue([])
    svc.listUsers.mockResolvedValue([{ id: 'u1', email: 'u@example.com' }])
    svc.listAllPendingInvitationsAdmin.mockResolvedValue([])
    svc.listTeamAgentsByTeam.mockResolvedValue({})
    svc.listTeamContextsByTeam.mockResolvedValue({})
    ;(gatewayStub.listResource as any).mockResolvedValue([])

    const app = express()
    app.use(express.json())
    app.use(createAdminRouter(gatewayStub as unknown as K8sGateway))

    const res = await request(app).get('/admin/profile-admin/overview').expect(200)

    // Positive: the roster reached the response; negative: no includeRetired option.
    expect(res.body.users).toEqual([{ id: 'u1', email: 'u@example.com' }])
    expect(svc.listUsers).toHaveBeenCalledTimes(1)
    expect(svc.listUsers.mock.calls[0]).toEqual([''])
  })
})
