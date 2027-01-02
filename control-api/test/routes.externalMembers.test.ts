import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createExternalMembersRouter } from '../src/routes/external/members.js'
import { MemberRemovalBusyError } from '../src/services/directory/memberRemovalBusy.js'

const directoryMock = vi.hoisted(() => ({
  createManagedInvitationForUser: vi.fn(),
  deleteManagedMemberForUser: vi.fn(),
  deleteManagedUserForUser: vi.fn(),
  externalManagedInvitationResponse: vi.fn((value: Record<string, unknown>) => {
    const { token: _token, ...safe } = value
    return safe
  }),
  listManageableTeamsForUser: vi.fn(),
  listManagedMembersForUser: vi.fn(),
  listManagedPendingInvitationsForUser: vi.fn(),
  resendManagedInvitationForUser: vi.fn(),
  revokeManagedInvitationForUser: vi.fn(),
  updateManagedMemberRoleForUser: vi.fn(),
}))

vi.mock('../src/middleware/externalSessionAuth.js', () => ({
  requireValidExternalSessionToken: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => {
    const externalReq = req as express.Request & {
      externalAuth?: { userId: string }
    }
    externalReq.externalAuth = {
      userId: 'manager-1',
    }
    next()
  },
}))

vi.mock('../src/services/directory/index.js', () => directoryMock)

const rateLimitMock = vi.hoisted(() => ({
  checkAndIncrement: vi.fn(),
}))
vi.mock('../src/services/rateLimiterService.js', () => rateLimitMock)

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as express.Request & { correlationId?: string }).correlationId =
      'request-external-members'
    next()
  })
  app.use(createExternalMembersRouter())
  return app
}

