import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { DesktopEnvironmentResponse } from '@/app/types/api'
import type { Me } from '@/app/types/profile'
import desktopEnvironmentFixture from '@/test/fixtures/desktop-environment-response.json'
import { SettingsContent } from '../../settings/SettingsContent'

const mocks = vi.hoisted(() => ({
  buildDesktopEnvironmentLink: vi.fn(),
  checkAuth: vi.fn(),
  confirm: vi.fn(),
  getConfiguredExternalRestApiBaseUrl: vi.fn(),
  getDesktopEnvironment: vi.fn(),
  getMe: vi.fn(),
  isSilentApiError: vi.fn(),
  logout: vi.fn(),
  navigateToDesktopApp: vi.fn(),
  refreshReleaseIdentity: vi.fn(),
  refreshApprovalTargets: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  showToast: vi.fn(),
  updatePassword: vi.fn(),
  updateProfile: vi.fn(),
}))

const desktopEnvironment: DesktopEnvironmentResponse = desktopEnvironmentFixture
const currentUser: Me = {
  id: 'user-1',
  email: 'josue@example.com',
  name: 'Josue',
  role: 'member',
  teamId: null,
  teamName: null,
  profile: {
    displayName: 'Josue',
    channels: {
      emails: [],
      telegramHandles: [],
      slackUserNames: [],
      telegramIds: [],
      discordUserNames: [],
      whatsappNumbers: [],
    },
  },
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
  useSearchParams: () => ({ get: () => null }),
}))

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@components/AuthContext', () => ({
  useAuth: () => ({ checkAuth: mocks.checkAuth, logout: mocks.logout }),
}))

vi.mock('@components/ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, confirmDialog: null }),
}))

vi.mock('@components/ProfileBodySkeleton', () => ({
  ProfileBodySkeleton: () => null,
}))

const access = vi.hoisted(() => ({ approvalTargets: [{ id: 'slack-target' }] }))

vi.mock('@components/ProfileAccessContext', () => ({
  useProfileAccess: () => ({
    approvalTargets: access.approvalTargets,
    approvalTargetsLoading: false,
    canManageMembers: false,
    manageableTeams: [],
    manageableTeamsError: false,
    manageableTeamsLoading: false,
    refreshApprovalTargets: mocks.refreshApprovalTargets,
    refreshManageableTeams: vi.fn(),
  }),
}))

