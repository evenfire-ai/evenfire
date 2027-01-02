import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { apiSend } from '@lib/api'
import { isPublicProfileUiPath } from '@lib/profileAppFrame'
import ConnectedAccountsPage from '../../connected-accounts/page'
import DesktopSetupPage from '../../desktop-setup/page'
import {
  ME_FAILURES,
  PAGE_USER,
  type Step,
  edge,
  held,
  loginAnswer,
  network,
  openApp,
  resetBrowser,
  sentTo,
  settle,
} from './__fixtures__/profileSessionRig'

/*
 * A change says for whom it is, and a page that does not know whose it is could not say it. So no
 * page can be used before it knows.
 */

const nav = vi.hoisted(() => ({ path: '/', replace: vi.fn(), push: vi.fn() }))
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

const originalFetch = globalThis.fetch
beforeEach(resetBrowser)
afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
})

const NOT_KNOWN: Array<[string, Step]> = [
  ...ME_FAILURES,
  ['a session that is over', edge('meSessionEnded')],
]
const CHANGE = 'POST /members/invite'
const changed = { [CHANGE]: [{ status: 200, body: {} }] }
const changes = () => sentTo('POST', '/members/invite').map(request => request.expectedUser)
const ofThePage = () => screen.queryByRole('button', { name: 'change something' })
const page = (
  <button onClick={() => void apiSend('POST', '/api/v1/members/invite', {})}>
    change something
  </button>
)
async function change() {
  fireEvent.click(ofThePage()!)
  await settle()
}

const paths = readdirSync(join(process.cwd(), 'app'), { recursive: true, encoding: 'utf8' })
  .filter(file => file === 'page.tsx' || file.endsWith('/page.tsx'))
  .map(file => `/${dirname(file)}`.replace('/.', '/').replace(/[[\]]/g, ''))
const withSession = paths.filter(path => !isPublicProfileUiPath(path))

it('the pages are found', () => {
  expect(withSession).toEqual(expect.arrayContaining(['/', '/members/invite', '/settings']))
})

describe.each(withSession)('%s', path => {
  beforeEach(() => void (nav.path = path))

  it('cannot be used until it knows whose it is, and its changes say so', async () => {
    const me = held()
    network({ 'GET /me': [me.step, edge('me')], ...changed })
    openApp(page)
    await settle()
    expect(ofThePage()).toBeNull()

    await me.release(edge('me'))
    await change()
    expect(changes()).toEqual([PAGE_USER.id])
  })

  it.each(NOT_KNOWN)('cannot be used after %s', async (_name, me) => {
    network({ 'GET /me': [me], ...changed })
    openApp(page)
    await settle()
    expect(ofThePage()).toBeNull()
  })
})

describe('the setup of the desktop, which has a gate of its own', () => {
  const AUTHORIZE = 'POST /invitations/desktop-authorization'
  const authorize = () => screen.queryByRole('button', { name: /^Authorize Desktop/ })
  beforeEach(() => void (nav.path = '/desktop-setup'))

  it('cannot be used until it knows whose it is, and its change says so', async () => {
    const me = held()
    // A refusal that stays in the page: success would open the desktop app.
    network({ 'GET /me': [me.step], [AUTHORIZE]: [{ status: 404, body: { error: 'not_found' } }] })
    openApp(<DesktopSetupPage />)
    await settle()
    expect(screen.getByRole('status', { name: 'Loading profile session' })).toBeInTheDocument()
    expect(screen.queryAllByRole('button')).toEqual([])

    await me.release(edge('me'))
    fireEvent.click(authorize()!)
    await settle()
    const sent = sentTo('POST', '/invitations/desktop-authorization')
    expect(sent.map(request => request.expectedUser)).toEqual([PAGE_USER.id])
  })

  it.each(NOT_KNOWN)('cannot be used after %s', async (_name, me) => {
    network({ 'GET /me': [me] })
    openApp(<DesktopSetupPage />)
    await settle()
    expect(screen.queryByRole('status', { name: 'Loading profile session' })).toBeNull()
    expect(authorize()).toBeNull()
  })
})

async function signIn() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: PAGE_USER.email } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await settle()
}

it('who signs in is known although /me cannot be read right after', async () => {
  nav.path = '/settings'
  network({
    'GET /me': [
      edge('meSessionEnded'),
      edge('meSessionEnded'),
      edge('meSessionEnded'),
      edge('meOutage'),
    ],
    'POST /auth/password-login': [loginAnswer(PAGE_USER)],
    ...changed,
  })
  openApp(page)
  await settle()
  await signIn()
  await change()
  expect(changes()).toEqual([PAGE_USER.id])
})

it('who signs in is known although the screen before reads while another tab signs out', async () => {
  nav.path = '/connected-accounts'
  const grant = {
    ownerKind: 'recipe',
    recipeNamespace: 'fixture',
    recipeName: 'recipe',
    oauthClientId: 'client',
    provider: 'google',
    background: false,
    updatedAt: '2026-01-01T00:00:00Z',
  }
  const path = '/oauth/grants/fixture/recipe/client'
  const revoked = { status: 200, body: {} }
  const first = held()
  const me = held()
  network({
    'GET /me': [edge('me'), me.step],
    'GET /oauth/grants': [{ status: 200, body: { grants: [grant] } }],
    [`DELETE ${path}`]: [first.step, revoked],
    'POST /auth/password-login': [loginAnswer(PAGE_USER)],
  })
  const revoke = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Actions for/ }))
    await settle()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke' }))
    await settle()
  }
  openApp(<ConnectedAccountsPage />)
  await settle()
  await revoke()
  fireEvent.click(screen.getAllByRole('button', { name: 'Log out' })[0]!)
  await settle()
  await signIn()
  // The other tab signs out, and the server confirms it after this page has read its list again.
  window.localStorage.setItem('profile_logout_unconfirmed', 'true')
  await first.release(revoked)
  window.localStorage.removeItem('profile_logout_unconfirmed')
  await me.release(edge('meOutage'))

  await revoke()
  expect(sentTo('DELETE', path).map(r => r.expectedUser)).toEqual([PAGE_USER.id, PAGE_USER.id])
})
