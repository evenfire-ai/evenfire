import { Router } from 'express'
import { pool } from '../../db.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { requireActionCheckpointCaller } from '../../middleware/actionCheckpointCaller.js'
import { checkAdminProof } from '../../services/identity/adminProof.js'
import { adminProofOfDelegation } from '../../utils/auth/delegationToken.js'

/**
 * workflow-recipes asks here right before it reads or deletes a file for an
 * administrator, because its work may take longer than the administrator is one. It
 * sends the token that it got from control-api, so that it can only ask about a
 * person who has started something there. The answer says nothing else, not even why.
 *
 * When it cannot be decided there is an error and no answer. workflow-recipes then
 * does nothing.
 */
export function createInternalAdminProofRouter(): Router {
  const router = Router()
  router.post(
    '/internal/admin-proof/check',
    requireActionCheckpointCaller,
    asyncHandler(async (req, res) => {
      if (req.actionCheckpointCaller?.service !== 'workflow-recipes') {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
      const { delegationToken } = (req.body ?? {}) as { delegationToken?: unknown }
      const proof = adminProofOfDelegation(delegationToken)
      const current = proof !== null && (await checkAdminProof(pool, proof))
      res.status(200).json({ current })
    })
  )
  return router
}
