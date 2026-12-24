'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useRouter } from 'next/navigation'
import { DataTable, DialogShell, TableStateRow, TableViewport } from '@clerum/frontend-components'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { RowActionsMenu } from '@components/RowActionsMenu'
import { SelectionDropdown } from '@components/SelectionDropdown'
import { TabBar } from '@components/TabBar'
import { useToast } from '@components/Toast'
import { Button } from '@components/ui'
import { CONTROL_ROUTES } from '@constants/routes'
import {
  AGENT_ACCESS_CHANNELS_NOTE,
  applyAgentAccessCompatibilityUpdate,
  channelFailureOfAgentGrant,
  teamAccessNote,
  teamsKeepingAgent,
} from '@lib/agentAccessCompatibility'
import {
  apiGet,
  getAdminTeamAgents,
  getAdminTeamContexts,
  getAdminTeams,
  getAdminUserAgents,
  getAdminUserContexts,
  getAdminUserTeams,
  getAdminUsers,
  getAgentTeams,
  getAgentUsers,
  getHosts,
  grantAgentAccess,
  updateAdminTeamAgents,
  updateAdminTeamContexts,
  updateAdminUserAgents,
  updateAdminUserContexts,
} from '@lib/api'
import type { ApiRequestError } from '@lib/api.types'
import type { CommunicationChannelItem } from '@lib/communicationChannels'
import type {
  AccessSubTab,
  AccessTeamDirectoryRow,
  AccessTeamRow,
  AccessUserRow,
  HostAccessTabProps,
} from './types'

const ACCESS_SUB_TABS: { key: AccessSubTab; label: string }[] = [
  { key: 'members', label: 'Members' },
  { key: 'teams', label: 'Teams' },
]

type OpenChannelsRead =
  | { state: 'pending' }
  | { state: 'loaded'; names: string[] }
  | { state: 'failed'; message: string }

/**
 * The result of a grant after which the list of who has the agent could not be
 * read again. `error` is what is left to say once the list is read: the error of
 * the grant, or nothing when access was given.
 */
type UnreadHolders = { result: string; error: string }

/** Nothing says whether the server gave the access. */
function grantIsUnanswered(error: unknown): boolean {
  const { status } = error as ApiRequestError
  // An error without a status is a request that got no answer.
  return !channelFailureOfAgentGrant(error) && (status === undefined || status >= 500)
}

/** The error of a grant beside a list that was read after it. */
function describeGrantError(error: unknown, subjectName: (id: string) => string): string {
  return grantIsUnanswered(error)
    ? 'Giving access may not have completed. The list shows who has the agent now. Try again for anyone missing.'
    : describeGrantRefusal(error, subjectName)
}

/** The server answered that nobody was given access. */
function describeGrantRefusal(error: unknown, subjectName: (id: string) => string): string {
  const { code, body } = error as ApiRequestError
  const channelFailure = channelFailureOfAgentGrant(error)
  if (channelFailure) {
    return `Nobody was given access: ${channelFailure}. Try again.`
  }
  if (code === 'access_subject_not_found') {
    const { userIds, teamIds } = body as { userIds: string[]; teamIds: string[] }
    const names = [...userIds, ...teamIds].map(subjectName)
    const gone =
      names.length === 1
        ? 'is no longer active or was deleted'
        : 'are no longer active or were deleted'
    return `Nobody was given access: ${names.join(', ')} ${gone}. Remove them from the selection and try again.`
  }
  return (error as Error).message
}

