'use client'

import type { FormEvent } from 'react'
import { useEffect, useState } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { useAuth } from '@components/AuthContext'
import { Button } from '@components/Button'
import { OidcButtonContent } from '@components/OidcButtonContent'
import { TextInput } from '@components/TextInput'
import { PROFILE_ROUTES } from '@constants/routes'
import { getOidcSignInMethod } from '@lib/api'
import { submitSessionForm, usePendingSessionForm } from '@lib/sessionForms'
import type { OidcSignInMethod } from '@/app/types/api'
import type { LoginPanelProps } from './types'

export function LoginPanel({
  description = 'Sign in with your Evenfire account credentials.',
  returnTo,
}: LoginPanelProps) {
  const { login, signOutIncomplete, signOutPending, retrySignOut } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const pendingForm = usePendingSessionForm()
  const isSubmitting = pendingForm !== null
  const [oidcMethod, setOidcMethod] = useState<OidcSignInMethod | null>()
  const [passwordSelected, setPasswordSelected] = useState<boolean>()
  const showPasswordForm = passwordSelected === true || oidcMethod === null
  const forgotPasswordHref = PROFILE_ROUTES.forgotPassword({
    email: email.trim().toLowerCase(),
  })

  useEffect(() => {
    const queryEmail = new URLSearchParams(window.location.search).get('email')
    if (queryEmail) setEmail(queryEmail.trim().toLowerCase())
  }, [])

  useEffect(() => {
    let cancelled = false
    void getOidcSignInMethod().then(method => {
      if (!cancelled) setOidcMethod(method)
    })
    return () => {
      cancelled = true
    }
  }, [])

  function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitSessionForm('sign-in', async () => {
      setError('')
      try {
        await login(email.trim().toLowerCase(), password)
        setPassword('')
      } catch (nextError) {
        setError(nextError instanceof Error ? nextError.message : 'Login failed')
      }
    })
  }

  return (
    <main className="cu-app cu-app--auth">
      <div className="cu-card cu-card--auth">
        <div className="cu-card__body">
          <div className="cu-login-brand">
            <Image
              className="cu-sidebar__brand-mark"
              src="/brand/logo.svg"
              alt=""
              width={44}
              height={44}
              aria-hidden="true"
            />
            <div className="cu-sidebar__brand-copy">
              <h1 className="cu-sidebar__title">Evenfire</h1>
              <p className="cu-sidebar__subtitle">Profile Portal</p>
            </div>
          </div>
          <p className="cu-code-hint">{description}</p>
          {showPasswordForm ? (
            <>
              <form onSubmit={handleLogin}>
                <div className="cu-field">
                  <label htmlFor="profile-login-email">Email</label>
                  <TextInput
                    id="profile-login-email"
                    type="email"
                    value={email}
                    onChange={event => setEmail(event.target.value)}
                    autoComplete="username"
                    autoFocus={passwordSelected}
                    required
                  />
                </div>
                <div className="cu-field">
                  <label htmlFor="profile-login-password">Password</label>
                  <TextInput
                    id="profile-login-password"
                    type="password"
                    value={password}
                    onChange={event => setPassword(event.target.value)}
                    autoComplete="current-password"
                    required
                  />
                </div>
                <Button
                  type="submit"
                  className="cu-btn--block"
                  disabled={isSubmitting || !email.trim() || !password}
                >
                  {pendingForm === 'sign-in' ? 'Signing in...' : 'Sign in'}
                </Button>
              </form>
              <div className="cu-auth-password-actions">
                <Link className="text-link" href={forgotPasswordHref}>
                  Forgot password
                </Link>
                {oidcMethod !== null ? (
                  <Button
                    variant="ghost"
                    disabled={isSubmitting}
                    onClick={() => setPasswordSelected(false)}
                  >
                    Back
                  </Button>
                ) : null}
              </div>
            </>
          ) : (
            <>
              {oidcMethod ? (
                <form className="cu-auth-oidc-form" method="post" action={PROFILE_ROUTES.oidcStart}>
                  {returnTo ? <input type="hidden" name="returnTo" value={returnTo} /> : null}
                  <Button
                    type="submit"
                    className="cu-btn--block cu-oidc-button"
                    disabled={isSubmitting}
                  >
                    <OidcButtonContent label={oidcMethod.label} />
                  </Button>
                </form>
              ) : (
                <p className="cu-code-hint" role="status">
                  Loading sign-in options…
                </p>
              )}
              <Button
                variant="secondary"
                className="cu-btn--block cu-auth-oidc-form"
                autoFocus={passwordSelected === false}
                onClick={() => setPasswordSelected(true)}
              >
                Sign in with a password
              </Button>
            </>
          )}
        </div>
      </div>

      {signOutIncomplete ? (
        <div className="cu-banner cu-banner--error cu-login-error" role="alert">
          <p>
            Sign-out is not complete. The server could not confirm it, and this browser could not
            save the sign-out, so this session may come back after a reload or stay active in other
            Profile tabs.
          </p>
          <Button
            variant="secondary"
            onClick={retrySignOut}
            disabled={signOutPending || isSubmitting}
          >
            Retry sign-out
          </Button>
        </div>
      ) : null}

      {error ? <div className="cu-banner cu-banner--error cu-login-error">{error}</div> : null}
    </main>
  )
}
