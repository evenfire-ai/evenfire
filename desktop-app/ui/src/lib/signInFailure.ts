import { parseHttpStatus } from '@lib/gfsGrantErrors'

export type SignInFailure =
  | { kind: 'invalid_credentials' }
  | { kind: 'rate_limited'; retryAfterSeconds: number | null }
  | { kind: 'unavailable' }
  | { kind: 'upgrade_required' }
  | { kind: 'unsupported_server' }
  | { kind: 'other' }

const NO_RESPONSE_MARKER = /(?:^|\s)signInTransport=noResponse$/
const UNSUPPORTED_SESSION_MARKER = /(?:^|\s)signInSession=unsupported$/
const RATE_LIMIT_WAIT_MARKER = /(?:^|\s)httpStatus=429 retryAfterSeconds=(\d+)$/

/**
 * The server answers the same when it asks for a newer app and when it does not issue the sessions
 * this app needs, so the text covers both.
 */
export const SIGN_IN_UPGRADE_REQUIRED =
  "This environment doesn't accept this version of Evenfire. Update Evenfire or contact your administrator."

export const SIGN_IN_UNSUPPORTED_SERVER =
  "This environment's server is too old for this version of Evenfire. Contact your administrator."

/**
 * Classifies a sign-in failure from the marker AuthClient.passwordLogin writes at the
 * end of the message, because only the message crosses IPC. Every failure of the
 * credential call ends in that marker, so text from a response body can never be in
 * the anchored position. A message without it never crossed the credential call and
 * says nothing about the password.
 */
export function classifySignInFailure(message: string): SignInFailure {
  if (NO_RESPONSE_MARKER.test(message)) return { kind: 'unavailable' }
  // Main writes it at the end too, when the server signed the user in with a session of the old kind.
  if (UNSUPPORTED_SESSION_MARKER.test(message)) return { kind: 'unsupported_server' }
  const status = parseHttpStatus(message)
  if (status === 401) return { kind: 'invalid_credentials' }
  if (status === 426) return { kind: 'upgrade_required' }
  if (status === 429) {
    const wait = RATE_LIMIT_WAIT_MARKER.exec(message)?.[1]
    return { kind: 'rate_limited', retryAfterSeconds: wait ? Number.parseInt(wait, 10) : null }
  }
  if (status !== null && status >= 500) return { kind: 'unavailable' }
  return { kind: 'other' }
}
