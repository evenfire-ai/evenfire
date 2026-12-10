import { useState } from 'react'
import { Button } from '@components/Common'
import { BROWSER_SIGN_IN_COPY } from '@constants/browserSignIn'
import googleLogo from './brand/google.png'
import microsoftLogo from './brand/microsoft.svg'
import oktaLogo from './brand/okta.svg'
import teamsLogo from './brand/teams.svg'
import type { BrowserSignInPanelProps } from './types'

function providerLogo(label: string): string | undefined {
  // Main's sign-in model exposes the display label as its only provider metadata.
  switch (label.trim().toLowerCase()) {
    case 'google':
    case 'google workspace':
      return googleLogo
    case 'microsoft':
    case 'microsoft entra':
    case 'microsoft entra id':
      return microsoftLogo
    case 'microsoft teams':
    case 'teams':
      return teamsLogo
    case 'okta':
      return oktaLogo
  }
}

/**
 * "Continue with <label>" and the browser sign-in's progress (design §10.1, D14).
 *
 * While the attempt waits, the person finishes in the browser and may cancel; the button stays
 * usable, so a new start replaces an attempt whose page was closed. While it redeems, main is
 * installing a session the server has already issued, which Cancel cannot stop (D10): the
 * button is disabled, Cancel is hidden and "Finishing sign-in…" shows.
 *
 * Cancel is disabled while its call is in flight. The controller shows a cancel that did not
 * reach main (Task 12 review M4).
 */
export function BrowserSignInPanel({
  label,
  showStart,
  view,
  startDisabled,
  onStart,
  onCancel,
}: BrowserSignInPanelProps) {
  const redeeming = view.phase === 'redeeming'
  const [cancelling, setCancelling] = useState(false)
  const handleCancel = () => {
    setCancelling(true)
    // The controller's cancel never rejects: it logs and shows a failure itself.
    void onCancel().finally(() => setCancelling(false))
  }
  if (!showStart && view.phase === 'idle') return null
  const logo = providerLogo(label)
  return (
    <div className="auth-form-stack">
      {showStart ? (
        <Button block disabled={startDisabled || redeeming} onClick={onStart}>
          {logo ? (
            <span
              className={`auth-provider-logo-frame${logo === googleLogo ? ' auth-provider-logo-frame--google' : ''}`}
            >
              <img
                className={`auth-provider-logo${logo === googleLogo ? ' auth-provider-logo--google' : ''}`}
                src={logo}
                alt=""
                width={logo === googleLogo ? 14 : 18}
                height={logo === googleLogo ? 14 : 18}
              />
            </span>
          ) : null}
          {BROWSER_SIGN_IN_COPY.continueWith(label)}
        </Button>
      ) : null}
      {view.phase === 'waiting' ? (
        <>
          <p className="auth-flow-card__copy" role="status">
            {BROWSER_SIGN_IN_COPY.waiting}
          </p>
          <Button
            block
            size="sm"
            variant="soft"
            color="neutral"
            disabled={cancelling}
            onClick={handleCancel}
          >
            {BROWSER_SIGN_IN_COPY.cancel}
          </Button>
        </>
      ) : null}
      {redeeming ? (
        <p className="auth-flow-card__copy" role="status">
          <span className="auth-button-loading">
            <span className="auth-button-spinner" aria-hidden="true" />
            {BROWSER_SIGN_IN_COPY.redeeming}
          </span>
        </p>
      ) : null}
    </div>
  )
}
