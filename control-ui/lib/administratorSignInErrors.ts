import { REQUEST_TIMED_OUT_CODE } from '@constants/requestErrors'
import type { ApiRequestError } from './api.types'

/** Said when the page was loaded for other accounts than there are now. */
export const SIGN_IN_CHANGED =
  'How administrators sign in has changed. Check the form and try again.'

export const SETUP_DONE = 'Evenfire is set up. Sign in as its administrator.'

/**
 * "If it was not you": the first answer can have been lost, and then the second request of
 * the same person ends here too.
 */
export const SETUP_DONE_BEFORE =
  'Evenfire was set up already, and this request created nothing. If it was not you, find out who did it before you go on.'

/** For `authority_unverifiable`. control-api writes nothing when it answers that. */
export const ADMINISTRATORS_UNVERIFIABLE =
  'Nothing was changed. Evenfire cannot verify right now who is an administrator. Try again in a moment.'

export const ENTER_VALID_ADDRESS = 'Enter a valid email address.'

/**
 * For `identity_busy`, only where control-api changes nothing but the database, in one
 * transaction. Everything else gets the text of formatApiError.
 */
export const ACCOUNTS_BUSY =
  'Nothing was changed. Someone else is changing the same accounts. Try again in a moment.'

const NO_ANSWER = 'There was no answer from Evenfire. Check your connection and try again.'

/** For `authority_unverifiable` where the person is not signed in yet. */
const NOT_VERIFIED = 'Evenfire could not verify who administers it. Try again.'

export type FirstSetupField = 'email' | 'name' | 'password'

export type FirstSetupRefusal = {
  text: string
  field: FirstSetupField | null
  /** `unknown`: this request may have done it. `doneBefore`: somebody did it before. */
  setup: 'pending' | 'unknown' | 'doneBefore'
}

function detailsOf(error: unknown): Partial<ApiRequestError> {
  return (error ?? {}) as Partial<ApiRequestError>
}

// control-api checks one password after the other, so a wait up to a minute can be because of
// somebody else. Only an account that is locked has to wait longer.
const LONG_WAIT_SECONDS = 90

/** control-api says it in the body, for a limit and for a check that is not possible now. */
function whenAgain({ body }: Partial<ApiRequestError>): string {
  const seconds = body?.retryAfterSeconds
  if (typeof seconds !== 'number' || seconds <= 0) return 'later'
  if (seconds < LONG_WAIT_SECONDS) return `in ${Math.ceil(seconds)} seconds`
  return `in ${Math.ceil(seconds / 60)} minutes`
}

const tooManyAttempts = (details: Partial<ApiRequestError>) =>
  `Too many attempts. Try again ${whenAgain(details)}.`

/** The answers that say nothing about the password, only that it cannot be checked now. */
function admissionText(details: Partial<ApiRequestError>): string | null {
  if (details.status === 429) {
    return Number(details.body?.retryAfterSeconds) >= LONG_WAIT_SECONDS
      ? tooManyAttempts(details)
      : `Evenfire cannot check the password right now. Try again ${whenAgain(details)}.`
  }
  if (details.status === 503) {
    return `Evenfire cannot check passwords right now. Try again ${whenAgain(details)}.`
  }
  return null
}

/**
 * Why somebody was not signed in with their address and password. control-api has one answer
 * for a wrong password, an unknown address and a member who is no administrator, and so has
 * this page.
 */
export function signInErrorText(error: unknown): string {
  const details = detailsOf(error)
  if (details.status === undefined) return NO_ANSWER
  if (details.status === 401) {
    return 'The email and password do not match an account that can sign in to Control UI.'
  }
  if (details.status === 400) return 'Enter your email address and your password.'
  if (details.code === 'authority_unverifiable') return NOT_VERIFIED
  return admissionText(details) ?? 'The sign-in did not work. Try again later.'
}

/**
 * Why no link to reset a password was sent. An address without an account gets 202. When the
 * mail cannot be sent, control-api answers an address with an account with an error, so then
 * the answer shows that there is one. No text of this page can hide that. The reset of Profile
 * UI does the same (routes/admin/auth.ts and routes/external/auth.ts of control-api).
 */
