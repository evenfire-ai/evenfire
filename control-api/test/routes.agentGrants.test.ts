import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminTeamsRouter } from '../src/routes/admin/teams.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { MAX_DELETED_ACCESS_HISTORY } from '../src/services/directory/accessReconciliation.js'
import { createInMemoryResources } from './helpers/inMemoryResources.js'

const svc = vi.hoisted(() => ({
  addMemberToTeam: vi.fn(),
  adminDeleteTeam: vi.fn(),
  createAdminUser: vi.fn(),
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
  listAllPendingInvitationsAdmin: vi.fn(),
  listAllTeams: vi.fn(),
  listMembers: vi.fn(),
  listPendingInvitationsForTeam: vi.fn(),
  listTeamAgentsByTeam: vi.fn(),
  listTeamContextsByTeam: vi.fn(),
  listTeams: vi.fn(),
  listUsers: vi.fn(),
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

const serviceErrors = vi.hoisted(() => ({
  AgentGrantPreconditionError: class AgentGrantPreconditionError extends Error {},
}))

vi.mock('../src/services/directory/index.js', () => ({
  ...svc,
  AgentGrantPreconditionError: serviceErrors.AgentGrantPreconditionError,
}))

const agentAccess = vi.hoisted(() => ({ listGrantableSubjects: vi.fn() }))

vi.mock('../src/services/directory/agentAccess.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/agentAccess.js')>()),
  ...agentAccess,
}))

const TEST_ADMIN_SUB = '11111111-1111-4111-8111-111111111111'
// User ids in the path are UUIDs: the admin users router refuses any other value.
const USER_1 = '66666666-6666-4666-8666-666666666601'
const gatewayStub = { listResource: vi.fn(async () => []) }

function createApp(gateway = gatewayStub as unknown as K8sGateway) {
  const app = express()
  const router = express.Router()
  router.use((req, _res, next) => {
    ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = { sub: TEST_ADMIN_SUB }
    next()
  })
  router.use(createAdminUsersRouter(gateway))
  router.use(createAdminTeamsRouter(gateway))
  app.use(express.json())
  app.use(router)
  return app
}

