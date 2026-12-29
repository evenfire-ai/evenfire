'use client'

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useToast } from '@components/Toast'
import {
  checkSession,
  clearToken,
  getMeAfterLogin,
  isSilentApiError,
  loginWithPassword,
  logoutProfileUI,
  setAccountSwitchHandler,
  setGlobalAuthErrorHandler,
} from '@lib/api'
import { resetProfileAccessCache } from '@lib/profileAccess'
import { isReloading } from '@lib/sessionErrors'
import type { PasswordLoginResponse } from '@/app/types/api'
import type { Me } from '@/app/types/profile'
import type { AuthCheckResult, AuthContextValue, AuthState } from './types'

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

const UNCONFIRMED_REVOCATION_MESSAGE =
  'You are signed out here, but the server could not confirm that your session was revoked. The old session may remain valid until it expires.'

const accountSwitchedMessage = (email: string) =>
  `Another account signed in from a different tab. This page now shows ${email}. Unsaved changes were discarded.`

function meFromPasswordLoginResponse(me: PasswordLoginResponse['me']): Me {
  return {
    id: me.id,
    email: me.email,
    name: me.name || undefined,
    picture: me.picture || undefined,
    profile: {
      displayName: me.name || me.email,
      channels: {
        emails: [],
        telegramHandles: [],
        slackUserNames: [],
        telegramIds: [],
        discordUserNames: [],
        whatsappNumbers: [],
      },
    },
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { showToast } = useToast()
  const sessionExpiredHandledRef = useRef(false)
  const authCheckSequenceRef = useRef(0)
  const [authState, setAuthState] = useState<AuthState>({
    isLoggedIn: false,
    isLoading: true,
    me: null,
  })
  const [signOutIncomplete, setSignOutIncomplete] = useState(false)
  const [signOutPending, setSignOutPending] = useState(false)
  // The sign-out request whose answer may still change this screen. A newer sign-out or a
  // successful login replaces it, so an answer that arrives late for an older request is
  // ignored. A failed login leaves it in place: the old cookie may still be valid.
  const pendingRevocationRef = useRef<object | null>(null)

  const showSignedOut = useCallback(() => {
    resetProfileAccessCache()
    setAuthState({ isLoggedIn: false, isLoading: false, me: null })
  }, [])

  const checkAuth = useCallback(async (): Promise<AuthCheckResult> => {
    const sequence = ++authCheckSequenceRef.current
    try {
      const me = await checkSession()
      if (sequence !== authCheckSequenceRef.current) return { status: 'superseded' }
      sessionExpiredHandledRef.current = false
      setAuthState({ isLoggedIn: true, isLoading: false, me })
      return { status: 'authenticated' }
    } catch (error) {
      if (sequence !== authCheckSequenceRef.current) return { status: 'superseded' }
      if (isReloading(error)) return { status: 'reloading' }
      if (isSilentApiError(error)) {
        showSignedOut()
        return { status: 'unauthenticated' }
      }
      // The session was not found to be over, only not confirmed: it leaves whatever was already
      // known in place.
      setAuthState(current =>
        current.isLoading
          ? { isLoggedIn: false, isLoading: false, isUnavailable: true, me: null }
          : current
      )
      return { status: 'unavailable' }
    }
  }, [showSignedOut])

  useEffect(() => {
    setGlobalAuthErrorHandler(() => {
      if (sessionExpiredHandledRef.current) return
      sessionExpiredHandledRef.current = true
      showSignedOut()
    })
    setAccountSwitchHandler(({ email }) =>
      showToast(accountSwitchedMessage(email), { durationMs: 10_000 })
    )
  }, [showSignedOut, showToast])

  useEffect(() => {
    void checkAuth()
  }, [checkAuth])

  const login = useCallback(async (email: string, password: string) => {
    authCheckSequenceRef.current += 1
    try {
      const result = await loginWithPassword(email, password)
      pendingRevocationRef.current = null
      setSignOutPending(false)
      resetProfileAccessCache()
      const current = await getMeAfterLogin().catch(() => {
        return meFromPasswordLoginResponse(result.me)
      })
      sessionExpiredHandledRef.current = false
      setSignOutIncomplete(false)
      setAuthState({
        isLoggedIn: true,
        isLoading: false,
        me: current,
      })
      return result
    } catch (error) {
      clearToken()
      setAuthState({ isLoggedIn: false, isLoading: false, me: null })
      throw error
    }
  }, [])

  const requestRevocation = useCallback(() => {
    const attempt = {}
    pendingRevocationRef.current = attempt
    setSignOutPending(true)
    const settle = () => {
      if (pendingRevocationRef.current !== attempt) return false
      pendingRevocationRef.current = null
      setSignOutPending(false)
      return true
    }
    void logoutProfileUI().then(
      ({ revocationConfirmed, fencePersisted, sessionAbsent }) => {
        if (!settle()) return
        if (revocationConfirmed) {
          setSignOutIncomplete(false)
          return
        }
        if (!fencePersisted && !sessionAbsent) {
          // Browser storage could not record the logout fence, so the local sign-out
          // outlives only this page. The login screen says so and offers a retry.
          // When the edge reports that no session reached it, this browser holds no
          // Profile cookie any more, so the unconfirmed-revocation notice below applies.
          setSignOutIncomplete(true)
          return
        }
        setSignOutIncomplete(false)
        showToast(UNCONFIRMED_REVOCATION_MESSAGE, { tone: 'error', durationMs: 7000 })
      },
      () => {
        if (!settle()) return
        showToast(UNCONFIRMED_REVOCATION_MESSAGE, { tone: 'error', durationMs: 7000 })
      }
    )
  }, [showToast])

  const retrySignOut = useCallback(() => {
    // One sign-out request at a time: two requests could answer in either order.
    if (pendingRevocationRef.current) return
    requestRevocation()
  }, [requestRevocation])

  const logout = useCallback(() => {
    authCheckSequenceRef.current += 1
    sessionExpiredHandledRef.current = false
    resetProfileAccessCache(authState.me?.id)
    clearToken()
    setSignOutIncomplete(false)
    setAuthState({ isLoggedIn: false, isLoading: false, me: null })
    requestRevocation()
  }, [authState.me?.id, requestRevocation])

  const value = useMemo(
    () => ({
      authState,
      login,
      logout,
      checkAuth,
      signOutIncomplete,
      signOutPending,
      retrySignOut,
    }),
    [authState, checkAuth, login, logout, signOutIncomplete, signOutPending, retrySignOut]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
