import type { DbTransactionClient } from '../../db.js'
import type { VerifiedOidcIdentityProof } from '../../oidc/protocol.js'
import { recordUserCreatedByAdminAttempt } from '../../oidc/protocolAttemptStore.js'
import {
  type AdminSignInClosedReason,
  issueAdministratorSession,
} from '../identity/memberAdministrator.js'
import type {
  OidcCreatedRecords,
  OidcRefusal,
  OidcResolvedAccount,
} from './oidcAccountResolution.js'

/** What the sign-in did to the account. It stays, also when no session follows. */
type AccountOutcome = Readonly<{
  userId: string
  created: OidcCreatedRecords
  invitationsApplied: number
}>

export type OidcAdminSignInResult =
  | (Readonly<{ status: 'signed_in'; token: string }> & AccountOutcome)
  | (Readonly<{ status: 'not_an_administrator' }> & AccountOutcome)
  | Readonly<{ status: 'closed'; reason: AdminSignInClosedReason }>
  | OidcRefusal

/**
 * Ends a sign-in to Control UI in the transaction that resolved the account, and
 * under the lock on its row (see issueAdministratorSession).
 *
 * The attempt that created the account never gets a session, even when somebody
 * has designated the person meanwhile. They sign in once more.
 */
export async function endOidcAdminSignIn(
  db: DbTransactionClient,
  proof: VerifiedOidcIdentityProof,
  account: OidcResolvedAccount,
  invitationsApplied: number
): Promise<OidcAdminSignInResult> {
  const { userId } = account
  await recordUserCreatedByAdminAttempt(db, proof.attemptId, account.created.account)
  const outcome = {
    userId,
    created: Object.freeze({ ...account.created }),
    invitationsApplied,
  }
  const token = account.created.account ? null : await issueAdministratorSession(db, userId)
  return Object.freeze(
    token
      ? { status: 'signed_in', token, ...outcome }
      : { status: 'not_an_administrator', ...outcome }
  )
}
