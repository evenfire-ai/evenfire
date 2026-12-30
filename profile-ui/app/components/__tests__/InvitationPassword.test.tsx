import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { PROFILE_ROUTES } from '@constants/routes'
import { reloadPage } from '@lib/reloadPage'
import type { InvitationPreview } from '@/app/types/api'
import { InvitationClient } from '../../invitations/[token]/InvitationClient'
import {
  type Answer,
  ME_FAILURES,
  OTHER_USER,
  PAGE_USER,
  type Step,
  edge,
  held,
  meOfOther,
  network,
  openApp,
  resetBrowser,
  sentTo,
  settle,
} from './__fixtures__/profileSessionRig'
import { installWebLocks } from './__fixtures__/webLocks'

/*
 * The first password of somebody who has just accepted an invitation, on its page: the only proof
 * the server takes while there is a cookie is the session of that cookie.
 */

const nav = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({
  usePathname: () => '/invitations/link',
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

const SEND = 'POST /invitations/password'
const RENEW = 'POST /auth/session/renew'
const LOGOUT = 'POST /auth/logout'
const SUBMIT = 'Set password and continue'
const OTHER_ACCOUNT = `You're signed in as ${OTHER_USER.email}, but this invitation is for ${PAGE_USER.email}. Log out to continue.`
const UNCONFIRMED =
  "We couldn't confirm your session. Your request was not completed. Try again in a moment."
const UNKNOWN =
  'We could not confirm whether your password change completed. Try signing in with the new password. If that does not work, request a new reset link.'
const OUTAGE = 'Account recovery is temporarily unavailable. Please try again shortly.'

const accepted: InvitationPreview = {
  id: '44444444-4444-4444-8444-444444444444',
  teamId: null,
  teamName: null,
  email: PAGE_USER.email,
  role: 'member',
  purpose: 'member_invitation',
  status: 'accepted',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  acceptedAt: new Date().toISOString(),
  userId: PAGE_USER.id,
  passwordPending: true,
}

const saved = edge('invitedPasswordSaved')
const expired = edge('invitedPasswordExpiredSession')
const sessionEnded = edge('invitedPasswordSessionEnded')
const ofAnother = edge('invitedPasswordOfAnotherAccount')
const ended = edge('meSessionEnded')

const originalFetch = globalThis.fetch
let locks: ReturnType<typeof installWebLocks>
beforeEach(() => {
  locks = installWebLocks()
  resetBrowser()
  vi.mocked(reloadPage).mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  locks.remove()
  globalThis.fetch = originalFetch
})

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const logOut = () => screen.queryByRole('button', { name: 'Log out' })
const attempts = () => sentTo('POST', '/invitations/password')
const renewals = () => sentTo('POST', '/auth/session/renew').length
const logouts = () => sentTo('POST', '/auth/logout').length

/** `me`: what `/me` answers after the first one, which the page asks when it opens. */
async function open(me: Step[], routes: Record<string, Step[]>, first: Step = edge('me')) {
  network({ 'GET /me': [first, ...me], ...routes })
  openApp(<InvitationClient invitationToken="link" initialInvitation={accepted} initialError="" />)
  await settle()
}

function fill(confirm = 'fixture-password') {
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: confirm } })
}

async function submit() {
  fill()
  click(SUBMIT)
  await settle()
}

function expectSaved() {
  expect(screen.getByRole('heading', { name: 'Password updated' })).toBeInTheDocument()
}

/** The form is still there, with what was written, and can be sent again. */
function expectForm() {
  expect(screen.getByLabelText('Password')).toHaveValue('fixture-password')
  expect(button(SUBMIT)).toBeEnabled()
}

/** `alert`: what it says besides how to go on. */
function expectLastScreen(alert?: string) {
  if (alert) expect(screen.getByRole('alert')).toHaveTextContent(alert)
  else expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('Sign in to continue with your account.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
    'href',
    PROFILE_ROUTES.login({ email: PAGE_USER.email })
  )
  expect(screen.getByRole('link', { name: 'Request a new recovery link' })).toHaveAttribute(
    'href',
    PROFILE_ROUTES.forgotPassword({ email: PAGE_USER.email })
  )
  expect(screen.queryByLabelText('Password')).toBeNull()
  expect(logOut()).toBeNull()
}

