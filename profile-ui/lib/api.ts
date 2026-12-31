'use client'

import {
  EVENFIRE_RELEASES_URL,
  EXTERNAL_REST_API_BASE_URL,
  EXTERNAL_SESSION_TOKEN_EXPIRES_AT_KEY,
  EXTERNAL_SESSION_TOKEN_KEY,
} from '../app/constants/api'
import type {
  AcceptInvitationResponse,
  DesktopAuthorizationResponse,
  DesktopEnvironmentResponse,
  DesktopReleaseResponse,
  InvitationPreview,
  OidcProfileFlowConfigurationResponse,
  OidcSignInMethod,
  PasswordLoginResponse,
} from '../app/types/api'
import type {
  Channels,
  ManageableTeam,
  ManagedMember,
  ManagedPendingInvitation,
  Me,
  NotificationPreferences,
  ProfileUpdateResponse,
  Role,
  UpdateNotificationPreferencesInput,
} from '../app/types/profile'

export type { InvitationPreview } from '../app/types/api'

let globalHandleAuthError: (() => void) | null = null

type ApiRequestOptions = {
  silentUnauthorized?: boolean
  /**
   * Allows one invitation-proof request through the unconfirmed-logout fence.
   * Two token-plus-email proofs use it, and neither reads the surviving cookie:
   * - a password-reset submission clears that cookie server-side, so the screen
   *   releases the fence after the server accepts the recovery action;
   * - an invitation acceptance that is not a replay sets a new session cookie
   *   for the invitee, which replaces the fenced cookie, so `acceptInvitation`
   *   releases the fence; a replay sets no cookie and keeps it.
   * Ordinary session requests must not bypass the fence.
   */
  allowUnconfirmedLogout?: boolean
}

const PROFILE_LOGOUT_UNCONFIRMED_KEY = 'profile_logout_unconfirmed'
let logoutUnconfirmedInMemory = false

function hasUnconfirmedLogout(): boolean {
  if (typeof window === 'undefined') return false
  if (logoutUnconfirmedInMemory) return true
  try {
    return window.localStorage.getItem(PROFILE_LOGOUT_UNCONFIRMED_KEY) === 'true'
  } catch {
    return false
  }
}

function markLogoutUnconfirmed(): boolean {
  if (typeof window === 'undefined') return false
  logoutUnconfirmedInMemory = true
  try {
    window.localStorage.setItem(PROFILE_LOGOUT_UNCONFIRMED_KEY, 'true')
  } catch {
    // Only this page is fenced; the caller must not report a durable sign-out.
    return false
  }
  return true
}

/**
 * Clears the logout fence. The fence is released only after a successful
 * password login (parsed response), a confirmed logout, an accepted recovery submission, a
 * non-replay invitation acceptance that set a new session cookie, or an OIDC callback that
 * just set a new session (it leaves a short-lived marker cookie that `/oidc/signed-in` checks).
 * A recovery page view never releases it, and neither does opening `/oidc/signed-in` by hand.
 */
export function clearUnconfirmedLogout(): void {
  if (typeof window === 'undefined') return
  logoutUnconfirmedInMemory = false
  try {
    window.localStorage.removeItem(PROFILE_LOGOUT_UNCONFIRMED_KEY)
  } catch {
    // A successful login remains usable for the current page even if storage is unavailable.
  }
}

export class AuthExpiredError extends Error {
  silent = true
  status = 401

  constructor() {
    super('Session expired')
    this.name = 'AuthExpiredError'
  }
}

export class ProfileApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string
  ) {
    super(message)
    this.name = 'ProfileApiError'
  }
}

export function setGlobalAuthErrorHandler(handler: () => void): void {
  globalHandleAuthError = handler
}

export function isSilentApiError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { silent?: unknown }).silent)
}

function query(params: Record<string, string | undefined>): string {
  const s = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== '') s.set(k, v)
  })
  const value = s.toString()
  return value ? `?${value}` : ''
}

