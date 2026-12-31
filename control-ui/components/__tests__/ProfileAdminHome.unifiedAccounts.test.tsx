import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Administrator, AdministratorInvitation } from '@lib/administrators.types'
import type { AdminUser } from '@lib/api'
import { clearAdminAuthToken, setControlUIReadPrincipal } from '@lib/api'
import { subscribeRootToast } from '@lib/rootToast'
import { ProfileAdminHome } from '../ProfileAdminHome'
import type { ProfileAdminTab } from '../ProfileAdminHome.types'
import {
  ADA,
  BO,
  CLEO,
  administrator,
  operatorLink,
  personContext,
} from './fixtures/administrators'
import { held, stubControlApi, timedOut } from './fixtures/controlApiStub'

const push = vi.hoisted(() => vi.fn())
const showToast = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@components/Toast', () => ({ useToast: () => ({ showToast }) }))
// Only the list of the old accounts asks for it.
vi.mock('@components/AuthContext', () => ({
  useAuth: () => ({ authState: { id: 'somebody-else', username: 'ops', email: null } }),
}))

const LIST = 'GET /admin/control-admins'
const CAPABILITIES = 'GET /admin/auth/capabilities'
const LINK = (id: string) => `GET /admin/control-admins/${id}/gfs-operator-link`
const OVERVIEW = 'GET /admin/profile-admin/overview'

/** mapAdminUserRow in control-api/src/services/directory/users.ts, as the overview has it. */
const member = (over: Partial<AdminUser>): AdminUser => ({
  id: CLEO,
  email: 'cleo@example.com',
  name: 'Cleo',
  picture: null,
  displayName: null,
  controlAdminId: null,
  activeTeamCount: 0,
  teams: [],
  passwordPendingFromAcceptedInvitation: false,
  lifecycleState: 'active',
  ...over,
})

const ada = administrator({ isCurrent: true })
const bo = administrator({ id: BO, name: 'Bo', email: 'bo@example.com', adminGeneration: '4' })

const invitation: AdministratorInvitation = {
  id: '44444444-4444-4444-8444-444444444444',
  email: 'dee@example.com',
  status: 'opened',
  expiresAt: '2026-12-30T10:00:00.000Z',
  createdAt: '2026-12-29T10:00:00.000Z',
  invitedBy: { id: BO, displayName: 'Bo' },
}

let api: ReturnType<typeof stubControlApi>
const mode = (identityMode: string) => ({ body: { identityMode, setup: 'done' } })
const overviewOf = (users: AdminUser[]) => ({
  teams: [],
  users,
  pendingInvitations: [],
  teamAgentCounts: {},
  teamContextCounts: {},
})
const listed = (admins: Administrator[], invitations: AdministratorInvitation[] = []) => ({
  body: { admins, invitations },
})

beforeEach(() => {
  api = stubControlApi({
    [CAPABILITIES]: mode('canonical'),
    [LIST]: listed([ada, bo]),
    [OVERVIEW]: {
      body: overviewOf([
        // An old account has the address of a member who does not administer.
        member({ controlAdminId: '55555555-5555-4555-8555-555555555555' }),
        member({ id: ADA, name: 'Ada', email: 'ada@example.com' }),
        member({
          id: BO,
          name: 'Bo',
          email: 'bo@example.com',
          passwordPendingFromAcceptedInvitation: true,
        }),
      ]),
    },
    [`GET /admin/users/${BO}/context`]: {
      body: personContext({ isAdministrator: true, adminGeneration: '4' }),
    },
  })
})

