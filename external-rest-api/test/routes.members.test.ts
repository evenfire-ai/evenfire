import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { ControlApiError } from '../src/controlApiClient.js'
import { createMembersRouter } from '../src/routes/members.js'

const authTokenMock = vi.hoisted(() => ({
  verifyToken: vi.fn(),
}))

const memberManagementMock = vi.hoisted(() => ({
  cancelManagedInvitation: vi.fn(),
  deleteManagedMember: vi.fn(),
  deleteManagedUser: vi.fn(),
  getManagedMember: vi.fn(),
  inviteManagedMember: vi.fn(),
  listManageableTeams: vi.fn(),
  listManagedInvitations: vi.fn(),
  listManagedMembers: vi.fn(),
  resendManagedInvitation: vi.fn(),
  updateManagedMemberRole: vi.fn(),
}))

vi.mock('../src/authToken.js', () => authTokenMock)
vi.mock('../src/services/memberManagementService.js', () => memberManagementMock)

const claims = {
  userId: 'user-1',
  email: 'user@example.com',
  teamId: 'team-1',
  role: 'admin' as const,
  exp: 9999999999,
}
const TARGET_USER_ID = '11111111-1111-4111-8111-111111111111'

function makeApp() {
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json())
  app.use(createMembersRouter())
  return app
}