function handleUnauthorized(): never {
  clearToken()
  globalHandleAuthError?.()
  throw new AuthExpiredError()
}

// The public envelope may carry an object `error` with a code, or the legacy
// `error` field. A top-level `code` is the stable machine code invitation
// routes publish for responses whose `error` is an English sentence; it must
// win over that sentence so classification never depends on display copy.
function publicErrorFields(text: string): { code?: string; detail?: string } {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const body = parsed as Record<string, unknown>
    const envelope =
      body.error && typeof body.error === 'object'
        ? (body.error as Record<string, unknown>)
        : undefined
    const code =
      typeof body.code === 'string'
        ? body.code
        : typeof envelope?.code === 'string'
          ? envelope.code
          : typeof body.error === 'string'
            ? body.error
            : undefined
    const message =
      typeof envelope?.message === 'string'
        ? envelope.message
        : typeof body.message === 'string'
          ? body.message
          : undefined
    return { code, detail: message || code }
  } catch {
    return { detail: text }
  }
}

async function parseJsonResponse(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text.trim()) return undefined
  return JSON.parse(text)
}

export function clearToken(): void {
  if (typeof window === 'undefined') return
  // Clear legacy browser-readable storage for users upgrading from the old
  // token flow. The active profile session is now an HttpOnly cookie.
  try {
    window.localStorage.removeItem(EXTERNAL_SESSION_TOKEN_KEY)
    window.localStorage.removeItem(EXTERNAL_SESSION_TOKEN_EXPIRES_AT_KEY)
  } catch {
    // Continue local logout even when browser storage is unavailable.
  }
  try {
    document.cookie = `${EXTERNAL_SESSION_TOKEN_KEY}=; path=/; max-age=0; SameSite=Lax`
  } catch {
    // The server-owned HttpOnly cookie is expired by the logout response.
  }
}

export async function apiGet(
  path: string,
  q: Record<string, string | undefined> = {},
  options: ApiRequestOptions = {}
) {
  if (hasUnconfirmedLogout()) {
    if (options.silentUnauthorized) {
      clearToken()
      throw new AuthExpiredError()
    }
    handleUnauthorized()
  }
  const res = await fetch(`${EXTERNAL_REST_API_BASE_URL}${path}${query(q)}`, {
    cache: 'no-store',
    credentials: 'include',
  })
  if (!res.ok) {
    if (res.status === 401) {
      if (options.silentUnauthorized) {
        clearToken()
        throw new AuthExpiredError()
      }
      handleUnauthorized()
    }
    throw new Error(`${res.status} ${res.statusText}`)
  }
  return parseJsonResponse(res)
}

