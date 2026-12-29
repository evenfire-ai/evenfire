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
import { type SessionCoordinator, createSessionCoordinator } from './sessionCoordinator'
import { browserSessionDeps } from './sessionCoordinator/browser'
import type { Reply, RequestOptions, RequestOutcome, SessionUser } from './sessionCoordinator/types'
import { RequestDroppedError, RequestNotCompletedError } from './sessionErrors'

export type { InvitationPreview } from '../app/types/api'

let globalHandleAuthError: (() => void) | null = null
let handleAccountSwitch: ((me: SessionUser) => void) | null = null

const SESSION_UNCONFIRMED =
  "We couldn't confirm your session. Your request was not completed. Try again in a moment."
const WAITED_TOO_LONG = 'Your request waited too long and was not sent. Try again.'

let coordinator: SessionCoordinator | null = null

function session(): SessionCoordinator {
  coordinator ??= createSessionCoordinator(
    browserSessionDeps({
      onSessionEnded: () => {
        clearToken()
        globalHandleAuthError?.()
      },
      onAccountSwitched: me => handleAccountSwitch?.(me),
    })
  )
  return coordinator
}

/** Forgets what this page knows of its session, as loading it again does. For the tests. */
export function resetSession(): void {
  coordinator = null
}

/**
 * Clears the logout fence. The fence is released only after a successful
 * password login (parsed response), a confirmed logout, an accepted recovery submission, a
 * non-replay invitation acceptance that set a new session cookie, or an OIDC callback that
 * just set a new session (it leaves a short-lived marker cookie that `/oidc/signed-in` checks).
 * A recovery page view never releases it, and neither does opening `/oidc/signed-in` by hand.
 */
