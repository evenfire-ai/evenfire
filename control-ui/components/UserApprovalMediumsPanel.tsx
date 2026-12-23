'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { DataTable, RowActionMenu, TableStateRow, TableViewport } from '@clerum/frontend-components'
import {
  type EndedExternalChannelIdentity,
  type ExternalChannelIdentityWithoutConversation,
  type ExternalChannelLinkEndReason,
  type WorkflowApprovalMediumAccount,
  approvalMediumAccountName,
  getAdminUserWorkflowApprovalMediums,
  preferAdminUserWorkflowApprovalMedium,
  removeAdminUserExternalChannelIdentity,
  revokeAdminUserWorkflowApprovalMedium,
} from '../lib/workflowApprovalMediums'
import { useConfirmDialog } from './ConfirmDialog'
import { useToast } from './Toast'
import { UserApprovalMediumsTable } from './UserApprovalMediumsTable'

const END_REASON_LABELS: Record<ExternalChannelLinkEndReason, string> = {
  user_unlink: 'Unlinked by the user',
  admin_removal: 'Removed by an administrator',
  retire: 'Member retired',
  email_revalidation: 'Ended by the email recheck',
}

type Props = {
  userId: string
  /** Names the accounts that have no name of their own. */
  memberName: string
  legacySlackHandles: string[]
  legacyTelegramIds: string[]
  onRefreshDisabledChange?: (disabled: boolean) => void
  onRefreshHandlerChange?: (refresh: (() => void) | null) => void
}

export function UserApprovalMediumsPanel({
  userId,
  memberName,
  legacySlackHandles,
  legacyTelegramIds,
  onRefreshDisabledChange,
  onRefreshHandlerChange,
}: Props) {
  const { showToast } = useToast()
  const { confirm, confirmDialog } = useConfirmDialog()
  const [items, setItems] = useState<WorkflowApprovalMediumAccount[]>([])
  const [identities, setIdentities] = useState<ExternalChannelIdentityWithoutConversation[]>([])
  const [endedIdentities, setEndedIdentities] = useState<EndedExternalChannelIdentity[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)

  /**
   * Reads the list; resolves false after it has shown its own load error. Callers that applied
   * an action reload through reloadAfterApplied, which keeps that error.
   */
  const load = useCallback(async (): Promise<boolean> => {
    setLoading(true)
    setError('')
    setLoadFailed(false)
    try {
      const media = await getAdminUserWorkflowApprovalMediums(userId)
      setItems(media.items)
      setIdentities(media.identities)
      setEndedIdentities(media.endedIdentities)
      setLoadFailed(false)
      return true
    } catch (e) {
      setLoadFailed(true)
      setError(e instanceof Error ? e.message : 'Failed to load linked accounts')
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
        'Preferred linked account updated.',
        'The preferred linked account was updated.'
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update the preferred linked account')
    } finally {
      setBusy(false)
    }
  }

  async function revoke(accountId: string) {
    const account = items.find(item => item.id === accountId)
    const shouldRevoke = await confirm({
      title: 'Revoke Linked Account',
      message: account
        ? `Revoke the ${account.medium} linked account of ${approvalMediumAccountName(account, memberName)} (${account.providerUserId})?`
        : 'Revoke this linked account?',
      confirmLabel: 'Revoke',
      tone: 'danger',
    })
    if (!shouldRevoke) return

    setBusy(true)
    setError('')
    try {
      await revokeAdminUserWorkflowApprovalMedium(userId, accountId)
      await reloadAfterApplied('Linked account revoked.', 'The linked account was revoked.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke linked account')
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
    <div className="cu-form-stack cu-form-stack--wide">
      <div>
        <p className="cu-section-title" style={{ marginBottom: '0.25rem' }}>
          Accounts with a conversation
        </p>
        <p className="cu-muted" style={{ fontSize: '0.875rem', margin: 0 }}>
          Telegram, Slack and Teams accounts linked to this member, each with the conversation it
          was linked in.
        </p>
      </div>

      {error ? <div className="cu-banner cu-banner--error">{error}</div> : null}

      {(legacySlackHandles.length > 0 || legacyTelegramIds.length > 0) && (
        <div className="cu-banner cu-banner--warning">
          Legacy profile Slack handles and Telegram IDs are contact metadata only. Linking an
          account now requires the channel-scoped setup for each provider.
        </div>
      )}

      <UserApprovalMediumsTable
        memberName={memberName}
        items={items}
        loading={loading}
        loadFailed={loadFailed}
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
                <TableStateRow
                  colSpan={4}
                  kind="loading"
                  message="Loading identities without a conversation…"
                />
              ) : loadFailed && identities.length === 0 ? (
                <TableStateRow
                  colSpan={4}
                  kind="error"
                  message="Could not load identities without a conversation."
                />
              ) : identities.length === 0 ? (
                <TableStateRow colSpan={4} message="No identities without a conversation." />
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

      <div>
        <p className="cu-section-title">Ended links</p>
        <TableViewport className="cu-table-wrap">
          <DataTable className="eft-table cu-table">
            <thead>
              <tr>
                <th>Medium</th>
                <th>Reason</th>
                <th>Ended</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableStateRow colSpan={3} kind="loading" message="Loading ended links…" />
              ) : loadFailed && endedIdentities.length === 0 ? (
                <TableStateRow colSpan={3} kind="error" message="Could not load ended links." />
              ) : endedIdentities.length === 0 ? (
                <TableStateRow colSpan={3} message="No ended links." />
              ) : (
                endedIdentities.map(identity => (
                  <tr key={identity.id}>
                    <td>{identity.medium}</td>
                    <td>{END_REASON_LABELS[identity.reason]}</td>
                    <td>{new Date(identity.endedAt).toLocaleString()}</td>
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