afterEach(() => {
  cleanup()
  expect(api.unexpected).toEqual([])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const show = (activeTab: ProfileAdminTab, highlightedAdminId?: string) =>
  render(<ProfileAdminHome activeTab={activeTab} highlightedAdminId={highlightedAdminId} />)

async function actionsOf(name: string) {
  const trigger = await screen.findByRole('button', { name })
  fireEvent.click(trigger)
  const labels = screen.getAllByRole('menuitem').map(item => item.textContent)
  return { trigger, labels }
}

const choose = (label: string) => fireEvent.click(screen.getByRole('menuitem', { name: label }))

describe('the list of administrators', () => {
  it('shows member accounts, marks the own one and says when an account was created', async () => {
    show('admins')
    const row = (await screen.findByRole('button', { name: 'Ada' })).closest('tr')!
    expect(within(row).getByText('You')).toBeInTheDocument()
    expect(within(row).getByText('ada@example.com')).toBeInTheDocument()
    expect(screen.getAllByText('You')).toHaveLength(1)
    expect(screen.getByRole('columnheader', { name: /Account created/ })).toBeInTheDocument()
    expect(screen.queryByText(/last sign-in|administrator since/i)).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Admins (2)' })).toBeInTheDocument()
  })

  it('no demote or retire control on your own row', async () => {
    show('admins')
    expect((await actionsOf('Actions for Ada')).labels).toEqual(['View member details'])
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    cleanup()
    api.on(OVERVIEW, { body: overviewOf([]) })
    show('admins')
    expect((await actionsOf('Actions for Bo')).labels).toEqual([
      'View member details',
      'Send email about admin access',
      'Demote',
      'Remove',
    ])
  })

  it('opens the member account of a row', async () => {
    show('admins', BO)
    const row = await screen.findByRole('row', { name: 'Open member Bo' })
    expect(row).toHaveAttribute('data-highlighted', 'true')
    fireEvent.click(row)
    expect(push).toHaveBeenCalledWith(`/users-and-teams/users/${BO}`)
  })

  it('demotes after the confirmation and loads the list again', async () => {
    api.on(`POST /admin/users/${BO}/demote`, {
      body: { outcome: 'changed', userId: BO, generation: '5' },
    })
    show('admins')
    await actionsOf('Actions for Bo')
    choose('Demote')
    const dialog = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    api.on(LIST, listed([ada]))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Demote' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Bo' })).not.toBeInTheDocument()
    )
    expect(api.sent(LIST)).toHaveLength(2)
    expect(api.writes()).toHaveLength(1)
  })

  it('shows open invitations with whoever sent them, and cancels one', async () => {
    api.on(LIST, listed([ada, bo], [invitation]))
    api.on(`DELETE /admin/control-admin-invitations/${invitation.id}`, { body: { revoked: true } })
    show('admins')
    const row = (await screen.findByText('dee@example.com')).closest('tr')!
    expect(within(row).getByText('Link opened')).toBeInTheDocument()
    expect(within(row).getByText('Bo')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Admins (2, 1 pending)' })).toBeInTheDocument()

    await actionsOf('Actions for invitation dee@example.com')
    choose('Cancel invitation')
    api.on(LIST, listed([ada, bo]))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))
    await waitFor(() => expect(screen.queryByText('dee@example.com')).not.toBeInTheDocument())
  })

  it('an earlier answer does not overwrite a later one', async () => {
    const slow = held()
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    api.on(LIST, slow.answer)
    api.on(`POST /admin/users/${BO}/demote`, {
      body: { outcome: 'changed', userId: BO, generation: '5' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reload admins' }))
    await actionsOf('Actions for Bo')
    choose('Demote')
    const dialog = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    api.on(LIST, listed([ada]))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Demote' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Bo' })).not.toBeInTheDocument()
    )
    slow.resolve(listed([ada, bo]))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByRole('button', { name: 'Bo' })).not.toBeInTheDocument()
  })

  it('keeps the table and says why the list could not be loaded', async () => {
    api.on(LIST, { status: 500, body: { error: 'internal' } })
    show('admins')
    expect(await screen.findAllByText(/500/)).not.toHaveLength(0)
    expect(screen.getByRole('columnheader', { name: /Account created/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Admins' })).toBeInTheDocument()
    api.on(LIST, listed([ada]))
    fireEvent.click(screen.getByRole('button', { name: 'Reload admins' }))
    expect(await screen.findByRole('button', { name: 'Ada' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Admins (1)' })).toBeInTheDocument()
  })
})

describe('the mail that tells an administrator that they are one', () => {
  const MAIL = `POST /admin/control-admins/${BO}/onboarding-email`
  const LABEL = 'Send email about admin access'
  const eve = administrator({ id: CLEO, name: 'Eve', email: 'eve@example.com' })

  async function send() {
    await actionsOf('Actions for Bo')
    choose(LABEL)
    const dialog = await screen.findByRole('alertdialog', { name: 'Send Bo an email?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send email' }))
  }

  it('goes out after a confirmation that says what it is not', async () => {
    api.on(MAIL, { body: { sent: true } })
    show('admins')
    await actionsOf('Actions for Bo')
    choose(LABEL)
    const dialog = await screen.findByRole('alertdialog', { name: 'Send Bo an email?' })
    expect(dialog).toHaveTextContent(/bo@example\.com.*no invitation and sets no password/)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(api.writes()).toEqual([])

    await send()
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith('Email about admin access sent to bo@example.com.', {
        tone: 'success',
      })
    )
    expect(api.writes()).toHaveLength(1)
    expect(api.sent(MAIL)[0].body).toEqual({
      observedGeneration: '4',
      observedEmail: 'bo@example.com',
    })
    expect(api.sent(LIST)).toHaveLength(1)
  })

  // Bo has accepted an invitation and has no password yet, see the overview above.
  it('comes after the mail for a missing password, which is the same one as for members', async () => {
    const PASSWORD = `POST /admin/users/${BO}/invitations/password-setup/resend`
    api.on(LIST, listed([ada, bo, eve]))
    api.on(PASSWORD, {
      body: { sent: true, id: 'invitation-1', email: 'bo@example.com', teamId: null },
    })
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    await actionsOf('Actions for Bo')
    await screen.findByRole('menuitem', { name: 'Send password reset' })
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'View member details',
      'Send password reset',
      LABEL,
      'Demote',
      'Remove',
    ])
    choose('Send password reset')
    await waitFor(() => expect(api.sent(PASSWORD)).toHaveLength(1))
    expect(api.sent(MAIL)).toHaveLength(0)

    await actionsOf('Actions for Bo')
    choose(LABEL)
    const dialog = await screen.findByRole('alertdialog', { name: 'Send Bo an email?' })
    expect(dialog).toHaveTextContent('send them the password reset first')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect((await actionsOf('Actions for Eve')).labels).toEqual([
      'View member details',
      LABEL,
      'Demote',
      'Remove',
    ])
  })

  it('target_changed loads the list again, and the next mail goes to who is there now', async () => {
    api.on(MAIL, { status: 409, body: { error: 'target_changed' } })
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    api.on(LIST, listed([ada, { ...bo, email: 'bo@example.org', adminGeneration: '5' }]))
    await send()
    expect(await screen.findByText('bo@example.org')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'bo@example.com: No email was sent this time. This account was changed'
    )
    api.on(MAIL, { body: { sent: true } })
    await send()
    await waitFor(() => expect(api.sent(MAIL)).toHaveLength(2))
    expect(api.sent(MAIL)[1].body).toEqual({
      observedGeneration: '5',
      observedEmail: 'bo@example.org',
    })
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('is not offered again when the service has to be updated first', async () => {
    api.on(LIST, listed([ada, bo, eve]))
    api.on(MAIL, { status: 501, body: { error: 'onboarding_email_not_supported' } })
    show('admins')
    await send()
    expect(await screen.findByRole('alert')).toHaveTextContent(/has to be updated first/)
    await actionsOf('Actions for Eve')
    const item = screen.getByRole('menuitem', { name: new RegExp(LABEL) })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(item)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.sent(LIST)).toHaveLength(1)
  })

  it('a failed one takes nobody from the list and loads nothing again', async () => {
    api.on(MAIL, { status: 503, body: { error: 'member_registration_unavailable' } })
    show('admins')
    await send()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^bo@example\.com: The email could not be sent.*an administrator all the same/
    )
    expect(screen.getByRole('button', { name: 'Bo' })).toBeInTheDocument()
    expect(api.sent(LIST)).toHaveLength(1)
    expect(showToast).not.toHaveBeenCalled()
  })

  it.each([
    [{ body: { sent: true } }, /^Email about admin access sent to bo@example\.com\.$/, 'success'],
    [
      { status: 503, body: { error: 'member_registration_unavailable' } },
      /^bo@example\.com: The email could not be sent this time\./,
      'error',
    ],
  ])('whoever has changed the tab meanwhile learns the result: %j', async (result, text, tone) => {
    const unsubscribe = subscribeRootToast(showToast)
    setControlUIReadPrincipal(ADA, 'admin')
    const answer = held()
    api.on(MAIL, answer.answer)
    show('admins')
    await send()
    await waitFor(() => expect(api.sent(MAIL)).toHaveLength(1))
    // Each tab is a page of its own.
    cleanup()
    show('users')
    await screen.findByRole('button', { name: 'Actions for member Bo' })
    answer.resolve(result)
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.stringMatching(text),
        expect.objectContaining({ tone })
      )
    )
    expect(showToast).toHaveBeenCalledTimes(1)
    unsubscribe()
    clearAdminAuthToken()
  })

  it('nobody is called an administrator any more once they are not', async () => {
    api.on(MAIL, { status: 503, body: { error: 'member_registration_unavailable' } })
    api.on(`POST /admin/users/${BO}/demote`, {
      body: { outcome: 'changed', userId: BO, generation: '5' },
    })
    show('admins')
    await send()
    await screen.findByRole('alert')
    await actionsOf('Actions for Bo')
    choose('Demote')
    const dialog = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    api.on(LIST, listed([ada]))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Demote' }))
    await waitFor(() => expect(screen.queryByText(/bo@example\.com/)).not.toBeInTheDocument())
    expect(screen.queryByText(/an administrator all the same/)).not.toBeInTheDocument()
  })

  it('target_changed is said about somebody who is not in the list any more too', async () => {
    api.on(MAIL, { status: 409, body: { error: 'target_changed' } })
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    api.on(LIST, listed([ada]))
    await send()
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Bo' })).not.toBeInTheDocument()
    )
    expect(screen.getByRole('alert')).toHaveTextContent('bo@example.com: No email was sent')
  })

  it('one at a time, and the menu says so', async () => {
    const answer = held()
    api.on(LIST, listed([ada, bo, eve]))
    api.on(MAIL, answer.answer)
    show('admins')
    await send()
    await waitFor(() => expect(api.sent(MAIL)).toHaveLength(1))
    await actionsOf('Actions for Eve')
    expect(screen.getByRole('menuitem', { name: LABEL })).toBeDisabled()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await actionsOf('Actions for Bo')
    expect(screen.getByRole('menuitem', { name: 'Sending…' })).toBeDisabled()
    answer.resolve({ body: { sent: true } })
    expect(await screen.findByRole('menuitem', { name: LABEL })).toBeEnabled()
  })

  it('a refusal that says that the accounts changed reads the mode again', async () => {
    api.on(MAIL, { status: 503, body: { error: 'authority_unverifiable' } })
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    api.on(CAPABILITIES, mode('unavailable'))
    await send()
    await waitFor(() => expect(api.sent(CAPABILITIES)).toHaveLength(2))
  })

  it('has no trace with old accounts', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    // What the same route lists for the session of an old account.
    const root = { id: ADA, username: 'root', email: 'bo@example.com', status: 'active' }
    api.on(LIST, { body: { admins: [root], invitations: [] } })
    show('admins')
    expect((await actionsOf('Actions for root (bo@example.com)')).labels).toEqual([
      expect.any(String),
      'Delete admin',
    ])
    cleanup()
    show('users')
    expect((await actionsOf('Actions for member Bo')).labels).not.toContain(LABEL)
  })
})

