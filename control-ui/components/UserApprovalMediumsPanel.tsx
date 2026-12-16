'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { DataTable, RowActionMenu, TableViewport } from '@clerum/frontend-components'
import {
  type ExternalChannelIdentityWithoutConversation,
  type WorkflowApprovalMediumAccount,
  getAdminUserWorkflowApprovalMediums,
  preferAdminUserWorkflowApprovalMedium,
  removeAdminUserExternalChannelIdentity,
  revokeAdminUserWorkflowApprovalMedium,
} from '../lib/workflowApprovalMediums'
import { useConfirmDialog } from './ConfirmDialog'
import { useToast } from './Toast'
import { UserApprovalMediumsTable } from './UserApprovalMediumsTable'

type Props = {
  userId: string
  legacySlackHandles: string[]
  legacyTelegramIds: string[]
  onRefreshDisabledChange?: (disabled: boolean) => void
  onRefreshHandlerChange?: (refresh: (() => void) | null) => void
}

export function UserApprovalMediumsPanel({
  userId,
  legacySlackHandles,
  legacyTelegramIds,
  onRefreshDisabledChange,
  onRefreshHandlerChange,
}: Props) {
  const { showToast } = useToast()
  const { confirm, confirmDialog } = useConfirmDialog()
  const [items, setItems] = useState<WorkflowApprovalMediumAccount[]>([])
  const [identities, setIdentities] = useState<ExternalChannelIdentityWithoutConversation[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  /**
   * Reads the list; resolves false after it has shown its own load error. Callers that applied
   * an action reload through reloadAfterApplied, which keeps that error.
   */
  const load = useCallback(async (): Promise<boolean> => {
    setLoading(true)
    setError('')
    try {
      const media = await getAdminUserWorkflowApprovalMediums(userId)
      setItems(media.items)
      setIdentities(media.identities)
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load approval DM bindings')
      return false
    } finally {
      setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    void load()
  }, [load])

  /** Reloads after an applied action; the success toast is shown only over a fresh list. */
  async function reloadAfterApplied(successMessage: string, appliedMessage: string): Promise<void> {
    if (await load()) {
      showToast(successMessage, { tone: 'success' })
      return
    }
    setError(previous => `${appliedMessage} The list below is out of date: ${previous}`)
  }

  useEffect(() => {
    onRefreshHandlerChange?.(() => void load())
    return () => onRefreshHandlerChange?.(null)
  }, [load, onRefreshHandlerChange])

  useEffect(() => {
    onRefreshDisabledChange?.(loading || busy)
  }, [busy, loading, onRefreshDisabledChange])

  async function prefer(accountId: string) {
    setBusy(true)
    setError('')
    try {
      await preferAdminUserWorkflowApprovalMedium(userId, accountId)
      await reloadAfterApplied(
        'Preferred approval DM updated.',
        'The preferred approval DM was updated.'
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update preferred approval DM')
    } finally {
      setBusy(false)
    }
  }

  async function revoke(accountId: string) {
    const account = items.find(item => item.id === accountId)
    const shouldRevoke = await confirm({
      title: 'Revoke Approval DM',
      message: `Revoke ${account?.medium || 'this'} approval DM${account?.providerUserId ? ` for ${account.providerUserId}` : ''}?`,
      confirmLabel: 'Revoke',
      tone: 'danger',
    })
    if (!shouldRevoke) return

    setBusy(true)
    setError('')
    try {
      await revokeAdminUserWorkflowApprovalMedium(userId, accountId)
      await reloadAfterApplied('Approval DM revoked.', 'The approval DM was revoked.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke approval DM')
    } finally {
      setBusy(false)
    }
  }

  async function removeIdentity(identity: ExternalChannelIdentityWithoutConversation) {
    const shouldRemove = await confirm({
      title: 'Remove Identity',
      message: `Remove the ${identity.medium} identity in workspace ${identity.providerWorkspaceId}?`,
      confirmLabel: 'Remove',
      tone: 'danger',
    })
    if (!shouldRemove) return

    setBusy(true)
    setError('')
    try {
      await removeAdminUserExternalChannelIdentity(userId, identity.id)
      await reloadAfterApplied('Identity removed.', 'The identity was removed.')
    } catch (e) {
      // 404 and 409 mean the listed row is stale: reload the list before showing the delete
      // error. A failed reload has already shown its own error, which is kept.
      const status = (e as { status?: unknown } | null | undefined)?.status
      if ((status === 404 || status === 409) && !(await load())) return
      setError(e instanceof Error ? e.message : 'Failed to remove identity')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cu-form-stack">
      <div>
        <p className="cu-section-title" style={{ marginBottom: '0.25rem' }}>
          Verified approval DMs
        </p>
        <p className="cu-muted" style={{ fontSize: '0.875rem', margin: 0 }}>
          Telegram and Slack bindings are verified by the user through the approval reader.
        </p>
      </div>

      {error ? <div className="cu-banner cu-banner--error">{error}</div> : null}

      {(legacySlackHandles.length > 0 || legacyTelegramIds.length > 0) && (
        <div className="cu-banner cu-banner--warning">
          Legacy profile Slack handles and Telegram IDs are contact metadata only. Approval DM
          verification now requires the channel-scoped approval setup for each provider.
        </div>
      )}

      <UserApprovalMediumsTable
        items={items}
        loading={loading}
        busy={busy}
        onPrefer={accountId => void prefer(accountId)}
        onRevoke={accountId => void revoke(accountId)}
      />

      <div>
        <p className="cu-section-title">Identities without a conversation</p>
        <TableViewport className="cu-table-wrap">
          <DataTable className="eft-table cu-table">
            <thead>
              <tr>
                <th>Medium</th>
                <th>Workspace</th>
                <th>Created</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                [1, 2].map(row => (
                  <tr key={row}>
                    <td>
                      <div className="cu-skeleton cu-skeleton--cell" style={{ width: '6rem' }} />
                    </td>
                    <td>
                      <div className="cu-skeleton cu-skeleton--cell" style={{ width: '10rem' }} />
                    </td>
                    <td>
                      <div className="cu-skeleton cu-skeleton--cell" style={{ width: '6rem' }} />
                    </td>
                    <td></td>
                  </tr>
                ))
              ) : identities.length === 0 ? (
                <tr>
                  <td colSpan={4}>
                    <div className="cu-empty">No identities without a conversation.</div>
                  </td>
                </tr>
              ) : (
                identities.map(identity => (
                  <tr key={identity.id}>
                    <td>{identity.medium}</td>
                    <td>{identity.providerWorkspaceId}</td>
                    <td>{new Date(identity.createdAt).toLocaleDateString()}</td>
                    <td className="cu-table__cell-actions">
                      <RowActionMenu
                        ariaLabel={`Actions for ${identity.medium} identity in workspace ${identity.providerWorkspaceId}`}
                        actions={[
                          {
                            key: 'remove',
                            label: 'Remove',
                            danger: true,
                            disabled: busy,
                            onSelect: () => void removeIdentity(identity),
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
      </div>
      {confirmDialog}
    </div>
  )
}
