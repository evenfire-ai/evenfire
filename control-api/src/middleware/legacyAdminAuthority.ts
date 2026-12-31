import type { NextFunction, Request, Response } from 'express'
import {
  type AuthorityState,
  LegacyAdminAuthorityError,
} from '../services/identity/authorityMode.js'
import { currentAuthority } from '../services/identity/currentAuthority.js'

/** Why the old administrator accounts are closed, or null while they are in use. */
export function legacyAdminRefusal(authority: AuthorityState): LegacyAdminAuthorityError | null {
  if (authority.mode === 'legacy') return null
  return new LegacyAdminAuthorityError(
    authority.mode === 'unverifiable' ? 'authority_unverifiable' : 'legacy_accounts_closed'
  )
}

/** For routes that sign in, set up or change an old administrator without a session. */
export async function requireLegacyAdminAuthority(
  _req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const refusal = legacyAdminRefusal(await currentAuthority())
    if (refusal) next(refusal)
    else next()
  } catch (error) {
    next(error)
  }
}
