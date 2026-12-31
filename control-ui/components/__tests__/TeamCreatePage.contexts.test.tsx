import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import TeamCreatePage from '../../app/profile-admin/teams/new/page'
import * as api from '../../lib/api'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/users-and-teams/teams/new',
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: ReactNode }) => children,
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}))

vi.mock('@lib/hooks/useAdministratorIds', () => ({ useAdministratorIds: () => new Set() }))

vi.mock('../../lib/api', async () => ({
  formatApiError: (await vi.importActual<typeof import('../../lib/api')>('../../lib/api'))
    .formatApiError,
  addAdminTeamMember: vi.fn(),
  createAdminTeam: vi.fn(),
  getAdminUsers: vi.fn(),
  getHosts: vi.fn(),
  updateAdminTeamAgents: vi.fn(),
  updateAdminTeamContexts: vi.fn(),
}))

afterEach(() => {
  cleanup()
})

async function createTeamWithAgent(agentName: string) {
  const { container } = render(<TeamCreatePage />)
  fireEvent.change(await screen.findByPlaceholderText('Team name'), {
    target: { value: 'Platform' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await screen.findByText('Select agents')
  fireEvent.click(container.querySelector('#new-team-agent-picker') as HTMLElement)
  fireEvent.click(screen.getByRole('option', { name: new RegExp(agentName) }))
  fireEvent.click(screen.getByRole('button', { name: 'Create team' }))
  await waitFor(() =>
    expect(api.updateAdminTeamAgents).toHaveBeenCalledWith('team-1', [agentName], [])
  )
}

describe('team create Context membership', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.getAdminUsers).mockResolvedValue({ items: [] })
    vi.mocked(api.createAdminTeam).mockResolvedValue({ id: 'team-1', name: 'Platform' })
    vi.mocked(api.updateAdminTeamAgents).mockResolvedValue({
      teamId: 'team-1',
      agentNames: [],
      deletedAgentNames: [],
      deletedHistoryLimit: 10,
    })
    vi.mocked(api.updateAdminTeamContexts).mockResolvedValue({ teamId: 'team-1', contextIds: [] })
  })

  it('stores the Context name the selected agent references', async () => {
    vi.mocked(api.getHosts).mockResolvedValue({
      items: [{ metadata: { name: 'agent-a' }, spec: { contextRef: 'ctx-a' } }],
    })

    await createTeamWithAgent('agent-a')

    await waitFor(() =>
      expect(api.updateAdminTeamContexts).toHaveBeenCalledWith('team-1', ['ctx-a'])
    )
  })

  it('sends the Host contextRef to the API unnormalized', async () => {
    vi.mocked(api.getHosts).mockResolvedValue({
      items: [{ metadata: { name: 'agent-a' }, spec: { contextRef: 'ctx-a ' } }],
    })

    await createTeamWithAgent('agent-a')

    await waitFor(() => expect(api.updateAdminTeamContexts).toHaveBeenCalledTimes(1))
    expect(api.updateAdminTeamContexts).toHaveBeenCalledWith('team-1', ['ctx-a '])
  })
  it('names the channel that kept the created team from getting its agents', async () => {
    vi.mocked(api.getHosts).mockResolvedValue({
      items: [{ metadata: { name: 'agent-a' }, spec: { contextRef: 'ctx-a' } }],
    })
    const body = JSON.stringify({
      error: 'channel_access_propagation_failed',
      channel: 'support-chat',
    })
    vi.mocked(api.updateAdminTeamAgents).mockRejectedValue(
      api.formatApiError(new Response(body, { status: 503 }), body)
    )

    await createTeamWithAgent('agent-a')

    expect(
      await screen.findByText(
        'The team was created, but it did not get its agents: the channel support-chat could not be updated. Open the team and give access there.'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open created team' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create team' })).toBeDisabled()
    expect(api.createAdminTeam).toHaveBeenCalledTimes(1)
    expect(api.updateAdminTeamAgents).toHaveBeenCalledTimes(1)
    expect(api.updateAdminTeamContexts).not.toHaveBeenCalled()
  })

  it('keeps the general message for any other failure after the team was created', async () => {
    vi.mocked(api.getHosts).mockResolvedValue({
      items: [{ metadata: { name: 'agent-a' }, spec: { contextRef: 'ctx-a' } }],
    })
    vi.mocked(api.updateAdminTeamAgents).mockRejectedValue(new Error('Agent grant failed'))

    await createTeamWithAgent('agent-a')

    expect(
      await screen.findByText('Team was created, but setup did not finish: Agent grant failed')
    ).toBeInTheDocument()
  })
})
