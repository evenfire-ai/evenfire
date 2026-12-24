import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as api from '@lib/api'
import { HostAccessTab } from '../HostAccessTab'
import { ToastProvider } from '../Toast'

const replaceMock = vi.fn()
const pushMock = vi.fn()
let mockParams: { name: string } = { name: 'foo' }

vi.mock('next/navigation', () => ({
  useParams: () => mockParams,
  usePathname: () => '/agents/foo/access',
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('../AuthContext', () => ({
  useAuth: () => ({ logout: vi.fn() }),
}))

vi.mock('../Sidebar', () => ({
  Sidebar: () => <aside data-testid="sidebar" />,
}))

vi.mock('@lib/api', async () => ({
  formatApiError: (await vi.importActual<typeof import('@lib/api')>('@lib/api')).formatApiError,
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  getAdminTeamContexts: vi.fn(),
  getAdminTeamAgents: vi.fn(),
  getAdminTeams: vi.fn(),
  getAdminUserContexts: vi.fn(),
  getAdminUserAgents: vi.fn(),
  getAdminUserTeams: vi.fn(),
  getAdminUsers: vi.fn(),
  getAgentTeams: vi.fn(),
  getAgentUsers: vi.fn(),
  getHost: vi.fn(),
  getHostDetailBundle: vi.fn(),
  getHosts: vi.fn(),
  grantAgentAccess: vi.fn(),
  getLlmModels: vi.fn().mockResolvedValue({ rows: [] }),
  isSilentApiError: vi.fn().mockReturnValue(false),
  updateAdminTeamContexts: vi.fn(),
  updateAdminTeamAgents: vi.fn(),
  updateAdminUserContexts: vi.fn(),
  updateAdminUserAgents: vi.fn(),
}))

function render(children: React.ReactNode) {
  return rtlRender(<ToastProvider>{children}</ToastProvider>)
}

function HeaderModeAccessTab() {
  const [actions, setActions] = React.useState<React.ReactNode>(null)
  return (
    <ToastProvider>
      <div aria-label="Header actions">{actions}</div>
      <HostAccessTab hostName="foo" onActionsChange={setActions} />
    </ToastProvider>
  )
}

const CHANNELS_NOTE =
  "Giving access to an agent also adds the person or team to the agent's channels that use a member list. Channels open to everyone need no list."

const twoAgents = {
  items: [
    { metadata: { name: 'foo' }, spec: { contextRef: 'foo-context' } },
    { metadata: { name: 'bar' }, spec: { contextRef: 'bar-context' } },
  ],
}

function channel(name: string, hostRef: string, mode?: 'workspace' | 'members') {
  return { metadata: { name }, spec: { hostRef, access: { ...(mode ? { mode } : {}) } } }
}

function apiError(status: number, body: Record<string, unknown>) {
  const text = JSON.stringify(body)
  return api.formatApiError(new Response(text, { status, statusText: 'Refused' }), text)
}

async function openMembersDialog() {
  await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: /Add member/i }))
  return screen.findByRole('dialog', { name: 'Add members' })
}

afterEach(() => {
  cleanup()
})

