import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv'
import { withoutUnsetNulls } from '../../workflow/schemaArguments'
import type { ValidationResult } from '../types'

// No defaults and no coercion: validation must never rewrite the call.
const ajv = new Ajv({ allErrors: true, strict: false })

interface ObjectSchema {
  properties?: Record<string, { type?: unknown }>
  required?: string[]
}

/**
 * Only the required fields and their types. Models routinely send nulls,
 * out-of-range numbers and loosely typed optionals ("10", "true") that these
 * tools already clamp or default; refusing them would break calls that work.
 * What must become a recoverable error is a missing or mistyped required
 * field, such as the content a cut-off response never finished.
 */
function requiredProjection(schema: ObjectSchema): Record<string, unknown> {
  const required = schema.required ?? []
  const properties: Record<string, unknown> = {}
  for (const key of required) {
    const type = schema.properties?.[key]?.type
    properties[key] = type === undefined ? {} : { type }
  }
  return { type: 'object', required, properties }
}

function errorText(error: ErrorObject): string {
  const field = error.instancePath.slice(1).replace(/\//g, '.')
  return `${field || 'arguments'} ${error.message ?? 'is invalid'}`
}

// Tools are built per task; keyed by projection so each distinct schema is
// compiled once and Ajv's own schema cache does not grow with every task.
const compiled = new Map<string, ValidateFunction>()

function validatorFor(schema: ObjectSchema): ValidateFunction {
  const projection = requiredProjection(schema)
  const key = JSON.stringify(projection)
  let validate = compiled.get(key)
  if (!validate) {
    validate = ajv.compile(projection)
    compiled.set(key, validate)
  }
  return validate
}

/**
 * A `validateParams` for a native tool whose schema is static. Nulls sent for
 * unset optional fields are dropped first: none of the projected fields is
 * optional today, but the day one is typed, a null the tool treats as absent
 * must not become a type error.
 */
export function requiredArgumentsValidator(
  schema: ObjectSchema
): (params: Record<string, unknown>) => ValidationResult {
  const validate = validatorFor(schema)
  return params => {
    const copy = withoutUnsetNulls(schema, params)
    if (validate(copy)) return { is_valid: true, errors: [] }
    return { is_valid: false, errors: (validate.errors ?? []).map(errorText) }
  }
}
