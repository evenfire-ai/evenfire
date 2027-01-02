import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  EndedExternalChannelIdentity,
  ExternalChannelIdentityWithoutConversation,
} from '../../lib/workflowApprovalMediums'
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
const MEMBER_NAME = 'Ana Diaz'
const LIST_PATH = `/api/v1/admin/users/${USER_ID}/workflow-approval-mediums`
const SECTION_TITLE = 'Identities without a conversation'

const slackIdentity = {
  id: '00000000-0000-4000-8000-000000000001',
  medium: 'slack' as const,
  providerWorkspaceId: 'TFIXTURE01',
  createdAt: '2026-01-02T10:00:00.000Z',
}
// Identities have UUID ids; the second identity is a Slack identity of another workspace.
const otherWorkspaceIdentity = {
  id: '00000000-0000-4000-8000-000000000002',
  medium: 'slack' as const,
  providerWorkspaceId: 'TFIXTURE02',
  createdAt: '2026-02-03T10:00:00.000Z',
}
// The field set of control-api's ExternalChannelIdentityWithoutAccount for a Teams identity:
// providerWorkspaceId holds the Teams tenant id, createdAt is an ISO 8601 string.
const teamsIdentity: ExternalChannelIdentityWithoutConversation = {
  id: '00000000-0000-4000-8000-000000000003',
  medium: 'teams',
  providerWorkspaceId: '3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
  createdAt: '2026-03-04T10:00:00.000Z',
}

function renderPanel() {
  return render(
    <UserApprovalMediumsPanel
      userId={USER_ID}
      memberName={MEMBER_NAME}
      legacySlackHandles={[]}
      legacyTelegramIds={[]}
    />
  )
}

function rowOf(workspaceId: string): HTMLElement {
  const row = screen.getByText(workspaceId).closest('tr')
  if (!row) throw new Error(`no table row for workspace ${workspaceId}`)
  return row
}

/** The identities table: the one whose header names the workspace column. */
function identitiesTable(): HTMLElement {
  const table = screen.getByRole('columnheader', { name: 'Workspace' }).closest('table')
  if (!table) throw new Error('no identities table')
  return table
}

/** The ended links table: the one whose header names the reason column. */
function endedLinksTable(): HTMLElement {
  const table = screen.getByRole('columnheader', { name: 'Reason' }).closest('table')
  if (!table) throw new Error('no ended links table')
  return table
}

