import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { InvitationPreview } from '@/app/types/api'
import ForgotPasswordPage from '../../forgot-password/page'
import { InvitationClient } from '../../invitations/[token]/InvitationClient'
import { SettingsContent } from '../../settings/SettingsContent'
import {
  type Answer,
  ME_FAILURES,
  PAGE_USER,
  type Step,
  edge,
  held,
  lists,
  loginAnswer,
  network,
  openApp,
  resetBrowser,
  sentTo,
  settle,
} from './__fixtures__/profileSessionRig'
import { installWebLocks } from './__fixtures__/webLocks'

const nav = vi.hoisted(() => ({ path: '/settings', replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({
  usePathname: () => nav.path,
  useRouter: () => nav,
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}))

const LOGIN = 'POST /auth/password-login'
const LOGOUT = 'POST /auth/logout'
const TOO_LONG = 'The server took too long to respond. Try again.'
const over = [edge('meSessionEnded'), edge('meSessionEnded'), edge('meSessionEnded')]
const badPassword: Answer = { status: 401, body: { error: 'invalid_credentials' } }

const originalFetch = globalThis.fetch
let locks: ReturnType<typeof installWebLocks>
beforeEach(() => {
  locks = installWebLocks()
  resetBrowser()
  nav.path = '/settings'
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  locks.remove()
  globalThis.fetch = originalFetch
})

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const logins = () => sentTo('POST', '/auth/password-login').length
const logouts = () => sentTo('POST', '/auth/logout').length
const inside = () => screen.queryAllByText(PAGE_USER.email).length > 0

type App = ReturnType<typeof openApp>
async function go(app: App, path: string, page: ReactNode) {
  nav.path = path
  app.goTo(page)
  await settle()
}

async function openSettings(routes: Record<string, Step[]>) {
  network(routes)
  const app = openApp(<SettingsContent />)
  await settle()
  return app
}

function fillLogin() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: PAGE_USER.email } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
}
/** As the Enter key does, which asks no button. */
const submitLogin = () => fireEvent.submit(screen.getByLabelText('Password').closest('form')!)

describe('signing in', () => {
  it.each<[string, Step]>([['a 401', edge('meSessionEnded')], ...ME_FAILURES])(
    'enters as who signed in when /me then gives %s, and leaves the lock free',
    async (_name, me) => {
      await openSettings({
        'GET /me': [...over, me, edge('me'), edge('meSessionEnded'), edge('me')],
        'POST /auth/session/renew': [edge('renewRefused'), edge('renewed')],
        [LOGIN]: [loginAnswer(PAGE_USER)],
        'PUT /me/profile': [lists.ended, edge('profileSaved')],
      })
      fillLogin()
      click('Sign in')
      await settle()
      expect(inside()).toBe(true)
      expect(sentTo('POST', '/auth/session/renew')).toHaveLength(1)

      click('Edit')
      const dialog = within(await screen.findByRole('dialog', { name: 'Edit profile' }))
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
      await settle()
      expect(sentTo('POST', '/auth/session/renew')).toHaveLength(2)
      expect(screen.getByText('Profile settings saved.')).toBeInTheDocument()
    }
  )

  it('asks to load the page again when the server no longer signs in a page like it', async () => {
    await openSettings({ 'GET /me': over, [LOGIN]: [edge('loginOutOfDate')] })
    fillLogin()
    click('Sign in')
    await settle()
    expect(
      screen.getByText(
        "This page can't sign you in because it's out of date. Reload it and try again."
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/426|upgrade_required/)).toBeNull()
    expect(button('Sign in')).toBeEnabled()
  })

  it.each<[string, Answer, boolean]>([
    ['enters', loginAnswer(PAGE_USER), true],
    ['fails', badPassword, false],
  ])('is sent once, also after going to another page and back; it %s', async (_n, answer, ok) => {
    const first = held()
    const app = await openSettings({
      'GET /me': [...over, edge('me')],
      [LOGIN]: [first.step, loginAnswer(PAGE_USER)],
    })
    fillLogin()
    submitLogin()
    submitLogin()
    await go(app, '/forgot-password', <ForgotPasswordPage />)
    expect(screen.getByRole('heading', { name: 'Reset password' })).toBeInTheDocument()
    await go(app, '/settings', <SettingsContent />)

    fillLogin()
    expect(button('Signing in...')).toBeDisabled()
    submitLogin()
    await settle()
    expect(logins()).toBe(1)

    await first.release(answer)
    expect(inside()).toBe(ok)
    if (ok) return
    click('Sign in')
    await settle()
    expect(logins()).toBe(2)
    expect(inside()).toBe(true)
  })

  it('does not start with the provider either while a password is on its way', async () => {
    const provider = {
      status: 200,
      body: { memberAuthenticationActivated: true, displayLabel: 'Acme SSO' },
    }
    const first = held()
    const app = await openSettings({
      'GET /me': over,
      'GET /oidc/profile-flow/configuration': [provider],
      [LOGIN]: [first.step],
    })
    expect(button('Continue with Acme SSO')).toBeEnabled()
    click('Sign in with a password')
    fillLogin()
    submitLogin()
    await go(app, '/forgot-password', <ForgotPasswordPage />)
    await go(app, '/settings', <SettingsContent />)
    expect(button('Continue with Acme SSO')).toBeDisabled()
    await first.release(badPassword)
    expect(button('Continue with Acme SSO')).toBeEnabled()
  })

  it('says that it may have entered after a 200 that nobody can read', async () => {
    await openSettings({ 'GET /me': over, [LOGIN]: [{ status: 200, body: '<html>' }] })
    fillLogin()
    click('Sign in')
    await settle()
    expect(screen.getByText(TOO_LONG)).toBeInTheDocument()
    expect(button('Sign in')).toBeEnabled()
  })
})

