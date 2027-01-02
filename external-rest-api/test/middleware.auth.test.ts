import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { AuthedRequest } from '../src/middleware/auth.js'
import { requireAuth, requireSelf } from '../src/middleware/auth.js'

const authTokenMock = vi.hoisted(() => ({
  verifyToken: vi.fn(),
}))

vi.mock('../src/authToken.js', () => authTokenMock)

describe('middleware/auth', () => {
  const claims = {
    userId: 'user-1',
    email: 'user@example.com',
    teamId: 'team-1',
    role: 'member' as const,
    exp: 9999999999,
  }

  beforeEach(() => {
    authTokenMock.verifyToken.mockReset()
  })

  it('rejects missing bearer token', async () => {
    const app = express()
    app.get('/protected', requireAuth, (_req, res) => res.status(200).json({ ok: true }))

    await request(app).get('/protected').expect(401)
    expect(authTokenMock.verifyToken).not.toHaveBeenCalled()
  })

  it('rejects oversized bearer token', async () => {
    const app = express()
    app.get('/protected', requireAuth, (_req, res) => res.status(200).json({ ok: true }))

    await request(app)
      .get('/protected')
      .set('authorization', `Bearer ${'a'.repeat(4097)}`)
      .expect(401)

    expect(authTokenMock.verifyToken).not.toHaveBeenCalled()
  })

  it('rejects invalid bearer token', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(null)

    const app = express()
    app.get('/protected', requireAuth, (_req, res) => res.status(200).json({ ok: true }))

    await request(app).get('/protected').set('authorization', 'Bearer bad-token').expect(401)
  })

  it('accepts valid bearer token and attaches claims', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)

    const app = express()
    app.get('/protected', requireAuth, (req: AuthedRequest, res) => {
      res.status(200).json({
        userId: req.auth?.userId,
        teamId: req.auth?.teamId,
      })
    })

    const response = await request(app)
      .get('/protected')
      .set('authorization', 'Bearer good-token')
      .expect(200)

    expect(response.body).toEqual({
      userId: 'user-1',
      teamId: 'team-1',
    })
    expect(authTokenMock.verifyToken).toHaveBeenCalledWith('good-token')
  })

  it('accepts the HttpOnly profile session cookie and attaches claims', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)

    const app = express()
    app.get('/protected', requireAuth, (req: AuthedRequest, res) => {
      res.status(200).json({
        userId: req.auth?.userId,
        teamId: req.auth?.teamId,
      })
    })

    const response = await request(app)
      .get('/protected')
      .set('cookie', 'profile_session=cookie-token')
      .expect(200)

    expect(response.body).toEqual({
      userId: 'user-1',
      teamId: 'team-1',
    })
    expect(authTokenMock.verifyToken).toHaveBeenCalledWith('cookie-token')
  })

  it('prefers bearer tokens over profile cookies for Desktop App callers', async () => {
    authTokenMock.verifyToken.mockReturnValueOnce(claims)

    const app = express()
    app.get('/protected', requireAuth, (req: AuthedRequest, res) => {
      res.status(200).json({ userId: req.auth?.userId })
    })

    await request(app)
      .get('/protected')
      .set('authorization', 'Bearer desktop-token')
      .set('cookie', 'profile_session=browser-cookie-token')
      .expect(200)

    expect(authTokenMock.verifyToken).toHaveBeenCalledWith('desktop-token')
  })

  describe('with the user that the page shows', () => {
    const EXPECTED_USER = 'x-evenfire-expected-user'

    async function send(expected?: string | string[]) {
      const effect = vi.fn()
      const app = express()
      app.put('/change', requireAuth, (_req, res) => {
        effect()
        res.status(200).json({ ok: true })
      })
      const call = request(app)
        .put('/change')
        .set('x-correlation-id', 'fixture-correlation')
        .set('cookie', 'profile_session=cookie-token')
      // Node sends an array as one line of the header for each value.
      if (expected !== undefined) call.set(EXPECTED_USER, expected as string)
      const response = await call
      return { status: response.status, body: response.body, effects: effect.mock.calls.length }
    }

    it.each([
      ['says nothing', undefined],
      ['names the user of the token', claims.userId],
    ])('goes on when the request %s', async (_name, expected) => {
      authTokenMock.verifyToken.mockReturnValue(claims)
      expect(await send(expected)).toEqual({ status: 200, body: { ok: true }, effects: 1 })
    })

    it.each<[string, string | string[]]>([
      ['names another user', 'user-2'],
      ['names nobody', ''],
      ['names the user twice', [claims.userId, claims.userId]],
      ['names the user and another one', [claims.userId, 'user-2']],
      ['names the user in other letters', claims.userId.toUpperCase()],
    ])('refuses, before anything is done, a request that %s', async (_name, expected) => {
      authTokenMock.verifyToken.mockReturnValue(claims)
      expect(await send(expected)).toEqual({
        status: 409,
        body: {
          error: {
            code: 'session_account_changed',
            message: 'Another account is signed in on this browser.',
            correlationId: 'fixture-correlation',
            retryable: false,
          },
        },
        effects: 0,
      })
    })

    it('answers as always to a token that is not valid, whoever the request names', async () => {
      authTokenMock.verifyToken.mockReturnValue(null)
      expect(await send('user-2')).toEqual({
        status: 401,
        body: { error: 'Unauthorized' },
        effects: 0,
      })
    })
  })

  it('requireSelf forbids modifying another user', async () => {
    authTokenMock.verifyToken.mockReturnValue(claims)

    const app = express()
    app.use(express.json())
    app.put('/me/profile', requireAuth, requireSelf('userId'), (_req, res) =>
      res.status(200).json({ ok: true })
    )

    await request(app)
      .put('/me/profile')
      .set('authorization', 'Bearer good-token')
      .send({ userId: 'user-2' })
      .expect(403)
  })
})