export function passwordResetErrorText(error: unknown): string {
  const details = detailsOf(error)
  if (details.status === undefined) return NO_ANSWER
  // No password is checked for this. The limit counts the requests for this address.
  if (details.status === 429) return tooManyAttempts(details)
  if (details.code === 'authority_unverifiable') return NOT_VERIFIED
  return 'The reset link could not be sent. Try again later.'
}

/** Why an administrator with a unified account has not got the new password they asked for. */
export function ownPasswordErrorText(error: unknown): string {
  const details = detailsOf(error)
  if (details.status === undefined) {
    return 'There was no answer in time, so the password may have changed. Log out and sign in with the new one. If that does not work, use the old one.'
  }
  if (details.code === 'current_password_invalid') {
    return 'The current password is not correct. If your account has no password yet, log out and choose "Forgot my password".'
  }
  // The same rule as in the setup, with the name of the field of this request.
  if (details.code === 'newPassword must be between 8 and 256 characters') {
    return 'Password must be between 8 and 256 characters.'
  }
  if (details.code === 'rate_limited' || details.code === 'authority_unavailable') {
    return admissionText(details)!
  }
  if (details.code === 'authority_unverifiable') return ADMINISTRATORS_UNVERIFIABLE
  if (details.code === 'identity_busy') return ACCOUNTS_BUSY
  return error instanceof Error ? error.message : 'Failed to update password'
}

/** Why no confirmation was sent to the new address of an administrator with a unified account. */
export function ownAddressErrorText(error: unknown): string {
  const { code } = detailsOf(error)
  if (code === 'authority_unverifiable') return ADMINISTRATORS_UNVERIFIABLE
  if (code === 'identity_busy') return ACCOUNTS_BUSY
  return error instanceof Error ? error.message : 'Failed to send confirmation email'
}

const SETUP_FIELDS = new Map<string, { field: FirstSetupField | null; text: string }>([
  ['email must be valid', { field: 'email', text: ENTER_VALID_ADDRESS }],
  [
    'name must be 1 to 120 characters without control characters',
    { field: 'name', text: 'Name must be 1 to 120 characters without line breaks.' },
  ],
  [
    'password must be between 8 and 256 characters',
    { field: 'password', text: 'Password must be between 8 and 256 characters.' },
  ],
  ['email, name and password are required', { field: null, text: 'All fields are required.' }],
])

const SETUP_REFUSALS = new Map<string, string>([
  // The address can belong to a member. The text is the same for everybody who reads it.
  [
    'setup_account_not_verified',
    'This address cannot be used with that password. If it already belongs to an Evenfire account, enter the current password of that account.',
  ],
  [
    'account_rules_not_in_force',
    'Nothing was created. The database is not ready for the setup. Check the logs of control-api, then try again.',
  ],
  [
    'setup_state_conflict',
    'Nothing was created. The records of this installation contradict each other. Check the logs of control-api.',
  ],
])

/** Why the first administrator was not created. */
export function firstSetupRefusal(error: unknown): FirstSetupRefusal {
  const details = detailsOf(error)
  const { status, code } = details
  if (status === undefined || code === REQUEST_TIMED_OUT_CODE) {
    return { text: NO_ANSWER, field: null, setup: 'unknown' }
  }
  if (code === 'setup_unavailable') {
    return { text: SETUP_DONE_BEFORE, field: null, setup: 'doneBefore' }
  }
  const field = status === 400 ? SETUP_FIELDS.get(code ?? '') : undefined
  if (field) return { ...field, setup: 'pending' }
  const refusal = SETUP_REFUSALS.get(code ?? '')
  if (refusal) return { text: refusal, field: null, setup: 'pending' }
  if (status === 429 || code === 'authority_unavailable') {
    return { text: admissionText(details)!, field: null, setup: 'pending' }
  }
  return { text: 'The setup did not finish. Try again.', field: null, setup: 'unknown' }
}