describe('the link of a Desktop user', () => {
  const withLink = (status: 'active' | 'revoked') =>
    listed([administrator({ isCurrent: true, gfsOperatorLinkStatus: status }), bo])

  it.each([
    [operatorLink(), 'Active for their own Desktop user'],
    [operatorLink({ desktopUserId: BO }), 'Active for Desktop user Bo'],
    [operatorLink({ desktopUserId: CLEO }), `Active for Desktop user ${CLEO}`],
    [
      operatorLink({ parentKind: 'control_admin' }),
      'Link of the earlier admin account, can be revoked',
    ],
  ])('says whose it is', async (link, text) => {
    api.on(LIST, withLink('active'))
    api.on(LINK(ADA), { body: link })
    show('admins')
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('is read only for whoever has an active one', async () => {
    api.on(LIST, withLink('revoked'))
    show('admins')
    expect(await screen.findByText('Revoked')).toBeInTheDocument()
    expect(screen.getByText('Not linked')).toBeInTheDocument()
    expect(api.sent(LINK(ADA))).toHaveLength(0)
  })

  it('is revoked with the generation and the version that were read', async () => {
    api.on(LIST, withLink('active'))
    api.on(LINK(ADA), { body: operatorLink({ generation: 3, rowVersion: 7 }) })
    const path = `DELETE /admin/control-admins/${ADA}/gfs-operator-link`
    // revokeCanonicalOperatorLink in canonicalOperatorLinks.ts.
    api.on(path, {
      body: {
        revoked: true,
        gfsOperatorLinkStatus: 'revoked',
        canonicalAdminUserId: ADA,
        desktopUserId: ADA,
        generation: 3,
        rowVersion: 8,
      },
    })
    show('admins')
    await screen.findByText('Active for their own Desktop user')
    await actionsOf('Actions for Ada')
    choose('Revoke EvenDrive')
    const button = await screen.findByRole('button', { name: 'Revoke access' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(/Ada \(ada@example\.com\)/)
    api.on(LIST, withLink('revoked'))
    fireEvent.click(button)
    expect(await screen.findByText('Revoked')).toBeInTheDocument()
    expect(api.sent(path)[0].body).toEqual({
      generation: 3,
      rowVersion: 7,
      reason: 'control_ui_revoke',
    })
  })

  const REACTIVATE = `POST /admin/control-admins/${ADA}/gfs-operator-link/reactivate`
  const revoked = (over = {}) =>
    operatorLink({
      gfsOperatorLinkStatus: 'revoked',
      revocationReason: 'control_ui_revoke',
      predecessorId: '66666666-6666-4666-8666-666666666666',
      lineageGeneration: 3,
      rowVersion: 2,
      ...over,
    })

  it('is reactivated by its state, also one of the earlier account, with what was read', async () => {
    api.on(LIST, withLink('revoked'))
    api.on(LINK(ADA), { body: revoked({ parentKind: 'control_admin' }) })
    api.on(REACTIVATE, { body: { reactivated: true, gfsOperatorLinkStatus: 'active' } })
    show('admins')
    await actionsOf('Actions for Ada')
    choose('Reactivate EvenDrive')
    const button = await screen.findByRole('button', { name: 'Reactivate access' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      /names the member account instead of the earlier admin account/
    )
    fireEvent.click(button)
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1))
    expect(api.sent(REACTIVATE)[0].body).toEqual({
      parentGeneration: '9007199254740993',
      predecessorId: '66666666-6666-4666-8666-666666666666',
      lineageGeneration: 3,
      rowVersion: 2,
      reason: 'control_ui_reactivate',
    })
  })

  it('that changed in the meantime is loaded again and shown', async () => {
    api.on(LIST, withLink('revoked'))
    api.on(LINK(ADA), { body: revoked() })
    api.on(REACTIVATE, { status: 409, body: { error: 'link_conflict' } })
    show('admins')
    await actionsOf('Actions for Ada')
    choose('Reactivate EvenDrive')
    const button = await screen.findByRole('button', { name: 'Reactivate access' })
    await waitFor(() => expect(button).toBeEnabled())
    api.on(LINK(ADA), { body: operatorLink({ generation: 4 }) })
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('changed in the meantime')
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent('This link is already active.')
    expect(dialog).toHaveTextContent('Generation4')
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled()
    )
    expect(within(dialog).getByRole('button', { name: 'Reactivate access' })).toBeDisabled()
    expect(api.sent(REACTIVATE)).toHaveLength(1)
  })

  it('without an answer nobody says that nothing was changed', async () => {
    api.on(LIST, withLink('active'))
    api.on(LINK(ADA), { body: operatorLink() })
    api.on(`DELETE /admin/control-admins/${ADA}/gfs-operator-link`, () =>
      Promise.reject(timedOut())
    )
    show('admins')
    await actionsOf('Actions for Ada')
    choose('Revoke EvenDrive')
    const button = await screen.findByRole('button', { name: 'Revoke access' })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('not certain whether this was done')
    expect(alert).not.toHaveTextContent(/nothing was changed/i)

    // The first attempt had arrived: revokeCanonicalOperatorLink answers `revoked: false`.
    api.on(`DELETE /admin/control-admins/${ADA}/gfs-operator-link`, {
      body: {
        revoked: false,
        gfsOperatorLinkStatus: 'revoked',
        canonicalAdminUserId: ADA,
        desktopUserId: ADA,
        generation: 1,
        rowVersion: 2,
      },
    })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        'Desktop EvenDrive operator access was already revoked.',
        { tone: 'success' }
      )
    )
  })
})

