import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import DesktopSetupPage from '../../desktop-setup/page'
import { SettingsContent } from '../../settings/SettingsContent'
import {
  ME_FAILURES,
  PAGE_USER,
  type Step,
  edge,
  held,
  lists,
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
