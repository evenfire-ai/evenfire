import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { acceptInvitation } from '@lib/api'
import { ChannelsContent } from '../../channels/ChannelsContent'
import ConnectedAccountsPage from '../../connected-accounts/page'
import DesktopSetupPage from '../../desktop-setup/page'
import MemberDetailsPage from '../../members/[userId]/page'
import MembersPage from '../../members/page'
import { ApprovalChannelsContent } from '../../settings/ApprovalChannelsContent'
import { SettingsContent } from '../../settings/SettingsContent'
import {
  type Answer,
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

/*
 * The cookie the pages hold here is one the server can renew. What `/me` and the renew answer is the
 * order of each test; everything between the click and the network is the real code.
 */

const nav = vi.hoisted(() => ({ path: '/settings', replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useParams: () => ({ userId: 'member-1' }),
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
const UNCONFIRMED =
  "We couldn't confirm your session. Your request was not completed. Try again in a moment."
const LIST = 'GET /members/manageable-teams'
const RENEW = 'POST /auth/session/renew'
const SAVE = 'PUT /me/profile'
const CHANGE = 'PUT /me/password'
const expired = lists.ended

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
const meCalls = () => sentTo('GET', '/me').length
const renewals = () => sentTo('POST', '/auth/session/renew').length
const inside = () => screen.queryByText(LOGIN) === null

/** `/me` as the gate and Settings read it on opening, and then as the test says. */
const meThen = (...steps: Step[]) => ({ 'GET /me': [edge('me'), edge('me'), ...steps] })
const over = [edge('meSessionEnded'), edge('meSessionEnded')]

async function openSettings(routes: Record<string, Step[]>) {
  network(routes)
  const app = openApp(<SettingsContent />)
  await settle()
  return app
}

async function saveProfile() {
  click('Edit')
  const dialog = within(await screen.findByRole('dialog', { name: 'Edit profile' }))
  fireEvent.change(dialog.getByLabelText('Display name'), { target: { value: 'Saved name' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
  await settle()
}

async function changePassword() {
  click('Update password')
  const dialog = within(screen.getByRole('dialog', { name: 'Update password' }))
  for (const label of ['Current password', 'New password', 'Confirm new password']) {
    fireEvent.change(dialog.getByLabelText(label), { target: { value: 'fixture-password' } })
  }
  fireEvent.click(dialog.getByRole('button', { name: 'Update password' }))
  await settle()
}

async function logIn() {
  fireEvent.change(await screen.findByLabelText('Email'), { target: { value: PAGE_USER.email } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
  click('Sign in')
  await settle()
}

describe('a request whose token has expired', () => {
  it('is sent again once after renewing, and the page never notices', async () => {
    await openSettings({
      ...meThen(edge('meSessionEnded'), edge('me')),
      [RENEW]: [edge('renewed')],
      [SAVE]: [expired, edge('profileSaved')],
    })
    await saveProfile()

    const saves = sentTo('PUT', '/me/profile')
    expect(saves).toHaveLength(2)
    expect(saves[1]).toEqual(saves[0])
    expect(renewals()).toBe(1)
    expect(screen.getByText('Profile settings saved.')).toBeInTheDocument()
    expect(screen.getByText('Saved name')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens the page as if nothing had happened', async () => {
    await openSettings({
      'GET /me': [edge('meSessionEnded'), edge('meSessionEnded'), edge('me')],
      [RENEW]: [edge('renewed')],
    })
    expect(renewals()).toBe(1)
    expect(screen.getAllByText(PAGE_USER.email).length).toBeGreaterThan(0)
    expect(inside()).toBe(true)
  })

  it('is sent again too for who has just signed in', async () => {
    await openSettings({
      'GET /me': [...over, edge('meSessionEnded'), edge('me'), edge('me')].concat(
        edge('meSessionEnded'),
        edge('me')
      ),
      [RENEW]: [edge('renewRefused'), edge('renewed')],
      [SAVE]: [expired, edge('profileSaved')],
      'POST /auth/password-login': [loginAnswer(PAGE_USER)],
    })
    expect(inside()).toBe(false)
    await logIn()
    await saveProfile()
    expect(sentTo('PUT', '/me/profile')).toHaveLength(2)
    expect(screen.getByText('Profile settings saved.')).toBeInTheDocument()
  })

  it('finishes although the user has gone to another page meanwhile', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const me = held()
    const app = await openSettings({
      ...meThen(me.step, edge('me')),
      [RENEW]: [edge('renewed')],
      [SAVE]: [expired, edge('profileSaved')],
    })
    await saveProfile()
    expect(button('Saving...')).toBeDisabled()
    nav.path = '/channels'
    app.goTo(<p>another page</p>)
    await me.release(edge('meSessionEnded'))

    expect(sentTo('PUT', '/me/profile')).toHaveLength(2)
    expect(screen.getByText('Profile settings saved.')).toBeInTheDocument()
    expect(screen.getByText('another page')).toBeInTheDocument()
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('goes to the login, and is not sent again, when the cookie is of another account', async () => {
    await openSettings({
      ...meThen(edge('meSessionEnded'), meOfOther),
      [RENEW]: [edge('renewed')],
      [SAVE]: [expired, edge('profileSaved')],
    })
    await saveProfile()
    expect(renewals()).toBe(1)
    expect(inside()).toBe(false)
    expect(screen.queryByText(OTHER_USER.email)).toBeNull()
    expect(sentTo('PUT', '/me/profile')).toHaveLength(1)
  })
})

it('a page still asking who it is stops waiting when an invitation is accepted in it', async () => {
  const me = held()
  network({
    'GET /me': [me.step],
    'POST /invitations/accept': [{ status: 200, body: { accepted: true } }],
  })
  openApp(<SettingsContent />)
  await settle()
  await acceptInvitation('synthetic-link', 'invitee@example.test')
  await me.release(edge('meSessionEnded'))
  expect(meCalls()).toBe(1)
  expect(screen.queryByRole('status', { name: 'Loading profile session' })).toBeNull()
  expect(inside()).toBe(false)
})

describe('a session that is over', () => {
  it.each<[string, Record<string, Step[]>, () => Promise<void>]>([
    [
      'a read',
      meThen(...over),
      async () => {
        click('Refresh settings')
        await settle()
      },
    ],
    ['a save', { ...meThen(...over), [SAVE]: [expired] }, saveProfile],
    ['the password', { ...meThen(...over), [CHANGE]: [edge('passwordRefused')] }, changePassword],
  ])('shows the login after %s', async (_name, routes, act) => {
    await openSettings(routes)
    expect(inside()).toBe(true)
    await act()
    expect(renewals()).toBe(1)
    expect(inside()).toBe(false)
  })

  async function openWithRefusals(list: Step) {
    const release = held()
    const me = held()
    nav.path = '/channels'
    network({
      'GET /me': [edge('me'), me.step, edge('meSessionEnded')],
      'GET /desktop/release': [release.step],
      [LIST]: [list],
    })
    openApp(<p>a page</p>)
    await settle()
    await release.release(expired)
    return me
  }

  it('shows the login when the release label is the first to notice, and a list the second', async () => {
    const list = held()
    const me = await openWithRefusals(list.step)
    await list.release(expired)
    await me.release(edge('meSessionEnded'))
    expect(renewals()).toBe(1)
    expect(inside()).toBe(false)
  })

  it('leaves the page alone when only the release label has noticed', async () => {
    const me = await openWithRefusals(lists.oneTeam)
    await me.release(edge('meSessionEnded'))
    expect(renewals()).toBe(1)
    expect(inside()).toBe(true)
    expect(screen.getByText('a page')).toBeInTheDocument()
  })
})

describe('an answer that arrives after the same user has signed in again', () => {
  const updated: Answer = { status: 200, body: { updated: true } }

  it.each<[string, string, Step, () => Promise<void>]>([
    ['a refused save', SAVE, expired, saveProfile],
    ['a refused password', CHANGE, edge('passwordRefused'), changePassword],
    ['a password that was changed', CHANGE, updated, changePassword],
  ])('%s does nothing to the new session', async (_name, route, answer, act) => {
    const late = held()
    const list = held()
    await openSettings({
      ...meThen(...over, edge('me'), edge('me'), edge('meSessionEnded')),
      [route]: [late.step],
      [LIST]: [list.step, lists.oneTeam],
      'POST /auth/password-login': [loginAnswer(PAGE_USER)],
    })
    await act()
    await list.release(expired)
    expect(inside()).toBe(false)
    await logIn()
    expect(inside()).toBe(true)
    const before = { me: meCalls(), renewals: renewals() }

    await late.release(answer)
    expect({ me: meCalls(), renewals: renewals() }).toEqual(before)
    expect(sentTo('POST', '/auth/logout')).toHaveLength(0)
    expect(inside()).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a refused read does not answer for the one of the new session', async () => {
    const late = held()
    const list = held()
    await openSettings({
      ...meThen(...over, edge('me'), edge('me'), edge('meSessionEnded')),
      [LIST]: [late.step, list.step],
      [SAVE]: [expired],
      'POST /auth/password-login': [loginAnswer(PAGE_USER)],
    })
    const loading = () => document.querySelector('.cu-sidebar__item--loading') !== null
    await saveProfile()
    expect(inside()).toBe(false)
    await logIn()
    expect(loading()).toBe(true)
    const before = meCalls()

    await late.release(expired)
    expect(meCalls()).toBe(before)
    expect(inside()).toBe(true)
    // The menu still waits for the list of this session.
    expect(loading()).toBe(true)
    await list.release(lists.oneTeam)
    expect(screen.getByRole('link', { name: 'Members' })).toBeInTheDocument()
  })
})

describe('a session that cannot be confirmed', () => {
  const ACCOUNTS = 'GET /workflow-approval-mediums'
  const PREFERENCES = 'GET /me/notification-preferences'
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
  const grant = {
    ownerKind: 'recipe',
    recipeNamespace: 'team-ns',
    recipeName: 'calendar-plugin',
    oauthClientId: 'google',
    provider: 'google',
    background: true,
    updatedAt: '2026-09-20T00:00:00.000Z',
  }
  const ok = (body: unknown): Answer => ({ status: 200, body })
  const channels = {
    'GET /workflow-approval-mediums/targets': [ok({ items: [target] })],
    [ACCOUNTS]: [ok({ items: [account], identities: [] })],
    [PREFERENCES]: [ok(preferences)],
  }
  const grants = { 'GET /oauth/grants': [ok({ grants: [grant] })] }

  type Site = {
    path: string
    page: ReactNode
    routes: Record<string, Step[]>
    /** The route that finds the token expired. */
    refused: string
    /** Without it, the page finds it while it loads. */
    act?: () => unknown
    /** What the user presses to try again. */
    again?: string
  }
  const refresh = (name: string) => () => click(name)
  const SITES: Record<string, Site> = {
    'loading Settings': {
      path: '/settings',
      page: <SettingsContent />,
      routes: { 'GET /workflow-approval-mediums/targets': [lists.empty] },
      refused: 'GET /workflow-approval-mediums/targets',
      act: refresh('Refresh settings'),
      again: 'Refresh settings',
    },
    'saving the profile': {
      path: '/settings',
      page: <SettingsContent />,
      routes: {},
      refused: SAVE,
      act: saveProfile,
      again: 'Save',
    },
    'the desktop address in Settings': {
      path: '/settings',
      page: <SettingsContent />,
      routes: {},
      refused: 'GET /desktop/environment',
      act: refresh('Setup desktop app'),
    },
    'loading the approval channels': {
      path: '/approval-channels',
      page: <ApprovalChannelsContent />,
      routes: channels,
      refused: PREFERENCES,
      act: refresh('Refresh approval channels'),
      again: 'Refresh approval channels',
    },
    'sending plugin notifications outside': {
      path: '/approval-channels',
      page: <ApprovalChannelsContent />,
      routes: channels,
      refused: 'PUT /me/notification-preferences',
      act: () => fireEvent.click(screen.getByRole('checkbox')),
      again: 'Refresh approval channels',
    },
    'choosing the preferred channel': {
      path: '/approval-channels',
      page: <ApprovalChannelsContent />,
      routes: channels,
      refused: 'PUT /me/notification-preferences',
      act: () => {
        click('Edit preferred channel')
        fireEvent.change(screen.getByRole('combobox'), { target: { value: account.id } })
        click('Save')
      },
      again: 'Save',
    },
    'loading the connected accounts': {
      path: '/connected-accounts',
      page: <ConnectedAccountsPage />,
      routes: {},
      refused: 'GET /oauth/grants',
    },
    'revoking a connected account': {
      path: '/connected-accounts',
      page: <ConnectedAccountsPage />,
      routes: grants,
      refused: 'DELETE /oauth/grants/team-ns/calendar-plugin/google',
      act: () => {
        click('Actions for calendar-plugin')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke' }))
      },
      again: 'Actions for calendar-plugin',
    },
    'loading the members': {
      path: '/members',
      page: <MembersPage />,
      routes: {},
      refused: 'GET /members',
      again: 'Refresh members',
    },
    'loading one member': {
      path: '/members/member-1',
      page: <MemberDetailsPage />,
      routes: {},
      refused: 'GET /members/member-1',
      again: 'Refresh member',
    },
    'loading the social channels': {
      path: '/channels/telegram',
      page: <ChannelsContent activeChannel="telegram" />,
      routes: channels,
      refused: ACCOUNTS,
      act: refresh('Refresh social channels'),
      again: 'Refresh social channels',
    },
    'closing the dialog of a channel': {
      path: '/channels/telegram',
      page: <ChannelsContent activeChannel="telegram" />,
      routes: channels,
      refused: ACCOUNTS,
      act: async () => {
        click('Connect Telegram')
        await settle()
        click('Close')
      },
      again: 'Connect Telegram',
    },
    'authorizing Desktop': {
      path: '/desktop-setup',
      page: <DesktopSetupPage />,
      routes: {},
      refused: 'POST /invitations/desktop-authorization',
      act: refresh(`Authorize Desktop for ${PAGE_USER.email}`),
      again: `Authorize Desktop for ${PAGE_USER.email}`,
    },
  }

  const outcomes: Array<[string, Record<string, Step[]>]> = [
    ['the renew fails', { [RENEW]: [edge('renewUnavailable')] }],
    // Renewed or not, the server refuses the request again.
    ['it is refused twice', { 'GET /me': [edge('me')] }],
  ]

  describe.each(outcomes)('because %s', (_why, answers) => {
    it.each(Object.entries(SITES))('says so when %s', async (_name, site) => {
      const { path, page, routes, refused, act, again } = site
      nav.path = path
      const failing = { 'GET /me': [edge('meSessionEnded')], [refused]: [expired], ...answers }
      if (act) {
        network({ ...routes, 'GET /me': [edge('me')] })
        openApp(page)
        await settle()
        network({ ...routes, ...failing })
        await act()
      } else {
        network({ ...routes, ...failing, 'GET /me': [edge('me'), ...failing['GET /me']] })
        openApp(page)
      }
      await settle()

      const [method, route] = refused.split(' ') as [string, string]
      expect(sentTo(method, route).length).toBeGreaterThan(0)
      expect(screen.getAllByText(UNCONFIRMED).length).toBeGreaterThan(0)
      expect(inside()).toBe(true)
      expect(screen.queryByText('Profile is temporarily unavailable')).toBeNull()
      if (again) expect(button(again)).toBeEnabled()
    })
  })

  const slackTarget = { ...target, medium: 'slack' }
  const slackAccount = { ...account, medium: 'slack', targets: [slackTarget] }
  const identity = {
    id: 'identity-1',
    medium: 'slack',
    providerWorkspaceId: 'workspace-1',
    createdAt: '2026-09-20T00:00:00.000Z',
  }
  const menuItem = (menu: string, item: string) => {
    click(menu)
    fireEvent.click(screen.getByRole('menuitem', { name: item }))
  }

  it.each<[string, string, Answer, () => Promise<void>, string]>([
    [
      'disconnecting an account',
      'DELETE /workflow-approval-mediums/account-1',
      ok({ deleted: true }),
      async () => {
        menuItem('Actions for Operations', 'Delete connection')
        fireEvent.click(await screen.findByRole('button', { name: 'Delete connection' }))
      },
      'Slack identity disconnected.',
    ],
    [
      'removing an identity',
      'DELETE /workflow-approval-mediums/identities/identity-1',
      ok({ deleted: true }),
      async () => {
        menuItem('Actions for Slack identity in workspace-1', 'Remove')
        fireEvent.click(await screen.findByRole('button', { name: 'Remove identity' }))
      },
      'Slack identity removed.',
    ],
    [
      'renaming a conversation',
      'PATCH /workflow-approval-mediums/account-1/display-name',
      ok({ account: { ...slackAccount, displayName: 'Renamed' } }),
      async () => {
        menuItem('Actions for Operations', 'Edit display name')
        const dialog = within(await screen.findByRole('dialog'))
        fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Renamed' } })
        fireEvent.click(dialog.getByRole('button', { name: /save/i }))
      },
      'Conversation display name saved.',
    ],
  ])(
    'after %s says that it was done, and that the list could not be read',
    async (_name, route, done, act, message) => {
      nav.path = '/channels/slack'
      const routes = {
        'GET /workflow-approval-mediums/targets': [ok({ items: [slackTarget] })],
        [ACCOUNTS]: [ok({ items: [slackAccount], identities: [identity] })],
      }
      network({ ...routes, 'GET /me': [edge('me')] })
      openApp(<ChannelsContent activeChannel="slack" />)
      await settle()
      network({
        ...routes,
        'GET /me': [edge('meSessionEnded')],
        [RENEW]: [edge('renewUnavailable')],
        [ACCOUNTS]: [expired],
        [route]: [done],
      })
      await act()
      await settle()

      const [method, path] = route.split(' ') as [string, string]
      expect(sentTo(method, path)).toHaveLength(1)
      expect(screen.getByText(message)).toBeInTheDocument()
      expect(screen.getAllByText(UNCONFIRMED)).toHaveLength(1)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(button('Refresh social channels')).toBeEnabled()
    }
  )
})