export function HostAccessTab({ hostName, onActionsChange }: HostAccessTabProps) {
  const router = useRouter()
  const { confirm, confirmDialog } = useConfirmDialog()
  const { showToast } = useToast()
  const mountedRef = useRef(true)
  const loadRequestId = useRef(0)

  const [subTab, setSubTab] = useState<AccessSubTab>('members')
  const [allUsers, setAllUsers] = useState<AccessUserRow[]>([])
  const [allTeams, setAllTeams] = useState<AccessTeamDirectoryRow[]>([])
  const [usersWithAccess, setUsersWithAccess] = useState<AccessUserRow[]>([])
  const [teamsWithAccess, setTeamsWithAccess] = useState<AccessTeamRow[]>([])
  const [openChannels, setOpenChannels] = useState<OpenChannelsRead>({ state: 'pending' })
  const [selectedUserIdsToGrant, setSelectedUserIdsToGrant] = useState<string[]>([])
  const [selectedTeamIdsToGrant, setSelectedTeamIdsToGrant] = useState<string[]>([])
  const [showAddUser, setShowAddUser] = useState(false)
  const [showAddTeam, setShowAddTeam] = useState(false)
  const [initialLoading, setInitialLoading] = useState(true)
  // Why the lists could not be read. The table then shows this and Retry: an
  // empty list would say that nobody has access.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Stays until the list is read or another grant starts: the list on screen is
  // the one from before the grant.
  const [unreadHolders, setUnreadHolders] = useState<UnreadHolders | null>(null)
  const [reloadingHolders, setReloadingHolders] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadOpenChannels = useCallback(
    async (requestId: number) => {
      setOpenChannels({ state: 'pending' })
      try {
        const result = (await apiGet('/api/v1/admin/communication-channels')) as {
          items?: CommunicationChannelItem[]
        }
        if (!mountedRef.current || requestId !== loadRequestId.current) return
        setOpenChannels({
          state: 'loaded',
          names: (result.items || [])
            .filter(
              channel =>
                channel.spec?.hostRef === hostName && channel.spec.access?.mode === 'workspace'
            )
            .map(channel => channel.metadata?.name || '')
            .filter(Boolean),
        })
      } catch (e) {
        if (!mountedRef.current || requestId !== loadRequestId.current) return
        setOpenChannels({
          state: 'failed',
          message: e instanceof Error ? e.message : 'Unknown error',
        })
      }
    },
    [hostName]
  )

  const loadAccess = useCallback(async () => {
    const requestId = loadRequestId.current + 1
    loadRequestId.current = requestId
    setInitialLoading(true)
    setError('')
    setUnreadHolders(null)
    // On its own: the channels only feed a notice, so neither a slow nor a
    // failed read of them may hold back who has access and the actions.
    void loadOpenChannels(requestId)
    try {
      // Lightweight endpoints instead of the full host detail bundle —
      // page.tsx already loads the bundle on mount, so reusing it here would
      // fetch the whole payload twice.
      const [usersResult, teamsResult, agentUsersResult, agentTeamsResult] = await Promise.all([
        getAdminUsers('', { active: true }),
        getAdminTeams(),
        getAgentUsers(hostName),
        getAgentTeams(hostName),
      ])
      if (!mountedRef.current || requestId !== loadRequestId.current) return
      setAllUsers(Array.isArray(usersResult.items) ? usersResult.items : [])
      setAllTeams(Array.isArray(teamsResult.items) ? teamsResult.items : [])
      setUsersWithAccess(Array.isArray(agentUsersResult.items) ? agentUsersResult.items : [])
      setTeamsWithAccess(Array.isArray(agentTeamsResult.items) ? agentTeamsResult.items : [])
      setLoadError(null)
    } catch (e) {
      if (!mountedRef.current || requestId !== loadRequestId.current) return
      const message = e instanceof Error ? e.message : 'Failed to load access data'
      setLoadError(message)
      showToast(message, { tone: 'error' })
    } finally {
      if (mountedRef.current && requestId === loadRequestId.current) {
        setInitialLoading(false)
      }
    }
  }, [hostName, loadOpenChannels, showToast])

  useEffect(() => {
    // `loadAccess` keeps the error until a read ends, so Retry keeps the focus.
    // The error of another agent must not stay.
    setLoadError(null)
    void loadAccess()
    return () => {
      loadRequestId.current += 1
    }
  }, [loadAccess])

  const userIdsWithAccess = useMemo(
    () => new Set(usersWithAccess.map(u => u.id)),
    [usersWithAccess]
  )
  const teamIdsWithAccess = useMemo(
    () => new Set(teamsWithAccess.map(t => t.id)),
    [teamsWithAccess]
  )
  // A failed request can still have given access: what is selected stays in the
  // options, so the selection that is kept is also the one on screen.
  const memberGrantOptions = useMemo(
    () =>
      allUsers
        .filter(user => !userIdsWithAccess.has(user.id) || selectedUserIdsToGrant.includes(user.id))
        .map(user => ({
          value: user.id,
          label: user.displayName || user.name || user.email || user.id,
          badge: user.email || user.id,
        })),
    [allUsers, selectedUserIdsToGrant, userIdsWithAccess]
  )
  const teamGrantOptions = useMemo(
    () =>
      allTeams
        .filter(team => !teamIdsWithAccess.has(team.id) || selectedTeamIdsToGrant.includes(team.id))
        .map(team => ({
          value: team.id,
          label: team.name,
          badge: team.memberCount === 1 ? '1 member' : `${team.memberCount} members`,
        })),
    [allTeams, selectedTeamIdsToGrant, teamIdsWithAccess]
  )

  async function loadCompatibilityResources() {
    const hostsData = await getHosts()
    return { hosts: Array.isArray(hostsData.items) ? hostsData.items : [] }
  }

  /** Whether the list on screen is now the one of the server. */
  async function reloadHolders(): Promise<boolean> {
    try {
      const [agentUsersResult, agentTeamsResult] = await Promise.all([
        getAgentUsers(hostName),
        getAgentTeams(hostName),
      ])
      if (!mountedRef.current) return true
      setUsersWithAccess(Array.isArray(agentUsersResult.items) ? agentUsersResult.items : [])
      setTeamsWithAccess(Array.isArray(agentTeamsResult.items) ? agentTeamsResult.items : [])
      return true
    } catch {
      // The caller says so beside the result of the grant.
      return false
    }
  }

  async function grantAccess(
    subjects: { userIds: string[]; teamIds: string[] },
    successMessage: string
  ) {
    setBusy(true)
    setError('')
    setUnreadHolders(null)
    try {
      await grantAgentAccess(hostName, subjects)
    } catch (e) {
      // Without an answer the grant may have been written, so the list is read
      // again before the error says what it shows.
      const reloaded = await reloadHolders()
      if (!mountedRef.current) return false
      // At once, so that the dialog is usable when the caller returns the focus.
      flushSync(() => {
        const grantError = describeGrantError(e, subjectName)
        if (reloaded) setError(grantError)
        else {
          setUnreadHolders({
            result: grantIsUnanswered(e) ? 'Giving access may not have completed' : grantError,
            error: grantError,
          })
        }
        setBusy(false)
      })
      return false
    }
    const reloaded = await reloadHolders()
    if (!mountedRef.current) return false
    closeAddAccessDialog()
    if (reloaded) showToast(successMessage, { tone: 'success' })
    else setUnreadHolders({ result: successMessage, error: '' })
    setBusy(false)
    return true
  }

  async function retryUnreadHolders(unread: UnreadHolders, button: HTMLButtonElement) {
    // The read disables the button: the focus stays in the dialog, as in a grant.
    const dialog = button.closest<HTMLElement>('[role="dialog"]')
    dialog?.focus()
    setBusy(true)
    setReloadingHolders(true)
    const reloaded = await reloadHolders()
    if (!mountedRef.current) return
    flushSync(() => {
      if (reloaded) {
        setUnreadHolders(null)
        setError(unread.error)
      }
      setReloadingHolders(false)
      setBusy(false)
    })
    if (!reloaded) button.focus()
  }

  function subjectName(id: string) {
    const user = allUsers.find(item => item.id === id)
    if (user) return user.displayName || user.name || user.email
    return allTeams.find(item => item.id === id)?.name ?? id
  }

  function grantUserAccess() {
    return grantAccess(
      { userIds: selectedUserIdsToGrant, teamIds: [] },
      selectedUserIdsToGrant.length === 1
        ? `${subjectName(selectedUserIdsToGrant[0])} can now use this agent.`
        : `${selectedUserIdsToGrant.length} members can now use this agent.`
    )
  }

  async function revokeUserAccess(userId: string) {
    const user = usersWithAccess.find(item => item.id === userId)
    const userLabel = user?.displayName || user?.name || user?.email
    let keepingTeams = ''
    setBusy(true)
    setError('')
    try {
      const userTeams = await getAdminUserTeams(userId)
      keepingTeams = teamsKeepingAgent(userTeams.items || [], teamsWithAccess)
    } catch (e) {
      // Without the person's teams the dialog could not say what revoking leaves.
      setError(e instanceof Error ? e.message : 'Failed to load the teams of this member')
      return
    } finally {
      if (mountedRef.current) setBusy(false)
    }
    if (!mountedRef.current) return
    const shouldRevoke = await confirm({
      title: 'Revoke Member Access',
      message: `Revoke ${userLabel || 'this member'}'s access to ${hostName}?`,
      details: teamAccessNote(userLabel || userId, keepingTeams),
      confirmLabel: 'Revoke',
      tone: 'danger',
    })
    if (!shouldRevoke) return

    setBusy(true)
    setError('')
    try {
      const compatibility = await loadCompatibilityResources()
      const current = await getAdminUserAgents(userId)
      const next = (current.agentNames || []).filter(name => name !== hostName)
      await applyAgentAccessCompatibilityUpdate({
        ...compatibility,
        loadCurrentContextIds: async () => {
          const contexts = await getAdminUserContexts(userId)
          return Array.isArray(contexts.contextIds) ? contexts.contextIds : []
        },
        nextGrantedAgentNames: next,
        removedAgentNames: [hostName],
        updateAgents: agentNames =>
          updateAdminUserAgents(userId, agentNames, [
            ...(current.agentNames || []),
            ...(current.deletedAgentNames || []),
          ]),
        updateContexts: contextIds => updateAdminUserContexts(userId, contextIds),
      })
      if (!mountedRef.current) return
      const removedUser = usersWithAccess.find(u => u.id === userId)
      setUsersWithAccess(prev => prev.filter(u => u.id !== userId))
      showToast(
        keepingTeams
          ? `${userLabel || userId} no longer has this agent personally, but still has it through the ${keepingTeams}.`
          : `${removedUser?.displayName || removedUser?.name || userId} can no longer use this agent.`,
        { tone: 'success' }
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke member access')
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  function grantTeamAccess() {
    return grantAccess(
      { userIds: [], teamIds: selectedTeamIdsToGrant },
      selectedTeamIdsToGrant.length === 1
        ? `${subjectName(selectedTeamIdsToGrant[0])} can now use this agent.`
        : `${selectedTeamIdsToGrant.length} teams can now use this agent.`
    )
  }

  async function revokeTeamAccess(teamId: string) {
    const team = teamsWithAccess.find(item => item.id === teamId)
    const shouldRevoke = await confirm({
      title: 'Revoke Team Access',
      message: `Revoke ${team?.name || 'this team'}'s access to ${hostName}?`,
      confirmLabel: 'Revoke',
      tone: 'danger',
    })
    if (!shouldRevoke) return

    setBusy(true)
    setError('')
    try {
      const compatibility = await loadCompatibilityResources()
      const current = await getAdminTeamAgents(teamId)
      const next = (current.agentNames || []).filter(name => name !== hostName)
      await applyAgentAccessCompatibilityUpdate({
        ...compatibility,
        loadCurrentContextIds: async () => {
          const contexts = await getAdminTeamContexts(teamId)
          return Array.isArray(contexts.contextIds) ? contexts.contextIds : []
        },
        nextGrantedAgentNames: next,
        removedAgentNames: [hostName],
        updateAgents: agentNames =>
          updateAdminTeamAgents(teamId, agentNames, [
            ...(current.agentNames || []),
            ...(current.deletedAgentNames || []),
          ]),
        updateContexts: contextIds => updateAdminTeamContexts(teamId, contextIds),
      })
      if (!mountedRef.current) return
      const removedTeam = teamsWithAccess.find(t => t.id === teamId)
      setTeamsWithAccess(prev => prev.filter(team => team.id !== teamId))
      showToast(`${removedTeam?.name || teamId} can no longer use this agent.`, {
        tone: 'success',
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke team access')
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  function closeAddAccessDialog() {
    setShowAddUser(false)
    setShowAddTeam(false)
    setSelectedUserIdsToGrant([])
    setSelectedTeamIdsToGrant([])
    setError('')
  }

  function openAddAccessDialog() {
    setError('')
    if (subTab === 'members') {
      setSelectedUserIdsToGrant([])
      setShowAddUser(true)
    } else {
      setSelectedTeamIdsToGrant([])
      setShowAddTeam(true)
    }
  }

  async function submitAddAccessDialog(submitButton: HTMLButtonElement) {
    // The request disables the button, and the focus would fall out of the
    // dialog, where Escape and Tab no longer reach it.
    submitButton.closest<HTMLElement>('[role="dialog"]')?.focus()
    const granted = showAddUser ? await grantUserAccess() : await grantTeamAccess()
    if (!granted) submitButton.focus()
  }

  const subTabDescription =
    subTab === 'members'
      ? 'Grant or revoke which members can use this agent.'
      : 'Grant or revoke team-level access to this agent.'

  useEffect(() => {
    if (!onActionsChange) return
    onActionsChange(
      <button
        type="button"
        className="cu-btn cu-btn--primary cu-btn--sm"
        onClick={openAddAccessDialog}
        disabled={busy || initialLoading || loadError !== null}
      >
        {subTab === 'members' ? 'Add member' : 'Add team'}
      </button>
    )
    return () => onActionsChange(null)
  }, [busy, initialLoading, loadError, onActionsChange, subTab])

  const addAccessDialogOpen = showAddUser || showAddTeam
  // In the dialog while it is open, so that there is one button to reload.
  const unreadHoldersNotice = unreadHolders ? (
    <div className="cu-warning-card" role="alert">
      <strong>{unreadHolders.result}</strong>
      <span>The list on this page may be out of date. Reload it to see who has the agent now.</span>
      <span>
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={event => void retryUnreadHolders(unreadHolders, event.currentTarget)}
        >
          {reloadingHolders ? 'Reloading...' : 'Reload list'}
        </Button>
      </span>
    </div>
  ) : null

  return (
    <section className="cu-access-tab" aria-label="Access">
      {addAccessDialogOpen ? null : unreadHoldersNotice}
      {error ? (
        <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
          {error}
        </div>
      ) : null}

      <TabBar<AccessSubTab>
        activeValue={subTab}
        ariaLabel="Access type"
        className="cu-tabs--compact cu-access-tabs"
        onChange={setSubTab}
        options={ACCESS_SUB_TABS.map(tab => ({ label: tab.label, value: tab.key }))}
      />

      <div className="cu-access-section">
        <div className="cu-access-section__header">
          <p className="cu-muted cu-access-section__description">{subTabDescription}</p>
          {!onActionsChange ? (
            <button
              type="button"
              className="cu-btn cu-btn--primary cu-btn--sm"
              onClick={openAddAccessDialog}
              disabled={busy || initialLoading || loadError !== null}
            >
              {subTab === 'members' ? 'Add member' : 'Add team'}
            </button>
          ) : null}
        </div>
        <p className="cu-field__hint">{AGENT_ACCESS_CHANNELS_NOTE}</p>
        {openChannels.state === 'failed' ? (
          <div className="cu-banner cu-banner--warning" role="status">
            {`This page cannot say whether ${hostName} has channels open to everyone. Reload the page to try again. Could not load the channels: ${openChannels.message}`}
          </div>
        ) : null}
        {openChannels.state === 'loaded' && openChannels.names.length > 0 ? (
          <div className="cu-banner cu-banner--info">
            {`${hostName} has channels open to everyone: ${openChannels.names.join(', ')}. Removing a person here also stops them from talking to the agent in those channels, unless they also have it through a team; nothing gives it back unless a channel is opened to everyone again.`}
          </div>
        ) : null}

        <TableViewport className="cu-table-wrap">
          <DataTable className="eft-table cu-table cu-table--header-band">
            <thead>
              <tr>
                <th>{subTab === 'members' ? 'Member' : 'Team'}</th>
                <th className="cu-table__col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loadError !== null ? (
                <TableStateRow
                  colSpan={2}
                  kind="error"
                  message={`Who has access could not be loaded: ${loadError}`}
                  action={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-disabled={initialLoading || undefined}
                      onClick={initialLoading ? undefined : () => void loadAccess()}
                    >
                      {initialLoading ? 'Loading...' : 'Retry'}
                    </Button>
                  }
                />
              ) : initialLoading ? (
                [1, 2, 3].map(i => (
                  <tr key={i}>
                    <td>
                      <div
                        className="cu-skeleton cu-skeleton--cell"
                        style={{ width: '10rem' }}
                      ></div>
                    </td>
                    <td></td>
                  </tr>
                ))
              ) : subTab === 'members' ? (
                usersWithAccess.length === 0 ? (
                  <tr>
                    <td colSpan={2} className="cu-empty">
                      No members have access yet.
                    </td>
                  </tr>
                ) : (
                  usersWithAccess.map(user => (
                    <tr key={user.id}>
                      <td>
                        <button
                          type="button"
                          className="cu-link"
                          onClick={() => router.push(CONTROL_ROUTES.usersAndTeams.user(user.id))}
                        >
                          {user.displayName || user.name || user.email}
                        </button>
                      </td>
                      <td className="cu-table__cell-actions">
                        <RowActionsMenu
                          ariaLabel={`Actions for member ${user.displayName || user.name || user.email}`}
                          actions={[
                            {
                              key: 'view',
                              label: 'View details',
                              onClick: () =>
                                router.push(CONTROL_ROUTES.usersAndTeams.user(user.id)),
                            },
                            {
                              key: 'revoke',
                              label: 'Revoke access',
                              onClick: () => void revokeUserAccess(user.id),
                              disabled: busy,
                              danger: true,
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  ))
                )
              ) : teamsWithAccess.length === 0 ? (
                <tr>
                  <td colSpan={2} className="cu-empty">
                    No teams have access yet.
                  </td>
                </tr>
              ) : (
                teamsWithAccess.map(team => (
                  <tr key={team.id}>
                    <td>
                      <button
                        type="button"
                        className="cu-link"
                        onClick={() => router.push(CONTROL_ROUTES.usersAndTeams.team(team.id))}
                      >
                        {team.name}
                      </button>
                    </td>
                    <td className="cu-table__cell-actions">
                      <RowActionsMenu
                        ariaLabel={`Actions for team ${team.name}`}
                        actions={[
                          {
                            key: 'view',
                            label: 'View details',
                            onClick: () => router.push(CONTROL_ROUTES.usersAndTeams.team(team.id)),
                          },
                          {
                            key: 'revoke',
                            label: 'Revoke access',
                            onClick: () => void revokeTeamAccess(team.id),
                            disabled: busy,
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
      </div>

      <DialogShell
        open={addAccessDialogOpen}
        title={showAddUser ? 'Add members' : 'Add teams'}
        description={
          showAddUser
            ? 'Select the members who can use this agent.'
            : 'Select the teams that can use this agent.'
        }
        size="large"
        busy={busy}
        error={error || undefined}
        onDismiss={closeAddAccessDialog}
        footer={
          <>
            <button
              className="eft-dialog__button eft-dialog__button--secondary"
              disabled={busy}
              onClick={closeAddAccessDialog}
              type="button"
            >
              Cancel
            </button>
            <button
              className="eft-dialog__button eft-dialog__button--primary"
              disabled={
                busy || (showAddUser ? selectedUserIdsToGrant : selectedTeamIdsToGrant).length === 0
              }
              onClick={event => void submitAddAccessDialog(event.currentTarget)}
              type="button"
            >
              {busy && !reloadingHolders
                ? 'Adding…'
                : showAddUser
                  ? selectedUserIdsToGrant.length > 1
                    ? 'Add members'
                    : 'Add member'
                  : selectedTeamIdsToGrant.length > 1
                    ? 'Add teams'
                    : 'Add team'}
            </button>
          </>
        }
      >
        <div className="cu-field">
          <label htmlFor={showAddUser ? 'agent-member-picker' : 'agent-team-picker'}>
            {showAddUser ? 'Members' : 'Teams'}
          </label>
          <SelectionDropdown
            id={showAddUser ? 'agent-member-picker' : 'agent-team-picker'}
            inline
            value={showAddUser ? selectedUserIdsToGrant : selectedTeamIdsToGrant}
            onChange={showAddUser ? setSelectedUserIdsToGrant : setSelectedTeamIdsToGrant}
            options={showAddUser ? memberGrantOptions : teamGrantOptions}
            placeholder={showAddUser ? 'Select members' : 'Select teams'}
            searchPlaceholder={showAddUser ? 'Search members...' : 'Search teams...'}
            selectionLabel={showAddUser ? 'Selected members' : 'Selected teams'}
            emptyLabel={showAddUser ? 'No available members.' : 'No available teams.'}
            disabled={busy}
          />
        </div>
        {unreadHoldersNotice}
      </DialogShell>

      {confirmDialog}
    </section>
  )
}
