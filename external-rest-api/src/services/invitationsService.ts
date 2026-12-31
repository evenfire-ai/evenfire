import {
  ControlApiError,
  controlApiRequest,
  isControlApiServiceCredentialRejection,
} from '../controlApiClient.js'

type AuthContext = {
  userId: string
  email: string
  sessionToken: string
}

function passwordAuthorityUnavailable(): ControlApiError {
  return new ControlApiError(
    'Password recovery authority unavailable',
    503,
    { error: 'authority_unavailable' },
    { 'retry-after': '2' }
  )
}

export type InvitationPreview = {
  id: string
  teamId: string | null
  teamName: string | null
  teams?: Array<{ id: string; name: string; role: string }>
  email: string
  role: string
  purpose?: 'member_invitation' | 'password_reset' | 'admin_desktop_access'
  status: string
  expiresAt: string
  acceptedAt: string | null
  userId: string | null
  passwordPending: boolean
}

export async function listPendingInvitations(email: string, sessionToken: string) {
  const result = await controlApiRequest<{ items: unknown[] }>(
    'GET',
    '/external/invitations/pending',
    {
      query: { email: email.toLowerCase() },
      userSessionToken: sessionToken,
    }
  )
  return result.items
}

export async function acceptInvitation(
  token: string,
  email: string,
  sessionContract?: 'v2'
): Promise<{
  error?: 'not_found' | 'forbidden' | 'not_pending' | 'expired' | 'invalid'
  data?: {
    accepted: true
    teamId: string | null
    teamName: string | null
    teams?: Array<{ id: string; name: string; role: string }>
    role: string
    email: string
    userId: string
    // A replay of an already accepted invitation is an explicit success without
    // a session: control-api does not mint one for a token that no longer
    // proves a pending capability. The first acceptance by an administrator is
    // answered like that too, and then has signInRequired as well.
    replay?: true
    signInRequired?: true
    token?: string
  }
}> {
  try {
    const data = await controlApiRequest<{
      accepted: true
      teamId: string | null
      teamName: string | null
      teams?: Array<{ id: string; name: string; role: string }>
      role: string
      email: string
      userId: string
      replay?: true
      signInRequired?: true
      token?: string
    }>('POST', '/external/invitations/accept', {
      body: {
        email,
        token,
        ...(sessionContract ? { sessionContract } : {}),
      },
    })
    return { data }
  } catch (error) {
    // A typed 503 is the class-B authority outage: it must keep its status and
    // body instead of becoming "not pending".
    if (error instanceof ControlApiError && error.status === 503) throw error
    if (error instanceof ControlApiError) {
      if (error.status === 400) return { error: 'invalid' }
      if (error.status === 404) return { error: 'not_found' }
      if (error.status === 403) return { error: 'forbidden' }
      if (error.status === 410) return { error: 'expired' }
    }
    // Every other failure, including a revoked session's upstream 401, is a
    // not-pending invitation, as in dev.
    return { error: 'not_pending' }
  }
}

// control-api reads the member from the session token alone, so the body is
// empty.
export async function createDesktopAuthorization(auth: AuthContext): Promise<{
  error?: 'not_found' | 'unauthorized'
  data?: {
    authorizationToken: string
    expiresInSeconds: number
  }
}> {
  try {
    const data = await controlApiRequest<{
      authorizationToken: string
      expiresInSeconds: number
    }>('POST', '/external/invitations/desktop-authorization', {
      body: {},
      userSessionToken: auth.sessionToken,
    })
    return { data }
  } catch (error) {
    if (error instanceof ControlApiError && [429, 503].includes(error.status)) throw error
    if (error instanceof ControlApiError && error.status === 404 && error.code === 'not_found') {
      return { error: 'not_found' }
    }
    // control-api's 401 for an ended session, or for a session whose account row is missing
    // or not active: signing in again is the remedy. A refusal of this edge's own service
    // credential is an outage instead, which signing in cannot fix.
    if (
      error instanceof ControlApiError &&
      error.status === 401 &&
      !isControlApiServiceCredentialRejection(error)
    ) {
      return { error: 'unauthorized' }
    }
    throw passwordAuthorityUnavailable()
  }
}

export async function getInvitationByToken(token: string): Promise<InvitationPreview | null> {
  try {
    return await controlApiRequest<InvitationPreview>(
      'GET',
      `/external/invitations/token/${encodeURIComponent(token)}`
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('(404)')) return null
    throw error
  }
}
