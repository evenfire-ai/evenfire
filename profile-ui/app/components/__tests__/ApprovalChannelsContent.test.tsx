import React from 'react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { preferredAccountOptionLabel } from '@lib/approvalChannels'
import type {
  ApprovalChannelTarget,
  WorkflowApprovalMediumAccount,
} from '@/app/types/approvalChannels'
import type { NotificationPreferences } from '@/app/types/profile'
import { ApprovalChannelsContent } from '../../settings/ApprovalChannelsContent'

const mocks = vi.hoisted(() => ({
  getNotificationPreferences: vi.fn(),
  listWorkflowApprovalMediums: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  showToast: vi.fn(),
  updateNotificationPreferences: vi.fn(),
}))

const profileAccess = vi.hoisted(() => ({
  approvalTargets: [] as ApprovalChannelTarget[],
  approvalTargetsLoading: false,
  refreshApprovalTargets: vi.fn(),
}))

const target: ApprovalChannelTarget = {
  id: 'target-1',
  medium: 'slack',
  agentName: 'Support agent',
  channelName: 'approvals',
  channelNamespace: 'default',
  botLabel: 'Evenfire',
  botUsername: null,
  botDeepLink: null,
  status: 'ready',
}

const slackAccount: WorkflowApprovalMediumAccount = {
  id: 'account-1',
  userId: 'user-1',
  medium: 'slack',
  providerUserId: 'provider-user-1',
  providerWorkspaceId: 'workspace-1',
  providerChannelId: 'channel-1',
  displayName: 'Operations',
  targets: [target],
}

const selectedPreferences: NotificationPreferences = {
  preferredMedium: 'slack',
  preferredAccountId: slackAccount.id,
  channelFallbackEnabled: false,
  verifiedMedia: ['slack'],
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
}))

vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@components/ProfileShell', () => ({
  ProfileShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock('@components/ProfileBodySkeleton', () => ({
  ProfileBodySkeleton: () => null,
}))

vi.mock('@components/ReleaseLabel', () => ({
  ReleaseLabel: () => null,
}))

vi.mock('@components/ProfileAccessContext', () => ({
  useProfileAccess: () => ({
    approvalTargets: profileAccess.approvalTargets,
    approvalTargetsLoading: profileAccess.approvalTargetsLoading,
    refreshApprovalTargets: profileAccess.refreshApprovalTargets,
  }),
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}))

vi.mock('@lib/api', () => ({
  getNotificationPreferences: mocks.getNotificationPreferences,
  isSilentApiError: () => false,
  updateNotificationPreferences: mocks.updateNotificationPreferences,
}))

vi.mock('@lib/approvalChannels', async importOriginal => {
  const original = await importOriginal<typeof import('@lib/approvalChannels')>()
  return { ...original, listWorkflowApprovalMediums: mocks.listWorkflowApprovalMediums }
})

function renderTab() {
  return render(<ApprovalChannelsContent />)
}

const FALLBACK_LABEL = 'Also send plugin notifications to my external channel'
const NO_CHANNEL_NOTE = 'No external channels are connected. Connect one under Social channels.'
const STALE_SETTINGS_MESSAGE =
  'Your notification settings changed since this page loaded. Cancel, refresh the page, and try again.'

function fallbackCheckbox() {
  return screen.getByRole('checkbox', { name: new RegExp(`^${FALLBACK_LABEL}`) })
}

function pluginSection() {
  return screen.getByRole('heading', { name: 'Plugin notifications' }).closest('section')!
}

// A browser dispatches no user click to a disabled form control. jsdom's
// synthetic click still toggles a disabled checkbox and React then fires its
// onChange, so a click that may land on a disabled control goes through here.
function userClick(element: HTMLElement) {
  if ((element as HTMLInputElement | HTMLButtonElement).disabled) return
  fireEvent.click(element)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

function putBody(call: number): Record<string, unknown> {
  return mocks.updateNotificationPreferences.mock.calls[call]![0] as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  profileAccess.approvalTargets = [target]
  profileAccess.approvalTargetsLoading = false
  profileAccess.refreshApprovalTargets.mockResolvedValue(undefined)
  mocks.listWorkflowApprovalMediums.mockResolvedValue([slackAccount])
  mocks.getNotificationPreferences.mockResolvedValue(selectedPreferences)
})