vi.mock('@components/ProfileShell', () => ({
  ProfileShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock('@components/ReleaseLabel', () => ({
  ReleaseLabel: () => null,
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}))

vi.mock('@lib/api', async importOriginal => ({
  ProfileApiError: (await importOriginal<typeof import('@lib/api')>()).ProfileApiError,
  getConfiguredExternalRestApiBaseUrl: mocks.getConfiguredExternalRestApiBaseUrl,
  getDesktopEnvironment: mocks.getDesktopEnvironment,
  getMe: mocks.getMe,
  isSilentApiError: mocks.isSilentApiError,
  updatePassword: mocks.updatePassword,
  updateProfile: mocks.updateProfile,
}))

vi.mock('@lib/desktopAppLinks', async importOriginal => {
  const actual = await importOriginal<typeof import('@lib/desktopAppLinks')>()
  return {
    ...actual,
    buildDesktopEnvironmentLink: mocks.buildDesktopEnvironmentLink,
    navigateToDesktopApp: mocks.navigateToDesktopApp,
  }
})

vi.mock('@lib/releaseIdentity', () => ({
  refreshReleaseIdentity: mocks.refreshReleaseIdentity,
}))

beforeEach(() => {
  vi.clearAllMocks()
  access.approvalTargets = [{ id: 'slack-target' }]
  mocks.refreshApprovalTargets.mockResolvedValue(undefined)
  vi.stubEnv('NEXT_PUBLIC_PROFILE_DESKTOP_HANDOFF_ENABLED', 'true')
  mocks.buildDesktopEnvironmentLink.mockReturnValue(null)
  mocks.getConfiguredExternalRestApiBaseUrl.mockReturnValue('https://api.example.com')
  mocks.getDesktopEnvironment.mockResolvedValue(desktopEnvironment)
  mocks.getMe.mockResolvedValue(currentUser)
  mocks.isSilentApiError.mockReturnValue(false)
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe('Settings header structure', () => {
  it('refreshes channel access so newly granted approval settings become visible', async () => {
    access.approvalTargets = []
    render(<SettingsContent />)
    const refresh = await screen.findByRole('button', { name: 'Refresh settings' })
    await waitFor(() => expect(refresh).toBeEnabled())
    expect(screen.queryByRole('tab', { name: 'Approval channels' })).not.toBeInTheDocument()
    mocks.refreshApprovalTargets.mockImplementationOnce(async () => {
      access.approvalTargets = [{ id: 'new-target' }]
    })
    fireEvent.click(refresh)
    expect(await screen.findByRole('tab', { name: 'Approval channels' })).toBeInTheDocument()
    expect(mocks.refreshApprovalTargets).toHaveBeenLastCalledWith({ force: true })
  })

  it('renders the lean shared header used by the other sections', async () => {
    render(<SettingsContent />)

    expect(await screen.findByRole('button', { name: 'Refresh settings' })).toBeInTheDocument()
    expect(screen.queryByText('Profile settings')).toBeNull()
    expect(screen.queryByText(/Signed in as/)).toBeNull()

    const toolbar = screen
      .getByRole('button', { name: 'Refresh settings' })
      .closest('.toolbar') as HTMLElement | null
    expect(toolbar).not.toBeNull()
    expect(
      within(toolbar as HTMLElement).getByRole('button', { name: 'Setup desktop app' })
    ).toBeInTheDocument()
  })
})

describe('Settings desktop setup handoff', () => {
  it('uses the shared desktop environment link builder', async () => {
    const desktopHref =
      'evenfire://desktop-environment?externalRestApiBaseUrl=https%3A%2F%2Fapi.example.com&tenantName=Example+Tenant'
    mocks.buildDesktopEnvironmentLink.mockReturnValue(desktopHref)

    render(<SettingsContent />)

    const setupButton = await screen.findByRole('button', { name: 'Setup desktop app' })
    await waitFor(() => expect(setupButton).toBeEnabled())
    fireEvent.click(setupButton)

    const dialog = await screen.findByRole('dialog', { name: 'Setup desktop app' })
    const openButton = within(dialog).getByRole('button', {
      name: 'Open desktop app and setup',
    })
    await waitFor(() => expect(openButton).toBeEnabled())
    fireEvent.click(openButton)

    expect(mocks.buildDesktopEnvironmentLink).toHaveBeenCalledWith(desktopEnvironment)
    expect(mocks.navigateToDesktopApp).toHaveBeenCalledWith(desktopHref)
  })

  it('keeps manual REST setup available while automatic handoff is disabled', async () => {
    vi.stubEnv('NEXT_PUBLIC_PROFILE_DESKTOP_HANDOFF_ENABLED', 'false')

    render(<SettingsContent />)

    fireEvent.click(await screen.findByRole('button', { name: 'Setup desktop app' }))

    const dialog = await screen.findByRole('dialog', { name: 'Setup desktop app' })
    expect(
      within(dialog).getByText(/Automatic Desktop handoff is temporarily unavailable/)
    ).toBeInTheDocument()
    expect(
      within(dialog).queryByRole('button', { name: 'Open desktop app and setup' })
    ).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Copy External REST API URL' })).toBeEnabled()
  })
})

describe('Settings password update recovery messaging', () => {
  it('shows actionable guidance from the External REST credential-change response', async () => {
    const publicMessage =
      'Your password changed during this request. Sign in again with your new password.'
    const publicResponse = { status: 409, body: { error: publicMessage } }
    const actualApi = await vi.importActual<typeof import('@lib/api')>('@lib/api')
    mocks.updatePassword.mockImplementation(actualApi.updatePassword)
    const upstreamFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(publicResponse.body), {
        status: publicResponse.status,
        statusText: 'Conflict',
        headers: { 'content-type': 'application/json' },
      })
    )

    try {
      render(<SettingsContent />)
      const openButton = await screen.findByRole('button', { name: 'Update password' })
      fireEvent.click(openButton)

      const dialog = await screen.findByRole('dialog', { name: 'Update password' })
      fireEvent.change(within(dialog).getByLabelText('Current password'), {
        target: { value: 'Synthetic-current-password' },
      })
      fireEvent.change(within(dialog).getByLabelText('New password'), {
        target: { value: 'Synthetic-next-password' },
      })
      fireEvent.change(within(dialog).getByLabelText('Confirm new password'), {
        target: { value: 'Synthetic-next-password' },
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Update password' }))

      expect(await within(dialog).findByText(`409 Conflict - ${publicMessage}`)).toBeInTheDocument()
      expect(mocks.logout).not.toHaveBeenCalled()
      expect(mocks.routerReplace).not.toHaveBeenCalled()
      expect(mocks.showToast).not.toHaveBeenCalled()
    } finally {
      upstreamFetch.mockRestore()
    }
  })
})
