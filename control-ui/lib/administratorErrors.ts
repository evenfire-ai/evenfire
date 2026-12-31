import { REQUEST_TIMED_OUT_CODE } from '@constants/requestErrors'
import { ACCOUNTS_BUSY } from './administratorSignInErrors'
import { saysIdentityCapabilitiesChanged } from './identityCapabilities'

const NOBODY_CAN_TELL =
  'No answer arrived, so it is not certain whether this was done. Try again: if it was, nothing happens a second time.'

const MODE_CHANGED =
  'Nothing was changed. The accounts of administrators work differently since this page was loaded. Reload the page.'

const CANNOT_VERIFY =
  'Nothing was changed. Evenfire cannot verify right now who is an administrator. Try again in a moment.'

const LINK_CHANGED =
  'Nothing was changed. This link was changed in the meantime. Check it and confirm again.'

/**
 * What a refused change of an account says, by the code of control-api. "Nothing was changed"
 * is only here: an answer with one of these codes is what makes it true.
 *
 * `401 admin_proof_stale` is not among them. Every 401 ends the session and leads to the sign-in.
 */
const TEXTS = new Map<string, string>([
  [
    'target_changed',
    'Nothing was changed. This account was changed in the meantime. Check it and confirm again.',
  ],
  ['target_retired', 'Nothing was changed. This person has already been removed.'],
  ['not_found', 'Nothing was changed. This account does not exist.'],
  [
    'last_administrator',
    'Nothing was changed. This is the only administrator. Make somebody else an administrator first.',
  ],
  [
    'self_reduction_forbidden',
    'Nothing was changed. You cannot demote or remove yourself. Ask another administrator to do it.',
  ],
  [
    'address_ambiguous',
    'Nothing was changed. More than one account has this email address in different spellings. Correct the address of one of them first.',
  ],
  [
    'invitation_open',
    'Nothing was changed. This address has an open invitation already. Cancel it in the list of admins before you send a new one.',
  ],
  [
    'invitation_ended',
    'This invitation has ended: its email could not be sent, or somebody canceled it. Send the invitation again to start a new one.',
  ],
  ['email_already_exists', 'Nothing was changed. Another account has this email address.'],
  ['duplicate_email', 'Nothing was changed. Another account has this email address.'],
  [
    'own_address_needs_confirmation',
    'Nothing was changed. Your own email address changes only after you confirm it by email.',
  ],
  ['email must be valid', 'Enter a valid email address.'],
  ['email is required', 'Enter an email address.'],
  [
    'retirement_conflict',
    'Nothing was changed. This account is being changed by somebody else. Reload the page and try again.',
  ],
  [
    'idempotency_conflict',
    'Nothing was changed. This request was already used for another change. Reload the page and try again.',
  ],
  [
    'idempotency_key_reused',
    'Nothing was changed. This request was already used for another change. Reload the page and try again.',
  ],
  ['link_conflict', LINK_CHANGED],
  ['malformed_link', 'Nothing was changed. This link is damaged and cannot be used again.'],
  [
    'canonical_admin_inactive',
    'Nothing was changed. This person is not an administrator any more, so the link cannot be reactivated.',
  ],
  [
    'canonical_admin_not_found',
    'Nothing was changed. This person is not an administrator any more, so the link cannot be reactivated.',
  ],
  [
    'desktop_user_retired',
    'Nothing was changed. The Desktop user of this link has been removed, so the link cannot be reactivated.',
  ],
  [
    'desktop_user_not_found',
    'Nothing was changed. The Desktop user of this link does not exist any more, so the link cannot be reactivated.',
  ],
  ['password_already_set', 'No email was sent. This person already has a password.'],
  [
    'no_accepted_invitation',
    'No email was sent. This person has not accepted an invitation, so there is nothing to send again.',
  ],
  ['oidc_linked', 'No email was sent. This person signs in with an identity provider.'],
  ['identity_busy', ACCOUNTS_BUSY],
  ['admin_proof_unverifiable', CANNOT_VERIFY],
  ['authority_unverifiable', CANNOT_VERIFY],
  ['unified_accounts', MODE_CHANGED],
  ['unified_accounts_required', MODE_CHANGED],
  ['not_available_with_unified_accounts', MODE_CHANGED],
  ['legacy_accounts_closed', MODE_CHANGED],
  ['expected_required', MODE_CHANGED],
  ['confirmation_required', MODE_CHANGED],
  ['invalid_observed_generation', MODE_CHANGED],
  ['binding_changed', MODE_CHANGED],
  // The sentence for a mail that cannot be sent comes with the error, see formatApiError.
])

const GONE_CODES: ReadonlySet<unknown> = new Set(['target_retired', 'not_found'])

/** True when a request for a person says that there is nobody left whom it could change. */
export function saysPersonIsGone(error: unknown): boolean {
  return GONE_CODES.has((error as { code?: unknown } | null | undefined)?.code)
}

const GATEWAY_STATUSES: ReadonlySet<unknown> = new Set([502, 504])

/** True when nobody has answered: control-api may have made the change. */
export function isOutcomeUnknown(error: unknown): boolean {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown }
  if (code === REQUEST_TIMED_OUT_CODE) return true
  if (typeof code === 'string' && TEXTS.has(code)) return false
  return status === undefined || GATEWAY_STATUSES.has(status)
}

/** The text for a failed change of an account, for unified accounts. */
export function describeAdministratorError(error: unknown): string {
  if (isOutcomeUnknown(error)) return NOBODY_CAN_TELL
  const { code } = (error ?? {}) as { code?: unknown }
  const known = typeof code === 'string' ? TEXTS.get(code) : undefined
  return known ?? (error instanceof Error && error.message ? error.message : 'The request failed.')
}