describe('HostAccessTab — extracted access behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockParams = { name: 'foo' }
    ;(api.getAdminUsers as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [
        { id: 'u1', email: 'alice@example.com', name: null, displayName: 'Alice' },
        { id: 'u2', email: 'bob@example.com', name: null, displayName: 'Bob' },
        { id: 'u3', email: 'carol@example.com', name: null, displayName: 'Carol' },
      ],
    })
    ;(api.getAdminTeams as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [
        { id: 't1', name: 'Platform', memberCount: 3 },
        { id: 't2', name: 'Support', memberCount: 1 },
      ],
    })
    vi.mocked(api.apiGet).mockResolvedValue({ items: [] })
    vi.mocked(api.getAdminUserTeams).mockResolvedValue({ items: [] })
    vi.mocked(api.grantAgentAccess).mockResolvedValue({
      agentName: 'foo',
      userIds: [],
      teamIds: [],
    })
    ;(api.getAgentUsers as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [{ id: 'u1', email: 'alice@example.com', name: null, displayName: 'Alice' }],
    })
    ;(api.getAgentTeams as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [],
    })
    ;(api.getHosts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [{ metadata: { name: 'foo' }, spec: { contextRef: 'foo-context' } }],
    })
    ;(api.getAdminUserContexts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      contextIds: ['unowned-context'],
    })
    ;(api.getAdminTeamContexts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      contextIds: ['unowned-context'],
    })
    ;(api.updateAdminUserContexts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({})
    ;(api.updateAdminTeamContexts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({})
  })

  it('renders Members by default and lists existing members', async () => {
    render(<HostAccessTab hostName="foo" />)

    await waitFor(() => {
      expect(screen.getByText('Alice')).toBeInTheDocument()
    })
    expect(
      screen.getByText('Grant or revoke which members can use this agent.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Add member/i })).toBeEnabled()
  })

  it('switches to Teams sub-tab and shows the team description', async () => {
    render(<HostAccessTab hostName="foo" />)

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))

    await waitFor(() => {
      expect(
        screen.getByText('Grant or revoke team-level access to this agent.')
      ).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Add team/i })).toBeEnabled()
    expect(screen.getByText('No teams have access yet.')).toBeInTheDocument()
  })

  it('registers the active access action in header mode without an inline duplicate', async () => {
    render(<HeaderModeAccessTab />)

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
    const headerActions = screen.getByLabelText('Header actions')
    expect(headerActions).toHaveTextContent('Add member')
    expect(screen.getAllByRole('button', { name: 'Add member' })).toHaveLength(1)
    // Usable as soon as the access is loaded, without a visit to the other tab.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add member' })).toBeEnabled())

    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))

    await waitFor(() => expect(headerActions).toHaveTextContent('Add team'))
    expect(screen.getAllByRole('button', { name: 'Add team' })).toHaveLength(1)
  })

  it('gives every selected member access with one request and no Context write', async () => {
    render(<HostAccessTab hostName="foo" />)
    const dialog = await openMembersDialog()
    expect(api.getAdminUsers).toHaveBeenCalledWith('', { active: true })

    const search = within(dialog).getByRole('textbox', { name: 'Search members...' })
    fireEvent.change(search, { target: { value: 'bob@example.com' } })
    const bobOption = within(dialog).getByRole('option', { name: 'Bob, bob@example.com' })
    expect(bobOption.querySelector('.cu-selection-dropdown__option-description')).toBeNull()
    fireEvent.click(bobOption)
    expect(within(dialog).getByRole('button', { name: 'Remove Bob' })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: '' } })
    expect(within(dialog).queryByRole('option', { name: 'Alice, alice@example.com' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('option', { name: 'Carol, carol@example.com' }))

    vi.mocked(api.getAgentUsers).mockResolvedValue({
      items: [
        { id: 'u2', email: 'bob@example.com', name: null, displayName: 'Bob' },
        { id: 'u3', email: 'carol@example.com', name: null, displayName: 'Carol' },
      ] as never,
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add members' }))

    expect(await screen.findByText('2 members can now use this agent.')).toBeInTheDocument()
    expect(api.grantAgentAccess).toHaveBeenCalledTimes(1)
    expect(api.grantAgentAccess).toHaveBeenCalledWith('foo', { userIds: ['u2', 'u3'], teamIds: [] })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Actions for member Carol' })).toBeInTheDocument()
    expect(api.updateAdminUserAgents).not.toHaveBeenCalled()
    expect(api.updateAdminUserContexts).not.toHaveBeenCalled()
  })

  const COMPLETION_UNKNOWN =
    'Giving access may not have completed. The list shows who has the agent now. Try again for anyone missing.'

  it.each([
    [
      'the channel that could not be updated',
      () => apiError(503, { error: 'channel_access_propagation_failed', channel: 'support-chat' }),
      'Nobody was given access: the channel support-chat could not be updated. Try again.',
    ],
    [
      'the channels that could not be read',
      () => apiError(503, { error: 'channel_access_propagation_failed', channel: null }),
      "Nobody was given access: the agent's channels could not be read. Try again.",
    ],
    [
      'the people who are gone',
      () => apiError(422, { error: 'access_subject_not_found', userIds: ['u3'], teamIds: [] }),
      'Nobody was given access: Carol is no longer active or was deleted. Remove them from the selection and try again.',
    ],
    [
      'every person who is gone',
      () =>
        apiError(422, { error: 'access_subject_not_found', userIds: ['u2', 'u3'], teamIds: [] }),
      'Nobody was given access: Bob, Carol are no longer active or were deleted. Remove them from the selection and try again.',
    ],
    ['that it may have completed after another 5xx', () => apiError(502, {}), COMPLETION_UNKNOWN],
    [
      'that it may have completed when there was no answer',
      () => new TypeError('Failed to fetch'),
      COMPLETION_UNKNOWN,
    ],
    [
      'the refusal of a server without the route',
      () => apiError(404, { error: 'Not found' }),
      '404 Refused - Not found',
    ],
  ])(
    'names %s, reloads the holders and keeps the selected members',
    async (_name, error, expected) => {
      vi.mocked(api.grantAgentAccess).mockRejectedValue(error())
      render(<HostAccessTab hostName="foo" />)
      const dialog = await openMembersDialog()
      fireEvent.click(within(dialog).getByRole('option', { name: 'Bob, bob@example.com' }))
      fireEvent.click(within(dialog).getByRole('option', { name: 'Carol, carol@example.com' }))
      // The request may have been written: the holders now include Bob.
      vi.mocked(api.getAgentUsers).mockResolvedValue({
        items: [{ id: 'u2', email: 'bob@example.com', name: null, displayName: 'Bob' }] as never,
      })
      expect(api.getAgentUsers).toHaveBeenCalledTimes(1)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add members' }))

      expect(await within(dialog).findByText(expected)).toBeInTheDocument()
      expect(api.grantAgentAccess).toHaveBeenCalledTimes(1)
      expect(api.getAgentUsers).toHaveBeenCalledTimes(2)
      expect(screen.getByText('Bob', { selector: 'button.cu-link' })).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Remove Bob' })).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Remove Carol' })).toBeInTheDocument()

      vi.mocked(api.grantAgentAccess).mockResolvedValue({
        agentName: 'foo',
        userIds: ['u2', 'u3'],
        teamIds: [],
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add members' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.grantAgentAccess).toHaveBeenLastCalledWith('foo', {
        userIds: ['u2', 'u3'],
        teamIds: [],
      })
    }
  )

  it('keeps the focus in the dialog while a grant runs and after it fails', async () => {
    const user = userEvent.setup()
    let refuse: (error: Error) => void = () => {}
    vi.mocked(api.grantAgentAccess).mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject
      })
    )
    render(<HostAccessTab hostName="foo" />)
    const dialog = await openMembersDialog()
    await user.click(within(dialog).getByRole('option', { name: 'Bob, bob@example.com' }))
    await user.click(within(dialog).getByRole('button', { name: 'Add member' }))
    expect(within(dialog).getByRole('button', { name: 'Adding…' })).toBeDisabled()
    expect(dialog).toHaveFocus()

    refuse(new TypeError('Failed to fetch'))
    expect(await within(dialog).findByText(COMPLETION_UNKNOWN)).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Add member' })).toHaveFocus()
    )
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  const OUT_OF_DATE =
    'The list on this page may be out of date. Reload it to see who has the agent now.'
  const BOB = { id: 'u2', email: 'bob@example.com', name: null, displayName: 'Bob' }
  const bobInTheList = () => screen.queryByText('Bob', { selector: 'button.cu-link' })

  it.each([
    [
      'without an answer',
      () => new TypeError('Failed to fetch'),
      'Giving access may not have completed',
      COMPLETION_UNKNOWN,
    ],
    [
      'that was refused',
      () => apiError(503, { error: 'channel_access_propagation_failed', channel: 'support-chat' }),
      'Nobody was given access: the channel support-chat could not be updated. Try again.',
      'Nobody was given access: the channel support-chat could not be updated. Try again.',
    ],
  ])(
    'reloads only the list from the dialog after a grant %s',
    async (_name, error, result, afterReload) => {
      vi.mocked(api.grantAgentAccess).mockRejectedValue(error())
      render(<HostAccessTab hostName="foo" />)
      const dialog = await openMembersDialog()
      fireEvent.click(within(dialog).getByRole('option', { name: 'Bob, bob@example.com' }))
      vi.mocked(api.getAgentUsers).mockRejectedValue(new Error('Holders unavailable'))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' }))

      const notice = await within(dialog).findByRole('alert')
      expect(within(notice).getByText(result)).toBeVisible()
      expect(within(notice).getByText(OUT_OF_DATE)).toBeVisible()
      expect(api.getAgentUsers).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('Holders unavailable')).not.toBeInTheDocument()

      // The read fails again: the notice and its button stay, with the focus.
      const reload = screen.getByRole('button', { name: 'Reload list' })
      fireEvent.click(reload)
      expect(reload).toBeDisabled()
      expect(reload).toHaveTextContent('Reloading...')
      expect(within(dialog).getByRole('button', { name: 'Add member' })).toBeDisabled()
      expect(dialog).toHaveFocus()
      await waitFor(() => expect(reload).toHaveFocus())
      expect(api.getAgentUsers).toHaveBeenCalledTimes(3)
      expect(within(notice).getByText(result)).toBeVisible()
      expect(within(notice).getByText(OUT_OF_DATE)).toBeVisible()

      vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [BOB] as never })
      fireEvent.click(reload)
      await waitFor(() => expect(bobInTheList()).toBeInTheDocument())
      expect(screen.queryByText(OUT_OF_DATE)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reload list' })).not.toBeInTheDocument()
      // The error of the grant, the dialog and who was selected stay.
      expect(within(dialog).getByRole('alert')).toHaveTextContent(afterReload)
      expect(within(dialog).getByRole('button', { name: 'Remove Bob' })).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Add member' })).toBeEnabled()
      expect(dialog).toHaveFocus()
      expect(api.getAdminUsers).toHaveBeenCalledTimes(1)
      expect(api.grantAgentAccess).toHaveBeenCalledTimes(1)
    }
  )

  it('reloads the list from the page after access was given', async () => {
    render(<HostAccessTab hostName="foo" />)
    const dialog = await openMembersDialog()
    fireEvent.click(within(dialog).getByRole('option', { name: 'Bob, bob@example.com' }))
    vi.mocked(api.getAgentUsers).mockRejectedValue(new Error('Holders unavailable'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' }))

    const notice = await screen.findByRole('alert')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(notice).getByText('Bob can now use this agent.')).toBeVisible()
    expect(within(notice).getByText(OUT_OF_DATE)).toBeVisible()
    expect(screen.queryByText('Holders unavailable')).not.toBeInTheDocument()
    expect(bobInTheList()).not.toBeInTheDocument()

    vi.mocked(api.getAgentUsers).mockResolvedValue({ items: [BOB] as never })
    fireEvent.click(within(notice).getByRole('button', { name: 'Reload list' }))
    await waitFor(() => expect(bobInTheList()).toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Bob can now use this agent.')).not.toBeInTheDocument()
    expect(api.getAdminUsers).toHaveBeenCalledTimes(1)
    expect(api.grantAgentAccess).toHaveBeenCalledTimes(1)
  })

  it('keeps the notice on the page when the dialog is cancelled', async () => {
    vi.mocked(api.grantAgentAccess).mockRejectedValue(new TypeError('Failed to fetch'))
    render(<HostAccessTab hostName="foo" />)
    const dialog = await openMembersDialog()
    fireEvent.click(within(dialog).getByRole('option', { name: 'Bob, bob@example.com' }))
    vi.mocked(api.getAgentUsers).mockRejectedValue(new Error('Holders unavailable'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' }))
    await within(dialog).findByRole('button', { name: 'Reload list' })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('Giving access may not have completed')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Reload list' })).toBeEnabled()
  })

  it('says what giving access does to channels and names the channels open to everyone', async () => {
    vi.mocked(api.apiGet).mockResolvedValue({
      items: [
        channel('open-chat', 'foo', 'workspace'),
        channel('second-open', 'foo', 'workspace'),
        channel('list-chat', 'foo', 'members'),
        channel('old-chat', 'foo'),
        channel('other-agent-chat', 'bar', 'workspace'),
      ],
    })
    render(<HostAccessTab hostName="foo" />)

    expect(
      await screen.findByText(
        'foo has channels open to everyone: open-chat, second-open. Removing a person here also stops them from talking to the agent in those channels, unless they also have it through a team; nothing gives it back unless a channel is opened to everyone again.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText(CHANNELS_NOTE)).toBeInTheDocument()
  })

  it('leaves out the open-channel note when no channel of the agent is open', async () => {
    vi.mocked(api.apiGet).mockResolvedValue({ items: [channel('list-chat', 'foo', 'members')] })
    render(<HostAccessTab hostName="foo" />)

    expect(await screen.findByText('Alice')).toBeInTheDocument()
    expect(screen.getByText(CHANNELS_NOTE)).toBeInTheDocument()
    expect(screen.queryByText(/has channels open to everyone/)).toBeNull()
  })

  const CHANNELS_UNREAD =
    'This page cannot say whether foo has channels open to everyone. Reload the page to try again. Could not load the channels: Channels unavailable'

  async function revokeAlice() {
    vi.mocked(api.getAdminUserAgents).mockResolvedValue({
      agentNames: ['foo'],
      deletedAgentNames: [],
    } as never)
    vi.mocked(api.updateAdminUserAgents).mockResolvedValue({} as never)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for member Alice' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke access' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }))
    expect(await screen.findByText('Alice can no longer use this agent.')).toBeInTheDocument()
    expect(api.updateAdminUserAgents).toHaveBeenCalledWith('u1', [], ['foo'])
  }

  it('lists people and teams and still revokes when the channels cannot be read', async () => {
    vi.mocked(api.apiGet).mockRejectedValue(new Error('Channels unavailable'))
    vi.mocked(api.getAgentTeams).mockResolvedValue({
      items: [{ id: 't1', name: 'Platform' }] as never,
    })
    render(<HostAccessTab hostName="foo" />)

    expect(await screen.findByText(CHANNELS_UNREAD)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Add member/i })).toBeEnabled()
    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))
    expect(screen.getByRole('button', { name: 'Platform' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Members' }))
    await revokeAlice()
  })

  it('says that the channels are unread instead of showing the open-channel note', async () => {
    vi.mocked(api.apiGet).mockRejectedValue(new Error('Channels unavailable'))
    render(<HostAccessTab hostName="foo" />)

    expect(await screen.findByText(CHANNELS_UNREAD)).toBeInTheDocument()
    expect(screen.queryByText(/^foo has channels open to everyone/)).toBeNull()
  })

  it('lists people and revokes while the channels are still being read', async () => {
    vi.mocked(api.apiGet).mockReturnValue(new Promise(() => {}))
    render(<HostAccessTab hostName="foo" />)

    await revokeAlice()
    expect(api.apiGet).toHaveBeenCalledWith('/api/v1/admin/communication-channels')
    expect(screen.queryByText(/channels open to everyone/)).toBeNull()
  })

  it('ignores a channel read of an agent that is no longer shown', async () => {
    let rejectFirst: (error: Error) => void = () => {}
    vi.mocked(api.apiGet)
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectFirst = reject
        })
      )
      .mockResolvedValueOnce({ items: [channel('bar-chat', 'bar', 'workspace')] })
    const { rerender } = render(<HostAccessTab hostName="foo" />)
    await screen.findByText('Alice')
    rerender(
      <ToastProvider>
        <HostAccessTab hostName="bar" />
      </ToastProvider>
    )
    expect(await screen.findByText(/^bar has channels open to everyone: bar-chat\./)).toBeVisible()

    await act(async () => rejectFirst(new Error('Channels unavailable')))

    expect(screen.getByText(/^bar has channels open to everyone: bar-chat\./)).toBeVisible()
    expect(screen.queryByText(/Channels unavailable/)).toBeNull()
  })

  it.each([
    ['the users', () => vi.mocked(api.getAdminUsers)],
    ['the teams', () => vi.mocked(api.getAdminTeams)],
    ['the people with access', () => vi.mocked(api.getAgentUsers)],
    ['the teams with access', () => vi.mocked(api.getAgentTeams)],
  ])('says that access was not loaded when %s cannot be read', async (_read, accessRead) => {
    accessRead().mockRejectedValueOnce(new Error('Access unavailable'))
    render(<HostAccessTab hostName="foo" />)

    const table = screen.getByRole('table')
    expect(await within(table).findByRole('alert')).toHaveTextContent(
      'Who has access could not be loaded: Access unavailable'
    )
    expect(screen.queryByText('No members have access yet.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add member' })).toBeDisabled()
    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))
    expect(within(table).getByRole('alert')).toHaveTextContent('Access unavailable')
    expect(screen.queryByText('No teams have access yet.')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Members' }))

    // Retry keeps the focus while it reads, reads once, and shows the list.
    const reads = vi.mocked(api.getAgentUsers).mock.calls.length
    const retry = within(table).getByRole('button', { name: 'Retry' })
    retry.focus()
    fireEvent.click(retry)
    expect(retry).toHaveFocus()
    expect(retry).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(retry)
    expect(await screen.findByText('Alice')).toBeVisible()
    expect(within(table).queryByRole('alert')).toBeNull()
    expect(api.getAgentUsers).toHaveBeenCalledTimes(reads + 1)
    expect(screen.getByRole('button', { name: 'Add member' })).toBeEnabled()
  })

  it('does not show the load error of an agent that is no longer shown', async () => {
    vi.mocked(api.getAgentUsers).mockRejectedValueOnce(new Error('Access unavailable'))
    const { rerender } = render(<HostAccessTab hostName="foo" />)
    const table = screen.getByRole('table')
    expect(await within(table).findByRole('alert')).toBeVisible()
    let answer: (value: { items: [] }) => void = () => {}
    vi.mocked(api.getAgentUsers).mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve
      })
    )

    rerender(
      <ToastProvider>
        <HostAccessTab hostName="bar" />
      </ToastProvider>
    )

    expect(within(table).queryByRole('alert')).toBeNull()
    await act(async () => answer({ items: [] }))
    expect(screen.getByText('No members have access yet.')).toBeVisible()
  })

  it.each([
    [
      [{ id: 't1', name: 'Platform' }],
      'Alice also has this agent through the team Platform. Revoking here does not remove that access.',
      'Alice no longer has this agent personally, but still has it through the team Platform.',
    ],
    [
      [
        { id: 't1', name: 'Platform' },
        { id: 't2', name: 'Support' },
      ],
      'Alice also has this agent through the teams Platform, Support. Revoking here does not remove that access.',
      'Alice no longer has this agent personally, but still has it through the teams Platform, Support.',
    ],
  ])('names the teams that keep the agent for a revoked member', async (agentTeams, note, done) => {
    vi.mocked(api.getAdminUserAgents).mockResolvedValue({
      agentNames: ['foo'],
      deletedAgentNames: [],
    } as never)
    vi.mocked(api.getAgentTeams).mockResolvedValue({ items: agentTeams as never })
    vi.mocked(api.getAdminUserTeams).mockResolvedValue({
      items: [
        { id: 't1', name: 'Platform', role: 'member' },
        { id: 't2', name: 'Support', role: 'member' },
        { id: 't9', name: 'Unrelated', role: 'member' },
      ] as never,
    })
    render(<HostAccessTab hostName="foo" />)
    await screen.findByText('Alice')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Alice' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke access' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(note)).toBeInTheDocument()
    expect(api.getAdminUserTeams).toHaveBeenCalledWith('u1')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }))
    expect(await screen.findByText(done)).toBeInTheDocument()
    expect(screen.queryByText(/can no longer use this agent/)).toBeNull()
  })

  it('does not ask to revoke when the teams of the member cannot be read', async () => {
    vi.mocked(api.getAdminUserTeams).mockRejectedValue(new Error('Teams unavailable'))
    render(<HostAccessTab hostName="foo" />)
    await screen.findByText('Alice')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Alice' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke access' }))

    expect(await screen.findByText('Teams unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('revokes member access and drops only the Context of this agent', async () => {
    ;(api.getHosts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(twoAgents)
    ;(api.getAdminUserContexts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      contextIds: ['bar-context', 'foo-context', 'unowned-context'],
    })
    ;(api.getAdminUserAgents as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      agentNames: ['foo'],
      deletedAgentNames: [],
    })
    ;(api.updateAdminUserAgents as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({})

    render(<HostAccessTab hostName="foo" />)

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Actions for member Alice' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke access' }))

    // ConfirmDialog opens; click the danger "Revoke" button.
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(confirmDialog.querySelector('button.cu-btn--danger') as HTMLButtonElement)

    await waitFor(() => {
      expect(api.updateAdminUserAgents).toHaveBeenCalledWith('u1', [], expect.any(Array))
    })
    expect(api.updateAdminUserContexts).toHaveBeenCalledWith('u1', [
      'bar-context',
      'unowned-context',
    ])
    expect(await screen.findByText('Alice can no longer use this agent.')).toBeInTheDocument()
  })

  it('gives every selected team access with one request and no Context write', async () => {
    render(<HostAccessTab hostName="foo" />)

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))
    fireEvent.click(screen.getByRole('button', { name: /Add team/i }))

    const dialog = await waitFor(() => screen.getByRole('dialog', { name: 'Add teams' }))
    const platformOption = within(dialog).getByRole('option', { name: 'Platform, 3 members' })
    expect(platformOption.querySelector('.cu-selection-dropdown__option-description')).toBeNull()
    expect(within(platformOption).getByText('3 members')).toBeInTheDocument()
    fireEvent.click(platformOption)
    expect(within(dialog).getByRole('button', { name: 'Remove Platform' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('option', { name: 'Support, 1 member' }))
    vi.mocked(api.getAgentTeams).mockResolvedValue({
      items: [
        { id: 't1', name: 'Platform' },
        { id: 't2', name: 'Support' },
      ] as never,
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add teams' }))

    expect(await screen.findByText('2 teams can now use this agent.')).toBeInTheDocument()
    expect(api.grantAgentAccess).toHaveBeenCalledTimes(1)
    expect(api.grantAgentAccess).toHaveBeenCalledWith('foo', { userIds: [], teamIds: ['t1', 't2'] })
    expect(screen.getByRole('button', { name: 'Actions for team Support' })).toBeInTheDocument()
    expect(api.updateAdminTeamAgents).not.toHaveBeenCalled()
    expect(api.updateAdminTeamContexts).not.toHaveBeenCalled()
  })

  it('names a team that is gone, reloads the holders and keeps the selected teams', async () => {
    vi.mocked(api.grantAgentAccess).mockRejectedValue(
      apiError(422, { error: 'access_subject_not_found', userIds: [], teamIds: ['t2'] })
    )
    render(<HostAccessTab hostName="foo" />)
    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))
    fireEvent.click(screen.getByRole('button', { name: /Add team/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Add teams' })
    fireEvent.click(within(dialog).getByRole('option', { name: 'Platform, 3 members' }))
    fireEvent.click(within(dialog).getByRole('option', { name: 'Support, 1 member' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add teams' }))

    expect(
      await within(dialog).findByText(
        'Nobody was given access: Support is no longer active or was deleted. Remove them from the selection and try again.'
      )
    ).toBeInTheDocument()
    expect(api.getAgentTeams).toHaveBeenCalledTimes(2)
    expect(within(dialog).getByRole('button', { name: 'Remove Platform' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Remove Support' })).toBeInTheDocument()
  })

  it('revokes team access and drops only the Context of this agent', async () => {
    ;(api.getAgentTeams as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [{ id: 't1', name: 'Platform', memberCount: 3 }],
    })
    ;(api.getHosts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(twoAgents)
    ;(api.getAdminTeamContexts as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      contextIds: ['bar-context', 'foo-context', 'unowned-context'],
    })
    ;(api.getAdminTeamAgents as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      agentNames: ['foo'],
      deletedAgentNames: [],
    })
    ;(api.updateAdminTeamAgents as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({})

    render(<HostAccessTab hostName="foo" />)

    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: 'Teams' }))
    await waitFor(() => expect(screen.getByText('Platform')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Actions for team Platform' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Revoke access' }))

    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(confirmDialog.querySelector('button.cu-btn--danger') as HTMLButtonElement)

    await waitFor(() => {
      expect(api.updateAdminTeamAgents).toHaveBeenCalledWith('t1', [], expect.any(Array))
    })
    expect(api.updateAdminTeamContexts).toHaveBeenCalledWith('t1', [
      'bar-context',
      'unowned-context',
    ])
  })
})
