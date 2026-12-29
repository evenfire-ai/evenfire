import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AuthExpiredError } from '@lib/api'
import type {
  ApprovalChannelTarget,
  WorkflowApprovalMediumAccount,
} from '@/app/types/approvalChannels'
import { TelegramVerificationPanel } from '../../channels/TelegramVerificationPanel'
import { ToastProvider } from '../Toast'

const mocks = vi.hoisted(() => ({
  updateDisplayName: vi.fn(),
  createChallenge: vi.fn(),
  createLinkSession: vi.fn(),
}))

vi.mock('@lib/approvalChannels', async importOriginal => {
  const original = await importOriginal<typeof import('@lib/approvalChannels')>()
  return {
    ...original,
    updateWorkflowApprovalMediumDisplayName: mocks.updateDisplayName,
    createWorkflowApprovalMediumChallenge: mocks.createChallenge,
    createWorkflowApprovalMediumLinkSession: mocks.createLinkSession,
  }
})

const account: WorkflowApprovalMediumAccount = {
  id: 'account-1',
  userId: 'user-1',
  medium: 'slack',
  providerUserId: 'provider-user',
  providerWorkspaceId: 'workspace-1',
  providerChannelId: 'channel-1',
  displayName: 'Operations approvals',
  targets: [],
}

afterEach(cleanup)