describe('external members routes', () => {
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

  it('passes invitee name through managed member invitations', async () => {
    directoryMock.createManagedInvitationForUser.mockResolvedValueOnce({
      invitation: { id: 'inv-1', token: 'secret' },
    })

    await request(makeApp())
      .post('/external/members/invitations')
      .send({
        email: 'INVITEE@EXAMPLE.COM',
        name: '  Full Name  ',
        teams: [{ teamId: 'team-1', role: 'admin' }],
      })
      .expect(201, { id: 'inv-1' })

    expect(directoryMock.createManagedInvitationForUser).toHaveBeenCalledWith(
      'manager-1',
      'invitee@example.com',
      [{ teamId: 'team-1', role: 'admin' }],
      'Full Name'
    )
  })

  it('rejects raw invitation emails longer than 320 characters before directory work', async () => {
    const overlongEmail = `${'a'.repeat(315)}@a.com`

    await request(makeApp())
      .post('/external/members/invitations')
      .send({
        email: overlongEmail,
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'invalid_email' })

    expect(directoryMock.createManagedInvitationForUser).not.toHaveBeenCalled()
  })

  it.each([
    ['a missing domain dot', 'invitee@example'],
    ['a second at sign', 'invitee@@example.com'],
    ['whitespace', 'invitee @example.com'],
    ['pathological dotted input', `!@!${'!.'.repeat(100)}@`],
  ])('rejects bounded invitation email with %s before directory work', async (_case, email) => {
    await request(makeApp())
      .post('/external/members/invitations')
      .send({
        email,
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'invalid_email' })

    expect(directoryMock.createManagedInvitationForUser).not.toHaveBeenCalled()
  })

  it.each(['invitee@.example.com', 'invitee@example.com.', 'a@b.c'])(
    'preserves bounded legacy domain-dot acceptance for %s',
    async email => {
      directoryMock.createManagedInvitationForUser.mockResolvedValueOnce({
        invitation: { id: 'inv-compat', token: 'secret' },
      })

      await request(makeApp())
        .post('/external/members/invitations')
        .send({
          email,
          teams: [{ teamId: 'team-1', role: 'member' }],
        })
        .expect(201, { id: 'inv-compat' })

      expect(directoryMock.createManagedInvitationForUser).toHaveBeenCalledWith(
        'manager-1',
        email,
        [{ teamId: 'team-1', role: 'member' }],
        ''
      )
    }
  )

  it('rejects non-string invitation email input before directory work', async () => {
    await request(makeApp())
      .post('/external/members/invitations')
      .send({
        email: { address: 'invitee@example.com' },
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'invalid_email' })

    expect(directoryMock.createManagedInvitationForUser).not.toHaveBeenCalled()
  })

  it('rejects overlong invitee names', async () => {
    await request(makeApp())
      .post('/external/members/invitations')
      .send({
        email: 'invitee@example.com',
        name: 'a'.repeat(121),
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'invalid_name' })

    expect(directoryMock.createManagedInvitationForUser).not.toHaveBeenCalled()
  })

  it('lists managed members without an added user quota', async () => {
    directoryMock.listManagedMembersForUser.mockResolvedValue([])
    await request(makeApp()).get('/external/members').expect(200)
    expect(directoryMock.listManagedMembersForUser).toHaveBeenCalled()
    expect(rateLimitMock.checkAndIncrement).not.toHaveBeenCalled()
  })

  it('rejects managed self-role changes and self-removal before directory work', async () => {
    await request(makeApp())
      .patch('/external/members/manager-1/teams/team-1/role')
      .send({ role: 'member' })
      .expect(400, { error: 'invalid_target' })
    expect(directoryMock.updateManagedMemberRoleForUser).not.toHaveBeenCalled()

    await request(makeApp())
      .delete('/external/members/manager-1/teams/team-1')
      .expect(400, { error: 'invalid_target' })
    expect(directoryMock.deleteManagedMemberForUser).not.toHaveBeenCalled()
  })

  it('rejects an upper-case copy of the caller id as a managed self target', async () => {
    // One answer each, consumed by the witness requests below.
    directoryMock.updateManagedMemberRoleForUser.mockResolvedValueOnce({
      membership: { team_id: 'team-1', user_id: 'target-1', role: 'member', status: 'active' },
    })
    directoryMock.deleteManagedMemberForUser.mockResolvedValueOnce({
      deleted: { team_id: 'team-1', user_id: 'target-1', role: 'member', status: 'deleted' },
    })

    await request(makeApp())
      .patch('/external/members/MANAGER-1/teams/team-1/role')
      .send({ role: 'member' })
      .expect(400, { error: 'invalid_target' })
    await request(makeApp())
      .delete('/external/members/MANAGER-1/teams/team-1')
      .expect(400, { error: 'invalid_target' })
    expect(directoryMock.updateManagedMemberRoleForUser).not.toHaveBeenCalled()
    expect(directoryMock.deleteManagedMemberForUser).not.toHaveBeenCalled()

    // Witness: a different user's id reaches each service once.
    await request(makeApp())
      .patch('/external/members/target-1/teams/team-1/role')
      .send({ role: 'member' })
      .expect(200)
    await request(makeApp()).delete('/external/members/target-1/teams/team-1').expect(200)
    expect(directoryMock.updateManagedMemberRoleForUser).toHaveBeenCalledOnce()
    expect(directoryMock.updateManagedMemberRoleForUser).toHaveBeenCalledWith(
      'manager-1',
      'target-1',
      'team-1',
      'member'
    )
    expect(directoryMock.deleteManagedMemberForUser).toHaveBeenCalledOnce()
    expect(directoryMock.deleteManagedMemberForUser).toHaveBeenCalledWith(
      'manager-1',
      'target-1',
      'team-1'
    )
  })

  it('creates invitations without an added user quota', async () => {
    directoryMock.createManagedInvitationForUser.mockResolvedValue({
      invitation: { id: 'inv-parity' },
    })
    await request(makeApp())
      .post('/external/members/invitations')
      .send({ email: 'invitee@example.test', teams: [{ teamId: 'team-1', role: 'member' }] })
      .expect(201)
    expect(directoryMock.createManagedInvitationForUser).toHaveBeenCalled()
    expect(rateLimitMock.checkAndIncrement).not.toHaveBeenCalled()
  })

  it('requires an explicit reason and Idempotency-Key before retiring a managed user', async () => {
    await request(makeApp())
      .delete('/external/members/target-1')
      .expect(400, { error: 'reason_required' })
    expect(directoryMock.deleteManagedUserForUser).not.toHaveBeenCalled()

    await request(makeApp())
      .delete('/external/members/target-1')
      .send({ reason: 'manager retirement' })
      .expect(400, { error: 'idempotency_key_required' })
    expect(directoryMock.deleteManagedUserForUser).not.toHaveBeenCalled()
  })

  it('passes the authenticated platform actor inputs, idempotency key, and correlation id to managed retirement', async () => {
    directoryMock.deleteManagedUserForUser.mockResolvedValueOnce({
      deleted: { ok: true, id: 'target-1' },
      outcome: { outcome: 'retired', operationId: 'op-1' },
    })

    await request(makeApp())
      .delete('/external/members/target-1')
      .set('Idempotency-Key', 'external-delete-1')
      .send({ reason: 'manager retirement' })
      .expect(200, { ok: true, id: 'target-1' })

    expect(directoryMock.deleteManagedUserForUser).toHaveBeenCalledWith('manager-1', 'target-1', {
      reason: 'manager retirement',
      idempotencyKey: 'external-delete-1',
      requestId: 'request-external-members',
    })
  })

  it.each([
    ['invalid_retirement_input', 400],
    ['idempotency_conflict', 409],
    ['retirement_conflict', 409],
  ] as const)('maps governed retirement error %s to its route contract', async (error, status) => {
    directoryMock.deleteManagedUserForUser.mockResolvedValueOnce({ error })

    await request(makeApp())
      .delete('/external/members/target-1')
      .set('Idempotency-Key', `external-${error}`)
      .send({ reason: 'manager retirement' })
      .expect(status, { error })
  })

  it('answers 503 when the removal cannot get its locks', async () => {
    const busy = new MemberRemovalBusyError(new Error('fixture lock failure'))
    directoryMock.deleteManagedUserForUser.mockRejectedValueOnce(busy)

    const response = await request(makeApp().use(clerumErrorHandler))
      .delete('/external/members/target-1')
      .set('Idempotency-Key', 'external-busy')
      .send({ reason: 'manager retirement' })

    expect(response.status).toBe(503)
    expect(response.headers['retry-after']).toBe('5')
    expect(response.body).toMatchObject({ error: 'removal_busy', message: busy.message })
  })
})
