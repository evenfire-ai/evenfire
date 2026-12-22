import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import type { WorkflowApprovalMediumAccount } from '../../lib/workflowApprovalMediums'
import { UserApprovalMediumsTable } from '../UserApprovalMediumsTable'

const account: WorkflowApprovalMediumAccount = {
  id: '00000000-0000-4000-8000-000000000021',
  userId: 'user-fixture-1',
  medium: 'slack',
  providerUserId: 'UFIXTURE01',
  providerWorkspaceId: 'TFIXTURE01',
  providerChannelId: 'DFIXTURE01',
  displayName: null,
  isPreferred: true,
}

function renderTable(props: {
  items: WorkflowApprovalMediumAccount[]
  loading: boolean
  loadFailed: boolean
  memberName?: string
}) {
  return render(
    <UserApprovalMediumsTable
      memberName="Ana Diaz"
      {...props}
      busy={false}
      onPrefer={vi.fn()}
      onRevoke={vi.fn()}
    />
  )
}

afterEach(cleanup)

describe('UserApprovalMediumsTable state rows', () => {
  it('shows one loading state row under the headers while the list loads', () => {
    renderTable({ items: [], loading: true, loadFailed: false })

    const table = within(screen.getByRole('table'))
    expect(table.getByRole('columnheader', { name: 'Account' })).toBeInTheDocument()
    expect(
      table.getByRole('status', { name: 'Loading accounts with a conversation…' })
    ).toBeInTheDocument()
    expect(table.getAllByRole('row')).toHaveLength(2)
    expect(table.queryByText('No accounts with a conversation.')).not.toBeInTheDocument()
  })

  it('shows the empty state row when the user has no account with a conversation', () => {
    renderTable({ items: [], loading: false, loadFailed: false })

    const table = within(screen.getByRole('table'))
    expect(table.getByRole('columnheader', { name: 'Account' })).toBeInTheDocument()
    expect(table.getByText('No accounts with a conversation.')).toBeInTheDocument()
    expect(table.getAllByRole('row')).toHaveLength(2)
    expect(table.queryByRole('status')).not.toBeInTheDocument()
  })

  it('lists the accounts without a state row once they are loaded', () => {
    renderTable({ items: [account], loading: false, loadFailed: false })

    const table = within(screen.getByRole('table'))
    expect(table.getByText('Preferred')).toBeInTheDocument()
    expect(table.getByText('slack')).toBeInTheDocument()
    expect(table.queryByRole('status')).not.toBeInTheDocument()
    expect(table.queryByText('No accounts with a conversation.')).not.toBeInTheDocument()
  })

  it.each([
    ['its own name', 'Ana (work)', 'Ana (work)'],
    ["the member's name when it has none", null, 'Ana Diaz'],
    ["the member's name when its own is blank", '   ', 'Ana Diaz'],
  ])('names the account by %s', (_by, displayName, shown) => {
    renderTable({
      items: [{ ...account, displayName }],
      loading: false,
      loadFailed: false,
      memberName: 'Ana Diaz',
    })

    const table = within(screen.getByRole('table'))
    const headers = table.getAllByRole('columnheader').map(header => header.textContent)
    expect(headers.slice(0, 4)).toEqual(['Medium', 'Account', 'Provider account', 'Status'])
    const row = table.getByText('slack').closest('tr')
    expect(Array.from(row?.children ?? [], cell => cell.textContent).slice(0, 4)).toEqual([
      'slack',
      shown,
      'workspace TFIXTURE01 / user UFIXTURE01 / conversation DFIXTURE01',
      'Preferred',
    ])
    expect(
      table.getByRole('button', { name: `Actions for ${shown}, slack account UFIXTURE01` })
    ).toBeEnabled()
  })

  it('shows an error state row when the load failed and the list is empty', () => {
    renderTable({ items: [], loading: false, loadFailed: true })

    const table = within(screen.getByRole('table'))
    expect(table.getByRole('columnheader', { name: 'Account' })).toBeInTheDocument()
    expect(
      table.getByRole('alert', { name: 'Could not load accounts with a conversation.' })
    ).toHaveTextContent('Could not load accounts with a conversation.')
    expect(table.getAllByRole('row')).toHaveLength(2)
    expect(table.queryByText('No accounts with a conversation.')).not.toBeInTheDocument()
    expect(table.queryByRole('status')).not.toBeInTheDocument()
  })

  it('lists the accounts when loadFailed is true with a non-empty list', () => {
    renderTable({ items: [account], loading: false, loadFailed: true })

    const table = within(screen.getByRole('table'))
    expect(table.getByText('Preferred')).toBeInTheDocument()
    expect(table.getByText('slack')).toBeInTheDocument()
    expect(table.queryByRole('alert')).not.toBeInTheDocument()
    expect(table.queryByRole('status')).not.toBeInTheDocument()
    expect(table.queryByText('No accounts with a conversation.')).not.toBeInTheDocument()
    expect(
      table.queryByText('Could not load accounts with a conversation.')
    ).not.toBeInTheDocument()
  })
})
