/**
 * Strict field validation for Host writes (spec 2026-11-24-control-ui-approval-settings
 * §6.9). An apiserver whose Host CRD does not declare a field prunes it from a
 * write and still answers success, so a Host write that changes `spec.approval`
 * is sent with `fieldValidation: 'Strict'`: the apiserver refuses such a write
 * with a 400 instead, and control-api answers 422.
 *
 * The refusal's format is the one captured from an apiserver holding the
 * v0.12.1 Host CRD (test/fixtures/wire/host-strict-field-validation.v0.12.1.wire.json).
 * `@kubernetes/client-node` declares no 400 for these calls, so it throws an
 * `ApiException` whose `body` is the raw JSON text of a v1 Status. The Status
 * has no `details`; its `message` says `strict decoding error` and names each
 * field as `unknown field "<path>"`, the entries separated by `, `, each path
 * without a leading dot and at the topmost undeclared key, sorted byte-wise.
 * A 400 whose message does not say `strict decoding error` is no such refusal.
 */
import { extractK8sStatus } from './resourceServiceHelpers.js'

export const STRICT_FIELD_VALIDATION = 'Strict' as const
export const APPROVAL_FIELD_UNSUPPORTED = 'approval_field_unsupported' as const

/**
 * A Host write sent with strict field validation that the apiserver refused;
 * `paths` are the fields it named and `cause` is the apiserver's own error, so
 * a log or a debugger reaches its status, reason and body.
 */
export class HostSchemaFieldsRejectedError extends Error {
  readonly paths: string[]
  constructor(paths: string[], cause: unknown) {
    super(
      paths.length > 0
        ? `the cluster's Host schema does not declare ${paths.join(', ')}`
        : "the cluster's Host schema refused the write and named no field",
      { cause }
    )
    this.name = 'HostSchemaFieldsRejectedError'
    this.paths = paths
  }
}

const STRICT_DECODING_ERROR = 'strict decoding error'
const UNKNOWN_FIELD = /unknown field "([^"]+)"/g

/** The `message` and `reason` of the v1 Status an apiserver refusal carries, from a string or an object body. */
function refusalStatus(err: unknown): { message?: unknown; reason?: unknown } {
  // A caller can hand over whatever it caught, null and undefined included.
  if (err === null || err === undefined) return {}
  const body = (err as { body?: unknown }).body
  if (body && typeof body === 'object') return body as { message?: unknown; reason?: unknown }
  if (typeof body === 'string') {
    try {
      const parsed: unknown = JSON.parse(body)
      if (parsed && typeof parsed === 'object') {
        return parsed as { message?: unknown; reason?: unknown }
      }
    } catch {
      // Not a v1 Status, so it carries no message to read. Dropping the parse
      // error is correct: such a 400 is no strict rejection, and the caller
      // rethrows the apiserver's own error unchanged.
    }
  }
  return {}
}

/**
 * The paths a strict field validation refusal names, as Task 1's capture
 * shows them. A refusal is a 400 whose Status message says `strict decoding
 * error`; [] for one that names no readable field. undefined for any other
 * error, a 400 without that phrase included, which the caller rethrows
 * unchanged.
 */
export function strictRejectionPaths(err: unknown): string[] | undefined {
  if (extractK8sStatus(err) !== 400) return undefined
  const { message } = refusalStatus(err)
  if (typeof message !== 'string' || !message.includes(STRICT_DECODING_ERROR)) return undefined
  return [...message.matchAll(UNKNOWN_FIELD)].map(match => match[1])
}

/** The Status `reason` of an apiserver refusal (`BadRequest` for a strict one), if it carries one. */
export function strictRejectionReason(err: unknown): string | undefined {
  const { reason } = refusalStatus(err)
  return typeof reason === 'string' ? reason : undefined
}

export type HostSchemaFieldsRejectedBody =
  | {
      error: typeof APPROVAL_FIELD_UNSUPPORTED
      fields: string[]
      errors: Array<{ field: string; message: string }>
    }
  | { errors: Array<{ field: string; message: string }> }

function isApprovalPath(path: string): boolean {
  return path === 'spec.approval' || path.startsWith('spec.approval.')
}

/**
 * control-api's 422 for a refused strict write: `approval_field_unsupported`
 * with the paths under `spec.approval` when there is one, the ordinary
 * `{ errors }` otherwise, and one entry naming `spec` when the refusal names
 * no readable field.
 */
export function hostSchemaFieldsRejectedBody(
  paths: readonly string[]
): HostSchemaFieldsRejectedBody {
  const named = paths.length > 0 ? paths : ['spec']
  const errors = named.map(field => ({
    field,
    message: `${field} is not in this cluster's Host schema`,
  }))
  const fields = paths.filter(isApprovalPath)
  return fields.length > 0 ? { error: APPROVAL_FIELD_UNSUPPORTED, fields, errors } : { errors }
}
