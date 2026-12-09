'use client'

import type { FormEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import Image from 'next/image'
import { buildDesktopLoginErrorLink, parseDesktopLoginFragment } from '@clerum/desktop-app-links'
import { Button } from '@components/Button'
import { OidcButtonContent } from '@components/OidcButtonContent'
import { DESKTOP_SIGN_IN_COPY } from '@constants/oidc'
import { PROFILE_ROUTES } from '@constants/routes'
import { getOidcSignInMethod } from '@lib/api'
import { navigateToDesktopApp } from '@lib/desktopAppLinks'
import type { DesktopLoginPanelProps, DesktopLoginView } from './types'

/** Where the page keeps the fragment in its own history entry, for a reload or a Back. */
const SAVED_FRAGMENT_KEY = 'desktopLogin'

/** The fragment an earlier load of this tab kept in the history entry, or '' when there is none. */
function readSavedFragment(): string {
  const state: unknown = window.history.state
  if (typeof state !== 'object' || state === null) return ''
  const saved = (state as Record<string, unknown>)[SAVED_FRAGMENT_KEY]
  return typeof saved === 'string' ? saved : ''
}

/**
 * The page Evenfire Desktop opens as `/desktop-login#challenge=…&state=…`. The values travel
 * only in the fragment, which no browser sends to a server, so the panel reads them here with the
 * package's strict parser and posts exactly those two values to `/api/oidc/desktop-start`. Every
 * sign-in is a provider round trip: the panel never reads or sets the Profile session.
 *
 * Once read, the fragment is removed from the address bar, so the values don't stay on screen or
 * in a copied link while Desktop waits. A valid fragment is kept in this tab's history entry,
 * where a reload or a Back that misses the back/forward cache reads it again through the same
 * parser.
 */
export function DesktopLoginPanel(_props: DesktopLoginPanelProps) {
  const [view, setView] = useState<DesktopLoginView>({ kind: 'loading' })
  const [submitted, setSubmitted] = useState(false)
  // Refs, not state: StrictMode runs the mount effect twice in development, and a double-click
  // can submit again before a render disables the button. Each must still act only once.
  const unavailableFired = useRef(false)
  const submitting = useRef(false)

  useEffect(() => {
    function fireUnavailable(state: string) {
      if (unavailableFired.current) return
      unavailableFired.current = true
      navigateToDesktopApp(buildDesktopLoginErrorLink({ state, error: 'unavailable' }))
    }

    const hash = window.location.hash
    const fragment = parseDesktopLoginFragment(hash || readSavedFragment())
    if (hash) {
      // Only the page's own key: Next's patched replaceState copies its router keys itself, and
      // passes a call that already carries them straight through without updating its own URL.
      // The page hydrates after Next's router has installed that patch, so this call reaches it
      // (checked in a browser against a Next 16.4.6 production build).
      window.history.replaceState(
        fragment.valid ? { [SAVED_FRAGMENT_KEY]: hash } : {},
        '',
        window.location.pathname + window.location.search
      )
    }
    if (!fragment.valid) {
      setView({ kind: 'invalid' })
      // Only a single well-formed state may receive a link; otherwise Desktop's own deadline
      // and Cancel end its wait.
      if (fragment.state !== null) fireUnavailable(fragment.state)
      return
    }

    let cancelled = false
    void getOidcSignInMethod().then(method => {
      if (cancelled) return
      if (!method) {
        setView({ kind: 'unavailable' })
        fireUnavailable(fragment.state)
        return
      }
      setView({
        kind: 'ready',
        challenge: fragment.challenge,
        state: fragment.state,
        label: method.label,
      })
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    // Back from the provider can restore this page from the back/forward cache exactly as it was
    // left, Continue disabled. Pressing it again starts a new attempt, so a restore re-enables it.
    function enableAfterRestore(event: PageTransitionEvent) {
      if (!event.persisted) return
      submitting.current = false
      setSubmitted(false)
    }
    window.addEventListener('pageshow', enableAfterRestore)
    return () => window.removeEventListener('pageshow', enableAfterRestore)
  }, [])

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    if (submitting.current) {
      event.preventDefault()
      return
    }
    submitting.current = true
    setSubmitted(true)
  }

  const errorCopy =
    view.kind === 'invalid'
      ? DESKTOP_SIGN_IN_COPY.invalidLink
      : view.kind === 'unavailable'
        ? DESKTOP_SIGN_IN_COPY.unavailable
        : ''

  return (
    <main className="cu-app cu-app--auth">
      <div className="cu-card cu-card--auth">
        <div className="cu-card__body">
          <div className="cu-login-brand cu-login-brand--centered">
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
            </div>
          </div>
          <h2 className="page-title">{DESKTOP_SIGN_IN_COPY.pageTitle}</h2>
          {errorCopy ? (
            <div className="message message--error-plain" role="alert">
              {errorCopy}
            </div>
          ) : null}
          {view.kind === 'ready' ? (
            <>
              <p className="cu-code-hint">{DESKTOP_SIGN_IN_COPY.pageDescription}</p>
              {/* No name or value on the button: /api/oidc/desktop-start refuses any field but
                  these two. */}
              <form method="post" action={PROFILE_ROUTES.oidcDesktopStart} onSubmit={handleSubmit}>
                <input type="hidden" name="desktopChallenge" value={view.challenge} />
                <input type="hidden" name="desktopState" value={view.state} />
                <Button type="submit" className="cu-btn--block cu-oidc-button" disabled={submitted}>
                  <OidcButtonContent label={view.label} />
                </Button>
              </form>
            </>
          ) : null}
        </div>
      </div>
    </main>
  )
}
