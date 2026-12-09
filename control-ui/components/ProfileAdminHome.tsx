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
import { CONTROL_ROUTES } from '@constants/routes'
import {
  AdminPendingInvitationListItem,
  AdminUser,
  DeleteAdminUserRequest,
  RemovedUser,
  TeamListItem,
  createDeleteAdminUserRequest,
  deleteAdminTeam,
  deleteAdminUser,
  getAdminTeams,
  getAdminUserTeams,
  getProfileAdminOverview,
  isSilentApiError,
  listRemovedUsers,
  resendAdminTeamInvitation,
  resendAdminUserPasswordSetupInvitation,
  revokeAdminTeamInvitation,
} from '../lib/api'
import { formatRemovedDate } from '../lib/memberRestore'
import type { DeleteCandidateTeam } from '../lib/profileAdminDelete'
import {
  describeDeleteTeamError,
  formatTeamNames,
  getSoloMemberTeamsForUser,
} from '../lib/profileAdminDelete'
import { formatTeamRole } from '../lib/teamRoles'
import { ControlAdminsPanel } from './ControlAdminsPanel'
import { FilterSelect } from './FilterSelect'
import type { ProfileAdminHomeProps, ProfileAdminTab } from './ProfileAdminHome.types'
import { RestoreMemberDialog } from './RestoreMemberDialog'
import { RowActionsMenu } from './RowActionsMenu'
import { SectionSearchInput } from './SectionSearchInput'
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
type RemovedMemberSortKey = 'name' | 'email' | 'removed'
type MemberFilter = 'active' | 'removed'

