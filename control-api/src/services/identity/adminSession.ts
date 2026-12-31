import type { Request } from 'express'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import type { AdminAuthClaims } from '../../utils/auth/adminAuthTypes.js'
import { LegacyAdminAuthorityError, cachedIdentityFloor } from './authorityMode.js'

// What the checks before an effect ask about somebody who has no proof. A module
// of its own, so that test/setupLegacyAuthority.ts can answer for the suites that
// mount a router without its guard, or replace the configuration.

/** The session that the guard of a request has accepted. */
export function adminSessionOf(req: Request): AdminAuthClaims | undefined {
  return (req as UiAuthedRequest).adminAuth
}

/**
 * Refuses an old account once administrators are member accounts, and while it
 * cannot be verified who they are. The floor is a mounted file: a deployment with
 * old accounts gets no query for this.
 */
export async function assertOldAccountsOpen(): Promise<void> {
  const floor = await cachedIdentityFloor()
  if (floor === 'unreadable') throw new LegacyAdminAuthorityError('authority_unverifiable')
  if (floor.authority !== null) throw new LegacyAdminAuthorityError('legacy_accounts_closed')
}