/** The same for a request that sends a mail, which a second attempt sends again. */
export function describeMailError(error: unknown): string {
  return isOutcomeUnknown(error)
    ? 'No answer arrived, so it is not certain whether the email was sent. Try again if it does not arrive.'
    : describeAdministratorError(error)
}

/** The same for the invitation of somebody new: a repeat finds it, but sends its mail again. */
export function describeInvitationError(error: unknown): string {
  return isOutcomeUnknown(error)
    ? 'No answer arrived, so it is not certain whether the invitation was sent. Try again: there will be one invitation, but the email can arrive twice.'
    : describeAdministratorError(error)
}

export const ONBOARDING_MAIL_NOT_SUPPORTED = 'onboarding_email_not_supported'

const ALL_THE_SAME = 'This person is an administrator all the same.'

const MAIL_SERVICE_UNAVAILABLE = 'member_registration_unavailable'

/**
 * What a refused mail to a new administrator says after its first sentence. The promotion is a
 * request of its own that stays, so none of these may sound as if it had failed.
 */
const ONBOARDING_MAIL_REASONS = new Map<string, string>([
  [
    ONBOARDING_MAIL_NOT_SUPPORTED,
    `The service that sends the emails does not have this one yet. It has to be updated first, so trying again does not help. ${ALL_THE_SAME}`,
  ],
  [
    // Also when the service took the mail and its answer got lost.
    MAIL_SERVICE_UNAVAILABLE,
    `The service that sends the emails cannot be reached or has a problem. Try again in a moment. If this one went out after all, the same email can arrive twice. ${ALL_THE_SAME}`,
  ],
  [
    'member_registration_misconfigured',
    `Emails are not set up correctly in this installation. The server logs say what is wrong. ${ALL_THE_SAME}`,
  ],
  [
    'identity_busy',
    `Someone else is changing the same accounts. Try again in a moment. ${ALL_THE_SAME}`,
  ],
  [
    'idempotency_key_reused',
    `This request was already used for another email. Try again. ${ALL_THE_SAME}`,
  ],
  // After these nobody can say that the person still administers.
  [
    'target_changed',
    'This account was changed in the meantime. The missing email changes nothing about who is an administrator: the list of admins shows that, and you can send the email from there.',
  ],
  [
    'authority_unverifiable',
    'Evenfire cannot verify right now who is an administrator. Try again in a moment.',
  ],
  [
    'unified_accounts_required',
    'The accounts of administrators work differently since this page was loaded. Reload the page.',
  ],
])

function reasonOfOnboardingMailError(error: unknown): string {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown }
  const known = typeof code === 'string' ? ONBOARDING_MAIL_REASONS.get(code) : undefined
  if (known) return known
  // It has no code of its own, and the log has the status that the service gave.
  if (status === 500) {
    return `The service that sends the emails may have refused it, for example because its daily limit is reached. The server logs have the reason. ${ALL_THE_SAME}`
  }
  // At the end, because the message of a request may have no full stop.
  return `${ALL_THE_SAME} ${describeReadError(error, '')}`.trim()
}

/** True when the mail may have gone out although the request failed. */
export function mayHaveSentOnboardingMail(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: unknown }
  return code === MAIL_SERVICE_UNAVAILABLE || isOutcomeUnknown(error)
}

/** The text for a mail to a new administrator that failed. It is about this attempt alone. */
export function describeOnboardingMailError(error: unknown, earlierMayHaveArrived = false): string {
  if (isOutcomeUnknown(error)) {
    return `No answer arrived, so it is not certain whether the email was sent. If you try again, the same email can arrive twice. ${ALL_THE_SAME}`
  }
  const { code } = (error ?? {}) as { code?: unknown }
  return [
    code === MAIL_SERVICE_UNAVAILABLE
      ? 'The email could not be sent this time.'
      : 'No email was sent this time.',
    earlierMayHaveArrived ? 'An earlier one may have arrived.' : '',
    reasonOfOnboardingMailError(error),
  ]
    .filter(Boolean)
    .join(' ')
}

/** What the next attempt needs to send the same mail again. */
export type OnboardingMailKey = {
  idempotencyKey: string
  /** How often the mail service was unavailable for it. */
  unavailable: number
}

/** The key for the next attempt after this error, or null when it has to be a new one. */
export function keepOnboardingMailKey(
  { idempotencyKey, unavailable }: OnboardingMailKey,
  error: unknown
): OnboardingMailKey | null {
  const { code } = (error ?? {}) as { code?: unknown }
  if (code === MAIL_SERVICE_UNAVAILABLE) {
    // Once only. A mail service that rejects the address of Control UI is "unavailable" too,
    // and the receipt keeps the address from the first request with a key, so this one would
    // fail for ever, also after the setting was repaired.
    return unavailable === 0 ? { idempotencyKey, unavailable: 1 } : null
  }
  return code === 'identity_busy' || isOutcomeUnknown(error)
    ? { idempotencyKey, unavailable }
    : null
}

/** The text for a failed read, which cannot have changed anything. */
export function describeReadError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** For the pages of the old accounts, which show the message of the request otherwise. */
export function describeOldAccountError(error: unknown, fallback: string): string {
  const { code } = (error ?? {}) as { code?: unknown }
  if (saysIdentityCapabilitiesChanged(error) || code === 'identity_busy') {
    return describeAdministratorError(error)
  }
  return error instanceof Error ? error.message : fallback
}
