import type { Request, Response } from 'express'

const ACTION_DELEGATION_HEADER = 'x-evenfire-action-delegation'

/**
 * Answers 400 to a request that carries an action delegation, whatever its
 * value and its session, and tells whether it did. The user's grants decide
 * these routes: control-api refuses a delegation too, but some of its routes
 * check the access first, and here the answer does not depend on it.
 */
export function refuseActionDelegation(req: Request, res: Response): boolean {
  if (req.headers[ACTION_DELEGATION_HEADER] === undefined) return false
  res.status(400).json({ error: 'invalid_action_delegation' })
  return true
}