describe('TelegramVerificationPanel display name editing', () => {
  const onAccountsRefresh = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    onAccountsRefresh.mockResolvedValue([account])
    mocks.updateDisplayName.mockResolvedValue(undefined)
  })

  function renderPanel() {
    return render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[account]}
          disabled={false}
          medium="slack"
          onAccountsRefresh={onAccountsRefresh}
          onRemoveAccount={() => undefined}
          targets={[]}
        />
      </ToastProvider>
    )
  }

  async function openEditor() {
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Operations approvals' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit display name' }))
    return screen.findByRole('dialog', { name: 'Edit conversation name' })
  }

  it('saves a changed display name and refreshes authoritative account data', async () => {
    renderPanel()
    const dialog = await openEditor()
    const input = within(dialog).getByRole('textbox', { name: 'Display name' })
    expect(input).toHaveValue('Operations approvals')
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(input, { target: { value: 'Leadership approvals' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.updateDisplayName).toHaveBeenCalledWith('account-1', 'Leadership approvals')
    )
    expect(onAccountsRefresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('Conversation display name saved.')).toBeInTheDocument()
  })

  it('retains a failed draft and discards it on cancel', async () => {
    mocks.updateDisplayName.mockRejectedValue(new Error('Display name update failed'))
    renderPanel()
    const dialog = await openEditor()
    const input = within(dialog).getByRole('textbox', { name: 'Display name' })
    fireEvent.change(input, { target: { value: 'Retry approvals' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Display name update failed')
    expect(input).toHaveValue('Retry approvals')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    const reopened = await openEditor()
    expect(within(reopened).getByRole('textbox', { name: 'Display name' })).toHaveValue(
      'Operations approvals'
    )
  })
})

describe('TelegramVerificationPanel channel table', () => {
  const telegramTarget: ApprovalChannelTarget = {
    id: 'target-1',
    medium: 'telegram',
    agentName: 'Ops agent',
    channelName: 'Ops chat',
    channelNamespace: 'ops',
    botLabel: 'Ops bot',
    botUsername: 'ops_bot',
    botDeepLink: null,
    status: 'ready',
  }
  const telegramAccount: WorkflowApprovalMediumAccount = {
    id: 'account-2',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: 'provider-user',
    providerWorkspaceId: null,
    providerChannelId: 'chat-1',
    providerChannelType: 'supergroup',
    providerChannelTitle: 'Ops chat',
    targets: [telegramTarget],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createChallenge.mockResolvedValue({
      challengeId: 'challenge-1',
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      code: 'verify-code-1',
      delivery: { channel: 'telegram' },
    })
  })

  it('renders telegram connections with name, chat type, bot handle, and status columns', () => {
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget]}
        />
      </ToastProvider>
    )

    const table = screen.getByRole('table')
    expect(within(table).getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Chat type' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Bot handle' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Status' })).toBeInTheDocument()

    expect(within(table).getByRole('cell', { name: 'Ops chat' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: 'Supergroup' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: '@ops_bot' })).toBeInTheDocument()
    const verifiedTag = within(table).getByText('Verified')
    expect(verifiedTag).toHaveClass('cu-status-tag')
    expect(verifiedTag).toHaveClass('cu-status-tag--verified')
    expect(screen.getByRole('button', { name: 'Actions for Ops chat' })).toBeInTheDocument()
  })

  it('lists unverified targets as Not connected and connects a row straight to verification', async () => {
    const pendingTarget: ApprovalChannelTarget = {
      ...telegramTarget,
      id: 'target-2',
      channelName: 'Ops tasks',
      botUsername: 'ops_tasks_bot',
    }
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget, pendingTarget]}
        />
      </ToastProvider>
    )

    const table = screen.getByRole('table')
    expect(within(table).getByRole('cell', { name: 'Ops tasks' })).toBeInTheDocument()
    const notConnectedTags = within(table).getAllByText('Not connected')
    expect(notConnectedTags).toHaveLength(2)
    for (const tag of notConnectedTags) {
      expect(tag).toHaveClass('cu-status-tag--not-connected')
    }
    const pendingRow = within(table)
      .getByRole('cell', { name: 'Ops tasks' })
      .closest('tr') as HTMLTableRowElement
    const chatTypeCell = within(pendingRow).getAllByRole('cell', { name: 'Not connected' })[0]!
    expect(within(chatTypeCell).getByText('Not connected')).toHaveClass(
      'cu-status-tag--not-connected'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Ops tasks' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connect' }))

    const dialog = await screen.findByRole('dialog', { name: 'Verify your Telegram channel' })
    expect(mocks.createChallenge).toHaveBeenCalledWith({ medium: 'telegram', targetId: 'target-2' })
    expect(
      within(dialog).queryByRole('button', { name: /Communication channel/ })
    ).not.toBeInTheDocument()
    expect(within(dialog).getByTestId('telegram-bot-handle')).toHaveTextContent('@ops_tasks_bot')
    expect(within(dialog).getByTestId('telegram-verification-command')).toHaveTextContent(
      '/verify verify-code-1'
    )
    expect(within(dialog).getByRole('timer')).toHaveTextContent('Expires in')
    expect(within(dialog).getByText('Message the verification bot')).toBeInTheDocument()
    expect(within(dialog).queryByText('What happens next?')).not.toBeInTheDocument()

    // The verify summary fronts the agent with the robot badge.
    const agentItem = within(dialog).getByText('Agent').closest('.cu-connect-summary__item')
    expect(agentItem).not.toBeNull()
    expect(agentItem!.querySelector('.cu-agent-badge svg')).not.toBeNull()
    expect(within(agentItem as HTMLElement).getByText('Ops agent')).toBeInTheDocument()
  })

  it('shows an in-modal loading state while a row connect request starts', async () => {
    let resolveChallenge: (value: {
      challengeId: string
      expiresAt: string
      code?: string
      delivery: { channel: string }
    }) => void = () => undefined
    mocks.createChallenge.mockReturnValue(
      new Promise(resolve => {
        resolveChallenge = resolve
      })
    )
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget]}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Ops chat' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connect' }))

    const dialog = screen.getByRole('dialog', { name: 'Verify your Telegram channel' })
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'Starting Telegram verification...'
    )
    expect(within(dialog).queryByTestId('telegram-verification-command')).not.toBeInTheDocument()

    resolveChallenge({
      challengeId: 'challenge-1',
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      code: 'verify-code-1',
      delivery: { channel: 'telegram' },
    })
    await screen.findByRole('dialog', { name: 'Verify your Telegram channel' })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('keeps the channel selection step for connect requests that do not come from a row', () => {
    const { rerender } = render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget]}
        />
      </ToastProvider>
    )

    rerender(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget]}
          connectRequestCount={1}
        />
      </ToastProvider>
    )

    const dialog = screen.getByRole('dialog', { name: 'Verify your Telegram channel' })
    const dropdownTrigger = within(dialog).getByRole('button', { name: /Communication channel/ })
    expect(dropdownTrigger).toHaveTextContent('Ops chat')
    expect(mocks.createChallenge).not.toHaveBeenCalled()
  })

  it('drops the provider name from dropdown options and leads the handle with the telegram logo', () => {
    const { rerender } = render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget]}
        />
      </ToastProvider>
    )

    rerender(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget]}
          connectRequestCount={1}
        />
      </ToastProvider>
    )

    const dialog = screen.getByRole('dialog', { name: 'Verify your Telegram channel' })
    fireEvent.click(within(dialog).getByRole('button', { name: /Communication channel/ }))
    const search = within(dialog).getByPlaceholderText('Search communication channels...')

    const option = screen.getByRole('option', { name: 'Ops chat' })
    expect(within(option).queryByText(/Telegram/)).toBeNull()
    const agentBadge = option.querySelector('span.cu-agent-badge svg')
    expect(agentBadge).not.toBeNull()
    expect(within(option).getByText('Ops agent')).toBeInTheDocument()
    const logo = option.querySelector('svg.cu-selection-dropdown__option-icon')
    expect(logo).toHaveAttribute('viewBox', '0 0 512 512')
    expect(logo?.nextSibling).toHaveTextContent('@ops_bot')

    // The plain-text description keeps the handle searchable.
    fireEvent.change(search, { target: { value: 'ops_bot' } })
    expect(screen.getByRole('option', { name: 'Ops chat' })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'Telegram' } })
    expect(screen.queryByRole('option', { name: 'Ops chat' })).toBeNull()
  })

  it('renders slack dropdown options with the agent badge and slack logo before the app handle', () => {
    const slackTarget: ApprovalChannelTarget = {
      id: 'slack-target-1',
      medium: 'slack',
      agentName: 'Ops agent',
      channelName: 'Ops slack',
      channelNamespace: 'ops',
      botLabel: 'Ops App',
      botUsername: null,
      botDeepLink: null,
      status: 'ready',
    }
    const { rerender } = render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="slack"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[slackTarget]}
        />
      </ToastProvider>
    )

    rerender(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="slack"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[slackTarget]}
          connectRequestCount={1}
        />
      </ToastProvider>
    )

    const dialog = screen.getByRole('dialog', { name: 'Verify your Slack channel' })
    fireEvent.click(within(dialog).getByRole('button', { name: /Communication channel/ }))

    const option = screen.getByRole('option', { name: 'Ops slack' })
    expect(within(option).queryByText(/Slack/)).toBeNull()
    expect(option.querySelector('span.cu-agent-badge svg')).not.toBeNull()
    expect(within(option).getByText('Ops agent')).toBeInTheDocument()
    const slackLogo = option.querySelector('svg.cu-selection-dropdown__option-icon')
    expect(slackLogo).toHaveAttribute('viewBox', '0 0 512 512')
    expect(slackLogo?.nextSibling).toHaveTextContent('Ops App')
  })

  it('offers Connect for every unverified target while verified rows keep record actions', () => {
    const unverified: ApprovalChannelTarget = {
      ...telegramTarget,
      id: 'target-3',
      channelName: 'Ops alerts',
    }
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[telegramAccount]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[telegramTarget, unverified]}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Ops alerts' }))
    expect(screen.getByRole('menuitem', { name: 'Connect' })).toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Ops alerts' }), {
      key: 'Escape',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Ops chat' }))
    expect(screen.getByRole('menuitem', { name: 'Delete connection' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Connect' })).not.toBeInTheDocument()
  })

  it('renders slack connections with headers, naming the handle column App handle', () => {
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[account]}
          disabled={false}
          medium="slack"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[]}
        />
      </ToastProvider>
    )

    const table = screen.getByRole('table')
    expect(within(table).getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Chat type' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'App handle' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Status' })).toBeInTheDocument()
    expect(
      within(screen.getByRole('table')).getByRole('cell', { name: 'Operations approvals' })
    ).toBeInTheDocument()
  })
})