describe('with the session of the invited person', () => {
  it('is saved in one request while its token is in force', async () => {
    await open([], { [SEND]: [saved] })
    await submit()
    expectSaved()
    expect(attempts()).toHaveLength(1)
    expect(sentTo('GET', '/me')).toHaveLength(1)
  })

  it('is sent again once after renewing an expired token', async () => {
    await open([ended, edge('me')], { [RENEW]: [edge('renewed')], [SEND]: [expired, saved] })
    await submit()
    expectSaved()
    expect(renewals()).toBe(1)
    expect(attempts()).toHaveLength(2)
    expect(attempts()[1]).toEqual(attempts()[0])
  })

  it('is an error when it is refused again after renewing', async () => {
    await open([ended, edge('me')], { [RENEW]: [edge('renewed')], [SEND]: [expired] })
    await submit()
    expect(screen.getByRole('alert')).toHaveTextContent(UNCONFIRMED)
    expectForm()
    expect(attempts()).toHaveLength(2)
    expect(logouts()).toBe(0)
  })

  it.each(ME_FAILURES)('can be tried again when %s hides who is signed in', async (_name, me) => {
    await open([me, edge('me')], { [SEND]: [expired, saved] })
    await submit()
    expect(screen.getByRole('alert')).toHaveTextContent(UNCONFIRMED)
    expectForm()
    expect(attempts()).toHaveLength(1)
    expect(logouts()).toBe(0)
    click(SUBMIT)
    await settle()
    expectSaved()
  })

  it.each<[string, Step]>([['the session alive', edge('me')], ...ME_FAILURES])(
    'an outage of the route with %s keeps its error, and is not sent again alone',
    async (_name, me) => {
      await open([me], { [SEND]: [sessionEnded, saved] })
      await submit()
      expect(screen.getByRole('alert')).toHaveTextContent(OUTAGE)
      expectForm()
      expect(attempts()).toHaveLength(1)
      expect(logouts()).toBe(0)
      click(SUBMIT)
      await settle()
      expectSaved()
    }
  )

  it.each<[string, Step]>([['the invited person', edge('me')], ...ME_FAILURES])(
    'a refusal for its account keeps its error when /me gives %s',
    async (_name, me) => {
      await open([me], { [SEND]: [ofAnother] })
      await submit()
      expect(screen.getByRole('alert')).toHaveTextContent('Invitation is invalid or unavailable')
      expectForm()
      expect(logOut()).toBeNull()
      expect(renewals()).toBe(0)
    }
  )

  it.each([
    ['invitedPasswordAlreadySet', 'This account already has a password. Sign in instead.'],
    ['invitedPasswordLinkUsed', 'This invitation has already been used.'],
  ])('ends at the last screen when it was already set (%s)', async (name, message) => {
    await open([], { [SEND]: [edge(name)] })
    await submit()
    expectLastScreen(message)
    expect(sentTo('GET', '/me')).toHaveLength(1)
  })
})

describe('accepting', () => {
  const PENDING = 'Accept your Evenfire invitation.'
  const answers: Array<[string, Answer, string]> = [
    [
      'accepted',
      { status: 200, body: { ...accepted, accepted: true } },
      'Set your password to finish joining Evenfire.',
    ],
    ['refused', { status: 400, body: { error: 'Invitation is not pending' } }, PENDING],
  ]

  it.each(answers)(
    'announces nothing before the server answers: %s',
    async (_name, answer, then) => {
      const answered = held()
      const pending: InvitationPreview = { ...accepted, status: 'pending', acceptedAt: null }
      network({
        'GET /me': [edge('meWithoutSession')],
        'POST /invitations/accept': [answered.step],
      })
      openApp(
        <InvitationClient invitationToken="link" initialInvitation={pending} initialError="" />
      )
      await settle()
      const announced = screen.getByRole('status')
      expect(announced).toHaveTextContent(PENDING)

      click('Accept invitation')
      await settle()
      expect(sentTo('POST', '/invitations/accept')).toHaveLength(1)
      expect(announced).toHaveTextContent(PENDING)

      await answered.release(answer)
      expect(announced).toHaveTextContent(then)
    }
  )
})

