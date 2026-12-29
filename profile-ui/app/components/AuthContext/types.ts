import type { PasswordLoginResponse } from '@/app/types/api'
import type { Me } from '@/app/types/profile'

export type AuthCheckResult =
  | { status: 'authenticated'; me: Me }
  | { status: 'unauthenticated' }
  | { status: 'unavailable' }
  | { status: 'superseded' }

export type AuthState = {
  isLoggedIn: boolean
  isLoading: boolean
  /**
   * No check has learned yet whether the session is alive, and the last one failed. Only set
   * while `isLoggedIn` and `isLoading` are false; it does not mean signed out.
   */
  isUnavailable?: boolean
  me: Me | null
}

export type CheckAuthOptions = {
  /** Keeps the signed-in user when `/me` answers with another account. */
  keepUser?: boolean
}

export type AuthContextValue = {
  authState: AuthState
  login: (email: string, password: string) => Promise<PasswordLoginResponse>
  logout: () => void
  checkAuth: (options?: CheckAuthOptions) => Promise<AuthCheckResult>
  signOutIncomplete: boolean
  signOutPending: boolean
  retrySignOut: () => void
}