describe('TelegramVerificationPanel Teams link session', () => {
  const teamsTarget: ApprovalChannelTarget = {
    id: 'teams-target-1',
    medium: 'teams',
    agentName: 'Ops agent',
    channelName: 'Ops Teams',
    channelNamespace: 'ops',
    botLabel: 'Ops Teams bot',
    botUsername: null,
    botDeepLink: null,
    providerWorkspaceId: 'tenant-fixture-1',
    status: 'ready',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createLinkSession.mockResolvedValue({
      linkSessionId: 'link-session-1',
      nonce: 'nonce-fixture-1',
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      deepLinkUrl: null,
      target: teamsTarget,
    })
  })

  it('offers no reply-in-thread choice and sends the link session without that field', async () => {
    const panel = (connectRequestCount: number) => (
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="teams"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[teamsTarget]}
          connectRequestCount={connectRequestCount}
        />
      </ToastProvider>
    )
    const { rerender } = render(panel(0))
    rerender(panel(1))

    const dialog = screen.getByRole('dialog', { name: 'Verify your Microsoft Teams channel' })
    // Witness: the channel selection step, where the choice used to be, is rendered.
    expect(within(dialog).getByRole('button', { name: /Communication channel/ })).toHaveTextContent(
      'Ops Teams'
    )
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('Reply in thread')).not.toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(mocks.createLinkSession).toHaveBeenCalledTimes(1))
    expect(mocks.createLinkSession.mock.calls[0]).toStrictEqual([
      { medium: 'teams', targetId: 'teams-target-1' },
    ])
  })

  it('presents automatic recognition before the verification code fallback', async () => {
    const panel = (connectRequestCount: number) => (
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="teams"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[teamsTarget]}
          connectRequestCount={connectRequestCount}
        />
      </ToastProvider>
    )
    const { rerender } = render(panel(0))
    rerender(panel(1))

    const dialog = screen.getByRole('dialog', { name: 'Verify your Microsoft Teams channel' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(mocks.createLinkSession).toHaveBeenCalledTimes(1))

    expect(
      await within(dialog).findByText(
        'If your Teams account email matches your Profile email, the bot recognizes you automatically on your first message. Otherwise, post this verification code to link your account.'
      )
    ).toBeInTheDocument()
    expect(
      within(dialog).getByText(
        'If your Teams account was not recognized automatically, send this one-time code in any post in that Teams channel and mention the bot. You will not need to verify each post or thread.'
      )
    ).toBeInTheDocument()
  })
})

