import { createHash } from 'node:crypto'

/**
 * External user session tokens with the header and claims control-api issues
 * (`signUserSessionV2Token`), for any test that installs a session. The signer
 * itself cannot be imported here: it loads control-api's config and
 * `jsonwebtoken`, neither available to this package. `test/sessionTokens.test.ts`
 * compares these tokens with the parts control-api recorded from a real one.
 */

export const SESSION_TOKEN_TTL_SECONDS = 60 * 60

export type SessionTokenOptions = {
  /** A UUID is used as is; any other name stands for a UUID of its own (`sessionUuid`). */
  userId?: string
  /** By default, the address the auth fixtures give the user `userId`. */
  email?: string
  sid?: string
  jti?: string
  sv?: number
  /** Seconds since the epoch. */
  iat?: number
  /** Seconds since the epoch. */
  exp?: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** The UUID that stands for `name`: the same one on every call. */
export function sessionUuid(name: string): string {
  if (UUID.test(name)) return name
  const hex = createHash('sha256').update(name).digest('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

/**
 * An RS256-shaped JWT. Main never verifies the signature, so a digest of the
 * content, as long as a 2048-bit RSA signature, stands for it.
 */
export function signJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const signed = `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}`
  // Four digests and not one long one: Electron's crypto has no extendable-output hash.
  const signature = Buffer.concat(
    [0, 1, 2, 3].map(n => createHash('sha512').update(`${n}.${signed}`).digest())
  )
  return `${signed}.${signature.toString('base64url')}`
}

type MintedToken = { token: string; iat: number; exp: number }

// On the global object, so a label keeps its token across `vi.resetModules()`.
const shared = globalThis as { __testSessionTokens?: Map<string, MintedToken> }
const minted = (shared.__testSessionTokens ??= new Map())

/**
 * The session token called `label`. Equal arguments return the same token for as
 * long as it is valid on the test's clock, so a test may write the call wherever
 * it would write the token. Neither labels nor users share a session: to stand for a renewed
 * token, give it the `sid` of the first one.
 */
export function testSessionToken(label: string, options: SessionTokenOptions = {}): string {
  const { userId = 'user-a', email = `${userId}@example.test`, sv = 1 } = options
  const sub = sessionUuid(userId)
  const { sid = sessionUuid(`sid ${sub} ${label}`), jti = sessionUuid(`jti ${sub} ${label}`) } =
    options
  // control-api refuses to sign these too, so no test can rely on them.
  if (!UUID.test(sid) || !UUID.test(jti)) throw new Error('sid and jti must be UUIDs')
  if (!Number.isInteger(sv) || sv < 1) throw new Error('sv must be a positive integer')

  const now = Math.floor(Date.now() / 1000)
  const key = JSON.stringify([sub, sid, jti, sv, email, options.iat, options.exp])
  const fixedTime = options.iat !== undefined || options.exp !== undefined
  const known = minted.get(key)
  if (known && (fixedTime || (known.iat <= now && now < known.exp))) return known.token

  const iat =
    options.iat ?? (options.exp === undefined ? now : options.exp - SESSION_TOKEN_TTL_SECONDS)
  const exp = options.exp ?? iat + SESSION_TOKEN_TTL_SECONDS
  const token = signJwt({
    sub,
    sid,
    jti,
    sv,
    ver: 2,
    typ: 'user_session',
    email,
    auth_time: iat,
    amr: ['pwd'],
    iat,
    exp,
    aud: 'evenfire-user-session',
    iss: 'control-api',
  })
  minted.set(key, { token, iat, exp })
  return token
}
