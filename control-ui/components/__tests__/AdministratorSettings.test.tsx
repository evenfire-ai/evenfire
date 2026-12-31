import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AdminBridgeAlerts } from '../AdminBridgeAlerts'
import { AuthProvider } from '../AuthContext'
import { ControlSettingsPanel } from '../ControlSettingsPanel'
import { ThemeProvider } from '../ThemeContext'
import { ToastProvider } from '../Toast'

const replace = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => {
  const router = { replace, push: vi.fn() }
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams() }
})

// The answers are built in control-api/src/routes/admin: controlAdmins.ts (settings) and
// auth.ts (/admin/auth/me), and in middleware/passwordLoginAdmission.ts (429, 503).
type Answer = { status: number; body: unknown } | 'lost'
const answer = (status: number, body: unknown): Answer => ({ status, body })
const EMAIL = 'admin@example.test'
const ACCOUNT = {
  id: 'fixture-administrator',
  username: EMAIL,
  email: EMAIL,
  name: 'Fixture Administrator',
  role: 'admin',
}
const { name: _name, ...OLD_ACCOUNT } = { ...ACCOUNT, username: 'fixture-operator' }
const SESSION = 'GET /admin/auth/me'
const ME = 'GET /admin/settings/me'
const BRIDGE = 'GET /admin/settings/bridge-status'
const CHANGE = 'POST /admin/settings/password'
const NEW_ADDRESS = 'POST /admin/settings/email-change'
const UNVERIFIABLE = answer(503, { error: 'authority_unverifiable', correlationId: 'fixture' })

let replies: Record<string, Answer | Promise<Answer>>
let sent: { request: string; body: unknown }[]

function signedInAs(me: typeof ACCOUNT | typeof OLD_ACCOUNT) {
  replies[SESSION] = answer(200, { me })
  replies[ME] = answer(200, { me: { ...me, pendingEmailChange: null } })
}

