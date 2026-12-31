'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  DataTable,
  TableRow,
  TableStateRow,
  TableViewport,
  useTableSort,
} from '@clerum/frontend-components'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { OperatorLinkDialog } from '@components/OperatorLinkDialog'
import type { OperatorLinkTarget } from '@components/OperatorLinkDialog/types'
import { OperatorLinkStatus } from '@components/OperatorLinkStatus'
import { RowActionsMenu } from '@components/RowActionsMenu'
import type { RowActionMenuItem } from '@components/RowActionsMenu/types'
import { TableHeaderRow } from '@components/TableHeaderRow'
import type { TableHeaderColumn } from '@components/TableHeaderRow/types'
import { useToast } from '@components/Toast'
import { CONTROL_ROUTES } from '@constants/routes'
import { ONBOARDING_MAIL_NOT_SUPPORTED, describeAdministratorError } from '@lib/administratorErrors'
import type { Administrator, AdministratorInvitation } from '@lib/administrators.types'
import { cancelControlAdminInvitation, isSilentApiError } from '@lib/api'
import { onboardingMailSent, useOnboardingMail } from '@lib/hooks/useOnboardingMail'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import type { AdministratorsPanelProps } from './types'

type InvitationSortKey = 'email' | 'status' | 'invitedBy' | 'expires' | 'created'
type AdministratorSortKey = 'name' | 'email' | 'created' | 'link'

const INVITATION_COLUMNS: { key: InvitationSortKey; label: string }[] = [
  { key: 'email', label: 'Pending invitation' },
  { key: 'status', label: 'Status' },
  { key: 'invitedBy', label: 'Invited by' },
  { key: 'expires', label: 'Expires' },
  { key: 'created', label: 'Created' },
]

const ADMINISTRATOR_COLUMNS: { key: AdministratorSortKey; label: string }[] = [
  { key: 'name', label: 'Name' },
  { key: 'email', label: 'Email' },
  { key: 'created', label: 'Account created' },
  { key: 'link', label: 'Desktop EvenDrive access' },
]

const ACTIONS_COLUMN: TableHeaderColumn = {
  key: 'actions',
  width: '4.5rem',
  align: 'right',
  ariaLabel: 'Actions',
}

const NO_ADMINISTRATORS: Administrator[] = []
const NO_INVITATIONS: AdministratorInvitation[] = []

const formatDate = (value: string) => new Date(value).toLocaleString()

const invitationStatus = ({ status }: AdministratorInvitation) =>
  status === 'opened' ? 'Link opened' : 'Pending'

