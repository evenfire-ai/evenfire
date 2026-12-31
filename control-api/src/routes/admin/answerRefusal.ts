import type { Response } from 'express'
import { DesktopUserRetirementError } from '../../services/directory/index.js'
import { DesignationError } from '../../services/identity/designationRules.js'

/** Answers why a change of a person or of their rights was refused. Throws any other error. */
export function answerRefusal(res: Response, error: unknown): void {
  if (error instanceof DesignationError) {
    res.status(error.status).json({ error: error.code })
    return
  }
  if (!(error instanceof DesktopUserRetirementError)) throw error
  if (error.code === 'not_found') {
    res.status(404).json({ error: 'not_found' })
  } else if (error.code === 'invalid_input') {
    res.status(400).json({ error: 'invalid_retirement_input' })
  } else {
    res.status(409).json({ error: error.code })
  }
}
