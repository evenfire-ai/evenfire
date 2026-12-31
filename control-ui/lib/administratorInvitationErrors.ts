import { REQUEST_TIMED_OUT_CODE } from '@constants/requestErrors'
import type {
  AdministratorInvitationField,
  AdministratorInvitationRefusal,
} from './administratorInvitation.types'
import { saysIdentityCapabilitiesChanged } from './identityCapabilities'

/** The form was made for other accounts than there are now. Also for the form of the old ones. */
export const FORM_CHANGED = 'form_changed'

const UNKNOWN_OUTCOME =
  'There was no answer in time, so the account may have been created. Open the invitation link again to see whether it was.'

const GENERAL_TEXT = 'We could not complete this request. Try again later.'

/** What the page says with unified accounts, for the `error` code of its address too. */
const TEXTS = new Map<string, string>([
  ['name_required', 'Name is required.'],
  ['invalid_name', 'Name must be 1 to 120 characters without line breaks.'],
  ['password_required', 'Password is required.'],
  ['invalid_password', 'Password must be between 8 and 256 characters.'],
  ['password_confirmation_required', 'Confirm your password.'],
  ['password_mismatch', 'Password and confirmation must match.'],
  ['token_missing', 'Invitation token is missing.'],
  ['form_expired', 'Invitation form expired. Reopen the invitation link.'],
  [
    FORM_CHANGED,
    'How administrators sign in has changed since this page was opened. Fill in the form again.',
  ],
  [
    'invalid_invitation',
    'This admin invitation is invalid or expired. Ask an administrator for a new one.',
  ],
  [
    'already_accepted',
    'This invitation was accepted already. Sign in with your email address and password.',
  ],
  [
    'account_exists',
    'This invitation cannot be used, because there is an Evenfire account with this address by now. Ask an administrator to make that account an administrator.',
  ],
  [
    'account_rules_not_in_force',
    'Nothing was created. The database is not ready for new administrators. Tell the administrator who invited you, then try again.',
  ],
  [
    'identity_busy',
    'Nothing was created. Someone else is changing the same accounts. Try again in a moment.',
  ],
  [
    'member_registration_unavailable',
    'The invitation cannot be checked right now. Nothing was created. Try again later.',
  ],
  [
    'member_registration_misconfigured',
    'Invitations cannot be checked in this installation. Nothing was created. Tell the administrator who invited you.',
  ],
  [
    'authority_unverifiable',
    'Evenfire cannot verify who administers it right now, so invitations cannot be accepted. Try again later.',
  ],
  ['authority_unavailable', 'Evenfire cannot check passwords right now. Try again in a moment.'],
  // The limit of this page, or the password of somebody else is being checked. The second can
  // meet the first attempt too.
  ['rate_limited', 'Evenfire is busy right now. Nothing was created. Try again in a moment.'],
  [REQUEST_TIMED_OUT_CODE, UNKNOWN_OUTCOME],
])

/** control-api has only a sentence for these (nameOrPasswordError in firstSetup.ts). */
const SENTENCES = new Map<string, AdministratorInvitationRefusal>([
  [
    'name must be 1 to 120 characters without control characters',
    { code: 'invalid_name', field: 'name' },
  ],
  [
    'password must be between 8 and 256 characters',
    { code: 'invalid_password', field: 'password' },
  ],
])

/** Nothing in the form can help here, so it is not shown any more. */
const FINAL_CODES: ReadonlySet<string> = new Set([
  'invalid_invitation',
  'already_accepted',
  'account_exists',
])

const FIELDS: readonly AdministratorInvitationField[] = ['name', 'password', 'confirmPassword']

/** What is missing or wrong in the form, before it is sent. The first setup has these fields too. */
export function newAdministratorFormRefusal(form: {
  name: string
  password: string
  confirmPassword: string
}): AdministratorInvitationRefusal | null {
  if (!form.name.trim()) return { code: 'name_required', field: 'name' }
  if (!form.password) return { code: 'password_required', field: 'password' }
  if (!form.confirmPassword) {
    return { code: 'password_confirmation_required', field: 'confirmPassword' }
  }
  if (form.password.length < 8 || form.password.length > 256) {
    return { code: 'invalid_password', field: 'password' }
  }
  return form.password === form.confirmPassword
    ? null
    : { code: 'password_mismatch', field: 'confirmPassword' }
}

/** The code and the field of a refused request, with or without JavaScript. */
export function administratorInvitationRefusal(error: unknown): AdministratorInvitationRefusal {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown }
  // Without a status there was no answer.
  if (status === undefined) return { code: REQUEST_TIMED_OUT_CODE, field: null }
  if (status === 429) return { code: 'rate_limited', field: null }
  if (typeof code !== 'string') return { code: 'request_failed', field: null }
  const known = SENTENCES.get(code)
  if (known) return known
  if (TEXTS.has(code)) return { code, field: null }
  return {
    code: saysIdentityCapabilitiesChanged(error) ? FORM_CHANGED : 'request_failed',
    field: null,
  }
}

/** The text of a code. Anything else, such as a sentence put in the address, gets the general text. */
export function administratorInvitationText(code: string): string {
  return TEXTS.get(code) ?? GENERAL_TEXT
}

export function administratorInvitationField(value: string): AdministratorInvitationField | null {
  return FIELDS.find(name => name === value) ?? null
}

export const isFinalInvitationCode = (code: string) => FINAL_CODES.has(code)