describe('the members', () => {
  it('get the actions that fit them, whatever old account has their address', async () => {
    show('users')
    expect((await actionsOf('Actions for member Cleo')).labels).toEqual([
      'View member details',
      'Make administrator',
      'Remove',
    ])
    cleanup()
    show('users')
    expect((await actionsOf('Actions for member Bo')).labels).toEqual([
      'View member details',
      'Send password reset',
      'View administrator access',
      'Demote',
      'Remove',
    ])
    cleanup()
    show('users')
    expect((await actionsOf('Actions for member Ada')).labels).toEqual([
      'View member details',
      'View administrator access',
    ])
    choose('View administrator access')
    expect(push).toHaveBeenCalledWith(`/users-and-teams/admins?highlightAdminId=${ADA}`)
  })

  it('the question about the mail follows a promotion, over the list that knows of it', async () => {
    api.on(`GET /admin/users/${CLEO}/context`, {
      body: personContext({ id: CLEO, name: 'Cleo', email: 'cleo@example.com' }),
    })
    api.on(`POST /admin/users/${CLEO}/promote`, {
      body: { outcome: 'changed', userId: CLEO, generation: '9007199254740994' },
    })
    api.on(`POST /admin/control-admins/${CLEO}/onboarding-email`, { body: { sent: true } })
    show('users')
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    await actionsOf('Actions for member Cleo')
    choose('Make administrator')
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Cleo an administrator?' })
    const cleo = administrator({ id: CLEO, name: 'Cleo', email: 'cleo@example.com' })
    api.on(LIST, listed([ada, bo, cleo]))
    const confirm = within(dialog).getByRole('button', { name: 'Make administrator' })
    await waitFor(() => expect(confirm).toBeEnabled())
    fireEvent.click(confirm)

    const question = await screen.findByRole('dialog', { name: 'Cleo is an administrator now.' })
    // Both lists are read again behind it.
    await waitFor(() => expect(api.sent(OVERVIEW)).toHaveLength(2))
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(2))
    fireEvent.click(within(question).getByRole('button', { name: 'Send email about admin access' }))
    await within(question).findByText(/was sent to cleo@example\.com/)
    fireEvent.click(within(question).getByRole('button', { name: 'Close' }))
    expect((await actionsOf('Actions for member Cleo')).labels).toContain('Demote')
  })

  it('an administrator without a password gets a mail to reset it, no invitation', async () => {
    api.on(`POST /admin/users/${BO}/invitations/password-setup/resend`, {
      body: { sent: true, id: 'invitation-1', email: 'bo@example.com', teamId: null },
    })
    show('users')
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    await screen.findByRole('button', { name: 'Actions for member Bo' })
    await actionsOf('Actions for member Bo')
    choose('Send password reset')
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        'Email to reset the password sent to bo@example.com.',
        {
          tone: 'success',
        }
      )
    )
  })
})

