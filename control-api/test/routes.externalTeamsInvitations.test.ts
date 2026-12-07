import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createExternalTeamsRouter } from '../src/routes/external/teams.js'

const directory = vi.hoisted(() => ({
  createManagedInvitationForUser: vi.fn(),
  createTeamForUser: vi.fn(),
  deleteManagedMemberForUser: vi.fn(),
  findMemberRole: vi.fn(),
  getCurrentTeam: vi.fn(),
  getTeamAgents: vi.fn(),
  getTeamContexts: vi.fn(),
  listMembers: vi.fn(),
  renameTeam: vi.fn(),
  updateManagedMemberRoleForUser: vi.fn(),
}))

vi.mock('../src/middleware/externalSessionAuth.js', () => ({
  requireValidExternalSessionToken: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => {
    ;(req as express.Request & { externalAuth?: { userId: string } }).externalAuth = {
      userId: 'manager-1',
    }
    next()
  },
  requireExternalTeamParamMatch:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
  requireExternalUserParamMatch:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
  requireExternalRole:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
  rejectBodyUserTeamMismatch: (
    _req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => next(),
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  ...directory,
}))
const rateLimitMock = vi.hoisted(() => ({ checkAndIncrement: vi.fn() }))
vi.mock('../src/services/rateLimiterService.js', () => rateLimitMock)

function app() {
  const value = express()
  value.use(express.json())
  value.use(createExternalTeamsRouter({} as never))
  return value
}

describe('legacy external team invitation responses', () => {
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
  })

  it('never serializes the invitation acceptance capability', async () => {
    directory.createManagedInvitationForUser.mockResolvedValueOnce({
      invitation: { id: 'inv-1', token: 'synthetic-must-never-leave-control-api' },
    })

    const response = await request(app())
      .post('/external/teams/team-1/invitations')
      .send({ email: 'invitee@example.com', name: 'Invitee', role: 'member' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: 'inv-1' })
    expect(JSON.stringify(response.body)).not.toContain('synthetic-must-never-leave-control-api')
  })

  it('answers 409 member_email_retired when a team admin invites a removed address', async () => {
    directory.createManagedInvitationForUser.mockResolvedValueOnce({
      error: 'member_email_retired',
    })

    await request(app())
      .post('/external/teams/team-1/invitations')
      .send({ email: 'removed@example.com', name: 'Removed', role: 'member' })
      .expect(409, { error: 'member_email_retired' })

    expect(directory.createManagedInvitationForUser).toHaveBeenCalledWith(
      'manager-1',
      'removed@example.com',
      [{ teamId: 'team-1', role: 'member' }],
      'Removed'
    )
  })

  it('lists team members without an added user quota', async () => {
    directory.listMembers.mockResolvedValue([])
    await request(app()).get('/external/teams/team-1/members').expect(200)
    expect(directory.listMembers).toHaveBeenCalled()
    expect(rateLimitMock.checkAndIncrement).not.toHaveBeenCalled()
  })

  it('creates team invitations without an added user quota', async () => {
    directory.createManagedInvitationForUser.mockResolvedValue({ invitation: { id: 'inv-parity' } })
    await request(app())
      .post('/external/teams/team-1/invitations')
      .send({ email: 'invitee@example.test', role: 'member' })
      .expect(200)
    expect(directory.createManagedInvitationForUser).toHaveBeenCalled()
    expect(rateLimitMock.checkAndIncrement).not.toHaveBeenCalled()
  })
})