const MEMBER_FILTER_OPTIONS: Array<{ value: MemberFilter; label: string }> = [
  { value: 'active', label: 'Active' },
  { value: 'removed', label: 'Removed' },
]
// The removed list is searched on the server (it returns at most 100 rows).
const REMOVED_SEARCH_DEBOUNCE_MS = 250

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
  const [memberFilter, setMemberFilter] = useState<MemberFilter>('active')
  const [removedQuery, setRemovedQuery] = useState('')
  const [removedUsers, setRemovedUsers] = useState<RemovedUser[]>([])
  const [removedLoading, setRemovedLoading] = useState(false)
  const [removedLoaded, setRemovedLoaded] = useState(false)
  const [removedError, setRemovedError] = useState('')
  const [memberToRestore, setMemberToRestore] = useState<RemovedUser | null>(null)
  const { showToast } = useToast()
  const isInitialLoad = busy && !loaded
  const isListRefreshing = busy && loaded
  const deleteUserTeamCheckIdRef = useRef(0)
  const deleteUserRequestRef = useRef<DeleteAdminUserRequest | null>(null)
  const removedLoadGenerationRef = useRef(0)
  const showRemovedMembers = activeTab === 'users' && memberFilter === 'removed'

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
      return 'Admins are operators who can access Control UI. They do not receive Desktop App access from this tab.'
    }
    return 'Members are users who can access the Desktop App.'
  }, [activeTab])

  const handleAdminLoadingChange = useCallback((loading: boolean) => {
    setAdminLoading(loading)
  }, [])

  async function loadData() {
    setBusy(true)
    setError('')
    try {
      const overview = await getProfileAdminOverview()
      const teamsList = Array.isArray(overview.teams) ? overview.teams : []
      setTeams(teamsList)
      setUsers(Array.isArray(overview.users) ? overview.users : [])
      setPendingInvitations(
        Array.isArray(overview.pendingInvitations) ? overview.pendingInvitations : []
      )
      setTeamAgentCounts(overview.teamAgentCounts || {})
      setTeamContextCounts(overview.teamContextCounts || {})
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load data')
    } finally {
      setBusy(false)
      setLoaded(true)
    }
  }

  useEffect(() => {
    void loadData()
  }, [])

  /** Only the newest request may fill the list, so a slow older search never wins. */
  async function loadRemovedUsers(q: string) {
    const generation = ++removedLoadGenerationRef.current
    setRemovedLoading(true)
    setRemovedError('')
    try {
      const response = await listRemovedUsers(q)
      if (generation !== removedLoadGenerationRef.current) return
      setRemovedUsers(Array.isArray(response.items) ? response.items : [])
    } catch (e) {
      // A 401 already went through the session-expiry handler.
      if (generation !== removedLoadGenerationRef.current || isSilentApiError(e)) return
      setRemovedError(e instanceof Error ? e.message : 'Failed to load removed members')
    } finally {
      if (generation === removedLoadGenerationRef.current) {
        setRemovedLoading(false)
        setRemovedLoaded(true)
      }
    }
  }

  useEffect(() => {
    const handle = globalThis.setTimeout(
      () => setRemovedQuery(searchInput.trim()),
      REMOVED_SEARCH_DEBOUNCE_MS
    )
    return () => globalThis.clearTimeout(handle)
  }, [searchInput])

  useEffect(() => {
    if (showRemovedMembers) void loadRemovedUsers(removedQuery)
  }, [showRemovedMembers, removedQuery])

  function reloadUsersAndTeams() {
    void loadData()
    if (showRemovedMembers) void loadRemovedUsers(removedQuery)
  }

  function handleMemberRestored() {
    setMemberToRestore(null)
    showToast('Member restored.', { tone: 'success' })
    void loadData()
    void loadRemovedUsers(removedQuery)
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
  const removedSort = useTableSort<RemovedUser, RemovedMemberSortKey>({
    rows: removedUsers,
    defaultKey: 'removed',
    defaultDirections: { removed: 'desc' },
    identity: user => user.id,
    accessors: {
      name: user => user.displayName || user.name || user.email,
      email: user => user.email,
      removed: user => user.removedAt,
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
  const removedColumns: TableHeaderColumn[] = (
    [
      { key: 'name', label: 'Name' },
      { key: 'email', label: 'Email' },
      { key: 'removed', label: 'Status', width: '12rem' },
      { key: 'actions', width: '4.5rem', align: 'right', ariaLabel: 'Actions' },
    ] satisfies TableHeaderColumn[]
  ).map(column =>
    column.key === 'actions'
      ? column
      : {
          ...column,
          activeDirection: removedSort.key === column.key ? removedSort.direction : null,
          defaultDirection: column.key === 'removed' ? 'desc' : 'asc',
          onSort: () => removedSort.sortBy(column.key as RemovedMemberSortKey),
        }
  )
  const removedListLoading = !removedLoaded || (removedLoading && removedUsers.length === 0)
  const adminsTabLabel =
    activeTab === 'admins'
      ? `Admins (${adminCounts.admins}${
          adminCounts.invitations ? `, ${adminCounts.invitations} pending` : ''
        })`
      : 'Admins'

  function openTeam(team: TeamListItem) {
    router.push(CONTROL_ROUTES.usersAndTeams.team(team.id))
  }

  function openUser(user: AdminUser) {
    router.push(CONTROL_ROUTES.usersAndTeams.user(user.id))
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

  async function resendPasswordSetupInvitation(user: AdminUser) {
    setResendingPasswordSetupUserId(user.id)
    setError('')
    try {
      await resendAdminUserPasswordSetupInvitation(user.id)
      showToast(`New invitation sent to ${user.email}.`, { tone: 'success' })
      await loadData()
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to resend invitation'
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
          e instanceof Error ? e.message : 'Failed to check teams before removing member'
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
        const message = `Member removed, but ${failedTeams.length === 1 ? 'team' : 'teams'} could not be deleted: ${formatTeamNames(failedTeams)}.`
        setError(message)
        showToast(message, { tone: 'error' })
        return
      }
      showToast(
        teamsToDelete.length > 0
          ? `Member removed and ${teamsToDelete.length === 1 ? 'empty team' : 'empty teams'} deleted.`
          : 'Member removed.',
        { tone: 'success' }
      )
    } catch (e) {
      setDeleteDialogError(e instanceof Error ? e.message : 'Failed to remove member')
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
                disabled={adminLoading}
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
                onClick={() => setAdminRefreshKey(key => key + 1)}
                disabled={adminLoading}
                aria-label={adminLoading ? 'Refreshing admins...' : 'Reload admins'}
              >
                <IconRefresh
                  className={adminLoading ? 'cu-spin' : undefined}
                  width={18}
                  height={18}
                />
              </button>
            ) : (
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--toolbar"
                onClick={reloadUsersAndTeams}
                disabled={busy || (showRemovedMembers && removedLoading)}
                aria-label={
                  isListRefreshing || (showRemovedMembers && removedLoading)
                    ? 'Refreshing users and teams...'
                    : 'Reload users and teams'
                }
              >
                <IconRefresh
                  className={
                    isListRefreshing || (showRemovedMembers && removedLoading)
                      ? 'cu-spin'
                      : undefined
                  }
                  width={18}
                  height={18}
                />
              </button>
            )
          }
          secondaryActions={
            activeTab === 'users' ? (
              <FilterSelect
                ariaLabel="Member status"
                disabled={isInitialLoad}
                onChange={value => setMemberFilter(value === 'removed' ? 'removed' : 'active')}
                options={MEMBER_FILTER_OPTIONS}
                value={memberFilter}
              />
            ) : undefined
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
              disabled={activeTab === 'admins' ? adminLoading : isInitialLoad}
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

          {activeTab === 'admins' ? (
            <ControlAdminsPanel
              highlightedAdminId={highlightedAdminId}
              searchInput={adminSearchInput}
              refreshKey={adminRefreshKey}
              onCountsChange={setAdminCounts}
              onLoadingChange={handleAdminLoadingChange}
            />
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
          ) : showRemovedMembers ? (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table cu-table--profile cu-table--header-band">
                <thead>
                  <TableHeaderRow columns={removedColumns} />
                </thead>
                <tbody>
                  {removedListLoading ? (
                    <TableStateRow
                      colSpan={removedColumns.length}
                      kind="loading"
                      message="Loading removed members…"
                    />
                  ) : removedError && removedUsers.length === 0 ? (
                    <TableStateRow
                      colSpan={removedColumns.length}
                      kind="error"
                      message={removedError}
                    />
                  ) : removedUsers.length === 0 ? (
                    <TableStateRow
                      colSpan={removedColumns.length}
                      message={
                        removedQuery
                          ? 'No removed members match this search.'
                          : 'No removed members.'
                      }
                    />
                  ) : (
                    removedSort.sortedRows.map(user => {
                      const label = user.displayName || user.name || user.email
                      return (
                        <tr key={user.id}>
                          <td>{user.displayName || user.name || '—'}</td>
                          <td className="cu-table__cell-soft">{user.email}</td>
                          <td className="cu-table__cell-muted">
                            {`Removed on ${formatRemovedDate(user.removedAt)}`}
                          </td>
                          <td className="cu-table__cell-actions">
                            <RowActionsMenu
                              ariaLabel={`Actions for removed member ${label}`}
                              horizontalTrigger
                              actions={[
                                {
                                  key: 'restore',
                                  label: 'Restore',
                                  onClick: () => setMemberToRestore(user),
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
          ) : (
            <>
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
                                ...(user.passwordPendingFromAcceptedInvitation
                                  ? [
                                      {
                                        key: 'resend',
                                        label:
                                          resendingPasswordSetupUserId === user.id
                                            ? 'Sending…'
                                            : 'Resend invite',
                                        disabled:
                                          (busy && !loaded) ||
                                          resendingPasswordSetupUserId === user.id,
                                        onClick: () => void resendPasswordSetupInvitation(user),
                                      },
                                    ]
                                  : []),
                                {
                                  key: 'admin',
                                  label: user.controlAdminId
                                    ? 'View administrator access'
                                    : 'Create administrator access',
                                  disabled: busy && !loaded,
                                  onClick: () => openAdminAccessForUser(user),
                                },
                                {
                                  key: 'delete',
                                  label: 'Remove member',
                                  danger: true,
                                  disabled: busy && !loaded,
                                  onClick: () => void openDeleteUserDialog(user),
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
            </>
          )}
          {error ? (
            <div className="cu-banner cu-banner--error" style={{ marginTop: '1rem' }}>
              {error}
            </div>
          ) : null}
          {showRemovedMembers && removedError && removedUsers.length > 0 ? (
            <div className="cu-banner cu-banner--error" style={{ marginTop: '1rem' }}>
              {removedError}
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
                Remove member?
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
              Remove{' '}
              <strong>{userToDelete.displayName || userToDelete.name || userToDelete.email}</strong>{' '}
              ({userToDelete.email})? They lose access at once: their teams, sessions, connectors
              and Host access are removed. If the account is kept as removed, you can restore it
              later from Removed members; it comes back with only the access you choose.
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
                {deleteSubmitting ? 'Removing…' : 'Remove member'}
              </button>
            </div>
          </div>
        </div>
      )}

      {memberToRestore ? (
        <RestoreMemberDialog
          key={memberToRestore.id}
          member={memberToRestore}
          teams={teams}
          onDismiss={() => setMemberToRestore(null)}
          onRestored={handleMemberRestored}
        />
      ) : null}
    </>
  )
}
