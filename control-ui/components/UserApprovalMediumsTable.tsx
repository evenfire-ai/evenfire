'use client'

import React from 'react'
import { DataTable, RowActionMenu, TableStateRow, TableViewport } from '@clerum/frontend-components'
import {
  type WorkflowApprovalMediumAccount,
  approvalMediumAccountName,
} from '../lib/workflowApprovalMediums'

function formatProviderAccount(account: WorkflowApprovalMediumAccount): string {
  if (account.medium === 'telegram') {
    return `user ${account.providerUserId} / chat ${account.providerChannelId || '-'}`
  }
  return `workspace ${account.providerWorkspaceId || '-'} / user ${account.providerUserId} / conversation ${
    account.providerChannelId || '-'
  }`
}

export function UserApprovalMediumsTable({
  memberName,
  items,
  loading,
  loadFailed,
  busy,
  onPrefer,
  onRevoke,
}: {
  /** Names the accounts that have no name of their own. */
  memberName: string
  items: WorkflowApprovalMediumAccount[]
  loading: boolean
  loadFailed: boolean
  busy: boolean
  onPrefer: (accountId: string) => void
  onRevoke: (accountId: string) => void
}) {
  return (
    <TableViewport className="cu-table-wrap">
      <DataTable className="eft-table cu-table">
        <thead>
          <tr>
            <th>Medium</th>
            <th>Account</th>
            <th>Provider account</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <TableStateRow
              colSpan={5}
              kind="loading"
              message="Loading accounts with a conversation…"
            />
          ) : loadFailed && items.length === 0 ? (
            <TableStateRow
              colSpan={5}
              kind="error"
              message="Could not load accounts with a conversation."
            />
          ) : items.length === 0 ? (
            <TableStateRow colSpan={5} message="No accounts with a conversation." />
          ) : (
            items.map(account => {
              const name = approvalMediumAccountName(account, memberName)
              return (
                <tr key={account.id}>
                  <td>{account.medium}</td>
                  <td>{name}</td>
                  <td>{formatProviderAccount(account)}</td>
                  <td>{account.isPreferred ? 'Preferred' : 'Verified'}</td>
                  <td className="cu-table__cell-actions">
                    <RowActionMenu
                      ariaLabel={`Actions for ${name}, ${account.medium} account ${account.providerUserId}`}
                      actions={[
                        ...(!account.isPreferred
                          ? [
                              {
                                key: 'prefer',
                                label: 'Make preferred',
                                disabled: busy,
                                onSelect: () => onPrefer(account.id),
                              },
                            ]
                          : []),
                        {
                          key: 'revoke',
                          label: 'Revoke',
                          danger: true,
                          disabled: busy,
                          onSelect: () => onRevoke(account.id),
                        },
                      ]}
                    />
                  </td>
                </tr>
              )
            })
          )}
        </tbody>
      </DataTable>
    </TableViewport>
  )
}
