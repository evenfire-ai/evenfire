import { describe, expect, it, vi } from 'vitest'
import express, { type Request } from 'express'
import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { config } from '../src/config.js'
import type { DbTransactionClient } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { rootLogger } from '../src/observability/logger.js'
import { verifiedAdminRateLimitSubject } from '../src/routes/workflows/shared/rateLimit.js'
import { authenticateAdminSession } from '../src/services/adminSessionAuth.js'
import { AdminProofStaleError } from '../src/services/identity/adminProof.js'
import { IdentityBusyError, lockPrincipals } from '../src/services/identity/principalLocks.js'
import {
  signAdminToken,
  signCanonicalAdminToken,
  verifyAdminToken,
} from '../src/utils/auth/adminAuthToken.js'

const USER = randomUUID()

function signed(claims: object, options: jwt.SignOptions = {}): string {
  return jwt.sign(
    { sub: USER, typ: 'user', role: 'admin', jti: 'fixture-jti', ...claims },
    config.adminJwtPrivateKey,
    {
      algorithm: 'RS256',
      issuer: config.adminJwtIssuer,
      audience: config.adminJwtAudience,
      expiresIn: 60,
      ...options,
    }
  )
}

describe('the token of a canonical administrator', () => {
  it('says whose it is and at which generation it was issued', () => {
    const token = signCanonicalAdminToken(USER, '9007199254740993')
    const { iat, exp, jti } = jwt.decode(token) as { iat: number; exp: number; jti: string }
    expect(verifyAdminToken(token)).toStrictEqual({
      sub: USER,
      typ: 'user',
      role: 'admin',
      jti,
      exp,
      proof: {
        kind: 'canonical_admin',
        userId: USER,
        generation: '9007199254740993',
        jti,
        exp,
        iat,
      },
    })
  })

  it('has the issuer, the audience, the key and the lifetime of a legacy token', () => {
    const complete = (token: string) =>
      jwt.verify(token, config.adminJwtPrivateKey, { complete: true }) as jwt.Jwt
    const legacy = complete(signAdminToken(USER, 'admin', 1))
    const canonical = complete(signCanonicalAdminToken(USER, '1'))
    const lifetime = ({ payload }: jwt.Jwt) =>
      (payload as jwt.JwtPayload).exp! - (payload as jwt.JwtPayload).iat!
    expect(canonical.header).toEqual(legacy.header)
    expect(lifetime(canonical)).toBe(lifetime(legacy))
    for (const claim of ['iss', 'aud', 'sub', 'typ', 'role']) {
      expect((canonical.payload as jwt.JwtPayload)[claim], claim).toEqual(
        (legacy.payload as jwt.JwtPayload)[claim]
      )
    }
    expect((canonical.payload as jwt.JwtPayload).jti).not.toBe(
      (legacy.payload as jwt.JwtPayload).jti
    )
  })

  it('without an issue time still names its administrator', () => {
    expect(
      verifyAdminToken(
        signed({ regime: 'canonical_admin', adminGeneration: '1' }, { noTimestamp: true })
      )?.proof
    ).toMatchObject({ userId: USER, iat: null })
  })

  it.each([
    ['another regime', { regime: 'legacy', adminGeneration: '1' }],
    ['an empty regime', { regime: null, adminGeneration: '1' }],
    ['no generation', { regime: 'canonical_admin' }],
    ['a generation that is a number', { regime: 'canonical_admin', adminGeneration: 1 }],
    ['a generation of zero', { regime: 'canonical_admin', adminGeneration: '0' }],
    ['a generation with a leading zero', { regime: 'canonical_admin', adminGeneration: '01' }],
    ['a generation that is no number', { regime: 'canonical_admin', adminGeneration: '1x' }],
  ])('with %s is no token of either kind', (_name, claims) => {
    expect(verifyAdminToken(signed({ regime: 'canonical_admin', adminGeneration: '1' }))).not.toBe(
      null
    )
    expect(verifyAdminToken(signed(claims))).toBeNull()
  })

  it('a legacy token gives exactly what it gave before', () => {
    const token = signAdminToken(USER, 'admin', 3)
    const { exp, jti } = jwt.decode(token) as { exp: number; jti: string }
    expect(verifyAdminToken(token)).toStrictEqual({
      sub: USER,
      typ: 'user',
      role: 'admin',
      jti,
      exp,
      sessionVersion: 3,
    })
    expect(verifyAdminToken(signed({ adminGeneration: '1' }))).toStrictEqual({
      sub: USER,
      typ: 'user',
      role: 'admin',
      jti: 'fixture-jti',
      exp: expect.any(Number),
      sessionVersion: 0,
    })
  })

  it('both kinds name a subject for a rate limit', () => {
    expect(verifiedAdminRateLimitSubject(signAdminToken(USER, 'admin', 1))).toBe(USER)
    expect(verifiedAdminRateLimitSubject(signCanonicalAdminToken(USER, '1'))).toBe(USER)
    expect(verifiedAdminRateLimitSubject(signed({ regime: 'canonical_admin' }))).toBeNull()
  })
})

