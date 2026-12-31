/**
 * What the sign-in page says for each reason that control-api refuses an account
 * with. The callback passes on no other reason of control-api.
 */
export const OIDC_SIGN_IN_REFUSALS = {
  not_an_administrator:
    'Your account is not an administrator. Ask an administrator to make you one, then sign in again.',
  account_disabled: 'Your account has been disabled. Contact your administrator.',
  identity_conflict:
    'This Evenfire account is linked to another sign-in identity. Contact your administrator.',
  account_needs_attention: 'Your account needs attention. Contact your administrator.',
  email_claim_missing: 'Your sign-in provider sends no email address. Enable the email claim.',
  email_unverified:
    "Your sign-in provider hasn't verified your email address. Verify it there, then sign in again.",
  not_eligible: "Your account isn't allowed to sign in to Evenfire. Contact your administrator.",
  no_account:
    "There's no Evenfire account for this sign-in. Ask an administrator for an invitation.",
  provider_configuration: "Sign-in isn't configured correctly. Contact your administrator.",
} as const

export type OidcSignInRefusal = keyof typeof OIDC_SIGN_IN_REFUSALS

export function isOidcSignInRefusal(value: unknown): value is OidcSignInRefusal {
  return typeof value === 'string' && Object.hasOwn(OIDC_SIGN_IN_REFUSALS, value)
}

/** What it says when Control UI ended the sign-in itself. control-api sends none of these. */
export const OIDC_SIGN_IN_FAILURES = {
  cancelled: 'Sign-in was cancelled. You can start again.',
  unverified: "Your sign-in couldn't be verified. Start again.",
  failed:
    "Your sign-in couldn't be finished. Start again. If this keeps happening, contact your administrator.",
  provider_unavailable: 'Your sign-in provider is temporarily unavailable. Start again later.',
  too_many_attempts: 'There were too many sign-in attempts. Wait a minute, then start again.',
  unavailable: "Signing in through your sign-in provider isn't available now. Try again later.",
  wrong_address:
    "This address isn't set up for signing in through your sign-in provider. Open Control UI at its usual address, or contact your administrator.",
} as const

export type OidcSignInFailure = keyof typeof OIDC_SIGN_IN_FAILURES

/** The text for the code in the address of the sign-in page. Any other value has none. */
export function oidcSignInNotice(code: unknown): string | undefined {
  if (isOidcSignInRefusal(code)) return OIDC_SIGN_IN_REFUSALS[code]
  return typeof code === 'string' && Object.hasOwn(OIDC_SIGN_IN_FAILURES, code)
    ? OIDC_SIGN_IN_FAILURES[code as OidcSignInFailure]
    : undefined
}
