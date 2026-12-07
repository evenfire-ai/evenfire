import { type OidcRefusalReason } from '../api/oidc/types'

/**
 * Set by the OIDC callback next to a fresh session so `/oidc/signed-in` can tell a real
 * sign-in from someone opening the page by hand. Readable by script on purpose.
 */
export const OIDC_SIGNED_IN_MARKER_COOKIE = '__Host-ef_oidc_signed_in'
export const OIDC_SIGNED_IN_MARKER_MAX_AGE_SECONDS = 60

/**
 * The pages an OIDC sign-in may return to. Only these values travel through the round trip;
 * each maps to a route in `OIDC_RETURN_TO_ROUTES`, so no request value becomes a redirect.
 */
export const OIDC_RETURN_TO_VALUES = ['desktop-setup'] as const
export type OidcReturnTo = (typeof OIDC_RETURN_TO_VALUES)[number]

export function isOidcReturnTo(value: unknown): value is OidcReturnTo {
  return typeof value === 'string' && (OIDC_RETURN_TO_VALUES as readonly string[]).includes(value)
}

/**
 * Most bytes `/api/oidc/start` and `/api/oidc/desktop-start` read from their unauthenticated
 * form bodies (`readStartForm`). LoginPanel's real body, `returnTo=desktop-setup`, is 22 bytes;
 * the Desktop sign-in form, two 43-character values, is 117 bytes. The invitation page posts a
 * token of up to 2048 printable characters, which percent-encoding can triple to 6144 bytes; with
 * `invitationToken=`, `returnTo=desktop-setup` and the separators, a form stays under 8 KiB.
 */
export const OIDC_START_FORM_MAX_BYTES = 8192

/**
 * An invitation token `/api/oidc/start` forwards. Tokens are made by the registration hub, in
 * another repository, so only printable ASCII and a length are checked. External REST
 * (`INVITATION_TOKEN_RE`) and Control API (`OIDC_INVITATION_TOKEN_RE`) apply the same rule; Profile
 * UI keeps its own copy because it imports neither.
 */
export const OIDC_INVITATION_TOKEN_RE = /^[\x21-\x7e]{1,2048}$/

export const OIDC_GENERIC_RESULT_MESSAGE = "Sign-in couldn't be completed. Start again."

export const OIDC_REFUSAL_MESSAGES: Readonly<Record<OidcRefusalReason, string>> = {
  account_disabled: 'Your Evenfire account was removed. Ask your administrator to restore it.',
  identity_conflict:
    'This Evenfire account is linked to another sign-in identity. Contact your administrator.',
  account_needs_attention: 'Your account needs attention. Contact your administrator.',
  email_claim_missing: 'Ask your administrator to enable the email claim for Evenfire.',
  email_unverified:
    "Your sign-in provider hasn't verified your email address. Verify it there, then sign in again.",
  not_eligible: "Your account isn't allowed to sign in to Evenfire. Contact your administrator.",
  no_account:
    "There's no Evenfire account for this sign-in. If you were invited, open the invitation link in your email. Otherwise ask your administrator to add you.",
  provider_configuration: "Sign-in isn't configured correctly. Contact your administrator.",
  invitation_email_mismatch: 'This invitation was sent to another address.',
}

/** What the Desktop sign-in pages say. */
export const DESKTOP_SIGN_IN_COPY = {
  pageTitle: 'Sign in to Evenfire Desktop',
  pageDescription: 'This signs in the Evenfire Desktop app on this computer.',
  continueWith: 'Continue with',
  invalidLink: 'This sign-in link is not valid. Start again from Evenfire Desktop.',
  unavailable: "Desktop sign-in isn't available here.",
  failed: 'Desktop sign-in failed. Start again from Evenfire Desktop.',
  startFailed: "Desktop sign-in couldn't start. Start again from Evenfire Desktop.",
  cancelled: 'Sign-in was cancelled. Start again from Evenfire Desktop.',
  handoffTitle: 'Return to Evenfire Desktop',
  handoffMessage:
    'Evenfire Desktop should open and finish signing in. Use the button if your browser asks first.',
} as const
