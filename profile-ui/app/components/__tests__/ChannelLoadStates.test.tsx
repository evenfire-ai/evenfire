import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ApprovalChannelTarget } from '@/app/types/approvalChannels'
import producerOutput from '@/test/fixtures/telegram-channel-accounts.json'
import { ChannelsContent } from '../../channels/ChannelsContent'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  disconnect: vi.fn(),
  isSilentApiError: vi.fn(),
  listWorkflowApprovalMediumsAndIdentities: vi.fn(),
  refreshApprovalTargets: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@components/ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, confirmDialog: null }),
}))

const profileAccess = vi.hoisted(() => ({
  targets: [] as Array<{ id: string; medium: string }>,
  loading: false,
}))

vi.mock('@components/ProfileAccessContext', () => ({
  useProfileAccess: () => ({
    approvalTargets: profileAccess.targets,
    approvalTargetsError: false,
    approvalTargetsLoading: profileAccess.loading,
    canManageMembers: false,
    manageableTeams: [],
    manageableTeamsError: false,
    manageableTeamsLoading: false,
    refreshApprovalTargets: mocks.refreshApprovalTargets,
    refreshManageableTeams: vi.fn(),
  }),
}))

vi.mock('@components/ProfileBodySkeleton', () => ({
  ProfileBodySkeleton: () => <div className="profile-skeleton" role="status" />,
}))

vi.mock('@components/ProfileShell', () => ({
  ProfileShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}))

vi.mock('@lib/api', () => ({
  isSilentApiError: mocks.isSilentApiError,
}))

vi.mock('@lib/approvalChannels', async importOriginal => ({
  ...(await importOriginal<typeof import('@lib/approvalChannels')>()),
  disconnectWorkflowApprovalMedium: mocks.disconnect,
  listWorkflowApprovalMediumsAndIdentities: mocks.listWorkflowApprovalMediumsAndIdentities,
}))

vi.mock('../../channels/TelegramVerificationPanel', async importOriginal => {
  const original = await importOriginal<typeof import('../../channels/TelegramVerificationPanel')>()
  return {
    TelegramVerificationPanel: (
      props: React.ComponentProps<typeof original.TelegramVerificationPanel>
    ) => (
      <div data-testid="channel-panel" data-connect-request-count={props.connectRequestCount ?? 0}>
        <original.TelegramVerificationPanel {...props} />
      </div>
    ),
  }
})

function target(id: string, medium: string): ApprovalChannelTarget {
  return { id, medium } as ApprovalChannelTarget
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isSilentApiError.mockReturnValue(false)
  mocks.listWorkflowApprovalMediumsAndIdentities.mockResolvedValue({ accounts: [], identities: [] })
  mocks.refreshApprovalTargets.mockResolvedValue([])
  profileAccess.targets = [target('tg-1', 'telegram'), target('slack-1', 'slack')]
  profileAccess.loading = false
})

afterEach(cleanup)

describe('Social channel loading and targetless records', () => {
  it.each(['telegram', 'slack', 'teams'] as const)(
    'hides disconnected %s records on load',
    async medium => {
      profileAccess.targets = []
      mocks.listWorkflowApprovalMediumsAndIdentities.mockResolvedValue({
        accounts: producerOutput.disabled.map(account => ({ ...account, medium })),
        identities: [],
      })
      render(<ChannelsContent activeChannel={medium} />)
      expect(
        await screen.findByText(new RegExp('No .* channels are assigned to you\\.'))
      ).toBeInTheDocument()
      expect(screen.queryByText('Disconnected')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Connect / })).not.toBeInTheDocument()
    }
  )

  it.each(['telegram', 'slack', 'teams'] as const)(
    'removes the %s account row after disconnect and refresh',
    async medium => {
      const availableTarget = { ...producerOutput.targets[0]!, medium }
      profileAccess.targets = [availableTarget]
      const account = {
        ...producerOutput.disabled[0]!,
        medium,
        disabledAt: null,
        displayName: 'Demo connection',
        targets: [availableTarget],
      }
      const disconnected = {
        ...account,
        disabledAt: producerOutput.disabled[0]!.disabledAt,
        targets: [],
      }
      mocks.listWorkflowApprovalMediumsAndIdentities.mockResolvedValue({
        accounts: [account],
        identities: [],
      })
      mocks.confirm.mockResolvedValue(true)
      mocks.disconnect.mockImplementation(async () => {
        mocks.listWorkflowApprovalMediumsAndIdentities.mockResolvedValue({
          accounts: [disconnected],
          identities: [],
        })
      })
      render(<ChannelsContent activeChannel={medium} />)
      expect(await screen.findByText('Demo connection')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Actions for Demo connection' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete connection' }))
      await waitFor(() => expect(screen.queryByText('Demo connection')).not.toBeInTheDocument())
      expect(mocks.disconnect).toHaveBeenCalledWith(account.id)
      expect(screen.queryByText('Disconnected')).not.toBeInTheDocument()
      expect(screen.getAllByText('Not connected').length).toBeGreaterThan(0)
      expect(screen.queryByRole('menuitem', { name: 'Delete connection' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh social channels' }))
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Refresh social channels' })).toBeEnabled()
      )
      expect(screen.queryByText('Demo connection')).not.toBeInTheDocument()
      expect(screen.queryByText('Disconnected')).not.toBeInTheDocument()
      // The list read takes no options, so it never asks for disabled records.
      // Witness for the check below: the load, the reload after the disconnect and the refresh
      // each read the list once.
      expect(mocks.listWorkflowApprovalMediumsAndIdentities).toHaveBeenCalledTimes(3)
      expect(
        mocks.listWorkflowApprovalMediumsAndIdentities.mock.calls.every(args => args.length === 0)
      ).toBe(true)
    }
  )

  it.each([false, true])(
    'shows a failed load without empty panels (targets present: %s)',
    async hasTargets => {
      profileAccess.targets = hasTargets ? producerOutput.targets : []
      mocks.listWorkflowApprovalMediumsAndIdentities.mockRejectedValue(
        new Error('Service unavailable')
      )
      render(<ChannelsContent activeChannel="telegram" />)
      expect(await screen.findByText('Service unavailable')).toBeInTheDocument()
      expect(screen.queryByTestId('channel-panel')).not.toBeInTheDocument()
      expect(screen.queryByText(/channels are assigned to you/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Refresh social channels' })).toBeEnabled()
    }
  )

  it.each(['telegram', 'slack', 'teams'] as const)(
    'keeps all tabs and an empty %s table when none are assigned',
    async medium => {
      profileAccess.targets = []
      render(<ChannelsContent activeChannel={medium} />)
      expect(await screen.findByText(/channels are assigned to you/)).toBeInTheDocument()
      for (const name of ['Telegram', 'Slack', 'Teams']) {
        expect(screen.getByRole('tab', { name })).toBeInTheDocument()
      }
      const selected = screen.getByRole('tab', {
        name: medium === 'teams' ? 'Teams' : medium === 'slack' ? 'Slack' : 'Telegram',
      })
      expect(selected).toHaveAttribute('aria-selected', 'true')
      expect(selected).toHaveAttribute('href', `/channels/${medium}`)
      expect(screen.getByRole('table')).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Connect / })).not.toBeInTheDocument()
    }
  )
})