/** The table of accounts with a conversation: the one whose header names the provider account. */
function accountsTable(): HTMLElement {
  const table = screen.getByRole('columnheader', { name: 'Provider account' }).closest('table')
  if (!table) throw new Error('no table of accounts with a conversation')
  return table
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
      endedIdentities: [],
    })

    renderPanel()

    expect(await screen.findByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
    expect(screen.getByText(SECTION_TITLE)).toBeInTheDocument()
    expect(mocks.apiGet).toHaveBeenCalledWith(LIST_PATH)
    for (const identity of [slackIdentity, otherWorkspaceIdentity]) {
      const row = within(rowOf(identity.providerWorkspaceId))
      expect(row.getByText(identity.medium)).toBeInTheDocument()
      expect(row.getByText(new Date(identity.createdAt).toLocaleDateString())).toBeInTheDocument()
      expect(row.getByRole('button', { name: actionsLabel(identity) })).toBeEnabled()
      expect(row.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
    }
  })

  it('lists a Teams identity with its tenant and removes it through the identity delete', async () => {
    mocks.apiGet
      .mockResolvedValueOnce({
        items: [],
        identities: [slackIdentity, teamsIdentity],
        endedIdentities: [],
      })
      .mockResolvedValueOnce({ items: [], identities: [slackIdentity], endedIdentities: [] })
    mocks.apiSend.mockResolvedValue(undefined)
    mocks.confirm.mockResolvedValue(true)

    renderPanel()

    expect(await screen.findByText(teamsIdentity.providerWorkspaceId)).toBeInTheDocument()
    const row = within(rowOf(teamsIdentity.providerWorkspaceId))
    expect(row.getByText('teams')).toBeInTheDocument()
    expect(
      row.getByText(new Date(teamsIdentity.createdAt).toLocaleDateString())
    ).toBeInTheDocument()

    await chooseRemove(teamsIdentity)

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
    expect(mocks.apiSend).toHaveBeenCalledWith(
      'DELETE',
      `${LIST_PATH}/identities/${teamsIdentity.id}`,
      {}
    )
    await waitFor(() =>
      expect(screen.queryByText(teamsIdentity.providerWorkspaceId)).not.toBeInTheDocument()
    )
    expect(screen.getByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
    expect(mocks.showToast).toHaveBeenCalledWith('Identity removed.', { tone: 'success' })
  })

  it('removes an identity through the identity delete of the user in the path and reloads', async () => {
    mocks.apiGet
      .mockResolvedValueOnce({
        items: [],
        identities: [slackIdentity, otherWorkspaceIdentity],
        endedIdentities: [],
      })
      .mockResolvedValueOnce({
        items: [],
        identities: [otherWorkspaceIdentity],
        endedIdentities: [],
      })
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

  it.each([
    {
      identity: slackIdentity,
      message:
        'Remove this Slack identity? This ends every link this member has in Slack workspace TFIXTURE01 and excludes them from it until an administrator reverts the exclusion through the API.',
    },
    {
      identity: teamsIdentity,
      message:
        'Remove this Microsoft Teams identity? This ends every link this member has in Microsoft Teams tenant 3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f and excludes them from it until an administrator reverts the exclusion through the API.',
    },
  ])(
    'says that removing a $identity.medium identity excludes the member',
    async ({ identity, message }) => {
      mocks.apiGet.mockResolvedValue({ items: [], identities: [identity], endedIdentities: [] })
      mocks.confirm.mockResolvedValue(false)

      renderPanel()
      await chooseRemove(identity)

      await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
      expect(mocks.confirm).toHaveBeenCalledWith({
        title: 'Remove Identity',
        message,
        confirmLabel: 'Remove',
        tone: 'danger',
      })
      expect(mocks.apiSend).not.toHaveBeenCalled()
    }
  )

  it('disables the identity actions while the delete is in flight', async () => {
    let finishDelete!: () => void
    mocks.apiGet
      .mockResolvedValueOnce({
        items: [],
        identities: [slackIdentity, otherWorkspaceIdentity],
        endedIdentities: [],
      })
      .mockResolvedValueOnce({
        items: [],
        identities: [otherWorkspaceIdentity],
        endedIdentities: [],
      })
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
    mocks.apiGet.mockResolvedValue({ items: [], identities: [slackIdentity], endedIdentities: [] })
    mocks.confirm.mockResolvedValue(false)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.apiSend).not.toHaveBeenCalled()
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.getByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
  })

  it('shows the error of a failed delete that is not a 404 or 409 and keeps the identity listed', async () => {
    mocks.apiGet.mockResolvedValue({ items: [], identities: [slackIdentity], endedIdentities: [] })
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
      .mockResolvedValueOnce({
        items: [],
        identities: [slackIdentity, otherWorkspaceIdentity],
        endedIdentities: [],
      })
      .mockResolvedValueOnce({
        items: [],
        identities: [otherWorkspaceIdentity],
        endedIdentities: [],
      })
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
      .mockResolvedValueOnce({ items: [], identities: [slackIdentity], endedIdentities: [] })
      .mockRejectedValueOnce(new Error('Social channels reload failed'))
    mocks.apiSend.mockRejectedValue(Object.assign(new Error(removeMessage), { status: 409 }))
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    expect(mocks.apiGet).toHaveBeenNthCalledWith(2, LIST_PATH)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: actionsLabel(slackIdentity) })).toBeEnabled()
    )
    expect(screen.getByText('Social channels reload failed')).toBeInTheDocument()
    expect(screen.queryByText(removeMessage)).not.toBeInTheDocument()
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
  })

  it('keeps the identities table mounted with an empty row when the list has none', async () => {
    mocks.apiGet.mockResolvedValue({ items: [], identities: [], endedIdentities: [] })

    renderPanel()

    expect(await within(identitiesTable()).findByText('No data')).toBeInTheDocument()
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.getByText(SECTION_TITLE)).toBeInTheDocument()
    const table = within(identitiesTable())
    for (const header of ['Medium', 'Workspace', 'Created']) {
      expect(table.getByRole('columnheader', { name: header })).toBeInTheDocument()
    }
    expect(table.getByText('No data')).toBeInTheDocument()
    expect(table.getAllByRole('row')).toHaveLength(2)
    expect(within(accountsTable()).getByText('No data')).toBeInTheDocument()
    expect(within(endedLinksTable()).getByText('No data')).toBeInTheDocument()
  })

  it('shows a loading state row in the identities table while the list loads', async () => {
    let finishList!: (value: unknown) => void
    mocks.apiGet.mockReturnValueOnce(new Promise(resolve => (finishList = resolve)))

    renderPanel()

    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(screen.getByText(SECTION_TITLE)).toBeInTheDocument()
    const loadingTable = within(identitiesTable())
    expect(loadingTable.getByRole('columnheader', { name: 'Workspace' })).toBeInTheDocument()
    expect(
      loadingTable.getByRole('status', { name: 'Loading identities without a conversation…' })
    ).toBeInTheDocument()
    expect(loadingTable.getAllByRole('row')).toHaveLength(2)

    finishList({ items: [], identities: [slackIdentity], endedIdentities: [] })

    expect(await screen.findByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
    expect(within(identitiesTable()).queryByRole('status')).not.toBeInTheDocument()
    expect(within(rowOf(slackIdentity.providerWorkspaceId)).getByText('slack')).toBeInTheDocument()
  })
})