describe('routes/members', () => {
  beforeEach(() => {
    authTokenMock.verifyToken.mockReset()
    Object.values(memberManagementMock).forEach(fn => fn.mockReset())
  })

  it('forwards the trimmed invitee name to the managed invitation service', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    memberManagementMock.inviteManagedMember.mockResolvedValueOnce({ id: 'inv-1' })

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send({
        email: 'INVITEE@EXAMPLE.COM',
        name: '  Full Name  ',
        teams: [{ teamId: 'team-1', role: 'inviter' }],
      })
      .expect(201, { id: 'inv-1' })

    expect(memberManagementMock.inviteManagedMember).toHaveBeenCalledWith(
      'invitee@example.com',
      'Full Name',
      [{ teamId: 'team-1', role: 'inviter' }],
      'good-token'
    )
  })

  it('filters invitation role candidates by TEAM_ROLES and defaults to member', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    memberManagementMock.inviteManagedMember.mockResolvedValueOnce({ id: 'inv-roles' })

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send({
        email: 'invitee@example.com',
        teams: [
          { teamId: 'team-admin', role: 'admin' },
          { teamId: 'team-alias', role: 'leader' },
          { teamId: 'team-case', role: 'ADMIN' },
          { teamId: 'team-invalid', role: 'unexpected' },
          { teamId: 'team-default' },
        ],
      })
      .expect(201, { id: 'inv-roles' })

    expect(memberManagementMock.inviteManagedMember).toHaveBeenCalledWith(
      'invitee@example.com',
      '',
      [
        { teamId: 'team-admin', role: 'admin' },
        { teamId: 'team-default', role: 'member' },
      ],
      'good-token'
    )
  })

  it('rejects raw invitation emails longer than 320 characters before Control API work', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    const overlongEmail = `${'a'.repeat(315)}@a.com`

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send({
        email: overlongEmail,
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'Valid email is required' })

    expect(memberManagementMock.inviteManagedMember).not.toHaveBeenCalled()
  })

  it('rejects pathological overlong invitation email input before Control API work', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send({
        email: `!@!${'!.'.repeat(200)}@`,
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'Valid email is required' })

    expect(memberManagementMock.inviteManagedMember).not.toHaveBeenCalled()
  })

  it('rejects non-string invitation email input before Control API work', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send({
        email: { address: 'invitee@example.com' },
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(400, { error: 'Valid email is required' })

    expect(memberManagementMock.inviteManagedMember).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a malformed email',
      { email: 'not-an-email', teams: [{ teamId: 'team-1', role: 'member' }] },
      'Valid email is required',
    ],
    [
      'an overlong name',
      {
        email: 'invitee@example.com',
        name: 'a'.repeat(121),
        teams: [{ teamId: 'team-1', role: 'member' }],
      },
      'Name is too long',
    ],
    [
      'too many teams',
      {
        email: 'invitee@example.com',
        teams: Array.from({ length: 51 }, (_, index) => ({
          teamId: `team-${index}`,
          role: 'member',
        })),
      },
      'Too many teams selected',
    ],
    [
      'no valid team assignment',
      { email: 'invitee@example.com', teams: [{ teamId: 'team-1', role: 'unexpected' }] },
      'Email and at least one team are required',
    ],
  ] as const)('rejects %s locally before any Control API work', async (_case, body, message) => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send(body)
      .expect(400, { error: message })

    expect(memberManagementMock.inviteManagedMember).not.toHaveBeenCalled()
  })

  it('lets a valid invitation reach the managed invitation service', async () => {
    // Witness for the local rejections above: every input that passes the edge
    // checks still reaches control-api through the service.
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    memberManagementMock.inviteManagedMember.mockResolvedValueOnce({ id: 'inv-ok' })

    await request(makeApp())
      .post('/members/invite')
      .set('authorization', 'Bearer good-token')
      .send({
        email: 'invitee@example.com',
        name: `${' '.repeat(121)}Alice`,
        teams: [{ teamId: 'team-1', role: 'member' }],
      })
      .expect(201, { id: 'inv-ok' })

    expect(memberManagementMock.inviteManagedMember).toHaveBeenCalledWith(
      'invitee@example.com',
      'Alice',
      [{ teamId: 'team-1', role: 'member' }],
      'good-token'
    )
  })

  it('forwards a governed member-retirement reason, replay key, and correlation id', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    memberManagementMock.deleteManagedUser.mockResolvedValueOnce({ ok: true })

    await request(makeApp())
      .delete(`/members/${TARGET_USER_ID}`)
      .set('authorization', 'Bearer good-token')
      .set('Idempotency-Key', 'retire-user-2-v1')
      .set('x-correlation-id', '11111111-1111-4111-8111-111111111111')
      .send({ reason: 'team access no longer required' })
      .expect(200, { ok: true })

    expect(memberManagementMock.deleteManagedUser).toHaveBeenCalledWith(
      TARGET_USER_ID,
      'good-token',
      {
        reason: 'team access no longer required',
        idempotencyKey: 'retire-user-2-v1',
        correlationId: '11111111-1111-4111-8111-111111111111',
      }
    )
  })

  it.each(['reason_required', 'idempotency_key_required'])(
    'forwards the exact Control API retirement code %s',
    async code => {
      authTokenMock.verifyToken.mockReturnValueOnce(claims)
      const body = { error: code, correlationId: 'retirement-correlation' }
      memberManagementMock.deleteManagedUser.mockRejectedValueOnce(
        new ControlApiError('Control API rejected retirement', 400, body)
      )

      await request(makeApp())
        .delete(`/members/${TARGET_USER_ID}`)
        .set('authorization', 'Bearer good-token')
        .set('Idempotency-Key', 'retire-user-2-v1')
        .set('x-correlation-id', '11111111-1111-4111-8111-111111111111')
        .send({ reason: 'team access no longer required' })
        .expect(400, body)
    }
  )

  it.each([
    ['target_is_administrator', 'Only an administrator can remove an administrator'],
    ['forbidden_uncontrolled_teams', 'You do not control all teams this member belongs to'],
  ])('says why a retirement is refused: %s', async (code, error) => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    memberManagementMock.deleteManagedUser.mockRejectedValueOnce(
      new ControlApiError('Control API request failed (403)', 403, { error: code })
    )

    await request(makeApp())
      .delete(`/members/${TARGET_USER_ID}`)
      .set('authorization', 'Bearer good-token')
      .set('Idempotency-Key', 'retirement-replay-key')
      .send({ reason: 'account closed' })
      .expect(403, { error })
  })

  it.each([
    { error: 'removal_busy', message: 'Nothing was changed. Try again in a moment.' },
    { error: 'identity_busy' },
  ])('forwards a removal that is busy and the time to wait: $error', async busy => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    const body = { ...busy, correlationId: 'retirement-correlation' }
    memberManagementMock.deleteManagedUser.mockRejectedValueOnce(
      new ControlApiError('Control API is busy', 503, body, {
        'retry-after': '5',
        'cache-control': 'no-store',
      })
    )

    const response = await request(createApp())
      .delete(`/api/v1/members/${TARGET_USER_ID}`)
      .set('authorization', 'Bearer good-token')
      .set('Idempotency-Key', 'retire-user-2-v1')
      .send({ reason: 'team access no longer required' })

    expect(response.status).toBe(503)
    expect(response.body).toEqual(body)
    expect(response.headers['retry-after']).toBe('5')
    expect(response.headers['cache-control']).toBe('no-store')
  })

  it('does not treat a non-string Control API error as a stable retirement code', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)
    memberManagementMock.deleteManagedUser.mockRejectedValueOnce(
      new ControlApiError(
        `Control API DELETE /external/members/${TARGET_USER_ID} failed (400): reason_required`,
        400,
        { error: ['reason_required'] }
      )
    )
    const response = await request(createApp())
      .delete(`/api/v1/members/${TARGET_USER_ID}`)
      .set('authorization', 'Bearer good-token')
      .set('Idempotency-Key', 'retire-user-2-v1')
      .send({ reason: 'team access no longer required' })

    expect(response.status).toBe(500)
    expect(response.body).toEqual({
      error: {
        code: 'internal_error',
        message: 'The request could not be completed.',
        correlationId: expect.any(String),
        retryable: false,
      },
    })
    expect(JSON.stringify(response.body)).not.toMatch(/reason_required|Control API|unsupported/)
  })

  it.each([
    [{}, 'Retirement reason is required'],
    [{ reason: 'team access no longer required' }, 'Idempotency-Key header is required'],
  ])(
    'rejects missing governed-retirement inputs before they reach Control API',
    async (body, expectedError) => {
      authTokenMock.verifyToken.mockReturnValueOnce(claims)

      const response = await request(makeApp())
        .delete(`/members/${TARGET_USER_ID}`)
        .set('authorization', 'Bearer good-token')
        .send(body)

      expect(response.status).toBe(400)
      expect(response.body).toEqual({ error: expectedError })
      expect(memberManagementMock.deleteManagedUser).not.toHaveBeenCalled()
    }
  )

  it('rate-limits retirement attempts by the verified subject despite changing user inputs', async () => {
    authTokenMock.verifyToken.mockReturnValue({ ...claims, userId: 'rate-limited-user' })
    memberManagementMock.deleteManagedUser.mockResolvedValue({ ok: true })

    // Keep one listener for the sequence: reopening ephemeral ports for each
    // request can race Node's pooled HTTP sockets against server teardown.
    const server = makeApp().listen(0)
    await once(server, 'listening')
    try {
      for (let attempt = 1; attempt <= 30; attempt++) {
        await request(server)
          .delete(`/members/${TARGET_USER_ID}`)
          .set('authorization', 'Bearer good-token')
          .set('x-forwarded-for', '198.51.100.10')
          .set('Idempotency-Key', `retire-attempt-${attempt}`)
          .send({ reason: `retirement attempt ${attempt}` })
          .expect(200)
      }

      await request(server)
        .delete(`/members/${TARGET_USER_ID}`)
        .set('authorization', 'Bearer good-token')
        .set('x-forwarded-for', '198.51.100.10')
        .set('Idempotency-Key', 'retire-attempt-31')
        .set('x-correlation-id', '22222222-2222-4222-8222-222222222222')
        .send({ reason: 'changed reason cannot bypass the verified-actor bucket' })
        .expect(429)

      expect(memberManagementMock.deleteManagedUser).toHaveBeenCalledTimes(30)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
      })
    }
  })

  it.each([
    ['reason', { reason: 'x'.repeat(513) }, { 'Idempotency-Key': 'valid-key' }],
    ['idempotency key', { reason: 'valid reason' }, { 'Idempotency-Key': 'x'.repeat(257) }],
  ])(
    'rejects an overlong retirement %s before it reaches Control API',
    async (_field, body, headers) => {
      authTokenMock.verifyToken.mockReturnValueOnce({ ...claims, userId: `bounded-${_field}` })

      const response = await request(makeApp())
        .delete(`/members/${TARGET_USER_ID}`)
        .set('authorization', 'Bearer good-token')
        .set(headers)
        .send(body)

      expect(response.status).toBe(400)
      expect(memberManagementMock.deleteManagedUser).not.toHaveBeenCalled()
    }
  )
})
