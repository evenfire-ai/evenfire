import type { ValidationResult } from '../types'

const ARGUMENTS_NOT_AN_OBJECT = 'the tool arguments must be a JSON object'

/**
 * Every tool's parameters are a JSON object. A provider can still deliver
 * null, an array or a scalar (an OpenAI-family adapter parses the string
 * "null" to null), and validators read fields of what they get. Returns the
 * validation failure for anything else, or undefined for an object.
 */
export function nonObjectArgumentsRefusal(args: unknown): ValidationResult | undefined {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) return undefined
  return { is_valid: false, errors: [ARGUMENTS_NOT_AN_OBJECT] }
}
