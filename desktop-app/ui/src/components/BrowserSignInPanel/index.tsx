import { useState } from 'react'
import { Button, Flex, Spin, Typography } from 'antd'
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
    <Flex vertical gap="middle">
      {showStart ? (
        <Button block disabled={startDisabled || redeeming} htmlType="button" onClick={onStart}>
          {logo ? (
            <span className="auth-provider-logo-frame">
              <img className="auth-provider-logo" src={logo} alt="" width={18} height={18} />
            </span>
          ) : null}
          {BROWSER_SIGN_IN_COPY.continueWith(label)}
        </Button>
      ) : null}
      {view.phase === 'waiting' ? (
        <>
          <Typography.Paragraph role="status">{BROWSER_SIGN_IN_COPY.waiting}</Typography.Paragraph>
          <Button block size="small" htmlType="button" disabled={cancelling} onClick={handleCancel}>
            {BROWSER_SIGN_IN_COPY.cancel}
          </Button>
        </>
      ) : null}
      {redeeming ? (
        <Typography.Paragraph role="status">
          <Flex align="center" gap="small">
            <Spin aria-hidden="true" size="small" />
            {BROWSER_SIGN_IN_COPY.redeeming}
          </Flex>
        </Typography.Paragraph>
      ) : null}
    </Flex>
  )
}
