import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { reloadPage } from '@lib/reloadPage'
import DesktopSetupPage from '../../desktop-setup/page'
import InviteMemberPage from '../../members/invite/page'
import MembersPage from '../../members/page'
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
vi.mock('@lib/reloadPage', () => ({ reloadPage: vi.fn() }))
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}))

const LOGIN = 'Sign in with your Evenfire account credentials.'
const UNAVAILABLE = 'Profile is temporarily unavailable'
const LIST = 'GET /members/manageable-teams'
const NO_PERMISSIONS = 'No member-management permissions available.'
const NO_TEAMS = 'No teams are available for your current permissions.'
const PASSWORD_INCORRECT = 'Current password is incorrect.'
const PASSWORD_NOT_CHANGED =
  'Your password was not changed. Check your current password and try again.'
const UNCONFIRMED =
  "We couldn't confirm your session. Your request was not completed. Try again in a moment."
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

async function logIn(email = PAGE_USER.email) {
  fireEvent.change(await screen.findByLabelText('Email'), {
    target: { value: email },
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
    expect(button('Trying again...')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText(UNAVAILABLE)).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading profile session' })).toBeNull()
    expect(meCalls()).toBe(2)

    await retry.release(edge('meBackendUnavailable'))
    expect(button('Try again')).toHaveAttribute('aria-disabled', 'false')
    const announcedAgain = screen.getByRole('alert')
    expect(announcedAgain).toHaveTextContent(UNAVAILABLE)
    expect(announcedAgain).not.toBe(announced)

    click('Try again')
    await settle()
    expect(screen.getByRole('alert')).not.toBe(announcedAgain)
    expect(meCalls()).toBe(3)
  })

  // jsdom keeps the focus on a button that becomes disabled and browsers do not, so what this can
  // pin is that the button is never disabled and that pressing it again sends nothing.
  it('keeps the retry button focusable while it retries, without a second check', async () => {
    const retry = held()
    await openSettings({ 'GET /me': [edge('meOutage'), retry.step, edge('me')] })
    const tryAgain = button('Try again')
    tryAgain.focus()

    click('Try again')
    click('Trying again...')
    await settle()
    expect(tryAgain).toBeEnabled()
    click('Trying again...')
    await settle()
    expect(meCalls()).toBe(2)

    await retry.release(edge('meOutage'))
    expect(button('Try again')).toBe(tryAgain)
    expect(tryAgain).toHaveFocus()
    click('Try again')
    await settle()
    expectSettingsOf(PAGE_USER.email)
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

  it.each<[string, Step]>([
    ['a failure', edge('meOutage')],
    ['a 200', edge('me')],
  ])(
    'goes to the login when its session is over, and %s from before stays there',
    async (_n, me) => {
      const check = held()
      const list = held()
      await openSettings({
        'GET /me': [edge('me'), edge('me'), check.step, edge('meSessionEnded')],
        [LIST]: [list.step, lists.oneTeam],
        ...save,
      })
      await saveProfile()
      await list.release(lists.ended)
      expectLogin()

      await check.release(me)
      expectLogin()
    }
  )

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
const profileDialog = () => screen.getByRole('dialog', { name: 'Edit profile' })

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

describe('changing the password', () => {
  const PUT = 'PUT /me/password'
  const RENEW = 'POST /auth/session/renew'
  const refused = { [PUT]: [edge('passwordRefused')] }
  const changed = { [PUT]: [edge('passwordChanged')] }
  const renewed = { [RENEW]: [edge('renewed')] }
  const ended = edge('meSessionEnded')
  /** `/me` as the gate and the page read it on opening, and then as the test says. */
  const meThen = (...steps: Step[]) => ({ 'GET /me': [edge('me'), edge('me'), ...steps] })
  const attempts = () => sentTo('PUT', '/me/password').length
  const inForm = (text: string) => within(passwordDialog()).getByText(text)

  it('says that the current one is wrong in the form, which accepts another attempt', async () => {
    await openSettings({ ...meThen(), [PUT]: [edge('passwordRefused'), edge('passwordChanged')] })
    await submitPassword()

    expect(inForm(PASSWORD_INCORRECT)).toBeInTheDocument()
    const dialog = within(passwordDialog())
    expect(dialog.getByLabelText('Current password')).toHaveValue('mistyped-password')
    expect(dialog.getByLabelText('New password')).toHaveValue('fixture-next-password')
    expect(attempts()).toBe(1)
    // One before the attempt and one after its refusal.
    expect(meCalls()).toBe(4)

    await submitPassword('fixture-current-password')
    expect(screen.getByText('Password updated. Sign in again.')).toBeInTheDocument()
    expectLogin()
    expect(attempts()).toBe(2)
    expect(sentTo('POST', '/auth/logout')).toHaveLength(1)
  })

  it('works with an expired token, which is renewed before the only attempt', async () => {
    await openSettings({ ...meThen(ended, edge('me')), ...renewed, ...changed })
    await submitPassword('fixture-current-password')
    expect(screen.getByText('Password updated. Sign in again.')).toBeInTheDocument()
    expect(sentTo('POST', '/auth/session/renew')).toHaveLength(1)
    expect(attempts()).toBe(1)
  })

  it('says that it is wrong too when the token was renewed before the attempt', async () => {
    await openSettings({ ...meThen(ended, edge('me')), ...renewed, ...refused })
    await submitPassword()
    expect(inForm(PASSWORD_INCORRECT)).toBeInTheDocument()
    expect(attempts()).toBe(1)
  })

  it.each<[string, Step[], number]>([
    ['before the attempt', [ended], 0],
    ['during the attempt', [edge('me'), ended], 1],
  ])('asks to sign in when the session ended %s', async (_name, me, sent) => {
    await openSettings({ ...meThen(...me), ...refused })
    await submitPassword()
    expectLogin()
    expect(attempts()).toBe(sent)
  })

  it.each(ME_FAILURES)('is not sent without a confirmed session, after %s', async (_name, me) => {
    await openSettings({ ...meThen(me), ...changed })
    await submitPassword()
    expect(inForm(UNCONFIRMED)).toBeInTheDocument()
    expect(attempts()).toBe(0)
    expect(sentTo('POST', '/auth/session/renew')).toHaveLength(0)
    expectSettingsOf(PAGE_USER.email)
  })

  it.each(ME_FAILURES)('is not blamed on the password after %s', async (_name, me) => {
    await openSettings({ ...meThen(edge('me'), me), ...refused })
    await submitPassword()
    expect(inForm(PASSWORD_NOT_CHANGED)).toBeInTheDocument()
    expectSettingsOf(PAGE_USER.email)
    expect(attempts()).toBe(1)
    expect(meCalls()).toBe(4)
  })

  it.each<[string, Step]>([
    ['the session is alive', edge('me')],
    ['its new token is refused', ended],
  ])('is not blamed when the token expired on the way and, renewed, %s', async (_name, me) => {
    await openSettings({ ...meThen(edge('me'), ended, me), ...renewed, ...refused })
    await submitPassword()
    expect(inForm(PASSWORD_NOT_CHANGED)).toBeInTheDocument()
    expectSettingsOf(PAGE_USER.email)
    expect(attempts()).toBe(1)
  })

  it('is not blamed either when the computer slept while the session was checked', async () => {
    const check = held()
    const me = [edge('me'), check.step, ended, edge('me')]
    await openSettings({ ...meThen(...me), ...renewed, ...refused })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    await submitPassword()
    clock.mockReturnValue(now + 6_000)
    await check.release(ended)
    clock.mockRestore()
    expect(meCalls()).toBe(6)
    expect(inForm(PASSWORD_NOT_CHANGED)).toBeInTheDocument()
  })

  it.each<[string, Step[], number]>([
    ['before the attempt', [meOfOther], 0],
    ['after its refusal', [edge('me'), meOfOther], 1],
  ])('loads the page again when another account is found %s', async (_name, me, sent) => {
    vi.mocked(reloadPage).mockClear()
    await openSettings({
      ...meThen(...me),
      ...refused,
      [LIST]: [lists.oneTeam, lists.empty],
    })
    await submitPassword()
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(attempts()).toBe(sent)
    expect(within(passwordDialog()).queryByRole('alert')).toBeNull()
    expectSettingsOf(PAGE_USER.email)
    // The other account manages no team: its menu would have no such entry.
    expect(screen.getByRole('link', { name: 'Members' })).toBeInTheDocument()
  })

  it('compares with the signed-in user when Settings could not load its own', async () => {
    await openSettings({
      'GET /me': [edge('me'), edge('meBackendUnavailable'), edge('me')],
      ...refused,
    })
    expect(screen.getByText('503 Service Unavailable')).toBeInTheDocument()

    await submitPassword()
    expect(inForm(PASSWORD_INCORRECT)).toBeInTheDocument()
  })

  it.each<[string, Step, string]>([
    [
      'too many attempts',
      edge('passwordRateLimited'),
      'Too many attempts. Wait a minute and try again.',
    ],
    [
      'an outage of the route',
      edge('passwordUnavailable'),
      '503 Service Unavailable - authority_unavailable',
    ],
    [
      'a password changed somewhere else meanwhile',
      edge('passwordChangedMeanwhile'),
      '409 Conflict - Your password changed during this request. Sign in again with your new password.',
    ],
    // It may have been changed.
    ['no answer', 'network error', 'Failed to fetch'],
  ])('explains %s in the form, without asking anything else', async (_name, answer, message) => {
    await openSettings({ ...meThen(), [PUT]: [answer] })
    await submitPassword()
    expect(inForm(message)).toBeInTheDocument()
    expect(meCalls()).toBe(3)
    expect(attempts()).toBe(1)
    expect(sentTo('POST', '/auth/logout')).toHaveLength(0)
    expectSettingsOf(PAGE_USER.email)
  })

  it('is not sent more than a minute after the click', async () => {
    const check = held()
    await openSettings({ ...meThen(check.step), ...changed })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    await submitPassword()
    clock.mockReturnValue(now + 60_001)
    await check.release(edge('me'))
    clock.mockRestore()
    expect(inForm('Your request waited too long and was not sent. Try again.')).toBeInTheDocument()
    expect(attempts()).toBe(0)
  })

  describe.each<[string, Step[], number]>([
    ['before the attempt', [], 0],
    ['after its refusal', [edge('me')], 1],
  ])('while the session is being checked %s', (_when, first, sent) => {
    const expectNoVerdict = () => {
      expect(screen.queryByText(PASSWORD_INCORRECT)).toBeNull()
      expect(screen.queryByText(PASSWORD_NOT_CHANGED)).toBeNull()
    }

    it.each<[string, Step]>([
      ['200', edge('me')],
      ['401', ended],
      ['404', edge('meOutage')],
    ])('a logout wins over the %s that comes later', async (_name, me) => {
      const check = held()
      await openSettings({ ...meThen(...first, check.step), ...refused })
      await submitPassword()
      expect(passwordDialog()).toBeInTheDocument()
      logOut()
      await check.release(me)
      expectLogin()
      expectNoVerdict()
      expect(attempts()).toBe(sent)
    })

    it('the end of the session is noticed although the user has left Settings', async () => {
      const check = held()
      const app = await openSettings({ ...meThen(...first, check.step, ended), ...refused })
      await submitPassword()
      app.goTo(<p>another page</p>)
      await check.release(ended)
      expectNoVerdict()
      expectLogin()
    })
  })

  it('a refusal says nothing on another page', async () => {
    const check = held()
    const app = await openSettings({ ...meThen(edge('me'), check.step), ...refused })
    await submitPassword()
    app.goTo(<p>another page</p>)
    await check.release(edge('me'))
    expect(screen.queryByText(PASSWORD_INCORRECT)).toBeNull()
    expect(screen.getByText('another page')).toBeInTheDocument()
  })
})

// As with `Try again`: jsdom does not move the focus when a button is disabled, and browsers do.
describe('the button that was just pressed in Settings', () => {
  it.each<[string, string, string, Answer, () => Promise<void>, () => HTMLElement]>([
    ['Save', 'Saving...', 'PUT /me/profile', lists.down, saveProfile, profileDialog],
    [
      'Update password',
      'Updating...',
      'PUT /me/password',
      edge('passwordRefused'),
      submitPassword,
      passwordDialog,
    ],
  ])('%s stays focusable while it sends, and sends once', async (...row) => {
    const [name, sending, route, refusal, submit, dialog] = row
    const answer = held()
    await openSettings({ 'GET /me': [edge('me')], [route]: [answer.step] })
    await submit()
    const pressed = within(dialog()).getByRole('button', { name: sending })
    pressed.focus()
    expect(pressed).toBeEnabled()
    expect(pressed).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(pressed)
    await settle()
    const [method, path] = route.split(' ') as [string, string]
    expect(sentTo(method, path)).toHaveLength(1)

    await answer.release(refusal)
    expect(within(dialog()).getByRole('button', { name })).toBe(pressed)
    expect(pressed).toHaveFocus()
    expect(pressed).toHaveAttribute('aria-disabled', 'false')
    fireEvent.click(pressed)
    await settle()
    expect(sentTo(method, path)).toHaveLength(2)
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

const menu = () => {
  if (screen.queryByRole('link', { name: 'Members' })) return 'visible'
  return document.querySelector('.cu-sidebar__item--loading') ? 'loading' : 'hidden'
}

describe('the Members entry of the menu', () => {
  async function openChannels(list: Step[], ...me: Step[]) {
    nav.path = '/channels'
    network({ 'GET /me': me.length > 0 ? me : [edge('meWithoutTeam')], [LIST]: list })
    const app = openApp(<p>a page</p>)
    await settle()
    return app
  }

  it.each<[string, Answer, string]>([
    ['with teams', lists.oneTeam, 'visible'],
    ['without teams', lists.empty, 'hidden'],
    ['that fails', lists.down, 'visible'],
  ])('waits for the list and then follows a list %s', async (_name, answer, expected) => {
    const list = held()
    await openChannels([list.step])
    expect(menu()).toBe('loading')
    await list.release(answer)
    expect(menu()).toBe(expected)
  })

  it('stays while a failed list is asked for again, until the answer decides', async () => {
    const onEntering = held()
    const onRefresh = held()
    const app = await openChannels([lists.down, onEntering.step, onRefresh.step])
    nav.path = '/members'
    app.goTo(<MembersPage />)
    await settle()
    expect(menu()).toBe('visible')
    await onEntering.release(lists.down)
    expect(menu()).toBe('visible')

    click('Refresh members')
    await settle()
    expect(menu()).toBe('visible')
    await onRefresh.release(lists.empty)
    expect(menu()).toBe('hidden')
  })

  it('does not show one user the late failure of the previous one', async () => {
    const first = held()
    await openSettings({
      'GET /me': [
        edge('me'),
        edge('me'),
        edge('meSessionEnded'),
        edge('meSessionEnded'),
        meOfOther,
      ],
      'PUT /me/profile': [lists.ended],
      'POST /auth/password-login': [loginAnswer(OTHER_USER)],
      [LIST]: [first.step, lists.empty],
    })
    await saveProfile()
    await logIn(OTHER_USER.email)
    expectSettingsOf(OTHER_USER.email)
    expect(menu()).toBe('hidden')
    await first.release(lists.down)
    expect(menu()).toBe('hidden')
  })

  it('asks to sign in when the list says that the session ended', async () => {
    await openChannels([lists.ended], edge('me'), edge('meSessionEnded'))
    expectLogin()
  })

  it('ignores the role the session carries', async () => {
    expect(PAGE_USER).toMatchObject({ role: 'admin' })
    await openChannels([lists.empty], edge('me'))
    expect(menu()).toBe('hidden')
  })
})

describe('the member pages', () => {
  async function openMembers(routes: Record<string, Step[]>) {
    nav.path = '/members'
    network({ 'GET /me': [edge('meWithoutTeam')], ...routes })
    const app = openApp(<MembersPage />)
    await settle()
    return app
  }

  async function goToTeamsStep() {
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invitee' } })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'invitee@example.test' } })
    click('Continue')
    await settle()
  }

  async function openInvite(routes: Record<string, Step[]>) {
    nav.path = '/members/invite'
    network({ 'GET /me': [edge('meWithoutTeam')], ...routes })
    openApp(<InviteMemberPage />)
    await settle()
    await goToTeamsStep()
  }

  it('show the failure of the list, not a lack of permissions', async () => {
    await openMembers({ [LIST]: [lists.down] })
    expect(screen.getByText('500 Internal Server Error')).toBeInTheDocument()
    expect(screen.queryByText(NO_PERMISSIONS)).toBeNull()
    expect(button('Invite member')).toBeDisabled()
  })

  it('do not mention permissions before the list answers', async () => {
    const list = held()
    await openMembers({ [LIST]: [list.step], 'GET /members': [lists.down] })
    expect(screen.getByText('500 Internal Server Error')).toBeInTheDocument()
    expect(screen.queryByText(NO_PERMISSIONS)).toBeNull()
    await list.release(lists.empty)
    expect(screen.getByText(NO_PERMISSIONS)).toBeInTheDocument()
  })

  it('mention permissions when the list is empty', async () => {
    await openMembers({ [LIST]: [lists.empty] })
    expect(screen.getByText(NO_PERMISSIONS)).toBeInTheDocument()
  })

  it('show the failure of the list in the invitation', async () => {
    await openInvite({ [LIST]: [lists.down] })
    expect(screen.getByText('Failed to load teams')).toBeInTheDocument()
    expect(screen.queryByText(NO_TEAMS)).toBeNull()
  })

  it('mention permissions in the invitation when the list is empty', async () => {
    await openInvite({ [LIST]: [lists.empty] })
    expect(screen.getByText(NO_TEAMS)).toBeInTheDocument()
    expect(screen.queryByText('Failed to load teams')).toBeNull()
  })

  it('show in the invitation that a failed list is loading again', async () => {
    const retry = held()
    const app = await openMembers({ [LIST]: [lists.down, retry.step] })
    click('Refresh members')
    nav.path = '/members/invite'
    app.goTo(<InviteMemberPage />)
    await settle()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invitee' } })
    expect(screen.queryByText('Failed to load teams')).toBeNull()
    await goToTeamsStep()
    expect(screen.getByText('Loading teams...')).toBeInTheDocument()
    expect(screen.queryByText('Failed to load teams')).toBeNull()
    expect(screen.queryByText(NO_TEAMS)).toBeNull()
    await retry.release(lists.oneTeam)
    expect(screen.getByText('Teams')).toBeInTheDocument()
  })

  it.each<[string, string, ReactNode]>([
    ['Settings', '/settings', <SettingsContent key="settings" />],
    ['Members', '/members', <MembersPage key="members" />],
  ])('%s looks the same with and without a team in the session', async (_name, path, page) => {
    const screens: string[] = []
    for (const me of [edge('me'), edge('meWithoutTeam')]) {
      resetBrowser()
      nav.path = path
      network({ 'GET /me': [me] })
      const { container } = openApp(page)
      await waitFor(() => expect(menu()).toBe('visible'))
      await settle()
      screens.push(container.innerHTML)
      cleanup()
    }
    expect(screens[1]).toBe(screens[0])
  })
})
