import { REQUEST_TIMED_OUT_CODE } from '@constants/requestErrors'
import {
  COMPLETE_ADMIN_INVITATION_TIMEOUT_MS,
  PUBLIC_TOKEN_TIMEOUT_MS,
} from '@constants/requestTimeouts'
import type { AdministratorInvitationAcceptance } from './administratorInvitation.types'
import { ACCOUNTS_BUSY, ADMINISTRATORS_UNVERIFIABLE } from './administratorSignInErrors'
import type { ApiRequestError } from './api.types'
import {
  CAPABILITIES_BEFORE_THE_ROUTE,
  IDENTITY_CAPABILITIES_PATH,
  type IdentityCapabilities,
  isMissingCapabilitiesRoute,
  parseIdentityCapabilities,
} from './identityCapabilities'

const CONTROL_API_INTERNAL_URL = process.env.CONTROL_API_INTERNAL_URL || 'http://127.0.0.1:8090'

function controlApiUrl(path: string): string {
  return `${CONTROL_API_INTERNAL_URL.replace(/\/$/, '')}${path}`
}

async function readError(res: Response): Promise<ApiRequestError> {
  const text = await res.text()
  let detail = ''
  let code: string | undefined
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; code?: unknown }
    detail = String(parsed.message || parsed.error || text)
    if (typeof parsed.code === 'string') code = parsed.code
    else if (typeof parsed.error === 'string') code = parsed.error
  } catch {
    detail = text
  }

  console.warn('[ControlUI] public admin token request failed', {
    status: res.status,
    statusText: res.statusText,
    detail,
  })

  return Object.assign(new Error(errorText(res.status, detail, code)), {
    status: res.status,
    code,
  })
}

/** The texts of the pages that show `message`. A refused invitation form is read by its `code`. */
function errorText(status: number, detail: string, code: string | undefined): string {
  if (status === 429) return 'Too many attempts. Try again later.'
  if (detail === 'invalid_invitation') return 'This admin invitation is invalid or expired.'
  if (detail === 'invalid_confirmation') {
    return 'This email confirmation link is invalid or expired.'
  }
  if (detail === 'invalid_password_reset') return 'This password reset link is invalid or expired.'
  if (detail === 'duplicate_email') return 'That email is already registered.'
  if (code === 'invalid_password') return 'Password must be between 8 and 256 characters.'
  if (detail === 'not_found') return 'This link is invalid or expired.'
  // The next three do not come while the old accounts are in use.
  if (code === 'identity_busy') return ACCOUNTS_BUSY
  if (code === 'authority_unverifiable') return ADMINISTRATORS_UNVERIFIABLE
  if (code === 'legacy_accounts_closed') {
    return 'This link is no longer used. Choose "Forgot my password" on the sign-in page.'
  }

  return 'We could not complete this request. Try again later.'
}

// Blueprint for public signed-token pages: resolve token state on the server,
// then render only the loaded client form/state. This avoids client effect
// races and keeps token bootstrap out of browser storage.
export async function postControlAdminPublicToken<T>(
  path: string,
  body: unknown,
  timeoutMs: number = PUBLIC_TOKEN_TIMEOUT_MS
): Promise<T> {
  let res: Response
  try {
    res = await fetch(controlApiUrl(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw Object.assign(
        new Error(
          'Request timed out. Check that Control API and member-registration-service are running.'
        ),
        { code: REQUEST_TIMED_OUT_CODE }
      )
    }
    throw error
  }

  if (!res.ok) {
    throw await readError(res)
  }

  return (await res.json()) as T
}

/** How administrators sign in and are managed now, or null when control-api does not say it. */
export async function readIdentityCapabilitiesServer(): Promise<IdentityCapabilities | null> {
  try {
    const res = await fetch(controlApiUrl(IDENTITY_CAPABILITIES_PATH), {
      cache: 'no-store',
      signal: AbortSignal.timeout(PUBLIC_TOKEN_TIMEOUT_MS),
    })
    if (res.ok) return parseIdentityCapabilities(await res.json())
    // Only the body of a 404 says more. The answer of something else than control-api may be
    // no JSON, and then the status is what helps in the log.
    const body: unknown = res.status === 404 ? await res.json().catch(() => null) : null
    if (isMissingCapabilitiesRoute(res.status, body)) return CAPABILITIES_BEFORE_THE_ROUTE
    throw new Error(`the identity capabilities answered ${res.status}`)
  } catch (error) {
    console.warn('[ControlUI] the identity capabilities could not be read', {
      reason: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

export async function validateControlAdminInvitationServer(token: string): Promise<{
  valid: true
  email: string
  invitationUuid: string
  desktopAccess?: {
    id: string
    teams: Array<{ id: string; name: string; role: string }>
  } | null
}> {
  return postControlAdminPublicToken('/api/v1/admin/auth/control-admin-invitations/validate', {
    token,
  })
}

export async function completeControlAdminEmailConfirmationServer(token: string): Promise<{
  completed: true
  alreadyConfirmed?: boolean
  login: { username: string }
}> {
  return postControlAdminPublicToken(
    '/api/v1/admin/auth/control-admin-email-confirmations/complete',
    { token }
  )
}

export async function completeControlAdminInvitationServer(payload: {
  token: string
  email: string
  username: string
  password: string
  useSameMemberPassword?: boolean
  memberPassword?: string
}): Promise<{ completed: true; desktopAccessCompleted?: boolean; login: { username: string } }> {
  return postControlAdminPublicToken(
    '/api/v1/admin/auth/control-admin-invitations/complete',
    payload,
    COMPLETE_ADMIN_INVITATION_TIMEOUT_MS
  )
}

/** With unified accounts: creates the account of the new administrator. */
export async function completeAdministratorInvitationServer(
  payload: AdministratorInvitationAcceptance
): Promise<{ completed: true; login: { email: string } }> {
  return postControlAdminPublicToken(
    '/api/v1/admin/auth/control-admin-invitations/complete',
    payload,
    COMPLETE_ADMIN_INVITATION_TIMEOUT_MS
  )
}

export async function validateControlAdminPasswordResetServer(token: string): Promise<{
  valid: true
  email: string
  resetUuid: string
}> {
  return postControlAdminPublicToken('/api/v1/admin/auth/password-reset/validate', {
    token,
  })
}

export async function completeControlAdminPasswordResetServer(payload: {
  token: string
  email: string
  password: string
}): Promise<{ completed: true; login: { username: string } }> {
  return postControlAdminPublicToken('/api/v1/admin/auth/password-reset/complete', payload)
}
