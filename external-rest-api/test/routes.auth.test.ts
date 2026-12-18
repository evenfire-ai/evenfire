import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { externalRestPublicErrorHandler } from '../src/app.js'
import { ControlApiError } from '../src/controlApiClient.js'
import { createAuthRouter } from '../src/routes/auth.js'

const authServiceMock = vi.hoisted(() => ({
  loginWithGoogle: vi.fn(),
  loginWithPassword: vi.fn(),
  requestPasswordReset: vi.fn(),
  logoutUserSession: vi.fn(),
  renewUserSession: vi.fn(),
}))

vi.mock('../src/services/authService.js', () => authServiceMock)

function buildApp() {
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json())
  app.use('/api/v1', createAuthRouter())
  app.use(externalRestPublicErrorHandler)
  return app
}

describe('routes/auth password-login', () => {
  beforeEach(() => {
    authServiceMock.loginWithPassword.mockReset()
    authServiceMock.requestPasswordReset.mockReset()
    authServiceMock.logoutUserSession.mockReset()
    authServiceMock.renewUserSession.mockReset()
  })

  it.each([
    [401, { error: 'invalid_credentials' }],
    [403, { error: 'membership_not_found' }],
    [409, { error: 'password_not_set' }],
  ] as const)('keeps upstream %s password-login outcomes opaque', async (status, body) => {
    authServiceMock.loginWithPassword.mockRejectedValueOnce(
      new ControlApiError(`control-api error (${status})`, status, body)
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/password-login')
      .send({ email: 'user@example.invalid', password: 'synthetic-wrong-password' })

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'invalid_credentials' })
    expect(res.headers['cache-control']).toBeUndefined()
    expect(res.headers['retry-after']).toBeUndefined()
    expect(res.headers['x-ratelimit-limit']).toBeUndefined()
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(JSON.stringify(res.body)).not.toMatch(/membership_not_found|password_not_set/)
  })

  it('keeps retired password accounts indistinguishable from invalid credentials', async () => {
    authServiceMock.loginWithPassword.mockRejectedValueOnce(
      new ControlApiError('private upstream detail', 403, { error: 'membership_not_found' })
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/password-login')
      .send({ email: 'retired@example.invalid', password: 'synthetic-wrong-password' })

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'invalid_credentials' })
  })

  it('answers a retired Google account with control-api own 401 Unauthorized', async () => {
    // control-api google-login answers a user with no active membership with
    // `401 {"error":"Unauthorized"}`; it never sends 403 on this route.
    authServiceMock.loginWithGoogle.mockReset()
    authServiceMock.loginWithGoogle.mockRejectedValueOnce(
      new ControlApiError('private upstream detail', 401, { error: 'Unauthorized' })
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/google')
      .send({ idToken: 'synthetic-google-id-token' })

    expect(authServiceMock.loginWithGoogle).toHaveBeenCalledTimes(1)
    expect(authServiceMock.loginWithGoogle).toHaveBeenCalledWith({
      idToken: 'synthetic-google-id-token',
    })
    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'Unauthorized' })
    expect(JSON.stringify(res.body)).not.toContain('private upstream detail')
  })

  it('answers a control-api 403 on Google login with membership_not_found', async () => {
    authServiceMock.loginWithGoogle.mockReset()
    authServiceMock.loginWithGoogle.mockRejectedValueOnce(
      new ControlApiError('private upstream detail', 403, { error: 'private upstream code' })
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/google')
      .send({ idToken: 'validly-shaped-test-token' })

    expect(authServiceMock.loginWithGoogle).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'membership_not_found' })
  })

  it('forwards any other Google login 401 body verbatim', async () => {
    authServiceMock.loginWithGoogle.mockReset()
    authServiceMock.loginWithGoogle.mockRejectedValueOnce(
      new ControlApiError('private upstream detail', 401, { error: 'session_revoked' })
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/google')
      .send({ idToken: 'validly-shaped-test-token' })

    expect(authServiceMock.loginWithGoogle).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'session_revoked' })
    expect(JSON.stringify(res.body)).not.toContain('private upstream detail')
  })

  it('keeps password setup state opaque on password-login', async () => {
    authServiceMock.loginWithPassword.mockRejectedValueOnce(
      new ControlApiError('control-api error (409)', 409, { error: 'password_not_set' })
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/password-login')
      .send({ email: 'active@example.invalid', password: 'synthetic-valid-password' })

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'invalid_credentials' })
  })

  it('sanitizes password-operation programming errors without marking them retryable', async () => {
    authServiceMock.loginWithPassword.mockRejectedValueOnce(
      new TypeError('private URL and credential detail')
    )

    const res = await request(buildApp())
      .post('/api/v1/auth/password-login')
      .send({ email: 'user@example.invalid', password: 'synthetic-password' })

    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'Internal Server Error' })
    expect(res.headers['retry-after']).toBeUndefined()
    expect(res.text).not.toContain('private URL')
    expect(res.text).not.toContain('credential detail')
  })

  it('sets an HttpOnly profile session cookie and omits bearer token body for browser login', async () => {
    authServiceMock.loginWithPassword.mockResolvedValueOnce({
      token: 'profile-session-test-token',
      me: {
        id: 'user-1',
        email: 'user@example.invalid',
        name: null,
        picture: null,
        teamId: null,
        teamName: null,
        role: 'member',
      },
    })

    const res = await request(buildApp())
      .post('/api/v1/auth/password-login')
      .set('origin', 'http://localhost:3001')
      .set('x-forwarded-proto', 'https')
      .send({ email: 'user@example.invalid', password: 'synthetic-correct-password' })
      .expect(200)

    expect(res.body.token).toBeUndefined()
    expect(res.body.me.email).toBe('user@example.invalid')
    expect(String(res.headers['set-cookie'])).toContain(
      'profile_session=profile-session-test-token'
    )
    expect(String(res.headers['set-cookie'])).toContain('HttpOnly')
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=2592000')
    expect(String(res.headers['set-cookie'])).toContain('Secure')
    expect(String(res.headers['set-cookie'])).toContain('SameSite=Lax')
    expect(String(res.headers['set-cookie'])).toContain('Path=/')
  })

  it('returns the bearer token body for non-browser Desktop App login', async () => {
    authServiceMock.loginWithPassword.mockResolvedValueOnce({
      token: 'desktop-session-test-token',
      me: {
        id: 'user-1',
        email: 'user@example.invalid',
        name: null,
        picture: null,
        teamId: null,
        teamName: null,
        role: 'member',
      },
    })

    const res = await request(buildApp())
      .post('/api/v1/auth/password-login')
      .send({ email: 'user@example.invalid', password: 'synthetic-correct-password' })
      .expect(200)

    expect(res.body.token).toBe('desktop-session-test-token')
    expect(res.body.me.email).toBe('user@example.invalid')
    expect(String(res.headers['set-cookie'])).toContain(
      'profile_session=desktop-session-test-token'
    )
  })

  it('delegates Google verification without an edge-supplied client IP', async () => {
    authServiceMock.loginWithGoogle.mockResolvedValueOnce({
      token: 'google-session-test-token',
      me: { id: 'user-1', email: 'user@example.test' },
    })

    const response = await request(buildApp())
      .post('/api/v1/auth/google')
      .set('x-forwarded-for', '198.51.100.52')
      .send({ idToken: 'opaque-test-token' })

    expect(response.status).toBe(200)
    expect(authServiceMock.loginWithGoogle).toHaveBeenCalledWith({ idToken: 'opaque-test-token' })
  })

  it('forwards more than ten session renewals without a local rate limit', async () => {
    const session = randomUUID()
    authServiceMock.renewUserSession.mockResolvedValue({
      token: session,
      expiresInSeconds: 3600,
    })
    const app = buildApp()

    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await request(app)
        .post('/api/v1/auth/session/renew')
        .set('authorization', `Bearer ${session}`)
        .set('x-forwarded-for', '198.51.100.89')
        .expect(200)
      expect(response.body.expiresInSeconds).toBe(3600)
      expect(response.headers['x-ratelimit-limit']).toBeUndefined()
    }
    expect(authServiceMock.renewUserSession).toHaveBeenCalledTimes(12)
    expect(authServiceMock.renewUserSession).toHaveBeenCalledWith(session)
  })

  it('keeps a V1 profile cookie when renewal is refused with 401', async () => {
    const v1Session = 'synthetic-v1-profile-session'
    authServiceMock.renewUserSession.mockRejectedValueOnce(
      new ControlApiError('Control API POST /external/auth/session/renew failed (401)', 401, {
        error: 'Unauthorized',
      })
    )

    const response = await request(buildApp())
      .post('/api/v1/auth/session/renew')
      .set('cookie', `profile_session=${v1Session}`)
      .expect(401)

    expect(response.body).toEqual({ error: 'Unauthorized' })
    // E-2: control-api renews V2 sessions only, so a 401 on a still-valid V1
    // cookie must not delete it.
    expect(String(response.headers['set-cookie'] ?? '')).not.toContain('profile_session')
    // Witness: the route reached the renewal with the cookie's token.
    expect(authServiceMock.renewUserSession).toHaveBeenCalledOnce()
    expect(authServiceMock.renewUserSession).toHaveBeenCalledWith(v1Session)
  })

  it('documents the password-reset limiter headers and client-IP contract', async () => {
    authServiceMock.requestPasswordReset.mockResolvedValue({ requested: true })
    const app = buildApp()
    const email = 'rate-limit-contract@example.invalid'

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await request(app)
        .post('/api/v1/auth/password-reset/request')
        .set('x-forwarded-for', '198.51.100.44')
        .send({ email })
        .expect(200)
      expect(res.headers['x-ratelimit-limit']).toBe('5')
      expect(res.headers['x-ratelimit-remaining']).toBe(String(4 - attempt))
    }

    const limited = await request(app)
      .post('/api/v1/auth/password-reset/request')
      .set('x-forwarded-for', '198.51.100.44')
      .send({ email })
      .expect(429)
    expect(limited.headers['retry-after']).toMatch(/^\d+$/)
    expect(limited.headers['x-ratelimit-limit']).toBe('5')
    expect(limited.headers['x-ratelimit-remaining']).toBe('0')
    expect(limited.body).toMatchObject({ retryAfterSeconds: expect.any(Number) })
  })

  it.each([
    [429, 'rate_limited'],
    [503, 'authority_unavailable'],
  ] as const)(
    'expires the Profile cookie without claiming logout success when revocation returns %s',
    async (status, code) => {
      authServiceMock.logoutUserSession.mockRejectedValueOnce(
        new ControlApiError('private upstream detail', status, { error: { code } })
      )

      const response = await request(buildApp())
        .post('/api/v1/auth/logout')
        .set('Cookie', 'profile_session=opaque-session')
        .set('x-forwarded-proto', 'https')
        .expect(status)

      expect(response.body.error.code).toBe(code)
      expect(JSON.stringify(response.body)).not.toContain('private upstream detail')
      expect(response.body.ok).toBeUndefined()
      expect(authServiceMock.logoutUserSession).toHaveBeenCalledOnce()
      const cookie = String(response.headers['set-cookie'])
      expect(cookie).toContain('profile_session=')
      expect(cookie).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
      expect(cookie).toContain('HttpOnly')
      expect(cookie).toContain('Secure')
      expect(cookie).toContain('SameSite=Lax')
      expect(cookie).toContain('Path=/')
    }
  )

  it('preserves successful logout and expires the Profile cookie', async () => {
    authServiceMock.logoutUserSession.mockResolvedValueOnce(undefined)

    const response = await request(buildApp())
      .post('/api/v1/auth/logout')
      .set('Cookie', 'profile_session=opaque-session')
      .set('x-forwarded-proto', 'https')
      .expect(200)

    expect(response.body).toEqual({ ok: true, sessionPresented: true })
    expect(authServiceMock.logoutUserSession).toHaveBeenCalledWith('opaque-session')
    expect(String(response.headers['set-cookie'])).toContain(
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
    )
    expect(String(response.headers['set-cookie'])).toContain('Secure')
  })

  it('keeps already-invalid logout idempotent and expires its cookie', async () => {
    authServiceMock.logoutUserSession.mockRejectedValueOnce(
      new ControlApiError('private upstream detail', 401, {
        error: {
          code: 'invalid_session',
          message: 'The session is not valid.',
          correlationId: 'synthetic-correlation',
          retryable: false,
        },
      })
    )

    const response = await request(buildApp())
      .post('/api/v1/auth/logout')
      .set('Cookie', 'profile_session=opaque-session')
      .set('x-forwarded-proto', 'https')
      .expect(200)

    expect(response.body).toEqual({ ok: true, sessionPresented: true })
    expect(String(response.headers['set-cookie'])).toContain(
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
    )
    expect(authServiceMock.logoutUserSession).toHaveBeenCalledWith('opaque-session')
  })

  it('does not confirm logout when control-api rejects the edge service credential', async () => {
    authServiceMock.logoutUserSession.mockRejectedValueOnce(
      new ControlApiError('private upstream detail', 401, { error: 'Unauthorized' })
    )

    const response = await request(buildApp())
      .post('/api/v1/auth/logout')
      .set('Cookie', 'profile_session=opaque-session')
      .set('x-forwarded-proto', 'https')
      .expect(401)

    expect(response.body.ok).toBeUndefined()
    expect(String(response.headers['set-cookie'])).toContain(
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
    )
    expect(authServiceMock.logoutUserSession).toHaveBeenCalledWith('opaque-session')
  })

  it.each([
    [401, { error: 'Unauthorized' }],
    [429, { error: { code: 'rate_limited' } }],
    [503, { error: { code: 'authority_unavailable' } }],
  ] as const)(
    'reports no presented session when a logout retry follows a failed logout (%s)',
    async (status, body) => {
      authServiceMock.loginWithPassword.mockResolvedValueOnce({
        token: 'synthetic-composed-session-token',
        me: {
          id: 'user-1',
          email: 'user@example.invalid',
          name: null,
          picture: null,
          teamId: null,
          teamName: null,
          role: 'member',
        },
      })
      authServiceMock.logoutUserSession.mockRejectedValueOnce(
        new ControlApiError('private upstream detail', status, body)
      )
      // No x-forwarded-proto: a Secure cookie would not travel over plain http in the agent's jar.
      const agent = request.agent(buildApp())

      const login = await agent
        .post('/api/v1/auth/password-login')
        .set('origin', 'http://localhost:3001')
        .send({ email: 'user@example.invalid', password: 'synthetic-correct-password' })
        .expect(200)
      expect(String(login.headers['set-cookie'])).toContain(
        'profile_session=synthetic-composed-session-token'
      )

      const failed = await agent.post('/api/v1/auth/logout').expect(status)
      // Send the retry before checking the failed answer's headers, so a kept cookie shows up
      // as a retry that still presents a session rather than only as a missing header.
      const retried = await agent.post('/api/v1/auth/logout').expect(200)

      // The first logout carried the login cookie; the retry reached no session at all.
      expect(authServiceMock.logoutUserSession.mock.calls).toEqual([
        ['synthetic-composed-session-token'],
      ])
      expect(retried.body).toEqual({ ok: true, sessionPresented: false })
      expect(failed.body.ok).toBeUndefined()
      expect(String(failed.headers['set-cookie'])).toContain(
        'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
      )
    }
  )

  it('does not call remote revocation or set a cookie when no session is present', async () => {
    const response = await request(buildApp()).post('/api/v1/auth/logout').expect(200)

    expect(response.body).toEqual({ ok: true, sessionPresented: false })
    expect(authServiceMock.logoutUserSession).not.toHaveBeenCalled()
    expect(String(response.headers['set-cookie'])).toContain(
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
    )
  })
})
