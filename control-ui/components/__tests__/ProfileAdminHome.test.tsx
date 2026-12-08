import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  deleteAdminTeam,
  deleteAdminUser,
  formatApiError,
  getAdminTeams,
  getAdminUserTeams,
  getProfileAdminOverview,
  listRemovedUsers,
  restoreRemovedUser,
  revokeAdminTeamInvitation,
} from '../../lib/api'
import type { RemovedUser } from '../../lib/api'
import { ProfileAdminHome } from '../ProfileAdminHome'
import { ToastProvider } from '../Toast'

const mockPush = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}))

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    getProfileAdminOverview: vi.fn(),
    getAdminTeams: vi.fn(),
    getAdminUserTeams: vi.fn(),
    deleteAdminTeam: vi.fn(),
    deleteAdminUser: vi.fn(),
    listRemovedUsers: vi.fn(),
    restoreRemovedUser: vi.fn(),
    resendAdminTeamInvitation: vi.fn(),
    resendAdminUserPasswordSetupInvitation: vi.fn(),
    revokeAdminTeamInvitation: vi.fn(),
  }
})

vi.mock('../ControlAdminsPanel', () => ({
  ControlAdminsPanel: ({ searchInput }: { searchInput?: string }) => (
    <div>Control admins panel {searchInput}</div>
  ),
}))

// Shape of one GET /admin/users/removed item (control-api RemovedMember).
const removedMember: RemovedUser = {
  id: 'removed-user',
  email: 'ana@example.com',
  name: 'Ana Ruiz',
  displayName: 'Ana Ruiz',
  removedAt: '2026-12-03T12:00:00.000Z',
  removedByType: 'control_admin',
  lifecycleVersion: 3,
  previousTeams: [{ teamId: 'team-1', teamName: 'Marketing', role: 'member' }],
}

function renderProfileAdminHome(activeTab: 'users' | 'teams' | 'admins' = 'users') {
  return render(
    <ToastProvider>
      <ProfileAdminHome activeTab={activeTab} />
    </ToastProvider>
  )
}

