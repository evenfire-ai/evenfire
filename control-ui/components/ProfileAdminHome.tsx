'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  DataTable,
  TableRow,
  TableStateRow,
  TableViewport,
  useTableSort,
} from '@clerum/frontend-components'
import { MEMBER_REMOVAL_ENDS } from '@constants/memberRemoval'
import { CONTROL_ROUTES } from '@constants/routes'
import {
  describeMailError,
  describeOldAccountError,
  saysPersonIsGone,
} from '@lib/administratorErrors'
import { useAdministrators } from '@lib/hooks/useAdministrators'
import { useIdentityCapabilities } from '@lib/hooks/useIdentityCapabilities'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import {
  AdminPendingInvitationListItem,
  AdminUser,
  DeleteAdminUserRequest,
  TeamListItem,
  createDeleteAdminUserRequest,
  deleteAdminTeam,
  deleteAdminUser,
  getAdminTeams,
  getAdminUserTeams,
  getProfileAdminOverview,
  resendAdminTeamInvitation,
  resendAdminUserPasswordSetupInvitation,
  revokeAdminTeamInvitation,
} from '../lib/api'
import type { DeleteCandidateTeam } from '../lib/profileAdminDelete'
import {
  describeDeleteTeamError,
  formatTeamNames,
  getSoloMemberTeamsForUser,
} from '../lib/profileAdminDelete'
import { formatTeamRole } from '../lib/teamRoles'
import { AdministratorsPanel } from './AdministratorsPanel'
import { ControlAdminsPanel } from './ControlAdminsPanel'
import { IdentityModeNotice } from './IdentityModeNotice'
import { PersonChangeDialog } from './PersonChangeDialog'
import type { PersonChangeTarget } from './PersonChangeDialog/types'
import type { ProfileAdminHomeProps, ProfileAdminTab } from './ProfileAdminHome.types'
import type { RowActionMenuItem } from './RowActionsMenu'
import { RowActionsMenu } from './RowActionsMenu'
import { SectionSearchInput } from './SectionSearchInput'
import { SetupAdministratorPrompt } from './SetupAdministratorPrompt'
import { IconShield, IconUsers } from './Sidebar/icons'
import { TabBar } from './TabBar'
import { TableHeaderRow } from './TableHeaderRow'
import type { TableHeaderColumn } from './TableHeaderRow/types'
import { TablePanelHeader } from './TablePanelHeader'
import { useToast } from './Toast'
import { IconAlertTriangle, IconRefresh, IconX } from './icons'
import { CheckboxField } from './ui'

type TeamSortKey = 'name' | 'members' | 'agents' | 'contexts'
type MemberSortKey = 'name' | 'email' | 'teams'

type PasswordMail = { label: string; sent: (email: string) => string }

const PASSWORD_MAILS = {
  invitation: { label: 'Resend invite', sent: email => `New invitation sent to ${email}.` },
  reset: {
    label: 'Send password reset',
    sent: email => `Email to reset the password sent to ${email}.`,
  },
  // Nobody knows which of the two it is, so the words are true for both.
  unknown: {
    label: 'Send password email',
    sent: email => `An email to set a password was sent to ${email}.`,
  },
} satisfies Record<string, PasswordMail>