describe('signing out', () => {
  it('is on its way when the click on the menu returns', async () => {
    await openSettings({ 'GET /me': [edge('me')] })
    const release = await locks.holdElsewhere()
    fireEvent.click(screen.getAllByRole('button', { name: 'Log out' })[0]!)
    expect(logouts()).toBe(1)
    release()
    await settle()
  })

  it('is on its way when the click on the unavailable screen returns', async () => {
    await openSettings({ 'GET /me': [edge('meOutage')] })
    click('Log out')
    expect(logouts()).toBe(1)
    await settle()
  })

  it('cannot be tried again while somebody signs in', async () => {
    const login = held()
    // The browser cannot keep the sign-out, which is when the screen offers to try again.
    const setItem = vi.fn(() => {
      throw new DOMException('no', 'QuotaExceededError')
    })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem, removeItem: () => undefined })
    await openSettings({
      'GET /me': [edge('me')],
      [LOGOUT]: ['network error', { status: 200, body: { ok: true, sessionPresented: true } }],
      [LOGIN]: [login.step],
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Log out' })[0]!)
    await settle()
    expect(setItem).toHaveBeenCalled()
    expect(button('Retry sign-out')).toBeEnabled()

    fillLogin()
    click('Sign in')
    expect(button('Retry sign-out')).toBeDisabled()
    await settle()
    click('Retry sign-out')
    expect(logouts()).toBe(1)

    await login.release(badPassword)
    expect(button('Retry sign-out')).toBeEnabled()
    click('Retry sign-out')
    expect(logouts()).toBe(2)
    await settle()
    expect(screen.queryByRole('button', { name: 'Retry sign-out' })).toBeNull()
  })
})

describe('the forms of an invitation', () => {
  const invitation: InvitationPreview = {
    id: 'invitation-1',
    teamId: null,
    teamName: null,
    email: 'invitee@example.test',
    role: 'member',
    purpose: 'member_invitation',
    status: 'pending',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    acceptedAt: null,
    userId: null,
    passwordPending: true,
  }
  const page = (preview: InvitationPreview) => (
    <InvitationClient invitationToken="link" initialInvitation={preview} initialError="" />
  )

  async function openInvitation(preview: InvitationPreview, routes: Record<string, Step[]>) {
    nav.path = '/invitations/link'
    network({ 'GET /me': over, ...routes })
    const app = openApp(page(preview))
    await settle()
    return app
  }

  function fillPassword() {
    for (const label of ['Password', 'Confirm password']) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: 'fixture-password' } })
    }
  }

  it.each<[string, InvitationPreview, string, string, string]>([
    ['accepting', invitation, '/invitations/accept', 'Accept invitation', 'Accepting...'],
    [
      'setting the first password',
      { ...invitation, status: 'accepted' },
      '/invitations/password',
      'Set password and continue',
      'Saving...',
    ],
    [
      'recovering the password',
      { ...invitation, purpose: 'password_reset' },
      '/invitations/password-reset',
      'Reset password',
      'Saving...',
    ],
  ])('%s is sent once, also after leaving and coming back', async (...row) => {
    const [, preview, path, action, busy] = row
    const answer = held()
    const app = await openInvitation(preview, { [`POST ${path}`]: [answer.step] })
    const withPassword = path !== '/invitations/accept'
    if (withPassword) fillPassword()
    const submit = button(action)
    fireEvent.pointerDown(submit)
    fireEvent.click(submit)
    await settle()
    await go(app, '/forgot-password', <ForgotPasswordPage />)
    await go(app, '/invitations/link', page(preview))

    expect(button(busy)).toBeDisabled()
    fireEvent.pointerDown(button(busy))
    if (withPassword) fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Enter' })
    await settle()
    expect(sentTo('POST', path)).toHaveLength(1)

    // Nor does another form of the page start meanwhile.
    await go(app, '/settings', <SettingsContent />)
    fillLogin()
    expect(button('Sign in')).toBeDisabled()
    submitLogin()
    await settle()
    expect(logins()).toBe(0)

    await answer.release({ status: 503, body: { error: 'authority_unavailable' } })
    expect(button('Sign in')).toBeEnabled()
  })

  it('does not start with the provider while the invitation is being accepted', async () => {
    const answer = held()
    const provider = {
      status: 200,
      body: { memberAuthenticationActivated: true, displayLabel: 'Acme SSO' },
    }
    const app = await openInvitation(invitation, {
      'GET /oidc/profile-flow/configuration': [provider],
      'POST /invitations/accept': [answer.step],
    })
    expect(button('Continue with Acme SSO')).toBeEnabled()
    click('Accept invitation')
    await go(app, '/forgot-password', <ForgotPasswordPage />)
    await go(app, '/invitations/link', page(invitation))
    expect(button('Continue with Acme SSO')).toBeDisabled()
    await answer.release({ status: 503, body: { error: 'authority_unavailable' } })
    expect(button('Continue with Acme SSO')).toBeEnabled()
  })

  it('says that it may be accepted after a 200 that nobody can read', async () => {
    await openInvitation(invitation, { 'POST /invitations/accept': [{ status: 200, body: '<p>' }] })
    click('Accept invitation')
    await settle()
    expect(screen.getByText(TOO_LONG)).toBeInTheDocument()
    expect(button('Accept invitation')).toBeEnabled()
  })
})
