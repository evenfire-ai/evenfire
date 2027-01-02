import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { getDesktopRelease, getMe } from '@lib/api'
import InviteMemberPage from '../../members/invite/page'
import { ApprovalChannelsContent } from '../../settings/ApprovalChannelsContent'
import { SettingsContent } from '../../settings/SettingsContent'
import {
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
  resetPage,
  sentTo,
  settle,
} from './__fixtures__/profileSessionRig'

/*
 * Two people, two tabs, one cookie: this page belongs to one and the cookie to the other. A test
 * cannot reload its page, so it checks that the reload was asked for and then loads the page itself.
 */

const nav = vi.hoisted(() => ({ path: '/settings', replace: vi.fn(), push: vi.fn() }))
const browser = vi.hoisted(() => ({ reloadPage: vi.fn() }))
vi.mock('@lib/reloadPage', () => browser)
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
const NOTICE = `Another account signed in from a different tab. This page now shows ${OTHER_USER.email}. Unsaved changes were discarded.`
const TARGETS = 'GET /workflow-approval-mediums/targets'
const SAVE = 'PUT /me/profile'

const originalFetch = globalThis.fetch
beforeEach(() => {
  resetBrowser()
  browser.reloadPage.mockReset()
  nav.path = '/settings'
})
afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
})

const notices = () => screen.queryAllByText(/^Another account signed in/).map(n => n.textContent)
const inside = () => screen.queryByText(LOGIN) === null
const dialog = () => within(screen.getByRole('dialog', { name: 'Edit profile' }))
const allSent = () =>
  ['GET /me', TARGETS, SAVE, 'POST /auth/session/renew'].map(route => {
    const [method, path] = route.split(' ') as [string, string]
    return sentTo(method, path).length
  })

async function open(routes: Record<string, Step[]>) {
  network(routes)
  openApp(<SettingsContent />)
  await settle()
}

/** What the browser does when the page asks to be reloaded. */
async function load(routes: Record<string, Step[]>) {
  cleanup()
  resetPage()
  await open(routes)
}

async function draft() {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  await screen.findByRole('dialog', { name: 'Edit profile' })
  fireEvent.change(dialog().getByLabelText('Display name'), { target: { value: 'Typed by one' } })
}
const save = async () => {
  fireEvent.click(dialog().getByRole('button', { name: 'Save' }))
  await settle()
}
const refresh = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Refresh settings' }))
  await settle()
}

const opened = [edge('me'), edge('me')]