describe('TelegramVerificationPanel empty state', () => {
  it('shows the empty state only when no targets and no accounts exist', () => {
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="slack"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[]}
        />
      </ToastProvider>
    )

    expect(screen.getByText('No Slack channels are assigned to you.')).toBeInTheDocument()
    expect(screen.getByRole('table')).toBeInTheDocument()
  })

  it('lists connectable targets as Not connected rows instead of an empty state', () => {
    render(
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={vi.fn()}
          onRemoveAccount={() => undefined}
          targets={[
            {
              id: 'target-1',
              medium: 'telegram',
              agentName: 'Ops agent',
              channelName: 'Ops chat',
              channelNamespace: 'ops',
              botLabel: 'Ops bot',
              botUsername: 'ops_bot',
              botDeepLink: null,
              status: 'ready',
            },
          ]}
        />
      </ToastProvider>
    )

    const table = screen.getByRole('table')
    expect(within(table).getByRole('cell', { name: 'Ops chat' })).toBeInTheDocument()
    const notConnectedCells = within(table).getAllByRole('cell', { name: 'Not connected' })
    expect(notConnectedCells).toHaveLength(2)
    for (const cell of notConnectedCells) {
      expect(within(cell).getByText('Not connected')).toHaveClass('cu-status-tag--not-connected')
    }
    expect(screen.queryByText('No Telegram channels are assigned to you.')).not.toBeInTheDocument()
  })
})

