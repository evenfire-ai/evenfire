import type { Request } from 'express'
import { type DbTransactionClient, withTransaction } from '../db.js'
import type { ExternalAuthedRequest } from '../middleware/externalSessionAuth.js'
import { writeAsAdmin, writeWithProof } from '../services/identity/adminEffect.js'
import { busyAfterLockWait } from '../services/identity/principalLocks.js'
import type { AdminAuthClaims } from '../utils/auth/adminAuthTypes.js'
import { type RequestWithExternalGfsAuthority, assertMemberLinkHeld } from './externalAuthority.js'

/**
 * Runs the write of a file route in one transaction, for whoever is behind the
 * request. The order is the one of resolveCaller:
 *
 * - an administrator with a session stays one until the transaction ends;
 * - of a Desktop user who is linked to a member account, the administrator, the
 *   user and the link stay current that long;
 * - one who is linked to an old account needs that those still administer;
 * - a member acts on their own behalf, and `run` compares their permissions.
 *
 * A request with none of them has passed no guard, and writeAsAdmin refuses it.
 * What makes the write final is the COMMIT.
 */
export async function writeAsGfsCaller<T>(
  req: Request,
  run: (db: DbTransactionClient) => Promise<T>
): Promise<T> {
  const { adminAuth, gfsAuthority, externalAuth } = req as ExternalAuthedRequest &
    RequestWithExternalGfsAuthority & { adminAuth?: AdminAuthClaims }
  if (!adminAuth && gfsAuthority?.kind === 'linked-admin') {
    if (!gfsAuthority.regime) return writeWithProof('old_account', () => withTransaction(run))
    // A link is not a session of an administrator, so the check is this one.
    return writeWithProof('member', async () => {
      try {
        return await withTransaction(async db => {
          await assertMemberLinkHeld(db, gfsAuthority)
          return run(db)
        })
      } catch (error) {
        throw busyAfterLockWait(error)
      }
    })
  }
  if (!adminAuth && externalAuth) return writeWithProof('member', () => withTransaction(run))
  return writeAsAdmin(req, db => (db ? run(db) : withTransaction(run)))
}
