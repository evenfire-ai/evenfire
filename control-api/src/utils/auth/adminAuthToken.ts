import jwt from 'jsonwebtoken'
import { createPublicKey, randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import type { CanonicalAdminProof } from '../../services/identity/adminProof.js'
import { AdminAuthClaims } from './adminAuthTypes.js'

const adminJwtPublicKey = createPublicKey(config.adminJwtPrivateKey).export({
  type: 'spki',
  format: 'pem',
})

const CANONICAL_REGIME = 'canonical_admin'

function signSession(claims: object): string {
  return jwt.sign(claims, config.adminJwtPrivateKey, {
    algorithm: 'RS256',
    issuer: config.adminJwtIssuer,
    audience: config.adminJwtAudience,
    expiresIn: config.adminJwtTtlSeconds,
  })
}

export function signAdminToken(
  subject: string,
  role: AdminAuthClaims['role'] = 'admin',
  sessionVersion = 0
): string {
  return signSession({
    sub: subject,
    typ: 'user',
    role,
    jti: randomUUID(),
    sessionVersion,
  })
}

/**
 * The session of an administrator who is a member account. `generation` is the
 * `admin_authority_generation` that the user has at the sign-in, as decimal
 * text: a number loses digits above 2^53.
 *
 * Only issueAdministratorSession issues this token, in the transaction that has
 * locked the user and read the generation.
 */
export function signCanonicalAdminToken(userId: string, generation: string): string {
  return signSession({
    sub: userId,
    typ: 'user',
    role: 'admin',
    jti: randomUUID(),
    regime: CANONICAL_REGIME,
    adminGeneration: generation,
  })
}

/**
 * Both kinds of token have the same key, issuer and audience, so only `regime`
 * tells them apart. A token whose regime is unknown or incomplete is neither.
 */
function canonicalProof(
  payload: jwt.JwtPayload,
  session: { sub: string; jti: string; exp: number }
): CanonicalAdminProof | null {
  const { regime, adminGeneration, iat } = payload
  if (
    regime !== CANONICAL_REGIME ||
    typeof adminGeneration !== 'string' ||
    !/^[1-9]\d*$/.test(adminGeneration)
  ) {
    return null
  }
  return {
    kind: 'canonical_admin',
    userId: session.sub,
    generation: adminGeneration,
    jti: session.jti,
    exp: session.exp,
    iat: typeof iat === 'number' ? iat : null,
  }
}

/** Says what a token claims. Whether the session is still good, only the database knows. */
export function verifyAdminToken(token: string): AdminAuthClaims | null {
  try {
    const payload = jwt.verify(token, adminJwtPublicKey, {
      algorithms: ['RS256'],
      issuer: config.adminJwtIssuer,
      audience: config.adminJwtAudience,
    }) as jwt.JwtPayload

    if (
      typeof payload?.sub !== 'string' ||
      payload?.typ !== 'user' ||
      payload?.role !== 'admin' ||
      typeof payload?.jti !== 'string' ||
      typeof payload?.exp !== 'number' ||
      (typeof payload?.sessionVersion !== 'number' && payload?.sessionVersion !== undefined)
    ) {
      return null
    }

    const { sub, jti, exp } = payload
    if (payload.regime !== undefined) {
      const proof = canonicalProof(payload, { sub, jti, exp })
      return proof && { sub, typ: 'user', role: 'admin', jti, exp, proof }
    }
    return {
      sub,
      typ: 'user',
      role: 'admin',
      jti,
      exp,
      sessionVersion: Number(payload.sessionVersion || 0),
    }
  } catch {
    return null
  }
}
