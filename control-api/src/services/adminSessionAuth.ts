import { pool } from '../db.js'
import { verifyAdminToken } from '../utils/auth/adminAuthToken.js'
import type { AdminAuthClaims } from '../utils/auth/adminAuthTypes.js'
import { findAdminById, isAdminTokenRevoked } from './adminAuthService.js'
import { checkAdminProof } from './identity/adminProof.js'
import { LegacyAdminAuthorityError } from './identity/authorityMode.js'
import { currentAuthority } from './identity/currentAuthority.js'

const MAX_ADMIN_SESSION_TOKEN_LENGTH = 4096

/**
 * Canonical live administrator session decision shared by Control UI middleware
 * and admin workflow route helpers. Account lock (`lockedUntil`) is intentionally
 * out of scope here — it blocks login, not already-issued sessions.
 *
 * Each of the two kinds of token counts only while its accounts administer the
 * deployment, so an id that both have opens nothing. While the authority of the
 * deployment cannot be verified this throws: the session may be valid, and
 * nobody has to sign in again once it can.
 */
export async function authenticateAdminSession(
  token: string | null | undefined
): Promise<AdminAuthClaims | null> {
  if (!token || token.length > MAX_ADMIN_SESSION_TOKEN_LENGTH) {
    return null
  }

  const claims = verifyAdminToken(token)
  if (!claims) {
    return null
  }

  if (claims.proof) {
    return (await checkAdminProof(pool, claims.proof)) ? claims : null
  }

  const authority = await currentAuthority()
  if (authority.mode === 'unverifiable') {
    throw new LegacyAdminAuthorityError('authority_unverifiable')
  }
  if (authority.mode !== 'legacy') {
    return null
  }

  if (await isAdminTokenRevoked(claims.jti)) {
    return null
  }

  const admin = await findAdminById(claims.sub)
  if (
    !admin ||
    admin.status !== 'active' ||
    Number(claims.sessionVersion ?? 0) !== admin.sessionVersion
  ) {
    return null
  }

  return claims
}