describe('a person whom somebody else has removed', () => {
  it('leaves the list when a removal is refused for it', async () => {
    const overview = 'GET /admin/profile-admin/overview'
    api.on(`GET /admin/users/${BO}/teams`, { body: { items: [] } })
    api.on('GET /admin/teams', { body: { items: [] } })
    api.on(`DELETE /admin/users/${BO}`, { status: 409, body: { error: 'target_retired' } })
    show('users')
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    await actionsOf('Actions for member Bo')
    choose('Remove')
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bo?' })
    api.on(LIST, listed([ada]))
    api.on(overview, {
      body: {
        teams: [],
        users: [member({ id: ADA, name: 'Ada', email: 'ada@example.com' })],
        pendingInvitations: [],
        teamAgentCounts: {},
        teamContextCounts: {},
      },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByText('bo@example.com')).not.toBeInTheDocument())
    expect(within(dialog).getByRole('alert')).toHaveTextContent('already been removed')
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeDisabled()
  })
})

describe('the mail for a missing password to somebody who was removed', () => {
  const PASSWORD = `POST /admin/users/${BO}/invitations/password-setup/resend`
  const everybody = [ada, bo].map(({ id, name, email }) => member({ id, name, email }))

  it.each([
    ['admins', 'Actions for Bo'],
    ['users', 'Actions for member Bo'],
  ] as const)('takes them from the list: %s', async (tab, menu) => {
    api.on(PASSWORD, { status: 404, body: { error: 'not_found' } })
    show(tab)
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    await actionsOf(menu)
    const item = await screen.findByRole('menuitem', { name: 'Send password reset' })
    api.on(LIST, listed([ada]))
    api.on(OVERVIEW, { body: overviewOf(everybody.filter(({ id }) => id !== BO)) })
    fireEvent.click(item)
    await waitFor(() => expect(screen.queryByRole('button', { name: menu })).toBeNull())
    expect(showToast).toHaveBeenCalledWith('Nothing was changed. This account does not exist.', {
      tone: 'error',
    })
    expect(
      await screen.findByText('Nothing was changed. This account does not exist.')
    ).toBeVisible()
    expect(api.sent(LIST)).toHaveLength(2)
    expect(api.sent(OVERVIEW)).toHaveLength(2)
  })

  it('is as before with old accounts', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    api.on(PASSWORD, { status: 404, body: { error: 'not_found' } })
    show('users')
    await actionsOf('Actions for member Bo')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Resend invite' }))
    await screen.findByText(/404/)
    expect(api.sent(OVERVIEW)).toHaveLength(1)
  })

  it('reads nothing again after another refusal', async () => {
    api.on(PASSWORD, { status: 409, body: { error: 'password_already_set' } })
    show('admins')
    await actionsOf('Actions for Bo')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Send password reset' }))
    await screen.findByText(/already has a password/)
    expect(api.sent(LIST)).toHaveLength(1)
    expect(api.sent(OVERVIEW)).toHaveLength(1)
  })
})

