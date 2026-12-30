import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { config } from '../../config.js'
import { isCanonicalUuid } from '../../services/access/brokerHostBinding.js'
import {
  type AccessResource,
  type SessionPrincipal,
  accessResourceSchema,
} from '../../services/access/resourceAccess.js'

/**
 * The token for one resource: who, from which session, and what. It carries no
 * permission: each use checks the session and the access again.
 *
 * It shares key, issuer and audience with the RPC access token, so only the
 * claims tell them apart. Hence `typ`, and an exact set of claims.
 */
const RESOURCE_ACCESS_TOKEN_TYPE = 'resource_access'

const uuid = z.string().refine(isCanonicalUuid)
const claimsSchema = z.strictObject({
  typ: z.literal(RESOURCE_ACCESS_TOKEN_TYPE),
  sub: uuid,
  sid: uuid,
  sv: z.int().min(1),
  /** For tracing only: nothing is decided on it. */
  jti: z.string().min(1),
  iat: z.int(),
  exp: z.int(),
  iss: z.string(),
  aud: z.string(),
  res: accessResourceSchema,
})
export type ResourceAccessClaims = Omit<z.infer<typeof claimsSchema>, 'iss' | 'aud'>

export function issueResourceAccessToken(
  { sub, sid, sv }: SessionPrincipal,
  resource: AccessResource
): { token: string; resource: AccessResource; expiresInSeconds: number } {
  const expiresInSeconds = config.resourceTokenTtlSeconds
  const token = jwt.sign(
    { typ: RESOURCE_ACCESS_TOKEN_TYPE, sub, sid, sv, jti: randomUUID(), res: resource },
    config.rpcJwtPrivateKey,
    {
      algorithm: 'RS256',
      expiresIn: expiresInSeconds,
      issuer: config.rpcJwtIssuer,
      audience: config.rpcJwtAudience,
    }
  )
  return { token, resource, expiresInSeconds }
}

/** The claims of a resource access token, or null for anything else. */
export function verifyResourceAccessToken(token: string): ResourceAccessClaims | null {
  let payload: unknown
  try {
    payload = jwt.verify(token, config.rpcJwtPublicKey, {
      algorithms: ['RS256'],
      issuer: config.rpcJwtIssuer,
      audience: config.rpcJwtAudience,
    })
  } catch {
    // An invalid token is an answer, not a failure: the caller sends the 401.
    return null
  }
  const parsed = claimsSchema.safeParse(payload)
  if (!parsed.success) return null
  const { iss: _iss, aud: _aud, ...claims } = parsed.data
  return claims
}