describe('UserApprovalMediumsPanel ended links', () => {
  // The field set of an ended identity in the control-api answer: no workspace, account or email.
  const endedLinks: { identity: EndedExternalChannelIdentity; label: string }[] = [
    {
      identity: {
        id: '00000000-0000-4000-8000-000000000021',
        medium: 'slack',
        reason: 'email_revalidation',
        endedAt: '2026-06-07T10:00:00.000Z',
      },
      label: 'Ended by the email recheck',
    },
    {
      identity: {
        id: '00000000-0000-4000-8000-000000000022',
        medium: 'teams',
        reason: 'retire',
        endedAt: '2026-05-06T10:00:00.000Z',
      },
      label: 'Member retired',
    },
    {
      identity: {
        id: '00000000-0000-4000-8000-000000000023',
        medium: 'slack',
        reason: 'admin_removal',
        endedAt: '2026-04-05T10:00:00.000Z',
      },
      label: 'Removed by an administrator',
    },
    {
      identity: {
        id: '00000000-0000-4000-8000-000000000024',
        medium: 'teams',
        reason: 'user_unlink',
        endedAt: '2026-03-04T10:00:00.000Z',
      },
      label: 'Unlinked by the user',
    },
  ]
  const answer = {
    items: [],
    identities: [slackIdentity],
    endedIdentities: endedLinks.map(link => link.identity),
  }

  function expectEndedLinks() {
    const rows = within(endedLinksTable()).getAllByRole('row').slice(1)
    expect(rows.map(row => Array.from(row.children, cell => cell.textContent))).toEqual(
      endedLinks.map(({ identity, label }) => [
        identity.medium,
        label,
        new Date(identity.endedAt).toLocaleString(),
      ])
    )
  }

  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('shows ended links with their reason', async () => {
    mocks.apiGet.mockResolvedValue(answer)

    renderPanel()

    expect(await screen.findByText('Ended links')).toBeInTheDocument()
    expectEndedLinks()
    expect(within(endedLinksTable()).queryByRole('button')).not.toBeInTheDocument()
    expect(within(rowOf(slackIdentity.providerWorkspaceId)).getByText('slack')).toBeInTheDocument()
    expect(within(accountsTable()).getByText('No data')).toBeInTheDocument()
  })

  it('shows an empty row when the member has no ended links', async () => {
    mocks.apiGet.mockResolvedValue({ ...answer, endedIdentities: [] })

    renderPanel()

    expect(await screen.findByText(slackIdentity.providerWorkspaceId)).toBeInTheDocument()
    expect(within(accountsTable()).getByText('No data')).toBeInTheDocument()
    expect(screen.getByText('Ended links')).toBeInTheDocument()
    const table = within(endedLinksTable())
    for (const header of ['Medium', 'Reason', 'Ended']) {
      expect(table.getByRole('columnheader', { name: header })).toBeInTheDocument()
    }
    expect(table.getByText('No data')).toBeInTheDocument()
    expect(table.getAllByRole('row')).toHaveLength(2)
  })

  it('shows loading and then an error row when the first load of the ended links fails', async () => {
    let failLoad!: (error: Error) => void
    mocks.apiGet.mockReturnValueOnce(new Promise((_resolve, reject) => (failLoad = reject)))

    renderPanel()

    const loading = within(endedLinksTable())
    expect(loading.getByRole('status', { name: 'Loading ended links…' })).toBeInTheDocument()
    expect(loading.getAllByRole('row')).toHaveLength(2)

    failLoad(new Error('list read failed'))

    expect(await screen.findByText('list read failed')).toBeInTheDocument()
    const table = within(endedLinksTable())
    expect(table.getByRole('alert', { name: 'Could not load ended links.' })).toHaveTextContent(
      'Could not load ended links.'
    )
    expect(table.getAllByRole('row')).toHaveLength(2)
    expect(table.queryByText('No data')).not.toBeInTheDocument()
  })

  it('shows a loading row while the ended links reload and keeps them when the reload fails', async () => {
    let failReload!: (error: Error) => void
    mocks.apiGet
      .mockResolvedValueOnce(answer)
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failReload = reject)))
    mocks.apiSend.mockResolvedValue(undefined)
    mocks.confirm.mockResolvedValue(true)

    renderPanel()
    await chooseRemove(slackIdentity)

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    const reloading = within(endedLinksTable())
    expect(reloading.getByRole('status', { name: 'Loading ended links…' })).toBeInTheDocument()
    expect(reloading.getAllByRole('row')).toHaveLength(2)

    failReload(new Error('list read failed'))

    expect(await screen.findByText(/The list below is out of date: list read failed/)).toBeVisible()
    expectEndedLinks()
  })
})