export function ProfileAdminHome({ activeTab, highlightedAdminId = '' }: ProfileAdminHomeProps) {
  const router = useRouter()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [teams, setTeams] = useState<TeamListItem[]>([])
  const [users, setUsers] = useState<AdminUser[]>([])
  const [loaded, setLoaded] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [teamSearchInput, setTeamSearchInput] = useState('')
  const [adminSearchInput, setAdminSearchInput] = useState('')
  const [adminRefreshKey, setAdminRefreshKey] = useState(0)
  const [adminLoading, setAdminLoading] = useState(false)
  const [adminCounts, setAdminCounts] = useState({ admins: 0, invitations: 0 })
  const [filteredTeams, setFilteredTeams] = useState<TeamListItem[]>([])

  const [teamToDelete, setTeamToDelete] = useState<TeamListItem | null>(null)
  const [userToDelete, setUserToDelete] = useState<AdminUser | null>(null)
  const [deleteUserSoloTeams, setDeleteUserSoloTeams] = useState<DeleteCandidateTeam[]>([])
  const [deleteUserTeamCheckError, setDeleteUserTeamCheckError] = useState('')
  const [deleteUserTeamCheckLoading, setDeleteUserTeamCheckLoading] = useState(false)
  const [deleteEmptyTeamsWithUser, setDeleteEmptyTeamsWithUser] = useState(false)
  const [invitationToCancel, setInvitationToCancel] =
    useState<AdminPendingInvitationListItem | null>(null)
  const [deleteSubmitting, setDeleteSubmitting] = useState(false)
  const [deleteDialogError, setDeleteDialogError] = useState('')

  const [teamAgentCounts, setTeamAgentCounts] = useState<Record<string, number>>({})
  const [teamContextCounts, setTeamContextCounts] = useState<Record<string, number>>({})
  const [pendingInvitations, setPendingInvitations] = useState<AdminPendingInvitationListItem[]>([])
  const [resendingInvitationId, setResendingInvitationId] = useState<string | null>(null)
  const [resendingPasswordSetupUserId, setResendingPasswordSetupUserId] = useState<string | null>(
    null
  )
  const [revokingInvitationId, setRevokingInvitationId] = useState<string | null>(null)
  const { showToast } = useToast()
  const identity = useIdentityCapabilities()
  const mode = identity.capabilities?.identityMode
  const unified = mode === 'canonical'
  const modeUnknown = identity.failed || mode === 'unavailable'
  const administrators = useAdministrators(unified)
  const [personToChange, setPersonToChange] = useState<PersonChangeTarget | null>(null)
  const adminsBusy = unified ? administrators.loading : adminLoading
  const isInitialLoad = busy && !loaded
  const isListRefreshing = busy && loaded
  const deleteUserTeamCheckIdRef = useRef(0)
  const deleteUserRequestRef = useRef<DeleteAdminUserRequest | null>(null)
  const overviewRead = useRef<AbortController | null>(null)

  function openUserTeams(user: AdminUser) {
    router.push(CONTROL_ROUTES.usersAndTeams.userTab(user.id, 'teams'))
  }

  function memberTeamsTooltip(user: AdminUser): string {
    const teamsForUser = Array.isArray(user.teams) ? user.teams : []
    if (teamsForUser.length === 0) return 'No teams'
    return teamsForUser.map(team => `${team.name} - ${formatTeamRole(team.role)}`).join('\n')
  }

  function pendingInvitationTeamLabel(invitation: AdminPendingInvitationListItem): string {
    const invitationTeams = Array.isArray(invitation.teams) ? invitation.teams : []
    if (invitationTeams.length > 0) return invitationTeams.map(team => team.name).join(', ')
    return invitation.team_name || 'Team'
  }

  // Initialize filteredTeams when teams change
  useEffect(() => {
    setFilteredTeams(teams)
  }, [teams])

  const activeTabDescription = useMemo(() => {
    if (activeTab === 'teams') {
      return 'Teams group members who can access the Desktop App and define shared access assignments.'
    }
    if (activeTab === 'admins') {
      if (modeUnknown) return 'Admins can access Control UI.'
      return unified
        ? 'Admins are members who can also access Control UI. Their teams and agents are managed as for every member.'
        : 'Admins are operators who can access Control UI. They do not receive Desktop App access from this tab.'
    }
    return 'Members are users who can access the Desktop App.'
  }, [activeTab, unified, modeUnknown])

  const handleAdminLoadingChange = useCallback((loading: boolean) => {
    setAdminLoading(loading)
  }, [])

  async function loadData() {
    // Only the newest read counts: an older one may have begun before a change.
    overviewRead.current?.abort()
    const read = new AbortController()
    overviewRead.current = read
    setBusy(true)
    setError('')
    try {
      const overview = await getProfileAdminOverview(read.signal)
      if (read.signal.aborted) return
      const teamsList = Array.isArray(overview.teams) ? overview.teams : []
      setTeams(teamsList)
      setUsers(Array.isArray(overview.users) ? overview.users : [])
      setPendingInvitations(
        Array.isArray(overview.pendingInvitations) ? overview.pendingInvitations : []
      )
      setTeamAgentCounts(overview.teamAgentCounts || {})
      setTeamContextCounts(overview.teamContextCounts || {})
    } catch (e) {
      // The read that ended this one shows its own result.
      if (read.signal.aborted) return
      setError(e instanceof Error ? e.message : 'Failed to load data')
    } finally {
      if (!read.signal.aborted) {
        setBusy(false)
        setLoaded(true)
      }
    }
  }

  useEffect(() => {
    void loadData()
    return () => overviewRead.current?.abort()
  }, [])

  function refreshPeople() {
    administrators.reload()
    void loadData()
  }

  // Filter teams locally as user types
  useEffect(() => {
    if (teamSearchInput.trim()) {
      const filtered = teams.filter(team =>
        team.name.toLowerCase().includes(teamSearchInput.toLowerCase())
      )
      setFilteredTeams(filtered)
    } else {
      setFilteredTeams(teams)
    }
  }, [teamSearchInput, teams])

  const filteredPendingInvitations = useMemo(() => {
    const q = searchInput.trim().toLowerCase()
    if (!q) return pendingInvitations
    return pendingInvitations.filter(
      invitation =>
        invitation.email.toLowerCase().includes(q) ||
        String(invitation.team_name || '')
          .toLowerCase()
          .includes(q)
    )
  }, [pendingInvitations, searchInput])
  const showPendingInvitations =
    (busy && !loaded) || pendingInvitations.length > 0 || (Boolean(error) && !loaded)

  const visibleUsers = useMemo(() => {
    const pendingEmails = new Set(
      pendingInvitations.map(invitation => invitation.email.toLowerCase())
    )
    const q = searchInput.trim().toLowerCase()
    return users.filter(user => {
      const isPendingOnlyInvite =
        pendingEmails.has(user.email.toLowerCase()) &&
        (user.activeTeamCount || 0) === 0 &&
        !user.passwordPendingFromAcceptedInvitation
      if (isPendingOnlyInvite) return false
      if (!q) return true
      return [user.name, user.displayName, user.email]
        .filter((value): value is string => typeof value === 'string')
        .some(value => value.toLowerCase().includes(q))
    })
  }, [pendingInvitations, searchInput, users])

  const teamSort = useTableSort<TeamListItem, TeamSortKey>({
    rows: filteredTeams,
    defaultKey: 'name',
    defaultDirections: { agents: 'desc', contexts: 'desc', members: 'desc' },
    identity: team => team.id,
    accessors: {
      name: team => team.name,
      members: team => team.memberCount,
      agents: team => teamAgentCounts[team.id] ?? 0,
      contexts: team => teamContextCounts[team.id] ?? 0,
    },
  })
  const memberSort = useTableSort<AdminUser, MemberSortKey>({
    rows: visibleUsers,
    defaultKey: 'name',
    defaultDirections: { teams: 'desc' },
    identity: user => user.id,
    accessors: {
      name: user => user.displayName || user.name || user.email,
      email: user => user.email,
      teams: user => user.activeTeamCount || 0,
    },
  })

  const membersTabLabel =
    activeTab === 'users'
      ? `Members (${visibleUsers.length}${pendingInvitations.length ? `, ${pendingInvitations.length} pending` : ''})`
      : 'Members'
  const teamsTabLabel = activeTab === 'teams' ? `Teams (${teams.length})` : 'Teams'
  const teamColumns: TableHeaderColumn[] = (
    [
      { key: 'name', label: 'Name' },
      { key: 'members', label: 'Members', width: '5rem', align: 'right' },
      { key: 'agents', label: 'Agents', width: '5rem', align: 'right' },
      { key: 'contexts', label: 'Contexts', width: '5rem', align: 'right' },
      { key: 'actions', width: '4.5rem', align: 'right', ariaLabel: 'Actions' },
    ] satisfies TableHeaderColumn[]
  ).map(column =>
    column.key === 'actions'
      ? column
      : {
          ...column,
          activeDirection: teamSort.key === column.key ? teamSort.direction : null,
          defaultDirection: column.key === 'name' ? 'asc' : 'desc',
          onSort: () => teamSort.sortBy(column.key as TeamSortKey),
        }
  )
  const memberColumns: TableHeaderColumn[] = (
    [
      { key: 'name', label: 'Name' },
      { key: 'email', label: 'Email' },
      { key: 'teams', label: 'Teams', width: '7rem', align: 'right' },
      { key: 'actions', width: '4.5rem', align: 'right', ariaLabel: 'Actions' },
    ] satisfies TableHeaderColumn[]
  ).map(column =>
    column.key === 'actions'
      ? column
      : {
          ...column,
          activeDirection: memberSort.key === column.key ? memberSort.direction : null,
          defaultDirection: column.key === 'teams' ? 'desc' : 'asc',
          onSort: () => memberSort.sortBy(column.key as MemberSortKey),
        }
  )
  const shownAdminCounts = unified
    ? {
        admins: administrators.list?.admins.length ?? 0,
        invitations: administrators.list?.invitations.length ?? 0,
      }
    : adminCounts
  const adminsCounted = unified ? administrators.list !== null : !modeUnknown
  const adminsTabLabel =
    activeTab === 'admins' && adminsCounted
      ? `Admins (${shownAdminCounts.admins}${
          shownAdminCounts.invitations ? `, ${shownAdminCounts.invitations} pending` : ''
        })`
      : 'Admins'

  function openTeam(team: TeamListItem) {
    router.push(CONTROL_ROUTES.usersAndTeams.team(team.id))
  }

  function openUser(user: AdminUser) {
    router.push(CONTROL_ROUTES.usersAndTeams.user(user.id))
  }

  /**
   * What an administrator can do with the access of a member. With unified accounts the
   * list of administrators says who is one: `controlAdminId` only finds an old account
   * with the same address.
   */
  function accessActions(user: AdminUser): RowActionMenuItem[] {
    if (mode === 'legacy') {
      return [
        {
          key: 'admin',
          label: user.controlAdminId ? 'View administrator access' : 'Create administrator access',
          disabled: busy && !loaded,
          onClick: () => openAdminAccessForUser(user),
        },
        {
          key: 'delete',
          label: 'Delete member',
          danger: true,
          disabled: busy && !loaded,
          onClick: () => void openDeleteUserDialog(user),
        },
      ]
    }
    if (!administrators.list) return []
    const administrator = administrators.list.admins.find(({ id }) => id === user.id)
    const change = (kind: PersonChangeTarget['change']) => () =>
      setPersonToChange({ userId: user.id, change: kind })
    const remove = { key: 'remove', label: 'Remove', danger: true, onClick: change('remove') }
    if (!administrator) {
      return [{ key: 'promote', label: 'Make administrator', onClick: change('promote') }, remove]
    }
    const view = {
      key: 'admin',
      label: 'View administrator access',
      onClick: () =>
        router.push(CONTROL_ROUTES.usersAndTeams.admins({ highlightAdminId: administrator.id })),
    }
    return administrator.isCurrent
      ? [view]
      : [view, { key: 'demote', label: 'Demote', onClick: change('demote') }, remove]
  }

  function openAdminAccessForUser(user: AdminUser) {
    if (user.controlAdminId) {
      const searchParams = new URLSearchParams({ highlightAdminId: user.controlAdminId })
      router.push(CONTROL_ROUTES.usersAndTeams.admins(Object.fromEntries(searchParams)))
      return
    }
    const searchParams = new URLSearchParams({
      email: user.email,
      name: user.displayName || user.name || '',
      step: 'review',
      source: 'member',
    })
    router.push(CONTROL_ROUTES.usersAndTeams.newAdmin(Object.fromEntries(searchParams)))
  }

  async function resendPendingInvitation(invitation: AdminPendingInvitationListItem) {
    setResendingInvitationId(invitation.id)
    setError('')
    try {
      await resendAdminTeamInvitation(invitation.team_id, invitation.id)
      showToast(`Invitation email resent to ${invitation.email}.`, { tone: 'success' })
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to resend invitation email'
      setError(message)
      showToast(message, { tone: 'error' })
    } finally {
      setResendingInvitationId(null)
    }
  }

  async function cancelPendingInvitation() {
    if (!invitationToCancel) return
    const invitation = invitationToCancel
    setRevokingInvitationId(invitation.id)
    setDeleteSubmitting(true)
    setDeleteDialogError('')
    setError('')
    try {
      await revokeAdminTeamInvitation(invitation.team_id, invitation.id)
      setPendingInvitations(prev => prev.filter(item => item.id !== invitation.id))
      setInvitationToCancel(null)
      showToast(`Invitation cancelled for ${invitation.email}.`, { tone: 'info' })
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to cancel invitation'
      setError(message)
      setDeleteDialogError(message)
      showToast(message, { tone: 'error' })
    } finally {
      setRevokingInvitationId(null)
      setDeleteSubmitting(false)
    }
  }

  /** An administrator gets no invitation for a missing password, but the mail of a reset. */
  function passwordMailOf(user: AdminUser): PasswordMail {
    if (mode === 'legacy') return PASSWORD_MAILS.invitation
    if (!administrators.list) return PASSWORD_MAILS.unknown
    return administrators.list.admins.some(({ id }) => id === user.id)
      ? PASSWORD_MAILS.reset
      : PASSWORD_MAILS.invitation
  }

  /** The same entry in the lists of members and of administrators. */
  function passwordMailActions(user: AdminUser | undefined): RowActionMenuItem[] {
    if (!user?.passwordPendingFromAcceptedInvitation) return []
    const resending = resendingPasswordSetupUserId === user.id
    return [
      {
        key: 'resend',
        label: resending ? 'Sending…' : passwordMailOf(user).label,
        disabled: (busy && !loaded) || resending,
        onClick: () => void resendPasswordSetupInvitation(user),
      },
    ]
  }

  async function resendPasswordSetupInvitation(user: AdminUser) {
    setResendingPasswordSetupUserId(user.id)
    setError('')
    try {
      await resendAdminUserPasswordSetupInvitation(user.id)
      showToast(passwordMailOf(user).sent(user.email), { tone: 'success' })
      await loadData()
    } catch (e) {
      const message = unified
        ? describeMailError(e)
        : e instanceof Error
          ? e.message
          : 'Failed to resend invitation'
      // Before the message, because a new read takes the last one away.
      if (unified && saysPersonIsGone(e)) refreshPeople()
      setError(message)
      showToast(message, { tone: 'error' })
    } finally {
      setResendingPasswordSetupUserId(null)
    }
  }

  async function runDeleteTeam() {
    if (!teamToDelete) return
    setDeleteSubmitting(true)
    setDeleteDialogError('')
    try {
      await deleteAdminTeam(teamToDelete.id)
      setTeamToDelete(null)
      await loadData()
    } catch (e) {
      setDeleteDialogError(describeDeleteTeamError(e))
    } finally {
      setDeleteSubmitting(false)
    }
  }

  async function openDeleteUserDialog(user: AdminUser) {
    const checkId = deleteUserTeamCheckIdRef.current + 1
    deleteUserTeamCheckIdRef.current = checkId
    setDeleteDialogError('')
    setDeleteUserTeamCheckError('')
    setDeleteUserSoloTeams([])
    setDeleteEmptyTeamsWithUser(false)
    setDeleteUserTeamCheckLoading(false)
    deleteUserRequestRef.current = createDeleteAdminUserRequest()
    setUserToDelete(user)
    if ((user.activeTeamCount || 0) === 0) return

    setDeleteUserTeamCheckLoading(true)
    try {
      const [userTeamsData, teamsData] = await Promise.all([
        getAdminUserTeams(user.id),
        getAdminTeams(),
      ])
      if (deleteUserTeamCheckIdRef.current === checkId) {
        setDeleteUserSoloTeams(
          getSoloMemberTeamsForUser(userTeamsData.items || [], teamsData.items || [])
        )
      }
    } catch (e) {
      if (deleteUserTeamCheckIdRef.current === checkId) {
        setDeleteUserTeamCheckError(
          e instanceof Error ? e.message : 'Failed to check teams before deleting member'
        )
      }
    } finally {
      if (deleteUserTeamCheckIdRef.current === checkId) {
        setDeleteUserTeamCheckLoading(false)
      }
    }
  }

  async function runDeleteUser() {
    if (!userToDelete) return
    setDeleteSubmitting(true)
    setDeleteDialogError('')
    setDeleteUserTeamCheckError('')
    const teamsToDelete = deleteEmptyTeamsWithUser ? deleteUserSoloTeams : []
    try {
      await deleteAdminUser(
        userToDelete.id,
        deleteUserRequestRef.current ??
          (deleteUserRequestRef.current = createDeleteAdminUserRequest())
      )
      const teamDeleteResults = await Promise.allSettled(
        teamsToDelete.map(team => deleteAdminTeam(team.id))
      )
      const failedTeams = teamsToDelete.filter((_, index) => {
        const result = teamDeleteResults[index]
        return result?.status === 'rejected'
      })
      setUserToDelete(null)
      deleteUserRequestRef.current = null
      setDeleteUserSoloTeams([])
      setDeleteEmptyTeamsWithUser(false)
      await loadData()
      if (failedTeams.length > 0) {
        const message = `Member deleted, but ${failedTeams.length === 1 ? 'team' : 'teams'} could not be deleted: ${formatTeamNames(failedTeams)}.`
        setError(message)
        showToast(message, { tone: 'error' })
        return
      }
      showToast(
        teamsToDelete.length > 0
          ? `Member and ${teamsToDelete.length === 1 ? 'empty team' : 'empty teams'} deleted.`
          : 'Member deleted.',
        { tone: 'success' }
      )
    } catch (e) {
      if (saysIdentityCapabilitiesChanged(e)) identity.reload()
      setDeleteDialogError(describeOldAccountError(e, 'Failed to delete member'))
    } finally {
      setDeleteSubmitting(false)
    }
  }

  return (
    <>
      <div className="cu-card cu-card--viewport-fill" style={{ marginBottom: '1.25rem' }}>
        <TablePanelHeader
          title={
            <>
              <IconUsers />
              Users & Teams
            </>
          }
          subtitle="Members and teams grant Desktop App access. Admins grant Control UI access."
          primaryAction={
            activeTab === 'admins' ? (
              <button
                type="button"
                className="cu-btn cu-btn--primary cu-btn--sm"
                onClick={() => router.push(CONTROL_ROUTES.usersAndTeams.newAdmin())}
                disabled={adminsBusy || (mode !== 'legacy' && !unified)}
              >
                Invite admin
              </button>
            ) : activeTab === 'teams' ? (
              <button
                type="button"
                className="cu-btn cu-btn--primary cu-btn--sm"
                onClick={() => router.push(CONTROL_ROUTES.usersAndTeams.newTeam)}
                disabled={busy && !loaded}
              >
                Create team
              </button>
            ) : (
              <button
                type="button"
                className="cu-btn cu-btn--primary cu-btn--sm"
                onClick={() => router.push(CONTROL_ROUTES.usersAndTeams.newUser())}
                disabled={busy && !loaded}
              >
                Create member
              </button>
            )
          }
          refreshAction={
            activeTab === 'admins' ? (
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--toolbar"
                onClick={() =>
                  unified ? administrators.reload() : setAdminRefreshKey(key => key + 1)
                }
                disabled={adminsBusy}
                aria-label={adminsBusy ? 'Refreshing admins...' : 'Reload admins'}
              >
                <IconRefresh
                  className={adminsBusy ? 'cu-spin' : undefined}
                  width={18}
                  height={18}
                />
              </button>
            ) : (
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--toolbar"
                onClick={() => void loadData()}
                disabled={busy}
                aria-label={
                  isListRefreshing ? 'Refreshing users and teams...' : 'Reload users and teams'
                }
              >
                <IconRefresh
                  className={isListRefreshing ? 'cu-spin' : undefined}
                  width={18}
                  height={18}
                />
              </button>
            )
          }
          search={
            <SectionSearchInput
              value={
                activeTab === 'admins'
                  ? adminSearchInput
                  : activeTab === 'teams'
                    ? teamSearchInput
                    : searchInput
              }
              onChange={value => {
                if (activeTab === 'admins') {
                  setAdminSearchInput(value)
                  return
                }
                if (activeTab === 'teams') {
                  setTeamSearchInput(value)
                  return
                }
                setSearchInput(value)
              }}
              placeholder={
                activeTab === 'admins'
                  ? 'Search admins'
                  : activeTab === 'teams'
                    ? 'Search teams'
                    : 'Search members'
              }
              ariaLabel={
                activeTab === 'admins'
                  ? 'Search admins'
                  : activeTab === 'teams'
                    ? 'Search teams'
                    : 'Search members'
              }
              disabled={
                activeTab === 'admins'
                  ? unified
                    ? administrators.loading && !administrators.list
                    : adminLoading
                  : isInitialLoad
              }
            />
          }
        />
        <div className="cu-card__body">
          <TabBar<ProfileAdminTab>
            ariaLabel="Users and teams sections"
            activeValue={activeTab}
            className="cu-tabs--flush-top"
            options={[
              {
                value: 'users',
                href: CONTROL_ROUTES.usersAndTeams.users,
                label: membersTabLabel,
                disabled: busy && !loaded,
              },
              {
                value: 'teams',
                href: CONTROL_ROUTES.usersAndTeams.teams,
                label: teamsTabLabel,
                disabled: busy && !loaded,
              },
              {
                value: 'admins',
                href: CONTROL_ROUTES.usersAndTeams.admins(),
                label: adminsTabLabel,
                disabled: false,
              },
            ]}
          />
          <p className="cu-muted-note--compact cu-profile-admin-tab-description">
            {activeTabDescription}
          </p>

          <SetupAdministratorPrompt
            administrators={administrators.list?.admins ?? []}
            onChoose={setPersonToChange}
          />

          {activeTab === 'admins' ? (
            unified ? (
              <AdministratorsPanel
                administrators={administrators}
                highlightedAdminId={highlightedAdminId}
                searchInput={adminSearchInput}
                onChoose={setPersonToChange}
                passwordMailActions={userId =>
                  passwordMailActions(users.find(({ id }) => id === userId))
                }
                onModeChanged={identity.reload}
              />
            ) : mode === 'legacy' ? (
              <ControlAdminsPanel
                highlightedAdminId={highlightedAdminId}
                searchInput={adminSearchInput}
                refreshKey={adminRefreshKey}
                onCountsChange={setAdminCounts}
                onLoadingChange={handleAdminLoadingChange}
                onModeChanged={identity.reload}
              />
            ) : (
              <IdentityModeNotice identity={identity} />
            )
          ) : activeTab === 'teams' ? (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table cu-table--profile cu-table--header-band">
                <thead>
                  <TableHeaderRow columns={teamColumns} />
                </thead>
                <tbody>
                  {busy && !loaded ? (
                    <TableStateRow
                      colSpan={teamColumns.length}
                      kind="loading"
                      message="Loading teams…"
                    />
                  ) : error && filteredTeams.length === 0 ? (
                    <TableStateRow colSpan={teamColumns.length} kind="error" message={error} />
                  ) : filteredTeams.length === 0 ? (
                    <TableStateRow
                      colSpan={teamColumns.length}
                      message={
                        teamSearchInput.trim() ? 'No teams match this search.' : 'No teams yet.'
                      }
                    />
                  ) : (
                    teamSort.sortedRows.map(team => (
                      <TableRow
                        key={team.id}
                        className="cu-table__row cu-table__row--clickable"
                        onNavigate={() => openTeam(team)}
                        aria-label={`Open team ${team.name}`}
                      >
                        <td>
                          <button
                            type="button"
                            className="cu-link"
                            onClick={event => {
                              event.stopPropagation()
                              openTeam(team)
                            }}
                            onKeyDown={event => event.stopPropagation()}
                          >
                            {team.name}
                          </button>
                        </td>
                        <td
                          style={{
                            fontVariantNumeric: 'tabular-nums',
                            color: 'var(--cu-text-muted)',
                            textAlign: 'right',
                          }}
                        >
                          {team.memberCount}
                        </td>
                        <td
                          style={{
                            fontVariantNumeric: 'tabular-nums',
                            color: 'var(--cu-text-muted)',
                            textAlign: 'right',
                          }}
                        >
                          {teamAgentCounts[team.id] ?? 0}
                        </td>
                        <td
                          style={{
                            fontVariantNumeric: 'tabular-nums',
                            color: 'var(--cu-text-muted)',
                            textAlign: 'right',
                          }}
                        >
                          {teamContextCounts[team.id] ?? 0}
                        </td>
                        <td className="cu-table__cell-actions">
                          <RowActionsMenu
                            ariaLabel={`Actions for team ${team.name}`}
                            horizontalTrigger
                            actions={[
                              {
                                key: 'view',
                                label: 'View team details',
                                onClick: () => openTeam(team),
                              },
                              {
                                key: 'delete',
                                label: 'Delete',
                                danger: true,
                                disabled: busy && !loaded,
                                onClick: () => {
                                  setDeleteDialogError('')
                                  setTeamToDelete(team)
                                },
                              },
                            ]}
                          />
                        </td>
                      </TableRow>
                    ))
                  )}
                </tbody>
              </DataTable>
            </TableViewport>
          ) : (
            <>
              {modeUnknown ? <IdentityModeNotice identity={identity} /> : null}
              {administrators.error ? (
                <div className="cu-banner cu-banner--error">{administrators.error}</div>
              ) : null}
              {showPendingInvitations ? (
                <div className="cu-profile-section">
                  <p className="cu-profile-section__label">Pending invitations</p>
                  <TableViewport className="cu-table-wrap">
                    <DataTable className="eft-table cu-table cu-table--profile cu-table--header-band">
                      <thead>
                        <tr>
                          <th>Team</th>
                          <th>Email</th>
                          <th className="cu-table__col-role">Role</th>
                          <th className="cu-table__col-date">Invited</th>
                          <th className="cu-table__col-actions" aria-label="Actions" />
                        </tr>
                      </thead>
                      <tbody>
                        {busy && !loaded ? (
                          <TableStateRow
                            colSpan={5}
                            kind="loading"
                            message="Loading pending invitations…"
                          />
                        ) : error && filteredPendingInvitations.length === 0 ? (
                          <TableStateRow colSpan={5} kind="error" message={error} />
                        ) : filteredPendingInvitations.length === 0 ? (
                          <TableStateRow
                            colSpan={5}
                            message={
                              searchInput.trim()
                                ? 'No pending invitations match this search.'
                                : 'No pending invitations.'
                            }
                          />
                        ) : (
                          filteredPendingInvitations.map(invitation => (
                            <tr key={invitation.id}>
                              <td>
                                {invitation.team_id ? (
                                  <button
                                    type="button"
                                    className="cu-link"
                                    onClick={() =>
                                      router.push(
                                        CONTROL_ROUTES.usersAndTeams.team(invitation.team_id)
                                      )
                                    }
                                  >
                                    {pendingInvitationTeamLabel(invitation)}
                                  </button>
                                ) : (
                                  <span className="cu-muted">No team</span>
                                )}
                              </td>
                              <td className="cu-table__cell-soft">{invitation.email}</td>
                              <td>{formatTeamRole(invitation.role)}</td>
                              <td className="cu-table__cell-muted">
                                {new Date(invitation.created_at).toLocaleString()}
                              </td>
                              <td className="cu-table__cell-actions">
                                <RowActionsMenu
                                  ariaLabel={`Actions for invitation to ${invitation.email}`}
                                  horizontalTrigger
                                  actions={[
                                    {
                                      key: 'resend',
                                      label:
                                        resendingInvitationId === invitation.id
                                          ? 'Sending…'
                                          : 'Resend',
                                      disabled:
                                        (busy && !loaded) ||
                                        resendingInvitationId === invitation.id,
                                      onClick: () => void resendPendingInvitation(invitation),
                                    },
                                    {
                                      key: 'cancel',
                                      label:
                                        revokingInvitationId === invitation.id
                                          ? 'Cancelling…'
                                          : 'Cancel',
                                      danger: true,
                                      disabled:
                                        (busy && !loaded) || revokingInvitationId === invitation.id,
                                      onClick: () => {
                                        setDeleteDialogError('')
                                        setInvitationToCancel(invitation)
                                      },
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
              ) : null}
              <TableViewport className="cu-table-wrap">
                <DataTable className="eft-table cu-table cu-table--profile cu-table--header-band">
                  <thead>
                    <TableHeaderRow columns={memberColumns} />
                  </thead>
                  <tbody>
                    {busy && !loaded ? (
                      <TableStateRow
                        colSpan={memberColumns.length}
                        kind="loading"
                        message="Loading members…"
                      />
                    ) : error && visibleUsers.length === 0 ? (
                      <TableStateRow colSpan={memberColumns.length} kind="error" message={error} />
                    ) : visibleUsers.length === 0 ? (
                      <TableStateRow
                        colSpan={memberColumns.length}
                        message={
                          searchInput.trim()
                            ? 'No registered members match this search.'
                            : 'No registered members yet.'
                        }
                      />
                    ) : (
                      memberSort.sortedRows.map(user => (
                        <TableRow
                          key={user.id}
                          className="cu-table__row cu-table__row--clickable"
                          onNavigate={() => openUser(user)}
                          aria-label={`Open member ${user.name || user.email}`}
                        >
                          <td>
                            <button
                              type="button"
                              className="cu-link"
                              onClick={event => {
                                event.stopPropagation()
                                openUser(user)
                              }}
                              onKeyDown={event => event.stopPropagation()}
                            >
                              {user.name || '—'}
                            </button>
                          </td>
                          <td className="cu-table__cell-soft">
                            <span className="cu-member-email">
                              <span>{user.email}</span>
                              {user.passwordPendingFromAcceptedInvitation ? (
                                <span
                                  className="cu-member-email__alert"
                                  title="Invitation accepted, but this user still needs to set a password."
                                  aria-label="Invitation accepted, password setup pending"
                                >
                                  <IconAlertTriangle width={14} height={14} />
                                </span>
                              ) : null}
                            </span>
                          </td>
                          <td className="cu-table__cell-numeric">
                            <button
                              type="button"
                              className="cu-link cu-link--sm"
                              title={memberTeamsTooltip(user)}
                              onClick={() => openUserTeams(user)}
                              aria-label={`Open teams for ${user.name || user.email}`}
                            >
                              {user.activeTeamCount}
                            </button>
                          </td>
                          <td className="cu-table__cell-actions">
                            <RowActionsMenu
                              ariaLabel={`Actions for member ${user.name || user.email}`}
                              horizontalTrigger
                              actions={[
                                {
                                  key: 'view',
                                  label: 'View member details',
                                  onClick: () => openUser(user),
                                },
                                ...passwordMailActions(user),
                                ...accessActions(user),
                              ]}
                            />
                          </td>
                        </TableRow>
                      ))
                    )}
                  </tbody>
                </DataTable>
              </TableViewport>
            </>
          )}
          {error ? (
            <div className="cu-banner cu-banner--error" style={{ marginTop: '1rem' }}>
              {error}
            </div>
          ) : null}
        </div>
      </div>

      {invitationToCancel && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '1rem',
          }}
          role="presentation"
          onClick={e => {
            if (e.target === e.currentTarget && !deleteSubmitting) setInvitationToCancel(null)
          }}
        >
          <div
            className="cu-modal-panel"
            style={{ width: 'min(28rem, 96vw)' }}
            role="alertdialog"
            aria-labelledby="cancel-invitation-title"
            onClick={e => e.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <strong id="cancel-invitation-title" style={{ fontSize: '1rem', lineHeight: 1.35 }}>
                Cancel invitation?
              </strong>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setInvitationToCancel(null)}
                disabled={deleteSubmitting}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-muted" style={{ fontSize: '0.875rem', margin: '0 0 1rem' }}>
              Cancel the invitation to <strong>{invitationToCancel.email}</strong>
              {invitationToCancel.team_name ? (
                <>
                  {' '}
                  for team <strong>{invitationToCancel.team_name}</strong>
                </>
              ) : null}
              . The link in their email will stop working.
            </p>
            {deleteDialogError ? (
              <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
                {deleteDialogError}
              </div>
            ) : null}
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setInvitationToCancel(null)}
                disabled={deleteSubmitting}
              >
                Keep invitation
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--danger cu-btn--sm"
                onClick={() => void cancelPendingInvitation()}
                disabled={deleteSubmitting}
              >
                {deleteSubmitting ? 'Cancelling…' : 'Cancel invitation'}
              </button>
            </div>
          </div>
        </div>
      )}

      {teamToDelete && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '1rem',
          }}
          role="presentation"
          onClick={e => {
            if (e.target === e.currentTarget && !deleteSubmitting) setTeamToDelete(null)
          }}
        >
          <div
            className="cu-modal-panel"
            style={{ width: 'min(28rem, 96vw)' }}
            role="alertdialog"
            aria-labelledby="delete-team-title"
            onClick={e => e.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <strong id="delete-team-title" style={{ fontSize: '1rem', lineHeight: 1.35 }}>
                Delete team?
              </strong>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setTeamToDelete(null)}
                disabled={deleteSubmitting}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-muted" style={{ fontSize: '0.875rem', margin: '0 0 1rem' }}>
              Permanently delete <strong>{teamToDelete.name}</strong> with its pending invitations
              and team context/agent mappings. This cannot be undone. Only a team with no active
              members can be deleted, and a team referenced by workflow audit history is kept.
            </p>
            {deleteDialogError ? (
              <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
                {deleteDialogError}
              </div>
            ) : null}
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setTeamToDelete(null)}
                disabled={deleteSubmitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                style={{ background: 'var(--cu-danger)', borderColor: 'var(--cu-danger)' }}
                onClick={() => void runDeleteTeam()}
                disabled={deleteSubmitting}
              >
                {deleteSubmitting ? 'Deleting…' : 'Delete team'}
              </button>
            </div>
          </div>
        </div>
      )}

      {userToDelete && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '1rem',
          }}
          role="presentation"
          onClick={e => {
            if (e.target === e.currentTarget && !deleteSubmitting) setUserToDelete(null)
          }}
        >
          <div
            className="cu-modal-panel"
            style={{ width: 'min(28rem, 96vw)' }}
            role="alertdialog"
            aria-labelledby="delete-user-title"
            onClick={e => e.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <strong id="delete-user-title" style={{ fontSize: '1rem', lineHeight: 1.35 }}>
                Delete member account?
              </strong>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setUserToDelete(null)}
                disabled={deleteSubmitting}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-muted" style={{ fontSize: '0.875rem', margin: '0 0 1rem' }}>
              Permanently delete{' '}
              <strong>{userToDelete.displayName || userToDelete.name || userToDelete.email}</strong>{' '}
              ({userToDelete.email}
              ). This ends their {MEMBER_REMOVAL_ENDS}.
            </p>
            {deleteUserTeamCheckLoading ? (
              <p className="cu-muted" style={{ fontSize: '0.875rem', margin: '0 0 1rem' }}>
                Checking team memberships...
              </p>
            ) : null}
            {deleteUserTeamCheckError ? (
              <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
                {deleteUserTeamCheckError}
              </div>
            ) : null}
            {!deleteUserTeamCheckLoading && deleteUserSoloTeams.length > 0 ? (
              <div style={{ marginBottom: '1rem' }}>
                <CheckboxField
                  checked={deleteEmptyTeamsWithUser}
                  disabled={deleteSubmitting}
                  label="Delete empty teams too"
                  description={`Also delete ${deleteUserSoloTeams.length === 1 ? 'this team' : 'these teams'} after the account is removed: ${formatTeamNames(deleteUserSoloTeams)}.`}
                  onChange={event => setDeleteEmptyTeamsWithUser(event.currentTarget.checked)}
                />
              </div>
            ) : null}
            {deleteDialogError ? (
              <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
                {deleteDialogError}
              </div>
            ) : null}
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setUserToDelete(null)}
                disabled={deleteSubmitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                style={{ background: 'var(--cu-danger)', borderColor: 'var(--cu-danger)' }}
                onClick={() => void runDeleteUser()}
                disabled={deleteSubmitting || deleteUserTeamCheckLoading}
              >
                {deleteSubmitting ? 'Deleting…' : 'Delete account'}
              </button>
            </div>
          </div>
        </div>
      )}
      <PersonChangeDialog
        target={personToChange}
        onClose={() => setPersonToChange(null)}
        onChanged={refreshPeople}
        onOutdated={refreshPeople}
        onModeChanged={identity.reload}
      />
    </>
  )
}