describe('TelegramVerificationPanel accounts refresh after the connection dialog closes', () => {
  const target: ApprovalChannelTarget = {
    id: 'target-1',
    medium: 'telegram',
    agentName: 'Ops agent',
    channelName: 'Ops chat',
    channelNamespace: 'ops',
    botLabel: 'Ops bot',
    botUsername: 'ops_bot',
    botDeepLink: null,
    status: 'ready',
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const refreshAccount: WorkflowApprovalMediumAccount = {
    id: 'account-refresh-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: 'provider-user',
    providerWorkspaceId: null,
    providerChannelId: 'chat-1',
    providerChannelType: 'supergroup',
    providerChannelTitle: 'Ops chat',
    displayName: 'Operations approvals',
    targets: [target],
  }

  function panelWithAccounts(
    accountsForPanel: WorkflowApprovalMediumAccount[],
    onAccountsRefresh: () => Promise<WorkflowApprovalMediumAccount[]>,
    count: number
  ) {
    return (
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={accountsForPanel}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={onAccountsRefresh}
          onRemoveAccount={() => undefined}
          targets={[target]}
          connectRequestCount={count}
        />
      </ToastProvider>
    )
  }

  function panel(onAccountsRefresh: () => Promise<WorkflowApprovalMediumAccount[]>, count: number) {
    return (
      <ToastProvider>
        <TelegramVerificationPanel
          accounts={[]}
          disabled={false}
          medium="telegram"
          onAccountsRefresh={onAccountsRefresh}
          onRemoveAccount={() => undefined}
          targets={[target]}
          connectRequestCount={count}
        />
      </ToastProvider>
    )
  }

  async function openAndCloseDialog(
    onAccountsRefresh: () => Promise<WorkflowApprovalMediumAccount[]>
  ) {
    const view = render(panel(onAccountsRefresh, 0))
    view.rerender(panel(onAccountsRefresh, 1))
    const dialog = screen.getByRole('dialog', { name: 'Verify your Telegram channel' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // Let the rejected refresh settle before reading the page.
    await act(async () => {})
    return view
  }

  it('shows the refresh error after the connection dialog closes', async () => {
    const onAccountsRefresh = vi.fn().mockRejectedValue(new Error('accounts refresh failed'))

    const { container } = await openAndCloseDialog(onAccountsRefresh)

    expect(onAccountsRefresh).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(container.querySelector('.message--error')).toHaveTextContent(
        'accounts refresh failed'
      )
    )
  })

  it('shows no banner for a session-expiry refresh error after the dialog closes', async () => {
    const onAccountsRefresh = vi.fn().mockRejectedValue(new AuthExpiredError())

    const { container } = await openAndCloseDialog(onAccountsRefresh)

    expect(onAccountsRefresh).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.message--error')).toBeNull()
  })

  it('clears the close-time refresh error when a new accounts array arrives', async () => {
    const onAccountsRefresh = vi.fn().mockRejectedValue(new Error('accounts refresh failed'))
    const updatedAccount = { ...refreshAccount, displayName: 'Updated operations approvals' }
    const { container, rerender } = render(
      panelWithAccounts([refreshAccount], onAccountsRefresh, 0)
    )

    rerender(panelWithAccounts([refreshAccount], onAccountsRefresh, 1))
    const dialog = screen.getByRole('dialog', { name: 'Verify your Telegram channel' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await waitFor(() =>
      expect(container.querySelector('.message--error')).toHaveTextContent(
        'accounts refresh failed'
      )
    )
    expect(onAccountsRefresh).toHaveBeenCalledTimes(1)

    rerender(panelWithAccounts([updatedAccount], onAccountsRefresh, 1))

    expect(screen.getByRole('cell', { name: 'Updated operations approvals' })).toBeInTheDocument()
    await waitFor(() => expect(container.querySelector('.message--error')).toBeNull())
  })

  it('keeps a start-connection error after a new accounts array arrives', async () => {
    mocks.createChallenge.mockRejectedValue(new Error('verification start failed'))
    const onAccountsRefresh = vi.fn().mockResolvedValue([])
    const updatedAccount = { ...refreshAccount, displayName: 'Updated operations approvals' }
    const { container, rerender } = render(panelWithAccounts([], onAccountsRefresh, 0))

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Ops chat' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Connect' }))
    const dialog = screen.getByRole('dialog', { name: 'Verify your Telegram channel' })
    await waitFor(() =>
      expect(within(dialog).getByText('verification start failed')).toBeInTheDocument()
    )

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(onAccountsRefresh).toHaveBeenCalledTimes(1))
    expect(container.querySelector('.message--error')).toHaveTextContent(
      'verification start failed'
    )

    rerender(panelWithAccounts([updatedAccount], onAccountsRefresh, 0))

    expect(screen.getByRole('cell', { name: 'Updated operations approvals' })).toBeInTheDocument()
    expect(container.querySelector('.message--error')).toHaveTextContent(
      'verification start failed'
    )
  })
})

