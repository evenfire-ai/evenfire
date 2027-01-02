'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import {
  DataTable,
  RowActionMenu,
  TableHeaderCell,
  TableViewport,
} from '@clerum/frontend-components'
import { Button } from '@components/Button'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { useProfileAccess } from '@components/ProfileAccessContext'
import { ProfileBodySkeleton } from '@components/ProfileBodySkeleton'
import { ProfileShell } from '@components/ProfileShell'
import { useToast } from '@components/Toast'
import { IconRefresh, IconSlack, IconTelegram } from '@components/icons'
import { PROFILE_ROUTES } from '@constants/routes'
import { isSilentApiError } from '@lib/api'
import {
  activeApprovalAccounts,
  disconnectWorkflowApprovalMedium,
  listWorkflowApprovalMediumsAndIdentities,
  providerLabel as mediumLabel,
  removeWorkflowApprovalMediumIdentity,
} from '@lib/approvalChannels'
import type {
  WorkflowApprovalMediumAccount,
  WorkflowApprovalMediumIdentity,
} from '@/app/types/approvalChannels'
import { TelegramVerificationPanel } from './TelegramVerificationPanel'
import { PROFILE_SOCIAL_CHANNEL_TABS } from './constants'
import type { SocialChannelTabKey } from './types'

type LoadState = 'loading' | 'ready' | 'error'

const SOCIAL_TAB_ICONS: Partial<Record<SocialChannelTabKey, ReactNode>> = {
  slack: <IconSlack width={14} height={14} />,
  teams: <Image src="/brand/teams.svg" alt="" width={14} height={14} aria-hidden="true" />,
  telegram: <IconTelegram width={14} height={14} />,
}