/** The administrators of unified accounts: member accounts that also administer. */
export function AdministratorsPanel({
  administrators,
  highlightedAdminId = '',
  searchInput = '',
  onChoose,
  passwordMailActions,
  onModeChanged,
}: AdministratorsPanelProps) {
  const router = useRouter()
  const { confirm, confirmDialog } = useConfirmDialog()
  const { showToast } = useToast()
  const [cancelling, setCancelling] = useState<string | null>(null)
  const [cancelError, setCancelError] = useState('')
  const [linkTarget, setLinkTarget] = useState<OperatorLinkTarget | null>(null)
  const { list, error, loading, reload } = administrators
  const onboardingMail = useOnboardingMail(failure => {
    if ((failure as { code?: unknown } | null)?.code === 'target_changed') reload()
    if (saysIdentityCapabilitiesChanged(failure)) onModeChanged()
  })
  const admins = list?.admins ?? NO_ADMINISTRATORS
  const invitations = list?.invitations ?? NO_INVITATIONS
  const search = searchInput.trim().toLowerCase()

  const visibleAdmins = useMemo(
    () =>
      admins.filter(({ name, email }) => `${name ?? ''}\n${email}`.toLowerCase().includes(search)),
    [admins, search]
  )
  const visibleInvitations = useMemo(
    () => invitations.filter(({ email }) => email.toLowerCase().includes(search)),
    [invitations, search]
  )
  const adminSort = useTableSort<Administrator, AdministratorSortKey>({
    rows: visibleAdmins,
    defaultKey: 'name',
    identity: admin => admin.id,
    accessors: {
      name: admin => admin.name || admin.email,
      email: admin => admin.email,
      created: admin => admin.createdAt,
      link: admin => admin.gfsOperatorLinkStatus,
    },
  })
  const invitationSort = useTableSort<AdministratorInvitation, InvitationSortKey>({
    rows: visibleInvitations,
    defaultKey: 'email',
    identity: invitation => invitation.id,
    accessors: {
      email: invitation => invitation.email,
      status: invitationStatus,
      invitedBy: invitation => invitation.invitedBy.displayName,
      expires: invitation => invitation.expiresAt,
      created: invitation => invitation.createdAt,
    },
  })
  const adminColumns: TableHeaderColumn[] = [
    ...ADMINISTRATOR_COLUMNS.map(({ key, label }) => ({
      key,
      label,
      activeDirection: adminSort.key === key ? adminSort.direction : null,
      onSort: () => adminSort.sortBy(key),
    })),
    ACTIONS_COLUMN,
  ]
  const invitationColumns: TableHeaderColumn[] = [
    ...INVITATION_COLUMNS.map(({ key, label }) => ({
      key,
      label,
      activeDirection: invitationSort.key === key ? invitationSort.direction : null,
      onSort: () => invitationSort.sortBy(key),
    })),
    ACTIONS_COLUMN,
  ]

  async function cancelInvitation(invitation: AdministratorInvitation) {
    const agreed = await confirm({
      title: 'Cancel admin invitation',
      message: `Cancel the pending admin invitation for ${invitation.email}? The emailed link will stop working.`,
      confirmLabel: 'Cancel invitation',
      tone: 'danger',
    })
    if (!agreed) return
    setCancelling(invitation.id)
    setCancelError('')
    try {
      await cancelControlAdminInvitation(invitation.id)
      showToast(`Admin invitation for ${invitation.email} canceled.`, { tone: 'success' })
      reload()
    } catch (failure) {
      if (!isSilentApiError(failure)) setCancelError(describeAdministratorError(failure))
      if (saysIdentityCapabilitiesChanged(failure)) onModeChanged()
    } finally {
      setCancelling(null)
    }
  }

  async function sendOnboardingMail(admin: Administrator) {
    const passwordFirst =
      passwordMailActions(admin.id).length > 0
        ? ' They have no password yet, so send them the password reset first.'
        : ''
    const agreed = await confirm({
      title: `Send ${admin.name || admin.email} an email?`,
      message: `${admin.email} gets an email that says that they are an administrator and leads to the sign-in. It is no invitation and sets no password.${passwordFirst}`,
      confirmLabel: 'Send email',
    })
    if (!agreed) return
    const { id: userId, adminGeneration: generation, email } = admin
    if (await onboardingMail.send({ userId, generation, email })) {
      showToast(onboardingMailSent(email), { tone: 'success' })
    }
  }

  function onboardingMailAction(admin: Administrator): RowActionMenuItem {
    const notSupported = onboardingMail.failure?.code === ONBOARDING_MAIL_NOT_SUPPORTED
    return {
      key: 'onboarding-mail',
      label: onboardingMail.sendingTo === admin.id ? 'Sending…' : 'Send email about admin access',
      disabled: notSupported || onboardingMail.sendingTo !== null,
      disabledReason: notSupported
        ? 'The service that sends the emails has to be updated first.'
        : undefined,
      onClick: () => void sendOnboardingMail(admin),
    }
  }

  // Its text calls them an administrator, which may end on this page.
  const mailFailure =
    onboardingMail.failure?.code === 'target_changed' ||
    admins.some(({ id }) => id === onboardingMail.failure?.target.userId)
      ? onboardingMail.failure
      : null
  const showInvitations = !list || invitations.length > 0
  const failedToLoad = !list && !loading && Boolean(error)
  return (
    <div className="cu-profile-section">
      {cancelError ? <div className="cu-banner cu-banner--error">{cancelError}</div> : null}
      {mailFailure ? (
        <div className="cu-banner cu-banner--error" role="alert">
          <strong>{mailFailure.target.email}</strong>: {mailFailure.text}
        </div>
      ) : null}
      {list && error ? <div className="cu-banner cu-banner--error">{error}</div> : null}
      {showInvitations ? (
        <TableViewport className="cu-table-wrap cu-table-wrap--border-top">
          <DataTable className="eft-table cu-table cu-table--header-band">
            <thead>
              <TableHeaderRow columns={invitationColumns} />
            </thead>
            <tbody>
              {failedToLoad ? (
                <TableStateRow colSpan={invitationColumns.length} kind="error" message={error} />
              ) : !list ? (
                <TableStateRow
                  colSpan={invitationColumns.length}
                  kind="loading"
                  message="Loading invitations…"
                />
              ) : visibleInvitations.length === 0 ? (
                <TableStateRow
                  colSpan={invitationColumns.length}
                  message="No pending invitations match this search."
                />
              ) : (
                invitationSort.sortedRows.map(invitation => (
                  <tr key={invitation.id}>
                    <td>{invitation.email}</td>
                    <td>{invitationStatus(invitation)}</td>
                    <td>{invitation.invitedBy.displayName}</td>
                    <td>{formatDate(invitation.expiresAt)}</td>
                    <td>{formatDate(invitation.createdAt)}</td>
                    <td className="cu-table__cell-actions">
                      <RowActionsMenu
                        ariaLabel={`Actions for invitation ${invitation.email}`}
                        actions={[
                          {
                            key: 'cancel',
                            label:
                              cancelling === invitation.id ? 'Canceling…' : 'Cancel invitation',
                            disabled: cancelling === invitation.id,
                            onClick: () => void cancelInvitation(invitation),
                            danger: true,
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
      ) : null}
      <TableViewport
        className={`cu-table-wrap cu-table-wrap--border-top${
          showInvitations ? ' cu-table-wrap--section-gap' : ''
        }`}
      >
        <DataTable className="eft-table cu-table cu-table--header-band">
          <thead>
            <TableHeaderRow columns={adminColumns} />
          </thead>
          <tbody>
            {failedToLoad ? (
              <TableStateRow colSpan={adminColumns.length} kind="error" message={error} />
            ) : !list ? (
              <TableStateRow
                colSpan={adminColumns.length}
                kind="loading"
                message="Loading administrators…"
              />
            ) : visibleAdmins.length === 0 ? (
              <TableStateRow
                colSpan={adminColumns.length}
                message={search ? 'No admins match this search.' : 'No admins found.'}
              />
            ) : (
              adminSort.sortedRows.map(admin => {
                const label = admin.name || admin.email
                const openMember = () => router.push(CONTROL_ROUTES.usersAndTeams.user(admin.id))
                return (
                  <TableRow
                    key={admin.id}
                    className="cu-table__row cu-table__row--clickable"
                    onNavigate={openMember}
                    aria-label={`Open member ${label}`}
                    data-highlighted={admin.id === highlightedAdminId ? 'true' : undefined}
                  >
                    <td>
                      <button
                        type="button"
                        className="cu-link"
                        onClick={event => {
                          event.stopPropagation()
                          openMember()
                        }}
                        onKeyDown={event => event.stopPropagation()}
                      >
                        {admin.name || '—'}
                      </button>
                      {admin.isCurrent ? (
                        <>
                          {' '}
                          <span className="cu-px-badge cu-px-badge--info">You</span>
                        </>
                      ) : null}
                    </td>
                    <td className="cu-table__cell-soft">{admin.email}</td>
                    <td className="cu-table__cell-muted">{formatDate(admin.createdAt)}</td>
                    <td>
                      <OperatorLinkStatus administrator={admin} administrators={admins} />
                    </td>
                    <td className="cu-table__cell-actions">
                      <RowActionsMenu
                        ariaLabel={`Actions for ${label}`}
                        actions={[
                          { key: 'view', label: 'View member details', onClick: openMember },
                          ...(admin.gfsOperatorLinkStatus === 'active'
                            ? [
                                {
                                  key: 'revoke-gfs',
                                  label: 'Revoke EvenDrive',
                                  onClick: () =>
                                    setLinkTarget({ administrator: admin, change: 'revoke' }),
                                  danger: true,
                                },
                              ]
                            : []),
                          ...(admin.gfsOperatorLinkStatus === 'revoked'
                            ? [
                                {
                                  key: 'reactivate-gfs',
                                  label: 'Reactivate EvenDrive',
                                  onClick: () =>
                                    setLinkTarget({ administrator: admin, change: 'reactivate' }),
                                },
                              ]
                            : []),
                          // Nobody demotes or removes themselves, control-api refuses it too.
                          ...(admin.isCurrent
                            ? []
                            : [
                                ...passwordMailActions(admin.id),
                                onboardingMailAction(admin),
                                {
                                  key: 'demote',
                                  label: 'Demote',
                                  onClick: () => onChoose({ userId: admin.id, change: 'demote' }),
                                },
                                {
                                  key: 'remove',
                                  label: 'Remove',
                                  onClick: () => onChoose({ userId: admin.id, change: 'remove' }),
                                  danger: true,
                                },
                              ]),
                        ]}
                      />
                    </td>
                  </TableRow>
                )
              })
            )}
          </tbody>
        </DataTable>
      </TableViewport>
      <OperatorLinkDialog
        target={linkTarget}
        administrators={admins}
        onClose={() => setLinkTarget(null)}
        onChanged={reload}
        onModeChanged={onModeChanged}
      />
      {confirmDialog}
    </div>
  )
}