describe('the locks of a protected write', () => {
  const [first, second, third] = [
    '0a000000-0000-4000-8000-000000000000',
    '0b000000-0000-4000-8000-000000000000',
    'c0000000-0000-4000-8000-000000000000',
  ] as const

  function recording() {
    const statements: string[] = []
    const inLine: unknown[][] = []
    const limits: unknown[][] = []
    const db = {
      query: async (text: string, values: unknown[] = []) => {
        const mode = /FOR (NO KEY UPDATE|SHARE)$/.exec(text)?.[1]
        const step = /set_config/.test(text) ? 'limits' : 'in line'
        statements.push(mode ? `${String(values[0])} ${mode}` : step)
        if (!mode) (step === 'limits' ? limits : inLine).push(values)
        return { rows: [], rowCount: 0 }
      },
    } as unknown as DbTransactionClient
    return { db, statements, inLine, limits }
  }

  it('name each person once, however the id is written', async () => {
    const { db, statements, inLine } = recording()
    await lockPrincipals(
      db,
      { population: true, userIds: [third, first.toUpperCase(), third] },
      second
    )
    expect(inLine).toEqual([
      [0x50523205, true, 0x50523206, [first, second, third], [true, false, true]],
    ])
    expect(statements).toEqual([
      'limits',
      'in line',
      `${first} NO KEY UPDATE`,
      `${second} SHARE`,
      `${third} NO KEY UPDATE`,
    ])
  })

  it('are exclusive once for an administrator who changes themself', async () => {
    const { db, statements, inLine } = recording()
    await lockPrincipals(db, { population: false, userIds: [second.toUpperCase()] }, second)
    expect(inLine).toEqual([[0x50523205, false, 0x50523206, [second], [true]]])
    expect(statements).toEqual(['limits', 'in line', `${second} NO KEY UPDATE`])
  })

  it('are not taken at all for something that is no user id', async () => {
    for (const id of ['', 'fixture', `{${first}}`, first.replaceAll('-', '')]) {
      const { db, statements } = recording()
      await expect(
        lockPrincipals(db, { population: true, userIds: [first, id] }, second)
      ).rejects.toThrow('not a user id')
      expect(statements, id).toEqual([])
    }
  })

  // Otherwise whoever waits for a write that hangs gives up before it is ended.
  it('wait longer for a lock than a transaction may stand still', async () => {
    const { db, limits } = recording()
    await lockPrincipals(db, { population: false, userIds: [first] })
    expect(limits).toHaveLength(1)
    const [lockWait, idle] = limits[0] as [number, number]
    expect(idle).toBeGreaterThan(0)
    expect(idle).toBeLessThan(lockWait)
  })

  // 55P03: the limit for a lock. 57014: the limit for a statement. The first
  // statement sets the limits, the second and the third wait for locks.
  it.each([
    ['55P03', 2],
    ['55P03', 3],
    ['57014', 2],
    ['57014', 3],
  ])('that are not free in time (%s in statement %i) make the person busy', async (code, last) => {
    const expired = Object.assign(new Error('fixture'), { code })
    const query = vi.fn().mockResolvedValue({ rows: [] })
    for (let done = 1; done < last; done += 1) query.mockResolvedValueOnce({ rows: [] })
    query.mockRejectedValueOnce(expired)
    const locked = lockPrincipals({ query } as unknown as DbTransactionClient, {
      population: false,
      userIds: [first],
    })
    await expect(locked).rejects.toMatchObject({
      name: 'IdentityBusyError',
      code: 'identity_busy',
      sqlState: code,
      cause: expired,
    })
    expect(query).toHaveBeenCalledTimes(last)
  })

  it('pass on any other failure as it is', async () => {
    const failure = Object.assign(new Error('fixture'), { code: '57P01' })
    const db = { query: vi.fn().mockRejectedValue(failure) } as unknown as DbTransactionClient
    await expect(lockPrincipals(db, { population: false, userIds: [first] })).rejects.toBe(failure)
  })
})

