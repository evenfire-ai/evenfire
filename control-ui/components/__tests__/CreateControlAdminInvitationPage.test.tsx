import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { INVITE_ADMIN_STEPS } from '../../app/control-admins/new/constants'
import CreateControlAdminInvitationPage from '../../app/control-admins/new/page'
import { getAdminTeams, inviteControlAdmin } from '../../lib/api'

const mockPush = vi.fn()
const mockShowToast = vi.fn()
let mockSearchParams = new URLSearchParams()

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
  useSearchParams: () => mockSearchParams,
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: mockShowToast }),
}))

vi.mock('@lib/hooks/useIdentityCapabilities', () => ({
  useIdentityCapabilities: () => ({
    capabilities: { identityMode: 'legacy', setup: 'done' },
    failed: false,
    loading: false,
    reload: () => {},
  }),
}))

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    getAdminTeams: vi.fn(),
    inviteControlAdmin: vi.fn(),
  }
})

describe('CreateControlAdminInvitationPage', () => {
  beforeEach(() => {
    mockPush.mockClear()
    mockShowToast.mockClear()
    mockSearchParams = new URLSearchParams()
    vi.mocked(inviteControlAdmin).mockResolvedValue({
      invitation: {
        id: 'invitation-1',
        email: 'member@example.com',
        status: 'pending',
        expiresAt: '2026-05-02T12:00:00.000Z',
        createdAt: '2026-04-30T12:00:00.000Z',
      },
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('does not offer Desktop App access when inviting an existing member as admin', async () => {
    mockSearchParams = new URLSearchParams(
      'email=member%40example.com&name=Existing+Member&step=review&source=member'
    )

    render(<CreateControlAdminInvitationPage />)

    expect(screen.getByRole('heading', { name: 'Review invitation' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Create access to Desktop App')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Send invite' }))

    await waitFor(() => {
      expect(inviteControlAdmin).toHaveBeenCalledWith('member@example.com', {
        createDesktopAccess: false,
        teams: [],
      })
    })
    expect(mockPush).toHaveBeenCalledWith('/users-and-teams/admins')
  })

  it('describes each step by its id, whatever its label says', async () => {
    vi.mocked(getAdminTeams).mockResolvedValue({ items: [] })
    const steps = Object.values(INVITE_ADMIN_STEPS)
    const englishLabels = steps.map(({ label }) => label)
    steps.forEach((step, index) => {
      step.label = `Paso ${index}`
    })
    try {
      render(<CreateControlAdminInvitationPage />)
      expect(screen.getByRole('heading', { name: 'Admin email' })).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'a@example.com' } })
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(screen.getByRole('heading', { name: 'Review invitation' })).toBeInTheDocument()
      fireEvent.click(screen.getByLabelText(/Create access to Desktop App/))
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(screen.getByRole('heading', { name: 'Desktop App access' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(screen.getByRole('heading', { name: 'Send invitation' })).toBeInTheDocument()
      await waitFor(() => expect(getAdminTeams).toHaveBeenCalled())
    } finally {
      steps.forEach((step, index) => {
        step.label = englishLabels[index]
      })
    }
  })
})