describe('a page that finds the session of another account', () => {
  it.each<[string, Record<string, Step[]>, () => Promise<void>, number]>([
    ['when Settings reads its own data', { 'GET /me': [...opened, meOfOther] }, refresh, 0],
    [
      'when a request finds the token expired',
      { 'GET /me': [...opened, meOfOther], [SAVE]: [lists.ended] },
      save,
      1,
    ],
    [
      'only after renewing',
      {
        'GET /me': [...opened, edge('meSessionEnded'), meOfOther],
        'POST /auth/session/renew': [edge('renewed')],
        [SAVE]: [lists.ended],
      },
      save,
      1,
    ],
    [
      'when it checks the session after saving',
      { 'GET /me': [...opened, meOfOther], [SAVE]: [edge('profileSaved')] },
      save,
      1,
    ],
    [
      'when the edge refuses what it saves',
      { 'GET /me': opened, [SAVE]: [edge('changeForAnotherAccount')] },
      save,
      1,
    ],
  ])('%s, reloads and sends nothing else', async (_name, routes, act, saves) => {
    await open(routes)
    await draft()
    await act()

    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    expect(sentTo('PUT', '/me/profile')).toHaveLength(saves)
    expect(inside()).toBe(true)
    expect(screen.queryByText(OTHER_USER.email)).toBeNull()
    expect(document.querySelector('.message--error')).toBeNull()
    expect(notices()).toEqual([])
  })

  it('reloads too when the edge refuses a new password, without blaming the one typed', async () => {
    await open({
      'GET /me': [...opened, edge('me')],
      'PUT /me/password': [edge('changeForAnotherAccount')],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Update password' }))
    const form = within(screen.getByRole('dialog', { name: 'Update password' }))
    for (const label of ['Current password', 'New password', 'Confirm new password']) {
      fireEvent.change(form.getByLabelText(label), { target: { value: 'fixture-password' } })
    }
    fireEvent.click(form.getByRole('button', { name: 'Update password' }))
    await settle()

    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    expect(sentTo('PUT', '/me/password').map(r => r.expectedUser)).toEqual([PAGE_USER.id])
    expect(inside()).toBe(true)
    expect(document.querySelector('.message--error')).toBeNull()
  })

  it('reloads instead of painting the other one when Settings opens', async () => {
    await open({ 'GET /me': [edge('me'), meOfOther] })
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(OTHER_USER.email)).toBeNull()
    expect(screen.queryByDisplayValue(OTHER_USER.name!)).toBeNull()
  })

  it('sends no more mutations, even if the first account is back before it reloads', async () => {
    await open({
      'GET /me': [...opened, meOfOther, edge('me')],
      [SAVE]: [edge('profileSaved'), lists.ended, edge('profileSaved')],
    })
    await draft()
    await save()
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    const before = allSent()
    // A page that is about to go still shows its buttons.
    await draft()
    await save()
    await refresh()
    expect(allSent()).toEqual(before)
  })

  it('drops the save that was already on its way when the page read the other account', async () => {
    const late = held()
    await open({
      'GET /me': [...opened, meOfOther, edge('me')],
      [SAVE]: [late.step, edge('profileSaved')],
    })
    await draft()
    await save()
    await getMe().catch(() => undefined)
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    await late.release(lists.ended)
    expect(sentTo('PUT', '/me/profile')).toHaveLength(1)
    expect(sentTo('GET', '/me')).toHaveLength(3)
  })
})

describe('what a page says while it waits for the reload', () => {
  const target = {
    id: 'target-1',
    medium: 'telegram',
    agentName: 'Support agent',
    channelName: 'approvals',
    channelNamespace: 'default',
    botLabel: 'Evenfire',
    botUsername: null,
    botDeepLink: null,
    status: 'ready',
  }
  const account = {
    id: 'account-1',
    userId: PAGE_USER.id,
    medium: 'telegram',
    providerUserId: 'provider-user-1',
    providerWorkspaceId: null,
    providerChannelId: 'channel-1',
    displayName: 'Operations',
    targets: [target],
  }
  const preferences = {
    preferredMedium: null,
    preferredAccountId: null,
    channelFallbackEnabled: false,
    verifiedMedia: ['telegram'],
  }

  const actions: Array<[string, () => void]> = [
    [
      'choosing the preferred channel',
      () => {
        fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
        fireEvent.change(screen.getByRole('combobox'), { target: { value: account.id } })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      },
    ],
    [
      'sending plugin notifications outside',
      () => void fireEvent.click(screen.getByRole('checkbox')),
    ],
  ]
  const refusals: Array<[string, Step]> = [
    ['with its token expired', lists.ended],
    ['refused by the edge', edge('changeForAnotherAccount')],
  ]
  it.each(
    refusals.flatMap(([how, refusal]) =>
      actions.map(([name, act]) => [name, how, refusal, act] as const)
    )
  )('no failure after %s, %s', async (_name, _how, refusal, act) => {
    nav.path = '/settings/approval-channels'
    network({
      'GET /me': [edge('me'), meOfOther],
      [TARGETS]: [{ status: 200, body: { items: [target] } }],
      'GET /workflow-approval-mediums': [
        { status: 200, body: { items: [account], identities: [] } },
      ],
      'GET /me/notification-preferences': [{ status: 200, body: preferences }],
      'PUT /me/notification-preferences': [refusal],
    })
    openApp(<ApprovalChannelsContent />)
    await settle()
    act()
    await settle()
    expect(sentTo('PUT', '/me/notification-preferences')).toHaveLength(1)
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/^Could not update/)).toBeNull()
  })

  it('no lack of teams, which are of the other account or unknown', async () => {
    nav.path = '/members/invite'
    const list = held()
    network({ 'GET /me': [edge('me'), meOfOther], 'GET /members/manageable-teams': [list.step] })
    openApp(<InviteMemberPage />)
    await settle()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invitee' } })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'invitee@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await list.release(lists.ended)
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/^No teams are available/)).toBeNull()
  })
})