/** The answer to a request that ends with `error`, and what the log says. */
async function answerTo(error: Error) {
  const warn = vi.fn()
  const app = express()
  app.use((req, _res, next) => {
    ;(req as Request).log = { warn } as unknown as Request['log']
    req.correlationId = 'fixture-correlation'
    next(error)
  })
  app.use(clerumErrorHandler)
  return { response: await request(app).post('/fixture'), warn }
}

describe('a person who is busy', () => {
  it('answers 503 and says when to try again', async () => {
    const expired = Object.assign(new Error('fixture'), { code: '55P03' })
    const { response, warn } = await answerTo(new IdentityBusyError(expired))
    expect(response.status).toBe(503)
    expect(response.headers['retry-after']).toBe('2')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body).toEqual({
      error: 'identity_busy',
      correlationId: 'fixture-correlation',
    })
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      { event: 'identity_busy', sqlState: '55P03', correlationId: 'fixture-correlation' },
    ])
  })
})

// This deployment is a legacy one, so it refuses every canonical session.
describe('a session that is refused', () => {
  const line = (suppressed: number) => ({
    event: 'admin_proof_refused',
    condition: 'authority_not_canonical',
    userId: USER,
    suppressed,
  })

  it('is logged once a minute, each session for itself', async () => {
    const info = vi.spyOn(rootLogger, 'info').mockClear()
    const logged = () => info.mock.calls.map(([fields]) => fields)
    const [one, another] = [signCanonicalAdminToken(USER, '1'), signCanonicalAdminToken(USER, '1')]
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      for (const token of [one, one, one, another]) {
        expect(await authenticateAdminSession(token)).toBeNull()
      }
      expect(logged()).toEqual([line(0), line(0)])
      vi.setSystemTime(Date.now() + 59_999)
      await authenticateAdminSession(one)
      expect(logged()).toHaveLength(2)
      vi.setSystemTime(Date.now() + 1)
      await authenticateAdminSession(one)
      expect(logged()).toEqual([line(0), line(0), line(3)])
    } finally {
      vi.useRealTimers()
    }
  })

  it('is not logged for a token that this deployment has not signed', async () => {
    const info = vi.spyOn(rootLogger, 'info').mockClear()
    const [head, claims] = signCanonicalAdminToken(USER, '1').split('.')
    const [, , signature] = signCanonicalAdminToken(USER, '1').split('.')
    expect(await authenticateAdminSession([head, claims, signature].join('.'))).toBeNull()
    expect(info).not.toHaveBeenCalled()
  })
})

describe('a proof that is not current any more', () => {
  it('answers 401 without the condition, which only the log has', async () => {
    const { response, warn } = await answerTo(new AdminProofStaleError('signed_out', USER))
    expect(response.status).toBe(401)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body).toEqual({
      error: 'admin_proof_stale',
      correlationId: 'fixture-correlation',
    })
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toEqual({
      event: 'admin_proof_stale',
      condition: 'signed_out',
      userId: USER,
      correlationId: 'fixture-correlation',
    })
    expect(String(new AdminProofStaleError('signed_out', USER))).not.toMatch(/signed_out/)
  })
})