describe('with the session over', () => {
  it.each<[string, Step]>([
    ['expired', expired],
    ['in force', sessionEnded],
  ])('and its token %s, deletes the cookie and shows the last screen', async (_name, answer) => {
    await open([ended], { [SEND]: [answer] })
    await submit()
    expectLastScreen()
    expect(attempts()).toHaveLength(1)
    expect(renewals()).toBe(1)
    expect(logouts()).toBe(1)
  })

  it('announces the last screen, which has no alert', async () => {
    await open([ended], { [SEND]: [expired] })
    const announced = screen.getByRole('status')
    expect(announced).toHaveTextContent('Set your password to finish joining Evenfire.')
    await submit()
    expectLastScreen()
    expect(screen.getByRole('status')).toBe(announced)
    expect(announced).toHaveTextContent('Sign in to continue with your account.')
  })

  it('shows it too to who came from the email and has none, after an outage', async () => {
    const outage = edge('invitedPasswordUnavailableWithoutSession')
    await open(
      [edge('meWithoutSession')],
      { [SEND]: [outage], [RENEW]: [edge('renewWithoutSession')] },
      edge('meWithoutSession')
    )
    await submit()
    expectLastScreen()
    expect(attempts()).toHaveLength(1)
  })

  it('deletes the cookie before anybody else can sign in', async () => {
    const logout = held()
    await open([ended], { [SEND]: [expired], [LOGOUT]: [logout.step] })
    await submit()
    expect(logouts()).toBe(1)
    let free = false
    void locks.request('profile_session', {}, async () => void (free = true))
    await settle()
    expect(free).toBe(false)
    expect(button('Saving...')).toBeDisabled()
    await logout.release({ status: 200, body: { ok: true, sessionPresented: true } })
    expect(free).toBe(true)
    expectLastScreen()
  })
})

describe('with somebody else signed in', () => {
  const renewed = { [RENEW]: [edge('renewed')] }
  const ways: Array<[string, Step[], Record<string, Step[]>]> = [
    ['a token in force', [meOfOther], { [SEND]: [ofAnother] }],
    ['an expired token', [ended, meOfOther], { ...renewed, [SEND]: [expired] }],
    ['an outage of the route', [meOfOther], { [SEND]: [sessionEnded] }],
  ]

  it.each(ways)('says who, and leaves that session alone: %s', async (_name, me, routes) => {
    await open(me, routes, meOfOther)
    await submit()
    expect(screen.getByRole('alert')).toHaveTextContent(OTHER_ACCOUNT)
    expectForm()
    expect(logOut()).toBeEnabled()
    expect(attempts()).toHaveLength(1)
    expect(logouts()).toBe(0)
    expect(reloadPage).not.toHaveBeenCalled()
  })

  it('does not load the page again for it, although it had read another account', async () => {
    await open([meOfOther], { [SEND]: [ofAnother] }, edge('me'))
    await submit()
    expect(screen.getByRole('alert')).toHaveTextContent(OTHER_ACCOUNT)
    expect(reloadPage).not.toHaveBeenCalled()
  })

  it.each(ways)('signs out in the click and shows the last screen: %s', async (...way) => {
    const [, me, routes] = way
    await open(me, routes, meOfOther)
    await submit()
    const release = await locks.holdElsewhere()
    click('Log out')
    expect(logouts()).toBe(1)
    expectLastScreen()
    expect(screen.queryByText(OTHER_ACCOUNT)).toBeNull()
    release()
    await settle()
    expect(attempts()).toHaveLength(1)
  })

  it('warns about a sign-out that the server did not confirm, like any other', async () => {
    await open([meOfOther], { [SEND]: [ofAnother], [LOGOUT]: ['network error'] }, meOfOther)
    await submit()
    click('Log out')
    await settle()
    expectLastScreen()
    expect(screen.getByText(/^You are signed out here, but the server could not/)).toBeVisible()
  })

  it('does not offer to sign out while the password is being sent again', async () => {
    const second = held()
    await open([meOfOther], { [SEND]: [ofAnother, second.step] }, meOfOther)
    await submit()
    click(SUBMIT)
    expect(logOut()).toBeNull()
    await settle()
    expect(logOut()).toBeNull()
    await second.release(saved)
    expectSaved()
    expect(logouts()).toBe(0)
  })

  it('forgets it when the form itself has a mistake', async () => {
    await open([meOfOther], { [SEND]: [ofAnother] }, meOfOther)
    await submit()
    fill('fixture-mistyped')
    click(SUBMIT)
    expect(screen.getByRole('alert')).toHaveTextContent('Passwords do not match.')
    expect(logOut()).toBeNull()
  })
})

describe('without an answer', () => {
  const expectUnknown = () => {
    expect(screen.getByRole('alert')).toHaveTextContent(UNKNOWN)
    expect(screen.getByText('Sign in to continue with your account.')).toBeInTheDocument()
    expect(screen.queryByText(/^Set your password to finish/)).toBeNull()
    expect(screen.getByRole('link', { name: 'Try signing in' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Request a new recovery link' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(attempts()).toHaveLength(1)
  }

  it.each<[string, Step]>([
    ['the network fails', 'network error'],
    ['nobody can read it', { status: 200, body: '<html>' }],
    ['it is empty', { status: 200, body: '' }],
  ])('says that it may have been saved: %s', async (_name, answer) => {
    await open([], { [SEND]: [answer] })
    await submit()
    expectUnknown()
  })
})
