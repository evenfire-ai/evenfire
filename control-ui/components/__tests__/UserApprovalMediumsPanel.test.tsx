import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { UserApprovalMediumsPanel } from '../UserApprovalMediumsPanel'

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  confirm: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock('../../lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return { ...actual, apiGet: mocks.apiGet, apiSend: mocks.apiSend }
})

vi.mock('../ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, confirmDialog: null }),
}))

vi.mock('../Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}))

const USER_ID = 'user-fixture-1'
const LIST_PATH = `/api/v1/admin/users/${USER_ID}/workflow-approval-mediums`
const SECTION_TITLE = 'Identities without a conversation'

const slackIdentity = {
  id: '00000000-0000-4000-8000-000000000001',
  medium: 'slack' as const,
  providerWorkspaceId: 'TFIXTURE01',
  createdAt: '2026-01-02T10:00:00.000Z',
}
// The only identity writer inserts Slack identities with UUID ids; the second identity is a
// Slack identity of another workspace.
const otherWorkspaceIdentity = {
  id: '00000000-0000-4000-8000-000000000002',
  medium: 'slack' as const,
  providerWorkspaceId: 'TFIXTURE02',
  createdAt: '2026-02-03T10:00:00.000Z',
}

function renderPanel() {
  return render(
    <UserApprovalMediumsPanel userId={USER_ID} legacySlackHandles={[]} legacyTelegramIds={[]} />
  )
}

function rowOf(workspaceId: string): HTMLElement {
  const row = screen.getByText(workspaceId).closest('tr')
  if (!row) throw new Error(`no table row for workspace ${workspaceId}`)
  return row
}

function actionsLabel(identity: { medium: string; providerWorkspaceId: string }): string {
  return `Actions for ${identity.medium} identity in workspace ${identity.providerWorkspaceId}`
}

async function chooseRemove(identity: { medium: string; providerWorkspaceId: string }) {
  fireEvent.click(await screen.findByRole('button', { name: actionsLabel(identity) }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))
}

afterEach(cleanup)

describe('UserApprovalMediumsPanel identities without a conversation', () => {
  beforeEach(() => {
    // Reset, not clear: a queued mockResolvedValueOnce left by one test must not answer the next.
    vi.resetAllMocks()
  })

  it('lists each identity with its medium, workspace and creation date', async () => {
    mocks.apiGet.mockResolvedValue({
      items: [],
      identities: [slackIdentity, otherWorkspaceIdentity],
    })

    renderPanel()

    expect(await screen.findByText(SECTION_TITLE)).toBeInTheDocument()
    expect(mocks.apiGet).toHaveBeenCalledWith(LIST_PATH)
    for (const identity of [slackIdentity, otherWorkspaceIdentity]) {
      const row = within(rowOf(identity.providerWorkspaceId))
      expect(row.getByText(identity.medium)).toBeInTheDocument()
      expect(row.getByText(new Date(identity.createdAt).toLocaleDateString())).toBeInTheDocument()
      expect(row.getByRole('button', { name: actionsLabel(identity) })).toBeEnabled()
      expect(row.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
    }
  })

  it('removes an identity through the identity delete of the user in the path and reloads', async () => {
    mocks.apiGet
      .mockResolvedValueOnce({ items: [], identities: [slackIdentity, otherWorkspaceIdentity] })
      .mockResolvedValueOnce({ items: [], identities: [otherWorkspaceIdentity] })
    mocks.apiSend.mockResolvedValue(undefined)
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Remove Identity', confirmLabel: 'Remove', tone: 'danger' })
    )
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
    expect(mocks.apiSend).toHaveBeenCalledWith(
      'DELETE',
      `${LIST_PATH}/identities/${slackIdentity.id}`,
      {}
    )
    await waitFor(() =>
      expect(screen.queryByText(slackIdentity.providerWorkspaceId)).not.toBeInTheDocument()
    )
    expect(screen.getByText(otherWorkspaceIdentity.providerWorkspaceId)).toBeInTheDocument()
    expect(mocks.showToast).toHaveBeenCalledWith('Identity removed.', { tone: 'success' })
  })

  it('disables the identity actions while the delete is in flight', async () => {
    let finishDelete!: () => void
    mocks.apiGet
      .mockResolvedValueOnce({ items: [], identities: [slackIdentity, otherWorkspaceIdentity] })
      .mockResolvedValueOnce({ items: [], identities: [otherWorkspaceIdentity] })
    mocks.apiSend.mockImplementationOnce(
      () => new Promise<void>(resolve => (finishDelete = () => resolve()))
    )
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.apiSend).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: actionsLabel(slackIdentity) })).toBeDisabled()
    )
    expect(
      screen.getByRole('button', { name: actionsLabel(otherWorkspaceIdentity) })
    ).toBeDisabled()
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)

    finishDelete()
    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: actionsLabel(otherWorkspaceIdentity) })
      ).toBeEnabled()
    )
    expect(screen.queryByText(slackIdentity.providerWorkspaceId)).not.toBeInTheDocument()
  })

  it('sends no delete when the confirmation is declined', async () => {
    mocks.apiGet.mockResolvedValue({ items: [], identities: [slackIdentity] })
    mocks.confirm.mockResolvedValue(false)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.apiSend).not.toHaveBeenCalled()
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.getByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
  })

  it('shows the error of a failed delete that is not a 404 or 409 and keeps the identity listed', async () => {
    mocks.apiGet.mockResolvedValue({ items: [], identities: [slackIdentity] })
    mocks.apiSend.mockRejectedValue(
      Object.assign(new Error('500 Internal Server Error - Identity removal failed'), {
        status: 500,
      })
    )
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    expect(
      await screen.findByText('500 Internal Server Error - Identity removal failed')
    ).toBeInTheDocument()
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).not.toHaveBeenCalled()
    expect(screen.getByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
  })

  it.each([
    [404, '404 Not Found - identity_not_found'],
    [409, '409 Conflict - identity_has_account'],
  ])('reloads the list and shows the error when the delete answers %i', async (status, message) => {
    mocks.apiGet
      .mockResolvedValueOnce({ items: [], identities: [slackIdentity, otherWorkspaceIdentity] })
      .mockResolvedValueOnce({ items: [], identities: [otherWorkspaceIdentity] })
    mocks.apiSend.mockRejectedValue(Object.assign(new Error(message), { status }))
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    expect(mocks.apiGet).toHaveBeenNthCalledWith(2, LIST_PATH)
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: actionsLabel(otherWorkspaceIdentity) })
      ).toBeEnabled()
    )
    expect(screen.getByText(message)).toBeInTheDocument()
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(slackIdentity.providerWorkspaceId)).not.toBeInTheDocument()
    expect(mocks.showToast).not.toHaveBeenCalled()
  })

  it('keeps the reload error when the reload after a 409 delete fails', async () => {
    const removeMessage = '409 Conflict - identity_has_account'
    mocks.apiGet
      .mockResolvedValueOnce({ items: [], identities: [slackIdentity] })
      .mockRejectedValueOnce(new Error('Approval DM list reload failed'))
    mocks.apiSend.mockRejectedValue(Object.assign(new Error(removeMessage), { status: 409 }))
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    expect(mocks.apiGet).toHaveBeenNthCalledWith(2, LIST_PATH)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: actionsLabel(slackIdentity) })).toBeEnabled()
    )
    expect(screen.getByText('Approval DM list reload failed')).toBeInTheDocument()
    expect(screen.queryByText(removeMessage)).not.toBeInTheDocument()
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
  })

  it('renders no identities section when the list has none', async () => {
    mocks.apiGet.mockResolvedValue({ items: [], identities: [] })

    renderPanel()

    expect(await screen.findByText('No verified approval DMs yet.')).toBeInTheDocument()
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(SECTION_TITLE)).not.toBeInTheDocument()
  })
})

