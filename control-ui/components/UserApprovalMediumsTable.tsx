'use client'

import React from 'react'
import { DataTable, RowActionMenu, TableStateRow, TableViewport } from '@clerum/frontend-components'
import type { WorkflowApprovalMediumAccount } from '../lib/workflowApprovalMediums'

function formatAccount(account: WorkflowApprovalMediumAccount): string {
  if (account.medium === 'telegram') {
    return `user ${account.providerUserId} / chat ${account.providerChannelId || '-'}`
  }
  return `workspace ${account.providerWorkspaceId || '-'} / user ${account.providerUserId} / conversation ${
    account.providerChannelId || '-'
  }`
}

export function UserApprovalMediumsTable({
  items,
  loading,
  loadFailed,
  busy,
  onPrefer,
  onRevoke,
}: {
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
            <th>Verified identity</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <TableStateRow
              colSpan={4}
              kind="loading"
              message="Loading accounts with a conversation…"
            />
          ) : loadFailed && items.length === 0 ? (
            <TableStateRow
              colSpan={4}
              kind="error"
              message="Could not load accounts with a conversation."
            />
          ) : items.length === 0 ? (
            <TableStateRow colSpan={4} message="No accounts with a conversation." />
          ) : (
            items.map(account => (
              <tr key={account.id}>
                <td>{account.medium}</td>
                <td>{formatAccount(account)}</td>
                <td>{account.isPreferred ? 'Preferred' : 'Verified'}</td>
                <td className="cu-table__cell-actions">
                  <RowActionMenu
                    ariaLabel={`Actions for ${account.medium} approval account`}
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
            ))
          )}
        </tbody>
      </DataTable>
    </TableViewport>
  )
}
