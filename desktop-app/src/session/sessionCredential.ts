import { decodeJwtPayload, normUid, positiveGeneration } from '../gfs/watchProtocol.js'
import type { SessionMe } from '../types.js'

/** A V2 session token and what main reads from it. The signature is not verified here. */
export type SessionCredential = Readonly<{
  token: string
  userId: string
  sid: string
  sv: number
  /** Names this token among the ones the session has had. */
  jti: string
  /** By the server's clock. */
  expiresAtMs: number
}>

/**
 * Only keeps something absurd out of a header. A V2 token takes about 1 KB, and it is for the server
 * to refuse one that it finds too long: today, more than 4096 characters.
 */
const MAX_TOKEN_LENGTH = 8 * 1024
/**
 * Three base64url parts and nothing else. Anything looser, such as a line break in the signature,
 * would only fail later, when `fetch` rejects the header with the token in its error message.
 */
const COMPACT_JWS = /^[\w-]+\.[\w-]+\.[\w-]+$/

/** Null for anything but a V2 user session token. */
export function readSessionCredential(token: unknown): SessionCredential | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null
  if (!COMPACT_JWS.test(token)) return null
  const claims = decodeJwtPayload(token)
  if (claims === null || claims.ver !== 2 || claims.typ !== 'user_session') return null
  const userId = normUid(claims.sub)
  const sid = normUid(claims.sid)
  const jti = normUid(claims.jti)
  const sv = positiveGeneration(claims.sv)
  const { exp } = claims
  if (userId === null || sid === null || jti === null || sv === null) return null
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp * 1000)) return null
  return { token, userId, sid, sv, jti, expiresAtMs: exp * 1000 }
}

const isTextOrNothing = (value: unknown): boolean =>
  value === null || value === undefined || typeof value === 'string'

/** Whether `profile` has the shape of an answer of `/me` and is of the user the token names. */
export function isProfileOf(credential: SessionCredential, profile: unknown): profile is SessionMe {
  if (typeof profile !== 'object' || profile === null) return false
  const { id, email, name, picture, teamId, teamName, role } = profile as Record<string, unknown>
  return (
    normUid(id) === credential.userId &&
    typeof email === 'string' &&
    [name, picture, teamId, teamName, role].every(isTextOrNothing)
  )
}