beforeEach(() => {
  replace.mockClear()
  sent = []
  replies = {
    [BRIDGE]: answer(200, {
      admin: { ...OLD_ACCOUNT, emailConfirmed: true, pendingEmailChange: null },
      member: null,
    }),
    'POST /admin/auth/logout': answer(200, { ok: true }),
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = `${init?.method ?? 'GET'} ${String(input).replace(/^.*\/api\/v1/, '')}`
      sent.push({ request, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const reply = await replies[request]
      if (!reply) throw new Error(`unexpected request: ${request}`)
      if (reply === 'lost') throw new TypeError('Failed to fetch')
      return Response.json(reply.body, { status: reply.status })
    })
  )
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

function open(page: React.ReactNode) {
  render(
    <ToastProvider>
      <ThemeProvider>
        <AuthProvider>{page}</AuthProvider>
      </ThemeProvider>
    </ToastProvider>
  )
}

async function changePassword() {
  fireEvent.click(await screen.findByRole('button', { name: 'Change password' }))
  const type = (label: RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
  type(/^Current password/, 'fixture-current')
  type(/^New password/, 'fixture-password')
  type(/^Confirm new password/, 'fixture-password')
  fireEvent.click(screen.getByRole('button', { name: 'Save password' }))
}

describe('the settings of an administrator with a unified account', () => {
  beforeEach(() => signedInAs(ACCOUNT))

  it('have a name and an address, and no username to change', async () => {
    window.localStorage.setItem('control-admin-bridge-alert:fixture:member:dismissed', 'true')
    open(<ControlSettingsPanel />)
    expect(await screen.findByText('Fixture Administrator')).toBeInTheDocument()
    expect(screen.getByText(EMAIL)).toBeInTheDocument()
    expect(screen.queryByText('Username')).toBeNull()
    // The one of the address.
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1)
    // It would bring back alerts that nobody gets any more.
    expect(screen.queryByText('Reset Alerts')).toBeNull()
  })

  it('say what a new address and a new password change', async () => {
    open(<ControlSettingsPanel />)
    await screen.findByText('Fixture Administrator')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByText(/you sign in with the new address/)).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByTestId('dialog-backdrop'))
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect(screen.getByText(/for Control UI, Profile UI and the Desktop App/)).toBeInTheDocument()
  })

  it('change the password and lead to the sign-in', async () => {
    replies[CHANGE] = answer(200, { updated: true })
    open(<ControlSettingsPanel />)
    await screen.findByText('Fixture Administrator')
    await changePassword()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
    expect(sent.find(({ request }) => request === CHANGE)?.body).toEqual({
      currentPassword: 'fixture-current',
      newPassword: 'fixture-password',
    })
  })

  it.each([
    [
      answer(401, { error: 'current_password_invalid' }),
      'The current password is not correct. If your account has no password yet, log out and choose "Forgot my password".',
    ],
    [
      answer(400, { error: 'newPassword must be between 8 and 256 characters' }),
      'Password must be between 8 and 256 characters.',
    ],
    [
      answer(429, { error: 'rate_limited', retryAfterSeconds: 40 }),
      'Evenfire cannot check the password right now. Try again in 40 seconds.',
    ],
    [
      answer(503, { error: 'authority_unavailable', retryAfterSeconds: 2 }),
      'Evenfire cannot check passwords right now. Try again in 2 seconds.',
    ],
    [
      answer(503, { error: 'identity_busy', correlationId: 'fixture' }),
      'Nothing was changed. Someone else is changing the same accounts. Try again in a moment.',
    ],
    [
      UNVERIFIABLE,
      'Nothing was changed. Evenfire cannot verify right now who is an administrator. Try again in a moment.',
    ],
    [
      'lost' as const,
      'There was no answer in time, so the password may have changed. Log out and sign in with the new one. If that does not work, use the old one.',
    ],
  ])('stay open and say why the password was refused: %j', async (reply, text) => {
    replies[CHANGE] = reply
    open(<ControlSettingsPanel />)
    await screen.findByText('Fixture Administrator')
    await changePassword()
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()
  })

  it('know the kind of account also when the settings cannot be read', async () => {
    replies[ME] = answer(500, { error: 'Internal Server Error' })
    replies[CHANGE] = answer(401, { error: 'current_password_invalid' })
    open(<ControlSettingsPanel />)
    expect(await screen.findByText('Fixture Administrator')).toBeInTheDocument()
    expect(screen.queryByText('Username')).toBeNull()
    await changePassword()
    expect(await screen.findByText(/^The current password is not correct/)).toBeInTheDocument()
    expect(screen.queryByText('Session expired. Please sign in again.')).toBeNull()
  })

  it('offer no new password until the kind of account is known', async () => {
    const session = Promise.withResolvers<Answer>()
    replies[SESSION] = session.promise
    open(<ControlSettingsPanel />)
    await screen.findAllByText(EMAIL)
    const button = screen.getByRole('button', { name: 'Change password' })
    expect(button).toBeDisabled()
    session.resolve(answer(200, { me: ACCOUNT }))
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('say why no link was sent to a new address', async () => {
    replies[NEW_ADDRESS] = UNVERIFIABLE
    open(<ControlSettingsPanel />)
    await screen.findByText('Fixture Administrator')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'new@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation' }))
    const dialog = screen.getByRole('dialog', { name: 'Change email' })
    expect(
      await within(dialog).findByText(
        'Nothing was changed. Evenfire cannot verify right now who is an administrator. Try again in a moment.'
      )
    ).toBeInTheDocument()
    expect(sent.at(-1)).toEqual({ request: NEW_ADDRESS, body: { email: 'new@example.test' } })
  })

  it.each(['Unauthorized', 'admin_proof_stale'])(
    'lead to the sign-in when the session has ended (%s)',
    async error => {
      replies[CHANGE] = answer(401, { error })
      open(<ControlSettingsPanel />)
      await screen.findByText('Fixture Administrator')
      await changePassword()
      expect(await screen.findByText('Session expired. Please sign in again.')).toBeInTheDocument()
      expect(replace).toHaveBeenCalled()
    }
  )
})

describe('the alert about a missing account', () => {
  it('does not ask for one with a unified account', async () => {
    signedInAs(ACCOUNT)
    open(
      <>
        <AdminBridgeAlerts />
        <ControlSettingsPanel />
      </>
    )
    await screen.findByText('Fixture Administrator')
    expect(sent.map(({ request }) => request)).not.toContain(BRIDGE)
  })

  it('still asks with an old account', async () => {
    signedInAs(OLD_ACCOUNT)
    open(
      <>
        <AdminBridgeAlerts />
        <ControlSettingsPanel />
      </>
    )
    expect(await screen.findByText('Create Desktop App access')).toBeInTheDocument()
    expect(screen.getByText('fixture-operator')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(2)
  })
})
