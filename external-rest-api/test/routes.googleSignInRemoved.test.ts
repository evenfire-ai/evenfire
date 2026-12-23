import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'

const authServiceMock = vi.hoisted(() => ({
  loginWithPassword: vi.fn(),
  requestPasswordReset: vi.fn(),
  logoutUserSession: vi.fn(),
  renewUserSession: vi.fn(),
}))

vi.mock('../src/services/authService.js', () => authServiceMock)

describe('POST /api/v1/auth/google', () => {
  beforeEach(() => {
    authServiceMock.loginWithPassword.mockReset()
  })

  it('answers like any unknown route while password sign-in still works', async () => {
    authServiceMock.loginWithPassword.mockResolvedValueOnce({
      token: 'synthetic-session-token',
      me: { id: 'user-1', email: 'user@example.invalid' },
    })
    const app = createApp()

    const removed = await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'synthetic-google-id-token' })
    const unknown = await request(app)
      .post('/api/v1/auth/never-existed')
      .send({ idToken: 'synthetic-google-id-token' })

    expect(unknown.status).toBe(404)
    expect(removed.status).toBe(unknown.status)
    expect(removed.body).toEqual(unknown.body)
    expect(removed.headers['set-cookie']).toBeUndefined()

    // Witness: a sibling route of the same router still signs the user in.
    const password = await request(app)
      .post('/api/v1/auth/password-login')
      .send({ email: 'user@example.invalid', password: 'synthetic-password' })
    expect(password.status).toBe(200)
    expect(password.body.me.email).toBe('user@example.invalid')
    expect(authServiceMock.loginWithPassword).toHaveBeenCalledTimes(1)
  })
})