export async function apiSend(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  q: Record<string, string | undefined> = {},
  extraHeaders: Record<string, string> = {},
  options: ApiRequestOptions = {}
) {
  if (hasUnconfirmedLogout() && !options.allowUnconfirmedLogout) handleUnauthorized()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  }

  const res = await fetch(`${EXTERNAL_REST_API_BASE_URL}${path}${query(q)}`, {
    method,
    headers,
    credentials: 'include',
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const text = await res.text()
    if (res.status === 401) handleUnauthorized()
    const publicError = publicErrorFields(text)
    const detail = publicError.detail || res.statusText
    // profile-ui reaches control-api through external-rest-api, whose error handler
    // forwards control-api's status and { error: '<code>' } body
    // (externalRestPublicErrorHandler in external-rest-api/src/app.ts), so
    // publicErrorFields reads the code. The substring match on the detail also
    // accepts the code when it arrives inside a message string.
    if (
      publicError.code === 'member_registration_unavailable' ||
      detail.includes('member_registration_unavailable')
    ) {
      throw new Error(
        "Invitations are unavailable — the member-registration service isn't configured or can't be reached. Check the server logs for details."
      )
    }
    if (
      publicError.code === 'member_registration_misconfigured' ||
      detail.includes('member_registration_misconfigured')
    ) {
      throw new Error(
        'Invitations are unavailable — member registration is misconfigured. Check the server logs for details.'
      )
    }
    // A 503 with either code means no verification code could be created for
    // this request, so the same action can be sent again.
    if (
      res.status === 503 &&
      (publicError.code === 'challenge_code_unavailable' ||
        publicError.code === 'link_session_code_unavailable')
    ) {
      throw new ProfileApiError(
        res.status,
        publicError.code,
        'A verification code could not be created right now. Try again in a moment.'
      )
    }
    // control-api sends a sentence for the person; the status adds nothing to it.
    if (publicError.code === 'removal_busy') {
      throw new ProfileApiError(res.status, publicError.code, detail)
    }
    // The same with unified accounts. It has only the code. Here it can only come from the
    // removal of somebody, which changes nothing but the database, in one transaction.
    if (publicError.code === 'identity_busy') {
      throw new ProfileApiError(
        res.status,
        publicError.code,
        'Nothing was changed. Someone else is changing the same accounts. Try again in a moment.'
      )
    }
    throw new ProfileApiError(
      res.status,
      publicError.code ?? null,
      `${res.status} ${res.statusText} - ${detail}`
    )
  }
  if (res.status === 204) {
    return null
  }
  return parseJsonResponse(res)
}

export async function loginWithPassword(
  email: string,
  password: string
): Promise<PasswordLoginResponse> {
  const res = await fetch(`${EXTERNAL_REST_API_BASE_URL}/api/v1/auth/password-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email, password }),
  })
  if (!res.ok) {
    const text = await res.text()
    const detail = publicErrorFields(text).detail || res.statusText
    throw new Error(`${res.status} ${res.statusText} - ${detail}`)
  }
  const body = (await res.json()) as PasswordLoginResponse
  clearToken()
  clearUnconfirmedLogout()
  return body
}

// Plain fetch on purpose: the login panel runs while signed out, so this call must not trip the
// logout fence or the global auth-expired handler that apiGet enforces.
export async function getOidcSignInMethod(): Promise<OidcSignInMethod | null> {
  try {
    const res = await fetch(`${EXTERNAL_REST_API_BASE_URL}/api/v1/oidc/profile-flow/configuration`)
    if (res.status !== 200) return null
    const body = (await res.json()) as OidcProfileFlowConfigurationResponse | null
    const label = typeof body?.displayLabel === 'string' ? body.displayLabel.trim() : ''
    if (body?.memberAuthenticationActivated !== true || !label) return null
    return { label }
  } catch {
    // Member sign-in is optional: a network error or malformed body must leave the password
    // form unchanged, never surface an error on the login panel.
    return null
  }
}

export async function logoutProfileUI(): Promise<{
  revocationConfirmed: boolean
  fencePersisted: boolean
  sessionAbsent: boolean
}> {
  const fencePersisted = markLogoutUnconfirmed()
  let revocationConfirmed = false
  let sessionAbsent = false
  try {
    const response = await fetch(`${EXTERNAL_REST_API_BASE_URL}/api/v1/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    })
    if (response.ok) {
      // The edge also answers 200 when the request carried no session, for example after
      // an earlier failed logout expired the cookie. Only an answer for a presented
      // session confirms revocation; a missing field confirms nothing.
      const body = (await response.json()) as { sessionPresented?: unknown }
      revocationConfirmed = body.sessionPresented === true
      sessionAbsent = body.sessionPresented === false
    }
  } catch {
    // The browser cannot expire an HttpOnly cookie without a server response.
    // The local marker prevents that cookie from restoring or authorizing Profile state.
  } finally {
    clearToken()
  }
  if (revocationConfirmed) clearUnconfirmedLogout()
  return { revocationConfirmed, fencePersisted, sessionAbsent }
}

