import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import DesktopSetupPage from '../../desktop-setup/page'
import { SettingsContent } from '../../settings/SettingsContent'
import {
  type Answer,
  ME_FAILURES,
  OTHER_USER,
  PAGE_USER,
  type Step,
  edge,
  held,
  lists,
  loginAnswer,
  meOfOther,
  network,
  openApp,
  resetBrowser,
  sentTo,
  settle,
} from './__fixtures__/profileSessionRig'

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

const LOGIN = 'Sign in with your Evenfire account credentials.'
const UNAVAILABLE = 'Profile is temporarily unavailable'
const LIST = 'GET /members/manageable-teams'
const PASSWORD_INCORRECT = 'Current password is incorrect.'
const PASSWORD_NOT_CHANGED =
  'Your password was not changed. Check your current password and try again.'
const OTHER_ACCOUNT =
  'Your profile was not saved. Another account is signed in on this browser. Reload the page and try again.'

const originalFetch = globalThis.fetch
beforeEach(() => {
  resetBrowser()
  nav.path = '/settings'
})
afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
})

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const logOut = () => fireEvent.click(screen.getAllByRole('button', { name: 'Log out' })[0]!)
const meCalls = () => sentTo('GET', '/me').length

function expectLogin() {
  expect(screen.getByText(LOGIN)).toBeInTheDocument()
  expect(screen.queryByText(UNAVAILABLE)).toBeNull()
}

function expectSettingsOf(email: string) {
  expect(screen.queryByText(LOGIN)).toBeNull()
  expect(screen.queryByText(UNAVAILABLE)).toBeNull()
  expect(screen.getAllByText(email).length).toBeGreaterThan(0)
}

async function openSettings(routes: Record<string, Step[]>) {
  network(routes)
  const app = openApp(<SettingsContent />)
  await settle()
  return app
}

async function logIn() {
  fireEvent.change(await screen.findByLabelText('Email'), {
    target: { value: PAGE_USER.email },
  })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
  click('Sign in')
  await settle()
}

describe('opening a page while the server cannot answer for the session', () => {
  const pages = [
    ['/settings', <SettingsContent key="settings" />, 'Login email'],
    ['/desktop-setup', <DesktopSetupPage key="desktop" />, /^Authorize Desktop for/],
  ] as const

  describe.each(pages)('%s', (path, page, shown) => {
    const expectPage = () => {
      expect(screen.queryByText(UNAVAILABLE)).toBeNull()
      expect(screen.queryByText(LOGIN)).toBeNull()
      expect(screen.getAllByText(shown).length).toBeGreaterThan(0)
    }
    const open = async (me: Step[]) => {
      nav.path = path
      network({ 'GET /me': me })
      openApp(page)
      await settle()
    }

    it.each(ME_FAILURES)('says so instead of asking to sign in after %s', async (_name, me) => {
      await open([me])

      expect(screen.getByRole('alert')).toHaveTextContent(
        `${UNAVAILABLE}We couldn't check your session. This doesn't sign you out. Try again in a moment.`
      )
      expect(button('Try again')).toBeEnabled()
      expect(button('Log out')).toBeEnabled()
      expect(screen.queryByText(LOGIN)).toBeNull()
      expect(screen.queryByRole('navigation')).toBeNull()
      expect(screen.queryByText(shown)).toBeNull()
      expect(meCalls()).toBe(1)
      expect(sentTo('POST', '/auth/logout')).toHaveLength(0)
    })

    it('opens the requested page when a retry succeeds', async () => {
      await open([edge('meOutage'), edge('me')])
      click('Try again')
      await settle()
      expectPage()
    })

    it('asks to sign in when a retry finds the session ended', async () => {
      await open([edge('meOutage'), edge('meSessionEnded')])
      click('Try again')
      await settle()
      expectLogin()
    })
  })

  it('stays on screen while it retries, and announces every failed retry', async () => {
    const retry = held()
    await openSettings({ 'GET /me': [edge('meOutage'), retry.step, 'network error'] })
    const announced = screen.getByRole('alert')

    click('Try again')
    await settle()
    expect(button('Trying again...')).toBeDisabled()
    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading profile session' })).toBeNull()
    expect(meCalls()).toBe(2)

    await retry.release(edge('meBackendUnavailable'))
    expect(button('Try again')).toBeEnabled()
    const announcedAgain = screen.getByRole('alert')
    expect(announcedAgain).toHaveTextContent(UNAVAILABLE)
    expect(announcedAgain).not.toBe(announced)

    click('Try again')
    await settle()
    expect(screen.getByRole('alert')).not.toBe(announcedAgain)
    expect(meCalls()).toBe(3)
  })

  it('logs out on the server too, so opening the page again stays signed out', async () => {
    await openSettings({ 'GET /me': [edge('meOutage'), edge('meSessionEnded')] })
    click('Log out')
    await settle()
    expectLogin()
    expect(sentTo('POST', '/auth/logout')).toHaveLength(1)

    cleanup()
    openApp(<SettingsContent />)
    await settle()
    expectLogin()
  })

  it('stays signed out when the logout itself could not reach the server', async () => {
    await openSettings({
      'GET /me': [edge('meOutage'), edge('me')],
      'POST /auth/logout': ['network error'],
    })
    click('Log out')
    await settle()

    cleanup()
    openApp(<SettingsContent />)
    await settle()
    expectLogin()
    expect(meCalls()).toBe(1)
  })

  it('ignores the retry that answers after a logout', async () => {
    const retry = held()
    await openSettings({ 'GET /me': [edge('meOutage'), retry.step] })
    click('Try again')
    click('Log out')
    await settle()
    await retry.release(edge('me'))
    expectLogin()
  })

  it('leaves public pages alone and shows up when leaving them without a reload', async () => {
    nav.path = '/forgot-password'
    network({ 'GET /me': [edge('meOutage'), edge('me')] })
    const app = openApp(<p>public page</p>)
    await settle()
    expect(screen.getByText('public page')).toBeInTheDocument()
    expect(screen.queryByText(UNAVAILABLE)).toBeNull()

    nav.path = '/settings'
    app.goTo(<SettingsContent />)
    await settle()
    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument()
    expect(meCalls()).toBe(1)

    click('Try again')
    await settle()
    expectSettingsOf(PAGE_USER.email)
  })
})