describe('UserApprovalMediumsPanel list answer', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it.each([
    ['without identities', { items: [], endedIdentities: [] }],
    ['without accounts with a conversation', { identities: [], endedIdentities: [] }],
    ['without ended links', { items: [], identities: [] }],
    ['with an empty body', undefined],
  ])('shows the list error for an answer %s', async (_label, answer) => {
    mocks.apiGet.mockResolvedValue(answer)

    renderPanel()

    const banner = await screen.findByText('Social channels answer is incomplete')
    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(mocks.apiGet).toHaveBeenCalledWith(LIST_PATH)
    expect(screen.getByText(SECTION_TITLE)).toBeInTheDocument()
    expect(
      banner.compareDocumentPosition(identitiesTable()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    const table = within(identitiesTable())
    expect(
      table.getByRole('alert', { name: 'Could not load identities without a conversation.' })
    ).toHaveTextContent('Could not load identities without a conversation.')
    expect(table.queryByText('No data')).not.toBeInTheDocument()
    expect(table.queryByRole('button', { name: /identity in workspace/ })).not.toBeInTheDocument()
    expect(table.getAllByRole('row')).toHaveLength(2)
    const accounts = within(accountsTable())
    expect(
      accounts.getByRole('alert', { name: 'Could not load accounts with a conversation.' })
    ).toHaveTextContent('Could not load accounts with a conversation.')
    expect(accounts.queryByText('No data')).not.toBeInTheDocument()
    const endedLinks = within(endedLinksTable())
    expect(
      endedLinks.getByRole('alert', { name: 'Could not load ended links.' })
    ).toHaveTextContent('Could not load ended links.')
    expect(endedLinks.queryByText('No data')).not.toBeInTheDocument()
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
    displayName: null,
    isPreferred: false,
  }
  const endedLink: EndedExternalChannelIdentity = {
    id: '00000000-0000-4000-8000-000000000012',
    medium: 'slack',
    reason: 'admin_removal',
    endedAt: '2026-04-05T10:00:00.000Z',
  }
  const accountActions = `Actions for ${MEMBER_NAME}, ${account.medium} account ${account.providerUserId}`

  beforeEach(() => {
    vi.resetAllMocks()
    mocks.apiGet
      .mockResolvedValueOnce({
        items: [account],
        identities: [slackIdentity],
        endedIdentities: [endedLink],
      })
      .mockRejectedValueOnce(new Error('list read failed'))
    mocks.apiSend.mockResolvedValue(undefined)
    mocks.confirm.mockResolvedValue(true)
  })

  it.each([
    {
      action: 'make preferred',
      successMessage: 'Preferred social channel updated.',
      appliedMessage: 'The preferred social channel was updated.',
      choose: async () => {
        fireEvent.click(await screen.findByRole('button', { name: accountActions }))
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Make preferred' }))
      },
    },
    {
      action: 'revoke',
      successMessage: 'Slack account revoked.',
      appliedMessage: 'The Slack account was revoked.',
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

  it.each([
    ['its own name', 'Ana (work)', 'Ana (work)'],
    ["the member's name when it has none", null, MEMBER_NAME],
  ])(
    'asks to revoke the account by %s and its provider user id',
    async (_by, displayName, shown) => {
      mocks.apiGet.mockReset()
      mocks.apiGet.mockResolvedValue({
        items: [{ ...account, displayName }],
        identities: [],
        endedIdentities: [],
      })
      mocks.confirm.mockResolvedValue(false)

      renderPanel()
      fireEvent.click(
        await screen.findByRole('button', {
          name: `Actions for ${shown}, slack account UFIXTURE01`,
        })
      )
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Revoke' }))

      await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
      expect(mocks.confirm).toHaveBeenCalledWith({
        title: 'Revoke Slack Account',
        message: `Revoke the Slack account of ${shown} (UFIXTURE01)? This ends every link this member has in Slack workspace TFIXTURE01 and excludes them from it until an administrator reverts the exclusion through the API.`,
        confirmLabel: 'Revoke',
        tone: 'danger',
      })
      expect(mocks.apiSend).not.toHaveBeenCalled()
    }
  )

  it.each([
    {
      medium: 'teams',
      workspace: 'tenant-fixture-1',
      provider: 'Microsoft Teams',
      effect:
        'This ends every link this member has in Microsoft Teams tenant tenant-fixture-1 and excludes them from it until an administrator reverts the exclusion through the API.',
    },
    {
      medium: 'telegram',
      workspace: null,
      provider: 'Telegram',
      effect:
        "This ends every link this member has in Telegram and excludes them from it until an administrator reverts the exclusion through the API. It can also end other members' links to a Telegram account this member has linked.",
    },
    {
      medium: 'slack',
      workspace: null,
      provider: 'Slack',
      effect: 'This ends only this link.',
    },
  ])(
    'says what revoking a $medium account of workspace $workspace ends',
    async ({ medium, workspace, provider, effect }) => {
      mocks.apiGet.mockReset()
      mocks.apiGet.mockResolvedValue({
        items: [{ ...account, medium, providerWorkspaceId: workspace }],
        identities: [],
        endedIdentities: [],
      })

      renderPanel()
      fireEvent.click(
        await screen.findByRole('button', {
          name: `Actions for ${MEMBER_NAME}, ${medium} account UFIXTURE01`,
        })
      )
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Revoke' }))

      await waitFor(() =>
        expect(mocks.showToast).toHaveBeenCalledWith(`${provider} account revoked.`, {
          tone: 'success',
        })
      )
      expect(mocks.confirm).toHaveBeenCalledWith({
        title: `Revoke ${provider} Account`,
        message: `Revoke the ${provider} account of ${MEMBER_NAME} (UFIXTURE01)? ${effect}`,
        confirmLabel: 'Revoke',
        tone: 'danger',
      })
    }
  )

  it('keeps the loaded rows visible with the out-of-date banner when the reload fails', async () => {
    const { container } = renderPanel()

    expect(
      await screen.findByText('workspace TFIXTURE01 / user UFIXTURE01 / conversation DFIXTURE01')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: actionsLabel(slackIdentity) })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: accountActions }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Revoke' }))

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(2))
    expect(mocks.apiSend).toHaveBeenCalledTimes(1)
    const banner = await waitFor(() => {
      const element = container.querySelector('.cu-banner--error')
      expect(element).toHaveTextContent(
        'The Slack account was revoked. The list below is out of date:'
      )
      return element
    })
    expect(banner).toHaveTextContent('list read failed')
    expect(
      screen.getByText('workspace TFIXTURE01 / user UFIXTURE01 / conversation DFIXTURE01')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: actionsLabel(slackIdentity) })).toBeInTheDocument()
    expect(within(endedLinksTable()).getByText('Removed by an administrator')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(
      screen.queryByText('Could not load accounts with a conversation.')
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('Could not load identities without a conversation.')
    ).not.toBeInTheDocument()
    expect(screen.queryByText('No data')).not.toBeInTheDocument()
    expect(mocks.showToast).not.toHaveBeenCalledWith('Slack account revoked.', { tone: 'success' })
  })
})