describe('a reload that the user cancels', () => {
  async function cancelled(routes: Record<string, Step[]> = {}) {
    nav.path = '/settings'
    network({ 'GET /me': [...opened, meOfOther], ...routes })
    const app = openApp(<SettingsContent />)
    await settle()
    await refresh()
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    return app
  }

  it('is asked for again when the page is used, which still sends nothing', async () => {
    const app = await cancelled()
    const before = allSent()
    app.goTo(<p>another page</p>)
    await settle()
    // The label of the menu asks by itself: only what the user does counts.
    await getDesktopRelease().catch(() => undefined)
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)

    app.goTo(<SettingsContent />)
    await settle()
    expect(browser.reloadPage.mock.calls.length).toBeGreaterThan(1)
    expect(allSent()).toEqual(before)
    expect(screen.queryByText(OTHER_USER.email)).toBeNull()
  })

  it('does not hold back who signs out and in again', async () => {
    await cancelled({
      'POST /auth/password-login': [loginAnswer(OTHER_USER)],
      [SAVE]: [edge('profileSaved')],
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Log out' })[0]!)
    await settle()
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: OTHER_USER.email } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await settle()
    expect(screen.getAllByText(OTHER_USER.email).length).toBeGreaterThan(0)
    await draft()
    await save()
    expect(sentTo('PUT', '/me/profile')).toHaveLength(1)
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
    expect(notices()).toEqual([])
  })
})

describe('the page that was reloaded', () => {
  async function switched() {
    await open({ 'GET /me': [...opened, meOfOther] })
    await draft()
    await refresh()
    expect(browser.reloadPage).toHaveBeenCalledTimes(1)
  }

  it('shows the other account without the draft, and says why once', async () => {
    await switched()
    await load({ 'GET /me': [meOfOther] })
    expect(screen.getAllByText(OTHER_USER.email).length).toBeGreaterThan(0)
    expect(screen.queryByText('Typed by one')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(notices()).toEqual([NOTICE])

    await load({ 'GET /me': [meOfOther] })
    expect(notices()).toEqual([])
  })

  it('says it only when it knows who is signed in', async () => {
    await switched()
    await load({ 'GET /me': [edge('meOutage'), meOfOther] })
    expect(notices()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await settle()
    expect(notices()).toEqual([NOTICE])
  })

  it('says nothing if there is no session any more, nor to who signs in then', async () => {
    await switched()
    await load({
      'GET /me': [edge('meSessionEnded'), edge('meSessionEnded'), edge('meSessionEnded')].concat(
        edge('me')
      ),
      'POST /auth/password-login': [loginAnswer(PAGE_USER)],
    })
    expect(inside()).toBe(false)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: PAGE_USER.email } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await settle()
    expect(inside()).toBe(true)
    await load({ 'GET /me': [edge('me')] })
    expect(notices()).toEqual([])
  })

  it('reloads without saying it where the browser keeps nothing', async () => {
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('no', 'QuotaExceededError')
    })
    await switched()
    blocked.mockRestore()
    await load({ 'GET /me': [meOfOther] })
    expect(notices()).toEqual([])
    expect(screen.getAllByText(OTHER_USER.email).length).toBeGreaterThan(0)
  })
})
