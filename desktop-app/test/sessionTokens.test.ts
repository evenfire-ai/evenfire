import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { SESSION_TOKEN_TTL_SECONDS, testSessionToken } from '../testSupport/sessionTokens.js'

/**
 * Written by `control-api/test/contracts/userSessionV2Token.contract.test.ts` from a token its
 * own code issued. To record it again, run that test in control-api with `vitest run <file> -u`.
 */
const recorded = JSON.parse(
  readFileSync(
    new URL('../../control-api/test/fixtures/user-session-v2/token-parts.json', import.meta.url),
    'utf8'
  )
) as { header: Record<string, unknown>; claims: Record<string, unknown> }

const partsOf = (token: string) => {
  const [header, claims] = token
    .split('.')
    .slice(0, 2)
    .map(part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
  return { header, claims } as typeof recorded
}

const shapeOf = (claims: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(claims).map(([name, value]) => [
      name,
      Array.isArray(value) ? 'array' : typeof value,
    ])
  )

afterEach(() => {
  vi.useRealTimers()
})

describe('session tokens for tests', () => {
  it('match the token control-api issued for the same session', () => {
    const { sub, sid, jti, sv, email, iat, exp } = recorded.claims as {
      sub: string
      sid: string
      jti: string
      sv: number
      email: string
      iat: number
      exp: number
    }
    expect(
      partsOf(testSessionToken('recorded', { userId: sub, sid, jti, sv, email, iat }))
    ).toEqual(recorded)
    expect(partsOf(testSessionToken('recorded', { userId: sub, exp })).claims).toMatchObject({
      iat,
      exp,
    })
  })

  it('carry every recorded claim when only a label is given', () => {
    const { header, claims } = partsOf(testSessionToken('session-a'))
    expect(header).toEqual(recorded.header)
    expect(shapeOf(claims)).toEqual(shapeOf(recorded.claims))
    const { ver, typ, aud, iss, sv } = recorded.claims
    expect(claims).toMatchObject({ ver, typ, aud, iss, sv })
  })

  it('are stable per label, and labels name different sessions of the same user', () => {
    const a = testSessionToken('session-a')
    expect(testSessionToken('session-a')).toBe(a)
    const b = testSessionToken('session-b')
    expect(partsOf(b).claims.sub).toBe(partsOf(a).claims.sub)
    expect(partsOf(b).claims.sid).not.toBe(partsOf(a).claims.sid)
    expect(partsOf(b).claims.jti).not.toBe(partsOf(a).claims.jti)
    const otherUser = partsOf(testSessionToken('session-a', { userId: 'user-b' }))
    for (const claim of ['sub', 'sid', 'jti']) {
      expect(otherUser.claims[claim], claim).not.toBe(partsOf(a).claims[claim])
    }
  })

  it('keep the token of a label when the modules are loaded again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const token = testSessionToken('session-a')
    vi.advanceTimersByTime(5_000)
    vi.resetModules()
    const reloaded = await import('../testSupport/sessionTokens.js')
    expect(reloaded.testSessionToken).not.toBe(testSessionToken)
    expect(reloaded.testSessionToken('session-a')).toBe(token)
  })

  it.each(['2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z'])(
    'are valid on a fake clock set to %s',
    time => {
      testSessionToken('session-a')
      vi.useFakeTimers({ now: new Date(time) })
      const now = Date.now() / 1000
      const token = testSessionToken('session-a')
      expect(partsOf(token).claims).toMatchObject({
        iat: now,
        exp: now + SESSION_TOKEN_TTL_SECONDS,
      })
      vi.advanceTimersByTime((SESSION_TOKEN_TTL_SECONDS - 1) * 1000)
      expect(testSessionToken('session-a')).toBe(token)
      vi.advanceTimersByTime(1000)
      expect(testSessionToken('session-a')).not.toBe(token)
    }
  )

  it.each([{ sid: 'session-a' }, { jti: 'token-a' }, { sv: 0 }])(
    'refuse what control-api refuses to sign: %o',
    options => {
      expect(() => testSessionToken('session-a', options)).toThrow()
    }
  )
})