describe('ProfileAdminHome — members invitations', () => {
  beforeEach(() => {
    mockPush.mockClear()
    vi.mocked(getProfileAdminOverview).mockResolvedValue({
      teams: [{ id: 'team-1', name: 'Marketing', memberCount: 1 }],
      users: [
        {
          id: 'pending-user',
          email: 'pending@example.com',
          name: 'Pending Invitee',
          picture: null,
          displayName: 'Pending Invitee',
          activeTeamCount: 0,
        },
        {
          id: 'accepted-password-pending-user',
          email: 'accepted@example.com',
          name: 'Accepted Invitee',
          picture: null,
          displayName: 'Accepted Invitee',
          activeTeamCount: 1,
          passwordPendingFromAcceptedInvitation: true,
        },
      ],
      pendingInvitations: [
        {
          id: 'invitation-1',
          team_id: 'team-1',
          team_name: 'Marketing',
          email: 'pending@example.com',
          role: 'member',
          status: 'pending',
          created_at: '2026-04-30T12:00:00.000Z',
          expires_at: '2026-05-02T12:00:00.000Z',
        },
      ],
      teamAgentCounts: { 'team-1': 0 },
      teamContextCounts: { 'team-1': 0 },
    })
    vi.mocked(revokeAdminTeamInvitation).mockResolvedValue({
      revoked: true,
      id: 'invitation-1',
      email: 'pending@example.com',
    })
    vi.mocked(getAdminTeams).mockResolvedValue({
      items: [{ id: 'team-1', name: 'Marketing', memberCount: 1 }],
    })
    vi.mocked(getAdminUserTeams).mockResolvedValue({
      items: [{ id: 'team-1', name: 'Marketing', role: 'admin' }],
    })
    vi.mocked(deleteAdminUser).mockResolvedValue({
      deleted: true,
      id: 'accepted-password-pending-user',
    })
    vi.mocked(deleteAdminTeam).mockResolvedValue({ deleted: true, id: 'team-1' })
    vi.mocked(listRemovedUsers).mockResolvedValue({ items: [removedMember] })
    vi.mocked(restoreRemovedUser).mockResolvedValue({
      restored: true,
      id: 'removed-user',
      lifecycleVersion: 4,
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('shows pending invitations separately and keeps pending-only users out of members', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByText('Pending invitations')).toBeInTheDocument())

    expect(screen.getByText('pending@example.com')).toBeInTheDocument()
    expect(screen.queryByText('Pending Invitee')).not.toBeInTheDocument()
    expect(screen.getByText('Accepted Invitee')).toBeInTheDocument()
    expect(screen.getByLabelText('Invitation accepted, password setup pending')).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for invitation to pending@example.com' })
    )
    expect(screen.getByRole('menuitem', { name: 'Resend' })).toBeInTheDocument()
  })

  it('hides the pending invitations section when there are no pending invitations', async () => {
    vi.mocked(getProfileAdminOverview).mockResolvedValueOnce({
      teams: [{ id: 'team-1', name: 'Marketing', memberCount: 1 }],
      users: [
        {
          id: 'user-1',
          email: 'member@example.com',
          name: 'Member Example',
          picture: null,
          displayName: 'Member Example',
          activeTeamCount: 1,
        },
      ],
      pendingInvitations: [],
      teamAgentCounts: { 'team-1': 0 },
      teamContextCounts: { 'team-1': 0 },
    })

    renderProfileAdminHome()

    expect(await screen.findByText('Member Example')).toBeInTheDocument()
    expect(screen.queryByText('Pending invitations')).toBeNull()
    expect(screen.queryByText('No pending invitations.')).toBeNull()
  })

  it('keeps the new create member route as the add-member flow', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create member' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: 'Create member' }))

    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/users/new')
  })

  it('opens a member detail page from the whole member row', async () => {
    renderProfileAdminHome()

    const memberRow = await screen.findByLabelText('Open member Accepted Invitee')

    fireEvent.click(memberRow)
    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/users/accepted-password-pending-user')

    mockPush.mockClear()
    fireEvent.keyDown(memberRow, { key: 'Enter' })
    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/users/accepted-password-pending-user')
  })

  it('does not open a member detail page from row action buttons', async () => {
    renderProfileAdminHome()

    await screen.findByLabelText('Open member Accepted Invitee')

    const trigger = screen.getByRole('button', { name: 'Actions for member Accepted Invitee' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(trigger)

    expect(mockPush).not.toHaveBeenCalled()
  })

  it('opens admin creation from a member without offering desktop access again', async () => {
    renderProfileAdminHome()

    await screen.findByLabelText('Open member Accepted Invitee')

    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Accepted Invitee' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create administrator access' }))

    expect(mockPush).toHaveBeenCalledWith(
      '/users-and-teams/admins/new?email=accepted%40example.com&name=Accepted+Invitee&step=review&source=member'
    )
  })

  it('views the matching admin from a member with the destination-role SVG', async () => {
    vi.mocked(getProfileAdminOverview).mockResolvedValueOnce({
      teams: [],
      users: [
        {
          id: 'member-1',
          email: 'member@example.com',
          name: 'Member',
          picture: null,
          displayName: 'Member',
          controlAdminId: 'admin-1',
          activeTeamCount: 0,
        },
      ],
      pendingInvitations: [],
      teamAgentCounts: {},
      teamContextCounts: {},
    })
    renderProfileAdminHome()

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for member Member' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'View administrator access' }))

    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/admins?highlightAdminId=admin-1')
  })

  it('opens a team detail page from the whole team row', async () => {
    renderProfileAdminHome('teams')

    const teamRow = await screen.findByLabelText('Open team Marketing')

    fireEvent.click(teamRow)
    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/teams/team-1')

    mockPush.mockClear()
    fireEvent.keyDown(teamRow, { key: ' ' })
    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/teams/team-1')
  })

  it('does not open a team detail page from row action buttons', async () => {
    renderProfileAdminHome('teams')

    await screen.findByLabelText('Open team Marketing')

    const trigger = screen.getByRole('button', { name: 'Actions for team Marketing' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(trigger)

    expect(mockPush).not.toHaveBeenCalled()
  })

  it('renders members first for the users route', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create member' })).toBeEnabled())

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    expect(tabs[0]).toHaveTextContent('Members (1, 1 pending)')
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[1]).toHaveTextContent(/^Teams$/)
    expect(tabs[2]).toHaveTextContent(/^Admins$/)
  })

  it('shows counts only on the selected tab', async () => {
    renderProfileAdminHome('teams')

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create team' })).toBeEnabled())

    let tabs = screen.getAllByRole('tab')
    expect(tabs[0]).toHaveTextContent(/^Members$/)
    expect(tabs[1]).toHaveTextContent('Teams (1)')
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[2]).toHaveTextContent(/^Admins$/)

    cleanup()
    renderProfileAdminHome('admins')

    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite admin' })).toBeEnabled())

    tabs = screen.getAllByRole('tab')
    expect(tabs[0]).toHaveTextContent(/^Members$/)
    expect(tabs[1]).toHaveTextContent(/^Teams$/)
    expect(tabs[2]).toHaveTextContent('Admins (0)')
    expect(tabs[2]).toHaveAttribute('aria-selected', 'true')
  })

  it('shows admins as a Users & Teams tab', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByRole('button', { name: 'Create member' })).toBeEnabled())

    const adminsTab = screen.getByRole('tab', { name: /^Admins/ })

    expect(adminsTab).toHaveAttribute('href', '/users-and-teams/admins')
  })

  it('shows admin search and invite actions in the Users & Teams title bar', async () => {
    renderProfileAdminHome('admins')

    expect(
      screen.getByText(
        'Admins are operators who can access Control UI. They do not receive Desktop App access from this tab.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText('Control UI admins')).not.toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search admins' }), {
      target: { value: 'josue' },
    })
    expect(screen.getByText('Control admins panel josue')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Invite admin' }))

    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/admins/new')
  })

  it('opens a confirmation modal before cancelling a pending invitation', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByText('Pending invitations')).toBeInTheDocument())

    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for invitation to pending@example.com' })
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cancel' }))

    expect(screen.getByRole('alertdialog', { name: 'Cancel invitation?' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => {
      expect(revokeAdminTeamInvitation).toHaveBeenCalledWith('team-1', 'invitation-1')
    })
  })

  it('can delete solo-member teams after deleting a member', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByText('Accepted Invitee')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Accepted Invitee' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove member' }))

    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: /Delete empty teams too/ })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('checkbox', { name: /Delete empty teams too/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove member' }))

    await waitFor(() => {
      expect(deleteAdminUser).toHaveBeenCalledWith(
        'accepted-password-pending-user',
        expect.objectContaining({
          reason: 'control_ui_user_retirement',
          idempotencyKey: expect.any(String),
          correlationId: expect.any(String),
        })
      )
      expect(deleteAdminTeam).toHaveBeenCalledWith('team-1')
    })
    expect(vi.mocked(deleteAdminUser).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deleteAdminTeam).mock.invocationCallOrder[0]
    )
  })

  it('reuses the same retirement request identity when a failed delete is retried', async () => {
    vi.mocked(deleteAdminUser)
      .mockRejectedValueOnce(new Error('temporary upstream failure'))
      .mockResolvedValueOnce({ deleted: true, id: 'accepted-password-pending-user' })
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByText('Accepted Invitee')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Accepted Invitee' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove member' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove member' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: 'Remove member' }))
    await waitFor(() => expect(deleteAdminUser).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('temporary upstream failure')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Remove member' }))
    await waitFor(() => expect(deleteAdminUser).toHaveBeenCalledTimes(2))

    expect(vi.mocked(deleteAdminUser).mock.calls[1]?.[1]).toEqual(
      vi.mocked(deleteAdminUser).mock.calls[0]?.[1]
    )
  })

  it('shows the new delete copy', async () => {
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByText('Accepted Invitee')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Accepted Invitee' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove member' }))

    const dialog = screen.getByRole('alertdialog', { name: 'Remove member?' })
    expect(dialog).toHaveTextContent(
      'Remove Accepted Invitee (accepted@example.com)? They lose access at once: their teams, sessions, connectors and Host access are removed. If the account is kept as removed, you can restore it later from Removed members; it comes back with only the access you choose.'
    )
    expect(dialog).not.toHaveTextContent(/permanently/i)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove member' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: 'Remove member' }))

    await waitFor(() => expect(screen.getByText('Member removed.')).toBeInTheDocument())
    expect(deleteAdminUser).toHaveBeenCalledTimes(1)
  })

  async function showRemovedMembers() {
    renderProfileAdminHome()
    await waitFor(() => expect(screen.getByText('Accepted Invitee')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Member status' }))
    fireEvent.click(screen.getByRole('option', { name: 'Removed' }))
    await waitFor(() => expect(screen.getByText('ana@example.com')).toBeInTheDocument())
  }

  it('lists removed members under the Removed filter', async () => {
    await showRemovedMembers()

    expect(listRemovedUsers).toHaveBeenCalledWith('')
    expect(screen.getByText('Ana Ruiz')).toBeInTheDocument()
    expect(screen.getByText('Removed on 3 Dec 2026')).toBeInTheDocument()
    // The active list and the pending invitations are not part of this view.
    expect(screen.queryByText('Accepted Invitee')).not.toBeInTheDocument()
    expect(screen.queryByText('Pending invitations')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for removed member Ana Ruiz' }))
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Restore'])
  })

  it('labels a removed member by display name in the row and the dialog', async () => {
    vi.mocked(listRemovedUsers).mockResolvedValueOnce({
      items: [{ ...removedMember, name: 'a.ruiz', displayName: 'Ana Ruiz' }],
    })
    await showRemovedMembers()

    expect(screen.getByText('Ana Ruiz')).toBeInTheDocument()
    expect(screen.queryByText('a.ruiz')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for removed member Ana Ruiz' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }))
    const dialog = screen.getByRole('dialog', { name: 'Restore member?' })
    expect(dialog).toHaveTextContent('Ana Ruiz (ana@example.com) was removed on')
  })

  it('searches removed members on the server', async () => {
    await showRemovedMembers()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search members' }), {
      target: { value: 'ana' },
    })

    await waitFor(() => expect(listRemovedUsers).toHaveBeenLastCalledWith('ana'))
  })

  it('keeps the newest removed-members search when an older one answers last', async () => {
    await showRemovedMembers()
    let answerOld: (value: { items: RemovedUser[] }) => void = () => undefined
    let answerNew: (value: { items: RemovedUser[] }) => void = () => undefined
    vi.mocked(listRemovedUsers)
      .mockImplementationOnce(() => new Promise(resolve => (answerOld = resolve)))
      .mockImplementationOnce(() => new Promise(resolve => (answerNew = resolve)))
    const search = screen.getByRole('searchbox', { name: 'Search members' })

    fireEvent.change(search, { target: { value: 'ana' } })
    await waitFor(() => expect(listRemovedUsers).toHaveBeenLastCalledWith('ana'))
    fireEvent.change(search, { target: { value: 'bob' } })
    await waitFor(() => expect(listRemovedUsers).toHaveBeenLastCalledWith('bob'))

    const bob = { ...removedMember, id: 'removed-bob', email: 'bob@example.com', name: 'Bob' }
    await act(async () => answerNew({ items: [bob] }))
    await act(async () => answerOld({ items: [removedMember] }))

    expect(screen.getByText('bob@example.com')).toBeInTheDocument()
    expect(screen.queryByText('ana@example.com')).not.toBeInTheDocument()
  })

  it('restores a removed member and refreshes both lists', async () => {
    await showRemovedMembers()
    expect(getProfileAdminOverview).toHaveBeenCalledTimes(1)
    expect(listRemovedUsers).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Actions for removed member Ana Ruiz' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }))
    const dialog = screen.getByRole('dialog', { name: 'Restore member?' })
    fireEvent.change(screen.getByLabelText('Reason (required)'), {
      target: { value: 'Rehired' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Restore account' }))

    await waitFor(() => expect(screen.getByText('Member restored.')).toBeInTheDocument())
    expect(restoreRemovedUser).toHaveBeenCalledWith(
      'removed-user',
      { reason: 'Rehired', lifecycleVersion: 3, teams: [] },
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    )
    expect(dialog).not.toBeInTheDocument()
    await waitFor(() => expect(getProfileAdminOverview).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(listRemovedUsers).toHaveBeenCalledTimes(2))
    expect(screen.getAllByText('Member restored.')).toHaveLength(1)
  })

  async function openDeleteTeamDialog() {
    renderProfileAdminHome('teams')
    await screen.findByLabelText('Open team Marketing')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for team Marketing' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    return screen.findByRole('alertdialog')
  }

  function conflictError(code: string) {
    return formatApiError(
      new Response(null, { status: 409, statusText: 'Conflict' }),
      JSON.stringify({ error: code })
    )
  }

  it('does not promise to delete active memberships in the delete-team dialog', async () => {
    const dialog = await openDeleteTeamDialog()

    expect(dialog).not.toHaveTextContent(/all memberships/i)
    expect(dialog).toHaveTextContent('Only a team with no active members can be deleted')
    expect(dialog).toHaveTextContent('a team referenced by workflow audit history is kept')
  })

  it.each([
    [
      'team_not_empty',
      'This team still has active members. Remove every member from the team, then delete it.',
    ],
    [
      'team_has_audit_history',
      'This team cannot be deleted because workflow audit history references it, and audit history is retained.',
    ],
  ])('explains a %s 409 in the delete-team dialog', async (code, message) => {
    vi.mocked(deleteAdminTeam).mockRejectedValueOnce(conflictError(code))
    const dialog = await openDeleteTeamDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Delete team' }))

    await waitFor(() => expect(dialog).toHaveTextContent(message))
    expect(dialog).not.toHaveTextContent(code)
    expect(deleteAdminTeam).toHaveBeenCalledWith('team-1')
  })
})
