'use client'

import { createContext, useContext, useState, useSyncExternalStore } from 'react'
import { useAuth } from '@components/AuthContext'
import { Button } from '@components/Button'
import { LoginPanel } from '@components/LoginPanel'
import type { AuthGateProps } from './types'

const AuthGateContext = createContext(false)
const subscribeToHydration = () => () => {}
const clientHydrationSnapshot = () => true
const serverHydrationSnapshot = () => false

export function AuthGate({ children, returnTo }: AuthGateProps) {
  const isInsideAuthGate = useContext(AuthGateContext)
  if (isInsideAuthGate) return <>{children}</>

  return <AuthGateBoundary returnTo={returnTo}>{children}</AuthGateBoundary>
}

function AuthGateBoundary({ children, returnTo }: AuthGateProps) {
  const { authState } = useAuth()
  // Auth can resolve above a deferred Suspense boundary before it hydrates.
  // Preserve the server loading shell for that first hydration render.
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    clientHydrationSnapshot,
    serverHydrationSnapshot
  )

  if (!hydrated || authState.isLoading) {
    return (
      <main className="cu-app cu-app--auth">
        <div className="cu-card cu-card--auth">
          <div className="cu-card__body">
            <div
              className="profile-skeleton"
              role="status"
              aria-label="Loading profile session"
              aria-busy="true"
            >
              <div className="profile-skeleton__row">
                <span className="profile-skeleton__line profile-skeleton__line--medium" />
                <span className="profile-skeleton__line" />
                <span className="profile-skeleton__line profile-skeleton__line--short" />
              </div>
            </div>
          </div>
        </div>
      </main>
    )
  }

  if (authState.isUnavailable) return <SessionUnavailable />

  if (!authState.isLoggedIn) {
    return <LoginPanel returnTo={returnTo} />
  }

  return <AuthGateContext.Provider value>{children}</AuthGateContext.Provider>
}

function SessionUnavailable() {
  const { checkAuth, logout } = useAuth()
  const [retrying, setRetrying] = useState(false)
  const [failedRetries, setFailedRetries] = useState(0)

  async function retry() {
    if (retrying) return
    setRetrying(true)
    const { status } = await checkAuth()
    setRetrying(false)
    if (status === 'unavailable') setFailedRetries(count => count + 1)
  }

  return (
    <main className="cu-app cu-app--auth">
      <div className="cu-card cu-card--auth">
        <div className="cu-card__body">
          {/* The text is the same after a failed retry; a new node makes screen readers say it. */}
          <div key={failedRetries} role="alert">
            <h1 className="page-title">Profile is temporarily unavailable</h1>
            <p className="cu-code-hint">
              We couldn&apos;t check your session. This doesn&apos;t sign you out. Try again in a
              moment.
            </p>
          </div>
          {/* Not `disabled`: the browser would take the focus away from whoever just pressed it. */}
          <Button className="cu-btn--block" onClick={() => void retry()} aria-disabled={retrying}>
            {retrying ? 'Trying again...' : 'Try again'}
          </Button>
          <Button variant="secondary" className="cu-btn--block cu-auth-oidc-form" onClick={logout}>
            Log out
          </Button>
        </div>
      </div>
    </main>
  )
}
