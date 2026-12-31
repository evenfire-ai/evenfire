import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AdminUserContext } from '@lib/api'
import UserDetailsPage from '../../app/profile-admin/users/[userId]/page'
import {
  ADA,
  BO,
  CLEO,
  administrator,
  oldPersonContext,
  personContext,
} from './fixtures/administrators'
import { held, stubControlApi, timedOut } from './fixtures/controlApiStub'

const push = vi.hoisted(() => vi.fn())
const showToast = vi.hoisted(() => vi.fn())
const route = vi.hoisted(() => ({ params: {} as { userId: string; tab?: string } }))
vi.mock('next/navigation', () => ({
  useParams: () => route.params,
  useRouter: () => ({ push, replace: vi.fn() }),
}))
vi.mock('@components/Toast', () => ({ useToast: () => ({ showToast }) }))
vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const CAPABILITIES = 'GET /admin/auth/capabilities'
const LIST = 'GET /admin/control-admins'
const context = (id: string) => `GET /admin/users/${id}/context`
const mode = (identityMode: string) => ({ body: { identityMode, setup: 'done' } })
const BEFORE_THE_SWITCH = /Nothing was changed\..*work differently since this page was loaded/
const TEAM = { id: 'team-1', name: 'Research', role: 'inviter' }

const people: Record<string, AdminUserContext> = {
  [ADA]: personContext({
    id: ADA,
    name: 'Ada',
    email: 'ada@example.com',
    isAdministrator: true,
    adminGeneration: '1',
  }),
  [BO]: personContext({ isAdministrator: true, adminGeneration: '4' }),
  [CLEO]: personContext({ id: CLEO, name: 'Cleo', email: 'cleo@example.com' }),
}

let api: ReturnType<typeof stubControlApi>

beforeEach(() => {
  route.params = { userId: BO }
  api = stubControlApi({
    [CAPABILITIES]: mode('canonical'),
    [LIST]: {
      body: {
        admins: [
          administrator({ isCurrent: true }),
          administrator({ id: BO, name: 'Bo', email: 'bo@example.com', adminGeneration: '4' }),
        ],
        invitations: [],
      },
    },
    'GET /admin/contexts': { body: { items: [] } },
    'GET /admin/hosts': { body: { items: [] } },
    'GET /admin/teams': {
      body: {
        items: [
          { id: 'team-1', name: 'Research', memberCount: 2 },
          { id: 'team-2', name: 'Sales', memberCount: 0 },
        ],
      },
    },
    ...Object.fromEntries(
      Object.entries(people).flatMap(([id, body]) => [
        [context(id), { body }],
        [`GET /admin/users/${id}/contexts`, { body: { contextIds: [], deletedContextIds: [] } }],
        [`GET /admin/users/${id}/agents`, { body: { agentNames: [], deletedAgentNames: [] } }],
        [`GET /admin/users/${id}/teams`, { body: { items: [TEAM] } }],
        [`GET /admin/communication-channels?confirmedByUserId=${id}`, { body: { items: [] } }],
      ])
    ),
  })
})

