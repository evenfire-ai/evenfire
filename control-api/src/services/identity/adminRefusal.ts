import { AdminProofStaleError } from './adminProof.js'
import { LegacyAdminAuthorityError } from './authorityMode.js'
import { IdentityBusyError } from './principalLocks.js'

/**
 * True when the check of an administrator threw this, so that the write which it
 * guards has not happened. A route that answers for the errors of its write passes
 * these on: the error handler knows their answers.
 */
export function isAdminRefusal(error: unknown): boolean {
  return (
    error instanceof AdminProofStaleError ||
    error instanceof LegacyAdminAuthorityError ||
    error instanceof IdentityBusyError
  )
}
