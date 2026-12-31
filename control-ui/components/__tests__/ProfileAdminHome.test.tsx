import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  deleteAdminTeam,
  deleteAdminUser,
  formatApiError,
  getAdminTeams,
  getAdminUserTeams,
  getProfileAdminOverview,
  revokeAdminTeamInvitation,
} from '../../lib/api'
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

  it('leaves the Context counts control-api sends out of the Teams table', async () => {
    const answer = {
      teams: [{ id: 'team-1', name: 'Marketing', memberCount: 2 }],
      users: [],
      pendingInvitations: [],
      teamAgentCounts: { 'team-1': 3 },
      teamContextCounts: { 'team-1': 7 },
    }
    vi.mocked(getProfileAdminOverview).mockResolvedValueOnce(answer)

    renderProfileAdminHome('teams')

    const row = await screen.findByLabelText('Open team Marketing')
    const cells = within(row).getAllByRole('cell')
    expect(cells.map(cell => cell.textContent)).toEqual(['Marketing', '2', '3', '⋯'])
    const headers = screen.getAllByRole('columnheader')
    expect(headers).toHaveLength(cells.length)
    const sorts = headers.flatMap(header => within(header).queryAllByRole('button'))
    expect(sorts.map(sort => sort.getAttribute('aria-label'))).toEqual([
      expect.stringMatching(/^Sort by Name/),
      expect.stringMatching(/^Sort by Members/),
      expect.stringMatching(/^Sort by Agents/),
    ])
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
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete member' }))

    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: /Delete empty teams too/ })).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        /This ends their team memberships, social channels, personal connectors, sessions, open approval requests, member invitations and password resets sent to the member's email, and access to agents, plugins and EvenDrive files\./
      )
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('checkbox', { name: /Delete empty teams too/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))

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
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete member' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete account' })).toBeEnabled()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    await waitFor(() => expect(deleteAdminUser).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('temporary upstream failure')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    await waitFor(() => expect(deleteAdminUser).toHaveBeenCalledTimes(2))

    expect(vi.mocked(deleteAdminUser).mock.calls[1]?.[1]).toEqual(
      vi.mocked(deleteAdminUser).mock.calls[0]?.[1]
    )
  })

  it('shows why a member could not be removed right now', async () => {
    const message =
      'Nothing was changed. Someone else is changing this member, or one of their connectors is being renewed. Try again in a moment.'
    vi.mocked(deleteAdminUser).mockRejectedValueOnce(
      formatApiError(
        new Response(null, { status: 503, statusText: 'Service Unavailable' }),
        JSON.stringify({ error: 'removal_busy', message })
      )
    )
    renderProfileAdminHome()

    await waitFor(() => expect(screen.getByText('Accepted Invitee')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Accepted Invitee' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete member' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete account' })).toBeEnabled()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(deleteAdminTeam).not.toHaveBeenCalled()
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
    expect(dialog).toHaveTextContent('a team referenced by plugin audit history is kept')
  })

  it.each([
    [
      'team_not_empty',
      'This team still has active members. Remove every member from the team, then delete it.',
    ],
    [
      'team_has_audit_history',
      'This team cannot be deleted because plugin audit history references it, and audit history is retained.',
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