afterEach(() => {
  cleanup()
  expect(api.unexpected).toEqual([])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function show(userId: string, tab?: string) {
  route.params = { userId, tab }
  return render(<UserDetailsPage />)
}

const access = async () => {
  const section = await screen.findByRole('region', { name: 'Access' })
  await waitFor(() => expect(api.sent(LIST).length).toBeGreaterThan(0))
  return within(section)
}

describe('the access of a member', () => {
  it('demote and retire each need their own confirmation naming the person', async () => {
    api.on(`POST /admin/users/${BO}/demote`, {
      body: { outcome: 'changed', userId: BO, generation: '5' },
    })
    show(BO)
    const section = await access()
    expect(section.getByText('Administrator')).toBeInTheDocument()
    fireEvent.click(await section.findByRole('button', { name: 'Demote…' }))
    const demotion = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    expect(demotion).toHaveAccessibleDescription(/They stay a member/)
    fireEvent.click(within(demotion).getByRole('button', { name: 'Cancel' }))
    expect(api.writes()).toEqual([])

    fireEvent.click(section.getByRole('button', { name: 'Remove…' }))
    const removal = await screen.findByRole('alertdialog', { name: 'Remove Bo?' })
    expect(removal).toHaveAccessibleDescription(/can no longer sign in.*cannot be undone/)
    expect(api.writes()).toEqual([])
  })

  it('shows the person as a member after the demotion', async () => {
    api.on(`POST /admin/users/${BO}/demote`, {
      body: { outcome: 'changed', userId: BO, generation: '5' },
    })
    show(BO)
    const section = await access()
    fireEvent.click(await section.findByRole('button', { name: 'Demote…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Demote Bo?' })
    api.on(context(BO), { body: personContext({ adminGeneration: '5' }) })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Demote' }))
    expect(await section.findByRole('button', { name: 'Make administrator…' })).toBeEnabled()
    expect(section.getByText('No access')).toBeInTheDocument()
  })

  it('shows the person as an administrator after the promotion, and asks about the mail', async () => {
    const MAIL = `POST /admin/control-admins/${CLEO}/onboarding-email`
    api.on(`POST /admin/users/${CLEO}/promote`, {
      body: { outcome: 'changed', userId: CLEO, generation: '9007199254740994' },
    })
    api.on(MAIL, { body: { sent: true } })
    show(CLEO)
    const section = await access()
    fireEvent.click(await section.findByRole('button', { name: 'Make administrator…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Cleo an administrator?' })
    api.on(context(CLEO), {
      body: { ...people[CLEO], isAdministrator: true, adminGeneration: '9007199254740994' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make administrator' }))

    const question = await screen.findByRole('dialog', { name: 'Cleo is an administrator now.' })
    expect(await section.findByText('Administrator')).toBeInTheDocument()
    expect(api.sent(MAIL)).toHaveLength(0)
    fireEvent.click(within(question).getByRole('button', { name: 'Send email about admin access' }))
    await within(question).findByText(/was sent to cleo@example\.com/)
    expect(api.sent(MAIL)[0].body).toEqual({
      observedGeneration: '9007199254740994',
      observedEmail: 'cleo@example.com',
    })
  })

  it('leads to the list of members after the removal', async () => {
    api.on(`DELETE /admin/users/${CLEO}`, { body: { deleted: true, id: CLEO } })
    show(CLEO)
    const section = await access()
    fireEvent.click(await section.findByRole('button', { name: 'Remove…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Cleo?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/users-and-teams/users'))
    expect(screen.queryByText('Danger zone')).not.toBeInTheDocument()
  })

  it('no demote or retire control on your own page', async () => {
    show(ADA)
    const section = await access()
    expect(await section.findByText(/This is your own account/)).toBeInTheDocument()
    expect(section.queryByRole('button')).not.toBeInTheDocument()
  })

  it('offers nothing until it is known whose page it is', async () => {
    api.on(LIST, { status: 500, body: { error: 'internal' } })
    show(ADA)
    const section = await access()
    fireEvent.click(await section.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(2))
    expect(section.queryByRole('button', { name: /Demote|Remove/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change email…' })).not.toBeInTheDocument()
  })
})

describe('a removed person', () => {
  const removed = { body: { ...people[CLEO], lifecycleState: 'retired' } }
  const note = 'Cleo was removed and can no longer sign in.'

  it.each(['contact', 'teams', 'agents'])('has no buttons on the tab %s', async tab => {
    api.on(context(CLEO), removed)
    show(CLEO, tab)
    expect(await screen.findByText(note)).toBeInTheDocument()
    await waitFor(() => expect(api.sent(LIST)).toHaveLength(1))
    expect(screen.queryByRole('region', { name: 'Access' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Edit|Change email|Make|Remove…|Add to|Grant/ })
    ).not.toBeInTheDocument()
  })

  it('whom somebody else removes meanwhile is shown as removed', async () => {
    api.on(`DELETE /admin/users/${CLEO}`, { status: 409, body: { error: 'target_retired' } })
    show(CLEO)
    fireEvent.click(await (await access()).findByRole('button', { name: 'Remove…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Cleo?' })
    api.on(context(CLEO), removed)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText(note)).toBeInTheDocument()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('already been removed')
    expect(push).not.toHaveBeenCalled()
  })

  it.each([
    ['target_retired', 409],
    ['not_found', 404],
  ])('gets no new address: %s ends the dialog', async (error, status) => {
    api.on(`POST /admin/users/${CLEO}/email`, { status, body: { error } })
    show(CLEO)
    fireEvent.click(await screen.findByRole('button', { name: 'Change email…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change primary email' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'c@example.org' } })
    api.on(context(CLEO), removed)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    expect(await screen.findByText(note)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    // Their teams and agents ended with the account, so the tabs read them again.
    await waitFor(() => expect(api.sent(`GET /admin/users/${CLEO}/teams`)).toHaveLength(2))
    expect(await screen.findByText(note)).toBeInTheDocument()
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('Nothing was changed.'), {
      tone: 'error',
    })
  })
})

describe('saving a member', () => {
  it('goes without the address', async () => {
    api.on(`PUT /admin/users/${CLEO}/context`, {
      body: { ...people[CLEO], name: 'Cleo Clark' },
    })
    show(CLEO)
    await access()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: /contact/i })
    expect(within(dialog).queryByLabelText('Primary email')).not.toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Member name'), {
      target: { value: 'Cleo Clark' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: /save/i }))
    await waitFor(() => expect(api.writes()).toHaveLength(1))
    expect(api.writes()[0].body).toEqual({
      name: 'Cleo Clark',
      channels: { emails: [], slackUserNames: [], telegramIds: [] },
    })
  })

  it('stays open without the address while nobody can tell the mode', async () => {
    const PUT = `PUT /admin/users/${CLEO}/context`
    api.on(PUT, { status: 503, body: { error: 'authority_unverifiable' } })
    show(CLEO)
    await access()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: /contact/i })
    const name = within(dialog).getByLabelText('Member name')
    fireEvent.change(name, { target: { value: 'Cleo Clark' } })
    const save = within(dialog).getByRole('button', { name: /save/i })
    api.on(CAPABILITIES, mode('unavailable'))
    fireEvent.click(save)
    await within(dialog).findByText(/^Nothing was changed\. Evenfire cannot verify right now/)
    const again = await within(dialog).findByRole('button', { name: 'Try again' })
    expect(within(dialog).queryByLabelText('Primary email')).not.toBeInTheDocument()
    expect(save).toBeDisabled()
    expect(name).toHaveValue('Cleo Clark')

    api.on(CAPABILITIES, mode('canonical'))
    api.on(PUT, { body: { ...people[CLEO], name: 'Cleo Clark' } })
    fireEvent.click(again)
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    for (const { body } of api.sent(PUT)) expect(body).not.toHaveProperty('email')
  })
})

describe('a member who cannot be saved', () => {
  async function save(answer: Parameters<typeof api.on>[1]) {
    api.on(`PUT /admin/users/${BO}/context`, answer)
    show(BO)
    const edit = await screen.findByRole('button', { name: 'Edit' })
    await waitFor(() => expect(edit).toBeEnabled())
    fireEvent.click(edit)
    const dialog = await screen.findByRole('dialog', { name: /contact/i })
    fireEvent.change(within(dialog).getByLabelText('Member name'), { target: { value: 'Bob' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /save/i }))
    return within(dialog)
  }

  it('is told why with unified accounts', async () => {
    const dialog = await save({ status: 404, body: { error: 'not_found' } })
    expect(await dialog.findByRole('alert')).toHaveTextContent(
      'Nothing was changed. This account does not exist.'
    )
  })

  it('without an answer nobody says that nothing was changed', async () => {
    const dialog = await save(() => Promise.reject(timedOut()))
    expect(await dialog.findByRole('alert')).toHaveTextContent('not certain whether this was done')
  })

  it('sees what they saw before with old accounts', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    api.on(context(BO), { body: oldPersonContext() })
    const dialog = await save({ status: 404, body: { error: 'not_found' } })
    expect(await dialog.findByRole('alert')).toHaveTextContent(/^404 .*not_found$/)
  })
})

describe('a new address', () => {
  const EMAIL = (id: string) => `POST /admin/users/${id}/email`
  async function type(address: string) {
    fireEvent.click(await screen.findByRole('button', { name: 'Change email…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change primary email' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: address } })
    return dialog
  }

  it('of somebody else counts at once and names what was seen', async () => {
    api.on(EMAIL(BO), {
      body: { outcome: 'changed', userId: BO, email: 'bo@example.org', generation: '5' },
    })
    show(BO)
    const dialog = await type('Bo@example.org')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    expect(await screen.findByText('bo@example.org')).toBeInTheDocument()
    expect(api.writes().map(({ body }) => body)).toEqual([
      { observedGeneration: '4', observedEmail: 'bo@example.com', email: 'Bo@example.org' },
    ])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('of your own is only asked for, and stays until it is confirmed', async () => {
    // POST /admin/settings/email-change in control-api/src/routes/admin/controlAdmins.ts.
    api.on('POST /admin/settings/email-change', {
      status: 202,
      body: {
        confirmation: {
          id: 'confirmation-1',
          email: 'ada@example.org',
          status: 'pending',
          expiresAt: '2027-01-01T10:00:00.000Z',
          createdAt: '2026-12-31T10:00:00.000Z',
        },
      },
    })
    show(ADA)
    const dialog = await type('ada@example.org')
    expect(dialog).toHaveAccessibleDescription(/changes when you confirm it there/)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send confirmation' }))
    expect(await screen.findByRole('status')).toHaveTextContent(
      'A confirmation email was sent to ada@example.org'
    )
    expect(screen.getByText('ada@example.com')).toBeInTheDocument()
    expect(api.writes().map(request => request.route)).toEqual([
      'POST /admin/settings/email-change',
    ])
  })

  it('target_changed loads the person again, shows what changed and asks again', async () => {
    api.on(EMAIL(BO), { status: 409, body: { error: 'target_changed' } })
    show(BO)
    const dialog = await type('bo@example.org')
    api.on(context(BO), {
      body: personContext({ isAdministrator: false, adminGeneration: '5' }),
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'They are not an administrator any more.'
    )
    api.on(EMAIL(BO), {
      body: { outcome: 'changed', userId: BO, email: 'bo@example.org', generation: '6' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.sent(EMAIL(BO))[1].body).toMatchObject({ observedGeneration: '5' })
  })

  it('without an answer nobody says that nothing was changed', async () => {
    api.on(EMAIL(BO), () => Promise.reject(timedOut()))
    show(BO)
    const dialog = await type('bo@example.org')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('not certain whether this was done')

    // The attempt had arrived: the next one finds the address in its place.
    api.on(EMAIL(BO), { status: 409, body: { error: 'target_changed' } })
    api.on(context(BO), {
      body: personContext({
        email: 'bo@example.org',
        isAdministrator: true,
        adminGeneration: '5',
      }),
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(showToast).toHaveBeenCalledWith('Bo signs in with bo@example.org now.', {
      tone: 'success',
    })
  })

  it.each([
    ['email_already_exists', 409, /address/],
    ['own_address_needs_confirmation', 409, /own/],
    ['email must be valid', 400, /Enter a valid email address/],
    ['identity_busy', 503, /Try again/],
  ])('%s is explained in the dialog', async (code, status, text) => {
    api.on(EMAIL(BO), { status, body: { error: code } })
    show(BO)
    const dialog = await type('bo@example.org')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change email' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(text)
    expect(within(dialog).getByRole('textbox')).toHaveValue('bo@example.org')
  })
})

describe('the teams of a person', () => {
  it('team role controls are hidden for designated users, team membership stays', async () => {
    api.on('POST /admin/teams/team-2/members', { status: 201, body: { added: true } })
    api.on('GET /admin/teams/team-2', { body: { id: 'team-2', name: 'Sales', agentNames: [] } })
    show(BO, 'teams')
    await screen.findByText('Research')
    expect(
      screen.queryByRole('checkbox', { name: 'Research can invite members' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Research' }))
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'View details',
      'Remove from team',
    ])
    fireEvent.keyDown(document.body, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Add to team' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByLabelText('Role')).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('option', { name: /Sales/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add to team' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.writes()[0].body).toEqual({ userId: BO, role: 'member' })
  })

  it('a member keeps them', async () => {
    show(CLEO, 'teams')
    await screen.findByText('Research')
    expect(screen.getByRole('checkbox', { name: 'Research can invite members' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Research' }))
    expect(screen.getByRole('menuitem', { name: 'Edit permissions' })).toBeInTheDocument()
  })
})

describe('another person', () => {
  it('a slow response for the previous person does not appear on the current one', async () => {
    const slow = held()
    api.on(context(BO), slow.answer)
    const view = show(BO)
    await waitFor(() => expect(api.sent(context(BO))).toHaveLength(1))
    route.params = { userId: CLEO }
    view.rerender(<UserDetailsPage />)
    expect(await screen.findByText('cleo@example.com')).toBeInTheDocument()
    slow.resolve({ body: people[BO] })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByText('bo@example.com')).not.toBeInTheDocument()
    expect((await access()).getByText('No access')).toBeInTheDocument()
  })

  it('an open confirmation is gone, and its late answer leads nowhere', async () => {
    const slow = held()
    api.on(`DELETE /admin/users/${BO}`, slow.answer)
    const view = show(BO)
    fireEvent.click(await (await access()).findByRole('button', { name: 'Remove…' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bo?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(api.writes()).toHaveLength(1))
    route.params = { userId: CLEO }
    view.rerender(<UserDetailsPage />)
    await screen.findByText('cleo@example.com')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    slow.resolve({ body: { deleted: true, id: BO } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(push).not.toHaveBeenCalled()
  })
})

describe('which accounts administrators have', () => {
  it('unavailable shows a message and leaves out what depends on it', async () => {
    api.on(CAPABILITIES, mode('unavailable'))
    api.on(context(BO), { body: oldPersonContext() })
    show(BO)
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot verify right now')
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(screen.queryByText('Danger zone')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Access' })).not.toBeInTheDocument()
  })

  it('legacy saves with the address and keeps the way to delete a member', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    const legacy = oldPersonContext()
    api.on(context(BO), { body: legacy })
    api.on(`PUT /admin/users/${BO}/context`, { body: { ...legacy, email: 'bo@example.org' } })
    show(BO)
    expect(await screen.findByRole('button', { name: /delete/i })).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: /contact/i })
    fireEvent.change(within(dialog).getByLabelText('Primary email'), {
      target: { value: 'Bo@example.org' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: /save/i }))
    await waitFor(() => expect(api.writes()).toHaveLength(1))
    expect(api.writes()[0].body).toEqual({
      email: 'bo@example.org',
      name: 'Bo',
      channels: { emails: [], slackUserNames: [], telegramIds: [] },
    })
    expect(api.sent(LIST)).toHaveLength(0)
  })

  it('a page from before the switch is told so when it saves a new address', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    api.on(context(BO), { body: oldPersonContext() })
    api.on(`PUT /admin/users/${BO}/context`, { status: 409, body: { error: 'binding_changed' } })
    show(BO)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: /contact/i })
    fireEvent.change(within(dialog).getByLabelText('Primary email'), {
      target: { value: 'bo@example.org' },
    })
    api.on(CAPABILITIES, mode('canonical'))
    fireEvent.click(within(dialog).getByRole('button', { name: /save/i }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(BEFORE_THE_SWITCH)
    await waitFor(() => expect(api.sent(CAPABILITIES)).toHaveLength(2))
  })

  it('a page from before the switch is told so when it deletes a member', async () => {
    api.on(CAPABILITIES, mode('legacy'))
    api.on(context(BO), { body: oldPersonContext() })
    api.on(`DELETE /admin/users/${BO}`, { status: 400, body: { error: 'confirmation_required' } })
    show(BO)
    fireEvent.click(await screen.findByRole('button', { name: /delete/i }))
    const dialog = await screen.findByRole('alertdialog')
    const confirm = within(dialog).getByRole('button', { name: /delete/i })
    await waitFor(() => expect(confirm).toBeEnabled())
    fireEvent.click(confirm)
    expect(await screen.findByText(BEFORE_THE_SWITCH)).toBeInTheDocument()
    await waitFor(() => expect(api.sent(CAPABILITIES)).toHaveLength(2))
  })
})