describe('routes/admin agent grants', () => {
  beforeEach(() => {
    Object.values(svc).forEach(fn => fn.mockReset())
    // Unless a test says otherwise, every subject is an active user or an existing team.
    agentAccess.listGrantableSubjects.mockReset()
    agentAccess.listGrantableSubjects.mockImplementation(async (subjects: unknown) => subjects)
    gatewayStub.listResource.mockReset()
    gatewayStub.listResource.mockResolvedValue([])
  })

  it('returns deleted history and requires a complete, valid precondition', async () => {
    gatewayStub.listResource.mockImplementation(async plural =>
      plural === 'hosts' ? [{ metadata: { name: 'agent-live' } }] : []
    )
    svc.getUserAgents.mockResolvedValue({
      userId: USER_1,
      agentNames: ['agent-live', 'agent-old'],
    })
    svc.getTeamAgents.mockResolvedValue({ teamId: 't1', agentNames: ['agent-live', 'agent-old'] })
    const app = createApp()

    await request(app)
      .get(`/admin/users/${USER_1}/agents`)
      .expect(200)
      .expect({
        userId: USER_1,
        agentNames: ['agent-live'],
        deletedAgentNames: ['agent-old'],
        deletedHistoryLimit: MAX_DELETED_ACCESS_HISTORY,
      })
    expect(svc.getUserAgents).toHaveBeenCalledWith(USER_1)
    await request(app)
      .get('/admin/teams/t1/agents')
      .expect(200)
      .expect({
        teamId: 't1',
        agentNames: ['agent-live'],
        deletedAgentNames: ['agent-old'],
        deletedHistoryLimit: MAX_DELETED_ACCESS_HISTORY,
      })
    await request(app)
      .put(`/admin/users/${USER_1}/agents`)
      .send({ agentNames: ['agent-live'] })
      .expect(428, { error: 'agent_grant_precondition_required' })
    await request(app)
      .put('/admin/teams/t1/agents')
      .send({ agentNames: ['agent-live'], expectedCurrentAgentNames: 'agent-live' })
      .expect(400, { error: 'invalid_agent_grant_precondition' })
  })

  it('derives the durable replacement server-side and forwards the full CAS snapshot', async () => {
    gatewayStub.listResource.mockImplementation(async plural =>
      plural === 'hosts' ? [{ metadata: { name: 'agent-live' } }] : []
    )
    svc.getUserAgents.mockResolvedValue({ userId: 'u1', agentNames: ['agent-live', 'agent-old'] })
    svc.getTeamAgents.mockResolvedValue({ teamId: 't1', agentNames: ['agent-live', 'agent-old'] })
    svc.setUserAgents.mockResolvedValue({ userId: 'u1', agentNames: ['agent-live', 'agent-old'] })
    svc.setTeamAgents.mockResolvedValue({ teamId: 't1', agentNames: ['agent-live', 'agent-old'] })
    const body = {
      agentNames: ['agent-live'],
      replacementAgentNames: ['agent-live', 'forged-agent'],
      expectedCurrentAgentNames: ['agent-old', 'agent-live'],
    }
    const app = createApp()

    await request(app).put(`/admin/users/${USER_1}/agents`).send(body).expect(200)
    await request(app).put('/admin/teams/t1/agents').send(body).expect(200)

    expect(svc.setUserAgents).toHaveBeenCalledWith(
      USER_1,
      ['agent-live', 'agent-old'],
      TEST_ADMIN_SUB,
      body.expectedCurrentAgentNames
    )
    expect(svc.setTeamAgents).toHaveBeenCalledWith(
      't1',
      ['agent-live', 'agent-old'],
      TEST_ADMIN_SUB,
      body.expectedCurrentAgentNames
    )
  })

  it('rejects stale and ABA snapshots before they can supply deleted history', async () => {
    gatewayStub.listResource.mockImplementation(async plural =>
      plural === 'hosts' ? [{ metadata: { name: 'agent-live' } }] : []
    )
    svc.getUserAgents.mockResolvedValue({
      userId: 'u1',
      agentNames: ['agent-live', 'deleted-from-a'],
    })
    svc.getTeamAgents.mockResolvedValue({
      teamId: 't1',
      agentNames: ['agent-live', 'deleted-from-a'],
    })
    const body = {
      agentNames: ['agent-live'],
      expectedCurrentAgentNames: ['agent-live', 'deleted-from-b'],
    }
    const app = createApp()

    await request(app)
      .put(`/admin/users/${USER_1}/agents`)
      .send(body)
      .expect(412, { error: 'precondition_failed' })
    await request(app)
      .put('/admin/teams/t1/agents')
      .send(body)
      .expect(412, { error: 'precondition_failed' })
    expect(svc.setUserAgents).not.toHaveBeenCalled()
    expect(svc.setTeamAgents).not.toHaveBeenCalled()
  })

  it('allows only one concurrent replacement for the same complete snapshot', async () => {
    gatewayStub.listResource.mockImplementation(async plural =>
      plural === 'hosts' ? [{ metadata: { name: 'agent-live' } }] : []
    )
    const app = createApp()
    const stale = ['agent-live', 'agent-deleted']

    for (const [path, getCurrent, replace, identity] of [
      [`/admin/users/${USER_1}/agents`, svc.getUserAgents, svc.setUserAgents, 'userId'],
      ['/admin/teams/t1/agents', svc.getTeamAgents, svc.setTeamAgents, 'teamId'],
    ]) {
      let current = stale
      getCurrent.mockImplementation(async () => ({
        [identity]: path.includes('/users/') ? 'u1' : 't1',
        agentNames: current,
      }))
      replace.mockImplementation(
        async (_id: string, replacement: string[], _operator: string, expected: string[]) => {
          if (!accessSetsEqual(expected, current))
            throw new serviceErrors.AgentGrantPreconditionError()
          current = replacement
          return { [identity]: path.includes('/users/') ? 'u1' : 't1', agentNames: replacement }
        }
      )

      const responses = await Promise.all([
        request(app).put(path).send({ agentNames: [], expectedCurrentAgentNames: stale }),
        request(app).put(path).send({ agentNames: [], expectedCurrentAgentNames: stale }),
      ])
      expect(responses.map(response => response.status).sort()).toEqual([200, 412])
      expect(current).toEqual(['agent-deleted'])
    }
  })

  it.each([
    [`/admin/users/${USER_1}/agents`, svc.getUserAgents, svc.setUserAgents, 'users', USER_1],
    ['/admin/teams/t1/agents', svc.getTeamAgents, svc.setTeamAgents, 'teams', 't1'],
  ] as const)(
    'lists only the added agents of %s in their channels, before the grant',
    async (path, getCurrent, replace, list, id) => {
      const cluster = createInMemoryResources()
      cluster.putHost('agent-kept', { enabled: true })
      cluster.putHost('agent-new', { enabled: true })
      const members = { mode: 'members', users: [], teams: [] }
      cluster.putChannel('of-kept', { hostRef: 'agent-kept', access: members })
      cluster.putChannel('of-new', { hostRef: 'agent-new', access: members })
      getCurrent.mockResolvedValue({ agentNames: ['agent-kept', 'agent-old'] })
      const accessAtGrant: unknown[] = []
      replace.mockImplementation(async (_id: string, agentNames: string[]) => {
        accessAtGrant.push(cluster.channelSpec('of-new')?.access)
        return { agentNames }
      })
      const app = createApp(cluster.gateway)
      const expectedCurrentAgentNames = ['agent-kept', 'agent-old']

      // A stale snapshot is refused before any channel is read.
      await request(app)
        .put(path)
        .send({ agentNames: ['agent-new'], expectedCurrentAgentNames: [] })
        .expect(412)
      expect(getCurrent).toHaveBeenCalledOnce()
      expect(cluster.channelCalls('list')).toEqual([])

      await request(app)
        .put(path)
        .send({ agentNames: ['agent-kept', 'agent-new'], expectedCurrentAgentNames })
        .expect(200)
      expect(accessAtGrant).toEqual([{ ...members, [list]: [id] }])
      expect(cluster.channelCalls('replace')).toEqual(['of-new'])
    }
  )

  it.each([
    [
      `/admin/users/${USER_1}/agents`,
      svc.getUserAgents,
      svc.setUserAgents,
      USER_1,
      { userIds: [USER_1], teamIds: [] },
    ],
    [
      '/admin/teams/t1/agents',
      svc.getTeamAgents,
      svc.setTeamAgents,
      't1',
      { userIds: [], teamIds: ['t1'] },
    ],
  ] as const)(
    'writes no channel through %s for a subject that is not an active user or an existing team',
    async (path, getCurrent, replace, id, subjects) => {
      const cluster = createInMemoryResources()
      cluster.putHost('agent-new', { enabled: true })
      const members = { mode: 'members', users: [], teams: [] }
      cluster.putChannel('of-new', { hostRef: 'agent-new', access: members })
      getCurrent.mockResolvedValue({ agentNames: [] })
      replace.mockResolvedValue({ agentNames: ['agent-new'] })
      agentAccess.listGrantableSubjects.mockResolvedValue({ userIds: [], teamIds: [] })

      await request(createApp(cluster.gateway))
        .put(path)
        .send({ agentNames: ['agent-new'], expectedCurrentAgentNames: [] })
        .expect(200)

      expect(replace).toHaveBeenCalledOnce()
      expect(replace).toHaveBeenCalledWith(id, ['agent-new'], TEST_ADMIN_SUB, [])
      expect(agentAccess.listGrantableSubjects).toHaveBeenCalledOnce()
      expect(agentAccess.listGrantableSubjects).toHaveBeenCalledWith(subjects)
      expect(cluster.channelCalls('replace')).toEqual([])
      expect(cluster.channelSpec('of-new')?.access).toEqual(members)
    }
  )

  it('answers 500 when the grant fails after the channel writes, and completes when repeated', async () => {
    const cluster = createInMemoryResources()
    cluster.putHost('agent-new', { enabled: true })
    cluster.putChannel('of-new', { hostRef: 'agent-new', access: { users: [] } })
    svc.getUserAgents.mockResolvedValue({ agentNames: [] })
    svc.setUserAgents.mockRejectedValueOnce(new Error('db connection lost'))
    svc.setUserAgents.mockResolvedValueOnce({ agentNames: ['agent-new'] })
    const app = createApp(cluster.gateway)
    const send = () =>
      request(app)
        .put(`/admin/users/${USER_1}/agents`)
        .send({ agentNames: ['agent-new'], expectedCurrentAgentNames: [] })

    await send().expect(500)
    expect(cluster.channelSpec('of-new')?.access).toEqual({ users: [USER_1] })
    await send().expect(200)
    expect(cluster.channelCalls('replace')).toEqual(['of-new'])
  })

  it('maps deleted-history overflow and the locked setter precondition to the public contract', async () => {
    const retained = Array.from(
      { length: MAX_DELETED_ACCESS_HISTORY + 1 },
      (_value, index) => `agent-deleted-${index}`
    )
    gatewayStub.listResource.mockImplementation(async plural =>
      plural === 'hosts' ? [{ metadata: { name: 'agent-live' } }] : []
    )
    svc.getUserAgents.mockResolvedValue({ userId: 'u1', agentNames: ['agent-live', ...retained] })
    svc.getTeamAgents.mockResolvedValue({ teamId: 't1', agentNames: ['agent-live'] })
    svc.setTeamAgents.mockRejectedValue(new serviceErrors.AgentGrantPreconditionError())
    const app = createApp()

    await request(app)
      .put(`/admin/users/${USER_1}/agents`)
      .send({ agentNames: ['agent-live'], expectedCurrentAgentNames: ['agent-live', ...retained] })
      .expect(409, {
        error: 'deleted_agent_history_limit_exceeded',
        deletedHistoryLimit: MAX_DELETED_ACCESS_HISTORY,
      })
    await request(app)
      .put('/admin/teams/t1/agents')
      .send({ agentNames: ['agent-live'], expectedCurrentAgentNames: ['agent-live'] })
      .expect(412, { error: 'precondition_failed' })
    expect(svc.setUserAgents).not.toHaveBeenCalled()
  })

  it('reports a reconciliation outage without attempting an agent-grant update', async () => {
    gatewayStub.listResource.mockRejectedValue(new Error('k8s unavailable'))
    svc.getUserContexts.mockResolvedValue({ userId: 'u1', contextIds: ['ctx-live'] })
    svc.getTeamAgents.mockResolvedValue({ teamId: 't1', agentNames: ['agent-live'] })
    const app = createApp()

    await request(app)
      .get(`/admin/users/${USER_1}/contexts`)
      .expect(503, { error: 'context_reconciliation_unavailable' })
    await request(app)
      .get('/admin/teams/t1/agents')
      .expect(503, { error: 'agent_reconciliation_unavailable' })
    expect(svc.setTeamAgents).not.toHaveBeenCalled()
  })
})

function accessSetsEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every(value => right.includes(value))
}
