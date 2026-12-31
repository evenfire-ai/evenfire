'use client'

import React, { useEffect, useState } from 'react'
import { oidcSignInNotice } from '@constants/oidcSignIn'
import { CONTROL_ROUTES } from '@constants/routes'
import { getOidcSignInLabel } from '@lib/oidcSignIn'
import { Button } from '../ui'
import type { ProviderSignInProps } from './types'

/** The button for the identity provider, while it can be used, and why there was no sign-in. */
export function ProviderSignIn({ refused }: ProviderSignInProps) {
  const [label, setLabel] = useState<string | null>(null)
  const notice = oidcSignInNotice(refused)

  useEffect(() => {
    let mounted = true
    getOidcSignInLabel().then(
      nextLabel => {
        if (mounted) setLabel(nextLabel)
      },
      () => {
        // Without an answer the page is what it is without a provider: the form for the
        // password works, and an error about another way to sign in would only confuse.
      }
    )
    return () => {
      mounted = false
    }
  }, [])

  return (
    <>
      {notice ? (
        <div className="cu-banner cu-banner--error" role="alert">
          {notice}
        </div>
      ) : null}
      {label ? (
        <form method="post" action={CONTROL_ROUTES.oidcSignInStart}>
          <Button type="submit" block>
            Continue with {label}
          </Button>
        </form>
      ) : null}
    </>
  )
}
