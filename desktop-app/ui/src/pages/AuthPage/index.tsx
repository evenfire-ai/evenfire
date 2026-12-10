import type { FormEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useAuthContext } from '@contexts/AuthContext'
import { Alert, Button, Card, Flex, Input, Spin, Typography } from 'antd'
import type { InputRef } from 'antd'
import { AuthBrand } from '@components/AuthBrand'
import { BrowserSignInPanel } from '@components/BrowserSignInPanel'
import { RuntimeConfigDock } from '@components/RuntimeConfigDock'
import { authCardBodyPadding, authCardWidth, authPageMinHeight } from '@constants/authLayout'
import { BROWSER_SIGN_IN_COPY } from '@constants/browserSignIn'

/**
 * Sign-in for a configured environment.
 *
 * A cold install never reaches this page — the unauthenticated branch renders
 * onboarding instead, so the invitation email form that used to
 * live here now belongs to the wizard's invited step. AuthPage has
 * exactly one mode again: sign in, plus the environment dock and its inline
 * add-environment form.
 *
 * How to sign in comes from main's login model for the bound environment
 * (design §10.1): "Continue with <label>", the password form, or both, and
 * otherwise a message with Retry and no form. The page reads the model each
 * time it shows.
 */
export function AuthPage() {
  const {
    booting,
    busy,
    email,
    password,
    isAuthenticated,
    runtimeConfigState,
    runtimeConfigSetupName,
    runtimeConfigSetupExternalRestApiBaseUrl,
    authTransitioning,
    backendSwitchHint,
    browserSignIn,
    loginScreen,
    refreshLoginMethods,
    setEmail,
    setPassword,
    setRuntimeConfigSetupName,
    setRuntimeConfigSetupExternalRestApiBaseUrl,
    setStatus,
    handlePasswordLogin,
    handleSwitchLoginBackend,
    handleSaveRuntimeConfig,
    handleStartBrowserSignIn,
    handleCancelBrowserSignIn,
  } = useAuthContext()

  // Main reads the methods each time the login screen shows (design §10.1). Nothing else reads
  // them on mount, so without this the model stays `loading`.
  useEffect(() => {
    refreshLoginMethods()
  }, [refreshLoginMethods])

  // While a browser sign-in redeems, main is installing a session the server already issued; a
  // password sign-in now would discard it (D14, G1-m7). A waiting one leaves the form usable
  // (decision 9).
  const redeeming = browserSignIn.phase === 'redeeming'
  const hasPasswordLoginCredentials = Boolean(email.trim()) && Boolean(password)
  const [runtimeSetupVisible, setRuntimeSetupVisible] = useState(false)
  const environmentKey = runtimeConfigState?.envKey
  const [passwordView, setPasswordView] = useState<{
    environmentKey: string | undefined
    selected?: boolean
  }>({ environmentKey })
  // Start each environment at its own available methods.
  if (passwordView.environmentKey !== environmentKey) setPasswordView({ environmentKey })
  const hasRuntimeSetupValues =
    Boolean(runtimeConfigSetupName.trim()) &&
    Boolean(runtimeConfigSetupExternalRestApiBaseUrl.trim())
  const [forgotPasswordBusy, setForgotPasswordBusy] = useState(false)
  const passwordInputRef = useRef<InputRef>(null)
  const loginStatusRef = useRef<HTMLSpanElement>(null)
  const loginAttemptRef = useRef(false)
  const loginTransitionStartedRef = useRef(false)
  // `authTransitioning` also holds while a browser sign-in redeems (decision 8), which is not a
  // password sign-in, so the submit says "Signing in..." only for the flows that set the flag
  // themselves (R-15).
  const passwordSigningIn = authTransitioning && !redeeming

  useEffect(() => {
    if (!loginAttemptRef.current) return
    if (busy && authTransitioning) {
      loginTransitionStartedRef.current = true
      loginStatusRef.current?.focus()
      return
    }
    if (busy || authTransitioning || !loginTransitionStartedRef.current) return

    loginAttemptRef.current = false
    loginTransitionStartedRef.current = false
    if (!isAuthenticated) passwordInputRef.current?.focus()
  }, [authTransitioning, busy, isAuthenticated])

  const handlePasswordSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!busy && !redeeming && hasPasswordLoginCredentials) {
      loginAttemptRef.current = true
      loginTransitionStartedRef.current = false
      handlePasswordLogin()
    }
  }

  const handleForgotPasswordClick = async () => {
    if (busy || forgotPasswordBusy) return
    setForgotPasswordBusy(true)
    try {
      await window.clerum.auth.openForgotPassword(email.trim().toLowerCase())
      setStatus('Password reset opened in your browser.', 'success')
    } catch {
      setStatus('Password reset could not be opened.', 'error')
    } finally {
      setForgotPasswordBusy(false)
    }
  }

  // Saving an environment and the backend switch change the binding, which would discard a
  // browser sign-in that redeems (R-38). The controller refuses both then (I-1); the page shows
  // it by disabling them on the widened flag, as the dock does.
  const environmentChangeBlocked = busy || authTransitioning

  const handleRuntimeSetupSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!environmentChangeBlocked && hasRuntimeSetupValues) {
      handleSaveRuntimeConfig().then(state => {
        if (state) setRuntimeSetupVisible(false)
      })
    }
  }

  const handleRuntimeSetupCancel = () => {
    setRuntimeSetupVisible(false)
  }

  const renderPasswordForm = (canGoBack: boolean) => (
    <form onSubmit={handlePasswordSubmit}>
      <Flex vertical gap="middle">
        <Flex vertical gap="small">
          <label htmlFor="email-input">Email</label>
          <Input
            id="email-input"
            autoFocus={canGoBack}
            type="email"
            placeholder="you@evenfire.com"
            value={email}
            disabled={redeeming}
            onChange={event => setEmail(event.target.value)}
          />
        </Flex>
        <Flex vertical gap="small">
          <label htmlFor="password-input">Password</label>
          <Input
            id="password-input"
            ref={passwordInputRef}
            type="password"
            placeholder="Your password"
            value={password}
            disabled={redeeming}
            onChange={event => setPassword(event.target.value)}
          />
        </Flex>
        <Button
          block
          disabled={!hasPasswordLoginCredentials || busy || redeeming}
          htmlType="submit"
          type={canGoBack ? 'default' : 'primary'}
        >
          {passwordSigningIn ? (
            <Flex align="center" gap="small" justify="center">
              <Spin aria-hidden="true" size="small" />
              <span>Signing in...</span>
            </Flex>
          ) : (
            'Sign in'
          )}
        </Button>
        {passwordSigningIn ? (
          <span
            ref={loginStatusRef}
            aria-live="polite"
            className="visually-hidden"
            role="status"
            tabIndex={-1}
          >
            Signing in...
          </span>
        ) : null}
        <Button
          type="link"
          htmlType="button"
          onClick={() => void handleForgotPasswordClick()}
          disabled={busy || forgotPasswordBusy}
        >
          <Typography.Text type="secondary">Forgot password</Typography.Text>
        </Button>
        {canGoBack ? (
          <Button
            block
            htmlType="button"
            disabled={busy}
            onClick={() => setPasswordView({ environmentKey, selected: false })}
          >
            Back
          </Button>
        ) : null}
        {backendSwitchHint ? (
          <Alert
            type="warning"
            description={
              <Flex vertical gap="small">
                Couldn’t reach <strong>{backendSwitchHint.activeLabel}</strong>. A local Evenfire
                looks like it’s running — switch to <strong>{backendSwitchHint.targetLabel}</strong>{' '}
                and retry?
                <Button
                  htmlType="button"
                  block
                  disabled={environmentChangeBlocked}
                  onClick={() => void handleSwitchLoginBackend()}
                >
                  {`Switch to ${backendSwitchHint.targetLabel} & retry`}
                </Button>
              </Flex>
            }
          />
        ) : null}
      </Flex>
    </form>
  )

  /** The login screen for main's model (design §10.1). */
  const renderLoginScreen = () => {
    switch (loginScreen.kind) {
      case 'loading':
        return (
          <Typography.Paragraph role="status">
            <Flex align="center" gap="small">
              <Spin aria-hidden="true" size="small" />
              {BROWSER_SIGN_IN_COPY.loadingMethods}
            </Flex>
          </Typography.Paragraph>
        )
      case 'misconfigured':
      case 'unreachable':
        // No form and no guess: Retry reads the methods again. Not while an auth action runs:
        // a binding change in flight (each sets `busy`) has moved the request epoch, and a read
        // sent then could apply the binding being left until the change's own read lands
        // (Task 13 review).
        return (
          <Flex vertical gap="middle">
            <Alert
              type={loginScreen.kind === 'misconfigured' ? 'error' : 'warning'}
              title={
                loginScreen.kind === 'misconfigured'
                  ? BROWSER_SIGN_IN_COPY.misconfigured
                  : BROWSER_SIGN_IN_COPY.unreachable
              }
            />
            <Button
              block
              disabled={busy || authTransitioning}
              onClick={() => void refreshLoginMethods()}
              htmlType="button"
              type="default"
            >
              {BROWSER_SIGN_IN_COPY.retry}
            </Button>
          </Flex>
        )
      case 'methods': {
        const { provider, password: passwordAllowed } = loginScreen
        const showPasswordForm = passwordAllowed && (!provider || passwordView.selected === true)
        return (
          <>
            {provider ? (
              <BrowserSignInPanel
                label={provider.label}
                showStart={!showPasswordForm}
                view={browserSignIn}
                startDisabled={booting || busy || authTransitioning}
                onStart={() => void handleStartBrowserSignIn()}
                onCancel={handleCancelBrowserSignIn}
              />
            ) : null}
            {showPasswordForm ? renderPasswordForm(provider !== null) : null}
            {provider && passwordAllowed && !showPasswordForm ? (
              <Button
                block
                htmlType="button"
                type="default"
                autoFocus={passwordView.selected === false}
                onClick={() => setPasswordView({ environmentKey, selected: true })}
              >
                {BROWSER_SIGN_IN_COPY.passwordOption}
              </Button>
            ) : null}
          </>
        )
      }
    }
  }

  return (
    <main className="auth-page">
      <Flex align="center" justify="center" style={{ minHeight: authPageMinHeight }}>
        <Card
          style={{ width: authCardWidth }}
          styles={{
            body: { paddingBlock: authCardBodyPadding, paddingInline: authCardBodyPadding / 2 },
          }}
        >
          <Flex vertical gap="large">
            <AuthBrand />

            {/* Sign-in stays content-sized. The fixed height belongs to the
            onboarding wizard, which needs it because its steps differ wildly
            in length; sign-in has one short form and reads better snug. */}
            {runtimeSetupVisible ? (
              <form onSubmit={handleRuntimeSetupSubmit}>
                <Flex vertical gap="large">
                  <Flex vertical gap="small">
                    <label htmlFor="runtime-config-name-input">Environment name</label>
                    <Input
                      id="runtime-config-name-input"
                      type="text"
                      placeholder="Production"
                      value={runtimeConfigSetupName}
                      onChange={event => setRuntimeConfigSetupName(event.target.value)}
                    />
                  </Flex>
                  <Flex vertical gap="small">
                    <label htmlFor="runtime-config-external-rest-api-input">
                      External REST API
                    </label>
                    <Input
                      id="runtime-config-external-rest-api-input"
                      type="url"
                      placeholder="https://example.com"
                      value={runtimeConfigSetupExternalRestApiBaseUrl}
                      onChange={event =>
                        setRuntimeConfigSetupExternalRestApiBaseUrl(event.target.value)
                      }
                    />
                  </Flex>
                  <Button
                    block
                    disabled={!hasRuntimeSetupValues || environmentChangeBlocked}
                    htmlType="submit"
                  >
                    Save environment
                  </Button>
                  <Button
                    type="link"
                    htmlType="button"
                    onClick={handleRuntimeSetupCancel}
                    disabled={busy}
                  >
                    Go back to login
                  </Button>
                </Flex>
              </form>
            ) : (
              renderLoginScreen()
            )}
          </Flex>
        </Card>
      </Flex>
      <RuntimeConfigDock onAddEnvironment={() => setRuntimeSetupVisible(true)} />
    </main>
  )
}
