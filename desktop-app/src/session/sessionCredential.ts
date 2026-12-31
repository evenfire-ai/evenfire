import { decodeJwtPayload, normUid, positiveGeneration } from '../gfs/watchProtocol.js'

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

/** A V2 token takes about 1 KB, and servers refuse headers from some 8 KB on. */
const MAX_TOKEN_LENGTH = 8 * 1024
/**
 * Three base64url parts and nothing else. Anything looser, such as a line break in the signature,
 * would only fail later, when `fetch` rejects the header with the token in its error message.
 */
const COMPACT_JWS = /^[\w-]+\.[\w-]+\.[\w-]+$/

/** Null for anything but a V2 user session token, a V1 one included. */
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
