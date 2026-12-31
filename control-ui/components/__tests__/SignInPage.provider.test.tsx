import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { OIDC_SIGN_IN_FAILURES, OIDC_SIGN_IN_REFUSALS } from '@constants/oidcSignIn'
import { setGlobalAuthErrorHandler } from '@lib/api'
import Page from '../../app/page'
import { recordedAnswer, toResponse } from '../../test/fixtures/oidcAdminSignIn'

const page = vi.hoisted(() => ({ search: '', login: vi.fn(), replace: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: page.replace }),
  useSearchParams: () => new URLSearchParams(page.search),
}))

vi.mock('@components/AuthContext', () => ({
  useAuth: () => ({ authState: { isLoggedIn: false, isLoading: false }, login: page.login }),
}))

const CONFIGURATION = '/control-api/api/v1/admin/auth/oidc/configuration'
// Built in control-api/src/routes/admin/auth.ts. The provider is offered with either accounts.
const CAPABILITIES = '/control-api/api/v1/admin/auth/capabilities'
const LEGACY = { identityMode: 'legacy', setup: 'done' }
const label = recordedAnswer('configuration ready').body.displayLabel as string

function controlApi(answer: () => Response) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async input =>
      String(input).includes(CAPABILITIES) ? new Response(JSON.stringify(LEGACY)) : answer()
    )
}

const provider = () => screen.queryByRole('button', { name: /^Continue with/ })

/** Renders the page, and waits until the answer about the configuration has had its effect. */
async function open(answer: () => Response, search = '') {
  page.search = search
  const fetched = controlApi(answer)
  render(<Page />)
  await waitFor(() => expect(fetched).toHaveBeenCalledTimes(2))
  expect(String(fetched.mock.calls[1]![0])).toContain(CONFIGURATION)
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function expectPasswordForm() {
  expect(screen.getByLabelText('Username or email')).toBeInTheDocument()
  expect(screen.getByLabelText('Password')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Forgot my password' })).toBeInTheDocument()
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the sign-in page', () => {
  it('has one button with the name of the provider when the sign-in is ready', async () => {
    await open(() => toResponse(recordedAnswer('configuration ready')))
    const button = await screen.findByRole('button', { name: `Continue with ${label}` })
    // A form that is posted: the browser follows the answer to the provider.
    const form = button.closest('form')!
    expect(button).toHaveAttribute('type', 'submit')
    expect(form).toHaveAttribute('method', 'post')
    expect(form).toHaveAttribute('action', '/api/oidc/start')
    expect(form.querySelector('input')).toBeNull()
    expectPasswordForm()
  })

  it.each<[string, () => Response]>([
    ['is not ready', () => toResponse(recordedAnswer('configuration not-ready'))],
    [
      'is not ready but has a name',
      () => {
        const ready = recordedAnswer('configuration ready')
        return toResponse({ ...ready, body: { ...ready.body, ready: false } })
      },
    ],
    [
      'has no name',
      () => toResponse({ ...recordedAnswer('configuration ready'), body: { ready: true } }),
    ],
    ['fails', () => toResponse(recordedAnswer('complete authority-unverifiable'))],
    ['is closed to this page', () => new Response('{"error":"Unauthorized"}', { status: 401 })],
    ['cannot be read', () => new Response('<html>')],
    [
      'has no answer',
      () => {
        throw new TypeError('fixture outage')
      },
    ],
  ])('works as before when the configuration %s', async (_what, answer) => {
    const sessionExpired = vi.fn()
    setGlobalAuthErrorHandler(sessionExpired)
    await open(answer)
    expect(provider()).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expectPasswordForm()
    expect(sessionExpired).not.toHaveBeenCalled()
    expect(page.replace).not.toHaveBeenCalled()
  })

  it('says why there was no sign-in, with or without the button', async () => {
    const [refusals, failures] = [OIDC_SIGN_IN_REFUSALS, OIDC_SIGN_IN_FAILURES].map(Object.entries)
    // One code has one text, wherever it comes from.
    expect(new Set([...refusals!, ...failures!].map(([code]) => code)).size).toBe(
      refusals!.length + failures!.length
    )
    for (const [reason, text] of [...refusals!, ...failures!]) {
      await open(() => toResponse(recordedAnswer('configuration ready')), `refused=${reason}`)
      expect(screen.getByRole('alert'), reason).toHaveTextContent(text)
      expect(provider(), reason).not.toBeNull()
      cleanup()
      vi.restoreAllMocks()
    }
    await open(() => toResponse(recordedAnswer('configuration not-ready')), 'refused=no_account')
    expect(screen.getByRole('alert')).toHaveTextContent(OIDC_SIGN_IN_REFUSALS.no_account)
  })

  it.each(['<b>Call 555</b>', 'constructor', ''])('shows no other text (%s)', async refused => {
    await open(
      () => toResponse(recordedAnswer('configuration ready')),
      `refused=${encodeURIComponent(refused)}`
    )
    expect(provider()).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    if (refused) expect(document.body.textContent).not.toContain(refused)
  })
})
