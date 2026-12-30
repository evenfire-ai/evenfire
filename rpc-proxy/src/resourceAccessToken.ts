import jwt from 'jsonwebtoken'
import { config } from './config.js'

const RESOURCE_ACCESS_TOKEN_TYPE = 'resource_access'

export type AccessResource =
  | { kind: 'host'; ref: string }
  | { kind: 'recipe'; namespace: string; name: string }

/** The token for one resource that control-api issues: who, from which session, and what. */
export type ResourceAccessClaims = {
  sub: string
  sid: string
  sv: number
  jti: string
  iat: number
  exp: number
  res: AccessResource
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CLAIMS = ['typ', 'sub', 'sid', 'sv', 'jti', 'iat', 'exp', 'iss', 'aud', 'res']

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

function hasExactly(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && keys.every(key => own.includes(key))
}

function parseResource(value: unknown): AccessResource | null {
  if (!value || typeof value !== 'object') return null
  const { kind, ref, namespace, name } = value as Record<string, unknown>
  if (kind === 'host' && isText(ref) && hasExactly(value, ['kind', 'ref'])) return { kind, ref }
  if (
    kind === 'recipe' &&
    isText(namespace) &&
    isText(name) &&
    hasExactly(value, ['kind', 'namespace', 'name'])
  ) {
    return { kind, namespace, name }
  }
  return null
}

/** The session a token or a cookie comes from, or null when either value is not one. */
export function parseSession(sid: unknown, sv: unknown): { sid: string; sv: number } | null {
  return typeof sid === 'string' &&
    UUID_RE.test(sid) &&
    typeof sv === 'number' &&
    Number.isSafeInteger(sv) &&
    sv >= 1
    ? { sid, sv }
    : null
}

/**
 * Whether the token says that it is for one resource. It chooses the verifier
 * and nothing else: a token that says so is never read as an RPC access token.
 */
export function tokenDeclaresResource(token: string): boolean {
  const decoded = jwt.decode(token)
  return (
    decoded !== null && typeof decoded === 'object' && decoded.typ === RESOURCE_ACCESS_TOKEN_TYPE
  )
}

/** The claims of a resource access token, or null for anything else. */
export function verifyResourceAccessToken(token: string): ResourceAccessClaims | null {
  let payload: jwt.JwtPayload | string
  try {
    payload = jwt.verify(token, config.jwtPublicKey, {
      algorithms: ['RS256'],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    })
  } catch {
    // An invalid token is an answer, not a failure: the caller sends the 401.
    return null
  }
  if (typeof payload === 'string' || !hasExactly(payload, CLAIMS)) return null
  const { typ, sub, jti, iat, exp } = payload
  const session = parseSession(payload.sid, payload.sv)
  const res = parseResource(payload.res)
  if (
    typ !== RESOURCE_ACCESS_TOKEN_TYPE ||
    typeof sub !== 'string' ||
    !UUID_RE.test(sub) ||
    !isText(jti) ||
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    !session ||
    !res
  ) {
    return null
  }
  return { sub, ...session, jti, iat, exp, res }
}
