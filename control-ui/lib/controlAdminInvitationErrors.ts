import { REQUEST_TIMED_OUT_CODE } from '@constants/requestErrors'
import type { InvitationFieldName, InvitationRefusal } from './controlAdminInvitationErrors.types'

const GENERAL_TEXT = 'We could not complete this request. Try again later.'

const FIELD_NAMES: readonly InvitationFieldName[] = [
  'username',
  'password',
  'confirmPassword',
  'memberPassword',
  'confirmMemberPassword',
]

/**
 * The refusals of one field. The status is part of the match: control-api also
 * answers a 409 `invalid_password`, which is about the Desktop App password and
 * comes after the admin was created.
 */
const FIELD_REFUSALS = new Map<string, { status: number; field: InvitationFieldName }>([
  ['invalid_username', { status: 400, field: 'username' }],
  ['duplicate_username', { status: 409, field: 'username' }],
  ['invalid_password', { status: 400, field: 'password' }],
  ['invalid_member_password', { status: 400, field: 'memberPassword' }],
])

/** The texts the invitation page can show for the `error` code of its URL. */
const TEXTS = new Map<string, string>([
  ['username_required', 'Username is required.'],
  ['password_required', 'Password is required.'],
  ['password_confirmation_required', 'Confirm your password.'],
  ['password_mismatch', 'Password and confirmation must match.'],
  ['member_password_mismatch', 'Desktop App password and confirmation must match.'],
  ['fields_required', 'All fields are required.'],
  ['token_missing', 'Invitation token is missing.'],
  ['form_expired', 'Invitation form expired. Reopen the invitation link.'],
  [
    'invalid_username',
    'Username must be 3-64 characters and use letters, numbers, dots, dashes or underscores.',
  ],
  ['duplicate_username', 'That username is already taken.'],
  ['duplicate_email', 'That email is already registered.'],
  ['invalid_password', 'Password must be between 8 and 256 characters.'],
  ['invalid_member_password', 'Desktop App password must be between 8 and 256 characters.'],
  ['invalid_invitation', 'This admin invitation is invalid or expired.'],
  ['not_found', 'This link is invalid or expired.'],
  ['rate_limited', 'Too many attempts. Try again later.'],
  // Only the answer of control-api says that nothing was changed. After a
  // timeout nobody knows.
  [
    'removal_busy',
    'Nothing was changed. Someone else is changing the administrator you replace, or one of their connectors is being renewed. Try again in a moment.',
  ],
  [
    REQUEST_TIMED_OUT_CODE,
    'Request timed out. Check that Control API and member-registration-service are running.',
  ],
])

/** The code and the field of a failed invitation request, with or without JavaScript. */
export function invitationRefusal(error: unknown): InvitationRefusal {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown }
  if (status === 429) return { code: 'rate_limited', field: null }
  if (typeof code !== 'string') return { code: 'request_failed', field: null }
  const refusal = FIELD_REFUSALS.get(code)
  if (refusal) {
    return refusal.status === status
      ? { code, field: refusal.field }
      : { code: 'request_failed', field: null }
  }
  return { code: TEXTS.has(code) ? code : 'request_failed', field: null }
}

/** The text of a code. Anything else, such as a sentence put in the URL, gets the general text. */
export function invitationErrorText(code: string): string {
  return TEXTS.get(code) ?? GENERAL_TEXT
}

export function invitationFieldName(value: string): InvitationFieldName | null {
  return FIELD_NAMES.find(name => name === value) ?? null
}