describe('UserApprovalMediumsPanel list answer', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it.each([
    ['without identities', { items: [] }],
    ['without approval DMs', { identities: [] }],
    ['with an empty body', undefined],
  ])('shows the list error for an answer %s', async (_label, answer) => {
    mocks.apiGet.mockResolvedValue(answer)

    renderPanel()

    expect(await screen.findByText('Approval DM list answer is incomplete')).toBeInTheDocument()
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(mocks.apiGet).toHaveBeenCalledWith(LIST_PATH)
    expect(screen.queryByText(SECTION_TITLE)).not.toBeInTheDocument()
  })
})

describe('UserApprovalMediumsPanel reload after an applied action', () => {
  const account = {
    id: '00000000-0000-4000-8000-000000000011',
    userId: USER_ID,
    medium: 'slack' as const,
    providerUserId: 'UFIXTURE01',
    providerWorkspaceId: 'TFIXTURE01',
    providerChannelId: 'DFIXTURE01',
    isPreferred: false,
  }
  const accountActions = `Actions for ${account.medium} approval account`

  beforeEach(() => {
    vi.resetAllMocks()
    mocks.apiGet
      .mockResolvedValueOnce({ items: [account], identities: [slackIdentity] })
      .mockRejectedValueOnce(new Error('list read failed'))
    mocks.apiSend.mockResolvedValue(undefined)
    mocks.confirm.mockResolvedValue(true)
  })

  it.each([
    {
      action: 'make preferred',
      successMessage: 'Preferred approval DM updated.',
      appliedMessage: 'The preferred approval DM was updated.',
      choose: async () => {
        fireEvent.click(await screen.findByRole('button', { name: accountActions }))
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Make preferred' }))
      },
    },
    {
      action: 'revoke',
      successMessage: 'Approval DM revoked.',
      appliedMessage: 'The approval DM was revoked.',
      choose: async () => {
        fireEvent.click(await screen.findByRole('button', { name: accountActions }))
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Revoke' }))
      },
    },
    {
      action: 'remove identity',
      successMessage: 'Identity removed.',
      appliedMessage: 'The identity was removed.',
      choose: () => chooseRemove(slackIdentity),
    },
  ])(
    'shows no success toast and says the list is out of date when the reload after $action fails',
    async ({ successMessage, appliedMessage, choose }) => {
      const { container } = renderPanel()
      await choose()

      await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
      expect(mocks.apiSend).toHaveBeenCalledTimes(1)
      const banner = await waitFor(() => {
        const element = container.querySelector('.cu-banner--error')
        expect(element).toHaveTextContent('list read failed')
        return element
      })
      expect(banner).toHaveTextContent(`${appliedMessage} The list below is out of date:`)
      expect(mocks.showToast).not.toHaveBeenCalledWith(successMessage, { tone: 'success' })
    }
  )
})