export function ChannelsContent({ activeChannel }: { activeChannel: SocialChannelTabKey }) {
  const { approvalTargets: targets, refreshApprovalTargets } = useProfileAccess()
  const { showToast } = useToast()
  const { confirm, confirmDialog } = useConfirmDialog()
  const [accounts, setAccounts] = useState<WorkflowApprovalMediumAccount[]>([])
  const [identities, setIdentities] = useState<WorkflowApprovalMediumIdentity[]>([])
  const [state, setState] = useState<LoadState>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [connectRequestCount, setConnectRequestCount] = useState(0)

  const telegramTargets = useMemo(
    () => targets.filter(target => target.medium === 'telegram'),
    [targets]
  )
  const slackTargets = useMemo(() => targets.filter(target => target.medium === 'slack'), [targets])
  const teamsTargets = useMemo(() => targets.filter(target => target.medium === 'teams'), [targets])
  const telegramAccounts = useMemo(
    () => accounts.filter(account => account.medium === 'telegram'),
    [accounts]
  )
  const slackAccounts = useMemo(
    () => accounts.filter(account => account.medium === 'slack'),
    [accounts]
  )
  const teamsAccounts = useMemo(
    () => accounts.filter(account => account.medium === 'teams'),
    [accounts]
  )
  const visibleSocialTabs = PROFILE_SOCIAL_CHANNEL_TABS
  const currentChannel =
    visibleSocialTabs.find(tab => tab.key === activeChannel) || visibleSocialTabs[0] || null
  const currentTargets =
    currentChannel?.key === 'slack'
      ? slackTargets
      : currentChannel?.key === 'teams'
        ? teamsTargets
        : telegramTargets
  const currentIdentities = useMemo(
    () => identities.filter(identity => identity.medium === currentChannel?.key),
    [identities, currentChannel?.key]
  )
  const hasSocialAccess = visibleSocialTabs.length > 0
  const formDisabled = busy || state === 'loading'

  const applyApprovalList = useCallback(
    (next: {
      accounts: WorkflowApprovalMediumAccount[]
      identities: WorkflowApprovalMediumIdentity[]
    }): WorkflowApprovalMediumAccount[] => {
      const nextAccounts = activeApprovalAccounts(next.accounts)
      setAccounts(nextAccounts)
      setIdentities(next.identities)
      return nextAccounts
    },
    []
  )

  async function loadAll(forceAccess = false) {
    setState('loading')
    setError('')
    try {
      await Promise.all([
        refreshApprovalTargets({ force: forceAccess }),
        listWorkflowApprovalMediumsAndIdentities(),
      ]).then(([, next]) => applyApprovalList(next))
      setState('ready')
    } catch (err) {
      if (isSilentApiError(err)) return
      setState('error')
      setError(err instanceof Error ? err.message : 'Failed to load social channels')
    }
  }

  useEffect(() => {
    void loadAll()
  }, [])

  const refreshApprovalAccounts = useCallback(
    async (): Promise<WorkflowApprovalMediumAccount[]> =>
      applyApprovalList(await listWorkflowApprovalMediumsAndIdentities()),
    [applyApprovalList]
  )

  /** The change is done by now, so a failure here is only of the list and is told apart from it. */
  async function reloadAfterChange() {
    try {
      await refreshApprovalAccounts()
    } catch (err) {
      if (isSilentApiError(err)) return
      setError(err instanceof Error ? err.message : 'Failed to load social channels')
    }
  }

  async function removeApprovalMediumAccount(accountId: string, isDisconnected: boolean) {
    const account = accounts.find(item => item.id === accountId)
    const isTeamsAccount = account?.medium === 'teams'
    const providerLabel =
      account?.medium === 'slack'
        ? 'Slack'
        : account?.medium === 'teams'
          ? 'Microsoft Teams'
          : 'Telegram'
    const shouldRemove = await confirm({
      title: isDisconnected
        ? `Remove ${providerLabel} record?`
        : isTeamsAccount
          ? 'Delete Teams account?'
          : `Delete ${providerLabel} connection?`,
      message: isDisconnected
        ? `Permanently remove this disconnected ${providerLabel} verification record?`
        : isTeamsAccount
          ? 'Delete this Teams account linked to your profile? Approval requests will no longer reach you through it.'
          : `Delete this ${providerLabel} identity connection and stop using it with Evenfire?`,
      confirmLabel: isDisconnected ? 'Remove record' : 'Delete connection',
      tone: 'danger',
    })
    if (!shouldRemove) return
    setBusy(true)
    setError('')
    try {
      await disconnectWorkflowApprovalMedium(accountId)
      await reloadAfterChange()
      showToast(
        isDisconnected
          ? `Disconnected ${providerLabel} verification record removed.`
          : `${providerLabel} identity disconnected.`,
        { tone: 'success' }
      )
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `Failed to update ${providerLabel} verification`
      )
    } finally {
      setBusy(false)
    }
  }

  async function removeLinkedIdentity(identity: WorkflowApprovalMediumIdentity) {
    const label = mediumLabel(identity.medium)
    const shouldRemove = await confirm({
      title: `Remove ${label} identity?`,
      message: `Remove this linked ${label} identity and stop using it with Evenfire?`,
      confirmLabel: 'Remove identity',
      tone: 'danger',
    })
    if (!shouldRemove) return
    setBusy(true)
    setError('')
    try {
      try {
        await removeWorkflowApprovalMediumIdentity(identity.id)
      } catch (err) {
        // 404 (already ended elsewhere) and 409 (the identity has a conversation again) mean
        // the listed row is stale: reload the list, then show the removal error below. A
        // failed reload shows its own error instead.
        const status = (err as { status?: unknown } | null | undefined)?.status
        if (status === 404 || status === 409) {
          applyApprovalList(await listWorkflowApprovalMediumsAndIdentities())
        }
        throw err
      }
      await reloadAfterChange()
      showToast(`${label} identity removed.`, { tone: 'success' })
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to remove ${label} identity`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ProfileShell currentRoute="socialChannels">
      <div className="profile-page">
        <header className="header-row">
          <div>
            <h1 className="page-title">Social channels</h1>
            <div className="small-plus muted">
              {currentChannel?.key === 'teams'
                ? 'Teams accounts linked to your profile decide where approval requests reach you.'
                : 'Connect Telegram, Slack, or Teams to receive approval notifications.'}
            </div>
          </div>
          <div className="toolbar">
            <Button
              variant="secondary"
              className="cu-btn--icon cu-btn--toolbar"
              onClick={() => void loadAll(true)}
              disabled={formDisabled}
              aria-label={
                state === 'loading' ? 'Refreshing social channels' : 'Refresh social channels'
              }
            >
              <IconRefresh className={state === 'loading' ? 'cu-spin' : undefined} />
            </Button>
            {currentChannel && currentTargets.length > 0 ? (
              <Button
                onClick={() => setConnectRequestCount(count => count + 1)}
                disabled={formDisabled}
              >
                Connect {currentChannel.label}
              </Button>
            ) : null}
          </div>
        </header>

        {error && <div className="message message--error">{error}</div>}

        <section className="section">
          {hasSocialAccess ? (
            <div className="tabs" role="tablist" aria-label="Social networks">
              {visibleSocialTabs.map(tab => (
                <Link
                  key={tab.key}
                  href={PROFILE_ROUTES.channels.channel(tab.key)}
                  className={`tab-button${tab.key === currentChannel?.key ? ' is-active' : ''}`}
                  role="tab"
                  aria-selected={tab.key === currentChannel?.key}
                >
                  {SOCIAL_TAB_ICONS[tab.key]}
                  {tab.label}
                </Link>
              ))}
            </div>
          ) : null}
          {state === 'loading' ? (
            <ProfileBodySkeleton
              label="Loading social channels"
              sections={[{ title: 'Social channels', rows: 4 }]}
              showHead={false}
            />
          ) : state === 'ready' && hasSocialAccess && currentChannel ? (
            <>
              {currentChannel.key === 'telegram' ? (
                <TelegramVerificationPanel
                  targets={telegramTargets}
                  accounts={telegramAccounts}
                  disabled={formDisabled}
                  onAccountsRefresh={refreshApprovalAccounts}
                  onRemoveAccount={removeApprovalMediumAccount}
                  connectRequestCount={connectRequestCount}
                />
              ) : null}
              {currentChannel.key === 'slack' ? (
                <TelegramVerificationPanel
                  medium="slack"
                  targets={slackTargets}
                  accounts={slackAccounts}
                  disabled={formDisabled}
                  onAccountsRefresh={refreshApprovalAccounts}
                  onRemoveAccount={removeApprovalMediumAccount}
                  connectRequestCount={connectRequestCount}
                />
              ) : null}
              {currentChannel.key === 'teams' ? (
                <TelegramVerificationPanel
                  medium="teams"
                  targets={teamsTargets}
                  accounts={teamsAccounts}
                  disabled={formDisabled}
                  onAccountsRefresh={refreshApprovalAccounts}
                  onRemoveAccount={removeApprovalMediumAccount}
                  connectRequestCount={connectRequestCount}
                />
              ) : null}
              {currentIdentities.length > 0 ? (
                <div className="settings-social-channel-content">
                  <div className="settings-section-head">
                    <div>
                      <h2 className="section-title">Linked identities without a conversation</h2>
                    </div>
                  </div>
                  <TableViewport>
                    <DataTable className="eft-table eft-table--wide">
                      <thead>
                        <tr>
                          <TableHeaderCell label="Medium" />
                          {/* Microsoft calls the Teams organization a tenant; Slack calls it a workspace. */}
                          <TableHeaderCell
                            label={currentChannel?.key === 'teams' ? 'Tenant' : 'Workspace'}
                          />
                          <TableHeaderCell label="Linked" />
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {currentIdentities.map(identity => (
                          <tr key={identity.id}>
                            <td>{mediumLabel(identity.medium)}</td>
                            <td>{identity.providerWorkspaceId}</td>
                            <td>{new Date(identity.createdAt).toLocaleDateString()}</td>
                            <td className="eft-table__cell--actions">
                              <RowActionMenu
                                ariaLabel={`Actions for ${mediumLabel(identity.medium)} identity in ${identity.providerWorkspaceId}`}
                                actions={[
                                  {
                                    key: 'remove',
                                    label: 'Remove',
                                    danger: true,
                                    disabled: formDisabled,
                                    onSelect: () => void removeLinkedIdentity(identity),
                                  },
                                ]}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </TableViewport>
                </div>
              ) : null}
            </>
          ) : state === 'ready' ? (
            <p className="body-copy">No social channels are set up yet.</p>
          ) : null}
        </section>

        {confirmDialog}
      </div>
    </ProfileShell>
  )
}