describe('the overview after two quick removals', () => {
  it('an answer from before the second one shows nobody again', async () => {
    const overview = 'GET /admin/profile-admin/overview'
    const withMembers = (...users: AdminUser[]) => ({
      body: {
        teams: [],
        users,
        pendingInvitations: [],
        teamAgentCounts: {},
        teamContextCounts: {},
      },
    })
    const memberBo = member({ id: BO, name: 'Bo', email: 'bo@example.com' })
    api.on('GET /admin/teams', { body: { items: [] } })
    for (const [id, name] of [
      [CLEO, 'Cleo'],
      [BO, 'Bo'],
    ]) {
      api.on(`GET /admin/users/${id}/context`, { body: personContext({ id, name }) })
      api.on(`GET /admin/users/${id}/teams`, { body: { items: [] } })
      api.on(`DELETE /admin/users/${id}`, { body: { deleted: true, id } })
    }
    async function remove(name: string) {
      await actionsOf(`Actions for member ${name}`)
      choose('Remove')
      const dialog = await screen.findByRole('alertdialog', { name: `Remove ${name}?` })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
      await waitFor(() => expect(dialog).not.toBeInTheDocument())
    }
    api.on(LIST, listed([ada]))
    show('users')
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    await screen.findByRole('button', { name: 'Actions for member Cleo' })

    const beforeTheSecond = held()
    api.on(overview, beforeTheSecond.answer)
    await remove('Cleo')
    await waitFor(() => expect(api.sent(overview)).toHaveLength(2))
    api.on(overview, withMembers())
    await remove('Bo')
    beforeTheSecond.resolve(withMembers(memberBo))
    await waitFor(() => expect(screen.queryByText('cleo@example.com')).not.toBeInTheDocument())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByText('bo@example.com')).not.toBeInTheDocument()
    expect(api.sent(overview)).toHaveLength(3)
  })
})