/**
 * S17 (X22): the Slack and Teams readers decide from the mentions and the
 * thread, not from the stored reply option, so their mention hint is shown
 * whatever the option. The Telegram hint still follows it.
 */
describe('TelegramVerificationPanel mention hint', () => {
  /** Written out, not imported: the copy is what the user reads. */
  const HINTS = {
    slack:
      'When using a channel, mention the Slack App so it responds. In a thread where it was mentioned, or that started under one of its messages, it also answers replies without a mention until another app or bot is mentioned there after that, or one reply mentions more than 50 other users or bots.',
    teams:
      'In a channel or a group chat, mention the Microsoft Teams bot so it responds. If the app is allowed to receive all channel messages, it also answers replies without a mention in a thread where someone with access to it mentioned it, or that started under one of its posts, until another bot is mentioned there after that.',
    telegram: 'When adding the bot to a group, mention it in each message so it responds.',
  } as const
  const BOT_HANDLES = {
    slack: 'Fixture App',
    teams: 'Fixture Teams Bot',
    telegram: '@fixture_bot',
  } as const

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const cases = (['slack', 'teams', 'telegram'] as const).flatMap(medium =>
    ([true, false, undefined] as const).map(stored => ({
      medium,
      stored,
      hinted: medium !== 'telegram' || stored === true,
    }))
  )

  it.each(cases)(
    '$medium target with a stored option of $stored: hint shown = $hinted',
    async ({ medium, stored, hinted }) => {
      const target: ApprovalChannelTarget = {
        id: `fixture-${medium}-target`,
        medium,
        agentName: 'Fixture agent',
        channelName: 'Fixture channel',
        channelNamespace: 'fixture',
        botLabel: medium === 'telegram' ? 'Fixture bot' : BOT_HANDLES[medium],
        botUsername: medium === 'telegram' ? 'fixture_bot' : null,
        botDeepLink: null,
        ...(stored === undefined ? {} : { replyOnlyWhenMentioned: stored }),
        status: 'ready',
      }
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString()
      // Slack and Teams start a link session; Telegram starts a challenge.
      mocks.createLinkSession.mockResolvedValue({
        linkSessionId: 'fixture-link-session',
        nonce: 'fixture-nonce',
        expiresAt,
        deepLinkUrl: null,
      })
      mocks.createChallenge.mockResolvedValue({
        challengeId: 'fixture-challenge',
        expiresAt,
        code: 'verify-code-1',
        delivery: { channel: 'telegram' },
      })
      render(
        <ToastProvider>
          <TelegramVerificationPanel
            accounts={[]}
            disabled={false}
            medium={medium}
            onAccountsRefresh={vi.fn()}
            onRemoveAccount={() => undefined}
            targets={[target]}
          />
        </ToastProvider>
      )

      fireEvent.click(screen.getByRole('button', { name: 'Actions for Fixture channel' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Connect' }))
      const dialog = await screen.findByRole('dialog')

      // Witness: the verification step that holds the hint is rendered.
      expect(await within(dialog).findByTestId(`${medium}-bot-handle`)).toHaveTextContent(
        BOT_HANDLES[medium]
      )
      expect(
        medium === 'telegram' ? mocks.createChallenge : mocks.createLinkSession
      ).toHaveBeenCalledTimes(1)
      if (hinted) {
        expect(within(dialog).getByText(HINTS[medium])).toBeInTheDocument()
      } else {
        expect(within(dialog).queryByText(HINTS[medium])).not.toBeInTheDocument()
      }
    }
  )
})