export function clearUnconfirmedLogout(): void {
  session().clearUnconfirmedLogout()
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

/** Called once in a page that was reloaded because another account signed in from another tab. */
export function setAccountSwitchHandler(handler: (me: SessionUser) => void): void {
  handleAccountSwitch = handler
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

/** The answer of the server, or the error that explains why there is none. */
function answerOf(outcome: RequestOutcome): Reply {
  switch (outcome.kind) {
    case 'response':
      return outcome
    case 'ended':
      clearToken()
      throw new AuthExpiredError()
    case 'dropped':
      throw new RequestDroppedError(session().isReloading())
    case 'unavailable':
    case 'rejected':
      throw new RequestNotCompletedError(SESSION_UNCONFIRMED)
    case 'stale':
      throw new RequestNotCompletedError(WAITED_TOO_LONG)
    case 'no-answer':
      throw outcome.error
  }
}

const isOk = ({ status }: { status: number }) => status >= 200 && status < 300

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

function parseJson(text: string): unknown {
  return text.trim() ? JSON.parse(text) : undefined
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
  options: RequestOptions = {}
) {
  const reply = answerOf(await session().request('GET', `${path}${query(q)}`, undefined, options))
  if (!isOk(reply)) throw new Error(`${reply.status} ${reply.statusText}`)
  return parseJson(reply.text)
}

export async function apiSend(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  q: Record<string, string | undefined> = {},
  headers: Record<string, string> = {}
) {
  const outcome = await session().request(method, `${path}${query(q)}`, body || undefined, {
    headers,
  })
  return bodyOf(answerOf(outcome))
}

/**
 * The invitation routes take the link as proof, and their answer may replace or delete the session
 * cookie. They do not renew: a 401 ends the session of the page.
 *
 * `passesFence` lets a request through an unconfirmed logout. Two token-plus-email proofs use it,
 * and neither reads the surviving cookie:
 * - a password-reset submission clears that cookie server-side, so the screen
 *   releases the fence after the server accepts the recovery action;
 * - an invitation acceptance that is not a replay sets a new session cookie
 *   for the invitee, which replaces the fenced cookie, so `acceptInvitation`
 *   releases the fence; a replay sets no cookie and keeps it.
 */
async function sendInvitation(path: string, body: unknown, { passesFence = false } = {}) {
  if (session().hasUnconfirmedLogout() && !passesFence) return endSession()
  const res = await fetch(`${EXTERNAL_REST_API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
  })
  if (res.status === 401) return endSession()
  return bodyOf({ status: res.status, statusText: res.statusText, text: await res.text() })
}

function endSession(): never {
  session().endSession()
  throw new AuthExpiredError()
}

function bodyOf({ status, statusText, text }: Omit<Reply, 'body'>): unknown {
  if (!isOk({ status })) {
    const publicError = publicErrorFields(text)
    const detail = publicError.detail || statusText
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
      status === 503 &&
      (publicError.code === 'challenge_code_unavailable' ||
        publicError.code === 'link_session_code_unavailable')
    ) {
      throw new ProfileApiError(
        status,
        publicError.code,
        'A verification code could not be created right now. Try again in a moment.'
      )
    }
    throw new ProfileApiError(
      status,
      publicError.code ?? null,
      `${status} ${statusText} - ${detail}`
    )
  }
  if (status === 204) {
    return null
  }
  return parseJson(text)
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
  session().signedIn(body.me)
  return body
}

// Plain fetch on purpose: the login panel runs while signed out, so this call must not trip the
// logout fence or start a session renewal, as apiGet does.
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
  const fencePersisted = session().signedOut()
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
  const response = (await sendInvitation(
    '/api/v1/invitations/accept',
    { token: invitationUrlId, email },
    { passesFence: true }
  )) as AcceptInvitationResponse
  clearToken()
  // A non-replay accept set a new session cookie for the invitee, replacing the
  // cookie the fence protected. A replay sets no cookie, so the fence stays.
  if (!response.replay) {
    clearUnconfirmedLogout()
    session().forgetIdentity()
  }
  return response
}

export async function setupInvitationPassword(
  invitationId: string,
  password: string
): Promise<InvitationPreview & { passwordUpdated: boolean }> {
  const response = (await sendInvitation('/api/v1/invitations/password', {
    invitationId,
    password,
  })) as InvitationPreview & { passwordUpdated: boolean }
  session().forgetIdentity()
  return response
}

export async function setupInvitationPasswordWithToken(
  invitationUrlId: string,
  email: string,
  invitationId: string,
  password: string
): Promise<InvitationPreview & { passwordUpdated: boolean }> {
  const response = (await sendInvitation(
    '/api/v1/invitations/password-reset',
    {
      token: invitationUrlId,
      email,
      invitationId,
      password,
    },
    { passesFence: true }
  )) as InvitationPreview & { passwordUpdated: boolean }
  clearToken()
  session().forgetIdentity()
  return response
}

export async function setupAcceptedInvitationPasswordWithToken(
  invitationUrlId: string,
  email: string,
  invitationId: string,
  password: string
): Promise<InvitationPreview & { passwordUpdated: boolean }> {
  const response = (await sendInvitation('/api/v1/invitations/password', {
    token: invitationUrlId,
    email,
    invitationId,
    password,
  })) as InvitationPreview & { passwordUpdated: boolean }
  clearToken()
  session().forgetIdentity()
  return response
}

export async function getMe(): Promise<Me> {
  return apiGet('/api/v1/me') as Promise<Me>
}

/** Who the page belongs to. Renews the session if its token expired. */
export async function checkSession(): Promise<Me> {
  return answerOf(await session().checkSession()).body as Me
}

/**
 * The profile of who has just signed in. It does not renew: the server issued the session a moment
 * ago, so a refusal says nothing about it.
 */
export async function getMeAfterLogin(): Promise<Me> {
  return bodyOf(answerOf(await session().sendOnce('GET', '/api/v1/me'))) as Me
}

/**
 * `userId` is the account whose profile was edited. The cookie may belong to another account by
 * now (another tab signed in), and only with this field does the server refuse the write.
 */
export async function updateProfile(
  userId: string,
  displayName: string,
  channels: Channels
): Promise<ProfileUpdateResponse> {
  return apiSend('PUT', '/api/v1/me/profile', {
    userId,
    displayName,
    channels,
  }) as Promise<ProfileUpdateResponse>
}

/**
 * Its 401 also refuses a wrong current password, so it is thrown as a `ProfileApiError` and does not
 * end the session. The caller must ask `/me` before concluding anything.
 */
export async function updatePassword(
  currentPassword: string,
  newPassword: string
): Promise<{ updated: true }> {
  const outcome = await session().sendOnce('PUT', '/api/v1/me/password', {
    currentPassword,
    newPassword,
  })
  return bodyOf(answerOf(outcome)) as { updated: true }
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

// Silent on purpose: the release identity only feeds a label, so the end of the
// session found here must not bounce the user to login. The page's own getMe()
// call owns that decision.
export async function getDesktopRelease(): Promise<DesktopReleaseResponse> {
  return apiGet('/api/v1/desktop/release', {}, { silent: true }) as Promise<DesktopReleaseResponse>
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
