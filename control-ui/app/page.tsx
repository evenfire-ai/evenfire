'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import Image from 'next/image'
import { useRouter, useSearchParams } from 'next/navigation'
import { useAuth } from '@components/AuthContext'
import { FirstSetup } from '@components/FirstSetup'
import { LoadingScreen } from '@components/LoadingScreen'
import { ProviderSignIn } from '@components/ProviderSignIn'
import { SignInUnavailable } from '@components/SignInUnavailable'
import { CONTROL_ROUTES } from '@constants/routes'
import {
  SETUP_DONE,
  SETUP_DONE_BEFORE,
  SIGN_IN_CHANGED,
  passwordResetErrorText,
  signInErrorText,
} from '@lib/administratorSignInErrors'
import { requestControlAdminPasswordReset } from '@lib/api'
import { sanitizeControlUiReturnPath } from '@lib/authRedirect'
import { useIdentityCapabilities } from '@lib/hooks/useIdentityCapabilities'
import {
  type IdentityCapabilities,
  saysIdentityCapabilitiesChanged,
} from '@lib/identityCapabilities'

function PageContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { authState, checkAuth, login } = useAuth()
  const { capabilities: answered, failed, loading, reload } = useIdentityCapabilities()
  const [lastKnown, setLastKnown] = useState<IdentityCapabilities | null>(null)
  const capabilities = answered ?? lastKnown
  // With unified accounts an administrator is a member, who has an address and no username.
  const unified = capabilities?.identityMode === 'canonical'
  const [error, setError] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [isSubmittingLogin, setIsSubmittingLogin] = useState(false)
  const [authMode, setAuthMode] = useState<'login' | 'forgot-password'>('login')
  const [resetLogin, setResetLogin] = useState('')
  const [resetMessage, setResetMessage] = useState('')
  const [isSubmittingReset, setIsSubmittingReset] = useState(false)
  const [setupNotice, setSetupNotice] = useState<string | null>(null)
  const nextPath = useMemo(
    () => sanitizeControlUiReturnPath(searchParams.get('next')),
    [searchParams]
  )

  useEffect(() => {
    if (authState.isLoggedIn && !authState.isLoading) {
      router.replace(nextPath || CONTROL_ROUTES.agents.root)
    }
  }, [authState.isLoggedIn, authState.isLoading, nextPath, router])

  // Whatever was said before belongs to a form that is no longer there.
  const shownMode = useRef(capabilities?.identityMode)
  useEffect(() => {
    const mode = capabilities?.identityMode
    if (mode !== 'legacy' && mode !== 'canonical') return
    if (shownMode.current && shownMode.current !== mode) {
      setError(SIGN_IN_CHANGED)
      setResetMessage('')
    }
    shownMode.current = mode
  }, [capabilities?.identityMode])

  useEffect(() => {
    const loginParam = searchParams.get('login')
    if (!authState.isLoggedIn && loginParam && !username) {
      setUsername(loginParam)
    }
  }, [authState.isLoggedIn, searchParams, username])

  // From a refusal that says so until control-api has answered which form is right.
  const formIsWrong = useRef(false)
  useEffect(() => {
    formIsWrong.current = false
  }, [answered])

  /** For when the form is no longer right. It goes when nobody answers which one is. */
  function readModeAgain() {
    formIsWrong.current = true
    setLastKnown(null)
    reload()
  }

  /** For when nothing says that the form is wrong. It stays when nobody answers. */
  function makeSureOfMode() {
    if (!formIsWrong.current) setLastKnown(capabilities)
    reload()
  }

  // Read when an answer comes: the form can have become another one since it was sent.
  const showsUnified = () => shownMode.current === 'canonical'

  /** The old form shows the answer itself, except for the codes that came with unified accounts. */
  function showRefusal(refusal: unknown, textOf: (refusal: unknown) => string, fallback: string) {
    const mayHaveChanged = saysIdentityCapabilitiesChanged(refusal)
    if (mayHaveChanged || showsUnified()) setError(textOf(refusal))
    else setError(refusal instanceof Error ? refusal.message : fallback)
    if (mayHaveChanged) readModeAgain()
  }

  function leaveSetup(email: string, notice: string) {
    setUsername(email)
    setSetupNotice(notice)
    setError('')
  }

  async function handleLogin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setIsSubmittingLogin(true)
    setError('')
    try {
      await login(username.trim(), password)
      setPassword('')
    } catch (nextError) {
      showRefusal(nextError, signInErrorText, 'Login failed')
      // This page may be from before the switch. Then a username and the password of the old
      // account are refused like a wrong password.
      if (!showsUnified() && (nextError as { status?: number }).status === 401) makeSureOfMode()
    } finally {
      setIsSubmittingLogin(false)
    }
  }

  async function handlePasswordResetRequest(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setIsSubmittingReset(true)
    setError('')
    setResetMessage('')
    try {
      await requestControlAdminPasswordReset(resetLogin.trim())
      // A username is accepted after the switch too, and no link is sent.
      if (!showsUnified()) makeSureOfMode()
      setResetMessage(
        showsUnified()
          ? 'If an Evenfire account has this email address, a reset link will be sent. It opens Profile UI. Set the new password there, then sign in here with it.'
          : 'If that admin has a registered email, a reset link will be sent.'
      )
    } catch (nextError) {
      showRefusal(nextError, passwordResetErrorText, 'Failed to request password reset')
    } finally {
      setIsSubmittingReset(false)
    }
  }

  if (authState.isLoading || authState.isLoggedIn || (!capabilities && !failed)) {
    return <LoadingScreen />
  }

  if (!capabilities || capabilities.identityMode === 'unavailable') {
    return (
      <SignInUnavailable
        answered={Boolean(capabilities)}
        checking={loading}
        onRetry={() => {
          setError('')
          readModeAgain()
        }}
      />
    )
  }

  if (unified && capabilities.setup === 'pending') {
    return (
      <FirstSetup
        onDone={async email => {
          leaveSetup(email, SETUP_DONE)
          // The session leads on from here. Without one, the sign-in follows the setup.
          await checkAuth()
          readModeAgain()
        }}
        onDoneBefore={() => {
          // No address: this request created no account for the one that was typed.
          leaveSetup('', SETUP_DONE_BEFORE)
          readModeAgain()
        }}
        onRecheck={email => {
          leaveSetup(email, SETUP_DONE)
          readModeAgain()
        }}
      />
    )
  }

  return (
    <main className="cu-app cu-app--auth">
      <div className="cu-card cu-card--auth">
        <div className="cu-card__body">
          <div className="cu-login-brand">
            <Image
              className="cu-sidebar__brand-mark cu-sidebar__brand-mark--light"
              src="/brand/logotype-light.svg"
              alt=""
              width={184}
              height={44}
              aria-hidden="true"
            />
            <Image
              className="cu-sidebar__brand-mark cu-sidebar__brand-mark--dark"
              src="/brand/logotype-dark.svg"
              alt="Evenfire"
              width={184}
              height={44}
            />
          </div>
          {authMode === 'login' ? (
            <>
              <p className="cu-code-hint">
                {unified
                  ? 'Sign in with the email address and password of your Evenfire account.'
                  : 'Sign in with your configured operator account.'}
              </p>
              {setupNotice ? (
                <div
                  className={`cu-banner cu-banner--${setupNotice === SETUP_DONE ? 'info' : 'warning'}`}
                  role={setupNotice === SETUP_DONE ? 'status' : 'alert'}
                >
                  {setupNotice}
                </div>
              ) : null}
              <form onSubmit={handleLogin}>
                <div className="cu-field">
                  <label htmlFor="cu-login-user">{unified ? 'Email' : 'Username or email'}</label>
                  <input
                    id="cu-login-user"
                    className="cu-input"
                    type={unified ? 'email' : undefined}
                    value={username}
                    onChange={event => setUsername(event.target.value)}
                    autoComplete="username"
                    required
                  />
                </div>
                <div className="cu-field">
                  <label htmlFor="cu-login-pass">Password</label>
                  <input
                    id="cu-login-pass"
                    className="cu-input"
                    type="password"
                    value={password}
                    onChange={event => setPassword(event.target.value)}
                    autoComplete="current-password"
                    required
                  />
                </div>
                <button
                  type="submit"
                  className="cu-btn cu-btn--primary cu-btn--block cu-login-submit"
                  disabled={isSubmittingLogin || !username.trim() || !password}
                >
                  {isSubmittingLogin ? 'Signing in...' : 'Sign in'}
                </button>
              </form>
              <button
                type="button"
                className="cu-link cu-auth-secondary-link"
                onClick={() => {
                  setAuthMode('forgot-password')
                  setResetLogin(username)
                  setResetMessage('')
                  setError('')
                }}
              >
                Forgot my password
              </button>
              <ProviderSignIn refused={searchParams.get('refused')} />
            </>
          ) : (
            <>
              <p className="cu-code-hint">
                {unified
                  ? 'Send a password reset link to your email address. It opens Profile UI, and the new password is for your whole Evenfire account.'
                  : 'Send a password reset link to your admin email.'}
              </p>
              <form onSubmit={handlePasswordResetRequest}>
                <div className="cu-field">
                  <label htmlFor="cu-reset-user">{unified ? 'Email' : 'Username or email'}</label>
                  <input
                    id="cu-reset-user"
                    className="cu-input"
                    type={unified ? 'email' : undefined}
                    value={resetLogin}
                    onChange={event => setResetLogin(event.target.value)}
                    autoComplete="username"
                    required
                  />
                </div>
                <button
                  type="submit"
                  className="cu-btn cu-btn--primary cu-btn--block cu-login-submit"
                  disabled={isSubmittingReset || !resetLogin.trim()}
                >
                  {isSubmittingReset ? 'Sending reset link...' : 'Send reset link'}
                </button>
              </form>
              <button
                type="button"
                className="cu-link cu-auth-secondary-link"
                onClick={() => {
                  setAuthMode('login')
                  setResetMessage('')
                  setError('')
                }}
              >
                Back to sign in
              </button>
              {resetMessage ? (
                <div className="cu-banner cu-banner--info">{resetMessage}</div>
              ) : null}
            </>
          )}
        </div>
      </div>

      {error ? (
        <div className="cu-banner cu-banner--error" role={unified ? 'alert' : undefined}>
          {error}
        </div>
      ) : null}
    </main>
  )
}

export default function Page() {
  return (
    <React.Suspense fallback={<LoadingScreen />}>
      <PageContent />
    </React.Suspense>
  )
}
