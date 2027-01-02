import { controlApiRequest } from '../controlApiClient.js'
import { TeamRole } from '../types.js'

type LoginResult = {
  token: string
  me: {
    id: string
    email: string
    name: string | null
    picture: string | null
    teamId: string | null
    teamName: string | null
    /** Null for a V2 session, like both team fields: it belongs to no team. */
    role: TeamRole | null
  }
}

export async function loginWithPassword(
  email: string,
  password: string,
  sessionContract?: 'v2'
): Promise<LoginResult> {
  const payload = await controlApiRequest<LoginResult>('POST', '/external/auth/password-login', {
    body: { email, password, ...(sessionContract ? { sessionContract } : {}) },
  })
  return payload
}

export async function requestPasswordReset(email: string): Promise<{ requested: true }> {
  return controlApiRequest<{ requested: true }>('POST', '/external/auth/password-reset/request', {
    body: { email },
  })
}

export async function renewUserSession(sessionToken: string): Promise<{
  token: string
  expiresInSeconds: number
  absoluteExpiresAt: string
}> {
  return controlApiRequest('POST', '/external/auth/session/renew', {
    userSessionToken: sessionToken,
  })
}

export async function logoutUserSession(sessionToken: string): Promise<{ revoked: boolean }> {
  return controlApiRequest('POST', '/external/auth/session/logout', {
    userSessionToken: sessionToken,
  })
}
