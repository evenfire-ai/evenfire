import { type GfsScope, signGfsToken } from '../auth/gfsToken.js'
import { withTransaction } from '../db.js'
import type { UiAuthedRequest } from '../middleware/controlUIAuth.js'
import { beforeAdminEffect } from '../services/identity/adminEffect.js'

type SignAdminGfsToken = (input: {
  drive: string
  scopes: readonly GfsScope[]
}) => Promise<{ token: string; expiresInSeconds: number }>

/**
 * How the administrator of this request gets a file token, or null when the
 * session names none.
 *
 * Signing is the check before the effect: whoever holds the token can use it. For
 * a member account the proof is compared in a transaction, and the token leaves it
 * only after the commit, so that an uncertain commit gives none. gfsc compares the
 * same generation again on every request.
 */
export function adminGfsTokenSigner(req: UiAuthedRequest): SignAdminGfsToken | null {
  const admin = req.adminAuth
  if (!admin?.sub) return null
  const { proof, sessionVersion } = admin
  if (proof) {
    return input =>
      withTransaction(async db => {
        await beforeAdminEffect(req, db)
        return signGfsToken({
          subject: proof.userId,
          ...input,
          adminGeneration: proof.generation,
          principalType: 'control-admin',
        })
      })
  }
  if (
    typeof sessionVersion !== 'number' ||
    !Number.isSafeInteger(sessionVersion) ||
    sessionVersion < 1
  ) {
    return null
  }
  return async input => {
    await beforeAdminEffect(req)
    return signGfsToken({
      subject: admin.sub,
      ...input,
      authGeneration: sessionVersion,
      principalType: 'control-admin',
    })
  }
}