export async function requestPasswordReset(email: string): Promise<{ requested: true }> {
  const res = await fetch(`${EXTERNAL_REST_API_BASE_URL}/api/v1/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  })
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<{ requested: true }>
}

export async function getInvitation(invitationUrlId: string): Promise<InvitationPreview> {
  return apiGet(
    `/api/v1/invitations/token/${encodeURIComponent(invitationUrlId)}`
  ) as Promise<InvitationPreview>
}

export async function acceptInvitation(
  invitationUrlId: string,
  email: string
): Promise<AcceptInvitationResponse> {
  const response = (await apiSend(
    'POST',
    '/api/v1/invitations/accept',
    { token: invitationUrlId, email },
    {},
    {},
    { allowUnconfirmedLogout: true }
  )) as AcceptInvitationResponse
  clearToken()
  // A non-replay accept set a new session cookie for the invitee, replacing the
  // cookie the fence protected. A replay sets no cookie, so the fence stays.
  if (!response.replay) clearUnconfirmedLogout()
  return response
}

export async function setupInvitationPassword(
  invitationId: string,
  password: string
): Promise<InvitationPreview & { passwordUpdated: boolean }> {
  return apiSend('POST', '/api/v1/invitations/password', { invitationId, password }) as Promise<
    InvitationPreview & { passwordUpdated: boolean }
  >
}

export async function setupInvitationPasswordWithToken(
  invitationUrlId: string,
  email: string,
  invitationId: string,
  password: string
): Promise<InvitationPreview & { passwordUpdated: boolean }> {
  const response = (await apiSend(
    'POST',
    '/api/v1/invitations/password-reset',
    {
      token: invitationUrlId,
      email,
      invitationId,
      password,
    },
    {},
    {},
    { allowUnconfirmedLogout: true }
  )) as InvitationPreview & { passwordUpdated: boolean }
  clearToken()
  return response
}

export async function setupAcceptedInvitationPasswordWithToken(
  invitationUrlId: string,
  email: string,
  invitationId: string,
  password: string
): Promise<InvitationPreview & { passwordUpdated: boolean }> {
  const response = (await apiSend('POST', '/api/v1/invitations/password', {
    token: invitationUrlId,
    email,
    invitationId,
    password,
  })) as InvitationPreview & { passwordUpdated: boolean }
  clearToken()
  return response
}

export async function getMe(options: ApiRequestOptions = {}): Promise<Me> {
  return apiGet('/api/v1/me', {}, options) as Promise<Me>
}

export async function updateProfile(
  displayName: string,
  channels: Channels
): Promise<ProfileUpdateResponse> {
  return apiSend('PUT', '/api/v1/me/profile', {
    displayName,
    channels,
  }) as Promise<ProfileUpdateResponse>
}

export async function updatePassword(
  currentPassword: string,
  newPassword: string
): Promise<{ updated: true }> {
  return apiSend('PUT', '/api/v1/me/password', {
    currentPassword,
    newPassword,
  }) as Promise<{ updated: true }>
}

export async function getManageableTeams(): Promise<{ items?: ManageableTeam[] }> {
  return apiGet('/api/v1/members/manageable-teams') as Promise<{ items?: ManageableTeam[] }>
}

export async function getManagedMembers(): Promise<{ items?: ManagedMember[] }> {
  return apiGet('/api/v1/members') as Promise<{ items?: ManagedMember[] }>
}

export async function getManagedMember(userId: string): Promise<ManagedMember> {
  return apiGet(`/api/v1/members/${encodeURIComponent(userId)}`) as Promise<ManagedMember>
}

export async function getManagedInvitations(): Promise<{ items?: ManagedPendingInvitation[] }> {
  return apiGet('/api/v1/members/invitations') as Promise<{ items?: ManagedPendingInvitation[] }>
}

export async function inviteManagedMember(
  email: string,
  name: string,
  teams: Array<{ teamId: string; role: Role }>
) {
  return apiSend('POST', '/api/v1/members/invite', { email, name, teams })
}

export async function updateManagedMemberRole(userId: string, teamId: string, role: Role) {
  return apiSend(
    'PATCH',
    `/api/v1/members/${encodeURIComponent(userId)}/teams/${encodeURIComponent(teamId)}/role`,
    { role }
  )
}

export async function deleteManagedMember(userId: string, teamId: string) {
  return apiSend(
    'DELETE',
    `/api/v1/members/${encodeURIComponent(userId)}/teams/${encodeURIComponent(teamId)}`
  )
}

export type DeleteManagedUserRequest = {
  reason?: string
  idempotencyKey?: string
  correlationId?: string
}

const UUID_ANY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function generateRetirementRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, marker => {
    const nibble = Math.floor(Math.random() * 16)
    return (marker === 'x' ? nibble : (nibble & 0x3) | 0x8).toString(16)
  })
}

export async function deleteManagedUser(userId: string, request: DeleteManagedUserRequest = {}) {
  const idempotencyKey = request.idempotencyKey?.trim() || generateRetirementRequestId()
  const providedCorrelationId = request.correlationId?.trim() || ''
  const correlationId = UUID_ANY_RE.test(providedCorrelationId)
    ? providedCorrelationId.toLowerCase()
    : generateRetirementRequestId()
  return apiSend(
    'DELETE',
    `/api/v1/members/${encodeURIComponent(userId)}`,
    { reason: request.reason?.trim() || 'profile_ui_user_retirement' },
    {},
    {
      'Idempotency-Key': idempotencyKey,
      'x-correlation-id': correlationId,
    }
  )
}

export async function resendManagedInvitation(invitationId: string) {
  return apiSend('POST', `/api/v1/members/invitations/${encodeURIComponent(invitationId)}/resend`)
}

export async function cancelManagedInvitation(invitationId: string) {
  return apiSend('DELETE', `/api/v1/members/invitations/${encodeURIComponent(invitationId)}`)
}

export async function getNotificationPreferences(): Promise<NotificationPreferences> {
  return apiGet('/api/v1/me/notification-preferences') as Promise<NotificationPreferences>
}

export async function updateNotificationPreferences(
  input: UpdateNotificationPreferencesInput
): Promise<NotificationPreferences> {
  return apiSend(
    'PUT',
    '/api/v1/me/notification-preferences',
    input
  ) as Promise<NotificationPreferences>
}

// The signed-in session is the only authority, so the body names nothing.
export async function createDesktopAuthorization(): Promise<DesktopAuthorizationResponse> {
  return apiSend(
    'POST',
    '/api/v1/invitations/desktop-authorization',
    {}
  ) as Promise<DesktopAuthorizationResponse>
}

export async function getDesktopEnvironment(): Promise<DesktopEnvironmentResponse> {
  return apiGet('/api/v1/desktop/environment') as Promise<DesktopEnvironmentResponse>
}

// silentUnauthorized on purpose: the release identity only feeds a label, so a
// 401 here must not run the global auth handler and bounce the user to login.
// The page's own getMe() call owns that decision.
export async function getDesktopRelease(): Promise<DesktopReleaseResponse> {
  return apiGet(
    '/api/v1/desktop/release',
    {},
    { silentUnauthorized: true }
  ) as Promise<DesktopReleaseResponse>
}

export function getConfiguredExternalRestApiBaseUrl(): string {
  if (typeof window === 'undefined') return EXTERNAL_REST_API_BASE_URL.replace(/\/+$/, '')
  try {
    return new URL(EXTERNAL_REST_API_BASE_URL, window.location.origin)
      .toString()
      .replace(/\/+$/, '')
  } catch {
    return EXTERNAL_REST_API_BASE_URL.replace(/\/+$/, '')
  }
}

export function getEvenfireDownloadUrl(): string {
  return EVENFIRE_RELEASES_URL
}
