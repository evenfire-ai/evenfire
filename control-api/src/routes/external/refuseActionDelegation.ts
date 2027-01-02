import type { Request, Response } from 'express'
import { WORKFLOW_ACTION_DELEGATION_HEADER } from '../../services/workflows/workflowAuthorityBindingService.js'

/**
 * Answers 400 to a request that carries an action delegation, whatever its
 * value, and tells whether it did. The user's grants decide these routes: to
 * honor a delegation would let the client choose between two authorization
 * rules, and to ignore it would hide a client that counts on it.
 */
export function refuseActionDelegation(req: Request, res: Response): boolean {
  if (req.headers[WORKFLOW_ACTION_DELEGATION_HEADER] === undefined) return false
  res.status(400).json({ error: 'invalid_action_delegation' })
  return true
}
