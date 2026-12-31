import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import ConfirmControlAdminEmailPage from '../../app/admin-email-confirmations/[token]/page'
import ControlAdminPasswordResetPage from '../../app/admin-password-resets/[token]/page'

// It imports `server-only`, which exists only inside a Next build.
vi.mock('@lib/controlAdminCsrf', () => ({
  createControlAdminPasswordResetCsrfToken: () => 'fixture-csrf',
}))

// The answers are built in control-api/src/routes/admin/auth.ts
// (/admin/auth/control-admin-email-confirmations/complete) and http/errorHandler.ts (503).
const EMAIL = 'new-address@example.test'
const TOKEN = 'fixture-confirmation'
const done = (alreadyConfirmed: boolean) => ({
  status: 200,
  body: { completed: true, alreadyConfirmed, login: { username: EMAIL } },
})
const refused = (status: number, error: string) => ({ status, body: { error } })

let mode: { status: number; body: unknown }

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function openLink(answer: { status: number; body: unknown }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const { status, body } = String(input).endsWith('/capabilities') ? mode : answer
      return Response.json(body, { status })
    })
  )
  render(await ConfirmControlAdminEmailPage({ params: Promise.resolve({ token: TOKEN }) }))
}

const wayOn = () => screen.getByRole('link')

describe('the link that confirms a new address', () => {
  describe('with unified accounts', () => {
    beforeEach(() => {
      mode = { status: 200, body: { identityMode: 'canonical', setup: 'done' } }
    })

    it.each([
      [false, 'Email confirmed. Sign in with this address from now on.'],
      [true, 'Email already confirmed.'],
    ])('leads to the sign-in with that address (again: %s)', async (again, text) => {
      await openLink(done(again))
      expect(screen.getByText(text)).toBeInTheDocument()
      expect(wayOn()).toHaveTextContent('Go to sign in')
      expect(wayOn()).toHaveAttribute('href', `/?login=${encodeURIComponent(EMAIL)}`)
    })

    it.each([
      [refused(404, 'not_found'), 'This link is invalid or expired.'],
      [refused(400, 'invalid_confirmation'), 'This email confirmation link is invalid or expired.'],
      [refused(409, 'duplicate_email'), 'That email is already registered.'],
      [
        refused(503, 'identity_busy'),
        'Nothing was changed. Someone else is changing the same accounts. Try again in a moment.',
      ],
      [
        refused(503, 'authority_unverifiable'),
        'Nothing was changed. Evenfire cannot verify right now who is an administrator. Try again in a moment.',
      ],
      [refused(429, 'rate_limited'), 'Too many attempts. Try again later.'],
      [
        refused(503, 'member_registration_unavailable'),
        'We could not complete this request. Try again later.',
      ],
    ])('says why it did not work: %j', async (answer, text) => {
      await openLink(answer)
      expect(screen.getByText(text)).toBeInTheDocument()
      expect(wayOn()).toHaveAttribute('href', '/')
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(TOKEN)
    })
  })

  it.each([
    ['with old accounts', { status: 200, body: { identityMode: 'legacy', setup: 'done' } }, 0],
    // The answer of control-api/src/app.ts for a route that it does not have.
    ['with a control-api from before the unified accounts', refused(404, 'Not Found'), 0],
    ['when nobody can tell the accounts', refused(500, 'Internal Server Error'), 1],
    ['when a 404 has another reason', refused(404, 'not_found'), 1],
  ])('leads back to the settings %s, as before', async (_when, capabilities, warnings) => {
    mode = capabilities
    await openLink(done(false))
    expect(console.warn).toHaveBeenCalledTimes(warnings)
    expect(screen.getByText('Email confirmed.')).toBeInTheDocument()
    expect(wayOn()).toHaveTextContent('Return to settings')
    expect(wayOn()).toHaveAttribute('href', '/settings')
  })
})

it.each([
  [502, '<html><body>Bad Gateway</body></html>'],
  [503, ''],
  [404, '<html><body>Not Found</body></html>'],
])('a %i without JSON about the accounts is logged with its status', async (status, body) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/capabilities')
        ? new Response(body, { status })
        : Response.json(done(false).body)
    )
  )
  render(await ConfirmControlAdminEmailPage({ params: Promise.resolve({ token: TOKEN }) }))
  expect(wayOn()).toHaveTextContent('Return to settings')
  expect(vi.mocked(console.warn).mock.calls).toEqual([
    [expect.any(String), { reason: `the identity capabilities answered ${status}` }],
  ])
})

describe('the link that resets a password', () => {
  async function openReset({ status, body }: ReturnType<typeof refused>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(body, { status }))
    )
    render(
      await ControlAdminPasswordResetPage({
        params: Promise.resolve({ token: TOKEN }),
        searchParams: Promise.resolve({}),
      })
    )
  }

  it('says after the switch what to do instead, and leads there', async () => {
    // LegacyAdminAuthorityError of control-api/src/services/identity/authorityMode.ts
    await openReset(refused(503, 'legacy_accounts_closed'))
    expect(
      screen.getByText(
        'This link is no longer used. Choose "Forgot my password" on the sign-in page.'
      )
    ).toBeInTheDocument()
    expect(wayOn()).toHaveTextContent('Go to sign in')
    expect(wayOn()).toHaveAttribute('href', '/')
  })

  it('has no such way when it is only invalid, as before', async () => {
    await openReset(refused(400, 'invalid_password_reset'))
    expect(screen.getByText('This password reset link is invalid or expired.')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })
})