afterEach(cleanup)

describe('Settings approval channels tab structure', () => {
  it('renders the settings tabs with the approval channels tab active', async () => {
    renderTab()

    const tabs = await screen.findByRole('tablist', { name: 'Settings sections' })
    expect(within(tabs).getByRole('tab', { name: 'Profile' })).toHaveAttribute(
      'href',
      '/settings/profile'
    )
    const approvalTab = within(tabs).getByRole('tab', { name: 'Approval channels' })
    expect(approvalTab).toHaveAttribute('href', '/settings/approval-channels')
    expect(approvalTab).toHaveAttribute('aria-selected', 'true')
    expect(within(tabs).getByRole('tab', { name: 'Profile' })).toHaveAttribute(
      'aria-selected',
      'false'
    )
  })

  it('explains the preferred-channel section without a redundant Manage button', async () => {
    renderTab()

    await screen.findByText(preferredAccountOptionLabel(slackAccount))
    expect(screen.getByRole('heading', { name: 'Preferred approval channel' })).toBeInTheDocument()
    expect(screen.queryByText('Manage')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Manage' })).toBeNull()
    expect(mocks.routerPush).not.toHaveBeenCalled()
  })

  it('renders the settings header with refresh and the approval channels refresh contract', async () => {
    renderTab()

    const refreshButton = await screen.findByRole('button', { name: 'Refresh approval channels' })
    expect(refreshButton).toBeInTheDocument()
    expect(screen.queryByText('Profile settings')).toBeNull()
    expect(screen.queryByText(/Signed in as/)).toBeNull()
  })
})

describe('Approval channels preferred channel editing', () => {
  it('stages an automatic preference and persists it only after Save', async () => {
    const automaticPreferences: NotificationPreferences = {
      ...selectedPreferences,
      preferredMedium: null,
      preferredAccountId: null,
    }
    mocks.updateNotificationPreferences.mockResolvedValue(automaticPreferences)
    renderTab()

    const expectedLabel = preferredAccountOptionLabel(slackAccount)
    expect(await screen.findByText(expectedLabel)).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Preferred channel' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit preferred approval channel' })
    const select = within(dialog).getByRole('combobox', { name: 'Preferred channel' })
    expect(select).toHaveValue(slackAccount.id)

    fireEvent.change(select, { target: { value: '' } })
    expect(mocks.updateNotificationPreferences).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Edit preferred channel' }).parentElement
    ).toHaveTextContent(expectedLabel)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.updateNotificationPreferences).toHaveBeenCalledWith({
        preferredMedium: null,
        preferredAccountId: null,
        channelFallbackEnabled: false,
      })
    )
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect('channelFallbackOptIn' in putBody(0)).toBe(false)
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit preferred approval channel' })).toBeNull()
    )
    expect(screen.getByText('Automatic (most recent channel)')).toBeInTheDocument()
  })

  it('keeps a failed draft open and discards it on cancel', async () => {
    mocks.updateNotificationPreferences.mockRejectedValue(new Error('preferred_account_not_found'))
    renderTab()

    const expectedLabel = preferredAccountOptionLabel(slackAccount)
    await screen.findByText(expectedLabel)
    fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit preferred approval channel' })
    const select = within(dialog).getByRole('combobox', { name: 'Preferred channel' })
    fireEvent.change(select, { target: { value: '' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'That channel is no longer available. Pick another or leave Automatic.'
    )
    expect(select).toHaveValue('')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Edit preferred approval channel' })).toBeNull()
    expect(screen.getByText(expectedLabel)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
    expect(await screen.findByRole('combobox', { name: 'Preferred channel' })).toHaveValue(
      slackAccount.id
    )
  })

  it('returns to the Profile tab when the account has no external channel access', async () => {
    profileAccess.approvalTargets = []
    renderTab()

    await waitFor(() => expect(mocks.routerReplace).toHaveBeenCalledWith('/settings/profile'))
  })
})

describe('Approval channels plugin notification fallback', () => {
  it('shows the plugin notification checkbox unchecked when the stored preference is off', async () => {
    renderTab()

    expect(await screen.findByRole('heading', { name: 'Plugin notifications' })).toBeInTheDocument()
    expect(mocks.getNotificationPreferences).toHaveBeenCalledTimes(1)
    const checkbox = fallbackCheckbox()
    expect(checkbox).not.toBeChecked()
    expect(checkbox).toBeEnabled()
  })

  it('turns external delivery on with one PUT that carries the opt-in marker, keeps the stored medium and omits the account', async () => {
    const put = deferred<NotificationPreferences>()
    mocks.updateNotificationPreferences.mockReturnValue(put.promise)
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(fallbackCheckbox())
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(fallbackCheckbox()).not.toBeChecked()

    await act(async () => {
      put.resolve({ ...selectedPreferences, channelFallbackEnabled: true })
    })

    await waitFor(() => expect(fallbackCheckbox()).toBeChecked())
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(putBody(0)).toStrictEqual({
      preferredMedium: 'slack',
      channelFallbackEnabled: true,
      channelFallbackOptIn: true,
    })
    expect('preferredAccountId' in putBody(0)).toBe(false)
    expect(mocks.showToast).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).toHaveBeenCalledWith(
      'External delivery of plugin notifications turned on.',
      { tone: 'success' }
    )
  })

  it('turns external delivery off without the opt-in marker', async () => {
    mocks.getNotificationPreferences.mockResolvedValue({
      ...selectedPreferences,
      channelFallbackEnabled: true,
    })
    mocks.updateNotificationPreferences.mockResolvedValue({
      ...selectedPreferences,
      channelFallbackEnabled: false,
    })
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    expect(fallbackCheckbox()).toBeChecked()
    fireEvent.click(fallbackCheckbox())

    await waitFor(() => expect(fallbackCheckbox()).not.toBeChecked())
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(putBody(0)).toStrictEqual({ preferredMedium: 'slack', channelFallbackEnabled: false })
    expect('channelFallbackOptIn' in putBody(0)).toBe(false)
    expect(mocks.showToast).toHaveBeenCalledWith(
      'External delivery of plugin notifications turned off.',
      { tone: 'success' }
    )
  })

  it('keeps the stored value and shows an error when the update fails', async () => {
    mocks.updateNotificationPreferences.mockRejectedValue(
      new Error('500 Internal Server Error - internal_error')
    )
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(fallbackCheckbox())

    expect(await within(pluginSection()).findByRole('alert')).toHaveTextContent(
      'Could not update external delivery of plugin notifications.'
    )
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(fallbackCheckbox()).not.toBeChecked()
    expect(fallbackCheckbox()).toBeEnabled()
    expect(mocks.showToast).not.toHaveBeenCalled()
  })

  it('saving the preferred channel sends the fallback value set by the toggle, without the marker', async () => {
    mocks.updateNotificationPreferences
      .mockResolvedValueOnce({ ...selectedPreferences, channelFallbackEnabled: true })
      .mockResolvedValueOnce({
        ...selectedPreferences,
        preferredMedium: null,
        preferredAccountId: null,
        channelFallbackEnabled: true,
      })
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(fallbackCheckbox())
    await waitFor(() => expect(fallbackCheckbox()).toBeChecked())

    fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit preferred approval channel' })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Preferred channel' }), {
      target: { value: '' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(2))
    expect(putBody(1)).toStrictEqual({
      preferredMedium: null,
      preferredAccountId: null,
      channelFallbackEnabled: true,
    })
    expect('channelFallbackOptIn' in putBody(1)).toBe(false)
  })

  it('disables the checkbox and the Edit button while an update is pending', async () => {
    const put = deferred<NotificationPreferences>()
    mocks.updateNotificationPreferences.mockReturnValue(put.promise)
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(fallbackCheckbox())

    expect(fallbackCheckbox()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit preferred channel' })).toBeDisabled()
    userClick(fallbackCheckbox())
    userClick(screen.getByRole('button', { name: 'Edit preferred channel' }))
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Edit preferred approval channel' })).toBeNull()

    await act(async () => {
      put.resolve({ ...selectedPreferences, channelFallbackEnabled: true })
    })

    await waitFor(() => expect(fallbackCheckbox()).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Edit preferred channel' })).toBeEnabled()
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)

    // A pending preferred-channel save disables the checkbox too (shared busy).
    const save = deferred<NotificationPreferences>()
    mocks.updateNotificationPreferences.mockReturnValue(save.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit preferred approval channel' })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Preferred channel' }), {
      target: { value: '' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(2)
    expect(fallbackCheckbox()).toBeDisabled()
    userClick(fallbackCheckbox())
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(2)

    await act(async () => {
      save.resolve({
        ...selectedPreferences,
        preferredMedium: null,
        preferredAccountId: null,
        channelFallbackEnabled: true,
      })
    })
    await waitFor(() => expect(fallbackCheckbox()).toBeEnabled())
  })

  it('sends the medium the server reported, including none', async () => {
    mocks.getNotificationPreferences.mockResolvedValue({
      ...selectedPreferences,
      preferredMedium: null,
    })
    mocks.updateNotificationPreferences.mockResolvedValue({
      ...selectedPreferences,
      preferredMedium: null,
      channelFallbackEnabled: true,
    })
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(fallbackCheckbox())
    await waitFor(() => expect(fallbackCheckbox()).toBeChecked())
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(putBody(0).preferredMedium).toBeNull()

    cleanup()
    mocks.updateNotificationPreferences.mockClear()
    mocks.getNotificationPreferences.mockResolvedValue(selectedPreferences)
    mocks.updateNotificationPreferences.mockResolvedValue({
      ...selectedPreferences,
      channelFallbackEnabled: true,
    })
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(fallbackCheckbox())
    await waitFor(() => expect(fallbackCheckbox()).toBeChecked())
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect(putBody(0).preferredMedium).toBe('slack')
  })

  it('keeps the checkbox enabled when no channel is connected and shows the no-channel note once', async () => {
    mocks.listWorkflowApprovalMediums.mockResolvedValue([])
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    expect(fallbackCheckbox()).toBeEnabled()
    expect(screen.getAllByText(NO_CHANNEL_NOTE)).toHaveLength(1)
  })

  it('a preferred-channel save rejected as stale keeps the dialog open with an actionable message', async () => {
    const { ProfileApiError } = await vi.importActual<typeof import('@lib/api')>('@lib/api')
    mocks.getNotificationPreferences.mockResolvedValue({
      ...selectedPreferences,
      channelFallbackEnabled: true,
    })
    mocks.updateNotificationPreferences.mockRejectedValue(
      new ProfileApiError(
        409,
        'channel_fallback_opt_in_required',
        '409 Conflict - channel_fallback_opt_in_required'
      )
    )
    renderTab()

    await screen.findByRole('heading', { name: 'Plugin notifications' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit preferred channel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit preferred approval channel' })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Preferred channel' }), {
      target: { value: '' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(STALE_SETTINGS_MESSAGE)
    expect(mocks.updateNotificationPreferences).toHaveBeenCalledTimes(1)
    expect('channelFallbackOptIn' in putBody(0)).toBe(false)
    expect(
      screen.getByRole('dialog', { name: 'Edit preferred approval channel' })
    ).toBeInTheDocument()
    expect(fallbackCheckbox()).toBeChecked()
    expect(mocks.showToast).not.toHaveBeenCalled()
  })
})
