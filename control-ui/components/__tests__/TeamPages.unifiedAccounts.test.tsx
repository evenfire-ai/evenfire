import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import TeamDetailsPage from '../../app/profile-admin/teams/[teamId]/page'
import CreateTeamPage from '../../app/profile-admin/teams/new/page'
import { ADA, BO, CLEO, administrator } from './fixtures/administrators'
import { stubControlApi } from './fixtures/controlApiStub'

const showToast = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useParams: () => ({ teamId: 'team-1' }),
  usePathname: () => '/users-and-teams/teams/new',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@components/Toast', () => ({ useToast: () => ({ showToast }) }))
vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const CAPABILITIES = 'GET /admin/auth/capabilities'
const LIST = 'GET /admin/control-admins'
const ADD = 'POST /admin/teams/team-1/members'

const user = (id: string, name: string) => ({
  id,
  email: `${name.toLowerCase()}@example.com`,
  name,
  picture: null,
  displayName: null,
  controlAdminId: null,
  activeTeamCount: 1,
})
const teamMember = (id: string, name: string, role: string) => ({
  id,
  email: `${name.toLowerCase()}@example.com`,
  name,
  picture: null,
  role,
})

let api: ReturnType<typeof stubControlApi>

beforeEach(() => {
  api = stubControlApi({
    [CAPABILITIES]: { body: { identityMode: 'canonical', setup: 'done' } },
    [LIST]: {
      body: {
        admins: [
          administrator({ isCurrent: true }),
          administrator({ id: BO, name: 'Bo', email: 'bo@example.com' }),
        ],
        invitations: [],
      },
    },
    'GET /admin/users': {
      body: { items: [user(ADA, 'Ada'), user(BO, 'Bo'), user(CLEO, 'Cleo'), user('dee', 'Dee')] },
    },
    'GET /admin/hosts': { body: { items: [] } },
    'GET /admin/contexts': { body: { items: [] } },
    'GET /admin/teams/team-1': { body: { id: 'team-1', name: 'Research' } },
    'GET /admin/teams/team-1/members': {
      body: { items: [teamMember(BO, 'Bo', 'inviter'), teamMember(CLEO, 'Cleo', 'inviter')] },
    },
    'GET /admin/teams/team-1/contexts': { body: { contextIds: [], deletedContextIds: [] } },
    'GET /admin/teams/team-1/agents': { body: { agentNames: [], deletedAgentNames: [] } },
    'GET /admin/teams/team-1/invitations': { body: { items: [] } },
    [ADD]: { body: { teamId: 'team-1', role: 'member' } },
  })
})

afterEach(() => {
  cleanup()
  expect(api.unexpected).toEqual([])
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function actionsOf(email: string) {
  fireEvent.click(await screen.findByRole('button', { name: `Actions for ${email}` }))
  const labels = screen.getAllByRole('menuitem').map(item => item.textContent)
  fireEvent.keyDown(document.body, { key: 'Escape' })
  return labels
}

describe('the members of a team', () => {
  it('team role controls are hidden for designated users, team membership stays', async () => {
    render(<TeamDetailsPage />)
    const row = (await screen.findByText('bo@example.com')).closest('tr')!
    expect(await within(row).findByText('Administrator')).toBeInTheDocument()
    expect(within(row).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(await actionsOf('bo@example.com')).toEqual(['Remove member'])
    expect(
      screen.getByRole('checkbox', { name: 'cleo@example.com can invite members' })
    ).toBeChecked()
    expect(await actionsOf('cleo@example.com')).toEqual(['Edit role', 'Remove member'])
  })

  it('an administrator is added without a role to choose, others with theirs', async () => {
    render(<TeamDetailsPage />)
    await screen.findByText('Administrator')
    fireEvent.click(screen.getByRole('button', { name: 'Add member' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add member' })
    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'admin' } })
    fireEvent.click(within(dialog).getByRole('option', { name: /Ada/ }))
    expect(within(dialog).queryByLabelText('Role')).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('option', { name: /Dee/ }))
    expect(within(dialog).getByLabelText('Role')).toHaveValue('admin')
    fireEvent.click(within(dialog).getByRole('button', { name: /Add/ }))
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith('2 members added to team.', { tone: 'success' })
    )
    expect(api.sent(ADD).map(({ body }) => body)).toEqual([
      { userId: ADA, role: 'member' },
      { userId: 'dee', role: 'admin' },
    ])
  })

  it('legacy keeps every control and does not ask who administers', async () => {
    api.on(CAPABILITIES, { body: { identityMode: 'legacy', setup: 'done' } })
    render(<TeamDetailsPage />)
    expect(await actionsOf('bo@example.com')).toEqual(['Edit role', 'Remove member'])
    expect(
      screen.getByRole('checkbox', { name: 'bo@example.com can invite members' })
    ).toBeChecked()
    expect(api.sent(LIST)).toHaveLength(0)
  })
})

describe('a new team', () => {
  it('has no role to choose for an administrator', async () => {
    api.on('POST /admin/teams', { status: 201, body: { id: 'team-1', name: 'Research' } })
    api.on('PUT /admin/teams/team-1/agents', { body: { agentNames: [], deletedAgentNames: [] } })
    api.on('PUT /admin/teams/team-1/contexts', { body: { contextIds: [] } })
    const { container } = render(<CreateTeamPage />)
    fireEvent.change(await screen.findByPlaceholderText('Team name'), {
      target: { value: 'Research' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(container.querySelector('#new-team-members') as HTMLElement)
    fireEvent.click(await screen.findByRole('option', { name: /Bo/ }))
    fireEvent.click(screen.getByRole('option', { name: /Cleo/ }))
    expect(await screen.findByText('Administrator')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Can invite members for Bo' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Can invite members for Cleo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Create team' }))
    await waitFor(() => expect(api.sent(ADD)).toHaveLength(2))
    expect(api.sent(ADD).map(({ body }) => body)).toEqual([
      { userId: BO, role: 'member' },
      { userId: CLEO, role: 'inviter' },
    ])
  })
})