describe('the mail for a missing password while nobody knows who administers', () => {
  it.each([
    ['the list cannot be read', () => api.on(LIST, { status: 500, body: { error: 'internal' } })],
    ['the list has not answered', () => api.on(LIST, held().answer)],
    ['the mode is unavailable', () => api.on(CAPABILITIES, mode('unavailable'))],
  ])('is no invitation and no reset when %s', async (_name, prepare) => {
    prepare()
    api.on(`POST /admin/users/${BO}/invitations/password-setup/resend`, {
      body: { sent: true, id: 'invitation-1', email: 'bo@example.com', teamId: null },
    })
    show('users')
    expect((await actionsOf('Actions for member Bo')).labels).toEqual([
      'View member details',
      'Send password email',
    ])
    choose('Send password email')
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        'An email to set a password was sent to bo@example.com.',
        { tone: 'success' }
      )
    )
  })

  it('is an invitation for a member who does not administer', async () => {
    api.on(LIST, listed([ada]))
    show('users')
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    expect((await actionsOf('Actions for member Bo')).labels).toContain('Resend invite')
  })
})

describe('a new owner sees a prompt to remove the setup administrator', () => {
  const setupBo = { ...bo, isSetupOnly: true }
  const prompt = () =>
    screen.queryByRole('complementary', { name: 'Administrator of the first setup' })

  it.each(['users', 'teams', 'admins'] as const)(
    'on the tab %s, and it uses the normal demote confirmation',
    async tab => {
      api.on(LIST, listed([ada, setupBo]))
      show(tab)
      await waitFor(() => expect(prompt()).toBeInTheDocument())
      expect(prompt()).toHaveTextContent('Bo (bo@example.com) prepared this installation')
      fireEvent.click(within(prompt()!).getByRole('button', { name: 'Demote' }))
      expect(await screen.findByRole('alertdialog', { name: 'Demote Bo?' })).toBeInTheDocument()
      expect(api.writes()).toEqual([])
    }
  )

  it('that leads to the normal confirmation of a removal too and cannot be dismissed', async () => {
    api.on(LIST, listed([ada, setupBo]))
    show('users')
    await waitFor(() => expect(prompt()).toBeInTheDocument())
    expect(
      within(prompt()!)
        .getAllByRole('button')
        .map(button => button.textContent)
    ).toEqual(['Demote', 'Remove'])
    api.on(`GET /admin/users/${BO}/teams`, { body: { items: [] } })
    api.on('GET /admin/teams', { body: { items: [] } })
    fireEvent.click(within(prompt()!).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByRole('alertdialog', { name: 'Remove Bo?' })).toBeInTheDocument()
  })

  it('until that person has been demoted', async () => {
    api.on(LIST, listed([ada, setupBo]))
    api.on(`POST /admin/users/${BO}/demote`, {
      body: { outcome: 'changed', userId: BO, generation: '5' },
    })
    show('users')
    await waitFor(() => expect(prompt()).toBeInTheDocument())
    fireEvent.click(within(prompt()!).getByRole('button', { name: 'Demote' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    api.on(LIST, listed([ada]))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Demote' }))
    await waitFor(() => expect(prompt()).not.toBeInTheDocument())
  })

  it('but not on their own page, and not after an ordinary first setup', async () => {
    api.on(LIST, listed([{ ...ada, isSetupOnly: true }, bo]))
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    expect(prompt()).not.toBeInTheDocument()
    cleanup()
    api.on(LIST, listed([ada, bo]))
    show('admins')
    await screen.findByRole('button', { name: 'Bo' })
    expect(prompt()).not.toBeInTheDocument()
  })
})

describe('which accounts administrators have', () => {
  it('unavailable shows a clear message instead of a list or a form', async () => {
    api.on(CAPABILITIES, mode('unavailable'))
    show('admins')
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot verify right now')
    expect(screen.getByRole('button', { name: 'Invite admin' })).toBeDisabled()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Admins' })).toBeInTheDocument()
    expect(screen.queryByText(/do not receive Desktop App access/)).not.toBeInTheDocument()
    expect(api.sent(LIST)).toHaveLength(0)

    api.on(CAPABILITIES, mode('canonical'))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Ada' })).toBeInTheDocument()
  })

  it('unavailable leaves members only what does not depend on it', async () => {
    api.on(CAPABILITIES, mode('unavailable'))
    show('users')
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot verify right now')
    expect((await actionsOf('Actions for member Cleo')).labels).toEqual(['View member details'])
  })

  it('no answer is not taken for one of the modes', async () => {
    api.on(CAPABILITIES, { status: 500, body: { error: 'internal' } })
    show('admins')
    expect(await screen.findByRole('alert')).toHaveTextContent('Control API did not say')
    expect(api.sent(LIST)).toHaveLength(0)
  })

  it('a page from before the switch is told so when it deletes a member', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    api.on(`GET /admin/users/${BO}/teams`, { body: { items: [] } })
    api.on('GET /admin/teams', { body: { items: [] } })
    api.on(`DELETE /admin/users/${BO}`, {
      status: 400,
      body: { error: 'invalid_observed_generation' },
    })
    show('users')
    await actionsOf('Actions for member Bo')
    choose('Delete member')
    const dialog = await screen.findByRole('alertdialog')
    const confirm = within(dialog).getByRole('button', { name: /delete/i })
    await waitFor(() => expect(confirm).toBeEnabled())
    fireEvent.click(confirm)
    expect(await screen.findByText(/work differently since this page was loaded/)).toBeVisible()
    await waitFor(() => expect(api.sent(CAPABILITIES)).toHaveLength(2))
  })

  it('a refusal that says that it changed reads the mode again', async () => {
    api.on(`POST /admin/users/${BO}/demote`, {
      status: 503,
      body: { error: 'authority_unverifiable' },
    })
    show('admins')
    await actionsOf('Actions for Bo')
    choose('Demote')
    const dialog = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    api.on(CAPABILITIES, mode('unavailable'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Demote' }))
    await waitFor(() => expect(api.sent(CAPABILITIES)).toHaveLength(2))
    expect(await screen.findByText(/Nobody can be invited/)).toBeInTheDocument()
  })
})