async function openEditor(name = 'Saved name') {
  click('Edit')
  const dialog = await screen.findByRole('dialog', { name: 'Edit profile' })
  fireEvent.change(within(dialog).getByLabelText('Display name'), { target: { value: name } })
  return dialog
}

async function saveProfile(name?: string) {
  const dialog = await openEditor(name)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await settle()
}

describe('a page that is already open', () => {
  const save = { 'PUT /me/profile': [edge('profileSaved')] }

  it.each(ME_FAILURES)('survives %s after saving the profile', async (_name, me) => {
    await openSettings({ 'GET /me': [edge('me'), edge('me'), me], ...save })
    await saveProfile()

    expect(meCalls()).toBe(3)
    expectSettingsOf(PAGE_USER.email)
    expect(screen.getByText('Saved name')).toBeInTheDocument()
    expect(screen.getByText('Profile settings saved.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each<[string, Step, boolean]>([
    ['a failure keeps the login', edge('meOutage'), true],
    ['a 200 enters again', edge('me'), false],
  ])('after another request ended the session, %s', async (_name, me, signedOut) => {
    const check = held()
    const list = held()
    await openSettings({
      'GET /me': [edge('me'), edge('me'), check.step],
      [LIST]: [list.step, lists.oneTeam],
      ...save,
    })
    await saveProfile()
    await list.release(lists.ended)
    expectLogin()

    await check.release(me)
    expect(screen.queryByText(UNAVAILABLE)).toBeNull()
    expect(Boolean(screen.queryByText(LOGIN))).toBe(signedOut)
  })

  // Settings reads `/me` for its own data; that read never decides about the session.
  it('shows the failure of the Settings read inside Settings', async () => {
    await openSettings({ 'GET /me': [edge('me'), edge('meBackendUnavailable')] })
    expect(screen.getByText('503 Service Unavailable')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Members' })).toBeInTheDocument()
    expect(screen.queryByText(LOGIN)).toBeNull()
  })

  it('shows the failure of a Settings refresh inside Settings', async () => {
    await openSettings({ 'GET /me': [edge('me'), edge('me'), edge('meBackendUnavailable')] })
    click('Refresh settings')
    await settle()
    expect(screen.getByText('503 Service Unavailable')).toBeInTheDocument()
    expectSettingsOf(PAGE_USER.email)
  })
})

const passwordDialog = () => screen.getByRole('dialog', { name: 'Update password' })

async function submitPassword(current = 'mistyped-password') {
  if (!screen.queryByRole('dialog')) click('Update password')
  const dialog = within(passwordDialog())
  for (const [label, value] of [
    ['Current password', current],
    ['New password', 'fixture-next-password'],
    ['Confirm new password', 'fixture-next-password'],
  ]) {
    fireEvent.change(dialog.getByLabelText(label!), { target: { value } })
  }
  fireEvent.click(dialog.getByRole('button', { name: 'Update password' }))
  await settle()
}

describe('a refused current password', () => {
  const PUT = 'PUT /me/password'
  const refused = { [PUT]: [edge('passwordRefused')] }
  /** `/me` as the gate and the page read it on opening, and then as the test says. */
  const meThen = (...steps: Step[]) => ({ 'GET /me': [edge('me'), edge('me'), ...steps] })

  it('is explained in the form, which accepts another attempt', async () => {
    await openSettings({
      ...meThen(edge('me')),
      [PUT]: [edge('passwordRefused'), { status: 200, body: { updated: true } }],
    })
    await submitPassword()

    const dialog = within(passwordDialog())
    expect(dialog.getByText(PASSWORD_INCORRECT)).toBeInTheDocument()
    expect(dialog.getByLabelText('Current password')).toHaveValue('mistyped-password')
    expect(dialog.getByLabelText('New password')).toHaveValue('fixture-next-password')
    expect(sentTo('PUT', '/me/password')).toHaveLength(1)
    expect(meCalls()).toBe(3)

    await submitPassword('fixture-current-password')
    expect(screen.getByText('Password updated. Sign in again.')).toBeInTheDocument()
    expectLogin()
    expect(sentTo('PUT', '/me/password')).toHaveLength(2)
  })

  it.each(['passwordRefused', 'passwordWithoutSession'])(
    'asks to sign in when the session had ended (%s)',
    async answer => {
      await openSettings({ ...meThen(edge('meSessionEnded')), [PUT]: [edge(answer)] })
      await submitPassword()
      expectLogin()
      expect(sentTo('PUT', '/me/password')).toHaveLength(1)
    }
  )

  it.each(ME_FAILURES)('is not blamed on the password after %s', async (_name, me) => {
    await openSettings({ ...meThen(me), ...refused })
    await submitPassword()
    expect(within(passwordDialog()).getByText(PASSWORD_NOT_CHANGED)).toBeInTheDocument()
    expectSettingsOf(PAGE_USER.email)
    expect(sentTo('PUT', '/me/password')).toHaveLength(1)
    expect(meCalls()).toBe(3)
  })

  it('does not blame the password, nor change user, when the session is of another account', async () => {
    await openSettings({ ...meThen(meOfOther), ...refused, [LIST]: [lists.oneTeam, lists.empty] })
    await submitPassword()
    expect(within(passwordDialog()).getByText(PASSWORD_NOT_CHANGED)).toBeInTheDocument()
    expectSettingsOf(PAGE_USER.email)
    // The other account manages no team: its menu would have no such entry.
    expect(screen.getByRole('link', { name: 'Members' })).toBeInTheDocument()
  })

  it('compares with the user the page shows, not with the one who opened it', async () => {
    await openSettings({ ...meThen(meOfOther), ...refused })
    click('Refresh settings')
    await settle()
    expectSettingsOf(OTHER_USER.email)

    await submitPassword()
    expect(within(passwordDialog()).getByText(PASSWORD_INCORRECT)).toBeInTheDocument()
  })

  it('says how long to wait after too many attempts', async () => {
    await openSettings({ ...meThen(), [PUT]: [edge('passwordRateLimited')] })
    await submitPassword()
    expect(
      within(passwordDialog()).getByText('Too many attempts. Wait a minute and try again.')
    ).toBeInTheDocument()
    expect(meCalls()).toBe(2)
  })

  it('keeps an outage of the password route in the form', async () => {
    await openSettings({ ...meThen(), [PUT]: [edge('passwordUnavailable')] })
    await submitPassword()
    expect(
      within(passwordDialog()).getByText('503 Service Unavailable - authority_unavailable')
    ).toBeInTheDocument()
    expect(meCalls()).toBe(2)
  })

  describe('while the session is being checked', () => {
    const expectNoVerdict = () => {
      expect(screen.queryByText(PASSWORD_INCORRECT)).toBeNull()
      expect(screen.queryByText(PASSWORD_NOT_CHANGED)).toBeNull()
    }

    it.each<[string, Step]>([
      ['200', edge('me')],
      ['401', edge('meSessionEnded')],
      ['404', edge('meOutage')],
    ])('a logout wins over the %s that comes later', async (_name, me) => {
      const check = held()
      await openSettings({ ...meThen(check.step), ...refused })
      await submitPassword()
      expect(passwordDialog()).toBeInTheDocument()
      logOut()
      await check.release(me)
      expectLogin()
      expectNoVerdict()
    })

    it.each<[string, Step, boolean]>([
      ['a 200 says nothing', edge('me'), false],
      ['a 401 still ends the session', edge('meSessionEnded'), true],
    ])('leaving Settings: %s', async (_name, me, signedOut) => {
      const check = held()
      const app = await openSettings({ ...meThen(check.step), ...refused })
      await submitPassword()
      app.goTo(<p>another page</p>)
      await check.release(me)
      expectNoVerdict()
      expect(Boolean(screen.queryByText(LOGIN))).toBe(signedOut)
      expect(Boolean(screen.queryByText('another page'))).toBe(!signedOut)
    })
  })

  it('has no effect on a user who signed in again before it arrived', async () => {
    const attempt = held()
    const list = held()
    await openSettings({
      ...meThen(edge('me'), edge('me'), edge('meSessionEnded')),
      [PUT]: [attempt.step],
      [LIST]: [list.step, lists.oneTeam],
      'POST /auth/password-login': [loginAnswer(PAGE_USER)],
    })
    await submitPassword()
    await list.release(lists.ended)
    expectLogin()
    await logIn()
    expectSettingsOf(PAGE_USER.email)
    const before = meCalls()

    await attempt.release(edge('passwordRefused'))
    expectSettingsOf(PAGE_USER.email)
    expect(meCalls()).toBe(before)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('editing the profile in Settings', () => {
  const PUT = 'PUT /me/profile'
  const TARGETS = 'GET /workflow-approval-mediums/targets'

  it.each<[string, Record<string, Step[]>]>([
    ['its own profile', { 'GET /me': [edge('me'), edge('meBackendUnavailable'), edge('me')] }],
    ['the approval targets', { 'GET /me': [edge('me')], [TARGETS]: [lists.down, lists.empty] }],
  ])('is not possible until a load succeeds, after failing to read %s', async (_name, routes) => {
    await openSettings({ ...routes, [PUT]: [edge('profileSaved')] })
    expect(screen.getByText(/^50[03] /)).toBeInTheDocument()
    expect(button('Edit')).toBeDisabled()
    click('Edit')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(sentTo('PUT', '/me/profile')).toHaveLength(0)

    click('Refresh settings')
    await settle()
    expect(button('Edit')).toBeEnabled()
    click('Edit')
    expect(screen.getByLabelText('Display name')).toHaveValue(PAGE_USER.profile.displayName)
  })

  it.each<[string, Step]>([
    ['answers', edge('me')],
    ['fails too', edge('meOutage')],
  ])(
    'keeps the loaded profile editable when a refresh fails, and /me then %s',
    async (_name, last) => {
      const channels = { ...PAGE_USER.profile.channels, emails: ['contact@example.test'] }
      const me: Answer = {
        status: 200,
        body: { ...PAGE_USER, profile: { ...PAGE_USER.profile, channels } },
      }
      await openSettings({
        'GET /me': [me, me, edge('meBackendUnavailable'), last],
        [PUT]: [edge('profileSaved')],
      })
      click('Refresh settings')
      await settle()
      expect(screen.getByText('503 Service Unavailable')).toBeInTheDocument()

      await saveProfile('Edited name')
      expect(sentTo('PUT', '/me/profile').map(request => request.body)).toEqual([
        { userId: PAGE_USER.id, displayName: 'Edited name', channels },
      ])
      expect(screen.getByText('Profile settings saved.')).toBeInTheDocument()
      expect(screen.queryByText('503 Service Unavailable')).toBeNull()
    }
  )

  it('keeps the failure of a refresh on the page when the save fails as well', async () => {
    await openSettings({
      'GET /me': [edge('me'), edge('me'), edge('meBackendUnavailable')],
      [PUT]: [lists.down],
    })
    click('Refresh settings')
    await settle()
    await saveProfile()
    expect(screen.getByRole('dialog', { name: 'Edit profile' })).toBeInTheDocument()
    expect(screen.getByText('503 Service Unavailable')).toBeInTheDocument()
  })

  it('names the account it edits, and explains the refusal when another one is signed in', async () => {
    const refusal = edge('profileOfAnotherAccount')
    await openSettings({ 'GET /me': [edge('me')], [PUT]: [refusal] })
    await saveProfile('Saved name')

    // The edge's own test sends this same body with another account's session: 403, no write.
    expect(sentTo('PUT', '/me/profile').map(request => request.body)).toEqual([
      refusal.request.body,
    ])
    const dialog = screen.getByRole('dialog', { name: 'Edit profile' })
    expect(within(dialog).getByText(OTHER_ACCOUNT)).toBeInTheDocument()
    expect(screen.getAllByText(OTHER_ACCOUNT)).toHaveLength(1)
    expect(within(dialog).getByLabelText('Display name')).toHaveValue('Saved name')
    expect(screen.queryByText('Profile settings saved.')).toBeNull()
  })

  it('shows any other failure to save inside the dialog, and forgets it on closing', async () => {
    await openSettings({ 'GET /me': [edge('me')], [PUT]: [lists.down] })
    await saveProfile()
    const message = '500 Internal Server Error - The request could not be completed.'
    const dialog = screen.getByRole('dialog', { name: 'Edit profile' })
    expect(within(dialog).getByText(message)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(message)).toBeNull()
    click('Edit')
    expect(screen.queryByText(message)).toBeNull()
  })
})
